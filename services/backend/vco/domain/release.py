"""说明书：docs/reference/api-admin-ops.md 7.2、7.9（改这里时同步更新）。不连数据库，便于单元测试。

原因代号由后台网站按 apps/admin/src/i18n 的 release.err.* 显示，加代号时一起加。
"""

from __future__ import annotations

import hashlib
import io
import json
import re
import zipfile
from dataclasses import dataclass
from typing import Any

MANIFEST = "manifest.json"
MANIFEST_MAX_BYTES = 1024 * 1024
NOTES_MAX = 500
NOTES_REQUIRED = ("zh", "en")
NOTES_LANGS = ("zh", "en", "ja")

_PART = re.compile(r"^(0|[1-9][0-9]{0,4})$")
_PART_MAX = 65535

REASONS = (
    "too_large",
    "not_zip",
    "unsafe_path",
    "no_manifest",
    "bad_manifest",
    "bad_version",
    "not_newer",
    "used_before",
    "no_key",
    "wrong_origin",
    "origin_count",
    "dev_build",
)


class PackageInvalid(Exception):
    def __init__(self, reason: str, **params: Any):
        assert reason in REASONS
        super().__init__(reason)
        self.reason = reason
        self.params = {k: v for k, v in params.items() if v is not None}


@dataclass(frozen=True)
class Package:
    version: str
    size_bytes: int
    sha256: str
    server_origin: str | None


def parse_version(v: Any) -> tuple[int, ...] | None:
    if not isinstance(v, str) or not v:
        return None
    parts = v.split(".")
    if not 1 <= len(parts) <= 4 or not all(_PART.fullmatch(p) and int(p) <= _PART_MAX for p in parts):  # fullmatch：末尾带换行也不算（审查中-1）
        return None
    return tuple(int(p) for p in parts)


def _key(v: str) -> tuple[int, int, int, int]:
    parts = parse_version(v)
    if parts is None:
        raise ValueError(f"版本号不合规：{v}")
    return tuple(parts + (0,) * (4 - len(parts)))  # type: ignore[return-value]


def newer(a: str, b: str) -> bool:
    return _key(a) > _key(b)


def highest(versions: list[str]) -> str | None:
    return max(versions, key=_key) if versions else None


def _unsafe(name: str) -> bool:
    if name.startswith("/") or "\\" in name or re.match(r"^[A-Za-z]:", name):
        return True
    return any(seg == ".." for seg in name.split("/"))


def origin_of(manifest: dict) -> str | None:
    """与 apps/extension/scripts/package.mjs、scripts/release-check.mjs 的读法一致，改时一起改。"""
    matches = (manifest.get("externally_connectable") or {}).get("matches") if isinstance(manifest.get("externally_connectable"), dict) else None
    if not isinstance(matches, list) or len(matches) != 1 or not isinstance(matches[0], str):
        return None
    return re.sub(r"/\*$", "", matches[0])


def read_manifest(data: bytes) -> dict:
    try:
        zf = zipfile.ZipFile(io.BytesIO(data))
        names = zf.namelist()
    except (zipfile.BadZipFile, ValueError, OSError, EOFError):
        raise PackageInvalid("not_zip") from None
    with zf:
        bad = next((n for n in names if _unsafe(n)), None)
        if bad is not None:
            raise PackageInvalid("unsafe_path", f=bad[:200])
        if MANIFEST not in names:
            raise PackageInvalid("no_manifest")
        try:
            with zf.open(MANIFEST) as fh:
                raw = fh.read(MANIFEST_MAX_BYTES + 1)
        except (zipfile.BadZipFile, ValueError, OSError, EOFError, NotImplementedError, RuntimeError):
            raise PackageInvalid("not_zip") from None
    if len(raw) > MANIFEST_MAX_BYTES:
        raise PackageInvalid("bad_manifest")
    try:
        manifest = json.loads(raw.decode("utf-8-sig"))
    except (UnicodeDecodeError, ValueError):
        raise PackageInvalid("bad_manifest") from None
    if not isinstance(manifest, dict):
        raise PackageInvalid("bad_manifest")
    return manifest


def check_package(data: bytes, *, max_bytes: int, current: str | None, published: list[str], web_origin: str) -> Package:
    if len(data) > max_bytes:
        raise PackageInvalid("too_large")
    manifest = read_manifest(data)
    version = manifest.get("version")
    if parse_version(version) is None:
        raise PackageInvalid("bad_version", v=str(version)[:40] if version is not None else "")
    if current is not None and not newer(version, current):
        raise PackageInvalid("not_newer", v=version, c=current)
    top = highest(published)
    if top is not None and not newer(version, top):
        raise PackageInvalid("used_before", v=version, m=top)
    if not manifest.get("key"):
        raise PackageInvalid("no_key")
    origin = origin_of(manifest)
    if origin is None:
        raise PackageInvalid("origin_count", w=web_origin)
    if origin != web_origin:
        raise PackageInvalid("wrong_origin", o=origin or "", w=web_origin)
    if "version_name" in manifest:
        raise PackageInvalid("dev_build")
    return Package(version, len(data), hashlib.sha256(data).hexdigest(), origin)


def clean_notes(notes: Any) -> dict[str, str] | None:
    if not isinstance(notes, dict):
        return None
    out: dict[str, str] = {}
    for lang in NOTES_LANGS:
        v = notes.get(lang)
        v = v.strip() if isinstance(v, str) else ""
        if len(v) > NOTES_MAX:
            return None
        if v:
            out[lang] = v
    return out if all(k in out for k in NOTES_REQUIRED) else None


def file_name(version: str) -> str:
    """与本机打包脚本的直接下载包同名，改时一起改。"""
    return f"vco-extension-{version}.zip"
