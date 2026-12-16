"""ISS-239：后端服务关闭时，后台循环里已经在线程里开始的那次写记录、报警判断先做完再停（PLAN-038-v1 Q2 = A）。
改前关闭只取消循环、不等线程做完：测试里上一项的后端服务已关、判断还连着数据库，下一项清库就会和它互等。
不靠睡眠猜时机：替身在线程里开始做事（拿到锁）后用事件通知测试去关闭；每条测试收尾都等替身线程结束，免得改前跑时影响下一项。
本机后端测试库，模拟环境。"""

from __future__ import annotations

import asyncio
import logging
import threading
import time

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text

from tests.conftest import WEB
from vco.api import ops_record
from vco.app import ops as OA
from vco.config import get_settings
from vco.db import DbGate, get_engine, session_scope
from vco.domain import ops as O
from vco.models import Base

HOLD_S = 3.0  # 替身在线程里拿着锁的时长：比下面清库的等锁上限长，改前才测得出
LOCK_TIMEOUT = "2s"  # 测试里清库最多等锁这么久（免得卡住）


@pytest.fixture
def fast_loop(monkeypatch):
    """后台循环每 0.02 秒醒一次；每分钟一开始就判断（不等过 15 秒）"""
    s = get_settings()
    monkeypatch.setattr(s, "ops_sample_s", 0.02)
    monkeypatch.setattr(s, "ops_judge_delay_s", 0.0)
    return s


def _truncate() -> None:
    """和 conftest 每项测试前清库同一条语句，另加等锁上限"""
    names = ", ".join(t.name for t in Base.metadata.sorted_tables)
    with get_engine().begin() as c:
        c.execute(text(f"set local lock_timeout = '{LOCK_TIMEOUT}'"))
        c.execute(text(f"truncate {names} restart identity cascade"))


def _close_timed(client: TestClient) -> float:
    t0 = time.monotonic()
    client.__exit__(None, None, None)
    return time.monotonic() - t0


# ---------------- 1. 判断做到一半时关闭 ----------------


def test_shutdown_waits_for_judge(app, fast_loop, monkeypatch):
    started, done = threading.Event(), threading.Event()

    def judge(settings):
        started.set()
        try:
            time.sleep(1.0)
        finally:
            done.set()

    monkeypatch.setattr(ops_record, "judge_and_mail", judge)
    try:
        with TestClient(app, base_url=WEB):
            assert started.wait(10)
        assert done.is_set()  # 关闭返回时判断已做完
    finally:
        done.wait(10)


# ---------------- 2. 复现清库的条件：判断锁住报警记录表时关闭，随后清库 ----------------


def test_truncate_after_shutdown_not_blocked_by_judge(app, fast_loop, monkeypatch):
    started, done = threading.Event(), threading.Event()

    def judge(settings):
        try:
            with session_scope() as db:
                db.execute(text("select id from ops_alerts for update"))  # 和 _settle_stuck_mail 同样锁住报警记录表
                started.set()
                time.sleep(HOLD_S)
        finally:
            done.set()

    monkeypatch.setattr(ops_record, "judge_and_mail", judge)
    try:
        with TestClient(app, base_url=WEB):
            assert started.wait(10)
        _truncate()  # 改前：判断还拿着锁，等锁超时出错（LockNotAvailable）
    finally:
        done.wait(10)


# ---------------- 3. 写记录做到一半时关闭 ----------------


def test_shutdown_waits_for_record_write(app, fast_loop, monkeypatch):
    started, done = threading.Event(), threading.Event()
    calls: list[int] = []
    real = OA.write

    def write(rows):
        calls.append(len(rows))
        if len(calls) > 1:  # 关闭时最后那次（bye）照常
            return real(rows)
        started.set()
        try:
            time.sleep(1.0)
            real(rows)
        finally:
            done.set()

    monkeypatch.setattr(ops_record, "write", write)
    monkeypatch.setattr(ops_record, "judge_and_mail", lambda s: None)
    try:
        with TestClient(app, base_url=WEB):
            assert started.wait(10)
        assert done.is_set()  # 关闭返回时这次记录已写完
        assert len(calls) == 2  # 之后关闭时的最后一次照常写
    finally:
        done.wait(10)


# ---------------- 4. 循环空闲时关闭：不多等 ----------------


