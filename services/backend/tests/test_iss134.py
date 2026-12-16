"""ISS-134 后台权限（PLAN-015-v1-A1 第 2 版）：有“权限管理”菜单的普通管理员（P）不能越过自己的权限；
已存在的管理员账号只有超级管理员（S）能管理；超级管理员不能去掉自己的超级管理员角色、不能在这里重置自己的密码；
权限管理的写操作排队（超级管理员角色行锁），排队后按数据库最新状态判断；被拒绝不留下任何改动，并留一条记录。

两组测试分开：
- test_repro_*：缺陷复现，改前代码上应失败；
- test_keep_*：正常行为回归，改前改后都应通过。
并发测试都在真实 PostgreSQL 上：另一个连接先锁住超级管理员角色行，确认请求真的在等（pg_stat_activity），
再在持锁的事务里改数据并提交，最后看回答与数据（不只看有没有等锁）。"""

from __future__ import annotations

import json
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from types import SimpleNamespace

import pytest
from fastapi.routing import APIRoute
from fastapi.testclient import TestClient
from sqlalchemy import delete, func, select, text, update

from tests.admin_helpers import ADMIN_PW, admin_client, alogin, make_admin, role_id, super_admin
from tests.concurrency import wait_waiters
from vco.api import admin as admin_api
from vco.db import session_scope
from vco.models import AdminAuditLog, AdminLoginFailure, AdminRole, AdminSession, AdminUser, AdminUserRole

A = "/api/v1/admin"
P_PW = "Other-pass2"  # make_admin 给登录客户端改成的密码


def _admins(c) -> dict:
    return {a["account"]: a for a in c.get(f"{A}/admins").json()["items"]}


def _roles(c) -> dict:
    return {r["name"]: r for r in c.get(f"{A}/roles").json()["items"]}


@pytest.fixture
def w(app):
    """S = admin；boss2 另一个超级管理员；P = pman（权限管理 + 用户管理 + 操作记录）。
    peer1 与 P 同角色；low1 只有用户管理；hi1 比 P 多“配置管理”；dis1、dsup 已停用（普通 / 超级）。
    角色：ops（P、peer1 持有）、usr（low1、dis1 持有）、wide（hi1 持有）、spare（没人持有、在 P 范围内）、cfg（没人持有、超出 P 范围）。"""
    with admin_client(app) as s:  # 进入 with 才会跑启动流程（建默认管理员）
        yield _world(app, s)


def _world(app, s) -> SimpleNamespace:
    super_admin(s)
    sup = next(r["id"] for r in s.get(f"{A}/roles").json()["items"] if r["is_super"])
    ops = role_id(s, "ops", ["perm", "users", "audit"])
    usr = role_id(s, "usr", ["users"])
    wide = role_id(s, "wide", ["perm", "users", "audit", "config"])
    spare = role_id(s, "spare", ["users"])
    cfg = role_id(s, "cfg", ["config"])
    p = make_admin(s, "pman", [ops], app=app)
    boss = make_admin(s, "boss2", [sup], app=app)
    for account, role in (("peer1", ops), ("low1", usr), ("hi1", wide), ("dis1", usr), ("dsup", sup)):
        make_admin(s, account, [role])
    for account in ("dis1", "dsup"):
        a = _admins(s)[account]
        assert s.post(f"{A}/admins/{a['id']}/disable", json={"version": a["version"]}).status_code == 200
    return SimpleNamespace(s=s, p=p, boss=boss, sup=sup, ops=ops, usr=usr, wide=wide, spare=spare, cfg=cfg)


def _snapshot():
    """被拒绝时不能改动的全部内容（最近使用 / 最近登录时间除外）。"""
    with session_scope() as db:
        return (
            sorted((a.id, a.version, a.disabled_at, a.must_change_password, a.password_hash) for a in db.scalars(select(AdminUser))),
            sorted(tuple(r) for r in db.execute(select(AdminUserRole.admin_id, AdminUserRole.role_id)).all()),
            sorted((r.id, r.name, tuple(r.menus), r.version) for r in db.scalars(select(AdminRole))),
            sorted((x.id, x.revoked_at) for x in db.scalars(select(AdminSession))),
            sorted((f.account, f.source, f.count, f.locked_until) for f in db.scalars(select(AdminLoginFailure))),
        )


