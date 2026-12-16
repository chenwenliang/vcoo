"""F09.2 真实中途重启实测（PLAN-004-v4-F09.2 第七节；不访问 YouTube / X）。

- 样本：spikes/m0/data/ref/RcGyVTAoXEU.wav（TED 前 220 秒），按播放速度（1 倍）每 1 秒一包上传，走本机开发服务的真实后台流程
  （测试账户 f07-real@example.com：识别 whisper-1、翻译 gpt-5.4-mini，会产生少量费用）。
- 中途 ① 第 70 秒：正常重启处理程序（停止信号 → 等它做完手上的调用退出 → 启动新的）；
       ② 第 150 秒：等它手上有在途调用时强制结束（SIGKILL，模拟崩溃），随即启动新的（像服务管理器那样）。
- 记录：每次重启后多久出现下一句字幕（停顿）、崩溃时在途的工作何时被收回、缺句（识别缺口 / 未翻译）、
  每段识别调用次数（核对不重复收费）、结束后临时声音目录与删除记录。
- 像插件那样每秒报告播放位置（后台只处理播放位置往后 30 秒以内的声音，S2a）。
- 依赖：本机 API 与处理程序为真实模型连接（健康检查 simulated=false）。处理程序按心跳表找（只看开发数据库，不碰浏览器测试的服务）。
- 结果：docs/m2/F09.2/evidence/real/restart.json（results 为四种结果之一，报告由 scripts/report-evidence.mjs 生成）。
用法（在 services/backend 下）：.venv/bin/python ../../tests/real/f09_2_restart.py
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import signal
import subprocess
import sys
import threading
import time
import uuid
import wave
from pathlib import Path

import httpx
from sqlalchemy import func, select, text

sys.path.insert(0, str(Path(__file__).resolve().parent))
from f07_3_samples import EMAIL, REF, ensure_asr  # noqa: E402

from vco.app import audio, jobs  # noqa: E402
from vco.db import session_scope  # noqa: E402
from vco.models import AsrSegment, Job, ModelProfile, SubtitleVersion, TemporaryAsset, TranslatedCue, UsageRecord, User, Video, WorkerHeartbeat, WorkItem  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
BACKEND = ROOT / "services" / "backend"
OUT = ROOT / "docs" / "m2" / "F09.2" / "evidence" / "real"
LOG = ROOT / ".dev-logs" / "worker.log"
GRACEFUL_AT, CRASH_AT = 70, 150
STALL_LIMIT_S = 10.0  # ① 停顿上限
RECLAIM_LIMIT_S = 40.0  # ② Plan“约 30 秒”：判定从最后一次报到算起，理论约 25–30 秒 + 一次安排间隔；判定上限留余量取 40 秒（报告写明）


def live_workers() -> list[str]:
    with session_scope() as db:
        return list(db.scalars(select(WorkerHeartbeat.worker_id).where(WorkerHeartbeat.seen_at > text("now() - interval '10 seconds'"))).all())


def pid_of(worker_id: str) -> int:
    return int(worker_id.split(":")[-2])


CHILDREN: dict[int, subprocess.Popen] = {}


def start_worker() -> str:
    before = set(live_workers())
    with open(LOG, "ab") as f:
        p = subprocess.Popen([str(BACKEND / ".venv" / "bin" / "python"), "-m", "vco.worker.main"], cwd=BACKEND, stdout=f, stderr=subprocess.STDOUT, start_new_session=True)
    CHILDREN[p.pid] = p
    for _ in range(60):
        new = set(live_workers()) - before
        if new:
            return new.pop()
        time.sleep(0.5)
    raise SystemExit("新的处理程序没有报到")


def wait_exit(pid: int, limit: float) -> float:
    t = time.time()
    if pid in CHILDREN:  # 本脚本启动的处理程序：要收尸，否则一直“还在”（第一次实测脚本问题）
        CHILDREN.pop(pid).wait(timeout=limit)
        return time.time() - t
    while time.time() - t < limit:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return time.time() - t
        time.sleep(0.2)
    raise SystemExit(f"处理程序 {pid} 没有在 {limit} 秒内退出")


def leased_by(job_id: str, worker_id: str) -> list[tuple[int, str]]:
    with session_scope() as db:
        return [(i, k) for i, k in db.execute(select(WorkItem.id, WorkItem.kind).where(WorkItem.job_id == job_id, WorkItem.status == "leased", WorkItem.lease_owner.like(f"{worker_id}:%"))).all()]


class Watch(threading.Thread):
    """每 0.5 秒记下已翻译的句数（看字幕何时停顿、何时接上）"""

    def __init__(self, job_id: str):
        super().__init__(daemon=True)
        self.job_id, self.stop, self.points = job_id, threading.Event(), []

    def run(self):
        while not self.stop.is_set():
            with session_scope() as db:
                vid = db.get(Job, self.job_id).version_id
                n = db.scalar(select(func.count()).select_from(TranslatedCue).where(TranslatedCue.version_id == vid, TranslatedCue.target_text != "")) or 0
            self.points.append((time.time(), n))
            self.stop.wait(0.5)

    def next_cue_after(self, t: float) -> float | None:
        base = max((n for at, n in self.points if at <= t), default=0)
        return next((at - t for at, n in self.points if at > t and n > base), None)


def main() -> None:
    os.chdir(BACKEND)
    r = httpx.get("http://127.0.0.1:8700/api/v1/health").json()
    if r.get("simulated") is not False:
        raise SystemExit(f"开发服务不是真实模式：{r}")
    workers = live_workers()
    if len(workers) != 1:
        raise SystemExit(f"开发服务应正好有 1 个处理程序在报到，实际：{workers}")
    asr_id = ensure_asr("whisper-1")
    with wave.open(str(REF / "RcGyVTAoXEU.wav")) as w:
        pcm = w.readframes(w.getnframes())
    with session_scope() as db:
        user = db.scalars(select(User).where(User.email == EMAIL)).one()
        tr = db.scalars(select(ModelProfile).where(ModelProfile.owner_id == user.id, ModelProfile.purpose == "translation")).one()
        video = db.scalars(select(Video).where(Video.platform == "youtube", Video.platform_video_id == "RcGyVTAoXEU")).one()
        req = jobs.JobCreate(video_id=video.id, source_language="auto", target_language="zh-Hans", domain=jobs.DomainInput(id="general"), translation_profile_id=tr.id, asr_profile_id=asr_id, source_path="audio", force_regenerate=True, video_meta=jobs.VideoMeta(title="F09.2 中途重启实测"))
        res, _ = jobs.create_job(db, user.id, f"f092-{uuid.uuid4()}", req)
        job_id, user_id = res["job"]["id"], user.id
    for _ in range(120):
        with session_scope() as db:
            st = db.get(Job, job_id).status
        if st not in ("created", "probing"):
            break
        time.sleep(0.5)
    if st != "awaiting_capture":
        raise SystemExit(f"任务状态 {st}")
    print("任务", job_id)
    watch = Watch(job_id)
    watch.start()
    events: dict = {}

    def controller(t0: float):
        try:
            _controller(t0)
        except BaseException as e:  # noqa: BLE001 - 记下来，不让线程悄悄结束（第一次实测脚本问题）
            events["error"] = f"{type(e).__name__}: {e}"
            print("控制出错", events["error"])

    def _controller(t0: float):
        # ① 正常重启
        time.sleep(max(0, t0 + GRACEFUL_AT - time.time()))
        old = live_workers()[0]
        at = time.time()
        os.kill(pid_of(old), signal.SIGTERM)
        took = wait_exit(pid_of(old), 120)
        new = start_worker()
        events["graceful"] = {"at": at, "old": old, "new": new, "old_exit_s": round(took, 1), "new_ready_s": round(time.time() - at, 1), "old_heartbeat_removed": old not in live_workers() and not _hb_exists(old)}
        print("① 正常重启", events["graceful"])
        # ② 崩溃：等手上有在途调用
        time.sleep(max(0, t0 + CRASH_AT - time.time()))
        cur = new
        inflight = []
        for _ in range(100):
            inflight = leased_by(job_id, cur)
            if inflight:
                break
            time.sleep(0.1)
        at = time.time()
        os.kill(pid_of(cur), signal.SIGKILL)
        wait_exit(pid_of(cur), 10)
        with session_scope() as db:
            asr_inflight = [db.get(WorkItem, i).segment_id for i, k in inflight if k == "asr"]
        nxt = start_worker()
        reclaimed = None
        while time.time() - at < 120:
            if not leased_by(job_id, cur):
                reclaimed = time.time() - at
                break
            time.sleep(0.25)
        events["crash"] = {"at": at, "killed": cur, "new": nxt, "inflight": inflight, "asr_segments_inflight": asr_inflight, "reclaimed_s": round(reclaimed, 1) if reclaimed is not None else None}
        print("② 崩溃", events["crash"])

    t0 = time.time()
    ctl = threading.Thread(target=controller, args=(t0,), daemon=True)
    ctl.start()
    frame = 48_000
    for i in range(0, len(pcm), 32_000):
        part = pcm[i : i + 32_000]
        body = audio.ChunkIn(epoch=0, seq=i // 32_000, start_frame=frame, pcm=base64.b64encode(part).decode(), sha256=hashlib.sha256(part).hexdigest(), anchors=[audio.Anchor(f=frame, m=i // 32, r=1.0)])
        for attempt in range(5):
            try:
                with session_scope() as db:
                    audio.upload_chunk(db, user_id, job_id, body)
                break
            except Exception as e:  # noqa: BLE001 - 上传限速等：稍等再传（与插件一致）
                print("上传重试", type(e).__name__, getattr(e, "code", ""))
                time.sleep(2)
        frame += len(part) // 2
        with session_scope() as db:
            jobs.update_playback(db, user_id, job_id, i // 32, 1.0, 0)  # 播放位置（与插件一样）
        time.sleep(max(0, t0 + (i // 32_000 + 1) - time.time()))  # 1 倍速
    with session_scope() as db:
        audio.capture_end(db, user_id, job_id, audio.CaptureEndIn(reason="ended"))
    ctl.join(timeout=200)
    while True:
        with session_scope() as db:
            st = db.get(Job, job_id).status
        if st in ("completed", "partial", "failed", "cancelled", "blocked_configuration") or time.time() - t0 > 1200:
            break
        time.sleep(2)
    time.sleep(2)
    watch.stop.set()
    watch.join()
    with session_scope() as db:
        job = db.get(Job, job_id)
        ver = db.get(SubtitleVersion, job.version_id)
        segs = db.scalars(select(AsrSegment).where(AsrSegment.job_id == job_id)).all()
        seg_status: dict = {}
        for s in segs:
            seg_status[s.status] = seg_status.get(s.status, 0) + 1
        gaps = [s.id for s in segs if s.status in ("unknown", "failed")]
        over = [s.id for s in segs if s.attempts > 1]
        tcs = db.scalars(select(TranslatedCue).where(TranslatedCue.version_id == ver.id)).all()
        untranslated = sum(1 for c in tcs if not c.target_text.strip())
        asr_calls = db.scalar(select(func.count()).select_from(UsageRecord).where(UsageRecord.job_id == job_id, UsageRecord.operation == "asr")) or 0
        attempted = sum(1 for s in segs if s.attempts >= 1)
        tr_calls = db.scalar(select(func.count()).select_from(UsageRecord).where(UsageRecord.job_id == job_id, UsageRecord.operation == "translate")) or 0
        audio_s = db.scalar(select(func.coalesce(func.sum(UsageRecord.audio_ms), 0)).where(UsageRecord.job_id == job_id, UsageRecord.operation == "asr")) or 0
        tok = db.execute(select(func.coalesce(func.sum(UsageRecord.tokens_in), 0), func.coalesce(func.sum(UsageRecord.tokens_out), 0)).where(UsageRecord.job_id == job_id, UsageRecord.operation == "translate")).one()
        recs = [(a.deleted_at is not None, a.expires_at.isoformat()) for a in db.scalars(select(TemporaryAsset).where(TemporaryAsset.job_id == job_id))]
    g, c = events.get("graceful", {}), events.get("crash", {})
    g_stall = watch.next_cue_after(g["at"]) if g else None
    c_next = watch.next_cue_after(c["at"]) if c else None
    crash_gaps = set(c.get("asr_segments_inflight", []))
    extra_gaps = [x for x in gaps if x not in crash_gaps]
    dir_gone = not audio.audio_dir(job_id).exists()
    out = {
        "run_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "environment": "真实（本机开发服务，OpenAI whisper-1 + gpt-5.4-mini；样本 TED 220 秒，1 倍速上传；不访问 YouTube / X）",
        "job_id": job_id,
        "status": job.status,
        "segments": seg_status,
        "gap_segments": gaps,
        "crash_inflight_asr_segments": sorted(crash_gaps),
        "translated_cues": len(tcs),
        "untranslated_cues": untranslated,
        "asr_calls": asr_calls,
        "asr_segments_attempted": attempted,
        "segments_called_more_than_once": over,
        "translate_calls": tr_calls,
        "asr_audio_s": round(float(audio_s) / 1000, 1),
        "tokens": {"in": int(tok[0]), "out": int(tok[1])},
        "graceful": {k: v for k, v in g.items() if k != "at"} | {"next_cue_s": round(g_stall, 1) if g_stall is not None else None},
        "crash": {k: v for k, v in c.items() if k != "at"} | {"next_cue_s": round(c_next, 1) if c_next is not None else None},
        "temp_audio_dir_deleted": dir_gone,
        "temporary_assets": recs,
    }
    res = [
        {"name": "① 正常重启处理程序：不缺句、停顿 ≤ 10 秒", "result": "通过" if g and g_stall is not None and g_stall <= STALL_LIMIT_S and g.get("old_heartbeat_removed") and not [x for x in gaps if x not in crash_gaps] else "失败", "note": f"重启后 {out['graceful'].get('next_cue_s')} 秒出下一句；旧处理程序 {g.get('old_exit_s')} 秒做完退出、心跳已删除={g.get('old_heartbeat_removed')}"},
        {"name": "② 强制结束处理程序：约 30 秒内收回在途工作，缺句只限崩溃时在识别的段", "result": "通过" if c and c.get("reclaimed_s") is not None and c["reclaimed_s"] <= RECLAIM_LIMIT_S and not extra_gaps else "失败", "note": f"在途 {len(c.get('inflight', []))} 项（识别段 {sorted(crash_gaps)}），{c.get('reclaimed_s')} 秒后收回（上限 {RECLAIM_LIMIT_S:.0f} 秒）；崩溃后 {out['crash'].get('next_cue_s')} 秒出下一句；缺口段 {gaps}"},
        {"name": "任何一段识别不超过 1 次（不重复收费）", "result": "通过" if not over and asr_calls <= attempted and attempted - asr_calls <= len(crash_gaps) else "失败", "note": f"记下用量的识别调用 {asr_calls} 次 / 发出调用的段 {attempted} 个（崩溃时在途的调用没来得及记用量）；超过 1 次的段 {over}"},
        {"name": "结束后临时声音删除并有删除记录", "result": "通过" if dir_gone and recs and all(d for d, _ in recs) else "失败", "note": f"目录已删除={dir_gone}；记录 {len(recs)} 条，均有删除时间={bool(recs) and all(d for d, _ in recs)}"},
        {"name": "未翻译的句子", "result": "通过" if untranslated == 0 and job.status in ("completed", "partial") else "失败", "note": f"任务 {job.status}；已翻译 {len(tcs)} 句，未翻译 {untranslated} 句"},
    ]
    if events.get("error"):
        res.insert(0, {"name": "实测脚本控制", "result": "失败", "note": events["error"]})
    out["results"] = res
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "restart.json").write_text(json.dumps(out, ensure_ascii=False, indent=2, default=str) + "\n")
    print(json.dumps(out, ensure_ascii=False, indent=2, default=str))


def _hb_exists(worker_id: str) -> bool:
    with session_scope() as db:
        return db.get(WorkerHeartbeat, worker_id) is not None


if __name__ == "__main__":
    main()
