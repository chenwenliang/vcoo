"""说明书：docs/reference/modules.md 1.8（改这里时同步更新）。测试连接、翻译、识别共用（代码检查 A2）。

归类、重试条件、大小上限与解压只在这里定义一处，同步、异步共用（ISS-181 S1）。不把服务商的原始回答往外传。
"""

from __future__ import annotations

import asyncio
import contextvars
import socket
import time
import zlib
from collections.abc import Awaitable, Callable, Iterable, Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import dataclass
from urllib.parse import urlsplit

import anyio
import httpcore
import httpx

from vco.config import get_settings
from vco.domain.endpoints import ip_blocked, normalize_endpoint, system_resolver

MAX_ATTEMPTS = 3  # 只对确定没发出去、或服务商明文不收费的失败（DEC-011 ①）

# 服务商规则（PLAN-015-v1-A3，2026-10-28 按各家官方错误码文档；回答原文未实测）：只在这里定义
# OpenAI：429 里属于余额 / 额度的错误码（error.code 或 error.type）；其余 429 都按限流
QUOTA_CODES = frozenset({"insufficient_quota", "credit_balance_exhausted", "organization_spend_limit_exceeded", "project_spend_limit_exceeded", "organization_usage_limit_exceeded"})
# 官方写明返回这些状态码的请求不收费、可以再试：Groq（console.groq.com/docs/errors）
FREE_5XX = {"api.groq.com": frozenset({500, 502, 503})}
# 服务商的请求编号在哪个回答头：OpenAI / Groq x-request-id；Anthropic request-id
REQUEST_ID_HEADERS = ("x-request-id", "request-id")
REQUEST_ID_MAX = 128
# 连接时“域名不存在”（不是暂时查不到）：Linux 上 NXDOMAIN 是 EAI_NONAME；有名字但没有地址是 EAI_NODATA
_NO_SUCH_NAME = frozenset(e for e in (socket.EAI_NONAME, getattr(socket, "EAI_NODATA", None)) if e is not None)

# 按线程 / 异步任务各自独立：同时进行的调用互不影响
_deadline: contextvars.ContextVar[float | None] = contextvars.ContextVar("vco_call_deadline", default=None)


@contextmanager
def deadline(seconds: float | None) -> Iterator[None]:
    if seconds is None:
        yield
        return
    end, cur = time.monotonic() + seconds, _deadline.get()
    token = _deadline.set(end if cur is None else min(cur, end))
    try:
        yield
    finally:
        _deadline.reset(token)


def _left(timeout: float | None, exc: type[Exception]) -> float | None:
    end = _deadline.get()
    if end is None:
        return timeout
    left = end - time.monotonic()
    if left <= 0:
        raise exc("total time limit reached")
    return left if timeout is None else min(timeout, left)


class _DeadlineStream(httpcore.NetworkStream):
    """每次读写都不超过截止时间：服务器一点一点地发、每一步都不超时，也会在总时长到时结束。"""

    def __init__(self, inner: httpcore.NetworkStream):
        self._inner = inner

    def read(self, max_bytes: int, timeout: float | None = None) -> bytes:
        return self._inner.read(max_bytes, _left(timeout, httpcore.ReadTimeout))

    def write(self, buffer: bytes, timeout: float | None = None) -> None:
        self._inner.write(buffer, _left(timeout, httpcore.WriteTimeout))

    def close(self) -> None:
        self._inner.close()

    def start_tls(self, ssl_context, server_hostname=None, timeout=None) -> httpcore.NetworkStream:
        return _DeadlineStream(self._inner.start_tls(ssl_context, server_hostname, _left(timeout, httpcore.ConnectTimeout)))

    def get_extra_info(self, info: str):
        return self._inner.get_extra_info(info)


