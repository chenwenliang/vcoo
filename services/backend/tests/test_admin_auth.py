"""F18.1 后台登录与会话（PLAN-010-v1-F18.1 第四节）：校验码、锁定、停用、首次改密码、30 分钟超时、来源与 CSRF、与用户账户分开。"""

from __future__ import annotations

import threading
from datetime import timedelta

from sqlalchemy import func, select, update

from tests.admin_helpers import ADMIN_ORIGIN, ADMIN_PW, acaptcha, admin_client, alogin, make_admin, super_admin
from tests.conftest import TEST_PASSWORD, login, new_client
from vco.app import admin as admin_app
from vco.app.common import utcnow
from vco.config import get_settings
from vco.db import session_scope
from vco.models import AdminAuditLog, AdminSession, AdminUser


def _actions(**where) -> list[tuple[str, str]]:
    with session_scope() as db:
        q = select(AdminAuditLog.action, AdminAuditLog.result).order_by(AdminAuditLog.id)
        for k, v in where.items():
            q = q.where(getattr(AdminAuditLog, k) == v)
        return list(db.execute(q).all())


def test_default_admin_created_once(app):
    with admin_client(app):
        pass
    with admin_client(app):  # 第二次启动不再建
        pass
    with session_scope() as db:
        admins = db.scalars(select(AdminUser)).all()
    assert [a.account for a in admins] == ["admin"] and admins[0].must_change_password


def test_bootstrap_concurrent_creates_one():
    errors: list[BaseException] = []

    def run():
        try:
            with session_scope() as db:
                admin_app.ensure_bootstrap(db, get_settings())
        except BaseException as e:  # noqa: BLE001
            errors.append(e)

    ts = [threading.Thread(target=run) for _ in range(4)]
    [t.start() for t in ts]
    [t.join() for t in ts]
    assert not errors
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(AdminUser)) == 1


def test_initial_password_from_config(app, monkeypatch):
    monkeypatch.setattr(get_settings(), "admin_initial_password", "Configured-1")
    with admin_client(app) as c:
        assert alogin(c, "admin", "admin").json()["code"] == "admin.bad_credentials"
        r = alogin(c, "admin", "Configured-1")
        assert r.status_code == 200 and r.json()["admin"]["must_change_password"]


def test_first_login_must_change_password(app):
    with admin_client(app) as c:
        r = alogin(c, "ADMIN", "admin")  # 账号不分大小写（Q4）
        assert r.status_code == 200, r.text
        me = r.json()["admin"]
        assert me["must_change_password"] and me["menus"] == list(admin_app.rules.MENUS)
        # 改密码之前其他接口都拒绝
        assert c.get("/api/v1/admin/admins").json()["code"] == "admin.password_change_required"
        assert c.post("/api/v1/admin/me/ping").json()["code"] == "admin.password_change_required"
        assert c.get("/api/v1/admin/me").status_code == 200
        bad = {
            "Ab1": "length",
            "a" * 30 + "1" * 35: "length",
            "abc defg1": "chars",
            "密码abcdef1": "chars",
            "abcdefgh": "mix",
            "12345678": "mix",
        }
        for pw, reason in bad.items():
            r = c.post("/api/v1/admin/me/password", json={"current_password": "admin", "new_password": pw})
            assert r.status_code == 422 and r.json()["details"]["reason"] == reason, (pw, r.text)
        r = c.post("/api/v1/admin/me/password", json={"current_password": "wrong", "new_password": ADMIN_PW})
        assert r.json()["details"] == {"field": "current_password", "reason": "wrong"}
        r = c.post("/api/v1/admin/me/password", json={"current_password": "admin", "new_password": ADMIN_PW})
        assert r.status_code == 200 and not r.json()["admin"]["must_change_password"]
        assert c.get("/api/v1/admin/admins").status_code == 200
        r = c.post("/api/v1/admin/me/password", json={"current_password": ADMIN_PW, "new_password": ADMIN_PW})
        assert r.json()["details"]["reason"] == "same"
    assert ("password_change", "ok") in _actions()


