"""PLAN-015-v1-C1：处理程序卡住与已付费结果丢失（ISS-150 中 R-P2-9、10、11 与 P3“人工字幕路径转需要处理时译文被丢弃”）。

编号对应 Plan 第四节 T1–T11。全部用模拟模型服务（费用 0）：调用比租约长用本机真实连接（127.0.0.1 上的慢服务器，经放行表连接，
总时长上限只在真实连接上起作用），其余用 httpx.MockTransport。租约、超时在测试里临时调小。
"""

from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import threading
import time
from datetime import timedelta

import httpx
import pytest
from sqlalchemy import func, select, update

from tests import s3_plugin as P
from tests.conftest import ROOT, login
from tests.test_audio_path import Capture, Fake, _profiles, _wake, drive
from tests.test_audio_path import _start as _start_audio
from tests.test_audio_path import _video as _audio_video
from tests.test_engine import plan_once, talk
from tests.test_f09_3 import _audio_body, _post_job
from tests.test_human_path import FakeModel, _cues, _job, _translation_profile, _upload
from tests.test_human_path import _run as _run_human
from tests.test_human_path import _video as _human_video
from vco.adapters.http_call import guarded_transport
from vco.app.audio import audio_dir
from vco.app.common import utcnow
from vco.config import get_settings
from vco.db import session_scope
from vco.models import AsrSegment, Job, JobEvent, ProcessedInterval, SubtitleVersion, TranslatedCue, UsageRecord, WorkItem
from vco.worker import audio as A
from vco.worker import engine as E
from vco.worker import human
from vco.worker import main as worker


@pytest.fixture(autouse=True)
def _parallel(monkeypatch):
    monkeypatch.setattr(A, "SETTLE_S", 0.0)
    monkeypatch.setattr("vco.adapters.http_call.time.sleep", lambda s: None)
    P.LIVE.clear()
    yield
    P.LIVE.clear()


# ---------------- 辅助 ----------------


class SlowServer:
    """127.0.0.1 上的小 HTTP 服务器：等 delay_s 秒再正常回答（识别 / 翻译）。回答之前先执行 before_answer（如别的执行槽收回租约）。
    close() 时不再回答，并等所有连接处理完（免得测试结束后还在改数据库）。"""

    def __init__(self, delay_s: float, before_answer=None):
        self.delay_s, self.before_answer = delay_s, before_answer
        self.requests = 0
        self.closed = False
        self._stop = threading.Event()  # 不用 time.sleep：测试把 http_call.time.sleep（即 time.sleep）换成了不等待
        self._threads: list[threading.Thread] = []
        self.sock = socket.socket()
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(8)
        self.port = self.sock.getsockname()[1]
        threading.Thread(target=self._loop, daemon=True).start()

    def _loop(self):
        while True:
            try:
                conn, _ = self.sock.accept()
            except OSError:
                return
            t = threading.Thread(target=self._serve, args=(conn,), daemon=True)
            self._threads.append(t)
            t.start()

    def _serve(self, conn: socket.socket):
        try:
            buf = b""
            while b"\r\n\r\n" not in buf:
                buf += conn.recv(65536)
            head, body = buf.split(b"\r\n\r\n", 1)
            lines = head.decode("latin-1").split("\r\n")
            path = lines[0].split(" ")[1]
            size = next((int(x.split(":", 1)[1]) for x in lines[1:] if x.lower().startswith("content-length:")), 0)
            while len(body) < size:
                body += conn.recv(65536)
            self.requests += 1
            self._stop.wait(self.delay_s)
            if self.closed:
                return
            if self.before_answer:
                self.before_answer()
            if path.endswith("/audio/transcriptions"):
                out = {"text": "", "language": "english", "segments": [{"start": 0.0, "end": 1.5, "text": "Hello there."}]}
            else:
                items = json.loads(json.loads(body)["messages"][-1]["content"])["items"]
                content = json.dumps({"items": [{"id": i["id"], "text": "译" + i["text"]} for i in items]}, ensure_ascii=False)
                out = {"choices": [{"message": {"content": content}}], "usage": {"prompt_tokens": 10, "completion_tokens": 8}}
            data = json.dumps(out).encode()
            conn.sendall(f"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {len(data)}\r\n\r\n".encode() + data)
        except OSError:
            pass
        finally:
            conn.close()

    def factory(self, read_s: float = 10.0):
        port = self.port

        class ToLocal(httpx.BaseTransport):
            """请求地址（配置里的 https 地址）改连本机慢服务器；仍经过防内网检查与总时长上限（只放行这一个端口）"""

            def __init__(self):
                self.inner = guarded_transport(exempt={("127.0.0.1", port)})

            def handle_request(self, request):
                request.url = request.url.copy_with(scheme="http", host="127.0.0.1", port=port)
                return self.inner.handle_request(request)

            def close(self):
                self.inner.close()

        return lambda: httpx.Client(timeout=httpx.Timeout(read_s, connect=1.0), follow_redirects=False, trust_env=False, transport=ToLocal())

    def close(self):
        self.closed = True
        self._stop.set()
        self.sock.close()
        for t in list(self._threads):
            t.join(10)


