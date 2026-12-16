"""说明书：docs/reference/modules.md 1.12（改这里时同步更新）。

后端服务也判断告警：处理程序全部停了时也有人发“处理程序没报到”的报警。写记录、判断都先拿数据库名额（与请求同一套）。
"""

from __future__ import annotations

import asyncio
import logging
import os
import socket
import time

import anyio

from vco.app.ops import Flusher, judge_and_mail, write
from vco.config import get_settings
from vco.domain import ops as O

log = logging.getLogger("vco.ops")

PREFIX = "/api/v1"  # 请求里的路由只带挂载后的相对路径，记录时补上
EVENTS_ROUTE = "/jobs/{job_id}/events"
# 运行状态页自己的两个接口不算（S4 修订 8）：免得开着页面自己造成接口用时报警
EXCLUDED_ROUTES = frozenset({EVENTS_ROUTE, "/admin/ops", "/admin/ops/alerts"})
UNMATCHED = "(other)"
# 请求方法只认这几种，其余（任意编的方法名）合成一项，免得不用登录就能让记录无限增多（S4 独立审查 H1）
METHODS = frozenset({"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"})


def proc_name() -> str:
    return f"api:{socket.gethostname()[:60]}:{os.getpid()}"


class OpsTiming:
    """ASGI 中间件（放在除压测用时记录外的最外层）"""

    def __init__(self, app, rec: O.Recorder | None = None):
        self.app = app
        self.rec = rec

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        path = scope["path"]
        if path.endswith("/events") and path.startswith(PREFIX + "/jobs/"):
            return await self.app(scope, receive, send)  # 不包一层：每条推送消息都要经过这里（S4 改后压测）
        t0 = time.monotonic()
        status = {"code": 0}

        async def _send(msg):
            if msg["type"] == "http.response.start":
                status["code"] = msg["status"]
            await send(msg)

        try:
            await self.app(scope, receive, _send)
        finally:
            route = getattr(scope.get("route"), "path", None)
            if route not in EXCLUDED_ROUTES:
                try:
                    s = time.monotonic() - t0
                    rec = self.rec or O.REC
                    method = scope["method"] if scope["method"] in METHODS else "OTHER"
                    if not route or status["code"] == 405:  # 合成一项：免得乱写的地址把记录撑大
                        full = UNMATCHED
                    else:
                        full = PREFIX + route if scope["path"].startswith(PREFIX + "/") and not route.startswith(PREFIX + "/") else route
                    rec.observe(O.API, f"{method} {full}", s)
                    rec.observe(O.API, "", s)
                except Exception:
                    log.warning("ops: api timing not recorded", exc_info=True)


async def flush_loop(gate, flusher: Flusher | None = None, tick_s: float | None = None) -> None:
    flusher = flusher or Flusher(proc_name(), "api")
    tick_s = tick_s or get_settings().ops_sample_s
    judged: int | None = None
    while True:
        await asyncio.sleep(tick_s)
        if flusher.due():
            await flush_once(gate, flusher)
        m = O.minute_of(time.time())
        settings = get_settings()
        if judged != m and time.time() - m >= settings.ops_judge_delay_s:
            judged = m
            try:
                async with gate.hold():
                    await _finish_on_cancel(judge_and_mail, settings)
            except Exception:
                log.warning("ops: judge failed", exc_info=True)


async def flush_once(gate, flusher: Flusher, bye: bool = False) -> None:
    rows = flusher.rows(bye)
    try:
        async with gate.hold():
            await _finish_on_cancel(write, rows)
    except Exception:
        log.warning("ops: %d record rows not written, dropped (%s)", len(rows), flusher.proc, exc_info=True)


async def _finish_on_cancel(fn, *args):
    """后端服务停止时会取消后台循环；已交给线程的这次数据库操作（含还在排队等线程的）先做完再退出，
    不在关闭之后还连着数据库（ISS-239：曾和测试清库互等）。只等一次：再取消一次就不等了。"""
    call = asyncio.ensure_future(anyio.to_thread.run_sync(fn, *args))
    try:
        return await asyncio.shield(call)
    except asyncio.CancelledError:
        try:
            await call
        except Exception:
            log.warning("ops: %s failed while stopping", getattr(fn, "__name__", fn), exc_info=True)
        raise
