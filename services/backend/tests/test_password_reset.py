"""F04.10 找回密码（PLAN-009-v1-F04.10 第四节）：申请（不泄露邮箱是否注册）、15 分钟一次性链接、设置新密码后退出所有登录。
发信用测试环境的本机收件箱（模拟发信）。"""

import logging
import re
import statistics
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta

import pytest
from sqlalchemy import func, select, update

from tests.concurrency import run_queued
from tests.conftest import TEST_PASSWORD, captcha, login, new_client, register
from tests.test_auth_google_extension import ext_login
from vco.config import Settings
from vco.db import session_scope
from vco.models import AuditLog, AuthSession, Captcha, DevOutbox, ExtensionAuthCode, LoginFailure, PasswordReset, User

NEW_PASSWORD = "New-pass2"


def _request(client, email, **over):
    return client.post("/api/v1/auth/password-reset", json={"email": email, "ui_language": "zh", **captcha(client), **over})


def _mails(client, email):
    with session_scope() as db:
        return db.scalars(select(DevOutbox).where(DevOutbox.to_email == email.lower()).order_by(DevOutbox.id)).all()


def _token(client, email) -> str:
    """最近一封找回邮件里的令牌。"""
    body = _mails(client, email)[-1].body
    return re.search(r"/reset-password\?token=([A-Za-z0-9_-]+)", body).group(1)


def _resets(user_id=None):
    with session_scope() as db:
        q = select(PasswordReset).order_by(PasswordReset.created_at)
        return db.scalars(q.where(PasswordReset.user_id == user_id) if user_id else q).all()


def _check(client, token):
    return client.post("/api/v1/auth/password-reset/check", json={"token": token})


def _confirm(client, token, password=NEW_PASSWORD):
    return client.post("/api/v1/auth/password-reset/confirm", json={"token": token, "password": password})


def _login(client, email, password):
    return client.post("/api/v1/auth/login", json={"email": email, "password": password, **captcha(client)})


def _age_resets(user_id, seconds):
    """把这个账户已有的链接往前挪，模拟时间过去（不用真的等）。"""
    with session_scope() as db:
        db.execute(update(PasswordReset).where(PasswordReset.user_id == user_id).values(created_at=PasswordReset.created_at - timedelta(seconds=seconds)))


@pytest.fixture
def user(app):
    c = new_client(app)
    return register(c, "Reset.Me@example.com", lang="ja").json()["user"]


def _settings(app, **over):
    from vco.api import deps

    s = Settings(**over)
    app.dependency_overrides[deps.settings_dep] = lambda: s
    return s


# ---------------- 能不能发信 ----------------


def test_rules_report_mail_and_link_minutes(client):
    r = client.get("/api/v1/auth/rules").json()
    assert r["mail_available"] is True and r["reset_link_minutes"] == 15 and r["reset_resend_wait_s"] == 60


@pytest.mark.parametrize("over", [{"email_mode": "off"}, {"email_mode": "smtp", "smtp_host": ""}, {"email_mode": "smtp", "smtp_host": "smtp.example.com", "smtp_from": ""}])
def test_no_mail_means_reset_unavailable(app, user, over):
    _settings(app, **over)
    c = new_client(app)
    assert c.get("/api/v1/auth/rules").json()["mail_available"] is False
    r = _request(c, "reset.me@example.com")
    app.dependency_overrides.clear()
    assert r.status_code == 503 and r.json()["code"] == "auth.reset_unavailable"
    assert _resets() == [] and len(_mails(c, "reset.me@example.com")) == 1  # 只有注册通知信


# ---------------- 申请：不论邮箱是否注册都一样 ----------------