class _AsyncDeadlineStream(httpcore.AsyncNetworkStream):

    def __init__(self, inner: httpcore.AsyncNetworkStream):
        self._inner = inner

    async def read(self, max_bytes: int, timeout: float | None = None) -> bytes:
        return await self._inner.read(max_bytes, _left(timeout, httpcore.ReadTimeout))

    async def write(self, buffer: bytes, timeout: float | None = None) -> None:
        await self._inner.write(buffer, _left(timeout, httpcore.WriteTimeout))

    async def aclose(self) -> None:
        await self._inner.aclose()

    async def start_tls(self, ssl_context, server_hostname=None, timeout=None) -> httpcore.AsyncNetworkStream:
        return _AsyncDeadlineStream(await self._inner.start_tls(ssl_context, server_hostname, _left(timeout, httpcore.ConnectTimeout)))

    def get_extra_info(self, info: str):
        return self._inner.get_extra_info(info)


@dataclass
class Attempt:
    operation: str
    outcome: str
    tokens_in: int | None = None
    tokens_out: int | None = None
    audio_ms: int | None = None
    error: str | None = None  # F18.1b，M29
    request_id: str | None = None  # PLAN-015-v1-A3 Q5


class CallError(Exception):
    def __init__(self, code: str, retry_after: int | None = None, outcome: str = "error", safe_retry: bool = False, blocked: bool = False, gone: bool = False):
        super().__init__(code)
        self.code, self.retry_after, self.outcome = code, retry_after, outcome
        # 确定服务没有处理：之后可以再试，不会重复收费
        self.safe_retry = safe_retry
        self.blocked = blocked  # M4.8 F1
        self.gone = gone  # ISS-136


class EndpointBlocked(Exception):
    """请求（含密钥）没有发出。"""


class EndpointGone(Exception):
    """ISS-136"""


class GuardedBackend(httpcore.SyncBackend):
    """M4.8 F1，ISS-008 ②。TLS 证书校验与 SNI 仍按原域名（httpcore 用请求地址的主机名做 start_tls）。"""

    def __init__(self, exempt: Iterable[tuple[str, int]] = (), resolver: Callable[[str, int], list[str]] | None = None):
        super().__init__()
        self.exempt = frozenset((h.lower(), p) for h, p in exempt)
        self.resolver = resolver or system_resolver

    def connect_tcp(self, host, port, timeout=None, local_address=None, socket_options=None):
        if (host.lower(), port) in self.exempt:
            return _DeadlineStream(super().connect_tcp(host, port, _left(timeout, httpcore.ConnectTimeout), local_address, socket_options))
        last: Exception | None = None
        for ip in _checked_ips(self.resolver, host, port):
            # 与系统自己连接时相同，例如 IPv6 不通时退回 IPv4（独立审查低 1）
            try:
                return _DeadlineStream(super().connect_tcp(ip, port, _left(timeout, httpcore.ConnectTimeout), local_address, socket_options))
            except (httpcore.ConnectError, httpcore.ConnectTimeout) as e:
                last = e
        assert last is not None
        raise last


def _checked_ips(resolver: Callable[[str, int], list[str]], host: str, port: int) -> list[str]:
    try:
        ips = resolver(host, port)
    except socket.gaierror as e:
        if e.errno in _NO_SUCH_NAME:
            raise EndpointGone(host) from e
        raise httpcore.ConnectError(str(e)) from e  # 暂时查不到：按连不上处理，稍后再试
    except OSError as e:
        raise httpcore.ConnectError(str(e)) from e
    if not ips or any(ip_blocked(ip) for ip in ips):
        raise EndpointBlocked(host)
    return ips


class AsyncGuardedBackend(httpcore.AnyIOBackend):
    """域名解析（系统调用会卡住）放到后台线程里做。"""

    def __init__(self, exempt: Iterable[tuple[str, int]] = (), resolver: Callable[[str, int], list[str]] | None = None):
        super().__init__()
        self.exempt = frozenset((h.lower(), p) for h, p in exempt)
        self.resolver = resolver or system_resolver

    async def connect_tcp(self, host, port, timeout=None, local_address=None, socket_options=None):
        if (host.lower(), port) in self.exempt:
            return _AsyncDeadlineStream(await super().connect_tcp(host, port, _left(timeout, httpcore.ConnectTimeout), local_address, socket_options))
        last: Exception | None = None
        for ip in await anyio.to_thread.run_sync(_checked_ips, self.resolver, host, port):
            try:
                return _AsyncDeadlineStream(await super().connect_tcp(ip, port, _left(timeout, httpcore.ConnectTimeout), local_address, socket_options))
            except (httpcore.ConnectError, httpcore.ConnectTimeout) as e:
                last = e
        assert last is not None
        raise last


