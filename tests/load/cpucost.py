"""ISS-181 S0 压测：单项 CPU 成本（PLAN-025-v3-S0 D5）。

在一个新的压测环境里依次单独施加一种请求（每种 cpu_cost.seconds 秒、固定速度），按容器采样（sampler.py）算这段时间
后端服务、处理程序、数据库各自多用了多少 CPU（扣掉开头空闲时的底数），除以实际完成的请求数 = 每次请求花多少 CPU 毫秒。
项目：报播放位置、读快照、看字幕时长、建任务 + 停止、建任务 + 上传字幕 + 停止、推送连接（每条每分钟）、
上传一包声音（放最后、人数降到处理程序跟得上；处理程序那部分 = 处理完这些声音一共多用的 CPU ÷ 包数）；
每项之后等它留下的工作做完再测下一项（独立审查高-1）；另在容器里单测语音检测每秒声音的 CPU。
结果：cpu_cost.json（结果目录）。用法：services/backend/.venv/bin/python tests/load/cpucost.py [--out 结果目录] [--quick（每项 10 秒，只核对工具）]
[--vad-into 结果目录（只重测语音检测）] [--recost 结果目录（按保存的采样重新计算）]
"""

from __future__ import annotations

import argparse
import asyncio
import json
import random
import subprocess
import sys
import time
import uuid
from datetime import datetime
from pathlib import Path

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parent))

import loadstats as L  # noqa: E402
from loadgen import Recorder, SimUser, load_captions, load_config, load_segments  # noqa: E402
from run import NAME, RUNS, STACK, dev_health, provenance, sh, stack_url  # noqa: E402

GROUPS = ("api", "worker", "db", "total")
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "services" / "backend"))
from vco.worker.audio import LOST_S  # noqa: E402  任务多久没有声音也没有心跳就自动结束（只引用，不另写数字）
IDLE_S = 30
EDGE_S = 2  # 每段开头结尾各去掉这么多秒的采样（速度还没稳 / 已经停）

# 语音检测本身的 CPU：与处理程序相同的模型设置（vad._load，单线程），按 32 格（约 1 秒）一块、连续送进模型（带着上一块的状态），
# 不含读文件、切段的开销。（第一次测量用“每次从头取越来越长的一段”调用 probs_for，复制整段声音的开销也算了进去，偏高，已弃用）
VAD_BENCH = r"""
import sys, time, wave
import numpy as np
sys.path.insert(0, "/repo/services/backend")
from vco.worker import vad
paths = sys.argv[2:]
pcm = b"".join(wave.open(p).readframes(10**9) for p in paths)
n = int(sys.argv[1])
pcm = (pcm * (n * 32000 // len(pcm) + 1))[: n * 32000]
vad._load()
block = vad.FRAME * 32 * 2
state, ctx = np.zeros((2, 1, 128), dtype=np.float32), np.zeros(vad.CONTEXT, dtype=np.float32)
vad._run(pcm[:block], state, ctx)  # 先跑一块（模型第一次运行的准备不计入）
t = time.process_time()
frames = 0
for i in range(0, len(pcm) - block + 1, block):
    probs, state, ctx = vad._run(pcm[i : i + block], state, ctx)
    frames += len(probs) * vad.FRAME
print((time.process_time() - t) * 1000 / (frames / vad.SAMPLE_RATE))
"""

VAD_METHOD = "vad._run 单线程，约 1 秒一块连续送入（带状态），600 秒声音；不含读文件、切段"


ENDED = {"completed", "partial", "failed", "cancelled"}


def calls(out: Path) -> list[dict]:
    p = out / "calls.jsonl"
    return [json.loads(x) for x in p.read_text().splitlines() if x.strip()] if p.exists() else []


async def until_ended(users, max_s: float) -> dict:
    """等这些任务都进入结束状态（声音处理完）；返回各任务的状态与错误码"""
    deadline, st = time.time() + max_s, {}
    while True:
        st = {}
        for s in users:
            r = await s.call("GET", f"/jobs/{s.job}", "GET /jobs/{id}")
            j = r.json() if r is not None and r.status_code == 200 else {}
            st[s.job] = {"status": j.get("status"), "error_code": j.get("error_code")}
        if all(v["status"] in ENDED for v in st.values()) or time.time() >= deadline:
            break
        await asyncio.sleep(5)
    return st


