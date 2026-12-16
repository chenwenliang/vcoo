"""ISS-181 S1.1（PLAN-025-v4-S1 D1）：异步收发层与同步版规则相同。

同一组服务回答（成功、各类错误、连接失败再发、超时、回答过大 / 压缩、协议各自的重试）分别经同步入口与异步入口，
返回的结果 / 错误与每次尝试的记录（用量）必须完全一致；异步版的地址检查（连接时检查 IP）、启动自检与总时长上限单独测。
都在测试环境里用假的服务回答或本机慢服务器，不访问真实网络（模拟）。
"""

from __future__ import annotations

import asyncio
import gzip
import json
import socket
import threading
import time
import zlib

import httpcore
import httpx
import pytest

from vco.adapters import asr, http_call, translate
from vco.adapters.http_call import CallError, EndpointBlocked

# ---------------- 假的服务：按顺序给出回答（或抛出连接错误） ----------------


class _Body(httpx.SyncByteStream, httpx.AsyncByteStream):
    """回答正文按块给出（不预先读好），同步、异步都能读：走真正的“边收边读、超过上限就停”"""

    def __init__(self, data: bytes, chunk: int = 7):
        self.parts = [data[i : i + chunk] for i in range(0, len(data), chunk)] or [b""]

    def __iter__(self):
        yield from self.parts

    async def __aiter__(self):
        for p in self.parts:
            yield p


def _resp(status: int, body=None, headers: dict | None = None, raw: bytes | None = None) -> httpx.Response:
    data = raw if raw is not None else json.dumps(body if body is not None else {}).encode()
    return httpx.Response(status, headers={"content-type": "application/json", **(headers or {})}, stream=_Body(data))


class Script:
    """每次请求取下一个动作：回答（httpx.Response 的工厂）或要抛出的异常"""

    def __init__(self, *actions):
        self.actions, self.requests = list(actions), []

    def __call__(self, req: httpx.Request) -> httpx.Response:
        self.requests.append((req.url.path, req.content))
        act = self.actions[min(len(self.requests) - 1, len(self.actions) - 1)]
        if isinstance(act, Exception):
            raise act
        return act()


def _chat(content: str = '{"items": []}', usage=None):
    return lambda: _resp(200, {"choices": [{"message": {"content": content}}], "usage": usage or {"prompt_tokens": 11, "completion_tokens": 7}}, {"x-request-id": "req-1"})


def _err(status: int, body=None, headers=None):
    return lambda: _resp(status, body, headers)


@pytest.fixture(autouse=True)
def _no_backoff(monkeypatch):
    """退避等待不影响比较结果：两种入口都按 0 秒等（记录次数）"""
    waits = []
    monkeypatch.setattr(http_call, "_backoff", lambda i: waits.append(i) or 0.0)
    return waits


def _outcome(fn):
    try:
        return ("ok", fn())
    except CallError as e:
        return ("error", (e.code, e.outcome, e.safe_retry, e.retry_after, e.blocked, e.gone))


def _both_translate(protocol: str, script_factory, endpoint: str = "https://api.example.com/v1"):
    """同一组回答分别经同步、异步入口；返回 [(结果, 每次尝试, 请求次数)] × 2"""
    out = []
    for mode in ("sync", "async"):
        script = script_factory()
        attempts: list = []
        if mode == "sync":
            with httpx.Client(transport=httpx.MockTransport(script), timeout=30.0) as http:
                got = _outcome(lambda: translate.translate(http, protocol, endpoint, "m-1", "k", "sys", "user", attempts))
        else:

            async def go():
                async with httpx.AsyncClient(transport=httpx.MockTransport(script), timeout=30.0) as http:
                    return _outcome_async(await _catch(translate.atranslate(http, protocol, endpoint, "m-1", "k", "sys", "user", attempts)))

            got = asyncio.run(go())
        out.append((got, list(attempts), [p for p, _ in script.requests]))
    return out


async def _catch(coro):
    try:
        return ("ok", await coro)
    except CallError as e:
        return ("error", (e.code, e.outcome, e.safe_retry, e.retry_after, e.blocked, e.gone))


def _outcome_async(x):
    return x


GZ_BOMB = gzip.compress(b"{" + b" " * 300_000 + b"}")


