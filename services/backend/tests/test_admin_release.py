"""F18.7 发布管理（PLAN-010-v1-F18.7）：迁移导入 0.2.0（Q2）、上传检查（原型三项 + Q3 + Q4 + 大小上限 Q7）、发布、取消、退回、
两人同时改、安装包放文件夹（Q1：文件不见了 / 被改动不给错包）、网站与插件读的当前版本、下载、维护清理、权限与操作记录、迁移升降。

安装包用测试时现做的 zip（以导入的 0.2.0 安装包清单为底，改版本号等）；文件夹是测试专用的临时文件夹（conftest VCO_RELEASE_DIR）。"""

from __future__ import annotations

import hashlib
import io
import json
import os
import subprocess
import sys
import tempfile
import time
import zipfile
from datetime import timedelta
from pathlib import Path

import pytest
from sqlalchemy import select, text

from tests.admin_helpers import admin_client, make_admin, role_id, super_admin
from tests.conftest import ROOT
from vco.app import releases
from vco.app.common import utcnow
from vco.config import Settings, get_settings
from vco.db import session_scope
from vco.domain import release as rules
from vco.models import AdminAuditLog, ExtensionRelease, ReleaseState

API = "/api/v1"
INFO = json.loads((ROOT / get_settings().extension_release_file).read_text())
SEED_ZIP = (ROOT / "../../infra/releases" / Path(INFO["download_url"]).name).read_bytes()
BASE_MANIFEST = json.loads(zipfile.ZipFile(io.BytesIO(SEED_ZIP)).read("manifest.json"))


def make_zip(version: str | None = "0.3.0", *, drop: tuple[str, ...] = (), extra: dict | None = None, manifest_name: str = "manifest.json", raw_manifest: bytes | None = None, files: dict[str, bytes] | None = None) -> bytes:
    m = {**BASE_MANIFEST, **(extra or {})}
    if version is None:
        m.pop("version", None)
    else:
        m["version"] = version
    for k in drop:
        m.pop(k, None)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr(manifest_name, raw_manifest if raw_manifest is not None else json.dumps(m))
        z.writestr("sw.js", f"// {version}")
        for name, data in (files or {}).items():
            z.writestr(name, data)
    return buf.getvalue()


@pytest.fixture(autouse=True)
def _empty_folder():
    """数据库每个测试前清空，文件夹也一样：只留 conftest 放回的 0.2.0。"""
    keep = releases.root(get_settings()) / rules.file_name(INFO["version"])
    for f in releases.root(get_settings()).rglob("*"):
        if f.is_file() and f != keep:
            f.unlink()
    yield


@pytest.fixture
def sa(app):
    with admin_client(app) as c:
        super_admin(c)
        yield c


def up(c, data: bytes):
    return c.post(f"{API}/admin/release/upload", content=data, headers={"content-type": "application/zip"})


def page(c) -> dict:
    r = c.get(f"{API}/admin/release")
    assert r.status_code == 200, r.text
    return r.json()


NOTES = {"zh": "修正若干问题", "en": "Bug fixes", "ja": ""}


def publish(c, data: bytes, notes: dict | None = None) -> dict:
    r = up(c, data)
    assert r.status_code == 200, r.text
    uid = r.json()["upload_id"]
    r = c.post(f"{API}/admin/release/uploads/{uid}/publish", json={"notes": notes or NOTES, "version": page(c)["version"]})
    assert r.status_code == 200, r.text
    return r.json()


def rollback(c, target: str, version: int | None = None):
    return c.post(f"{API}/admin/release/versions/{target}/rollback", json={"version": page(c)["version"] if version is None else version})


def folder() -> Path:
    return releases.root(get_settings())


def audits(action: str) -> list[AdminAuditLog]:
    with session_scope() as db:
        return list(db.scalars(select(AdminAuditLog).where(AdminAuditLog.action == action).order_by(AdminAuditLog.id)))


def invalid(r) -> dict:
    assert r.status_code == 422, r.text
    body = r.json()
    assert body["code"] == "admin.release_invalid", body
    return body["details"]


