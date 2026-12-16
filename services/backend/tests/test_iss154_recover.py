"""ISS-154 超级管理员恢复命令 vco.cli.recover_admin（PLAN-041-v1 第九节 U1–U16）。

本机测试库（真实 PostgreSQL），不调用模型，全部是模拟的终端：“在终端里运行”在这里替换掉是不是终端的判断、
不显示的密码输入和账号确认输入；真正的终端在真实检查（C3）里用伪终端跑一次。
每次运行命令都核对：屏幕输出和捕获的日志（含数据库语句日志）里没有临时密码、密码摘要、数据库密码和设置里的密钥（U13）。
"""

from __future__ import annotations

import base64
import getpass
import io
import logging
import os
import sys
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from types import SimpleNamespace

import pytest
from pydantic import ValidationError
from sqlalchemy import func, select, update
from sqlalchemy.exc import OperationalError

from tests.admin_helpers import admin_client, alogin, make_admin, role_id, super_admin
from tests.concurrency import rows_locked, wait_waiters
from tests.conftest import TEST_DB
from tests.test_c2 import Pause, src_admin
from tests.test_iss134 import _audit_after, _last_audit_id, _snapshot
from vco import security
from vco.app import admin as admin_app
from vco.app.common import utcnow
from vco.config import Settings, get_settings
from vco.db import session_scope
from vco.models import AdminAuditLog, AdminLoginFailure, AdminRole, AdminSession, AdminUser

A = "/api/v1/admin"
TEMP_PW = "Temp-pass42"
OTHER_PW = "Other-pass2"  # make_admin 给登录客户端改成的密码


def _cli():
    from vco.cli import recover_admin

    return recover_admin


# ---------------- 准备 ----------------


@pytest.fixture
def w(app):
    """admin（超级管理员，已改密码）；boss2 另一个超级管理员（w.boss 是他已登录的客户端）；
    dsup 已停用的超级管理员（初始密码 w.dsup_pw）；low1 普通管理员（只有用户管理）。"""
    with admin_client(app) as s:  # 进入 with 才会跑启动流程（建默认管理员和超级管理员角色）
        super_admin(s)
        sup = next(r["id"] for r in s.get(f"{A}/roles").json()["items"] if r["is_super"])
        usr = role_id(s, "usr", ["users"])
        boss = make_admin(s, "boss2", [sup], app=app)
        dsup_pw = make_admin(s, "dsup", [sup])
        make_admin(s, "low1", [usr])
        d = _row("dsup")
        assert s.post(f"{A}/admins/{d.id}/disable", json={"version": d.version}).status_code == 200
        yield SimpleNamespace(app=app, s=s, boss=boss, sup=sup, usr=usr, dsup_pw=dsup_pw)


def _row(account: str) -> AdminUser:
    with session_scope() as db:
        return db.scalars(select(AdminUser).where(AdminUser.account == account)).one()


def _live_sessions(admin_id: str) -> int:
    with session_scope() as db:
        return db.scalar(select(func.count()).select_from(AdminSession).where(AdminSession.admin_id == admin_id, AdminSession.revoked_at.is_(None)))


def _failures(account: str) -> int:
    with session_scope() as db:
        return db.scalar(select(func.count()).select_from(AdminLoginFailure).where(AdminLoginFailure.account == account))


def _secrets(extra: tuple[str, ...] = ()) -> list[str]:
    """不能出现在屏幕和日志里的：临时密码、全部密码摘要、数据库密码、设置里的密钥。"""
    out = [TEMP_PW, "vco-dev-only", os.environ["VCO_TOKEN_SECRET"], *extra]
    out += [p.partition(":")[2] for p in os.environ["VCO_MASTER_KEYS"].split(",")]
    with session_scope() as db:
        out += list(db.scalars(select(AdminUser.password_hash)))
    return [s for s in out if s]