SCENARIOS = {
    "ok": lambda: Script(_chat()),
    "auth": lambda: Script(_err(401, {"error": "bad key"})),
    "quota_429": lambda: Script(_err(429, {"error": {"code": "insufficient_quota"}})),
    "rate_limited": lambda: Script(_err(429, {"error": {"code": "rate_limit_exceeded"}}, {"retry-after": "7"})),
    "not_found": lambda: Script(_err(404)),
    "cloudflare_530": lambda: Script(_err(530)),
    "provider_503": lambda: Script(_err(503)),
    "connect_then_ok": lambda: Script(httpx.ConnectError("refused"), httpx.ConnectTimeout("slow"), _chat()),
    "connect_three_times": lambda: Script(httpx.ConnectError("refused")),
    "pool_timeout_then_ok": lambda: Script(httpx.PoolTimeout("busy"), _chat()),
    "read_timeout": lambda: Script(httpx.ReadTimeout("no reply")),
    "broken_answer": lambda: Script(httpx.RemoteProtocolError("peer closed")),
    "blocked_at_connect": lambda: Script(EndpointBlocked("x")),
    "gone_at_connect": lambda: Script(http_call.EndpointGone("x")),
    "not_json": lambda: Script(lambda: _resp(200, raw=b"<html>")),
    "no_choices": lambda: Script(lambda: _resp(200, {"choices": []})),
    "too_large": lambda: Script(lambda: _resp(200, raw=b'{"x": "' + b"a" * 300_000 + b'"}')),
    "gzip_bomb": lambda: Script(lambda: _resp(200, raw=GZ_BOMB, headers={"content-encoding": "gzip"})),
    "two_codings": lambda: Script(lambda: _resp(200, raw=b"x", headers={"content-encoding": "gzip, br"})),
    "gzip_ok": lambda: Script(lambda: _resp(200, raw=gzip.compress(json.dumps({"choices": [{"message": {"content": "hi"}}], "usage": {"prompt_tokens": 3}}).encode()), headers={"content-encoding": "gzip"})),
    "deflate_raw_ok": lambda: Script(lambda: _resp(200, raw=zlib.compress(json.dumps({"choices": [{"message": {"content": "hi"}}]}).encode())[2:-4], headers={"content-encoding": "deflate"})),
    "deflate_zlib_ok": lambda: Script(lambda: _resp(200, raw=zlib.compress(json.dumps({"choices": [{"message": {"content": "hi"}}]}).encode()), headers={"content-encoding": "deflate"})),
    "bad_gzip": lambda: Script(lambda: _resp(200, raw=b"\x1f\x8b\x08garbage", headers={"content-encoding": "gzip"})),
    # 推理模型不接受 temperature：第一次 400（请求被拒绝）→ 去掉参数再发一次
    "openai_400_then_ok": lambda: Script(_err(400, {"error": {"message": "unsupported temperature"}}), _chat("done")),
    "redirect": lambda: Script(_err(302, headers={"location": "https://evil.example.com/"})),
}


@pytest.fixture
def small_limit(monkeypatch):
    from vco.config import get_settings

    monkeypatch.setattr(get_settings(), "model_response_max_bytes", 100_000)


@pytest.mark.parametrize("name", sorted(SCENARIOS))
def test_openai_sync_and_async_same(name, small_limit):
    (s_got, s_att, s_req), (a_got, a_att, a_req) = _both_translate("openai_compatible", SCENARIOS[name])
    assert s_got == a_got
    assert s_att == a_att and s_att  # 每次尝试的记录（结果、用量、错误码、请求编号）逐条相同
    assert s_req == a_req


def test_groq_free_5xx_retried_the_same(monkeypatch, _no_backoff):
    """Groq 官方写明不收费的 5xx：两种入口都再发、次数与退避相同"""
    mk = lambda: Script(_err(503), _err(502), _chat("ok"))  # noqa: E731
    (s_got, s_att, s_req), (a_got, a_att, a_req) = _both_translate("openai_compatible", mk, "https://api.groq.com/openai/v1")
    assert s_got == a_got == ("ok", "ok")
    assert s_att == a_att and [a.outcome for a in s_att] == ["error", "error", "ok"]
    assert s_req == a_req and len(s_req) == 3
    assert _no_backoff == [0, 1, 0, 1]  # 同步两次、异步两次