# ---------------- 迁移导入与上线当天不变（Q2、Q6） ----------------


def test_seed_same_as_file_and_download_identical(client):
    latest = client.get(f"{API}/extension/latest").json()
    assert {k: latest[k] for k in ("version", "date", "size_bytes", "sha256", "notes", "store_listed", "store_url")} == {k: INFO[k] for k in ("version", "date", "size_bytes", "sha256", "notes", "store_listed", "store_url")}
    assert latest["download_url"] == f"/api/v1/extension/files/vco-extension-{INFO['version']}.zip"
    r = client.get(latest["download_url"])
    assert r.status_code == 200 and r.headers["content-type"] == "application/zip"
    assert r.headers["content-disposition"] == f'attachment; filename="vco-extension-{INFO["version"]}.zip"'
    assert hashlib.sha256(r.content).hexdigest() == INFO["sha256"]
    assert (folder() / f"vco-extension-{INFO['version']}.zip").read_bytes() == SEED_ZIP


def test_seed_imports_store_fields_and_refuses_mismatch(tmp_path):
    mig = _migration()
    info = {**INFO, "store_listed": True, "store_url": "https://chromewebstore.google.com/x"}
    f = tmp_path / "rel.json"
    f.write_text(json.dumps(info))
    s = get_settings().model_copy(update={"extension_release_file": str(f), "release_dir": str(tmp_path / "rel")})
    rows = mig.seed(s)
    assert rows["release_state"][0]["store_listed"] is True and rows["release_state"][0]["store_url"] == info["store_url"]
    assert (tmp_path / "rel" / f"vco-extension-{INFO['version']}.zip").read_bytes() == SEED_ZIP
    # 校验码对不上 / 文件找不到：停下并说明，不悄悄跳过
    f.write_text(json.dumps({**INFO, "sha256": "0" * 64}))
    with pytest.raises(RuntimeError, match="校验码"):
        mig.seed(s)
    f.write_text(json.dumps({**INFO, "download_url": "/downloads/missing.zip"}))
    with pytest.raises(RuntimeError, match="找不到"):
        mig.seed(s)


def _migration():
    from tests.conftest import _migration as m

    return m("*_f18_7_releases.py")


def test_admin_page_initial(sa):
    d = page(sa)
    assert d["current"]["version"] == INFO["version"] and d["current"]["current"] is True
    assert d["current"]["date"] == INFO["date"] and d["current"]["sha256"] == INFO["sha256"]
    assert d["current_file_ok"] is True
    assert [h["version"] for h in d["history"]] == [INFO["version"]]
    assert d["rules"] == {"max_mb": 20, "notes_max": 500, "pending_hours": 24}


def test_downloads_counted_per_version(sa, client):
    for _ in range(2):
        assert client.get(f"{API}/extension/download", follow_redirects=False).status_code == 302
    assert page(sa)["current"]["downloads"] == 2
    publish(sa, make_zip("0.3.0"))
    r = client.get(f"{API}/extension/download", follow_redirects=False)
    assert r.headers["location"] == "http://127.0.0.1:8710/api/v1/extension/files/vco-extension-0.3.0.zip"
    hist = {h["version"]: h["downloads"] for h in page(sa)["history"]}
    assert hist == {"0.3.0": 1, INFO["version"]: 2}


# ---------------- 上传检查 ----------------


def test_upload_ok_saves_pending_only(sa, client):
    data = make_zip("0.3.0")
    r = up(sa, data)
    assert r.status_code == 200, r.text
    out = r.json()
    assert out["version"] == "0.3.0" and out["current_version"] == INFO["version"]
    assert out["size_bytes"] == len(data) and out["sha256"] == hashlib.sha256(data).hexdigest()
    assert (folder() / "pending" / f"{out['upload_id']}.zip").read_bytes() == data
    assert client.get(f"{API}/extension/latest").json()["version"] == INFO["version"]
    assert [h["version"] for h in page(sa)["history"]] == [INFO["version"]]
    assert audits("release_publish") == []


