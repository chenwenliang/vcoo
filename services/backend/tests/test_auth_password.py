"""F04.9 注册与密码登录（PLAN-009-v1-F04.9 第四节），以及沿用的网站会话检查（原 test_auth_email.py 中与验证码无关的部分）。"""

import logging
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta

import pytest
from sqlalchemy import func, select, update

from tests.conftest import TEST_PASSWORD, captcha, login, new_client, register
from vco.config import Settings
from vco.db import session_scope
from vco.domain.legal import LEGAL_VERSION
from vco.models import AuditLog, AuthIdentity, AuthSession, Captcha, DevOutbox, LoginFailure, User


def _login(client, email, password=TEST_PASSWORD, **over):
    return client.post("/api/v1/auth/login", json={"email": email, "password": password, **captcha(client), **over})


# ---------------- 注册 ----------------


def test_register_creates_account_logs_in_and_records_terms(client):
    r = register(client, "New.User@Example.com")
    assert r.status_code == 200, r.text
    me = r.json()["user"]
    assert me["email"] == "New.User@example.com"  # 显示保留输入写法（域名规范化）
    assert me["terms"] == {"accepted_version": LEGAL_VERSION, "current_version": LEGAL_VERSION}
    assert me["preferences"]["ui_language"] == "zh"
    assert r.json()["notice_sent"] is True  # 测试环境本机收件箱算可用发信
    client.headers["x-vco-csrf"] = client.cookies.get("vco_csrf")
    assert client.get("/api/v1/me").json()["id"] == me["id"]
    with session_scope() as db:
        u = db.get(User, me["id"])
        assert u.password_hash.startswith("scrypt$") and TEST_PASSWORD not in u.password_hash
        ident = db.scalars(select(AuthIdentity).where(AuthIdentity.user_id == me["id"])).one()
        assert ident.provider == "email" and ident.provider_subject == "new.user@example.com"
        actions = set(db.scalars(select(AuditLog.action).where(AuditLog.user_id == me["id"])))
        assert {"account.create", "account.terms_accept"} <= actions
    assert "password" not in r.text.lower().replace("must_change_password", "").replace("password_", "")  # F18.2 新增的状态字段名不算


def test_register_notice_mail_follows_language(client):
    register(client, "ja@example.com", lang="ja")
    item = client.get("/api/v1/dev/outbox", params={"email": "ja@example.com"}).json()["items"][0]
    assert item["subject"] == "VCO へようこそ" and "ja@example.com" in item["body"]


def test_register_notice_not_sent_when_mail_off_or_disabled(app, monkeypatch):
    from vco.api import deps

    for over in ({"email_mode": "off"}, {"register_notice_enabled": False}, {"email_mode": "smtp", "smtp_host": ""}):
        s = Settings(**over)
        app.dependency_overrides[deps.settings_dep] = lambda s=s: s
        c = new_client(app)
        email = f"n{len(over)}-{list(over)[0]}@example.com"
        r = register(c, email)
        assert r.status_code == 200 and r.json()["notice_sent"] is False, over
        assert c.get("/api/v1/dev/outbox", params={"email": email}).json()["items"] == []
    app.dependency_overrides.clear()


def test_register_notice_failure_does_not_block(app, monkeypatch, caplog):
    from vco.api import deps
    from vco.app import mailer
    from vco.errors import AppError

    def boom(*a, **k):
        raise AppError("service.unavailable", "发信失败")

    monkeypatch.setattr(mailer, "send", boom)
    app.dependency_overrides[deps.settings_dep] = lambda: Settings(email_mode="smtp", smtp_host="smtp.example.com", smtp_from="no-reply@example.com")
    with caplog.at_level(logging.WARNING, logger="vco.mailer"):
        r = register(new_client(app), "boom@example.com")
    app.dependency_overrides.clear()
    assert r.status_code == 200 and r.json()["notice_sent"] is False
    assert any("通知信发送失败" in m for m in caplog.messages)


