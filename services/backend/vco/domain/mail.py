"""说明书：docs/reference/api-admin-ops.md 7.2、7.7（改这里时同步更新）。“能不能发信”的判断（F04.9）只在 ready 一处。"""

from __future__ import annotations

import re
from email.utils import parseaddr

MODES = ("smtp", "off")
SECURITIES = ("starttls", "ssl", "none")
HOST_MAX = 255
USER_MAX = 255
PASSWORD_MAX = 255
FROM_MAX = 320
PORT_MIN, PORT_MAX = 1, 65535
HOST_RE = re.compile(r"^[^\s/?#@]+$")

REASONS = (
    "host_not_found",
    "refused",
    "timeout",
    "tls_failed",
    "tls_unsupported",
    "tls_required",
    "auth_failed",
    "auth_required",
    "sender_refused",
    "recipient_refused",
    "server_error",
    "other",
)


def ready(mode: str, host: str, port: int | None, from_addr: str) -> bool:
    return mode == "smtp" and bool(host and port and from_addr)


def from_email(from_addr: str) -> str:
    from email_validator import EmailNotValidError, validate_email

    if not header_ok(from_addr or ""):
        return ""
    name, addr = parseaddr(from_addr or "")
    if not addr or "@" not in addr:
        return ""
    try:
        return validate_email(addr, check_deliverability=False).normalized
    except EmailNotValidError:
        return ""


def host_ok(host: str) -> bool:
    """域名要能转成 IDNA，否则连接时出错（审查中-1）。"""
    if not (0 < len(host) <= HOST_MAX and HOST_RE.match(host)):
        return False
    try:
        labels = host.rstrip(".").encode("idna").split(b".")
    except UnicodeError:
        return False
    return all(0 < len(x) <= 63 for x in labels)


def ascii_ok(value: str, allow_space: bool = False) -> bool:
    """SMTP 登录按 ASCII 发送（审查中-1）。"""
    low = 0x20 if allow_space else 0x21
    return all(low <= ord(c) <= 0x7E for c in value)


def header_ok(value: str) -> bool:
    return not any(ord(c) < 0x20 or ord(c) == 0x7F for c in value)


def port_ok(port) -> bool:
    return isinstance(port, int) and not isinstance(port, bool) and PORT_MIN <= port <= PORT_MAX
