"""ISS-181 S0 压测工具的统计（PLAN-025-v3-S0 D4）：只做计算，不读文件、不连服务（单元测试：services/backend/tests/test_iss181_loadtool.py）。

时间都是秒（time.time()）。“容器时间”= 压测容器里记的（模拟模型的调用记录、数据库时间），“本机时间”= 压测工具记的；
两者之差由 clock_offset 测出（容器 − 本机），换算时扣除。
"""

from __future__ import annotations

import re
from collections import defaultdict

_USER = re.compile(r"^load-u(\d+)(?:-asr)?$")
_TAG = re.compile(r", call (\d+)\b")
_CUE = re.compile(r"^a(\d+)\.(\d+)$")
TOLERANCE_S = 0.5  # 调用开始比“可以开始”还早这么多以上：算对不上（时钟与记录精度约 0.1 秒）


def percentile(values, p: float) -> float | None:
    """线性插值的百分位（与 numpy 默认相同）；没有数据为 None"""
    v = sorted(values)
    if not v:
        return None
    k = (len(v) - 1) * p / 100
    lo = int(k)
    hi = min(lo + 1, len(v) - 1)
    return v[lo] + (v[hi] - v[lo]) * (k - lo)


def summarize(values) -> dict:
    v = list(values)
    return {"n": len(v), "p50": percentile(v, 50), "p95": percentile(v, 95), "p99": percentile(v, 99), "max": max(v) if v else None}


def user_of(model: str) -> int | None:
    """压测用户的模型名带编号：load-u0007（翻译）/ load-u0007-asr（识别）"""
    m = _USER.match(model or "")
    return int(m.group(1)) if m else None


def clock_offset(probes) -> float:
    """probes：（本机发出，容器读到的时间，本机收到）。用往返最短的一次：容器时间 − 本机中点"""
    if not probes:
        raise ValueError("no clock probes")
    a, c, b = min(probes, key=lambda x: x[2] - x[0])
    return c - (a + b) / 2


def _retry_ready(prev: dict, retry_after_s: float) -> float:
    return prev["end"] + (retry_after_s if prev["outcome"] == "rate_limited" else 0.0)


def caption_waits(calls, uploads: dict, retry_after_s: float, tol: float = TOLERANCE_S) -> tuple[list[float], int]:
    """有字幕视频（现在的代码一个任务一次只做一批）：第一批从字幕上传完成（uploads[用户]，已换成容器时间）算起，
    之后每批从同一用户上一批结束算起（上一批被限流时再加服务商要求等的时间）。测试连接（probe）与识别不算。"""
    by_user: dict[int, list[dict]] = defaultdict(list)
    for c in calls:
        if c["kind"] in ("translate", "punct"):
            by_user[user_of(c["model"])].append(c)
    waits, unmatched = [], 0
    for user, cs in by_user.items():
        if user not in uploads:
            unmatched += len(cs)
            continue
        prev = None
        for c in sorted(cs, key=lambda x: x["start"]):
            ready = uploads[user] if prev is None else _retry_ready(prev, retry_after_s)
            if c["start"] < ready - tol:
                unmatched += 1
            else:
                waits.append(max(0.0, c["start"] - ready))
            prev = c
    return waits, unmatched


def _free_slot(ready: float, others: list[tuple[float, float]], cap: int) -> float:
    """从 ready 起，这个用户同类调用在进行的少于 cap 个的最早时刻（等用户自己模型上限的时间不算排队）"""
    t = ready
    while True:
        active = [e for s, e in others if s <= t < e]
        if len(active) < cap:
            return t
        t = min(active)


