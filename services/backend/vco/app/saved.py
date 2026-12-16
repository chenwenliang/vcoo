"""说明书：docs/reference/api.md 3.5、3.10（改这里时同步更新）。越权与不存在同样回答 not_found（A17）；返回内容不含所有者的任何信息。"""

from __future__ import annotations

from pydantic import BaseModel, field_validator
from sqlalchemy import case, exists, func, or_, select
from sqlalchemy.orm import Session

from vco.app import sharing
from vco.app.common import audit
from vco.app.jobs import DomainInput, VideoMeta, job_view, version_source_kind
from vco.app.library import _cov_view, last_updated, version_coverage
from vco.app import videos
from vco.config import fake_model_provider, get_settings
from vco.domain.catalog import canonical_language_tag, domain_fingerprint, is_language_tag, is_undetermined
from vco.domain.coverage import missing, share_rank, shared_beats_own
from vco.domain.jobs import ACTIVE
from vco.errors import AppError
from vco.ids import new_id
from vco.models import Job, LibraryItem, ShareGrant, SourceCue, SubtitleVersion, TranslatedCue, Video


class MatchIn(BaseModel):
    video_id: str
    source_language: str = "auto"
    target_language: str
    domain: DomainInput

    @field_validator("source_language")
    @classmethod
    def _src(cls, v):
        if v == "auto":
            return v
        if not is_language_tag(v):
            raise ValueError("invalid language tag")
        # 按统一写法比（ISS-237）；und / mul 系等于没指定原文语言，和 auto 一样找（ISS-238，PLAN-038-v1 Q1 = A）
        return "auto" if is_undetermined(v) else canonical_language_tag(v)

    @field_validator("target_language")
    @classmethod
    def _tgt(cls, v):
        if not is_language_tag(v) or is_undetermined(v):
            raise ValueError("invalid language tag")
        return canonical_language_tag(v)


def _domain_hash(domain: DomainInput) -> str:
    if domain.id == "custom" and not (domain.custom_text or "").strip():
        raise AppError("request.invalid", "自定义领域需要描述", {"field": "domain.custom_text"})
    return domain_fingerprint(domain.id, domain.custom_text)


def _has_translation():
    return exists().where(TranslatedCue.version_id == SubtitleVersion.id, TranslatedCue.finalized.is_(True))


def _total_ms(db: Session, v: SubtitleVersion, viewer: str | None = None) -> int | None:
    """先用看的人自己那一项：与他资料库里显示的一致（审查低 5）。"""
    video = db.get(Video, v.video_id)
    if video is not None and video.duration_ms:
        return video.duration_ms
    q = select(LibraryItem.duration_ms).where(LibraryItem.subtitle_version_id == v.id, LibraryItem.duration_ms.is_not(None))
    mine = db.scalar(q.where(LibraryItem.owner_id == viewer).limit(1)) if viewer else None
    return mine if mine is not None else db.scalar(q.where(LibraryItem.share_grant_id.is_(None)).limit(1))


def _coverage(db: Session, v: SubtitleVersion, viewer: str | None = None):
    return version_coverage(db, v, _total_ms(db, v, viewer))[0]


def _my_item(db: Session, user_id: str, v: SubtitleVersion) -> str | None:
    return db.scalars(select(LibraryItem.id).where(LibraryItem.owner_id == user_id, LibraryItem.subtitle_version_id == v.id).order_by(LibraryItem.created_at)).first()


def version_view(db: Session, v: SubtitleVersion, viewer: str | None = None, cov=None) -> dict:
    """viewer：谁在看（来自共享时是拿到的人）。不含所有者的任何信息。"""
    viewer = viewer or v.owner_id
    total = 0
    if v.source_track_id is not None:
        total = db.scalar(select(func.count()).select_from(SourceCue).where(SourceCue.track_id == v.source_track_id)) or 0
    done = db.scalar(select(func.count()).select_from(TranslatedCue).where(TranslatedCue.version_id == v.id, TranslatedCue.finalized.is_(True))) or 0
    last = db.scalars(select(Job.status).where(Job.version_id == v.id).order_by(Job.created_at.desc()).limit(1)).first()
    meta = v.generation_metadata or {}
    cov = cov or _coverage(db, v, viewer)
    updated = last_updated(db, v) or v.created_at
    return {
        "id": v.id,
        "video_id": v.video_id,
        "status": v.status,
        "source_language": v.source_language,
        "target_language": v.target_language,
        "domain": {"id": v.domain_id, "custom_text": meta.get("domain_custom_text")},
        "created_at": v.created_at.isoformat(),
        "total_cues": max(total, done),
        "untranslated_cues": max(0, total - done),
        "refused_cues": min(int(meta.get("refused_cues", 0)), max(0, total - done)),
        "stopped": last == "cancelled",
        "simulated": bool(meta.get("simulated")),
        "library_item_id": _my_item(db, viewer, v),
        "source_kind": version_source_kind(db, v),
        "origin": "mine" if v.owner_id == viewer else "shared",
        "coverage": _cov_view(cov, max(total, done)),
        "missing": [[a, b] for a, b in missing(cov)],
        "updated_at": updated.isoformat(),
    }