def _audit_after(last_id: int) -> list[AdminAuditLog]:
    with session_scope() as db:
        return list(db.scalars(select(AdminAuditLog).where(AdminAuditLog.id > last_id).order_by(AdminAuditLog.id)))


def _last_audit_id() -> int:
    with session_scope() as db:
        return db.scalar(select(func.coalesce(func.max(AdminAuditLog.id), 0)))


def _denied(call, code: str, status: int, record: tuple[str, str] | None):
    """call() 被拒绝：回答对、没有密码、数据完全没变；record=(操作名, 结果) 时正好多这一条记录，None 时一条都不多。"""
    before, last = _snapshot(), _last_audit_id()
    r = call()
    body = r.json()
    assert (r.status_code, body.get("code")) == (status, code), r.text[:300]
    assert "password" not in body and "password" not in json.dumps(body.get("details") or {})
    assert _snapshot() == before
    rows = _audit_after(last)
    assert [(x.action, x.result) for x in rows] == ([record] if record else []), [(x.action, x.result) for x in rows]
    for x in rows:
        assert ADMIN_PW not in str(x.target_label) and P_PW not in str(x.target_label)
    return r


SO = ("admin.super_only", 403)
OOS = ("admin.out_of_scope", 403)


def _so(call, action):
    return _denied(call, *SO, (action, "denied_super"))


def _oos(call, action):
    return _denied(call, *OOS, (action, "denied_scope"))


# ---------------- 缺陷复现：P 给自己提权 ----------------


def test_repro_p_cannot_grant_self_super(app, w):
    me = _admins(w.s)["pman"]
    _so(lambda: w.p.put(f"{A}/admins/{me['id']}/roles", json={"role_ids": [w.ops, w.sup], "version": me["version"]}), "admin_roles")
    assert w.p.get(f"{A}/me").json()["admin"]["menus"] == ["users", "perm", "audit"]


def test_repro_p_cannot_change_own_roles_even_within_scope(app, w):
    me = _admins(w.s)["pman"]
    _so(lambda: w.p.put(f"{A}/admins/{me['id']}/roles", json={"role_ids": [w.ops, w.spare], "version": me["version"]}), "admin_roles")
    _so(lambda: w.p.put(f"{A}/admins/{me['id']}/roles", json={"role_ids": [w.spare], "version": me["version"]}), "admin_roles")


def test_repro_p_cannot_edit_role_it_holds(app, w):
    r = _roles(w.s)["ops"]
    _so(lambda: w.p.put(f"{A}/roles/{w.ops}", json={"name": "ops", "menus": ["perm", "users", "audit", "config"], "version": r["version"]}), "role_save")
    _so(lambda: w.p.put(f"{A}/roles/{w.ops}", json={"name": "ops", "menus": ["perm", "users"], "version": r["version"]}), "role_save")


# ---------------- 缺陷复现：P 碰超级管理员 ----------------


def test_repro_p_cannot_reset_super_password(app, w):
    a = _admins(w.s)["admin"]
    _so(lambda: w.p.post(f"{A}/admins/{a['id']}/reset-password", json={"version": a["version"]}), "admin_reset_password")
    assert w.s.get(f"{A}/me").status_code == 200  # 超级管理员的登录仍有效
    assert alogin(admin_client(app), "admin", ADMIN_PW).status_code == 200  # 原密码仍能登录


def test_repro_p_cannot_manage_super_accounts(app, w):
    ad = _admins(w.s)
    boss, dsup = ad["boss2"], ad["dsup"]
    _so(lambda: w.p.post(f"{A}/admins/{boss['id']}/disable", json={"version": boss["version"]}), "admin_disable")
    _so(lambda: w.p.put(f"{A}/admins/{boss['id']}/roles", json={"role_ids": [w.usr], "version": boss["version"]}), "admin_roles")
    _so(lambda: w.p.post(f"{A}/admins/{dsup['id']}/enable", json={"version": dsup["version"]}), "admin_enable")
    _so(lambda: w.p.post(f"{A}/admins/{dsup['id']}/reset-password", json={"version": dsup["version"]}), "admin_reset_password")


