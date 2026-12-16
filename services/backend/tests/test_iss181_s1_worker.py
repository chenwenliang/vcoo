"""ISS-181 S1.3 / S1.4（PLAN-025-v4-S1 D2、D4、第三节异常矩阵）：处理程序的执行器。

- 有字幕视频：主循环选好一批交给执行器后马上去安排别的任务；几个任务的调用同时进行；同一任务仍一次一批、IN_FLIGHT 规则不变。
- 没字幕视频：执行器按原规则领取工作项（每个用户模型的同时数量），同时在途不超过上限。
- 异步调用（human.acall / audio.acall_asr）与同步版结果相同。
- 正常停止：手上的调用做完、结果写入再退出；执行器线程意外退出：处理程序报错退出、不删心跳（别的处理程序按崩溃规则收回）。
- 保存出错、调用期间租约被他人接手、新旧两种方式同库运行。
模型调用用 httpx.MockTransport 模拟（不访问外部服务），结果为模拟。
"""

from __future__ import annotations

import asyncio
import json
import threading
import time
from datetime import timedelta

import httpx
import pytest
from sqlalchemy import func, select, update

from tests.conftest import login, new_client
from tests.test_audio_path import Capture, Fake, _start, speech
from tests.test_engine import _parallel  # noqa: F401（不等真实时间、按音量切段）
from tests.test_human_path import FakeModel, _job, _translation_profile, _upload, _video
from vco.adapters import asr
from vco.app.common import utcnow
from vco.config import Settings, get_settings
from vco.db import get_engine, session_scope
from vco.domain import translation as T
from vco.models import AsrSegment, Job, ProcessedInterval, TranslatedCue, UsageRecord, WorkerHeartbeat, WorkItem
from vco.worker import audio as A
from vco.worker import engine as E
from vco.worker import executor as X
from vco.worker import human
from vco.worker import main as worker


class Gate:
    """异步假服务：每次调用先等放行（或等 delay 秒）再按 inner(req) 回答；记下同时在等的个数（总的、按文字前缀分的）"""

    def __init__(self, inner, delay: float | None = None):
        self.inner, self.delay = inner, delay
        self.open = threading.Event()
        self.lock = threading.Lock()
        self.waiting, self.peak, self.by_key, self.peak_key = 0, 0, {}, {}

    @staticmethod
    def _key(req: httpx.Request) -> str:
        if req.url.path.endswith("/chat/completions"):
            items = json.loads(json.loads(req.content)["messages"][-1]["content"]).get("items") or [{}]
            return str(items[0].get("text", ""))[:2]
        return "asr"

    async def handler(self, req: httpx.Request) -> httpx.Response:
        await req.aread()
        k = self._key(req)
        with self.lock:
            self.waiting += 1
            self.peak = max(self.peak, self.waiting)
            self.by_key[k] = self.by_key.get(k, 0) + 1
            self.peak_key[k] = max(self.peak_key.get(k, 0), self.by_key[k])
        try:
            if self.delay is not None:
                await asyncio.sleep(self.delay)
            else:
                while not self.open.is_set():
                    await asyncio.sleep(0.01)
        finally:
            with self.lock:
                self.waiting -= 1
                self.by_key[k] -= 1
        return self.inner(req)

    def factory(self):
        return lambda: httpx.AsyncClient(transport=httpx.MockTransport(self.handler))


def _wait(cond, timeout=10.0, what="condition"):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if cond():
            return
        time.sleep(0.02)
    raise AssertionError(f"timed out waiting for {what}")


@pytest.fixture
def executors():
    made: list[X.Executor] = []

    def make(owner="W", **kw) -> X.Executor:
        kw.setdefault("max_inflight", 50)
        kw.setdefault("db_threads", 4)
        ex = X.Executor(owner, **kw)
        ex.start()
        made.append(ex)
        return ex

    yield make
    for ex in made:
        ex.stop()


