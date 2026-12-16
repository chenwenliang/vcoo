"""F09.2 稳定与清理（PLAN-004-v4-F09.2）：“需要处理”超时自动停止、临时声音登记与必删、处理程序心跳与崩溃后收回。

模型调用用 httpx.MockTransport 模拟（不访问外部服务）；真实中途重启实测见 docs/m2/F09.2。
"""

from __future__ import annotations

import os
import signal
import threading
from datetime import timedelta
from pathlib import Path

import httpx
import pytest
from sqlalchemy import func, select, text, update

from tests import s3_plugin as P
from tests.conftest import login
from tests.test_audio_path import Capture, Fake, _status, speech
from tests.test_audio_path import _start as _start_audio
from tests.test_engine import drive, plan_once
from tests.test_jobs import _create, _video
from vco.app.audio import audio_dir
from vco.app.common import utcnow
from vco.config import get_settings
from vco.db import session_scope
from vco.models import AsrSegment, Job, JobChunk, SubtitleVersion, TemporaryAsset, UsageRecord, WorkerHeartbeat, WorkItem
from vco.worker import audio as A
from vco.worker import engine as E
from vco.worker import main as worker


@pytest.fixture(autouse=True)
def _parallel(monkeypatch):
    s = get_settings()
    monkeypatch.setattr(A, "SETTLE_S", 0.0)
    monkeypatch.setattr("vco.adapters.http_call.time.sleep", lambda s: None)
    P.LIVE.clear()
    yield
    P.LIVE.clear()


