"""PLAN-032-v1（ISS-214、ISS-216）：测试连接等模型回答时不占数据库名额、同时等回答的有上限；域名格式不对时回答“地址不合格”。

编号对应 Plan 第四节第 9 条单元测试 ①–⑦。同时发生的请求都在同一个事件循环里（ASGITransport），名额才是同一份。
"""

from __future__ import annotations

import asyncio
import logging
import threading
import time
from datetime import timedelta

import anyio.to_thread
import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import event, func, select

from tests.conftest import WEB, login, new_client
from tests.test_iss135_141 import provider  # noqa: F401  测试里调模型会停住、直到放开的假服务商
from tests.test_iss181_s2_db_gate import small  # noqa: F401  名额 1 个、线程 4 个、连接 2 个
from tests.test_profiles import ok_chat, save
from vco import db as vdb
from vco.app import profiles
from vco.app.common import utcnow
from vco.config import get_settings
from vco.db import session_scope
from vco.domain.endpoints import check_endpoint
from vco.errors import AppError
from vco.models import ModelProfile, ProviderCredential, UsageRecord


@pytest.fixture(autouse=True)
def _settings_back(monkeypatch):
    """改过的设置在测试结束后还原，不带到后面的测试"""
    yield
    monkeypatch.undo()
    get_settings.cache_clear()


def _account(app, email: str) -> dict:
    c = new_client(app)
    user = login(c, email)
    pid = save(c).json()["id"]
    return {"uid": user["id"], "pid": pid, "cookies": httpx.Cookies({k: v for k, v in c.cookies.items()}), "csrf": c.headers["x-vco-csrf"]}


def _ac(transport, acct: dict) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=transport, base_url=WEB, cookies=acct["cookies"], headers={"x-vco-csrf": acct["csrf"]}, timeout=60)


def _transport(app) -> httpx.ASGITransport:
    anyio.to_thread.current_default_thread_limiter().total_tokens = get_settings().api_threads  # 同 lifespan（ASGITransport 不跑 lifespan）
    return httpx.ASGITransport(app=app, raise_app_exceptions=False)


async def _until(cond, timeout: float = 10) -> None:
    t0 = time.monotonic()
    while not cond():
        assert time.monotonic() - t0 < timeout, "等待超时"
        await asyncio.sleep(0.01)


def _wait_s(monkeypatch, app, seconds: float) -> None:
    monkeypatch.setenv("VCO_API_DB_WAIT_S", str(seconds))
    get_settings.cache_clear()
    app.state.db_gate = None


def _free_seats(app) -> int:
    seats = app.state.profile_test_seats
    n = 0
    while n <= 100 and seats.acquire(blocking=False):
        n += 1
    for _ in range(n):
        seats.release()
    return n


def _profile(pid: str) -> ModelProfile:
    with session_scope() as db:
        return db.get(ModelProfile, pid)


def _test_usage(pid: str) -> int:
    with session_scope() as db:
        return db.scalar(select(func.count()).select_from(UsageRecord).where(UsageRecord.profile_id == pid, UsageRecord.operation == "capability_test"))


# ---------------- ①② 测试连接等回答时，别的请求照常拿到名额；放行后照常写结果 ----------------


def test_u1_other_request_gets_slot_while_test_waits(app, small, provider, monkeypatch):
    """① 名额 1 个、一个测试连接停在调用模型服务时，另一个账户读配置 200（改前等满名额回答 503）"""
    _wait_s(monkeypatch, app, 0.5)
    a, b = _account(app, "u1-a@example.com"), _account(app, "u1-b@example.com")

    async def go():
        transport, gate = _transport(app), vdb.gate_of(app)
        provider.gate = threading.Event()
        try:
            async with _ac(transport, a) as ca, _ac(transport, b) as cb:
                testing = asyncio.ensure_future(ca.post(f"/api/v1/model-profiles/{a['pid']}/test"))
                await _until(lambda: len(provider.calls) == 1)
                other = await cb.get("/api/v1/model-profiles")
                in_call = gate.in_use()
                provider.gate.set()
                return other, in_call, await testing, gate.in_use()
        finally:
            provider.gate.set()

    other, in_call, tested, left = asyncio.run(go())
    assert other.status_code == 200, other.text
    assert in_call == 0
    assert tested.status_code == 200 and tested.json()["test_status"] == "passed"
    assert left == 0