def _granted(db: Session, user_id: str):
    return exists().where(ShareGrant.version_id == SubtitleVersion.id, ShareGrant.recipient_user_id == user_id)


def _best_shared(db: Session, user_id: str, req: MatchIn, dh: str) -> tuple[SubtitleVersion, object] | None:
    base = [
        SubtitleVersion.owner_id != user_id,
        SubtitleVersion.video_id == req.video_id,
        SubtitleVersion.target_language == req.target_language,
        SubtitleVersion.domain_hash == dh,
        SubtitleVersion.status.in_(("in_progress", "complete", "partial")),
        _has_translation(),
        SubtitleVersion.generation_metadata["simulated"].as_boolean().is_not(True),
    ]
    if req.source_language != "auto":
        base.append(SubtitleVersion.source_language == req.source_language)
    rows = select(SubtitleVersion).where(*base, or_(SubtitleVersion.sharing_enabled.is_(True), _granted(db, user_id)))
    # 只整理选出的那份的所有者（独立审查中 1：不再整理所有候选所有者）；整理后共享记号可能移到那个人的另一份上，所以再选一次
    settled: set[str] = set()
    while True:
        best = None
        for v in db.scalars(rows).all():
            cov = _coverage(db, v, user_id)
            updated = last_updated(db, v) or v.created_at
            key = share_rank(cov, int(updated.timestamp() * 1000), v.id)
            if best is None or key < best[0]:
                best = (key, v, cov)
        if best is None:
            return None
        owner = best[1].owner_id
        if owner in settled or not best[1].sharing_enabled:
            return best[1], best[2]
        settled.add(owner)
        sharing.regroup(db, owner, [req.video_id])
        db.expire_all()


def find_match(db: Session, user_id: str, req: MatchIn) -> dict:
    if db.get(Video, req.video_id) is None:
        raise AppError("not_found", details={"field": "video_id"})
    dh = _domain_hash(req.domain)
    active = db.scalars(select(Job).where(Job.owner_id == user_id, Job.video_id == req.video_id, Job.status.in_(ACTIVE)).order_by(Job.created_at.desc())).all()
    for job in active:
        snap = job.config_snapshot or {}
        v = db.get(SubtitleVersion, job.version_id)
        same_source = req.source_language == "auto" or snap.get("source_language") in (req.source_language, "auto")
        if v is not None and v.target_language == req.target_language and v.domain_hash == dh and same_source:
            return {"match": None, "active_job": job_view(db, job)}
    q = select(SubtitleVersion).where(
        SubtitleVersion.owner_id == user_id,
        SubtitleVersion.video_id == req.video_id,
        SubtitleVersion.target_language == req.target_language,
        SubtitleVersion.domain_hash == dh,
        SubtitleVersion.status.in_(("complete", "partial")),
        _has_translation(),
    )
    if not fake_model_provider(get_settings()):
        q = q.where(SubtitleVersion.generation_metadata["simulated"].as_boolean().is_not(True))
    if req.source_language != "auto":
        q = q.where(SubtitleVersion.source_language == req.source_language)
    q = q.order_by(case((SubtitleVersion.status == "complete", 0), else_=1), SubtitleVersion.created_at.desc(), SubtitleVersion.id.desc()).limit(1)
    found = db.scalars(q).first()
    own_cov = _coverage(db, found) if found else None
    shared = _best_shared(db, user_id, req, dh)
    if shared is not None and own_cov is not None and not shared_beats_own(shared[1], own_cov):
        shared = None
    return {
        "match": version_view(db, found, user_id, own_cov) if found else None,
        "shared": version_view(db, shared[0], user_id, shared[1]) if shared else None,
        "active_job": None,
    }


