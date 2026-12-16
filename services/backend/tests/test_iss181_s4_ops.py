"""ISS-181 S4（PLAN-025-v4-S4）：运行状态与告警。

- 分档与百分位、几个进程合并（D1）；每分钟写记录、写失败丢掉不影响别的（D1、第三节第 3 条 ①）；
- 六类指标的记录点（D2）：排队等待三类（修订 2：从“可以开始”算起，扣掉等用户自己模型的时间）、在途、接口用时（推送连接不算）、
  推送延迟（每个连接的第一次补读不算）、发给识别服务的声音（含重试，没发出的不算）；
- 告警（D3）：开始、持续、恢复、样本太少不判断、只一个处理程序判断、在途、处理程序、记录没写进去；
- 邮件（D4、修订 3）：没设收件人、发出、30 分钟内不重发、发信不可用、恢复邮件；
- 处理程序逐个判断（修订 1）、/health 的 worker（D5）、后台接口与权限（D6）、告警邮件收件人的检查（修订 3）、过期清理、迁移升降级。
模型调用用 httpx.MockTransport 模拟；发信用本机测试收件箱（dev_outbox，模拟）。
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
from datetime import timedelta

import httpx
import pytest
from sqlalchemy import func, select, text, update

from tests.admin_helpers import admin_client, make_admin, role_id, super_admin
from tests.conftest import ROOT
from vco.adapters import asr
from vco.app import dashboard as D
from vco.app import ops as OA
from vco.config import Settings, get_settings
from vco.db import session_scope
from vco.domain import ops as O
from vco.models import DevOutbox, MailSettings, OpsAlert, OpsMinute, OpsRollup, OpsState, ProviderBudget, ProviderFullness, WorkerHeartbeat, WorkItem
from vco.worker import engine as E
from vco.worker import main as worker

A = "/api/v1/admin"
from vco.api import ops_record as _OR  # noqa: E402

REAL_FLUSH_LOOP = _OR.flush_loop  # 下面的自动夹具把它换成空转；测试它本身时用原来的
REAL_SUBMIT = E._submit_fullness  # 同上：自动夹具改成当场写“已满”时段
REAL_SAMPLED = E.sampled_profile  # 同上：自动夹具改成全部抽中
REAL_SAMPLED_KEY = E.sampled_key


@pytest.fixture(autouse=True)
def rec(monkeypatch):
    """每个测试一份新的累计（不受别的测试影响）；后端服务的每分钟写入不在测试中途取走（停止时的写入照常）；
    领取后写“已满”当场做（正式运行时交给后台线程），测试紧接着检查数据库"""
    r = O.Recorder()
    monkeypatch.setattr(O, "REC", r)
    monkeypatch.setattr(E, "_submit_fullness", E.apply_fullness)
    monkeypatch.setattr(E, "sampled_profile", lambda pid: pid is not None)  # 测试里全部抽中（抽样本身另有测试）
    monkeypatch.setattr(E, "sampled_key", lambda k: k is not None)

    async def idle(*_a, **_k):
        import asyncio

        await asyncio.Event().wait()

    monkeypatch.setattr("vco.api.ops_record.flush_loop", idle)
    return r


def _all(rec: O.Recorder, metric: str, key: str | None = None) -> list[O.Cell]:
    return [c for _m, mt, k, c in rec.take(everything=True) if mt == metric and (key is None or k == key)]


# ======================================================================
# 分档与百分位（D1）
# ======================================================================


def test_bins_cover_range_and_width():
    assert O.bin_of(0.0) == 0 and O.bin_of(0.004) == 0 and O.bin_of(0.005) == 1
    assert O.bin_of(60.0) == O.NBINS - 1 and O.bin_of(3600) == O.NBINS - 1
    lo, hi = O.bin_bounds(O.bin_of(0.5))
    assert lo <= 0.5 < hi and (hi - lo) / lo == pytest.approx(0.1, abs=1e-9)  # 0.5 秒附近每档约 10%
    for i in range(1, O.NBINS - 1):
        lo, hi = O.bin_bounds(i)
        assert O.bin_of(lo) == i and O.bin_of(hi - 1e-12) == i


def test_percentile_within_one_bin_and_merge_equals_single():
    import random

    rnd = random.Random(7)
    values = [rnd.lognormvariate(-2, 1.2) for _ in range(5000)]
    one = O.Recorder()
    procs = [O.Recorder() for _ in range(3)]
    for i, v in enumerate(values):
        one.observe(O.QUEUE, "asr", v)
        procs[i % 3].observe(O.QUEUE, "asr", v)
    single = one.take(everything=True)[0][3]
    merged = O.merge_bins(*(r.take(everything=True)[0][3].row()["bins"] for r in procs))
    assert merged == single.bins  # 几个进程的分档相加 = 一个进程记全部
    exact = sorted(values)
    for p in (50, 95, 99):
        e = exact[int(round(p / 100 * (len(exact) - 1)))]
        got = O.percentile(merged, p, max(values))
        assert abs(got - e) <= O.bin_width_at(e) + 1e-9, (p, got, e)  # 差值在一个分档宽度内（第三节第 5 条 ②）
    assert O.percentile({}, 95) is None
    assert 60.0 <= O.percentile({str(O.NBINS - 1): 3}, 99, top=75.0) <= 75.0  # 最后一档没有上界：在 60 秒与实际最大值之间


def test_recorder_minutes_and_take():
    t = [1000.0]
    r = O.Recorder(clock=lambda: t[0])
    r.observe(O.API, "", 0.1)
    r.gauge(O.INFLIGHT, "", 5, cap=500)
    r.gauge(O.INFLIGHT, "", 3, cap=500)
    r.add(O.AUDIO, "opus", 1200)
    assert r.take() == []  # 这一分钟还没结束
    t[0] += 60
    got = {(mt, k): c for _m, mt, k, c in r.take()}
    assert got[(O.INFLIGHT, "")].row() | {} == {"n": 2, "total": 8.0, "max": 5, "last": 3, "cap": 500, "bins": None}
    assert got[(O.AUDIO, "opus")].total == 1200 and got[(O.API, "")].n == 1
    assert r.take() == []


# ======================================================================
# 写记录（D1）
# ======================================================================


def test_flusher_writes_rows_and_proc_marks():
    t = [6000.0 + 30]
    r = O.Recorder(clock=lambda: t[0])
    f = OA.Flusher("w-test", "worker", rec=r, clock=lambda: t[0])
    r.observe(O.QUEUE, "asr", 0.2)
    assert f.due()
    t[0] += 60
    assert f.flush()
    assert not f.due()
    with session_scope() as db:
        rows = {(x.metric, x.key): x for x in db.scalars(select(OpsMinute)).all()}
    assert rows[(O.QUEUE, "asr")].n == 1 and rows[(O.QUEUE, "asr")].bins == {str(O.bin_of(0.2)): 1}
    assert rows[(O.PROC, "worker")].last is None  # 每分钟一行“proc”
    r.observe(O.QUEUE, "asr", 0.3)
    assert f.flush(bye=True)  # 停止：这一分钟也写，并标明正常退出
    with session_scope() as db:
        marks = db.scalars(select(OpsMinute).where(OpsMinute.metric == O.PROC).order_by(OpsMinute.minute)).all()
    assert [m.last for m in marks] == [None, -1.0]


def test_flush_failure_drops_and_logs(monkeypatch, caplog):
    """写入失败：只记日志、丢掉这些分钟，不重试、不抛出（第三节第 3 条 ①）"""
    t = [12000.0]
    r = O.Recorder(clock=lambda: t[0])
    f = OA.Flusher("w-x", "worker", rec=r, clock=lambda: t[0])
    r.observe(O.API, "", 0.1)
    t[0] += 60
    monkeypatch.setattr(OA, "write", lambda rows: (_ for _ in ()).throw(RuntimeError("db down")))
    assert f.flush() is False
    assert "not written" in caplog.text
    monkeypatch.undo()
    assert r.take(everything=True) == []  # 已丢掉，不留到下一次


# ======================================================================
# 排队等待（D2、修订 2）
# ======================================================================


def _item(db, job_id, profile_id, kind="asr", **kw) -> int:
    kw.setdefault("status", "queued")
    it = WorkItem(job_id=job_id, kind=kind, profile_id=profile_id, sentences=[["x"]] if kind == "translate" else [], media_start_ms=0, media_end_ms=1000, epoch=0, priority=0, **kw)
    db.add(it)
    db.flush()
    return it.id


def test_claim_records_wait_from_ready(app, rec):
    """没字幕视频：从可以开始（建立 / 放回队列 / not_before / 限流暂停结束中最晚的）起算，扣掉这个服务“同时数量已满”的所有时段（修订 12）"""
    from tests.test_iss181_s1_worker import _audio_user

    job, tr, asr_p = _audio_user(app, "s4q@example.com", "s4qvid00001")
    with session_scope() as db:
        i1 = _item(db, job, asr_p, created_at=text("clock_timestamp() - interval '3 seconds'"))
    assert E.claim_one("w:x") == i1  # 领取提交后才放进 _ITEM_READY
    assert i1 in E._ITEM_READY
    assert _all(rec, O.QUEUE) == []  # 修订 11：领取时只记下可以开始的时刻，真正开始调用时才记
    time.sleep(0.3)  # 领取后等准备（等数据库线程）也算排队
    E._item_started(i1)
    w = _all(rec, O.QUEUE, "asr")[0]
    assert w.n == 1 and 3.2 <= w.max <= 4.3  # 建立 3 秒后才领 + 领取后 0.3 秒才开始调用
    assert i1 not in E._ITEM_READY
    with session_scope() as db:
        db.execute(update(WorkItem).values(status="done"))
        now = db.scalar(text("select extract(epoch from clock_timestamp())"))
        # 放回队列 5 秒前；其间服务两段已满：4.5–3.5 秒前、2.5–1 秒前（共 2.5 秒），扣掉后约 2.5 秒
        db.add(ProviderBudget(profile_id=tr, concurrency=2, paused_until=text("clock_timestamp() - interval '6 seconds'")))
        db.add(ProviderFullness(profile_id=tr, full_log=[[float(now) - 4.5, float(now) - 3.5], [float(now) - 2.5, float(now) - 1.0], [float(now) - 60, float(now) - 50]]))
        _item(db, job, tr, kind="translate", created_at=text("clock_timestamp() - interval '10 seconds'"), queued_at=text("clock_timestamp() - interval '5 seconds'"))
    i2 = E.claim_one("w:x")
    E._item_started(i2)
    w = _all(rec, O.QUEUE, "translate")[0]
    assert 2.3 <= w.max <= 3.2, w.max


def test_release_and_reclaim_set_queued_at(app):
    from tests.test_iss181_s1_worker import _audio_user

    job, _tr, asr_p = _audio_user(app, "s4r@example.com", "s4rvid00001")
    with session_scope() as db:
        iid = _item(db, job, asr_p, status="leased", lease_owner="gone:x", lease_expires_at=text("clock_timestamp() - interval '1 second'"))
    with session_scope() as db:
        from vco.models import Job

        E._reclaim(db, db.get(Job, job))
    with session_scope() as db:
        it = db.get(WorkItem, iid)
        assert it.status == "queued" and it.queued_at is not None
        it.status = "leased"
        E._release(it, "queued", 5)
        db.flush()
        db.refresh(it)
        assert it.not_before > it.queued_at  # 要等时从 not_before 起算
        E._release(it, "done")
        db.flush()


def test_budget_full_spans(app):
    """修订 12：领取占满时记起点、保存（一次成功结束）时记一段 [起, 止]；空出时没经过保存的，下一次领取时结束这一段。
    都在提交后由后台线程写进 provider_fullness，领取与保存的事务里不写（诊断压测发现）"""
    from tests.test_iss181_s1_worker import _audio_user

    job, tr, _a = _audio_user(app, "s4b@example.com", "s4bvid00001")
    with session_scope() as db:
        db.add(ProviderBudget(profile_id=tr, concurrency=2))
        _item(db, job, tr, kind="translate", status="leased", lease_owner="o:x", lease_expires_at=text("clock_timestamp() + interval '60 seconds'"))
    with session_scope() as db:
        assert E.take_budget(db, tr)  # 1 个在做 + 这一次 = 2，上限 2：占满
        events = db.info.pop("ops_fullness")
        assert [e[0] for e in events] == ["fill"] and db.get(ProviderFullness, tr) is None  # 领取的事务里不写
    E.apply_fullness(events)
    with session_scope() as db:
        f = db.get(ProviderFullness, tr)
        assert f.full_since is not None and f.full_log == []
    with session_scope() as db:
        E.budget_result(db, tr, True)  # 一次成功结束：空出位置（只记在会话里）
        assert db.info.pop("ops_freed") == {tr}
        t = db.scalar(text("select clock_timestamp()"))
    E.apply_fullness([("free", tr, t)])
    with session_scope() as db:
        f = db.get(ProviderFullness, tr)
        assert f.full_since is None and len(f.full_log) == 1 and f.full_log[0][1] >= f.full_log[0][0]
        db.execute(update(ProviderFullness).values(full_since=text("clock_timestamp() - interval '3 seconds'")))
        db.execute(update(WorkItem).values(status="done"))
    with session_scope() as db:
        assert E.take_budget(db, tr)  # 记着已满，但已没有在做的（失败 / 收回空出的）：结束那一段；0 + 1 < 2 不满
        events = db.info.pop("ops_fullness")
        assert [e[0] for e in events] == ["free"]
    E.apply_fullness(events)
    with session_scope() as db:
        f = db.get(ProviderFullness, tr)
        assert f.full_since is None and len(f.full_log) == 2 and 2.5 <= f.full_log[1][1] - f.full_log[1][0] <= 4


def test_full_overlap_and_log_trim(app, monkeypatch):
    from datetime import datetime, timezone

    from tests.test_iss181_s1_worker import _audio_user

    t = lambda s: datetime.fromtimestamp(1_000_000 + s, timezone.utc)  # noqa: E731
    f = ProviderFullness(full_log=[[1_000_000 + 1, 1_000_000 + 3], [1_000_000 + 5, 1_000_000 + 6]], full_since=t(8))
    assert E.full_overlap(f, t(2), t(10)) == pytest.approx(1 + 1 + 2)  # 2–3、5–6、8–10（此刻仍满）
    assert E.full_overlap(None, t(0), t(10)) == 0
    _job, tr, _a = _audio_user(app, "s4tr@example.com", "s4trvid0001")
    monkeypatch.setenv("VCO_OPS_FULL_LOG_MAX", "10")
    get_settings.cache_clear()
    try:
        with session_scope() as db:
            now = db.scalar(text("select clock_timestamp()"))
            n0 = now.timestamp()
            db.add(ProviderFullness(profile_id=tr, full_log=[[n0 - 100 + i, n0 - 99.5 + i] for i in range(12)] + [[1, 2]]))
        E.apply_fullness([("fill", tr, now)])  # 占满时清掉太早的段（最多 10 段、最近 300 秒）
        with session_scope() as db:
            f = db.get(ProviderFullness, tr)
            assert len(f.full_log) == 10 and [1, 2] not in f.full_log and f.full_log[-1][0] == pytest.approx(n0 - 89, abs=0.01)
    finally:
        get_settings.cache_clear()

def test_caption_batches_record_wait(client, rec):
    """有字幕视频：每一批真正开始调用时记一次（从任务可以继续算起）；没有选出一批的领取不记"""
    from tests.test_human_path import FakeModel, _cues, _job, _translation_profile, _upload, _video
    from tests.conftest import login

    login(client)
    job_id = _job(client, _video(client), _translation_profile(client))
    assert _upload(client, job_id, _cues(100)).json()["accepted"]
    fake = FakeModel()
    for _ in range(50):
        if not worker.process_one("w1", http_factory=fake.factory()):
            break
    cells = _all(rec, O.QUEUE, "caption")
    assert sum(c.n for c in cells) == len(fake.calls) == 4
    assert all(c.max < 30 for c in cells)
    assert worker._BATCH_READY == {}


def test_audio_path_records_asr_translate_and_bytes(client, rec, monkeypatch):
    from tests.test_audio_path import Capture, Fake, _run, _start, speech

    monkeypatch.setattr("vco.worker.audio.SETTLE_S", 0.0)
    monkeypatch.setattr("vco.adapters.http_call.time.sleep", lambda s: None)
    job_id = _start(client, duration_ms=8_000)
    Capture(client, job_id).send(speech([(2.5, True), (0.5, False), (2.5, True), (0.5, False), (2.0, True)]), flush=True)
    fake = Fake(asr=lambda d: [{"start": 0.1, "end": min(d, 2.4), "text": "Hello there, my friend."}])
    _run(fake)
    taken = rec.take(everything=True)
    n = {k: sum(c.n for _m, mt, kk, c in taken if mt == O.QUEUE and kk == k) for k in ("asr", "translate")}
    assert n["asr"] == len(fake.asr_calls) and n["translate"] >= 1
    sent = sum(c.total for _m, mt, kk, c in taken if mt == O.AUDIO)
    assert sent > 0 and {kk for _m, mt, kk, _c in taken if mt == O.AUDIO} <= {"opus", "wav"}


# ======================================================================
# 发给识别服务的声音（D2：每次实际发出的请求都算，含重试；没发出的不算）
# ======================================================================


def test_asr_bytes_count_retries_not_unsent(rec, monkeypatch):
    monkeypatch.setattr("vco.adapters.http_call.time.sleep", lambda s: None)
    pcm = b"\x00\x00" * 16000
    wav = asr.to_wav(pcm)
    seq = ["connect", "ok"]

    def handler(req):
        step = seq.pop(0)
        if step == "connect":
            raise httpx.ConnectError("no", request=req)  # 连接阶段失败：没发出、再发
        return httpx.Response(200, json={"language": "en", "segments": [{"start": 0, "end": 0.5, "text": "hi"}]})

    http = httpx.Client(transport=httpx.MockTransport(handler))
    asr.transcribe(http, "openai_compatible", "https://api.example.com/v1", "m", "k", wav, "wav", 16000, None, "", [])
    cells = _all(rec, O.AUDIO, "wav")
    assert sum(c.total for c in cells) == len(wav)  # 只算发出去的那一次

    def timeout(req):
        raise httpx.ReadTimeout("t", request=req)  # 已发出、结果不确定：算一次，不再发

    with pytest.raises(Exception):
        asr.transcribe(httpx.Client(transport=httpx.MockTransport(timeout)), "openai_compatible", "https://api.example.com/v1", "m", "k", wav, "wav", 16000, None, "", [])
    assert sum(c.total for c in _all(rec, O.AUDIO, "wav")) == len(wav)
    # 测试连接（request）不算
    asr.request(httpx.Client(transport=httpx.MockTransport(lambda r: httpx.Response(200, json={"segments": []}))), "openai_compatible", "https://api.example.com/v1", "m", "k", wav, "wav", 16000, None, "", [], op="test")
    assert _all(rec, O.AUDIO) == []


# ======================================================================
# 接口用时与推送延迟（D2）
# ======================================================================


def test_api_timing_by_route_and_events_excluded(client, rec):
    from tests.conftest import login

    client.get("/api/v1/health")
    client.get("/api/v1/jobs/nope/events")  # 推送连接（这里没登录、马上结束）也不算
    client.get("/api/v1/no-such-path-1")
    client.get("/api/v1/no-such-path-2")
    login(client)
    taken = rec.take(everything=True)
    keys = {k for _m, mt, k, _c in taken if mt == O.API}
    assert "GET /api/v1/health" in keys and "" in keys
    assert "GET (other)" in keys and not any("no-such" in k or "events" in k for k in keys)  # 没对上接口的合成一项
    total = sum(c.n for _m, mt, k, c in taken if mt == O.API and k == "")
    assert total == sum(c.n for _m, mt, k, c in taken if mt == O.API and k)  # 合计 = 各接口之和


def test_push_delay_skips_first_fetch(rec):
    """推送（真实服务器）：连接后第一次补读是补发历史，不算；之后新写进的事件按“写进数据库 → 发出”记一次"""
    import threading

    from tests.sse_live import live_server, wait_subscribed
    from tests.test_jobs import _live_job
    from vco.api.main import create_app
    from vco.app.jobs import emit
    from vco.models import Job

    app = create_app()
    with live_server(app) as base:
        _tc, job_id, cookies = _live_job(app)
        got: list[str] = []

        def run():
            with httpx.Client(base_url=base, cookies=cookies, timeout=30) as h, h.stream("GET", f"/api/v1/jobs/{job_id}/events") as r:
                for line in r.iter_lines():
                    if line.startswith("event: "):
                        got.append(line[7:])
                        if line[7:] == "job.warning":
                            return

        th = threading.Thread(target=run, daemon=True)
        th.start()
        wait_subscribed(app, job_id)
        end = time.time() + 10
        while not got and time.time() < end:
            time.sleep(0.02)  # 等第一次补读（建任务时写的事件）收到
        assert got
        assert _all(rec, O.PUSH) == []
        with session_scope() as db:
            emit(db, db.get(Job, job_id), "job.warning", {"code": "x"})
        th.join(10)
        assert got[-1] == "job.warning"
        cells = _all(rec, O.PUSH, "")  # 服务器停止时会把剩下的写进数据库，所以在停止前看
    assert sum(c.n for c in cells) == 1 and 0 <= cells[0].max < 5


# ======================================================================
# 处理程序逐个判断（修订 1）与 /health（D5）
# ======================================================================


def _hb(db, wid, host="h1", seen_s=1, started_s=100):
    db.add(WorkerHeartbeat(worker_id=wid, host=host, started_at=text(f"clock_timestamp() - interval '{started_s} seconds'"), seen_at=text(f"clock_timestamp() - interval '{seen_s} seconds'")))


def test_worker_status_each_and_replaced(client):
    s = get_settings()
    assert client.get("/api/v1/health").json()["worker"] == "none"
    with session_scope() as db:
        _hb(db, "h1:1:a", seen_s=2)
        _hb(db, "h2:1:b", host="h2", seen_s=240, started_s=900)  # 另一台机器上的已 4 分钟没报到
    with session_scope() as db:
        w = D.worker_status(db, s)
    assert w["state"] == "bad" and 239 <= w["ago_s"] <= 260  # 还有一个在报到也算异常（改前只看最近一次任何处理程序报到）
    assert {x["id"]: x["state"] for x in w["workers"]} == {"h1:1:a": "ok", "h2:1:b": "bad"}
    h = client.get("/api/v1/health")
    assert h.status_code == 200 and h.json()["worker"] == "bad" and h.json()["status"] == "ok"
    with session_scope() as db:
        _hb(db, "h2:2:c", host="h2", seen_s=1, started_s=60)  # 同一台机器上在它最后报到之后启动了新的：视为已被替换
    with session_scope() as db:
        w = D.worker_status(db, s)
    assert w["state"] == "ok" and {x["id"]: x["state"] for x in w["workers"]}["h2:1:b"] == "replaced"
    assert client.get("/api/v1/health").json()["worker"] == "ok"
    with session_scope() as db:
        db.execute(update(WorkerHeartbeat).where(WorkerHeartbeat.worker_id == "h2:2:c").values(seen_at=text("clock_timestamp() - interval '40 seconds'")))
    with session_scope() as db:
        assert D.worker_status(db, s)["state"] == "bad"  # 替换它的那个也停了


# ======================================================================
# 告警判断（D3）与邮件（D4、修订 3）
# ======================================================================


_NOW: dict = {}  # 这个测试固定的“此刻分钟”（告警判断用固定时钟，Plan 第三节第 1、4 条）


@pytest.fixture(autouse=True)
def fixed_minute():
    with session_scope() as db:
        _NOW["m"] = db.scalar(text("select date_trunc('minute', clock_timestamp())"))
    yield


def _put(metric, key, proc, minutes_ago, values=(), **kw):
    """在固定的“此刻分钟”往前 minutes_ago 分钟写一行"""
    c = O.Cell()
    for v in values:
        c.n += 1
        c.total += v
        c.max = v if c.max is None else max(c.max, v)
        i = O.bin_of(v)
        c.bins[i] = c.bins.get(i, 0) + 1
    row = {**c.row(), **kw}
    with session_scope() as db:
        m = _NOW["m"] - timedelta(minutes=minutes_ago)
        db.execute(OA.insert(OpsMinute).values(minute=m, metric=metric, key=key, proc=proc, **row))


def _judge():
    with session_scope() as db:
        db.execute(text("delete from ops_state"))  # 允许同一分钟再判断一次（测试用）
    with session_scope() as db:
        mails = OA.judge(db, get_settings(), _NOW["m"])
    return mails


def _open():
    with session_scope() as db:
        return {a.key: (a.level, a.value, a.mail) for a in db.scalars(select(OpsAlert).where(OpsAlert.ended_at.is_(None)))}


def _workers_ok():
    with session_scope() as db:
        _hb(db, "h1:1:a", seen_s=1)


def test_alert_start_continue_recover_and_few_samples():
    _workers_ok()
    for m in range(1, 6):
        _put(O.QUEUE, "asr", "p1", m, [0.3] * 10)  # 50 个样本，95% 约 0.3 秒：预警（> 0.25）
    assert _judge() == []
    assert _open()["queue95"][0] == "warn" and "queue99" not in _open()
    _put(O.QUEUE, "translate", "p1", 1, [3.0] * 10)  # 再来 10 个 3 秒的：95%、99% 都超报警线
    _judge()
    o = _open()
    assert o["queue95"][0] == "alarm" and o["queue99"][0] == "alarm"
    assert o["queue95"][2]["start"]["status"] == "none"  # 没设收件人：不发
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(OpsAlert)) == 2  # 同一项持续只算一条（预警升为报警仍是这一条）
        a = db.scalars(select(OpsAlert).where(OpsAlert.key == "queue95")).one()
        assert a.peak_level == "alarm" and a.peak["v"] >= 0.5
    with session_scope() as db:
        db.execute(text("delete from ops_minutes"))
    for m in range(1, 6):
        _put(O.QUEUE, "asr", "p1", m, [0.3] * 3)  # 只有 15 个样本：不判断 → 已有的报警保持原状（修订 9）
    assert _judge() == []
    o = _open()
    assert o["queue95"][0] == "alarm" and o["queue99"][0] == "alarm"
    with session_scope() as db:
        db.execute(text("delete from ops_minutes"))
    for m in range(1, 6):
        _put(O.QUEUE, "asr", "p1", m, [0.05] * 10)  # 样本够了、正常：恢复
    _judge()
    assert _open() == {}
    with session_scope() as db:
        assert all(a.ended_at is not None for a in db.scalars(select(OpsAlert)))


def test_only_one_judge_per_minute():
    _workers_ok()
    with session_scope() as db:
        db.execute(text("delete from ops_state"))
    with session_scope() as db:
        assert OA.judge(db, get_settings(), _NOW["m"]) is not None
    with session_scope() as db:
        assert OA.judge(db, get_settings(), _NOW["m"]) is None  # 同一分钟别的处理程序已判断
    with session_scope() as db:
        db.execute(text("update ops_state set judged_minute = '2100-01-01'"))  # 已判断到更晚：这一次不判断
    assert OA.judge_and_mail(get_settings(), mail_async=False) is False


def test_api_push_inflight_worker_record_alerts():
    s = get_settings()
    with session_scope() as db:
        _hb(db, "h1:1:a", seen_s=1)
        _hb(db, "h2:1:b", host="h2", seen_s=200, started_s=900)
    for m in range(1, 6):
        _put(O.API, "", "api:1", m, [0.4] * 5)
        _put(O.PUSH, "", "api:1", m, [0.3] * 5)
    _put(O.INFLIGHT, "", "h1:1:a", 1, max=s.worker_max_inflight * 0.9, last=10, cap=s.worker_max_inflight, n=12, total=100)
    _put(O.PROC, "api", "api:old", 6)  # 6 分钟前还写过，之后没有、没正常退出
    _put(O.PROC, "api", "api:bye", 6, last=-1.0)  # 正常退出的不算
    _put(O.PROC, "api", "api:1", 1)
    _judge()
    o = _open()
    assert o["api"][0] == "alarm" and o["push"][0] == "warn"
    assert o["inflight"][0] == "warn" and o["inflight"][1]["v"] == 90  # 在途上限按在报到的处理程序算（1 个）
    assert o["worker"][0] == "alarm" and o["worker"][1]["worker"] == "h2:1:b"
    assert o["record"][0] == "warn" and o["record"][1]["proc"] == "api:old"


def test_alarm_mail_sent_limited_failed_and_recovery(monkeypatch):
    _workers_ok()
    with session_scope() as db:
        db.merge(MailSettings(id=1, configured=False, alert_to=["ops@example.com", "oncall@example.com"]))
    for m in range(1, 6):
        _put(O.API, "", "api:1", m, [0.5] * 5)
    mails = _judge()
    assert len(mails) == 1 and mails[0][1] == "start"
    assert _open()["api"][2]["start"]["status"] == "pending"
    OA.send_mails(get_settings(), mails)
    assert _open()["api"][2]["start"] == {**_open()["api"][2]["start"], "status": "sent", "n": 2}
    with session_scope() as db:
        sent = db.scalars(select(DevOutbox).order_by(DevOutbox.id)).all()
        assert {x.to_email for x in sent} == {"ops@example.com", "oncall@example.com"} and "接口回答用时" in sent[0].subject
    # 恢复：发一封恢复的
    with session_scope() as db:
        db.execute(text("delete from ops_minutes"))
    for m in range(1, 6):
        _put(O.API, "", "api:1", m, [0.01] * 5)  # 样本够了、正常：恢复（样本太少时保持原状，修订 9）
    mails = _judge()
    assert mails and mails[0][1] == "end"
    OA.send_mails(get_settings(), mails)
    with session_scope() as db:
        a = db.scalars(select(OpsAlert)).one()
        assert a.ended_at is not None and a.mail["end"]["status"] == "sent"
        assert db.scalar(select(func.count()).select_from(DevOutbox).where(DevOutbox.subject.like("%已恢复%"))) == 2
    # 30 分钟内同一项又报警：不再发开始的邮件
    with session_scope() as db:
        db.execute(text("delete from ops_minutes"))
    for m in range(1, 6):
        _put(O.API, "", "api:1", m, [0.5] * 5)
    assert _judge() == []
    assert _open()["api"][2]["start"]["status"] == "limited"
    # 发信不可用（后台选了不发信）：写明没发出
    with session_scope() as db:
        db.execute(text("delete from ops_minutes"))
    for m in range(1, 6):
        _put(O.API, "", "api:1", m, [0.01] * 5)  # 样本够了、正常：恢复（样本太少时保持原状，修订 9）
    _judge()
    with session_scope() as db:
        db.execute(update(OpsAlert).values(mail={"start": {"status": "sent", "at": "2000-01-01T00:00:00+00:00"}}))  # 早于 30 分钟
        db.execute(update(MailSettings).values(configured=True, mode="off"))
        db.execute(text("delete from ops_minutes"))
    for m in range(1, 6):
        _put(O.API, "", "api:1", m, [0.5] * 5)
    mails = _judge()
    OA.send_mails(get_settings(), mails)
    st = _open()["api"][2]["start"]
    assert st["status"] == "failed" and st["reason"] == "unavailable"


def test_warn_never_mails():
    _workers_ok()
    with session_scope() as db:
        db.merge(MailSettings(id=1, configured=False, alert_to=["ops@example.com"]))
    for m in range(1, 6):
        _put(O.API, "", "api:1", m, [0.2] * 5)
    assert _judge() == []
    assert _open()["api"][0] == "warn" and _open()["api"][2] == {}


def test_purge_old_records_and_ended_alerts():
    _put(O.API, "", "p", 60 * 24 * 8, [0.1])
    _put(O.API, "", "p", 1, [0.1])
    _put(O.API, "GET /x", "p", 61, [0.1])  # 每个接口一行的：超过 1 小时就删
    _put(O.API, "", "p", 61, [0.1])
    with session_scope() as db:
        db.add(OpsAlert(key="api", level="warn", peak_level="warn", started_at=text("clock_timestamp() - interval '9 days'"), seen_at=text("clock_timestamp()"),
                        ended_at=text("clock_timestamp() - interval '8 days'"), value={}, peak={}))
        db.add(OpsAlert(key="push", level="warn", peak_level="warn", started_at=text("clock_timestamp() - interval '9 days'"), seen_at=text("clock_timestamp()"), value={}, peak={}))
    with session_scope() as db:
        OA.purge(db, get_settings())
    with session_scope() as db:
        assert sorted((r.key, r.minute) for r in db.scalars(select(OpsMinute))) and db.scalar(select(func.count()).select_from(OpsMinute)) == 2
        assert db.scalar(select(func.count()).select_from(OpsMinute).where(OpsMinute.key != "")) == 0
        assert [a.key for a in db.scalars(select(OpsAlert))] == ["push"]  # 没恢复的不删


# ======================================================================
# 后台接口与权限（D6）
# ======================================================================


@pytest.fixture
def sa(app):
    with admin_client(app) as c:
        super_admin(c)
        yield c


def test_ops_page_and_banner(sa):
    r = sa.get(f"{A}/ops")
    assert r.status_code == 200, r.text
    o = r.json()
    assert o["has_data"] is False and o["workers"]["state"] == "none" and o["alerts"] == [] and len(o["series"]["labels"]) == 60
    _workers_ok()
    for m in range(0, 66):  # 连这一分钟也写：请求时跨过一个整分钟，窗口后移一分钟，数也不变
        _put(O.QUEUE, "asr", "p1", m, [0.1] * 5)
        _put(O.API, "", "api:1", m, [0.05] * 5)
        _put(O.API, "GET /api/v1/x", "api:1", m, [0.05] * 5)
    for rng, n in (("1h", 60), ("24h", 96), ("7d", 84)):
        o = sa.get(f"{A}/ops", params={"range": rng}).json()
        assert len(o["series"]["labels"]) == n and o["has_data"]
    o = sa.get(f"{A}/ops").json()
    assert o["series"]["q95"][-1] == pytest.approx(o["window"]["queue"]["p95"], abs=1e-4)  # 图上最后一点 = 卡片的数
    assert o["window"]["queue"]["n"] == 25 and o["window"]["kinds"]["asr"]["n"] == 25 and o["window"]["slow"][0]["ep"] == "GET /api/v1/x"
    assert o["workers"]["state"] == "ok" and o["inflight"]["cap"] == get_settings().worker_max_inflight
    assert sa.get(f"{A}/ops", params={"range": "2h"}).status_code == 422
    b = sa.get(f"{A}/ops/alerts").json()
    assert b == {"alerts": [], "refresh_s": get_settings().ops_refresh_s, "record_miss_min": get_settings().ops_record_miss_min}
    with session_scope() as db:
        db.add(OpsAlert(key="api", level="warn", peak_level="warn", started_at=text("clock_timestamp()"), seen_at=text("clock_timestamp()"), value={"v": 0.2, "th": 0.15}, peak={"v": 0.2}))
        db.add(OpsAlert(key="worker", level="alarm", peak_level="alarm", started_at=text("clock_timestamp()"), seen_at=text("clock_timestamp()"), value={"state": "none"}, peak={}))
    assert [a["key"] for a in sa.get(f"{A}/ops/alerts").json()["alerts"]] == ["worker", "api"]  # 报警在前


def test_ops_permission(app, sa):
    rid = role_id(sa, "只看用户", ["users"])
    o = make_admin(sa, "nops", [rid], app=app)
    assert o.get(f"{A}/ops").status_code == 403 and o.get(f"{A}/ops/alerts").status_code == 403
    rid2 = role_id(sa, "只看运行状态", ["ops"])
    o2 = make_admin(sa, "yops", [rid2], app=app)
    assert o2.get(f"{A}/ops").status_code == 200 and o2.get(f"{A}/ops/alerts").status_code == 200
    me = sa.get(f"{A}/me").json()["admin"]
    assert me["menus"][:2] == ["dashboard", "ops"]  # 超级管理员默认有，排在数据看板后面


def test_mail_alert_to_rules(sa):
    v = sa.get(f"{A}/config/mail").json()
    assert v["alert_to"] == [] and v["rules"]["alert_to_max"] == 10
    body = {"mode": "off", "register_notice": True, "version": v["version"]}
    r = sa.put(f"{A}/config/mail", json={**body, "alert_to": ["OPS@Example.com", " ops@example.com ", "", "oncall@example.com"]})
    assert r.status_code == 200, r.text
    assert r.json()["alert_to"] == ["ops@example.com", "oncall@example.com"]  # 去掉空的、统一小写、去重
    v = r.json()
    r = sa.put(f"{A}/config/mail", json={**body, "version": v["version"], "alert_to": ["ok@example.com", "not-an-email"]})
    assert r.status_code == 422 and r.json()["details"] == {"field": "alert_to", "value": "not-an-email"}  # 指出是哪一个，不保存
    r = sa.put(f"{A}/config/mail", json={**body, "version": v["version"], "alert_to": [f"a{i}@example.com" for i in range(11)]})
    assert r.status_code == 422 and r.json()["details"]["reason"] == "too_many"
    assert sa.get(f"{A}/config/mail").json()["alert_to"] == ["ops@example.com", "oncall@example.com"]
    r = sa.put(f"{A}/config/mail", json={**body, "version": v["version"]})  # 不带收件人 = 不改
    assert r.json()["alert_to"] == ["ops@example.com", "oncall@example.com"]
    r = sa.delete(f"{A}/config/mail", params={"version": r.json()["version"]})  # 改回服务器配置文件：收件人保留
    assert r.status_code == 200 and r.json()["alert_to"] == ["ops@example.com", "oncall@example.com"]


# ======================================================================
# 迁移升级、降级
# ======================================================================


def test_migration_up_down(tmp_path):
    db = "vco_test_mig_s4"
    url = f"postgresql+psycopg://vco:vco-dev-only@127.0.0.1:5432/{db}"
    subprocess.run(["dropdb", "--if-exists", db], check=True)
    subprocess.run(["createdb", "-O", "vco", db], check=True)
    env = {**os.environ, "VCO_DATABASE_URL": url, "VCO_RELEASE_DIR": str(tmp_path / "rel")}
    psql = lambda q: subprocess.run(["psql", "-d", db, "-v", "ON_ERROR_STOP=1", "-Atc", q], check=True, capture_output=True, text=True).stdout.strip()  # noqa: E731
    alembic = lambda *a: subprocess.run([sys.executable, "-m", "alembic", *a], cwd=ROOT, env=env, check=True, capture_output=True)  # noqa: E731
    try:
        alembic("upgrade", "head")
        assert psql("select count(*) from information_schema.tables where table_name in ('ops_minutes', 'ops_alerts', 'ops_state')") == "3"
        assert psql("select alert_to::text from mail_settings") in ("", "[]")
        alembic("downgrade", "d8a0c2e4f6b8")
        assert psql("select count(*) from information_schema.tables where table_name like 'ops_%'") == "0"
        assert psql("select count(*) from information_schema.columns where column_name in ('queued_at', 'freed_at', 'alert_to', 'full_since', 'full_log')") == "0"
        assert psql("select count(*) from information_schema.tables where table_name = 'provider_fullness'") == "0"
        alembic("upgrade", "head")
    finally:
        subprocess.run(["dropdb", "--if-exists", db], check=True)


def test_executor_in_use():
    from vco.worker.executor import Executor

    ex = Executor("t:1:a", max_inflight=3, db_threads=1)
    assert ex.in_use() == 0
    assert ex._take()
    assert ex.in_use() == 1
    ex._give()
    ex.stop()


def test_background_requests_do_not_extend_idle(sa):
    """定时自动请求（带 x-vco-background: 1 的 GET）照样检查登录，但不刷新最后操作时间（修订 4）；别的请求照旧刷新"""
    from vco.models import AdminSession

    def last():
        with session_scope() as db:
            return db.scalars(select(AdminSession.last_used_at).where(AdminSession.revoked_at.is_(None))).one()

    with session_scope() as db:
        db.execute(update(AdminSession).values(last_used_at=text("now() - interval '10 minutes'")))
    before = last()
    assert sa.get(f"{A}/ops/alerts", headers={"x-vco-background": "1"}).status_code == 200
    assert sa.get(f"{A}/ops", headers={"x-vco-background": "1"}).status_code == 200
    assert last() == before
    assert sa.get(f"{A}/ops/alerts").status_code == 200  # 没带：照旧算操作
    assert last() > before
    with session_scope() as db:
        db.execute(update(AdminSession).values(last_used_at=text("now() - interval '31 minutes'")))
    r = sa.get(f"{A}/ops/alerts", headers={"x-vco-background": "1"})
    assert r.status_code == 401 and r.json()["details"] == {"reason": "idle"}  # 超时照样拒绝


def test_no_workers_alarm_judged_without_workers():
    """处理程序一个都没有：后端服务也能判断（judge_and_mail 不依赖处理程序），报警写进记录"""
    with session_scope() as db:
        db.execute(text("delete from ops_state"))
    assert OA.judge_and_mail(get_settings(), mail_async=False) is True
    o = _open()
    assert o["worker"][0] == "alarm" and o["worker"][1] == {"state": "none"}


def test_api_flush_loop_judges(monkeypatch):
    """后端服务的每分钟循环：到时间就判断一次（同一分钟只一次）"""
    import asyncio

    from vco.api import ops_record
    from vco.db import DbGate

    calls = []
    monkeypatch.setattr(ops_record, "judge_and_mail", lambda s: calls.append(1))
    monkeypatch.setattr(ops_record.time, "time", lambda: 1_000_000 * 60 + 30.0)  # 这一分钟已过 30 秒

    async def run():
        task = asyncio.create_task(REAL_FLUSH_LOOP(DbGate(2, 5), OA.Flusher("api:t", "api", rec=O.Recorder(clock=lambda: 0.0), clock=lambda: 0.0), tick_s=0.01))
        for _ in range(100):
            await asyncio.sleep(0.02)
            if calls:
                break
        await asyncio.sleep(0.1)  # 同一分钟不再判断
        task.cancel()

    monkeypatch.setattr(ops_record, "write", lambda rows: None)
    asyncio.run(run())
    assert calls == [1]



def test_made_up_methods_and_405_merge(client, rec):
    """独立审查 H1：编出来的请求方法、方法不允许（405）都合成一项，不按方法名各记一项"""
    for m in ("ZZ0", "ZZ1", "QQ0"):
        client.request(m, "/api/v1/health")
    client.request("DELETE", "/api/v1/health")  # 这个接口没有 DELETE：405
    keys = {k for _m, mt, k, _c in rec.take(everything=True) if mt == O.API and k}
    assert keys == {"OTHER (other)", "DELETE (other)"}, keys


def test_queue_ready_takes_latest_mark():
    """独立审查 M5：带等待放回 → 领取 → 收回（只写 queued_at、不清 not_before）后，从收回时算起，不从旧的 not_before 算"""
    from datetime import datetime, timezone

    t = lambda s: datetime(2026, 1, 1, 0, 0, s, tzinfo=timezone.utc)  # noqa: E731
    it = WorkItem(created_at=t(0), not_before=t(10), queued_at=t(30))
    assert E.queue_ready(it, None) == t(30)
    it = WorkItem(created_at=t(0), not_before=t(40), queued_at=t(30))  # 放回时要等：从可以开始算
    assert E.queue_ready(it, None) == t(40)
    assert E.queue_ready(WorkItem(created_at=t(0)), ProviderBudget(paused_until=t(3))) == t(3)


def test_stuck_pending_mail_settled():
    """独立审查低 5：“正在发”超过 ops_mail_stuck_s（发信的进程中途停了）：下一次判断时按没发出记"""
    _workers_ok()
    with session_scope() as db:
        db.add(OpsAlert(key="api", level="alarm", peak_level="alarm", started_at=text("clock_timestamp() - interval '20 minutes'"), seen_at=text("clock_timestamp()"),
                        value={"v": 0.4, "th": 0.3}, peak={"v": 0.4}, mail={"start": {"status": "pending", "n": 1, "at": "2000-01-01T00:00:00+00:00"}}))
        db.add(OpsAlert(key="push", level="alarm", peak_level="alarm", started_at=text("clock_timestamp()"), seen_at=text("clock_timestamp()"),
                        value={"v": 0.6, "th": 0.5}, peak={"v": 0.6}, mail={"start": {"status": "pending", "n": 1, "at": "2999-01-01T00:00:00+00:00"}}))
    _judge()
    with session_scope() as db:
        got = {a.key: a.mail["start"]["status"] for a in db.scalars(select(OpsAlert))}
    assert got["api"] == "failed" and got["push"] == "pending"


# ======================================================================
# 修订 8：监控自己的接口不计入接口用时；每 15 分钟汇总，24 小时 / 7 天图只读汇总
# ======================================================================


def test_ops_endpoints_not_counted_in_api_timing(sa, rec):
    sa.get(f"{A}/ops")
    sa.get(f"{A}/ops/alerts")
    sa.get(f"{A}/me")
    keys = {k for _m, mt, k, _c in rec.take(everything=True) if mt == O.API and k}
    assert "GET /api/v1/admin/me" in keys
    assert not any("/admin/ops" in k for k in keys), keys


def _seed_rollup_data():
    """往前 40 分钟到 4 小时，每分钟一份排队、接口、推送、在途、声音的记录"""
    rows = []
    for m in range(40, 240):
        v = 0.02 + (m % 7) * 0.05
        _put(O.QUEUE, "asr", "p1", m, [v] * 4)
        _put(O.QUEUE, "caption", "p2", m, [v * 2] * 3)
        _put(O.API, "", "api:1", m, [v / 2] * 5)
        _put(O.PUSH, "", "api:1", m, [v] * 2)
        _put(O.INFLIGHT, "", "p1", m, max=10 + m % 5, last=3, cap=500, n=12, total=60)
        _put(O.INFLIGHT, "", "p2", m, max=1 + m % 3, last=1, cap=500, n=12, total=12)
        _put(O.AUDIO, "opus", "p1", m, n=2, total=1000.0 * m)
    return rows


def test_rollup_matches_raw_and_is_repeatable():
    s = get_settings()
    _seed_rollup_data()
    with session_scope() as db:
        n = OA.rollup(db, s)
    assert n > 0
    with session_scope() as db:
        assert OA.rollup(db, s) == 0  # 已汇总到最新：不再做
        end = db.get(OpsState, 1).rolled_until
        assert end.minute % s.ops_rollup_min == 0 and end.second == 0
        got = OA.series_rollup(db, s, "24h")
        raw = OA.series(db, s, "24h", end)  # 直接从每分钟记录现算（同样的段）
    for k in ("labels", "q95", "q99", "api", "push", "inflight", "cap", "audio"):
        assert got[k] == raw[k], k
    assert any(v is not None for v in got["q95"]) and sum(got["audio"]) > 0
    with session_scope() as db:
        before = sorted((r.bucket, r.metric, r.n, r.max, r.bins) for r in db.scalars(select(OpsRollup)))
        db.execute(update(OpsState).values(rolled_until=None))  # 重做：结果相同
    with session_scope() as db:
        OA.rollup(db, s)
    with session_scope() as db:
        after = sorted((r.bucket, r.metric, r.n, r.max, r.bins) for r in db.scalars(select(OpsRollup)))
        assert after == before
        week = OA.series_rollup(db, s, "7d")
    assert len(week["labels"]) == 84 and week["labels"][-1] == got["labels"][-1]


def test_judge_rolls_up_and_page_uses_rollup(sa):
    _workers_ok()
    _seed_rollup_data()
    _judge()  # 负责判断的进程顺带汇总
    with session_scope() as db:
        assert db.get(OpsState, 1).rolled_until is not None and db.scalar(select(func.count()).select_from(OpsRollup)) > 0
    o = sa.get(f"{A}/ops", params={"range": "24h"}).json()
    assert any(v is not None for v in o["series"]["q95"])


def test_purge_old_rollups():
    with session_scope() as db:
        db.add(OpsRollup(bucket=text("clock_timestamp() - interval '8 days'"), metric="queue", n=1, total=0, bins={"1": 1}))
        db.add(OpsRollup(bucket=text("clock_timestamp() - interval '1 hour'"), metric="queue", n=1, total=0, bins={"1": 1}))
    with session_scope() as db:
        OA.purge(db, get_settings())
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(OpsRollup)) == 1


def test_caption_wait_from_previous_call_end(monkeypatch):
    """修订 11：有字幕视频从上一批调用结束算起（保存那段也算排队）；被限流的不记结束时刻（按 run_after，即限流要求等完）"""
    from types import SimpleNamespace

    t = [1000.0]
    monkeypatch.setattr(worker.time, "monotonic", lambda: t[0])
    worker._CALL_END.clear()
    worker._batch_done("j1", SimpleNamespace(error=None))
    assert worker._CALL_END["j1"] == (1000.0, None)  # 保存后补上 run_after
    worker._batch_done("j2", SimpleNamespace(error="model.rate_limited"))
    assert "j2" not in worker._CALL_END
    worker._batch_done("j1", SimpleNamespace(error="model.rate_limited"))  # 同一任务后来被限流：不再用上一次的结束时刻
    assert "j1" not in worker._CALL_END
    worker._CALL_END.clear()


def test_caption_ready_uses_call_end_of_this_batch_only(monkeypatch):
    """有字幕视频：只有“保存时写下的 run_after”正是这次领取的 run_after，才从上一批调用结束算；
    两个处理程序交替做同一任务时，本进程记的是更早一批的（run_after 对不上），按 run_after 算"""
    from datetime import datetime, timezone

    t = [5000.0]
    monkeypatch.setattr(worker.time, "monotonic", lambda: t[0])
    ra = datetime(2026, 11, 12, 1, 0, 0, tzinfo=timezone.utc)
    seen = {}
    worker._CALL_END["jx"] = (4998.0, ra)  # 2 秒前调用结束，保存时写下 ra；这次领取的正是 ra（1 秒前）
    monkeypatch.setattr(worker, "_claim_row", lambda db, w: ("jx", 1.0, ra))
    monkeypatch.setattr(worker, "_step", lambda w, j, *a, **k: seen.setdefault("a", worker._BATCH_READY.get(j)))
    worker.process_one("w1")
    assert seen["a"] == 4998.0
    worker._CALL_END["jx"] = (4990.0, datetime(2026, 11, 12, 0, 59, 50, tzinfo=timezone.utc))  # 更早一批的：对不上
    monkeypatch.setattr(worker, "_step", lambda w, j, *a, **k: seen.setdefault("b", worker._BATCH_READY.get(j)))
    worker.process_one("w1")
    assert seen["b"] == 4999.0
    worker._CALL_END["jx"] = (4998.0, None)  # 还没保存完（不该发生）：不用
    monkeypatch.setattr(worker, "_step", lambda w, j, *a, **k: seen.setdefault("c", worker._BATCH_READY.get(j)))
    worker.process_one("w1")
    assert seen["c"] == 4999.0
    worker._BATCH_READY.clear()
    worker._CALL_END.clear()


def test_claim_one_marks_full_after_commit(app):
    """claim_one：领取占满了这个服务的同时数量 → 提交后单独记下“已满”的起点，并清掉太早的段"""
    from tests.test_iss181_s1_worker import _audio_user

    job, tr, _a = _audio_user(app, "s4m@example.com", "s4mvid00001")
    with session_scope() as db:
        now = db.scalar(text("select extract(epoch from clock_timestamp())"))
        db.add(ProviderBudget(profile_id=tr, concurrency=2))
        db.add(ProviderFullness(profile_id=tr, full_log=[[1.0, 2.0], [float(now) - 5, float(now) - 4]]))
        _item(db, job, tr, kind="translate", status="leased", lease_owner="o:x", lease_expires_at=text("clock_timestamp() + interval '60 seconds'"))
        _item(db, job, tr, kind="translate")
    assert E.claim_one("w:x") is not None
    with session_scope() as db:
        f = db.get(ProviderFullness, tr)
        assert f.full_since is not None and len(f.full_log) == 1  # 太早的 [1, 2] 已清掉
    E._ITEM_READY.clear()


def test_full_marks_written_by_background_thread(app):
    """正式运行时领取后写“已满”交给后台线程（领取不等它）；线程写完后预算行有起点"""
    from tests.test_iss181_s1_worker import _audio_user

    job, tr, _a = _audio_user(app, "s4t@example.com", "s4tvid00001")
    with session_scope() as db:
        db.add(ProviderBudget(profile_id=tr, concurrency=2))
    with session_scope() as db:
        now = db.scalar(text("select clock_timestamp()"))
    REAL_SUBMIT([("fill", tr, now)])
    E._FULL_MARKS.submit(lambda: None).result(timeout=10)  # 等后台线程做完前面的
    with session_scope() as db:
        assert db.get(ProviderFullness, tr).full_since == now


def test_sampling_fixed_share_and_unsampled_does_nothing(app, monkeypatch):
    """修订 13：按模型配置编号固定抽 1 / ops_queue_sample_n；没抽中的领取与保存不读不写已满时段、不记排队"""
    monkeypatch.setattr(E, "sampled_key", REAL_SAMPLED_KEY)  # 自动夹具改成了全部抽中：这里用原来的
    ids = [f"prf_{i:05d}" for i in range(5000)]
    picked = [p for p in ids if REAL_SAMPLED(p)]
    assert 350 <= len(picked) <= 650  # 约 1/10
    assert picked == [p for p in ids if REAL_SAMPLED(p)] and not REAL_SAMPLED(None)  # 固定：同一个总是同样结果
    monkeypatch.setenv("VCO_OPS_QUEUE_SAMPLE_N", "1")
    get_settings.cache_clear()
    try:
        assert all(REAL_SAMPLED(p) for p in ids[:50])  # 1 = 全部
    finally:
        get_settings.cache_clear()
    from tests.test_iss181_s1_worker import _audio_user

    monkeypatch.setattr(E, "sampled_profile", lambda pid: False)
    job, tr, _a = _audio_user(app, "s4s@example.com", "s4svid00001")
    with session_scope() as db:
        db.add(ProviderBudget(profile_id=tr, concurrency=2))
        db.add(ProviderFullness(profile_id=tr, full_since=text("clock_timestamp() - interval '3 seconds'")))
        _item(db, job, tr, kind="translate", status="leased", lease_owner="o:x", lease_expires_at=text("clock_timestamp() + interval '60 seconds'"))
        _item(db, job, tr, kind="translate")
    with session_scope() as db:
        iid = E.claim_item(db, "w:x")
        assert iid is not None and "ops_fullness" not in db.info and "ops_ready" not in db.info  # 占满了也不记，也不记排队
        E.budget_result(db, tr, True)
        assert "ops_freed" not in db.info
    assert iid not in E._ITEM_READY


def test_queue_record_switch_off(client, rec, monkeypatch):
    """ISS-193：关掉排队等待记录后，有字幕 / 没字幕视频都不记、不抽"""
    from tests.conftest import login
    from tests.test_human_path import FakeModel, _cues, _job, _translation_profile, _upload, _video

    monkeypatch.setenv("VCO_OPS_QUEUE_ENABLED", "false")
    get_settings.cache_clear()
    try:
        monkeypatch.setattr(E, "sampled_key", REAL_SAMPLED_KEY)
        monkeypatch.setattr(E, "sampled_profile", REAL_SAMPLED)
        assert not REAL_SAMPLED_KEY("anything") and not REAL_SAMPLED("prf_x")
        login(client)
        job_id = _job(client, _video(client), _translation_profile(client))
        assert _upload(client, job_id, _cues(20)).json()["accepted"]
        fake = FakeModel()
        for _ in range(20):
            if not worker.process_one("w1", http_factory=fake.factory()):
                break
        assert fake.calls and _all(rec, O.QUEUE) == []
        assert worker._BATCH_READY == {} and job_id not in worker._CALL_END
    finally:
        get_settings.cache_clear()


def test_claim_rollback_leaves_no_ready(app):
    """第二次独立审查低 4：领取事务没提交成功（回滚）时，内存里不留“可以开始”的记录"""
    from tests.test_iss181_s1_worker import _audio_user

    job, _tr, asr_p = _audio_user(app, "s4rb@example.com", "s4rbvid0001")
    with session_scope() as db:
        i1 = _item(db, job, asr_p)
    with pytest.raises(RuntimeError):
        with session_scope() as db:
            assert E.claim_item(db, "w:x") == i1
            assert "ops_ready" in db.info
            raise RuntimeError("commit fails")
    assert i1 not in E._ITEM_READY


def test_batch_done_never_raises(monkeypatch, caplog):
    """第二次独立审查 M-a：记有字幕视频一批结束的时刻出错，只记日志，不影响这一批的保存"""
    from types import SimpleNamespace

    monkeypatch.setattr(worker.engine, "sampled_key", lambda k: (_ for _ in ()).throw(RuntimeError("boom")))
    worker._batch_done("jz", SimpleNamespace(error=None))  # 不抛出
    assert "batch end not recorded" in caplog.text
    worker._CALL_END.clear()


def test_timing_record_switch_off(rec, monkeypatch):
    """ISS-193（用户选“再加一个开关”）：关掉接口用时与推送用时记录后，不装中间件，接口和推送都不记；排队等待不受影响"""
    import threading

    from tests.sse_live import live_server, wait_subscribed
    from tests.test_jobs import _live_job
    from vco.api.main import create_app
    from vco.api.ops_record import OpsTiming
    from vco.app.jobs import emit
    from vco.models import Job

    monkeypatch.setenv("VCO_OPS_TIMING_ENABLED", "false")
    get_settings.cache_clear()
    try:
        assert get_settings().ops_queue_enabled  # 两个开关互不影响
        app = create_app()
        assert not any(m.cls is OpsTiming for m in app.user_middleware)
        with live_server(app) as base:
            _tc, job_id, cookies = _live_job(app)
            got: list[str] = []

            def run():
                with httpx.Client(base_url=base, cookies=cookies, timeout=30) as h, h.stream("GET", f"/api/v1/jobs/{job_id}/events") as r:
                    for line in r.iter_lines():
                        if line.startswith("event: "):
                            got.append(line[7:])
                            if line[7:] == "job.warning":
                                return

            th = threading.Thread(target=run, daemon=True)
            th.start()
            wait_subscribed(app, job_id)
            end = time.time() + 10
            while not got and time.time() < end:
                time.sleep(0.02)
            assert got
            with session_scope() as db:
                emit(db, db.get(Job, job_id), "job.warning", {"code": "x"})
            th.join(10)
            assert got[-1] == "job.warning"
            httpx.get(base + "/api/v1/health", timeout=10)
            assert _all(rec, O.PUSH) == [] and _all(rec, O.API) == []
    finally:
        get_settings.cache_clear()

