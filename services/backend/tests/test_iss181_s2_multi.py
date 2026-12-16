"""ISS-181 S2.2（PLAN-025-v4-S2 D3）：多开处理程序时，定时清理同一时间只一个做。"""

from __future__ import annotations

import threading
from datetime import timedelta

from sqlalchemy import select, text

from vco.app.common import utcnow
from vco.db import session_scope
from vco.models import Captcha
from vco.worker import main as worker


def _old_captcha() -> None:
    with session_scope() as db:
        db.add(Captcha(id="cap_old", answer_hash="x" * 64, expires_at=utcnow() - timedelta(hours=2)))


def _left() -> bool:
    with session_scope() as db:
        return db.scalar(select(Captcha.id).where(Captcha.id == "cap_old")) is not None


def test_maintenance_skips_while_another_worker_cleans():
    """另一个处理程序正在清理（拿着清理锁）：这次跳过、什么都不删；它做完后照常清理"""
    _old_captcha()
    holding, release, done = threading.Event(), threading.Event(), threading.Event()

    def other():
        with session_scope() as db:
            assert db.scalar(text("select pg_try_advisory_xact_lock(:k)"), {"k": worker._MAINT_LOCK})
            holding.set()
            release.wait(10)
        done.set()

    t = threading.Thread(target=other)
    t.start()
    try:
        assert holding.wait(10)
        assert worker.maintenance() is False
        assert _left()  # 没有删
    finally:
        release.set()
        t.join()
    assert done.is_set()
    assert worker.maintenance() is True
    assert not _left()


def test_two_workers_at_once_only_one_cleans(monkeypatch):
    """两个处理程序同一时刻清理：只有一个做（另一个跳过），结果与只做一次相同"""
    _old_captcha()
    started, go = threading.Barrier(2), threading.Event()
    real = worker.expire_blocked

    def slow(db):  # 拿到锁后停一下，保证两边确实同时
        go.wait(2)
        return real(db)

    monkeypatch.setattr(worker, "expire_blocked", slow)
    results = []

    def run():
        started.wait()
        results.append(worker.maintenance())

    ts = [threading.Thread(target=run) for _ in range(2)]
    for t in ts:
        t.start()
    threading.Timer(0.5, go.set).start()
    for t in ts:
        t.join()
    assert sorted(results) == [False, True]
    assert not _left()
