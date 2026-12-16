"""管理后台测试共用（F18.1）：后台请求都带后台网站的 Origin；admin 首次登录改密码。"""

from __future__ import annotations

from fastapi.testclient import TestClient

ADMIN_ORIGIN = "http://127.0.0.1:8720"
ADMIN_PW = "Admin-pass1"


def admin_client(app) -> TestClient:
    c = TestClient(app, base_url="http://127.0.0.1:8700")
    c.headers["origin"] = ADMIN_ORIGIN
    return c


def acaptcha(c: TestClient) -> dict:
    cid = c.get("/api/v1/admin/captcha").json()["captcha_id"]
    return {"captcha_id": cid, "captcha_answer": c.get("/api/v1/dev/captcha-answer", params={"captcha_id": cid}).json()["answer"]}


def alogin(c: TestClient, account: str, password: str):
    r = c.post("/api/v1/admin/auth/login", json={"account": account, "password": password, **acaptcha(c)})
    if r.status_code == 200:
        c.headers["x-vco-csrf"] = c.cookies.get("vco_admin_csrf")
    return r


def super_admin(c: TestClient) -> dict:
    """admin / admin 登录并改成 ADMIN_PW，返回 me。"""
    r = alogin(c, "admin", "admin")
    if r.status_code != 200:
        r = alogin(c, "admin", ADMIN_PW)
        assert r.status_code == 200, r.text
        return r.json()["admin"]
    r = c.post("/api/v1/admin/me/password", json={"current_password": "admin", "new_password": ADMIN_PW})
    assert r.status_code == 200, r.text
    return r.json()["admin"]


def role_id(c: TestClient, name: str, menus: list[str]) -> str:
    r = c.post("/api/v1/admin/roles", json={"name": name, "menus": menus})
    assert r.status_code == 200, r.text
    return r.json()["id"]


def make_admin(c: TestClient, account: str, role_ids: list[str], new_password: str = "Other-pass2", app=None) -> TestClient | str:
    """新建管理员；给了 app 就返回已登录并改好密码的客户端，否则返回初始密码。"""
    r = c.post("/api/v1/admin/admins", json={"account": account, "display_name": account, "role_ids": role_ids})
    assert r.status_code == 200, r.text
    pw = r.json()["password"]
    if app is None:
        return pw
    o = admin_client(app)
    assert alogin(o, account, pw).status_code == 200
    assert o.post("/api/v1/admin/me/password", json={"current_password": pw, "new_password": new_password}).status_code == 200
    return o
