"""说明书：docs/reference/modules.md 1.11（改这里时同步更新）。价格表只在数据库里（app/prices.py 读出后交给 build）；内容不对时报错，不会按 0 元算。"""

from __future__ import annotations

import math
from dataclasses import dataclass
from datetime import date, datetime, timezone
from urllib.parse import urlsplit

PURPOSES = ("translate", "asr")  # 与用量记录的 operation 一致
MS_PER_MINUTE = 60_000
ODD_RATIO = 10  # PLAN-010-v1 第四节


@dataclass(frozen=True)
class Price:
    start: date | None  # 这一段从哪天起（含）；None 为最早一段
    usd_in: float | None = None  # 翻译：输入每百万 token
    usd_out: float | None = None  # 翻译：输出每百万 token
    usd_minute: float | None = None  # 识别：每分钟
    min_seconds: float = 0  # 识别：每次请求最少按几秒算


@dataclass(frozen=True)
class Entry:
    provider: str
    source: str
    periods: tuple[Price, ...]  # 按 start 排好


@dataclass(frozen=True)
class Table:
    updated: str
    rates_date: str
    rates: dict[str, float]  # 1 美元 = 多少（各货币）
    currencies: dict[str, dict]  # 界面语言 → {code, decimals}
    self_hosted: frozenset[str]
    entries: dict[tuple[str, str, str], Entry]  # (用途, 地址域名, 模型名小写) → 价格


def _num(x, where: str) -> float:
    if isinstance(x, bool) or not isinstance(x, (int, float)) or not math.isfinite(x) or x < 0:
        raise ValueError(f"价格表：{where} 必须是不小于 0 的数字")
    return float(x)


@dataclass(frozen=True)
class PeriodRow:

    start: date | None
    usd_in: float | None
    usd_out: float | None
    usd_minute: float | None
    min_seconds: float


@dataclass(frozen=True)
class EntryRow:

    provider: str
    hosts: tuple[str, ...]
    source: str
    purpose: str
    model: str
    periods: tuple[PeriodRow, ...]


def _period(p: PeriodRow, purpose: str, where: str) -> Price:
    if purpose == "translate":
        return Price(p.start, usd_in=_num(p.usd_in, f"{where}.usd_in"), usd_out=_num(p.usd_out, f"{where}.usd_out"))
    return Price(p.start, usd_minute=_num(p.usd_minute, f"{where}.usd_minute"), min_seconds=_num(p.min_seconds, f"{where}.min_seconds"))


def build(updated: str, rates_date: str, usd_to: dict, currencies: dict, self_hosted, rows: list[EntryRow]) -> Table:
    try:
        rates = {k: _num(v, f"usd_to.{k}") for k, v in usd_to.items()}
        if rates.get("USD") != 1 or any(v <= 0 for v in rates.values()):
            raise ValueError("价格表：汇率要有 USD = 1，其余大于 0")
        cur = {}
        for lang, c in currencies.items():
            if c["code"] not in rates or not isinstance(c["decimals"], int) or c["decimals"] < 0:
                raise ValueError(f"价格表：currencies.{lang} 的货币没有汇率或小数位不对")
            cur[lang] = {"code": c["code"], "decimals": c["decimals"]}
        entries: dict[tuple[str, str, str], Entry] = {}
        for r in rows:
            if r.purpose not in PURPOSES:
                raise ValueError(f"价格表：{r.provider}.{r.model} 用途不对")
            where = f"{r.provider}.{r.purpose}.{r.model}"
            ps = tuple(sorted((_period(p, r.purpose, where) for p in r.periods), key=lambda x: x.start or date.min))
            if not ps or ps[0].start is not None or len({p.start for p in ps}) != len(ps):
                raise ValueError(f"价格表：{where} 要有一段没有起始日期的价格，且各段日期不重复")
            for host in r.hosts:
                key = (r.purpose, host.lower(), r.model.strip().lower())
                if key in entries:
                    raise ValueError(f"价格表：{where} 在 {host} 重复")
                entries[key] = Entry(r.provider, r.source, ps)
        return Table(updated=updated, rates_date=rates_date, rates=rates, currencies=cur, self_hosted=frozenset(self_hosted), entries=entries)
    except (KeyError, TypeError, AttributeError) as e:
        raise ValueError(f"价格表格式不对：{e!r}") from None


def endpoint_host(endpoint: str | None) -> str | None:
    if not endpoint:
        return None
    try:
        return (urlsplit(endpoint).hostname or "").lower() or None
    except ValueError:
        return None


def price_at(t: Table, purpose: str, host: str | None, model: str | None, at: datetime) -> Price | None:
    if not host or not model:
        return None
    e = t.entries.get((purpose, host.lower(), model.strip().lower()))
    if e is None:
        return None
    day = (at.astimezone(timezone.utc) if at.tzinfo else at).date()
    cur = e.periods[0]
    for p in e.periods[1:]:
        if p.start is not None and p.start <= day:
            cur = p
    return cur


def source_of(t: Table, purpose: str, host: str | None, model: str | None) -> Entry | None:
    return t.entries.get((purpose, (host or "").lower(), (model or "").strip().lower())) if host and model else None


def cost_usd(p: Price, tokens_in: int | None, tokens_out: int | None, audio_ms: int | None) -> float:
    if p.usd_minute is not None:
        ms = max(audio_ms or 0, int(p.min_seconds * 1000)) if audio_ms else 0
        return ms / MS_PER_MINUTE * p.usd_minute
    return ((tokens_in or 0) * (p.usd_in or 0) + (tokens_out or 0) * (p.usd_out or 0)) / 1_000_000


# ---------------- 后台改价格的规则（F18.5） ----------------

PRICE_MAX = 100_000.0  # 防止多打几个 0（现有最贵的每百万 token 几十美元）


def price_ok(x) -> bool:
    return not isinstance(x, bool) and isinstance(x, (int, float)) and math.isfinite(x) and 0 <= x <= PRICE_MAX


MIN_SECONDS_MAX = 3600.0  # 防止填错（现有最大是 Groq 的 10 秒）


def min_seconds_ok(x) -> bool:
    return not isinstance(x, bool) and isinstance(x, (int, float)) and math.isfinite(x) and 0 <= x <= MIN_SECONDS_MAX


def is_odd(now: float | None, official: float) -> bool:
    if official <= 0:
        return True
    if now is None:
        return False
    if now <= 0:
        return True
    return official / now > ODD_RATIO or now / official > ODD_RATIO
