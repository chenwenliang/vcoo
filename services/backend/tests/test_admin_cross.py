"""F18.9 权限交叉检查（PLAN-010-v1-F18.9 F18.9-1，Q1）：全部后台接口从程序里自动列出（以后新加的也算进去），
按每种角色逐个去试：自己菜单的接口不被权限拒绝，别的菜单的接口都回“没有权限”（admin.forbidden + 菜单名）并留一条“被拒绝”记录。

试的时候故意给不完整的内容（或不存在的编号），只看是不是被权限拒绝，不会真的改数据；“获取最新价格”换成本机假页面，不往外访问。"""

from __future__ import annotations

import httpx
import pytest
from fastapi.routing import APIRoute
from sqlalchemy import func, select

from tests.admin_helpers import ADMIN_ORIGIN, admin_client, alogin, make_admin, role_id, super_admin
from tests.conftest import login, new_client
from vco.api import admin as admin_api
from vco.app import prices
from vco.db import session_scope
from vco.domain.admin import MENUS
from vco.models import AdminAuditLog

# Q1 的两个组合角色
OPS = ["dashboard", "users", "content"]
TECH = ["models", "config", "release"]


def _deps(dependant):
    for d in dependant.dependencies:
        yield d.call
        yield from _deps(d)


def _routes() -> list[tuple[str, str, str, bool]]:
    """(方法, 地址, 菜单, 有没有请求内容)：按菜单把关的全部后台接口；路径里的编号填一个不存在的。"""
    out = []
    for r in admin_api.router.routes:
        assert isinstance(r, APIRoute)
        menus = {getattr(c, "admin_menu", None) for c in _deps(r.dependant)} - {None}
        if not menus:
            continue
        (menu,) = menus
        path = "/api/v1" + r.path
        for p in r.dependant.path_params:
            path = path.replace("{" + p.name + "}", "zz-none")
        for method in r.methods:
            out.append((method, path, menu, bool(r.dependant.body_params)))
    return out


ROUTES = _routes()

# 地址开头 → 应属的菜单（按 vco/api/admin.py 各接口与页面的对应，独立写一份）：接口被划错菜单时，下面的核对会失败
PREFIX_MENU = {
    "admins": "perm", "roles": "perm", "audit": "audit", "users": "users", "content": "content", "models": "models",
    "usage": "usage", "prices": "usage", "config": "config", "release": "release", "dashboard": "dashboard", "ops": "ops",
}
# 有菜单的人试自己菜单的接口时允许的结果：做成了（200）、内容不对（400 / 422）、找不到（404）、冲突（409）
OWN_OK = {200, 400, 404, 409, 422}


def _call(c, method: str, path: str, has_body: bool):
    if method in ("GET", "DELETE"):
        return c.request(method, path)
    if has_body:
        return c.request(method, path, json={})
    return c.request(method, path)


def _audit(action: str | None = None, exclude: str | None = None) -> int:
    with session_scope() as db:
        q = select(func.count()).select_from(AdminAuditLog)
        if action:
            q = q.where(AdminAuditLog.action == action)
        if exclude:
            q = q.where(AdminAuditLog.action != exclude)
        return db.scalar(q)


@pytest.fixture(autouse=True)
def no_network(monkeypatch):
    """“获取最新价格”的官网页面换成本机假的（都回 404），不往外访问。"""
    monkeypatch.setattr(prices, "_transport", httpx.MockTransport(lambda req: httpx.Response(404)))


def test_route_list_covers_every_menu():
    """从程序里列出的接口覆盖 10 个菜单（ISS-181 S4 加“运行状态”），数量与代码一致（新加接口时这里跟着变，不会漏试）；每个接口声明的菜单与地址开头对应。"""
    assert {m for _, _, m, _ in ROUTES} == set(MENUS)
    assert len(ROUTES) == 48, len(ROUTES)  # S4 加了 /ops、/ops/alerts
    for method, path, menu, _ in ROUTES:
        head = path.removeprefix("/api/v1/admin/").split("/")[0]
        assert PREFIX_MENU.get(head) == menu, (method, path, menu, PREFIX_MENU.get(head))


def _check(o, menus: set[str], who: str) -> int:
    """逐个接口试一遍；返回被拒绝的次数。"""
    denied = 0
    for method, path, menu, has_body in ROUTES:
        r = _call(o, method, path, has_body)
        body = r.json() if r.headers.get("content-type", "").startswith("application/json") else {}
        code = body.get("code") if isinstance(body, dict) else None
        if menu in menus:
            assert r.status_code in OWN_OK and code != "admin.forbidden", (who, method, path, r.status_code, r.text[:200])
        else:
            assert r.status_code == 403 and code == "admin.forbidden" and body["details"]["menu"] == menu, (who, method, path, r.status_code, r.text[:200])
            denied += 1
    return denied


def test_single_menu_admins(app):
    """10 个“只有一个菜单”的管理员 × 全部接口。"""
    with admin_client(app) as c:
        super_admin(c)
        for m in MENUS:
            o = make_admin(c, f"only.{m}", [role_id(c, f"only-{m}", [m])], app=app)
            assert o.get("/api/v1/admin/me").json()["admin"]["menus"] == [m]
            before_ops = _audit(exclude="access_denied")
            before_denied = _audit("access_denied")
            denied = _check(o, {m}, f"only.{m}")
            assert denied == len([x for x in ROUTES if x[2] != m])
            # 每次被拒都留一条记录；自己菜单的那些调用没有做成任何操作（没有别的操作记录）
            assert _audit("access_denied") - before_denied == denied
            assert _audit(exclude="access_denied") == before_ops, m


