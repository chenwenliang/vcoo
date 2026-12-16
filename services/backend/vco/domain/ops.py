"""说明书：docs/reference/modules.md 1.12（改这里时同步更新）。

分档边界只在这里定义，记录和计算都用它：几个进程同一分钟的分档相加再算百分位，结果才准确到一个分档的宽度。
"""

from __future__ import annotations

import bisect
import math
import threading
import time
from dataclasses import dataclass, field

BIN_LO_S = 0.005
BIN_HI_S = 60.0
BIN_RATIO = 1.1
EDGES: tuple[float, ...] = tuple(BIN_LO_S * BIN_RATIO**k for k in range(int(math.log(BIN_HI_S / BIN_LO_S, BIN_RATIO)) + 1)) + (BIN_HI_S,)
NBINS = len(EDGES) + 1

QUEUE = "queue"
API = "api"
PUSH = "push"
INFLIGHT = "inflight"
AUDIO = "audio"
PROC = "proc"
QUEUE_KINDS = ("caption", "asr", "translate")
HIST = (QUEUE, API, PUSH)


def bin_of(seconds: float) -> int:
    if seconds < BIN_LO_S:
        return 0
    return bisect.bisect_right(EDGES, seconds)


def bin_bounds(i: int) -> tuple[float, float]:
    lo = 0.0 if i == 0 else EDGES[i - 1]
    hi = EDGES[i] if i < len(EDGES) else math.inf
    return lo, hi


def merge_bins(*many: dict) -> dict[int, int]:
    out: dict[int, int] = {}
    for bins in many:
        for k, v in (bins or {}).items():
            out[int(k)] = out.get(int(k), 0) + int(v)
    return out


def percentile(bins: dict, p: float, top: float | None = None) -> float | None:
    b = merge_bins(bins)
    n = sum(b.values())
    if n <= 0:
        return None
    rank = p / 100 * n
    seen = 0
    for i in sorted(b):
        c = b[i]
        if c <= 0:
            continue
        if seen + c >= rank:
            lo, hi = bin_bounds(i)
            if math.isinf(hi):
                hi = max(lo, top if top is not None else lo)
            v = lo + (hi - lo) * max(0.0, min(1.0, (rank - seen) / c))
            return min(v, top) if top is not None else v
        seen += c
    lo, hi = bin_bounds(max(b))
    return top if top is not None else lo


def bin_width_at(seconds: float) -> float:
    lo, hi = bin_bounds(bin_of(seconds))
    return (hi if not math.isinf(hi) else lo) - lo


def minute_of(t: float) -> int:
    return int(t // 60) * 60


@dataclass
class Cell:
    n: int = 0
    total: float = 0.0
    max: float | None = None
    last: float | None = None
    cap: int | None = None
    bins: dict[int, int] = field(default_factory=dict)

    def row(self) -> dict:
        return {"n": self.n, "total": self.total, "max": self.max, "last": self.last, "cap": self.cap, "bins": {str(k): v for k, v in self.bins.items()} or None}


class Recorder:

    def __init__(self, clock=time.time):
        self._clock = clock
        self._lock = threading.Lock()
        self._cells: dict[tuple[int, str, str], Cell] = {}

    def _cell(self, metric: str, key: str) -> Cell:
        k = (minute_of(self._clock()), metric, key)
        c = self._cells.get(k)
        if c is None:
            c = self._cells[k] = Cell()
        return c

    def observe(self, metric: str, key: str, seconds: float) -> None:
        s = max(0.0, float(seconds))
        with self._lock:
            c = self._cell(metric, key)
            c.n += 1
            c.total += s
            c.max = s if c.max is None else max(c.max, s)
            i = bin_of(s)
            c.bins[i] = c.bins.get(i, 0) + 1

    def add(self, metric: str, key: str, amount: float) -> None:
        with self._lock:
            c = self._cell(metric, key)
            c.n += 1
            c.total += amount

    def gauge(self, metric: str, key: str, value: float, cap: int | None = None) -> None:
        with self._lock:
            c = self._cell(metric, key)
            c.n += 1
            c.total += value
            c.max = value if c.max is None else max(c.max, value)
            c.last = value
            c.cap = cap

    def take(self, everything: bool = False) -> list[tuple[int, str, str, Cell]]:
        now = minute_of(self._clock())
        with self._lock:
            keys = [k for k in self._cells if everything or k[0] < now]
            return [(k[0], k[1], k[2], self._cells.pop(k)) for k in sorted(keys)]


REC = Recorder()


# ---------------- 告警判断（D3；阈值在设置里） ----------------


LEVELS = ("ok", "warn", "alarm")


def level(value: float | None, warn: float | None, alarm: float | None, at_least: bool = False) -> str:
    if value is None:
        return "ok"
    hit = (lambda th: th is not None and value >= th) if at_least else (lambda th: th is not None and value > th)
    if hit(alarm):
        return "alarm"
    if hit(warn):
        return "warn"
    return "ok"
