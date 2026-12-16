"""说明书：docs/reference/modules.md 1.9；回答字段 docs/reference/api.md 4.4（改这里时同步更新）。

资料库百分比、覆盖条、详情占位、导出缺口、共享门槛、浮窗缺口都只用这里算，免得几处说法不一致；“完整”只认处理程序写下的字幕状态。
"""

from __future__ import annotations

from dataclasses import dataclass

GAP_MIN_MS = 5_000  # 原型 v8 已确认的示例值（F10.2 按真实字幕再定）
SILENT_MIN_MS = 30_000
# 共享门槛：PLAN-005-v4-F11.1 Q1，用户确认
SHARE_MIN_MS = 120_000
SHARE_MIN_RATIO = 0.5


def merge_ranges(ranges: list[tuple[int, int]], gap: int = 0) -> list[tuple[int, int]]:
    out: list[tuple[int, int]] = []
    for s, e in sorted(ranges):
        if out and s <= out[-1][1] + gap:
            out[-1] = (out[-1][0], max(out[-1][1], e))
        else:
            out.append((s, e))
    return out


def _clip(ranges: list[tuple[int, int]], total_ms: int | None) -> list[tuple[int, int]]:
    out = [(max(0, s), e if total_ms is None else min(e, total_ms)) for s, e in ranges]
    return merge_ranges([(s, e) for s, e in out if e > s])


def _bridge(ranges: list[tuple[int, int]], total_ms: int | None) -> list[tuple[int, int]]:
    out: list[tuple[int, int]] = []
    for s, e in ranges:
        if out and s - out[-1][1] < GAP_MIN_MS:
            out[-1] = (out[-1][0], e)
        else:
            out.append((0 if not out and s < GAP_MIN_MS else s, e))
    if out and total_ms is not None and total_ms - out[-1][1] < GAP_MIN_MS:
        out[-1] = (out[-1][0], total_ms)
    return out


@dataclass(frozen=True)
class Coverage:
    complete: bool
    processed_ms: int
    total_ms: int | None
    percent: int | None
    blocks: list[tuple[int, int]]
    gaps: list[tuple[int, int]]
    silences: list[tuple[int, int]]
    untranslated: int
    label: str


def caption_ranges(total_ms: int | None, first_ms: int | None, last_ms: int | None) -> list[tuple[int, int]]:
    if total_ms:
        return [(0, total_ms)]
    return [(int(first_ms), int(last_ms))] if first_ms is not None and last_ms is not None else []


def coverage(
    *,
    complete: bool,
    processed: list[tuple[int, int]],
    silent: list[tuple[int, int]] | None = None,
    total_ms: int | None,
    untranslated: int = 0,
    stopped: bool = False,
    running: bool = False,
    caption_cues: int | None = None,
) -> Coverage:
    """running 时没译文的句子只是还没翻到，不说“没成功”（独立审查中 2，用户选 A）；caption_cues 折算见 PLAN-015-v1-C3 Q1。"""
    total = total_ms if total_ms and total_ms > 0 else None
    done = _clip(processed, total)
    processed_ms = sum(e - s for s, e in done)
    if caption_cues is not None:
        processed_ms = round(processed_ms * max(0, caption_cues - untranslated) / caption_cues) if caption_cues > 0 else 0
    blocks = _bridge(done, total)
    if total is not None:
        edges = [0] + [x for b in blocks for x in b] + [total]
        holes = [(edges[i], edges[i + 1]) for i in range(0, len(edges), 2)]
    else:
        holes = [(blocks[i][1], blocks[i + 1][0]) for i in range(len(blocks) - 1)]
    gaps = [(s, e) for s, e in holes if e - s >= GAP_MIN_MS]
    silences = [(s, e) for s, e in _clip(silent or [], total) if e - s >= SILENT_MIN_MS]
    if complete:
        return Coverage(True, total if total is not None else processed_ms, total, 100 if total else None, [(0, total)] if total else blocks, [], silences, 0, "complete")
    percent = None
    if total is not None:
        percent = min(99, round(processed_ms * 100 / total))  # 不完整就不写 100%
    if not gaps and total is not None and untranslated > 0:
        label = "translating" if running else ("stopped" if stopped else "untranslated")
    elif total is None:
        label = "processed_only"
    else:
        label = "percent"
    return Coverage(False, processed_ms, total, percent, blocks, gaps, silences, max(0, untranslated), label)


def share_block(cov: Coverage, *, has_translation: bool, own: bool = True, simulated: bool = False) -> str | None:
    if not own:
        return "not_owner"
    if simulated:
        return "simulated"
    if not has_translation:
        return "no_content"
    if cov.complete:
        return None
    if cov.processed_ms >= SHARE_MIN_MS or (cov.total_ms is not None and cov.processed_ms >= cov.total_ms * SHARE_MIN_RATIO):
        return None
    return "below_threshold"


def share_rank(cov: Coverage, updated_ms: int, version_id: str) -> tuple:
    """越小越好；最后按编号，保证每次选的一样（PLAN-005-v4-F11.2 Q3）"""
    return (not cov.complete, -cov.processed_ms, -updated_ms, version_id)


def shared_beats_own(shared: Coverage, own: Coverage) -> bool:
    """原型 v8 Q3"""
    if own.complete:
        return False
    return shared.complete or shared.processed_ms > own.processed_ms


def missing(cov: Coverage) -> list[tuple[int, int | None]]:
    if cov.complete:
        return []
    out: list[tuple[int, int | None]] = list(cov.gaps)
    if cov.total_ms is None:
        out.append((cov.blocks[-1][1] if cov.blocks else 0, None))
    return out


@dataclass(frozen=True)
class Line:
    kind: str
    start_ms: int
    end_ms: int
    cue_id: str | None = None
    source_text: str = ""
    target_text: str = ""
    # parts：(行编号, 开始, 结束, 原文, 当前译文)，双语 SRT 按它逐行导出（F10.8）
    parts: tuple = ()
    edited: bool = False
    machine_text: str | None = None


_ORDER = {"gap": 0, "silent": 1, "cue": 2, "failed": 2}


def timeline(cues: list[Line], cov: Coverage) -> list[Line]:
    rows = list(cues) + [Line("gap", s, e) for s, e in cov.gaps] + [Line("silent", s, e) for s, e in cov.silences]
    return sorted(rows, key=lambda r: (r.start_ms, _ORDER[r.kind], r.cue_id or ""))
