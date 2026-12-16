"""M4.6 ISS-086 真实模型复查：用开发库里已保存的 X 平台自动字幕原文（几乎没有标点）走后台真实补标点 + 翻译流程，不访问 X。

- 原文：开发库已有的 X 平台自动字幕轨道（--track，只读取原文与时间）；以测试账户（--email）身份新建任务并上传同样的原文，
  该账户下没有同一份原文，会新建原文轨道，从而触发补标点（已有译文的轨道不补）。
- 依赖：本机 API 与处理程序为真实模型连接（健康检查 simulated=false），该账户已配置真实翻译服务（会产生费用，约 0.01 美元）。
- 结果写到 docs/m4/M4.6/evidence/real/m4_6_punct_real.json（四种结果之一，供报告生成）与 evidence-real/ 下的明细。
用法（在 services/backend 下）：.venv/bin/python ../../tests/real/m4_6_punct_real.py --track trk_... --email ... [--target zh-Hans]
重新判定（不调用模型）：.venv/bin/python ../../tests/real/m4_6_punct_real.py --evaluate <evidence-real 下的明细 json> --track <原轨道>
判定（2026-10-18 第 1 次运行后修正）：原来写的“补标点后句子数变多”是想当然的条件——实测句子数 25→24，但断句位置明显改对
（半句单独成句、词中间断开、三句连成一句都消失了）。改为：能客观检查的（完成、确实补了、字没改、每行都有译文）判“通过 / 失败”；
分句好坏列出补标点前后对照，记“需人工验证”。
"""

from __future__ import annotations

import argparse
import json
import time
import uuid
from pathlib import Path

import httpx
from sqlalchemy import func, select

from vco.app import jobs, source_track
from vco.db import session_scope
from vco.domain import translation as T
from vco.models import Job, ModelProfile, SourceCue, SourceTrack, SubtitleVersion, TranslatedCue, UsageRecord, User, Video

ROOT = Path(__file__).resolve().parents[2]
OUT = ROOT / "docs" / "m4" / "M4.6"


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--track", required=True)
    ap.add_argument("--email")
    ap.add_argument("--target", default="zh-Hans")
    ap.add_argument("--evaluate")
    a = ap.parse_args()
    if a.evaluate:
        evaluate(Path(a.evaluate), a.track)
        return
    health = httpx.get("http://127.0.0.1:8700/api/v1/health", timeout=5).json()
    if health.get("simulated") is not False:
        raise SystemExit(f"开发服务不是真实模式：{health}")
    with session_scope() as db:
        src = db.get(SourceTrack, a.track)
        rows = db.scalars(select(SourceCue).where(SourceCue.track_id == src.id).order_by(SourceCue.start_ms, SourceCue.id)).all()
        cues = [{"start_ms": r.start_ms, "end_ms": r.end_ms, "text": r.text} for r in rows]
        video = db.get(Video, src.video_id)
        user = db.scalars(select(User).where(User.email == a.email)).one()
        profile = db.scalars(select(ModelProfile).where(ModelProfile.owner_id == user.id, ModelProfile.purpose == "translation")).first()
        req = jobs.JobCreate(video_id=video.id, source_language="auto", target_language=a.target, domain=jobs.DomainInput(id="general"), translation_profile_id=profile.id, source_path="platform_auto", force_regenerate=True)
        res, _ = jobs.create_job(db, user.id, f"m46-{uuid.uuid4()}", req)
        job_id, user_id, model = res["job"]["id"], user.id, profile.model
        lang = src.language
    t0 = time.time()
    while True:
        with session_scope() as db:
            st = db.get(Job, job_id).status
        if st == "awaiting_capture":
            break
        if time.time() - t0 > 60:
            raise SystemExit(f"任务没有进入等待上传：{st}")
        time.sleep(1)
    with session_scope() as db:
        body = source_track.SourceTrackIn(platform="x", language=lang, kind="auto", auto_translated=False, label=f"{lang} (auto-generated)", cues=cues)
        up = source_track.upload(db, user_id, job_id, body)
        assert up["accepted"], up
    t_upload = time.time()
    first_cue_s = None
    while True:
        with session_scope() as db:
            job = db.get(Job, job_id)
            st = job.status
            n = db.scalar(select(func.count()).select_from(TranslatedCue).where(TranslatedCue.version_id == job.version_id, TranslatedCue.finalized.is_(True)))
        if n and first_cue_s is None:
            first_cue_s = round(time.time() - t_upload, 1)
        if st in ("completed", "partial", "failed", "cancelled", "blocked_configuration"):
            break
        if time.time() - t_upload > 900:
            raise SystemExit(f"超时，任务状态 {st}")
        time.sleep(1)
    with session_scope() as db:
        job = db.get(Job, job_id)
        ver = db.get(SubtitleVersion, job.version_id)
        track = db.get(SourceTrack, ver.source_track_id)
        now = db.scalars(select(SourceCue).where(SourceCue.track_id == track.id).order_by(SourceCue.start_ms, SourceCue.id)).all()
        tr = {c.cue_id: c for c in db.scalars(select(TranslatedCue).where(TranslatedCue.version_id == ver.id))}
        usage = db.execute(select(func.count(), func.coalesce(func.sum(UsageRecord.tokens_in), 0), func.coalesce(func.sum(UsageRecord.tokens_out), 0)).where(UsageRecord.job_id == job_id)).one()
        before = T.group_sentences([T.Cue(f"c{i}", c["start_ms"], c["end_ms"], c["text"]) for i, c in enumerate(cues)])
        after = T.group_sentences([T.Cue(c.cue_id, c.start_ms, c.end_ms, c.text) for c in now])
        punct = (track.origin_evidence or {}).get("punct") or {}
        same_words = all(T._bare(o["text"]) == T._bare(c.text) for o, c in zip(cues, now, strict=True))
        sentences = [{"source": s.text, "target": " ".join(tr[c.cue_id].target_text for c in s.cues if c.cue_id in tr).strip()} for s in after]
        detail = {
            "job_id": job_id,
            "version_id": ver.id,
            "track_id": track.id,
            "model": model,
            "status": job.status,
            "punct": punct,
            "lines": len(now),
            "lines_with_end_mark_before": sum(1 for c in cues if T._TERMINAL.search(c["text"])),
            "lines_with_end_mark_after": sum(1 for c in now if T._TERMINAL.search(c.text)),
            "sentences_before": len(before),
            "sentences_after": len(after),
            "lines_per_sentence_before": round(len(cues) / max(1, len(before)), 2),
            "lines_per_sentence_after": round(len(now) / max(1, len(after)), 2),
            "words_unchanged": same_words,
            "first_subtitle_after_upload_s": first_cue_s,
            "calls": usage[0],
            "tokens_in": int(usage[1]),
            "tokens_out": int(usage[2]),
            "failed_cues": int((ver.generation_metadata or {}).get("failed_cues", 0)),
            "sentences": sentences,
        }
    detail["translated_lines"] = len(tr)
    detail["sentences_before_list"] = [s.text for s in before]
    (OUT / "evidence-real").mkdir(parents=True, exist_ok=True)
    path = OUT / "evidence-real" / f"m4_6_punct_real-{job_id}.json"
    path.write_text(json.dumps(detail, ensure_ascii=False, indent=1))
    judge(detail)


