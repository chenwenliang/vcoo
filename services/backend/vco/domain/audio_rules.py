"""说明书：docs/reference/modules.md 1.4（改这里时同步更新）。纯规则；数据库读写与模型调用在 worker/audio.py、worker/engine.py。"""

from __future__ import annotations

from collections.abc import Iterable, Sequence
from typing import Protocol, TypeVar

from vco.domain import translation as T
from vco.domain.coverage import merge_ranges

SAMPLE_RATE = 16_000  # 插件上传的声音：16 kHz 单声道 16 位
LATENCY_MS = 80  # 采集链路固定延迟（M0 实测约 0.08 秒）；提前拿到的声音（S2b 来源 a / b）时间点带 l = 0，不扣
AHEAD = ("a", "b")  # 提前拿到的声音（S2b）
AHEAD_BEHIND_MS = 60_000  # 往前跳过没看的部分不花钱
JUMP_BACK_MS = 2_000  # ISS-060
SLIVER_MS = 1_000  # F09.3
MIN_CUE_MS = 200
EXTEND_MS = 500
DUP_SHARE = 0.7  # 按句子判断，不按段的时间范围（ISS-046）
WHOLE_EDGE_MS = 3_000  # 2026-10-17 用户决定
WHOLE_GAP_MS = 3_000  # 切段与换算误差；2026-10-17 用户决定
DURATION_SLACK_MS = 2_000  # 如片头广告时取到的是广告长度

Ranges = list[tuple[int, int]]


class Span(Protocol):
    cue_id: str
    start_ms: int
    end_ms: int


S = TypeVar("S", bound=Span)


# ---------------- 时间 ----------------


def media_ms(anchors: list[dict], frame: int) -> int:
    best = None
    for a in anchors:
        if a["f"] <= frame and (best is None or a["f"] >= best["f"]):
            best = a
    if best is None:
        best = min(anchors, key=lambda a: a["f"])
    return max(0, round(best["m"] + (frame - best["f"]) * 1000 / SAMPLE_RATE * best["r"] - best.get("l", LATENCY_MS)))


def frame_at(anchors: list[dict], ms: int, lo: int, hi: int) -> int:
    while lo < hi:
        mid = (lo + hi) // 2
        if media_ms(anchors, mid) >= ms:
            hi = mid
        else:
            lo = mid + 1
    return lo


# S3 实测：同一帧在不同段里按各自的时间点换算，可差 1 毫秒；缝不算连着的话，回退重看时跨过这条缝的段会再识别一次
SEAM_MS = 50


def covered(ranges: Ranges, s: int, e: int) -> bool:
    return any(a <= s and e <= b for a, b in ranges)


def overlap_ms(ranges: Ranges, s: int, e: int) -> int:
    return sum(max(0, min(b, e) - max(a, s)) for a, b in ranges)


def jumped_over(earliest_ms: int, end_ms: int, pos_ms: int | None) -> bool:
    return pos_ms is not None and earliest_ms < pos_ms - AHEAD_BEHIND_MS and end_ms <= pos_ms - JUMP_BACK_MS


def defer(*, ahead: bool, start_ms: int | None, pos_ms: int | None, lead_limit_ms: int | None, newest: bool) -> bool:
    if ahead:
        return pos_ms is not None and lead_limit_ms is not None and start_ms is not None and not (pos_ms - AHEAD_BEHIND_MS <= start_ms <= lead_limit_ms)
    return lead_limit_ms is not None and newest and start_ms is not None and start_ms > lead_limit_ms


def covered_head(done: Ranges, anchors: list[dict], start: int, end: int) -> int | None:
    m = media_ms(anchors, start)
    hit = next(((a, b) for a, b in done if a <= m < b), None)
    return None if hit is None else frame_at(anchors, hit[1], start + 1, end)


