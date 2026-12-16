"""说明书：docs/reference/api-admin-ops.md 7.3（改这里时同步更新）。

删除的加锁顺序与用户删除（deletion._lock_items）、共享整理（sharing._move → _move_grants）同一方向，改时一起看（审查中-1）。
"""

from __future__ import annotations

from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from sqlalchemy import and_, func, or_, select
from sqlalchemy.orm import Session

from vco.app.admin import AdminPrincipal, audit
from vco.app.admin_users import month_start
from vco.app.common import utcnow
from vco.app.deletion import PLATFORM_USER_ID, _clear_jobs, drop_unused_tracks
from vco.app.library import _detected, _like, _text_hit, version_coverage
from vco.config import Settings
from vco.errors import AppError
from vco.models import DailyLoad, LibraryItem, SentenceEdit, ShareGrant, SourceCue, SubtitleVersion, TranslatedCue, User, Video

KINDS = ("private", "shared", "public")
OTHERS_LOADS = ("shared", "public")


def _ok_id(x) -> bool:
    return isinstance(x, str) and 0 < len(x) <= 40


def week_start(settings: Settings, now: datetime) -> datetime:
    tz = ZoneInfo(settings.stats_timezone)
    local = now.astimezone(tz)
    d = local.date() - timedelta(days=local.weekday())
    return datetime(d.year, d.month, d.day, tzinfo=tz)


def _kind_clause(kind: str):
    if kind == "public":
        return SubtitleVersion.owner_id == PLATFORM_USER_ID
    if kind == "shared":
        return and_(SubtitleVersion.owner_id != PLATFORM_USER_ID, SubtitleVersion.sharing_enabled.is_(True))
    return and_(SubtitleVersion.owner_id != PLATFORM_USER_ID, SubtitleVersion.sharing_enabled.is_(False))


def _kind_of(v: SubtitleVersion) -> str:
    if v.owner_id == PLATFORM_USER_ID:
        return "public"
    return "shared" if v.sharing_enabled else "private"


def _updated_expr():
    cue = select(func.max(TranslatedCue.updated_at)).where(TranslatedCue.version_id == SubtitleVersion.id).scalar_subquery()
    edit = select(func.max(SentenceEdit.updated_at)).where(SentenceEdit.version_id == SubtitleVersion.id).scalar_subquery()
    return func.coalesce(func.greatest(cue, edit, SubtitleVersion.content_updated_at), SubtitleVersion.created_at)


def _duration(db: Session, video: Video) -> int | None:
    if video.duration_ms:
        return video.duration_ms
    return db.scalar(select(func.max(LibraryItem.duration_ms)).where(LibraryItem.video_id == video.id))


def _video_view(db: Session, v: Video) -> dict:
    return {
        "id": v.id,
        "platform": v.platform,
        "canonical_url": v.canonical_url,
        "title": v.title or "",
        "cover_url": v.cover_url,
        "duration_ms": _duration(db, v),
    }


def list_videos(db: Session, tab: str, q: str | None, kind: str | None, done: str | None, owner: str | None, page: int, page_size: int) -> dict:
    conds = []
    if tab == "public":
        conds.append(_kind_clause("public"))
    elif kind:
        conds.append(_kind_clause(kind))
    if owner:
        conds.append(SubtitleVersion.owner_id == owner)
    if q and q.strip():
        pattern = _like(q.strip())
        hits = select(SubtitleVersion.video_id).where(_text_hit(pattern), *conds)
        conds.append(
            or_(
                Video.title.ilike(pattern, escape="\\"),
                Video.id.ilike(pattern, escape="\\"),
                Video.canonical_url.ilike(pattern, escape="\\"),
                Video.platform_video_id.ilike(pattern, escape="\\"),
                SubtitleVersion.video_id.in_(hits),
            )
        )
    upd = func.max(_updated_expr())
    pub = func.max(SubtitleVersion.public_at)
    complete = func.bool_or(SubtitleVersion.status == "complete")
    grouped = select(SubtitleVersion.video_id, func.count().label("n"), func.array_agg(SubtitleVersion.id).label("ids"), complete.label("complete"), upd.label("updated"), pub.label("public_at")).join(Video, Video.id == SubtitleVersion.video_id).where(*conds).group_by(SubtitleVersion.video_id)
    if done == "complete":
        grouped = grouped.having(complete.is_(True))
    elif done == "partial":
        grouped = grouped.having(complete.is_(False))
    sub = grouped.subquery()
    total = db.scalar(select(func.count()).select_from(sub)) or 0
    order = [sub.c.public_at.desc().nulls_last(), sub.c.updated.desc()] if tab == "public" else [sub.c.updated.desc()]
    rows = db.execute(select(sub).order_by(*order, sub.c.video_id).offset((page - 1) * page_size).limit(page_size)).all()
    vids = {v.id: v for v in db.scalars(select(Video).where(Video.id.in_([r.video_id for r in rows]))).all()}
    items = [{"video": _video_view(db, vids[r.video_id]), "versions": r.n, "version_ids": sorted(r.ids), "complete": bool(r.complete), "updated_at": r.updated, "public_at": r.public_at} for r in rows]
    owner_email = db.scalar(select(User.email).where(User.id == owner)) if owner else None
    return {"items": items, "total": total, "page": page, "page_size": page_size, "owner_email": owner_email}


