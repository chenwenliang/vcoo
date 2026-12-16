"""C2 登录与后台账号安全（PLAN-015-v1-C2 第四节 T1–T17）：按“账号 + 来源”锁定、改自己密码退出其他后台登录、后台登录最长期限、
ISS-151 / 152 / 153、插件一次性码看网站会话、失效后退出清 Cookie、推送检查到期、Google 绑定浏览器、模型服务地址只有超级管理员能改、
公共实例上发信服务器不能用内网 / 本机地址、迁移升降。全部模拟（假 Google、假 SMTP、不调用模型）。"""

from __future__ import annotations

import socket
import subprocess
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from urllib.parse import parse_qs, urlsplit

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import delete, func, select, update

from tests.admin_helpers import ADMIN_ORIGIN, ADMIN_PW, acaptcha, admin_client, alogin, make_admin, role_id, super_admin
from tests.concurrency import rows_locked, wait_waiters
from tests.conftest import ROOT, TEST_PASSWORD, captcha, login, new_client
from tests.sse_live import LIVE_LIMIT_S, SHORT_HEARTBEAT_S, live_server, wait_subscribed
from tests.test_auth_google_extension import _pkce, google  # noqa: F401 （google 是共用的模拟 Google）
from tests.test_jobs import _listen, _live_job
from vco import security
from vco.app import admin as admin_app
from vco.app.common import utcnow
from vco.config import get_settings
from vco.db import session_scope
from vco.models import AdminAuditLog, AdminLoginFailure, AdminSession, AdminUser, AuthSession, LoginFailure, MailSettings, ModelOption

BOB_PW = "Other-pass2"  # make_admin 改好的密码


def src_admin(app, ip: str) -> TestClient:
    """从指定来源（IP）访问后台的客户端。"""
    c = TestClient(app, base_url="http://127.0.0.1:8700", client=(ip, 50000))
    c.headers["origin"] = ADMIN_ORIGIN
    return c


def src_web(app, ip: str) -> TestClient:
    return TestClient(app, base_url="http://127.0.0.1:8710", client=(ip, 50000))


def _ulogin(c: TestClient, email: str, password: str = TEST_PASSWORD):
    return c.post("/api/v1/auth/login", json={"email": email, "password": password, **captcha(c)})


def _admin_id(account: str) -> str:
    with session_scope() as db:
        return db.scalar(select(AdminUser.id).where(AdminUser.account == account))


def _admin_version(account: str) -> int:
    with session_scope() as db:
        return db.scalar(select(AdminUser.version).where(AdminUser.account == account))


def _live_admin_sessions(admin_id: str) -> int:
    with session_scope() as db:
        return db.scalar(select(func.count()).select_from(AdminSession).where(AdminSession.admin_id == admin_id, AdminSession.revoked_at.is_(None)))


class Pause:
    """让请求停在某一步：armed 后第一次走到 hit() 的地方通知测试并等放行。"""

    def __init__(self):
        self.armed = False
        self.reached = threading.Event()
        self.go = threading.Event()

    def hit(self) -> None:
        if not self.armed:
            return
        self.armed = False
        self.reached.set()
        assert self.go.wait(15), "测试没有放行"


# ---------------- T1–T4 按“账号 + 来源”锁定（R-P2-14，Q1、Q2） ----------------


def test_t1_other_source_cannot_lock_admin(app):
    with admin_client(app) as c:
        super_admin(c)
    with src_admin(app, "203.0.113.1") as a:
        codes = [alogin(a, "admin", f"wrong-{i}").json()["code"] for i in range(5)]
        assert codes == ["admin.bad_credentials"] * 4 + ["admin.login_locked"]
        assert alogin(a, "admin", ADMIN_PW).json()["code"] == "admin.login_locked"  # 这个来源锁 15 分钟
    with src_admin(app, "203.0.113.2") as b:
        r = alogin(b, "admin", ADMIN_PW)  # 别的来源照常登录
        assert r.status_code == 200, r.text


def test_t2_same_source_locked_until_time_passes(app):
    with admin_client(app) as c:
        super_admin(c)
    with src_admin(app, "203.0.113.3") as a:
        for i in range(5):
            alogin(a, "admin", f"wrong-{i}")
        r = alogin(a, "admin", ADMIN_PW)
        assert r.status_code == 429 and r.json()["code"] == "admin.login_locked" and r.json()["details"]["minutes"] == 15
        with session_scope() as db:
            db.execute(update(AdminLoginFailure).values(locked_until=utcnow() - timedelta(seconds=1)))
        assert alogin(a, "admin", ADMIN_PW).status_code == 200
        with session_scope() as db:  # 登录成功清掉这个来源的输错记录
            assert db.scalar(select(func.count()).select_from(AdminLoginFailure)) == 0