def test_u2_result_and_cost_written_after_slot_lent(app, small, provider, monkeypatch):
    """② 等回答期间别的请求用过、又还了名额；放行后测试连接照常写结果、记费用、清标记，名额回到 0"""
    _wait_s(monkeypatch, app, 0.5)
    a, b = _account(app, "u2-a@example.com"), _account(app, "u2-b@example.com")

    async def go():
        transport, gate = _transport(app), vdb.gate_of(app)
        provider.gate = threading.Event()
        try:
            async with _ac(transport, a) as ca, _ac(transport, b) as cb:
                testing = asyncio.ensure_future(ca.post(f"/api/v1/model-profiles/{a['pid']}/test"))
                await _until(lambda: len(provider.calls) == 1)
                codes = [(await cb.get("/api/v1/model-profiles")).status_code for _ in range(3)]
                provider.gate.set()
                return codes, await testing, gate.in_use()
        finally:
            provider.gate.set()

    codes, tested, left = asyncio.run(go())
    assert codes == [200] * 3
    assert tested.status_code == 200 and tested.json()["test_status"] == "passed"
    p = _profile(a["pid"])
    assert (p.test_status, p.test_started_at) == ("passed", None) and p.tested_at is not None
    assert _test_usage(a["pid"]) == 1
    assert left == 0 and _free_seats(app) == get_settings().profile_test_concurrent


# ---------------- ③ 写结果前要拿回名额时名额被占着 ----------------


def test_u3a_slot_freed_within_wait_result_written(app, small, provider, monkeypatch):
    """③ 测试连接要写结果时名额被别人占着，等待上限内空出来：照常写结果和费用"""
    _wait_s(monkeypatch, app, 3)
    a = _account(app, "u3a@example.com")

    async def go():
        transport, gate = _transport(app), vdb.gate_of(app)
        provider.gate = threading.Event()
        try:
            async with _ac(transport, a) as ca:
                testing = asyncio.ensure_future(ca.post(f"/api/v1/model-profiles/{a['pid']}/test"))
                await _until(lambda: len(provider.calls) == 1)
                async with gate.hold():  # 别人拿走了唯一的名额（改前：测试连接一直占着，这里等满上限后出错）
                    provider.gate.set()
                    await asyncio.sleep(0.5)
                    waiting = not testing.done()  # 模型已回答，测试连接在等名额
                return waiting, await testing, gate.in_use()
        finally:
            provider.gate.set()

    waiting, tested, left = asyncio.run(go())
    assert waiting
    assert tested.status_code == 200 and tested.json()["test_status"] == "passed"
    assert _profile(a["pid"]).test_started_at is None and _test_usage(a["pid"]) == 1
    assert left == 0


def test_u3b_slot_not_back_within_wait_nothing_written(app, small, provider, monkeypatch, caplog):
    """③ 等名额超过上限（Q2 = B）：回答 service.unavailable，结果和费用不写，名额数回到 0；
    “正在测试”标记留着，过期后同一份配置可以再测；调用没出错，不写错误日志（修订 2 复核中-1）"""
    _wait_s(monkeypatch, app, 0.3)
    a = _account(app, "u3b@example.com")

    async def go():
        transport, gate = _transport(app), vdb.gate_of(app)
        provider.gate = threading.Event()
        try:
            async with _ac(transport, a) as ca:
                testing = asyncio.ensure_future(ca.post(f"/api/v1/model-profiles/{a['pid']}/test"))
                await _until(lambda: len(provider.calls) == 1)
                async with gate.hold():
                    provider.gate.set()
                    tested = await testing
                    held_by_us = gate.in_use()
                return tested, held_by_us, gate.in_use()
        finally:
            provider.gate.set()

    with caplog.at_level(logging.ERROR):
        tested, held_by_us, left = asyncio.run(go())
    assert tested.status_code == 503 and tested.json()["code"] == "service.unavailable" and tested.json()["retryable"] is True
    assert [r.getMessage() for r in caplog.records if r.name == "vco.db" and r.levelno >= logging.ERROR] == []
    assert held_by_us == 1 and left == 0
    assert _free_seats(app) == get_settings().profile_test_concurrent
    p = _profile(a["pid"])
    assert (p.test_status, p.tested_at) == ("untested", None) and p.test_started_at is not None
    assert _test_usage(a["pid"]) == 0
    with session_scope() as db:
        db.get(ModelProfile, a["pid"]).test_started_at = utcnow() - timedelta(seconds=get_settings().profile_test_total_s + profiles.TEST_MARK_SLACK_S + 1)

    async def again():
        async with _ac(_transport(app), a) as ca:
            return await ca.post(f"/api/v1/model-profiles/{a['pid']}/test")

    r = asyncio.run(again())
    assert r.status_code == 200 and r.json()["test_status"] == "passed"


