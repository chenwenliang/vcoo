"""说明书：docs/reference/api-admin-ops.md 7.2、7.4；用户网站读的可选模型 docs/reference/api.md 5.5（改这里时同步更新）。

服务类型只能是已有调用代码的这几种（F18.4 Q1）；后台网站与用户网站都经接口读这里，不另写一份。
"""

from __future__ import annotations

import re

from vco.domain.endpoints import normalize_endpoint
from vco.errors import AppError

PURPOSES: tuple[str, ...] = ("translation", "asr")
# Gemini 原生、Anthropic 原生没有能用于字幕的识别模型，识别不列出（PLAN-004-v3-S2c Q3）
PROTOCOLS: dict[str, tuple[str, ...]] = {"translation": ("openai_compatible", "gemini", "anthropic"), "asr": ("openai_compatible", "whisperx")}
SELF_HOSTED = "whisperx"
OFFICIAL_ENDPOINTS: dict[str, str] = {
    "openai_compatible": "https://api.openai.com/v1",
    "gemini": "https://generativelanguage.googleapis.com",
    "anthropic": "https://api.anthropic.com",
    "whisperx": "",
}
TAGS: tuple[str, ...] = ("recommended", "usable")
HINT_LANGS: tuple[str, ...] = ("zh", "en", "ja")
MODEL_RE = re.compile(r"^[A-Za-z0-9._:-]+$")
MODEL_MAX = 80
HINT_MAX = 300


def _invalid(field: str) -> AppError:
    return AppError("request.invalid", details={"field": field})


def clean_model(raw: str) -> str:
    m = (raw or "").strip()
    if not m or len(m) > MODEL_MAX or not MODEL_RE.match(m):
        raise _invalid("model")
    return m


def addable_protocols(purpose: str) -> list[str]:
    return [p for p in PROTOCOLS.get(purpose, ()) if p != SELF_HOSTED]


def check_protocol(purpose: str, protocol: str) -> None:
    if protocol not in addable_protocols(purpose):
        raise _invalid("protocol")


def clean_endpoint(raw: str | None) -> str | None:
    if not (raw or "").strip():
        return None
    try:
        ep = normalize_endpoint(raw)
    except AppError as e:
        raise _invalid("endpoint") from e
    if not ep.startswith("https://"):
        raise _invalid("endpoint")
    return ep


def clean_hint(field: str, raw: str | None) -> str | None:
    h = (raw or "").strip()
    if len(h) > HINT_MAX:
        raise _invalid(field)
    return h or None
