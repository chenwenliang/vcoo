"""说明书：docs/reference/api-admin-ops.md 7.6（改这里时同步更新）。算法在 vco/domain/pricing.py；算费用的地方都经 table(db) 取价格表。

安全：从官网获取只读不存，保存所选时只认签名里的数，防止被改成别的数却记成“官网”（F18.5 Plan 第三节）。
"""

from __future__ import annotations

import base64
import hmac
import json
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timezone

from sqlalchemy import func, select, text
from sqlalchemy.orm import Session

from vco import security
from vco.adapters import price_pages
from vco.app.admin import AdminPrincipal, audit
from vco.app.common import utcnow
from vco.config import Settings
from vco.domain import models_catalog, pricing
from vco.errors import AppError
from vco.ids import new_id
from vco.models import Price, PricePeriod, PriceProvider, PricingSettings

_LOCK = 0x5643_F185  # 数据库锁编号，不能和别的锁重复
RATE_CODES = ("CNY", "JPY")
_transport = None  # 后端测试换成本机假页面（httpx 的 MockTransport）


def _today() -> date:
    return utcnow().date()


def _settings(db: Session) -> PricingSettings:
    s = db.get(PricingSettings, 1)
    if s is None:
        raise ValueError("价格表不存在：数据库迁移没有完成（alembic upgrade head）")
    return s


def _periods(db: Session, price_ids: list[str] | None = None) -> dict[str, list[PricePeriod]]:
    q = select(PricePeriod).order_by(PricePeriod.price_id, PricePeriod.start.asc().nulls_first())
    if price_ids is not None:
        q = q.where(PricePeriod.price_id.in_(price_ids))
    out: dict[str, list[PricePeriod]] = {}
    for p in db.scalars(q):
        out.setdefault(p.price_id, []).append(p)
    return out


def _utc_date(t: datetime) -> date:
    return (t.astimezone(timezone.utc) if t.tzinfo else t).date()


def table(db: Session) -> pricing.Table:
    s = _settings(db)
    providers = {p.id: p for p in db.scalars(select(PriceProvider))}
    periods = _periods(db)
    rows = []
    for pr in db.scalars(select(Price)):
        prov = providers[pr.provider_id]
        ps = tuple(pricing.PeriodRow(p.start, p.usd_in, p.usd_out, p.usd_minute, p.min_seconds) for p in periods.get(pr.id, []))
        rows.append(pricing.EntryRow(prov.name, tuple(prov.hosts), prov.source_url, pr.purpose, pr.model, ps))
    stamps = [p.updated_at for ps in periods.values() for p in ps]
    updated = _utc_date(max(stamps)).isoformat() if stamps else _utc_date(s.updated_at).isoformat()
    return pricing.build(updated, s.rates_date.isoformat(), s.usd_to, s.currencies, s.self_hosted, rows)


# ---------------- 后台查看 ----------------


def _current(ps: list[PricePeriod], today: date) -> PricePeriod:
    cur = ps[0]
    for p in ps[1:]:
        if p.start is not None and p.start <= today:
            cur = p
    return cur


def _next(ps: list[PricePeriod], today: date) -> PricePeriod | None:
    return next((p for p in ps if p.start is not None and p.start > today), None)


def _vals(p: PricePeriod) -> dict:
    return {"usd_in": p.usd_in, "usd_out": p.usd_out, "usd_minute": p.usd_minute}


def admin_view(db: Session) -> dict:
    s = _settings(db)
    today = _today()
    periods = _periods(db)
    prices: dict[str, list[Price]] = {}
    for pr in db.scalars(select(Price).order_by(Price.position, Price.created_at, Price.model)):
        prices.setdefault(pr.provider_id, []).append(pr)
    providers = []
    for prov in db.scalars(select(PriceProvider).order_by(PriceProvider.position, PriceProvider.name)):
        items = []
        for pr in prices.get(prov.id, []):
            ps = periods.get(pr.id) or []
            if not ps:
                continue
            cur, nxt = _current(ps, today), _next(ps, today)
            items.append(
                {
                    "id": pr.id,
                    "purpose": pr.purpose,
                    "model": pr.model,
                    "current": {**_vals(cur), "min_seconds": cur.min_seconds, "start": cur.start, "source": cur.source, "updated_at": cur.updated_at},
                    "next": {**_vals(nxt), "start": nxt.start} if nxt else None,
                }
            )
        providers.append({"id": prov.id, "name": prov.name, "source_url": prov.source_url, "fetchable": prov.name in price_pages.READERS, "prices": items})
    return {
        "version": s.version,
        "rates": {"usd_to": {k: s.usd_to[k] for k in RATE_CODES if k in s.usd_to}, "date": s.rates_date, "source": s.rates_source},
        "providers": providers,
    }


