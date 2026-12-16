"""F18.2 用户一侧（PLAN-010-v1-F18.2）：被后台停用 / 重置密码后的网站登录、插件、找回密码与“请先修改密码”。"""

from __future__ import annotations

import secrets

import pytest
from sqlalchemy import func, select

from tests.admin_helpers import admin_client, super_admin
from tests.conftest import TEST_PASSWORD, captcha, login, new_client
from tests.test_auth_google_extension import _google_login, google  # noqa: F401  （fixture）
from tests.test_password_reset import _confirm, _mails, _request, _token
from vco import security
from vco.db import session_scope
from vco.models import AuditLog, AuthSession, LoginFailure, User

U = "/api/v1/admin/users"
EMAIL = "user@example.com"
NEW = "Mine-pass7"


@pytest.fixture
def adm(app):
    with admin_client(app) as c:
        super_admin(c)
        yield c


def _login(c, email=EMAIL, password=TEST_PASSWORD):
    r = c.post("/api/v1/auth/login", json={"email": email, "password": password, **captcha(c)})
    if r.status_code == 200:
        c.headers["x-vco-csrf"] = c.cookies.get("vco_csrf")
    return r


def _ext(web):
    """经网站换一个插件登录；返回 (换码回答, 令牌或 None)。"""
    verifier = secrets.token_urlsafe(48)
    r = web.post("/api/v1/auth/extension/code", json={"code_challenge": security.pkce_challenge(verifier)})
    if r.status_code != 200:
        return r, None
    x = new_client(web.app).post("/api/v1/auth/extension/exchange", json={"code": r.json()["code"], "code_verifier": verifier})
    return r, x.json() if x.status_code == 200 else None


def _bearer(app, t):
    return new_client(app).get("/api/v1/me", headers={"authorization": f"Bearer {t['access_token']}"})


def _live(uid) -> int:
    with session_scope() as db:
        return db.scalar(select(func.count()).select_from(AuthSession).where(AuthSession.user_id == uid, AuthSession.revoked_at.is_(None)))


# ---------------- 停用 ----------------


def test_disabled_account_is_logged_out_everywhere(app, adm):
    web = new_client(app)
    uid = login(web, EMAIL)["id"]
    _, t = _ext(web)
    # 还没换成插件登录的一次性码
    verifier = secrets.token_urlsafe(48)
    code = web.post("/api/v1/auth/extension/code", json={"code_challenge": security.pkce_challenge(verifier)}).json()["code"]
    assert adm.post(f"{U}/{uid}/disable").status_code == 200
    assert web.get("/api/v1/library").json()["code"] == "auth.session_expired"
    assert _bearer(app, t).json()["code"] == "auth.session_expired"
    assert new_client(app).post("/api/v1/auth/refresh", json={"refresh_token": t["refresh_token"]}).json()["code"] == "auth.refresh_invalid"
    assert new_client(app).post("/api/v1/auth/extension/exchange", json={"code": code, "code_verifier": verifier}).json()["code"] == "auth.exchange_invalid"
    assert _live(uid) == 0


def test_disabled_login_says_disabled_only_with_right_password(app, adm):
    uid = login(new_client(app), EMAIL)["id"]
    adm.post(f"{U}/{uid}/disable")
    c = new_client(app)
    r = _login(c)
    assert r.status_code == 403 and r.json()["code"] == "auth.account_disabled"
    assert _login(c, password="Wrong-pass9").json()["code"] == "auth.bad_credentials"
    with session_scope() as db:
        assert db.scalars(select(LoginFailure.count).where(LoginFailure.email == EMAIL)).one() == 1  # 只有密码错的那次计入
        assert db.scalar(select(func.count()).select_from(AuditLog).where(AuditLog.user_id == uid, AuditLog.result == "disabled")) == 1
    assert _live(uid) == 0
    adm.post(f"{U}/{uid}/enable")
    assert _login(new_client(app)).status_code == 200


def test_disabled_google_login_rejected(app, adm, google):  # noqa: F811
    c = new_client(app)
    r = _google_login(c, google)
    assert r.status_code == 302
    with session_scope() as db:
        uid = db.scalars(select(User.id).where(User.email == "g@example.com")).one()
    adm.post(f"{U}/{uid}/disable")
    r = _google_login(new_client(app), google)
    assert r.headers["location"].endswith("error=auth.account_disabled")
    assert _live(uid) == 0


def test_disabled_forgot_password_says_sent_but_no_mail_and_old_link_dies(app, adm):
    uid = login(new_client(app), EMAIL)["id"]
    c = new_client(app)
    _request(c, EMAIL)
    token = _token(app, EMAIL)
    adm.post(f"{U}/{uid}/disable")
    assert _confirm(new_client(app), token).json()["code"] == "auth.reset_invalid"  # 停用前发出的链接作废
    n = len(_mails(app, EMAIL))
    r = _request(new_client(app), EMAIL)
    assert r.status_code == 200 and r.json() == {"sent": True}
    assert len(_mails(app, EMAIL)) == n  # Q3：不真的发信


# ---------------- 重置密码 → 请先修改密码 ----------------