def audio_waits(calls, items, segments: dict, cues: dict, caps: dict, retry_after_s: float, tol: float = TOLERANCE_S, strict: bool = False, grow: int | None = None, busy: dict | None = None) -> tuple[dict, int]:
    """没字幕视频：每次调用对到数据库里的工作项，从工作项可以开始的时间（建立时间 / not_before，items[].ready，容器时间）算起。
    识别：回答里每句带“, call n”，存成字幕行 a{段号}.{帧号} → 帧号所在的识别段 → 该段的识别工作项。
    翻译：请求里的句子带着来自哪几次识别（calls）→ 句子都来自这几次识别的翻译工作项；同一工作项的第二次请求（不合格句重请求）
    从上一次结束算起。同一用户刚被限流：从限流结束 + 要求等的时间起算；这个用户同类调用已有上限那么多个在进行：从有空位起算。
    只统计有结果的调用（限流、超时那次本身不算，也不算对不上）。
    strict（ISS-181 S1 复量发现原算法的偏差）：同一用户几件同类工作同时等时，原算法从“第一个空位”起算，空位被这个用户自己更早的
    另一件占去后仍算排队；strict 只算从可以开始到开始之间“这个用户同类调用少于上限”的时间（free_time），与定义“不算等用户自己模型上限”一致。
    grow（与 strict 一起用）：被限流后上限减半、连续成功 grow 次加回 1（cap_timeline，同 engine.budget_result）。
    busy（与 strict 一起用）：结束时还在进行、没有记录的调用（inflight_at_end）也占位。"""
    tags: dict[tuple[int, int], list[str]] = defaultdict(list)  # （用户，识别调用）→ 字幕行
    cue_tags: dict[tuple[int, str], set[int]] = {}
    for (user, cue_id), text in cues.items():
        ns = {int(n) for n in _TAG.findall(text)}
        cue_tags[(user, cue_id)] = ns
        for n in ns:
            tags[(user, n)].append(cue_id)
    item_tags = {it["id"]: set().union(*[cue_tags.get((it["user"], c), set()) for s in it["sentences"] for c in s]) for it in items if it["kind"] == "translate"}
    by_user: dict[int, list[dict]] = defaultdict(list)
    for c in calls:
        if c["kind"] != "probe":
            by_user[user_of(c["model"])].append(c)
    waits: dict[str, list[float]] = {"asr": [], "translate": []}
    unmatched = 0
    for user, cs in by_user.items():
        cs = sorted(cs, key=lambda x: x["start"])
        mine = [it for it in items if it["user"] == user]
        last_end: dict[int, dict] = {}  # 工作项 → 最近一次对上的调用
        for c in cs:
            cat = "asr" if c["kind"] == "asr" else "translate"
            if c["outcome"] != "ok":
                continue
            item = _asr_item(c, user, mine, tags, segments, tol) if cat == "asr" else _translate_item(c, mine, item_tags, tol)
            if item is None:
                unmatched += 1
                continue
            ready = _retry_ready(last_end[item["id"]], retry_after_s) if item["id"] in last_end else item["ready"]
            same = [x for x in cs if x is not c and ("asr" if x["kind"] == "asr" else "translate") == cat and x["start"] < c["start"]]
            limited = [x["end"] + retry_after_s for x in same if x["outcome"] == "rate_limited" and x["end"] + retry_after_s <= c["start"] + tol]
            if limited:
                ready = max(ready, max(limited))
            last_end[item["id"]] = c
            if strict:
                limit = cap_timeline([x for x in cs if ("asr" if x["kind"] == "asr" else "translate") == cat], caps[cat], grow) if grow else caps[cat]
                extra = [(s, e) for s, e in (busy or {}).get((user, cat), []) if s < c["start"]]
                waits[cat].append(free_time(ready, c["start"], [(x["start"], x["end"]) for x in same] + extra, limit))
                continue
            ready = _free_slot(ready, [(x["start"], x["end"]) for x in same], caps[cat])
            waits[cat].append(max(0.0, c["start"] - ready))
    return waits, unmatched


def _asr_item(c: dict, user: int, mine: list[dict], tags: dict, segments: dict, tol: float) -> dict | None:
    for cue_id in tags.get((user, c["call"]), []):
        m = _CUE.match(cue_id)
        if not m:
            continue
        g, f0 = int(m.group(1)), int(m.group(2))
        hits = [it for it in mine if it["kind"] == "asr" and it["segment_id"] in segments and it["ready"] <= c["start"] + tol
                and segments[it["segment_id"]]["epoch"] == g and segments[it["segment_id"]]["start_frame"] <= f0 < segments[it["segment_id"]]["end_frame"]]
        if hits:
            return max(hits, key=lambda it: it["ready"])
    return None


