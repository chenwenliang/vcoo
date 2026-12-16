"""F07.3 真实识别 + 翻译（用样本，不访问 YouTube / X）：把 M0 保存的视频声音样本当作插件上传的声音，走后台真实流程。

- 样本：spikes/m0/data/ref/RcGyVTAoXEU.wav（TED 前 220 秒，对照人工字幕 RcGyVTAoXEU.en.json3）、xnasa16.wav（X NASA 89 秒，对照 xnasa.EN.vtt）。
  16 kHz 单声道；按插件的做法每 1 秒一包上传，时间点为“帧号 → 视频毫秒、1 倍速”；为省时间按 2 倍速上传（只影响等待，不影响时间换算）。
- 账户：测试账户 f07-real@example.com。识别用 whisper-1（与翻译同一个 OpenAI 密钥，本脚本在该账户下建好识别配置并做能力测试），翻译用已配置的 gpt-5.4-mini。会产生费用。
  每个账户只有一份识别配置：--capability 测别的模型会临时替换，结束后恢复为 whisper-1。
- 依赖：本机 API 与处理程序为真实模型连接（健康检查 simulated=false）。
- 结果：时间与人工字幕对照（每句识别结果找时间相近、用词重合最多的人工字幕行，比较开始时间），文字与译文抽查；写入 docs/m2/F07.3/real/。
用法（在 services/backend 下）：.venv/bin/python ../../tests/real/f07_3_samples.py ted nasa [--capability gpt-4o-transcribe ...]
"""

from __future__ import annotations

import base64
import hashlib
import json
import re
import statistics
import sys
import time
import uuid
import wave
from pathlib import Path

import httpx
from sqlalchemy import func, select

from vco import security
from vco.app import audio, jobs, profiles
from vco.config import get_settings
from vco.db import session_scope
from vco.models import AsrSegment, Job, ModelProfile, ProviderCredential, SourceCue, SubtitleVersion, TranslatedCue, UsageRecord, User, Video

ROOT = Path(__file__).resolve().parents[2]
REF = ROOT / "spikes" / "m0" / "data" / "ref"
OUT = ROOT / "docs" / "m2" / "F07.3" / "real"
EMAIL = "f07-real@example.com"
TARGET, DOMAIN = "zh-Hans", "general"
SAMPLES = {
    "ted": {"wav": "RcGyVTAoXEU.wav", "ref": "RcGyVTAoXEU.en.json3", "platform": "youtube", "video": "RcGyVTAoXEU", "url": "https://www.youtube.com/watch?v=RcGyVTAoXEU"},
    "nasa": {"wav": "xnasa16.wav", "ref": "xnasa.EN.vtt", "platform": "x", "video": "2107850214744698880", "url": "https://x.com/i/status/2107850292305818006"},
}
SPEED = 2.0  # 后台限速每分钟 150 秒声音


def ref_cues(name: str) -> list[tuple[int, int, str]]:
    p = REF / SAMPLES[name]["ref"]
    if p.suffix == ".json3":
        d = json.loads(p.read_text())
        return [(e["tStartMs"], e["tStartMs"] + e.get("dDurationMs", 0), "".join(s.get("utf8", "") for s in e["segs"]).replace("\n", " ")) for e in d["events"] if e.get("segs")]
    out = []
    for block in p.read_text().split("\n\n"):
        m = re.search(r"(\d+):(\d+):(\d+)\.(\d+) --> (\d+):(\d+):(\d+)\.(\d+)\n(.+)", block, re.S)
        if m:
            g = list(map(int, m.groups()[:8]))
            out.append(((g[0] * 3600 + g[1] * 60 + g[2]) * 1000 + g[3], (g[4] * 3600 + g[5] * 60 + g[6]) * 1000 + g[7], m.group(9).replace("\n", " ")))
    return out


def words(s: str) -> set[str]:
    return set(re.findall(r"[a-z0-9']+", s.lower()))


