"""说明书：docs/reference/modules.md 1.14（改这里时同步更新）。"""

from __future__ import annotations

import asyncio
import concurrent.futures
import logging
import time
import weakref
from collections.abc import AsyncIterator, Callable, Iterator
from contextlib import asynccontextmanager, contextmanager
from functools import lru_cache
from typing import TypeVar

import anyio.from_thread
import psycopg
from fastapi import Depends, Request
from sqlalchemy import create_engine
from sqlalchemy.engine import Engine
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session, sessionmaker

from vco.config import Settings, get_settings
from vco.errors import AppError

log = logging.getLogger("vco.db")


@lru_cache
def get_engine() -> Engine:
    s = get_settings()
    return create_engine(s.database_url, pool_pre_ping=True, pool_size=s.db_pool_size, max_overflow=s.db_max_overflow, pool_timeout=s.db_pool_timeout_s)


@lru_cache
def _factory() -> sessionmaker[Session]:
    return sessionmaker(bind=get_engine(), expire_on_commit=False)


@contextmanager
def session_scope() -> Iterator[Session]:
    s = _factory()()
    try:
        yield s
        s.commit()
    except BaseException:
        s.rollback()
        raise
    finally:
        s.close()


class DbGate:
    """先在事件循环里（不占线程）拿名额再用数据库：否则高峰时“占连接等线程”和“占线程等连接”会互相等到超时（ISS-184）。
    名额按事件循环各一份：测试里不进 with 的 TestClient 每个请求一个新循环。"""

    def __init__(self, slots: int, wait_s: float):
        self.slots, self.wait_s = slots, wait_s
        self._sems: weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, asyncio.Semaphore] = weakref.WeakKeyDictionary()

    def _sem(self) -> asyncio.Semaphore:
        loop = asyncio.get_running_loop()
        sem = self._sems.get(loop)
        if sem is None:
            sem = self._sems[loop] = asyncio.Semaphore(self.slots)
        return sem

    def in_use(self) -> int:
        return self.slots - self._sem()._value

    @asynccontextmanager
    async def hold(self) -> AsyncIterator[DbSlot]:
        slot = DbSlot(self._sem(), self.wait_s)
        try:
            await slot.take()
            yield slot
        finally:
            slot.give_back()


class SlotLost(AppError):
    """ISS-214，PLAN-032-v1 Q2 = B"""

    def __init__(self) -> None:
        super().__init__("service.unavailable", "数据库名额等待超时")


class DbSlot:

    def __init__(self, sem: asyncio.Semaphore, wait_s: float):
        self._sem, self._wait_s, self.held = sem, wait_s, False

    async def take(self, again: bool = False) -> None:
        try:
            async with asyncio.timeout(self._wait_s):
                await self._sem.acquire()
                self.held = True
        except TimeoutError:
            if again:
                raise SlotLost() from None
            raise AppError("service.unavailable", "数据库名额等待超时") from None

    def give_back(self) -> None:
        if self.held:
            self.held = False
            self._sem.release()

    @contextmanager
    def lent(self) -> Iterator[None]:
        anyio.from_thread.run_sync(self.give_back)
        failed: BaseException | None = None
        try:
            yield
        except BaseException as e:
            failed = e
            raise
        finally:
            try:
                anyio.from_thread.run(self.take, True)
            except (SlotLost, asyncio.CancelledError, concurrent.futures.CancelledError) as e:
                # 两种情况都不能再用数据库（PLAN-032-v1 修订 2）；原来的错误只留在日志里
                if failed is not None:
                    log.error("数据库名额没拿回来；调用中原来的错误", exc_info=failed)
                if isinstance(e, SlotLost):
                    raise
                raise SlotLost() from None


def check_capacity(settings: Settings) -> None:
    slots = settings.api_db_slots
    conns = settings.db_pool_size + settings.db_max_overflow
    problems = []
    if conns < 2 * slots:
        problems.append(f"数据库连接池总数 {conns}（VCO_DB_POOL_SIZE + VCO_DB_MAX_OVERFLOW）少于名额的 2 倍 {2 * slots}")
    if settings.api_threads <= slots:
        problems.append(f"线程数 {settings.api_threads}（VCO_API_THREADS）不多于名额 {slots}")
    if problems:
        raise RuntimeError("数据库名额设置不合理（VCO_API_DB_SLOTS）：" + "；".join(problems))


def gate_of(app) -> DbGate:
    gate = getattr(app.state, "db_gate", None)
    if gate is None:
        s = get_settings()
        gate = app.state.db_gate = DbGate(s.api_db_slots, s.api_db_wait_s)
    return gate


async def db_slot(request: Request) -> AsyncIterator[None]:
    """get_db 依赖它：一定先拿名额再建会话，退出时先关会话再还名额。"""
    t0 = time.monotonic()
    async with gate_of(request.app).hold() as slot:
        request.state.db_wait_s = round(time.monotonic() - t0, 4)  # 压测用时记录读它（S2 修订 2）
        request.state.db_slot = slot  # 测试连接暂时还回名额用（ISS-214）
        yield


def get_db(_slot: None = Depends(db_slot, scope="function")) -> Iterator[Session]:
    """须用 Depends(get_db, scope="function")：先提交再回复（ISS-050）。"""
    with session_scope() as s:
        yield s


T = TypeVar("T")


def retry_deadlock_once(db: Session, fn: Callable[[Session], T]) -> T:
    """M4.8 F8，ISS-079：用保存点包住，只撤回这一步。"""
    for attempt in range(2):
        try:
            with db.begin_nested():
                return fn(db)
        except OperationalError as e:
            if attempt or not isinstance(e.orig, psycopg.errors.DeadlockDetected):
                raise
    raise AssertionError("unreachable")
