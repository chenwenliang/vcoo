"""ISS-031 ⑤：模拟模型生成的字幕打“模拟”标记；真实模式不作为已保存字幕复用，快照带标记；旧数据补标记。"""

from __future__ import annotations

import importlib.util
from pathlib import Path

from sqlalchemy import select, update

from tests.conftest import login
from tests.test_jobs import _create, _profiles, _video
from vco.db import get_engine, session_scope
from vco.models import SubtitleVersion, TranslatedCue
from vco.worker import main as worker
from vco.worker.testing_pipeline import run_fake_pipeline


def _complete(client, monkeypatch, fake: bool):
    monkeypatch.setenv("VCO_FAKE_MODEL_PROVIDER", "1" if fake else "0")
    login(client)
    p = _profiles(client)
    vid = _video(client)
    job_id = _create(client, vid, profiles=p).json()["job"]["id"]
    worker.process_one("w1", run_fake_pipeline)
    return p, vid, job_id


def test_simulated_version_not_reused_in_real_mode(client, monkeypatch):
    p, vid, job_id = _complete(client, monkeypatch, fake=True)
    assert client.get(f"/api/v1/jobs/{job_id}/snapshot").json()["simulated"] is True
    # 模拟模式下（浏览器测试）照常复用
    r = _create(client, vid, key="key-sim-0002", profiles=p)
    assert r.status_code == 200 and r.json()["cache_hit"]
    # 真实模式：不复用，新建任务
    monkeypatch.setenv("VCO_FAKE_MODEL_PROVIDER", "0")
    r = _create(client, vid, key="key-sim-0003", profiles=p)
    assert r.status_code == 201 and not r.json()["cache_hit"]


def test_real_version_reused_and_not_marked(client, monkeypatch):
    p, vid, job_id = _complete(client, monkeypatch, fake=False)
    assert client.get(f"/api/v1/jobs/{job_id}/snapshot").json()["simulated"] is False
    r = _create(client, vid, key="key-sim-0004", profiles=p)
    assert r.status_code == 200 and r.json()["cache_hit"]


def test_backfill_marks_old_simulated_versions(client, monkeypatch):
    p, vid, job_id = _complete(client, monkeypatch, fake=False)
    with session_scope() as db:
        db.execute(update(TranslatedCue).values(target_text="〔译〕hello"))  # 旧数据：模拟译文，但没有标记
    path = next(Path(__file__).resolve().parents[1].glob("migrations/versions/e5b2c8d1f4a6_*.py"))
    spec = importlib.util.spec_from_file_location("mig_sim", path)
    mig = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mig)
    with get_engine().begin() as conn:
        assert mig.backfill(conn) == 1
    with get_engine().begin() as conn:
        assert mig.backfill(conn) == 0  # 可重复执行
    with session_scope() as db:
        assert db.scalars(select(SubtitleVersion.generation_metadata)).one()["simulated"] is True
    r = _create(client, vid, key="key-sim-0005", profiles=p)
    assert r.status_code == 201  # 真实模式不再复用


def test_worker_in_simulated_mode_marks_version(client, monkeypatch):
    """2026-10-10 事故情形：任务在真实模式下建立，处理程序却是模拟模式 → 写入译文时补标记。"""
    from tests.test_human_path import FakeModel, _job, _run, _translation_profile, _upload
    from tests.test_human_path import _video as _hvideo

    monkeypatch.setenv("VCO_FAKE_MODEL_PROVIDER", "0")
    login(client)
    job_id = _job(client, _hvideo(client), _translation_profile(client))
    _upload(client, job_id)
    assert client.get(f"/api/v1/jobs/{job_id}/snapshot").json()["simulated"] is False
    monkeypatch.setenv("VCO_FAKE_MODEL_PROVIDER", "1")
    _run(FakeModel())
    assert client.get(f"/api/v1/jobs/{job_id}/snapshot").json()["simulated"] is True