def _caption_jobs(app, n: int, sentences: int = 20) -> list[str]:
    """n 个用户各一个有字幕任务（每人同时只能有 1 个），文字前缀 U0 / U1 …，已上传字幕"""
    ids = []
    for u in range(n):
        c = new_client(app)
        login(c, f"u{u}@example.com")
        pid = _translation_profile(c)
        job_id = _job(c, _video(c, f"vid{u:08d}"[:11]), pid, key=f"key-s1-user-{u}")
        cues = [{"start_ms": i * 2000, "end_ms": i * 2000 + 1900, "text": f"U{u} sentence {i}."} for i in range(sentences)]
        assert _upload(c, job_id, cues).json()["accepted"]
        ids.append(job_id)
    for _ in range(n):  # 配置检查 → running（不调用模型）
        assert worker.process_one("W")
    return ids


def _translated(job_id: str) -> int:
    with session_scope() as db:
        job = db.get(Job, job_id)
        return db.scalar(select(func.count()).select_from(TranslatedCue).where(TranslatedCue.version_id == job.version_id)) or 0


def _job_row(job_id: str) -> Job:
    with session_scope() as db:
        return db.get(Job, job_id)


def _submit(ex: X.Executor):
    return worker.batch_submitter(ex, "W")


# ---------------- 异步调用与同步版相同 ----------------


def _plan(batch_n=3) -> human.Plan:
    batch = [T.Sentence(f"s{i + 1}", (T.Cue(f"c{i}", i * 1000, i * 1000 + 900, f"Sentence {i} here."),)) for i in range(batch_n)]
    return human.Plan("job_x", "owner_x", "prof_x", "openai_compatible", "https://api.example.com/v1", "m", "k", batch, ["before."], "zh-Hans", "general", None)


@pytest.mark.parametrize(
    "plan_actions",
    [
        lambda: [],
        lambda: ["bad", None],  # 第一次回答不合格：小批重新请求一次
        lambda: ["bad", "bad"],
        lambda: ["timeout"],
        lambda: [httpx.Response(401, json={})],
        lambda: [httpx.Response(429, headers={"retry-after": "4"}, json={"error": {"code": "rate_limit_exceeded"}})],
        lambda: [lambda it: it["text"]],  # 原样照抄（没翻译）
    ],
)
def test_acall_same_as_call(plan_actions):
    """每次都新建回答（同一个回答对象不能给两种连接各用一次）"""
    sync = human.call(_plan(), httpx.Client(transport=httpx.MockTransport(FakeModel(plan=plan_actions()).handler)))

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(FakeModel(plan=plan_actions()).handler)) as http:
            return await human.acall(_plan(), http)

    assert asyncio.run(go()) == sync


def test_acall_punct_same_as_call():
    plan = human.PunctPlan("job_x", "owner_x", "prof_x", "openai_compatible", "https://api.example.com/v1", "m", "k", "trk", 0, "pun_1", [("c1", "hello there"), ("c2", "how are you")], "en")

    def handler(req):
        content = json.dumps({"lines": [{"id": "c1", "text": "Hello there."}, {"id": "c2", "text": "How are you?"}]})
        return httpx.Response(200, json={"choices": [{"message": {"content": content}}], "usage": {"prompt_tokens": 3}})

    sync = human.call(plan, httpx.Client(transport=httpx.MockTransport(handler)))

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
            return await human.acall(plan, http)

    assert asyncio.run(go()) == sync and sync.texts is not None


@pytest.mark.parametrize("asr_plan", [lambda: [], lambda: ["timeout"], lambda: [httpx.Response(429, json={"error": {"code": "rate_limit_exceeded"}})], lambda: [httpx.Response(500)]])
def test_acall_asr_same_as_call_asr(asr_plan):
    plan = A.AsrPlan("job_x", "owner_x", 1, 0, 0, "prof_x", "openai_compatible", "https://api.example.com/v1", "whisper-1", "k", asr.to_wav(b"\x00\x01" * 32000), "wav", 32000, None, "")  # S3：送的是 WAV / Opus 文件
    sync = A.call_asr(plan, httpx.Client(transport=httpx.MockTransport(Fake(asr_plan=asr_plan()).handler)))

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(Fake(asr_plan=asr_plan()).handler)) as http:
            return await A.acall_asr(plan, http)

    assert asyncio.run(go()) == sync


# ---------------- 设置 ----------------