@pytest.mark.parametrize(
    "data,reason,params",
    [
        (b"not a zip at all", "not_zip", {}),
        (b"", "not_zip", {}),
        (make_zip(manifest_name="dist/manifest.json"), "no_manifest", {}),
        (make_zip(raw_manifest=b"{bad json"), "bad_manifest", {}),
        (make_zip(raw_manifest=b"[1, 2]"), "bad_manifest", {}),
        (make_zip(raw_manifest=b"\xff\xfe"), "bad_manifest", {}),
        (make_zip(None), "bad_version", {"v": ""}),
        (make_zip("1.2.3.4.5"), "bad_version", {"v": "1.2.3.4.5"}),
        (make_zip("0.03.0"), "bad_version", {"v": "0.03.0"}),
        (make_zip("70000.0"), "bad_version", {"v": "70000.0"}),
        (make_zip("0.3.0-beta"), "bad_version", {"v": "0.3.0-beta"}),
        (make_zip("0.3.0\n"), "bad_version", {"v": "0.3.0\n"}),  # 审查中-1：末尾带换行
        (make_zip("1\n"), "bad_version", {"v": "1\n"}),
        (make_zip("0.2.0"), "not_newer", {"v": "0.2.0", "c": "0.2.0"}),
        (make_zip("0.1.9"), "not_newer", {"v": "0.1.9", "c": "0.2.0"}),
        (make_zip("0.2"), "not_newer", {"v": "0.2", "c": "0.2.0"}),
        (make_zip("0.3.0", drop=("key",)), "no_key", {}),
        (make_zip("0.3.0", extra={"externally_connectable": {"matches": ["https://evil.example/*"]}}), "wrong_origin", {"o": "https://evil.example", "w": "http://127.0.0.1:8710"}),
        (make_zip("0.3.0", extra={"externally_connectable": {"matches": ["http://127.0.0.1:8710/*", "https://b.example/*"]}}), "origin_count", {"w": "http://127.0.0.1:8710"}),
        (make_zip("0.3.0", drop=("externally_connectable",)), "origin_count", {"w": "http://127.0.0.1:8710"}),
        (make_zip("0.3.0", extra={"version_name": "0.3.0 (abcdef12)"}), "dev_build", {}),
        (make_zip("0.3.0", files={"../evil.js": b"x"}), "unsafe_path", {"f": "../evil.js"}),
        (make_zip("0.3.0", files={"/abs.js": b"x"}), "unsafe_path", {"f": "/abs.js"}),
        (make_zip("0.3.0", files={"a\\b.js": b"x"}), "unsafe_path", {"f": "a\\b.js"}),
    ],
    # 压缩包里带当前时间，测试名不能带它的内容：分路跑时各路分别收集测试名，必须一致（PLAN-033 修订 1 Q1）
    ids=lambda v: v if isinstance(v, str) else ("zip" if isinstance(v, bytes) and zipfile.is_zipfile(io.BytesIO(v)) else None),
)
def test_upload_refused(sa, data, reason, params):
    d = invalid(up(sa, data))
    assert d["reason"] == reason
    for k, v in params.items():
        assert d.get(k, "") == v
    with session_scope() as db:
        assert db.scalar(select(ExtensionRelease).where(ExtensionRelease.status == "pending")) is None
    assert not (folder() / "pending").exists() or not any((folder() / "pending").iterdir())


def test_upload_too_large(sa, monkeypatch):
    monkeypatch.setattr(get_settings(), "release_upload_max_mb", 1)
    big = make_zip("0.3.0", files={"big.bin": os.urandom(1024 * 1024)})
    # 带长度的请求：入口直接拒绝，不读内容
    r = up(sa, big)
    assert r.status_code == 413 and r.json()["code"] == "request.too_large"
    # 不带长度（分块发送）：读到上限多 1 字节就停，按“安装包太大”说明
    r = sa.post(f"{API}/admin/release/upload", content=iter([big[i : i + 65536] for i in range(0, len(big), 65536)]), headers={"content-type": "application/zip"})
    assert invalid(r)["reason"] == "too_large"
    # 正好在上限内的照常检查
    assert up(sa, make_zip("0.3.0")).status_code == 200


