"""F18.2 后台 · 用户管理（PLAN-010-v1-F18.2）：列表与详情的数字、停用 / 启用、重置密码；权限；同时操作。
用户一侧（登录、插件、找回密码、请先修改密码）见 tests/test_user_disable.py。"""

from __future__ import annotations

import logging
from concurrent.futures import ThreadPoolExecutor
from datetime import date, timedelta

import pytest
from sqlalchemy import func, select, update

from tests.admin_helpers import admin_client, make_admin, role_id, super_admin
from tests.concurrency import wait_waiters
from tests.conftest import TEST_PASSWORD, login, new_client, register
from tests.test_jobs import _create, _profiles, _video
from vco.app import auth
from vco.app.common import utcnow
from vco.app.deletion import PLATFORM_USER_ID, ensure_platform
from vco.db import session_scope
from vco.models import AdminAuditLog, AuthSession, DailyUsage, ExtensionInstall, Job, SubtitleVersion, UsageRecord, User

U = "/api/v1/admin/users"


@pytest.fixture
def adm(app):
    with admin_client(app) as c:  # 启动时建默认管理员
        super_admin(c)
        yield c


def _uid(email: str) -> str:
    with session_scope() as db:
        return db.scalars(select(User.id).where(func.lower(User.email) == email.lower())).one()


def _user(app, email: str) -> str:
    c = new_client(app)
    assert register(c, email).status_code == 200
    return _uid(email)


def _bare_user(email: str, minutes: int) -> str:
    uid = f"usr_bare{minutes:02d}"
    with session_scope() as db:
        db.add(User(id=uid, email=email, preferences={}, created_at=utcnow() - timedelta(hours=1) + timedelta(minutes=minutes)))
    return uid


# ---------------- 权限 ----------------


def test_without_users_menu_every_user_api_is_denied_and_logged(app, adm):
    uid = _user(app, "p@example.com")
    other = make_admin(adm, "audit-only", [role_id(adm, "只看记录", ["audit"])], app=app)
    for method, path in [("get", U), ("get", f"{U}/{uid}"), ("post", f"{U}/{uid}/disable"), ("post", f"{U}/{uid}/enable"), ("post", f"{U}/{uid}/reset-password")]:
        r = getattr(other, method)(path)
        assert r.status_code == 403 and r.json()["code"] == "admin.forbidden" and r.json()["details"]["menu"] == "users", path
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(AdminAuditLog).where(AdminAuditLog.account == "audit-only", AdminAuditLog.result == "denied")) == 5
        assert db.get(User, uid).disabled_at is None


def test_users_menu_alone_is_enough(app, adm):
    _user(app, "p@example.com")
    o = make_admin(adm, "ops", [role_id(adm, "运营", ["users"])], app=app)
    assert o.get(U).json()["total"] == 1


def test_user_site_cookie_cannot_call_admin_user_api(app, adm):
    uid = _user(app, "p@example.com")
    web = new_client(app)
    login(web, "victim@example.com")
    web.cookies.update(adm.cookies)  # 开发时同在 127.0.0.1：浏览器会把后台 Cookie 一起带上
    r = web.post(f"{U}/{uid}/disable", headers={"origin": "http://127.0.0.1:8710", "x-vco-csrf": adm.headers["x-vco-csrf"]})
    assert r.json()["code"] == "request.csrf_failed"
    with session_scope() as db:
        assert db.get(User, uid).disabled_at is None


# ---------------- 列表与详情 ----------------


