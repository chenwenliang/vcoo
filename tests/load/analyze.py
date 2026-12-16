"""ISS-181 S0 压测：把一级测量的结果目录汇总成 summary.json（PLAN-025-v3-S0 D4）。计算都在 loadstats 里。

读：meta.json、clock.json、users.json（编号 ↔ 用户）、users.jsonl、requests.jsonl、events.jsonl、calls.jsonl（模拟模型的调用记录）、
samples.jsonl（容器采样）、hostload.jsonl、db_*.csv（测量结束后从压测数据库导出）。
不完整的结果（meta.complete 不为 true）只写 {"usable": false}，不出数字。
用法：python analyze.py <结果目录>
"""

from __future__ import annotations

import csv
import json
import os
import re
import sys
from collections import Counter, defaultdict
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import loadstats as L  # noqa: E402
from loadgen import load_config  # noqa: E402

RETRY_AFTER_KEY = "retry_after_s"


def jsonl(path: Path) -> list[dict]:
    if not path.exists():
        return []
    return [json.loads(x) for x in path.read_text().splitlines() if x.strip()]


def table(path: Path) -> list[dict]:
    if not path.exists():
        return []
    with open(path, newline="", encoding="utf-8") as f:
        return list(csv.DictReader(f))


def _f(v: str | None) -> float | None:
    return float(v) if v not in (None, "") else None


def _round(x):
    if isinstance(x, float):
        return round(x, 4)
    if isinstance(x, dict):
        return {k: _round(v) for k, v in x.items()}
    if isinstance(x, list):
        return [_round(v) for v in x]
    return x


def error_kind(msg: str) -> str:
    """模拟用户开头就失败的原因：后端没有回答（工具等 60 秒）/ 后端出错（500）/ 回答内容不对"""
    if " 0')" in msg or "NoneType" in msg:
        return "no_reply"
    if " 500')" in msg:
        return "server_error"
    return "bad_reply:" + msg[:40]


def _ep(name: str) -> str:
    """接口名统一成压测工具的写法：路径里的 {job_id} 等都写成 {id}，去掉“（connect）”这类说明"""
    return re.sub(r"\{[^}]+\}", "{id}", name.split(" (")[0])


def timing(d: Path, reqs: list[dict]) -> dict:
    """S2 修订 2：压测专用用时记录的汇总（查 200 / 300 人时接口慢的原因）。
    每个接口：压测工具量到的用时（从发出到收到回答开头）与后端记下的用时（从后端收到请求到开始回答）对比，
    两者之差 = 请求在路上与排在后端门外（后端还没接手）的时间，加上压测工具自己没能及时处理的时间；
    另有等数据库名额的时间、后端事件循环与压测工具事件循环的延迟（每秒最大）、后端借出的线程数与拿走的名额数。"""
    server = [r for f in sorted((d / "api-timing").glob("requests-*.jsonl")) for r in jsonl(f)]
    loops = [r for f in sorted((d / "api-timing").glob("loop-*.jsonl")) for r in jsonl(f)]
    gen = jsonl(d / "loadgen_loop.jsonl") if (d / "loadgen_loop.jsonl").exists() else []
    client_by: dict[str, list[float]] = defaultdict(list)
    for r in reqs:
        if r["status"]:
            client_by[_ep(r["ep"])].append(r["dur"])
    server_by: dict[str, list[float]] = defaultdict(list)
    for r in server:
        if r["first_s"] is not None:
            server_by[_ep(f"{r['m']} {r['ep']}")].append(r["first_s"])
    eps = sorted(set(client_by) & set(server_by))
    # 压测工具里的几个时刻（loadgen Tracer，修订 2 补查第二步起才有）：发出之前、内容发完、收到回答开头
    marks = {k: L.summarize(r[k] for r in reqs if r["status"] and k in r) for k in ("sent_s", "body_s", "head_s", "connect_s")}
    return {
        "by_endpoint": {ep: {"client": L.summarize(client_by[ep]), "server": L.summarize(server_by[ep])} for ep in eps},
        "client_marks_s": marks if marks["sent_s"]["n"] else None,
        "server_all_s": L.summarize(x for ep in eps for x in server_by[ep]),
        "server_requests_per_s": (len(server) / (max(r["t"] for r in server) - min(r["t"] for r in server))) if len(server) > 1 else None,  # 后端每秒处理的请求（全部接口，从第一个到最后一个）
        "db_wait_s": L.summarize(r["db_wait_s"] for r in server if r.get("db_wait_s") is not None),
        "api_loop_lag_max_s": L.summarize(r["lag_max_s"] for r in loops),
        "api_loop_lag_over_1s_ratio": (sum(1 for r in loops if r["lag_max_s"] > 1) / len(loops)) if loops else None,
        "api_threads_busy_max": max((r["threads_busy"] for r in loops), default=None),
        "api_slots_in_use_max": max((r["slots_in_use"] for r in loops), default=None),
        "loadgen_loop_lag_max_s": L.summarize(r["lag_max_s"] for r in gen),
        "loadgen_loop_lag_over_1s_ratio": (sum(1 for r in gen if r["lag_max_s"] > 1) / len(gen)) if gen else None,
    }


