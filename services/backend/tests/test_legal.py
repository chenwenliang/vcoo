"""F04.8 注册协议与隐私说明：当前版本、同意记录、补同意（PLAN-009-v1-F04.8）。"""

from sqlalchemy import delete, func, select, update

from tests.concurrency import run_queued
from tests.conftest import login, new_client
from tests.test_auth_google_extension import ext_login
from vco.db import session_scope
from vco.domain.legal import LEGAL_EFFECTIVE_DATE, LEGAL_VERSION
from vco.models import AuditLog, User


def _old_account(client) -> dict:
    """没同意过协议的老账户：F04.9 起注册时就记下同意，这里登录后把同意记录清掉，模拟注册协议上线前的账户。"""
    me = login(client)
    with session_scope() as db:
        db.execute(update(User).where(User.id == me["id"]).values(terms_version=None, terms_accepted_at=None))
        db.execute(delete(AuditLog).where(AuditLog.user_id == me["id"], AuditLog.action == "account.terms_accept"))
    return {**me, "terms": {"accepted_version": None, "current_version": LEGAL_VERSION}}


def _accepts(user_id: str) -> int:
    with session_scope() as db:
        return db.scalar(select(func.count()).select_from(AuditLog).where(AuditLog.user_id == user_id, AuditLog.action == "account.terms_accept"))


def test_legal_public_without_login(client):
    r = client.get("/api/v1/legal")
    assert r.status_code == 200 and r.json() == {"version": LEGAL_VERSION, "effective_date": LEGAL_EFFECTIVE_DATE}


def test_old_account_has_not_accepted(client):
    me = _old_account(client)
    assert me["terms"] == {"accepted_version": None, "current_version": LEGAL_VERSION}
    assert client.get("/api/v1/me").json()["terms"]["accepted_version"] is None


def test_accept_current_version_records_once(client):
    me = _old_account(client)
    r = client.post("/api/v1/me/terms", json={"version": LEGAL_VERSION})
    assert r.status_code == 200 and r.json()["terms"]["accepted_version"] == LEGAL_VERSION
    with session_scope() as db:
        u = db.get(User, me["id"])
        assert u.terms_version == LEGAL_VERSION and u.terms_accepted_at is not None
        first = u.terms_accepted_at
    # 重复同意：照常成功，时间不变、只记一次
    assert client.post("/api/v1/me/terms", json={"version": LEGAL_VERSION}).status_code == 200
    with session_scope() as db:
        assert db.get(User, me["id"]).terms_accepted_at == first
    assert _accepts(me["id"]) == 1
    assert client.get("/api/v1/me").json()["terms"]["accepted_version"] == LEGAL_VERSION


def test_outdated_version_rejected(client):
    me = _old_account(client)
    r = client.post("/api/v1/me/terms", json={"version": "0.9"})
    assert r.status_code == 409 and r.json()["code"] == "terms.version_outdated"
    assert r.json()["details"]["current_version"] == LEGAL_VERSION
    with session_scope() as db:
        assert db.get(User, me["id"]).terms_version is None
    assert _accepts(me["id"]) == 0


def test_invalid_body_rejected(client):
    login(client)
    for bad in [{}, {"version": ""}, {"version": "x" * 17}, {"version": 1}]:
        r = client.post("/api/v1/me/terms", json=bad)
        assert r.status_code == 422 and r.json()["code"] == "request.invalid", bad


def test_requires_login(client):
    r = client.post("/api/v1/me/terms", json={"version": LEGAL_VERSION})
    assert r.status_code == 401 and r.json()["code"] == "auth.required"


def test_extension_session_can_accept(client):
    me = login(client)
    t = ext_login(client)
    r = new_client(client.app).post("/api/v1/me/terms", json={"version": LEGAL_VERSION}, headers={"authorization": f"Bearer {t['access_token']}"})
    assert r.status_code == 200 and r.json()["id"] == me["id"]


def test_two_tabs_at_once_record_once(client):
    me = _old_account(client)
    c2 = new_client(client.app)
    c2.cookies.update(client.cookies)
    c2.headers.update(client.headers)
    # 先锁住账户行、确认两个请求都在排队再放开：两边真的同时（B3，R-P2-29）
    codes = run_queued(select(User).where(User.id == me["id"]), "users", [lambda c=c: c.post("/api/v1/me/terms", json={"version": LEGAL_VERSION}).status_code for c in (client, c2)])
    assert codes == [200, 200] and _accepts(me["id"]) == 1


def test_deleted_with_account(client):
    me = login(client)
    client.post("/api/v1/me/terms", json={"version": LEGAL_VERSION})
    assert client.request("DELETE", "/api/v1/me", json={"confirm": True}).status_code == 200
    with session_scope() as db:
        assert db.get(User, me["id"]) is None
