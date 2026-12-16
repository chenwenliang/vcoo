"""F18.1 权限管理与操作记录（PLAN-010-v1-F18.1 第四节）：菜单权限（界面藏、接口也拒）、权限交叉、管理员与角色、
至少一个超级管理员、两人同时改、操作记录只能看。"""

from __future__ import annotations

import threading

from fastapi.routing import APIRoute

from tests.admin_helpers import admin_client, alogin, make_admin, role_id, super_admin
from tests.concurrency import run_queued
from vco.api import admin as admin_api


def _admins(c) -> dict:
    return {a["account"]: a for a in c.get("/api/v1/admin/admins").json()["items"]}


def _super_role(c) -> str:
    return next(r["id"] for r in c.get("/api/v1/admin/roles").json()["items"] if r["is_super"])


def _deps(dependant):
    for d in dependant.dependencies:
        yield d.call
        yield from _deps(d)


def test_every_admin_route_declares_menu(app):
    """以后加后台接口忘了声明菜单，这里会失败（PLAN 第三节）。"""
    seen = set()
    for r in admin_api.router.routes:
        assert isinstance(r, APIRoute)
        path = "/api/v1" + r.path
        seen.add(path)
        if path in admin_api.PUBLIC or path in admin_api.SIGNED_IN:
            continue
        menus = {getattr(c, "admin_menu", None) for c in _deps(r.dependant)} - {None}
        assert len(menus) == 1, f"{r.methods} {path} 没有声明菜单"
    assert admin_api.PUBLIC | admin_api.SIGNED_IN <= seen
    # 后台接口确实挂在应用上（契约里都有），没有别处的 /admin 接口绕过这里
    assert {p for p in app.openapi()["paths"] if p.startswith("/api/v1/admin")} == seen


# 9 个菜单 × 全部接口的权限交叉检查在 tests/test_admin_cross.py（F18.9，接口从程序里自动列出）


def test_role_change_applies_immediately_to_api(app):
    with admin_client(app) as c:
        super_admin(c)
        r_usage = role_id(c, "usage", ["usage"])
        r_audit = role_id(c, "audit", ["audit"])
        o = make_admin(c, "ops01", [r_usage], app=app)
        assert o.get("/api/v1/admin/audit").status_code == 403
        a = _admins(c)["ops01"]
        assert c.put(f"/api/v1/admin/admins/{a['id']}/roles", json={"role_ids": [r_usage, r_audit], "version": a["version"]}).status_code == 200
        assert o.get("/api/v1/admin/audit").status_code == 200
        assert o.get("/api/v1/admin/me").json()["admin"]["menus"] == ["usage", "audit"]


def test_denied_page_record(app):
    with admin_client(app) as c:
        super_admin(c)
        o = make_admin(c, "ops01", [role_id(c, "usage", ["usage"])], app=app)
        assert o.post("/api/v1/admin/audit/denied", json={"menu": "config"}).status_code == 200
        assert o.post("/api/v1/admin/audit/denied", json={"menu": "usage"}).status_code == 200  # 有权限：不记
        assert o.post("/api/v1/admin/audit/denied", json={"menu": "nope"}).status_code == 200  # 不存在：不记
        items = c.get("/api/v1/admin/audit", params={"action": "access_denied"}).json()["items"]
        assert [(i["account"], i["target_id"]) for i in items] == [("ops01", "config")]


def test_create_admin_validation(app):
    with admin_client(app) as c:
        super_admin(c)
        sr = _super_role(c)
        for bad in ("ab", "a" * 33, "has space", "中文名", "a/b"):
            r = c.post("/api/v1/admin/admins", json={"account": bad, "role_ids": [sr]})
            assert r.json()["details"]["field"] == "account", bad
        assert c.post("/api/v1/admin/admins", json={"account": "ops01", "role_ids": []}).json()["details"]["field"] == "role_ids"
        assert c.post("/api/v1/admin/admins", json={"account": "ops01", "role_ids": ["rol_x"]}).json()["details"]["field"] == "role_ids"
        r = c.post("/api/v1/admin/admins", json={"account": "Ops.01", "display_name": "运营", "role_ids": [sr]})
        assert r.status_code == 200 and r.json()["admin"]["account"] == "ops.01" and r.json()["admin"]["must_change_password"]
        assert c.post("/api/v1/admin/admins", json={"account": "OPS.01", "role_ids": [sr]}).json()["code"] == "admin.account_taken"
        # 新管理员第一次登录必须先改密码
        o = admin_client(app)
        assert alogin(o, "ops.01", r.json()["password"]).json()["admin"]["must_change_password"]