def test_settings_defaults_and_values(monkeypatch):
    s = Settings()
    assert (s.worker_executor, s.worker_max_inflight, s.worker_db_threads) == ("async", 500, 8)
    monkeypatch.setenv("VCO_WORKER_EXECUTOR", "threads")
    assert Settings().worker_executor == "threads"
    monkeypatch.setenv("VCO_WORKER_EXECUTOR", "fibers")
    with pytest.raises(ValueError):
        Settings()


def test_db_threads_kept_within_connection_pool(executors, caplog):
    pool = get_engine().pool
    ex = executors(db_threads=10_000)
    assert 1 <= ex.db_threads <= pool.size() + pool._max_overflow - X.RESERVED_CONNECTIONS
    assert any("worker_db_threads" in r.getMessage() for r in caplog.records)


def test_runners_follow_switch(monkeypatch):
    s = get_settings()
    halt = threading.Event()
    monkeypatch.setattr(s, "worker_executor", "threads")
    ex, slots = worker._start_runners("W", s, halt)
    assert ex is None and len(slots) == s.worker_slots and all(t.is_alive() for t in slots)
    halt.set()
    for t in slots:
        t.join(5)
    monkeypatch.setattr(s, "worker_executor", "async")
    ex, slots = worker._start_runners("W", s, threading.Event())
    try:
        assert slots == [] and ex is not None and ex.alive()
    finally:
        ex.stop()
    assert not ex.alive()


# ---------------- 有字幕视频：主循环只安排 ----------------


def test_main_loop_hands_batches_over_and_does_not_wait(app, executors):
    jobs = _caption_jobs(app, 3)
    model = FakeModel()
    gate = Gate(model.handler)
    ex = executors(ahttp_factory=gate.factory())
    t0 = time.monotonic()
    for _ in range(3):
        assert worker.process_one("W", submit=_submit(ex))
    assert time.monotonic() - t0 < 2.0  # 三个任务的调用都还没回来，主循环已经安排完
    _wait(lambda: gate.waiting == 3, what="three calls in flight")
    assert not worker.process_one("W", submit=_submit(ex))  # 三个任务都在调用中（租约未到期）：没有可领取的
    for j in jobs:
        row = _job_row(j)
        assert row.lease_owner == "W" and human.IN_FLIGHT in (row.capture or {})  # 一次一批的保护规则照旧
    gate.open.set()
    _wait(lambda: ex.idle(), what="executor idle")
    for j in jobs:
        row = _job_row(j)
        assert _translated(j) == T.FIRST_BATCH_SENTENCES and row.lease_owner is None and human.IN_FLIGHT not in (row.capture or {})
    # 做完全部：同一任务始终一次一批
    for _ in range(200):
        busy = worker.process_one("W", submit=_submit(ex))
        _wait(lambda: ex.idle(), what="idle")
        if not busy:
            break
    for j in jobs:
        assert _job_row(j).status == "completed" and _translated(j) == 20
    assert gate.peak_key == {"U0": 1, "U1": 1, "U2": 1}


def test_inflight_limit_holds_new_batches(app, executors):
    _caption_jobs(app, 3)
    gate = Gate(FakeModel().handler)
    ex = executors(max_inflight=2, ahttp_factory=gate.factory())
    assert worker.process_one("W", submit=_submit(ex)) and worker.process_one("W", submit=_submit(ex))
    third = threading.Thread(target=worker.process_one, args=("W",), kwargs={"submit": _submit(ex)})
    third.start()
    _wait(lambda: gate.waiting == 2, what="two in flight")
    time.sleep(0.3)
    assert third.is_alive() and gate.waiting == 2  # 到上限：第三批稍等（按先后），不丢
    gate.open.set()
    third.join(10)
    assert not third.is_alive()
    _wait(lambda: ex.idle(), what="idle")
    assert gate.peak == 2