def exempt_hosts(settings) -> frozenset[tuple[str, int]]:
    if settings.public_instance:
        return frozenset()
    out = set()
    for raw in settings.model_endpoint_allowlist:
        parts = urlsplit(normalize_endpoint(raw))
        out.add(((parts.hostname or "").lower(), parts.port or (443 if parts.scheme == "https" else 80)))
    return frozenset(out)


def guarded_transport(exempt: Iterable[tuple[str, int]] | None = None, resolver: Callable[[str, int], list[str]] | None = None) -> httpx.HTTPTransport:
    if exempt is None:
        exempt = exempt_hosts(get_settings())
    # trust_env=False：与模型调用的 httpx.Client(trust_env=False) 一致，不读 SSL_CERT_FILE 等环境变量（独立审查低 2）
    transport = httpx.HTTPTransport(trust_env=False)
    transport._pool = _repool(transport._pool, httpcore.ConnectionPool, GuardedBackend(exempt, resolver))
    return transport


def async_guarded_transport(exempt: Iterable[tuple[str, int]] | None = None, resolver: Callable[[str, int], list[str]] | None = None) -> httpx.AsyncHTTPTransport:
    if exempt is None:
        exempt = exempt_hosts(get_settings())
    transport = httpx.AsyncHTTPTransport(trust_env=False)
    transport._pool = _repool(transport._pool, httpcore.AsyncConnectionPool, AsyncGuardedBackend(exempt, resolver))
    return transport


def _repool(pool, cls, backend):
    """httpx 0.28 不提供传入 network_backend 的参数：替换为同样设置、只换连接方式的连接池。用到 httpcore 连接池的内部属性，
    只在 httpcore 1.0.9 上核对过；test_m4_8 检查版本，升级时须重新核对（独立审查低 3）。同步、异步连接池的这些属性同名"""
    return cls(
        ssl_context=pool._ssl_context,
        max_connections=pool._max_connections,
        max_keepalive_connections=pool._max_keepalive_connections,
        keepalive_expiry=pool._keepalive_expiry,
        http1=pool._http1,
        http2=pool._http2,
        retries=pool._retries,
        network_backend=backend,
    )


# 启动自检用的地址：.invalid 是保留的、不存在的域名；自检的假解析器把它解析到内网地址，不会真去查
GUARD_CHECK_URL = "https://vco-guard-check.invalid/"
GUARD_CHECK_IP = "10.0.0.1"


class GuardCheckFailed(RuntimeError):
    """PLAN-015-v1-B2"""


def check_guard() -> None:
    """PLAN-015-v1-B2，R-P2-17。检查没生效时（走了默认连接方式）会向系统查一次这个保留域名（审查低 3）。
    异步的在单独线程里跑：调用方已在事件循环里（后端启动时）也能查。"""
    resolver = lambda host, port: [GUARD_CHECK_IP]  # noqa: E731

    def sync_probe() -> None:
        with httpx.Client(transport=guarded_transport(exempt=(), resolver=resolver), timeout=2.0, trust_env=False) as http:
            http.get(GUARD_CHECK_URL)

    async def async_probe() -> None:
        async with httpx.AsyncClient(transport=async_guarded_transport(exempt=(), resolver=resolver), timeout=2.0, trust_env=False) as http:
            await http.get(GUARD_CHECK_URL)

    for name, probe in (("同步", sync_probe), ("异步", lambda: _in_thread(lambda: asyncio.run(async_probe())))):
        try:
            probe()
        except EndpointBlocked:
            continue
        except Exception as e:
            raise GuardCheckFailed(f"防内网访问的连接检查（{name}）没有生效，可能是 httpx / httpcore 版本变了，须重新核对 adapters/http_call.py：{e!r}") from e
        raise GuardCheckFailed(f"防内网访问的连接检查（{name}）没有生效：自检请求意外成功，须重新核对 adapters/http_call.py")