@pytest.mark.parametrize(
    "over",
    [
        {"email": "not-an-email"},
        {"email": "x" * 89 + "@example.com"},  # 101 位
        {"password": "Ab1!x"},  # 5 位
        {"password": "A" * 21},
        {"password": "abc 123"},  # 空格
        {"password": "abc密码123"},  # 汉字
        {"password": "abcdé12"},  # 非键盘字符
    ],
)
def test_register_invalid_input(client, over):
    rest = {k: v for k, v in over.items() if k != "email"}
    r = register(client, over.get("email", "ok@example.com"), **rest)
    assert r.status_code == 422 and r.json()["code"] == "request.invalid", over
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(User)) == 0


def test_register_boundaries_accepted(client, app):
    assert register(client, "x" * 88 + "@example.com").status_code == 200  # 正好 100 位
    for i, pw in enumerate(["Ab1!x9", "A" * 20, "~!@#$%^&*()_+-="]):
        assert register(new_client(app), f"b{i}@example.com", password=pw).status_code == 200, pw


def test_register_requires_current_terms_version(client):
    r = register(client, "t@example.com", terms_version="0.9")
    assert r.status_code == 409 and r.json()["code"] == "terms.version_outdated"


def test_register_taken_case_insensitive(client, app):
    assert register(client, "Taken@example.com").status_code == 200
    r = register(new_client(app), "taken@EXAMPLE.com")
    assert r.status_code == 409 and r.json()["code"] == "auth.email_taken"


def test_register_same_email_concurrently_only_one(app):
    with ThreadPoolExecutor(2) as ex:
        codes = sorted(ex.map(lambda _: register(new_client(app), "race@example.com").status_code, range(2)))
    assert codes == [200, 409]
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(User).where(func.lower(User.email) == "race@example.com")) == 1


def test_register_rate_limited_per_source(client):
    for i in range(10):
        assert register(client, f"r{i}@example.com").status_code == 200
    r = register(client, "r10@example.com")
    assert r.status_code == 429 and r.json()["code"] == "auth.register_limited" and r.json()["details"]["retry_after_s"] > 0


# ---------------- 校验码 ----------------


def test_captcha_wrong_expired_reused(client):
    cap = captcha(client)
    r = register(client, "c@example.com", captcha_id=cap["captcha_id"], captcha_answer="ZZZZ")
    assert r.json()["code"] == "auth.captcha_invalid"
    r = register(client, "c@example.com", **cap)  # 答错后作废，同一张不能再用
    assert r.json()["code"] == "auth.captcha_invalid"
    cap = captcha(client)
    with session_scope() as db:
        db.execute(update(Captcha).values(expires_at=Captcha.created_at - timedelta(seconds=1)))
    assert register(client, "c@example.com", **cap).json()["code"] == "auth.captcha_expired"
    cap = captcha(client)
    assert register(client, "c@example.com", **cap).status_code == 200
    assert _login(new_client(client.app), "c@example.com", **cap).json()["code"] == "auth.captcha_invalid"  # 用过的不能再用
    assert register(client, "d@example.com", captcha_id="cap_nope", captcha_answer="ABCD").json()["code"] == "auth.captcha_invalid"


def test_captcha_answer_case_insensitive_and_hashed(client):
    cap = captcha(client)
    with session_scope() as db:
        row = db.get(Captcha, cap["captcha_id"])
        assert cap["captcha_answer"] not in row.answer_hash and len(row.answer_hash) == 64
    assert register(client, "lc@example.com", captcha_id=cap["captcha_id"], captcha_answer=cap["captcha_answer"].lower()).status_code == 200


def test_captcha_image_is_png(client):
    r = client.get("/api/v1/auth/captcha").json()
    assert r["image"].startswith("data:image/png;base64,") and r["captcha_id"].startswith("cap_")