def test_password_rule_order():
    # 规则顺序照已确认原型：字符 → 长度 → 不能是 admin → 字母和数字 → 与当前相同
    p = admin_app.rules.password_problem
    assert p("admin", 1, 64) == "admin" and p("Admin", 5, 64) == "admin"
    assert p("ab cd", 8, 64) == "chars"  # 太短又有空格：先说空格
    assert p("Admin1", 5, 64) is None
    assert p("x1", 8, 64) == "length"
    pw = admin_app.rules.generate_password(12)
    assert len(pw) == 12 and admin_app.rules.password_problem(pw, 8, 64) is None


def test_bad_credentials_same_for_unknown_and_wrong(app):
    with admin_client(app) as c:
        a = alogin(c, "admin", "nope-1234").json()
        b = alogin(c, "MySecretPw-99", "nope-1234").json()
        assert a["code"] == b["code"] == "admin.bad_credentials"
        assert a["message"] == b["message"]
    # 只记已有的账号：账号不存在时输入框里可能是密码，不写进操作记录（独立审查中-2）
    assert _actions(action="login_failed") == [("login_failed", "failed")]
    with session_scope() as db:
        assert "mysecretpw" not in " ".join(db.scalars(select(AdminAuditLog.account)))


def test_captcha_wrong_does_not_count(app):
    with admin_client(app) as c:
        for _ in range(6):
            cap = acaptcha(c)
            r = c.post("/api/v1/admin/auth/login", json={"account": "admin", "password": "x", "captcha_id": cap["captcha_id"], "captcha_answer": "0000"})
            assert r.json()["code"] == "auth.captcha_invalid"
        cap = acaptcha(c)
        assert c.post("/api/v1/admin/auth/login", json={"account": "admin", "password": "admin", **cap}).status_code == 200
        # 用过的校验码不能再用
        assert c.post("/api/v1/admin/auth/login", json={"account": "admin", "password": "admin", **cap}).json()["code"] == "auth.captcha_invalid"


def test_lock_after_five_failures(app):
    with admin_client(app) as c:
        codes = [alogin(c, "admin", f"wrong-{i}").json()["code"] for i in range(5)]
        assert codes == ["admin.bad_credentials"] * 4 + ["admin.login_locked"]
        r = alogin(c, "admin", "admin")  # 锁定期间密码对也不行
        assert r.json()["code"] == "admin.login_locked" and r.json()["details"]["minutes"] == 15
        # 账号不存在也同样锁
        codes = [alogin(c, "ghost", f"wrong-{i}").json()["code"] for i in range(5)]
        assert codes[-1] == "admin.login_locked"


def test_ip_failure_limit(app, monkeypatch):
    monkeypatch.setattr(get_settings(), "admin_login_fail_per_ip_hour", 3)
    with admin_client(app) as c:
        for i in range(3):
            alogin(c, f"u{i}x", "wrong-1")
        assert alogin(c, "admin", "admin").json()["code"] == "auth.rate_limited"


def test_disabled_admin_message_only_with_right_password(app):
    with admin_client(app) as c:
        super_admin(c)
        rid = c.get("/api/v1/admin/roles").json()["items"][0]["id"]
        pw = make_admin(c, "intern.wang", [rid])
        a = next(x for x in c.get("/api/v1/admin/admins").json()["items"] if x["account"] == "intern.wang")
        assert c.post(f"/api/v1/admin/admins/{a['id']}/disable", json={"version": a["version"]}).status_code == 200
        o = admin_client(app)
        assert alogin(o, "intern.wang", "wrong-pass1").json()["code"] == "admin.bad_credentials"
        assert alogin(o, "intern.wang", pw).json()["code"] == "admin.disabled"
    assert _actions(action="login_failed", account="intern.wang") == [("login_failed", "failed"), ("login_failed", "failed")]  # 原型同样记“失败”