def _short_lease(monkeypatch, lease_s: float = 2.0, margin_s: float = 1.0) -> None:
    monkeypatch.setattr(A, "ASR_LEASE_S", lease_s)
    monkeypatch.setattr(human, "CALL_LEASE_S", lease_s)
    monkeypatch.setattr(human, "CALL_MARGIN_S", margin_s, raising=False)


def _usage(op: str) -> list[str]:
    with session_scope() as db:
        return list(db.scalars(select(UsageRecord.outcome).where(UsageRecord.operation == op).order_by(UsageRecord.id)).all())


def _items(kind: str, status: str | None = None) -> list[int]:
    with session_scope() as db:
        q = select(WorkItem.id).where(WorkItem.kind == kind)
        if status:
            q = q.where(WorkItem.status == status)
        return list(db.scalars(q.order_by(WorkItem.id)).all())


def _expire_leases() -> None:
    """模拟时间过去：所有租约到期（改前代码靠这个收回出错的工作）"""
    past = utcnow() - timedelta(seconds=1)
    with session_scope() as db:
        db.execute(update(Job).where(Job.lease_owner.is_not(None)).values(lease_expires_at=past))
        db.execute(update(WorkItem).where(WorkItem.status == "leased").values(lease_expires_at=past))


def _gaps(job_id: str, stage: str) -> int:
    with session_scope() as db:
        return db.scalar(select(func.count()).select_from(ProcessedInterval).where(ProcessedInterval.job_id == job_id, ProcessedInterval.stage == stage, ProcessedInterval.result_type == "gap")) or 0


def _speech(db, job_id: str) -> list[str]:
    """送识别的段（不算结尾的静音段）的状态"""
    return [s.status for s in db.scalars(select(AsrSegment).where(AsrSegment.job_id == job_id, AsrSegment.status != "silent").order_by(AsrSegment.id))]


def _job_row(job_id: str) -> tuple[str, str | None]:
    with session_scope() as db:
        j = db.get(Job, job_id)
        return j.status, j.error_code


class Boom:
    """替换某个步骤：前 fail_at 里列出的第几次调用（从 1 起）报意外错误，其余调用原来的函数"""

    def __init__(self, real, fail_at=None):
        self.real, self.fail_at, self.calls = real, fail_at, 0

    def __call__(self, *a, **kw):
        self.calls += 1
        if self.fail_at is None or self.calls in self.fail_at:
            raise RuntimeError("意外错误（测试注入）")
        return self.real(*a, **kw)


# ---------------- T1、T2 调用不会比租约长（R-P2-9） ----------------


def _asr_queued(client) -> str:
    job_id = _start_audio(client, duration_ms=12_000)
    Capture(client, job_id).send(talk(3))
    plan_once()
    assert len(_items("asr", "queued")) == 1
    return job_id


def test_t1_asr_call_longer_than_lease_ends_within_lease(client, monkeypatch):
    """识别服务一直不回（请求等待时间比租约长）：整次调用在租约内结束，记“可能收费”和缺口；不会出现“已收费的结果回来却被丢弃”"""
    job_id = _asr_queued(client)
    _short_lease(monkeypatch)
    srv = SlowServer(3.0, before_answer=plan_once)  # 回答时租约已到期：别的执行槽这时收回
    t0 = time.monotonic()
    try:
        E.process_item("w1:s0", http_factory=srv.factory())
    finally:
        elapsed = time.monotonic() - t0
        srv.close()
    assert elapsed < A.ASR_LEASE_S, elapsed
    assert _usage("asr") == ["unknown"]  # 改前：["ok"]（结果回来了，但已被收回、丢弃）
    with session_scope() as db:
        assert _speech(db, job_id) == ["unknown"]
    assert _gaps(job_id, "transcribed") == 1


