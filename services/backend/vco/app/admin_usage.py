"""说明书：docs/reference/api-admin-ops.md 7.5（改这里时同步更新）。三类费用只在 vco/app/usage.py 定义，这里不另写一份。"""

from __future__ import annotations

from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from sqlalchemy import select
from sqlalchemy.orm import Session

from vco.app import prices
from vco.app.common import utcnow
from vco.app import usage as cost
from vco.config import Settings
from vco.domain import pricing
from vco.models import UsageRecord, User

RANGES = (7, 30, 90)
BY = ("day", "user", "model")
USER_PAGE_SIZE = 15


def _blank() -> dict:
    return {"calls": 0, "tokens_in": 0, "tokens_out": 0, "audio_ms": 0, "usd": None, "has_unpriced": False, "maybe": cost.maybe_blank(), "free": 0}


def _add(row: dict, tin: int | None, tout: int | None, audio: int | None, usd: float | None) -> None:
    row["calls"] += 1
    row["tokens_in"] += tin or 0
    row["tokens_out"] += tout or 0
    row["audio_ms"] += audio or 0
    if usd is None:
        row["has_unpriced"] = True
    else:
        row["usd"] = (row["usd"] or 0.0) + usd


def _rank(r: dict) -> tuple:
    return (-r["calls"], -(r["maybe"]["calls"] + r["free"]), r["key"])


def report(db: Session, settings: Settings, days: int, by: str, page: int = 1) -> dict:
    tz = ZoneInfo(settings.stats_timezone)
    today = utcnow().astimezone(tz).date()
    first = today - timedelta(days=days - 1)
    since = datetime(first.year, first.month, first.day, tzinfo=tz)
    t = prices.table(db)
    recs = db.execute(
        select(UsageRecord.owner_id, UsageRecord.operation, UsageRecord.protocol, UsageRecord.model, UsageRecord.endpoint_host, UsageRecord.tokens_in, UsageRecord.tokens_out, UsageRecord.audio_ms, UsageRecord.created_at, UsageRecord.outcome).where(
            UsageRecord.created_at >= since, UsageRecord.operation.in_(pricing.PURPOSES), UsageRecord.outcome.in_(cost.OUTCOMES)
        )
    ).all()
    total = _blank()
    groups: dict[str, dict] = {}
    for owner, op, protocol, model, host, tin, tout, audio, at, outcome in recs:
        self_hosted = protocol in t.self_hosted
        entry = None if self_hosted else pricing.source_of(t, op, host, model)
        usd = cost.charged_usd(t, op, host, model, protocol, at, tin, tout, audio)
        kind = cost.kind_of(outcome, self_hosted)
        if by == "day":
            key = at.astimezone(tz).date().isoformat()
        elif by == "user":
            key = owner
        else:
            key = f"{op}|{host or ''}|{(model or '').lower()}|{int(self_hosted)}"
        g = groups.get(key)
        if g is None:
            g = groups[key] = {**_blank(), "key": key, "purpose": op if by == "model" else None, "model": model if by == "model" else None, "provider": entry.provider if (by == "model" and entry) else None, "host": host if by == "model" else None, "self_hosted": self_hosted if by == "model" else False}
        for row in (g, total):
            if kind == cost.CHARGED:
                _add(row, tin, tout, audio, usd)
            elif kind == cost.MAYBE:
                cost.add_maybe(row["maybe"], usd, cost.used(op, tin, tout, audio))
            else:
                row["free"] += 1

    out_page, pages = 1, 1
    if by == "day":
        rows = []
        for i in range(days):
            d = (today - timedelta(days=i)).isoformat()
            rows.append(groups.get(d) or {**_blank(), "key": d, "purpose": None, "model": None, "provider": None, "host": None, "self_hosted": False})
        for r in rows:
            r["label"] = r["key"]
    elif by == "user":
        ranked = sorted(groups.values(), key=_rank)
        pages = max(1, -(-len(ranked) // USER_PAGE_SIZE))
        out_page = min(max(1, page), pages)
        rows = ranked[(out_page - 1) * USER_PAGE_SIZE : out_page * USER_PAGE_SIZE]
        emails = dict(db.execute(select(User.id, User.email).where(User.id.in_([r["key"] for r in rows]))).all()) if rows else {}
        for r in rows:
            r["label"] = emails.get(r["key"], r["key"])
    else:
        rows = sorted(groups.values(), key=_rank)
        for r in rows:
            r["label"] = r["model"] or ""
    return {
        "days": days,
        "by": by,
        "first_day": first,
        "last_day": today,
        "stats_timezone": settings.stats_timezone,
        "usd_to_cny": t.rates.get("CNY", 0.0),
        "rates_date": t.rates_date,
        "total": total,
        "rows": rows,
        "page": out_page,
        "pages": pages,
        "row_count": len(groups) if by != "day" else days,
    }
