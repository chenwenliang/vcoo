"""PLAN-030-v1：ISS-206 有字幕视频的“服务商限流”提示只在真被限流时为 true；ISS-207 建任务必须带来源。
ISS-208 只改插件，测试在 apps/extension 与 tests/e2e/iss206_208.spec.ts。模型调用都是模拟的。"""

from __future__ import annotations

from datetime import datetime, timedelta

import httpx
import pytest
from sqlalchemy import func, select, update

from tests.conftest import login, new_client
from tests.test_human_path import FakeModel, _cues, _job, _run, _status, _translation_profile, _upload, _video
from tests.test_m4_6 import _caption_job, _raw, _running
from vco.app.common import utcnow
from vco.app.jobs import transition
from vco.db import session_scope
from vco.models import AuditLog, Job, JobEvent, LibraryItem, SubtitleVersion
from vco.worker import human
from vco.worker import main as worker


def _limited_once(client, n_cues=50):
    """有字幕视频的任务：第一批被服务商限流（要求等 30 秒），之后的调用正常"""
    login(client)
    pid = _translation_profile(client)
    job_id = _job(client, _video(client), pid)
    _upload(client, job_id, _cues(n_cues))
    fake = FakeModel(plan=[httpx.Response(429, headers={"retry-after": "30"}, json={})])
    _run(fake)
    return job_id, pid, fake


def _job_row(job_id) -> Job:
    with session_scope() as db:
        job = db.get(Job, job_id)
        db.expunge(job)
        return job


def _wake(job_id):
    with session_scope() as db:
        db.execute(update(Job).where(Job.id == job_id).values(run_after=utcnow()))


# ---------------- T1 · ISS-206 ----------------


def test_t1_caption_rate_limit_records_wait_until_and_clears_after_next_batch(client):
    job_id, _pid, fake = _limited_once(client)
    j = _status(client, job_id)
    assert j["status"] == "running" and j["rate_limited"] is True
    job = _job_row(job_id)
    until = datetime.fromisoformat((job.capture or {})["wait_until"])  # 改前：有字幕视频不记“等到何时”
    assert abs((until - job.run_after).total_seconds()) < 1 and until > utcnow() + timedelta(seconds=25)
    _wake(job_id)  # 只把下一次处理提前（模拟等完）；“等到何时”仍在将来
    assert worker.process_one("w1", http_factory=fake.factory())  # 下一批（8 句）正常保存
    j = _status(client, job_id)
    assert j["status"] == "running" and j["progress"]["done"] == 8 and j["rate_limited"] is False
    assert "wait_until" not in (_job_row(job_id).capture or {})
    _run(fake)
    assert _status(client, job_id)["status"] == "completed"


def test_t1_repeated_rate_limit_overwrites_wait_until(client):
    job_id, _pid, fake = _limited_once(client)
    first = (_job_row(job_id).capture or {})["wait_until"]
    fake.plan = [httpx.Response(429, headers={"retry-after": "90"}, json={})]
    _wake(job_id)
    assert worker.process_one("w1", http_factory=fake.factory())
    job = _job_row(job_id)
    until = datetime.fromisoformat(job.capture["wait_until"])
    assert job.capture["wait_until"] != first and until > utcnow() + timedelta(seconds=85)
    assert _status(client, job_id)["rate_limited"] is True


@pytest.mark.worker_errors_expected
def test_t1_error_retry_wait_is_not_rate_limited(client, monkeypatch):
    """处理时意外出错，等 worker_error_wait_s 再试：下一次处理时间在将来，但不是服务商限流"""
    login(client)
    pid = _translation_profile(client)
    job_id = _job(client, _video(client), pid)
    _upload(client, job_id, _cues(20))
    assert worker.process_one("w1")  # 配置检查通过、已有字幕：开始
    assert _status(client, job_id)["status"] == "running"

    def boom(db, job):
        raise RuntimeError("意外出错（测试）")

    monkeypatch.setattr(human, "plan_batch", boom)
    assert worker.process_one("w1")
    job = _job_row(job_id)
    assert job.status == "running" and job.run_after > utcnow() + timedelta(seconds=20) and job.error_retry_at == job.run_after
    assert _status(client, job_id)["rate_limited"] is False  # 改前为 true
    assert "wait_until" not in (job.capture or {})


def test_t1_punct_wait_is_not_rate_limited(client):
    """剩下要补标点的部分正被补着，过 PUNCT_WAIT_S 再看：不是服务商限流"""
    job_id, _pid = _caption_job(client, _raw(6))
    _running(job_id)
    with session_scope() as db:
        assert isinstance(human.plan_batch(db, db.get(Job, job_id)), human.PunctPlan)
    with session_scope() as db:
        assert human.plan_batch(db, db.get(Job, job_id)) is None
    job = _job_row(job_id)
    assert job.status == "running" and job.run_after > utcnow()
    assert _status(client, job_id)["rate_limited"] is False  # 改前为 true