def _run(monkeypatch, capsys, caplog, *argv: str, tty: bool = False, stdin: str = "", confirm=(), passwords=(), extra_secrets: tuple[str, ...] = (), real_getpass: bool = False):
    """运行命令。tty=True 时模拟在终端里：confirm 依次是“再输一次账号”的输入，passwords 依次是不显示的密码输入；
    元素是异常类（KeyboardInterrupt / EOFError）时模拟按 Ctrl+C / Ctrl+D。real_getpass=True 时不替换命令里读密码的那一步。"""
    R = _cli()
    calls = {"input": 0, "getpass": 0}

    def feeder(kind, values):
        it = iter(values)

        def read(prompt=""):
            calls[kind] += 1
            v = next(it)
            if isinstance(v, type) and issubclass(v, BaseException):
                raise v
            return v

        return read

    monkeypatch.setattr(R, "_isatty", lambda: tty)
    monkeypatch.setattr(R, "_input", feeder("input", confirm))
    if not real_getpass:
        monkeypatch.setattr(R, "_getpass", feeder("getpass", passwords))
    monkeypatch.setattr(sys, "stdin", io.StringIO(stdin))
    caplog.clear()
    # 打开数据库语句日志一起抓（SQLAlchemy 默认只记 WARNING 以上）：命令的连接没有隐藏语句参数时，新密码的摘要会出现在这里
    with caplog.at_level(logging.DEBUG), caplog.at_level(logging.INFO, logger="sqlalchemy.engine"):
        code = R.main(list(argv))
    cap = capsys.readouterr()
    text = cap.out + cap.err
    logs = caplog.text
    caplog.clear()
    for s in _secrets(extra_secrets):
        assert s not in text, f"屏幕输出里有不该出现的内容：{s[:12]}…"
        assert s not in logs, f"日志里有不该出现的内容：{s[:12]}…"
    return SimpleNamespace(code=code, out=cap.out, err=cap.err, text=text, calls=calls, stdin_left=sys.stdin.read())


def _unchanged(fn):
    """fn() 前后数据完全没变，也没有多出操作记录。"""
    before, last = _snapshot(), _last_audit_id()
    r = fn()
    assert _snapshot() == before
    assert [(x.action, x.result) for x in _audit_after(last)] == []
    return r


def _cmd_audit(last: int) -> list[tuple]:
    return [(x.admin_id, x.account, x.action, x.target_type, x.target_id, x.target_label, x.result) for x in _audit_after(last)]


# ---------------- U1 重设成功 ----------------


def test_u1_reset_password_success(w, monkeypatch, capsys, caplog):
    boss = _row("boss2")
    with src_admin(w.app, "203.0.113.70") as x:  # 从一个来源连续输错 5 次：这个来源被锁
        for _ in range(5):
            alogin(x, "boss2", "wrong-1")
    with src_admin(w.app, "203.0.113.71") as y:  # 别的账号的输错记录：不能被清掉
        alogin(y, "low1", "wrong-1")
    assert _failures("boss2") == 1 and _failures("low1") == 1 and _live_sessions(boss.id) == 1
    last = _last_audit_id()

    r = _run(monkeypatch, capsys, caplog, "reset-password", "boss2", "--batch", stdin=TEMP_PW + "\n")

    assert r.code == 0, r.text
    assert TEST_DB in r.out and "127.0.0.1" in r.out  # 先显示连的是哪个数据库
    assert "被锁" in r.out  # 账号现在的情况
    assert "已重设" in r.out and "Password reset" in r.out  # 中英都写（Q3）
    assert "下一个整点" in r.out  # 同一网络每小时输错上限不清
    assert "还是停用状态" not in r.out
    after = _row("boss2")
    assert after.must_change_password and after.version == boss.version + 1
    assert security.verify_password(TEMP_PW, after.password_hash)
    assert after.disabled_at is None
    assert _failures("boss2") == 0 and _failures("low1") == 1  # 只清这个账号的
    assert _live_sessions(boss.id) == 0
    with session_scope() as db:
        assert set(db.scalars(select(AdminSession.revoked_reason).where(AdminSession.admin_id == boss.id))) == {"password_reset"}
    assert _cmd_audit(last) == [(None, "", "admin_reset_password", "admin", boss.id, "boss2", "ok")]

    assert w.boss.get(f"{A}/me").status_code == 401  # 旧登录作废
    with src_admin(w.app, "203.0.113.72") as c:
        assert alogin(c, "boss2", OTHER_PW).json()["code"] == "admin.bad_credentials"  # 旧密码不能登录
        r2 = alogin(c, "boss2", TEMP_PW)
        assert r2.status_code == 200 and r2.json()["admin"]["must_change_password"]
        assert c.get(f"{A}/admins").json()["code"] == "admin.password_change_required"  # 必须先改密码


def test_u1_reset_disabled_super_reminds_enable(w, monkeypatch, capsys, caplog):
    r = _run(monkeypatch, capsys, caplog, "reset-password", "dsup", "--batch", stdin=TEMP_PW + "\n")
    assert r.code == 0, r.text
    assert "停用中" in r.out and "还是停用状态" in r.out and "enable dsup" in r.out
    assert _row("dsup").disabled_at is not None  # 重设不顺带启用


def test_u1_interactive_reads_password_hidden_and_confirms(w, monkeypatch, capsys, caplog):
    """在终端里：账号确认用普通输入（一次），临时密码用不显示的输入（两次）。"""
    r = _run(monkeypatch, capsys, caplog, "reset-password", "boss2", tty=True, confirm=["boss2"], passwords=[TEMP_PW, TEMP_PW])
    assert r.code == 0, r.text
    assert r.calls == {"input": 1, "getpass": 2}
    assert security.verify_password(TEMP_PW, _row("boss2").password_hash)