# ---------------- 修改 ----------------


def _lock(db: Session, version: int) -> PricingSettings:
    db.execute(text("select pg_advisory_xact_lock(:k)"), {"k": _LOCK})
    s = db.get(PricingSettings, 1, with_for_update=True, populate_existing=True)
    if s is None:
        raise ValueError("价格表不存在")
    if s.version != version:
        raise AppError("admin.conflict")
    return s


def _bump(s: PricingSettings) -> None:
    s.version += 1
    s.updated_at = utcnow()


def _invalid(field: str) -> AppError:
    return AppError("request.invalid", details={"field": field})


def _clean_values(purpose: str, usd_in, usd_out, usd_minute, prefix: str = "") -> dict:
    if purpose == "translate":
        for f, v in (("usd_in", usd_in), ("usd_out", usd_out)):
            if not pricing.price_ok(v):
                raise _invalid(prefix + f)
        return {"usd_in": float(usd_in), "usd_out": float(usd_out), "usd_minute": None}
    if not pricing.price_ok(usd_minute):
        raise _invalid(prefix + "usd_minute")
    return {"usd_in": None, "usd_out": None, "usd_minute": float(usd_minute)}


def _set_from_today(db: Session, ps: list[PricePeriod], price_id: str, vals: dict, source: str, today: date, min_seconds: float | None = None) -> None:
    cur = _current(ps, today)
    now = utcnow()
    ms = cur.min_seconds if min_seconds is None else min_seconds
    if cur.start == today:
        cur.usd_in, cur.usd_out, cur.usd_minute, cur.min_seconds, cur.source, cur.updated_at = vals["usd_in"], vals["usd_out"], vals["usd_minute"], ms, source, now
    else:
        db.add(PricePeriod(price_id=price_id, start=today, min_seconds=ms, source=source, updated_at=now, **vals))


def _set_scheduled(db: Session, ps: list[PricePeriod], price_id: str, start: date, vals: dict, source: str) -> None:
    now = utcnow()
    hit = next((p for p in ps if p.start == start), None)
    if hit:
        hit.usd_in, hit.usd_out, hit.usd_minute, hit.source, hit.updated_at = vals["usd_in"], vals["usd_out"], vals["usd_minute"], source, now
    else:
        db.add(PricePeriod(price_id=price_id, start=start, min_seconds=_current(ps, start).min_seconds, source=source, updated_at=now, **vals))


def _label(prov: PriceProvider, pr: Price) -> str:
    return f"{prov.name} / {pr.model}"


def _price(db: Session, price_id: str) -> tuple[Price, PriceProvider]:
    pr = db.get(Price, price_id)
    if pr is None:
        raise AppError("not_found")
    return pr, db.get(PriceProvider, pr.provider_id)


def _clean_min_seconds(purpose: str, v) -> float | None:
    if v is None or purpose != "asr":
        return None
    if not pricing.min_seconds_ok(v):
        raise _invalid("min_seconds")
    return float(v)


def edit_price(db: Session, p: AdminPrincipal, price_id: str, version: int, values: dict, scheduled: dict | None) -> dict:
    s = _lock(db, version)
    pr, prov = _price(db, price_id)
    vals = _clean_values(pr.purpose, values.get("usd_in"), values.get("usd_out"), values.get("usd_minute"))
    min_s = _clean_min_seconds(pr.purpose, values.get("min_seconds"))
    today = _today()
    ps = _periods(db, [pr.id]).get(pr.id, [])
    nxt = _next(ps, today)
    if scheduled is not None:
        if nxt is None:
            raise _invalid("next")
        nvals = _clean_values(pr.purpose, scheduled.get("usd_in"), scheduled.get("usd_out"), scheduled.get("usd_minute"), "next_")
        if any(_differs(getattr(nxt, k), nvals[k]) for k in nvals):
            _set_scheduled(db, ps, pr.id, nxt.start, nvals, "manual")
    _set_from_today(db, ps, pr.id, vals, "manual", today, min_s)
    _bump(s)
    db.flush()
    audit(db, p.admin, "price_save", "price", pr.id, _label(prov, pr))
    return admin_view(db)