async def calls_quiet(out: Path, quiet_s: float, max_s: float) -> float:
    """等到模型调用停下 quiet_s 秒（能处理的都处理完）；返回等了多久"""
    t = time.time()
    while time.time() < t + max_s:
        await asyncio.sleep(2)
        last = max((c["end"] for c in calls(out)), default=0.0)
        if time.time() - last >= quiet_s and time.time() - t >= quiet_s:
            break
    return round(time.time() - t, 1)


def samples(out: Path) -> list[dict]:
    return [json.loads(x) for x in (out / "samples.jsonl").read_text().splitlines() if x.strip()]


def mean_audio(rows: list[dict], t0: float, t1: float) -> float:
    win = [r["audio_used"] for r in rows if t0 + EDGE_S <= r["t"] <= t1 - EDGE_S]
    return sum(win) / len(win) if win else 0.0


def mean_cpu(rows: list[dict], t0: float, t1: float) -> dict:
    win = [r for r in rows if t0 + EDGE_S <= r["t"] <= t1 - EDGE_S]
    return {g: (sum(r["cpu"][g] for r in win) / len(win) if win else None) for g in GROUPS} | {"samples": len(win)}


async def paced(n: int, rate: float, fn) -> tuple[float, float, int]:
    """按固定速度发 n 次（不等前一个回答），返回（开始，结束，成功次数）"""
    ok = 0

    async def one(i: int) -> None:
        nonlocal ok
        if await fn(i):
            ok += 1

    t0 = time.time()
    tasks = []
    for i in range(n):
        await asyncio.sleep(max(0.0, t0 + i / rate - time.time()))
        tasks.append(asyncio.create_task(one(i)))
    await asyncio.gather(*tasks)
    return t0, time.time(), ok