def test_cannot_disable_self(app):
    with admin_client(app) as c:
        me = super_admin(c)
        v = _admins(c)["admin"]["version"]
        assert c.post(f"/api/v1/admin/admins/{me['id']}/disable", json={"version": v}).json()["code"] == "admin.self_disable"


def test_last_super_protected(app):
    with admin_client(app) as c:
        me = super_admin(c)
        r_usage = role_id(c, "usage", ["usage"])
        a = _admins(c)["admin"]
        # 去掉自己唯一的超级管理员角色：不允许（PLAN-015-v1-A1：自己的一律不能去掉）
        assert c.put(f"/api/v1/admin/admins/{me['id']}/roles", json={"role_ids": [r_usage], "version": a["version"]}).json()["code"] == "admin.self_super"
        # 另一个超级管理员在：仍不能去掉自己的；由对方去掉
        o = make_admin(c, "boss2", [_super_role(c)], app=app)
        assert c.put(f"/api/v1/admin/admins/{me['id']}/roles", json={"role_ids": [r_usage], "version": a["version"]}).json()["code"] == "admin.self_super"
        assert o.put(f"/api/v1/admin/admins/{me['id']}/roles", json={"role_ids": [r_usage], "version": a["version"]}).status_code == 200
        # 现在 boss2 是最后一个：admin 已不能管权限
        assert c.get("/api/v1/admin/admins").status_code == 403
        b = _admins(o)["boss2"]
        assert o.post(f"/api/v1/admin/admins/{b['id']}/disable", json={"version": b["version"]}).json()["code"] == "admin.self_disable"


def test_last_super_concurrent(app):
    """两个超级管理员同时停用对方：只成功一个。"""
    with admin_client(app) as c:
        super_admin(c)
        o = make_admin(c, "boss2", [_super_role(c)], app=app)
        admins = _admins(c)
        results: list[int] = []

        def run(client, target):
            results.append(client.post(f"/api/v1/admin/admins/{target['id']}/disable", json={"version": target["version"]}).status_code)

        ts = [threading.Thread(target=run, args=(c, admins["boss2"])), threading.Thread(target=run, args=(o, admins["admin"]))]
        [t.start() for t in ts]
        [t.join() for t in ts]
        assert sorted(results) in ([200, 401], [200, 409]), results  # 后一个：自己已被停用（401）或会没有超级管理员（409）
    from sqlalchemy import select

    from vco.db import session_scope
    from vco.models import AdminUser

    with session_scope() as db:
        assert len([a for a in db.scalars(select(AdminUser)) if a.disabled_at is None]) == 1


def test_disable_logs_out_and_enable(app):
    with admin_client(app) as c:
        super_admin(c)
        o = make_admin(c, "ops01", [role_id(c, "usage", ["usage"])], app=app)
        a = _admins(c)["ops01"]
        r = c.post(f"/api/v1/admin/admins/{a['id']}/disable", json={"version": a["version"]})
        assert r.status_code == 200 and r.json()["disabled"]
        assert o.get("/api/v1/admin/me").json()["code"] == "admin.session_expired"
        r = c.post(f"/api/v1/admin/admins/{a['id']}/enable", json={"version": r.json()["version"]})
        assert r.status_code == 200 and not r.json()["disabled"]
        assert alogin(admin_client(app), "ops01", "Other-pass2").status_code == 200