@pytest.mark.parametrize(
    "name,script",
    [
        ("gemini_ok", lambda: Script(lambda: _resp(200, {"candidates": [{"content": {"parts": [{"text": "a"}, {"text": "x", "thought": True}, {"text": "b"}]}}], "usageMetadata": {"promptTokenCount": 5, "candidatesTokenCount": 2, "thoughtsTokenCount": 9}}))),
        ("gemini_key_invalid", lambda: Script(_err(400, {"error": {"message": "API key not valid. Please pass a valid API key.", "status": "INVALID_ARGUMENT"}}))),
        ("gemini_billing", lambda: Script(_err(400, {"error": {"status": "FAILED_PRECONDITION", "message": "billing not enabled"}}))),
        ("gemini_bad_shape", lambda: Script(lambda: _resp(200, {"candidates": []}))),
    ],
)
def test_gemini_sync_and_async_same(name, script):
    (s_got, s_att, s_req), (a_got, a_att, a_req) = _both_translate("gemini", script, "https://generativelanguage.googleapis.com")
    assert (s_got, s_att, s_req) == (a_got, a_att, a_req)


@pytest.mark.parametrize(
    "name,script",
    [
        ("anthropic_ok", lambda: Script(lambda: _resp(200, {"content": [{"type": "text", "text": "hi"}, {"type": "tool_use"}], "usage": {"input_tokens": 4, "output_tokens": 6}}, {"request-id": "an-1"}))),
        ("anthropic_refusal", lambda: Script(lambda: _resp(200, {"stop_reason": "refusal", "content": [], "usage": {"input_tokens": 4, "output_tokens": 1}}))),
        ("anthropic_credit", lambda: Script(_err(400, {"error": {"type": "invalid_request_error", "message": "Your credit balance is too low"}}))),
        ("anthropic_529", lambda: Script(_err(529))),
        ("anthropic_bad_shape", lambda: Script(lambda: _resp(200, {"content": "x"}))),
    ],
)
def test_anthropic_sync_and_async_same(name, script):
    (s_got, s_att, s_req), (a_got, a_att, a_req) = _both_translate("anthropic", script, "https://api.anthropic.com")
    assert (s_got, s_att, s_req) == (a_got, a_att, a_req)


def test_unknown_protocol_same():
    (s_got, s_att, _), (a_got, a_att, _) = _both_translate("nope", lambda: Script(_chat()))
    assert s_got == a_got == ("error", ("model.invalid_response", "error", False, None, False, False))
    assert s_att == a_att == []


# ---------------- 识别 ----------------

PCM = b"\x00\x01" * 16000 * 2  # 2 秒


