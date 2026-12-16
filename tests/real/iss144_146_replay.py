"""A+（PLAN-015-v1-A+ 第六节 6，Q8）真实数据只读回放：用开发数据库里已保存的真实字幕，按新规则重算，不调用任何模型服务、不改数据。

- ISS-145：按句重组已保存的原文与模型译文（同一 sentence_id 的各行拼起来），列出新规则会判为“原样照抄”（untranslated）的句子；
- ISS-144：已入库的术语里，按新规则（术语原文在某一句原文里、译法在这一句译文里）不会收的数量与例子；
- ISS-146：已认出中文 / 日文、却没有锁定语言的录音字幕，按新数法（中日文 2 个字算 1 个词）重算每段的词数，看能否锁定。
  已保存的数据里没有每段各自认出的语言，回放按“每段都认出这份字幕累计最多的语言”估算（报告注明）。

整个读取在只读事务里进行（SET TRANSACTION READ ONLY）。字幕正文只写进本机证据目录（docs/m8 不入库），每条最多 120 字。
用法（在 services/backend 下）：.venv/bin/python ../../tests/real/iss144_146_replay.py <输出 json>
"""

from __future__ import annotations

import json
import sys
from collections import defaultdict
from pathlib import Path

from sqlalchemy import select, text

from vco.config import get_settings
from vco.db import session_scope
from vco.domain import catalog
from vco.domain import translation as T
from vco.models import AsrSegment, GlossaryTerm, SourceCue, SourceTrack, SubtitleVersion, TranslatedCue
from vco.worker import engine as E

CUT = 120


def _clip(s: str) -> str:
    return s if len(s) <= CUT else s[:CUT] + "…"


def _join(parts: list[str]) -> str:
    out = ""
    for p in parts:
        if out and not (T._CJK.search(out[-1]) and T._CJK.search(p[:1])):
            out += " "
        out += p
    return out