def test_other_requests_keep_8mb_limit(client):
    r = client.post(f"{API}/auth/login", content=b"x" * (8 * 1024 * 1024 + 1), headers={"content-type": "application/json"})
    assert r.status_code == 413


def test_version_compare_rules():
    assert rules.newer("0.3.0", "0.2.9") and rules.newer("0.10", "0.9.9") and rules.newer("1", "0.99.99.99")
    assert not rules.newer("0.3", "0.3.0") and not rules.newer("0.3.0", "0.3")
    assert rules.highest(["0.2.0", "0.10.0", "0.9.1"]) == "0.10.0" and rules.highest([]) is None
    assert rules.parse_version("65535.0.0.1") == (65535, 0, 0, 1)
    for bad in ("", "1.", ".1", "1..2", "a.b", "1.2.3.4.5", "65536", "01", " 1", "0.3.0\n", "1\n", "1.2\n.3", 1.2, None):
        assert rules.parse_version(bad) is None


def test_clean_notes_rules():
    assert rules.clean_notes({"zh": " 中 ", "en": "en", "ja": "  "}) == {"zh": "中", "en": "en"}
    assert rules.clean_notes({"zh": "中", "en": "", "ja": "日"}) is None
    assert rules.clean_notes({"zh": "中", "en": "e" * 501}) is None
    assert rules.clean_notes({"zh": "中", "en": "e" * 500, "ja": "日"}) == {"zh": "中", "en": "e" * 500, "ja": "日"}
    assert rules.clean_notes("x") is None


# ---------------- 发布 ----------------


def test_publish_switches_site_and_plugin(sa, client):
    data = make_zip("0.3.0")
    uid = up(sa, data).json()["upload_id"]
    v0 = page(sa)["version"]
    r = sa.post(f"{API}/admin/release/uploads/{uid}/publish", json={"notes": {"zh": " 中文说明 ", "en": "English", "ja": ""}, "version": v0})
    assert r.status_code == 200, r.text
    d = r.json()
    assert d["version"] == v0 + 1
    assert d["current"]["version"] == "0.3.0" and d["current"]["notes"] == {"zh": "中文说明", "en": "English"}
    assert d["current"]["date"] == utcnow().astimezone(__import__("zoneinfo").ZoneInfo("Asia/Shanghai")).date().isoformat()
    assert [h["version"] for h in d["history"]] == ["0.3.0", INFO["version"]]
    latest = client.get(f"{API}/extension/latest").json()
    assert latest["version"] == "0.3.0" and latest["sha256"] == hashlib.sha256(data).hexdigest() and latest["size_bytes"] == len(data)
    assert latest["store_listed"] is False and latest["notes"] == {"zh": "中文说明", "en": "English"}
    assert client.get(latest["download_url"]).content == data
    # 待发布的那份已删，发布后的文件名按版本
    assert not (folder() / "pending" / f"{uid}.zip").exists()
    assert (folder() / "vco-extension-0.3.0.zip").read_bytes() == data
    (a,) = audits("release_publish")
    assert (a.target_type, a.target_label, a.result) == ("release", "0.3.0", "ok")
    # 旧版本的文件仍在，可以下载
    assert client.get(f"{API}/extension/files/vco-extension-{INFO['version']}.zip").content == SEED_ZIP


@pytest.mark.parametrize("notes", [{"zh": "中", "en": ""}, {"zh": "", "en": "en"}, {"zh": "中", "en": "e" * 501}, {"zh": "中", "en": "en", "ja": "日" * 501}])
def test_publish_notes_required(sa, notes):
    uid = up(sa, make_zip("0.3.0")).json()["upload_id"]
    r = sa.post(f"{API}/admin/release/uploads/{uid}/publish", json={"notes": notes, "version": page(sa)["version"]})
    assert r.status_code == 422 and r.json()["code"] == "request.invalid" and r.json()["details"]["field"] == "notes"
    assert page(sa)["current"]["version"] == INFO["version"]