def test_list_search_filter_paging_and_order(app, adm):
    ids = [_bare_user(f"user{i}@Example.com", i) for i in range(17)]  # 直接建（注册接口每个来源每小时有次数限制）
    _bare_user("a_b%c@example.com", 20)
    with session_scope() as db:
        ensure_platform(db)
    r = adm.get(U).json()
    assert r["total"] == 18 and len(r["items"]) == 15 and r["page_size"] == 15  # 平台公共字幕账户不算用户
    assert PLATFORM_USER_ID not in [i["id"] for i in r["items"]]
    assert r["items"][0]["email"] == "a_b%c@example.com"  # 注册时间从新到旧
    assert len(adm.get(U, params={"page": 2}).json()["items"]) == 3
    assert adm.get(U, params={"q": "USER1"}).json()["total"] == 8  # 不分大小写、包含即可：user1、user10–16
    assert [i["email"] for i in adm.get(U, params={"q": "_b%"}).json()["items"]] == ["a_b%c@example.com"]  # % 与 _ 按普通字符
    assert adm.get(U, params={"q": "nobody"}).json()["items"] == []
    with session_scope() as db:
        db.execute(update(User).where(User.id == ids[0]).values(disabled_at=utcnow()))
        db.execute(update(User).where(User.id == ids[1]).values(must_change_password=True))
        db.execute(update(User).where(User.id == ids[2]).values(must_change_password=True, disabled_at=utcnow()))  # 停用优先显示
    st = lambda s: sorted(i["email"] for i in adm.get(U, params={"status": s}).json()["items"])  # noqa: E731
    assert st("disabled") == ["user0@Example.com", "user2@Example.com"]
    assert st("mustChange") == ["user1@Example.com"]
    assert adm.get(U, params={"status": "active", "page_size": 100}).json()["total"] == 15
    assert adm.get(U, params={"status": "bogus"}).status_code == 422


def _usage(owner, operation="translate", model="gpt-4o-mini", host="api.openai.com", protocol="openai_compatible", outcome="ok", tin=1_000_000, tout=1_000_000, audio_ms=None, at=None):
    return UsageRecord(owner_id=owner, protocol=protocol, operation=operation, model=model, endpoint_host=host, tokens_in=tin, tokens_out=tout, audio_ms=audio_ms, outcome=outcome, **({"created_at": at} if at else {}))


def test_numbers_match_database(app, adm):
    web = new_client(app)
    me = login(web, "n@example.com")
    uid = me["id"]
    vid = _video(web)
    now = utcnow()
    last_month = now - timedelta(days=40)  # 一定在统计时区的上个月以前
    with session_scope() as db:
        for i, shared in enumerate([True, False, False]):
            db.add(SubtitleVersion(id=f"ver_n{i}", owner_id=uid, video_id=vid, source_language="en", target_language="zh-Hans", domain_id="general", domain_hash="h", sharing_enabled=shared))
        db.add_all(
            [
                _usage(uid),  # 0.15 + 0.6
                _usage(uid, outcome="unknown", tin=2_000_000, tout=0),  # 0.30：可能收费，不算进估算费用（A3b 改写）
                _usage(uid, outcome="error"),  # 明确失败：不算，记未收费次数
                _usage(uid, operation="capability_test"),  # 测试连接：不算
                _usage(uid, at=last_month),  # 上个月：不算
                _usage(uid, model="mystery-model"),  # 没有参考价格：算次数、标出来
                _usage(uid, operation="asr", protocol="whisperx", model="large-v3", host="10.0.0.2", tin=None, tout=None, audio_ms=60000),  # 自建：0
                DailyUsage(user_id=uid, day=date(2026, 10, 22), generations=0, loads_own=1),
                DailyUsage(user_id=uid, day=date(2026, 10, 24), generations=0),  # 当天没用：不算
                ExtensionInstall(install_id="i-1", kind="install", browser_language="fr-FR", user_id=uid, linked_at=now),
            ]
        )
        db.execute(update(User).where(User.id == uid).values(signup_country="JP", first_generation_at=now, acquisition={"ref": "x.com"}))
    _profiles(web)
    row = adm.get(U).json()["items"][0]
    assert row["subtitles"] == 3 and row["shared"] == 1
    assert row["month_calls"] == 3 and row["month_usd"] == pytest.approx(0.75) and row["month_has_unpriced"] is True
    assert row["month_maybe"]["calls"] == 1 and row["month_maybe"]["usd"] == pytest.approx(0.30) and row["month_free"] == 1
    assert row["last_used_day"] == "2026-10-22"
    assert adm.get(U).json()["last_used_since"] == "2026-10-22"
    d = adm.get(f"{U}/{uid}").json()
    assert d["usd_to_cny"] > 0
    u = d["user"]
    assert u["web_sessions"] == 1 and u["extension_sessions"] == 0
    assert [m["purpose"] for m in u["models"]] == ["translation", "asr"] and u["models"][0]["model"] == "m-translation"
    assert u["country"] == "JP" and u["browser_language"] == "fr-FR" and u["ui_language"] == "zh" and u["terms_version"]
    assert u["acquisition"] == {"ref": "x.com"} and u["first_generation_at"]
    assert "password" not in str(d).lower() and "api_key" not in str(d) and "sk-test" not in str(d)


