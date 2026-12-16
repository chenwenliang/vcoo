"""说明书：docs/reference/api.md 4.6（改这里时同步更新）。纯规则，不依赖数据库。
TEXT 里与网站语言包相同的几句由 tests/test_export.py 核对两边一致。"""

from __future__ import annotations

import re
from dataclasses import dataclass

from vco.domain.coverage import Coverage, Line

UiLang = str  # zh / en / ja

TEXT: dict[str, dict[str, str]] = {
    "zh": {
        "h.title": "标题", "h.link": "链接", "h.lang": "语言", "h.domain": "领域", "h.status": "状态",
        "c.src": "原文", "c.tgt": "译文", "colon": "：", "sep": "、",
        "det.gap": "这部分还没有字幕",
        "exp.txtNoTranslation": "（翻译没成功）",
        "exp.txtNotYet": "（还没翻译）",
        "exp.txtPartial": "部分完成 · 缺：{gaps}",
        "exp.txtPartialOf": "部分完成 · {s}",
        "cov.complete": "完整",
        "cov.unknown": "已有 {a}",
        "cov.pct": "已有 {pct}%（{a} / {b}）",
        "cov.failedOnly": "{k} 句翻译没成功",
        "cov.stopped": "{k} 句还没翻译（中途停止过）",
        "cov.translating": "正在翻译 · 已翻译 {m} / {n} 句",
        "domain.general": "通用", "domain.finance": "金融", "domain.computing": "计算机", "domain.gaming": "游戏",
        "domain.technology": "科技", "domain.education": "教育", "domain.news": "新闻", "domain.entertainment": "娱乐",
        "domain.custom": "自定义",
    },
    "en": {
        "h.title": "Title", "h.link": "Link", "h.lang": "Languages", "h.domain": "Domain", "h.status": "Status",
        "c.src": "Original", "c.tgt": "Translation", "colon": ": ", "sep": ", ",
        "det.gap": "No subtitles here yet",
        "exp.txtNoTranslation": "(translation failed)",
        "exp.txtNotYet": "(not translated yet)",
        "exp.txtPartial": "Partial · missing: {gaps}",
        "exp.txtPartialOf": "Partial · {s}",
        "cov.complete": "Complete",
        "cov.unknown": "{a} done",
        "cov.pct": "{pct}% done ({a} / {b})",
        "cov.failedOnly": "Not translated: {k}",
        "cov.stopped": "Not translated yet: {k} (stopped midway)",
        "cov.translating": "Translating · {m} of {n} done",
        "domain.general": "General", "domain.finance": "Finance", "domain.computing": "Computing", "domain.gaming": "Games",
        "domain.technology": "Technology", "domain.education": "Education", "domain.news": "News", "domain.entertainment": "Entertainment",
        "domain.custom": "Custom",
    },
    "ja": {
        "h.title": "タイトル", "h.link": "リンク", "h.lang": "言語", "h.domain": "分野", "h.status": "状態",
        "c.src": "原文", "c.tgt": "訳文", "colon": "：", "sep": "、",
        "det.gap": "この部分はまだ字幕がありません",
        "exp.txtNoTranslation": "（翻訳に失敗）",
        "exp.txtNotYet": "（未翻訳）",
        "exp.txtPartial": "一部のみ · 未作成：{gaps}",
        "exp.txtPartialOf": "一部のみ · {s}",
        "cov.complete": "完全",
        "cov.unknown": "作成済み {a}",
        "cov.pct": "作成済み {pct}%（{a} / {b}）",
        "cov.failedOnly": "{k} 行の翻訳に失敗",
        "cov.stopped": "{k} 行が未翻訳（途中で停止）",
        "cov.translating": "翻訳中 · {m} / {n} 行翻訳済み",
        "domain.general": "一般", "domain.finance": "金融", "domain.computing": "コンピューター", "domain.gaming": "ゲーム",
        "domain.technology": "テクノロジー", "domain.education": "教育", "domain.news": "ニュース", "domain.entertainment": "エンタメ",
        "domain.custom": "カスタム",
    },
}

TITLE_MAX = 48


@dataclass(frozen=True)
class ExportInfo:
    title: str
    link: str  # 不含 #vco 回看参数
    platform_video_id: str
    source_language: str
    target_language: str
    domain_id: str
    domain_custom_text: str | None
    total_cues: int
    running: bool
    stopped: bool = False


def _t(lang: UiLang, key: str, **kw) -> str:
    s = TEXT.get(lang, TEXT["zh"])[key]
    return s.format(**kw) if kw else s


def _clock(ms: int, sep: str) -> str:
    ms = max(0, int(ms))
    h, rest = divmod(ms, 3_600_000)
    m, rest = divmod(rest, 60_000)
    s, r = divmod(rest, 1000)
    return f"{h:02d}:{m:02d}:{s:02d}{sep}{r:03d}"


def srt_time(ms: int) -> str:
    return _clock(ms, ",")


def txt_time(ms: int) -> str:
    return _clock(ms, ".")


def _mmss(ms: int) -> str:
    """与网站 fmtTime 相同"""
    sec = max(0, int(ms)) // 1000
    h, rest = divmod(sec, 3600)
    m, s = divmod(rest, 60)
    return f"{h}:{m:02d}:{s:02d}" if h else f"{m:02d}:{s:02d}"


