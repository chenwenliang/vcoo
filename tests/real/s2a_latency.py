"""S2a 真实识别 + 翻译的“字幕迟到”测量（用样本，不访问 YouTube / X）：改造前（baseline）与改造后（after）用同一脚本、同一批样本对比。

- 样本：spikes/m0/data/ref/ 下 M0 保存的视频声音（16 kHz 单声道）。ted（TED 220 秒，有人工字幕）、nasa（X NASA 89 秒，有背景音乐，有人工字幕）、
  fin（金融英语 87 秒）、long（拼接样本：ted + fin + nasa + ted，约 616 秒，只用于看迟到是否越积越多）。
- 模拟“插件边看边录”：按 1 倍速实时上传，每 1 秒一包（第 k 包在开始后 k+1 秒发出，与插件录满 1 秒才发相同）；每秒上报一次播放位置。
- 账户：用户账户 test-account@example.com（用户 2026-10-11 同意“用你的账户跑”）：识别为该账户配置的 Groq，翻译为该账户的翻译服务。
  样本视频建在专用记录上（platform_video_id 以 s2a-sample- 开头），不碰用户已有的字幕；测试结束用 `cleanup` 删除。运行时该账户不能有进行中的任务。
- 迟到：每句译文第一次可见（已定稿、有译文）的时刻，减去“播放到这句开始”的时刻（开始后 start_ms 毫秒）。≤0 表示开始说话时字幕已准备好。
  另记相对句末的迟到、超过 15 秒（浮窗不再补播）的句数、前后两半的 P90（看是否越积越多）。
- 依赖：本机 API 与处理程序为真实模型连接（健康检查 simulated=false）。会产生费用（用量记录按任务统计，写入结果）。
用法（在 services/backend 下）：
  .venv/bin/python ../../tests/real/s2a_latency.py run baseline ted nasa fin long
  .venv/bin/python ../../tests/real/s2a_latency.py cleanup
结果：docs/m2/S2a/real/<标签>/<样本>.json
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import statistics
import sys
import threading
import time
import uuid
import wave
from pathlib import Path

import httpx
from sqlalchemy import delete, func, select

from vco.app import audio, jobs
from vco.db import session_scope
from vco.models import AsrSegment, Job, LibraryItem, ModelProfile, ShareGrant, SourceTrack, SubtitleVersion, TranslatedCue, UsageRecord, User, Video, WatchProgress

ROOT = Path(__file__).resolve().parents[2]
REF = ROOT / "spikes" / "m0" / "data" / "ref"
OUT = ROOT / "docs" / "m2" / "S2a" / "real"
EMAIL = os.environ.get("S2A_EMAIL", "test-account@example.com")  # WhisperX 真实测试用测试账户 f07-real@example.com（PLAN-004-v3-ASR-WhisperX Q2）
TARGET, DOMAIN = "zh-Hans", "general"
PREFIX = "s2a-sample-"
SAMPLES = {"ted": ["RcGyVTAoXEU.wav"], "nasa": ["xnasa16.wav"], "fin": ["fin.wav"], "long": ["RcGyVTAoXEU.wav", "fin.wav", "xnasa16.wav", "RcGyVTAoXEU.wav"]}
TERMINAL = ("completed", "partial", "failed", "cancelled", "blocked_configuration")


def load(name: str) -> bytes:
    out = bytearray()
    for f in SAMPLES[name]:
        with wave.open(str(REF / f)) as w:
            assert w.getframerate() == 16000 and w.getnchannels() == 1 and w.getsampwidth() == 2
            out += w.readframes(w.getnframes())
    return bytes(out)


def sample_video(db, name: str, duration_ms: int) -> Video:
    vid = PREFIX + name
    v = db.scalars(select(Video).where(Video.platform == "youtube", Video.platform_video_id == vid)).first()
    if v is None:
        from vco.ids import new_id

        v = Video(id=new_id("vid"), platform="youtube", platform_video_id=vid, media_variant="", canonical_url=f"https://example.invalid/{vid}", duration_ms=duration_ms)
        db.add(v)
        db.flush()
    return v


def pct(xs: list[float], p: float) -> float | None:
    if not xs:
        return None
    s = sorted(xs)
    return round(s[min(len(s) - 1, max(0, int(round(p * (len(s) - 1)))))], 2)


def run(label: str, name: str) -> dict:
    pcm = load(name)
    dur_ms = len(pcm) // 32
    with session_scope() as db:
        user = db.scalars(select(User).where(User.email == EMAIL)).one()
        if db.scalar(select(func.count()).select_from(Job).where(Job.owner_id == user.id, Job.status.in_(("created", "probing", "awaiting_capture", "running", "waiting_input", "blocked_configuration")))):
            raise SystemExit("该账户有进行中的任务，先结束它再测")
        tr = db.scalars(select(ModelProfile).where(ModelProfile.owner_id == user.id, ModelProfile.purpose == "translation")).one()
        asr = db.scalars(select(ModelProfile).where(ModelProfile.owner_id == user.id, ModelProfile.purpose == "asr")).one()
        video = sample_video(db, name, dur_ms)
        req = jobs.JobCreate(video_id=video.id, source_language="auto", target_language=TARGET, domain=jobs.DomainInput(id=DOMAIN), translation_profile_id=tr.id, asr_profile_id=asr.id, source_path="audio", force_regenerate=True, video_meta=jobs.VideoMeta(title=f"S2a 样本 {name}"))
        res, _ = jobs.create_job(db, user.id, f"s2a-{uuid.uuid4()}", req)
        job_id, user_id, asr_model, tr_model = res["job"]["id"], user.id, asr.model, tr.model
    t_wait = time.time()
    while True:
        with session_scope() as db:
            st = db.get(Job, job_id).status
        if st not in ("created", "probing"):
            break
        if time.time() - t_wait > 60:
            raise SystemExit(f"{name}: 处理程序没有领取任务（状态 {st}）")
        time.sleep(0.3)
    if st != "awaiting_capture":
        raise SystemExit(f"{name}: 任务状态 {st}")

    seen: dict[str, tuple[float, int, int]] = {}
    stop = threading.Event()

    def watch(version_id: str) -> None:
        while not stop.is_set():
            with session_scope() as db:
                for cid, s, e in db.execute(select(TranslatedCue.cue_id, TranslatedCue.start_ms, TranslatedCue.end_ms).where(TranslatedCue.version_id == version_id, TranslatedCue.finalized.is_(True), TranslatedCue.target_text != "")).all():
                    if cid not in seen:
                        seen[cid] = (time.time(), s, e)
            stop.wait(0.25)

    with session_scope() as db:
        version_id = db.get(Job, job_id).version_id
    th = threading.Thread(target=watch, args=(version_id,), daemon=True)
    th.start()
    t0 = time.time()
    frame = 48_000
    n_chunks = (len(pcm) + 31_999) // 32_000
    for k in range(n_chunks):
        part = pcm[k * 32_000 : (k + 1) * 32_000]
        delay = t0 + k + 1 - time.time()
        if delay > 0:
            time.sleep(delay)
        body = audio.ChunkIn(epoch=0, seq=k, start_frame=frame, pcm=base64.b64encode(part).decode(), sha256=hashlib.sha256(part).hexdigest(), anchors=[audio.Anchor(f=frame, m=k * 1000, r=1.0)])
        with session_scope() as db:
            audio.upload_chunk(db, user_id, job_id, body)
            jobs.update_playback(db, user_id, job_id, int((time.time() - t0) * 1000), 1.0, 0)
        frame += len(part) // 2
    with session_scope() as db:
        audio.capture_end(db, user_id, job_id, audio.CaptureEndIn(reason="ended"))
    t_end = time.time()
    while True:
        with session_scope() as db:
            st = db.get(Job, job_id).status
        if st in TERMINAL or time.time() - t_end > 600:
            break
        time.sleep(1)
    time.sleep(0.6)
    stop.set()
    th.join()

    late_start = [round(w - (t0 + s / 1000), 2) for w, s, _ in seen.values()]
    late_end = [round(w - (t0 + e / 1000), 2) for w, _, e in seen.values()]
    half = dur_ms / 2
    first = [round(w - (t0 + s / 1000), 2) for w, s, _ in seen.values() if s < half]
    second = [round(w - (t0 + s / 1000), 2) for w, s, _ in seen.values() if s >= half]
    with session_scope() as db:
        job = db.get(Job, job_id)
        segs = dict(db.execute(select(AsrSegment.status, func.count()).where(AsrSegment.job_id == job_id).group_by(AsrSegment.status)).all())
        use = {op: db.execute(select(func.count(), func.coalesce(func.sum(UsageRecord.audio_ms), 0), func.coalesce(func.sum(UsageRecord.tokens_in), 0), func.coalesce(func.sum(UsageRecord.tokens_out), 0), func.count().filter(UsageRecord.outcome != "ok")).where(UsageRecord.job_id == job_id, UsageRecord.operation == op)).one() for op in ("asr", "translate")}
        total = db.scalar(select(func.count()).select_from(TranslatedCue).where(TranslatedCue.version_id == version_id))
        status = job.status
    return {
        "label": label,
        "sample": name,
        "files": SAMPLES[name],
        "environment": f"真实（本机开发服务；识别 {asr_model}，翻译 {tr_model}；样本声音按 1 倍速实时上传，模拟边看边录）",
        "run_at": time.strftime("%Y-%m-%dT%H:%M:%S%z", time.localtime(t0)),
        "job_id": job_id,
        "version_id": version_id,
        "status": status,
        "audio_s": round(dur_ms / 1000, 1),
        "cues_total": total,
        "cues_seen": len(seen),
        "late_start_s": {"median": pct(late_start, 0.5), "p90": pct(late_start, 0.9), "max": max(late_start) if late_start else None, "ready_at_start": sum(1 for x in late_start if x <= 0), "over_15s": sum(1 for x in late_start if x > 15)},
        "late_end_s": {"median": pct(late_end, 0.5), "p90": pct(late_end, 0.9)},
        "first_half_p90_s": pct(first, 0.9),
        "second_half_p90_s": pct(second, 0.9),
        "segments": segs,
        "asr_calls": use["asr"][0],
        "asr_audio_s": round(float(use["asr"][1]) / 1000, 1),
        "translate_calls": use["translate"][0],
        "tokens_in": int(use["translate"][2]),
        "tokens_out": int(use["translate"][3]),
        "failed_calls": use["asr"][4] + use["translate"][4],
        "per_cue": sorted([{"start_ms": s, "end_ms": e, "late_start_s": round(w - (t0 + s / 1000), 2)} for w, s, e in seen.values()], key=lambda x: x["start_ms"]),
    }


def cleanup() -> None:
    """删除 s2a-sample- 专用视频上的全部测试记录（任务、字幕版本、资料库条目、原文轨道、视频）。用量记录保留（费用证据），只解除与任务的关联。"""
    with session_scope() as db:
        vids = db.scalars(select(Video.id).where(Video.platform_video_id.like(PREFIX + "%"))).all()
        if not vids:
            print("没有需要删除的样本记录")
            return
        jids = db.scalars(select(Job.id).where(Job.video_id.in_(vids))).all()
        if db.scalar(select(func.count()).select_from(Job).where(Job.id.in_(jids), Job.status.not_in(TERMINAL))):
            raise SystemExit("还有进行中的样本任务，等它结束再删")
        vers = db.scalars(select(SubtitleVersion.id).where(SubtitleVersion.video_id.in_(vids))).all()
        db.execute(UsageRecord.__table__.update().where(UsageRecord.job_id.in_(jids)).values(job_id=None))
        db.execute(delete(LibraryItem).where(LibraryItem.video_id.in_(vids)))
        db.execute(delete(WatchProgress).where(WatchProgress.video_id.in_(vids)))
        db.execute(delete(ShareGrant).where(ShareGrant.version_id.in_(vers)))
        db.execute(delete(Job).where(Job.id.in_(jids)))
        db.execute(delete(TranslatedCue).where(TranslatedCue.version_id.in_(vers)))
        db.execute(delete(SubtitleVersion).where(SubtitleVersion.id.in_(vers)))
        db.execute(delete(SourceTrack).where(SourceTrack.video_id.in_(vids)))
        db.execute(delete(Video).where(Video.id.in_(vids)))
        print(f"已删除：视频 {len(vids)}、任务 {len(jids)}、字幕版本 {len(vers)}")


def main() -> None:
    args = sys.argv[1:]
    if args[:1] == ["cleanup"]:
        cleanup()
        return
    if len(args) < 3 or args[0] != "run":
        raise SystemExit(__doc__)
    label, names = args[1], args[2:]
    r = httpx.get("http://127.0.0.1:8700/api/v1/health").json()
    if r.get("simulated") is not False:
        raise SystemExit(f"开发服务不是真实模式：{r}")
    out = OUT / label
    out.mkdir(parents=True, exist_ok=True)
    for name in names:
        if (out / f"{name}.json").exists():
            print(f"跳过 {name}：已有结果（避免重复收费）")
            continue
        print(f"== {label} {name}", flush=True)
        res = run(label, name)
        (out / f"{name}.json").write_text(json.dumps(res, ensure_ascii=False, indent=2) + "\n")
        print(json.dumps({k: v for k, v in res.items() if k != "per_cue"}, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
