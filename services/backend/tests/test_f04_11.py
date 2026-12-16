"""F04.11 插件与网站一起登录、一起退出（PLAN-009-v1-F04.11-v2）：
同一浏览器里插件会话与换码的那份网站会话是“一对”，用户主动退出（任一边）时一起作废；技术性失效只作废自己；
其他浏览器 / 电脑不受影响；插件断网退出后补做用的作废接口可重复调用。"""

from __future__ import annotations

import secrets
from datetime import timedelta

from sqlalchemy import update

from tests.conftest import login, new_client
from vco import security
from vco.db import session_scope
from vco.models import AuthSession

EMAIL = "pair@example.com"


def ext_login(web) -> dict:
    verifier = secrets.token_urlsafe(48)
    code = web.post("/api/v1/auth/extension/code", json={"code_challenge": security.pkce_challenge(verifier)}).json()["code"]
    r = new_client(web.app).post("/api/v1/auth/extension/exchange", json={"code": code, "code_verifier": verifier})
    assert r.status_code == 200, r.text
    return r.json()


def web_ok(web) -> bool:
    return web.get("/api/v1/me").status_code == 200


def ext_ok(web, t: dict) -> bool:
    return new_client(web.app).get("/api/v1/me", headers={"authorization": f"Bearer {t['access_token']}"}).status_code == 200


def two_browsers(client):
    """浏览器 1：网站 A + 由 A 换来的插件；浏览器 2：同一账户的网站 B + 由 B 换来的插件。"""
    login(client, EMAIL)
    t1 = ext_login(client)
    other = new_client(client.app)
    login(other, EMAIL)
    t2 = ext_login(other)
    assert web_ok(client) and ext_ok(client, t1) and web_ok(other) and ext_ok(client, t2)
    return t1, other, t2


def test_extension_logout_also_logs_out_its_web_session_only(client):
    t1, other, t2 = two_browsers(client)
    assert new_client(client.app).post("/api/v1/auth/logout", headers={"authorization": f"Bearer {t1['access_token']}"}).status_code == 200
    assert not ext_ok(client, t1)
    assert client.get("/api/v1/me").json()["code"] == "auth.session_expired"
    # 另一个浏览器不受影响
    assert web_ok(other) and ext_ok(client, t2)


def test_web_logout_also_logs_out_its_extension_only(client):
    t1, other, t2 = two_browsers(client)
    assert client.post("/api/v1/auth/logout").status_code == 200
    assert not web_ok(client)
    assert new_client(client.app).get("/api/v1/me", headers={"authorization": f"Bearer {t1['access_token']}"}).json()["code"] == "auth.session_expired"
    assert new_client(client.app).post("/api/v1/auth/refresh", json={"refresh_token": t1["refresh_token"]}).status_code == 401
    assert web_ok(other) and ext_ok(client, t2)


def test_revoke_endpoint_ends_pair_and_is_idempotent(client):
    t1, other, t2 = two_browsers(client)
    ext = new_client(client.app)
    r = ext.post("/api/v1/auth/extension/revoke", json={"refresh_token": t1["refresh_token"]})
    assert r.status_code == 200 and r.json() == {"ok": True}  # 只回答结果，不给新令牌
    assert not ext_ok(client, t1) and not web_ok(client)
    # 重复调用、早已作废：照样成功
    assert ext.post("/api/v1/auth/extension/revoke", json={"refresh_token": t1["refresh_token"]}).status_code == 200
    # 不认识的令牌：成功但什么也不作废
    assert ext.post("/api/v1/auth/extension/revoke", json={"refresh_token": secrets.token_urlsafe(32)}).status_code == 200
    assert web_ok(other) and ext_ok(client, t2)
    # 格式不对：拒绝
    assert ext.post("/api/v1/auth/extension/revoke", json={"refresh_token": "short"}).status_code == 422


def test_revoke_with_already_rotated_refresh_token(client):
    """退出时正好在换新令牌：插件留下的是换之前的旧令牌，也要能作废这一对。"""
    t1, other, t2 = two_browsers(client)
    ext = new_client(client.app)
    rotated = ext.post("/api/v1/auth/refresh", json={"refresh_token": t1["refresh_token"]}).json()
    assert ext.post("/api/v1/auth/extension/revoke", json={"refresh_token": t1["refresh_token"]}).status_code == 200
    assert not ext_ok(client, rotated) and not web_ok(client)
    assert ext.post("/api/v1/auth/refresh", json={"refresh_token": rotated["refresh_token"]}).status_code == 401
    assert web_ok(other) and ext_ok(client, t2)


def test_revoke_endpoint_rejects_web_session_token(client):
    login(client, EMAIL)
    t1 = ext_login(client)
    ext = new_client(client.app)
    # 网站登录记号不能当插件令牌用来作废
    web_token = client.cookies.get("vco_session")
    assert web_token
    assert ext.post("/api/v1/auth/extension/revoke", json={"refresh_token": web_token}).status_code == 200
    assert web_ok(client) and ext_ok(client, t1)


def test_refresh_reuse_only_revokes_extension(client):
    """技术性失效（刷新令牌被重复使用，疑似被盗）：只作废插件那份，网站不受影响。"""
    login(client, EMAIL)
    t1 = ext_login(client)
    ext = new_client(client.app)
    ext.post("/api/v1/auth/refresh", json={"refresh_token": t1["refresh_token"]})
    assert ext.post("/api/v1/auth/refresh", json={"refresh_token": t1["refresh_token"]}).status_code == 401
    assert web_ok(client)


def test_web_session_expiry_does_not_affect_extension(client):
    login(client, EMAIL)
    t1 = ext_login(client)
    with session_scope() as db:
        db.execute(update(AuthSession).where(AuthSession.kind == "web").values(expires_at=AuthSession.created_at - timedelta(minutes=1)))
    assert not web_ok(client)
    assert ext_ok(client, t1)


def test_old_sessions_without_pair_record_log_out_alone(client):
    """改动前登录的插件没有挂钩记录：退出只作废自己（与改动前一样）。"""
    login(client, EMAIL)
    t1 = ext_login(client)
    with session_scope() as db:
        db.execute(update(AuthSession).values(parent_session_id=None))
    assert new_client(client.app).post("/api/v1/auth/extension/revoke", json={"refresh_token": t1["refresh_token"]}).status_code == 200
    assert not ext_ok(client, t1)
    assert web_ok(client)


def test_extension_records_which_web_session_it_came_from(client):
    login(client, EMAIL)
    t1 = ext_login(client)
    with session_scope() as db:
        sessions = {s.kind: s for s in db.query(AuthSession).all()}
        assert sessions["extension"].parent_session_id == sessions["web"].id
        assert sessions["extension"].user_id == sessions["web"].user_id
    assert t1["user_id"] == sessions["web"].user_id
