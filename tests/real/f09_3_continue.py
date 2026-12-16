"""F09.3 真实样本测试：部分字幕接着做（PLAN-004-v4-F09.3 第五节 5.1、第七节；不访问 YouTube / X）。

- 样本：spikes/m0/data/ref/RcGyVTAoXEU.wav（TED 前 220 秒），走本机开发服务的真实后台流程
  （测试账户 f07-real@example.com：识别 whisper-1、翻译 gpt-5.4-mini，会产生少量费用）。
  为了能判断“整段做完”，样本登记为一个 220 秒的独立测试视频（youtube 编号 vcoF093Ted1，不对应真实网站）。
- 第一次：送 0–60 秒，拖到 140 秒（新的一段）送到 220 秒，关页（capture-end closed）→ 部分字幕。
- 接着做：插件段号、帧号与第一次一样从 0 起算，送 40–160 秒（前后各与已有部分重叠 20 秒），结束。
- 核对：第一次为部分；接着做写进同一份、最终为完整；这次送识别的段都在中间（已有部分识别 0 次）；每段识别不超过 1 次；
  没有重复的句子；全部已翻译；临时声音删除。
- 声音按 1 倍速上传（与插件相同的每秒一包），像插件那样每秒报告播放位置。
- 依赖：本机 API 与处理程序为真实模型连接（健康检查 simulated=false）。
- 结果：docs/m2/F09.3/evidence/real/continue.json（results 为四种结果之一，报告由 scripts/report-evidence.mjs 生成）。
用法（在 services/backend 下）：.venv/bin/python ../../tests/real/f09_3_continue.py
"""

from __future__ import annotations

import base64
import hashlib
import json
import sys
import time
import uuid
import wave
from pathlib import Path

import httpx
from sqlalchemy import func, select

sys.path.insert(0, str(Path(__file__).resolve().parent))
from f07_3_samples import EMAIL, REF, ensure_asr  # noqa: E402

from vco.app import audio, jobs  # noqa: E402
from vco.app import videos as V  # noqa: E402
from vco.config import get_settings  # noqa: E402
from vco.db import session_scope  # noqa: E402
from vco.models import AsrSegment, Job, ModelProfile, SourceCue, SubtitleVersion, TemporaryAsset, TranslatedCue, UsageRecord, User  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "docs" / "m2" / "F09.3" / "evidence" / "real"
VIDEO_ID = "vcoF093Ted1"
DURATION_MS = 220_000
BYTES_PER_S = 32_000
TERMINAL = ("completed", "partial", "failed", "cancelled")


def send(user_id: str, job_id: str, pcm: bytes, epoch: int, frame: int, start_s: int, end_s: int) -> int:
    """按 1 倍速送 [start_s, end_s) 的声音（每秒一包），同时报告播放位置；返回下一帧号"""
    t0 = time.time()
    for k, sec in enumerate(range(start_s, end_s)):
        part = pcm[sec * BYTES_PER_S : (sec + 1) * BYTES_PER_S]
        if not part:
            break
        body = audio.ChunkIn(epoch=epoch, seq=k, start_frame=frame, pcm=base64.b64encode(part).decode(), sha256=hashlib.sha256(part).hexdigest(), anchors=[audio.Anchor(f=frame, m=sec * 1000, r=1.0)])
        for _ in range(5):
            try:
                with session_scope() as db:
                    audio.upload_chunk(db, user_id, job_id, body)
                break
            except Exception as e:  # noqa: BLE001 - 上传限速等：稍等再传（与插件一致）
                print("上传重试", type(e).__name__, getattr(e, "code", ""))
                time.sleep(2)
        frame += len(part) // 2
        with session_scope() as db:
            jobs.update_playback(db, user_id, job_id, sec * 1000, 1.0, epoch)
        time.sleep(max(0, t0 + k + 1 - time.time()))
    return frame


def wait_status(job_id: str, want: tuple[str, ...], limit_s: float) -> str:
    t = time.time()
    while True:
        with session_scope() as db:
            st = db.get(Job, job_id).status
        if st in want or time.time() - t > limit_s:
            return st
        time.sleep(1)