def test_graceful_stop_finishes_inflight_batch(app):
    [job_id] = _caption_jobs(app, 1)
    gate = Gate(FakeModel().handler, delay=0.5)
    ex = X.Executor("W", max_inflight=10, db_threads=2, ahttp_factory=gate.factory())
    ex.start()
    assert worker.process_one("W", submit=_submit(ex))
    _wait(lambda: gate.waiting == 1, what="in flight")
    t0 = time.monotonic()
    ex.stop()
    assert time.monotonic() - t0 < 5
    assert _translated(job_id) == T.FIRST_BATCH_SENTENCES  # 手上的调用做完、结果写入后才退出
    assert _job_row(job_id).lease_owner is None and not ex.alive()


def test_lease_taken_during_call_only_records_usage(app, executors):
    [job_id] = _caption_jobs(app, 1)
    gate = Gate(FakeModel().handler)
    ex = executors(ahttp_factory=gate.factory())
    assert worker.process_one("W", submit=_submit(ex))
    _wait(lambda: gate.waiting == 1, what="in flight")
    with session_scope() as db:
        db.execute(update(Job).where(Job.id == job_id).values(lease_owner="someone-else"))
    gate.open.set()
    _wait(lambda: ex.idle(), what="idle")
    assert _translated(job_id) == 0
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(UsageRecord)) == 1


@pytest.mark.worker_errors_expected
@pytest.mark.parametrize("mode", ["threads", "async"])
def test_save_error_handled_like_before(app, executors, monkeypatch, mode):
    """保存结果时出错：两种方式相同——补记这次调用的用量，任务稍后再试（连续出错次数 +1），租约放开"""
    [job_id] = _caption_jobs(app, 1)
    real, n = human.apply, []

    def broken(db, job, plan, res, **kw):
        n.append(1)
        raise RuntimeError("database went away")

    monkeypatch.setattr(human, "apply", broken)
    if mode == "threads":
        assert worker.process_one("W", http_factory=FakeModel().factory())
    else:
        ex = executors(ahttp_factory=Gate(FakeModel().handler, delay=0).factory())
        assert worker.process_one("W", submit=_submit(ex))
        _wait(lambda: ex.idle(), what="idle")
    monkeypatch.setattr(human, "apply", real)
    row = _job_row(job_id)
    assert n == [1] and row.error_streak == 1 and row.lease_owner is None and row.error_retry_at is not None
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(UsageRecord)) == 1


# ---------------- 没字幕视频：执行器领取工作项 ----------------


def _audio_job(client, seconds=12) -> str:
    job_id = _start(client, duration_ms=seconds * 1000)  # 登记的视频长度与送的声音相同：处理完就是“完成”
    Capture(client, job_id).send(speech([(2.5, True), (0.5, False)] * (seconds // 3)))
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "ended"})
    return job_id


def _plan_now():
    with session_scope() as db:
        db.execute(update(Job).values(run_after=utcnow() - timedelta(seconds=1)))
        db.execute(update(WorkItem).values(not_before=None))
    worker.process_one("P")


def _usage_count(op: str) -> int:
    with session_scope() as db:
        return db.scalar(select(func.count()).select_from(UsageRecord).where(UsageRecord.operation == op)) or 0


def _leased(owner_prefix: str) -> int:
    with session_scope() as db:
        return db.scalar(select(func.count()).select_from(WorkItem).where(WorkItem.status == "leased", WorkItem.lease_owner.like(owner_prefix + "%"))) or 0


def test_executor_claims_items_within_limits_and_finishes(client, executors):
    job_id = _audio_job(client)
    _plan_now()
    fake = Fake()
    gate = Gate(fake.handler)
    ex = executors(max_inflight=2, ahttp_factory=gate.factory())
    _wait(lambda: gate.waiting == 2, what="two asr calls")
    time.sleep(0.3)
    assert gate.waiting == 2 and _leased("W:") == 2  # 在途上限 2（识别同时数量默认 3）
    gate.open.set()
    for _ in range(100):
        _plan_now()
        _wait(lambda: ex.idle(), what="idle")
        if client.get(f"/api/v1/jobs/{job_id}").json()["status"] == "completed":
            break
    assert client.get(f"/api/v1/jobs/{job_id}").json()["status"] == "completed"
    assert fake.asr_calls and fake.tr_calls


def test_executor_respects_each_profile_concurrency(client, executors):
    """每个用户模型的同时数量照旧（领取规则不变）：识别默认 3，执行器上限再大也只同时 3 个"""
    _audio_job(client, 30)
    _plan_now()
    gate = Gate(Fake().handler)
    ex = executors(max_inflight=50, ahttp_factory=gate.factory())
    _wait(lambda: gate.waiting == get_settings().asr_concurrency, what="asr at profile limit")
    time.sleep(0.3)
    assert gate.waiting == get_settings().asr_concurrency
    gate.open.set()
    _wait(lambda: ex.idle(), what="idle")


@pytest.mark.worker_errors_expected
def test_item_save_error_records_usage_and_gap(client, executors, monkeypatch):
    job_id = _audio_job(client, 3)
    _plan_now()

    def broken(*a, **k):
        raise RuntimeError("database went away")

    monkeypatch.setattr(E, "_apply_asr", broken)
    ex = executors(ahttp_factory=Gate(Fake().handler, delay=0).factory())
    # 先等“已经发生”（用量记下了），再等空闲：执行器刚启动、还没领取时两个空闲条件一开始就成立（独立审查低 3）
    _wait(lambda: _usage_count("asr") >= 1, what="call made")
    _wait(lambda: _leased("W:") == 0 and ex.idle(), what="item handled")
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(UsageRecord).where(UsageRecord.operation == "asr")) >= 1
        assert db.scalar(select(func.count()).select_from(AsrSegment).where(AsrSegment.job_id == job_id, AsrSegment.status == "unknown")) >= 1  # 调用已发出：记缺口、不重发
        assert db.scalar(select(func.count()).select_from(ProcessedInterval).where(ProcessedInterval.job_id == job_id, ProcessedInterval.result_type == "gap")) >= 1