def test_repro_p_cannot_create_super_admin(app, w):
    _so(lambda: w.p.post(f"{A}/admins", json={"account": "evil", "display_name": "", "role_ids": [w.sup]}), "admin_create")
    _so(lambda: w.p.post(f"{A}/admins", json={"account": "evil", "display_name": "", "role_ids": [w.usr, w.sup]}), "admin_create")


# ---------------- 缺陷复现：P 碰已存在的普通管理员（同级、更少、更多、已停用） ----------------


@pytest.mark.parametrize("account", ["peer1", "low1", "hi1", "dis1"])
def test_repro_p_cannot_manage_existing_admins(app, w, account):
    a = _admins(w.s)[account]
    v = {"version": a["version"]}
    _so(lambda: w.p.post(f"{A}/admins/{a['id']}/reset-password", json=v), "admin_reset_password")
    _so(lambda: w.p.post(f"{A}/admins/{a['id']}/{'enable' if account == 'dis1' else 'disable'}", json=v), "admin_enable" if account == "dis1" else "admin_disable")
    _so(lambda: w.p.put(f"{A}/admins/{a['id']}/roles", json={"role_ids": [w.usr], **v}), "admin_roles")


def test_repro_p_cannot_reset_own_password_via_admin_api(app, w):
    me = _admins(w.s)["pman"]
    _denied(lambda: w.p.post(f"{A}/admins/{me['id']}/reset-password", json={"version": me["version"]}), "admin.self_reset", 409, None)
    # 改自己的密码照常走“修改密码”
    assert w.p.post(f"{A}/me/password", json={"current_password": P_PW, "new_password": "Third-pass3"}).status_code == 200


def test_repro_super_cannot_reset_own_password_via_admin_api(app, w):
    me = _admins(w.s)["admin"]
    _denied(lambda: w.s.post(f"{A}/admins/{me['id']}/reset-password", json={"version": me["version"]}), "admin.self_reset", 409, None)


def test_repro_stale_version_is_refused_by_authorization_first(app, w):
    """P 用过期版本号越权：先按授权拒绝（留记录），不是“已被别人修改”。"""
    a = _admins(w.s)["low1"]
    _so(lambda: w.p.post(f"{A}/admins/{a['id']}/reset-password", json={"version": a["version"] - 1}), "admin_reset_password")


# ---------------- 缺陷复现：P 超出自己的菜单范围 ----------------


def test_repro_p_cannot_edit_unheld_role_into_beyond_scope(app, w):
    """没人持有、原来在范围内的角色，也不能改成含自己没有的菜单（否则以后分配给别人就转出了 P 没有的权限）。"""
    r = _roles(w.s)["spare"]
    _oos(lambda: w.p.put(f"{A}/roles/{w.spare}", json={"name": "spare", "menus": ["users", "config"], "version": r["version"]}), "role_save")


def test_repro_overlong_target_id_is_refused_and_recorded(app, w):
    """地址里的编号超过记录列宽（64）：仍回答“只有超级管理员能做”并留记录，不能变成 500、也不能不留记录。"""
    long_id = "x" * 80
    _so(lambda: w.p.post(f"{A}/admins/{long_id}/disable", json={"version": 1}), "admin_disable")
    assert w.s.post(f"{A}/admins/{long_id}/disable", json={"version": 1}).json()["code"] == "not_found"


def test_repro_p_enable_self_is_super_only(app, w):
    me = _admins(w.s)["pman"]
    _so(lambda: w.p.post(f"{A}/admins/{me['id']}/enable", json={"version": me["version"]}), "admin_enable")


def test_repro_p_cannot_create_role_beyond_scope(app, w):
    _oos(lambda: w.p.post(f"{A}/roles", json={"name": "big", "menus": ["users", "config"]}), "role_save")


def test_repro_p_cannot_create_admin_beyond_scope(app, w):
    _oos(lambda: w.p.post(f"{A}/admins", json={"account": "newb", "display_name": "", "role_ids": [w.cfg]}), "admin_create")
    _oos(lambda: w.p.post(f"{A}/admins", json={"account": "newb", "display_name": "", "role_ids": [w.usr, w.cfg]}), "admin_create")


