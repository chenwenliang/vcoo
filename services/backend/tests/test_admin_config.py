"""F18.6 配置管理（发信设置，PLAN-010-v1-F18.6）：后台保存立即生效、没配置时沿用服务器配置文件、密码加密与重填规则（Q2）、
测试信与失败分类、证书检查（Q1）、次数上限（Q5）、改回服务器配置文件（Q3）、本机测试收件箱显示（Q4）、ISS-111（Q8）、权限与操作记录。

发信服务器用本机假 SMTP 服务（tests/smtp_stub.py，模拟）。"""

from __future__ import annotations

import os
import socket
import subprocess
import sys
import tempfile
from pathlib import Path

import pytest
from sqlalchemy import select, text

from tests import smtp_stub
from tests.admin_helpers import admin_client, make_admin, role_id, super_admin
from tests.conftest import ROOT, register
from vco.config import Settings, get_settings
from vco.db import session_scope
from vco.models import AdminAuditLog, DevOutbox, MailSettings, User

FROM = "VCO <no-reply@example.com>"
# 换成假 SMTP 类、只看失败分类的测试：smtp.example.com 放行，不做公共实例的内网检查（那项检查见 test_c2 T16，PLAN-015-v1-C2 Q8）
_FAKE_HOST_OK = Settings(mail_host_allowlist=["smtp.example.com"])


def _free_base() -> int:
    """找 3 个连着的空闲端口。"""
    for base in range(18900, 19900, 3):
        ok = True
        for p in range(base, base + 3):
            with socket.socket() as s:
                try:
                    s.bind(("127.0.0.1", p))
                except OSError:
                    ok = False
                    break
        if ok:
            return base
    raise RuntimeError("没有空闲端口")


@pytest.fixture(scope="module")
def stub():
    st = smtp_stub.start(Path(tempfile.mkdtemp(prefix="vco-smtp-")), _free_base())
    yield st
    st.stop()


@pytest.fixture(autouse=True)
def _ca(stub, monkeypatch):
    """检查证书时信任测试 CA；每个测试清空假服务收到的信。"""
    monkeypatch.setenv("VCO_SMTP_CA_FILE", str(stub.ca_file))
    monkeypatch.setenv("VCO_SMTP_TIMEOUT_S", "5")
    get_settings.cache_clear()
    stub.clear()
    yield
    get_settings.cache_clear()


@pytest.fixture
def sa(app):
    with admin_client(app) as c:
        super_admin(c)
        yield c


def form(stub, **over) -> dict:
    f = {
        "mode": "smtp",
        "host": smtp_stub.HOST,
        "port": stub.starttls_port,
        "security": "starttls",
        "username": smtp_stub.USER,
        "password": smtp_stub.PASSWORD,
        "from_addr": FROM,
        "register_notice": True,
    }
    f.update(over)
    return f


def get(c):
    r = c.get("/api/v1/admin/config/mail")
    assert r.status_code == 200, r.text
    return r.json()


def save(c, body, version=None):
    if version is None:
        version = get(c)["version"]
    return c.put("/api/v1/admin/config/mail", json={**body, "version": version})


def test_mail(c, body, to="ok@example.com", lang="zh"):
    return c.post("/api/v1/admin/config/mail/test", json={**body, "to": to, "lang": lang})


test_mail.__test__ = False  # 不是测试用例


def rules(client):
    return client.get("/api/v1/auth/rules").json()["mail_available"]


def outbox(email):
    with session_scope() as db:
        return db.scalars(select(DevOutbox).where(DevOutbox.to_email == email.lower())).all()


def audits(action):
    with session_scope() as db:
        return [(a.target_id, a.target_label, a.result) for a in db.scalars(select(AdminAuditLog).where(AdminAuditLog.action == action).order_by(AdminAuditLog.id))]


def row() -> MailSettings:
    with session_scope() as db:
        r = db.get(MailSettings, 1)
        db.expunge(r)
        return r


# ---------------- 没配置时：与改动前相同 ----------------