def test_u3c_error_in_call_and_slot_not_back_is_logged(app, small, provider, monkeypatch, caplog):
    """③④ 调用中程序意外出错、又拿不回名额（修订 2，审查低-1）：回答 service.unavailable，原来的错误写进日志；不再用数据库"""
    _wait_s(monkeypatch, app, 0.3)
    a = _account(app, "u3c@example.com")
    release = threading.Event()

    def boom(req):
        assert release.wait(20)
        raise RuntimeError("unexpected-u3c")

    provider.handler = boom

    async def go():
        transport, gate = _transport(app), vdb.gate_of(app)
        try:
            async with _ac(transport, a) as ca:
                testing = asyncio.ensure_future(ca.post(f"/api/v1/model-profiles/{a['pid']}/test"))
                await _until(lambda: len(provider.calls) == 1)
                async with gate.hold():
                    release.set()
                    r = await testing
                return r, gate.in_use()
        finally:
            release.set()

    with caplog.at_level(logging.ERROR):
        r, left = asyncio.run(go())
    assert r.status_code == 503 and r.json()["code"] == "service.unavailable"
    assert left == 0 and _free_seats(app) == get_settings().profile_test_concurrent
    logged = [rec for rec in caplog.records if rec.levelno >= logging.ERROR and rec.exc_info and "unexpected-u3c" in str(rec.exc_info[1])]
    assert logged, "原来的错误没有写进日志"
    assert _profile(a["pid"]).test_started_at is not None and _test_usage(a["pid"]) == 0


def test_u3d_cancelled_while_waiting_for_slot_no_db(app, small, provider, monkeypatch):
    """③ 请求在等拿回名额时被取消（修订 2，审查低-2）：和拿不回名额一样，不再用数据库；名额回到 0，标记到期自动失效"""
    _wait_s(monkeypatch, app, 3)
    a = _account(app, "u3d@example.com")
    used: list[float] = []

    def stmt(*_a):
        used.append(time.monotonic())

    event.listen(small, "before_cursor_execute", stmt)
    event.listen(small.pool, "checkout", stmt)
    win: dict[str, float] = {}

    async def go():
        transport, gate = _transport(app), vdb.gate_of(app)
        provider.gate = threading.Event()
        try:
            async with _ac(transport, a) as ca:
                testing = asyncio.ensure_future(ca.post(f"/api/v1/model-profiles/{a['pid']}/test"))
                await _until(lambda: len(provider.calls) == 1)
                async with gate.hold():  # 别人占着唯一的名额
                    win["start"] = time.monotonic()
                    provider.gate.set()
                    await asyncio.sleep(0.3)  # 模型已回答，测试连接在等名额
                    testing.cancel()
                    await asyncio.wait([testing], timeout=5)
                    await _until(lambda: _free_seats(app) == get_settings().profile_test_concurrent, 5)
                    await asyncio.sleep(0.3)
                    win["end"] = time.monotonic()
                return testing.cancelled(), gate.in_use()
        finally:
            provider.gate.set()

    try:
        cancelled, left = asyncio.run(go())
    finally:
        event.remove(small, "before_cursor_execute", stmt)
        event.remove(small.pool, "checkout", stmt)
    assert cancelled and left == 0
    assert [t for t in used if win["start"] <= t <= win["end"]] == [], "别人占着名额时，这个请求用了数据库"
    assert _profile(a["pid"]).test_started_at is not None and _test_usage(a["pid"]) == 0