def test_repro_p_cannot_edit_or_delete_unheld_role_beyond_scope(app, w):
    r = _roles(w.s)["cfg"]
    _oos(lambda: w.p.put(f"{A}/roles/{w.cfg}", json={"name": "cfg", "menus": ["users"], "version": r["version"]}), "role_save")
    _oos(lambda: w.p.delete(f"{A}/roles/{w.cfg}", params={"version": r["version"]}), "role_delete")


def test_repro_p_cannot_edit_role_held_by_others(app, w):
    """别人（含已停用的人）在用的角色：编辑会改变他们的权限，只有超级管理员能做。"""
    r = _roles(w.s)["usr"]  # low1 与已停用的 dis1 持有
    _so(lambda: w.p.put(f"{A}/roles/{w.usr}", json={"name": "usr", "menus": ["users", "audit"], "version": r["version"]}), "role_save")
    assert w.s.put(f"{A}/admins/{_admins(w.s)['low1']['id']}/roles", json={"role_ids": [w.spare], "version": _admins(w.s)["low1"]["version"]}).status_code == 200
    r = _roles(w.s)["usr"]  # 现在只有已停用的 dis1 持有
    _so(lambda: w.p.put(f"{A}/roles/{w.usr}", json={"name": "usr", "menus": ["users"], "version": r["version"]}), "role_save")


def test_repro_combined_calls_never_exceed_scope(app, w):
    """P 建角色 → 用它建账号 → 新账号登录改好密码 → 再想扩大它：都被拒；任何人的菜单都不超过 P。"""
    rid = w.p.post(f"{A}/roles", json={"name": "mine", "menus": ["users"]}).json()["id"]
    created = w.p.post(f"{A}/admins", json={"account": "newa", "display_name": "", "role_ids": [rid]}).json()
    n = admin_client(app)
    assert alogin(n, "newa", created["password"]).json()["admin"]["must_change_password"]  # 新账号照样必须先改密码
    assert n.post(f"{A}/me/password", json={"current_password": created["password"], "new_password": "Fourth-pass4"}).status_code == 200
    assert n.get(f"{A}/admins").json()["code"] == "admin.forbidden"  # 新账号没有权限管理
    r = _roles(w.s)["mine"]
    _so(lambda: w.p.put(f"{A}/roles/{rid}", json={"name": "mine", "menus": ["users", "audit"], "version": r["version"]}), "role_save")
    a = _admins(w.s)["newa"]
    _so(lambda: w.p.put(f"{A}/admins/{a['id']}/roles", json={"role_ids": [w.ops], "version": a["version"]}), "admin_roles")
    p_menus = set(w.p.get(f"{A}/me").json()["admin"]["menus"])
    assert set(n.get(f"{A}/me").json()["admin"]["menus"]) <= p_menus


# ---------------- 缺陷复现：超级管理员去掉自己的超级管理员角色 ----------------


def test_repro_super_cannot_remove_own_super_role(app, w):
    me = _admins(w.s)["admin"]
    _denied(lambda: w.s.put(f"{A}/admins/{me['id']}/roles", json={"role_ids": [w.ops], "version": me["version"]}), "admin.self_super", 409, ("admin_roles", "denied_self"))
    # 只剩自己一个能用的超级管理员时，同样回答“不能去掉自己的”
    b = _admins(w.s)["boss2"]
    assert w.s.post(f"{A}/admins/{b['id']}/disable", json={"version": b["version"]}).status_code == 200
    me = _admins(w.s)["admin"]
    _denied(lambda: w.s.put(f"{A}/admins/{me['id']}/roles", json={"role_ids": [w.ops], "version": me["version"]}), "admin.self_super", 409, ("admin_roles", "denied_self"))


# ---------------- 缺陷复现：排队期间的变化（真实并发） ----------------


@contextmanager
def _super_lock_held():
    """另一个连接锁住超级管理员角色行；with 结束时提交（期间可在 x 里改数据）。"""
    with session_scope() as x:
        x.execute(select(AdminRole.id).where(AdminRole.is_super).with_for_update())
        yield x


def _while_queued(call, change, waiters: int = 1):
    """call 发出后确认它在排队；在持锁事务里执行 change(x) 并提交；返回 call 的回答。"""
    with ThreadPoolExecutor(1) as ex:
        with _super_lock_held() as x:
            fut = ex.submit(call)
            wait_waiters(waiters, "admin_roles")
            change(x)
        return fut.result(15)