def test_migration_row_unconfigured_and_env_used(sa, client):
    v = get(sa)
    # 测试环境服务器配置文件是本机测试收件箱：两种方式都不选中（Q4）
    assert v["source"] == "env" and v["status"] == "dev_outbox" and v["mode"] is None and v["password_mask"] is None
    assert v["version"] == 0  # 测试清空过数据；迁移后的开发库这一行是 1（见迁移测试）
    assert v["rules"]["port_min"] == 1 and v["rules"]["port_max"] == 65535 and v["rules"]["securities"] == ["starttls", "ssl", "none"]
    assert rules(client) is True
    r = register(client, "plain@example.com")
    assert r.json()["notice_sent"] is True and len(outbox("plain@example.com")) == 1


def test_env_config_keeps_starttls():
    """服务器配置文件里没有加密方式这一项：按改动前的 STARTTLS（“能不能发信”的规则见 test_auth_password.py test_mail_available_rules）。"""
    from vco.app.mailer import env_config

    assert env_config(Settings(email_mode="smtp", smtp_host="h", smtp_from="f@example.com")).security == "starttls"


def test_env_smtp_values_shown_without_password(sa, monkeypatch):
    monkeypatch.setenv("VCO_EMAIL_MODE", "smtp")
    monkeypatch.setenv("VCO_SMTP_HOST", "smtp.env.example.com")
    monkeypatch.setenv("VCO_SMTP_USER", "env-user")
    monkeypatch.setenv("VCO_SMTP_PASSWORD", "env-secret-password")
    monkeypatch.setenv("VCO_SMTP_FROM", FROM)
    get_settings.cache_clear()
    v = get(sa)
    assert v["source"] == "env" and v["status"] == "ok" and v["mode"] == "smtp" and v["host"] == "smtp.env.example.com" and v["username"] == "env-user"
    assert v["password_mask"] is None and "env-secret-password" not in str(v)
    # 第一次在后台保存：填了账号就要填密码（不复制服务器配置文件里的密码）
    r = save(sa, {"mode": "smtp", "host": "smtp.env.example.com", "port": 587, "security": "starttls", "username": "env-user", "password": None, "from_addr": FROM, "register_notice": True})
    assert r.status_code == 409 and r.json()["code"] == "admin.mail_password_required" and r.json()["details"]["reason"] == "missing"


# ---------------- 保存立即生效 ----------------


def test_save_smtp_takes_effect_without_restart(sa, client, stub, app):
    r = save(sa, form(stub))
    assert r.status_code == 200, r.text
    v = r.json()
    assert v["source"] == "admin" and v["status"] == "ok" and v["mode"] == "smtp" and v["version"] == 1
    assert smtp_stub.PASSWORD not in r.text
    # 密码只存加密内容
    rw = row()
    assert rw.password_ct and smtp_stub.PASSWORD.encode() not in rw.password_ct and rw.password_mask == "••••"  # 11 位以下只显示 ••••（Q7）
    # 注册：通知信走假 SMTP（不再写本机收件箱）
    r = register(client, "Fresh@Example.com", lang="en")
    assert r.status_code == 200 and r.json()["notice_sent"] is True
    assert outbox("fresh@example.com") == []
    m = stub.messages[-1]
    assert m["to"] == ["Fresh@example.com"] and m["subject"] == "Welcome to VCO" and m["tls"] and m["auth"] and m["header_from"] == FROM
    # 找回密码：同样按新设置发
    from tests.conftest import captcha, new_client

    c2 = new_client(app)
    r = c2.post("/api/v1/auth/password-reset", json={"email": "fresh@example.com", "ui_language": "zh", **captcha(c2)})
    assert r.status_code == 200
    assert "/reset-password?token=" in stub.messages[-1]["body"] and stub.messages[-1]["subject"] == "Reset your VCO password"  # 按账户的界面语言
    # 操作记录：不写密码
    assert audits("config_save") == [("smtp_pw", f"{smtp_stub.HOST}:{stub.starttls_port}", "ok")]
    with session_scope() as db:
        assert db.scalar(text("select count(*) from admin_audit_log where coalesce(target_label,'') like :p"), {"p": f"%{smtp_stub.PASSWORD}%"}) == 0