def test_captcha_rate_limited(client):
    for _ in range(120):
        assert client.get("/api/v1/auth/captcha").status_code == 200
    r = client.get("/api/v1/auth/captcha")
    assert r.status_code == 429 and r.json()["code"] == "auth.rate_limited"


def test_production_has_no_dev_endpoints(monkeypatch):
    """独立审查低-5：正式环境没有 /dev/captcha-answer 与 /dev/outbox（发布前清单 B1）。"""
    from fastapi.testclient import TestClient

    from vco.api import main
    from vco.config import get_settings

    monkeypatch.setenv("VCO_ENV", "production")
    monkeypatch.setenv("VCO_WEB_ORIGIN", "https://vco.example.com")
    monkeypatch.setenv("VCO_ADMIN_ORIGIN", "https://admin.vco.example.com")  # F18.1：正式环境管理后台地址也必须是 https
    monkeypatch.setenv("VCO_EMAIL_MODE", "off")
    monkeypatch.setenv("VCO_ADMIN_INITIAL_PASSWORD", "Initial-pass-1")  # A4：正式环境必须设（声音文件夹已由测试环境设为完整路径）
    get_settings.cache_clear()
    try:
        with TestClient(main.create_app(), base_url="https://vco.example.com") as c:
            assert c.get("/api/v1/dev/captcha-answer", params={"captcha_id": "x"}).status_code == 404
            assert c.get("/api/v1/dev/outbox", params={"email": "a@b.c"}).status_code == 404
            assert c.get("/api/v1/auth/rules").json()["mail_available"] is False
    finally:
        monkeypatch.undo()
        get_settings.cache_clear()


def test_production_has_no_dev_answer(app):
    from vco.api import deps

    s = Settings(env="production", web_origin="https://vco.example.com", admin_origin="https://admin.vco.example.com", email_mode="off", admin_initial_password="Initial-pass-1")
    app.dependency_overrides[deps.settings_dep] = lambda: s
    cid = new_client(app).get("/api/v1/auth/captcha").json()["captcha_id"]
    app.dependency_overrides.clear()
    with session_scope() as db:
        assert db.get(Captcha, cid).dev_answer is None


# ---------------- 密码登录 ----------------


def test_login_with_password_case_rules(client, app):
    me = login(client, "Mix@example.com")
    c = new_client(app)
    r = _login(c, "MIX@example.com")  # 邮箱不分大小写
    assert r.status_code == 200 and r.json()["user"]["id"] == me["id"]
    assert _login(new_client(app), "mix@example.com", password=TEST_PASSWORD.lower()).json()["code"] == "auth.bad_credentials"  # 密码区分大小写


def test_wrong_password_and_unknown_email_same_answer(client, app):
    login(client, "known@example.com")
    a = _login(new_client(app), "known@example.com", password="Wrong-pass1")
    b = _login(new_client(app), "unknown@example.com", password="Wrong-pass1")
    assert a.status_code == b.status_code == 400
    assert a.json()["code"] == b.json()["code"] == "auth.bad_credentials"
    assert set(a.json()) == set(b.json()) and a.json()["details"] == b.json()["details"]


def test_five_failures_lock_fifteen_minutes(client, app):
    login(client, "lock@example.com")
    c = new_client(app)
    for _ in range(4):
        assert _login(c, "lock@example.com", password="Wrong-pass1").json()["code"] == "auth.bad_credentials"
    r = _login(c, "lock@example.com", password="Wrong-pass1")
    assert r.status_code == 429 and r.json()["code"] == "auth.login_locked" and r.json()["details"]["minutes"] == 15
    r = _login(c, "lock@example.com")  # 锁定期间密码对也不行
    assert r.json()["code"] == "auth.login_locked"
    with session_scope() as db:
        db.execute(update(LoginFailure).values(locked_until=LoginFailure.updated_at - timedelta(seconds=1)))
    assert _login(c, "lock@example.com").status_code == 200