def talk(seconds: int) -> bytes:
    return speech([(2.5, True), (0.5, False)] * (seconds // 3))


def assets(job_id: str) -> list[TemporaryAsset]:
    with session_scope() as db:
        rows = db.scalars(select(TemporaryAsset).where(TemporaryAsset.job_id == job_id).order_by(TemporaryAsset.expires_at)).all()
        db.expunge_all()
        return list(rows)


def _block(client, job_id: str) -> None:
    """识别服务密钥失效：任务转为“需要处理”"""
    plan_once()
    E.process_item("w1:s0", http_factory=Fake(asr_plan=[httpx.Response(401)]).factory())
    assert _status(client, job_id)["status"] == "blocked_configuration"


def _age_blocked(job_id: str, hours: float) -> None:
    with session_scope() as db:
        db.execute(update(Job).where(Job.id == job_id).values(updated_at=utcnow() - timedelta(hours=hours)))


def _heartbeat(worker_id: str, age_s: float) -> None:
    with session_scope() as db:
        db.add(WorkerHeartbeat(worker_id=worker_id, host="h"))
        db.flush()
        db.execute(update(WorkerHeartbeat).where(WorkerHeartbeat.worker_id == worker_id).values(seen_at=text(f"now() - interval '{age_s} seconds'")))


# ---------------- 3.1 “需要处理”超时自动停止 ----------------


def test_blocked_audio_job_stops_after_24h_and_frees_slot(client):
    job_id = _start_audio(client)
    Capture(client, job_id).send(talk(9))
    _block(client, job_id)
    assert Path(audio_dir(job_id)).is_dir() and assets(job_id)[0].deleted_at is None
    _age_blocked(job_id, 23.5)
    worker.maintenance()
    assert _status(client, job_id)["status"] == "blocked_configuration"  # 未到 24 小时：不动
    _age_blocked(job_id, 24.1)
    worker.maintenance()
    j = _status(client, job_id)
    assert j["status"] == "cancelled" and j["error_code"] == "job.blocked_expired"
    assert not Path(audio_dir(job_id)).exists()  # 临时声音已删除
    a = assets(job_id)
    assert len(a) == 1 and a[0].deleted_at is not None  # 有删除记录
    with session_scope() as db:
        job = db.get(Job, job_id)
        assert db.get(SubtitleVersion, job.version_id).status == "partial"  # 已生成的字幕保存为部分字幕
        assert db.scalar(select(func.count()).select_from(WorkItem).where(WorkItem.status.in_(E.ACTIVE))) == 0  # 排队中的工作作废
        assert db.scalar(select(func.count()).select_from(JobChunk).where(JobChunk.stage == "received")) == 0
        assert not (job.capture or {}).get("drain")
    # 名额已释放：可以开始新任务
    vid = client.post("/api/v1/videos/resolve", json={"platform": "youtube", "platform_video_id": "bbbbbbbbbbb", "duration_ms": 600_000}).json()["video"]["id"]
    with session_scope() as db:
        t, a2 = db.get(Job, job_id).config_snapshot["translation_profile_id"], db.get(Job, job_id).config_snapshot["asr_profile_id"]
    r = client.post("/api/v1/jobs", json={"video_id": vid, "target_language": "zh-Hans", "domain": {"id": "general"}, "source_path": "audio", "audio_upload": "segments", "translation_profile_id": t, "asr_profile_id": a2, "video_meta": {"title": "B"}}, headers={"Idempotency-Key": "key-audio-002"})
    assert r.status_code == 201, r.text
    # 停止之后再跑维护：不重复处理
    worker.maintenance()
    assert _status(client, job_id)["error_code"] == "job.blocked_expired"


def test_resume_or_stop_before_timeout_wins(client):
    job_id = _start_audio(client)
    Capture(client, job_id).send(talk(3))
    _block(client, job_id)
    _age_blocked(job_id, 30)
    # 超时前（维护还没跑）你恢复：计时作废
    assert client.post(f"/api/v1/jobs/{job_id}/resume").status_code in (200, 202)
    worker.maintenance()
    assert _status(client, job_id)["status"] == "probing"
    # 再次进入“需要处理”，你自己停止：不是超时原因
    with session_scope() as db:
        job = db.get(Job, job_id, with_for_update=True)
        worker.transition(db, job, "blocked_configuration", error_code="model.auth_failed", details={"purpose": "asr"})
    assert client.post(f"/api/v1/jobs/{job_id}/cancel").status_code in (200, 202)
    _age_blocked(job_id, 30)
    worker.maintenance()
    j = _status(client, job_id)
    assert j["status"] == "cancelled" and j["error_code"] != "job.blocked_expired"


def test_blocked_human_caption_job_also_expires(client):
    login(client)
    job_id = _create(client, _video(client)).json()["job"]["id"]  # 没有翻译配置
    worker.process_one("w1")
    assert _status(client, job_id)["status"] == "blocked_configuration"
    _age_blocked(job_id, 25)
    with session_scope() as db:
        assert worker.expire_blocked(db) == 1
    j = _status(client, job_id)
    assert j["status"] == "cancelled" and j["error_code"] == "job.blocked_expired"
    assert assets(job_id) == []  # 人工字幕路径没有临时声音


# ---------------- 3.2 临时声音登记与必删 ----------------


def test_audio_registered_once_and_deletion_recorded(client):
    job_id = _start_audio(client, duration_ms=12_000)
    before = utcnow()
    Capture(client, job_id).send(talk(12))
    a = assets(job_id)
    assert len(a) == 1 and a[0].deleted_at is None and a[0].kind == "audio" and a[0].storage_key == f"audio/{job_id}"
    hours = (a[0].expires_at - before).total_seconds() / 3600
    assert 23.9 < hours < 24.1  # 最晚删除时间 = 登记时间 + 24 小时（Q3，用户验收前由 48 改为 24）
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "ended"})
    drive(Fake())
    assert _status(client, job_id)["status"] == "completed"
    assert not Path(audio_dir(job_id)).exists()
    a = assets(job_id)
    assert len(a) == 1 and a[0].deleted_at is not None


def test_delete_failure_left_to_fallback(client, monkeypatch):
    job_id = _start_audio(client, duration_ms=3_000)
    Capture(client, job_id).send(talk(3))
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "ended"})
    real = A.remove_all

    def busy(jid):
        raise PermissionError("文件被占用")

    monkeypatch.setattr(A, "remove_all", busy)
    drive(Fake())
    assert _status(client, job_id)["status"] in ("completed", "partial")  # 删除失败不影响任务
    assert assets(job_id)[0].deleted_at is None and Path(audio_dir(job_id)).is_dir()
    worker.maintenance()
    assert assets(job_id)[0].deleted_at is None  # 结束不到 15 分钟（可能还在收尾）：先不删
    monkeypatch.setattr(A, "remove_all", real)
    with session_scope() as db:
        db.execute(update(Job).values(finished_at=utcnow() - timedelta(minutes=16)))
    worker.maintenance()
    assert assets(job_id)[0].deleted_at is not None and not Path(audio_dir(job_id)).exists()