@pytest.mark.parametrize("sec,port_attr", [("ssl", "ssl_port"), ("none", "plain_port")])
def test_other_security_modes_send(sa, client, stub, sec, port_attr):
    assert save(sa, form(stub, security=sec, port=getattr(stub, port_attr))).status_code == 200
    assert register(client, f"{sec}@example.com").json()["notice_sent"] is True
    assert stub.messages[-1]["tls"] is (sec == "ssl")


def test_save_off_disables_reset_and_notice(sa, client, stub):
    assert save(sa, form(stub, mode="off")).status_code == 200
    assert get(sa)["status"] == "off" and rules(client) is False
    from tests.conftest import captcha

    r = client.post("/api/v1/auth/password-reset", json={"email": "x@example.com", "ui_language": "zh", **captcha(client)})
    assert r.json()["code"] == "auth.reset_unavailable"
    assert register(client, "off@example.com").json()["notice_sent"] is False
    assert stub.messages == [] and outbox("off@example.com") == []
    assert audits("config_save")[-1] == ("off", None, "ok")


def test_notice_switch_off(sa, client, stub):
    assert save(sa, form(stub, register_notice=False)).status_code == 200
    assert rules(client) is True
    assert register(client, "quiet@example.com").json()["notice_sent"] is False and stub.messages == []


def test_send_failure_on_register_does_not_break_signup(sa, client, stub):
    assert save(sa, form(stub, password="wrong-password")).status_code == 200
    r = register(client, "unlucky@example.com")
    assert r.status_code == 200 and r.json()["notice_sent"] is False


def test_notice_sent_after_commit_iss111(sa, client, stub, monkeypatch):
    """ISS-111（Q8）：发通知信时注册已经提交（另一个数据库连接能看到这个账户）。"""
    from vco.app import mailer

    assert save(sa, form(stub)).status_code == 200
    seen = []
    real = mailer.send_register_notice

    def spy(db, settings, cfg, to, lang):
        with session_scope() as other:
            seen.append(other.scalar(select(User.id).where(User.email == to)) is not None)
        return real(db, settings, cfg, to, lang)

    monkeypatch.setattr(mailer, "send_register_notice", spy)
    assert register(client, "order@example.com").json()["notice_sent"] is True
    assert seen == [True]


def test_failed_register_sends_nothing(sa, client, stub):
    assert save(sa, form(stub)).status_code == 200
    assert register(client, "dup@example.com").status_code == 200
    stub.clear()
    r = register(client, "dup@example.com")
    assert r.status_code == 409 and stub.messages == []


# ---------------- 输入检查 ----------------


@pytest.mark.parametrize(
    "over,field",
    [
        ({"port": 0}, "port"),
        ({"port": 70000}, "port"),
        ({"from_addr": "VCO"}, "from_addr"),
        ({"from_addr": "VCO <not-an-address>"}, "from_addr"),
        ({"host": ""}, "host"),
        ({"host": "smtp example.com"}, "host"),
        ({"host": "smtp.example.com/x"}, "host"),
        ({"host": "h" * 256}, "host"),
        ({"username": "a b"}, "username"),
        ({"password": "p" * 256}, "password"),
        # 审查中-1：这些以前能保存、发信时报 500
        ({"host": "a..com"}, "host"),
        ({"host": "x" * 64 + ".example.com"}, "host"),
        ({"username": "用户"}, "username"),
        ({"password": "密码密码"}, "password"),
        ({"from_addr": "VCO\n<a@example.com>"}, "from_addr"),
    ],
)
def test_invalid_input_rejected(sa, stub, over, field):
    r = save(sa, form(stub, **over))
    assert r.status_code == 422 and r.json()["code"] == "request.invalid" and r.json()["details"]["field"] == field
    assert get(sa)["source"] == "env"