def test_t3_concurrent_failures_same_source_counted(app):
    """同一来源同一账号同时输错：在计数行上排队（先锁住、确认都在排队、再放开），正好第 5 次锁定。"""
    with admin_client(app) as c:
        super_admin(c)
    clients = [src_admin(app, "203.0.113.4") for _ in range(4)]
    alogin(clients[0], "admin", "wrong-0")  # 先有这一行（计数 1）
    caps = [acaptcha(x) for x in clients]
    with ThreadPoolExecutor(4) as ex, rows_locked(select(AdminLoginFailure).where(AdminLoginFailure.account == "admin")):
        futs = [ex.submit(lambda xc: xc[0].post("/api/v1/admin/auth/login", json={"account": "admin", "password": "wrong-x", **xc[1]}).json()["code"], xc) for xc in zip(clients, caps)]
        wait_waiters(4, "admin_login_failures")
    codes = sorted(f.result(15) for f in futs)
    assert codes == ["admin.bad_credentials"] * 3 + ["admin.login_locked"], codes


def test_t4_user_lock_per_source(client, app):
    login(client, "src@example.com")
    with src_web(app, "198.51.100.1") as a:
        codes = [_ulogin(a, "src@example.com", "Wrong-pass1").json()["code"] for _ in range(5)]
        assert codes == ["auth.bad_credentials"] * 4 + ["auth.login_locked"]
        r = _ulogin(a, "src@example.com")
        assert r.json()["code"] == "auth.login_locked" and r.json()["details"]["minutes"] == 15
    with src_web(app, "198.51.100.2") as b:
        assert _ulogin(b, "src@example.com").status_code == 200  # 别的来源照常登录


def test_t4_user_concurrent_failures_same_source(client, app):
    login(client, "burst2@example.com")
    clients = [src_web(app, "198.51.100.3") for _ in range(4)]
    _ulogin(clients[0], "burst2@example.com", "Wrong-pass1")
    caps = [captcha(x) for x in clients]
    with ThreadPoolExecutor(4) as ex, rows_locked(select(LoginFailure).where(LoginFailure.email == "burst2@example.com")):
        futs = [ex.submit(lambda xc: xc[0].post("/api/v1/auth/login", json={"email": "burst2@example.com", "password": "Wrong-pass1", **xc[1]}).json()["code"], xc) for xc in zip(clients, caps)]
        wait_waiters(4, None)  # 先排在按账户的登录锁上，最前面的一个在计数行上
    codes = sorted(f.result(15) for f in futs)
    assert codes == ["auth.bad_credentials"] * 3 + ["auth.login_locked"], codes


def test_t4_user_lock_expires_and_success_clears_only_own_source(client, app):
    login(client, "two@example.com")
    with src_web(app, "198.51.100.4") as a, src_web(app, "198.51.100.5") as b:
        for _ in range(5):
            _ulogin(a, "two@example.com", "Wrong-pass1")
        _ulogin(b, "two@example.com", "Wrong-pass1")
        assert _ulogin(b, "two@example.com").status_code == 200
        with session_scope() as db:  # 乙登录成功只清乙自己的记录；甲仍锁着
            assert db.scalar(select(func.count()).select_from(LoginFailure).where(LoginFailure.email == "two@example.com")) == 1
        assert _ulogin(a, "two@example.com").json()["code"] == "auth.login_locked"
        with session_scope() as db:
            db.execute(update(LoginFailure).values(locked_until=utcnow() - timedelta(seconds=1)))
        assert _ulogin(a, "two@example.com").status_code == 200


# ---------------- T5、T6 改自己密码退出其他登录、最长期限（R-P2-16，Q3、Q4） ----------------


def test_t5_change_own_password_logs_out_other_sessions(app):
    with admin_client(app) as c, admin_client(app) as other:
        super_admin(c)
        assert alogin(other, "admin", ADMIN_PW).status_code == 200
        r = c.post("/api/v1/admin/me/password", json={"current_password": ADMIN_PW, "new_password": "Newer-pass3"})
        assert r.status_code == 200, r.text
        assert c.get("/api/v1/admin/me").status_code == 200  # 当前这个保留
        r = other.get("/api/v1/admin/me")
        assert r.status_code == 401 and r.json()["code"] == "admin.session_expired"
    with session_scope() as db:
        reasons = db.scalars(select(AdminSession.revoked_reason).where(AdminSession.revoked_at.is_not(None))).all()
    assert reasons == ["password_change"]