def test_registered_and_unregistered_get_identical_answer(app, user):
    a, b = _request(new_client(app), "reset.me@example.com"), _request(new_client(app), "nobody@example.com")
    assert a.status_code == b.status_code == 200
    assert a.json() == b.json() == {"sent": True}
    assert set(a.headers) - {"x-request-id"} == set(b.headers) - {"x-request-id"}
    assert len(_resets(user["id"])) == 1 and len(_resets()) == 1  # 只为注册过的建链接
    assert len(_mails(app, "reset.me@example.com")) == 2  # 注册通知信 + 找回邮件
    assert _mails(app, "nobody@example.com") == []


def test_answer_time_does_not_depend_on_registration(app, user):
    def timed(email):
        t = time.perf_counter()
        assert _request(new_client(app), email).status_code == 200
        return time.perf_counter() - t

    reg, unreg = [], []
    for i in range(3):
        _age_resets(user["id"], 3600)  # 每次都能真的发信
        reg.append(timed("reset.me@example.com"))
        unreg.append(timed(f"nobody{i}@example.com"))
    assert abs(statistics.median(reg) - statistics.median(unreg)) < 0.25, (reg, unreg)


def test_email_is_case_insensitive_and_mail_follows_account_language(app, user):
    assert _request(new_client(app), "RESET.me@EXAMPLE.com", ui_language="en").status_code == 200
    mail = _mails(app, "reset.me@example.com")[-1]
    assert mail.subject == "VCO パスワードの再設定"  # 按账户的界面语言（日语），不按申请页面的语言
    assert "Reset.Me@example.com" in mail.body and "15 分間有効" in mail.body
    assert re.search(r"http://127\.0\.0\.1:8710/reset-password\?token=[A-Za-z0-9_-]{43}\n", mail.body)


def test_token_is_random_32_bytes_stored_only_as_keyed_digest_and_lasts_15_minutes(app, user):
    _request(new_client(app), "reset.me@example.com")
    token = _token(app, "reset.me@example.com")
    assert len(token) == 43  # 32 字节
    (row,) = _resets(user["id"])
    assert token not in row.token_hash and len(row.token_hash) == 64
    assert row.token_hash != __import__("hashlib").sha256(token.encode()).hexdigest()  # 带密钥的摘要，不是普通摘要
    assert row.expires_at - row.created_at == timedelta(minutes=15)
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(AuditLog).where(AuditLog.action == "auth.password_reset_request", AuditLog.result == "ok")) == 1


@pytest.mark.parametrize("over,code", [({"email": "not-an-email"}, "request.invalid"), ({"email": "x" * 89 + "@example.com"}, "request.invalid"), ({"captcha_answer": "ZZZZ"}, "auth.captcha_invalid")])
def test_bad_email_or_captcha_errors_do_not_depend_on_registration(app, user, over, code):
    for email in ("reset.me@example.com", "nobody@example.com"):
        r = _request(new_client(app), email, **over) if "email" not in over else _request(new_client(app), **over)
        assert r.json()["code"] == code, (email, r.text)
    assert _resets() == []


def test_expired_captcha(app, user):
    c = new_client(app)
    cap = captcha(c)
    with session_scope() as db:
        db.execute(update(Captcha).where(Captcha.id == cap["captcha_id"]).values(expires_at=func.now() - timedelta(seconds=1)))
    r = c.post("/api/v1/auth/password-reset", json={"email": "reset.me@example.com", **cap})
    assert r.json()["code"] == "auth.captcha_expired" and _resets() == []


# ---------------- 次数 ----------------


def test_same_email_once_per_minute_and_three_per_hour(app, user):
    c = new_client(app)
    assert _request(c, "reset.me@example.com").json() == {"sent": True}
    assert _request(c, "reset.me@example.com").json() == {"sent": True}  # 60 秒内再申请：照样说已发送
    assert len(_resets(user["id"])) == 1
    for _ in range(2):
        _age_resets(user["id"], 61)
        assert _request(c, "reset.me@example.com").json() == {"sent": True}
    assert len(_resets(user["id"])) == 3
    _age_resets(user["id"], 61)
    assert _request(c, "reset.me@example.com").json() == {"sent": True}  # 一小时内第 4 次：不发
    assert len(_resets(user["id"])) == 3 and len(_mails(app, "reset.me@example.com")) == 1 + 3
    _age_resets(user["id"], 3600)
    _request(c, "reset.me@example.com")
    assert len(_resets(user["id"])) == 4  # 一小时之后又可以