def test_off_mode_allows_empty_server_fields(sa):
    r = save(sa, {"mode": "off", "host": "", "port": 587, "security": "starttls", "username": "", "password": None, "from_addr": "", "register_notice": True})
    assert r.status_code == 200 and r.json()["status"] == "off"


def test_incomplete_cannot_happen_for_smtp_but_status_rules(sa, stub):
    """SMTP 方式保存时服务器地址、端口、发件人必填，所以后台保存的不会是“没填全”。"""
    r = save(sa, form(stub, from_addr=""))
    assert r.status_code == 422 and r.json()["details"]["field"] == "from_addr"


# ---------------- 密码（Q2） ----------------


def test_password_kept_when_only_sender_changes(sa, client, stub):
    assert save(sa, form(stub)).status_code == 200
    ct = row().password_ct
    r = save(sa, form(stub, password=None, from_addr="Other <other@example.com>"))
    assert r.status_code == 200 and row().password_ct == ct
    assert audits("config_save")[-1][0] == "smtp"  # 没改密码
    assert register(client, "kept@example.com").json()["notice_sent"] is True and stub.messages[-1]["header_from"] == "Other <other@example.com>"


@pytest.mark.parametrize("over", [{"host": "127.0.0.1"}, {"port": 2525}, {"security": "ssl"}, {"username": "someone-else"}])
def test_password_required_when_identity_changes(sa, stub, over):
    assert save(sa, form(stub)).status_code == 200
    r = save(sa, form(stub, password=None, **over))
    assert r.status_code == 409 and r.json()["code"] == "admin.mail_password_required" and r.json()["details"]["reason"] == "changed"
    # 测试信同样
    r = test_mail(sa, form(stub, password=None, **over))
    assert r.status_code == 409 and r.json()["code"] == "admin.mail_password_required"
    assert stub.messages == []


def test_no_username_no_password(sa, stub):
    assert save(sa, form(stub)).status_code == 200
    r = save(sa, form(stub, username="", password=None))
    assert r.status_code == 200 and r.json()["password_mask"] is None and row().password_ct is None


def test_off_with_changed_server_drops_saved_password(sa, stub):
    assert save(sa, form(stub)).status_code == 200
    assert save(sa, form(stub, mode="off", host="other.example.com", password=None)).status_code == 200
    assert row().password_ct is None


def test_unreadable_password_reported_not_500(sa, client, stub):
    assert save(sa, form(stub)).status_code == 200
    with session_scope() as db:
        db.execute(text("update mail_settings set password_ct = :c"), {"c": b"broken-cipher-text"})
    v = get(sa)
    assert v["status"] == "password_unreadable" and rules(client) is False
    r = register(client, "broken@example.com")
    assert r.status_code == 200 and r.json()["notice_sent"] is False
    # 重新填密码后恢复
    assert save(sa, form(stub)).json()["status"] == "ok"


# ---------------- 两人同时改 ----------------


def test_version_conflict(sa, stub):
    v0 = get(sa)["version"]
    assert save(sa, form(stub), v0).status_code == 200
    r = save(sa, form(stub, from_addr="X <x@example.com>"), v0)
    assert r.status_code == 409 and r.json()["code"] == "admin.conflict"
    assert get(sa)["from_addr"] == FROM


# ---------------- 测试信 ----------------


def test_test_mail_ok_uses_unsaved_form_and_records(sa, stub):
    r = test_mail(sa, form(stub), lang="en")
    assert r.status_code == 200, r.text
    assert r.json()["ok"] is True and r.json()["reason"] is None and r.json()["last_test"]["ok"] is True
    m = stub.messages[-1]
    assert m["subject"] == "VCO test email" and "Sent by: admin" in m["body"] and m["to"] == ["ok@example.com"]
    v = get(sa)
    assert v["source"] == "env" and v["version"] == 0  # 设置本身没保存
    assert v["last_test"]["ok"] is True
    assert audits("config_test") == [(None, "ok@example.com", "ok")]
    assert smtp_stub.PASSWORD not in r.text
    r = test_mail(sa, form(stub))
    assert stub.messages[-1]["subject"] == "VCO 测试信" and "发送人：admin" in stub.messages[-1]["body"]