def test_t6_admin_session_max_age(app):
    max_s = getattr(get_settings(), "admin_session_max_s", 12 * 3600)
    with admin_client(app) as c, admin_client(app) as young:
        super_admin(c)
        assert alogin(young, "admin", ADMIN_PW).status_code == 200
        old_token = security.token_hash(c.cookies.get("vco_admin_session"))
        young_token = security.token_hash(young.cookies.get("vco_admin_session"))
        with session_scope() as db:  # 一直在操作（最后操作时间是现在），只是登录得早
            db.execute(update(AdminSession).where(AdminSession.token_hash == old_token).values(created_at=utcnow() - timedelta(seconds=max_s + 1)))
            db.execute(update(AdminSession).where(AdminSession.token_hash == young_token).values(created_at=utcnow() - timedelta(seconds=max_s - 60)))
        r = c.get("/api/v1/admin/me")
        assert r.status_code == 401 and r.json()["code"] == "admin.session_expired", r.text
        assert young.get("/api/v1/admin/me").status_code == 200
    with session_scope() as db:
        s = db.scalars(select(AdminSession).where(AdminSession.token_hash == old_token)).one()
        assert s.revoked_at is not None


# ---------------- T7 ISS-151：改自己密码时用最新的密码记录核对 ----------------


def test_t7_iss151_change_own_password_after_concurrent_reset(app):
    """改自己密码的请求已读完管理员、在管理员行上排队；排队期间密码被重置（这里直接改库模拟重置提交）。
    改密码必须按重置后的密码核对：旧密码不再正确，不能覆盖重置。"""
    with admin_client(app) as c:
        super_admin(c)
        admin_id = _admin_id("admin")
        reset_hash = security.hash_password("Reset-pass9")
        with ThreadPoolExecutor(1) as ex:
            with rows_locked(select(AdminUser).where(AdminUser.id == admin_id)) as x:
                fut = ex.submit(lambda: c.post("/api/v1/admin/me/password", json={"current_password": ADMIN_PW, "new_password": "Mine-pass7"}))
                wait_waiters(1, "admin_users")
                x.execute(update(AdminUser).where(AdminUser.id == admin_id).values(password_hash=reset_hash, version=AdminUser.version + 1))
            r = fut.result(15)
    assert r.status_code == 422 and r.json()["details"]["field"] == "current_password", r.text
    with session_scope() as db:
        assert db.get(AdminUser, admin_id).password_hash == reset_hash  # 重置的密码有效


# ---------------- T8 ISS-152：重置密码与同时进行的登录（这个账号没有输错记录） ----------------


def _bob(app, c) -> TestClient:
    rid = role_id(c, "看板", ["dashboard"])
    return make_admin(c, "bob", [rid], app=app)


def test_t8_iss152_reset_while_login_after_password_check(app, monkeypatch):
    """登录核对完密码后停住 → 超级管理员重置 bob 并提交 → 放行：登录失败、没有留下旧密码的会话。"""
    gate = Pause()
    real = security.verify_password

    def check(pw, h):
        ok = real(pw, h)
        if pw == BOB_PW:
            gate.hit()
        return ok

    with admin_client(app) as c:
        super_admin(c)
        _bob(app, c)
        bob_id = _admin_id("bob")
        with session_scope() as db:
            assert db.scalar(select(func.count()).select_from(AdminLoginFailure)) == 0  # 没有输错记录
        monkeypatch.setattr(security, "verify_password", check)
        gate.armed = True
        with src_admin(app, "203.0.113.20") as b, ThreadPoolExecutor(1) as ex:
            fut = ex.submit(alogin, b, "bob", BOB_PW)
            assert gate.reached.wait(15)
            r = c.post(f"/api/v1/admin/admins/{bob_id}/reset-password", json={"version": _admin_version("bob")})
            assert r.status_code == 200, r.text
            gate.go.set()
            login_r = fut.result(15)
    assert login_r.json().get("code") == "admin.bad_credentials", login_r.text
    assert _live_admin_sessions(bob_id) == 0


