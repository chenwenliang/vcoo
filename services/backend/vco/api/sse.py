"""说明书：docs/reference/events.md（改这里时同步更新）。"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
from collections import defaultdict

import anyio
import psycopg

from vco.config import Settings
from vco.db import DbGate
from vco.domain.jobs import TERMINAL_EVENT
from vco.errors import AppError

log = logging.getLogger("vco.sse")
TERMINAL_TYPES = frozenset(TERMINAL_EVENT.values())


class Notifier:
    def __init__(self, settings: Settings):
        self.dsn = (settings.listen_database_url or settings.database_url).replace("postgresql+psycopg://", "postgresql://")
        self.subs: dict[str, set[asyncio.Event]] = defaultdict(set)
        self._task: asyncio.Task | None = None
        self.connected = False

    def subscribe(self, job_id: str) -> asyncio.Event:
        ev = asyncio.Event()
        self.subs[job_id].add(ev)
        return ev

    def unsubscribe(self, job_id: str, ev: asyncio.Event) -> None:
        s = self.subs.get(job_id)
        if s:
            s.discard(ev)
            if not s:
                self.subs.pop(job_id, None)

    def start(self) -> None:
        self._task = asyncio.create_task(self._run())

    async def stop(self) -> None:
        if self._task:
            self._task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._task

    async def _run(self) -> None:
        delay = 1.0
        while True:
            try:
                async with await psycopg.AsyncConnection.connect(self.dsn, autocommit=True) as conn:
                    await conn.execute("LISTEN vco_job_events")
                    self.connected, delay = True, 1.0
                    # 重连后叫醒所有订阅者补读，弥补断开期间的通知
                    for evs in list(self.subs.values()):
                        for e in evs:
                            e.set()
                    async for n in conn.notifies():
                        job_id = n.payload.split(":", 1)[0]
                        for e in list(self.subs.get(job_id, ())):
                            e.set()
            except asyncio.CancelledError:
                raise
            except Exception:
                log.warning("notify listener disconnected; retry in %.0fs", delay)
            self.connected = False
            await asyncio.sleep(delay)
            delay = min(delay * 2, 30.0)


def format_event(seq: int, type_: str, payload: dict) -> str:
    data = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    return f"id: {seq}\nevent: {type_}\ndata: {data}\n\n"


async def event_stream(notifier: Notifier, job_id: str, after_seq: int, fetch, heartbeat_s: float, gate: DbGate):
    """等名额超时不断开：推送已开始发送、不能再回答 503，发一行保活后再等（ISS-184，审查低-2）。"""
    ev = notifier.subscribe(job_id)
    cursor = after_seq
    try:
        yield "retry: 2000\n: connected\n\n"
        while True:
            ev.clear()
            try:
                async with gate.hold():
                    ok, events, finished = await anyio.to_thread.run_sync(fetch, cursor)
            except AppError as e:
                if e.code != "service.unavailable":
                    raise
                yield ": busy\n\n"
                continue
            if not ok:
                yield format_event(cursor, "stream.closed", {"code": "auth.session_expired"})
                return
            for seq, type_, payload in events:
                yield format_event(seq, type_, payload)
                cursor = seq
                if type_ in TERMINAL_TYPES:
                    return
            if len(events) >= 200:
                continue
            if finished and not events:
                return
            try:
                await asyncio.wait_for(ev.wait(), timeout=heartbeat_s)
            except TimeoutError:
                yield ": ping\n\n"
    finally:
        notifier.unsubscribe(job_id, ev)