def test_t1_asr_answer_within_limit_is_saved(client, monkeypatch):
    """在上限内回来的结果照常保存"""
    job_id = _asr_queued(client)
    _short_lease(monkeypatch)
    srv = SlowServer(0.2)
    try:
        E.process_item("w1:s0", http_factory=srv.factory())
    finally:
        srv.close()
    assert _usage("asr") == ["ok"]
    with session_scope() as db:
        assert _speech(db, job_id) == ["done"]
    assert _gaps(job_id, "transcribed") == 0


def test_t2_audio_path_translate_longer_than_lease(client, monkeypatch):
    job_id = _asr_queued(client)
    E.process_item("w1:s0", http_factory=Fake().factory())  # 识别
    plan_once()  # 排翻译
    assert len(_items("translate", "queued")) == 1
    _short_lease(monkeypatch)
    srv = SlowServer(3.0, before_answer=plan_once)
    t0 = time.monotonic()
    try:
        E.process_item("w1:s0", http_factory=srv.factory())
    finally:
        elapsed = time.monotonic() - t0
        srv.close()
    assert elapsed < human.CALL_LEASE_S, elapsed
    assert _usage("translate") == ["unknown"]
    assert srv.requests == 1  # 不重发
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(TranslatedCue).where(TranslatedCue.finalized.is_(True))) == 0
        assert int((db.get(SubtitleVersion, db.get(Job, job_id).version_id).generation_metadata or {}).get("failed_cues", 0)) >= 1


def test_t2_human_path_translate_longer_than_lease(client, monkeypatch):
    login(client)
    pid = _translation_profile(client)
    job_id = _job(client, _human_video(client), pid)
    worker.process_one("w1")
    _upload(client, job_id, _cues(5))
    _short_lease(monkeypatch)

    def takeover():  # 租约到期后另一个处理程序接手
        _wake()
        worker.process_one("w2", http_factory=FakeModel().factory())

    srv = SlowServer(3.0, before_answer=takeover)
    elapsed = 0.0
    try:
        for _ in range(5):
            _wake()
            t0 = time.monotonic()
            worker.process_one("w1", http_factory=srv.factory())
            if srv.requests:
                elapsed = time.monotonic() - t0
                break
    finally:
        srv.close()
    assert srv.requests == 1
    assert elapsed < human.CALL_LEASE_S, elapsed
    assert _usage("translate") == ["unknown"]
    _run_human(FakeModel())
    status, _ = _job_row(job_id)
    assert status == "failed"  # 5 句都结果不确定：记为没翻译成功，不再发


# ---------------- T3、T4 工作项意外出错（R-P2-10） ----------------


@pytest.mark.worker_errors_expected
def test_t3_item_prepare_keeps_failing_gives_up_after_limit(client, monkeypatch):
    job_id = _start_audio(client, duration_ms=12_000)
    Capture(client, job_id).send(talk(3))
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "ended"})
    plan_once()
    boom = Boom(E._prepare_asr)
    monkeypatch.setattr(E, "_prepare_asr", boom)
    fake = Fake()
    for _ in range(8):
        _wake()
        _expire_leases()
        plan_once()
        E.process_item("w1:s0", http_factory=fake.factory())
    assert boom.calls == get_settings().worker_item_error_limit
    drive(fake)
    assert fake.asr_calls == []
    assert _gaps(job_id, "transcribed") == 1
    status, _ = _job_row(job_id)
    assert status in ("partial", "failed"), status  # 任务能结束（改前一直“运行中”）


