"""F04.2 Google（模拟 Google 服务，P1：真实登录未实测）、F04.4 插件登录桥接、F04.3 刷新令牌轮换。"""

from __future__ import annotations

import json
import secrets
import time
from urllib.parse import parse_qs, urlsplit

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa

from tests.conftest import login, new_client
from vco import security
from vco.app.auth import GoogleClient
from vco.config import get_settings

CLIENT_ID = "test-client.apps.googleusercontent.com"


class FakeGoogle:
    """模拟 Google 的 token 端点与签名公钥。"""

    def __init__(self):
        self.key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        self.kid = "k1"
        self.next_claims: dict = {}
        self.token_status = 200

    def id_token(self, **over) -> str:
        now = int(time.time())
        claims = {"iss": "https://accounts.google.com", "aud": CLIENT_ID, "sub": "g-123", "email": "g@example.com", "email_verified": True, "iat": now, "exp": now + 300, **over}
        return jwt.encode(claims, self.key, algorithm="RS256", headers={"kid": self.kid})

    def transport(self):
        def handler(req: httpx.Request):
            if self.token_status != 200:
                return httpx.Response(self.token_status, json={"error": "invalid_grant"})
            form = parse_qs(req.content.decode())
            assert form["grant_type"] == ["authorization_code"] and form["code_verifier"][0]
            return httpx.Response(200, json={"id_token": self.id_token(**self.next_claims)})

        return httpx.MockTransport(handler)

    def jwk_client(self):
        jwk = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(self.key.public_key()))
        jwk.update({"kid": self.kid, "alg": "RS256", "use": "sig"})

        class _C(jwt.PyJWKClient):
            def fetch_data(self_inner):
                return {"keys": [jwk]}

        return _C("https://example.invalid/jwks")


@pytest.fixture
def google(app, monkeypatch):
    monkeypatch.setenv("VCO_GOOGLE_CLIENT_ID", CLIENT_ID)
    monkeypatch.setenv("VCO_GOOGLE_CLIENT_SECRET", "secret")
    get_settings.cache_clear()
    fake = FakeGoogle()
    app.state.google_client_factory = lambda s: GoogleClient(s, http=httpx.Client(transport=fake.transport()), jwk_client=fake.jwk_client())
    yield fake
    get_settings.cache_clear()


def _google_login(client, fake: FakeGoogle, return_to="/library", **claims):
    r = client.get("/api/v1/auth/google/start", params={"return_to": return_to, "lang": "ja"}, follow_redirects=False)
    assert r.status_code == 302
    q = parse_qs(urlsplit(r.headers["location"]).query)
    assert q["code_challenge_method"] == ["S256"] and q["client_id"] == [CLIENT_ID]
    assert q["redirect_uri"] == ["http://127.0.0.1:8710/api/v1/auth/google/callback"]
    fake.next_claims = {"nonce": q["nonce"][0], **claims}
    return client.get("/api/v1/auth/google/callback", params={"code": "c", "state": q["state"][0]}, follow_redirects=False)


def test_google_not_configured(client):
    r = client.get("/api/v1/auth/google/start", follow_redirects=False)
    assert r.status_code == 302 and r.headers["location"] == "/login?error=auth.google_not_configured"


def test_google_login_creates_account(client, google):
    r = _google_login(client, google)
    assert r.headers["location"] == "/library"
    me = client.get("/api/v1/me").json()
    assert me["email"] == "g@example.com" and me["identities"][0]["provider"] == "google"
    assert me["preferences"]["ui_language"] == "ja"
    # 再次登录进入同一账户
    c2 = new_client(client.app)
    _google_login(c2, google)
    assert c2.get("/api/v1/me").json()["id"] == me["id"]


def test_google_cancel(client, google):
    r = client.get("/api/v1/auth/google/callback", params={"error": "access_denied"}, follow_redirects=False)
    assert r.headers["location"] == "/login?error=auth.google_cancelled"


@pytest.mark.parametrize(
    "claims",
    [{"nonce": "wrong"}, {"aud": "other"}, {"iss": "https://evil.example"}, {"email_verified": False}, {"exp": int(time.time()) - 10}],
)
def test_google_bad_token_rejected(client, google, claims):
    r = _google_login(client, google, **claims)
    assert r.headers["location"] == "/login?error=auth.google_failed"
    assert client.get("/api/v1/me").status_code == 401