def _clean(text: str) -> str:
    """去掉空行：SRT 里空行表示一条结束"""
    return "\n".join(x.strip() for x in (text or "").replace("\r\n", "\n").replace("\r", "\n").split("\n") if x.strip())


def _end(r: Line, total_ms: int | None) -> int:
    return min(r.end_ms, total_ms) if total_ms and r.start_ms < total_ms else r.end_ms


def exportable(lines: list[Line]) -> bool:
    return any(r.kind in ("cue", "failed") and (_clean(r.source_text) or _clean(r.target_text)) for r in lines)


def _valid(r: Line, total_ms: int | None) -> bool:
    return r.start_ms >= 0 and _end(r, total_ms) > r.start_ms and not (total_ms and r.start_ms >= total_ms)


def to_srt(lines: list[Line], total_ms: int | None) -> str:
    blocks = []
    for r in sorted((r for r in lines if r.kind in ("cue", "failed") and _valid(r, total_ms)), key=lambda r: (r.start_ms, r.cue_id or "")):
        body = [x for x in (_clean(r.source_text), _clean(r.target_text) if r.kind == "cue" else "") if x]
        if not body:
            continue
        blocks.append(f"{len(blocks) + 1}\n{srt_time(r.start_ms)} --> {srt_time(_end(r, total_ms))}\n" + "\n".join(body))
    return "\n\n".join(blocks) + "\n" if blocks else ""


def status_text(lang: UiLang, cov: Coverage, info: ExportInfo) -> str:
    if cov.complete:
        return _t(lang, "cov.complete")
    sep = _t(lang, "sep")
    k = cov.untranslated
    if info.running:
        failed = _t(lang, "cov.translating", m=max(0, info.total_cues - k), n=info.total_cues) if k else ""
    elif info.stopped and k:
        failed = _t(lang, "cov.stopped", k=k)
    else:
        failed = _t(lang, "cov.failedOnly", k=k) if k else ""
    if cov.gaps:
        out = _t(lang, "exp.txtPartial", gaps=sep.join(f"{txt_time(s)}–{txt_time(e)}" for s, e in cov.gaps))
        return f"{out}{sep}{failed}" if failed else out
    if failed:
        return _t(lang, "exp.txtPartialOf", s=failed)
    if cov.percent is not None and cov.total_ms:
        return _t(lang, "exp.txtPartialOf", s=_t(lang, "cov.pct", pct=cov.percent, a=_mmss(cov.processed_ms), b=_mmss(cov.total_ms)))
    return _t(lang, "exp.txtPartialOf", s=_t(lang, "cov.unknown", a=_mmss(cov.processed_ms)))


def to_txt(lines: list[Line], cov: Coverage, info: ExportInfo, lang: UiLang) -> str:
    c = _t(lang, "colon")
    domain = (info.domain_custom_text or "").strip() or _t(lang, "domain.custom") if info.domain_id == "custom" else _t(lang, f"domain.{info.domain_id}") if f"domain.{info.domain_id}" in TEXT["zh"] else info.domain_id
    head = [
        f"{_t(lang, 'h.title')}{c}{info.title}",
        f"{_t(lang, 'h.link')}{c}{info.link}",
        f"{_t(lang, 'h.lang')}{c}{info.source_language} → {info.target_language}",
        f"{_t(lang, 'h.domain')}{c}{domain}",
        f"{_t(lang, 'h.status')}{c}{status_text(lang, cov, info)}",
    ]
    body = []
    for r in lines:
        if r.kind == "silent":
            continue
        stamp = f"[{txt_time(r.start_ms)} --> {txt_time(_end(r, cov.total_ms))}]"
        if r.kind == "gap":
            body.append(f"{stamp}\n{_t(lang, 'det.gap')}")
        else:
            tgt = _clean(r.target_text) if r.kind == "cue" else _t(lang, "exp.txtNotYet" if info.stopped else "exp.txtNoTranslation")
            body.append(f"{stamp}\n{_t(lang, 'c.src')}{c}{_clean(r.source_text)}\n{_t(lang, 'c.tgt')}{c}{tgt}")
    return "\n".join(head) + "\n\n" + "\n\n".join(body) + "\n"


_UNSAFE = re.compile(r"[^\w]+")
_ID_UNSAFE = re.compile(r"[^\w-]+")
_RESERVED = re.compile(r"^(con|prn|aux|nul|com[0-9]|lpt[0-9])$", re.I)  # Windows 保留名（带任何扩展名都不能用）


def _part(s: str, limit: int) -> str:
    return _UNSAFE.sub("-", s or "").strip("-_")[:limit].strip("-_")


def file_name(info: ExportInfo, complete: bool, fmt: str) -> str:
    title = _part(info.title, TITLE_MAX) or "subtitles"
    if _RESERVED.match(title):
        title = f"_{title}"
    vid = _ID_UNSAFE.sub("-", info.platform_video_id or "")[:64]  # 不去首尾的 - _：YouTube 编号可以这样开头结尾
    parts = [title, vid, _part(info.target_language, 35)]
    if not complete:
        parts.append("partial")
    return ".".join(p for p in parts if p) + f".{fmt}"