@pytest.mark.worker_errors_expected
def test_t3_item_error_waits_before_retry(client, monkeypatch):
    """出错后不立即再做：约 worker_error_wait_s 后再试"""
    _asr_queued(client)
    monkeypatch.setattr(E, "_prepare_asr", Boom(E._prepare_asr))
    E.process_item("w1:s0", http_factory=Fake().factory())
    with session_scope() as db:
        it = db.scalars(select(WorkItem).where(WorkItem.kind == "asr")).one()
        assert it.status == "queued" and it.lease_owner is None
        wait = (it.not_before - utcnow()).total_seconds()
        assert get_settings().worker_error_wait_s - 5 < wait <= get_settings().worker_error_wait_s, wait


@pytest.mark.worker_errors_expected
def test_t4_item_save_error_keeps_usage_and_does_not_resend(client, monkeypatch):
    job_id = _asr_queued(client)
    monkeypatch.setattr(E, "_apply_asr", Boom(E._apply_asr, fail_at={1}))
    fake = Fake()
    E.process_item("w1:s0", http_factory=fake.factory())
    assert _usage("asr") == ["ok"]  # 改前：保存与记用量一起回滚，没有用量记录
    with session_scope() as db:
        assert _speech(db, job_id) == ["unknown"]
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "ended"})
    drive(fake)
    assert len(fake.asr_calls) == 1  # 不再发
    assert _gaps(job_id, "transcribed") == 1


@pytest.mark.worker_errors_expected
def test_t3_item_errors_reset_after_success(client, monkeypatch):
    """审查低 1：出错 2 次后准备正常一次，连续出错次数清零"""
    _asr_queued(client)
    monkeypatch.setattr(E, "_prepare_asr", Boom(E._prepare_asr, fail_at={1, 2}))
    fake = Fake()
    for _ in range(3):
        _wake()
        E.process_item("w1:s0", http_factory=fake.factory())
    with session_scope() as db:
        it = db.scalars(select(WorkItem).where(WorkItem.kind == "asr")).one()
        assert it.status == "done" and it.errors == 0
    assert len(fake.asr_calls) == 1


@pytest.mark.worker_errors_expected
def test_t3_asr_requeued_after_rate_limit_is_not_treated_as_sent(client, monkeypatch):
    """审查低 3：识别被限流放回队列（没有被处理）后，准备时出错仍按“没发出”稍后再试，不记缺口"""
    job_id = _asr_queued(client)
    fake = Fake(asr_plan=[httpx.Response(429, json={})])
    E.process_item("w1:s0", http_factory=fake.factory())
    with session_scope() as db:
        it = db.scalars(select(WorkItem).where(WorkItem.kind == "asr")).one()
        assert it.status == "queued" and it.attempts == 0  # 改前：attempts 仍是 1
    monkeypatch.setattr(E, "_prepare_asr", Boom(E._prepare_asr, fail_at={1}))
    _wake()
    E.process_item("w1:s0", http_factory=fake.factory())
    with session_scope() as db:
        assert db.scalars(select(WorkItem.status).where(WorkItem.kind == "asr")).one() == "queued"
    assert _gaps(job_id, "transcribed") == 0


@pytest.mark.worker_errors_expected
def test_t3_item_error_after_job_stopped_is_dropped(client, monkeypatch):
    """审查低 4：任务已停止（不收尾）时准备出错：这一项作废，不放回队列"""
    job_id = _asr_queued(client)

    def stop_then_fail(*a, **kw):
        with session_scope() as db:
            db.execute(update(Job).where(Job.id == job_id).values(status="cancelled"))
        raise RuntimeError("意外错误（测试注入）")

    monkeypatch.setattr(E, "_prepare_asr", stop_then_fail)
    E.process_item("w1:s0", http_factory=Fake().factory())
    with session_scope() as db:
        assert db.scalars(select(WorkItem.status).where(WorkItem.kind == "asr")).one() == "dropped"


# ---------------- T5、T6 任务意外出错（R-P2-10） ----------------


def _rounds(n: int, factory=None) -> None:
    """每轮之前模拟过了出错后的等待（30 秒）"""
    for _ in range(n):
        _wake()
        _expire_leases()
        with session_scope() as db:
            db.execute(update(Job).values(error_retry_at=None))
        worker.process_one("w1", http_factory=factory)