def test_never_used_and_no_usage(app, adm):
    _user(app, "fresh@example.com")
    page = adm.get(U).json()
    row = page["items"][0]
    assert page["last_used_since"] is None and row["last_used_day"] is None and row["month_calls"] == 0 and row["month_usd"] is None and row["subtitles"] == 0


def test_unknown_user_is_not_found(adm):
    for r in (adm.get(f"{U}/usr_nope"), adm.post(f"{U}/usr_nope/disable"), adm.post(f"{U}/{PLATFORM_USER_ID}/reset-password")):
        assert r.json()["code"] == "not_found"


# ---------------- 停用 / 启用 / 重置 ----------------


def test_disable_signs_out_and_stops_generation_keeps_sharing(app, adm):
    web = new_client(app)
    me = login(web, "d@example.com")
    p = _profiles(web)
    job_id = _create(web, _video(web), profiles=p).json()["job"]["id"]
    with session_scope() as db:
        db.execute(update(Job).where(Job.id == job_id).values(config_snapshot=Job.config_snapshot.op("||")({"source_path": "audio"})))
        db.add(SubtitleVersion(id="ver_d", owner_id=me["id"], video_id=db.get(Job, job_id).video_id, source_language="en", target_language="zh-Hans", domain_id="general", domain_hash="h", sharing_enabled=True))
    r = adm.post(f"{U}/{me['id']}/disable")
    assert r.status_code == 200 and r.json()["user"]["status"] == "disabled" and r.json()["user"]["web_sessions"] == 0
    assert web.get("/api/v1/me").json()["code"] == "auth.session_expired"
    with session_scope() as db:
        job = db.get(Job, job_id)
        assert job.status == "cancelled" and job.capture["drain"] is True and job.capture["reason"] == "disabled"  # Q1
        assert db.get(SubtitleVersion, "ver_d").sharing_enabled is True  # 共享照常（PLAN-010-v1 Q6）
        log = db.scalars(select(AdminAuditLog).where(AdminAuditLog.action == "user_disable")).one()
        assert (log.target_type, log.target_id, log.target_label, log.result) == ("user", me["id"], "d@example.com", "ok")


def test_disable_twice_and_enable_keeps_password(app, adm):
    uid = _user(app, "e@example.com")
    assert adm.post(f"{U}/{uid}/disable").json()["user"]["status"] == "disabled"
    assert adm.post(f"{U}/{uid}/disable").json()["user"]["status"] == "disabled"  # 按目标状态，不报错
    assert adm.post(f"{U}/{uid}/enable").json()["user"]["status"] == "active"
    login(new_client(app), "e@example.com")  # 原密码能登录
    with session_scope() as db:
        assert [a for (a,) in db.execute(select(AdminAuditLog.action).where(AdminAuditLog.target_id == uid).order_by(AdminAuditLog.id))] == ["user_disable", "user_disable", "user_enable"]


def test_reset_password_once_only_and_never_logged(app, adm, caplog):
    uid = _user(app, "r@example.com")
    caplog.set_level(logging.DEBUG)
    r = adm.post(f"{U}/{uid}/reset-password").json()
    pw = r["password"]
    assert r["user"]["status"] == "mustChange"
    from vco.app.auth import check_new_password
    from vco.config import get_settings

    check_new_password(get_settings(), pw)  # 符合用户密码规则
    assert len(pw) == get_settings().user_generated_password_len
    assert pw not in caplog.text
    assert pw not in adm.get(f"{U}/{uid}").text and pw not in adm.get("/api/v1/admin/audit").text
    with session_scope() as db:
        assert all(pw not in (x or "") for row in db.execute(select(AdminAuditLog.target_label, AdminAuditLog.target_id)).all() for x in row)
    # 两次重置：后一次的密码有效
    pw2 = adm.post(f"{U}/{uid}/reset-password").json()["password"]
    assert pw2 != pw
    c = new_client(app)
    from tests.conftest import captcha

    assert c.post("/api/v1/auth/login", json={"email": "r@example.com", "password": pw, **captcha(c)}).json()["code"] == "auth.bad_credentials"
    assert c.post("/api/v1/auth/login", json={"email": "r@example.com", "password": pw2, **captcha(c)}).status_code == 200


