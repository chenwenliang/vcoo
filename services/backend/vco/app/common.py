"""说明书：docs/reference/modules.md 1.15（改这里时同步更新）。"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

from sqlalchemy import text
from sqlalchemy.orm import Session

from vco.errors import AppError
from vco.models import AuditLog


def utcnow() -> datetime:
    return datetime.now(UTC)


def db_now(db: Session) -> datetime:
    """用 clock_timestamp() 而不是 now()：now() 是事务开始的时间，长事务里偏早（PLAN-015-v1-C6 Q2）。"""
    return db.scalar(text("select clock_timestamp()"))


def audit(db: Session, user_id: str | None, action: str, object_id: str | None = None, result: str = "ok") -> None:
    db.add(AuditLog(user_id=user_id, action=action, object_id=object_id, result=result))


def _window(window_s: int) -> tuple[datetime, datetime]:
    now = utcnow()
    return now, datetime.fromtimestamp(int(now.timestamp()) // window_s * window_s, UTC)


def rate_retry(db: Session, key: str, window_s: int, limit: int) -> int:
    now, start = _window(window_s)
    with db.get_bind().connect() as conn:
        count = conn.execute(text("select count from rate_limits where key = :k and window_start = :w"), {"k": key, "w": start}).scalar()
    return int((start + timedelta(seconds=window_s) - now).total_seconds()) + 1 if (count or 0) >= limit else 0


def rate_limit_count(db: Session, key: str, window_s: int) -> None:
    _, start = _window(window_s)
    with db.get_bind().connect() as conn:
        conn.execute(
            text("insert into rate_limits(key, window_start, count) values (:k, :w, 1) on conflict (key, window_start) do update set count = rate_limits.count + 1"),
            {"k": key, "w": start},
        )
        conn.commit()


def rate_limit(db: Session, key: str, window_s: int, limit: int) -> None:
    """计数另开连接、独立提交，不随请求回滚：失败的请求也要计数（DEC-007）。"""
    now = utcnow()
    start = datetime.fromtimestamp(int(now.timestamp()) // window_s * window_s, UTC)
    with db.get_bind().connect() as conn:
        count = conn.execute(
            text(
                "insert into rate_limits(key, window_start, count) values (:k, :w, 1) "
                "on conflict (key, window_start) do update set count = rate_limits.count + 1 returning count"
            ),
            {"k": key, "w": start},
        ).scalar_one()
        conn.commit()
    if count > limit:
        retry = int((start + timedelta(seconds=window_s) - now).total_seconds()) + 1
        raise AppError("auth.rate_limited", details={"retry_after_s": retry})
