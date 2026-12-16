"""说明书：docs/reference/api.md 3.6；识别语言换算 docs/reference/modules.md 1.3（改这里时同步更新）。"""

from __future__ import annotations

import hashlib
import re

UI_LANGUAGES = ("zh", "en", "ja")

COMMON_LANGUAGES = (
    "en", "zh-Hans", "zh-Hant", "ja", "ko", "es", "fr", "de", "pt-BR", "pt-PT", "it", "ru",
    "ar", "hi", "id", "th", "vi", "tr", "nl", "pl", "uk", "he", "fa", "ms", "sv",
)

RTL_LANGUAGES = frozenset({"ar", "he", "fa", "ur"})

DOMAINS = ("general", "finance", "computing", "gaming", "technology", "education", "news", "entertainment")
DOMAIN_PROMPT_VERSION = 1
CUSTOM_DOMAIN_MAX = 200

_BCP47 = re.compile(r"^[A-Za-z]{2,3}(-[A-Za-z]{4})?(-([A-Za-z]{2}|[0-9]{3}))?$")


def is_language_tag(tag: str) -> bool:
    # fullmatch：整段都要符合，末尾带换行也不算（match 加 $ 会放过末尾一个换行，PLAN-037-v1）
    return tag in ("und", "mul") or bool(_BCP47.fullmatch(tag or ""))


def canonical_language_tag(tag: str) -> str:
    """统一写法（BCP 47 推荐）：语言小写、文字首字母大写、地区大写，如 ZH-hans-cn → zh-Hans-CN；先用 is_language_tag 检查。
    插件 detect/types.ts 的 normalizeTag 是同一规则，两边按 packages/contracts/src/language-tags.json 核对（PLAN-037-v1）"""
    return "-".join(p.lower() if i == 0 else p.title() if len(p) == 4 else p.upper() for i, p in enumerate(tag.split("-")))


def is_undetermined(tag: str) -> bool:
    """第一段是 und（不确定）或 mul（多种），不分大小写，含 und-Latn 这类带后缀的"""
    return tag.split("-")[0].lower() in ("und", "mul")


def domain_fingerprint(domain_id: str, custom_text: str | None) -> str:
    raw = f"{domain_id}|v{DOMAIN_PROMPT_VERSION}|{(custom_text or '').strip()}"
    return hashlib.sha256(raw.encode()).hexdigest()


# 语音识别（Whisper 系列）返回的语言名称 → BCP 47。whisper-1 返回英文名称（english），WhisperX 返回代码（en）。
_WHISPER_NAMES = {
    "english": "en", "chinese": "zh", "german": "de", "spanish": "es", "russian": "ru", "korean": "ko", "french": "fr",
    "japanese": "ja", "portuguese": "pt", "turkish": "tr", "polish": "pl", "catalan": "ca", "dutch": "nl", "arabic": "ar",
    "swedish": "sv", "italian": "it", "indonesian": "id", "hindi": "hi", "finnish": "fi", "vietnamese": "vi", "hebrew": "he",
    "ukrainian": "uk", "greek": "el", "malay": "ms", "czech": "cs", "romanian": "ro", "danish": "da", "hungarian": "hu",
    "tamil": "ta", "norwegian": "no", "thai": "th", "urdu": "ur", "croatian": "hr", "bulgarian": "bg", "lithuanian": "lt",
    "latin": "la", "maori": "mi", "malayalam": "ml", "welsh": "cy", "slovak": "sk", "telugu": "te", "persian": "fa",
    "latvian": "lv", "bengali": "bn", "serbian": "sr", "azerbaijani": "az", "slovenian": "sl", "kannada": "kn",
    "estonian": "et", "macedonian": "mk", "breton": "br", "basque": "eu", "icelandic": "is", "armenian": "hy",
    "nepali": "ne", "mongolian": "mn", "bosnian": "bs", "kazakh": "kk", "albanian": "sq", "swahili": "sw",
    "galician": "gl", "marathi": "mr", "punjabi": "pa", "sinhala": "si", "khmer": "km", "shona": "sn", "yoruba": "yo",
    "somali": "so", "afrikaans": "af", "occitan": "oc", "georgian": "ka", "belarusian": "be", "tajik": "tg",
    "sindhi": "sd", "gujarati": "gu", "amharic": "am", "yiddish": "yi", "lao": "lo", "uzbek": "uz", "faroese": "fo",
    "haitian creole": "ht", "pashto": "ps", "turkmen": "tk", "nynorsk": "nn", "maltese": "mt", "sanskrit": "sa",
    "luxembourgish": "lb", "myanmar": "my", "tibetan": "bo", "tagalog": "tl", "malagasy": "mg", "assamese": "as",
    "tatar": "tt", "hawaiian": "haw", "lingala": "ln", "hausa": "ha", "bashkir": "ba", "javanese": "jw",
    "sundanese": "su", "cantonese": "yue", "mandarin": "zh",
}
_WHISPER_CODES = frozenset(_WHISPER_NAMES.values())
_ASR_NOT_SENT = frozenset({"jw"})  # Whisper 自己的写法（标准是 jv），未核实识别服务认不认，不送（A+ 独立审查低 1）


def detected_language_tag(value: str | None) -> str | None:
    """语音识别认出的语言（名称或代码）→ BCP 47；认不出时为 None（界面显示 auto）"""
    v = (value or "").strip().lower()
    if not v:
        return None
    tag = _WHISPER_NAMES.get(v, v)
    return tag if tag not in ("und", "mul") and is_language_tag(tag) else None


def asr_language_code(value: str | None) -> str | None:
    """语音识别认出的语言（名称或代码）→ 可以告诉识别服务的语言代码（ISS-146）：只用两个字母的代码与 yue，
    认不出、不在识别服务的语言表里或在 _ASR_NOT_SENT 里为 None（三个字母的如 haw、以及 jw 不送，免得服务不认、整段识别失败）"""
    v = (value or "").strip().lower()
    code = _WHISPER_NAMES.get(v) or (v if v in _WHISPER_CODES else None)
    return code if code and code not in _ASR_NOT_SENT and (len(code) == 2 or code == "yue") else None


def detected_from_meta(meta: dict) -> str | None:
    """自动识别出的语言：先用处理程序锁定的（连续两段认出同一种，之后识别都按它做），否则用累计说话最长的"""
    return detected_language_tag(meta.get("asr_language_locked")) or detected_language_tag(meta.get("asr_language"))


def source_language_of(declared: str | None, track_language: str | None, meta: dict) -> str | None:
    """这份字幕的原文语言（PLAN-015-v1-A+）：选定的 → 原文轨道的 → 识别出的；都不知道为 None"""
    for tag in (declared, track_language):
        if tag and tag not in ("und", "mul", "auto"):
            return tag
    return detected_from_meta(meta or {})
