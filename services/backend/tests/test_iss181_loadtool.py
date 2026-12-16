"""ISS-181 S0.3（PLAN-025-v3-S0 D3 / D4）：压测工具的统计（tests/load/loadstats.py），用构造的记录测。

排队等待 = 模型调用开始时间 − 这件工作可以开始的时间（不算等服务商限流、不算等用户自己模型上限）；
推送延迟扣除容器与本机的时钟差；保护规则；不完整的结果不统计。
"""

from __future__ import annotations

import importlib
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "tests" / "load"))
# 压测工具是仓库里的本地文件（tests/load/），不是第三方库：按名字加载，依赖检查（test_b2_env）只看 import 语句
L = importlib.import_module("loadstats")


def _call(n, user, kind, start, end, outcome="ok", calls=(), asr=False):
    model = f"load-u{user:04d}" + ("-asr" if asr or kind == "asr" else "")
    return {"call": n, "start": start, "end": end, "kind": kind, "model": model, "outcome": outcome, "calls": list(calls)}


# ---------------- 百分位与汇总 ----------------


def test_percentile():
    v = list(range(1, 101))  # 1..100
    assert L.percentile(v, 50) == pytest.approx(50.5)
    assert L.percentile(v, 95) == pytest.approx(95.05)
    assert L.percentile(v, 100) == 100
    assert L.percentile([3.0], 99) == 3.0
    assert L.percentile([], 50) is None


def test_summarize():
    s = L.summarize([0.1, 0.2, 0.3, 0.4])
    assert s["n"] == 4 and s["max"] == 0.4 and s["p50"] == pytest.approx(0.25)
    assert L.summarize([]) == {"n": 0, "p50": None, "p95": None, "p99": None, "max": None}


def test_user_of():
    assert L.user_of("load-u0007") == 7
    assert L.user_of("load-u0123-asr") == 123
    assert L.user_of("gpt-4o") is None


# ---------------- 时钟差 ----------------


def test_clock_offset_uses_fastest_probe():
    # （本机发出，容器读到，本机收到）：用往返最短的一次，容器时间 − 本机中点
    probes = [(100.0, 103.0, 102.0), (200.0, 202.55, 200.1), (300.0, 304.0, 303.0)]
    assert L.clock_offset(probes) == pytest.approx(2.5)
    with pytest.raises(ValueError):
        L.clock_offset([])


# ---------------- 排队等待：有字幕视频 ----------------


def test_caption_waits_chain():
    """第一批从字幕上传完成算起，之后每批从上一批结束算起；限流后的那一批从上一批结束 + 要求等待的时间算起"""
    uploads = {1: 10.0}
    calls = [
        _call(1, 1, "translate", 10.4, 15.0),
        _call(2, 1, "punct", 15.1, 19.0, outcome="rate_limited"),
        _call(3, 1, "punct", 20.3, 24.0),  # 限流要求等 1 秒：可以开始 = 20.0
        _call(4, 1, "probe", 0.0, 1.0),  # 测试连接不算
    ]
    waits, unmatched = L.caption_waits(calls, uploads, retry_after_s=1.0)
    assert waits == pytest.approx([0.4, 0.1, 0.3])
    assert unmatched == 0


def test_caption_waits_unknown_user():
    waits, unmatched = L.caption_waits([_call(1, 9, "translate", 1.0, 2.0)], {1: 0.0}, retry_after_s=1.0)
    assert waits == [] and unmatched == 1


def test_caption_waits_before_upload_is_unmatched():
    """调用开始比可以开始的时间还早（超过容差）：对不上，不计入"""
    waits, unmatched = L.caption_waits([_call(1, 1, "translate", 5.0, 6.0)], {1: 10.0}, retry_after_s=1.0)
    assert waits == [] and unmatched == 1


# ---------------- 排队等待：没字幕视频 ----------------