def test_user_account_cannot_login_to_admin(app, client):
    login(client, "lin@example.com")
    with admin_client(app) as c:
        assert alogin(c, "lin@example.com", TEST_PASSWORD).json()["code"] == "admin.bad_credentials"
        # 用户网站的登录 Cookie 进不了后台接口
        c.cookies.set("vco_session", client.cookies.get("vco_session"))
        assert c.get("/api/v1/admin/me").json()["code"] == "admin.session_expired"


def test_admin_cookie_cannot_reach_user_api(app):
    with admin_client(app) as c:
        super_admin(c)
        u = new_client(app)
        u.cookies.set("vco_admin_session", c.cookies.get("vco_admin_session"))
        assert u.get("/api/v1/me").json()["code"] == "auth.required"


def test_origin_checked_on_every_admin_request(app):
    with admin_client(app) as c:
        super_admin(c)
        token = c.cookies.get("vco_admin_session")
        u = new_client(app)
        u.cookies.set("vco_admin_session", token)
        # 用户网站发来的（Origin 是用户网站）、同源 GET 不带 Origin 但 Referer 是用户网站、什么都不带，都拒绝
        assert u.get("/api/v1/admin/me", headers={"origin": "http://127.0.0.1:8710"}).json()["code"] == "request.csrf_failed"
        assert u.get("/api/v1/admin/me", headers={"referer": "http://127.0.0.1:8710/library"}).json()["code"] == "request.csrf_failed"
        assert u.get("/api/v1/admin/me").json()["code"] == "request.csrf_failed"
        assert u.get("/api/v1/admin/rules").json()["code"] == "request.csrf_failed"
        # 后台网站的 Referer 可以
        assert u.get("/api/v1/admin/me", headers={"referer": ADMIN_ORIGIN + "/perm"}).status_code == 200


def test_csrf_required_for_changes(app):
    with admin_client(app) as c:
        super_admin(c)
        del c.headers["x-vco-csrf"]
        assert c.post("/api/v1/admin/roles", json={"name": "x", "menus": ["usage"]}).json()["code"] == "request.csrf_failed"
        c.headers["x-vco-csrf"] = "forged"
        assert c.post("/api/v1/admin/roles", json={"name": "x", "menus": ["usage"]}).json()["code"] == "request.csrf_failed"


def test_idle_timeout(app):
    with admin_client(app) as c:
        super_admin(c)
        assert c.post("/api/v1/admin/me/ping").status_code == 200
        with session_scope() as db:
            db.execute(update(AdminSession).values(last_used_at=utcnow() - timedelta(seconds=get_settings().admin_idle_s - 30)))
        assert c.get("/api/v1/admin/me").status_code == 200  # 还差 30 秒：仍有效，并刷新时间
        with session_scope() as db:
            db.execute(update(AdminSession).values(last_used_at=utcnow() - timedelta(seconds=get_settings().admin_idle_s + 1)))
        r = c.get("/api/v1/admin/me")
        assert r.json()["code"] == "admin.session_expired" and r.json()["details"] == {"reason": "idle"}
        assert c.get("/api/v1/admin/me").json()["details"] == {}  # 已作废
        with session_scope() as db:
            assert db.scalars(select(AdminSession.revoked_reason)).all() == ["idle"]


def test_logout(app):
    with admin_client(app) as c:
        super_admin(c)
        assert c.post("/api/v1/admin/auth/logout").status_code == 200
        assert c.get("/api/v1/admin/me").json()["code"] == "admin.session_expired"
        assert c.post("/api/v1/admin/auth/logout").status_code == 200  # 可重复
    acts = [a for a, _ in _actions()]
    assert acts.count("logout") == 1 and "login" in acts


def test_rules_endpoint(app):
    with admin_client(app) as c:
        r = c.get("/api/v1/admin/rules").json()
        s = get_settings()
        assert r["menus"] == list(admin_app.rules.MENUS)
        assert (r["password_min_len"], r["password_max_len"], r["idle_s"], r["idle_warn_s"]) == (s.admin_password_min_len, s.admin_password_max_len, s.admin_idle_s, s.admin_idle_warn_s)


