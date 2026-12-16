"""F08.1 拆行（DEC-009）修正后的真实复查：用已保存的原文字幕样本走后台真实翻译流程，不访问 YouTube / X。

- 样本：~/.vco-test-samples/captions/<日期>-<名称>/（cues.json + meta.json，从本机开发数据库导出，2026-10-09 采集）。
- 账户：测试账户 f07-real@example.com 及其已配置的真实翻译服务（会产生费用）。目标语言简体中文、领域通用、重新生成，
  与 F07.2 时（规则拆行，提示版本 1）的同语言同领域版本逐行对照。
- 依赖：本机 API 与处理程序为真实模型连接（健康检查 simulated=false），本脚本只建任务、上传原文、等待处理程序完成并统计。
用法（在 services/backend 下）：.venv/bin/python ../../tests/real/f08_1_line_recheck.py yt-ted x-nasa yt-stanford yt-ja-podcast
补充标注（不调用模型）：.venv/bin/python ../../tests/real/f08_1_line_recheck.py --annotate
  按已保存结果标出每个跨行句子的拆法：与规则拆法不同的一定是“模型按行”，相同的无法区分；重新生成对照表。
"""

from __future__ import annotations

import json
import sys
import time
import uuid
from pathlib import Path

import httpx
from sqlalchemy import func, select

from vco.app import jobs, source_track
from vco.db import session_scope
from vco.domain import translation as T
from vco.models import Job, ModelProfile, SourceCue, SubtitleVersion, TranslatedCue, UsageRecord, User, Video

SAMPLES = Path.home() / ".vco-test-samples" / "captions"
OUT = Path(__file__).resolve().parents[2] / "docs" / "m2" / "F08.1" / "real"
EMAIL = "f07-real@example.com"
TARGET, DOMAIN = "zh-Hans", "general"


def squash(s: str) -> str:
    return "".join(ch for ch in s if ch.isalnum())


def sample_dir(name: str) -> Path:
    hits = sorted(SAMPLES.glob(f"*-{name}"))
    if not hits:
        raise SystemExit(f"样本不存在：{name}")
    return hits[-1]