# ---------------- U2 与后台重置、启用比对 ----------------


def _facts(account: str, before: AdminUser, last: int) -> dict:
    a = _row(account)
    with session_scope() as db:
        reasons = sorted(set(db.scalars(select(AdminSession.revoked_reason).where(AdminSession.admin_id == a.id, AdminSession.revoked_at.is_not(None)))))
        audits = [(x.action, x.target_type, x.target_id == a.id, x.target_label == account, x.result) for x in db.scalars(select(AdminAuditLog).where(AdminAuditLog.id > last, AdminAuditLog.target_id == a.id))]
    return {
        "failures": _failures(account),
        "live_sessions": _live_sessions(a.id),
        "revoked_reasons": reasons,
        "must_change": a.must_change_password,
        "disabled": a.disabled_at is not None,
        "version_delta": a.version - before.version,
        "audits": audits,
    }


def _operators(last: int, admin_id: str) -> tuple:
    with session_scope() as db:
        return tuple(db.execute(select(AdminAuditLog.admin_id, AdminAuditLog.account).where(AdminAuditLog.id > last, AdminAuditLog.target_id == admin_id)).one())


def test_u2_same_result_as_admin_reset_and_enable(w, monkeypatch, capsys, caplog):
    make_admin(w.s, "sup2", [w.sup], app=w.app)  # 两个同样情况的超级管理员：各有一个登录、一条输错记录
    make_admin(w.s, "sup3", [w.sup], app=w.app)
    for i, acc in enumerate(("sup2", "sup3")):
        with src_admin(w.app, f"203.0.113.8{i}") as x:
            alogin(x, acc, "wrong-1")
    b2, b3, last = _row("sup2"), _row("sup3"), _last_audit_id()
    assert _facts("sup2", b2, last) == _facts("sup3", b3, last)

    assert w.s.post(f"{A}/admins/{b2.id}/reset-password", json={"version": b2.version}).status_code == 200
    r = _run(monkeypatch, capsys, caplog, "reset-password", "sup3", "--batch", stdin=TEMP_PW + "\n")
    assert r.code == 0, r.text
    f2, f3 = _facts("sup2", b2, last), _facts("sup3", b3, last)
    assert f2 == f3, (f2, f3)
    assert f3["audits"] == [("admin_reset_password", "admin", True, True, "ok")] and f3["failures"] == 0 and f3["live_sessions"] == 0
    admin_id = _row("admin").id
    assert _operators(last, b2.id) == (admin_id, "admin") and _operators(last, b3.id) == (None, "")  # 只有操作者不同

    for acc in ("sup2", "sup3"):
        a = _row(acc)
        assert w.s.post(f"{A}/admins/{a.id}/disable", json={"version": a.version}).status_code == 200
    b2, b3, last = _row("sup2"), _row("sup3"), _last_audit_id()
    assert w.s.post(f"{A}/admins/{b2.id}/enable", json={"version": b2.version}).status_code == 200
    r = _run(monkeypatch, capsys, caplog, "enable", "sup3", "--batch")
    assert r.code == 0, r.text
    f2, f3 = _facts("sup2", b2, last), _facts("sup3", b3, last)
    assert f2 == f3, (f2, f3)
    assert f3["audits"] == [("admin_enable", "admin", True, True, "ok")] and not f3["disabled"] and f3["version_delta"] == 1
    assert _operators(last, b2.id) == (admin_id, "admin") and _operators(last, b3.id) == (None, "")


# ---------------- U3、U4 启用 ----------------


def test_u3_enable_success(w, monkeypatch, capsys, caplog):
    d, last = _row("dsup"), _last_audit_id()
    r = _run(monkeypatch, capsys, caplog, "enable", " DSUP ", "--batch")  # 账号不分大小写（与后台登录相同）
    assert r.code == 0, r.text
    assert "停用中" in r.out and "已启用" in r.out and "Enabled" in r.out
    after = _row("dsup")
    assert after.disabled_at is None and after.version == d.version + 1
    assert after.password_hash == d.password_hash and after.must_change_password == d.must_change_password
    assert _cmd_audit(last) == [(None, "", "admin_enable", "admin", d.id, "dsup", "ok")]
    with src_admin(w.app, "203.0.113.90") as c:
        assert alogin(c, "dsup", w.dsup_pw).status_code == 200


def test_u3_interactive_enable_confirms_account(w, monkeypatch, capsys, caplog):
    r = _run(monkeypatch, capsys, caplog, "enable", "dsup", tty=True, confirm=["DSUP"])
    assert r.code == 0, r.text
    assert r.calls == {"input": 1, "getpass": 0}
    assert _row("dsup").disabled_at is None