@pytest.mark.worker_errors_expected
def test_t5_audio_job_planning_keeps_failing_stops(client, monkeypatch):
    job_id = _start_audio(client, duration_ms=12_000)
    Capture(client, job_id).send(talk(3))
    plan_once()  # 切段、排好识别
    assert _items("asr", "queued")
    assert audio_dir(job_id).exists()
    boom = Boom(E.plan_job)
    monkeypatch.setattr(E, "plan_job", boom)
    _rounds(8)
    limit = get_settings().worker_job_error_limit
    assert boom.calls == limit
    assert _job_row(job_id) == ("failed", "job.internal_error")
    with session_scope() as db:
        job = db.get(Job, job_id)
        assert db.get(SubtitleVersion, job.version_id).status == "partial"
        assert db.scalar(select(func.count()).select_from(WorkItem).where(WorkItem.job_id == job_id, WorkItem.status.in_(("queued", "leased")))) == 0
        assert "job.failed" in [e.type for e in db.scalars(select(JobEvent).where(JobEvent.job_id == job_id))]
    assert not audio_dir(job_id).exists()
    assert client.get(f"/api/v1/jobs/{job_id}").json()["error_code"] == "job.internal_error"
    # 名额释放：可以开新任务
    vid = _audio_video(client, vid="bbbbbbbbbbb")
    assert _post_job(client, _audio_body(vid, _profiles_of(client)), "key-c1-t5-new").status_code == 201


@pytest.mark.worker_errors_expected
def test_t5_error_wait_not_shortened_by_uploads(client, monkeypatch):
    """审查中 1：出错后约 30 秒内不再试，上传声音（把 run_after 改回“现在”）也不提前"""
    job_id = _start_audio(client, duration_ms=60_000)
    cap = Capture(client, job_id)
    cap.send(talk(3))
    boom = Boom(E.plan_job)
    monkeypatch.setattr(E, "plan_job", boom)
    _wake()
    worker.process_one("w1")
    assert boom.calls == 1
    for _ in range(5):
        cap.send(talk(3))  # 上传声音
        worker.process_one("w1")
    assert boom.calls == 1 and _job_row(job_id)[0] == "running"  # 改前：5 次出错在几秒内就停了
    with session_scope() as db:
        job = db.get(Job, job_id)
        wait = (job.error_retry_at - utcnow()).total_seconds()
        assert get_settings().worker_error_wait_s - 5 < wait <= get_settings().worker_error_wait_s, wait
        db.execute(update(Job).where(Job.id == job_id).values(error_retry_at=utcnow() - timedelta(seconds=1)))
    worker.process_one("w1")
    assert boom.calls == 2


@pytest.mark.worker_errors_expected
def test_t5_failure_while_recording_error_falls_back_to_lease(client, monkeypatch):
    """Plan 第六节：记录出错次数时数据库报错——照旧只记日志、靠租约到期收回（与改前相同）"""
    job_id = _start_audio(client, duration_ms=12_000)
    Capture(client, job_id).send(talk(3))
    monkeypatch.setattr(E, "plan_job", Boom(E.plan_job))

    def db_down(*a, **kw):
        raise RuntimeError("数据库报错（测试注入）")

    monkeypatch.setattr(worker, "_job_error", db_down)
    _wake()
    with pytest.raises(RuntimeError):
        worker.process_one("w1")  # 由处理程序主循环记日志后继续（run 的 except）
    with session_scope() as db:
        job = db.get(Job, job_id)
        assert job.lease_owner == "w1" and job.status == "running" and job.error_streak == 0  # 租约到期后再被领取


@pytest.mark.worker_errors_expected
def test_t5_stop_on_errors_while_draining(client, monkeypatch):
    """stop_on_errors 收尾中的分支：停止后收尾时连续出错——结束收尾，状态仍是“已停止”，排队工作与声音作废"""
    job_id = _start_audio(client, duration_ms=12_000)
    Capture(client, job_id).send(talk(6))
    plan_once()
    assert client.post(f"/api/v1/jobs/{job_id}/cancel").json()["status"] == "cancelled"
    monkeypatch.setattr(E, "plan_job", Boom(E.plan_job))
    _rounds(8)
    with session_scope() as db:
        job = db.get(Job, job_id)
        assert job.status == "cancelled" and job.capture["drain"] is False
        assert db.scalar(select(func.count()).select_from(WorkItem).where(WorkItem.job_id == job_id, WorkItem.status.in_(("queued", "leased")))) == 0
    assert not audio_dir(job_id).exists()
    assert worker.process_one("w1") is False  # 不再被领取