def test_reset_admin_password(app):
    with admin_client(app) as c:
        super_admin(c)
        o = make_admin(c, "ops01", [role_id(c, "usage", ["usage"])], app=app)
        a = _admins(c)["ops01"]
        r = c.post(f"/api/v1/admin/admins/{a['id']}/reset-password", json={"version": a["version"]})
        pw = r.json()["password"]
        assert r.json()["admin"]["must_change_password"]
        assert o.get("/api/v1/admin/me").json()["code"] == "admin.session_expired"
        n = admin_client(app)
        assert alogin(n, "ops01", "Other-pass2").json()["code"] == "admin.bad_credentials"
        assert alogin(n, "ops01", pw).json()["admin"]["must_change_password"]


def test_conflict_on_stale_version(app):
    with admin_client(app) as c:
        super_admin(c)
        r_usage = role_id(c, "usage", ["usage"])
        make_admin(c, "ops01", [r_usage])
        a = _admins(c)["ops01"]
        assert c.put(f"/api/v1/admin/admins/{a['id']}/roles", json={"role_ids": [r_usage], "version": a["version"]}).status_code == 200
        for path in ("roles",):
            assert c.put(f"/api/v1/admin/admins/{a['id']}/{path}", json={"role_ids": [r_usage], "version": a["version"]}).json()["code"] == "admin.conflict"
        assert c.post(f"/api/v1/admin/admins/{a['id']}/disable", json={"version": a["version"]}).json()["code"] == "admin.conflict"
        assert c.post(f"/api/v1/admin/admins/{a['id']}/reset-password", json={"version": a["version"]}).json()["code"] == "admin.conflict"
        role = next(r for r in c.get("/api/v1/admin/roles").json()["items"] if r["id"] == r_usage)
        assert c.put(f"/api/v1/admin/roles/{r_usage}", json={"name": "usage2", "menus": ["usage"], "version": role["version"]}).status_code == 200
        assert c.put(f"/api/v1/admin/roles/{r_usage}", json={"name": "usage3", "menus": ["usage"], "version": role["version"]}).json()["code"] == "admin.conflict"
        assert c.delete(f"/api/v1/admin/roles/{r_usage}", params={"version": role["version"]}).json()["code"] == "admin.conflict"


def test_roles_rules(app):
    with admin_client(app) as c:
        super_admin(c)
        sr = _super_role(c)
        assert c.post("/api/v1/admin/roles", json={"name": " ", "menus": ["usage"]}).json()["details"]["field"] == "name"
        assert c.post("/api/v1/admin/roles", json={"name": "x", "menus": []}).json()["details"]["field"] == "menus"
        assert c.post("/api/v1/admin/roles", json={"name": "x", "menus": ["nope"]}).json()["details"]["field"] == "menus"
        r = c.post("/api/v1/admin/roles", json={"name": "Ops", "menus": ["audit", "users", "users"]})
        assert r.json()["menus"] == ["users", "audit"]  # 按菜单顺序、去重
        assert c.post("/api/v1/admin/roles", json={"name": "ops", "menus": ["usage"]}).json()["code"] == "admin.role_taken"
        sv = next(x for x in c.get("/api/v1/admin/roles").json()["items"] if x["is_super"])["version"]
        assert c.put(f"/api/v1/admin/roles/{sr}", json={"name": "x", "menus": ["usage"], "version": sv}).json()["code"] == "admin.role_locked"
        assert c.delete(f"/api/v1/admin/roles/{sr}", params={"version": sv}).json()["code"] == "admin.role_locked"
        rid = r.json()["id"]
        make_admin(c, "ops01", [rid])
        r = c.delete(f"/api/v1/admin/roles/{rid}", params={"version": r.json()["version"]})
        assert r.json()["code"] == "admin.role_in_use" and r.json()["details"]["admins"] == ["ops01"]
        role = next(x for x in c.get("/api/v1/admin/roles").json()["items"] if x["id"] == rid)
        assert role["admins"] == ["ops01"]
        free = c.post("/api/v1/admin/roles", json={"name": "free", "menus": ["usage"]}).json()
        assert c.delete(f"/api/v1/admin/roles/{free['id']}", params={"version": free["version"]}).status_code == 200
        assert c.delete(f"/api/v1/admin/roles/{free['id']}", params={"version": free["version"]}).json()["code"] == "not_found"


