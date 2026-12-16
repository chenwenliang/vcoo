"""超级管理员恢复命令（ISS-154，PLAN-041-v1）。说明书：docs/reference/modules.md 1.17（改这里时同步更新）。

临时密码只从不显示的输入（或 --batch 时的标准输入）读，不出现在命令行、屏幕、日志和操作记录里；出错时也只说类别，不带原始报错。
"""

from __future__ import annotations

import getpass
import re
import sys
import warnings

import psycopg
from pydantic import ValidationError
from sqlalchemy import create_engine
from sqlalchemy.engine import make_url
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Session
from sqlalchemy.pool import NullPool

from vco.app import admin
from vco.config import Settings, get_settings
from vco.errors import AppError

PROG = ".venv/bin/python -m vco.cli.recover_admin"
RESET, ENABLE, BATCH = "reset-password", "enable", "--batch"

# 提示文字（Q3：中英都写），只在这里定义
TEXT: dict[str, tuple[str, str]] = {
    "usage": (
        "用法：\n"
        "  {prog} reset-password <账号>   给超级管理员设临时密码：清除输错锁定、让他所有已登录的地方退出、下次登录必须先改密码\n"
        "  {prog} enable <账号>           重新启用被停用的超级管理员\n"
        "在服务器的后端目录、用和后端服务相同的环境变量运行。正式环境只在终端里交互运行。\n"
        "--batch 只给测试和自动化用：不确认账号，临时密码从标准输入读第一行；在终端里不能用。不要用 echo 密码 | … 的写法，密码会留在命令记录里。",
        "Usage:\n"
        "  {prog} reset-password <account>   set a temporary password for a super admin: clears sign-in lockouts, signs them out everywhere, must change it at next sign-in\n"
        "  {prog} enable <account>           re-enable a disabled super admin\n"
        "Run it in the backend directory on the server with the same environment variables as the backend service. In production run it interactively in a terminal.\n"
        "--batch is only for tests and automation: no account confirmation, the temporary password is the first line of standard input; not allowed in a terminal. Do not use echo password | …, the password would stay in the shell history.",
    ),
    "db": ("数据库：{where}", "Database: {where}"),
    "state": ("账号 {account}：超级管理员，{status_zh}，{lock_zh}。", "Account {account}: super admin, {status_en}, {lock_en}."),
    "disabled": ("停用中", "disabled"),
    "active": ("正常使用", "active"),
    "locked": ("有来源因输错被锁定", "locked after failed sign-ins"),
    "unlocked": ("没有输错锁定", "not locked"),
    "item": ("  {account}：{status_zh}，{lock_zh}", "{status_en}, {lock_en}"),
    "none": ("  （没有）", "(none)"),
    "confirm": ("再输一次账号确认", "Type the account again to confirm"),
    "pw1": ("临时密码（输入时不显示）", "Temporary password (hidden)"),
    "pw2": ("再输一次临时密码", "Temporary password again"),
    "cancelled": ("已取消，没有改任何东西。", "Cancelled; nothing was changed."),
    "confirm_mismatch": ("两次输入的账号不一致，已取消，没有改任何东西。", "The accounts do not match. Cancelled; nothing was changed."),
    "pw_mismatch": ("两次输入的临时密码不一样，没有改任何东西。", "The two passwords differ; nothing was changed."),
    "pw_chars": ("临时密码只能用英文字母、数字和常用符号，不能有空格或中文。没有改任何东西。", "The temporary password may only use letters, digits and common symbols (no spaces). Nothing was changed."),
    "pw_length": ("临时密码长度要在 {min}–{max} 位之间。没有改任何东西。", "The temporary password must be {min}–{max} characters long. Nothing was changed."),
    "pw_admin": ("临时密码不能是 admin。没有改任何东西。", "The temporary password cannot be admin. Nothing was changed."),
    "pw_mix": ("临时密码要同时有字母和数字。没有改任何东西。", "The temporary password must contain both letters and digits. Nothing was changed."),
    "pw_other": ("临时密码不符合要求（{reason}）。没有改任何东西。", "The temporary password is not acceptable ({reason}). Nothing was changed."),
    "no_hidden_input": ("这个终端不能隐藏输入，为了不把密码显示出来已停止，没有改任何东西。", "This terminal cannot hide input; stopped so the password is not shown. Nothing was changed."),
    "no_account": ("找不到账号。现有的超级管理员：", "No such account. Super admins:"),
    "not_super": (
        "{account} 不是超级管理员：这条命令只能救超级管理员，普通管理员请超级管理员在后台处理。现有的超级管理员：",
        "{account} is not a super admin: this command only rescues super admins; other admins are handled by a super admin in the admin site. Super admins:",
    ),
    "no_super_role": ("还没有超级管理员角色：请先启动一次后端服务，会自动建好 admin。没有改任何东西。", "There is no super admin role yet: start the backend service once, it creates admin automatically. Nothing was changed."),
    "reset_done": (
        "已重设 {account} 的密码。请把临时密码当面或用安全的方式交给本人；本人登录后必须先改密码。",
        "Password reset for {account}. Hand the temporary password over in person or another secure way; it must be changed right after signing in.",
    ),
    "still_disabled": ("这个账号还是停用状态，要恢复使用请再运行：{prog} enable {account}", "This account is still disabled; to re-enable it run: {prog} enable {account}"),
    "ip_note": (
        "提醒：同一网络本小时输错达到 {n} 次时，要等到下一个整点才能从这个网络再登录（这条命令不清这个计数）。",
        "Note: once a network has {n} failed sign-ins in the current hour, sign-in from it waits until the next full hour (this command does not reset that count).",
    ),
    "enabled": ("已启用 {account}。", "Enabled {account}."),
    "not_needed": ("{account} 已经是启用状态，不需要启用，没有改任何东西。", "{account} is already enabled; nothing was changed."),
    "lock_timeout": (
        "有别的操作正在进行，等了 {s} 秒还没轮到，请稍后重试。没有改任何东西。",
        "Another operation is in progress (waited {s} s); please try again later. Nothing was changed.",
    ),
    "db_down": ("数据库连不上或连接中断（{kind}）。没有改任何东西。", "Cannot reach the database or the connection dropped ({kind}). Nothing was changed."),
    "db_error": ("数据库出错（{kind}）。没有改任何东西。", "Database error ({kind}). Nothing was changed."),
    "commit_unknown": (
        "最后一步提交时出错（{kind}），不确定有没有生效。启用：重新运行，看显示的是“停用中”还是“正常使用”，在确认处按 Ctrl+C 退出；重设密码：再运行一次即可（以最后一次的临时密码为准）。",
        "The final commit failed ({kind}); it is unknown whether it took effect. enable: run it again, check whether the account shows disabled or active, then press Ctrl+C at the confirmation. reset-password: just run it again (the last temporary password wins).",
    ),
    "settings": ("设置有问题，没有改任何东西（只列出哪几项，不显示值）：", "The settings are invalid; nothing was changed (names only, values are not shown):"),
    "settings_kind": ("读不出设置（{kind}），没有改任何东西。", "Cannot read the settings ({kind}); nothing was changed."),
    "unexpected": ("出错了（{kind}），没有改任何东西。", "Unexpected error ({kind}); nothing was changed."),
}