def test_u3e_error_in_call_then_cancelled_is_logged(app, small, provider, monkeypatch, caplog):
    """③④ 调用中程序意外出错、在等拿回名额时请求又被取消（修订 2 复核建议-4）：原来的错误写进日志；不再用数据库"""
    _wait_s(monkeypatch, app, 3)
    a = _account(app, "u3e@example.com")
    release = threading.Event()

    def boom(req):
        assert release.wait(20)
        raise RuntimeError("unexpected-u3e")

    provider.handler = boom

    async def go():
        transport, gate = _transport(app), vdb.gate_of(app)
        try:
            async with _ac(transport, a) as ca:
                testing = asyncio.ensure_future(ca.post(f"/api/v1/model-profiles/{a['pid']}/test"))
                await _until(lambda: len(provider.calls) == 1)
                async with gate.hold():
                    release.set()
                    await asyncio.sleep(0.3)  # 调用已出错，测试连接在等名额
                    testing.cancel()
                    await asyncio.wait([testing], timeout=5)
                    await _until(lambda: _free_seats(app) == get_settings().profile_test_concurrent, 5)
                return testing.cancelled(), gate.in_use()
        finally:
            release.set()

    with caplog.at_level(logging.ERROR):
        cancelled, left = asyncio.run(go())
    assert cancelled and left == 0
    logged = [rec for rec in caplog.records if rec.name == "vco.db" and rec.exc_info and "unexpected-u3e" in str(rec.exc_info[1])]
    assert logged, "原来的错误没有写进日志"
    assert _profile(a["pid"]).test_started_at is not None and _test_usage(a["pid"]) == 0


# ---------------- ④ 调用中出错：名额、同时测试的位置都还回去 ----------------


def test_u4a_model_service_error_returns_slot_and_seat(app, small, provider):
    """④ 模型服务回答出错：照现在的规则记失败；名额、位置都还回，标记清掉"""
    a = _account(app, "u4a@example.com")
    provider.handler = lambda req: httpx.Response(500, json={"error": {"message": "boom"}})

    async def go():
        async with _ac(_transport(app), a) as ca:
            r = await ca.post(f"/api/v1/model-profiles/{a['pid']}/test")
        return r, vdb.gate_of(app).in_use()

    r, left = asyncio.run(go())
    assert r.status_code == 200 and r.json()["test_status"] == "failed"
    assert left == 0 and _free_seats(app) == get_settings().profile_test_concurrent
    assert _profile(a["pid"]).test_started_at is None


def test_u4b_unexpected_error_returns_slot_and_seat(app, small, provider):
    """④ 调用中程序意外出错：回答 internal；名额、位置都还回，标记清掉；之后可以再测"""
    a = _account(app, "u4b@example.com")

    def boom(req):
        raise RuntimeError("unexpected")

    provider.handler = boom

    async def go():
        async with _ac(_transport(app), a) as ca:
            r = await ca.post(f"/api/v1/model-profiles/{a['pid']}/test")
        return r, vdb.gate_of(app).in_use()

    r, left = asyncio.run(go())
    assert r.status_code == 500 and r.json()["code"] == "internal"
    assert left == 0 and _free_seats(app) == get_settings().profile_test_concurrent
    assert _profile(a["pid"]).test_started_at is None
    provider.handler = ok_chat

    async def again():
        async with _ac(_transport(app), a) as ca:
            return await ca.post(f"/api/v1/model-profiles/{a['pid']}/test")

    assert asyncio.run(again()).json()["test_status"] == "passed"


# ---------------- ⑤ 同时测试满了 ----------------


