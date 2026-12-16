"""说明书：docs/reference/api-admin-ops.md 7.10（改这里时同步更新）。日期一律是统计时区的日期。"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date, timedelta
from typing import Any

PEOPLE = "people"
TIMES = "times"


# ---------------- 日期 ----------------


def days_between(a: date, b: date) -> list[date]:
    return [a + timedelta(days=i) for i in range((b - a).days + 1)]


def last_days(end: date, n: int) -> list[date]:
    return days_between(end - timedelta(days=n - 1), end)


@dataclass
class Bucket:
    label: date
    days: list[date] = field(default_factory=list)
    incomplete: bool = False


def buckets(a: date, b: date, gran: str) -> list[Bucket]:
    out: list[Bucket] = []
    for d in days_between(a, b):
        if gran == "day":
            out.append(Bucket(d, [d]))
            continue
        key = (d - timedelta(days=d.weekday())) if gran == "week" else d.replace(day=1)
        if out and out[-1].days and _key(out[-1].days[0], gran) == key:
            out[-1].days.append(d)
        else:
            out.append(Bucket(d, [d]))
    for x in out:
        if gran == "week":
            x.incomplete = len(x.days) < 7
        elif gran == "month":
            nxt = (x.days[0].replace(day=28) + timedelta(days=4)).replace(day=1)
            x.incomplete = len(x.days) < (nxt - x.days[0].replace(day=1)).days
    return out


def _key(d: date, gran: str) -> date:
    return (d - timedelta(days=d.weekday())) if gran == "week" else d.replace(day=1)


# ---------------- 计算 ----------------


def pct(a: float, b: float) -> float | None:
    return (a / b) * 100 if b else None


def median(vals: list[float]) -> float | None:
    if not vals:
        return None
    s = sorted(vals)
    m = len(s) // 2
    return s[m] if len(s) % 2 else (s[m - 1] + s[m]) / 2


def p90(vals: list[float]) -> float | None:
    """与原型相同的取法。"""
    if not vals:
        return None
    s = sorted(vals)
    return s[min(len(s) - 1, int(len(s) * 0.9))]


def delta(cur: float | None, prev: float | None) -> dict | None:
    if cur is None or prev is None:
        return None
    if prev == 0:
        return {"dir": "flat", "pct": 0.0} if cur == 0 else None
    p = (cur - prev) / prev * 100
    if abs(p) < 0.5:
        return {"dir": "flat", "pct": 0.0}
    return {"dir": "up" if p > 0 else "down", "pct": abs(p)}


# ---------------- 5 种显示 ----------------


def note_rec(start: date) -> dict:
    return {"k": "rec", "d": start.isoformat()}


def note_wait_date(n: int, d: date) -> dict:
    return {"k": "wait_date", "n": n, "d": d.isoformat()}


def note_wait_range(n: int) -> dict:
    return {"k": "wait_range", "n": n}


def note_small(n: int, unit: str) -> dict:
    return {"k": "small", "n": n, "u": unit}


def note_na(reason: str) -> dict:
    return {"k": "na", "r": reason}


def cell(st: str, v: float | None = None, notes: list[dict] | None = None, dlt: dict | None = None, **extra: Any) -> dict:
    return {"st": st, "v": v, "delta": dlt, "notes": [n for n in (notes or []) if n], **extra}


# ---------------- 失败原因（Q9） ----------------

JOB_REASONS = ("rate_limited", "bad_key", "no_balance", "timeout", "network", "platform_changed", "config", "all_failed", "other")
CALL_REASONS = ("rate_limited", "bad_key", "no_balance", "timeout", "network", "other", "unrecorded")
_BY_CODE = {
    "model.rate_limited": "rate_limited",
    "model.auth_failed": "bad_key",
    "model.quota_exceeded": "no_balance",
    "model.timeout": "timeout",
    "model.network_error": "network",
    "source.invalid": "platform_changed",
    "source.track_missing": "platform_changed",
    "capture.no_audio": "config",
    "translation.all_failed": "all_failed",
}


def job_reason(code: str | None) -> str:
    if not code:
        return "other"
    if code.startswith("configuration."):
        return "config"
    return _BY_CODE.get(code, "other")


def call_reason(code: str | None) -> str:
    r = _BY_CODE.get(code or "")
    return r if r in CALL_REASONS else "other"


def bin_counts(vals: list[float], edges: tuple[float, ...]) -> list[int]:
    out = [0] * (len(edges) + 1)
    for v in vals:
        i = 0
        while i < len(edges) and v >= edges[i]:
            i += 1
        out[i] += 1
    return out
