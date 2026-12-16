"""PLAN-015-v1-A2（ISS-135、ISS-141）：测试连接等回答时不占数据库、不锁配置；每次调用模型有总时长与回答大小上限；
同一配置同时只测一次、每人每小时有次数上限；不报大小（分块发送）的请求体也受大小上限。

编号对应 Plan 第六节 T1–T17。慢速 / 超大回答用本机真实连接（127.0.0.1 上的小服务器，经放行表连接），其余用假服务。
"""

from __future__ import annotations

import asyncio
import json
import os
import socket
import subprocess
import sys
import threading
import time
import tracemalloc
import zlib
from datetime import timedelta

import httpx
import pytest
from sqlalchemy import select, text

from tests.conftest import ROOT, login
from tests.test_profiles import KEY, ok_chat, save
from vco.adapters import asr, http_call, translate
from vco.adapters.http_call import Attempt, CallError, guarded_transport
from vco.adapters.models import run_capability_test
from vco.app import profiles
from vco.app.common import utcnow
from vco.config import get_settings
from vco.db import get_engine, session_scope
from vco.models import ModelProfile, UsageRecord


@pytest.fixture
def provider(app):
    """假服务商；gate 设好后调用会停在那里，直到放开（用来在“等回答期间”做别的事）。"""

    class P:
        handler = staticmethod(ok_chat)
        calls: list[httpx.Request] = []
        gate: threading.Event | None = None
        entered = threading.Event()

    def transport_handler(req: httpx.Request):
        P.calls.append(req)
        if P.gate is not None:
            P.entered.set()
            assert P.gate.wait(20), "测试没有放开假服务"
        return P.handler(req)

    app.state.model_http_factory = lambda: httpx.Client(transport=httpx.MockTransport(transport_handler), follow_redirects=False)
    app.state.endpoint_resolver = lambda h, p: ["93.184.216.34"]
    return P


def _start_test(client, provider, pid):
    """在另一个线程点测试连接，等到它停在“等模型回答”上再返回。"""
    provider.gate, out = threading.Event(), {}
    provider.entered.clear()

    def run():
        out["r"] = client.post(f"/api/v1/model-profiles/{pid}/test")

    t = threading.Thread(target=run)
    t.start()
    assert provider.entered.wait(10), "测试连接没有走到调用模型服务"
    return t, out


def _finish(provider, t, out):
    provider.gate.set()
    t.join(20)
    assert not t.is_alive()
    provider.gate = None
    return out["r"]


def _setup(client):
    user = login(client)
    pid = save(client).json()["id"]
    return user["id"], pid


# ---------------- T1–T7：测试连接分段 ----------------


def test_t1_worker_writes_do_not_wait_for_test(client, provider):
    """T1：等回答期间，处理程序写引用这份配置的费用记录（外键检查要 KEY SHARE 锁）立即成功。"""
    uid, pid = _setup(client)
    t, out = _start_test(client, provider, pid)
    try:
        with get_engine().connect() as c:
            c.execute(text("set local lock_timeout = '1s'"))  # 只在这个事务内：连接放回池后不留给别的测试
            c.execute(text("select 1 from model_profiles where id = :p for key share"), {"p": pid})
            c.execute(text("insert into usage_records(owner_id, profile_id, protocol, model, endpoint_host, operation, outcome) values (:u, :p, 'openai_compatible', 'gpt-x', 'api.example.com', 'translate', 'ok')"), {"u": uid, "p": pid})
            c.commit()
    finally:
        r = _finish(provider, t, out)
    assert r.status_code == 200 and r.json()["test_status"] == "passed"