def _pid() -> str:
    with session_scope() as db:
        return db.scalar(select(AdminUser.id).where(AdminUser.account == "pman"))


def test_repro_queued_caller_losing_role_is_refused(app, w):
    pid = _pid()

    def change(x):
        x.execute(delete(AdminUserRole).where(AdminUserRole.admin_id == pid))
        x.add(AdminUserRole(admin_id=pid, role_id=w.usr))

    last = _last_audit_id()
    r = _while_queued(lambda: w.p.post(f"{A}/roles", json={"name": "late", "menus": ["users"]}), change)
    assert (r.status_code, r.json()["code"], r.json()["details"]) == (403, "admin.forbidden", {"menu": "perm"})
    assert "late" not in _roles(w.s)
    assert [(x.action, x.target_id, x.result) for x in _audit_after(last)] == [("access_denied", "perm", "denied")]


def test_repro_queued_caller_role_menus_changed_is_refused(app, w):
    """P 的角色菜单在排队期间被改掉“权限管理”：排队后按新菜单判断。
    （请求开头读进来的角色对象没有别处引用、已被回收，这里本来就会重新读；作废缓存的必要性由 disabled_only 那一项证明。）"""
    change = lambda x: x.execute(update(AdminRole).where(AdminRole.id == w.ops).values(menus=["users", "audit"]))  # noqa: E731
    last = _last_audit_id()
    r = _while_queued(lambda: w.p.post(f"{A}/roles", json={"name": "late", "menus": ["users"]}), change)
    assert (r.status_code, r.json()["code"]) == (403, "admin.forbidden")
    assert "late" not in _roles(w.s)
    assert [(x.action, x.result) for x in _audit_after(last)] == [("access_denied", "denied")]


def test_repro_queued_caller_scope_narrowed(app, w):
    change = lambda x: x.execute(update(AdminRole).where(AdminRole.id == w.ops).values(menus=["perm", "audit"]))  # noqa: E731
    r = _while_queued(lambda: w.p.post(f"{A}/admins", json={"account": "newc", "display_name": "", "role_ids": [w.usr]}), change)
    assert (r.status_code, r.json()["code"]) == OOS[::-1]
    assert "newc" not in _admins(w.s)


@pytest.mark.parametrize("how", ["disabled", "password_reset", "disabled_only"])
def test_repro_queued_caller_disabled_or_reset_is_logged_out(app, w, how):
    """disabled_only：只改停用标记、不作废登录（不经正常流程的写入）。请求开头遇到这种情况就会拒绝（principal_from_token），
    排队后也必须按最新状态拒绝；调用者本人的管理员对象在请求开头已读进会话，不先作废缓存就会读到旧值。"""
    pid = _pid()

    def change(x):
        if how.startswith("disabled"):
            x.execute(update(AdminUser).where(AdminUser.id == pid).values(disabled_at=func.now()))
        if how != "disabled_only":
            x.execute(update(AdminSession).where(AdminSession.admin_id == pid, AdminSession.revoked_at.is_(None)).values(revoked_at=func.now(), revoked_reason=how))

    last = _last_audit_id()
    r = _while_queued(lambda: w.p.post(f"{A}/roles", json={"name": "late", "menus": ["users"]}), change)
    assert (r.status_code, r.json()["code"]) == (401, "admin.session_expired")
    assert "late" not in _roles(w.s)
    assert _audit_after(last) == []  # 与请求开头判断登录失效时一样，不记录


def test_repro_queued_super_demoted_to_p(app, w):
    low = _admins(w.s)["low1"]
    with session_scope() as db:
        bid = db.scalar(select(AdminUser.id).where(AdminUser.account == "boss2"))
        before = db.scalar(select(AdminUser.password_hash).where(AdminUser.id == low["id"]))

    def change(x):
        x.execute(delete(AdminUserRole).where(AdminUserRole.admin_id == bid))
        x.add(AdminUserRole(admin_id=bid, role_id=w.ops))

    last = _last_audit_id()
    r = _while_queued(lambda: w.boss.post(f"{A}/admins/{low['id']}/reset-password", json={"version": low["version"]}), change)
    assert (r.status_code, r.json()["code"]) == SO[::-1] and "password" not in r.json()
    assert [(x.action, x.target_id, x.result) for x in _audit_after(last)] == [("admin_reset_password", low["id"], "denied_super")]
    with session_scope() as db:
        assert db.scalar(select(AdminUser.password_hash).where(AdminUser.id == low["id"])) == before