def test_passwords_never_stored_or_logged(app, caplog):
    import logging

    caplog.set_level(logging.DEBUG)
    with admin_client(app) as c:
        super_admin(c)
        rid = c.get("/api/v1/admin/roles").json()["items"][0]["id"]
        r = c.post("/api/v1/admin/admins", json={"account": "ops01", "display_name": "", "role_ids": [rid]})
        pw = r.json()["password"]
        a = r.json()["admin"]
        pw2 = c.post(f"/api/v1/admin/admins/{a['id']}/reset-password", json={"version": a["version"]}).json()["password"]
        listing = c.get("/api/v1/admin/admins").text + c.get("/api/v1/admin/audit").text
    for secret in (pw, pw2, ADMIN_PW):
        assert secret not in listing and secret not in caplog.text
    with session_scope() as db:
        rows = db.scalars(select(AdminAuditLog)).all()
        dumped = " ".join(f"{x.target_label} {x.target_id} {x.account}" for x in rows)
        assert pw not in dumped and pw2 not in dumped
        assert all(h.startswith("scrypt$") for h in db.scalars(select(AdminUser.password_hash)))


def test_maintenance_purges_admin_audit_after_retention(app):
    from vco.models import AuditLog
    from vco.worker import main as worker

    with admin_client(app) as c:
        super_admin(c)
    now = utcnow()
    with session_scope() as db:
        db.add(AdminAuditLog(account="admin", action="login", result="ok", created_at=now - timedelta(days=366)))
        db.add(AdminAuditLog(account="admin", action="login", result="ok", created_at=now - timedelta(days=300)))
        db.add(AuditLog(user_id=None, action="x", result="ok", created_at=now - timedelta(days=31)))
    worker.maintenance()
    with session_scope() as db:
        ages = [(now - t).days for t in db.scalars(select(AdminAuditLog.created_at))]
        assert max(ages) == 300 and not db.scalars(select(AuditLog)).all()  # 用户侧安全记录仍是 30 天


def test_production_requires_https_admin_origin(monkeypatch):
    import pytest
    from pydantic import ValidationError

    from vco.config import Settings

    monkeypatch.setenv("VCO_ENV", "production")
    monkeypatch.setenv("VCO_WEB_ORIGIN", "https://vco.example.com")
    monkeypatch.setenv("VCO_EMAIL_MODE", "off")
    monkeypatch.setenv("VCO_ADMIN_INITIAL_PASSWORD", "Initial-pass-1")  # A4：正式环境必须设
    with pytest.raises(ValidationError, match="管理后台地址必须是 https"):
        Settings(admin_origin="http://127.0.0.1:8720")
    assert Settings(admin_origin="https://admin.vco.example.com").admin_origin.startswith("https://")


def test_migration_down_and_up():
    """迁移 b2d4f6a8c0e1 可降可升（在临时数据库上，不动测试库）。"""
    import os
    import subprocess
    import sys

    from tests.conftest import ROOT

    db = "vco_test_mig_f181"
    url = f"postgresql+psycopg://vco:vco-dev-only@127.0.0.1:5432/{db}"
    subprocess.run(["dropdb", "--if-exists", db], check=True)
    subprocess.run(["createdb", "-O", "vco", db], check=True)
    env = {**os.environ, "VCO_DATABASE_URL": url}
    tables = "select count(*) from information_schema.tables where table_schema = 'public' and table_name like 'admin\\_%'"
    count = lambda: int(subprocess.run(["psql", "-d", db, "-Atc", tables], check=True, capture_output=True, text=True).stdout.strip())  # noqa: E731
    alembic = lambda *a: subprocess.run([sys.executable, "-m", "alembic", *a], cwd=ROOT, env=env, check=True, capture_output=True)  # noqa: E731
    try:
        alembic("upgrade", "head")
        assert count() == 6
        alembic("downgrade", "a9c1e5b7d3f4")  # 降到 F18.1 之前（之后还有 F18.1b 的迁移，不能只降一步）
        assert count() == 0
        alembic("upgrade", "head")
        assert count() == 6
    finally:
        subprocess.run(["dropdb", "--if-exists", db], check=True)