def test_t2_save_during_test_not_blocked_and_result_discarded(client, provider):
    """T2：等回答期间保存配置立即成功；测试结束后这次结果不采用（Q3），费用照记。"""
    uid, pid = _setup(client)
    t, out = _start_test(client, provider, pid)
    try:
        with session_scope() as db:
            db.execute(text("set local lock_timeout = '1s'"))
            profiles.save_profile(db, get_settings(), uid, profiles.ProfileInput(purpose="translation", protocol="openai_compatible", endpoint="https://api.example.com/v1", model="gpt-y"), resolver=lambda h, p: ["93.184.216.34"])
    finally:
        r = _finish(provider, t, out)
    assert r.status_code == 409 and r.json()["code"] == "profile.changed_during_test"
    with session_scope() as db:
        p = db.get(ModelProfile, pid)
        assert (p.model, p.test_status, p.capabilities, p.test_started_at) == ("gpt-y", "untested", {}, None)
        assert db.scalars(select(UsageRecord.profile_id).where(UsageRecord.operation == "capability_test")).all() == [pid]


def test_t2_delete_key_during_test(client, provider):
    """T2：等回答期间删除密钥立即成功；结果不采用。"""
    uid, pid = _setup(client)
    t, out = _start_test(client, provider, pid)
    try:
        with session_scope() as db:
            db.execute(text("set local lock_timeout = '1s'"))
            profiles.delete_key(db, uid, pid)
    finally:
        r = _finish(provider, t, out)
    assert r.status_code == 409 and r.json()["code"] == "profile.changed_during_test"
    with session_scope() as db:
        p = db.get(ModelProfile, pid)
        assert (p.credential_id, p.test_status, p.test_started_at) == (None, "untested", None)


def test_t3_no_database_connection_held_while_waiting(client, provider):
    """T3：等回答期间，这次请求不占数据库连接。"""
    _, pid = _setup(client)
    t, out = _start_test(client, provider, pid)
    try:
        held = get_engine().pool.checkedout()
    finally:
        r = _finish(provider, t, out)
    assert held == 0 and r.status_code == 200


def test_t4_profile_deleted_during_test(client, provider):
    """T4：等回答期间配置被删除：回答找不到；费用照记，配置编号为空。"""
    uid, pid = _setup(client)
    t, out = _start_test(client, provider, pid)
    try:
        with session_scope() as db:
            db.execute(text("set local lock_timeout = '1s'"))
            profiles.delete_profile(db, uid, pid)
    finally:
        r = _finish(provider, t, out)
    assert r.status_code == 404 and r.json()["code"] == "not_found"
    with session_scope() as db:
        assert db.scalars(select(UsageRecord.profile_id).where(UsageRecord.operation == "capability_test")).all() == [None]


def test_t5_second_test_of_same_profile_refused(client, provider):
    """T5：同一份配置正在测试时再点：立即“操作太频繁”，不调用模型服务；前一次结束后可以再测。"""
    _, pid = _setup(client)
    t, out = _start_test(client, provider, pid)
    try:
        r2 = client.post(f"/api/v1/model-profiles/{pid}/test")
        n = len(provider.calls)
    finally:
        r1 = _finish(provider, t, out)
    assert r2.status_code == 429 and r2.json()["code"] == "auth.rate_limited" and n == 1
    assert r1.status_code == 200
    assert client.post(f"/api/v1/model-profiles/{pid}/test").json()["test_status"] == "passed"


def test_t6_stale_marker_expires(client, provider):
    """T6：程序中途崩溃留下的“正在测试”标记，过期后不再挡测试。"""
    _, pid = _setup(client)
    s = get_settings()
    with session_scope() as db:
        db.get(ModelProfile, pid).test_started_at = utcnow() - timedelta(seconds=s.profile_test_total_s + profiles.TEST_MARK_SLACK_S + 1)
    assert client.post(f"/api/v1/model-profiles/{pid}/test").json()["test_status"] == "passed"
    with session_scope() as db:
        db.get(ModelProfile, pid).test_started_at = utcnow() - timedelta(seconds=5)
    assert client.post(f"/api/v1/model-profiles/{pid}/test").status_code == 429


