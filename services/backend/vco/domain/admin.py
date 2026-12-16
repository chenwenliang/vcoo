"""说明书：docs/reference/api.md 6.2、6.5 `GET /admin/rules`、6.6 改密码、6.7 和 6.10 系统生成的密码（改这里时同步更新）。

菜单代号只在这里定义；后台网站经 GET /admin/rules 读取，不另写一份。
"""

from __future__ import annotations

import re
import secrets
import string

# 后台菜单（PLAN-010-v1 第四节“权限（RBAC）”，顺序即左侧菜单顺序）
MENUS: tuple[str, ...] = ("dashboard", "ops", "users", "content", "models", "usage", "config", "release", "perm", "audit")  # ops 运行状态（ISS-181 S4 Q1）

# 账号不分大小写（F18.1 Q4），存小写
ACCOUNT_RE = re.compile(r"^[a-z0-9._-]{3,32}$")
# 与用户密码（vco/app/auth.py）同一字符范围
PASSWORD_CHARS = re.compile(r"^[\x21-\x7e]+$")
FORBIDDEN_PASSWORD = "admin"  # PLAN-010-v1 Q4

# 系统生成的密码：去掉 0/O、1/l/I 这类容易看错的字符
_GEN_LETTERS = "".join(c for c in string.ascii_letters if c not in "OolI")
_GEN_DIGITS = "23456789"


def normalize_account(raw: str) -> str:
    return raw.strip().lower()


def account_ok(account: str) -> bool:
    return bool(ACCOUNT_RE.match(account))


def password_problem(password: str, min_len: int, max_len: int, current: str | None = None) -> str | None:
    """顺序照已确认原型；后台网站 apps/admin/src/rules.ts 的 passwordProblem 按同样的顺序提示（改这里时一起改）。"""
    if not PASSWORD_CHARS.match(password):
        return "chars"
    if not (min_len <= len(password) <= max_len):
        return "length"
    if password.lower() == FORBIDDEN_PASSWORD:
        return "admin"
    if not (re.search(r"[A-Za-z]", password) and re.search(r"[0-9]", password)):
        return "mix"
    if current is not None and password == current:
        return "same"
    return None


def generate_password(length: int) -> str:
    rnd = secrets.SystemRandom()
    chars = [rnd.choice(_GEN_LETTERS), rnd.choice(_GEN_DIGITS)] + [rnd.choice(_GEN_LETTERS + _GEN_DIGITS) for _ in range(max(0, length - 2))]
    rnd.shuffle(chars)
    return "".join(chars)
