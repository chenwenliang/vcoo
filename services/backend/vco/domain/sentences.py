"""说明书：docs/reference/api.md 4.4（拼整句）、4.7（拆行）（改这里时同步更新）。纯规则，不依赖数据库。"""

from __future__ import annotations

import re

from vco.domain.translation import _BREAK_PUNCT, soft_break

# 只含汉字、假名：韩文按空格分词，所以不能用含韩文的 translation._CJK（PROTO-001-v13 评审第 3 条）
_HANZI_KANA = re.compile(r"[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]")
_FW_PUNCT = set("，。、！？；：…「」『』（）【】“”‘’《》")
# 你改的句子拆行时另认破折号（PROTO-001-v13 评审第 1 条）
_EDIT_BREAK = _BREAK_PUNCT | {"—"}


def _tight(a: str, b: str) -> bool:
    return a in _FW_PUNCT or b in _FW_PUNCT or bool(_HANZI_KANA.match(a) and _HANZI_KANA.match(b))


def join_parts(parts: list[str]) -> str:
    out = ""
    for p in (x.strip() for x in parts):
        if not p:
            continue
        out = p if not out else out + (p if _tight(out[-1], p[0]) else " " + p)
    return out


def _is_break(text: str, i: int, ok) -> bool:
    if not (0 < i < len(text)) or not ok(i):
        return False
    # 句点两边都是数字（小数、版本号）不断开（ISS-072）
    return not (text[i - 1] in ".," and text[i - 2 : i - 1].isdigit() and text[i].isdigit())


def split_edited(text: str, durations: list[int]) -> list[str]:
    """找断点的办法沿用 translation.split_translation，另加的三条只用于用户改的句子（说明书 4.7）"""
    text = text.strip()
    k = len(durations)
    whole = [text] + [""] * (k - 1)
    if k <= 1:
        return [text]
    if len(text) < k:
        return whole
    weights = [max(1, d) for d in durations]
    total = sum(weights)
    kinds = (
        lambda i: text[i - 1] in _EDIT_BREAK,
        lambda i: text[i - 1] == " ",
        lambda i: soft_break(text, i, _HANZI_KANA),
    )
    cuts: list[int] = []
    acc = prev = 0
    for j in range(k - 1):
        acc += weights[j]
        pos = round(len(text) * acc / total)
        lo, hi = prev + 1, len(text) - (k - 1 - j)
        cut = None
        for win in (max(3, len(text) // 6), max(4, len(text) // 4)):
            for ok in kinds:
                cand = [i for i in range(max(lo, pos - win), min(hi, pos + win) + 1) if _is_break(text, i, ok)]
                if cand:
                    cut = min(cand, key=lambda i: abs(i - pos))
                    break
            if cut is not None:
                break
        if cut is None and " " in text:
            cand = [i for i in range(lo, hi + 1) if _is_break(text, i, kinds[1])]
            cut = min(cand, key=lambda i: abs(i - pos)) if cand else None
        if cut is None:
            return whole
        cuts.append(cut)
        prev = cut
    parts = [text[a:b].strip() for a, b in zip([0, *cuts], [*cuts, len(text)])]
    return whole if any(not p for p in parts) else parts