def run(name: str) -> dict:
    d = sample_dir(name)
    meta = json.loads((d / "meta.json").read_text())
    cues = json.loads((d / "cues.json").read_text())
    with session_scope() as db:
        user = db.scalars(select(User).where(User.email == EMAIL)).one()
        profile = db.scalars(select(ModelProfile).where(ModelProfile.owner_id == user.id, ModelProfile.purpose == "translation")).one()
        video = db.scalars(select(Video).where(Video.platform_video_id == meta["video_id"])).one()
        req = jobs.JobCreate(video_id=video.id, source_language="auto", target_language=TARGET, domain=jobs.DomainInput(id=DOMAIN), translation_profile_id=profile.id, source_path="human_caption", force_regenerate=True)
        res, _ = jobs.create_job(db, user.id, f"recheck-{uuid.uuid4()}", req)
        job_id = res["job"]["id"]
        user_id, video_db_id = user.id, video.id
    with session_scope() as db:
        body = source_track.SourceTrackIn(platform=meta["platform"], language=meta["language"], kind="manual", auto_translated=False, label=meta.get("label") or meta["language"], cues=cues)
        up = source_track.upload(db, user_id, job_id, body)
        assert up["accepted"], up
    t0 = time.time()
    while True:
        with session_scope() as db:
            st = db.get(Job, job_id).status
        if st in ("completed", "partial", "failed", "cancelled", "blocked_configuration"):
            break
        if time.time() - t0 > 1800:
            raise SystemExit(f"{name}: 超时，任务状态 {st}")
        time.sleep(3)
    with session_scope() as db:
        job = db.get(Job, job_id)
        ver = db.get(SubtitleVersion, job.version_id)
        src = db.scalars(select(SourceCue).where(SourceCue.track_id == ver.source_track_id).order_by(SourceCue.start_ms, SourceCue.id)).all()
        new = {c.cue_id: c for c in db.scalars(select(TranslatedCue).where(TranslatedCue.version_id == ver.id))}
        # 旧版：同视频、同目标语言、同领域、提示版本 1（规则拆行）；按原文同一份（同 sha256）对齐行号
        olds = db.scalars(select(SubtitleVersion).where(SubtitleVersion.video_id == video_db_id, SubtitleVersion.target_language == TARGET, SubtitleVersion.domain_id == DOMAIN, SubtitleVersion.id != ver.id).order_by(SubtitleVersion.created_at)).all()
        old_ver = next((v for v in olds if (v.generation_metadata or {}).get("prompt_version", 1) == 1), None)
        old = {c.cue_id: c for c in db.scalars(select(TranslatedCue).where(TranslatedCue.version_id == old_ver.id))} if old_ver else {}
        usage = db.execute(select(func.count(), func.coalesce(func.sum(UsageRecord.tokens_in), 0), func.coalesce(func.sum(UsageRecord.tokens_out), 0), func.count().filter(UsageRecord.outcome != "ok")).where(UsageRecord.job_id == job_id)).one()
        sentences = T.group_sentences([T.Cue(c.cue_id, c.start_ms, c.end_ms, c.text) for c in src])
        multi = [s for s in sentences if len(s.cues) > 1]
        rows, punct_only, empty_lines, time_mismatch, missing = [], [], [], [], []
        for c in src:
            n = new.get(c.cue_id)
            if n is None:
                missing.append(c.cue_id)
                continue
            if (n.start_ms, n.end_ms) != (c.start_ms, c.end_ms):
                time_mismatch.append(c.cue_id)
            if n.target_text.strip() and not squash(n.target_text):
                punct_only.append(c.cue_id)
            if not n.target_text.strip():
                empty_lines.append(c.cue_id)
        for s in multi:
            for c in s.cues:
                rows.append({"start_ms": c.start_ms, "sentence": s.sid, "source": c.text, "old": old[c.cue_id].target_text if c.cue_id in old else None, "new": new[c.cue_id].target_text if c.cue_id in new else None})
        meta_v = ver.generation_metadata or {}
        return {
            "name": name,
            "url": meta["url"],
            "sample": f"{d.name}（采集 {meta['captured_at'][:10]}，导出自 {meta['exported_from']}）",
            "job_id": job_id,
            "version_id": ver.id,
            "old_version_id": old_ver.id if old_ver else None,
            "status": job.status,
            "lines": len(src),
            "translated": len(new),
            "missing": len(missing),
            "multi_sentences": len(multi),
            "multi_lines": sum(len(s.cues) for s in multi),
            "fallbacks": int(meta_v.get("line_split_fallbacks", 0)),
            "prompt_version": meta_v.get("prompt_version"),
            "failed_cues": int(meta_v.get("failed_cues", 0)),
            "punct_only_lines": punct_only,
            "empty_lines": empty_lines,
            "time_mismatch": time_mismatch,
            "calls": usage[0],
            "tokens_in": int(usage[1]),
            "tokens_out": int(usage[2]),
            "failed_calls": usage[3],
            "rows": rows,
        }


def ms(v: int) -> str:
    s = v // 1000
    return f"{s // 3600}:{s % 3600 // 60:02d}:{s % 60:02d}" if s >= 3600 else f"{s // 60:02d}:{s % 60:02d}"


SAME = "与规则拆法相同（无法区分）"
MODEL = "模型按行（与规则拆法不同）"


def classify(sentence: T.Sentence, lines: list[str]) -> str:
    """只能确定一个方向：各行合起来按规则重拆，结果与保存的不同 → 一定是模型按行；相同 → 可能是模型按行恰好与规则一致，也可能是退回规则拆行。"""
    for joined in ("".join(lines), " ".join(lines)):
        if T.split_translation(joined, sentence.cues) == lines:
            return SAME
    return MODEL