def _unused_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest.mark.parametrize(
    "over,to,reason,code",
    [
        ({"password": "wrong-password"}, "ok@example.com", "auth_failed", 535),
        ({"username": "", "password": None}, "ok@example.com", "auth_required", 530),
        ({}, "reject@example.com", "recipient_refused", 550),
        ({"from_addr": "badsender@example.com"}, "ok@example.com", "sender_refused", 553),
        ({"port": "plain"}, "ok@example.com", "tls_unsupported", None),  # STARTTLS 连不支持的端口
        ({"security": "ssl"}, "ok@example.com", "tls_failed", None),  # SSL 连 STARTTLS 端口
        ({"port": "unused", "security": "none"}, "ok@example.com", "refused", None),
        ({"host": "no-such-host.invalid"}, "ok@example.com", "host_not_found", None),
        ({}, "dataerr@example.com", "server_error", 554),
    ],
)
def test_test_mail_failure_reasons(sa, stub, over, to, reason, code):
    port = {"plain": stub.plain_port, "unused": _unused_port()}.get(over.get("port"), over.get("port", stub.starttls_port))
    r = test_mail(sa, form(stub, **{**over, "port": port}), to=to)
    assert r.status_code == 200, r.text
    b = r.json()
    assert b["ok"] is False and b["reason"] == reason and b["code"] == code
    assert "wrong-password" not in r.text and smtp_stub.PASSWORD not in r.text
    assert get(sa)["last_test"]["ok"] is False
    assert audits("config_test")[-1] == (None, to, "failed")


def test_certificate_checked_q1(sa, stub, monkeypatch):
    """不信任测试 CA 时（= 证书无法验证），STARTTLS / SSL 都失败；改回信任后通过。"""
    monkeypatch.setenv("VCO_SMTP_CA_FILE", "")
    get_settings.cache_clear()
    for f in (form(stub), form(stub, security="ssl", port=stub.ssl_port)):
        b = test_mail(sa, f).json()
        assert b["ok"] is False and b["reason"] == "tls_failed"
    monkeypatch.setenv("VCO_SMTP_CA_FILE", str(stub.ca_file))
    get_settings.cache_clear()
    assert test_mail(sa, form(stub)).json()["ok"] is True


def test_silent_server_reported_as_port_mismatch(sa, monkeypatch):
    """服务器连上但不说话（例如 STARTTLS 连到 SSL 端口）：最多等 smtp_timeout_s 秒，报“加密方式和端口可能不匹配”。"""
    monkeypatch.setenv("VCO_SMTP_TIMEOUT_S", "1")
    get_settings.cache_clear()
    srv = socket.socket()
    srv.bind(("127.0.0.1", 0))
    srv.listen(1)
    try:
        b = test_mail(sa, {"mode": "smtp", "host": "127.0.0.1", "port": srv.getsockname()[1], "security": "none", "username": "", "password": None, "from_addr": FROM, "register_notice": True}).json()
    finally:
        srv.close()
    assert b["ok"] is False and b["reason"] == "tls_failed"


def test_connect_timeout_reason(monkeypatch):
    """连不上（网络层超时）报“连接超时”。"""
    import smtplib

    from vco.app import mailer

    def boom(*a, **k):
        raise TimeoutError("timed out")

    monkeypatch.setattr(smtplib, "SMTP", boom)
    cfg = mailer.MailConfig("form", "smtp", "smtp.example.com", 587, "starttls", "", None, FROM, True)
    with pytest.raises(mailer.MailFailure) as e:
        mailer.deliver(_FAKE_HOST_OK, cfg, "a@example.com", "s", "b")
    assert e.value.reason == "timeout"


def test_test_mail_with_saved_password(sa, stub):
    assert save(sa, form(stub)).status_code == 200
    assert test_mail(sa, form(stub, password=None)).json()["ok"] is True