def test_idle_shutdown_not_waiting(app, monkeypatch):
    calls: list[str] = []
    monkeypatch.setattr(ops_record, "judge_and_mail", lambda s: calls.append("judge"))
    tick = get_settings().ops_sample_s  # 默认 5 秒：进出很快，循环还在等第一次醒来
    c = TestClient(app, base_url=WEB)
    c.__enter__()
    elapsed = _close_timed(c)
    assert calls == []
    assert elapsed < tick, elapsed  # 在一次醒来间隔之内关完


# ---------------- 5. 判断出错时关闭：照样关，日志里有一行 ----------------


def test_judge_error_while_stopping_logged(app, fast_loop, monkeypatch, caplog):
    started, done = threading.Event(), threading.Event()

    def judge(settings):
        started.set()
        try:
            time.sleep(1.0)
            raise RuntimeError("iss239 judge broke")
        finally:
            done.set()

    monkeypatch.setattr(ops_record, "judge_and_mail", judge)
    try:
        with caplog.at_level(logging.WARNING, logger="vco.ops"):
            with TestClient(app, base_url=WEB):
                assert started.wait(10)
        assert done.is_set()
        lines = [r for r in caplog.records if r.name == "vco.ops" and "failed while stopping" in r.getMessage()]
        assert len(lines) == 1, [r.getMessage() for r in caplog.records]
        assert lines[0].exc_info is not None and lines[0].exc_info[0] is RuntimeError
    finally:
        done.wait(10)


# ---------------- 6. 数据库名额占满时关闭：立刻停，名额归还 ----------------


def test_waiting_for_db_slot_stops_at_once(monkeypatch):
    monkeypatch.setattr(get_settings(), "ops_judge_delay_s", 0.0)
    calls: list[str] = []
    monkeypatch.setattr(ops_record, "judge_and_mail", lambda s: calls.append("judge"))
    monkeypatch.setattr(ops_record, "write", lambda rows: calls.append("write"))

    async def run():
        gate = DbGate(1, 30)
        flusher = OA.Flusher("api:t", "api", rec=O.Recorder(clock=lambda: 0.0), clock=lambda: 0.0)
        async with gate.hold():  # 名额占满
            task = asyncio.create_task(ops_record.flush_loop(gate, flusher, tick_s=0.01))
            sem = gate._sem()
            for _ in range(500):  # 等循环醒来、排上队等名额（看排队的人数，不猜时间）
                await asyncio.sleep(0.01)
                if sem._waiters:
                    break
            assert sem._waiters, "循环没有去等名额"
            t0 = time.monotonic()
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
            stopped_s = time.monotonic() - t0
            assert gate.in_use() == 1  # 只有测试自己拿着的那个
        assert gate.in_use() == 0  # 名额归还，没有多占
        return stopped_s

    stopped_s = asyncio.run(run())
    assert stopped_s < 0.5, stopped_s  # 还没开始做：立刻停
    assert calls == []


# ---------------- 7. 用真实的报警判断（不用替身）：判断里读发信设置、锁报警记录都在关闭前做完 ----------------


@pytest.mark.parametrize("where", ["_recipients", "_settle_stuck_mail"])
def test_real_judge_finishes_before_truncate(app, fast_loop, monkeypatch, where):
    """真实判断在读完发信设置（_recipients，数据库日志里 2 次互等的另一方）或锁住报警记录（_settle_stuck_mail，另 3 次）之后
    多停 HOLD_S 秒；关闭后清库不被它挡住。测试库里没有处理程序，判断会开出“处理程序没报到”的报警，所以会读发信设置。"""
    started, done = threading.Event(), threading.Event()
    real_step = getattr(OA, where)

    def slow_step(*a, **k):
        out = real_step(*a, **k)
        started.set()
        time.sleep(HOLD_S)
        return out

    monkeypatch.setattr(OA, where, slow_step)
    real_judge = OA.judge_and_mail

    def judge(settings):
        try:
            return real_judge(settings)
        finally:
            done.set()

    monkeypatch.setattr(ops_record, "judge_and_mail", judge)
    try:
        with TestClient(app, base_url=WEB):
            assert started.wait(10), f"真实判断没有走到 {where}"
        _truncate()
    finally:
        done.wait(15)