def test_u4_enable_not_needed(w, monkeypatch, capsys, caplog):
    r = _unchanged(lambda: _run(monkeypatch, capsys, caplog, "enable", "boss2", "--batch"))
    assert r.code == 0 and "不需要启用" in r.out, r.text


# ---------------- U5 找不到、不是超级管理员、还没有超级管理员角色 ----------------


@pytest.mark.parametrize("action", ["reset-password", "enable"])
def test_u5_unknown_account(w, monkeypatch, capsys, caplog, action):
    r = _unchanged(lambda: _run(monkeypatch, capsys, caplog, action, "nobody", "--batch", stdin=TEMP_PW + "\n"))
    assert r.code == 1 and "找不到账号" in r.err, r.text
    assert "nobody" not in r.text  # 不回显输入的账号（可能误把密码当账号输了）
    for acc in ("admin", "boss2", "dsup"):  # 列出现有超级管理员（每人一行“  账号：”；英文提示里本来就有 admin，不能只查单词）
        assert f"  {acc}：" in r.err, r.text
    assert "low1" not in r.err


def test_u5_password_typed_as_account_not_echoed(w, monkeypatch, capsys, caplog):
    """把临时密码误输成账号：账号会先转小写，原样和小写都不能出现在输出和日志里。"""
    r = _unchanged(lambda: _run(monkeypatch, capsys, caplog, "reset-password", TEMP_PW, "--batch", stdin=TEMP_PW + "\n", extra_secrets=(TEMP_PW.lower(),)))
    assert r.code == 1 and "找不到账号" in r.err, r.text


@pytest.mark.parametrize("action", ["reset-password", "enable"])
def test_u5_not_super(w, monkeypatch, capsys, caplog, action):
    r = _unchanged(lambda: _run(monkeypatch, capsys, caplog, action, "low1", "--batch", stdin=TEMP_PW + "\n"))
    assert r.code == 1 and "只能救超级管理员" in r.err, r.text
    assert "  boss2：" in r.err and "  low1：" not in r.err, r.text


def test_u5_no_super_role_yet(monkeypatch, capsys, caplog):
    """后端服务从没启动过：还没有超级管理员角色和 admin。"""
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(AdminRole)) == 0
    r = _run(monkeypatch, capsys, caplog, "reset-password", "admin", "--batch", stdin=TEMP_PW + "\n")
    assert r.code == 1 and "先启动一次后端服务" in r.err, r.text
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(AdminUser)) == 0


# ---------------- U6 密码不合规、两遍不同 ----------------


@pytest.mark.parametrize(
    "pw,expect",
    [("abc defg1", "空格"), ("Ab1", "8–64"), ("a" * 64 + "1", "8–64"), ("abcdefgh", "同时有字母和数字"), ("12345678", "同时有字母和数字")],
)
def test_u6_password_rules(w, monkeypatch, capsys, caplog, pw, expect):
    r = _unchanged(lambda: _run(monkeypatch, capsys, caplog, "reset-password", "boss2", "--batch", stdin=pw + "\n", extra_secrets=(pw,)))
    assert r.code == 1 and expect in r.err, r.text


def test_u6_password_cannot_be_admin(w, monkeypatch, capsys, caplog):
    monkeypatch.setattr(get_settings(), "admin_password_min_len", 5)  # 默认至少 8 位时 admin 先按长度不合格
    r = _unchanged(lambda: _run(monkeypatch, capsys, caplog, "reset-password", "boss2", "--batch", stdin="Admin\n", extra_secrets=("Admin",)))
    assert r.code == 1 and "不能是 admin" in r.err, r.text


def test_u6_passwords_differ(w, monkeypatch, capsys, caplog):
    r = _unchanged(lambda: _run(monkeypatch, capsys, caplog, "reset-password", "boss2", tty=True, confirm=["boss2"], passwords=[TEMP_PW, "Temp-pass43"], extra_secrets=("Temp-pass43",)))
    assert r.code == 1 and "两次输入的临时密码不一样" in r.err, r.text


# ---------------- U7 确认不一致、--batch 用错 ----------------


def test_u7_confirm_mismatch(w, monkeypatch, capsys, caplog):
    r = _unchanged(lambda: _run(monkeypatch, capsys, caplog, "reset-password", "boss2", tty=True, confirm=["admin"], passwords=[TEMP_PW, TEMP_PW]))
    assert r.code == 1 and "账号不一致" in r.err, r.text
    assert r.calls["getpass"] == 0  # 账号对不上就不再问密码


def test_u7_batch_in_terminal_refused(w, monkeypatch, capsys, caplog):
    r = _unchanged(lambda: _run(monkeypatch, capsys, caplog, "reset-password", "boss2", "--batch", tty=True, stdin=TEMP_PW + "\n"))
    assert r.code == 2 and "用法" in r.err, r.text


