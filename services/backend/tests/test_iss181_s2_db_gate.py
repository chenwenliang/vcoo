"""ISS-184 / ISS-181 S2.1（PLAN-025-v4-S2 D1、D4）：数据库名额。

ISS-184：同步接口的一个请求要先后借几次线程，第一次查库后一直占着连接；高峰时“占连接等线程”与“占线程等连接”互相等待，
直到连接池超时、请求出错。这里把线程、连接缩小后让很多请求同时到达来复现，并验名额的各条规则。"""

from __future__ import annotations

import asyncio
import contextlib
import time

import anyio
import anyio.to_thread
import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event

from tests.conftest import WEB, login
from vco import db as vdb
from vco.config import get_settings

POOL_TIMEOUT_S = 3  # 等连接超时（缩小，改前代码卡住时测试不用等 30 秒）


@pytest.fixture
def small(monkeypatch):
    """线程 4 个、连接 2 个（不临时多开）、名额 1 个（满足“连接总数 ≥ 名额 × 2”）"""
    monkeypatch.setenv("VCO_API_DB_SLOTS", "1")
    monkeypatch.setenv("VCO_API_THREADS", "4")
    monkeypatch.setenv("VCO_DB_POOL_SIZE", "2")
    monkeypatch.setenv("VCO_DB_MAX_OVERFLOW", "0")
    monkeypatch.setenv("VCO_DB_POOL_TIMEOUT_S", str(POOL_TIMEOUT_S))
    get_settings.cache_clear()
    engine = create_engine(get_settings().database_url, pool_pre_ping=True, pool_size=2, max_overflow=0, pool_timeout=POOL_TIMEOUT_S)
    vdb.get_engine.cache_clear()
    vdb._factory.cache_clear()
    monkeypatch.setattr(vdb, "get_engine", lambda: engine)  # 改前代码没有这几项设置：直接换成小连接池（改前改后一样）
    yield engine
    monkeypatch.undo()
    vdb._factory.cache_clear()
    engine.dispose()
    get_settings.cache_clear()


def _cookies(app) -> httpx.Cookies:
    with TestClient(app, base_url=WEB) as c:
        login(c)
        return httpx.Cookies({k: v for k, v in c.cookies.items()})


async def _burst(app, cookies, n: int, path: str = "/api/v1/me/preferences", threads: int = 4) -> list[httpx.Response]:
    anyio.to_thread.current_default_thread_limiter().total_tokens = threads  # 同 lifespan 的设置（ASGITransport 不跑 lifespan）
    transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
    async with httpx.AsyncClient(transport=transport, base_url=WEB, cookies=cookies, timeout=60) as c:
        return await asyncio.gather(*(c.get(path) for _ in range(n)))


def test_burst_no_mutual_wait(app, small):
    """ISS-184 复现：30 个请求同时读偏好。改前：线程与连接互相等待，部分请求等满连接超时后出错；改后全部成功、不等超时"""
    cookies = _cookies(app)
    t0 = time.monotonic()
    rs = _run(_burst(app, cookies, 30))
    took = time.monotonic() - t0
    codes = [r.status_code for r in rs]
    assert codes.count(200) == 30, codes
    assert took < POOL_TIMEOUT_S, f"用了 {took:.1f} 秒：有请求等到了连接超时"


def _run(coro):
    return asyncio.run(coro)


def test_wait_limit_answers_service_unavailable(app, small, monkeypatch):
    """名额被占满超过 api_db_wait_s：回答 service.unavailable（503，可重试），不开事务"""
    monkeypatch.setenv("VCO_API_DB_WAIT_S", "0.2")
    get_settings.cache_clear()
    cookies = _cookies(app)
    app.state.db_gate = None  # 按新设置重建

    async def go():
        gate = vdb.gate_of(app)
        async with gate.hold():  # 别人一直占着唯一的名额
            rs = await _burst(app, cookies, 1)
        return rs[0], gate.in_use()

    r, left = _run(go())
    assert r.status_code == 503 and r.json()["code"] == "service.unavailable" and r.json()["retryable"] is True
    assert left == 0