async def phases(out: Path, cfg: dict, users: list[dict]) -> list[dict]:
    cc = cfg["cpu_cost"]
    rec = Recorder(out, cfg["guard"]["error_window_s"])
    cues = load_captions(cfg["samples"]["captions"])[:20]
    segs = load_segments(cfg["samples"]["segments"])  # 插件切好、压好的段（ISS-181 S3，make_segments.mjs）
    rng = random.Random(cfg["seed"])
    result = []
    async with httpx.AsyncClient(base_url=stack_url(), timeout=httpx.Timeout(60, connect=10), limits=httpx.Limits(max_connections=None, max_keepalive_connections=None)) as client:
        sims = [SimUser(u["user"], u["refresh"], "audio", 3600, 0, cfg, client, rec, cues, segs, rng) for u in users]

        async def create(s: SimUser, kind: str) -> bool:
            vid = (await s.call("POST", "/videos/resolve", "POST /videos/resolve", json={"platform": "youtube", "platform_video_id": f"c{uuid.uuid4().hex[:10]}", "media_variant": "", "post_id": None, "duration_ms": 3600000,
                   "probe": {"is_live": False, "playable": "ok", "captions_known": True, "caption_tracks": [{"lang": "en", "kind": "manual"}] if kind == "captions" else []}})).json()["video"]["id"]
            pid = {p["purpose"]: p["id"] for p in (await s.call("GET", "/model-profiles", "GET /model-profiles")).json()["items"]}
            body = {"video_id": vid, "source_language": "en", "target_language": "zh", "domain": {"id": "general", "custom_text": None}, "translation_profile_id": pid["translation"],
                    "source_path": "human_caption" if kind == "captions" else "audio", "initial_position_ms": 0}
            if kind == "audio":
                body["asr_profile_id"] = pid["asr"]
                body["audio_upload"] = "segments"  # ISS-181 S3：插件切好、压好一段段地传
            r = await s.call("POST", "/jobs", "POST /jobs", json=body, headers={"Idempotency-Key": str(uuid.uuid4())})
            if r is None or r.status_code not in (200, 201):
                return False
            s.job, s.version = r.json()["job"]["id"], r.json()["job"]["version_id"]
            return True

        async def cancel(s: SimUser) -> bool:
            r = await s.call("POST", f"/jobs/{s.job}/cancel", "POST /jobs/{id}/cancel")
            return r is not None and r.status_code == 200

        # 每人一个等声音的任务（没有声音时处理程序几乎不动）。逐个建：几百个请求同一时刻到达会卡住后端（ISS-184），插件不会这样发
        for s in sims:
            await create(s, "audio")
        idle0 = time.time()
        await asyncio.sleep(IDLE_S)
        result.append({"name": "idle", "t0": idle0, "t1": time.time(), "ok": 0})
        n, rate, sec = len(sims), cc["rate_per_s"], cc["seconds"]
        total = rate * sec

        async def playback(i: int) -> bool:
            s = sims[i % n]
            r = await s.call("POST", f"/jobs/{s.job}/playback", "POST /jobs/{id}/playback", json={"position_ms": (i // n) * 1000, "rate": 1, "epoch": int(time.time() * 1000)})
            return r is not None and r.status_code == 200

        async def snapshot(i: int) -> bool:
            s = sims[i % n]
            r = await s.call("GET", f"/jobs/{s.job}/snapshot", "GET /jobs/{id}/snapshot")
            return r is not None and r.status_code == 200

        async def watch(i: int) -> bool:
            s = sims[i % n]
            r = await s.call("POST", "/usage/watch", "POST /usage/watch", json={"report_id": str(uuid.uuid4()), "items": [{"version_id": s.version, "seconds": 15}]})
            return r is not None and r.status_code == 200

        idle = mean_cpu(samples(out), idle0, result[0]["t1"]) | {"audio_used": mean_audio(samples(out), idle0, result[0]["t1"])}

        async def drain(p: dict) -> None:
            """等上一项留下的工作做完（处理程序 CPU 回到空闲底数附近、临时声音回到空闲时的量）再测下一项（独立审查高-1）"""
            t, deadline = time.time(), time.time() + cc["drain_max_s"]
            while time.time() < deadline:
                await asyncio.sleep(2)
                last = [r for r in samples(out) if r["t"] > t][-5:]
                if len(last) == 5 and all(r["cpu"]["worker"] <= idle["worker"] + cc["drain_margin_pct"] and r["audio_used"] <= idle["audio_used"] + cc["drain_audio_bytes"] for r in last):
                    break
            rows = samples(out)
            p["drained_at"] = time.time()
            p["drain"] = {"waited_s": round(p["drained_at"] - t, 1), "worker_cpu": rows[-1]["cpu"]["worker"], "audio_used": rows[-1]["audio_used"], "timeout": time.time() >= deadline}

        async def settle() -> None:
            """取底数前先安静一会儿：前面的准备动作（停任务、换令牌）不算进底数（复核后第二次重测发现）"""
            await asyncio.sleep(BASELINE_S + 2 * EDGE_S + 1)

        for name, fn in (("playback", playback), ("snapshot", snapshot), ("watch", watch)):
            await settle()
            t0, t1, ok = await paced(total, rate, fn)
            result.append({"name": name, "t0": t0, "t1": t1, "ok": ok})
            await drain(result[-1])
        for s in sims:
            await cancel(s)
        crate = cc["create_rate_per_s"]

        async def create_cancel(i: int) -> bool:
            s = sims[i % n]
            return await create(s, "audio") and await cancel(s)

        async def create_upload_cancel(i: int) -> bool:
            s = sims[i % n]
            if not await create(s, "captions"):
                return False
            r = await s.call("POST", f"/jobs/{s.job}/source-track", "POST /jobs/{id}/source-track", json={"platform": "youtube", "language": "en", "kind": "manual", "auto_translated": False, "label": "English", "cues": cues})
            return r is not None and r.status_code == 200 and await cancel(s)

        # 同一人同时只能有一个进行中的任务：每秒 crate 次、轮流用 n 个人，n / crate 秒后才轮回同一人
        for name, fn in (("create_cancel", create_cancel), ("create_upload_cancel", create_upload_cancel)):
            await settle()
            t0, t1, ok = await paced(crate * sec, crate, fn)
            result.append({"name": name, "t0": t0, "t1": t1, "ok": ok})
            await drain(result[-1])
        for s in sims:
            await create(s, "audio")
        conns = cc["sse_connections"]
        stop = asyncio.Event()

        async def hold(s: SimUser) -> None:
            async with client.stream("GET", f"/jobs/{s.job}/events", headers={"authorization": f"Bearer {s.access}"}, timeout=httpx.Timeout(None, connect=10)) as r:
                async for _ in r.aiter_lines():
                    if stop.is_set():
                        return

        for s in sims:
            await s._refresh()  # 先逐个换好令牌，再一起开连接
        await settle()
        base_t1 = time.time()  # 推送连接一项的底数取到这里（连接打开之前；独立审查复核中-B）
        tasks = []
        for i in range(conns):  # 每秒开 50 条（不制造同一时刻的高峰，ISS-184）
            tasks.append(asyncio.create_task(hold(sims[i % n])))
            await asyncio.sleep(0.02)
        await asyncio.sleep(10)
        t0 = time.time()
        await asyncio.sleep(sec)
        result.append({"name": "sse_idle", "t0": t0, "t1": time.time(), "ok": sum(1 for t in tasks if not t.done()), "connections": conns, "base_t1": base_t1})
        stop.set()
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        await drain(result[-1])
        # 上传声音放最后，人数降到处理程序跟得上（独立审查高-1）。像插件一样边传边每 audio_position_s 秒报一次播放位置
        # （后端只处理播放位置往后一段之内的声音），传完报“采集结束”，等这些任务真正处理完（进入结束状态）再算（复核高-A）
        m, pos_every = cc["audio_users"], cfg["audio_position_s"]
        ua = sims[:m]

        # ISS-181 S3：插件切好、压好的段（边看边录，这一段播完才传）；每 pos_every 秒报一次位置
        uploaded = [0.0]

        async def one_user(s: SimUser, t0: float) -> int:
            n, nxt_pos = 0, pos_every
            for seg in s._timeline():
                end_s = seg["end"] / 16000
                if end_s > sec:
                    break
                while nxt_pos <= end_s:
                    await asyncio.sleep(max(0.0, t0 + nxt_pos - time.time()))
                    await s.call("POST", f"/jobs/{s.job}/playback", "POST /jobs/{id}/playback", json={"position_ms": nxt_pos * 1000, "rate": 1, "epoch": int(time.time() * 1000)})
                    nxt_pos += pos_every
                await asyncio.sleep(max(0.0, t0 + end_s - time.time()))
                if await s._upload("c", 1, seg, asyncio.Event()):
                    n += 1
                    uploaded[0] += (seg["end"] - seg["start"]) / 16000
            return n

        await settle()
        t0 = time.time()
        ok = sum(await asyncio.gather(*(one_user(s, t0) for s in ua)))
        t1 = time.time()
        for s in ua:
            await s.call("POST", f"/jobs/{s.job}/capture-end", "POST /jobs/{id}/capture-end", json={"reason": "ended"})
        statuses = await until_ended(ua, cc["drain_max_s"])
        done_t = time.time()
        models = {f"load-u{s.i:04d}-asr" for s in ua}
        processed = sum(c.get("audio_s") or 0 for c in calls(out) if c["model"] in models and c["kind"] == "asr" and c["outcome"] == "ok" and c["start"] >= t0 - 5)
        result.append({"name": "audio_chunk", "t0": t0, "t1": t1, "ok": ok, "users": m, "drained_at": done_t, "uploaded_s": round(uploaded[0], 1), "processed_audio_s": processed, "upload_unit": "segment",
                       "job_statuses": statuses, "drain": {"waited_s": round(done_t - t1, 1), "timeout": any(v["status"] not in ENDED for v in statuses.values())}})
        await drain({})
        # 有待处理的声音时处理程序的空转（复核高-A 建议单列；不是每秒声音的单价）：k 个新任务各快速传 2 × 预读窗口的声音、
        # 不报播放位置（后端只处理到窗口为止），等能处理的处理完、模型调用停下后量一段；必须在任务因“这么久没有声音也没有心跳”
        # 自动结束（worker/audio.py LOST_S）之前量完
        k_jobs, win = cc["pending_users"], cfg["prefetch_s"]
        up = sims[m : m + k_jobs]
        for s in up:  # 这几人还有前面建的等声音的任务：先停掉（每人同时只能有一个进行中的任务）
            await cancel(s)
            await create(s, "audio")
        await settle()
        base_t1 = time.time()
        for s in up:
            for seg in s._timeline():
                if seg["end"] > 2 * win * 16000:
                    break
                await s._upload("b", 1, seg, asyncio.Event())
        last_upload = time.time()
        quiet = await calls_quiet(out, cc["idle_quiet_s"], LOST_S)
        t0 = time.time()
        await asyncio.sleep(sec)
        t1 = time.time()
        alive = await until_ended(up, 0)
        result.append({"name": "pending_idle", "t0": t0, "t1": t1, "ok": 0, "jobs": k_jobs, "base_t1": base_t1, "quiet_wait_s": quiet,
                       "audio_used": samples(out)[-1]["audio_used"], "before_lost": t1 < last_upload + LOST_S,
                       "jobs_still_active": sum(1 for v in alive.values() if v["status"] not in ENDED)})
        for s in sims:
            await cancel(s)
    rec.flush()
    return result


BASELINE_S = 6  # 每一项的底数：它开始前这么多秒的平均（前一项留下的工作已做完，见 drain）


def costs(out: Path, ph: list[dict], cfg: dict) -> dict:
    """每一项的底数用它开始前 BASELINE_S 秒的读数（各项之间任务状态不同，例如停掉 100 个等声音的任务后处理程序空转变少，
    只用开头一次的空闲底数会算出负数）。后端服务、数据库按施加期间的平均扣底数；处理程序按从这一项开始到它留下的工作做完
    多用的 CPU 合计（独立审查高-1）；推送连接按每条每分钟"""
    rows = samples(out)
    out_rows = {"idle_cpu_percent": mean_cpu(rows, ph[0]["t0"], ph[0]["t1"])}
    for p in ph[1:]:
        bt = p.get("base_t1", p["t0"])  # 推送连接、空转两项：底数取在打开连接 / 上传声音之前
        base = mean_cpu(rows, bt - BASELINE_S - EDGE_S, bt + EDGE_S)  # mean_cpu 两头各去 EDGE_S，这里正好取 bt 之前 BASELINE_S 秒
        m = mean_cpu(rows, p["t0"], p["t1"])
        dur = p["t1"] - p["t0"]
        extra = {g: (m[g] - base[g]) if m[g] is not None and base[g] is not None else None for g in GROUPS}
        common = {"extra_cpu_percent": extra, "baseline_cpu_percent": base, "samples": m["samples"], "drain_after": p.get("drain")}
        if p["name"] == "sse_idle":
            per = {g: (extra[g] / 100 * 1000 * 60 / p["connections"]) if extra[g] is not None else None for g in GROUPS}  # 每条连接每分钟
            out_rows[p["name"]] = {"connections_alive": p["ok"], "cpu_ms_per_connection_minute": per, **common}
            continue
        if p["name"] == "pending_idle":
            per = {g: (extra[g] / 100 * 1000 / p["jobs"]) if extra[g] is not None else None for g in GROUPS}  # 每个任务每秒
            out_rows[p["name"]] = {"jobs": p["jobs"], "cpu_ms_per_job_second": per, "quiet_wait_s": p["quiet_wait_s"], "audio_used": p["audio_used"],
                                   "before_lost": p.get("before_lost"), "jobs_still_active": p.get("jobs_still_active"), **common}
            continue
        rate = p["ok"] / dur if dur > 0 else 0
        # ISS-181 S3：上传的是插件切好的段（一段约几秒），后端服务与数据库按上传的每秒声音算（与 S0 / S2 的“每包 1 秒”同一单位）；
        # 以前按请求数除，一段算成了一秒，偏大约 4 倍（S3 复量发现）
        unit_rate = p["uploaded_s"] / dur if p.get("upload_unit") == "segment" and dur > 0 else rate
        per = {g: (extra[g] / 100 * 1000 / unit_rate) if extra[g] is not None and unit_rate else None for g in ("api", "db")}
        worker_ms = L.integrate_extra(rows, p["t0"], p.get("drained_at", p["t1"]), base, "worker")
        units = p.get("processed_audio_s", p["ok"])  # 上传声音：按实际识别了的秒数除（复核高-A）
        per["worker"] = worker_ms / units if units else None
        # 合计：处理程序为负（不参与的几项里的测量误差）时按 0 计（复核低-D）
        per["total"] = (per["api"] or 0) + (per["db"] or 0) + max(per["worker"] or 0, 0)
        out_rows[p["name"]] = {"ok": p["ok"], "seconds": round(dur, 1), "rate_per_s": round(rate, 2), "cpu_ms_per_request": per,
                               "worker_window_s": round(p.get("drained_at", p["t1"]) - p["t0"], 1), "users": p.get("users"),
                               "uploaded_s": p.get("uploaded_s"), "processed_audio_s": p.get("processed_audio_s"), "job_statuses": p.get("job_statuses"), **common}
    return out_rows


def recost(d: Path, cfg: dict) -> None:
    """按保存的各项时间与采样重新计算（不重测）；语音检测与各项时间原样保留"""
    res = json.loads((d / "cpu_cost.json").read_text())
    new = costs(d, res["phases"], cfg)
    keep = {k: v for k, v in res.items() if k.startswith("vad") or k in ("phases", "upload_unit")}  # S3：上传单位也原样保留
    (d / "cpu_cost.json").write_text(json.dumps(new | keep, ensure_ascii=False, indent=2))
    print(json.dumps({k: v.get("cpu_ms_per_request", v.get("cpu_ms_per_connection_minute")) for k, v in new.items() if isinstance(v, dict) and k != "idle_cpu_percent"}, ensure_ascii=False))


def vad_bench(cfg: dict) -> float:
    paths = ["/repo/" + p for p in cfg["samples"]["audio"]]
    return float(sh("docker", "exec", "-w", "/tmp", NAME, "/venv/bin/python", "-c", VAD_BENCH, str(cfg["cpu_cost"]["vad_seconds"]), *paths).strip())


def vad_into(d: Path, cfg: dict) -> None:
    """只重测语音检测，写回已有的 cpu_cost.json（原值留在 vad_first_method 字段旁注明作废原因）"""
    out = d / "vad-rerun"
    out.mkdir(exist_ok=False)
    sh("sh", STACK, "down")
    sh("sh", STACK, "up", str(out))
    try:
        v = vad_bench(cfg)
    finally:
        sh("sh", STACK, "down", check=False)
    res = json.loads((d / "cpu_cost.json").read_text())
    res["vad_first_value_discarded"] = res.get("vad_cpu_ms_per_audio_second")
    res["vad_first_value_reason"] = "第一次测量每次从头取越来越长的一段，复制开销算了进去，偏高"
    res["vad_cpu_ms_per_audio_second"], res["vad_method"] = v, VAD_METHOD
    (d / "cpu_cost.json").write_text(json.dumps(res, ensure_ascii=False, indent=2))
    print(v)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out")
    ap.add_argument("--quick", action="store_true")
    ap.add_argument("--vad-into", help="只重测语音检测，写回这个结果目录的 cpu_cost.json")
    ap.add_argument("--recost", help="按这个结果目录保存的采样重新计算单项成本（不重测）")
    args = ap.parse_args()
    cfg = load_config()
    if args.vad_into:
        vad_into(Path(args.vad_into), cfg)
        return
    if args.recost:
        recost(Path(args.recost), cfg)
        return
    if args.quick:
        cfg["cpu_cost"].update(seconds=10, vad_seconds=60)
    out = Path(args.out) if args.out else RUNS / f"cpu-cost{'-quick' if args.quick else ''}-{datetime.now():%Y%m%d-%H%M%S}"
    out.mkdir(parents=True, exist_ok=False)
    (out / "provenance.json").write_text(json.dumps(provenance(args), ensure_ascii=False, indent=2))  # 来历（PLAN-026-v2 修订 2，与 run.py 共用）
    health = {"before": dev_health()}
    meta = {"complete": False, "level": "cpu-cost", "quick": args.quick, "cpu_cost": cfg["cpu_cost"]}
    (out / "meta.json").write_text(json.dumps(meta))
    sh("sh", STACK, "down")
    print(sh("sh", STACK, "up", str(out)).strip())
    try:
        n = cfg["cpu_cost"]["users"]
        print(sh("docker", "exec", "-w", "/tmp", NAME, "/venv/bin/python", "/repo/tests/load/seed.py", str(n), "/out/users.json").strip())
        users = json.loads((out / "users.json").read_text())
        sh("docker", "exec", "-d", "-w", "/tmp", NAME, "/venv/bin/python", "/repo/tests/load/sampler.py", "/out/samples.jsonl")
        time.sleep(3)
        ph = asyncio.run(phases(out, cfg, users))
        (out / "stop-sampler").touch()
        time.sleep(2)
        res = costs(out, ph, cfg)
        # ISS-181 S3：语音检测在插件（用户浏览器）里做，后端不做；用户电脑的检测用时另在插件实测（报告第 S3-Q6 第 5 条）
        res["vad_cpu_ms_per_audio_second"], res["vad_method"] = 0.0, "S3 起语音检测在插件（用户浏览器），后端不做"
        res["upload_unit"] = "segment"
        res["phases"] = ph
        (out / "cpu_cost.json").write_text(json.dumps(res, ensure_ascii=False, indent=2))
        meta["complete"] = True
        (out / "meta.json").write_text(json.dumps(meta))
    finally:
        health["after"] = dev_health()
        (out / "dev_health.json").write_text(json.dumps(health, ensure_ascii=False))
        sh("sh", STACK, "down", check=False)
    print(out)


if __name__ == "__main__":
    main()
