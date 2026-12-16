"""S2a 真实样本的识别质量与译名一致（只读开发数据库里两次测试保存的字幕，不调用任何服务）。

读 docs/m2/S2a/real/{baseline,after}/<样本>.json 中的 version_id，取该字幕的识别原文与译文：
- S2a-5 不编造：TED 片头 0–9 秒（人工字幕此处没有文字，是片头音乐）改造后识别出的句数为 0；
- S2a-5 错词率：TED、NASA 与人工字幕比（只比英文字母和数字，同 S1 asr_eval.py），改造后不高于改造前 + 0.01；
- S2a-6 译名一致：改造后每份字幕的术语表中，原文出现 ≥2 次的术语，含该原文的句子里译文用了表中译法的比例 ≥ 90%（全部术语合计）。
输出 docs/m2/S2a/evidence/real/s2a-quality.json（报告“自动生成”区块读取）。必须在 s2a_latency.py cleanup 之前运行。
用法（在 services/backend 下）：.venv/bin/python ../../tests/real/s2a_quality.py
"""

from __future__ import annotations

import json
import os
import re
import sys
import unicodedata
from pathlib import Path

from sqlalchemy import select

from vco.db import session_scope
from vco.models import GlossaryTerm, SourceCue, SubtitleVersion, TranslatedCue

ROOT = Path(__file__).resolve().parents[2]
AFTER = os.environ.get("S2A_AFTER", "after2")  # 最终代码的一轮（after 为独立审查修正前的第一轮，保留作历史）
sys.path.insert(0, str(ROOT / "tests" / "real"))
from f07_3_samples import ref_cues  # noqa: E402

REAL = ROOT / "docs" / "m2" / "S2a" / "real"
OUT = ROOT / "docs" / "m2" / "S2a" / "evidence" / "real" / "s2a-quality.json"
INTRO_MS = 9_000
WER_SLACK = 0.01
TERM_OK = 0.9


def norm_words(s: str) -> list[str]:
    s = re.sub(r"\([^)]*\)|\[[^\]]*\]", " ", s)
    s = unicodedata.normalize("NFKC", s).lower().replace("’", "'")
    return re.findall(r"[a-z0-9']+", s)


def edit(a: list[str], b: list[str]) -> int:
    prev = list(range(len(b) + 1))
    for i, x in enumerate(a, 1):
        cur = [i] + [0] * len(b)
        for j, y in enumerate(b, 1):
            cur[j] = min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (x != y))
        prev = cur
    return prev[-1]


def version_of(label: str, name: str) -> str | None:
    p = REAL / label / f"{name}.json"
    return json.loads(p.read_text())["version_id"] if p.exists() else None


def source_cues(db, vid: str) -> list[SourceCue]:
    v = db.get(SubtitleVersion, vid)
    if v is None or not v.source_track_id:
        return []
    return list(db.scalars(select(SourceCue).where(SourceCue.track_id == v.source_track_id).order_by(SourceCue.start_ms)).all())


def wer(db, vid: str, name: str, end_ms: int) -> float | None:
    ref = [t for s, e, t in ref_cues(name) if s < end_ms]
    hyp = [c.text for c in source_cues(db, vid) if c.start_ms < end_ms]
    r = norm_words(" ".join(ref))
    return round(edit(r, norm_words(" ".join(hyp))) / len(r), 3) if r else None


def main() -> None:
    results, detail = [], {}
    with session_scope() as db:
        # S2a-5 片头编造
        vid = version_of(AFTER, "ted")
        intro = [c.text for c in source_cues(db, vid) if c.start_ms < INTRO_MS] if vid else None
        vb = version_of("baseline", "ted")
        intro_b = [c.text for c in source_cues(db, vb) if c.start_ms < INTRO_MS] if vb else None
        detail["ted_intro"] = {"before": len(intro_b or []), "after": len(intro or [])}
        results.append({"name": "不编造：TED 片头音乐 0–9 秒（改造后）", "result": "通过" if intro == [] else "失败", "note": f"识别出的句数 改造前 {len(intro_b or [])} → 改造后 {len(intro) if intro is not None else '无结果'}"})
        # S2a-5 错词率（ted 只用前 220 秒；nasa 全长）
        for name, ref_name, end in (("ted", "ted", 220_000), ("nasa", "nasa", 90_000)):
            b, a = version_of("baseline", name), version_of(AFTER, name)
            wb = wer(db, b, ref_name, end) if b else None
            wa = wer(db, a, ref_name, end) if a else None
            detail[f"wer_{name}"] = {"before": wb, "after": wa}
            ok = wb is not None and wa is not None and wa <= wb + WER_SLACK
            results.append({"name": f"错词率 {name}（与人工字幕比）", "result": "通过" if ok else "失败", "note": f"改造前 {wb} → 改造后 {wa}（要求不高于改造前 + {WER_SLACK}）"})
        # S2a-6 译名一致
        hit = total = 0
        terms_out = {}
        for name in ("ted", "nasa", "fin", "long"):
            vid = version_of(AFTER, name)
            if not vid:
                continue
            terms = db.execute(select(GlossaryTerm.source, GlossaryTerm.target, GlossaryTerm.source_key).where(GlossaryTerm.version_id == vid).order_by(GlossaryTerm.id)).all()
            sents: dict[str, list[str]] = {}
            for c in db.scalars(select(TranslatedCue).where(TranslatedCue.version_id == vid).order_by(TranslatedCue.start_ms)).all():
                sid = c.sentence_id or c.cue_id
                sents.setdefault(sid, ["", ""])
                sents[sid][0] += " " + c.source_text
                sents[sid][1] += c.target_text
            rows = []
            for src, tgt, key in terms:
                with_src = [t for s, t in sents.values() if key in " ".join(s.lower().split())]
                if len(with_src) < 2:
                    continue
                used = sum(1 for t in with_src if tgt in t)
                hit += used
                total += len(with_src)
                rows.append({"source": src, "target": tgt, "sentences": len(with_src), "uses_target": used})
            terms_out[name] = {"terms": len(terms), "repeated": rows}
        detail["glossary"] = terms_out
        ratio = round(hit / total, 3) if total else None
        results.append({"name": "译名一致（改造后，原文出现 ≥2 次的术语）", "result": "通过" if ratio is not None and ratio >= TERM_OK else ("需人工验证" if ratio is None else "失败"), "note": f"含该术语的句子中用了表中译法的比例 {ratio}（{hit}/{total}，要求 ≥ {TERM_OK}）" if ratio is not None else "没有出现 ≥2 次的术语，无法统计"})
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps({"environment": "真实（读取两次真实样本测试保存的字幕，不调用服务）", "results": results, "detail": detail}, ensure_ascii=False, indent=2) + "\n")
    for r in results:
        print(r["result"], r["name"], r["note"])


if __name__ == "__main__":
    main()