def test_test_mail_invalid_input(sa, stub):
    r = test_mail(sa, form(stub), to="not-an-email")
    assert r.status_code == 422 and r.json()["details"]["field"] == "to"
    r = test_mail(sa, form(stub, mode="off"))
    assert r.status_code == 422 and r.json()["details"]["field"] == "mode"
    r = test_mail(sa, form(stub, port=0))
    assert r.status_code == 422 and r.json()["details"]["field"] == "port"
    assert stub.messages == []


def test_test_mail_rate_limit_q5(sa, stub, monkeypatch):
    monkeypatch.setenv("VCO_MAIL_TEST_PER_ADMIN_HOUR", "2")
    get_settings.cache_clear()
    for _ in range(2):
        assert test_mail(sa, form(stub)).status_code == 200
    r = test_mail(sa, form(stub))
    assert r.status_code == 429 and r.json()["code"] == "admin.mail_test_limited" and r.json()["details"]["retry_after_s"] > 0
    assert len(stub.messages) == 2


# ---------------- 改回服务器配置文件（Q3） ----------------


def test_reset_back_to_env(sa, client, stub):
    assert save(sa, form(stub)).status_code == 200
    v = get(sa)
    r = sa.delete("/api/v1/admin/config/mail", params={"version": v["version"] - 1})
    assert r.status_code == 409 and r.json()["code"] == "admin.conflict"
    r = sa.delete("/api/v1/admin/config/mail", params={"version": v["version"]})
    assert r.status_code == 200 and r.json()["source"] == "env" and r.json()["status"] == "dev_outbox"
    rw = row()
    assert not rw.configured and rw.password_ct is None and rw.password_mask is None and rw.host == ""
    assert audits("config_reset") == [("reset", None, "ok")]
    assert register(client, "back@example.com").json()["notice_sent"] is True and len(outbox("back@example.com")) == 1


# ---------------- 权限 ----------------


def test_permission_cross_check(sa, app, stub):
    rid = role_id(sa, "财务", ["usage"])
    o = make_admin(sa, "fin01", [rid], app=app)
    calls = [
        lambda: o.get("/api/v1/admin/config/mail"),
        lambda: o.put("/api/v1/admin/config/mail", json={**form(stub), "version": 0}),
        lambda: o.delete("/api/v1/admin/config/mail", params={"version": 0}),
        lambda: o.post("/api/v1/admin/config/mail/test", json={**form(stub), "to": "ok@example.com"}),
    ]
    for call in calls:
        r = call()
        assert r.status_code == 403 and r.json()["code"] == "admin.forbidden"
    assert stub.messages == []
    with session_scope() as db:
        assert db.scalar(text("select count(*) from admin_audit_log where action = 'access_denied' and target_id = 'config'")) == 4
    # 只有配置管理菜单的管理员能用
    rid2 = role_id(sa, "运维", ["config"])
    o2 = make_admin(sa, "ops01", [rid2], app=app)
    assert o2.get("/api/v1/admin/config/mail").status_code == 200


def test_requires_admin_session(app):
    c = admin_client(app)
    assert c.get("/api/v1/admin/config/mail").json()["code"] == "admin.session_expired"


# ---------------- 迁移 ----------------


def test_migration_down_and_up():
    db = "vco_test_mig_f186"
    url = f"postgresql+psycopg://vco:vco-dev-only@127.0.0.1:5432/{db}"
    subprocess.run(["dropdb", "--if-exists", db], check=True)
    subprocess.run(["createdb", "-O", "vco", db], check=True)
    env = {**os.environ, "VCO_DATABASE_URL": url}
    psql = lambda q: subprocess.run(["psql", "-d", db, "-v", "ON_ERROR_STOP=1", "-Atc", q], check=True, capture_output=True, text=True).stdout.strip()  # noqa: E731
    alembic = lambda *a: subprocess.run([sys.executable, "-m", "alembic", *a], cwd=ROOT, env=env, check=True, capture_output=True)  # noqa: E731
    exists = "select count(*) from information_schema.tables where table_schema = 'public' and table_name = 'mail_settings'"
    try:
        alembic("upgrade", "head")
        assert psql("select id, configured, mode, version from mail_settings") == "1|f|off|1"
        alembic("downgrade", "a3c5e7f9b1d4")
        assert psql(exists) == "0"
        alembic("upgrade", "head")
        assert psql("select count(*) from mail_settings") == "1"
    finally:
        subprocess.run(["dropdb", "--if-exists", db], check=True)