def public_stats(db: Session, settings: Settings) -> dict:
    now = utcnow()
    is_pub = SubtitleVersion.owner_id == PLATFORM_USER_ID
    total, videos = db.execute(select(func.count(), func.count(func.distinct(SubtitleVersion.video_id))).where(is_pub)).one()
    week = db.scalar(select(func.count()).where(is_pub, SubtitleVersion.public_at >= week_start(settings, now))) or 0
    month = db.scalar(select(func.count()).where(is_pub, SubtitleVersion.public_at >= month_start(settings, now))) or 0
    loads = db.scalar(select(func.count()).select_from(DailyLoad).where(DailyLoad.kind.in_(OTHERS_LOADS), DailyLoad.version_id.in_(select(SubtitleVersion.id).where(is_pub)))) or 0
    return {"total": total, "videos": videos, "week": week, "month": month, "loads": loads}


def loads_since(db: Session):
    return db.scalar(select(func.min(DailyLoad.day)))


def _loads(db: Session, ids: list[str]) -> dict[str, int]:
    if not ids:
        return {}
    rows = db.execute(select(DailyLoad.version_id, func.count()).where(DailyLoad.version_id.in_(ids), DailyLoad.kind.in_(OTHERS_LOADS)).group_by(DailyLoad.version_id)).all()
    return dict(rows)


def _version_row(db: Session, v: SubtitleVersion, video: Video, total_ms: int | None, owner_email: str | None, loads: int, updated: datetime) -> dict:
    cov, _, _ = version_coverage(db, v, total_ms)
    meta = v.generation_metadata or {}
    return {
        "id": v.id,
        "video_id": v.video_id,
        "source_language": v.source_language,
        "detected_source_language": _detected(meta) if v.source_language == "und" else None,
        "target_language": v.target_language,
        "owner_id": None if v.owner_id == PLATFORM_USER_ID else v.owner_id,
        "owner_email": None if v.owner_id == PLATFORM_USER_ID else owner_email,
        "kind": _kind_of(v),
        "status": v.status,
        "percent": 100 if cov.complete else cov.percent,
        "loads": loads,
        "updated_at": updated,
        "public_at": v.public_at,
        "created_at": v.created_at,
    }


def _rows(db: Session, versions: list[SubtitleVersion], video: Video, upd: dict[str, datetime]) -> list[dict]:
    ids = [v.id for v in versions]
    emails = dict(db.execute(select(User.id, User.email).where(User.id.in_({v.owner_id for v in versions}))).all()) if ids else {}
    loads = _loads(db, ids)
    total = _duration(db, video)
    return [_version_row(db, v, video, total, emails.get(v.owner_id), loads.get(v.id, 0), upd[v.id]) for v in versions]


def video_detail(db: Session, video_id: str, page: int, page_size: int) -> dict:
    """分页：一个视频可能有很多人的字幕，完整度要逐份算，不能一次全算。"""
    video = db.get(Video, video_id) if _ok_id(video_id) else None
    if video is None:
        raise AppError("not_found")
    total = db.scalar(select(func.count()).select_from(SubtitleVersion).where(SubtitleVersion.video_id == video.id)) or 0
    if not total:
        raise AppError("not_found")
    upd = _updated_expr().label("u")
    rows = db.execute(select(SubtitleVersion, upd).where(SubtitleVersion.video_id == video.id).order_by(upd.desc(), SubtitleVersion.id.desc()).offset((page - 1) * page_size).limit(page_size)).all()
    versions = [v for v, _ in rows]
    return {"video": _video_view(db, video), "versions": _rows(db, versions, video, {v.id: u for v, u in rows}), "total": total, "page": page, "page_size": page_size}