def test_repro_two_supers_disabling_each_other(app, w):
    """两个超级管理员同时停用对方：后一个排队后发现自己已被停用 → 401；最后正好剩一个能用的超级管理员。"""
    ad = _admins(w.s)
    with ThreadPoolExecutor(2) as ex:
        with _super_lock_held():
            fa = ex.submit(w.s.post, f"{A}/admins/{ad['boss2']['id']}/disable", json={"version": ad["boss2"]["version"]})
            fb = ex.submit(w.boss.post, f"{A}/admins/{ad['admin']['id']}/disable", json={"version": ad["admin"]["version"]})
            wait_waiters(2, "admin_roles")
        codes = sorted([fa.result(15).status_code, fb.result(15).status_code])
    assert codes == [200, 401], codes
    with session_scope() as db:
        active = db.scalar(
            select(func.count()).select_from(AdminUser).join(AdminUserRole, AdminUserRole.admin_id == AdminUser.id).where(AdminUserRole.role_id == w.sup, AdminUser.disabled_at.is_(None))
        )
    assert active == 1


def _deps(dependant):
    for d in dependant.dependencies:
        yield d.call
        yield from _deps(d)


def _perm_writes() -> set[tuple[str, str]]:
    out = set()
    for r in admin_api.router.routes:
        assert isinstance(r, APIRoute)
        if "perm" in {getattr(c, "admin_menu", None) for c in _deps(r.dependant)}:
            out |= {(m, r.path) for m in r.methods if m != "GET"}
    return out


def test_repro_every_perm_write_queues_and_still_works(app, w):
    """权限管理的每一个写接口都在超级管理员角色行上排队（以后新加的写接口漏了，这里会失败），放开后照常做成。"""
    s = w.s
    ad, ro = (lambda: _admins(s)), (lambda: _roles(s))
    calls = {
        ("POST", "/admin/admins"): lambda: s.post(f"{A}/admins", json={"account": "qnew", "display_name": "", "role_ids": [w.usr]}),
        ("PUT", "/admin/admins/{admin_id}/roles"): lambda: s.put(f"{A}/admins/{ad()['low1']['id']}/roles", json={"role_ids": [w.usr, w.spare], "version": ad()["low1"]["version"]}),
        ("POST", "/admin/admins/{admin_id}/reset-password"): lambda: s.post(f"{A}/admins/{ad()['low1']['id']}/reset-password", json={"version": ad()["low1"]["version"]}),
        ("POST", "/admin/admins/{admin_id}/disable"): lambda: s.post(f"{A}/admins/{ad()['peer1']['id']}/disable", json={"version": ad()["peer1"]["version"]}),
        ("POST", "/admin/admins/{admin_id}/enable"): lambda: s.post(f"{A}/admins/{ad()['dis1']['id']}/enable", json={"version": ad()["dis1"]["version"]}),
        ("POST", "/admin/roles"): lambda: s.post(f"{A}/roles", json={"name": "r9", "menus": ["usage"]}),
        ("PUT", "/admin/roles/{role_id}"): lambda: s.put(f"{A}/roles/{w.spare}", json={"name": "spare2", "menus": ["users"], "version": ro()["spare"]["version"]}),
        ("DELETE", "/admin/roles/{role_id}"): lambda: s.delete(f"{A}/roles/{w.cfg}", params={"version": ro()["cfg"]["version"]}),
    }
    assert set(calls) == _perm_writes()
    for key, call in calls.items():
        with ThreadPoolExecutor(1) as ex:
            with _super_lock_held():
                fut = ex.submit(call)  # 版本号在发出时用只读列表取得（列表接口不排队）
                wait_waiters(1, "admin_roles")
            r = fut.result(15)
        assert r.status_code == 200, (key, r.text[:300])