def test_t7_unexpected_error_clears_marker(app, client, provider):
    """T7：调用中出意外错误：标记被清掉，下次可以测。"""
    _, pid = _setup(client)

    def boom(req):
        raise RuntimeError("unexpected")

    provider.handler = boom
    with pytest.raises(RuntimeError):
        client.post(f"/api/v1/model-profiles/{pid}/test")
    with session_scope() as db:
        assert db.get(ModelProfile, pid).test_started_at is None
    provider.handler = ok_chat
    assert client.post(f"/api/v1/model-profiles/{pid}/test").json()["test_status"] == "passed"


def test_t7_failure_while_saving_result_clears_marker_and_keeps_cost(client, provider, monkeypatch):
    """异常矩阵“③ 写库失败”（独立审查 M1）：写测试结果时出错：标记清掉、这次调用的费用照记，下次可以测。"""
    _, pid = _setup(client)
    real_view = profiles.view

    def broken(db, p):
        raise RuntimeError("write failed")

    monkeypatch.setattr(profiles, "view", broken)
    with pytest.raises(RuntimeError):
        client.post(f"/api/v1/model-profiles/{pid}/test")
    with session_scope() as db:
        p = db.get(ModelProfile, pid)
        assert p.test_started_at is None and p.test_status == "untested"
        assert db.scalars(select(UsageRecord.profile_id).where(UsageRecord.operation == "capability_test")).all() == [pid]
    monkeypatch.setattr(profiles, "view", real_view)
    assert client.post(f"/api/v1/model-profiles/{pid}/test").json()["test_status"] == "passed"


@pytest.mark.parametrize("phase", ["start", "end"])
def test_t1_lock_on_profile_does_not_block_worker_writes(client, provider, monkeypatch, phase):
    """T1（独立审查 L1）：测试连接开始 / 结束时锁着配置行的那一刻，处理程序写引用这份配置的费用记录也不用等（FOR NO KEY UPDATE）。"""
    uid, pid = _setup(client)
    holding, release = threading.Event(), threading.Event()
    if phase == "start":
        real = profiles.rate_limit

        def hold(*a, **k):
            holding.set()
            assert release.wait(20)
            return real(*a, **k)

        monkeypatch.setattr(profiles, "rate_limit", hold)
    else:
        real = profiles.audit

        def hold(db, user_id, action, *a, **k):
            if action == "profile.test":
                holding.set()
                assert release.wait(20)
            return real(db, user_id, action, *a, **k)

        monkeypatch.setattr(profiles, "audit", hold)
    out = {}
    t = threading.Thread(target=lambda: out.setdefault("r", client.post(f"/api/v1/model-profiles/{pid}/test")))
    t.start()
    try:
        assert holding.wait(10)
        with get_engine().connect() as c:
            c.execute(text("set local lock_timeout = '1s'"))
            c.execute(text("insert into usage_records(owner_id, profile_id, protocol, model, endpoint_host, operation, outcome) values (:u, :p, 'openai_compatible', 'gpt-x', 'api.example.com', 'translate', 'ok')"), {"u": uid, "p": pid})
            c.commit()
    finally:
        release.set()
        t.join(20)
    assert out["r"].status_code == 200


# ---------------- T8：每人每小时次数 ----------------


def test_t8_hourly_limit_per_user(client, provider, monkeypatch):
    """T8：每人每小时最多 profile_test_per_user_hour 次（Q1：10），超过的不调用模型服务。"""
    assert get_settings().profile_test_per_user_hour == 10
    monkeypatch.setattr(get_settings(), "profile_test_per_user_hour", 3)
    _, pid = _setup(client)
    for _ in range(3):
        assert client.post(f"/api/v1/model-profiles/{pid}/test").status_code == 200
    r = client.post(f"/api/v1/model-profiles/{pid}/test")
    assert r.status_code == 429 and r.json()["code"] == "auth.rate_limited" and r.json()["details"]["retry_after_s"] > 0
    assert len(provider.calls) == 3


# ---------------- T9–T12：本机真实连接的慢速 / 超大回答 ----------------