def test_same_source_limited_per_hour(app, user):
    _settings(app, reset_per_ip_hour=2)
    c = new_client(app)
    for i in range(2):
        assert _request(c, f"x{i}@example.com").json() == {"sent": True}
    r = _request(c, "reset.me@example.com")  # 第 3 次：已注册的邮箱也不发
    app.dependency_overrides.clear()
    assert r.status_code == 200 and r.json() == {"sent": True}
    assert _resets() == []


def test_concurrent_requests_for_same_account_send_one(app, user):
    caps = [captcha(new_client(app)) for _ in range(4)]
    # 先锁住账户行、确认 4 个请求都在排队再放开：真的同时（B3，R-P2-29）
    calls = [lambda cap=cap: new_client(app).post("/api/v1/auth/password-reset", json={"email": "reset.me@example.com", **cap}).status_code for cap in caps]
    codes = run_queued(select(User).where(User.id == user["id"]), "users", calls)
    assert codes == [200] * 4
    assert len(_resets(user["id"])) == 1


# ---------------- 发信失败 ----------------


def test_mail_failure_still_says_sent_and_revokes_link(app, user, monkeypatch, caplog):
    from vco.app import mailer
    from vco.errors import AppError

    def boom(*a, **k):
        raise AppError("service.unavailable", "发信失败")

    monkeypatch.setattr(mailer, "send", boom)
    with caplog.at_level(logging.WARNING, logger="vco.auth"):
        r = _request(new_client(app), "reset.me@example.com")
    assert r.status_code == 200 and r.json() == {"sent": True}
    (row,) = _resets(user["id"])
    assert row.revoked_at is not None
    assert any("找回密码邮件发送失败" in m for m in caplog.messages)


# ---------------- 打开链接 ----------------


def test_check_valid_link_shows_email_without_consuming(app, user):
    c = new_client(app)
    _request(c, "reset.me@example.com")
    token = _token(app, "reset.me@example.com")
    for _ in range(2):
        r = _check(c, token)
        assert r.status_code == 200 and r.json() == {"email": "Reset.Me@example.com"}
    assert _resets(user["id"])[0].used_at is None


def _invalid(c, token):
    for r in (_check(c, token), _confirm(c, token)):
        assert r.status_code == 400 and r.json()["code"] == "auth.reset_invalid", r.text


def test_expired_used_replaced_tampered_missing_links_all_invalid(app, user):
    c = new_client(app)
    _request(c, "reset.me@example.com")
    first = _token(app, "reset.me@example.com")
    _age_resets(user["id"], 61)
    _request(c, "reset.me@example.com")
    second = _token(app, "reset.me@example.com")
    _invalid(c, first)  # 被新链接取代
    _invalid(c, second[:-1] + ("A" if second[-1] != "A" else "B"))  # 被改过
    _invalid(c, "x" * 43)  # 不存在
    for bad in ("", "x" * 200):  # 空的、太长的：格式不对（网站没有令牌时直接显示链接已失效，不会发请求）
        assert _check(c, bad).status_code == 422
    with session_scope() as db:
        db.execute(update(PasswordReset).where(PasswordReset.user_id == user["id"]).values(expires_at=func.now() - timedelta(seconds=1)))
    _invalid(c, second)  # 过期


def test_token_not_accepted_in_url(app, user):
    c = new_client(app)
    _request(c, "reset.me@example.com")
    token = _token(app, "reset.me@example.com")
    r = c.post(f"/api/v1/auth/password-reset/check?token={token}", json={})
    assert r.status_code == 422


# ---------------- 设置新密码 ----------------