_QUOTED = re.compile(r"'[^']*'|\"[^\"]*\"")  # 设置检查的报错里引号中的可能是设置的值（如主密钥的版本号那一段不是数字时，报错原文会带上这一段）


def _text(key: str, sep: str = "\n", **kw) -> str:
    zh, en = TEXT[key]
    return f"{zh.format(**kw)}{sep}{en.format(**kw)}"


def _say(key: str, **kw) -> None:
    print(_text(key, **kw))


def _err(key: str, **kw) -> None:
    print(_text(key, **kw), file=sys.stderr)


def _prompt(key: str) -> str:
    return _text(key, sep=" / ") + ": "


def _isatty() -> bool:
    return bool(sys.stdin) and sys.stdin.isatty()


def _input(prompt: str) -> str:
    return input(prompt)


def _getpass(prompt: str) -> str:
    with warnings.catch_warnings():
        warnings.simplefilter("error", getpass.GetPassWarning)  # 不能隐藏输入时 getpass 会改成显示着读：在读之前停下
        return getpass.getpass(prompt)


def _words(s: admin.SuperState) -> dict[str, str]:
    st, lk = TEXT["disabled" if s.disabled else "active"], TEXT["locked" if s.locked else "unlocked"]
    return {"account": s.account, "status_zh": st[0], "status_en": st[1], "lock_zh": lk[0], "lock_en": lk[1]}


def _settings() -> Settings | None:
    try:
        return get_settings()
    except ValidationError as e:
        _err("settings")
        for x in e.errors(include_url=False, include_context=False, include_input=False):
            name = "VCO_" + "_".join(str(p) for p in x["loc"]).upper() if x["loc"] else ""
            msg = _QUOTED.sub("'…'", x["msg"].removeprefix("Value error, "))
            print(f"  {name}：{msg}" if name else f"  {msg}", file=sys.stderr)
    except Exception as e:  # noqa: BLE001 —— 报错里可能带设置的值，只说类别
        _err("settings_kind", kind=type(e).__name__)
    return None


