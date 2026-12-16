"""ISS-050：写接口必须先把数据存进数据库，再把“成功”回给浏览器。"""

from __future__ import annotations

from fastapi.testclient import TestClient
from sqlalchemy import event
from sqlalchemy.orm import Session

from tests.conftest import WEB, login


def _recording(app, log: list[str]):
    async def wrapped(scope, receive, send):
        async def send_rec(message):
            if message["type"] == "http.response.start":
                log.append("response")
            await send(message)

        await app(scope, receive, send_rec)

    return wrapped


def test_write_commits_before_response(app):
    log: list[str] = []

    def on_commit(_session):
        log.append("commit")

    event.listen(Session, "after_commit", on_commit)
    try:
        with TestClient(_recording(app, log), base_url=WEB) as c:
            login(c)
            log.clear()
            r = c.patch("/api/v1/me/preferences", json={"default_domain": "finance"})
            assert r.status_code == 200, r.text
            assert log and log[0] == "commit", log
            assert log.index("commit") < log.index("response")
            # 紧接着的读取能看到刚保存的数据
            assert c.get("/api/v1/me/preferences").json()["default_domain"] == "finance"
    finally:
        event.remove(Session, "after_commit", on_commit)


def test_error_after_write_rolls_back_everything(app):
    """接口里已经写了一部分、随后出错：全部撤销，回复的是错误（不是“成功”）。"""
    from fastapi import Depends

    from vco.db import get_db, session_scope
    from vco.errors import AppError
    from vco.models import User

    @app.post("/api/v1/__test/write-then-fail")
    def write_then_fail(db: Session = Depends(get_db, scope="function")):
        db.get(User, uid).email = "half-written@example.com"
        db.flush()
        raise AppError("request.invalid")

    with TestClient(app, base_url=WEB) as c:
        uid = login(c)["id"]
        with session_scope() as db:
            before = db.get(User, uid).email
        r = c.post("/api/v1/__test/write-then-fail")
        assert r.status_code == 422 and r.json()["code"] == "request.invalid"
    with session_scope() as db:
        assert db.get(User, uid).email == before == "lin@example.com"


def test_no_bare_get_db_dependency():
    """所有接口须用同一种写法：裸写的 Depends(get_db) 会先回复后提交，且与其他依赖拿到不同的会话。"""
    import re
    from pathlib import Path

    src = Path(__file__).resolve().parents[1] / "vco"
    bad = [f"{f}:{i}" for f in src.rglob("*.py") for i, line in enumerate(f.read_text().splitlines(), 1) if re.search(r"Depends\(get_db\)", line)]
    assert bad == []
