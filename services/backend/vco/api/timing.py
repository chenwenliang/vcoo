"""压测专用的用时记录（ISS-181 S2 修订 2：查 200 / 300 人时接口慢的原因）。

只在设了 api_timing_log（一个目录）时启用，正式运行不设、不启用。每个后端进程各写自己的文件（按进程号）：
- requests-<pid>.jsonl：每个请求一行。到达时刻 t、到开始回答的用时 first_s、到回答发完的用时 dur_s（推送是整条连接的时长）、
  状态码、接口（路由的路径模板）、等数据库名额的秒数 db_wait_s（没用数据库的请求为空）。
- loop-<pid>.jsonl：每秒一行。事件循环的延迟（每 0.1 秒醒一次，实际晚了多少：这一秒的最大、平均）、
  已借出的线程数、已拿走的数据库名额数。
"""

from __future__ import annotations

import asyncio
import json
import os
import time
from pathlib import Path

import anyio


class _Out:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.f = path.open("a", buffering=1, encoding="utf-8")

    def write(self, row: dict) -> None:
        self.f.write(json.dumps(row, separators=(",", ":")) + "\n")


class RequestTiming:
    """ASGI 中间件：记每个请求的用时（放在最外层）"""

    def __init__(self, app, out_dir: str):
        self.app = app
        self.out = _Out(Path(out_dir) / f"requests-{os.getpid()}.jsonl")

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        t0 = time.time()
        seen = {"status": 0, "first": None}

        async def _send(msg):
            if msg["type"] == "http.response.start":
                seen["status"], seen["first"] = msg["status"], time.time()
            await send(msg)

        try:
            await self.app(scope, receive, _send)
        finally:
            route = scope.get("route")
            self.out.write({
                "t": round(t0, 4), "first_s": None if seen["first"] is None else round(seen["first"] - t0, 4), "dur_s": round(time.time() - t0, 4),
                "status": seen["status"], "m": scope["method"], "ep": getattr(route, "path", scope["path"]), "db_wait_s": scope.get("state", {}).get("db_wait_s"),
            })


async def sample_loop(out_dir: str, gate) -> None:
    """每 0.1 秒醒一次量事件循环的延迟，每秒写一行（与已借出的线程数、已拿走的名额数一起）"""
    out = _Out(Path(out_dir) / f"loop-{os.getpid()}.jsonl")
    limiter = anyio.to_thread.current_default_thread_limiter()
    loop = asyncio.get_running_loop()
    lags: list[float] = []
    next_write = loop.time() + 1
    while True:
        t = loop.time()
        await asyncio.sleep(0.1)
        lags.append(max(0.0, loop.time() - t - 0.1))
        if loop.time() >= next_write:
            out.write({"t": round(time.time(), 3), "lag_max_s": round(max(lags), 4), "lag_mean_s": round(sum(lags) / len(lags), 4),
                       "threads_busy": limiter.borrowed_tokens, "slots_in_use": gate.in_use()})
            lags.clear()
            next_write = loop.time() + 1
