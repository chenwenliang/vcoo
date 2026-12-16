"""开发命令（PLAN-009-v1-F04.9 Q2）：给开发库里早期用验证码注册、还没有密码的账户设置密码。只在开发 / 测试环境可用。

用法：.venv/bin/python -m vco.devtools.set_password 邮箱 [密码]
不给密码时随机生成一个符合规则的密码，只打印这一次（不写进日志、不保存原文）。
"""

from __future__ import annotations

import secrets
import string
import sys

from sqlalchemy import select

from vco import security
from vco.app.auth import check_new_password, normalize_email
from vco.app.common import audit
from vco.config import get_settings
from vco.db import session_scope
from vco.models import AuthIdentity, User


def main(argv: list[str]) -> int:
    settings = get_settings()
    if settings.env == "production":
        print("正式环境不能用这个开发命令", file=sys.stderr)
        return 2
    if len(argv) not in (1, 2):
        print(__doc__, file=sys.stderr)
        return 2
    key = normalize_email(argv[0])
    password = argv[1] if len(argv) == 2 else "".join(secrets.choice(string.ascii_letters + string.digits) for _ in range(14))
    check_new_password(settings, password)
    with session_scope() as db:
        ident = db.scalars(select(AuthIdentity).where(AuthIdentity.provider == "email", AuthIdentity.provider_subject == key)).first()
        user = db.get(User, ident.user_id) if ident else None
        if user is None:
            print(f"开发库里没有用邮箱登录的账户：{argv[0]}", file=sys.stderr)
            return 1
        user.password_hash = security.hash_password(password)
        audit(db, user.id, "account.password_set_dev", user.id)
    print(f"已设置密码：{user.email}")
    if len(argv) == 1:
        print(f"密码（只显示这一次）：{password}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