def trim_tail(done: Ranges, anchors: list[dict], start: int, end: int) -> tuple[int, int, bool] | None:
    """截剩不到 1 秒（多为句间停顿）不单独送识别：避免识别服务凭空编出文字。"""
    s_ms, e_ms = media_ms(anchors, start), media_ms(anchors, end)
    nxt = min((a for a, _b in done if s_ms < a < e_ms), default=None)
    if nxt is None:
        return None
    new_end = max(start + 1, frame_at(anchors, nxt, start + 1, end))
    new_ms = media_ms(anchors, new_end)
    return new_end, new_ms, new_ms - s_ms < SLIVER_MS


def segment_status(*, sliver: bool, silent: bool, start_ms: int | None, end_ms: int | None, done: Ranges) -> str:
    if sliver:
        return "covered"
    if silent:
        return "silent"
    if start_ms is not None and end_ms is not None and covered(done, start_ms, end_ms):
        return "covered"
    return "pending"


# ---------------- 翻译 ----------------


def is_settled(*, ended: bool, older_epoch: bool, pending_audio: int, unsegmented: int, quiet: bool) -> bool:
    return ended or older_epoch or (pending_audio == 0 and unsegmented == 0 and quiet)


def ready_groups(groups: list[T.Sentence], settled: bool) -> list[T.Sentence]:
    return [s for i, s in enumerate(groups) if i < len(groups) - 1 or settled or T._TERMINAL.search(s.cues[-1].text)]


# ---------------- 保存识别结果 ----------------


def cue_span(anchors: list[dict], start_frame: int, start_s: float, end_s: float) -> tuple[int, int, int]:
    f0 = start_frame + round(start_s * SAMPLE_RATE)
    f1 = start_frame + round(end_s * SAMPLE_RATE)
    m0, m1 = media_ms(anchors, f0), media_ms(anchors, f1)
    if m1 - m0 < MIN_CUE_MS:
        m1 = m0 + MIN_CUE_MS
    return f0, m0, m1


def place_cue(m0: int, m1: int, olds: Sequence[S], edited: set[str]) -> tuple[bool, list[S]]:
    """用户改过、补写的行永远不删（F10.8）；更完整的替换旧片段（ISS-046）。"""
    hit = [o for o in olds if o.start_ms < m1 and o.end_ms > m0]
    if not hit:
        return True, []
    if any(o.cue_id in edited for o in hit):
        return False, []
    lo, hi = min(o.start_ms for o in hit), max(o.end_ms for o in hit)
    if m0 < lo - EXTEND_MS or m1 > hi + EXTEND_MS:
        return True, [o for o in hit if overlap_ms([(m0, m1)], o.start_ms, o.end_ms) >= DUP_SHARE * (o.end_ms - o.start_ms)]
    if overlap_ms(merge_ranges([(o.start_ms, o.end_ms) for o in hit]), m0, m1) >= DUP_SHARE * (m1 - m0):
        return False, []
    return True, []


def vote_language(tally: dict | None, language: str, spans_s: Iterable[tuple[float, float]]) -> tuple[dict | None, str]:
    """按说话时长累计：只记最后一段时偶尔会是误认的语言（ISS-065）。"""
    spoken = sum(max(0, round((e - s) * 1000)) for s, e in spans_s)
    out = dict(tally or {})
    if spoken > 0:
        key = language.strip().lower()
        out[key] = int(out.get(key, 0)) + spoken
    return (out if spoken > 0 else None), (max(out, key=out.get) if out else language)


# ---------------- 完成 ----------------


def whole_covered(ranges: Ranges, duration_ms: int | None, seen_max_ms: int | None) -> bool:
    if not duration_ms:
        return False
    if seen_max_ms is not None and seen_max_ms > duration_ms + DURATION_SLACK_MS:
        return False
    merged = merge_ranges(ranges)
    if not merged or merged[0][0] > WHOLE_EDGE_MS or merged[-1][1] < duration_ms - WHOLE_EDGE_MS:
        return False
    return all(b[0] - a[1] <= WHOLE_GAP_MS for a, b in zip(merged, merged[1:]))