def test_t1_not_running_is_not_rate_limited(client):
    job_id, _pid, _fake = _limited_once(client)
    assert client.post(f"/api/v1/jobs/{job_id}/cancel").json()["status"] == "cancelled"
    assert _status(client, job_id)["rate_limited"] is False


def test_t1_resumed_before_wait_ends_then_cleared_by_next_batch(client):
    """限流等待中转为“需要处理”：不显示；恢复后还没到等到何时，剩下那几秒仍为 true（和录音任务一样），下一批保存后清掉"""
    job_id, _pid, fake = _limited_once(client)
    with session_scope() as db:
        transition(db, db.get(Job, job_id, with_for_update=True), "blocked_configuration", error_code="model.auth_failed", details={"purpose": "translation"})
    assert _status(client, job_id)["rate_limited"] is False
    assert client.post(f"/api/v1/jobs/{job_id}/resume").json()["status"] == "probing"
    assert worker.process_one("w1", http_factory=fake.factory())  # 配置检查：回到运行中
    j = _status(client, job_id)
    assert j["status"] == "running" and j["rate_limited"] is True
    assert worker.process_one("w1", http_factory=fake.factory())  # 恢复后马上处理下一批
    assert _status(client, job_id)["rate_limited"] is False
    assert "wait_until" not in (_job_row(job_id).capture or {})


def test_t1_provider_wait_only_touches_caption_jobs():
    """录音任务也经 human.apply 保存翻译，它的“等到何时”（如识别限流）由录音那边自己记，这里不碰（审查建议-1）"""
    until = utcnow() + timedelta(seconds=60)
    audio_job = Job(config_snapshot={"source_path": "audio"}, capture={"wait_until": until.isoformat(), "received_ms": 1})
    human._provider_wait(audio_job, None)  # 一批翻译正常保存
    assert audio_job.capture == {"wait_until": until.isoformat(), "received_ms": 1}
    human._provider_wait(audio_job, until + timedelta(seconds=30))  # 一批翻译被限流
    assert audio_job.capture == {"wait_until": until.isoformat(), "received_ms": 1}
    caption = Job(config_snapshot={"source_path": "platform_auto"}, capture={"wait_until": until.isoformat(), "in_flight": [[0, 1]]})
    human._provider_wait(caption, None)
    assert caption.capture == {"in_flight": [[0, 1]]}  # 只去掉 wait_until，别的记号不动


# ---------------- T2 · ISS-207 ----------------

BODY = {"target_language": "zh-Hans", "domain": {"id": "computing"}, "video_meta": {"title": "Demo"}}


def _counts():
    with session_scope() as db:
        return (
            db.scalar(select(func.count()).select_from(Job)),
            db.scalar(select(func.count()).select_from(SubtitleVersion)),
            db.scalar(select(func.count()).select_from(LibraryItem)),
            db.scalar(select(func.count()).select_from(AuditLog).where(AuditLog.action == "job.create")),
        )


@pytest.mark.parametrize("source", ["missing", None, "bogus"])
def test_t2_create_without_valid_source_path_rejected(client, source):
    login(client)
    vid = _video(client)
    body = {"video_id": vid, **BODY} | ({} if source == "missing" else {"source_path": source})
    r = client.post("/api/v1/jobs", json=body, headers={"Idempotency-Key": "key-207-0001"})
    assert r.status_code == 422, r.text  # 改前：201，任务之后一直卡住
    assert r.json()["code"] == "request.invalid" and "source_path" in r.json()["details"]["fields"]
    assert _counts() == (0, 0, 0, 0)  # 不建任务、字幕、资料库卡片，不写操作记录


def test_t2_same_key_twice_without_source_path_both_rejected(client):
    login(client)
    vid = _video(client)
    for _ in range(2):
        r = client.post("/api/v1/jobs", json={"video_id": vid, **BODY}, headers={"Idempotency-Key": "key-207-0002"})
        assert r.status_code == 422 and r.json()["code"] == "request.invalid"
    assert _counts() == (0, 0, 0, 0)


@pytest.mark.parametrize("source", ["human_caption", "platform_auto", "audio"])
def test_t2_each_source_path_still_creates(client, source):
    login(client)
    vid = _video(client)
    extra = {"audio_upload": "segments"} if source == "audio" else {}
    r = client.post("/api/v1/jobs", json={"video_id": vid, **BODY, "source_path": source, **extra}, headers={"Idempotency-Key": f"key-207-{source}"})
    assert r.status_code == 201, r.text
    assert r.json()["job"]["source_path"] == source and r.json()["job"]["status"] == "created"
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(JobEvent).where(JobEvent.job_id == r.json()["job"]["id"])) == 1


def test_t2_not_logged_in(app):
    c = new_client(app)
    r = c.post("/api/v1/jobs", json={"video_id": "vid_x", **BODY, "source_path": "human_caption"}, headers={"Idempotency-Key": "key-207-0003"})
    assert r.status_code == 401 and r.json()["code"] == "auth.required"