def test_leftovers_after_long_downtime_deleted(client):
    """后端停了几天再启动：没有“只看 1 天以内”的限制"""
    job_id = _start_audio(client)
    Capture(client, job_id).send(talk(3))
    with session_scope() as db:
        job = db.get(Job, job_id, with_for_update=True)
        worker.transition(db, job, "failed", error_code="capture.no_audio")  # 构造：结束时没删掉
        db.execute(update(Job).values(finished_at=utcnow() - timedelta(days=3)))
    assert Path(audio_dir(job_id)).is_dir()
    worker.maintenance()
    assert not Path(audio_dir(job_id)).exists()
    assert assets(job_id)[0].deleted_at is not None


def test_stray_directories(client):
    """声音目录里没有登记、或任务已不存在的目录"""
    root = Path(get_settings().audio_dir)
    ghost = root / "job_doesnotexist"
    ghost.mkdir(parents=True, exist_ok=True)
    (ghost / "0_0.pcm").write_bytes(b"\0\0" * 10)
    done = _start_audio(client)
    Capture(client, done).send(talk(3))
    with session_scope() as db:
        db.execute(text("delete from temporary_assets"))  # 构造：迁移前产生、没有登记
        job = db.get(Job, done, with_for_update=True)
        worker.transition(db, job, "cancelled")
        db.execute(update(Job).values(finished_at=utcnow() - timedelta(hours=2)))
    worker.maintenance()
    assert not ghost.exists()  # 任务不存在：删除
    assert not Path(audio_dir(done)).exists()  # 任务已结束：删除并补记录
    a = assets(done)
    assert len(a) == 1 and a[0].deleted_at is not None


def test_running_job_without_record_gets_registered(client):
    job_id = _start_audio(client)
    Capture(client, job_id).send(talk(3))
    with session_scope() as db:
        db.execute(text("delete from temporary_assets"))
    worker.maintenance()
    assert Path(audio_dir(job_id)).is_dir()  # 仍在进行：不删
    a = assets(job_id)
    assert len(a) == 1 and a[0].deleted_at is None


def test_past_latest_deletion_time_while_running(client):
    job_id = _start_audio(client)
    cap = Capture(client, job_id)
    cap.send(talk(6))
    with session_scope() as db:
        db.execute(update(TemporaryAsset).values(expires_at=utcnow() - timedelta(minutes=1)))
    worker.maintenance()
    assert not Path(audio_dir(job_id)).exists()
    assert assets(job_id)[0].deleted_at is not None
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(JobChunk).where(JobChunk.job_id == job_id, JobChunk.stage == "received")) == 0
        assert int(db.get(Job, job_id).capture.get("gap_ms", 0)) > 0  # 没处理的声音记为缺口
    # 之后到的新声音重新登记
    assert all(r.status_code in (200, 202) for r in cap.send(talk(3)))
    a = assets(job_id)
    assert len(a) == 2 and a[0].deleted_at is not None and a[1].deleted_at is None


# ---------------- 3.3 心跳与崩溃后收回 ----------------


def _leased_asr_and_translate(client, owner: str):
    """owner 的执行槽领了一段识别（已发出调用）和一批翻译，然后“崩溃”"""
    job_id = _start_audio(client)
    Capture(client, job_id).send(talk(9))
    plan_once()
    with session_scope() as db:
        asr_id = E.claim_item(db, f"{owner}:s0")
    with session_scope() as db:
        it = db.get(WorkItem, asr_id)
        job = db.get(Job, job_id)
        assert E._prepare_asr(db, job, it, db.get(SubtitleVersion, job.version_id)) is not None
    with session_scope() as db:
        tr = WorkItem(job_id=job_id, kind="translate", sentences=[], profile_id=None, media_start_ms=0, media_end_ms=1000, epoch=0, priority=0, status="leased", lease_owner=f"{owner}:s1", lease_expires_at=utcnow() + timedelta(seconds=400))
        db.add(tr)
        db.flush()
        tr_id = tr.id
    return job_id, asr_id, tr_id