def test_google_state_single_use_and_forged(client, google):
    r = client.get("/api/v1/auth/google/start", follow_redirects=False)
    q = parse_qs(urlsplit(r.headers["location"]).query)
    google.next_claims = {"nonce": q["nonce"][0]}
    ok = client.get("/api/v1/auth/google/callback", params={"code": "c", "state": q["state"][0]}, follow_redirects=False)
    assert ok.headers["location"] == "/"
    again = client.get("/api/v1/auth/google/callback", params={"code": "c", "state": q["state"][0]}, follow_redirects=False)
    assert again.headers["location"] == "/login?error=auth.google_failed"
    forged = client.get("/api/v1/auth/google/callback", params={"code": "c", "state": "forged"}, follow_redirects=False)
    assert forged.headers["location"] == "/login?error=auth.google_failed"


def test_google_token_endpoint_error(client, google):
    google.token_status = 400
    assert _google_login(client, google).headers["location"] == "/login?error=auth.google_failed"


def test_open_redirect_blocked(client, google):
    assert _google_login(client, google, return_to="https://evil.example/").headers["location"] == "/"
    c2 = new_client(client.app)
    assert _google_login(c2, google, return_to="//evil.example").headers["location"] == "/"


def test_no_auto_merge_by_email(client, google):
    login(client, "g@example.com")  # 已有邮箱账户
    c2 = new_client(client.app)
    r = _google_login(c2, google)
    assert r.headers["location"] == "/login?error=auth.account_uses_other_method"


def test_link_and_unlink_google(client, google):
    me = login(client, "owner@example.com")
    r = client.post("/api/v1/me/identities/google", json={"return_to": "/settings/account"})
    q = parse_qs(urlsplit(r.json()["redirect_url"]).query)
    google.next_claims = {"nonce": q["nonce"][0], "email": "other@gmail.com"}
    cb = client.get("/api/v1/auth/google/callback", params={"code": "c", "state": q["state"][0]}, follow_redirects=False)
    assert cb.headers["location"] == "/settings/account?linked=1"
    idents = client.get("/api/v1/me").json()["identities"]
    assert {i["provider"] for i in idents} == {"email", "google"}
    # Google 身份已绑定到本账户：另一个人用同一 Google 登录进入的是本账户
    c2 = new_client(client.app)
    _google_login(c2, google, email="other@gmail.com")
    assert c2.get("/api/v1/me").json()["id"] == me["id"]
    gid = next(i["id"] for i in idents if i["provider"] == "google")
    eid = next(i["id"] for i in idents if i["provider"] == "email")
    assert client.delete(f"/api/v1/me/identities/{gid}").status_code == 200
    r = client.delete(f"/api/v1/me/identities/{eid}")
    assert r.status_code == 409 and r.json()["code"] == "auth.last_identity"


def test_link_identity_used_by_other_account(client, google):
    _google_login(client, google)  # g-123 属于账户 A
    c2 = new_client(client.app)
    login(c2, "b@example.com")
    r = c2.post("/api/v1/me/identities/google", json={})
    q = parse_qs(urlsplit(r.json()["redirect_url"]).query)
    google.next_claims = {"nonce": q["nonce"][0]}
    cb = c2.get("/api/v1/auth/google/callback", params={"code": "c", "state": q["state"][0]}, follow_redirects=False)
    assert cb.headers["location"] == "/settings/account?error=auth.identity_in_use"


def test_unlink_other_users_identity(client, app):
    login(client, "a@example.com")
    c2 = new_client(app)
    other = login(c2, "b@example.com")
    r = client.delete(f"/api/v1/me/identities/{other['identities'][0]['id']}")
    assert r.status_code == 404


# ---------------- 插件登录桥接 ----------------


def _pkce():
    verifier = secrets.token_urlsafe(48)
    return verifier, security.pkce_challenge(verifier)


def ext_login(client) -> dict:
    v, ch = _pkce()
    code = client.post("/api/v1/auth/extension/code", json={"code_challenge": ch}).json()["code"]
    r = new_client(client.app).post("/api/v1/auth/extension/exchange", json={"code": code, "code_verifier": v})
    assert r.status_code == 200, r.text
    return r.json()


def test_extension_exchange_and_bearer(client):
    me = login(client)
    t = ext_login(client)
    ext = new_client(client.app)
    r = ext.get("/api/v1/me", headers={"authorization": f"Bearer {t['access_token']}"})
    assert r.json()["id"] == me["id"]
    # 插件写请求不需要 CSRF（无 Cookie）
    r = ext.patch("/api/v1/me/preferences", json={"default_bilingual": True}, headers={"authorization": f"Bearer {t['access_token']}"})
    assert r.status_code == 200