def _audio_fixture():
    # 用户 3：一个识别段（段号 1，帧 0–80000），识别调用 5 产生两句；一批翻译包含这两句
    segments = {11: {"epoch": 1, "start_frame": 0, "end_frame": 80000}}
    cues = {(3, "a1.0"): "Simulated speech 1 of 5.0s, call 5.", (3, "a1.32000"): "Simulated speech 2 of 5.0s, call 5."}
    items = [
        {"id": 100, "user": 3, "kind": "asr", "segment_id": 11, "sentences": [], "ready": 50.0},
        {"id": 101, "user": 3, "kind": "translate", "segment_id": None, "sentences": [["a1.0"], ["a1.32000"]], "ready": 58.0},
    ]
    return segments, cues, items


def test_audio_waits_match_by_call_tags():
    segments, cues, items = _audio_fixture()
    calls = [_call(5, 3, "asr", 50.7, 53.0), _call(6, 3, "translate", 58.2, 63.0, calls=[5])]
    waits, unmatched = L.audio_waits(calls, items, segments, cues, caps={"asr": 3, "translate": 2}, retry_after_s=1.0)
    assert waits["asr"] == pytest.approx([0.7]) and waits["translate"] == pytest.approx([0.2])
    assert unmatched == 0


def test_audio_waits_exclude_own_model_cap():
    """这个用户已有上限那么多个识别在进行：只从有空位起算（等用户自己模型上限不算排队）"""
    segments, cues, items = _audio_fixture()
    calls = [
        _call(1, 3, "asr", 49.0, 52.0),
        _call(2, 3, "asr", 49.5, 51.0),
        _call(3, 3, "asr", 49.8, 55.0),
        _call(5, 3, "asr", 51.3, 53.0),  # 50.0 可以开始，但那时已有 3 个在进行；51.0 有空位
    ]
    waits, _ = L.audio_waits(calls, items, segments, cues, caps={"asr": 3, "translate": 2}, retry_after_s=1.0)
    assert waits["asr"] == pytest.approx([0.3])


def test_audio_waits_after_rate_limit():
    """同一用户的识别刚被限流：服务商要求等的时间不算排队"""
    segments, cues, items = _audio_fixture()
    calls = [_call(4, 3, "asr", 50.1, 50.2, outcome="rate_limited"), _call(5, 3, "asr", 51.5, 53.0)]
    waits, unmatched = L.audio_waits(calls, items, segments, cues, caps={"asr": 3, "translate": 2}, retry_after_s=1.0)
    assert waits["asr"] == pytest.approx([0.3])  # 可以开始 = 50.2 + 1
    assert unmatched == 0  # 限流那次本身没有结果，不算对不上


def test_audio_waits_unmatched():
    segments, cues, items = _audio_fixture()
    calls = [_call(7, 3, "asr", 60.0, 61.0), _call(8, 3, "translate", 62.0, 63.0, calls=[77])]
    waits, unmatched = L.audio_waits(calls, items, segments, cues, caps={"asr": 3, "translate": 2}, retry_after_s=1.0)
    assert waits == {"asr": [], "translate": []} and unmatched == 2


# ---------------- 推送延迟与字幕是否赶在播放前 ----------------


def test_push_delays_remove_clock_offset():
    events = {("job_a", 3): 105.0}  # 容器时间
    receipts = [{"job": "job_a", "seq": 3, "recv": 103.2}, {"job": "job_a", "seq": 9, "recv": 110.0}]
    delays, missing = L.push_delays(receipts, events, offset=2.0)  # 容器比本机快 2 秒：写入时本机时间 103.0
    assert delays == pytest.approx([0.2]) and missing == 1


def test_late_cues():
    r = L.late_cues([{"start_ms": 10_000, "position_ms": 9_000}, {"start_ms": 10_000, "position_ms": 12_500}])
    assert r["n"] == 2 and r["late"] == 1 and r["late_s"] == pytest.approx([2.5])


# ---------------- 保护规则与结果是否完整 ----------------