def test_crashed_executor_items_reclaimed_without_resending(client):
    """处理程序（执行器方式）崩溃：它领的工作项编号是“处理程序编号:x”，心跳超过 30 秒没更新就被别的处理程序收回；已发出的记缺口、不重发"""
    job_id = _audio_job(client, 3)
    _plan_now()
    with session_scope() as db:
        iid = E.claim_item(db, "dead-worker:x")
        assert iid is not None
        it = db.get(WorkItem, iid)
        it.attempts = 1
        db.get(AsrSegment, it.segment_id).attempts = 1
        db.add(WorkerHeartbeat(worker_id="dead-worker", host="h", seen_at=utcnow() - timedelta(seconds=120)))
    _plan_now()
    with session_scope() as db:
        it = db.get(WorkItem, iid)
        assert it.status == "unknown" and db.get(AsrSegment, it.segment_id).status == "unknown"
        assert db.scalar(select(func.count()).select_from(ProcessedInterval).where(ProcessedInterval.job_id == job_id, ProcessedInterval.result_type == "gap")) == 1


def test_both_modes_on_one_database(client, executors):
    """部署过程中新旧处理程序同时运行：执行器方式与执行槽方式都按数据库规则领取，每项只做一次"""
    job_id = _audio_job(client, 30)
    fake = Fake()
    ex = executors("NEW", ahttp_factory=Gate(fake.handler, delay=0.02).factory())
    stop = threading.Event()

    def old_slot():
        while not stop.is_set():
            if not E.process_item("OLD:s0", http_factory=lambda: httpx.Client(transport=httpx.MockTransport(fake.handler))):
                time.sleep(0.02)

    t = threading.Thread(target=old_slot)
    t.start()
    try:
        for _ in range(300):
            _plan_now()
            time.sleep(0.02)
            if client.get(f"/api/v1/jobs/{job_id}").json()["status"] == "completed":
                break
    finally:
        stop.set()
        t.join(10)
    assert client.get(f"/api/v1/jobs/{job_id}").json()["status"] == "completed"
    with session_scope() as db:
        owners = db.scalars(select(WorkItem.status).where(WorkItem.job_id == job_id)).all()
        segs = db.scalar(select(func.count()).select_from(AsrSegment).where(AsrSegment.job_id == job_id, AsrSegment.status == "done")) or 0
    assert set(owners) <= {"done"}
    assert len(fake.asr_calls) == segs  # 每段只识别一次


# ---------------- 执行器线程意外退出 ----------------