def test_u7_pipe_without_batch_refused(w, monkeypatch, capsys, caplog):
    r = _unchanged(lambda: _run(monkeypatch, capsys, caplog, "reset-password", "boss2", tty=False, stdin=TEMP_PW + "\n"))
    assert r.code == 2 and "用法" in r.err, r.text


# ---------------- U8 用法错误 ----------------


@pytest.mark.parametrize(
    "argv",
    [(), ("reset-password",), ("reset-password", "boss2", TEMP_PW), ("frobnicate", "boss2"), ("reset-password", "boss2", "--batch", "--batch"), ("enable", "boss2", "--bach")],
)
def test_u8_usage_errors(w, monkeypatch, capsys, caplog, argv):
    r = _unchanged(lambda: _run(monkeypatch, capsys, caplog, *argv, tty=True, confirm=["boss2"], passwords=[TEMP_PW, TEMP_PW]))
    assert r.code == 2 and "用法" in r.err and "Usage" in r.err, r.text
    assert r.calls == {"input": 0, "getpass": 0}


# ---------------- U9 中途出错、设置不全、Ctrl+C / Ctrl+D ----------------


def test_u9_database_error_mid_transaction(w, monkeypatch, capsys, caplog):
    """写新密码时数据库出错（摘要超过列宽）：整个事务撤回；报错里不带语句参数（摘要）。"""
    marker = "H" * 300
    monkeypatch.setattr(security, "hash_password", lambda pw: marker)
    r = _unchanged(lambda: _run(monkeypatch, capsys, caplog, "reset-password", "boss2", "--batch", stdin=TEMP_PW + "\n", extra_secrets=(marker,)))
    assert r.code == 1 and "数据库出错" in r.err, r.text
    assert "UPDATE" not in r.text and "sqlalche.me" not in r.text  # 不打印原始报错


def test_u9_database_unreachable(w, monkeypatch, capsys, caplog):
    bad = get_settings().model_copy(update={"database_url": "postgresql+psycopg://vco:vco-dev-only@127.0.0.1:1/vco_test"})
    monkeypatch.setattr(_cli(), "get_settings", lambda: bad)
    r = _unchanged(lambda: _run(monkeypatch, capsys, caplog, "reset-password", "boss2", "--batch", stdin=TEMP_PW + "\n"))
    assert r.code == 1 and "连不上" in r.err, r.text


def test_u9_settings_invalid_value_not_shown(w, monkeypatch, capsys, caplog):
    leak = "Short-Leak9"

    def broken():
        return Settings(token_secret=leak)

    monkeypatch.setattr(_cli(), "get_settings", broken)
    r = _unchanged(lambda: _run(monkeypatch, capsys, caplog, "reset-password", "boss2", "--batch", stdin=TEMP_PW + "\n", extra_secrets=(leak,)))
    assert r.code == 1 and "设置有问题" in r.err and "VCO_TOKEN_SECRET" in r.err, r.text


def test_u9_settings_malformed_master_key_not_shown(w, monkeypatch, capsys, caplog):
    """主密钥的版本号那一段写错（不是数字）：检查报错的原文带着这一段（int() 解析失败，引号里），命令不能照印。
    密钥那一段要合格：不合格时先报“必须是 32 字节”，原文就不带值了。"""
    leak = "c2VjcmV0LWtleS1uby12ZXJzaW9u"
    key = base64.b64encode(b"k" * 32).decode()
    with pytest.raises(ValidationError) as raw:  # 前提：原始报错里确实带着这一段
        Settings(master_keys=f"{leak}:{key}")
    assert leak in str(raw.value)
    monkeypatch.setattr(_cli(), "get_settings", lambda: Settings(master_keys=f"{leak}:{key}"))
    r = _unchanged(lambda: _run(monkeypatch, capsys, caplog, "enable", "dsup", "--batch", extra_secrets=(leak,)))
    assert r.code == 1 and "设置有问题" in r.err and "invalid literal" in r.err, r.text


def test_u9_settings_bad_field_named(w, monkeypatch, capsys, caplog):
    monkeypatch.setenv("VCO_DB_POOL_SIZE", "Leaky-Value7")
    monkeypatch.setattr(_cli(), "get_settings", lambda: Settings())
    r = _unchanged(lambda: _run(monkeypatch, capsys, caplog, "enable", "dsup", "--batch", extra_secrets=("Leaky-Value7",)))
    assert r.code == 1 and "VCO_DB_POOL_SIZE" in r.err, r.text


@pytest.mark.parametrize(
    "confirm,passwords",
    [
        ([KeyboardInterrupt], []),
        ([EOFError], []),
        (["boss2"], [KeyboardInterrupt]),
        (["boss2"], [EOFError]),
        (["boss2"], [TEMP_PW, KeyboardInterrupt]),
    ],
)
def test_u9_cancel_with_ctrl_c_or_d(w, monkeypatch, capsys, caplog, confirm, passwords):
    r = _unchanged(lambda: _run(monkeypatch, capsys, caplog, "reset-password", "boss2", tty=True, confirm=confirm, passwords=passwords))
    assert r.code == 1 and "已取消" in r.err and "Cancelled" in r.err, r.text