def test_error_ratio_window():
    reqs = [{"t": 10.0, "ok": True}, {"t": 50.0, "ok": False}, {"t": 70.0, "ok": False}, {"t": 80.0, "ok": True}, {"t": 85.0, "ok": False}]
    assert L.error_ratio(reqs, now=90.0, window_s=60) == pytest.approx(3 / 4)
    assert L.error_ratio([], now=90.0, window_s=60) is None


GUARD = {"audio_stop_ratio": 0.9, "disk_min_bytes": 1_000_000_000, "error_ratio": 0.5, "error_min_requests": 20}


def test_guard():
    ok = {"audio_used": 100, "audio_limit": 1000, "disk_free": 5_000_000_000, "errors": 0.1, "requests": 100}
    assert L.guard(ok, GUARD) is None
    assert L.guard({**ok, "audio_used": 900}, GUARD) == "overload_audio"
    assert L.guard({**ok, "disk_free": 900_000_000}, GUARD) == "disk"
    assert L.guard({**ok, "errors": 0.6}, GUARD) == "overload_errors"
    assert L.guard({**ok, "errors": 0.9, "requests": 5}, GUARD) is None  # 请求太少不判
    assert L.guard({**ok, "errors": None}, GUARD) is None


def test_usable_run():
    assert L.usable_run({"complete": True, "stopped": None})
    assert L.usable_run({"complete": True, "stopped": "overload_audio"})  # 超载停止也是结果（记为超载），只是不当作成功数字
    assert not L.usable_run({"complete": False})
    assert not L.usable_run({})


def test_cpu_percent():
    # 1 秒里用了 150 个时钟周期（每秒 100 个）= 150%
    assert L.cpu_percent(1000, 1150, 1.0, 100) == pytest.approx(150.0)
    assert L.cpu_percent(1000, 1000, 0.0, 100) is None


# ---------------- 模拟用户的分配（tests/load/loadgen.py plan_users） ----------------


def test_plan_users_mix_lengths_and_start():
    """有字幕 / 没字幕按比例；视频 2–15 分钟为主、约 10% 为 30–60 分钟；开始时间都在同一段时间里；同样的种子结果相同"""
    loadgen = importlib.import_module("loadgen")
    cfg = loadgen.load_config()
    users = [{"user": i, "refresh": f"r{i}"} for i in range(1, 301)]
    plan = loadgen.plan_users(cfg, users, 300, 0.5, 1000.0)
    assert plan == loadgen.plan_users(cfg, users, 300, 0.5, 1000.0)
    kinds = [p[2] for p in plan]
    assert kinds.count("captions") == 150 and kinds.count("audio") == 150
    secs = [p[3] for p in plan]
    short = [s for s in secs if 2 * 60 <= s <= 15 * 60]
    long_ = [s for s in secs if 30 * 60 <= s <= 60 * 60]
    assert len(short) + len(long_) == 300
    assert 0.05 < len(long_) / 300 < 0.15
    assert all(1000.0 <= p[4] <= 1000.0 + cfg["start_spread_s"] for p in plan)
    assert [p[2] for p in loadgen.plan_users(cfg, users, 300, 0.0, 0.0)].count("captions") == 0


def test_guard_counts_timeouts_when_they_finish(tmp_path):
    """等了 60 秒才超时的请求：按结束时间算进“最近 1 分钟”（按发出时间算会落在窗口外，出错过半也停不下来）"""
    loadgen = importlib.import_module("loadgen")
    rec = loadgen.Recorder(tmp_path, error_window_s=60)
    for i in range(30):
        rec.request(1, "POST /jobs/{id}/audio-chunks", t=1000.0 + i, dur=60.0, status=0)  # 1060–1089 秒才超时
    for i in range(10):
        rec.request(1, "POST /jobs/{id}/playback", t=1085.0 + i * 0.1, dur=0.01, status=200)
    assert L.error_ratio(list(rec.recent), now=1090.0, window_s=60) == pytest.approx(30 / 40)