def test_publish_conflict_stale_version(sa):
    uid = up(sa, make_zip("0.3.0")).json()["upload_id"]
    v0 = page(sa)["version"]
    r = sa.post(f"{API}/admin/release/uploads/{uid}/publish", json={"notes": NOTES, "version": v0 - 1})
    assert r.status_code == 409 and r.json()["code"] == "admin.conflict"
    assert page(sa)["current"]["version"] == INFO["version"]


def test_two_admins_same_version_second_refused(sa):
    a = up(sa, make_zip("0.3.0")).json()["upload_id"]
    b = up(sa, make_zip("0.3.0", files={"x.txt": b"other"})).json()["upload_id"]
    v0 = page(sa)["version"]
    assert sa.post(f"{API}/admin/release/uploads/{a}/publish", json={"notes": NOTES, "version": v0}).status_code == 200
    # 用旧版本号：别人刚发布过
    r = sa.post(f"{API}/admin/release/uploads/{b}/publish", json={"notes": NOTES, "version": v0})
    assert r.json()["code"] == "admin.conflict"
    # 刷新后再发布：这个版本已发布过
    d = invalid(sa.post(f"{API}/admin/release/uploads/{b}/publish", json={"notes": NOTES, "version": page(sa)["version"]}))
    assert d == {"reason": "published", "v": "0.3.0"}


def test_publish_lower_pending_after_higher_published(sa):
    low = up(sa, make_zip("0.3.0")).json()["upload_id"]
    publish(sa, make_zip("0.4.0"))
    d = invalid(sa.post(f"{API}/admin/release/uploads/{low}/publish", json={"notes": NOTES, "version": page(sa)["version"]}))
    assert d == {"reason": "not_newer", "v": "0.3.0", "c": "0.4.0"}


def test_publish_unknown_or_cancelled_upload(sa):
    r = sa.post(f"{API}/admin/release/uploads/rel_nope/publish", json={"notes": NOTES, "version": page(sa)["version"]})
    assert r.status_code == 404 and r.json()["code"] == "not_found"


def test_publish_pending_file_missing(sa):
    uid = up(sa, make_zip("0.3.0")).json()["upload_id"]
    (folder() / "pending" / f"{uid}.zip").unlink()
    r = sa.post(f"{API}/admin/release/uploads/{uid}/publish", json={"notes": NOTES, "version": page(sa)["version"]})
    assert r.json()["code"] == "not_found"
    assert page(sa)["current"]["version"] == INFO["version"]


def test_publish_store_failure_keeps_current(sa, monkeypatch):
    uid = up(sa, make_zip("0.3.0")).json()["upload_id"]
    real = releases._write

    def fail(path, data):
        if path.name.startswith("vco-extension-"):
            raise OSError("disk full")
        real(path, data)

    monkeypatch.setattr(releases, "_write", fail)
    r = sa.post(f"{API}/admin/release/uploads/{uid}/publish", json={"notes": NOTES, "version": page(sa)["version"]})
    assert r.status_code == 503 and r.json()["code"] == "admin.release_store_failed"
    d = page(sa)
    assert d["current"]["version"] == INFO["version"] and audits("release_publish") == []
    assert (folder() / "pending" / f"{uid}.zip").exists()  # 还能再试


def test_upload_store_failure(sa, monkeypatch):
    monkeypatch.setattr(releases, "_write", lambda *a: (_ for _ in ()).throw(OSError("no permission")))
    r = up(sa, make_zip("0.3.0"))
    assert r.status_code == 503 and r.json()["code"] == "admin.release_store_failed"
    with session_scope() as db:
        assert db.scalar(select(ExtensionRelease).where(ExtensionRelease.status == "pending")) is None


# ---------------- 取消 ----------------