def test_audit_list_filters_and_read_only(app):
    with admin_client(app) as c:
        me = super_admin(c)
        role_id(c, "usage", ["usage"])
        page = c.get("/api/v1/admin/audit").json()
        assert [i["action"] for i in page["items"]][:3] == ["role_save", "password_change", "login"]
        assert {"id": me["id"], "account": "admin"} in page["admins"]
        assert c.get("/api/v1/admin/audit", params={"action": "role_save"}).json()["total"] == 1
        assert c.get("/api/v1/admin/audit", params={"admin_id": "adm_none"}).json()["total"] == 0
        assert c.get("/api/v1/admin/audit", params={"from": "2999-01-01T00:00:00Z"}).json()["total"] == 0
        assert c.get("/api/v1/admin/audit", params={"to": "2000-01-01T00:00:00Z"}).json()["total"] == 0
        p2 = c.get("/api/v1/admin/audit", params={"page": 2, "page_size": 1}).json()
        assert p2["total"] == page["total"] and len(p2["items"]) == 1 and p2["items"][0]["id"] == page["items"][1]["id"]
        assert c.get("/api/v1/admin/audit", params={"page_size": 101}).status_code == 422
        # 只能看：没有修改与删除的接口
        assert c.delete("/api/v1/admin/audit").status_code == 405
        assert c.put("/api/v1/admin/audit", json={}).status_code == 405


def test_last_super_roles_concurrent(app):
    """两个超级管理员同时把对方的超级管理员角色换掉：只成功一个，始终留一个能用的超级管理员。"""
    from sqlalchemy import select

    from vco.db import session_scope
    from vco.models import AdminRole, AdminUserRole

    with admin_client(app) as c:
        super_admin(c)
        r_usage = role_id(c, "usage", ["usage"])
        o = make_admin(c, "boss2", [_super_role(c)], app=app)
        admins = _admins(c)
        results: list[str] = []

        def run(client, target):
            r = client.put(f"/api/v1/admin/admins/{target['id']}/roles", json={"role_ids": [r_usage], "version": target["version"]})
            results.append("ok" if r.status_code == 200 else r.json()["code"])

        # 先锁住超级管理员角色行、确认两个请求都在排队再放开：两边真的同时（B3，R-P2-29）
        run_queued(select(AdminRole).where(AdminRole.is_super), "admin_roles", [lambda: run(c, admins["boss2"]), lambda: run(o, admins["admin"])])
        assert sorted(results) in (["admin.forbidden", "ok"], ["admin.last_super", "ok"]), results
    with session_scope() as db:
        sid = db.scalars(select(AdminRole.id).where(AdminRole.is_super)).one()
        assert len(db.scalars(select(AdminUserRole).where(AdminUserRole.role_id == sid)).all()) == 1


def test_delete_role_while_assigning(app):
    """删除角色与把它分配给人同时发生：不出现内部错误（独立审查低-1）。"""
    with admin_client(app) as c:
        super_admin(c)
        r = c.post("/api/v1/admin/roles", json={"name": "temp", "menus": ["usage"]}).json()
        keep = role_id(c, "keep", ["audit"])
        make_admin(c, "ops01", [keep])
        a = _admins(c)["ops01"]
        o = admin_client(app)
        o.cookies.update(c.cookies)
        o.headers.update(c.headers)
        codes: list[int] = []
        ts = [
            threading.Thread(target=lambda: codes.append(c.delete(f"/api/v1/admin/roles/{r['id']}", params={"version": r["version"]}).status_code)),
            threading.Thread(target=lambda: codes.append(o.put(f"/api/v1/admin/admins/{a['id']}/roles", json={"role_ids": [r["id"]], "version": a["version"]}).status_code)),
        ]
        [t.start() for t in ts]
        [t.join() for t in ts]
        assert 500 not in codes and sorted(codes) in ([200, 409], [200, 422]), codes