def test_t8_iss152_reset_queued_behind_login(app, monkeypatch):
    """登录已建好会话、还没提交时停住 → 重置开始（应排队等登录）→ 放行登录提交 → 重置继续：登录建的会话被作废。"""
    gate = Pause()
    real_audit = admin_app.audit

    def audit(db, admin, action, *a, **k):
        if action == "login" and admin is not None and admin.account == "bob":
            gate.hit()
        return real_audit(db, admin, action, *a, **k)

    with admin_client(app) as c:
        super_admin(c)
        _bob(app, c)
        bob_id = _admin_id("bob")
        version = _admin_version("bob")
        monkeypatch.setattr(admin_app, "audit", audit)
        gate.armed = True
        with src_admin(app, "203.0.113.21") as b, ThreadPoolExecutor(2) as ex:
            login_f = ex.submit(alogin, b, "bob", BOB_PW)
            assert gate.reached.wait(15)
            reset_f = ex.submit(c.post, f"/api/v1/admin/admins/{bob_id}/reset-password", json={"version": version})
            wait_waiters(1, "admin_users")  # 重置在管理员行上等登录（等不到就失败，不放行：审查低-3）
            gate.go.set()
            login_r, reset_r = login_f.result(15), reset_f.result(15)
        assert login_r.status_code == 200 and reset_r.status_code == 200, (login_r.text, reset_r.text)
        assert b.get("/api/v1/admin/me").json().get("code") == "admin.session_expired"
    assert _live_admin_sessions(bob_id) == 0


# ---------------- 审查低-1、低-5（用户 2026-11-02 选“按建议”一起改） ----------------


@pytest.mark.parametrize("who", ["admin", "user"])
def test_review_low1_failure_row_deleted_before_lock(app, client, monkeypatch, who):
    """输错记录插入之后、加锁读之前被别处删掉并提交（重置密码、维护清理等）：登录照常完成，不回答 500。"""
    from vco.app import login_attempts

    if who == "admin":
        with admin_client(app) as c:
            super_admin(c)
            _bob(app, c)
        c = src_admin(app, "203.0.113.60")
        alogin(c, "bob", "wrong-1")  # 已提交的一行
        go = lambda: alogin(c, "bob", BOB_PW)  # noqa: E731
        drop = delete(AdminLoginFailure).where(AdminLoginFailure.account == "bob")
    else:
        login(client, "drop@example.com")
        c = src_web(app, "203.0.113.61")
        _ulogin(c, "drop@example.com", "Wrong-pass1")
        go = lambda: _ulogin(c, "drop@example.com")  # noqa: E731
        drop = delete(LoginFailure).where(LoginFailure.email == "drop@example.com")
    gate = Pause()
    real_select = login_attempts.select

    def sel(*a, **k):
        gate.hit()
        return real_select(*a, **k)

    monkeypatch.setattr(login_attempts, "select", sel)
    gate.armed = True
    with ThreadPoolExecutor(1) as ex:
        f = ex.submit(go)
        assert gate.reached.wait(15)
        with session_scope() as db:
            db.execute(drop)
        gate.go.set()
        r = f.result(15)
    assert r.status_code == 200, r.text


def test_review_low5_change_own_password_after_disabled_while_queued(app):
    """改自己密码在管理员行上排队期间被停用（停用同时作废他的登录）：拿到锁后发现，回答登录已失效，密码不变。"""
    with admin_client(app) as c:
        super_admin(c)
        b = _bob(app, c)
        bob_id = _admin_id("bob")
        with session_scope() as db:
            before = db.get(AdminUser, bob_id).password_hash
        with ThreadPoolExecutor(1) as ex:
            with rows_locked(select(AdminUser).where(AdminUser.id == bob_id)) as x:
                fut = ex.submit(lambda: b.post("/api/v1/admin/me/password", json={"current_password": BOB_PW, "new_password": "Bobs-new-pass5"}))
                wait_waiters(1, "admin_users")
                x.execute(update(AdminUser).where(AdminUser.id == bob_id).values(disabled_at=utcnow(), version=AdminUser.version + 1))
                x.execute(update(AdminSession).where(AdminSession.admin_id == bob_id).values(revoked_at=utcnow(), revoked_reason="disabled"))
            r = fut.result(15)
    assert r.status_code == 401 and r.json()["code"] == "admin.session_expired", r.text
    with session_scope() as db:
        assert db.get(AdminUser, bob_id).password_hash == before


# ---------------- T9 ISS-153：维护清理与重置密码不互等 ----------------