@pytest.mark.parametrize("pw", ["Ab1!x", "A" * 21, "abc 123", "abc密码123"])
def test_bad_new_password_does_not_consume_link(app, user, pw):
    c = new_client(app)
    _request(c, "reset.me@example.com")
    token = _token(app, "reset.me@example.com")
    r = _confirm(c, token, pw)
    assert r.status_code == 422 and r.json()["code"] == "request.invalid"
    assert _check(c, token).status_code == 200
    assert _login(new_client(app), "reset.me@example.com", TEST_PASSWORD).status_code == 200


def test_success_changes_password_and_logs_out_everywhere(app):
    web = new_client(app)
    me = login(web, "reset.me@example.com")
    ext = ext_login(web)  # 插件登录
    other_web = new_client(app)
    login(other_web, "reset.me@example.com")  # 另一台设备的网站登录
    pending_code = web.post("/api/v1/auth/extension/code", json={"code_challenge": "c" * 43}).json()["code"]  # 还没换成插件登录的一次性码
    c = new_client(app)
    _request(c, "reset.me@example.com")
    token = _token(app, "reset.me@example.com")

    r = _confirm(web, token)
    assert r.status_code == 200 and r.json() == {"ok": True}
    assert any(h.startswith("vco_session=") and "Max-Age=0" in h for h in r.headers.get_list("set-cookie"))
    with session_scope() as db:
        sessions = db.scalars(select(AuthSession).where(AuthSession.user_id == me["id"])).all()
        assert len(sessions) == 3 and all(s.revoked_at is not None and s.revoked_reason == "password_reset" for s in sessions)
        assert db.scalars(select(ExtensionAuthCode).where(ExtensionAuthCode.user_id == me["id"])).all()[-1].consumed_at is not None
        assert db.scalar(select(func.count()).select_from(AuditLog).where(AuditLog.action == "auth.password_reset")) == 1
    assert other_web.get("/api/v1/me").json()["code"] == "auth.session_expired"
    assert new_client(app).get("/api/v1/me", headers={"authorization": f"Bearer {ext['access_token']}"}).status_code == 401
    assert new_client(app).post("/api/v1/auth/refresh", json={"refresh_token": ext["refresh_token"]}).json()["code"] == "auth.refresh_invalid"
    assert new_client(app).post("/api/v1/auth/extension/exchange", json={"code": pending_code, "code_verifier": "v" * 43}).json()["code"] == "auth.exchange_invalid"

    assert _login(new_client(app), "reset.me@example.com", TEST_PASSWORD).json()["code"] == "auth.bad_credentials"
    assert _login(new_client(app), "Reset.Me@example.com", NEW_PASSWORD).status_code == 200
    _invalid(new_client(app), token)  # 同一链接不能再用


def test_success_revokes_other_links(app, user):
    c = new_client(app)
    _request(c, "reset.me@example.com")
    token = _token(app, "reset.me@example.com")
    # 另一条还没作废的链接（例如同时申请的）：设置成功后也作废
    with session_scope() as db:
        db.add(PasswordReset(id="pwr_other", user_id=user["id"], token_hash="f" * 64, expires_at=func.now() + timedelta(minutes=10)))
    assert _confirm(c, token).status_code == 200
    assert all(r.used_at or r.revoked_at for r in _resets(user["id"]))


def test_success_clears_login_lock(app, user):
    """Q1：设置新密码成功后一并解除连续输错锁定，新密码马上能登录。"""
    c = new_client(app)
    for _ in range(5):
        _login(c, "reset.me@example.com", "Wrong-pass9")
    assert _login(c, "reset.me@example.com", TEST_PASSWORD).json()["code"] == "auth.login_locked"
    _request(c, "reset.me@example.com")
    assert _confirm(c, _token(app, "reset.me@example.com")).status_code == 200
    with session_scope() as db:
        assert db.scalars(select(LoginFailure).where(LoginFailure.email == "reset.me@example.com")).first() is None  # 各来源的都清掉（C2 起按“邮箱 + 来源”记）
    assert _login(new_client(app), "reset.me@example.com", NEW_PASSWORD).status_code == 200