def _in_thread(fn: Callable[[], None]) -> None:
    with ThreadPoolExecutor(1, thread_name_prefix="guard-check") as ex:
        ex.submit(fn).result()


def _error_fields(r: httpx.Response) -> tuple[set[str], str]:
    try:
        data = r.json()
    except (ValueError, RecursionError):  # 嵌套极深的回答（独立审查低 1）：当作不是 JSON
        return set(), ""
    err = data.get("error") if isinstance(data, dict) else None
    if isinstance(err, str):
        return set(), err.lower()
    if not isinstance(err, dict):
        return set(), ""
    codes = {str(err[k]).lower() for k in ("code", "type", "status") if isinstance(err.get(k), (str, int))}
    return codes, str(err.get("message") or "").lower()


def _host(r: httpx.Response) -> str:
    try:
        return (r.request.url.host or "").lower()
    except RuntimeError:  # 直接构造、没带请求的回答
        return ""


def map_status(r: httpx.Response) -> CallError:
    """错误码精确比对，不在整段正文里找字样（ISS-137）。"""
    body = r.text[:2000].lower()
    codes, message = _error_fields(r)
    if 300 <= r.status_code < 400:
        return CallError("model.unexpected_redirect")
    if r.status_code in (401, 403):
        return CallError("model.auth_failed")
    # Gemini：密钥无效时返回 400（reason API_KEY_INVALID / “API key not valid”），2026-10-09 真实调用发现
    if r.status_code == 400 and ("api_key_invalid" in body or "api key not valid" in body):
        return CallError("model.auth_failed")
    if r.status_code == 402:
        return CallError("model.quota_exceeded")
    if r.status_code == 429:
        # 先看是不是余额 / 额度（只认 OpenAI 的余额类错误码）；其余都是限流，回答里带 billing 链接也一样（Q2）
        if codes & QUOTA_CODES:
            return CallError("model.quota_exceeded")
        ra = r.headers.get("retry-after")
        return CallError("model.rate_limited", int(float(ra)) if ra and ra.replace(".", "", 1).isdigit() else None)
    # 400 里的余额问题：Anthropic “credit balance is too low”；Gemini failed_precondition 且提到 billing（未开通计费）
    if r.status_code == 400 and ("credit balance" in message or ("failed_precondition" in codes and "billing" in message)):
        return CallError("model.quota_exceeded")
    if r.status_code == 404:
        return CallError("model.not_found")
    if r.status_code == 530:
        # Cloudflare 隧道断开（如 trycloudflare 后面的 Colab 已停止）：源站连不上，请求没有被处理
        return CallError("model.network_error", safe_retry=True)
    if r.status_code >= 500:
        # 只有服务商明文写了不收费的才可以再试；其余（含 Anthropic 529）可能已处理，记“可能收费”、不再发（DEC-011 ①，Q1）
        free = r.status_code in FREE_5XX.get(_host(r), ())
        return CallError("model.provider_error", outcome="error" if free else "unknown", safe_retry=free)
    return CallError("model.invalid_response")


def _request_id(r: httpx.Response) -> str | None:
    for h in REQUEST_ID_HEADERS:
        v = r.headers.get(h)
        if v:
            return v[:REQUEST_ID_MAX]
    return None


def _request(http: httpx.Client | httpx.AsyncClient, url: str, headers: dict | None, kw: dict) -> httpx.Request:
    """只声明接受 gzip / deflate（_Inflater 只会解这两种）"""
    return http.build_request("POST", url, headers={"accept-encoding": "gzip, deflate", **(headers or {})}, **kw)


def post(http: httpx.Client, url: str, headers: dict | None = None, **kw) -> httpx.Response:
    """先不读正文：由 send 按大小上限边收边读（ISS-135）。"""
    return http.send(_request(http, url, headers, kw), stream=True)


async def apost(http: httpx.AsyncClient, url: str, headers: dict | None = None, **kw) -> httpx.Response:
    return await http.send(_request(http, url, headers, kw), stream=True)