def _translate_item(c: dict, mine: list[dict], item_tags: dict, tol: float) -> dict | None:
    want = set(c.get("calls") or [])
    if not want:
        return None
    hits = [it for it in mine if it["kind"] == "translate" and it["ready"] <= c["start"] + tol and want <= item_tags.get(it["id"], set())]
    if not hits:
        return None
    exact = [it for it in hits if item_tags[it["id"]] == want]
    return min(exact or hits, key=lambda it: it["ready"])


def push_delays(receipts, events: dict, offset: float) -> tuple[list[float], int]:
    """事件写入数据库（容器时间）→ 压测工具收到（本机时间）；对不上的事件计数"""
    out, missing = [], 0
    for r in receipts:
        t = events.get((r["job"], r["seq"]))
        if t is None:
            missing += 1
        else:
            out.append(r["recv"] - (t - offset))
    return out, missing


def late_cues(receipts) -> dict:
    """没字幕视频：字幕收到时，模拟的播放位置是否已经过了这句的开始"""
    late = [(r["position_ms"] - r["start_ms"]) / 1000 for r in receipts if r["position_ms"] > r["start_ms"]]
    return {"n": len(receipts), "late": len(late), "late_s": late}


def error_ratio(requests, now: float, window_s: float) -> float | None:
    win = [r for r in requests if now - window_s < r["t"] <= now]
    return sum(1 for r in win if not r["ok"]) / len(win) if win else None


def guard(sample: dict, cfg: dict) -> str | None:
    """保护规则（D3）：临时声音用到上限的 audio_stop_ratio → overload_audio；本机可用磁盘不足 → disk；
    最近一段时间出错过半（请求够多时才判）→ overload_errors。None = 继续"""
    if sample["audio_limit"] and sample["audio_used"] >= cfg["audio_stop_ratio"] * sample["audio_limit"]:
        return "overload_audio"
    if sample["disk_free"] < cfg["disk_min_bytes"]:
        return "disk"
    if sample["errors"] is not None and sample["requests"] >= cfg["error_min_requests"] and sample["errors"] > cfg["error_ratio"]:
        return "overload_errors"
    return None


def usable_run(meta: dict) -> bool:
    """跑完（含因超载 / 磁盘按规则停止）的才统计；中途崩溃、休眠等不完整的不进报告数字"""
    return meta.get("complete") is True


def cpu_percent(prev_ticks: float, cur_ticks: float, dt: float, hz: float) -> float | None:
    """两次采样之间用了多少 CPU（100% = 一个核）"""
    if dt <= 0:
        return None
    return (cur_ticks - prev_ticks) / hz / dt * 100


def first_guard_trip(requests, cfg: dict, window_s: float, step_s: float) -> float | None:
    """事后检查（S0.5 前两级以上测量时保护规则按发出时间算、没生效，见 progress）：按请求结束时间，
    “最近 window_s 秒出错过半且请求够多”第一次成立的时刻；从没成立为 None"""
    done = sorted((r["t"] + r["dur"], r["status"] != 0 and r["status"] < 500) for r in requests)
    if not done:
        return None
    t, end = done[0][0], done[-1][0]
    while t <= end + step_s:
        win = [ok for x, ok in done if t - window_s < x <= t]
        if len(win) >= cfg["error_min_requests"] and sum(1 for ok in win if not ok) / len(win) > cfg["error_ratio"]:
            return t
        t += step_s
    return None


# ---- 独立审查后补充的口径（2026-11-06）----

SAMPLE_RATE = 16000  # 插件录音的采样率（帧 / 秒）