def test_slot_returned_after_error_and_cancel(app, small):
    """请求出错（找不到）、等名额时被取消（客户端断开），名额都归还；之后照常能用"""
    cookies = _cookies(app)

    async def go():
        gate = vdb.gate_of(app)
        rs = await _burst(app, cookies, 3, path="/api/v1/library/lib_missing")
        assert [r.status_code for r in rs] == [404] * 3
        assert gate.in_use() == 0
        async with gate.hold():
            waiting = asyncio.ensure_future(_burst(app, cookies, 2))
            await asyncio.sleep(0.2)
            assert not waiting.done()  # 在门口等名额
            waiting.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await waiting
        assert gate.in_use() == 0
        rs = await _burst(app, cookies, 5)
        return [r.status_code for r in rs], gate.in_use()

    codes, left = _run(go())
    assert codes == [200] * 5 and left == 0


def test_gate_waits_in_loop_not_thread():
    """等名额不占线程：名额占满时，100 个在等的不借线程（线程数只有 2 也不影响别的线程工作）"""

    async def go():
        anyio.to_thread.current_default_thread_limiter().total_tokens = 2
        gate = vdb.DbGate(1, 5)
        order: list[int] = []

        async def one(i):
            async with gate.hold():
                await anyio.to_thread.run_sync(order.append, i)

        async with gate.hold():
            tasks = [asyncio.ensure_future(one(i)) for i in range(100)]
            await asyncio.sleep(0.05)
            assert await anyio.to_thread.run_sync(lambda: "free") == "free"  # 线程没被等名额的占住
            assert not order
        await asyncio.gather(*tasks)
        return sorted(order), gate.in_use()

    got, left = _run(go())
    assert got == list(range(100)) and left == 0


def test_delete_with_audio_uses_two_connections_and_still_fits(app, small, client):
    """删除带临时声音的字幕：提交时另开一个会话写删除时间（短暂两个连接）。名额 1、连接 2 时与同时读偏好的请求一起照常完成"""
    from tests.test_audio_path import Capture
    from tests.test_audio_path import _start as _start_audio
    from tests.test_f09_2 import talk
    from tests.test_f10_5 import _audio_item

    job_id = _start_audio(client, duration_ms=30_000)
    Capture(client, job_id).send(talk(6))
    item = _audio_item(client, job_id)
    peak = {"now": 0, "max": 0}

    @event.listens_for(small, "checkout")
    def _out(*_):
        peak["now"] += 1
        peak["max"] = max(peak["max"], peak["now"])

    @event.listens_for(small, "checkin")
    def _in(*_):
        peak["now"] -= 1

    cookies = httpx.Cookies({k: v for k, v in client.cookies.items()})
    csrf = client.headers["x-vco-csrf"]

    async def go():
        anyio.to_thread.current_default_thread_limiter().total_tokens = 4
        transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
        async with httpx.AsyncClient(transport=transport, base_url=WEB, cookies=cookies, headers={"x-vco-csrf": csrf, "origin": WEB}, timeout=60) as c:
            return await asyncio.gather(c.delete(f"/api/v1/library/{item}"), *(c.get("/api/v1/me/preferences") for _ in range(10)))

    rs = _run(go())
    assert [r.status_code for r in rs] == [200] * 11, [r.text for r in rs if r.status_code != 200]
    assert peak["max"] == 2  # 删除那一刻确实两个连接（所以要求连接总数 ≥ 名额 × 2）


def test_event_stream_fetch_takes_slot():
    """推送每次补读先拿名额、读完就还；等新事件期间不占名额"""
    from vco.api.sse import event_stream

    class _N:
        def subscribe(self, job_id):
            return asyncio.Event()

        def unsubscribe(self, job_id, ev):
            pass

    async def go():
        gate = vdb.DbGate(1, 5)
        sem = gate._sem()  # 补读在线程里执行：先取这个循环的名额，线程里只读数
        seen = []

        def fetch(after):
            seen.append(gate.slots - sem._value)
            return True, [], False

        gen = event_stream(_N(), "job_x", 0, fetch, heartbeat_s=0.05, gate=gate)
        assert (await gen.__anext__()).startswith("retry:")
        async with gate.hold():
            nxt = asyncio.ensure_future(gen.__anext__())
            await asyncio.sleep(0.1)
            assert not seen  # 名额被占：补读在等
        assert await nxt == ": ping\n\n"  # 补读完，等事件期间心跳
        assert seen == [1] and gate.in_use() == 0
        await gen.aclose()

    _run(go())


