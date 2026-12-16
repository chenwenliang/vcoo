"""ISS-161（PLAN-020-v1 Q4）真实数据只读回放：用开发数据库里已保存的真实字幕与术语，比较术语原文“改前 / 改后认不认得出”，不调用任何模型服务、不改数据。

- 对每一份有术语的字幕，把已保存的原文按句重组（同一 sentence_id 的各行拼起来），逐条术语、逐句比较：
  改前规则（拉丁字母前后不能紧挨着任何“字”，包括汉字、假名、韩文、泰文）与改后规则（translation.term_in）；
- “改后才认得出”就是 ISS-161 修好的情形（之后这类句子会附上这条术语）；“改前认得出、改后认不出”应为 0；
- 另统计中日韩、泰文等原文里紧挨着拉丁字母词的句子数（这类句子里模型列出的英文名以前一律不收，被拒的术语没有保存，只能看句子数）。

整个读取在只读事务里进行（SET TRANSACTION READ ONLY）。字幕正文只写进本机证据目录（docs/m8 不入库），每条最多 120 字。
用法（在 services/backend 下）：.venv/bin/python ../../tests/real/iss161_replay.py <输出 json>
"""

from __future__ import annotations

import json
import re
import sys
from collections import defaultdict
from pathlib import Path

from sqlalchemy import select, text

from vco.config import get_settings
from vco.db import session_scope
from vco.domain import translation as T
from vco.models import GlossaryTerm, SubtitleVersion, TranslatedCue

CUT = 120
# 中日韩、泰文等文字紧挨着拉丁字母（前或后）
_ADJ = re.compile(f"(?:{T._CJK.pattern}|{T._NOSPACE.pattern})[A-Za-z]|[A-Za-z](?:{T._CJK.pattern}|{T._NOSPACE.pattern})")


def _clip(s: str) -> str:
    return s if len(s) <= CUT else s[:CUT] + "…"


def _join(parts: list[str]) -> str:
    out = ""
    for p in parts:
        if out and not (T._CJK.search(out[-1]) and T._CJK.search(p[:1])):
            out += " "
        out += p
    return out


def old_term_in(key: str, s: str) -> bool:
    """改前的 term_in（ceeeac8 原样）"""
    s = " ".join(s.lower().split())
    if T._CJK.search(key):
        return key in s
    return re.search(r"(?<![\w])" + re.escape(key) + r"(?![\w])", s) is not None


def main(out_path: str) -> None:
    report: dict = {"environment": "真实数据（开发数据库 vco）、只读事务、未调用模型", "database": get_settings().database_url.rsplit("/", 1)[-1]}
    with session_scope() as db:
        db.execute(text("SET TRANSACTION READ ONLY"))
        versions = {v.id: v for v in db.scalars(select(SubtitleVersion)).all()}
        sents: dict[str, dict[str, list[str]]] = defaultdict(lambda: defaultdict(list))
        for c in db.scalars(select(TranslatedCue).order_by(TranslatedCue.version_id, TranslatedCue.start_ms, TranslatedCue.cue_id)).all():
            sents[c.version_id][c.sentence_id or c.cue_id].append(c.source_text.strip())
        by_version = {vid: [_join(p) for p in d.values()] for vid, d in sents.items()}
        terms = db.scalars(select(GlossaryTerm).order_by(GlossaryTerm.version_id, GlossaryTerm.id)).all()

        newly, lost = [], []
        terms_newly = set()
        for g in terms:
            for s in by_version.get(g.version_id, []):
                old, new = old_term_in(g.source_key, s), T.term_in(g.source_key, s)
                if new and not old:
                    terms_newly.add(g.id)
                    newly.append({"version": g.version_id, "term": _clip(g.source), "target": _clip(g.target), "sentence": _clip(s)})
                elif old and not new:
                    lost.append({"version": g.version_id, "term": _clip(g.source), "sentence": _clip(s)})
        non_cjk = [g for g in terms if not T._CJK.search(g.source_key)]  # 不含中日韩文字（多数是拉丁字母，也有西里尔文等）
        report["terms"] = {
            "terms_in_db": len(terms),
            "non_cjk_terms": len(non_cjk),
            "versions_with_terms": len({g.version_id for g in terms}),
            "sentences_newly_matched": len(newly),
            "terms_newly_matched": len(terms_newly),
            "sentences_lost": len(lost),
            "newly_examples": newly[:40],
            "lost_examples": lost[:40],
            "note": "改后才认得出的句子，之后会附上这条术语（已入库术语不动，Q2）；改前认得出、改后认不出应为 0",
        }

        adj_versions, adj_sentences, adj_examples = set(), 0, []
        for vid, ss in by_version.items():
            for s in ss:
                if _ADJ.search(s):
                    adj_sentences += 1
                    adj_versions.add(vid)
                    if len(adj_examples) < 20:
                        adj_examples.append({"version": vid, "target_language": versions[vid].target_language if vid in versions else None, "sentence": _clip(s)})
        report["adjacent"] = {"sentences": adj_sentences, "versions": len(adj_versions), "examples": adj_examples, "note": "原文里中日韩、泰文等紧挨着拉丁字母的句子：以前这类句子里的英文名术语一律不收（被拒的术语没有保存，只能看句子数）"}

    r = report["terms"]
    report["results"] = [
        {"name": "改前认得出、改后认不出（应为 0）", "result": "通过" if r["sentences_lost"] == 0 else "未通过", "note": f"{r['sentences_lost']} 句"},
        {"name": "改后才认得出的术语与句子（ISS-161）", "result": "需人工验证", "note": f"已入库 {r['terms_in_db']} 条（不含中日韩文字的 {r['non_cjk_terms']} 条）中 {r['terms_newly_matched']} 条、{r['sentences_newly_matched']} 句改后才认得出，例子见文件"},
    ]
    Path(out_path).parent.mkdir(parents=True, exist_ok=True)
    Path(out_path).write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    print(json.dumps({k: (v if k in ("environment", "database", "results") else {x: y for x, y in v.items() if not x.endswith("examples")}) for k, v in report.items()}, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "../../docs/m8/ISS-161/evidence/real/iss161_replay.json")