def test_first_guard_trip():
    """事后按记录检查：“最近 1 分钟出错过半（且请求够多）”第一次成立的时刻（按请求结束时间）；从没成立为 None"""
    ok = [{"t": float(i), "dur": 0.1, "status": 200} for i in range(0, 100)]
    bad = [{"t": 100.0 + i * 0.5, "dur": 60.0, "status": 0} for i in range(40)]  # 160–179.5 秒超时
    assert L.first_guard_trip(ok, GUARD, window_s=60, step_s=5) is None
    t = L.first_guard_trip(ok + bad, GUARD, window_s=60, step_s=5)
    assert t is not None and 160 <= t <= 185


# ---------------- 独立审查后补充的口径（高-1、高-2、中-1、中-2） ----------------


def test_pending_waits_lower_bound():
    """结束时还在排队的工作项：至少已等了（结束时间 − 可以开始的时间）；已做完的、已领走（调用已开始）的不算（复核低-E）"""
    items = [{"status": "queued", "ready": 100.0}, {"status": "leased", "ready": 150.0}, {"status": "done", "ready": 10.0}, {"status": "queued", "ready": 300.0}]
    assert L.pending_waits(items, end=200.0) == pytest.approx([100.0])


def test_caption_pending():
    """有字幕任务没翻完：最后一批结束后（限流再加要求等的时间）到结束还没开始下一批的，至少已等这么久；结束时还有调用在进行的不算"""
    calls = [_call(1, 1, "translate", 10.0, 15.0), _call(2, 2, "translate", 10.0, 30.0), _call(3, 3, "translate", 10.0, 12.0, outcome="rate_limited")]
    waits = L.caption_pending({1: 5.0, 2: 5.0, 3: 5.0, 4: 18.0}, calls, end=25.0, retry_after_s=1.0)
    assert sorted(waits) == pytest.approx([7.0, 10.0, 12.0])  # 用户 4 还没有调用：从上传完成 18 秒算起；用户 2 在进行，不算


def test_at_limit_ratio_only_slot_calls():
    """执行槽全满：只数占执行槽的调用（没字幕用户的识别 / 翻译）"""
    calls = [{"start": 0.0, "end": 10.0, "model": f"load-u{i:04d}"} for i in range(1, 5)]
    assert L.at_limit_ratio(calls, slots=4, step=1.0) == pytest.approx(1.0)
    assert L.at_limit_ratio(calls[:3], slots=4, step=1.0) == pytest.approx(0.0)
    assert L.at_limit_ratio([], slots=4) is None


def test_cut_latency_and_uncut():
    """声音上传完成 → 覆盖它的识别工作项建立（容器时间）；结束时已上传但还没切段的秒数"""
    uploads = {3: [10.0 + k for k in range(10)]}  # 第 k 包（第 k 秒）上传完成的本机时间
    segments = {11: {"epoch": 1, "start_frame": 0, "end_frame": 4 * 16000}}
    items = [{"id": 100, "user": 3, "kind": "asr", "segment_id": 11, "created": 15.5}]
    lat, unmatched = L.cut_latency(items, segments, uploads, offset=0.5)
    assert lat == pytest.approx([2.0]) and unmatched == 0  # 第 3 包 13.0 本机 = 13.5 容器
    assert L.uncut_seconds(uploads, segments, items) == {3: 6.0}


def test_integrate_extra_cpu():
    """一段时间里某一组比空闲底数多用的 CPU（毫秒）"""
    rows = [{"t": 1.0 + i, "cpu": {"worker": 56.0}} for i in range(10)]
    assert L.integrate_extra(rows, 0.5, 10.5, idle={"worker": 6.0}, group="worker") == pytest.approx(10 * 500.0)


# ---------------- ISS-181 S1.6：处理程序方式与执行器在途数 ----------------


def test_worker_mode_from_log():
    s0 = "2026-11-05 14:40:31,085 vco.worker INFO worker abc:78:bd5efb started (模拟模型服务), slots=4\n"
    s1 = "2026-11-06 20:00:00,000 vco.worker INFO worker abc:9:ff started (模拟模型服务), executor max_inflight=500 db_threads=8\n"
    assert L.worker_mode(s0) == ("threads", 4)
    assert L.worker_mode("noise\n" + s1) == ("async", 500)
    assert L.worker_mode("") is None