# ---------------- 审查后补充（中-1、低-1、低-2、低-10） ----------------


@pytest.mark.parametrize(
    "over,reason",
    [({"host": "a..com"}, "host_not_found"), ({"from_addr": "VCO\n<a@example.com>"}, "other"), ({"username": "用户"}, "other"), ({"password": "密码"}, "other")],
)
def test_deliver_never_raises_unclassified(stub, over, reason):
    """后台保存时已拦，这里兜底：任何输入都只会得到固定分类，不会抛出别的错误（中-1）。"""
    from vco.app import mailer

    base = {"host": smtp_stub.HOST, "port": stub.starttls_port, "username": smtp_stub.USER, "password": smtp_stub.PASSWORD, "from_addr": FROM}
    b = {**base, **over}
    cfg = mailer.MailConfig("form", "smtp", b["host"], b["port"], "starttls", b["username"], b["password"], b["from_addr"], True)
    with pytest.raises(mailer.MailFailure) as e:
        mailer.deliver(get_settings(), cfg, "a@example.com", "s", "b")
    assert e.value.reason == reason


def test_other_reason(monkeypatch):
    import smtplib

    from vco.app import mailer

    class Boom:
        def __init__(self, *a, **k):
            raise smtplib.SMTPException("weird")

    monkeypatch.setattr(smtplib, "SMTP", Boom)
    cfg = mailer.MailConfig("form", "smtp", "smtp.example.com", 587, "starttls", "", None, FROM, True)
    with pytest.raises(mailer.MailFailure) as e:
        mailer.deliver(_FAKE_HOST_OK, cfg, "a@example.com", "s", "b")
    assert e.value.reason == "other"


def test_unexpected_error_does_not_break_register_or_reset(sa, client, stub, app, monkeypatch):
    """发信时出现意外错误：注册照常成功（不显示发了通知信），找回密码照常回答“已发送”、这条链接作废（中-1）。"""
    from tests.conftest import captcha, new_client
    from vco.app import mailer
    from vco.models import PasswordReset

    assert save(sa, form(stub)).status_code == 200
    assert register(client, "victim@example.com").status_code == 200

    def boom(*a, **k):
        raise RuntimeError("unexpected")

    monkeypatch.setattr(mailer, "deliver", boom)
    r = register(new_client(app), "second@example.com")
    assert r.status_code == 200 and r.json()["notice_sent"] is False
    c2 = new_client(app)
    r = c2.post("/api/v1/auth/password-reset", json={"email": "victim@example.com", "ui_language": "zh", **captcha(c2)})
    assert r.status_code == 200 and r.json() == {"sent": True}
    with session_scope() as db:
        (row,) = db.scalars(select(PasswordReset)).all()
        assert row.revoked_at is not None


def test_failed_register_before_commit_sends_nothing(sa, app, stub, monkeypatch):
    """注册在提交前出错（账户没建成）：不发通知信（ISS-111）。"""
    from vco.api import main

    assert save(sa, form(stub)).status_code == 200

    def boom(*a, **k):
        raise RuntimeError("db failed")

    monkeypatch.setattr(main.account, "me_view", boom)
    from fastapi.testclient import TestClient

    from tests.conftest import WEB

    c = TestClient(app, base_url=WEB, raise_server_exceptions=False)
    r = register(c, "never@example.com")
    assert r.status_code == 500
    assert stub.messages == []
    with session_scope() as db:
        assert db.scalar(select(User.id).where(User.email == "never@example.com")) is None


def _idle_in_tx() -> int:
    with session_scope() as other:
        return other.scalar(text("select count(*) from pg_stat_activity where datname = current_database() and state like 'idle in transaction%' and pid <> pg_backend_pid()"))