def test_u9_batch_without_password_line(w, monkeypatch, capsys, caplog):
    r = _unchanged(lambda: _run(monkeypatch, capsys, caplog, "reset-password", "boss2", "--batch", stdin=""))
    assert r.code == 1 and "已取消" in r.err, r.text


def test_u9_terminal_cannot_hide_input(w, monkeypatch, capsys, caplog):
    """终端不能隐藏输入：标准库 getpass 会提醒一句后改成显示着读（fallback_getpass）。命令要在读之前停下：
    一个字都不读、不出现“密码可能会显示”的提醒、什么都不改。不替换命令里读密码的那一步，只让 getpass 走这条退回路径。"""
    monkeypatch.setattr(getpass, "getpass", lambda prompt="Password: ", stream=None: getpass.fallback_getpass(prompt, stream))
    r = _unchanged(lambda: _run(monkeypatch, capsys, caplog, "reset-password", "boss2", tty=True, confirm=["boss2"], stdin=TEMP_PW + "\n", real_getpass=True))
    assert r.code == 1 and "不能隐藏输入" in r.err, r.text
    assert r.stdin_left == TEMP_PW + "\n"  # 标准输入没被读
    assert "echoed" not in r.text


@pytest.mark.parametrize("when", ["before", "after"])
def test_u9_commit_fails_or_interrupted(w, monkeypatch, capsys, caplog, when):
    """最后一步提交时出错（还没生效）或被打断（已经生效）：都说“不确定有没有生效”，并说怎么确认；不说“已取消”“数据库出错”。"""
    R = _cli()

    class FlakySession(R.Session):
        def commit(self):
            if when == "after":
                super().commit()
                raise KeyboardInterrupt
            raise OperationalError("COMMIT", None, ConnectionError("connection lost"))

    monkeypatch.setattr(R, "Session", FlakySession)
    before = _row("boss2")
    r = _run(monkeypatch, capsys, caplog, "reset-password", "boss2", "--batch", stdin=TEMP_PW + "\n")
    assert r.code == 1 and "不确定有没有生效" in r.err and "unknown whether" in r.err, r.text
    assert "已取消" not in r.err and "数据库出错" not in r.err
    assert ("interrupted" if when == "after" else "ConnectionError") in r.err
    after = _row("boss2")
    assert (after.version == before.version + 1) == (when == "after")


# ---------------- U10 与登录同时（照 test_c2 T8 的做法） ----------------


def test_u10_reset_while_login_after_password_check(w, monkeypatch, capsys, caplog):
    """登录核对完旧密码后停住 → 命令重设并提交 → 放行：旧密码建不出登录。"""
    gate = Pause()
    real = security.verify_password

    def check(pw, h):
        ok = real(pw, h)
        if pw == OTHER_PW:
            gate.hit()
        return ok

    boss_id = _row("boss2").id
    w.boss.post(f"{A}/auth/logout")
    monkeypatch.setattr(security, "verify_password", check)
    gate.armed = True
    with src_admin(w.app, "203.0.113.100") as b, ThreadPoolExecutor(1) as ex:
        fut = ex.submit(alogin, b, "boss2", OTHER_PW)
        assert gate.reached.wait(15)
        r = _run(monkeypatch, capsys, caplog, "reset-password", "boss2", "--batch", stdin=TEMP_PW + "\n")
        assert r.code == 0, r.text
        gate.go.set()
        login_r = fut.result(15)
    assert login_r.json().get("code") == "admin.bad_credentials", login_r.text
    assert _live_sessions(boss_id) == 0


def test_u10_reset_queued_behind_login(w, monkeypatch):
    """登录已建好会话、还没提交时停住 → 命令开始（应在管理员行上排队）→ 放行登录 → 命令继续：登录建的会话被作废。"""
    gate = Pause()
    real_audit = admin_app.audit

    def audit(db, admin, action, *a, **k):
        if action == "login" and admin is not None and admin.account == "boss2":
            gate.hit()
        return real_audit(db, admin, action, *a, **k)

    boss_id = _row("boss2").id
    w.boss.post(f"{A}/auth/logout")
    monkeypatch.setattr(admin_app, "audit", audit)
    gate.armed = True

    def recover():
        with session_scope() as db:
            admin_app.recover_reset_password(db, get_settings(), "boss2", TEMP_PW)

    with src_admin(w.app, "203.0.113.101") as b, ThreadPoolExecutor(2) as ex:
        login_f = ex.submit(alogin, b, "boss2", OTHER_PW)
        assert gate.reached.wait(15)
        rec_f = ex.submit(recover)
        wait_waiters(1, "admin_users")
        gate.go.set()
        login_r = login_f.result(15)
        rec_f.result(15)
        assert login_r.status_code == 200, login_r.text
        assert b.get(f"{A}/me").json().get("code") == "admin.session_expired"
    assert _live_sessions(boss_id) == 0
    assert security.verify_password(TEMP_PW, _row("boss2").password_hash)