def test_concurrent_wrong_passwords_respect_lock(client, app):
    """独立审查中-1：同时发多个错密码请求，最多核对 5 次密码；锁定后到达的一律“已锁定”，之后密码对也不行。"""
    login(client, "burst@example.com")
    clients = [new_client(app) for _ in range(8)]
    caps = [captcha(c) for c in clients]
    with ThreadPoolExecutor(8) as ex:
        codes = list(ex.map(lambda cc: cc[0].post("/api/v1/auth/login", json={"email": "burst@example.com", "password": "Wrong-pass1", **cc[1]}).json()["code"], zip(clients, caps)))
    assert codes.count("auth.bad_credentials") == 4 and codes.count("auth.login_locked") == 4, codes
    with session_scope() as db:
        denied = db.scalar(select(func.count()).select_from(AuditLog).where(AuditLog.action == "auth.login_password", AuditLog.result == "denied"))
    assert denied == 5  # 只核对了 5 次密码
    assert _login(new_client(app), "burst@example.com").json()["code"] == "auth.login_locked"


def test_unknown_email_also_locks(client):
    for _ in range(5):
        r = _login(client, "ghost@example.com", password="Wrong-pass1")
    assert r.json()["code"] == "auth.login_locked"


def test_success_resets_failures(client, app):
    login(client, "reset@example.com")
    c = new_client(app)
    for _ in range(4):
        _login(c, "reset@example.com", password="Wrong-pass1")
    assert _login(c, "reset@example.com").status_code == 200
    with session_scope() as db:
        assert db.scalars(select(LoginFailure).where(LoginFailure.email == "reset@example.com")).first() is None  # 按“邮箱 + 来源”记（C2），这个来源的已清掉
    assert _login(new_client(app), "reset@example.com", password="Wrong-pass1").json()["code"] == "auth.bad_credentials"


def test_wrong_captcha_does_not_count_as_failure(client, app):
    login(client, "cap@example.com")
    c = new_client(app)
    for _ in range(6):
        cap = captcha(c)
        assert _login(c, "cap@example.com", password="Wrong-pass1", captcha_id=cap["captcha_id"], captcha_answer="ZZZZ").json()["code"] == "auth.captcha_invalid"
    with session_scope() as db:
        assert db.scalars(select(LoginFailure).where(LoginFailure.email == "cap@example.com")).first() is None
    assert _login(c, "cap@example.com").status_code == 200


def test_account_without_password_cannot_log_in(client):
    with session_scope() as db:
        db.add(User(id="usr_old", email="old@example.com", preferences={}))
        db.flush()
        db.add(AuthIdentity(id="idn_old", user_id="usr_old", provider="email", provider_subject="old@example.com", email="old@example.com"))
    assert _login(client, "old@example.com").json()["code"] == "auth.bad_credentials"


def test_failures_per_source_limited(client, app):
    for i in range(30):
        _login(client, f"s{i}@example.com", password="Wrong-pass1")
    r = _login(client, "s99@example.com", password="Wrong-pass1")
    assert r.status_code == 429 and r.json()["code"] == "auth.rate_limited"


def test_password_never_in_logs(client, caplog):
    with caplog.at_level(logging.DEBUG):
        login(client, "log@example.com")
        _login(new_client(client.app), "log@example.com", password="Secret-xyz9")
    assert TEST_PASSWORD not in caplog.text and "Secret-xyz9" not in caplog.text


def test_old_code_login_removed(client):
    assert client.post("/api/v1/auth/email/code", json={"email": "a@example.com"}).status_code in (404, 405)
    assert client.post("/api/v1/auth/email/verify", json={"email": "a@example.com", "code": "123456"}).status_code in (404, 405)


