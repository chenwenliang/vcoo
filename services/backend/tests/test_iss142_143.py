"""ISS-142、ISS-143（PLAN-015-v1-A4）：找不到的临时声音记为缺口、不当静音；临时声音在数据库保存成功后才删；
声音文件夹的相对路径从 services/backend 算起；正式环境的配置由启动检查强制。

模型调用用 httpx.MockTransport 模拟（不访问外部服务）；真实启动检查见 tests/real/iss143_startup.sh。
"""

from __future__ import annotations

from pathlib import Path

import pytest
from sqlalchemy import func, select

from tests.conftest import login
from tests.test_audio_path import Capture, Fake, _profiles, _start, _status, _video, speech
from tests.test_engine import _parallel, drive, plan_once, talk  # noqa: F401（_parallel 自动使用）
from tests.test_f09_3 import _audio_body, _post_job
from vco.app import audio as app_audio
from vco.app import deletion
from vco.config import Settings, get_settings
from vco.db import session_scope
from vco.models import AsrSegment, Job, JobChunk, LibraryItem, TemporaryAsset, UsageRecord
from vco.worker import audio as A

BACKEND = Path(__file__).resolve().parents[1]


def _chunks(job_id: str) -> dict[int, str]:
    with session_scope() as db:
        return {c.seq: c.stage for c in db.scalars(select(JobChunk).where(JobChunk.job_id == job_id))}


def _segs(job_id: str) -> list[str]:
    with session_scope() as db:
        return list(db.scalars(select(AsrSegment.status).where(AsrSegment.job_id == job_id).order_by(AsrSegment.id)))


def _gap_ms(job_id: str) -> int:
    with session_scope() as db:
        return int((db.get(Job, job_id).capture or {}).get("gap_ms", 0))


def _end(client, job_id: str, reason: str = "ended") -> None:
    assert client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": reason}).status_code == 200


# ---------------- 找不到的声音记为缺口（ISS-142，Q1） ----------------


def _files(job_id: str) -> dict[int, Path]:
    """各段的声音文件（S3：插件切好一段传一个文件；静音段没有文件）"""
    with session_scope() as db:
        return {c.seq: app_audio.chunk_path(job_id, c.epoch, c.seq, c.format) for c in db.scalars(select(JobChunk).where(JobChunk.job_id == job_id, JobChunk.format.in_(("opus", "wav"))))}


def test_t1_missing_middle_segment_file_is_gap_not_silence(client):
    job_id = _start(client, duration_ms=9_000)
    Capture(client, job_id).send(talk(9), flush=True)  # 插件切成三段说话 + 结尾静音（S3：一段一个文件）
    files = _files(job_id)
    assert len(files) == 3
    files[1].unlink()  # 第 2 段的文件没了
    _end(client, job_id)
    fake = Fake()
    drive(fake)
    assert _status(client, job_id)["status"] == "partial"
    assert _segs(job_id).count("failed") == 1  # 记缺口，不当静音
    assert len(fake.asr_calls) == 2  # 其余的声音照常识别


def test_t2_all_files_missing_no_asr_and_partial(client):
    job_id = _start(client, duration_ms=9_000)
    Capture(client, job_id).send(talk(9), flush=True)
    app_audio.remove_all(job_id)
    _end(client, job_id)
    fake = Fake()
    drive(fake)
    assert _status(client, job_id)["status"] == "partial"
    assert fake.asr_calls == []
    assert _segs(job_id).count("failed") == 3  # 三段说话都记缺口
    assert "done" not in _segs(job_id)  # 结尾的静音段是插件判定的真静音（不带文件），不受影响


def test_t3_segment_cut_then_files_gone_not_sent_to_asr(client):
    job_id = _start(client, duration_ms=9_000)
    Capture(client, job_id).send(talk(9))
    _end(client, job_id)
    plan_once()  # 切好段、排好识别工作
    assert "pending" in _segs(job_id)
    app_audio.remove_all(job_id)
    fake = Fake()
    drive(fake)
    assert fake.asr_calls == []  # 不把静音送去识别、不收费
    assert _segs(job_id).count("failed") == 3  # 三段说话都记缺口（结尾 0.5 秒是真的静音，切段时文件还在）
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(UsageRecord).where(UsageRecord.operation == "asr")) == 0
    assert _status(client, job_id)["status"] == "partial"


# 原 test_t3b_pending_segment_tail_chunk_dropped_by_cut_first（一段的声音分在几包里、其中一包没了）：S3 起一段一个文件，不再有“段的一部分没了”；
# 段文件没了的情况见 test_t1 / test_t2 / test_t3