def test_peak_concurrency():
    calls = [_call(1, 1, "translate", 0, 10), _call(2, 2, "asr", 2, 5), _call(3, 3, "asr", 4, 6), _call(4, 4, "asr", 10, 11)]
    assert L.peak_concurrency(calls) == 3  # 4–5 秒之间三个同时在途；结束与开始同一刻不算重叠
    assert L.peak_concurrency([]) == 0


def test_call_seconds_only_ok_of_kind():
    calls = [_call(1, 1, "translate", 0, 2), _call(2, 1, "translate", 0, 4), _call(3, 1, "translate", 0, 9, outcome="timeout"), _call(4, 1, "asr", 0, 1)]
    assert L.call_seconds(calls, "translate") == [2, 4]


def test_free_time_counts_only_when_below_own_limit():
    others = [(0, 10), (2, 5)]  # 用户自己同类调用
    assert L.free_time(0, 12, others, 2) == pytest.approx(9)  # 0–2 只有 1 个（有空位）、2–5 满、5–10 与 10–12 有空位
    assert L.free_time(3, 5, others, 2) == 0  # 一直满
    assert L.free_time(5, 4, others, 2) == 0


def test_strict_audio_wait_excludes_waiting_behind_own_items():
    """同一用户三件翻译同时可以开始、上限 2：第三件等前两件之一做完——是等用户自己模型上限，不算排队（S1 复量发现原算法会算进去）"""
    items = [{"id": i, "user": 1, "kind": "translate", "sentences": [[f"a0.{i}"]], "ready": 0.0, "created": 0.0, "status": "done"} for i in (1, 2, 3)]
    cues = {(1, f"a0.{i}"): f"Hi, call {10 + i}." for i in (1, 2, 3)}
    calls = [_call(1, 1, "translate", 0.1, 5, calls=[11]), _call(2, 1, "translate", 0.1, 6, calls=[12]), _call(3, 1, "translate", 5.1, 9, calls=[13])]
    loose, un = L.audio_waits(calls, items, {}, cues, {"asr": 3, "translate": 2}, 1.0)
    strict, un2 = L.audio_waits(calls, items, {}, cues, {"asr": 3, "translate": 2}, 1.0, strict=True)
    assert un == un2 == 0
    # 只算没被自己上限挡住的时间：第三件 = 0–0.1（前两件还没开始）+ 5–5.1（空出一个到它开始）
    assert sorted(round(x, 2) for x in strict["translate"]) == [0.1, 0.1, 0.2]
    assert max(loose["translate"]) == pytest.approx(5.1)  # 原算法：第一个空位在 0 秒（两件还没开始），算成等了 5.1 秒


def test_strict_pending_waits():
    items = [{"id": 1, "user": 1, "kind": "translate", "ready": 0.0, "status": "queued"}, {"id": 2, "user": 1, "kind": "asr", "ready": 8.0, "status": "queued"}]
    calls = [_call(1, 1, "translate", 0, 6), _call(2, 1, "translate", 0, 10)]
    assert sorted(L.pending_free(items, calls, 10.0, {"asr": 3, "translate": 2})) == [2.0, 4.0]  # 翻译 6–10 有空位；识别 8–10 一直有空位


def test_strict_follows_halved_limit_after_rate_limit():
    """被限流后系统把这个用户这一类的同时数量减半、连续成功 grow 次再加回 1（engine.budget_result）：这段时间等的也是用户自己的上限"""
    calls = [_call(1, 1, "translate", 0, 1, outcome="rate_limited"), _call(2, 1, "translate", 2, 10), _call(3, 1, "translate", 2.2, 3), _call(4, 1, "translate", 3.1, 4)]
    caps = L.cap_timeline(calls, 2, grow=2)
    assert [(t, c) for t, c in caps] == [(float("-inf"), 2), (1, 1), (4, 2)]  # 1 秒时减半为 1；3、4 秒两次成功后加回 2
    # 4 秒前上限 1 且有一件在做：没有空位
    assert L.free_time(2.0, 4.0, [(2, 10)], caps) == 0
    assert L.free_time(2.0, 5.0, [(2, 10)], caps) == pytest.approx(1.0)