def test_t9_iss153_purge_and_reset_do_not_deadlock(app):
    with admin_client(app) as c:
        super_admin(c)
        _bob(app, c)
        bob_id = _admin_id("bob")
        with src_admin(app, "203.0.113.30") as w:
            alogin(w, "bob", "wrong-1")  # 一条输错记录
        old = utcnow() - timedelta(days=40)
        with session_scope() as db:  # 过期的会话（还没作废）与过期的输错记录：维护清理与重置都要碰这两种行
            db.execute(update(AdminSession).where(AdminSession.admin_id == bob_id).values(last_used_at=old, created_at=old))
            db.execute(update(AdminLoginFailure).values(updated_at=utcnow() - timedelta(days=2), locked_until=None))
        version = _admin_version("bob")
        errors: list[BaseException] = []

        def purge():
            try:
                with session_scope() as db:
                    admin_app.purge(db, get_settings())
            except BaseException as e:  # noqa: BLE001
                errors.append(e)

        with ThreadPoolExecutor(2) as ex:
            with rows_locked(select(AdminSession).where(AdminSession.admin_id == bob_id)):
                pf = ex.submit(purge)
                wait_waiters(1, None)
                rf = ex.submit(c.post, f"/api/v1/admin/admins/{bob_id}/reset-password", json={"version": version})
                wait_waiters(2, None)
            pf.result(15)
            try:
                r = rf.result(15)
            except BaseException as e:  # noqa: BLE001
                errors.append(e)
                r = None
        assert not errors, errors
        assert r is not None and r.status_code == 200, r.text if r else None
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(AdminLoginFailure)) == 0
        assert db.scalar(select(func.count()).select_from(AdminSession).where(AdminSession.admin_id == bob_id, AdminSession.revoked_at.is_(None))) == 0


# ---------------- T10 插件一次性码看网站会话 ----------------


def _code(client) -> tuple[str, str]:
    v, ch = _pkce()
    r = client.post("/api/v1/auth/extension/code", json={"code_challenge": ch})
    assert r.status_code == 200, r.text
    return r.json()["code"], v


@pytest.mark.parametrize("how", ["logout", "expired", "revoked"])
def test_t10_code_needs_live_web_session(client, how):
    login(client)
    code, v = _code(client)
    token = security.token_hash(client.cookies.get("vco_session"))
    if how == "logout":
        assert client.post("/api/v1/auth/logout").status_code == 200
    else:
        with session_scope() as db:
            vals = {"expires_at": utcnow() - timedelta(seconds=1)} if how == "expired" else {"revoked_at": utcnow(), "revoked_reason": "disabled"}
            db.execute(update(AuthSession).where(AuthSession.token_hash == token).values(**vals))
    r = new_client(client.app).post("/api/v1/auth/extension/exchange", json={"code": code, "code_verifier": v})
    assert r.status_code == 400 and r.json()["code"] == "auth.exchange_invalid", r.text
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(AuthSession).where(AuthSession.kind == "extension")) == 0


def test_t10_code_ok_while_web_session_live(client):
    login(client)
    code, v = _code(client)
    r = new_client(client.app).post("/api/v1/auth/extension/exchange", json={"code": code, "code_verifier": v})
    assert r.status_code == 200, r.text


# ---------------- T11 登录失效后点退出也清 Cookie ----------------


def _cleared(r) -> set[str]:
    """这次回答里被清掉的 Cookie（Max-Age=0）。"""
    return {h.split("=", 1)[0] for h in r.headers.get_list("set-cookie") if "Max-Age=0" in h}


@pytest.mark.parametrize("how", ["revoked", "expired", "garbage"])
def test_t11_logout_with_dead_session_clears_cookies(client, how):
    login(client)
    if how == "garbage":
        client.cookies.set("vco_session", "not-a-real-token", domain="127.0.0.1", path="/api")
    else:
        token = security.token_hash(client.cookies.get("vco_session"))
        with session_scope() as db:
            vals = {"revoked_at": utcnow(), "revoked_reason": "password_reset"} if how == "revoked" else {"expires_at": utcnow() - timedelta(seconds=1)}
            db.execute(update(AuthSession).where(AuthSession.token_hash == token).values(**vals))
    r = client.post("/api/v1/auth/logout")
    assert r.status_code == 200 and r.json() == {"ok": True}, r.text
    assert {"vco_session", "vco_csrf"} <= _cleared(r), r.headers.get_list("set-cookie")


def test_t11_logout_live_session_still_ends_pair(client):
    login(client)
    v, ch = _pkce()
    code = client.post("/api/v1/auth/extension/code", json={"code_challenge": ch}).json()["code"]
    t = new_client(client.app).post("/api/v1/auth/extension/exchange", json={"code": code, "code_verifier": v}).json()
    r = client.post("/api/v1/auth/logout")
    assert r.status_code == 200 and {"vco_session", "vco_csrf"} <= _cleared(r)
    assert new_client(client.app).get("/api/v1/me", headers={"authorization": f"Bearer {t['access_token']}"}).json()["code"] == "auth.session_expired"