class LocalServer:
    """127.0.0.1 上的小 HTTP 服务器。mode：drip_head（回答头每 0.3 秒发 1 字节）、drip_body（回答头发完，正文每 0.3 秒 1 字节）、
    big（200，正文是合法的翻译回答 JSON，大小 size）。drip 最多发 drip_s 秒后断开。"""

    def __init__(self, mode: str, size: int = 0, drip_s: float = 4.0):
        self.mode, self.size, self.drip_s, self.sent = mode, size, drip_s, 0
        self._pause = threading.Event()  # 不用 time.sleep：测试会把 http_call.time.sleep（即 time.sleep）换成不等待
        self.sock = socket.socket()
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(8)
        self.port = self.sock.getsockname()[1]
        self.base = f"http://127.0.0.1:{self.port}"
        threading.Thread(target=self._loop, daemon=True).start()

    def _loop(self):
        while True:
            try:
                conn, _ = self.sock.accept()
            except OSError:
                return
            threading.Thread(target=self._serve, args=(conn,), daemon=True).start()

    def _serve(self, conn: socket.socket):
        conn.settimeout(0.3)
        try:
            buf = b""
            while b"\r\n\r\n" not in buf:
                buf += conn.recv(65536)
            try:
                while conn.recv(65536):
                    pass
            except TimeoutError:
                pass
            end = time.monotonic() + self.drip_s
            if self.mode == "drip_head":
                conn.sendall(b"HTTP/1.1 200 OK\r\n")
                while time.monotonic() < end:
                    conn.sendall(b"X")
                    self._pause.wait(0.3)
            elif self.mode == "drip_body":
                conn.sendall(b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 100000\r\n\r\n")
                while time.monotonic() < end:
                    conn.sendall(b" ")
                    self._pause.wait(0.3)
            else:
                body = json.dumps({"choices": [{"message": {"content": "x" * self.size}}]}).encode()
                conn.sendall(f"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {len(body)}\r\n\r\n".encode())
                for i in range(0, len(body), 16384):
                    conn.sendall(body[i : i + 16384])
                    self.sent += len(body[i : i + 16384])
        except OSError:
            pass
        finally:
            conn.close()

    def close(self):
        self.sock.close()


def _local_client(srv: LocalServer, timeout_s: float) -> httpx.Client:
    return httpx.Client(timeout=httpx.Timeout(timeout_s, connect=1.0), follow_redirects=False, trust_env=False, transport=guarded_transport(exempt={("127.0.0.1", srv.port)}))


def _no_sleep(monkeypatch):
    monkeypatch.setattr(http_call.time, "sleep", lambda s: None)


CALLS = {
    "translate": lambda http, base, att: translate.translate(http, "openai_compatible", base, "m", "k", "sys", "user", att),
    "asr": lambda http, base, att: asr.request(http, "openai_compatible", base, "m", "k", asr.to_wav(b"\0\0" * 16000), "wav", 16000, None, "", att),
}


@pytest.mark.parametrize("mode", ["drip_head", "drip_body"])
@pytest.mark.parametrize("path", ["translate", "asr"])
def test_t9_slow_server_hits_total_time_limit(monkeypatch, mode, path):
    """T9：服务器每 0.3 秒只发 1 字节（每一步都没超时）：在这条路的等待时间（这里 1.5 秒）内结束，按超时处理、结果未知、不重试。"""
    _no_sleep(monkeypatch)
    srv = LocalServer(mode)
    attempts: list[Attempt] = []
    t0 = time.monotonic()
    try:
        with _local_client(srv, 1.5) as http, pytest.raises(CallError) as e:
            CALLS[path](http, srv.base, attempts)
    finally:
        srv.close()
    elapsed = time.monotonic() - t0
    assert e.value.code == "model.timeout" and e.value.outcome == "unknown"
    assert [(a.outcome, a.error) for a in attempts] == [("unknown", "model.timeout")]
    assert elapsed < 3.0, elapsed


def test_t9_capability_test_slow_server(monkeypatch):
    """T9：测试连接遇到慢速服务器：同样按超时结束。"""
    _no_sleep(monkeypatch)
    srv = LocalServer("drip_body")
    t0 = time.monotonic()
    try:
        with _local_client(srv, 1.5) as http:
            r = run_capability_test(http, "openai_compatible", "translation", srv.base, "m", "k")
    finally:
        srv.close()
    assert r.error_code == "model.timeout" and [a.outcome for a in r.attempts] == ["unknown"]
    assert time.monotonic() - t0 < 3.0


def test_t10_oversized_answer_stops_reading(monkeypatch):
    """T10：200 回答超过大小上限：读到上限就停、断开；按“回答无法识别”，结果记“服务已处理”。"""
    _no_sleep(monkeypatch)
    monkeypatch.setattr(get_settings(), "model_response_max_bytes", 64 * 1024)
    srv = LocalServer("big", size=5 * 1024 * 1024)
    attempts: list[Attempt] = []
    try:
        with _local_client(srv, 5) as http, pytest.raises(CallError) as e:
            translate.translate(http, "openai_compatible", srv.base, "m", "k", "sys", "user", attempts)
        time.sleep(0.3)
    finally:
        srv.close()
    assert e.value.code == "model.invalid_response"
    assert [(a.outcome, a.error) for a in attempts] == [("ok", "model.invalid_response")]
    assert srv.sent < 5 * 1024 * 1024  # 没有读完整个回答


def test_t11_answer_within_limit_still_works(monkeypatch):
    """T11：在上限以内、速度正常的回答照常成功（防误伤）。"""
    monkeypatch.setattr(get_settings(), "model_response_max_bytes", 64 * 1024)
    srv = LocalServer("big", size=60 * 1024)
    attempts: list[Attempt] = []
    try:
        with _local_client(srv, 5) as http:
            out = translate.translate(http, "openai_compatible", srv.base, "m", "k", "sys", "user", attempts)
    finally:
        srv.close()
    assert out == "x" * 60 * 1024 and [a.outcome for a in attempts] == ["ok"]


def _gzip_stream(total: int, layers: int = 1) -> bytes:
    """total 字节的 0，按 gzip 压缩 layers 层（边压边写，不在内存里放整份原文）。"""
    c, out = zlib.compressobj(9, zlib.DEFLATED, zlib.MAX_WBITS | 16), bytearray()
    block = b"\0" * (1024 * 1024)
    for _ in range(total // len(block)):
        out += c.compress(block)
    out += c.flush()
    data = bytes(out)
    for _ in range(layers - 1):
        data = zlib.compress(data, 9, wbits=zlib.MAX_WBITS | 16)
    return data


@pytest.mark.parametrize("layers,encoding", [(1, "gzip"), (2, "gzip, gzip")])
def test_t10_compressed_bomb_does_not_blow_up_memory(monkeypatch, layers, encoding):
    """T10（独立审查 H1）：压缩后很小、解压后 200 MB 的回答：解到上限就停，内存峰值远小于解压后的大小，按“回答无法识别”。"""
    body = _gzip_stream(200 * 1024 * 1024, layers)
    # 正文用迭代器分段给出（与真实连接相同）；直接给 bytes 时 httpx 在假服务里就先整份解压了，测不到我们的代码
    handler = lambda req: httpx.Response(200, headers={"content-type": "application/json", "content-encoding": encoding}, content=iter([body[i : i + 65536] for i in range(0, len(body), 65536)]))  # noqa: E731
    attempts: list[Attempt] = []
    tracemalloc.start()
    try:
        with httpx.Client(transport=httpx.MockTransport(handler)) as http, pytest.raises(CallError) as e:
            translate.translate(http, "openai_compatible", "https://93.184.216.34/v1", "m", "k", "sys", "user", attempts)
        peak = tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()
    assert e.value.code == "model.invalid_response" and [(a.outcome, a.error) for a in attempts] == [("ok", "model.invalid_response")]
    assert peak < 3 * get_settings().model_response_max_bytes + len(body) * 4, peak


@pytest.mark.parametrize("step", [1, 7, 65536])
@pytest.mark.parametrize("encoding", ["gzip", "deflate", "deflate-raw"])
def test_t11_normal_compressed_answer_still_works(monkeypatch, encoding, step):
    """T11：正常大小的压缩回答照常解开（gzip、带 zlib 头的 deflate、不带头的 deflate），正文每段 1 字节 / 7 字节 / 64 KB 都对。
    正文用迭代器分段给（直接给 bytes 时 httpx 在假服务里先整份解压，不经过 _inflate；复核低 2），并确认走了 _inflate。"""
    raw = json.dumps({"choices": [{"message": {"content": "おはよう" * 50}}]}).encode()
    wbits = {"gzip": zlib.MAX_WBITS | 16, "deflate": zlib.MAX_WBITS, "deflate-raw": -zlib.MAX_WBITS}[encoding]
    c = zlib.compressobj(6, zlib.DEFLATED, wbits)
    body = c.compress(raw) + c.flush()
    used = []
    real = http_call._inflate
    monkeypatch.setattr(http_call, "_inflate", lambda r, limit: used.append(1) or real(r, limit))
    handler = lambda req: httpx.Response(200, headers={"content-type": "application/json", "content-encoding": encoding.split("-")[0]}, content=iter([body[k : k + step] for k in range(0, len(body), step)]))  # noqa: E731
    with httpx.Client(transport=httpx.MockTransport(handler)) as http:
        assert translate.translate(http, "openai_compatible", "https://93.184.216.34/v1", "m", "k", "sys", "user", []) == "おはよう" * 50
    assert used == [1]


def test_t11_requests_only_gzip_or_deflate():
    """只声明接受我们会解的两种压缩方式。"""
    seen = []
    handler = lambda req: seen.append(req.headers["accept-encoding"]) or httpx.Response(200, json={"choices": [{"message": {"content": "x"}}]})  # noqa: E731
    with httpx.Client(transport=httpx.MockTransport(handler)) as http:
        translate.translate(http, "openai_compatible", "https://93.184.216.34/v1", "m", "k", "sys", "user", [])
    assert seen == ["gzip, deflate"]


def test_t11_default_limit_is_4mb():
    assert get_settings().model_response_max_bytes == 4 * 1024 * 1024


def test_t12_whole_capability_test_has_total_limit(app, client, monkeypatch):
    """T12：整次测试连接有总上限（profile_test_total_s，Q5：120 秒；这里调成 1 秒）：每次请求的等待时间更长也到点结束。"""
    _no_sleep(monkeypatch)
    srv = LocalServer("drip_body", drip_s=8)
    s = get_settings()
    assert s.profile_test_total_s == 120
    monkeypatch.setattr(s, "profile_test_total_s", 1)
    monkeypatch.setattr(s, "public_instance", False)
    monkeypatch.setattr(s, "model_endpoint_allowlist", [srv.base])
    app.state.model_http_factory = lambda: httpx.Client(timeout=httpx.Timeout(5, connect=1.0), follow_redirects=False, trust_env=False, transport=guarded_transport())
    try:
        login(client)
        r = client.post("/api/v1/model-profiles", json={"purpose": "translation", "protocol": "openai_compatible", "endpoint": srv.base, "model": "m", "api_key": KEY})
        assert r.status_code == 200, r.text
        t0 = time.monotonic()
        out = client.post(f"/api/v1/model-profiles/{r.json()['id']}/test").json()
        elapsed = time.monotonic() - t0
    finally:
        srv.close()
    assert out["test_error_code"] == "model.timeout" and elapsed < 3.0, (out, elapsed)


# ---------------- T13、T15：请求体大小 ----------------


def _chunks(total: int, size: int = 1024 * 1024):
    body = json.dumps({"email": "a@b.c", "password": "x" * total}).encode()
    for i in range(0, len(body), size):
        yield body[i : i + size]


def test_t13_chunked_oversized_body_refused(client):
    """T13：不报大小（分块发送）超过 8 MB：413 request.too_large（与报了大小时相同），不用登录也一样。"""
    r = client.post("/api/v1/auth/login", content=_chunks(9_000_000), headers={"content-type": "application/json"})
    assert r.status_code == 413 and r.json()["code"] == "request.too_large"


def test_t13_body_reading_stops_at_limit():
    """T13：边收边数，超过上限就不再往下读（服务端读到的不超过上限 + 一块）。"""
    from vco.api.main import MAX_BODY_BYTES, create_app

    app = create_app()
    block = 1024 * 1024
    total = MAX_BODY_BYTES * 3
    pulled = 0
    sent: list[dict] = []

    async def receive():
        nonlocal pulled
        pulled += block
        return {"type": "http.request", "body": b"x" * block, "more_body": pulled < total}

    async def send(msg):
        sent.append(msg)

    scope = {"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": "POST", "scheme": "http", "path": "/api/v1/auth/login", "raw_path": b"/api/v1/auth/login", "query_string": b"", "root_path": "",
             "headers": [(b"host", b"127.0.0.1"), (b"content-type", b"application/json"), (b"transfer-encoding", b"chunked")], "client": ("127.0.0.1", 1), "server": ("127.0.0.1", 8700), "state": {}}

    async def run():
        async with app.router.lifespan_context(app):
            await app(scope, receive, send)

    asyncio.run(run())
    assert sent[0]["status"] == 413
    assert pulled <= MAX_BODY_BYTES + block


def test_t15_small_chunked_and_declared_size_unchanged(client):
    """T15：分块发送的小请求照常处理；报了大小的超限请求照旧 413。"""
    r = client.post("/api/v1/auth/login", content=iter([b'{"email": "a@b.c",', b' "password": "x"}']), headers={"content-type": "application/json"})
    assert r.status_code == 422 and r.json()["code"] == "request.invalid"
    r = client.post("/api/v1/auth/login", content=b"x" * (8 * 1024 * 1024 + 1), headers={"content-type": "application/json"})
    assert r.status_code == 413 and r.json()["code"] == "request.too_large"


# ---------------- T16、T17 ----------------


def test_t16_changed_during_test_text_in_three_languages():
    """T16：新错误码三种语言的文字与 Plan 第四节 Q3 逐字一致。"""
    from vco.errors import ERROR_CODES

    assert ERROR_CODES["profile.changed_during_test"] == (409, False)
    i18n = ROOT.parent.parent / "packages" / "i18n" / "src"
    want = {
        "zh": "测试期间配置已修改，这次结果没有采用，请重新测试。",
        "en": "The settings changed during the test, so this result was not used. Please test again.",
        "ja": "テスト中に設定が変更されたため、今回の結果は使用しませんでした。もう一度テストしてください。",
    }
    for lang, s in want.items():
        assert json.loads((i18n / f"{lang}.json").read_text())["error.profile.changed_during_test"] == s


def test_t17_migration_up_down_up():
    """T17：新字段 model_profiles.test_started_at 的迁移可升、可降、再升。"""
    db = "vco_test_mig_a2"
    url = f"postgresql+psycopg://vco:vco-dev-only@127.0.0.1:5432/{db}"
    subprocess.run(["dropdb", "--if-exists", db], check=True)
    subprocess.run(["createdb", "-O", "vco", db], check=True)
    env = {**os.environ, "VCO_DATABASE_URL": url}
    cq = "select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'model_profiles' and column_name = 'test_started_at'"
    cols = lambda: int(subprocess.run(["psql", "-d", db, "-Atc", cq], check=True, capture_output=True, text=True).stdout.strip())  # noqa: E731
    alembic = lambda *a: subprocess.run([sys.executable, "-m", "alembic", *a], cwd=ROOT, env=env, check=True, capture_output=True)  # noqa: E731
    try:
        alembic("upgrade", "head")
        assert cols() == 1
        alembic("downgrade", "d8f0a2c4e6b8")
        assert cols() == 0
        alembic("upgrade", "head")
        assert cols() == 1
    finally:
        subprocess.run(["dropdb", "--if-exists", db], check=True)