def test_t4_continue_job_missing_files_stays_partial(client):
    login(client)
    profiles = _profiles(client)
    vid = _video(client, duration_ms=18_000)
    fake = Fake(asr=lambda d: [{"start": 0.0, "end": min(d, 2.4), "text": "Hello there."}])
    first = _post_job(client, _audio_body(vid, profiles), "key-iss142-a-001").json()["job"]["id"]
    plan_once()
    Capture(client, first).send(talk(9))
    _end(client, first, "closed")
    drive(fake)
    ver = _status(client, first)["version_id"]
    job = _post_job(client, _audio_body(vid, profiles, continue_version_id=ver), "key-iss142-a-002").json()["job"]["id"]
    plan_once()
    Capture(client, job, media_ms=9_000).send(talk(9))  # 补后半段：9–18 秒
    app_audio.remove_all(job)
    _end(client, job)
    drive(fake)
    assert _status(client, job)["status"] == "partial"  # 后半段没有识别，不算已覆盖
    assert "silent" not in _segs(job)


# ---------------- 数据库保存成功后才删临时声音（ISS-142，Q2） ----------------


def _audio_item(job_id: str) -> tuple[str, str]:
    with session_scope() as db:
        job = db.get(Job, job_id)
        return job.owner_id, db.scalar(select(LibraryItem.id).where(LibraryItem.subtitle_version_id == job.version_id))


def test_t5_delete_subtitle_rolled_back_keeps_audio(client):
    job_id = _start(client, duration_ms=30_000)
    Capture(client, job_id).send(talk(6), flush=True)
    n = len(list(app_audio.audio_dir(job_id).iterdir()))
    assert n >= 1
    owner, item = _audio_item(job_id)
    with pytest.raises(RuntimeError):
        with session_scope() as db:
            deletion.delete_item(db, owner, item)
            raise RuntimeError("保存失败")
    assert app_audio.audio_dir(job_id).is_dir() and len(list(app_audio.audio_dir(job_id).iterdir())) == n
    with session_scope() as db:
        assert db.get(Job, job_id) is not None


def test_t5b_rollback_then_commit_in_same_session_keeps_audio(client):
    """同一会话里先撤回、再提交别的改动：撤回前登记的删除不再执行"""
    job_id = _start(client, duration_ms=30_000)
    Capture(client, job_id).send(talk(3))
    with session_scope() as db:
        app_audio.discard(db, job_id)
        db.rollback()
        db.get(Job, job_id).error_code = "kept"
    assert app_audio.audio_dir(job_id).is_dir()


def test_t6_worker_cleanup_rolled_back_keeps_files(client):
    job_id = _start(client, duration_ms=9_000)
    Capture(client, job_id).send(talk(9), flush=True)
    plan_once()  # 各段转成识别段（待识别）
    files = _files(job_id)
    with pytest.raises(RuntimeError):
        with session_scope() as db:
            job = db.get(Job, job_id)
            for seg in db.scalars(select(AsrSegment).where(AsrSegment.job_id == job_id)):
                seg.status = "silent"
            db.flush()
            A._cleanup(db, job)
            raise RuntimeError("租约丢失")
    assert all(f.is_file() for f in files.values())
    assert {_chunks(job_id)[seq] for seq in files} == {"cut"}  # 撤回：带声音的段仍待处理（结尾静音段处理时就已完成）
    _end(client, job_id)
    fake = Fake()
    drive(fake)
    assert _status(client, job_id)["status"] == "completed"  # 照常识别，不是静音、没有缺口
    assert len(fake.asr_calls) == 3  # 三段说话都送了识别


def test_t7_discard_deletes_only_after_commit(client):
    job_id = _start(client, duration_ms=30_000)
    Capture(client, job_id).send(talk(3))
    with session_scope() as db:
        app_audio.discard(db, job_id)
        assert app_audio.audio_dir(job_id).is_dir()  # 还没提交：不删
    assert not app_audio.audio_dir(job_id).exists()
    with session_scope() as db:
        assert all(a.deleted_at is not None for a in db.scalars(select(TemporaryAsset).where(TemporaryAsset.job_id == job_id)))