class ReuseIn(BaseModel):
    video_meta: VideoMeta = VideoMeta()


def _grant_item(db: Session, user_id: str, version_id: str) -> str | None:
    return db.scalar(
        select(LibraryItem.id).join(ShareGrant, ShareGrant.id == LibraryItem.share_grant_id).where(ShareGrant.recipient_user_id == user_id, ShareGrant.version_id == version_id, LibraryItem.owner_id == user_id)
    )


def reuse(db: Session, user_id: str, version_id: str, body: ReuseIn) -> dict:
    v = db.get(SubtitleVersion, version_id) if isinstance(version_id, str) and len(version_id) <= 40 else None
    if v is None or v.owner_id == user_id:
        raise AppError("not_found")
    item_id = _grant_item(db, user_id, v.id)
    if item_id is None:
        # 所有者在这个视频上一份共享的都没有：不加锁、不整理（独立审查低 2）
        flagged = select(SubtitleVersion.id).where(SubtitleVersion.owner_id == v.owner_id, SubtitleVersion.video_id == v.video_id, SubtitleVersion.sharing_enabled.is_(True))
        if db.scalar(select(exists(flagged))) is not True:
            raise AppError("not_found")
        v = sharing.lock_shared(db, v.id)
        meta = (v.generation_metadata or {}) if v is not None else {}
        if v is None or v.owner_id == user_id or meta.get("simulated") or not db.scalar(select(exists().where(TranslatedCue.version_id == v.id, TranslatedCue.finalized.is_(True)))):
            raise AppError("not_found")
        item_id = _grant_item(db, user_id, v.id)  # 等锁期间同一个人的另一次加载已经建好
        if item_id is None:
            g = ShareGrant(id=new_id("grt"), owner_user_id=v.owner_id, recipient_user_id=user_id, version_id=v.id)
            db.add(g)
            db.flush()
            m = body.video_meta
            item_id = new_id("lib")
            db.add(LibraryItem(id=item_id, owner_id=user_id, video_id=v.video_id, subtitle_version_id=v.id, share_grant_id=g.id, title=m.title, author=m.author, cover_url=m.cover_url, duration_ms=m.duration_ms))
            videos.remember_meta(db, v.video_id, m.title, m.cover_url)
            db.flush()
            audit(db, user_id, "sharing.reuse", item_id)  # 不记共享者
    return {"library_item_id": item_id, "version": version_view(db, v, user_id)}


def readable_video(db: Session, user_id: str, version_id: str) -> str | None:
    """这份字幕当前账户能读（自己的或有授权的）时返回它的视频编号，否则为空（与 read_version 同一判断；F18.1b 看字幕时长用）。"""
    v = db.get(SubtitleVersion, version_id) if isinstance(version_id, str) and len(version_id) <= 40 else None
    if v is None or (v.owner_id != user_id and _grant_item(db, user_id, v.id) is None):
        return None
    return v.video_id


def read_version(db: Session, user_id: str, version_id: str) -> dict:
    v = db.get(SubtitleVersion, version_id) if isinstance(version_id, str) and len(version_id) <= 40 else None
    if v is None or (v.owner_id != user_id and _grant_item(db, user_id, v.id) is None):
        raise AppError("not_found")
    video = db.get(Video, v.video_id)
    cues = db.scalars(select(TranslatedCue).where(TranslatedCue.version_id == v.id).order_by(TranslatedCue.start_ms, TranslatedCue.cue_id)).all()
    source = []
    if v.source_track_id is not None:
        source = [{"start_ms": c.start_ms, "end_ms": c.end_ms, "text": c.text} for c in db.scalars(select(SourceCue).where(SourceCue.track_id == v.source_track_id).order_by(SourceCue.start_ms, SourceCue.id)).all()]
    return {
        "version": version_view(db, v, user_id),
        "video": {"id": video.id, "platform": video.platform, "platform_video_id": video.platform_video_id, "canonical_url": video.canonical_url},
        "cues": [
            {"cue_id": c.cue_id, "revision": c.revision, "epoch": c.epoch, "start_ms": c.start_ms, "end_ms": c.end_ms, "source_text": c.source_text, "target_text": c.target_text, "finalized": c.finalized, "sentence_id": c.sentence_id}
            for c in cues
        ],
        "source": source,
    }