def _usage() -> int:
    _err("usage", prog=PROG)
    return 2


def main(argv: list[str]) -> int:
    args = list(argv)
    batch = args.count(BATCH)
    if batch:
        args.remove(BATCH)
    if batch > 1 or len(args) != 2 or args[0] not in (RESET, ENABLE):
        return _usage()
    if _isatty() == bool(batch):  # 终端里不能用 --batch；不在终端又没加 --batch 也不行
        return _usage()
    settings = _settings()
    if settings is None:
        return 1
    try:
        url = make_url(settings.database_url)
    except Exception as e:  # noqa: BLE001 —— 报错里带完整地址（含数据库密码）
        _err("settings_kind", kind=type(e).__name__)
        return 1
    _say("db", where=f"{url.host or 'localhost'}:{url.port or 5432}/{url.database}")
    engine = create_engine(url, hide_parameters=True, poolclass=NullPool)  # 出错时不带语句参数（新密码的摘要）
    try:
        return _run(engine, settings, args[0], args[1], bool(batch))
    finally:
        engine.dispose()


def _run(engine, settings: Settings, action: str, raw: str, batch: bool) -> int:
    committing = False
    account = admin.rules.normalize_account(raw)
    try:
        with Session(engine) as db:
            try:
                state = admin.recover_target(db, account)
            except AppError as e:
                return _refused(db, settings, e, account)
            db.rollback()
            _say("state", **_words(state))
            if not batch and admin.rules.normalize_account(_input(_prompt("confirm"))) != state.account:
                _err("confirm_mismatch")
                return 1
            password = _read_password(batch) if action == RESET else ""
            if password is None:
                return 1
            try:
                if action == RESET:
                    result: admin.SuperState | bool = admin.recover_reset_password(db, settings, state.account, password)
                else:
                    result = admin.recover_enable(db, settings, state.account)
                db.flush()
            except AppError as e:
                return _refused(db, settings, e, account)
            committing = True
            db.commit()
            committing = False
    except getpass.GetPassWarning:
        _err("no_hidden_input")
        return 1
    except (KeyboardInterrupt, EOFError):
        if committing:
            _err("commit_unknown", kind="interrupted")
        else:
            _err("cancelled")
        return 1
    except DBAPIError as e:
        _db_failed(e, settings, committing)
        return 1
    except Exception as e:  # noqa: BLE001 —— 只说类别，不打印原始报错
        _err("commit_unknown" if committing else "unexpected", kind=type(e).__name__)
        return 1
    if action == RESET:
        _say("reset_done", account=state.account)
        if result.disabled:
            _say("still_disabled", prog=PROG, account=state.account)
        _say("ip_note", n=settings.admin_login_fail_per_ip_hour)
    else:
        _say("enabled" if result else "not_needed", account=state.account)
    return 0


def _read_password(batch: bool) -> str | None:
    if batch:
        line = sys.stdin.readline()
        if not line:
            raise EOFError
        return line.rstrip("\r\n")
    first = _getpass(_prompt("pw1"))
    if _getpass(_prompt("pw2")) != first:
        _err("pw_mismatch")
        return None
    return first


def _refused(db: Session, settings: Settings, e: AppError, account: str) -> int:
    db.rollback()
    reason = e.details.get("reason")
    if reason == "no_super_role":
        _err("no_super_role")
    elif reason in ("no_account", "not_super"):
        _err(reason, account=account)  # 找不到时不回显输入（可能误把密码当账号输了），提示里没有 {account}
        supers = admin.super_accounts(db)
        db.rollback()
        for s in supers:
            print(_text("item", sep=" / ", **_words(s)), file=sys.stderr)
        if not supers:
            print(_text("none", sep=" / "), file=sys.stderr)
    elif e.code == "request.invalid" and e.details.get("field") == "new_password":
        key = {"chars": "pw_chars", "length": "pw_length", "admin": "pw_admin", "mix": "pw_mix"}.get(reason, "pw_other")
        _err(key, min=settings.admin_password_min_len, max=settings.admin_password_max_len, reason=reason)
    else:
        _err("unexpected", kind=e.code)
    return 1


def _db_failed(e: DBAPIError, settings: Settings, committing: bool) -> None:
    orig = e.orig
    code = getattr(orig, "sqlstate", None)
    kind = type(orig).__name__ + (f" {code}" if code else "")
    if committing:
        _err("commit_unknown", kind=kind)
    elif isinstance(orig, psycopg.errors.LockNotAvailable):
        _err("lock_timeout", s=f"{settings.admin_recover_lock_timeout_s:g}")
    elif code is None or e.connection_invalidated:
        _err("db_down", kind=kind)
    else:
        _err("db_error", kind=kind)


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