def evaluate(path: Path, track_id: str) -> None:
    """按修正后的判定重新判一次已保存的运行（不调用模型）：补上第 1 次运行没存的译文行数与补标点前的分句"""
    d = json.loads(path.read_text())
    with session_scope() as db:
        d["translated_lines"] = db.scalar(select(func.count()).select_from(TranslatedCue).where(TranslatedCue.version_id == d["version_id"], TranslatedCue.finalized.is_(True)))
        rows = db.scalars(select(SourceCue).where(SourceCue.track_id == track_id).order_by(SourceCue.start_ms, SourceCue.id)).all()
        d["sentences_before_list"] = [s.text for s in T.group_sentences([T.Cue(r.cue_id, r.start_ms, r.end_ms, r.text) for r in rows])]
    path.write_text(json.dumps(d, ensure_ascii=False, indent=1))
    judge(d)


def judge(d: dict) -> None:
    ok = d["status"] == "completed" and d["punct"].get("state") == "done" and d["punct"].get("punctuated", 0) >= 1 and d["words_unchanged"] and d["failed_cues"] == 0 and d.get("translated_lines", d["lines"]) == d["lines"]
    base = f"真实模型 {d['model']}：{d['lines']} 行，行尾句末标点 {d['lines_with_end_mark_before']}→{d['lines_with_end_mark_after']} 行，句子 {d['sentences_before']}→{d['sentences_after']}，字未改 {d['words_unchanged']}，调用 {d['calls']} 次，第一句译文在上传后 {d['first_subtitle_after_upload_s']} 秒"
    (OUT / "evidence" / "real").mkdir(parents=True, exist_ok=True)
    out = {"results": [
        {"name": "ISS-086 补标点走通（真实模型，已保存的 X 平台自动字幕原文，不访问网站）", "result": "通过" if ok else "失败", "note": base},
        {"name": "ISS-086 补标点后分句是否更合理（补标点前后对照见报告）", "result": "需人工验证", "note": f"明细 docs/m4/M4.6/evidence-real/m4_6_punct_real-{d['job_id']}.json"},
    ]}
    (OUT / "evidence" / "real" / "m4_6_punct_real.json").write_text(json.dumps(out, ensure_ascii=False, indent=1))
    print(base)
    print("结果：", "通过" if ok else "失败", "；分句好坏：需人工验证")


if __name__ == "__main__":
    main()