# ---------------- T12 推送连接检查登录是否到期 ----------------


def test_t12_sse_closes_when_session_expires(monkeypatch):
    from vco.api.main import create_app

    monkeypatch.setattr(get_settings(), "sse_heartbeat_s", SHORT_HEARTBEAT_S)
    app = create_app()
    with live_server(app) as base:
        tc, job_id, cookies = _live_job(app)
        closed: list[str] = []
        lt = _listen(base, cookies, job_id, closed)
        wait_subscribed(app, job_id)
        with session_scope() as db:
            db.execute(update(AuthSession).where(AuthSession.token_hash == security.token_hash(cookies["vco_session"])).values(expires_at=utcnow() - timedelta(seconds=1)))
        lt.join(timeout=LIVE_LIMIT_S)
        assert not lt.is_alive() and closed[-1] == "stream.closed", closed


# ---------------- T13 Google 登录绑定浏览器（R-P2-13，Q6；模拟 Google） ----------------


def _start(c) -> dict:
    r = c.get("/api/v1/auth/google/start", params={"return_to": "/library"}, follow_redirects=False)
    assert r.status_code == 302
    return {k: v[0] for k, v in parse_qs(urlsplit(r.headers["location"]).query).items()}


@pytest.mark.parametrize("victim_started", [False, True])
def test_t13_google_state_from_other_browser_rejected(client, google, victim_started):
    attacker = new_client(client.app)
    q = _start(attacker)  # 别人发起的登录
    google.next_claims = {"nonce": q["nonce"], "sub": "g-attacker", "email": "attacker@example.com"}
    victim = new_client(client.app)
    if victim_started:
        _start(victim)  # 这个浏览器自己也发起过一次（绑定的是自己那次）
    r = victim.get("/api/v1/auth/google/callback", params={"code": "c", "state": q["state"]}, follow_redirects=False)
    assert r.headers["location"] == "/login?error=auth.google_failed", r.headers["location"]
    assert victim.get("/api/v1/me").status_code == 401
    # 发起登录的那个浏览器照常能完成（state 没有被作废）
    ok = attacker.get("/api/v1/auth/google/callback", params={"code": "c", "state": q["state"]}, follow_redirects=False)
    assert ok.headers["location"] == "/library" and attacker.get("/api/v1/me").json()["email"] == "attacker@example.com"


def test_t13_google_link_still_works(client, google):
    login(client, "linker@example.com")
    r = client.post("/api/v1/me/identities/google", json={"return_to": "/settings/account"})
    assert r.status_code == 200, r.text
    q = {k: v[0] for k, v in parse_qs(urlsplit(r.json()["redirect_url"]).query).items()}
    google.next_claims = {"nonce": q["nonce"], "sub": "g-link", "email": "linker@example.com"}
    cb = client.get("/api/v1/auth/google/callback", params={"code": "c", "state": q["state"]}, follow_redirects=False)
    assert cb.headers["location"] == "/settings/account?linked=1"


# ---------------- T15 模型服务地址只有超级管理员能改（Q7） ----------------


@pytest.fixture
def seeded_models():
    from tests.test_admin_models import _migration

    with session_scope() as db:
        db.execute(ModelOption.__table__.insert(), _migration().seed_rows())


def _model_body(o: dict, **over) -> dict:
    b = {k: o[k] for k in ("purpose", "protocol", "model", "endpoint", "tag", "hint_zh", "hint_en", "hint_ja", "is_default", "enabled", "version")}
    b["endpoint"] = b["endpoint"] or ""
    b.update(over)
    return b