def test_t5_stop_on_errors_blocked_job(client):
    """stop_on_errors“需要处理”的分支：只能转为停止，原因 job.internal_error"""
    login(client)
    pid = _translation_profile(client)
    job_id = _job(client, _human_video(client), pid)
    worker.process_one("w1")
    _upload(client, job_id, _cues(5))
    assert client.delete(f"/api/v1/model-profiles/{pid}/key").status_code == 200
    assert _job_row(job_id)[0] == "blocked_configuration"
    with session_scope() as db:
        worker.stop_on_errors(db, db.get(Job, job_id))
    assert _job_row(job_id) == ("cancelled", "job.internal_error")


def _profiles_of(client):
    items = client.get("/api/v1/model-profiles").json()["items"]
    return next(p["id"] for p in items if p["purpose"] == "translation"), next(p["id"] for p in items if p["purpose"] == "asr")


@pytest.mark.worker_errors_expected
def test_t5_human_job_planning_keeps_failing_stops(client, monkeypatch):
    login(client)
    pid = _translation_profile(client)
    job_id = _job(client, _human_video(client), pid)
    worker.process_one("w1")
    _upload(client, job_id, _cues(5))
    boom = Boom(human.plan_batch)
    monkeypatch.setattr(human, "plan_batch", boom)
    fake = FakeModel()
    _rounds(8, fake.factory())
    assert boom.calls == get_settings().worker_job_error_limit
    assert _job_row(job_id) == ("failed", "job.internal_error")
    assert fake.calls == []


@pytest.mark.worker_errors_expected
def test_t6_occasional_error_resets_count(client, monkeypatch):
    """出错 4 次后正常一次，再出错 4 次：任务不停止，之后正常完成"""
    job_id = _start_audio(client, duration_ms=12_000)
    Capture(client, job_id).send(talk(3))
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "ended"})
    boom = Boom(E.plan_job, fail_at={1, 2, 3, 4, 6, 7, 8, 9})
    monkeypatch.setattr(E, "plan_job", boom)
    _rounds(9)
    assert boom.calls == 9
    assert _job_row(job_id)[0] == "running"
    with session_scope() as db:
        db.execute(update(Job).values(error_retry_at=None))  # 过了出错后的等待
    fake = Fake()
    drive(fake)
    assert _job_row(job_id) == ("partial", None)  # 正常结束（12 秒的视频只录了 3 秒，所以是部分），不是因出错停止
    assert fake.asr_calls and _gaps(job_id, "transcribed") == 0


# ---------------- T7、T8 收尾期间接着生成（R-P2-11） ----------------


def _drain_then_continue(client) -> tuple[str, str, str]:
    """第一次任务录 0–9 秒后停止（还在收尾，一段都没识别）；马上接着生成，又录 0–9 秒。返回（第一次, 第二次, 字幕）"""
    login(client)
    profiles = _profiles(client)
    vid = _audio_video(client, duration_ms=30_000)
    first = _post_job(client, _audio_body(vid, profiles), "key-c1-a-001").json()["job"]["id"]
    worker.process_one("w1")
    Capture(client, first).send(talk(9))
    assert client.post(f"/api/v1/jobs/{first}/cancel").json()["status"] == "cancelled"
    ver = client.get(f"/api/v1/jobs/{first}").json()["version_id"]
    r = _post_job(client, _audio_body(vid, profiles, continue_version_id=ver), "key-c1-a-002")
    assert r.status_code == 201, r.text  # 收尾期间仍允许接着生成（Q5 A：界面不变）
    second = r.json()["job"]["id"]
    worker.process_one("w1")
    Capture(client, second).send(talk(9))
    client.post(f"/api/v1/jobs/{second}/capture-end", json={"reason": "closed"})
    return first, second, ver


def _done_ranges(job_id: str) -> list[tuple[int, int]]:
    with session_scope() as db:
        return [(s.media_start_ms, s.media_end_ms) for s in db.scalars(select(AsrSegment).where(AsrSegment.job_id == job_id, AsrSegment.status == "done").order_by(AsrSegment.id))]