def timing(asr: list[SourceCue], ref: list[tuple[int, int, str]]) -> dict:
    """每句识别结果：在开始时间 ±5 秒内找用词重合最多的人工字幕行（重合 ≥ 40%），比较开始时间"""
    diffs = []
    for c in asr:
        w = words(c.text)
        if len(w) < 3:
            continue
        best, score = None, 0.0
        for s, e, t in ref:
            if abs(s - c.start_ms) > 5000:
                continue
            rw = words(t)
            if not rw:
                continue
            j = len(w & rw) / len(rw)
            if j > score:
                best, score = (s, e, t), j
        if best and score >= 0.4:
            diffs.append(c.start_ms - best[0])
    if not diffs:
        return {"matched": 0}
    a = sorted(abs(d) for d in diffs)
    return {"matched": len(diffs), "of": len(asr), "median_abs_ms": statistics.median(a), "p90_abs_ms": a[int(len(a) * 0.9) - 1] if len(a) >= 10 else a[-1], "median_signed_ms": statistics.median(diffs)}


def ensure_asr(model: str = "whisper-1") -> str:
    """在测试账户下建好识别配置（与翻译同一个 OpenAI 密钥）并做能力测试；已有且已验证的直接用"""
    settings = get_settings()
    with session_scope() as db:
        user = db.scalars(select(User).where(User.email == EMAIL)).one()
        p = db.scalars(select(ModelProfile).where(ModelProfile.owner_id == user.id, ModelProfile.purpose == "asr", ModelProfile.model == model)).first()
        if p is not None and (p.capabilities or {}).get("asr_timestamps") == "supported":
            return p.id
        tr = db.scalars(select(ModelProfile).where(ModelProfile.owner_id == user.id, ModelProfile.purpose == "translation")).one()
        cred = db.get(ProviderCredential, tr.credential_id)
        key = security.decrypt_secret(settings, user.id, cred.id, cred.endpoint, cred.encrypted_secret, cred.nonce, cred.key_version)
        saved = profiles.save_profile(db, settings, user.id, profiles.ProfileInput(purpose="asr", protocol="openai_compatible", endpoint="https://api.openai.com/v1", model=model, api_key=key))
        pid = saved["id"]
    with session_scope() as db, httpx.Client(timeout=30, follow_redirects=False, trust_env=False) as http:
        user = db.scalars(select(User).where(User.email == EMAIL)).one()
        r = profiles.test_profile(db, settings, user.id, pid, http)
        print(f"能力测试 {model}：{r.get('capabilities')} {r.get('test_error_code') or ''}")
    return pid


