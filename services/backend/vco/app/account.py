"""说明书：docs/reference/api.md 第二节、3.11 `POST /watch-progress`（改这里时同步更新）。"""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field, field_validator
from sqlalchemy import select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from vco.app import deletion
from vco.app.auth import revoke_all_sessions
from vco.app.common import audit, utcnow
from vco.domain.catalog import DOMAINS, canonical_language_tag, is_language_tag, is_undetermined
from vco.domain.legal import LEGAL_VERSION
from vco.domain.jobs import ACTIVE
from vco.errors import AppError
from vco.ids import new_id
from vco.models import AuthIdentity, Job, LibraryItem, User, Video, WatchProgress


class OverlayStyle(BaseModel):
    font_scale: float = Field(1.0, ge=0.6, le=2.0)
    width_pct: int = Field(100, ge=40, le=100)
    opacity_pct: int = Field(100, ge=20, le=100)
    offset_ms: int = Field(0, ge=-10_000, le=10_000)


class Preferences(BaseModel):
    ui_language: Literal["zh", "en", "ja"] | None = None
    default_target_language: str | None = None
    default_domain: str | None = None
    default_bilingual: bool | None = None
    overlay_styles: dict[Literal["youtube", "x"], OverlayStyle] | None = None
    subtitle_buffering: bool | None = None

    @field_validator("default_target_language")
    @classmethod
    def _lang(cls, v):
        if v is not None and (not is_language_tag(v) or is_undetermined(v)):
            raise ValueError("invalid language tag")
        return None if v is None else canonical_language_tag(v)  # 读取时旧的非统一写法也按统一写法回答（ISS-237）

    @field_validator("default_domain")
    @classmethod
    def _domain(cls, v):
        if v is not None and v not in DOMAINS:
            raise ValueError("invalid domain")
        return v


def get_user(db: Session, user_id: str) -> User:
    u = db.get(User, user_id)
    if u is None:
        raise AppError("auth.required")
    return u


def me_view(db: Session, user_id: str) -> dict:
    u = get_user(db, user_id)
    idents = db.scalars(select(AuthIdentity).where(AuthIdentity.user_id == user_id).order_by(AuthIdentity.created_at)).all()
    return {
        "id": u.id,
        "email": u.email,
        "created_at": u.created_at.isoformat(),
        "identities": [{"id": i.id, "provider": i.provider, "email": i.email} for i in idents],
        "preferences": Preferences.model_validate(u.preferences or {}).model_dump(exclude_none=True),
        "terms": {"accepted_version": u.terms_version, "current_version": LEGAL_VERSION},
        "must_change_password": u.must_change_password,
    }


def accept_terms(db: Session, user_id: str, version: str) -> dict:
    if version != LEGAL_VERSION:
        raise AppError("terms.version_outdated", details={"current_version": LEGAL_VERSION})
    u = db.get(User, user_id, with_for_update=True)  # 两个标签页同时同意时排队，第二个看到已同意
    if u is None:
        raise AppError("auth.required")
    if u.terms_version != version:
        u.terms_version = version
        u.terms_accepted_at = utcnow()
        audit(db, user_id, "account.terms_accept", version)
    return me_view(db, user_id)


def update_preferences(db: Session, user_id: str, patch: Preferences) -> dict:
    u = db.get(User, user_id, with_for_update=True)
    if u is None:
        raise AppError("auth.required")
    merged = dict(u.preferences or {})
    data = patch.model_dump(exclude_unset=True, mode="json")
    if "overlay_styles" in data and data["overlay_styles"] is not None:
        styles = dict(merged.get("overlay_styles") or {})
        styles.update(data.pop("overlay_styles"))
        merged["overlay_styles"] = styles
    for k, v in data.items():
        if v is None:
            merged.pop(k, None)
        else:
            merged[k] = v
    u.preferences = Preferences.model_validate(merged).model_dump(exclude_none=True, mode="json")
    return u.preferences


def delete_account(db: Session, user_id: str) -> None:
    revoke_all_sessions(db, user_id, "account_deleted")
    db.execute(update(Job).where(Job.owner_id == user_id, Job.status.in_(ACTIVE)).values(status="cancelled", finished_at=utcnow()))
    deletion.release_account(db, user_id)
    audit(db, user_id, "account.delete", user_id)
    u = db.get(User, user_id)
    if u is not None:
        db.delete(u)


# ---------------- 观看位置与“上次看到” ----------------


def report_watch_progress(db: Session, user_id: str, video_id: str, position_ms: int, library_item_id: str | None) -> None:
    if position_ms < 0:
        raise AppError("request.invalid", "position_ms 不能为负")
    if db.get(Video, video_id) is None:
        raise AppError("not_found")
    if library_item_id is not None:
        item = db.get(LibraryItem, library_item_id)
        if item is None or item.owner_id != user_id or item.video_id != video_id:
            raise AppError("not_found")
    stmt = insert(WatchProgress).values(
        id=new_id("wp"), owner_id=user_id, video_id=video_id, library_item_id=library_item_id, position_ms=position_ms, updated_at=utcnow()
    )
    stmt = stmt.on_conflict_do_update(
        index_elements=["owner_id", "video_id"],
        set_={"position_ms": stmt.excluded.position_ms, "library_item_id": stmt.excluded.library_item_id, "updated_at": stmt.excluded.updated_at},
    )
    db.execute(stmt)


def last_watched(db: Session, user_id: str) -> dict | None:
    wp = db.scalars(select(WatchProgress).where(WatchProgress.owner_id == user_id).order_by(WatchProgress.updated_at.desc()).limit(1)).first()
    if wp is None:
        return None
    v = db.get(Video, wp.video_id)
    item = db.get(LibraryItem, wp.library_item_id) if wp.library_item_id else None
    return {
        "video": {"id": v.id, "platform": v.platform, "platform_video_id": v.platform_video_id, "canonical_url": v.canonical_url},
        "position_ms": wp.position_ms,
        "updated_at": wp.updated_at.isoformat(),
        "library_item": {"id": item.id, "title": item.title, "subtitle_version_id": item.subtitle_version_id} if item else None,
    }

