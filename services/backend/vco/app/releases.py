"""说明书：docs/reference/api-admin-ops.md 7.9；网站与插件读的当前版本、下载见 api.md 5.6（改这里时同步更新）。

给用户的安装包每次都按记录核对大小与校验码，不对就回“安装包不可用”，不给错包。
"""

from __future__ import annotations

import hashlib
import os
import tempfile
from datetime import timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

from sqlalchemy import delete, func, select, text
from sqlalchemy.orm import Session

from vco.app.admin import AdminPrincipal, audit
from vco.app.common import utcnow
from vco.config import Settings
from vco.domain import release as rules
from vco.errors import AppError
from vco.ids import new_id
from vco.models import ExtensionDownload, ExtensionRelease, ReleaseState

_LOCK = 0x5643_F187  # 数据库锁编号，不能和别的锁重复
PENDING = "pending"
_BACKEND = Path(__file__).resolve().parents[2]  # services/backend


def root(settings: Settings) -> Path:
    """相对路径从 services/backend 算起。"""
    p = Path(settings.release_dir)
    return p if p.is_absolute() else _BACKEND / p


def _write(path: Path, data: bytes) -> None:
    """先写同一文件夹里的临时文件再改名：要么是完整的新文件，要么还是原来的。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".tmp-", suffix=".zip")
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


def _unlink(path: Path) -> None:
    try:
        path.unlink(missing_ok=True)
    except OSError:
        pass  # 删不掉的留给维护清理


def _intact(settings: Settings, row: ExtensionRelease) -> bytes | None:
    try:
        data = (root(settings) / row.file_name).read_bytes()
    except OSError:
        return None
    if len(data) != row.size_bytes or hashlib.sha256(data).hexdigest() != row.sha256:
        return None
    return data


def _state(db: Session, lock: bool = False) -> ReleaseState:
    if lock:
        db.execute(text("select pg_advisory_xact_lock(:k)"), {"k": _LOCK})
    row = db.get(ReleaseState, 1, with_for_update=lock, populate_existing=lock)
    if row is None:  # 只在测试清空数据后出现：补建没有当前版本的那一行
        row = ReleaseState(id=1, version=1)
        db.add(row)
        db.flush()
    return row


def _published(db: Session) -> list[ExtensionRelease]:
    return list(db.scalars(select(ExtensionRelease).where(ExtensionRelease.status == "published").order_by(ExtensionRelease.published_at.desc(), ExtensionRelease.uploaded_at.desc())))


def _date(settings: Settings, row: ExtensionRelease) -> str:
    return row.published_at.astimezone(ZoneInfo(settings.stats_timezone)).date().isoformat() if row.published_at else ""


def _invalid(e: rules.PackageInvalid) -> AppError:
    return AppError("admin.release_invalid", details={"reason": e.reason, **e.params})


# ---------------- 后台 ----------------


def view(db: Session, settings: Settings) -> dict:
    state = _state(db)
    rows = _published(db)
    counts = dict(db.execute(select(ExtensionDownload.version, func.count()).group_by(ExtensionDownload.version)).all())
    current = next((r for r in rows if r.id == state.current_id), None)

    def out(r: ExtensionRelease) -> dict:
        return {
            "version": r.version,
            "date": _date(settings, r),
            "size_bytes": r.size_bytes,
            "sha256": r.sha256,
            "downloads": counts.get(r.version, 0),
            "notes": r.notes or {},
            "current": r.id == state.current_id,
            "published_by": r.published_by,
        }

    return {
        "current": out(current) if current else None,
        "current_file_ok": current is not None and _intact(settings, current) is not None,
        "history": [out(r) for r in rows],
        "version": state.version,
        "rules": {"max_mb": settings.release_upload_max_mb, "notes_max": rules.NOTES_MAX, "pending_hours": settings.release_pending_hours},
    }


def upload(db: Session, p: AdminPrincipal, settings: Settings, data: bytes) -> dict:
    state = _state(db)
    rows = _published(db)
    current = next((r.version for r in rows if r.id == state.current_id), None)
    try:
        pkg = rules.check_package(data, max_bytes=settings.release_upload_max_mb * 1024 * 1024, current=current, published=[r.version for r in rows], web_origin=settings.web_origin)
    except rules.PackageInvalid as e:
        raise _invalid(e) from None
    upload_id = new_id("rel")
    name = f"{PENDING}/{upload_id}.zip"
    try:
        _write(root(settings) / name, data)
    except OSError as e:
        raise AppError("admin.release_store_failed") from e
    db.add(ExtensionRelease(id=upload_id, version=pkg.version, status="pending", file_name=name, size_bytes=pkg.size_bytes, sha256=pkg.sha256, server_origin=pkg.server_origin, uploaded_by=p.admin.account))
    db.flush()
    return {"upload_id": upload_id, "version": pkg.version, "size_bytes": pkg.size_bytes, "sha256": pkg.sha256, "current_version": current}


def _pending(db: Session, upload_id: str) -> ExtensionRelease:
    row = db.get(ExtensionRelease, upload_id, with_for_update=True)
    if row is None or row.status != "pending":
        raise AppError("not_found")
    return row


def publish(db: Session, p: AdminPrincipal, settings: Settings, upload_id: str, notes: dict, version: int) -> dict:
    clean = rules.clean_notes(notes)
    if clean is None:
        raise AppError("request.invalid", details={"field": "notes"})
    state = _state(db, lock=True)
    if state.version != version:
        raise AppError("admin.conflict")
    row = _pending(db, upload_id)
    rows = _published(db)
    if any(r.version == row.version for r in rows):
        raise AppError("admin.release_invalid", details={"reason": "published", "v": row.version})
    current = next((r.version for r in rows if r.id == state.current_id), None)
    top = rules.highest([r.version for r in rows])
    if current is not None and not rules.newer(row.version, current):
        raise AppError("admin.release_invalid", details={"reason": "not_newer", "v": row.version, "c": current})
    if top is not None and not rules.newer(row.version, top):
        raise AppError("admin.release_invalid", details={"reason": "used_before", "v": row.version, "m": top})
    data = _intact(settings, row)
    if data is None:
        raise AppError("not_found")
    pending_file = root(settings) / row.file_name
    final = rules.file_name(row.version)
    try:
        _write(root(settings) / final, data)
    except OSError as e:
        raise AppError("admin.release_store_failed") from e
    now = utcnow()
    row.status, row.file_name, row.notes, row.published_by, row.published_at = "published", final, clean, p.admin.account, now
    state.current_id = row.id
    state.version += 1
    state.updated_at, state.updated_by = now, p.admin.account
    audit(db, p.admin, "release_publish", "release", row.id, row.version)
    db.flush()
    db.commit()  # 先提交，再删待发布的那份；提交失败时待发布文件还在
    _unlink(pending_file)
    return view(db, settings)


def cancel(db: Session, p: AdminPrincipal, settings: Settings, upload_id: str) -> None:
    row = _pending(db, upload_id)
    path = root(settings) / row.file_name
    db.delete(row)
    db.flush()
    db.commit()
    _unlink(path)


def rollback(db: Session, p: AdminPrincipal, settings: Settings, target: str, version: int) -> dict:
    state = _state(db, lock=True)
    if state.version != version:
        raise AppError("admin.conflict")
    row = db.scalars(select(ExtensionRelease).where(ExtensionRelease.status == "published", ExtensionRelease.version == target)).first()
    if row is None:
        raise AppError("not_found")
    if row.id == state.current_id:
        raise AppError("admin.conflict")
    if _intact(settings, row) is None:
        raise AppError("admin.release_invalid", details={"reason": "file_missing", "v": target})
    old = db.get(ExtensionRelease, state.current_id) if state.current_id else None
    state.current_id = row.id
    state.version += 1
    state.updated_at, state.updated_by = utcnow(), p.admin.account
    audit(db, p.admin, "release_rollback", "release", row.id, f"{old.version} → {row.version}" if old else row.version)
    db.flush()
    return view(db, settings)


# ---------------- 网站与插件 ----------------


def download_path(version: str) -> str:
    return f"/api/v1/extension/files/{rules.file_name(version)}"


def latest(db: Session, settings: Settings) -> dict:
    state = db.get(ReleaseState, 1)
    row = db.get(ExtensionRelease, state.current_id) if state is not None and state.current_id else None
    if row is None:
        raise AppError("service.unavailable", "版本信息不可用")
    return {
        "version": row.version,
        "date": _date(settings, row),
        "size_bytes": row.size_bytes,
        "download_url": download_path(row.version),
        "sha256": row.sha256,
        "notes": row.notes or {},
        "store_listed": state.store_listed,
        "store_url": state.store_url,
    }


def current_intact(db: Session, settings: Settings) -> dict:
    """下载前用：文件不完好时不计数、不跳转（审查中-2）。"""
    data = latest(db, settings)
    row = db.scalars(select(ExtensionRelease).where(ExtensionRelease.status == "published", ExtensionRelease.version == data["version"])).first()
    if row is None or _intact(settings, row) is None:
        raise AppError("service.unavailable", "安装包不可用")
    return data


def package(db: Session, settings: Settings, name: str) -> bytes:
    row = db.scalars(select(ExtensionRelease).where(ExtensionRelease.status == "published", ExtensionRelease.file_name == name)).first()
    if row is None:
        raise AppError("not_found")
    data = _intact(settings, row)
    if data is None:
        raise AppError("service.unavailable", "安装包不可用")
    return data


# ---------------- 维护清理（处理程序） ----------------


def purge(db: Session, settings: Settings) -> int:
    cutoff = utcnow() - timedelta(hours=settings.release_pending_hours)
    rows = list(db.scalars(select(ExtensionRelease).where(ExtensionRelease.status == "pending", ExtensionRelease.uploaded_at < cutoff)))
    names = [r.file_name for r in rows]
    deleted = 0
    if rows:
        # 删除时再确认仍是过期的待发布（这一瞬间被发布的不删，审查低-1）
        deleted = db.execute(delete(ExtensionRelease).where(ExtensionRelease.id.in_([r.id for r in rows]), ExtensionRelease.status == "pending", ExtensionRelease.uploaded_at < cutoff)).rowcount
        db.commit()
    for name in names:
        _unlink(root(settings) / name)
    keep = set(db.scalars(select(ExtensionRelease.file_name).where(ExtensionRelease.status == "pending")))
    for folder, only_tmp in ((root(settings) / PENDING, False), (root(settings), True)):
        if not folder.is_dir():
            continue
        for f in folder.iterdir():
            if not f.is_file() or (only_tmp and not f.name.startswith(".tmp-")):
                continue  # 发布过的包从不自动删除
            try:
                old = f.stat().st_mtime < cutoff.timestamp()
            except OSError:
                continue
            if old and f"{PENDING}/{f.name}" not in keep:
                _unlink(f)
    return deleted