def test_u10_reset_waits_for_login_holding_failure_row(w, monkeypatch):
    """加锁顺序（与登录、后台重置相同：先输错记录、后管理员行）。同一来源已有一条输错记录：登录锁着这一行、核对完密码后停住 →
    命令开始，应先在输错记录上排队（不能先锁管理员行）→ 放行：登录建好会话并提交，命令接着作废它、写新密码，两边都不出错。
    顺序反了：命令锁着管理员行等输错记录，登录锁着输错记录等管理员行，数据库判死锁（40P01），其中一边出错。
    前两个 U10 用的是新来源，登录新插入的那一行命令看不见、不会在上面排队，测不到这个顺序。"""
    gate = Pause()
    real = security.verify_password

    def check(pw, h):
        ok = real(pw, h)
        if pw == OTHER_PW:
            gate.hit()
        return ok

    boss_id = _row("boss2").id
    w.boss.post(f"{A}/auth/logout")
    monkeypatch.setattr(security, "verify_password", check)

    def recover():
        with session_scope() as db:
            admin_app.recover_reset_password(db, get_settings(), "boss2", TEMP_PW)

    with src_admin(w.app, "203.0.113.102") as b, ThreadPoolExecutor(2) as ex:
        assert alogin(b, "boss2", "Wrong-pass1").json().get("code") == "admin.bad_credentials"
        assert _failures("boss2") == 1  # 这一行已提交：命令的删除看得见，会在它上面排队
        gate.armed = True
        login_f = ex.submit(alogin, b, "boss2", OTHER_PW)
        assert gate.reached.wait(15)
        rec_f = ex.submit(recover)
        wait_waiters(1, "admin_login_failures")
        gate.go.set()
        login_r = login_f.result(15)
        rec_f.result(15)
        assert login_r.status_code == 200, login_r.text
        assert b.get(f"{A}/me").json().get("code") == "admin.session_expired"
    assert _live_sessions(boss_id) == 0
    assert _failures("boss2") == 0
    assert security.verify_password(TEMP_PW, _row("boss2").password_hash)


# ---------------- U11 后台拿旧版本号操作同一账号 ----------------


def test_u11_admin_with_stale_version_gets_conflict(w, monkeypatch, capsys, caplog):
    b, d = _row("boss2"), _row("dsup")
    assert _run(monkeypatch, capsys, caplog, "reset-password", "boss2", "--batch", stdin=TEMP_PW + "\n").code == 0
    assert _run(monkeypatch, capsys, caplog, "enable", "dsup", "--batch").code == 0
    for path, version in ((f"{A}/admins/{b.id}/reset-password", b.version), (f"{A}/admins/{b.id}/disable", b.version), (f"{A}/admins/{d.id}/disable", d.version)):
        r = w.s.post(path, json={"version": version})
        assert r.status_code == 409 and r.json()["code"] == "admin.conflict", (path, r.text)
    r = w.s.put(f"{A}/admins/{b.id}/roles", json={"role_ids": [w.sup], "version": b.version})
    assert r.json()["code"] == "admin.conflict", r.text


# ---------------- U12 正式环境照常运行 ----------------


def test_u12_runs_in_production(w, monkeypatch, capsys, caplog, tmp_path):
    prod = Settings(env="production", web_origin="https://vco.example.com", admin_origin="https://admin.vco.example.com", email_mode="off", audio_dir=str(tmp_path), admin_initial_password="Initial-pass9")
    monkeypatch.setattr(_cli(), "get_settings", lambda: prod)
    r = _run(monkeypatch, capsys, caplog, "reset-password", "boss2", "--batch", stdin=TEMP_PW + "\n", extra_secrets=("Initial-pass9",))
    assert r.code == 0, r.text
    assert security.verify_password(TEMP_PW, _row("boss2").password_hash)
    # 对照：开发命令 set_password 在正式环境拒绝
    from vco.devtools import set_password

    monkeypatch.setattr(set_password, "get_settings", lambda: prod)
    assert set_password.main(["someone@example.com", "Some-pass1"]) == 2


# ---------------- U13 秘密不出现（每次运行都由 _run 核对；这里补记录和提示） ----------------