def test_t7_continue_during_drain_does_not_recognize_twice(client):
    first, second, _ver = _drain_then_continue(client)
    fake = Fake()
    drive(fake)
    a, b = _done_ranges(first), _done_ranges(second)
    assert a, a
    assert b == [], b  # 改前：第二次把 0–9 秒又送识别了一遍
    assert len(fake.asr_calls) == len(a)
    assert _job_row(second)[0] in ("partial", "completed")
    with session_scope() as db:
        assert db.get(Job, first).capture["drain"] is False


def test_t7_second_job_waits_while_first_drains(client):
    """收尾没结束时，接着生成的任务照常接收声音、先不切段送识别"""
    first, second, _ver = _drain_then_continue(client)
    for _ in range(3):
        _wake()
        with session_scope() as db:
            db.execute(update(Job).where(Job.id == first).values(run_after=utcnow() + timedelta(hours=1)))  # 第一次的收尾暂时不做
        worker.process_one("w1")
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(AsrSegment).where(AsrSegment.job_id == second)) == 0
        assert db.get(Job, second).status == "running"


def test_t8_waits_at_most_configured_time(client, monkeypatch, caplog):
    """收尾一直不结束：最多等设置的时间，之后照常开始，并记日志"""
    monkeypatch.setattr(get_settings(), "continue_drain_wait_s", 0.0)
    first, second, _ver = _drain_then_continue(client)
    for _ in range(3):
        _wake()
        with session_scope() as db:
            db.execute(update(Job).where(Job.id == first).values(run_after=utcnow() + timedelta(hours=1)))  # 第一次的收尾暂时不做
        worker.process_one("w1")
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(AsrSegment).where(AsrSegment.job_id == second)) > 0
    assert any("照常开始" in r.getMessage() and second in r.getMessage() for r in caplog.records)


def test_t7_two_draining_continue_jobs_do_not_wait_for_each_other(client):
    """审查中 2：A 是接着生成的任务、停止后在收尾；又接着生成了 B、很快也停止（也在收尾）。A 不等比它晚建的 B，照常处理完；
    B 等 A 收尾结束后跳过已识别部分"""
    login(client)
    profiles = _profiles(client)
    vid = _audio_video(client, duration_ms=30_000)
    fake = Fake()
    first = _post_job(client, _audio_body(vid, profiles), "key-c1-d-001").json()["job"]["id"]
    worker.process_one("w1")
    Capture(client, first, media_ms=20_000).send(talk(3))
    client.post(f"/api/v1/jobs/{first}/capture-end", json={"reason": "closed"})
    drive(fake)
    ver = client.get(f"/api/v1/jobs/{first}").json()["version_id"]
    jobs = []
    for key in ("key-c1-d-002", "key-c1-d-003"):
        r = _post_job(client, _audio_body(vid, profiles, continue_version_id=ver), key)
        assert r.status_code == 201, r.text
        jid = r.json()["job"]["id"]
        worker.process_one("w1")
        Capture(client, jid).send(talk(9))
        assert client.post(f"/api/v1/jobs/{jid}/cancel").json()["status"] == "cancelled"
        jobs.append(jid)
    a, b = jobs
    for _ in range(3):  # 只安排 A
        _wake()
        with session_scope() as db:
            db.execute(update(Job).where(Job.id == b).values(run_after=utcnow() + timedelta(hours=1)))
        worker.process_one("w1")
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(AsrSegment).where(AsrSegment.job_id == a)) > 0  # 改前：0（等着 B）
    calls = len(fake.asr_calls)
    drive(fake)
    assert _done_ranges(b) == []  # B 没有把 A 已识别的 0–9 秒再送一次
    assert len(fake.asr_calls) - calls == len(_done_ranges(a))


# ---------------- T9 人工字幕路径调用途中转为“需要处理”（P3） ----------------


def test_t9_human_path_blocked_during_call_keeps_paid_translation(client):
    login(client)
    pid = _translation_profile(client)
    job_id = _job(client, _human_video(client), pid)
    worker.process_one("w1")
    _upload(client, job_id, _cues(5))

    def delete_key_then_answer(it):
        if it["id"] == "s1":
            assert client.delete(f"/api/v1/model-profiles/{pid}/key").status_code == 200  # 调用期间删除正在用的密钥
        return "译" + it["text"]

    _run_human(FakeModel(plan=[delete_key_then_answer]))
    assert _job_row(job_id)[0] == "blocked_configuration"
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(TranslatedCue).where(TranslatedCue.finalized.is_(True))) == 5  # 改前 0
        assert db.scalar(select(func.count()).select_from(UsageRecord)) == 1