def test_cancel_deletes_row_and_file(sa):
    uid = up(sa, make_zip("0.3.0")).json()["upload_id"]
    assert sa.delete(f"{API}/admin/release/uploads/{uid}").json() == {"ok": True}
    assert not (folder() / "pending" / f"{uid}.zip").exists()
    with session_scope() as db:
        assert db.get(ExtensionRelease, uid) is None
    assert sa.delete(f"{API}/admin/release/uploads/{uid}").json()["code"] == "not_found"
    assert sa.post(f"{API}/admin/release/uploads/{uid}/publish", json={"notes": NOTES, "version": page(sa)["version"]}).json()["code"] == "not_found"


def test_cancel_published_refused(sa):
    publish(sa, make_zip("0.3.0"))
    with session_scope() as db:
        rid = db.scalar(select(ExtensionRelease.id).where(ExtensionRelease.version == "0.3.0"))
    assert sa.delete(f"{API}/admin/release/uploads/{rid}").json()["code"] == "not_found"
    assert page(sa)["current"]["version"] == "0.3.0"


# ---------------- 退回 ----------------


def test_rollback_and_used_before(sa, client):
    publish(sa, make_zip("0.3.0"))
    r = rollback(sa, INFO["version"])
    assert r.status_code == 200, r.text
    d = r.json()
    assert d["current"]["version"] == INFO["version"] and [h["current"] for h in d["history"]] == [False, True]
    assert client.get(f"{API}/extension/latest").json()["version"] == INFO["version"]
    assert hashlib.sha256(client.get(client.get(f"{API}/extension/latest").json()["download_url"]).content).hexdigest() == INFO["sha256"]
    (a,) = audits("release_rollback")
    assert a.target_label == f"0.3.0 → {INFO['version']}"
    # 退回过的版本号不能再用（Q4）
    assert invalid(up(sa, make_zip("0.3.0"))) == {"reason": "used_before", "v": "0.3.0", "m": "0.3.0"}
    assert invalid(up(sa, make_zip("0.2.5"))) == {"reason": "used_before", "v": "0.2.5", "m": "0.3.0"}
    assert up(sa, make_zip("0.3.1")).status_code == 200
    # 也能再退回到 0.3.0
    assert rollback(sa, "0.3.0").json()["current"]["version"] == "0.3.0"


def test_rollback_conflicts(sa):
    publish(sa, make_zip("0.3.0"))
    v = page(sa)["version"]
    assert rollback(sa, INFO["version"], v - 1).json()["code"] == "admin.conflict"
    assert rollback(sa, "0.3.0").json()["code"] == "admin.conflict"  # 已经是当前版本
    assert rollback(sa, "9.9.9").json()["code"] == "not_found"
    # 待发布的版本不能退回
    up(sa, make_zip("0.4.0"))
    assert rollback(sa, "0.4.0").json()["code"] == "not_found"
    assert page(sa)["current"]["version"] == "0.3.0"


# ---------------- 文件夹里的文件（Q1） ----------------


def test_current_file_missing_or_changed(sa, client):
    name = f"vco-extension-{INFO['version']}.zip"
    path = folder() / name
    path.unlink()
    r = client.get(f"{API}/extension/files/{name}")
    assert r.status_code == 503 and r.json()["code"] == "service.unavailable"
    assert page(sa)["current_file_ok"] is False
    # 大小相同、内容被改：同样不给
    path.write_bytes(bytes(len(SEED_ZIP)))
    assert client.get(f"{API}/extension/files/{name}").status_code == 503
    assert page(sa)["current_file_ok"] is False
    path.write_bytes(SEED_ZIP)
    assert client.get(f"{API}/extension/files/{name}").content == SEED_ZIP
    assert page(sa)["current_file_ok"] is True


def test_download_not_counted_when_current_file_missing(sa, client):
    """审查中-2：当前版本的包不见了或被改动时，下载不计数、不转，回“安装包不可用”。"""
    from vco.models import ExtensionDownload

    path = folder() / f"vco-extension-{INFO['version']}.zip"
    path.unlink()
    r = client.get(f"{API}/extension/download", follow_redirects=False)
    assert r.status_code == 503 and r.json()["code"] == "service.unavailable"
    path.write_bytes(bytes(len(SEED_ZIP)))
    assert client.get(f"{API}/extension/download", follow_redirects=False).status_code == 503
    with session_scope() as db:
        assert db.scalar(select(ExtensionDownload)) is None
    path.write_bytes(SEED_ZIP)
    assert client.get(f"{API}/extension/download", follow_redirects=False).status_code == 302
    assert page(sa)["current"]["downloads"] == 1