def _both_asr(protocol: str, script_factory, endpoint: str = "https://api.example.com/v1"):
    out = []
    for mode in ("sync", "async"):
        script = script_factory()
        attempts: list = []
        args = (protocol, endpoint, "whisper-1", "k", asr.to_wav(PCM), "wav", len(PCM) // 2, "en", "prev words", attempts)
        if mode == "sync":
            with httpx.Client(transport=httpx.MockTransport(script), timeout=30.0) as http:
                got = _outcome(lambda: asr.transcribe(http, *args))
        else:

            async def go():
                async with httpx.AsyncClient(transport=httpx.MockTransport(script), timeout=30.0) as http:
                    return await _catch(asr.atranscribe(http, *args))

            got = asyncio.run(go())
        out.append((got, list(attempts), script.requests))
    return out


ASR_OK = {"language": "english", "segments": [{"start": 0.0, "end": 1.2, "text": "Hello."}, {"start": 1.2, "end": 9.0, "text": "Long end."}, {"start": 1.5, "end": 1.9, "text": "uh", "no_speech_prob": 0.9, "avg_logprob": -2}]}


@pytest.mark.parametrize(
    "protocol,name,script",
    [
        ("openai_compatible", "ok", lambda: Script(lambda: _resp(200, ASR_OK, {"x-request-id": "r9"}))),
        ("openai_compatible", "rate", lambda: Script(_err(429, {"error": {"code": "rate_limit_exceeded"}}, {"retry-after": "3"}))),
        ("openai_compatible", "connect_then_ok", lambda: Script(httpx.ConnectError("x"), lambda: _resp(200, ASR_OK))),
        ("openai_compatible", "timeout", lambda: Script(httpx.ReadTimeout("x"))),
        ("openai_compatible", "bad_segments", lambda: Script(lambda: _resp(200, {"segments": [{"start": 50, "end": 51, "text": "x"}]}))),
        ("openai_compatible", "no_segments", lambda: Script(lambda: _resp(200, {"text": "x"}))),
        ("openai_compatible", "not_json", lambda: Script(lambda: _resp(200, raw=b"oops"))),
        ("whisperx", "ok", lambda: Script(lambda: _resp(200, {"language": "en", "segments": [{"start": 0.1, "end": 1.0, "text": " Hi."}]}))),
        ("whisperx", "530", lambda: Script(_err(530))),
        ("nope", "unknown_protocol", lambda: Script(lambda: _resp(200, ASR_OK))),
    ],
)
def test_asr_sync_and_async_same(protocol, name, script):
    (s_got, s_att, s_req), (a_got, a_att, a_req) = _both_asr(protocol, script, "https://colab.example.com/asr" if protocol == "whisperx" else "https://api.example.com/v1")
    assert s_got == a_got
    assert s_att == a_att
    assert all(a.audio_ms == 2000 for a in s_att)  # 每次尝试都带声音长度（含失败的）
    assert [p for p, _ in s_req] == [p for p, _ in a_req]
    # 发出的表单相同（multipart 分隔符每次随机，按去掉分隔符后的内容比）
    strip = lambda body: body.split(b"\r\n", 1)[-1].replace(body.split(b"\r\n", 1)[0], b"")  # noqa: E731
    assert [strip(b) for _, b in s_req] == [strip(b) for _, b in a_req]


# ---------------- 异步版地址检查（连接时检查 IP，M4.8 F1 同样规则） ----------------


@pytest.fixture
def aconnects(monkeypatch):
    """记录异步连接真正用的地址；不真的连"""
    seen: list[tuple[str, int]] = []

    async def fake_connect(self, host, port, timeout=None, local_address=None, socket_options=None):
        seen.append((host, port))
        raise httpcore.ConnectError("test: no network")

    monkeypatch.setattr(httpcore.AnyIOBackend, "connect_tcp", fake_connect)
    return seen


def _arun_translate(resolver, exempt=(), endpoint="https://ai.example.com/v1"):
    attempts: list = []

    async def go():
        async with httpx.AsyncClient(transport=http_call.async_guarded_transport(exempt=exempt, resolver=resolver), follow_redirects=False, trust_env=False, timeout=5.0) as http:
            return await _catch(translate.atranslate(http, "openai_compatible", endpoint, "m", "k", "s", "u", attempts))

    return asyncio.run(go()), attempts


@pytest.mark.parametrize("ip", ["10.0.0.5", "127.0.0.1", "169.254.169.254", "::1", "fd00::1"])
def test_async_private_address_refused_without_connecting(aconnects, ip):
    got, attempts = _arun_translate(lambda h, p: ["93.184.216.34", ip])
    assert got == ("error", ("model.unexpected_redirect", "error", False, None, True, False))
    assert aconnects == []  # 没有连接，请求（含密钥）没有发出
    assert [(a.outcome, a.error) for a in attempts] == [("error", "model.unexpected_redirect")]


def test_async_connects_to_the_checked_ip(aconnects):
    got, attempts = _arun_translate(lambda h, p: ["93.184.216.34"])
    assert aconnects == [("93.184.216.34", 443)] * 3  # 连的是检查过的 IP；连不上按“没发出去”再发，共 3 次
    assert got[1][0] == "model.network_error" and got[1][2] is True
    assert [a.outcome for a in attempts] == ["error"] * 3


def test_async_missing_domain_is_gone(aconnects):
    def resolver(h, p):
        raise socket.gaierror(socket.EAI_NONAME, "no such name")

    got, _ = _arun_translate(resolver)
    assert got == ("error", ("model.unexpected_redirect", "error", False, None, False, True))
    assert aconnects == []


def test_async_temporary_dns_failure_retried(aconnects):
    calls = []

    def resolver(h, p):
        calls.append(h)
        raise socket.gaierror(socket.EAI_AGAIN, "try again")

    got, attempts = _arun_translate(resolver)
    assert got[1][0] == "model.network_error" and got[1][2] is True and len(calls) == 3


def test_async_allowlisted_self_hosted_connects_by_name(aconnects):
    got, _ = _arun_translate(lambda h, p: ["10.0.0.9"], exempt={("asr.local", 8443)}, endpoint="https://asr.local:8443/v1")
    assert aconnects[0] == ("asr.local", 8443)


def test_async_tries_next_address_after_timeout(monkeypatch):
    seen = []

    async def fake_connect(self, host, port, timeout=None, local_address=None, socket_options=None):
        seen.append(host)
        if host == "2606:4700::1111":
            raise httpcore.ConnectTimeout("IPv6 dropped")
        return "connected"

    monkeypatch.setattr(httpcore.AnyIOBackend, "connect_tcp", fake_connect)
    backend = http_call.AsyncGuardedBackend((), lambda h, p: ["2606:4700::1111", "93.184.216.34"])
    stream = asyncio.run(backend.connect_tcp("ai.example.com", 443))
    assert stream._inner == "connected" and seen == ["2606:4700::1111", "93.184.216.34"]


def test_async_transport_uses_guard_and_same_settings():
    t = http_call.async_guarded_transport(exempt=())
    assert isinstance(t._pool._network_backend, http_call.AsyncGuardedBackend)
    assert t._pool._ssl_context is not None
    sync = http_call.guarded_transport(exempt=())
    for attr in ("_max_connections", "_max_keepalive_connections", "_keepalive_expiry", "_http1", "_http2", "_retries"):
        assert getattr(t._pool, attr) == getattr(sync._pool, attr)


def test_real_async_clients_use_the_guard():
    for client in (translate.async_http_client(), asr.async_http_client()):
        assert isinstance(client._transport._pool._network_backend, http_call.AsyncGuardedBackend)
        assert client.follow_redirects is False and client._trust_env is False
        asyncio.run(client.aclose())
    assert translate.async_http_client().timeout == translate.http_client().timeout
    assert asr.async_http_client().timeout == asr.http_client().timeout


def test_check_guard_covers_async(monkeypatch):
    http_call.check_guard()  # 正常：同步、异步都生效
    # 在已有事件循环里调用（后端启动时）也能完成自检
    async def inside_loop():
        http_call.check_guard()

    asyncio.run(inside_loop())
    # 异步版没生效（例如换成了默认连接方式）：不启动
    monkeypatch.setattr(http_call, "async_guarded_transport", lambda exempt=None, resolver=None: httpx.AsyncHTTPTransport(trust_env=False))
    with pytest.raises(http_call.GuardCheckFailed):
        http_call.check_guard()


# ---------------- 异步版总时长上限（真实连接，本机慢服务器） ----------------


class _Trickle:
    """本机慢服务器：回答头之后每 0.2 秒给 1 个字节，一直不结束（每一步都不超时，只有总时长上限能让它停）"""

    def __init__(self):
        self.sock = socket.socket()
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen()
        self.port = self.sock.getsockname()[1]
        self.stop = threading.Event()
        threading.Thread(target=self._serve, daemon=True).start()

    def _serve(self):
        while not self.stop.is_set():
            try:
                conn, _ = self.sock.accept()
            except OSError:
                return
            threading.Thread(target=self._one, args=(conn,), daemon=True).start()

    def _one(self, conn):
        try:
            conn.recv(65536)
            conn.sendall(b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 100000\r\n\r\n")
            while not self.stop.wait(0.2):
                conn.sendall(b" ")
        except OSError:
            pass
        finally:
            conn.close()

    def close(self):
        self.stop.set()
        self.sock.close()


def test_async_total_deadline_stops_trickling_server():
    srv = _Trickle()
    try:
        attempts: list = []

        async def go():
            async with httpx.AsyncClient(transport=http_call.async_guarded_transport(exempt={("127.0.0.1", srv.port)}), timeout=httpx.Timeout(10.0, connect=1.0), trust_env=False) as http:
                with http_call.deadline(1.0):
                    return await _catch(translate.atranslate(http, "openai_compatible", f"http://127.0.0.1:{srv.port}/v1", "m", "k", "s", "u", attempts))

        t0 = time.monotonic()
        got = asyncio.run(go())
        took = time.monotonic() - t0
    finally:
        srv.close()
    assert got == ("error", ("model.timeout", "unknown", False, None, False, False))
    assert took < 3.0  # 每 0.2 秒都有新字节（单步不超时），总时长到 1 秒就停
    assert [(a.outcome, a.error) for a in attempts] == [("unknown", "model.timeout")]


def test_async_deadlines_are_per_task():
    """几个调用同时进行时各自的截止时间互不影响（处理程序里几百个调用同时等）"""

    async def one(seconds):
        with http_call.deadline(seconds):
            await asyncio.sleep(0.05)
            return http_call._left(None, TimeoutError)

    async def go():
        return await asyncio.gather(one(100), one(5), one(None))

    a, b, c = asyncio.run(go())
    assert 99 < a <= 100 and 4 < b <= 5 and c is None