def annotate() -> None:
    path = OUT / "line-recheck.json"
    data = json.loads(path.read_text())
    with session_scope() as db:
        for r in data["results"]:
            ver = db.get(SubtitleVersion, r["version_id"])
            src = db.scalars(select(SourceCue).where(SourceCue.track_id == ver.source_track_id).order_by(SourceCue.start_ms, SourceCue.id)).all()
            new = {c.cue_id: c.target_text for c in db.scalars(select(TranslatedCue).where(TranslatedCue.version_id == ver.id))}
            sentences = T.group_sentences([T.Cue(c.cue_id, c.start_ms, c.end_ms, c.text) for c in src])
            kinds = {s.sid: classify(s, [new.get(c.cue_id, "") for c in s.cues]) for s in sentences if len(s.cues) > 1}
            for row in r["rows"]:
                row["split"] = kinds.get(row["sentence"], "")
            r.pop("inferred_fallbacks", None)
            r["split_counts"] = {MODEL: sum(1 for k in kinds.values() if k == MODEL), SAME: sum(1 for k in kinds.values() if k == SAME)}
            print(r["name"], r["split_counts"], "任务记录退回", r["fallbacks"])
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2))
    write_md(data["results"])


def write_md(results: list[dict]) -> None:
    md = ["# F08.1 拆行修正（DEC-009）真实复查：跨行句子对照", "", "自动生成（tests/real/f08_1_line_recheck.py）。字幕来自已保存样本（~/.vco-test-samples，2026-10-09 采集），**未访问 YouTube / X**；真实模型。",
          "旧 = F07.2 时规则拆行（提示版本 1），新 = 修正后（提示版本 2：模型按行，不合格退回规则拆行）。目标语言只有简体中文，领域通用。每个样本列前 40 行跨行句子中的行。",
          "“新版拆法”一列（--annotate，离线推断，未调用模型）：系统当时没有逐句记录用了哪种拆法，只能把该句各行合起来按规则重拆比较——结果不同的一定是“模型按行”；结果相同的无法区分（模型按行恰好与规则一致，或退回规则拆行）。每个样本退回规则拆行的总句数以任务记录为准。", ""]
    for r in results:
        counts = r.get("split_counts")
        extra = f" · 新版拆法：{MODEL} {counts[MODEL]} 句、{SAME} {counts[SAME]} 句" if counts else ""
        md += [f"## {r['name']}", "", f"{r['url']} · 状态 {r['status']} · 共 {r['lines']} 行 · 跨行句子 {r['multi_sentences']} 句（{r['multi_lines']} 行）· 退回规则拆行 {r['fallbacks']} 句（任务记录）{extra} · 只有标点的行 {len(r['punct_only_lines'])} · 空行 {len(r['empty_lines'])} · 时间不一致 {len(r['time_mismatch'])}", "",
               "| 时间 | 原文（行） | 旧：规则拆行 | 新：修正后 | 新版拆法 |", "| --- | --- | --- | --- | --- |"]
        for row in r["rows"][:40]:
            cell = lambda x: (x or "—").replace("|", "\\|")  # noqa: E731
            md.append(f"| {ms(row['start_ms'])} | {cell(row['source'])} | {cell(row['old'])} | {cell(row['new'])} | {row.get('split', '')} |")
        md.append("")
    (OUT / "line-recheck.md").write_text("\n".join(md))
    print("saved", OUT / "line-recheck.md")


def main(names: list[str]) -> None:
    health = httpx.get("http://127.0.0.1:8700/api/v1/health", timeout=5).json()
    if health.get("simulated") is not False:
        raise SystemExit(f"本机服务不是真实模型连接：{health}")
    results = []
    for n in names:
        r = run(n)
        results.append(r)
        print(json.dumps({k: v for k, v in r.items() if k != "rows"}, ensure_ascii=False), flush=True)
    (OUT / "line-recheck.json").write_text(json.dumps({"at": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "environment": "真实模型（gpt-5.4-mini），字幕来自已保存样本，未访问 YouTube / X", "results": results}, ensure_ascii=False, indent=2))
    write_md(results)


if __name__ == "__main__":
    if sys.argv[1:] == ["--annotate"]:
        annotate()
    else:
        main(sys.argv[1:] or ["yt-ted", "x-nasa", "yt-stanford", "yt-ja-podcast"])