def test_no_open_transaction_while_waiting_for_smtp(sa, client, stub, app, monkeypatch):
    """注册通知信、找回密码信、测试信：连发信服务器时都不占着数据库事务（ISS-111、低-2）。"""
    from tests.conftest import captcha, new_client
    from vco.app import mailer

    assert save(sa, form(stub)).status_code == 200
    seen = []
    real = mailer.deliver

    def spy(*a, **k):
        seen.append(_idle_in_tx())
        return real(*a, **k)

    monkeypatch.setattr(mailer, "deliver", spy)
    assert register(client, "tx@example.com").json()["notice_sent"] is True
    c2 = new_client(app)
    assert c2.post("/api/v1/auth/password-reset", json={"email": "tx@example.com", "ui_language": "zh", **captcha(c2)}).status_code == 200
    assert test_mail(sa, form(stub)).json()["ok"] is True
    assert seen == [0, 0, 0]


def test_password_never_in_logs(sa, client, stub, caplog):
    import logging

    with caplog.at_level(logging.DEBUG):
        assert save(sa, form(stub)).status_code == 200
        test_mail(sa, form(stub))
        test_mail(sa, form(stub, password="wrong-password-xyz"))
        assert save(sa, form(stub, password="another-secret-1")).status_code == 200
        register(client, "logs@example.com")
    for secret in (smtp_stub.PASSWORD, "wrong-password-xyz", "another-secret-1"):
        assert secret not in caplog.text


def test_view_does_not_keep_plaintext(sa, stub):
    """查看状态、判断能不能发信时不带密码原文（低-1）。"""
    from vco.app import mailer

    assert save(sa, form(stub)).status_code == 200
    with session_scope() as db:
        assert mailer.effective(db, get_settings()).password is None
        assert mailer.effective(db, get_settings(), with_password=True).password == smtp_stub.PASSWORD


class _FakeSMTP:
    """假的 smtplib.SMTP：按 behave 在某一步抛出指定错误（模拟真实服务器的回答）。"""

    behave: dict = {}

    def __init__(self, *a, **k):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def starttls(self, **k):
        pass

    def login(self, *a):
        if "login" in self.behave:
            raise self.behave["login"]

    def send_message(self, *a):
        if "send" in self.behave:
            raise self.behave["send"]


@pytest.mark.parametrize(
    "sec,user,behave,reason",
    [
        # Gmail 一类：不加密时不提供登录 → 要求先加密（审查低-4，用户选“加一种”）
        ("none", "u", {"login": __import__("smtplib").SMTPNotSupportedError("SMTP AUTH extension not supported by server.")}, "tls_required"),
        ("none", "", {"send": __import__("smtplib").SMTPSenderRefused(530, b"5.7.0 Must issue a STARTTLS command first.", "a@example.com")}, "tls_required"),
        # 加了密仍 530：要求登录
        ("starttls", "", {"send": __import__("smtplib").SMTPSenderRefused(530, b"5.7.0 Authentication Required.", "a@example.com")}, "auth_required"),
        ("none", "", {"send": __import__("smtplib").SMTPSenderRefused(530, b"5.7.0 Authentication Required.", "a@example.com")}, "auth_required"),
        # 加了密时登录阶段“不支持”：其他
        ("starttls", "u", {"login": __import__("smtplib").SMTPNotSupportedError("no auth")}, "other"),
    ],
)
def test_tls_required_reason(monkeypatch, sec, user, behave, reason):
    import smtplib

    from vco.app import mailer

    monkeypatch.setattr(_FakeSMTP, "behave", behave)
    monkeypatch.setattr(smtplib, "SMTP", _FakeSMTP)
    cfg = mailer.MailConfig("form", "smtp", "smtp.example.com", 587, sec, user, "p" if user else None, FROM, True)
    with pytest.raises(mailer.MailFailure) as e:
        mailer.deliver(_FAKE_HOST_OK, cfg, "a@example.com", "s", "b")
    assert e.value.reason == reason