def test_t9_cancel_during_call_still_discards(client):
    """调用途中点停止：仍只记用量、不保存（不变）"""
    login(client)
    pid = _translation_profile(client)
    job_id = _job(client, _human_video(client), pid)
    worker.process_one("w1")
    _upload(client, job_id, _cues(5))

    def cancel_then_answer(it):
        if it["id"] == "s1":
            client.post(f"/api/v1/jobs/{job_id}/cancel")
        return "译" + it["text"]

    _run_human(FakeModel(plan=[cancel_then_answer]))
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(TranslatedCue)) == 0


# ---------------- T10 迁移、T11 文字 ----------------


def test_t10_migration_down_and_up():
    db = "vco_test_mig_c1"
    url = f"postgresql+psycopg://vco:vco-dev-only@127.0.0.1:5432/{db}"
    subprocess.run(["dropdb", "--if-exists", db], check=True)
    subprocess.run(["createdb", "-O", "vco", db], check=True)
    env = {**os.environ, "VCO_DATABASE_URL": url}
    psql = lambda q: subprocess.run(["psql", "-d", db, "-v", "ON_ERROR_STOP=1", "-Atc", q], check=True, capture_output=True, text=True).stdout.strip()  # noqa: E731
    alembic = lambda *a: subprocess.run([sys.executable, "-m", "alembic", *a], cwd=ROOT, env=env, check=True, capture_output=True)  # noqa: E731
    cols = "select count(*) from information_schema.columns where (table_name, column_name) in (('jobs', 'error_streak'), ('jobs', 'error_retry_at'), ('work_items', 'errors'))"
    try:
        alembic("upgrade", "f2b4d6a8c0e3")
        # 升级前已有的任务与工作项（有数据的库上升级）
        psql("insert into users (id) values ('u1')")
        psql("insert into videos (id, platform, platform_video_id, canonical_url) values ('v1', 'youtube', 'aaaaaaaaaaa', 'https://www.youtube.com/watch?v=aaaaaaaaaaa')")
        psql("insert into subtitle_versions (id, owner_id, video_id, source_language, target_language, domain_id, domain_hash, status) values ('s1', 'u1', 'v1', 'en', 'zh-Hans', 'general', 'h', 'partial')")
        psql("insert into jobs (id, owner_id, video_id, version_id, mode, source_policy, status, config_snapshot, idempotency_key, request_hash) values ('j1', 'u1', 'v1', 's1', 'generate', 'auto', 'partial', '{}', 'k', 'h')")
        psql("insert into work_items (job_id, kind) values ('j1', 'asr')")
        alembic("upgrade", "head")
        assert psql(cols) == "3"
        assert psql("select error_retry_at is null from jobs") == "t"
        assert psql("select error_streak from jobs") == "0" and psql("select errors from work_items") == "0"
        alembic("downgrade", "f2b4d6a8c0e3")
        assert psql(cols) == "0"
        alembic("upgrade", "head")
        assert psql(cols) == "3"
    finally:
        subprocess.run(["dropdb", "--if-exists", db], check=True)


def test_t11_internal_error_text_in_three_languages():
    i18n = ROOT.parent.parent / "packages" / "i18n" / "src"
    want = {
        "zh": "处理时多次出错，已自动停止；已生成的字幕已保存。",
        "en": "Processing kept failing, so this task was stopped automatically. Subtitles generated so far have been saved.",
        "ja": "処理中にエラーが続いたため、自動的に停止しました。生成済みの字幕は保存されています。",
    }
    for lang, text in want.items():
        assert json.loads((i18n / f"{lang}.json").read_text(encoding="utf-8"))["job_error.job.internal_error"] == text


def test_settings_defaults():
    """Plan 第二节：上限与等待只在设置里定义一处"""
    s = get_settings()
    assert (s.worker_item_error_limit, s.worker_job_error_limit, s.worker_error_wait_s, s.continue_drain_wait_s) == (3, 5, 30.0, 300.0)
    assert human.CALL_MARGIN_S == 20 and E.DRAIN_WAIT_LOG_S == 5