def analyze(d: Path, strict: bool = False) -> dict:
    """strict：也给出按定义修正的排队等待（*_strict，见 loadstats.audio_waits）；执行器方式的结果总是给出（ISS-181 S1）"""
    meta = json.loads((d / "meta.json").read_text()) if (d / "meta.json").exists() else {}
    if not L.usable_run(meta):
        return {"usable": False, "level": meta.get("level")}
    cfg = load_config()
    profile = json.loads((Path(__file__).resolve().parent / "model-profile.json").read_text())
    retry_after = float(profile[RETRY_AFTER_KEY])
    clock = json.loads((d / "clock.json").read_text())
    offset = L.clock_offset([tuple(p) for p in clock["probes"]])
    num = {u["user_id"]: u["user"] for u in json.loads((d / "users.json").read_text())}
    users = jsonl(d / "users.jsonl")
    calls = jsonl(d / "calls.jsonl")
    reqs = jsonl(d / "requests.jsonl")
    events = jsonl(d / "events.jsonl")
    samples = jsonl(d / "samples.jsonl")
    kind = {u["user"]: u["kind"] for u in users}

    # 排队等待
    cap_calls = [c for c in calls if kind.get(L.user_of(c["model"])) == "captions"]
    aud_calls = [c for c in calls if kind.get(L.user_of(c["model"])) == "audio"]
    uploads = {u["user"]: u["upload_done"] + offset for u in users if u.get("upload_done")}
    cap_waits, cap_unmatched = L.caption_waits(cap_calls, uploads, retry_after)
    jobs = {r["id"]: num.get(r["owner_id"]) for r in table(d / "db_jobs.csv")}
    items = []
    for r in table(d / "db_items.csv"):
        created, nb = _f(r["created"]), _f(r["not_before"])
        items.append({"id": int(r["id"]), "user": jobs.get(r["job_id"]), "kind": r["kind"], "segment_id": int(r["segment_id"]) if r["segment_id"] else None,
                      "sentences": json.loads(r["sentences"]), "ready": max(created, nb) if nb else created, "created": created, "status": r["status"],
                      "lease_expires": _f(r["lease_expires"]) if r.get("lease_expires") else None})
    segments = {int(r["id"]): {"epoch": int(r["epoch"]), "start_frame": int(r["start_frame"]), "end_frame": int(r["end_frame"])} for r in table(d / "db_segments.csv")}
    cues = {(num.get(r["owner_id"]), r["cue_id"]): r["text"] for r in table(d / "db_cues.csv")}
    # 用户自己模型上限：后端设置里的默认值（压测环境不改它；services/backend 在 PYTHONPATH）
    from vco.config import Settings

    caps = {"asr": Settings.model_fields["asr_concurrency"].default, "translate": Settings.model_fields["translate_concurrency"].default}
    aud_waits, aud_unmatched = L.audio_waits(aud_calls, items, segments, cues, caps, retry_after)
    all_waits = cap_waits + aud_waits["asr"] + aud_waits["translate"]
    matched = len(all_waits)
    unmatched = cap_unmatched + aud_unmatched

    # 用户感受到的
    first_cue = {k: [u["first_cue"] - u["click"] for u in users if u["kind"] == k and u.get("first_cue") and u.get("click")] for k in ("captions", "audio")}
    full = [u["done"] - u["click"] for u in users if u["kind"] == "captions" and u.get("done_type") == "job.completed" and u.get("click")]
    late = L.late_cues([e for e in events if e["kind"] == "audio" and e["type"] == "cue.finalized" and e.get("start_ms") is not None])

    # 接口与推送
    by_ep: dict[str, list[float]] = defaultdict(list)
    status = Counter()
    for r in reqs:
        by_ep[r["ep"]].append(r["dur"])
        status["error" if r["status"] == 0 or r["status"] >= 500 else "4xx" if r["status"] >= 400 else "ok"] += 1
    api_all = [r["dur"] for r in reqs if not r["ep"].endswith("(connect)")]
    db_events = {(r["job_id"], int(r["event_seq"])): float(r["created"]) for r in table(d / "db_events.csv")}
    delays, missing = L.push_delays([e for e in events if e.get("seq") is not None], db_events, offset)

    # 资源
    def series(path: list[str]) -> list[float]:
        out = []
        for x in samples:
            v = x
            for k in path:
                v = v[k]
            out.append(v)
        return out

    res = {}
    # S2 起采样多了 PgBouncer 一组；S0 / S1 的采样没有这一项，照旧只算原来四组（结果逐字不变）
    for g in ("api", "worker", "db", "total") + (("pgbouncer",) if samples and "pgbouncer" in samples[0]["cpu"] else ()):
        res[f"cpu_{g}"] = L.summarize(series(["cpu", g]))
        res[f"cpu_{g}"]["mean"] = sum(series(["cpu", g])) / len(samples) if samples else None
        res[f"mem_{g}_max"] = max(series(["mem", g])) if samples else None
    res["db_conns_max"] = max(series(["db_conns"])) if samples else None
    au = series(["audio_used"])
    res["audio_used_max"] = max(au) if au else None
    res["audio_limit"] = samples[-1]["audio_limit"] if samples else None
    res["audio_growth_bytes_per_min"] = (au[-1] - au[0]) / ((samples[-1]["t"] - samples[0]["t"]) / 60) if len(samples) > 1 and samples[-1]["t"] > samples[0]["t"] else None
    hl = jsonl(d / "hostload.jsonl")
    res["host_loadavg_1m_max"] = max(h["loadavg"][0] for h in hl) if hl else None

    # 超载时排队等待只算了轮上的调用：结束时还没轮上的工作按“至少已等”并入（下限，独立审查高-2）；另列没翻完 / 没收到字幕 / 开头失败的人
    end = meta["ended"] + offset  # 容器时间
    pend_audio = L.pending_waits([it for it in items if kind.get(it["user"]) == "audio"], end)
    # 只算还没结束的有字幕任务（已结束为 partial / failed 的不在等，复核低-E）
    unfinished_cap = {u["user"]: u["upload_done"] + offset for u in users if u["kind"] == "captions" and u.get("upload_done") and not u.get("done_type")}
    pend_cap = L.caption_pending(unfinished_cap, cap_calls, end, retry_after)
    incl = all_waits + pend_audio + pend_cap
    unfinished = {
        "users_no_job": sum(1 for u in users if not u.get("job")),
        "captions_not_completed": sum(1 for u in users if u["kind"] == "captions" and u.get("job") and u.get("done_type") != "job.completed"),
        "audio_users_no_cue": sum(1 for u in users if u["kind"] == "audio" and u.get("job") and not u.get("first_cue")),
        "queued_items_at_end": sum(1 for it in items if it["status"] in ("queued", "leased")),
    }
    start_failures = Counter(error_kind(u["error"]) for u in users if u.get("error"))
    trip = L.first_guard_trip(reqs, cfg["guard"], cfg["guard"]["error_window_s"], cfg["guard"]["check_s"])
    # 执行槽：只数占执行槽的调用（没字幕用户的识别 / 翻译）；有字幕的翻译在处理程序主循环里做，不占执行槽（独立审查中-1）
    slots = Settings.model_fields["worker_slots"].default
    at_limit = L.at_limit_ratio(aud_calls, slots)
    # ISS-181 S1：这一级处理程序用的方式看它自己的日志；执行器方式下所有模型调用（含有字幕的翻译）都占执行器的在途名额。
    # 只给执行器方式的结果加下面几项（S0 的结果与原来逐字相同，report.py check 照常核对）
    mode = L.worker_mode((d / "worker.log").read_text(errors="ignore")) if (d / "worker.log").exists() else None
    executor = {}
    if (mode and mode[0] == "async") or strict:
        from vco.worker import audio as WA
        from vco.worker import human as WH
        from vco.worker.engine import OK_TO_GROW  # 被限流后上限减半、连续成功这么多次加回 1（同 engine.budget_result）

        # 结束时还在进行的调用（S1 起导出租约到期时间；S0 的导出没有这一列，按没有处理）
        busy = L.inflight_at_end(items, {"asr": WA.ASR_LEASE_S, "translate": WH.CALL_LEASE_S})
        st_aud, _ = L.audio_waits(aud_calls, items, segments, cues, caps, retry_after, strict=True, grow=OK_TO_GROW, busy=busy)
        st_pend = L.pending_free([it for it in items if kind.get(it["user"]) == "audio"], aud_calls, end, caps, grow=OK_TO_GROW, busy=busy)
        st_all = cap_waits + st_aud["asr"] + st_aud["translate"]
        st_incl = L.summarize(st_all + st_pend + pend_cap)
        executor = {
            "queue_wait_strict": L.summarize(st_all), "queue_wait_asr_strict": L.summarize(st_aud["asr"]), "queue_wait_audio_translate_strict": L.summarize(st_aud["translate"]),
            "pending_wait_audio_items_strict": L.summarize(st_pend), "queue_wait_strict_incl_pending": st_incl,
            "verdict_queue_strict": st_incl["p95"] is not None and st_incl["p95"] <= cfg["targets"]["queue_p95_s"] and st_incl["p99"] <= cfg["targets"]["queue_p99_s"],
        }
    if mode and mode[0] == "async":
        model_calls = [c for c in calls if c["kind"] != "probe"]
        executor |= {
            "worker_mode": "async", "executor_max_inflight": mode[1],
            "executor_calls_at_limit_ratio": L.at_limit_ratio(model_calls, mode[1]), "executor_peak_calls": L.peak_concurrency(model_calls),
            "translate_call_s": L.summarize(L.call_seconds(cap_calls, "translate")),
        }
    # 没字幕视频：声音上传完成 → 识别工作项建立（主循环切段、安排的等待，排队等待里看不到；独立审查中-2）。S3 起上传的是插件切好的段（audio-segments），S0–S2 是每秒一包
    up_by_user: dict[int, list[float]] = defaultdict(list)
    for r in sorted((r for r in reqs if r["ep"] in ("POST /jobs/{id}/audio-chunks", "POST /jobs/{id}/audio-segments") and r["status"] == 200), key=lambda r: r["t"] + r["dur"]):
        up_by_user[r["user"]].append(r["t"] + r["dur"])
    if any(r["ep"] == "POST /jobs/{id}/audio-segments" for r in reqs):
        # S3 起不适用（S3 复量发现，原来按“第 k 包 = 第 k 秒”配对，一段几秒时配错、出现负数）：插件切好的段收到即排成识别工作，
        # 等待都在排队里（见排队等待与“结束时仍在排队的工作项”）；结果里记“—”
        cut, cut_unmatched, uncut = [], None, None
    else:
        cut, cut_unmatched = L.cut_latency([it for it in items if kind.get(it["user"]) == "audio"], segments, up_by_user, offset)
        uncut = L.uncut_seconds(up_by_user, segments, items)

    # ISS-181 S2（D6）：这次的组合（后端进程数、处理程序数、是否经 PgBouncer）与日志里等连接超时的次数；S0 / S1 没有 stack.json，不加
    s2 = {}
    if (d / "stack.json").exists():
        logs = [d / "api.log", *sorted(d.glob("worker*.log"))]
        s2 = {"stack": json.loads((d / "stack.json").read_text()), "pool_timeouts_in_logs": sum(f.read_text(errors="ignore").count("QueuePool limit") for f in logs if f.exists()),
              "error_status": dict(Counter(str(r["status"]) for r in reqs if r["status"] == 0 or r["status"] >= 500)),  # 出错请求按状态码（503 = 数据库名额等待超时，0 = 没回答）
              "unanswered_by_error": dict(Counter(r.get("err", "未记录") for r in reqs if r["status"] == 0))}  # 没回答的按错误种类（S2 起压测工具才记）
    if (d / "api-timing").is_dir():  # S2 修订 2：开了压测专用用时记录（scripts/load-stack.sh VCO_LOAD_TIMING=1）才有
        s2["timing"] = timing(d, reqs)
    if "connections_per_user" in meta:  # S2 修订 2 起压测工具每个模拟用户各用自己的连接池（之前共用一个，没有这一项）
        s2["connections_per_user"] = meta["connections_per_user"]

    t = cfg["targets"]
    q = L.summarize(all_waits)
    qi = L.summarize(incl)
    api = L.summarize(api_all)
    push = L.summarize(delays)
    verdict = {
        "queue": qi["p95"] is not None and qi["p95"] <= t["queue_p95_s"] and qi["p99"] <= t["queue_p99_s"],
        "api": api["p95"] is not None and api["p95"] <= t["api_p95_s"],
        "push": push["p95"] is not None and push["p95"] <= t["push_p95_s"],
    }
    return _round({
        "usable": True, "level": meta["level"], "users": meta["users"], "captions_share": meta["captions_share"], "minutes": meta["minutes"],
        "stopped": meta.get("stopped"), "stopped_state": meta.get("stopped_state"), "clock_offset_s": offset,
        "users_by_kind": dict(Counter(u["kind"] for u in users)), "user_errors": [u["error"] for u in users if u.get("error")],
        "queue_wait": q, "queue_wait_captions": L.summarize(cap_waits), "queue_wait_asr": L.summarize(aud_waits["asr"]), "queue_wait_audio_translate": L.summarize(aud_waits["translate"]),
        "queue_matched": matched, "queue_unmatched": unmatched, "queue_unmatched_ratio": unmatched / (matched + unmatched) if matched + unmatched else None,
        "first_cue_captions_s": L.summarize(first_cue["captions"]), "first_cue_audio_s": L.summarize(first_cue["audio"]),
        "captions_full_s": L.summarize(full), "captions_completed": len(full), "captions_users": sum(1 for u in users if u["kind"] == "captions"),
        "audio_late_cues": {"n": late["n"], "late": late["late"], "late_ratio": late["late"] / late["n"] if late["n"] else None, "late_s": L.summarize(late["late_s"])},
        "api_all": api, "api_by_endpoint": {k: L.summarize(v) for k, v in sorted(by_ep.items())}, "requests": dict(status),
        "push_delay": push, "push_unmatched": missing,
        "model_calls": dict(Counter(f"{c['kind']}:{c['outcome']}" for c in calls)),
        "resources": res, "targets": t, "verdict": verdict,
        "unfinished": unfinished, "start_failures": dict(start_failures),
        "guard_trip_after_start_s": trip - meta["started"] if trip else None,
        "slot_calls_at_limit_ratio": at_limit, "worker_slots": slots,
        "queue_wait_incl_pending": qi, "pending_wait_audio_items": L.summarize(pend_audio), "pending_wait_captions_jobs": L.summarize(pend_cap),
        "cut_latency_s": L.summarize(cut), "cut_unmatched": cut_unmatched,
        "uncut_audio_s": {"users": None, "total": None, "per_user": L.summarize([])} if uncut is None else {"users": len(uncut), "total": sum(uncut.values()), "per_user": L.summarize(list(uncut.values()))},
        **executor,
        **s2,
    })


if __name__ == "__main__":
    d = Path(sys.argv[1])
    out = analyze(d)
    (d / "summary.json").write_text(json.dumps(out, ensure_ascii=False, indent=2))
    print(json.dumps({k: out.get(k) for k in ("level", "usable", "stopped", "queue_wait", "verdict")}, ensure_ascii=False))
