"""说明书：三类费用 docs/reference/api-admin-ops.md 7.5；字幕详情的“用了多少” docs/reference/api.md 4.5（改这里时同步更新）。

三类费用的定义只在本文件，别处都引用这里。
"""

from __future__ import annotations

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from vco.app import prices
from vco.domain import pricing
from vco.models import Job, LibraryItem, SubtitleVersion, UsageRecord

CHARGED, MAYBE, FREE = "charged", "maybe", "free"
OUTCOMES = ("ok", "unknown", "error")


def kind_of(outcome: str, self_hosted: bool) -> str:
    """自建服务不会被服务商收费：结果不确定的也算确认未收费。"""
    if outcome == "ok":
        return CHARGED
    if outcome == "unknown" and not self_hosted:
        return MAYBE
    return FREE


def used(operation: str, tokens_in: int | None, tokens_out: int | None, audio_ms: int | None) -> bool:
    """结果不确定的翻译没拿到回答，不知道用了多少 token。"""
    return bool(audio_ms) if operation == "asr" else bool(tokens_in or tokens_out)


def maybe_blank() -> dict:
    return {"calls": 0, "usd": None, "no_usage": 0, "no_price": 0}


def estimate(t: pricing.Table, operation: str, host: str | None, model: str | None, at, tokens_in: int | None, tokens_out: int | None, audio_ms: int | None) -> float | None:
    p = pricing.price_at(t, operation, host, model, at) if pricing.source_of(t, operation, host, model) is not None else None
    return None if p is None else pricing.cost_usd(p, tokens_in, tokens_out, audio_ms)


def charged_usd(t: pricing.Table, operation: str, host: str | None, model: str | None, protocol: str | None, at, tokens_in: int | None, tokens_out: int | None, audio_ms: int | None) -> float | None:
    if protocol in t.self_hosted:
        return 0.0
    return estimate(t, operation, host, model, at, tokens_in, tokens_out, audio_ms)


def add_maybe(m: dict, usd: float | None, has_use: bool) -> None:
    m["calls"] += 1
    if usd is None:
        m["no_price"] += 1
    elif not has_use:
        m["no_usage"] += 1
    else:
        m["usd"] = (m["usd"] or 0.0) + usd


def _price(p: pricing.Price) -> dict:
    return {"usd_in": p.usd_in, "usd_out": p.usd_out, "usd_minute": p.usd_minute, "min_seconds": p.min_seconds}


def _base(t: pricing.Table, state: str, runs: int = 0) -> dict:
    return {
        "state": state,
        "runs": runs,
        "rows": [],
        "usd_total": None,
        "has_unpriced": False,
        "maybe": {**maybe_blank(), "prices": []},
        "prices_updated": t.updated,
        "rates_date": t.rates_date,
        "rates": t.rates,
        "currencies": t.currencies,
    }


def version_usage(db: Session, user_id: str, item: LibraryItem, v: SubtitleVersion, has_content: bool) -> dict:
    t = prices.table(db)
    if item.share_grant_id is not None or v.owner_id != user_id:
        return _base(t, "shared")
    jobs = select(Job.id).where(Job.version_id == v.id, Job.owner_id == user_id)
    runs = db.scalar(select(func.count()).select_from(jobs.subquery())) or 0
    if (v.generation_metadata or {}).get("simulated"):
        return _base(t, "none", runs)
    recs = db.scalars(
        select(UsageRecord)
        .where(UsageRecord.owner_id == user_id, UsageRecord.job_id.in_(jobs), UsageRecord.operation.in_(pricing.PURPOSES), UsageRecord.outcome.in_(OUTCOMES))
        .order_by(UsageRecord.created_at, UsageRecord.id)
    ).all()
    rows: dict[tuple, dict] = {}
    maybe = {**maybe_blank(), "prices": {}}
    for r in recs:
        self_hosted = r.protocol in t.self_hosted
        k = kind_of(r.outcome, self_hosted)
        if k == FREE:
            continue
        if k == MAYBE:
            usd = estimate(t, r.operation, r.endpoint_host, r.model, r.created_at, r.tokens_in, r.tokens_out, r.audio_ms)
            has_use = used(r.operation, r.tokens_in, r.tokens_out, r.audio_ms)
            add_maybe(maybe, usd, has_use)
            if usd is not None and has_use:  # 网站“怎么算的”要列出用到的价格（最近一次调用的那一段）
                p = pricing.price_at(t, r.operation, r.endpoint_host, r.model, r.created_at)
                maybe["prices"][(r.operation, r.model)] = {"purpose": r.operation, "model": r.model, "price": _price(p)}
            continue
        key = (r.operation, (r.model or "").lower() or None, r.endpoint_host, self_hosted)
        row = rows.get(key)
        if row is None:
            entry = None if self_hosted else pricing.source_of(t, r.operation, r.endpoint_host, r.model)
            row = rows[key] = {
                "purpose": r.operation,
                "model": r.model,
                "tokens_in": 0,
                "tokens_out": 0,
                "audio_ms": 0,
                "self_hosted": self_hosted,
                "priced": entry is not None,
                "usd": 0.0 if entry is not None else None,
                "price": None,
            }
        row["tokens_in"] += r.tokens_in or 0
        row["tokens_out"] += r.tokens_out or 0
        row["audio_ms"] += r.audio_ms or 0
        if row["priced"]:
            p = pricing.price_at(t, r.operation, r.endpoint_host, r.model, r.created_at)
            row["usd"] += pricing.cost_usd(p, r.tokens_in, r.tokens_out, r.audio_ms)
            row["price"] = _price(p)
    if not rows and not maybe["calls"]:
        return _base(t, "none" if has_content else "empty", runs)
    out = _base(t, "detail", runs)
    out["maybe"] = {**maybe, "prices": list(maybe["prices"].values())}
    out["rows"] = sorted(rows.values(), key=lambda x: pricing.PURPOSES.index(x["purpose"]))  # 翻译在前；同一用途按第一次用到的先后
    priced = [x["usd"] for x in out["rows"] if x["priced"]]
    out["usd_total"] = sum(priced) if priced else None
    out["has_unpriced"] = any(not x["priced"] and not x["self_hosted"] for x in out["rows"])
    return out