def run(name: str, asr_id: str) -> dict:
    spec = SAMPLES[name]
    with wave.open(str(REF / spec["wav"])) as w:
        assert w.getframerate() == 16000 and w.getnchannels() == 1
        pcm = w.readframes(w.getnframes())
    with session_scope() as db:
        user = db.scalars(select(User).where(User.email == EMAIL)).one()
        tr = db.scalars(select(ModelProfile).where(ModelProfile.owner_id == user.id, ModelProfile.purpose == "translation")).one()
        video = db.scalars(select(Video).where(Video.platform == spec["platform"], Video.platform_video_id == spec["video"])).first()
        if video is None:
            raise SystemExit(f"开发数据库里没有这个视频：{spec['video']}")
        req = jobs.JobCreate(video_id=video.id, source_language="auto", target_language=TARGET, domain=jobs.DomainInput(id=DOMAIN), translation_profile_id=tr.id, asr_profile_id=asr_id, source_path="audio", force_regenerate=True, video_meta=jobs.VideoMeta(title=f"F07.3 样本 {name}"))
        res, _ = jobs.create_job(db, user.id, f"f073-{uuid.uuid4()}", req)
        job_id, user_id = res["job"]["id"], user.id
    t_wait = time.time()
    while True:
        with session_scope() as db:
            st = db.get(Job, job_id).status
        if st != "created" and st != "probing":
            break
        if time.time() - t_wait > 60:
            raise SystemExit(f"{name}: 处理程序没有领取任务（状态 {st}）")
        time.sleep(0.5)
    if st != "awaiting_capture":
        raise SystemExit(f"{name}: 任务状态 {st}")
    t0 = time.time()
    frame = 48_000
    for i in range(0, len(pcm), 32_000):
        part = pcm[i : i + 32_000]
        n = len(part) // 2
        body = audio.ChunkIn(epoch=0, seq=i // 32_000, start_frame=frame, pcm=base64.b64encode(part).decode(), sha256=hashlib.sha256(part).hexdigest(), anchors=[audio.Anchor(f=frame, m=i // 32, r=1.0)])
        with session_scope() as db:
            audio.upload_chunk(db, user_id, job_id, body)
        frame += n
        time.sleep(1.0 / SPEED)
    with session_scope() as db:
        audio.capture_end(db, user_id, job_id, audio.CaptureEndIn(reason="ended"))
    return report(name, job_id, t0, len(pcm))


def report(name: str, job_id: str, t0: float | None = None, pcm_len: int | None = None) -> dict:
    """等任务结束后统计（也可只对已完成的任务出报告，不再调用模型）"""
    spec = SAMPLES[name]
    if pcm_len is None:
        with wave.open(str(REF / spec["wav"])) as w:
            pcm_len = w.getnframes() * 2
    t0 = t0 or time.time()
    while True:
        with session_scope() as db:
            st = db.get(Job, job_id).status
        if st in ("completed", "partial", "failed", "cancelled", "blocked_configuration"):
            break
        if time.time() - t0 > 900:
            raise SystemExit(f"{name}: 超时，任务状态 {st}")
        time.sleep(2)
    with session_scope() as db:
        job = db.get(Job, job_id)
        ver = db.get(SubtitleVersion, job.version_id)
        asr = db.scalars(select(SourceCue).where(SourceCue.track_id == ver.source_track_id).order_by(SourceCue.start_ms)).all() if ver.source_track_id else []
        tcs = db.scalars(select(TranslatedCue).where(TranslatedCue.version_id == ver.id).order_by(TranslatedCue.start_ms)).all()
        segs = db.execute(select(AsrSegment.status, func.count()).where(AsrSegment.job_id == job_id).group_by(AsrSegment.status)).all()
        lens = [(s.end_frame - s.start_frame) / 16000 for s in db.scalars(select(AsrSegment).where(AsrSegment.job_id == job_id, AsrSegment.status == "done"))]
        use = {op: db.execute(select(func.count(), func.coalesce(func.sum(UsageRecord.tokens_in), 0), func.coalesce(func.sum(UsageRecord.tokens_out), 0), func.coalesce(func.sum(UsageRecord.audio_ms), 0), func.count().filter(UsageRecord.outcome != "ok")).where(UsageRecord.job_id == job_id, UsageRecord.operation == op)).one() for op in ("asr", "translate")}
        files_left = audio.audio_dir(job_id).exists()
        tm = timing(list(asr), ref_cues(name))
        meta = ver.generation_metadata or {}
        return {
            "name": name,
            "source": f"spikes/m0/data/ref/{spec['wav']}（M0 保存的视频声音，对照 {spec['ref']}）",
            "url": spec["url"],
            "job_id": job_id,
            "version_id": ver.id,
            "status": job.status,
            "audio_s": round(pcm_len / 32000, 1),
            "segments": dict(segs),
            "segment_seconds": {"min": round(min(lens), 1), "median": round(statistics.median(lens), 1), "max": round(max(lens), 1)} if lens else None,
            "asr_cues": len(asr),
            "translated_cues": len(tcs),
            "untranslated": sum(1 for c in tcs if not c.target_text.strip()),
            "failed_cues": int(meta.get("failed_cues", 0)),
            "timing_vs_human": tm,
            "temp_audio_deleted": not files_left,
            "asr_calls": use["asr"][0],
            "asr_audio_s": round(float(use["asr"][3]) / 1000, 1),
            "translate_calls": use["translate"][0],
            "tokens_in": int(use["translate"][1]),
            "tokens_out": int(use["translate"][2]),
            "failed_calls": use["asr"][4] + use["translate"][4],
            "upload_to_done_s": round(time.time() - t0, 1) if pcm_len else None,
            "examples": [{"start_ms": c.start_ms, "end_ms": c.end_ms, "source": c.source_text, "target": c.target_text} for c in tcs[:6]],
        }


def capability(models: list[str]) -> list[dict]:
    out = []
    for m in models:
        pid = None
        try:
            pid = ensure_asr(m)
        except Exception as e:  # noqa: BLE001 - 记录后继续
            out.append({"model": m, "error": type(e).__name__, "detail": str(e)[:200]})
            continue
        with session_scope() as db:
            p = db.get(ModelProfile, pid)
            out.append({"model": m, "capabilities": p.capabilities, "test_status": p.test_status, "test_error_code": p.test_error_code})
    return out


def main() -> None:
    args = sys.argv[1:]
    caps = []
    if "--capability" in args:
        i = args.index("--capability")
        caps = args[i + 1 :]
        args = args[:i]
    r = httpx.get("http://127.0.0.1:8700/api/v1/health").json()
    if r.get("simulated") is not False:
        raise SystemExit(f"开发服务不是真实模式：{r}")
    OUT.mkdir(parents=True, exist_ok=True)
    result: dict = {"run_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "environment": "真实（本机开发服务，OpenAI whisper-1 + gpt-5.4-mini）", "samples": []}
    if "--report" in args:
        # 只出报告：--report ted=job_xxx（任务已在之前运行完，不再调用模型）
        for item in args[args.index("--report") + 1 :]:
            name, job_id = item.split("=", 1)
            result["samples"].append(report(name, job_id))
            print(json.dumps({k: v for k, v in result["samples"][-1].items() if k != "examples"}, ensure_ascii=False, default=float))
        args = []
    if args:
        asr_id = ensure_asr("whisper-1")
        for name in args:
            print(f"== {name}")
            res = run(name, asr_id)
            print(json.dumps({k: v for k, v in res.items() if k != "examples"}, ensure_ascii=False, default=float))
            result["samples"].append(res)
    if caps:
        result["capability_tests"] = capability(caps)
        print(json.dumps(result["capability_tests"], ensure_ascii=False))
        ensure_asr("whisper-1")  # 每个账户只有一份识别配置：能力测试后恢复为 whisper-1
    # 报告用（scripts/report-evidence.mjs 读 results，四种结果之一）
    result["results"] = [
        {"name": f"真实识别 + 翻译（样本 {r['name']}，{r['audio_s']} 秒）", "result": "通过" if r["status"] in ("completed", "partial") and r["untranslated"] == 0 and r["temp_audio_deleted"] and r["timing_vs_human"].get("median_abs_ms", 1e9) <= 500 else "失败", "note": f"时间对照中位 {r['timing_vs_human'].get('median_abs_ms')} 毫秒（要求 ≤500）"}
        for r in result["samples"]
    ] + [{"name": f"能力测试 {c['model']}", "result": "通过" if c.get("capabilities") else "失败", "note": str(c.get("capabilities") or c.get("error"))} for c in result.get("capability_tests", [])]
    stamp = time.strftime("%Y%m%d-%H%M%S")
    (OUT / f"samples-{stamp}.json").write_text(json.dumps(result, ensure_ascii=False, indent=2, default=float) + "\n")
    print(f"写入 {OUT / f'samples-{stamp}.json'}")


if __name__ == "__main__":
    main()