def test_mail_available_rules():
    """服务器配置文件这一层的“能不能发信”（F18.6 起在 mailer.env_config，后台没设置时用它；规则不变）。"""
    from vco.app.mailer import env_config

    assert env_config(Settings(email_mode="dev_outbox")).available is True
    assert env_config(Settings(email_mode="off")).available is False
    assert env_config(Settings(email_mode="smtp", smtp_host="h", smtp_from="f@example.com")).available is True
    assert env_config(Settings(email_mode="smtp", smtp_host="", smtp_from="f@example.com")).available is False
    assert env_config(Settings(email_mode="smtp", smtp_host="h", smtp_from="")).available is False


def test_production_allows_mail_off_but_not_dev_outbox():
    from vco.app.mailer import env_config

    assert env_config(Settings(env="production", web_origin="https://vco.example.com", admin_origin="https://admin.vco.example.com", email_mode="off", admin_initial_password="Initial-pass-1")).available is False
    with pytest.raises(ValueError, match="dev_outbox"):
        Settings(env="production", web_origin="https://vco.example.com", admin_origin="https://admin.vco.example.com", email_mode="dev_outbox", admin_initial_password="Initial-pass-1")


# ---------------- 网站会话（沿用，原 test_auth_email.py） ----------------


def test_foreign_origin_rejected(client):
    r = client.post("/api/v1/auth/login", json={"email": "f@example.com", "password": "x", **captcha(client)}, headers={"origin": "https://evil.example"})
    assert r.status_code == 403 and r.json()["code"] == "request.csrf_failed"


def test_csrf_required_for_web_writes(client):
    login(client)
    del client.headers["x-vco-csrf"]
    r = client.patch("/api/v1/me/preferences", json={"default_bilingual": True})
    assert r.status_code == 403 and r.json()["code"] == "request.csrf_failed"
    r = client.patch("/api/v1/me/preferences", json={"default_bilingual": True}, headers={"x-vco-csrf": "wrong"})
    assert r.status_code == 403


def test_logout_revokes_session(client):
    login(client)
    token = client.cookies.get("vco_session")
    assert client.post("/api/v1/auth/logout").status_code == 200
    client.cookies.set("vco_session", token, path="/api")
    r = client.get("/api/v1/me")
    assert r.status_code == 401 and r.json()["code"] == "auth.session_expired"


def test_expired_session(client):
    login(client)
    with session_scope() as db:
        db.execute(update(AuthSession).values(expires_at=AuthSession.created_at))
    assert client.get("/api/v1/me").json()["code"] == "auth.session_expired"


def test_unauthenticated(client):
    r = client.get("/api/v1/me")
    assert r.status_code == 401 and r.json()["code"] == "auth.required" and r.json()["request_id"]


def test_cookie_flags(client):
    r = register(client, "g@example.com")
    cookies = r.headers.get_list("set-cookie")
    sess = next(c for c in cookies if c.startswith("vco_session="))
    assert "HttpOnly" in sess and "SameSite=lax" in sess and "Path=/api" in sess
    csrf = next(c for c in cookies if c.startswith("vco_csrf="))
    assert "HttpOnly" not in csrf


def test_dev_outbox_shows_only_latest(client, app):
    register(client, "h@example.com")
    with session_scope() as db:
        db.add(DevOutbox(to_email="h@example.com", subject="2", body="second"))
    items = client.get("/api/v1/dev/outbox", params={"email": "h@example.com"}).json()["items"]
    assert len(items) == 1 and items[0]["body"] == "second"


def test_rules_endpoint_matches_settings(client):
    import re

    r = client.get("/api/v1/auth/rules").json()
    assert r == {"email_max_len": 100, "password_min_len": 6, "password_max_len": 20, "password_pattern": r["password_pattern"], "mail_available": True, "reset_link_minutes": 15, "reset_resend_wait_s": 60}
    assert re.match(r["password_pattern"], "Ab1!~") and not re.match(r["password_pattern"], "a b") and not re.match(r["password_pattern"], "密码")