def test_strict_counts_calls_still_running_at_end():
    """结束时还在进行的调用没有记录（模拟模型做完才记）：按数据库里仍“已领走”的工作项占位，不算成空位"""
    items = [{"id": 1, "user": 1, "kind": "translate", "ready": 0.0, "status": "queued"}]
    calls = [_call(1, 1, "translate", 0, 10)]
    busy = {(1, "translate"): [(2.0, float("inf"))]}
    assert L.pending_free(items, calls, 10.0, {"asr": 3, "translate": 2}) == [10.0]  # 看不到还在进行的那件：整段都像有空位
    assert L.pending_free(items, calls, 10.0, {"asr": 3, "translate": 2}, busy=busy) == [2.0]  # 2 秒起两件都在做
    assert L.inflight_at_end([{"user": 1, "kind": "translate", "status": "leased", "lease_expires": 400.0}, {"user": 1, "kind": "asr", "status": "done", "lease_expires": None}], {"translate": 390, "asr": 150}) == {(1, "translate"): [(10.0, float("inf"))]}


def test_s3_segment_timeline_cycles_and_closes_at_video_end():
    """ISS-181 S3（D9）：模拟用户按插件切好的段上传；从某一段起循环接上，帧号从 0 起；跨过片尾的最后一段改成静音段截到片尾"""
    import random

    SimUser = importlib.import_module("loadgen").SimUser

    segs = [
        {"start": 0, "end": 48_000, "audio_start": 1_000, "format": "opus", "audio": "A", "sha256": "a"},
        {"start": 48_000, "end": 64_000, "audio_start": None, "format": "silent", "audio": None, "sha256": None},
        {"start": 64_000, "end": 160_000, "audio_start": 70_000, "format": "opus", "audio": "B", "sha256": "b"},
    ]
    u = SimUser(1, "r", "audio", 21, 0.0, {}, None, None, [], segs, random.Random(0))
    u.seg_off = 2
    got = list(u._timeline())
    # 段 2、0、1、2、0、1，接着的段 2（96000 帧）跨过 21 秒片尾：截成静音段
    assert [(g["start"], g["end"], g["format"]) for g in got] == [(0, 96_000, "opus"), (96_000, 144_000, "opus"), (144_000, 160_000, "silent"), (160_000, 256_000, "opus"), (256_000, 304_000, "opus"), (304_000, 320_000, "silent"), (320_000, 336_000, "silent")]
    assert got[0]["audio_start"] == 6_000 and got[1]["audio_start"] == 97_000  # 送识别起点随段平移
    assert got[-1]["end"] == 21 * 16_000 and got[-1].get("audio") is None


def test_s3_feeder_flushes_near_position_like_plugin():
    """ISS-181 S3（修订 4）：压测工具模拟插件切段器——预读时离播放位置近也照常整段送（不再 1 秒一段的碎片）；
    这一轮预读结束（paused）且已到手的末尾离位置不到 8 秒时，把不满一段的尾巴切下（半段的声音用后端 OGG 截取，长度对）；录音结束时手上的全部送出"""
    Feeder = importlib.import_module("loadgen").Feeder

    from tests import s3_audio as S3
    from vco.domain import ogg

    def seg(a, b, lead=0):
        return {"start": a, "end": b, "format": "opus", "audio_start": a + lead, "data": S3.opus(b - a - lead), "audio": "x", "sha256": "y", "ahead_flush_s": 8.0}

    tl = [seg(0, 5 * 16000, 20000), seg(5 * 16000, 12 * 16000), seg(12 * 16000, 20 * 16000)]
    f = Feeder(tl)
    got = []
    for k in range(20):
        got += [(p["start"], p["end"], p["format"]) for p in f.arrive((k + 1) * 16000, 0.0)]
    assert got == [(0, 5 * 16000, "opus"), (5 * 16000, 12 * 16000, "opus"), (12 * 16000, 20 * 16000, "opus")]  # 离位置近也整段送
    f2 = Feeder(tl)
    assert f2.arrive(3 * 16000, 0.0) == []  # 第一段还没到齐
    piece = f2.arrive(3 * 16000, 0.0, paused=True)[-1]  # 预读暂停、离位置近：不满一段的尾巴切下
    assert (piece["start"], piece["end"]) == (0, 3 * 16000)
    assert ogg.parse(__import__("base64").b64decode(piece["audio"])).samples_16k == piece["end"] - piece["audio_start"]
    f3 = Feeder(tl)
    assert f3.arrive(15 * 16000, 0.0) == [tl[0], tl[1]]
    assert f3.arrive(15 * 16000, 0.0, paused=True) == []  # 末尾离位置 15 秒（超过 8 秒）：暂停也不切
    assert [(p["start"], p["end"]) for p in f3.arrive(15 * 16000, None, force=True)] == [(12 * 16000, 15 * 16000)]  # 结束：手上的切下