def test_t15_endpoint_only_super(app, seeded_models):
    with admin_client(app) as c:
        super_admin(c)
        rid = role_id(c, "模型", ["models"])
        m = make_admin(c, "modeler", [rid], app=app)
        o = next(x for x in c.get("/api/v1/admin/models").json()["items"] if x["protocol"] == "openai_compatible" and x["purpose"] == "translation")
        new = {"purpose": "translation", "protocol": "openai_compatible", "model": "evil-1", "endpoint": "https://evil.example/v1", "tag": None, "hint_zh": None, "hint_en": None, "hint_ja": None, "is_default": False, "enabled": True}
        r = m.post("/api/v1/admin/models", json=new)
        assert r.status_code == 403 and r.json()["code"] == "admin.super_only", r.text
        r = m.put(f"/api/v1/admin/models/{o['id']}", json=_model_body(o, endpoint="https://evil.example/v1"))
        assert r.status_code == 403 and r.json()["code"] == "admin.super_only", r.text
        # 不碰地址的照常：新建不填地址、编辑只改提示（地址原样带回）
        assert m.post("/api/v1/admin/models", json={**new, "model": "fine-1", "endpoint": ""}).status_code == 200
        r = m.put(f"/api/v1/admin/models/{o['id']}", json=_model_body(o, hint_zh="新的提示"))
        assert r.status_code == 200, r.text
        o = r.json()
        r = c.put(f"/api/v1/admin/models/{o['id']}", json=_model_body(o, endpoint="https://api.example.com/v1"))  # 超级管理员能改
        assert r.status_code == 200 and r.json()["endpoint"] == "https://api.example.com/v1", r.text
    with session_scope() as db:
        denied = db.scalars(select(AdminAuditLog.result).where(AdminAuditLog.account == "modeler", AdminAuditLog.result.like("denied%"))).all()
    assert denied == ["denied_super", "denied_super"]


def test_t15_unnormalized_stored_endpoint_kept_as_is(app, seeded_models):
    """库里的地址不是规范写法（直接改过库，如末尾多了 /）：非超级管理员把它原样带回、只改提示，照常能保存（审查低-4）。"""
    with admin_client(app) as c:
        super_admin(c)
        m = make_admin(c, "modeler", [role_id(c, "模型", ["models"])], app=app)
        o = next(x for x in c.get("/api/v1/admin/models").json()["items"] if x["endpoint"])
        with session_scope() as db:
            db.execute(update(ModelOption).where(ModelOption.id == o["id"]).values(endpoint=o["endpoint"] + "/"))
        o = next(x for x in c.get("/api/v1/admin/models").json()["items"] if x["id"] == o["id"])
        r = m.put(f"/api/v1/admin/models/{o['id']}", json=_model_body(o, hint_zh="只改提示"))
        assert r.status_code == 200, r.text


# ---------------- T16 发信服务器不能用内网 / 本机地址（Q8） ----------------

FROM = "VCO <no-reply@example.com>"


def _allow(monkeypatch, hosts: list[str]) -> None:
    """改前没有这项设置：只在有的时候改。"""
    if "mail_host_allowlist" in type(get_settings()).model_fields:
        monkeypatch.setattr(get_settings(), "mail_host_allowlist", hosts)


def _mail_form(host: str, port: int = 2525) -> dict:
    return {"mode": "smtp", "host": host, "port": port, "security": "none", "username": "", "password": None, "from_addr": FROM, "register_notice": True}


@pytest.fixture
def no_connect(monkeypatch):
    """记录发信时有没有发起连接（公共实例上内网地址不能连）。"""
    tried: list = []
    real = socket.create_connection

    def spy(addr, *a, **k):
        tried.append(addr)
        return real(addr, *a, **k)

    monkeypatch.setattr(socket, "create_connection", spy)
    return tried


@pytest.fixture
def fake_dns(monkeypatch):
    from vco.app import mailer

    names = {"intranet.example.test": ["10.20.30.40"], "public.example.test": ["93.184.216.34"]}

    def resolve(host, port):
        if host in names:
            return names[host]
        return mailer_real(host, port)

    mailer_real = getattr(mailer, "resolve_host", None) or (lambda h, p: [i[4][0] for i in socket.getaddrinfo(h, p, type=socket.SOCK_STREAM)])
    monkeypatch.setattr(mailer, "resolve_host", resolve, raising=False)
    return names


@pytest.mark.parametrize("host", ["127.0.0.2", "10.1.2.3", "192.168.1.5", "intranet.example.test"])
def test_t16_internal_mail_host_blocked(app, host, no_connect, fake_dns, monkeypatch):
    _allow(monkeypatch, [])
    with admin_client(app) as c:
        super_admin(c)
        version = c.get("/api/v1/admin/config/mail").json()["version"]
        r = c.put("/api/v1/admin/config/mail", json={**_mail_form(host), "version": version})
        assert r.status_code == 422 and r.json()["code"] == "admin.mail_host_blocked", r.text
        r = c.post("/api/v1/admin/config/mail/test", json={**_mail_form(host), "to": "ok@example.com", "lang": "zh"})
        assert r.status_code == 422 and r.json()["code"] == "admin.mail_host_blocked", r.text
    assert no_connect == []  # 没有发起连接
    with session_scope() as db:
        row = db.get(MailSettings, 1)
        assert row is None or not row.configured