def test_u13_secrets_not_in_audit_or_prompts(w, monkeypatch, capsys, caplog):
    prompts: list[str] = []
    R = _cli()
    r = _run(monkeypatch, capsys, caplog, "reset-password", "boss2", tty=True, confirm=["boss2"], passwords=[TEMP_PW, TEMP_PW])
    assert r.code == 0, r.text
    with session_scope() as db:
        for x in db.scalars(select(AdminAuditLog)):
            assert TEMP_PW not in f"{x.account}{x.target_id}{x.target_label}{x.result}"
    # 提示文字本身也不带密码：记下传给输入函数的提示
    monkeypatch.setattr(R, "_isatty", lambda: True)
    monkeypatch.setattr(R, "_input", lambda p="": prompts.append(p) or "boss2")
    monkeypatch.setattr(R, "_getpass", lambda p="": prompts.append(p) or "Temp-pass77")
    assert R.main(["reset-password", "boss2"]) == 0
    capsys.readouterr()
    assert len(prompts) == 3 and all("Temp-pass" not in p for p in prompts)


# ---------------- U14 等锁上限 ----------------


@pytest.mark.parametrize("held", ["super_role", "admin_row"])
@pytest.mark.parametrize("action", ["reset-password", "enable"])
def test_u14_lock_timeout(w, monkeypatch, capsys, caplog, held, action):
    monkeypatch.setattr(get_settings(), "admin_recover_lock_timeout_s", 0.5)
    account = "boss2" if action == "reset-password" else "dsup"
    stmt = select(AdminRole).where(AdminRole.is_super) if held == "super_role" else select(AdminUser).where(AdminUser.account == account)

    def go():
        with rows_locked(stmt):
            return _run(monkeypatch, capsys, caplog, action, account, "--batch", stdin=TEMP_PW + "\n")

    r = _unchanged(go)
    assert r.code == 1 and "稍后重试" in r.err, r.text


# ---------------- U15 与维护清理同时（照 test_c2 T9 的做法） ----------------


def test_u15_purge_and_recover_do_not_deadlock(w):
    boss_id = _row("boss2").id
    with src_admin(w.app, "203.0.113.110") as x:
        alogin(x, "boss2", "wrong-1")  # 一条输错记录
    old = utcnow() - timedelta(days=40)
    with session_scope() as db:  # 过期的会话（还没作废）与过期的输错记录：维护清理与重设都要碰这两种行
        db.execute(update(AdminSession).where(AdminSession.admin_id == boss_id).values(last_used_at=old, created_at=old))
        db.execute(update(AdminLoginFailure).values(updated_at=utcnow() - timedelta(days=2), locked_until=None))
    errors: list[BaseException] = []

    def purge():
        with session_scope() as db:
            admin_app.purge(db, get_settings())

    def recover():
        with session_scope() as db:
            admin_app.recover_reset_password(db, get_settings(), "boss2", TEMP_PW)

    with ThreadPoolExecutor(2) as ex:
        with rows_locked(select(AdminSession).where(AdminSession.admin_id == boss_id)):
            pf = ex.submit(purge)
            wait_waiters(1, None)
            rf = ex.submit(recover)
            wait_waiters(2, None)
        for f in (pf, rf):
            try:
                f.result(15)
            except BaseException as e:  # noqa: BLE001
                errors.append(e)
    assert not errors, errors
    assert _failures("boss2") == 0 and _live_sessions(boss_id) == 0
    assert security.verify_password(TEMP_PW, _row("boss2").password_hash)


# ---------------- U16 与后台“改角色”同时进行的启用 ----------------


def test_u16_enable_and_role_change_together(w):
    d = _row("dsup")
    results: dict[str, object] = {}

    def recover():
        with session_scope() as db:
            results["enable"] = admin_app.recover_enable(db, get_settings(), "dsup")

    def roles():
        results["roles"] = w.s.put(f"{A}/admins/{d.id}/roles", json={"role_ids": [w.sup, w.usr], "version": d.version})

    with ThreadPoolExecutor(2) as ex:
        with rows_locked(select(AdminRole).where(AdminRole.is_super)):
            futs = [ex.submit(roles), ex.submit(recover)]
            wait_waiters(2, "admin_roles")
        for f in futs:
            f.result(15)
    r = results["roles"]
    assert (r.status_code == 200) or (r.json()["code"] == "admin.conflict"), r.text
    after = _row("dsup")
    assert after.disabled_at is None
    assert after.version == d.version + (2 if r.status_code == 200 else 1)


# ---------------- 列出超级管理员 ----------------


def test_super_accounts_lists_state(w):
    with src_admin(w.app, "203.0.113.120") as x:
        for _ in range(5):
            alogin(x, "boss2", "wrong-1")
    with session_scope() as db:
        got = {s.account: (s.disabled, s.locked) for s in admin_app.super_accounts(db)}
    assert got == {"admin": (False, False), "boss2": (False, True), "dsup": (True, False)}