def add_price(db: Session, p: AdminPrincipal, version: int, provider_id: str, purpose: str, model: str, values: dict) -> dict:
    if purpose not in pricing.PURPOSES:
        raise _invalid("purpose")
    name = models_catalog.clean_model(model)
    vals = _clean_values(purpose, values.get("usd_in"), values.get("usd_out"), values.get("usd_minute"))
    min_s = _clean_min_seconds(purpose, values.get("min_seconds")) or 0.0
    s = _lock(db, version)
    prov = db.get(PriceProvider, provider_id)
    if prov is None:
        raise _invalid("provider_id")
    taken = db.scalar(select(Price.id).where(Price.provider_id == prov.id, Price.purpose == purpose, func.lower(Price.model) == name.lower()).limit(1))
    if taken:
        raise AppError("admin.price_taken")
    top = db.scalar(select(func.max(Price.position)).where(Price.provider_id == prov.id))
    pr = Price(id=new_id("prc"), provider_id=prov.id, purpose=purpose, model=name, position=0 if top is None else top + 1)
    db.add(pr)
    db.flush()
    db.add(PricePeriod(price_id=pr.id, start=None, min_seconds=min_s, source="manual", updated_at=utcnow(), **vals))
    _bump(s)
    db.flush()
    audit(db, p.admin, "price_add", "price", pr.id, _label(prov, pr))
    return admin_view(db)


def delete_price(db: Session, p: AdminPrincipal, price_id: str, version: int) -> dict:
    s = _lock(db, version)
    pr, prov = _price(db, price_id)
    label = _label(prov, pr)
    db.delete(pr)
    _bump(s)
    db.flush()
    audit(db, p.admin, "price_delete", "price", price_id, label)
    return admin_view(db)


def save_rates(db: Session, p: AdminPrincipal, version: int, rates: dict, rates_date: date) -> dict:
    clean = {}
    for code in RATE_CODES:
        v = rates.get(code)
        if not pricing.price_ok(v) or v <= 0:
            raise _invalid(f"rate_{code}")
        clean[code] = float(v)
    if rates_date > _today():
        raise _invalid("rates_date")
    s = _lock(db, version)
    s.usd_to = {**s.usd_to, **clean, "USD": 1}
    s.rates_date = rates_date
    s.rates_source = None
    _bump(s)
    db.flush()
    audit(db, p.admin, "rate_save", "pricing", None, " · ".join(f"{k} {clean[k]}" for k in RATE_CODES))
    return admin_view(db)


# ---------------- 从官网获取 ----------------


def _page_url(settings: Settings, prov: PriceProvider) -> str:
    if settings.price_pages_base and settings.env != "production":
        return f"{settings.price_pages_base.rstrip('/')}/{prov.name.lower()}"
    return prov.source_url


def _sign(settings: Settings, payload: dict) -> str:
    body = base64.urlsafe_b64encode(json.dumps(payload, separators=(",", ":"), sort_keys=True).encode()).decode()
    return f"{body}.{security.keyed_hash(settings, 'price-fetch:' + body)}"


def _unsign(settings: Settings, token: str) -> dict:
    body, _, sig = token.partition(".")
    if not body or not hmac.compare_digest(sig, security.keyed_hash(settings, "price-fetch:" + body)):
        raise AppError("admin.price_fetch_expired")
    try:
        payload = json.loads(base64.urlsafe_b64decode(body.encode()))
    except ValueError as e:
        raise AppError("admin.price_fetch_expired") from e
    if payload.get("exp", 0) < time.time():
        raise AppError("admin.price_fetch_expired")
    return payload


SIG_DIGITS = 6  # 与后台页面 rules.ts fmtPrice / priceInput 同样位数，改时一起改：编辑框预填的近似值不算“有变化”


def _differs(a: float | None, b: float | None) -> bool:
    if a is None or b is None:
        return a is not b
    return f"{a:.{SIG_DIGITS}g}" != f"{b:.{SIG_DIGITS}g}"