def test_s3_loadgen_trim_matches_backend():
    """ISS-181 S3 复量发现压测工具截半段太慢；S2b C6 起后端的 OGG 校验本身就是快算法，压测工具不再另换一份：
    压测工具载入的那份与后端用同一种校验、截出的半段与后端截的逐字节相同（规则只在后端 ogg.py 一处）"""
    import random

    lg = importlib.import_module("loadgen")

    from tests import s3_audio as S3
    from vco.domain import ogg

    assert not hasattr(lg, "fast_ogg_crc")  # 副本已去掉
    rng = random.Random(7)
    for n in [0, 1, 2, 3, 27, 255, 256, 4096, 65307]:
        b = bytes(rng.randrange(256) for _ in range(n))
        assert lg._ogg()._crc32(b) == ogg._crc32(b)
    data = S3.opus(5 * 16000)
    assert lg._ogg().trim(data, 8000, 3 * 16000) == ogg.trim(data, 8000, 3 * 16000)


def test_s3_cpucost_segment_upload_counts_per_audio_second(tmp_path):
    """ISS-181 S3 复量发现：上传插件切好的段时，后端服务与数据库的单价要按上传的每秒声音算（与 S0 / S2 的“每包 1 秒”同一单位），
    不能按请求数（一段几秒）算；处理程序仍按识别了的秒数；旧的“每包 1 秒”结果不变"""
    import json

    costs = importlib.import_module("cpucost").costs

    rows = [{"t": float(t), "cpu": {"api": 40.0 if 101 <= t <= 160 else 0.0, "worker": 0.0, "db": 20.0 if 101 <= t <= 160 else 0.0, "total": 0.0}, "audio_used": 0} for t in range(0, 200)]
    (tmp_path / "samples.jsonl").write_text("\n".join(json.dumps(r) for r in rows))
    idle = {"name": "idle", "t0": 10.0, "t1": 40.0}
    seg = {"name": "audio_chunk", "t0": 100.0, "t1": 160.0, "ok": 120, "uploaded_s": 600.0, "processed_audio_s": 500.0, "upload_unit": "segment", "drained_at": 160.0}
    got = costs(tmp_path, [idle, seg], {})["audio_chunk"]
    # 每秒 10 秒声音（2 段 × 5 秒）：后端服务 40% = 400 毫秒 / 秒 → 每秒声音 40 毫秒；数据库 20 毫秒（按请求数会是 200 / 100）
    assert round(got["cpu_ms_per_request"]["api"], 6) == 40.0 and round(got["cpu_ms_per_request"]["db"], 6) == 20.0
    old = {k: v for k, v in seg.items() if k != "upload_unit"} | {"ok": 600}
    got_old = costs(tmp_path, [idle, old], {})["audio_chunk"]
    assert round(got_old["cpu_ms_per_request"]["api"], 6) == 40.0  # 每包 1 秒：按请求数，结果同上