def test_repro_reset_password_does_not_deadlock_with_login(app, w):
    """登录先锁登录失败计数、再改管理员行；重置密码不能反过来先锁管理员行再等登录失败计数（会互等）。"""
    low = _admins(w.s)["low1"]
    from vco import security
    from vco.ids import new_id

    with session_scope() as db:
        db.add(AdminLoginFailure(account="low1", source="203.0.113.50", count=1))  # C2 起按“账号 + 来源”记
    sid = new_id("ads")
    with ThreadPoolExecutor(1) as ex:
        with session_scope() as x:
            x.execute(select(AdminLoginFailure).where(AdminLoginFailure.account == "low1").with_for_update())  # 登录这一边先拿到计数行
            fut = ex.submit(w.s.post, f"{A}/admins/{low['id']}/reset-password", json={"version": low["version"]})
            wait_waiters(1, "admin_login_failures")
            x.execute(text("set local lock_timeout = '3s'"))
            x.execute(update(AdminUser).where(AdminUser.id == low["id"]).values(last_login_at=func.now()))  # 登录接着改管理员行：不能被重置挡住
            x.add(AdminSession(id=sid, admin_id=low["id"], token_hash=security.token_hash("t-" + sid), csrf_hash=security.token_hash("c-" + sid), last_used_at=func.now()))  # 登录用旧密码成功、写下新登录
        r = fut.result(15)
    assert r.status_code == 200, r.text[:300]
    with session_scope() as db:
        assert db.get(AdminSession, sid).revoked_at is not None  # 重置在登录提交之后才作废登录：这个新登录也被作废


def test_repro_denial_record_failure_returns_500_without_changes(app, w, monkeypatch):
    """写“被拒绝”记录失败：回答 500，被拒绝的操作同样没有发生（不会因此做成）。"""
    from vco.app import admin as admin_app

    real = admin_app.audit

    def broken(db, admin, action, *args, result="ok", **kw):
        if result.startswith("denied"):
            raise RuntimeError("audit store down")
        return real(db, admin, action, *args, result=result, **kw)

    monkeypatch.setattr(admin_app, "audit", broken)
    c = TestClient(app, base_url=str(w.p.base_url), raise_server_exceptions=False)
    c.headers.update(w.p.headers)
    c.cookies.update(w.p.cookies)
    a = _admins(w.s)["admin"]
    before, last = _snapshot(), _last_audit_id()
    r = c.post(f"{A}/admins/{a['id']}/reset-password", json={"version": a["version"]})
    assert r.status_code == 500 and "password" not in r.text
    assert _snapshot() == before
    assert [x.result for x in _audit_after(last)] == []


# ---------------- 正常行为回归（改前改后都应通过） ----------------


def test_keep_existing_refusals_unchanged(app, w):
    """原来就有的拒绝照旧：P 停用自己、删除有人在用的角色、改或删超级管理员角色。"""
    me = _admins(w.s)["pman"]
    assert w.p.post(f"{A}/admins/{me['id']}/disable", json={"version": me["version"]}).json()["code"] == "admin.self_disable"
    for name, rid in (("ops", w.ops), ("usr", w.usr)):
        assert w.p.delete(f"{A}/roles/{rid}", params={"version": _roles(w.s)[name]["version"]}).json()["code"] == "admin.role_in_use"
    sv = next(r for r in _roles(w.s).values() if r["is_super"])["version"]
    assert w.p.put(f"{A}/roles/{w.sup}", json={"name": "x", "menus": ["users"], "version": sv}).json()["code"] == "admin.role_locked"
    assert w.p.delete(f"{A}/roles/{w.sup}", params={"version": sv}).json()["code"] == "admin.role_locked"


def test_keep_super_manages_disabled_admins(app, w):
    s = w.s
    for account, roles in (("dsup", lambda: [w.usr]), ("dis1", lambda: [w.sup])):
        a = _admins(s)[account]
        r = s.put(f"{A}/admins/{a['id']}/roles", json={"role_ids": roles(), "version": a["version"]})
        assert r.status_code == 200 and r.json()["disabled"], account
        a = _admins(s)[account]
        r = s.post(f"{A}/admins/{a['id']}/reset-password", json={"version": a["version"]})
        assert r.status_code == 200 and r.json()["admin"]["disabled"], account  # 重置后仍保持停用