def _get_version(db: Session, version_id: str) -> SubtitleVersion:
    v = db.get(SubtitleVersion, version_id) if _ok_id(version_id) else None
    if v is None:
        raise AppError("not_found")
    return v


def _label(db: Session, v: SubtitleVersion, video: Video | None) -> str:
    src = v.source_language if v.source_language != "und" else (_detected(v.generation_metadata or {}) or "auto")
    owner = "VCO" if v.owner_id == PLATFORM_USER_ID else (db.scalar(select(User.email).where(User.id == v.owner_id)) or v.owner_id)
    title = (video.title if video and video.title else v.video_id)
    return f"{title} ({src} → {v.target_language}) · {owner}"


def version_detail(db: Session, p: AdminPrincipal, version_id: str) -> dict:
    v = _get_version(db, version_id)
    video = db.get(Video, v.video_id)
    upd = db.scalar(select(_updated_expr()).where(SubtitleVersion.id == v.id))
    row = _rows(db, [v], video, {v.id: upd})[0]
    audit(db, p.admin, "content_view", "subtitle", v.id, _label(db, v, video))
    return {"video": _video_view(db, video), "version": row, "lines": _line_count(db, v)}


def _line_count(db: Session, v: SubtitleVersion) -> int:
    if v.source_track_id is not None:
        return db.scalar(select(func.count()).select_from(SourceCue).where(SourceCue.track_id == v.source_track_id)) or 0
    return db.scalar(select(func.count()).select_from(TranslatedCue).where(TranslatedCue.version_id == v.id)) or 0


def version_lines(db: Session, settings: Settings, version_id: str, offset: int) -> dict:
    v = _get_version(db, version_id)
    n = settings.admin_content_cues_page
    if v.source_track_id is not None:
        q = (
            select(SourceCue.start_ms, SourceCue.end_ms, SourceCue.text, TranslatedCue.target_text, TranslatedCue.finalized)
            .outerjoin(TranslatedCue, and_(TranslatedCue.version_id == v.id, TranslatedCue.cue_id == SourceCue.cue_id))
            .where(SourceCue.track_id == v.source_track_id)
            .order_by(SourceCue.start_ms, SourceCue.id)
        )
    else:
        q = select(TranslatedCue.start_ms, TranslatedCue.end_ms, TranslatedCue.source_text, TranslatedCue.target_text, TranslatedCue.finalized).where(TranslatedCue.version_id == v.id).order_by(TranslatedCue.start_ms, TranslatedCue.cue_id)
    rows = db.execute(q.offset(offset).limit(n)).all()
    lines = [{"start_ms": s, "end_ms": e, "source_text": src, "target_text": (tgt if fin else "") or ""} for s, e, src, tgt, fin in rows]
    return {"lines": lines, "offset": offset, "total": _line_count(db, v)}


def delete_versions(db: Session, settings: Settings, p: AdminPrincipal, ids: list[str]) -> dict:
    wanted = sorted({x for x in ids if _ok_id(x)})
    if not wanted or len(wanted) > settings.admin_content_delete_max:
        raise AppError("request.invalid", details={"field": "ids"})
    db.scalars(select(LibraryItem.id).where(LibraryItem.subtitle_version_id.in_(wanted), LibraryItem.share_grant_id.is_(None)).order_by(LibraryItem.id).with_for_update()).all()
    deleted = 0
    tracks: set[str] = set()
    for vid in wanted:
        v = db.get(SubtitleVersion, vid)
        if v is None:
            continue
        video = db.get(Video, v.video_id)
        label = _label(db, v, video)
        _clear_jobs(db, v)
        v = db.scalars(select(SubtitleVersion).where(SubtitleVersion.id == vid).with_for_update().execution_options(populate_existing=True)).first()
        if v is None:
            continue
        db.scalars(select(LibraryItem.id).where(LibraryItem.subtitle_version_id == vid, LibraryItem.share_grant_id.is_not(None)).order_by(LibraryItem.id).with_for_update()).all()
        db.scalars(select(ShareGrant.id).where(ShareGrant.version_id == vid).order_by(ShareGrant.id).with_for_update()).all()
        if v.source_track_id is not None:
            tracks.add(v.source_track_id)
        db.delete(v)
        db.flush()
        audit(db, p.admin, "content_delete", "subtitle", vid, label)
        deleted += 1
    drop_unused_tracks(db, tracks)
    if deleted == 0:
        raise AppError("not_found")
    db.flush()
    return {"deleted": deleted, "missing": len(wanted) - deleted}