def test_reset_while_disabled_still_requires_change_after_enable(app, adm):
    uid = _user(app, "q2@example.com")
    adm.post(f"{U}/{uid}/disable")
    adm.post(f"{U}/{uid}/reset-password")
    assert adm.get(f"{U}/{uid}").json()["user"]["status"] == "disabled"
    assert adm.post(f"{U}/{uid}/enable").json()["user"]["status"] == "mustChange"  # Q2


def test_two_admins_at_once(app, adm):
    uid = _user(app, "both@example.com")
    other = make_admin(adm, "ops2", [role_id(adm, "运营2", ["users"])], app=app)
    # 停用、重置、启用都先排这个账户的登录锁：先占住它、确认两个请求都在排队再放开，两边真的同时（B3，R-P2-29）
    with ThreadPoolExecutor(2) as ex:
        with session_scope() as x:
            auth.lock_account_sign_in(x, uid)
            a, b = ex.submit(adm.post, f"{U}/{uid}/disable"), ex.submit(other.post, f"{U}/{uid}/reset-password")
            wait_waiters(2, None)
        assert a.result(15).status_code == 200 and b.result(15).status_code == 200
    with session_scope() as db:
        u = db.get(User, uid)
        assert u.disabled_at is not None and u.must_change_password is True
        assert db.scalar(select(func.count()).select_from(AuthSession).where(AuthSession.user_id == uid, AuthSession.revoked_at.is_(None))) == 0
    with ThreadPoolExecutor(2) as ex:
        with session_scope() as x:
            auth.lock_account_sign_in(x, uid)
            fs = [ex.submit(c.post, f"{U}/{uid}/enable") for c in (adm, other)]
            wait_waiters(2, None)
        assert [f.result(15).status_code for f in fs] == [200, 200]


@pytest.mark.parametrize("action", ["disable", "reset-password"])
def test_login_at_the_same_time_as_disable_leaves_no_live_session(app, adm, monkeypatch, action):
    """密码登录正在核对密码时后台停用 / 重置：登录要么先完成（随后被作废），要么等后台做完后被拒；都不留下能用的登录。"""
    import threading
    import time

    from tests.conftest import captcha
    from vco import security

    uid = _user(app, "race@example.com")
    cap = captcha(new_client(app))
    started, original = threading.Event(), security.verify_password

    def slow(pw, h):
        started.set()
        time.sleep(1.0)
        return original(pw, h)

    monkeypatch.setattr(security, "verify_password", slow)

    def do_login():
        return new_client(app).post("/api/v1/auth/login", json={"email": "race@example.com", "password": TEST_PASSWORD, **cap})

    def do_disable():
        started.wait(5)
        return adm.post(f"{U}/{uid}/{action}")

    with ThreadPoolExecutor(2) as ex:
        lf, df = ex.submit(do_login), ex.submit(do_disable)
        assert df.result().status_code == 200
        assert lf.result().status_code in (200, 400, 403)
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(AuthSession).where(AuthSession.user_id == uid, AuthSession.revoked_at.is_(None))) == 0


def test_migration_down_and_up():
    """迁移 d5f7a9c1e3b4 可降可升（在临时数据库上，不动测试库）。"""
    import os
    import subprocess
    import sys

    from tests.conftest import ROOT

    db = "vco_test_mig_f182"
    url = f"postgresql+psycopg://vco:vco-dev-only@127.0.0.1:5432/{db}"
    subprocess.run(["dropdb", "--if-exists", db], check=True)
    subprocess.run(["createdb", "-O", "vco", db], check=True)
    env = {**os.environ, "VCO_DATABASE_URL": url}
    cq = ("select count(*) from information_schema.columns where table_schema = 'public' and ((table_name = 'users' and column_name in ('disabled_at','must_change_password'))"
          " or (table_name = 'sessions' and column_name = 'password_change_only'))")
    cols = lambda: int(subprocess.run(["psql", "-d", db, "-Atc", cq], check=True, capture_output=True, text=True).stdout.strip())  # noqa: E731
    alembic = lambda *a: subprocess.run([sys.executable, "-m", "alembic", *a], cwd=ROOT, env=env, check=True, capture_output=True)  # noqa: E731
    try:
        alembic("upgrade", "head")
        assert cols() == 3
        alembic("downgrade", "c3e5a7b9d1f2")
        assert cols() == 0
        alembic("upgrade", "head")
        assert cols() == 3
    finally:
        subprocess.run(["dropdb", "--if-exists", db], check=True)