def test_event_stream_slot_timeout_keeps_stream():
    """补读等名额超时（审查低-2）：推送不断开，发一行保活后再等名额，拿到后照常补读送出"""
    from vco.api.sse import event_stream

    class _N:
        def subscribe(self, job_id):
            return asyncio.Event()

        def unsubscribe(self, job_id, ev):
            pass

    async def go():
        gate = vdb.DbGate(1, 0.05)

        def fetch(after):
            return True, [(after + 1, "cue.finalized", {"n": after + 1})], False

        gen = event_stream(_N(), "job_x", 0, fetch, heartbeat_s=5, gate=gate)
        assert (await gen.__anext__()).startswith("retry:")
        async with gate.hold():
            assert await gen.__anext__() == ": busy\n\n"  # 等名额超时：不抛错、不断开
        assert (await gen.__anext__()).startswith("id: 1\n")  # 名额空出后照常补读
        assert gate.in_use() == 0
        await gen.aclose()

    _run(go())


def test_event_stream_requires_gate():
    """推送必须带名额（审查低-8）：不能不传而绕过名额"""
    import inspect

    from vco.api.sse import event_stream

    assert inspect.signature(event_stream).parameters["gate"].default is inspect.Parameter.empty


@pytest.mark.parametrize(
    ("env", "msg"),
    [
        ({"VCO_API_DB_SLOTS": "11"}, "少于名额的 2 倍"),
        ({"VCO_API_DB_SLOTS": "5", "VCO_API_THREADS": "5"}, "不多于名额"),
    ],
)
def test_startup_refuses_bad_capacity(monkeypatch, env, msg):
    """名额与连接、线程的数量关系不满足：后端不启动，说明哪一项不够"""
    for k, v in env.items():
        monkeypatch.setenv(k, v)
    get_settings.cache_clear()
    try:
        from vco.api.main import create_app

        with pytest.raises(RuntimeError, match=msg), TestClient(create_app(), base_url=WEB):
            pass
    finally:
        get_settings.cache_clear()


def test_startup_sets_threads_and_default_capacity_ok(monkeypatch):
    """默认设置满足检查（连接 10 + 10、名额 10、线程 40，与改前相同）；启动时按 api_threads 设线程数"""
    monkeypatch.setenv("VCO_API_THREADS", "37")
    get_settings.cache_clear()
    try:
        from vco.api.main import create_app

        app = create_app()

        @app.get("/__test/threads")
        async def threads():
            return {"n": anyio.to_thread.current_default_thread_limiter().total_tokens}

        with TestClient(app, base_url=WEB) as c:
            assert c.get("/__test/threads").json() == {"n": 37}
        s = get_settings()
        assert (s.db_pool_size, s.db_max_overflow, s.db_pool_timeout_s, s.api_db_slots) == (10, 10, 30.0, 10)
    finally:
        get_settings.cache_clear()


def test_engine_and_listener_use_settings(monkeypatch):
    """连接池大小、等连接上限来自设置（不写死）；推送监听可单独设直连地址（经 PgBouncer 时用）"""
    from vco.api.sse import Notifier

    monkeypatch.setenv("VCO_DB_POOL_SIZE", "3")
    monkeypatch.setenv("VCO_DB_MAX_OVERFLOW", "4")
    monkeypatch.setenv("VCO_DB_POOL_TIMEOUT_S", "7")
    get_settings.cache_clear()
    vdb.get_engine.cache_clear()
    try:
        pool = vdb.get_engine().pool
        assert (pool.size(), pool._max_overflow, pool._timeout) == (3, 4, 7)
        assert Notifier(get_settings()).dsn == get_settings().database_url.replace("postgresql+psycopg://", "postgresql://")
        monkeypatch.setenv("VCO_LISTEN_DATABASE_URL", "postgresql+psycopg://vco:x@127.0.0.1:5432/direct")
        get_settings.cache_clear()
        assert Notifier(get_settings()).dsn == "postgresql://vco:x@127.0.0.1:5432/direct"
    finally:
        vdb.get_engine().dispose()
        vdb.get_engine.cache_clear()
        vdb._factory.cache_clear()
        get_settings.cache_clear()