@pytest.mark.worker_errors_expected
def test_executor_thread_crash_reported(monkeypatch):
    async def boom(self):
        raise RuntimeError("bug in executor")

    monkeypatch.setattr(X.Executor, "_claim_loop", boom)
    ex = X.Executor("W", max_inflight=5, db_threads=1)
    ex.start()
    _wait(lambda: not ex.alive(), what="executor dead")
    assert isinstance(ex.error, RuntimeError)
    ex.stop()  # 已退出时也能收尾


@pytest.mark.worker_errors_expected
def test_worker_exits_when_executor_dies_and_keeps_heartbeat(monkeypatch):
    """执行器线程意外退出：处理程序报错退出（不留“半个处理程序”），不删心跳——别的处理程序 30 秒后按崩溃规则收回它的工作"""

    async def boom(self):
        await asyncio.sleep(0.3)
        raise RuntimeError("bug in executor")

    monkeypatch.setattr(X.Executor, "_claim_loop", boom)
    monkeypatch.setattr(worker, "_dashboard_builder", lambda halt: None)
    monkeypatch.setattr(get_settings(), "worker_executor", "async")
    monkeypatch.setattr(worker.signal, "signal", lambda *a: None)  # 不改测试进程的信号处理
    with pytest.raises(SystemExit) as e:
        worker.run(idle_sleep=0.05)
    assert e.value.code == 1
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(WorkerHeartbeat)) == 1



@pytest.mark.worker_errors_expected
def test_batch_not_handed_over_is_undone(app, monkeypatch):
    """执行器已退出、这一批没交出去（没有发出调用）：撤回 IN_FLIGHT、放开租约，不记连续出错，之后照常翻译这些句子"""
    [job_id] = _caption_jobs(app, 1)

    def gone(job_id, plan):
        raise X.ExecutorGone("dead")

    assert worker.process_one("W", submit=gone)
    row = _job_row(job_id)
    assert row.lease_owner is None and human.IN_FLIGHT not in (row.capture or {}) and row.error_streak == 0
    fake = FakeModel()
    assert worker.process_one("W2", http_factory=fake.factory())
    assert _translated(job_id) == T.FIRST_BATCH_SENTENCES and [i["text"] for i in fake.calls[0]][0] == "U0 sentence 0."


def test_worker_graceful_stop_with_executor_finishes_calls_then_removes_heartbeat(monkeypatch):
    """执行器方式的正常停止（与 test_f09_2 执行槽方式同样的要求）：收到停止信号后不再领新的，等手上的调用做完、
    结果写入后退出，并删除自己的心跳"""
    import os
    import signal

    s = get_settings()
    monkeypatch.setattr(s, "worker_executor", "async")
    monkeypatch.setattr(s, "worker_heartbeat_s", 0.05)
    monkeypatch.setattr(worker, "_dashboard_builder", lambda halt: None)
    seen: dict = {}
    started, done = threading.Event(), threading.Event()

    async def claim_loop(self):
        async def call():
            with session_scope() as db:
                seen["beating"] = db.scalar(select(func.count()).select_from(WorkerHeartbeat))
            await asyncio.sleep(0.4)  # 一次调用进行中收到停止信号
            done.set()

        self._take()
        self._spawn(call())
        started.set()
        while not self._closing.is_set():
            await asyncio.sleep(0.01)

    def one(wid, pipeline=None, **kw):
        if started.is_set() and "sent" not in seen:
            seen["sent"] = True
            os.kill(os.getpid(), signal.SIGTERM)
        return False

    monkeypatch.setattr(X.Executor, "_claim_loop", claim_loop)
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


# ---------------- 唤醒：不靠定时轮询（S1.6 试跑发现两边各等 0.2 秒） ----------------


def test_poke_claims_new_items_without_waiting_for_poll(client, executors, monkeypatch):
    """主循环安排出新工作项后叫醒执行器：马上领取，不等下一次定时查看"""
    monkeypatch.setattr(X, "IDLE_S", 5.0)
    _audio_job(client, 3)
    gate = Gate(Fake().handler)
    ex = executors(ahttp_factory=gate.factory())
    time.sleep(0.3)  # 执行器已查过一次、没有可领的，进入 5 秒的等待
    _plan_now()
    t0 = time.monotonic()
    ex.poke()
    _wait(lambda: gate.waiting >= 1, timeout=3, what="claimed after poke")
    assert time.monotonic() - t0 < 1.0
    gate.open.set()