def test_extension_code_single_use_wrong_verifier(client):
    login(client)
    v, ch = _pkce()
    code = client.post("/api/v1/auth/extension/code", json={"code_challenge": ch}).json()["code"]
    ext = new_client(client.app)
    bad = ext.post("/api/v1/auth/extension/exchange", json={"code": code, "code_verifier": secrets.token_urlsafe(48)})
    assert bad.json()["code"] == "auth.exchange_invalid"
    # 验证失败后该码作废，正确的 verifier 也不能再用
    again = ext.post("/api/v1/auth/extension/exchange", json={"code": code, "code_verifier": v})
    assert again.json()["code"] == "auth.exchange_invalid"


def test_extension_code_expired(client):
    from datetime import timedelta

    from sqlalchemy import update

    from vco.db import session_scope
    from vco.models import ExtensionAuthCode

    login(client)
    v, ch = _pkce()
    code = client.post("/api/v1/auth/extension/code", json={"code_challenge": ch}).json()["code"]
    with session_scope() as db:
        db.execute(update(ExtensionAuthCode).values(expires_at=ExtensionAuthCode.expires_at - timedelta(minutes=5)))
    r = new_client(client.app).post("/api/v1/auth/extension/exchange", json={"code": code, "code_verifier": v})
    assert r.json()["code"] == "auth.exchange_invalid"


def test_extension_code_requires_web_session(client):
    login(client)
    t = ext_login(client)
    _, ch = _pkce()
    r = new_client(client.app).post("/api/v1/auth/extension/code", json={"code_challenge": ch}, headers={"authorization": f"Bearer {t['access_token']}"})
    assert r.status_code == 401


def test_refresh_rotation_and_reuse_detection(client):
    login(client)
    t1 = ext_login(client)
    ext = new_client(client.app)
    t2 = ext.post("/api/v1/auth/refresh", json={"refresh_token": t1["refresh_token"]}).json()
    assert t2["refresh_token"] != t1["refresh_token"]
    # 旧刷新令牌被重用：整组会话撤销，新令牌也失效
    reuse = ext.post("/api/v1/auth/refresh", json={"refresh_token": t1["refresh_token"]})
    assert reuse.status_code == 401 and reuse.json()["code"] == "auth.refresh_invalid"
    assert ext.post("/api/v1/auth/refresh", json={"refresh_token": t2["refresh_token"]}).status_code == 401
    assert ext.get("/api/v1/me", headers={"authorization": f"Bearer {t2['access_token']}"}).json()["code"] == "auth.session_expired"


def test_extension_logout_revokes_access(client):
    login(client)
    t = ext_login(client)
    ext = new_client(client.app)
    h = {"authorization": f"Bearer {t['access_token']}"}
    assert ext.post("/api/v1/auth/logout", headers=h).status_code == 200
    assert ext.get("/api/v1/me", headers=h).json()["code"] == "auth.session_expired"
    assert ext.post("/api/v1/auth/refresh", json={"refresh_token": t["refresh_token"]}).status_code == 401
    # F04.11：插件退出时，换码的那份网站会话一起退出（原来是“不影响网站会话”，ISS-096）
    assert client.get("/api/v1/me").json()["code"] == "auth.session_expired"


def test_tampered_access_token(client):
    login(client)
    t = ext_login(client)
    forged = jwt.encode({"sub": "usr_x", "sid": "ses_x", "typ": "ext", "exp": int(time.time()) + 60}, "wrong-secret-wrong-secret-wrong-secret", algorithm="HS256")
    ext = new_client(client.app)
    assert ext.get("/api/v1/me", headers={"authorization": f"Bearer {forged}"}).status_code == 401
    assert ext.get("/api/v1/me", headers={"authorization": f"Bearer {t['access_token']}x"}).status_code == 401


def test_cors_only_for_registered_extension(client):
    ok = client.options("/api/v1/me", headers={"origin": "chrome-extension://abcdefghijklmnopabcdefghijklmnop", "access-control-request-method": "GET"})
    assert ok.headers.get("access-control-allow-origin") == "chrome-extension://abcdefghijklmnopabcdefghijklmnop"
    bad = client.options("/api/v1/me", headers={"origin": "chrome-extension://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz", "access-control-request-method": "GET"})
    assert "access-control-allow-origin" not in bad.headers