def test_rollback_target_file_missing(sa):
    publish(sa, make_zip("0.3.0"))
    (folder() / f"vco-extension-{INFO['version']}.zip").unlink()
    assert invalid(rollback(sa, INFO["version"])) == {"reason": "file_missing", "v": INFO["version"]}
    assert page(sa)["current"]["version"] == "0.3.0" and audits("release_rollback") == []


def test_files_endpoint_only_published(sa, client):
    uid = up(sa, make_zip("0.3.0")).json()["upload_id"]
    for name in ("vco-extension-0.3.0.zip", f"pending/{uid}.zip", f"{uid}.zip", "..%2Fx.zip", "nope.zip"):
        assert client.get(f"{API}/extension/files/{name}").status_code == 404


# ---------------- 维护清理 ----------------


def test_purge_old_pending_and_orphans(sa):
    old = up(sa, make_zip("0.3.0")).json()["upload_id"]
    new = up(sa, make_zip("0.3.1")).json()["upload_id"]
    with session_scope() as db:
        db.execute(text("update extension_releases set uploaded_at = now() - interval '25 hours' where id = :i"), {"i": old})
    pend = folder() / "pending"
    orphan_old, orphan_new, tmp_old = pend / "rel_orphan.zip", pend / "rel_orphan2.zip", folder() / ".tmp-abc.zip"
    for f in (orphan_old, orphan_new, tmp_old):
        f.write_bytes(b"x")
    past = time.time() - 25 * 3600
    os.utime(orphan_old, (past, past))
    os.utime(tmp_old, (past, past))
    os.utime(pend / f"{new}.zip", (past, past))  # 文件旧但记录在保留期内：不删
    published = folder() / f"vco-extension-{INFO['version']}.zip"
    os.utime(published, (past, past))
    with session_scope() as db:
        assert releases.purge(db, get_settings()) == 1
    with session_scope() as db:
        assert db.get(ExtensionRelease, old) is None and db.get(ExtensionRelease, new) is not None
    assert not (pend / f"{old}.zip").exists() and (pend / f"{new}.zip").exists()
    assert not orphan_old.exists() and orphan_new.exists() and not tmp_old.exists()
    assert published.exists()  # 发布过的包从不自动删除


def test_purge_skips_upload_published_meanwhile(sa, monkeypatch):
    """审查低-1：清理查出过期上传后、删除前它刚好被发布 → 不删、不报错。"""
    uid = up(sa, make_zip("0.3.0")).json()["upload_id"]
    with session_scope() as db:
        db.execute(text("update extension_releases set uploaded_at = now() - interval '25 hours' where id = :i"), {"i": uid})
    real = releases.delete

    def publish_first(*a, **k):
        with session_scope() as other:
            other.execute(text("update extension_releases set status = 'published', file_name = 'vco-extension-0.3.0.zip', published_at = now() where id = :i"), {"i": uid})
            other.execute(text("update release_state set current_id = :i"), {"i": uid})
        return real(*a, **k)

    monkeypatch.setattr(releases, "delete", publish_first)
    with session_scope() as db:
        assert releases.purge(db, get_settings()) == 0  # 返回实际删掉的条数
    with session_scope() as db:
        assert db.get(ExtensionRelease, uid).status == "published"
        db.execute(text("update release_state set current_id = 'rel_seed'"))


def test_worker_maintenance_runs_purge(sa):
    from vco.worker import main as worker

    uid = up(sa, make_zip("0.3.0")).json()["upload_id"]
    with session_scope() as db:
        db.execute(text("update extension_releases set uploaded_at = now() - interval '25 hours' where id = :i"), {"i": uid})
    worker.maintenance()
    with session_scope() as db:
        assert db.get(ExtensionRelease, uid) is None


# ---------------- 权限与操作记录 ----------------