def test_same_link_submitted_twice_at_once_succeeds_once(app, user):
    c = new_client(app)
    _request(c, "reset.me@example.com")
    token = _token(app, "reset.me@example.com")
    with ThreadPoolExecutor(2) as ex:
        rs = list(ex.map(lambda pw: _confirm(new_client(app), token, pw), ["First-pass1", "Second-pass2"]))
    assert sorted(r.status_code for r in rs) == [200, 400]
    won = "First-pass1" if rs[0].status_code == 200 else "Second-pass2"
    assert _login(new_client(app), "reset.me@example.com", won).status_code == 200
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(AuditLog).where(AuditLog.action == "auth.password_reset")) == 1


def test_reset_and_old_password_login_at_the_same_time_do_not_wait_on_each_other(app, user, monkeypatch):
    """独立审查中-1：输错过一次（有连续输错记录）后，用旧密码登录与设置新密码同时进行，曾被数据库判定互等、设置新密码报错。
    现在两边都完成，登录刚建的会话也被撤销。"""
    import threading

    from vco.app import auth

    c = new_client(app)
    _login(c, "reset.me@example.com", "Wrong-pass9")  # 先输错一次
    _request(c, "reset.me@example.com")
    token = _token(app, "reset.me@example.com")
    login_cap = captcha(new_client(app))
    in_reset, original = threading.Event(), auth.check_new_password

    def slow_check(settings, password):  # 设置新密码锁住账户之后停一下，让登录在这期间进行
        in_reset.set()
        time.sleep(1.5)
        original(settings, password)

    monkeypatch.setattr(auth, "check_new_password", slow_check)

    def do_login():
        in_reset.wait(5)
        return new_client(app).post("/api/v1/auth/login", json={"email": "reset.me@example.com", "password": TEST_PASSWORD, **login_cap})

    with ThreadPoolExecutor(2) as ex:
        reset_f, login_f = ex.submit(_confirm, new_client(app), token), ex.submit(do_login)
        reset_r, login_r = reset_f.result(), login_f.result()
    assert reset_r.status_code == 200, reset_r.text
    assert login_r.status_code == 200, login_r.text
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(AuthSession).where(AuthSession.user_id == user["id"], AuthSession.revoked_at.is_(None))) == 0


def test_account_deleted_after_request_link_invalid(app):
    web = new_client(app)
    login(web, "gone@example.com")
    _request(new_client(app), "gone@example.com")
    token = _token(app, "gone@example.com")
    assert web.request("DELETE", "/api/v1/me", json={"confirm": True}).status_code == 200
    assert _resets() == []  # 链接随账户删除
    _invalid(new_client(app), token)


def test_old_account_without_password_can_set_one(app, user):
    with session_scope() as db:
        db.execute(update(User).where(User.id == user["id"]).values(password_hash=None))
    c = new_client(app)
    _request(c, "reset.me@example.com")
    assert _confirm(c, _token(app, "reset.me@example.com")).status_code == 200
    assert _login(new_client(app), "reset.me@example.com", NEW_PASSWORD).status_code == 200


def test_cross_site_origin_rejected(app, user):
    c = new_client(app)
    r = c.post("/api/v1/auth/password-reset", json={"email": "reset.me@example.com", **captcha(c)}, headers={"origin": "https://evil.example"})
    assert r.json()["code"] == "request.csrf_failed" and _resets() == []


def test_maintenance_removes_links_expired_over_a_day(app, user):
    from vco.worker.main import maintenance

    with session_scope() as db:
        db.add(PasswordReset(id="pwr_old", user_id=user["id"], token_hash="a" * 64, expires_at=func.now() - timedelta(days=2)))
        db.add(PasswordReset(id="pwr_new", user_id=user["id"], token_hash="b" * 64, expires_at=func.now() - timedelta(hours=1)))
    maintenance()
    assert [r.id for r in _resets(user["id"])] == ["pwr_new"]