def test_u5_concurrent_tests_over_limit_refused(app, provider, monkeypatch):
    """⑤ 默认上限 20 个（Q1 = A）：20 个测试连接停在调用模型时，第 21 个回答 service.unavailable，
    不调用模型、不记费用、清标记；前面的照常完成，名额回到 0、位置全部还回"""
    monkeypatch.setenv("VCO_REGISTER_PER_IP_HOUR", "100")  # 要注册 21 个账户
    get_settings.cache_clear()
    limit = get_settings().profile_test_concurrent
    assert limit == 20
    accts = [_account(app, f"u5-{i}@example.com") for i in range(limit + 1)]
    first, last = accts[:limit], accts[limit]

    async def go():
        transport, gate = _transport(app), vdb.gate_of(app)
        provider.gate = threading.Event()
        try:
            clients = [_ac(transport, a) for a in accts]
            tests = [asyncio.ensure_future(c.post(f"/api/v1/model-profiles/{a['pid']}/test")) for c, a in zip(clients[:limit], first)]
            await _until(lambda: len(provider.calls) == limit)
            extra = await clients[limit].post(f"/api/v1/model-profiles/{last['pid']}/test")
            calls, in_call = len(provider.calls), gate.in_use()
            provider.gate.set()
            done = await asyncio.gather(*tests)
            for c in clients:
                await c.aclose()
            return extra, calls, in_call, done, gate.in_use()
        finally:
            provider.gate.set()

    extra, calls, in_call, done, left = asyncio.run(go())
    assert extra.status_code == 503 and extra.json()["code"] == "service.unavailable" and extra.json()["retryable"] is True
    assert calls == limit and in_call == 0
    assert [r.status_code for r in done] == [200] * limit and {r.json()["test_status"] for r in done} == {"passed"}
    assert left == 0 and _free_seats(app) == limit
    p = _profile(last["pid"])
    assert (p.test_status, p.test_started_at) == ("untested", None)
    assert _test_usage(last["pid"]) == 0


# ---------------- ⑥ 直接调用 test_profile（不传名额与位置）照旧 ----------------


def test_u6_direct_call_without_slot_and_seats(app, client, provider):
    """⑥ 不经接口、直接调用（不给名额与位置）：照旧测试通过、记费用、清标记"""
    user = login(client, "u6@example.com")
    pid = save(client).json()["id"]
    with session_scope() as db, httpx.Client(transport=httpx.MockTransport(ok_chat)) as http:
        out = profiles.test_profile(db, get_settings(), user["id"], pid, http, lambda h, p: ["93.184.216.34"])
    assert out["test_status"] == "passed"
    assert _profile(pid).test_started_at is None and _test_usage(pid) == 1


# ---------------- ⑦ 域名格式不对（ISS-216） ----------------


BAD_HOSTS = ["https://api..openai.com/v1", "https://" + "a" * 64 + ".example.com/v1"]


@pytest.mark.parametrize("endpoint", BAD_HOSTS, ids=["two-dots", "label-64"])
def test_u7_bad_host_format_is_endpoint_invalid(app, endpoint):
    """⑦ 连续两个点、某段 64 个字：保存回答 422 profile.endpoint_invalid（改前 500）；不保存任何东西。
    用系统的域名查询（编码失败在本机发生，不发网络请求）"""
    app.state.endpoint_resolver = None
    with TestClient(app, base_url=WEB, raise_server_exceptions=False) as c:
        user = login(c, "u7@example.com")
        r = save(c, endpoint=endpoint)
    assert r.status_code == 422 and r.json()["code"] == "profile.endpoint_invalid", r.text
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(ModelProfile).where(ModelProfile.owner_id == user["id"])) == 0
        assert db.scalar(select(func.count()).select_from(ProviderCredential).where(ProviderCredential.owner_id == user["id"])) == 0


@pytest.mark.parametrize("endpoint", BAD_HOSTS, ids=["two-dots", "label-64"])
def test_u7_check_endpoint_bad_host_format(endpoint):
    """⑦ 地址检查本身：域名格式不对回答 profile.endpoint_invalid；不查域名时（处理程序）照旧放过，连接时再查"""
    with pytest.raises(AppError) as e:
        check_endpoint(endpoint, public_instance=True, allowlist=[], resolver=None)
    assert e.value.code == "profile.endpoint_invalid"
    assert check_endpoint(endpoint, public_instance=True, allowlist=[], resolve=False) == endpoint