def main() -> None:
    r = httpx.get("http://127.0.0.1:8700/api/v1/health").json()
    if r.get("simulated") is not False:
        raise SystemExit(f"开发服务不是真实模式：{r}")
    asr_id = ensure_asr("whisper-1")
    with wave.open(str(REF / "RcGyVTAoXEU.wav")) as w:
        pcm = w.readframes(w.getnframes())
    with session_scope() as db:
        user = db.scalars(select(User).where(User.email == EMAIL)).one()
        tr = db.scalars(select(ModelProfile).where(ModelProfile.owner_id == user.id, ModelProfile.purpose == "translation")).one()
        video_id = V.resolve(db, get_settings(), V.VideoResolve(platform="youtube", platform_video_id=VIDEO_ID, duration_ms=DURATION_MS))["video"]["id"]
        user_id = user.id

    def create(**over) -> str:
        with session_scope() as db:
            req = jobs.JobCreate(video_id=video_id, source_language="auto", target_language="zh-Hans", domain=jobs.DomainInput(id="general"), translation_profile_id=tr.id, asr_profile_id=asr_id, source_path="audio", video_meta=jobs.VideoMeta(title="F09.3 接着做实测"), **over)
            res, _ = jobs.create_job(db, user_id, f"f093-{uuid.uuid4()}", req)
            return res["job"]["id"]

    t_start = time.time()
    # 第一次：0–60 秒，拖到 140 秒看到结束，关页
    first = create(force_regenerate=True)
    if wait_status(first, ("awaiting_capture",) + TERMINAL, 60) != "awaiting_capture":
        raise SystemExit("第一次任务没有进入等待声音")
    print("第一次", first)
    frame = send(user_id, first, pcm, 0, 48_000, 0, 60)
    send(user_id, first, pcm, 1, frame + 8_000, 140, 220)
    with session_scope() as db:
        audio.capture_end(db, user_id, first, audio.CaptureEndIn(reason="closed"))
    st1 = wait_status(first, TERMINAL, 600)
    with session_scope() as db:
        ver = db.get(Job, first).version_id
        asr_first = db.scalar(select(func.count()).select_from(UsageRecord).where(UsageRecord.job_id == first, UsageRecord.operation == "asr")) or 0
        v1 = db.get(SubtitleVersion, ver).status
    print("第一次结束", st1, v1)
    # 接着做：40–160 秒（段号、帧号与第一次相同，从 0 起算）
    second = create(continue_version_id=ver)
    if wait_status(second, ("awaiting_capture",) + TERMINAL, 60) != "awaiting_capture":
        raise SystemExit("接着做的任务没有进入等待声音")
    print("接着做", second)
    send(user_id, second, pcm, 0, 48_000, 40, 160)
    with session_scope() as db:
        audio.capture_end(db, user_id, second, audio.CaptureEndIn(reason="closed"))
    st2 = wait_status(second, TERMINAL, 600)
    time.sleep(2)
    with session_scope() as db:
        job2 = db.get(Job, second)
        v = db.get(SubtitleVersion, ver)
        segs2 = db.scalars(select(AsrSegment).where(AsrSegment.job_id == second)).all()
        all_segs = db.scalars(select(AsrSegment).where(AsrSegment.version_id == ver)).all()
        sent2 = sorted((s.media_start_ms, s.media_end_ms) for s in segs2 if s.attempts >= 1)
        over = [s.id for s in all_segs if s.attempts > 1]
        asr2 = db.scalar(select(func.count()).select_from(UsageRecord).where(UsageRecord.job_id == second, UsageRecord.operation == "asr")) or 0
        audio2 = db.scalar(select(func.coalesce(func.sum(UsageRecord.audio_ms), 0)).where(UsageRecord.job_id == second, UsageRecord.operation == "asr")) or 0
        audio_all = db.scalar(select(func.coalesce(func.sum(UsageRecord.audio_ms), 0)).where(UsageRecord.job_id.in_((first, second)), UsageRecord.operation == "asr")) or 0
        tr_calls = db.scalar(select(func.count()).select_from(UsageRecord).where(UsageRecord.job_id.in_((first, second)), UsageRecord.operation == "translate")) or 0
        tok = db.execute(select(func.coalesce(func.sum(UsageRecord.tokens_in), 0), func.coalesce(func.sum(UsageRecord.tokens_out), 0)).where(UsageRecord.job_id.in_((first, second)), UsageRecord.operation == "translate")).one()
        cues = db.execute(select(SourceCue.cue_id, SourceCue.start_ms, SourceCue.end_ms).where(SourceCue.track_id == v.source_track_id).order_by(SourceCue.start_ms)).all()
        done = set(db.scalars(select(TranslatedCue.cue_id).where(TranslatedCue.version_id == ver, TranslatedCue.finalized.is_(True))).all())
        recs = [(a.job_id, a.deleted_at is not None) for a in db.scalars(select(TemporaryAsset).where(TemporaryAsset.job_id.in_((first, second))))]
        versions = db.scalar(select(func.count()).select_from(SubtitleVersion).where(SubtitleVersion.owner_id == user_id, SubtitleVersion.video_id == video_id, SubtitleVersion.created_at >= job2.created_at)) or 0
    dup = []
    for i in range(len(cues)):
        for j in range(i + 1, len(cues)):
            a, b = cues[i], cues[j]
            if b[1] >= a[2]:
                break
            ov = min(a[2], b[2]) - max(a[1], b[1])
            if ov >= 0.5 * min(a[2] - a[1], b[2] - b[1]):
                dup.append((a[0], b[0]))
    untranslated = [c[0] for c in cues if c[0] not in done]
    inside = all(s >= 58_000 and e <= 142_000 for s, e in sent2)
    gone = not audio.audio_dir(first).exists() and not audio.audio_dir(second).exists()
    out = {
        "run_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "environment": "真实（本机开发服务，OpenAI whisper-1 + gpt-5.4-mini；样本 TED 220 秒，1 倍速上传；不访问 YouTube / X）",
        "elapsed_s": round(time.time() - t_start),
        "version_id": ver,
        "first": {"job_id": first, "status": st1, "version_status_after": v1, "asr_calls": asr_first},
        "second": {"job_id": second, "status": st2, "mode": job2.mode, "epoch_base": (job2.config_snapshot or {}).get("epoch_base"), "segments_sent": sent2, "asr_calls": asr2, "asr_audio_s": round(float(audio2) / 1000, 1)},
        "version_status": v.status,
        "new_versions_created_by_continue": versions,
        "cues": len(cues),
        "untranslated": untranslated,
        "duplicate_cues": dup,
        "segments_called_more_than_once": over,
        "asr_audio_s_total": round(float(audio_all) / 1000, 1),
        "translate_calls": tr_calls,
        "tokens": {"in": int(tok[0]), "out": int(tok[1])},
        "temporary_assets": recs,
    }
    res = [
        {"name": "第一次（0–60 秒 + 140–220 秒，关页）为部分字幕", "result": "通过" if st1 == "partial" and v1 == "partial" else "失败", "note": f"任务 {st1}，字幕 {v1}"},
        {"name": "接着做写进同一份字幕，最终为完整", "result": "通过" if st2 == "completed" and v.status == "complete" and job2.mode == "fill_gaps" and versions == 0 else "失败", "note": f"接着做任务 {st2}（{job2.mode}），字幕 {v.status}，另建字幕 {versions} 份"},
        {"name": "已有部分识别 0 次：这次送识别的段都在中间（约 60–140 秒）", "result": "通过" if sent2 and inside else "失败", "note": f"这次送识别 {len(sent2)} 段、{round(float(audio2) / 1000, 1)} 秒声音；范围 {sent2[0][0] if sent2 else '-'}–{sent2[-1][1] if sent2 else '-'} 毫秒"},
        {"name": "每段识别不超过 1 次（不重复收费）", "result": "通过" if not over else "失败", "note": f"超过 1 次的段 {over}"},
        {"name": "没有重复的句子、全部已翻译", "result": "通过" if not dup and not untranslated else "失败", "note": f"共 {len(cues)} 句；重复 {len(dup)} 对；未翻译 {len(untranslated)} 句"},
        {"name": "两次的临时声音都已删除并有删除记录", "result": "通过" if gone and recs and all(d for _, d in recs) else "失败", "note": f"目录已删除={gone}；记录 {len(recs)} 条"},
    ]
    out["results"] = res
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "continue.json").write_text(json.dumps(out, ensure_ascii=False, indent=2, default=str) + "\n")
    print(json.dumps(out, ensure_ascii=False, indent=2, default=str))


if __name__ == "__main__":
    main()