def test_month_starts_in_statistics_timezone():
    """T1（2026-10-22 用户定）：“本月”按统计时区（北京时间）当月 1 日 0 点起，不按 UTC。"""
    from datetime import datetime, timezone

    from vco.app.admin_users import month_start
    from vco.config import Settings

    s = Settings(stats_timezone="Asia/Shanghai")
    # UTC 10 月 31 日 17:30 = 北京 11 月 1 日 01:30 → 本月从北京 11 月 1 日 0 点（UTC 10 月 31 日 16:00）起
    assert month_start(s, datetime(2026, 10, 31, 17, 30, tzinfo=timezone.utc)) == datetime(2026, 10, 31, 16, 0, tzinfo=timezone.utc)
    # UTC 10 月 31 日 15:00 = 北京 10 月 31 日 23:00 → 仍是 10 月
    assert month_start(s, datetime(2026, 10, 31, 15, 0, tzinfo=timezone.utc)) == datetime(2026, 9, 30, 16, 0, tzinfo=timezone.utc)


def test_month_boundary_and_timezone_in_answer(app, adm, monkeypatch):
    from datetime import datetime, timezone

    from vco.app import admin_users

    uid = _bare_user("tz@example.com", 1)
    now = datetime(2026, 11, 1, 2, 0, tzinfo=timezone.utc)  # 北京 11 月 1 日 10:00
    monkeypatch.setattr(admin_users, "utcnow", lambda: now)
    with session_scope() as db:
        db.add_all([
            _usage(uid, at=datetime(2026, 10, 31, 16, 30, tzinfo=timezone.utc)),  # 北京 11 月 1 日 00:30：本月
            _usage(uid, at=datetime(2026, 10, 31, 15, 30, tzinfo=timezone.utc)),  # 北京 10 月 31 日 23:30：上个月
        ])
    r = adm.get(U).json()
    assert r["stats_timezone"] == "Asia/Shanghai"
    assert r["items"][0]["month_calls"] == 1
    assert adm.get(f"{U}/{uid}").json()["stats_timezone"] == "Asia/Shanghai"


def test_self_hosted_only_costs_zero_not_unknown(app, adm):
    uid = _bare_user("self@example.com", 2)
    with session_scope() as db:
        db.add(_usage(uid, operation="asr", protocol="whisperx", model="large-v3", host="10.0.0.2", tin=None, tout=None, audio_ms=60000))
    row = adm.get(U).json()["items"][0]
    assert row["month_calls"] == 1 and row["month_usd"] == 0.0 and row["month_has_unpriced"] is False


def test_change_password_waiting_while_admin_resets_again_is_refused(app, adm, monkeypatch):
    """独立审查低-2：用户提交新密码时管理员正好又重置一次：等锁后发现这份登录已作废，不改密码；管理员新给的密码有效。"""
    import threading
    import time

    from tests.conftest import captcha
    from vco.domain import admin as rules

    uid = _user(app, "again@example.com")
    pw1 = adm.post(f"{U}/{uid}/reset-password").json()["password"]
    c = new_client(app)
    assert c.post("/api/v1/auth/login", json={"email": "again@example.com", "password": pw1, **captcha(c)}).status_code == 200
    c.headers["x-vco-csrf"] = c.cookies.get("vco_csrf")
    locked, original = threading.Event(), rules.generate_password
    out: dict = {}

    def slow(n):  # 后台已锁住账户、正在生成新密码时停一下
        locked.set()
        time.sleep(1.0)
        out["pw2"] = original(n)
        return out["pw2"]

    monkeypatch.setattr(rules, "generate_password", slow)
    with ThreadPoolExecutor(2) as ex:
        rf = ex.submit(adm.post, f"{U}/{uid}/reset-password")

        def change():
            locked.wait(5)
            time.sleep(0.2)
            return c.post("/api/v1/me/password", json={"password": "Mine-pass7"})

        cf = ex.submit(change)
        assert rf.result().status_code == 200
        assert cf.result().json()["code"] == "auth.session_expired"
    with session_scope() as db:
        assert db.get(User, uid).must_change_password is True
    d = new_client(app)
    assert d.post("/api/v1/auth/login", json={"email": "again@example.com", "password": out["pw2"], **captcha(d)}).status_code == 200
