"""并发测试共用：先锁住、确认请求真的在排队、再放开（PLAN-015-v1-B3，R-P2-29；等待写法由 test_iss134 的 _wait_waiters 挪来）。

只开几个线程各发一次请求时，请求很快、线程有先后，多数时候其实是一个做完另一个才开始，证明不了加锁有效。
"""

from __future__ import annotations

import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager

from sqlalchemy import text

from vco.db import session_scope

_ROW_WAITERS = text(
    """select count(distinct t.pid) from pg_locks t join pg_class c on c.oid = t.relation
       where t.locktype = 'tuple' and c.relname = :table and t.database = (select oid from pg_database where datname = current_database())
         and exists (select 1 from pg_locks w where w.pid = t.pid and not w.granted)"""
)
_ANY_WAITERS = text("select count(*) from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'")


def wait_waiters(n: int, table: str | None, timeout: float = 5.0) -> None:
    """等到有 n 个连接在等 table 这张表的某一行（只数这张表上的行锁等待）；table 为 None 时数本库所有在等锁的连接（含按账户的锁）。"""
    end = time.time() + timeout
    while time.time() < end:
        with session_scope() as db:
            if (db.scalar(_ROW_WAITERS, {"table": table}) if table else db.scalar(_ANY_WAITERS)) >= n:
                return
        time.sleep(0.05)
    with session_scope() as db:
        seen = db.execute(text("select a.pid, l.locktype, l.relation::regclass::text, l.mode, l.granted from pg_stat_activity a join pg_locks l on l.pid = a.pid where a.datname = current_database() and a.wait_event_type = 'Lock'")).all()
    raise AssertionError(f"没有 {n} 个请求在等{f' {table} 的行锁' if table else '锁'}；正在等锁的：{seen}")


@contextmanager
def rows_locked(stmt):
    """另一个连接锁住 stmt 选出的行（至少一行）；with 结束时提交放开（期间可在 x 里改数据）。"""
    with session_scope() as x:
        assert x.execute(stmt.with_for_update()).all(), "要锁的行不存在"
        yield x


def run_queued(stmt, table: str, calls: list[Callable]) -> list:
    """锁住 stmt 选出的行，同时发出 calls，确认每一个都在 table 上排队后放开；按顺序返回各自的结果。"""
    with ThreadPoolExecutor(len(calls)) as ex:
        with rows_locked(stmt):
            futs = [ex.submit(c) for c in calls]
            wait_waiters(len(calls), table)
        return [f.result(15) for f in futs]