def pending_waits(items, end: float, statuses=("queued",)) -> list[float]:
    """结束时还在排队的工作项：至少已等了（结束时间 − 可以开始的时间）。是下限，不是实际等待。
    已领走的（leased）调用已经开始，不算（复核低-E）"""
    return [end - it["ready"] for it in items if it.get("status") in statuses and it["ready"] <= end]


def caption_pending(uploads: dict, calls, end: float, retry_after_s: float) -> list[float]:
    """有字幕任务没翻完、结束时也没有调用在进行：从最后一批结束（限流再加要求等的时间；还没有调用的从字幕上传完成）
    到结束，至少已等这么久。uploads 只传没翻完的用户（容器时间）"""
    by_user: dict[int, list[dict]] = defaultdict(list)
    for c in calls:
        if c["kind"] in ("translate", "punct"):
            by_user[user_of(c["model"])].append(c)
    out = []
    for user, up in uploads.items():
        cs = sorted(by_user.get(user, []), key=lambda x: x["start"])
        if cs and cs[-1]["end"] > end:
            continue
        ready = _retry_ready(cs[-1], retry_after_s) if cs else up
        if ready <= end:
            out.append(end - ready)
    return out


def at_limit_ratio(calls, slots: int, step: float = 1.0) -> float | None:
    """传入的调用（只传占执行槽的）同时有 slots 个以上的时间占比"""
    if not calls:
        return None
    t, t1 = min(c["start"] for c in calls), max(c["end"] for c in calls)
    full = n = 0
    while t < t1:
        full += sum(1 for c in calls if c["start"] <= t < c["end"]) >= slots
        n += 1
        t += step
    return full / n if n else None


def cut_latency(items, segments: dict, uploads: dict, offset: float) -> tuple[list[float], int]:
    """没字幕视频：声音上传完成（覆盖这一识别段最后一帧的那包，本机时间 + 时钟差）→ 这一段的识别工作项建立（容器时间）。
    uploads[用户] = 成功上传的各包完成时间（按顺序，第 k 包 = 第 k 秒）"""
    out, unmatched = [], 0
    for it in items:
        if it["kind"] != "asr" or it["segment_id"] not in segments:
            continue
        k = (segments[it["segment_id"]]["end_frame"] - 1) // SAMPLE_RATE
        up = uploads.get(it["user"], [])
        if k >= len(up):
            unmatched += 1
            continue
        out.append(it["created"] - (up[k] + offset))
    return out, unmatched


def uncut_seconds(uploads: dict, segments: dict, items) -> dict:
    """结束时每个没字幕用户已上传、但还没有切成识别段（没有识别工作项）的秒数"""
    cut: dict[int, int] = {}
    for it in items:
        if it["kind"] == "asr" and it["segment_id"] in segments:
            cut[it["user"]] = max(cut.get(it["user"], 0), segments[it["segment_id"]]["end_frame"])
    return {u: max(0.0, len(up) - cut.get(u, 0) / SAMPLE_RATE) for u, up in uploads.items()}


def integrate_extra(rows, t0: float, t1: float, idle: dict, group: str, interval_s: float = 1.0) -> float:
    """t0–t1 之间这一组比空闲底数多用的 CPU（毫秒）：每个采样是它与上一个采样之间的平均（第一个按采样间隔 interval_s）"""
    rows = sorted(rows, key=lambda r: r["t"])
    total = 0.0
    for i, r in enumerate(rows):
        if t0 < r["t"] <= t1:
            dt = r["t"] - rows[i - 1]["t"] if i else interval_s
            total += (r["cpu"][group] - idle[group]) / 100 * dt * 1000
    return total


# ---------------- ISS-181 S1（PLAN-025-v4-S1 D5）：处理程序方式 ----------------

_MODE = re.compile(r" started.*?, (?:executor max_inflight=(\d+)|slots=(\d+))")


def worker_mode(log: str) -> tuple[str, int] | None:
    """处理程序日志里启动那一行：（async 执行器，在途上限）/（threads 执行槽，槽数）；找不到 None"""
    m = _MODE.search(log)
    if m is None:
        return None
    return ("async", int(m.group(1))) if m.group(1) else ("threads", int(m.group(2)))