def test_crashed_worker_items_reclaimed_after_30s(client):
    job_id, asr_id, tr_id = _leased_asr_and_translate(client, "deadhost:11:aaaaaa")
    _heartbeat("deadhost:11:aaaaaa", 31)
    plan_once()
    with session_scope() as db:
        asr = db.get(WorkItem, asr_id)
        tr = db.get(WorkItem, tr_id)
        assert asr.status == "unknown"  # 已发出的识别：记为缺口、不重做（Q2）
        assert tr.status in ("queued", "dropped", "done") and tr.lease_owner is None  # 还没发出调用的翻译重新排队（已发出的见 test_iss157.py）
        assert db.get(AsrSegment, asr.segment_id).status == "unknown"


def test_alive_or_unknown_worker_not_reclaimed_before_lease_expiry(client):
    job_id, asr_id, tr_id = _leased_asr_and_translate(client, "livehost:12:bbbbbb")
    _heartbeat("livehost:12:bbbbbb", 3)  # 刚报到过
    _heartbeat("livehost:12:bb", 100)  # 编号前缀相同的另一个（已中断）处理程序：不能误收
    plan_once()
    with session_scope() as db:
        assert db.get(WorkItem, asr_id).status == "leased" and db.get(WorkItem, tr_id).status == "leased"
    # 没有心跳记录的领取者（旧版本）：只按租约到期收回
    with session_scope() as db:
        db.execute(update(WorkItem).where(WorkItem.id == tr_id).values(lease_owner="oldversion:s0"))
    plan_once()
    with session_scope() as db:
        assert db.get(WorkItem, tr_id).status == "leased"


def test_two_workers_one_crashes_other_finishes(client):
    job_id, asr_id, tr_id = _leased_asr_and_translate(client, "a:1:aaaaaa")
    with session_scope() as db:
        db.execute(update(WorkItem).where(WorkItem.id == tr_id).values(status="dropped"))  # 只留识别在途
    _heartbeat("a:1:aaaaaa", 40)
    _heartbeat("w1", 1)
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "user"})
    fake = Fake()
    drive(fake)
    j = _status(client, job_id)
    assert j["status"] == "partial"  # 崩溃时在识别的那段是缺口
    with session_scope() as db:
        assert db.get(WorkItem, asr_id).status == "unknown"
        # 任何一段识别都不超过 1 次调用（不重复收费）
        assert all(s.attempts <= 1 for s in db.scalars(select(AsrSegment).where(AsrSegment.job_id == job_id)))
        assert db.scalar(select(func.count()).select_from(WorkItem).where(WorkItem.status.in_(E.ACTIVE))) == 0


def test_job_lease_of_crashed_worker_taken_over(client):
    """人工字幕路径：任务本身的租约（翻译调用时 400 秒）也按心跳收回"""
    login(client)
    job_id = _create(client, _video(client)).json()["job"]["id"]
    with session_scope() as db:
        db.execute(update(Job).values(lease_owner="gone:5:cccccc", lease_expires_at=utcnow() + timedelta(seconds=400), run_after=utcnow() - timedelta(seconds=1)))
    _heartbeat("gone:5:cccccc", 10)
    with session_scope() as db:
        assert worker.claim(db, "w2") is None  # 10 秒没报到：仍算活着
    with session_scope() as db:
        db.execute(update(WorkerHeartbeat).values(seen_at=text("now() - interval '31 seconds'")))
    with session_scope() as db:
        assert worker.claim(db, "w2") == job_id


def test_wrongly_judged_dead_worker_does_not_write_twice(client):
    """心跳写入失败被误判为中断：收回后原处理程序的结果只记用量、不写入"""
    job_id = _start_audio(client)
    Capture(client, job_id).send(talk(3))
    plan_once()
    owner = "slow:7:dddddd"
    base = Fake()

    def handler(req):
        # 调用进行中：心跳已 31 秒没更新，安排者收回了这项工作
        with session_scope() as db:
            db.execute(update(WorkerHeartbeat).values(seen_at=text("now() - interval '31 seconds'")))
        plan_once()
        return base.handler(req)

    _heartbeat(owner, 1)
    assert E.process_item(f"{owner}:s0", http_factory=lambda: httpx.Client(transport=httpx.MockTransport(handler)))
    with session_scope() as db:
        it = db.scalars(select(WorkItem).where(WorkItem.kind == "asr")).first()
        assert it.status == "unknown" and it.lease_owner is None  # 不是“done”：原处理程序没写入
        assert db.scalar(select(func.count()).select_from(UsageRecord).where(UsageRecord.job_id == job_id)) == 1  # 已发生的调用照记