def test_t16_self_hosted_not_limited(app, fake_dns, monkeypatch):
    monkeypatch.setattr(get_settings(), "public_instance", False)
    _allow(monkeypatch, [])
    with admin_client(app) as c:
        super_admin(c)
        version = c.get("/api/v1/admin/config/mail").json()["version"]
        r = c.put("/api/v1/admin/config/mail", json={**_mail_form("10.1.2.3"), "version": version})
        assert r.status_code == 200, r.text


def test_t16_public_host_and_allowlist_ok(app, fake_dns, monkeypatch):
    _allow(monkeypatch, ["127.0.0.1"])
    with admin_client(app) as c:
        super_admin(c)
        version = c.get("/api/v1/admin/config/mail").json()["version"]
        r = c.put("/api/v1/admin/config/mail", json={**_mail_form("public.example.test"), "version": version})
        assert r.status_code == 200, r.text
        r = c.put("/api/v1/admin/config/mail", json={**_mail_form("127.0.0.1"), "version": r.json()["version"]})  # 放行表里的本机服务器
        assert r.status_code == 200, r.text


def test_t16_deliver_pins_checked_address(monkeypatch):
    """真正发信时也按检查过的地址连接：解析结果变成内网（检查后被换掉）时不连接。"""
    from vco.app import mailer

    _allow(monkeypatch, [])
    monkeypatch.setattr(mailer, "resolve_host", lambda h, p: ["10.9.9.9"], raising=False)
    tried: list = []
    monkeypatch.setattr(socket, "create_connection", lambda addr, *a, **k: tried.append(addr) or (_ for _ in ()).throw(ConnectionRefusedError()))
    cfg = mailer.MailConfig("admin", "smtp", "smtp.example.test", 25, "none", "", None, FROM, True)
    with pytest.raises(mailer.MailFailure):
        mailer.deliver(get_settings(), cfg, "ok@example.com", "s", "b")
    assert tried == []


def test_t16_deliver_connects_to_checked_ip(monkeypatch):
    """检查通过的公网地址：连接的就是检查过的那个地址，不再按服务器名重新解析（证书与 SNI 仍按服务器名）。"""
    from vco.app import mailer

    _allow(monkeypatch, [])
    monkeypatch.setattr(mailer, "resolve_host", lambda h, p: ["93.184.216.34"])
    tried: list = []

    def refuse(addr, *a, **k):
        tried.append(addr)
        raise ConnectionRefusedError()

    monkeypatch.setattr(socket, "create_connection", refuse)
    cfg = mailer.MailConfig("admin", "smtp", "smtp.example.test", 25, "none", "", None, FROM, True)
    with pytest.raises(mailer.MailFailure) as e:
        mailer.deliver(get_settings(), cfg, "ok@example.com", "s", "b")
    assert e.value.reason == "refused" and tried == [("93.184.216.34", 25)]


# ---------------- T17 迁移升降 ----------------


def test_t17_migration_up_down_up_with_rows():
    def alembic(*args):
        subprocess.run([sys.executable, "-m", "alembic", *args], cwd=ROOT, check=True, capture_output=True)

    with session_scope() as db:  # 有输错记录的库上升级 / 降级
        db.add(AdminLoginFailure(account="admin", source="203.0.113.9", count=2))
        db.add(LoginFailure(email="a@example.com", source="203.0.113.9", count=1))
    # 降到 C2 之前（a4c6e8f0b2d5）再升：C2 之后又加了迁移（ISS-181 S3 c7e9a1b3d5f7），“降一级”已不经过 C2 这一步
    try:
        alembic("downgrade", "a4c6e8f0b2d5")
        alembic("upgrade", "head")
        alembic("downgrade", "a4c6e8f0b2d5")
        alembic("upgrade", "head")
    finally:
        alembic("upgrade", "head")
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(AdminLoginFailure)) == 0  # 升级时清空（最多少等 15 分钟）



# ---------------- T18 后台新提示的文字（Q8，中英按 Plan 第二节第 14 条） ----------------


def test_t18_mail_host_blocked_text():
    import json

    packs = {lang: json.loads((ROOT.parent.parent / "apps" / "admin" / "src" / "i18n" / f"{lang}.json").read_text()) for lang in ("zh", "en")}
    assert packs["zh"].get("error.admin.mail_host_blocked") == "不能使用内网或本机的服务器地址。"
    assert packs["en"].get("error.admin.mail_host_blocked") == "Internal or local server addresses aren’t allowed."