class _Inflater:
    """自己分段解压、解出到上限多 1 字节就停：几百字节的压缩炸弹也撑不大内存（独立审查 H1）。"""

    def __init__(self, headers: httpx.Headers, limit: int):
        codings = [c.strip().lower() for c in headers.get("content-encoding", "").split(",") if c.strip() and c.strip().lower() != "identity"]
        self.limit = limit
        self.bad = len(codings) > 1 or (bool(codings) and codings[0] not in ("gzip", "x-gzip", "deflate"))
        self.plain, self.deflate = not codings, bool(codings) and codings[0] == "deflate"
        self.d = None if self.plain or self.deflate or self.bad else zlib.decompressobj(zlib.MAX_WBITS | 16)
        self.buf, self.head, self.broken = bytearray(), b"", False

    def _decompress(self, data: bytes) -> None:
        while data and len(self.buf) <= self.limit:
            self.buf += self.d.decompress(data, self.limit + 1 - len(self.buf))
            data = self.d.unconsumed_tail

    def feed(self, raw: bytes) -> bool:
        try:
            if self.plain:
                self.buf += raw
            elif self.d is None:
                # deflate 有的带 zlib 头、有的不带（与 httpx 相同的兼容做法）：攒够 2 字节按 zlib 头的规则判断
                self.head += raw
                if len(self.head) < 2:
                    return False
                zlib_head = (self.head[0] & 0x0F) == 8 and ((self.head[0] << 8) | self.head[1]) % 31 == 0
                self.d = zlib.decompressobj(zlib.MAX_WBITS if zlib_head else -zlib.MAX_WBITS)
                self._decompress(self.head)
            else:
                self._decompress(raw)
        except zlib.error:
            self.broken = True
            return True
        return len(self.buf) > self.limit

    def result(self) -> tuple[bytes, bool]:
        if self.bad or self.broken:
            return b"", True
        if len(self.buf) > self.limit:
            return bytes(self.buf), True
        if self.deflate and self.d is None and self.head:  # 整个正文只有 1 字节
            try:
                self.d = zlib.decompressobj(-zlib.MAX_WBITS)
                self._decompress(self.head)
            except zlib.error:
                return b"", True
        return bytes(self.buf), len(self.buf) > self.limit


def _inflate(r: httpx.Response, limit: int) -> tuple[bytes, bool]:
    inf = _Inflater(r.headers, limit)
    if not inf.bad:
        for raw in r.iter_raw():
            if inf.feed(raw):
                break
    return inf.result()


async def _ainflate(r: httpx.Response, limit: int) -> tuple[bytes, bool]:
    inf = _Inflater(r.headers, limit)
    if not inf.bad:
        async for raw in r.aiter_raw():
            if inf.feed(raw):
                break
    return inf.result()


def _rebuilt(r: httpx.Response, data: bytes, limit: int) -> httpx.Response:
    headers = [(k, v) for k, v in r.headers.multi_items() if k.lower() not in ("content-encoding", "content-length", "transfer-encoding")]
    try:
        request = r.request
    except RuntimeError:  # 直接构造、没带请求的回答
        request = None
    return httpx.Response(r.status_code, headers=headers, content=data[:limit], request=request)


def _read(r: httpx.Response) -> tuple[httpx.Response, bool]:
    """已经读完的回答（测试里直接构造的）只检查大小。"""
    limit = get_settings().model_response_max_bytes
    try:
        data = r.content
        cut = len(data) > limit
    except httpx.ResponseNotRead:
        try:
            data, cut = _inflate(r, limit)
        finally:
            r.close()
    return _rebuilt(r, data, limit), cut


async def _aread(r: httpx.Response) -> tuple[httpx.Response, bool]:
    limit = get_settings().model_response_max_bytes
    try:
        data = r.content
        cut = len(data) > limit
    except httpx.ResponseNotRead:
        try:
            data, cut = await _ainflate(r, limit)
        finally:
            await r.aclose()
    return _rebuilt(r, data, limit), cut


def _backoff(i: int) -> float:
    return 0.5 * (2**i)