def test_heartbeat_keeps_going_after_db_error(monkeypatch):
    calls = []

    def flaky(wid):
        calls.append(wid)
        if len(calls) == 1:
            raise RuntimeError("数据库暂时不可用")

    monkeypatch.setattr(worker, "beat", flaky)
    monkeypatch.setattr(get_settings(), "worker_heartbeat_s", 0.01)
    halt = threading.Event()
    t = threading.Thread(target=worker._heartbeat, args=("x:1:eeeeee", halt))
    t.start()
    threading.Event().wait(0.15)  # time.sleep 已被本文件的自动设置改为不等
    halt.set()
    t.join()
    assert len(calls) >= 3  # 失败后继续报到


def test_graceful_stop_finishes_calls_then_removes_heartbeat(monkeypatch):
    """正常停止：等执行槽手上的调用做完再退出，并删除自己的心跳。
    本项测执行槽方式（ISS-181 S1 起为过渡用的 worker_executor=threads）；执行器方式见 test_iss181_s1_worker"""
    s = get_settings()
    monkeypatch.setattr(s, "worker_executor", "threads")
    monkeypatch.setattr(s, "worker_slots", 1)
    monkeypatch.setattr(s, "worker_heartbeat_s", 0.05)
    seen: dict = {}
    done = threading.Event()
    started = threading.Event()

    def item(slot_id):
        if started.is_set():
            return False
        started.set()
        with session_scope() as db:
            seen["beating"] = db.scalar(select(func.count()).select_from(WorkerHeartbeat))
        threading.Event().wait(0.4)  # 一次调用进行中收到停止信号
        done.set()
        return True

    def one(wid, pipeline=None, **kw):
        if started.is_set() and "sent" not in seen:
            seen["sent"] = True
            seen["wid"] = wid
            os.kill(os.getpid(), signal.SIGTERM)
        return False

    monkeypatch.setattr(E, "process_item", item)
    monkeypatch.setattr(worker, "process_one", one)
    old = {sig: signal.getsignal(sig) for sig in (signal.SIGTERM, signal.SIGINT)}
    try:
        worker.run(idle_sleep=0.01)
    finally:
        for sig, h in old.items():
            signal.signal(sig, h)
    assert seen["beating"] == 1 and done.is_set()  # 调用做完才退出
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(WorkerHeartbeat)) == 0
    assert seen["wid"].count(":") == 2  # 主机:进程号:随机串


def test_past_latest_deletion_time_queued_segments_not_sent(client):
    """已切好、排队待识别的段：声音删除后不再送识别（不花钱），记为缺口（独立审查重要 1）"""
    job_id = _start_audio(client)
    Capture(client, job_id).send(talk(9))
    plan_once()
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(WorkItem).where(WorkItem.kind == "asr", WorkItem.status == "queued")) >= 2
        db.execute(update(TemporaryAsset).values(expires_at=utcnow() - timedelta(minutes=1)))
    worker.maintenance()
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "user"})
    fake = Fake()
    drive(fake)
    assert fake.asr_calls == []  # 没有发出识别调用
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(AsrSegment).where(AsrSegment.job_id == job_id, AsrSegment.status == "pending")) == 0
        assert db.scalar(select(func.count()).select_from(AsrSegment).where(AsrSegment.job_id == job_id, AsrSegment.status == "failed")) >= 2
        assert db.scalar(select(func.count()).select_from(UsageRecord).where(UsageRecord.job_id == job_id, UsageRecord.operation == "asr")) == 0
    assert _status(client, job_id)["status"] == "partial"


def test_crashed_worker_uncalled_asr_item_requeued(client):
    """领了识别工作、还没发出调用就崩溃：重新排队，照常识别（Plan 3.3）"""
    job_id = _start_audio(client, duration_ms=3_000)
    Capture(client, job_id).send(talk(3))
    plan_once()
    with session_scope() as db:
        iid = E.claim_item(db, "early:9:ffffff:s0")
    _heartbeat("early:9:ffffff", 31)
    plan_once()
    with session_scope() as db:
        it = db.get(WorkItem, iid)
        assert it.status == "queued" and it.lease_owner is None and it.attempts == 0
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "ended"})
    fake = Fake()
    drive(fake)
    assert fake.asr_calls and _status(client, job_id)["status"] == "completed"