def test_t7b_savepoint_commit_waits_for_outer_commit(client):
    """删除字幕在保存点里做（数据库互等时自动重做一次，retry_deadlock_once）：保存点提交时不删，外层提交后才删，不会自己卡住自己"""
    job_id = _start(client, duration_ms=30_000)
    Capture(client, job_id).send(talk(3))
    with session_scope() as db:
        with db.begin_nested():
            app_audio.discard(db, job_id)
        assert app_audio.audio_dir(job_id).is_dir()  # 外层还没提交
        db.execute(select(TemporaryAsset).where(TemporaryAsset.job_id == job_id).with_for_update()).all()  # 外层锁着登记记录
    assert not app_audio.audio_dir(job_id).exists()
    with session_scope() as db:
        assert all(a.deleted_at is not None for a in db.scalars(select(TemporaryAsset).where(TemporaryAsset.job_id == job_id)))


def test_t7c_delete_subtitle_through_api(client):
    """真正的删除接口（带自动重做的保存点）：删完声音目录已删、登记记录写了删除时间"""
    job_id = _start(client, duration_ms=30_000)
    Capture(client, job_id).send(talk(3))
    _, item = _audio_item(job_id)
    assert client.delete(f"/api/v1/library/{item}").status_code == 200
    assert not app_audio.audio_dir(job_id).exists()
    with session_scope() as db:
        assert all(a.deleted_at is not None for a in db.scalars(select(TemporaryAsset).where(TemporaryAsset.storage_key == f"audio/{job_id}")))


def test_t8_delete_failure_after_commit_keeps_data_and_record_open(client):
    job_id = _start(client, duration_ms=30_000)
    Capture(client, job_id).send(talk(3))

    def busy(jid):
        raise PermissionError("文件被占用")

    with session_scope() as db:
        app_audio.discard(db, job_id, busy)
        db.get(Job, job_id).error_code = "kept"  # 同一事务里的其他改动
    with session_scope() as db:
        assert db.get(Job, job_id).error_code == "kept"  # 已保存
        assert all(a.deleted_at is None for a in db.scalars(select(TemporaryAsset).where(TemporaryAsset.job_id == job_id)))  # 留给兜底清理
    assert app_audio.audio_dir(job_id).is_dir()


# ---------------- 声音文件夹的路径（ISS-142，Q3） ----------------


def test_t9_relative_audio_dir_from_backend_not_cwd(monkeypatch, tmp_path):
    monkeypatch.setattr(get_settings(), "audio_dir", "var/audio-iss142")
    monkeypatch.chdir(tmp_path)
    assert app_audio.audio_dir("job1") == BACKEND / "var/audio-iss142" / "job1"
    monkeypatch.setattr(get_settings(), "audio_dir", str(tmp_path / "abs"))
    assert app_audio.audio_dir("job1") == tmp_path / "abs" / "job1"


# ---------------- 启动检查（ISS-143，Q3–Q5） ----------------

PROD = dict(env="production", web_origin="https://vco.example.com", admin_origin="https://admin.vco.example.com", email_mode="off", audio_dir="/srv/vco/audio", admin_initial_password="Strong-pass-1")


def test_t10_production_audio_dir_must_be_absolute():
    with pytest.raises(ValueError, match="VCO_AUDIO_DIR"):
        Settings(**{**PROD, "audio_dir": "var/audio"})
    assert Settings(**PROD).audio_dir == "/srv/vco/audio"


@pytest.mark.parametrize("env", ["development", "test"])
def test_t11_https_without_production_refused(env):
    with pytest.raises(ValueError, match="VCO_ENV=production"):
        Settings(env=env, web_origin="https://vco.example.com", admin_origin="http://127.0.0.1:8720")
    with pytest.raises(ValueError, match="VCO_ENV=production"):
        Settings(env=env, web_origin="http://127.0.0.1:8710", admin_origin="https://admin.vco.example.com")
    assert Settings(env=env, web_origin="http://127.0.0.1:8710", admin_origin="http://127.0.0.1:8720").env == env


def test_t12_production_initial_password():
    base = {k: v for k, v in PROD.items() if k != "admin_initial_password"}
    min_len = Settings().admin_password_min_len
    for bad in (None, "admin", "", "x" * (min_len - 1)):
        kw = base if bad is None else {**base, "admin_initial_password": bad}
        with pytest.raises(ValueError, match="VCO_ADMIN_INITIAL_PASSWORD"):
            Settings(**kw)
    assert Settings(**base, admin_initial_password="y" * min_len).admin_initial_password == "y" * min_len


def test_t14_development_config_unchanged():
    """本机开发配置（.env.example 的写法：开发环境、http 地址、相对声音文件夹、默认初始密码）照常通过"""
    s = Settings(env="development", web_origin="http://127.0.0.1:8710", admin_origin="http://127.0.0.1:8720", audio_dir="var/audio", admin_initial_password="admin")
    assert s.env == "development"