def _reset(adm, uid) -> str:
    return adm.post(f"{U}/{uid}/reset-password").json()["password"]


def test_reset_logs_out_and_old_password_stops_working(app, adm):
    web = new_client(app)
    uid = login(web, EMAIL)["id"]
    _, t = _ext(web)
    _reset(adm, uid)
    assert web.get("/api/v1/me").json()["code"] == "auth.session_expired"
    assert _bearer(app, t).json()["code"] == "auth.session_expired"
    assert _login(new_client(app)).json()["code"] == "auth.bad_credentials"


def test_reset_clears_login_lock(app, adm):
    uid = login(new_client(app), EMAIL)["id"]
    c = new_client(app)
    for _ in range(5):
        _login(c, password="Wrong-pass9")
    assert _login(c).json()["code"] == "auth.login_locked"
    pw = _reset(adm, uid)
    assert _login(new_client(app), password=pw).status_code == 200


def test_must_change_session_can_only_see_self_change_password_logout(app, adm):
    uid = login(new_client(app), EMAIL)["id"]
    pw = _reset(adm, uid)
    c = new_client(app)
    r = _login(c, password=pw)
    assert r.status_code == 200 and r.json()["user"]["must_change_password"] is True
    assert c.get("/api/v1/me").json()["must_change_password"] is True
    for method, path, body in [("get", "/api/v1/library", None), ("get", "/api/v1/model-profiles", None), ("post", "/api/v1/me/terms", {"version": "x"}), ("post", "/api/v1/auth/extension/code", {"code_challenge": "c" * 43}), ("patch", "/api/v1/me/preferences", {})]:
        r = getattr(c, method)(path, **({"json": body} if body is not None else {}))
        assert r.status_code == 403 and r.json()["code"] == "auth.password_change_required", path
    assert c.post("/api/v1/auth/logout").status_code == 200
    assert _live(uid) == 0


@pytest.mark.parametrize("bad", ["abc", "x" * 21, "has space1", "中文密码abc"])
def test_new_password_rules(app, adm, bad):
    uid = login(new_client(app), EMAIL)["id"]
    pw = _reset(adm, uid)
    c = new_client(app)
    _login(c, password=pw)
    r = c.post("/api/v1/me/password", json={"password": bad})
    assert r.status_code == 422 and r.json()["details"]["field"] == "password"
    assert c.get("/api/v1/me").json()["must_change_password"] is True


def test_new_password_cannot_equal_admin_given(app, adm):
    uid = login(new_client(app), EMAIL)["id"]
    pw = _reset(adm, uid)
    c = new_client(app)
    _login(c, password=pw)
    r = c.post("/api/v1/me/password", json={"password": pw})
    assert r.json()["details"]["reason"] == "same"


def test_change_password_then_everything_works_and_extension_logs_in(app, adm):
    uid = login(new_client(app), EMAIL)["id"]
    pw = _reset(adm, uid)
    other = new_client(app)  # 另一个浏览器也用管理员给的密码登录过
    _login(other, password=pw)
    c = new_client(app)
    _login(c, password=pw)
    r = c.post("/api/v1/me/password", json={"password": NEW})
    assert r.status_code == 200 and r.json()["must_change_password"] is False
    assert c.get("/api/v1/library").status_code == 200
    assert other.get("/api/v1/me").json()["code"] == "auth.session_expired"  # 停在“只能改密码”的其他登录作废
    code_r, t = _ext(c)
    assert code_r.status_code == 200 and _bearer(app, t).status_code == 200  # 从插件来的接着完成插件登录
    assert _login(new_client(app), password=NEW).status_code == 200
    assert _login(new_client(app), password=pw).json()["code"] == "auth.bad_credentials"
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(AuditLog).where(AuditLog.user_id == uid, AuditLog.action == "auth.password_change")) == 1


def test_change_password_when_not_required_is_refused(app):
    c = new_client(app)
    login(c, EMAIL)
    r = c.post("/api/v1/me/password", json={"password": NEW})
    assert r.status_code == 422 and r.json()["details"]["reason"] == "not_required"


def test_change_password_needs_login(app):
    assert new_client(app).post("/api/v1/me/password", json={"password": NEW}).json()["code"] == "auth.required"


def test_forgot_password_clears_must_change(app, adm):
    uid = login(new_client(app), EMAIL)["id"]
    _reset(adm, uid)
    _request(new_client(app), EMAIL)
    assert _confirm(new_client(app), _token(app, EMAIL), NEW).status_code == 200
    r = _login(new_client(app), password=NEW)
    assert r.json()["user"]["must_change_password"] is False


def test_extension_code_issued_before_reset_is_refused(app, adm):
    web = new_client(app)
    uid = login(web, EMAIL)["id"]
    verifier = secrets.token_urlsafe(48)
    code = web.post("/api/v1/auth/extension/code", json={"code_challenge": security.pkce_challenge(verifier)}).json()["code"]
    _reset(adm, uid)
    assert new_client(app).post("/api/v1/auth/extension/exchange", json={"code": code, "code_verifier": verifier}).json()["code"] == "auth.exchange_invalid"