def test_combined_roles_and_two_roles_at_once(app):
    """“运营”“技术”两个组合角色，以及同时有这两个角色的人：能用的正好是合集，左侧菜单按固定顺序。"""
    with admin_client(app) as c:
        super_admin(c)
        r_ops = role_id(c, "运营", OPS)
        r_tech = role_id(c, "技术", TECH)
        cases = {
            "ops01": ([r_ops], set(OPS)),
            "tech01": ([r_tech], set(TECH)),
            "both01": ([r_ops, r_tech], set(OPS) | set(TECH)),
        }
        for account, (roles, menus) in cases.items():
            o = make_admin(c, account, roles, app=app)
            assert o.get("/api/v1/admin/me").json()["admin"]["menus"] == [m for m in MENUS if m in menus], account
            before = _audit("access_denied")
            denied = _check(o, menus, account)
            assert denied == len([x for x in ROUTES if x[2] not in menus])
            assert _audit("access_denied") - before == denied


def test_super_admin_can_use_everything(app):
    with admin_client(app) as c:
        me = super_admin(c)
        assert me["menus"] == list(MENUS)
        before = _audit("access_denied")
        assert _check(c, set(MENUS), "admin") == 0
        assert _audit("access_denied") == before


def test_role_removed_takes_effect_on_next_call(app):
    """同时有两个角色的人被去掉“运营”：下一次调用内容管理就被拒绝；加回去马上又能用。"""
    with admin_client(app) as c:
        super_admin(c)
        r_ops = role_id(c, "运营", OPS)
        r_tech = role_id(c, "技术", TECH)
        o = make_admin(c, "both01", [r_ops, r_tech], app=app)
        assert o.get("/api/v1/admin/content/public-stats").status_code == 200

        def roles(ids):
            a = next(x for x in c.get("/api/v1/admin/admins").json()["items"] if x["account"] == "both01")
            assert c.put(f"/api/v1/admin/admins/{a['id']}/roles", json={"role_ids": ids, "version": a["version"]}).status_code == 200

        roles([r_tech])
        r = o.get("/api/v1/admin/content/public-stats")
        assert r.status_code == 403 and r.json()["details"]["menu"] == "content"
        assert o.get("/api/v1/admin/me").json()["admin"]["menus"] == TECH
        assert o.get("/api/v1/admin/models").status_code == 200
        roles([r_ops, r_tech])
        assert o.get("/api/v1/admin/content/public-stats").status_code == 200


def test_signed_in_routes_work_for_every_role(app):
    """登录后都能用的 4 个接口：10 个单菜单、两个组合角色、同时两个角色、超级管理员都不按菜单拒绝。"""
    assert admin_api.SIGNED_IN == {"/api/v1/admin/me", "/api/v1/admin/me/password", "/api/v1/admin/me/ping", "/api/v1/admin/audit/denied"}
    with admin_client(app) as c:
        super_admin(c)
        r_ops, r_tech = role_id(c, "运营", OPS), role_id(c, "技术", TECH)
        clients = {f"only.{m}": make_admin(c, f"only.{m}", [role_id(c, f"only-{m}", [m])], app=app) for m in MENUS}
        clients |= {"ops01": make_admin(c, "ops01", [r_ops], app=app), "tech01": make_admin(c, "tech01", [r_tech], app=app),
                    "both01": make_admin(c, "both01", [r_ops, r_tech], app=app), "admin": c}
        for who, o in clients.items():
            assert o.get("/api/v1/admin/me").status_code == 200, who
            assert o.post("/api/v1/admin/me/ping").status_code == 200, who
            assert o.post("/api/v1/admin/audit/denied", json={"menu": "perm"}).status_code == 200, who
            r = o.post("/api/v1/admin/me/password", json={"current_password": "wrong-pass9", "new_password": "Another-pass3"})
            assert r.status_code != 403 and r.json()["code"] != "admin.forbidden", (who, r.text)


def test_must_change_password_first(app):
    """还没改初始密码的管理员：自己菜单的接口先回“请先修改密码”，别的菜单也一样（不先说没有权限）。"""
    with admin_client(app) as c:
        super_admin(c)
        pw = make_admin(c, "fresh01", [role_id(c, "看板", ["dashboard"])])
        o = admin_client(app)
        assert alogin(o, "fresh01", pw).status_code == 200
        for path in ("/api/v1/admin/dashboard", "/api/v1/admin/users"):
            r = o.get(path)
            assert r.status_code != 200 and r.json()["code"] == "admin.password_change_required", (path, r.text)
        assert o.get("/api/v1/admin/me").status_code == 200


def test_user_site_session_is_not_an_admin_session(app):
    """普通用户登录用户网站后，拿着他的登录去调后台接口：一律当没登录（与后台网站同源时也一样）。"""
    u = new_client(app)
    login(u, "cross@example.com")
    u.headers["origin"] = ADMIN_ORIGIN
    for method, path, _, has_body in ROUTES + [("GET", "/api/v1/admin/me", "", False)]:
        r = _call(u, method, path, has_body)
        assert r.status_code == 401 and r.json()["code"] == "admin.session_expired", (method, path, r.text[:200])