def fetch(db: Session, settings: Settings) -> dict:
    s = _settings(db)
    version = s.version
    today = _today()
    periods = _periods(db)
    by_prov: dict[str, list[Price]] = {}
    for pr in db.scalars(select(Price).order_by(Price.position, Price.model)):
        by_prov.setdefault(pr.provider_id, []).append(pr)
    plan = []  # (服务商名称, 页面地址, [价格编号、用途、模型、官网写法、现在这一段、已排定的一段])
    for prov in db.scalars(select(PriceProvider).order_by(PriceProvider.position, PriceProvider.name)):
        if prov.name not in price_pages.READERS or not by_prov.get(prov.id):
            continue
        items = []
        for pr in by_prov[prov.id]:
            ps = periods.get(pr.id) or []
            if not ps:
                continue
            cur, nxt = _current(ps, today), _next(ps, today)
            items.append({"id": pr.id, "purpose": pr.purpose, "model": pr.model, "page_name": pr.page_name, "now": _vals(cur), "next": {**_vals(nxt), "start": nxt.start} if nxt else None})
        plan.append((prov.name, _page_url(settings, prov), items))
    db.rollback()  # 结束事务再去读官网，不占着数据库连接（审查低-1）；数据库名额仍占着（说明书 7.11 第 1 条）

    def one(item):
        name, url, items = item
        wanted = [price_pages.Wanted(x["id"], x["purpose"], x["model"], x["page_name"]) for x in items]
        try:
            page = price_pages.fetch(url, settings.price_fetch_timeout_s, settings.price_fetch_max_bytes, _transport)
            return name, items, price_pages.READERS[name](page, wanted)
        except price_pages.PageError:
            return name, items, None

    with ThreadPoolExecutor(max_workers=max(1, len(plan))) as ex:
        results = list(ex.map(one, plan))

    failed, not_found, rows, signed = [], [], [], {}
    unchanged = 0
    for name, items, got in results:
        if got is None or not got:
            failed.append(name)
            continue
        for x in items:
            r = got.get(x["id"])
            if r is None:
                not_found.append({"provider": name, "model": x["model"]})
                continue
            now, nxt = x["now"], x["next"]
            official = {"usd_in": r.usd_in, "usd_out": r.usd_out, "usd_minute": r.usd_minute}
            keys = ("usd_in", "usd_out") if x["purpose"] == "translate" else ("usd_minute",)
            changed = any(_differs(now[k], official[k]) for k in keys)
            odd = any(pricing.is_odd(now[k], official[k]) for k in keys if official[k] is not None)
            next_official = None
            if x["purpose"] == "translate" and r.next_start and r.next_start > today and r.next_in is not None and r.next_out is not None:
                same_day = nxt is not None and nxt["start"] == r.next_start
                if not (same_day and not _differs(nxt["usd_in"], r.next_in) and not _differs(nxt["usd_out"], r.next_out)):
                    next_official = {"start": r.next_start, "usd_in": r.next_in, "usd_out": r.next_out, "usd_minute": None}
                    changed = True
                    base = nxt if same_day else now
                    odd = odd or pricing.is_odd(base["usd_in"], r.next_in) or pricing.is_odd(base["usd_out"], r.next_out)
            if not changed:
                unchanged += 1
                continue
            rows.append({"price_id": x["id"], "provider": name, "purpose": x["purpose"], "model": x["model"], "now": now, "official": official, "next_now": nxt, "next_official": next_official, "odd": odd})
            signed[x["id"]] = {**official, "odd": odd, "next": {**next_official, "start": next_official["start"].isoformat()} if next_official else None}
    payload = {"v": version, "exp": int(time.time()) + settings.price_fetch_token_ttl_s, "rows": signed}
    return {
        "version": version,
        "token": _sign(settings, payload),
        "rows": rows,
        "failed": failed,
        "not_found": not_found,
        "unchanged": unchanged,
        "all_failed": bool(plan) and len(failed) == len(plan),
    }


def apply(db: Session, p: AdminPrincipal, settings: Settings, version: int, token: str, price_ids: list[str]) -> dict:
    payload = _unsign(settings, token)
    if not price_ids or len(set(price_ids)) != len(price_ids):
        raise _invalid("price_ids")
    rows = payload.get("rows") or {}
    for pid in price_ids:
        if pid not in rows:
            raise _invalid("price_ids")
        if rows[pid].get("odd"):
            raise AppError("admin.price_odd")
    s = _lock(db, version)
    if payload.get("v") != s.version:
        raise AppError("admin.conflict")
    today = _today()
    periods = _periods(db, price_ids)
    labels = []  # (编号, 服务商 / 模型)
    for pid in price_ids:
        pr, prov = _price(db, pid)
        r = rows[pid]
        ps = periods.get(pid) or []
        vals = _clean_values(pr.purpose, r.get("usd_in"), r.get("usd_out"), r.get("usd_minute"))
        if r.get("next"):
            n = r["next"]
            _set_scheduled(db, ps, pid, date.fromisoformat(n["start"]), _clean_values(pr.purpose, n.get("usd_in"), n.get("usd_out"), n.get("usd_minute")), "official")
        cur = _current(ps, today)
        if any(_differs(getattr(cur, k), vals[k]) for k in vals):
            _set_from_today(db, ps, pid, vals, "official", today)
        labels.append((pid, _label(prov, pr)))
    _bump(s)
    db.flush()
    for pid, label in labels:
        audit(db, p.admin, "price_fetch", "price", pid, label)
    return admin_view(db)