def test_permission_denied_for_other_menus(sa, app):
    rid = role_id(sa, "只看配置", ["config"])
    o = make_admin(sa, "rel-noperm", [rid], app=app)
    calls = [
        lambda: o.get(f"{API}/admin/release"),
        lambda: up(o, make_zip("0.3.0")),
        lambda: o.post(f"{API}/admin/release/uploads/rel_x/publish", json={"notes": NOTES, "version": 1}),
        lambda: o.delete(f"{API}/admin/release/uploads/rel_x"),
        lambda: o.post(f"{API}/admin/release/versions/0.2.0/rollback", json={"version": 1}),
    ]
    for call in calls:
        r = call()
        assert r.status_code == 403 and r.json()["code"] == "admin.forbidden", r.text
    with session_scope() as db:
        assert db.scalar(text("select count(*) from admin_audit_log where action = 'access_denied' and target_id = 'release'")) == len(calls)
        assert db.scalar(select(ExtensionRelease).where(ExtensionRelease.status == "pending")) is None


def test_release_menu_only_admin_can_publish(sa, app):
    rid = role_id(sa, "发布", ["release"])
    o = make_admin(sa, "rel-pub", [rid], app=app)
    publish(o, make_zip("0.3.0"))
    (a,) = audits("release_publish")
    assert a.account == "rel-pub"
    assert page(o)["current"]["published_by"] == "rel-pub"


def test_needs_admin_session(app):
    with admin_client(app) as c:
        assert c.get(f"{API}/admin/release").json()["code"] == "admin.session_expired"
        assert up(c, make_zip("0.3.0")).json()["code"] == "admin.session_expired"


# ---------------- 迁移升降 ----------------


def test_migration_down_and_up(tmp_path):
    db = "vco_test_mig_f187"
    url = f"postgresql+psycopg://vco:vco-dev-only@127.0.0.1:5432/{db}"
    subprocess.run(["dropdb", "--if-exists", db], check=True)
    subprocess.run(["createdb", "-O", "vco", db], check=True)
    env = {**os.environ, "VCO_DATABASE_URL": url, "VCO_RELEASE_DIR": str(tmp_path / "rel")}
    psql = lambda q: subprocess.run(["psql", "-d", db, "-v", "ON_ERROR_STOP=1", "-Atc", q], check=True, capture_output=True, text=True).stdout.strip()  # noqa: E731
    alembic = lambda *a: subprocess.run([sys.executable, "-m", "alembic", *a], cwd=ROOT, env=env, check=True, capture_output=True)  # noqa: E731
    exists = "select count(*) from information_schema.tables where table_schema = 'public' and table_name in ('extension_releases', 'release_state')"
    try:
        alembic("upgrade", "head")
        assert psql("select version, status, file_name, sha256 from extension_releases") == f"{INFO['version']}|published|vco-extension-{INFO['version']}.zip|{INFO['sha256']}"
        assert psql("select current_id, store_listed, version from release_state") == "rel_seed|f|1"
        assert (tmp_path / "rel" / f"vco-extension-{INFO['version']}.zip").read_bytes() == SEED_ZIP
        alembic("downgrade", "b4d6f8a0c2e5")
        assert psql(exists) == "0"
        assert (tmp_path / "rel" / f"vco-extension-{INFO['version']}.zip").exists()  # 降级不删文件
        alembic("upgrade", "head")
        assert psql("select count(*) from extension_releases") == "1"
        # 版本文件对不上时迁移停下
        alembic("downgrade", "b4d6f8a0c2e5")
        bad = tmp_path / "bad.json"
        bad.write_text(json.dumps({**INFO, "sha256": "0" * 64}))
        r = subprocess.run([sys.executable, "-m", "alembic", "upgrade", "head"], cwd=ROOT, env={**env, "VCO_EXTENSION_RELEASE_FILE": str(bad)}, capture_output=True, text=True)
        assert r.returncode != 0 and "校验码" in r.stderr
        assert psql(exists) == "0"
    finally:
        subprocess.run(["dropdb", "--if-exists", db], check=True)
