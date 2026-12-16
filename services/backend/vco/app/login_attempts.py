"""说明书：docs/reference/api.md 2.4 `POST /auth/login`（改这里时同步更新）。用户登录与管理后台登录共用。"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import NoReturn

from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.orm import InstrumentedAttribute, Session

from vco.app.common import rate_limit_count, utcnow
from vco.errors import AppError


_TRIES = 3  # 输错记录刚插入就被删掉时最多重来几次（正常一次就拿到）


def lock_details(until: datetime, now: datetime) -> dict:
    s = max(1, int((until - now).total_seconds()))
    return {"retry_after_s": s, "minutes": -(-s // 60)}


@dataclass
class Attempt:
    """row 已在本事务里加锁。"""

    db: Session
    row: object  # LoginFailure / AdminLoginFailure
    max_failures: int
    lock_s: int
    locked_code: str

    def failed(self, ip_key: str, bad_code: str) -> NoReturn:
        now = utcnow()
        self.row.count += 1
        self.row.updated_at = now
        rate_limit_count(self.db, ip_key, 3600)
        if self.row.count >= self.max_failures:
            self.row.count, self.row.locked_until = 0, now + timedelta(seconds=self.lock_s)
            self.db.commit()
            raise AppError(self.locked_code, details=lock_details(self.row.locked_until, now))
        self.db.commit()
        raise AppError(bad_code)

    def succeeded(self) -> None:
        self.db.delete(self.row)


def begin(db: Session, key_col: InstrumentedAttribute, key: str, source: str, max_failures: int, lock_s: int, locked_code: str) -> Attempt:
    """先插入再加锁读：同一账号、同一来源同时到达的请求在这里排队。
    插入后、加锁读前这一行可能刚被别处删掉并提交（重置密码、找回密码、后台重置用户、维护清理），所以再插一次重读。"""
    model = key_col.class_
    row = None
    for _ in range(_TRIES):
        db.execute(pg_insert(model).values({key_col.key: key, "source": source, "count": 0}).on_conflict_do_nothing(index_elements=[key_col.key, "source"]))
        row = db.scalars(select(model).where(key_col == key, model.source == source).with_for_update()).first()
        if row is not None:
            break
    if row is None:
        raise RuntimeError("输错记录连续几次刚插入就被删掉")
    now = utcnow()
    if row.locked_until is not None and row.locked_until > now:
        db.commit()
        raise AppError(locked_code, details=lock_details(row.locked_until, now))
    return Attempt(db, row, max_failures, lock_s, locked_code)
