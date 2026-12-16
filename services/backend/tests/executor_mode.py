"""ISS-181 S1.5（PLAN-025-v4-S1 第五节）：现有后端测试在“执行器方式”下也跑一遍。

设 VCO_TEST_WORKER_EXECUTOR=async 时（conftest 的 _worker_executor_mode），测试里直接调用的
worker.process_one / engine.process_item 改走执行器方式的代码：有字幕视频的一批经 main.run_batch、
工作项经 engine.aprocess_item（准备 → 异步调用 → 保存）。测试传入的同步假服务换成同一个假服务的异步连接；
数据库读写直接在当前线程做（执行器用后台线程，这部分由 test_iss181_s1_worker.py 单独测）。
不设时（默认）这些函数照旧走执行槽方式的代码。
"""

from __future__ import annotations

import asyncio
import threading

import httpx

from vco.worker import engine
from vco.worker import main as worker


class _AsyncOf(httpx.AsyncBaseTransport):
    """把只能同步用的连接（测试里自定义的）放到后台线程里用；回答原样读回（不解压）后交给异步连接"""

    def __init__(self, inner: httpx.BaseTransport):
        self.inner = inner

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        await request.aread()

        def go():
            r = self.inner.handle_request(request)
            try:
                raw = b"".join(r.stream)
            finally:
                r.close()
            return r.status_code, r.headers, raw, r.extensions

        status, headers, raw, ext = await asyncio.to_thread(go)
        return httpx.Response(status, headers=headers, stream=httpx.ByteStream(raw), extensions=ext)

    async def aclose(self) -> None:
        self.inner.close()


def to_async(factory):
    """同步连接的工厂 → 同一个假服务的异步连接的工厂（MockTransport 两种都能用）"""
    if factory is None:
        return None

    def make() -> httpx.AsyncClient:
        c = factory()
        t = c._transport
        transport = t if isinstance(t, httpx.MockTransport) else _AsyncOf(t)
        return httpx.AsyncClient(transport=transport, timeout=c.timeout, follow_redirects=c.follow_redirects, trust_env=False)

    return make


async def _direct(fn, *args):
    return fn(*args)


def _run(make):
    """跑一个异步步骤。测试的假服务回答里又调用了处理程序（模拟“调用期间别的处理程序接手”，如 test_iss162）时，
    当前线程已有事件循环，不能再套一层：那一步放到新线程里跑完再返回（与执行槽方式下同样是“同步做完再回答”）"""
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return asyncio.run(make())
    out: dict = {}

    def go():
        try:
            out["v"] = asyncio.run(make())
        except BaseException as e:  # noqa: BLE001
            out["e"] = e

    t = threading.Thread(target=go)
    t.start()
    t.join()
    if "e" in out:
        raise out["e"]
    return out["v"]


def install(monkeypatch) -> None:
    orig_one = worker.process_one

    def process_one(worker_id, pipeline=None, http_factory=None, submit=None):
        if submit is not None:
            return orig_one(worker_id, pipeline, http_factory, submit)
        afactory = to_async(http_factory)
        return orig_one(worker_id, pipeline, None, submit=lambda job_id, plan: _run(lambda: worker.run_batch(worker_id, job_id, plan, afactory, _direct)))

    def process_item(worker_id, http_factory=None):
        return _run(lambda: engine.aprocess_item(worker_id, to_async(http_factory), _direct))

    monkeypatch.setattr(worker, "process_one", process_one)
    monkeypatch.setattr(engine, "process_item", process_item)