def peak_concurrency(calls) -> int:
    """同时在途的模型调用最多几个（结束与开始同一刻不算重叠）"""
    edges = sorted([(c["start"], 1) for c in calls] + [(c["end"], -1) for c in calls], key=lambda e: (e[0], e[1]))
    cur = peak = 0
    for _t, d in edges:
        cur += d
        peak = max(peak, cur)
    return peak


def call_seconds(calls, kind: str) -> list[float]:
    """这一类成功调用各用了多少秒（模型本身的快慢）"""
    return [c["end"] - c["start"] for c in calls if c["kind"] == kind and c["outcome"] == "ok"]


def cap_timeline(calls, cap0: int, grow: int) -> list[tuple[float, int]]:
    """这个用户这一类调用的同时数量上限随时间的变化（同 engine.budget_result）：被限流时减半（至少 1），连续成功 grow 次加回 1（不超过 cap0）。
    按调用结束时间生效；返回 [(从这一刻起, 上限)]，第一项从负无穷起"""
    cap, streak, out = cap0, 0, [(float("-inf"), cap0)]
    for c in sorted(calls, key=lambda x: x["end"]):
        if c["outcome"] == "rate_limited":
            cap, streak = max(1, cap // 2), 0
            out.append((c["end"], cap))
        elif c["outcome"] == "ok":
            streak += 1
            if streak >= grow and cap < cap0:
                cap, streak = cap + 1, 0
                out.append((c["end"], cap))
    return out


def _cap_at(cap, t: float) -> int:
    if isinstance(cap, int):
        return cap
    return [c for since, c in cap if since <= t][-1]


def free_time(ready: float, until: float, others: list[tuple[float, float]], cap) -> float:
    """[ready, until) 里这个用户同类调用在进行的少于上限的总时长：这段时间系统本可以开始这件工作却没开始（排队）。
    cap：固定上限，或 cap_timeline 给出的随时间变化的上限"""
    if until <= ready:
        return 0.0
    changes = [] if isinstance(cap, int) else [t for t, _c in cap if ready < t < until]
    pts = sorted({ready, until, *changes, *[t for s, e in others for t in (s, e) if ready < t < until]})
    total = 0.0
    for a, b in zip(pts, pts[1:]):
        m = (a + b) / 2
        if sum(1 for s, e in others if s <= m < e) < _cap_at(cap, m):
            total += b - a
    return total


def inflight_at_end(items, lease_s: dict) -> dict:
    """导出数据库时仍“已领走”的工作项：调用还在进行（模拟模型做完才记，所以没有记录）。按租约到期时间 − 租约长度估开始时间，
    返回 {(用户, 类): [(开始, 无穷)]}"""
    out: dict[tuple[int, str], list[tuple[float, float]]] = defaultdict(list)
    for it in items:
        if it.get("status") == "leased" and it.get("lease_expires") is not None:
            out[(it["user"], it["kind"])].append((it["lease_expires"] - lease_s[it["kind"]], float("inf")))
    return dict(out)


def pending_free(items, calls, end: float, caps: dict, statuses=("queued",), grow: int | None = None, busy: dict | None = None) -> list[float]:
    """结束时还在排队的工作项（strict 口径，同 pending_waits 的下限含义）：从可以开始到结束之间，这个用户同类调用少于上限的时间"""
    by: dict[tuple[int, str], list[dict]] = defaultdict(list)
    for c in calls:
        if c["kind"] != "probe":
            by[(user_of(c["model"]), "asr" if c["kind"] == "asr" else "translate")].append(c)
    out = []
    for it in items:
        if it.get("status") not in statuses or it["ready"] > end:
            continue
        mine = by.get((it["user"], it["kind"]), [])
        limit = cap_timeline(mine, caps[it["kind"]], grow) if grow else caps[it["kind"]]
        out.append(free_time(it["ready"], end, [(c["start"], c["end"]) for c in mine] + (busy or {}).get((it["user"], it["kind"]), []), limit))
    return out