def test_on_done_called_when_work_finishes(app, executors):
    """执行器做完一件（保存完）就告诉主循环（主循环马上去安排这个任务的下一批，不等定时查看）"""
    _caption_jobs(app, 1)
    done = threading.Event()
    ex = executors(ahttp_factory=Gate(FakeModel().handler, delay=0.05).factory(), on_done=done.set)
    assert worker.process_one("W", submit=_submit(ex))
    assert done.wait(5)


# ---------------- ISS-185：领取时先排除已用满同时数量的用户模型（PLAN-025-v4-S1 修订 1） ----------------


def _audio_user(app, email: str, vid: str) -> tuple[str, str, str]:
    """一个没字幕视频的任务（运行中）：返回（任务，翻译配置，识别配置）"""
    from tests.test_audio_path import _job as _ajob
    from tests.test_audio_path import _profiles
    from tests.test_audio_path import _video as _avideo

    c = new_client(app)
    login(c, email)
    t, a = _profiles(c)
    job_id = _ajob(c, _avideo(c, vid), (t, a), key=f"key-185-{vid}")
    with session_scope() as db:
        db.execute(update(Job).where(Job.id == job_id).values(status="running"))
    return job_id, t, a


def _items(db, job_id, profile_id, kind, n, status, priority):
    later = utcnow() + timedelta(seconds=300)
    for _ in range(n):
        db.add(WorkItem(job_id=job_id, kind=kind, profile_id=profile_id, sentences=[["x"]] if kind == "translate" else None, media_start_ms=0, media_end_ms=1000, epoch=0, priority=priority,
                        status=status, lease_owner="other:x" if status == "leased" else None, lease_expires_at=later if status == "leased" else None))


def test_claim_sees_past_items_of_users_at_their_limit(app):
    """排队前 50 个都属于已用满同时数量（翻译 2 个）的用户 A：用户 B 可以开始的识别不再被挡住（改前领不到）"""
    a_job, a_tr, _ = _audio_user(app, "a185@example.com", "aaaaaaa1851")
    b_job, b_tr, b_asr = _audio_user(app, "b185@example.com", "bbbbbbb1851")
    with session_scope() as db:
        _items(db, a_job, a_tr, "translate", 2, "leased", 0)  # A 的翻译已用满 2 个
        _items(db, a_job, a_tr, "translate", 60, "queued", 0)  # 排在前面的 60 件都是 A 的
        _items(db, b_job, b_tr, "translate", 2, "leased", 0)  # B 进行中的也有 2 件（同一任务进行中的少者先：与 A 并列）
        _items(db, b_job, b_asr, "asr", 1, "queued", 1000)  # B 的识别名额空着，但优先级排在 A 的 60 件后面
        for pid in (a_tr, b_tr, b_asr):
            E._budget(db, pid)  # 已领走过工作项的服务都有这一行（领取时 take_budget 建立）；测试直接插入“进行中”的，补建
    with session_scope() as db:
        got = E.claim_item(db, "W:x")
        it = db.get(WorkItem, got) if got else None
        assert it is not None and it.job_id == b_job and it.kind == "asr"


def test_claim_rules_unchanged_when_not_at_limit(app):
    """没用满时照旧：同一任务进行中的少者先、再按优先级"""
    a_job, a_tr, _ = _audio_user(app, "a185b@example.com", "aaaaaaa1852")
    b_job, b_tr, _ = _audio_user(app, "b185b@example.com", "bbbbbbb1852")
    with session_scope() as db:
        _items(db, a_job, a_tr, "translate", 1, "leased", 0)
        _items(db, a_job, a_tr, "translate", 1, "queued", 0)
        _items(db, b_job, b_tr, "translate", 1, "queued", 500)
    with session_scope() as db:
        first = db.get(WorkItem, E.claim_item(db, "W:x"))
        assert first.job_id == b_job  # B 进行中 0 件，先于 A（进行中 1 件），虽然优先级数值更大
    with session_scope() as db:
        second = db.get(WorkItem, E.claim_item(db, "W:x"))
        assert second.job_id == a_job  # A 还有 1 个名额
    with session_scope() as db:
        assert E.claim_item(db, "W:x") is None



