"""说明书：docs/reference/modules.md 1.2（改这里时同步更新）。一个处理程序同时等很多个模型回答，等的时候几乎不花 CPU（ISS-181 S1）。

领取者编号“处理程序编号:x”：处理程序崩溃时，别的处理程序按心跳判断收回（engine.dead_owner）。
"""

from __future__ import annotations

import asyncio
import functools
import logging
import threading
from collections.abc import Callable, Coroutine
from concurrent.futures import ThreadPoolExecutor
from typing import Any

from vco.db import get_engine
from vco.worker import engine as E

log = logging.getLogger("vco.worker.executor")

RESERVED_CONNECTIONS = 5  # 数据库连接池里留给主循环、心跳、看板计算、运行记录、记“已满”（S4）的
POLL_S = 0.05
IDLE_S = 0.2  # 执行器领取、执行槽、主循环共用


class ExecutorGone(RuntimeError):
    """ISS-181 S1"""


def pool_capacity() -> int:
    pool = get_engine().pool
    return pool.size() + max(0, getattr(pool, "_max_overflow", 0))


class Executor:
    def __init__(self, worker_id: str, *, max_inflight: int, db_threads: int, ahttp_factory: Callable[[], Any] | None = None, on_done: Callable[[], None] | None = None):
        self.owner = f"{worker_id}:x"
        self.ahttp_factory = ahttp_factory  # None：识别、翻译各用自己的；测试时换成假服务
        cap = max(1, pool_capacity() - RESERVED_CONNECTIONS)
        if db_threads > cap:
            log.warning("worker_db_threads=%d 超过本进程数据库连接池可用的 %d 个，按 %d 个", db_threads, cap, cap)
            db_threads = cap
        self.db_threads = db_threads
        self.max_inflight = max_inflight
        self.error: BaseException | None = None
        self._on_done = on_done
        self._wake: asyncio.Event | None = None  # 在事件循环里建
        self._room = threading.BoundedSemaphore(max_inflight)
        self._lock = threading.Lock()
        self._in_use = 0
        self._pending = 0
        self._closing = threading.Event()
        self._tasks: set[asyncio.Task] = set()
        self._loop = asyncio.new_event_loop()
        self._pool = ThreadPoolExecutor(db_threads, thread_name_prefix="executor-db")
        self._thread = threading.Thread(target=self._run, name="executor", daemon=True)

    # ---------------- 给其他线程用的 ----------------

    def start(self) -> None:
        self._thread.start()

    def alive(self) -> bool:
        return self._thread.is_alive() and self.error is None

    def in_use(self) -> int:
        with self._lock:
            return self._in_use

    def idle(self) -> bool:
        with self._lock:
            return self._in_use == 0 and self._pending == 0

    def submit(self, make: Callable[[], Coroutine]) -> None:
        while not self._take(timeout=POLL_S):
            if not self.alive():
                raise ExecutorGone(repr(self.error))
        if not self.alive():
            self._give()
            raise ExecutorGone(repr(self.error))
        with self._lock:
            self._pending += 1

        def go() -> None:
            with self._lock:
                self._pending -= 1
            self._spawn(make())

        try:
            self._loop.call_soon_threadsafe(go)
        except RuntimeError:  # 事件循环已关闭
            with self._lock:
                self._pending -= 1
            self._give()
            raise ExecutorGone("loop closed") from None

    def poke(self) -> None:
        try:
            self._loop.call_soon_threadsafe(self._set_wake)
        except RuntimeError:  # 事件循环已关闭
            pass

    def _set_wake(self) -> None:
        if self._wake is not None:
            self._wake.set()

    async def _idle(self, seconds: float) -> None:
        try:
            await asyncio.wait_for(self._wake.wait(), seconds)
        except TimeoutError:
            pass
        self._wake.clear()

    def stop(self) -> None:
        self._closing.set()
        if self._thread.ident is not None:
            self._thread.join()
        else:  # 没启动过
            self._loop.close()
        self._pool.shutdown(wait=True)

    # ---------------- 空位 ----------------

    def _take(self, timeout: float | None = None) -> bool:
        ok = self._room.acquire(timeout=timeout) if timeout is not None else self._room.acquire(blocking=False)
        if ok:
            with self._lock:
                self._in_use += 1
        return ok

    def _give(self) -> None:
        with self._lock:
            self._in_use -= 1
        self._room.release()

    # ---------------- 事件循环里的 ----------------

    async def db(self, fn: Callable, *args):
        return await self._loop.run_in_executor(self._pool, functools.partial(fn, *args))

    def _run(self) -> None:
        asyncio.set_event_loop(self._loop)
        try:
            self._loop.run_until_complete(self._main())
        except BaseException as e:  # noqa: BLE001 —— 记下，主循环据此报错退出
            self.error = e
            log.exception("executor stopped unexpectedly")
        finally:
            self._loop.close()

    async def _main(self) -> None:
        self._wake = asyncio.Event()
        await self._claim_loop()
        while True:
            with self._lock:
                pending = self._pending
            if not self._tasks and not pending:
                return
            if self._tasks:
                await asyncio.wait(set(self._tasks), timeout=POLL_S)
            else:
                await asyncio.sleep(POLL_S)

    async def _claim_loop(self) -> None:
        while not self._closing.is_set():
            if not self._take():
                await asyncio.sleep(POLL_S)
                continue
            try:
                item_id = await self.db(E.claim_one, self.owner)
            except Exception:
                self._give()
                log.exception("executor claim failed")  # 记录后继续（数据库暂时不可用等）
                await self._idle(IDLE_S)
                continue
            if item_id is None:
                self._give()
                await self._idle(IDLE_S)
                continue
            self._spawn(E.arun_item(self.owner, item_id, self.ahttp_factory, self.db))

    def _spawn(self, coro: Coroutine) -> None:
        task = self._loop.create_task(coro)
        self._tasks.add(task)
        task.add_done_callback(self._finished)

    def _finished(self, task: asyncio.Task) -> None:
        self._tasks.discard(task)
        self._give()
        self._set_wake()
        if self._on_done is not None:
            self._on_done()
        if not task.cancelled() and task.exception() is not None:
            # 各件工作自己处理意外错误；连那一步也失败了才到这里，租约到期后照常收回
            log.error("executor task failed", exc_info=task.exception())