def test_keep_queued_writes_finish_quickly(app, w):
    """5 个权限写请求同时排队：放开后都做成，记下最长等待（PLAN-015-v1-A1 第五节第 6 条“待验证”项）。"""
    import time

    with ThreadPoolExecutor(5) as ex:
        with _super_lock_held():
            futs = [ex.submit(w.s.post, f"{A}/roles", json={"name": f"q{i}x", "menus": ["usage"]}) for i in range(5)]
            wait_waiters(5, "admin_roles")
            released = time.time()
        rs = [f.result(15) for f in futs]
        done = time.time() - released
    assert [r.status_code for r in rs] == [200] * 5
    print(f"5 个排队的写请求在放开后 {done:.3f}s 内全部完成")
    assert done < 5


def test_keep_denied_results_have_texts_in_both_languages():
    """每种“被拒绝”结果在后台中英文语言包里都有文字（操作记录页按 audit.res.<结果> 显示）。"""
    from pathlib import Path

    from vco.app.admin import _DENIED

    root = Path(__file__).resolve().parents[3] / "apps/admin/src/i18n"
    for lang in ("zh", "en"):
        pack = json.loads((root / f"{lang}.json").read_text())
        for result in _DENIED.values():
            assert pack.get(f"audit.res.{result}"), (lang, result)


def test_keep_super_manages_everyone(app, w):
    s = w.s
    r = s.post(f"{A}/admins", json={"account": "sup3", "display_name": "", "role_ids": [w.sup]})
    assert r.status_code == 200 and r.json()["password"]
    for account in ("boss2", "low1", "dis1", "dsup"):
        a = _admins(s)[account]
        assert s.post(f"{A}/admins/{a['id']}/reset-password", json={"version": a["version"]}).status_code == 200, account
    b = _admins(s)["boss2"]
    assert s.put(f"{A}/admins/{b['id']}/roles", json={"role_ids": [w.usr], "version": b["version"]}).status_code == 200  # 去掉另一个超级管理员的
    b = _admins(s)["boss2"]
    assert s.put(f"{A}/admins/{b['id']}/roles", json={"role_ids": [w.sup], "version": b["version"]}).status_code == 200  # 再授予
    for account in ("boss2", "dsup"):
        a = _admins(s)[account]
        path = "enable" if a["disabled"] else "disable"
        assert s.post(f"{A}/admins/{a['id']}/{path}", json={"version": a["version"]}).status_code == 200, account
    me = _admins(s)["admin"]
    assert s.put(f"{A}/admins/{me['id']}/roles", json={"role_ids": [w.sup, w.usr], "version": me["version"]}).status_code == 200  # 保留自己的超级管理员角色
    u = _roles(s)["usr"]
    assert s.put(f"{A}/roles/{w.usr}", json={"name": "usr", "menus": ["users", "audit"], "version": u["version"]}).status_code == 200


def test_keep_p_works_within_scope(app, w):
    p = w.p
    assert set(_admins(p)) >= {"admin", "pman", "boss2"} and "ops" in _roles(p)
    rid = p.post(f"{A}/roles", json={"name": "mine", "menus": ["users", "perm"]}).json()["id"]
    r = _roles(p)["mine"]
    assert p.put(f"{A}/roles/{rid}", json={"name": "mine2", "menus": ["users"], "version": r["version"]}).status_code == 200
    sp = _roles(p)["spare"]
    assert p.put(f"{A}/roles/{w.spare}", json={"name": "spare", "menus": ["users", "audit"], "version": sp["version"]}).status_code == 200
    created = p.post(f"{A}/admins", json={"account": "newe", "display_name": "", "role_ids": [w.usr, w.spare]})
    assert created.status_code == 200 and created.json()["admin"]["must_change_password"]
    m = _roles(p)["mine2"]
    assert p.delete(f"{A}/roles/{rid}", params={"version": m["version"]}).status_code == 200


def test_keep_unknown_role_is_request_invalid(app, w):
    for c in (w.s, w.p):
        r = c.post(f"{A}/admins", json={"account": "newf", "display_name": "", "role_ids": ["rol_nope"]})
        assert (r.status_code, r.json()["code"], r.json()["details"].get("field")) == (422, "request.invalid", "role_ids"), r.text