def test_claim_items_without_profile_not_blocked_by_full_profiles(app):
    """模型配置已删除（工作项 profile_id 为空）：别的用户用满名额时也照旧进候选（独立审查低 1：NULL NOT IN 不成立）"""
    a_job, a_tr, _ = _audio_user(app, "a185c@example.com", "aaaaaaa1853")
    b_job, _b_tr, _ = _audio_user(app, "b185c@example.com", "bbbbbbb1853")
    with session_scope() as db:
        _items(db, a_job, a_tr, "translate", 2, "leased", 0)  # A 已用满
        E._budget(db, a_tr)
        _items(db, b_job, None, "translate", 1, "queued", 0)  # B 的配置已删除
    with session_scope() as db:
        got = E.claim_item(db, "W:x")
        assert got is not None and db.get(WorkItem, got).job_id == b_job


def test_graceful_stop_waits_for_work_item_in_flight(client):
    """没字幕视频的工作项正在调用时正常停止：等这次调用做完、结果写入再退出（独立审查低 4）"""
    job_id = _audio_job(client, 3)
    _plan_now()
    gate = Gate(Fake().handler, delay=0.5)
    ex = X.Executor("W", max_inflight=5, db_threads=2, ahttp_factory=gate.factory())
    ex.start()
    _wait(lambda: gate.waiting >= 1, what="asr in flight")
    ex.stop()
    assert _leased("W:") == 0 and _usage_count("asr") >= 1
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(AsrSegment).where(AsrSegment.job_id == job_id, AsrSegment.status == "done")) >= 1


@pytest.mark.worker_errors_expected
def test_real_submit_raises_when_executor_gone(monkeypatch):
    """真实 submit：名额已满、在等空位时执行器退出——抛 ExecutorGone，不会一直卡住（两次都走这一条；另两条分支见下一项）（独立审查低 4）"""

    async def boom(self):
        await asyncio.sleep(0.3)
        raise RuntimeError("bug")

    monkeypatch.setattr(X.Executor, "_claim_loop", boom)
    ex = X.Executor("W", max_inflight=1, db_threads=1)
    ex._take()  # 名额已满：submit 只能等
    ex.start()
    with pytest.raises(X.ExecutorGone):
        ex.submit(lambda: asyncio.sleep(0))
    with pytest.raises(X.ExecutorGone):
        ex.submit(lambda: asyncio.sleep(0))
    ex.stop()


@pytest.mark.worker_errors_expected
def test_claim_db_error_executor_keeps_working(client, executors, monkeypatch):
    """领取时数据库出错：记录后继续，之后照常领取（独立审查低 4）"""
    _audio_job(client, 3)
    _plan_now()
    real, n = E.claim_one, []

    def flaky(owner):
        if not n:
            n.append(1)
            raise RuntimeError("database went away")
        return real(owner)

    monkeypatch.setattr(E, "claim_one", flaky)
    gate = Gate(Fake().handler, delay=0)
    ex = executors(ahttp_factory=gate.factory())
    _wait(lambda: _usage_count("asr") >= 1, what="claimed after error")
    assert n == [1] and ex.alive()


def test_real_submit_other_branches_of_executor_gone():
    """真实 submit 的另两条分支（复核低 a）：拿到名额后发现执行器已退出——还回名额再抛；事件循环已关闭——还回名额再抛"""
    ex = X.Executor("W", max_inflight=2, db_threads=1)  # 没启动：alive() 为假，但有空位
    with pytest.raises(X.ExecutorGone):
        ex.submit(lambda: asyncio.sleep(0))
    assert ex.idle()  # 名额已还回
    ex.alive = lambda: True  # 让它“看起来还活着”，走到交进事件循环那一步
    ex._loop.close()
    with pytest.raises(X.ExecutorGone):
        ex.submit(lambda: asyncio.sleep(0))
    assert ex.idle()
    ex._pool.shutdown()