def main(out_path: str) -> None:
    report: dict = {"environment": "真实数据（开发数据库 vco）、只读事务、未调用模型", "database": get_settings().database_url.rsplit("/", 1)[-1]}
    with session_scope() as db:
        db.execute(text("SET TRANSACTION READ ONLY"))
        versions = {v.id: v for v in db.scalars(select(SubtitleVersion)).all()}
        tracks = {t.id: t for t in db.scalars(select(SourceTrack)).all()}

        # ---- ISS-145 ----
        sents: dict[tuple[str, str], list[TranslatedCue]] = defaultdict(list)
        for c in db.scalars(select(TranslatedCue).where(TranslatedCue.finalized.is_(True)).order_by(TranslatedCue.version_id, TranslatedCue.start_ms, TranslatedCue.cue_id)).all():
            sents[(c.version_id, c.sentence_id or c.cue_id)].append(c)
        flagged, checked, by_pair = [], 0, defaultdict(lambda: [0, 0])
        released, released_examples = defaultdict(int), []
        for (vid, _sid), cues in sents.items():
            v = versions.get(vid)
            if v is None:
                continue
            target = _join([c.target_text.strip() for c in cues if c.target_text.strip()])
            if not target:
                continue  # 并入上一句的空译文行
            source = _join([c.source_text.strip() for c in cues])
            tr = tracks.get(v.source_track_id) if v.source_track_id else None
            src_lang = catalog.source_language_of(v.source_language, tr.language if tr else None, v.generation_metadata or {})
            pair = f"{src_lang or '不知道'}→{v.target_language}"
            checked += 1
            by_pair[pair][0] += 1
            if T.check_item(source, target, v.target_language, src_lang) == "untranslated":
                by_pair[pair][1] += 1
                flagged.append({"version": vid, "pair": pair, "source": _clip(source), "target": _clip(target)})
            elif T._echo_norm(source) == T._echo_norm(target) and T.word_count(source) >= T.MIN_WORDS_CHECKED:
                released[pair] += 1  # 一字不差、够长，但按放行规则（同一种语言等）不判为照抄
                if len(released_examples) < 20:
                    released_examples.append({"version": vid, "pair": pair, "source": _clip(source)})
        report["iss145"] = {
            "sentences_checked": checked,
            "flagged_untranslated": len(flagged),
            "by_pair": {k: {"sentences": a, "flagged": b} for k, (a, b) in sorted(by_pair.items(), key=lambda kv: -kv[1][0])},
            "flagged": flagged,
            "identical_long_but_released": dict(released),
            "released_examples": released_examples,
        }

        # ---- ISS-144 ----
        by_version: dict[str, list[tuple[str, str]]] = defaultdict(list)
        for (vid, _sid), cues in sents.items():
            target = _join([c.target_text.strip() for c in cues if c.target_text.strip()])
            if target:
                by_version[vid].append((_join([c.source_text.strip() for c in cues]), target))
        terms = db.scalars(select(GlossaryTerm).order_by(GlossaryTerm.version_id, GlossaryTerm.id)).all()
        rejected = []
        for g in terms:
            ok = any(T.term_in(g.source_key, a) and T.term_used(g.target, b) for a, b in by_version.get(g.version_id, []))
            if not ok:
                rejected.append({"version": g.version_id, "source": _clip(g.source), "target": _clip(g.target)})
        report["iss144"] = {"terms_in_db": len(terms), "would_not_be_kept_now": len(rejected), "examples": rejected[:40], "note": "按已保存的译文回看：译法没出现在任何含该术语原文的已保存译文里（数据不改，Q6）"}

        # ---- ISS-146 ----
        rows = []
        for v in versions.values():
            meta = v.generation_metadata or {}
            lang = (meta.get("asr_language") or "").lower()
            if lang not in ("japanese", "chinese"):
                continue
            segs = db.scalars(select(AsrSegment).where(AsrSegment.version_id == v.id, AsrSegment.status == "done").order_by(AsrSegment.media_start_ms)).all()
            cues = db.scalars(select(SourceCue).where(SourceCue.track_id == v.source_track_id)).all() if v.source_track_id else []
            old_streak = new_streak = 0
            old_lock = new_lock = None
            for i, sg in enumerate(segs):
                texts = [c.text for c in cues if sg.media_start_ms is not None and sg.media_start_ms <= c.start_ms < (sg.media_end_ms or 0)]
                if sum(len(t.split()) for t in texts) >= E.LANG_MIN_WORDS and old_lock is None:
                    old_streak += 1
                    if old_streak >= E.LANG_STREAK:
                        old_lock = i + 1
                if sum(T.word_count(t) for t in texts) >= E.LANG_MIN_WORDS and new_lock is None:
                    new_streak += 1
                    if new_streak >= E.LANG_STREAK:
                        new_lock = i + 1
            rows.append({"version": v.id, "asr_language": lang, "locked_now": meta.get("asr_language_locked"), "segments_done": len(segs), "old_rule_locks_at_segment": old_lock, "new_rule_locks_at_segment": new_lock, "new_code": E.lang_code(lang)})
        report["iss146"] = {
            "versions": rows,
            "unlocked_now": sum(1 for r in rows if not r["locked_now"]),
            "new_rule_would_lock": sum(1 for r in rows if r["new_rule_locks_at_segment"]),
            "note": "估算：每段都按这份字幕累计最多的语言计票（已保存的数据没有每段各自认出的语言）；只数“已识别”的段",
        }
    # 报告证据区块（scripts/report-evidence.mjs）按四种结果之一汇总；照抄有新判出、术语不收的例子要人看过
    r145, r144, r146 = report["iss145"], report["iss144"], report["iss146"]
    report["results"] = [
        {"name": "照抄判定只读回放（ISS-145）", "result": "通过" if r145["flagged_untranslated"] == 0 else "需人工验证", "note": f"{r145['sentences_checked']} 句中新判为照抄 {r145['flagged_untranslated']} 句"},
        {"name": "术语按新规则回看（ISS-144）", "result": "需人工验证", "note": f"已入库 {r144['terms_in_db']} 条中按新规则不会收 {r144['would_not_be_kept_now']} 条，例子见文件"},
        {"name": "中日文按新数法锁定（ISS-146）", "result": "通过" if r146["new_rule_would_lock"] == len(r146["versions"]) else "需人工验证", "note": f"中日文录音字幕 {len(r146['versions'])} 份，新数法能锁定 {r146['new_rule_would_lock']} 份（现在没锁 {r146['unlocked_now']} 份）"},
    ]
    Path(out_path).parent.mkdir(parents=True, exist_ok=True)
    Path(out_path).write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    print(json.dumps({k: (v if k in ("environment", "database", "results") else {x: y for x, y in v.items() if x not in ("flagged", "examples", "versions", "by_pair", "released_examples")}) for k, v in report.items()}, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main(sys.argv[1])