_NOT_SENT = (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout)


def _failed(op: str, attempts: list[Attempt], e: Exception) -> tuple[CallError, bool]:
    if isinstance(e, EndpointBlocked):
        # 与调用前检查不通过时同一个错误码
        attempts.append(Attempt(op, "error", error="model.unexpected_redirect"))
        return CallError("model.unexpected_redirect", blocked=True), False
    if isinstance(e, EndpointGone):
        # 改好地址后继续，不重试（Q6）
        attempts.append(Attempt(op, "error", error="model.unexpected_redirect"))
        return CallError("model.unexpected_redirect", gone=True), False
    if isinstance(e, _NOT_SENT):
        # 连接阶段就失败了：请求没有发出，可以再发
        attempts.append(Attempt(op, "error", error="model.network_error"))
        return CallError("model.network_error", safe_retry=True), True
    if isinstance(e, httpx.TimeoutException):
        attempts.append(Attempt(op, "unknown", error="model.timeout"))
        return CallError("model.timeout", outcome="unknown"), False
    if isinstance(e, httpx.TransportError):
        # 请求已发出、回答半路断开等：服务可能已经处理并收费，不再发（DEC-011 ①）
        attempts.append(Attempt(op, "unknown", error="model.network_error"))
        return CallError("model.network_error", outcome="unknown"), False
    raise e


def _answered(op: str, attempts: list[Attempt], r: httpx.Response, cut: bool) -> tuple[CallError | None, bool]:
    rid = _request_id(r)
    if r.status_code == 200:
        if cut:
            attempts.append(Attempt(op, "ok", error="model.invalid_response", request_id=rid))
            return CallError("model.invalid_response"), False
        attempts.append(Attempt(op, "ok", request_id=rid))
        return None, False
    err = map_status(r)
    attempts.append(Attempt(op, err.outcome, error=err.code, request_id=rid))
    # 只有服务商明文不收费的 5xx 在这里再发；530 不连发、由处理程序稍后再试（与原来相同）
    return err, err.code == "model.provider_error" and err.safe_retry


def send(http: httpx.Client | None, op: str, attempts: list[Attempt], build) -> httpx.Response:
    last: CallError | None = None
    per_request = http.timeout.read if http is not None else None
    for i in range(MAX_ATTEMPTS):
        try:
            with deadline(per_request):
                r, cut = _read(build())
        except (EndpointBlocked, EndpointGone, httpx.TransportError) as e:
            err, again = _failed(op, attempts, e)
        else:
            err, again = _answered(op, attempts, r, cut)
            if err is None:
                return r
        if not again:
            raise err from None
        last = err
        if i < MAX_ATTEMPTS - 1:
            time.sleep(_backoff(i))
    assert last is not None
    raise last


async def asend(http: httpx.AsyncClient | None, op: str, attempts: list[Attempt], build: Callable[[], Awaitable[httpx.Response]]) -> httpx.Response:
    last: CallError | None = None
    per_request = http.timeout.read if http is not None else None
    for i in range(MAX_ATTEMPTS):
        try:
            with deadline(per_request):
                r, cut = await _aread(await build())
        except (EndpointBlocked, EndpointGone, httpx.TransportError) as e:
            err, again = _failed(op, attempts, e)
        else:
            err, again = _answered(op, attempts, r, cut)
            if err is None:
                return r
        if not again:
            raise err from None
        last = err
        if i < MAX_ATTEMPTS - 1:
            await asyncio.sleep(_backoff(i))
    assert last is not None
    raise last


def note_failure(attempts: list[Attempt], e: CallError) -> None:
    """结果仍按“服务已处理”记，与计费含义一致（F18.1b，M29）。"""
    if attempts and attempts[-1].error is None:
        attempts[-1].error = e.code


def read_json(r: httpx.Response) -> dict:
    try:
        data = r.json()
    except (ValueError, RecursionError):  # 嵌套极深的回答也按“回答无法识别”（独立审查低 1）
        raise CallError("model.invalid_response") from None
    if not isinstance(data, dict):
        raise CallError("model.invalid_response")
    return data
