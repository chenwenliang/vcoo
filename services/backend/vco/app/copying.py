"""说明书：docs/reference/api.md 3.8 `POST /jobs`“复制别人共享的字幕”（改这里时同步更新）。
只由 jobs._continue_shared 调用，和建任务在同一个事务里。不复制共享者的账户信息、用过的模型、用量、共享设置。"""

from __future__ import annotations

from sqlalchemy import or_, select
from sqlalchemy.orm import Session

from vco.app import sharing
from vco.app.audio import SAMPLE_RATE
from vco.app.common import audit, utcnow
from vco.app.deletion import _remove_shared
from vco.app.jobs import JobCreate, fits_request
from vco.app.library import PROCESSED
from vco.app.saved import _grant_item
from vco.app import videos
from vco.config import fake_model_provider, get_settings
from vco.errors import AppError
from vco.ids import new_id
from vco.models import AsrSegment, Job, LibraryItem, ShareGrant, SourceCue, SourceTrack, SubtitleVersion, TranslatedCue

# 识别段的帧号按 16 kHz 计（与录音处理一致，只用来满足记录格式；覆盖情况与接着做都按视频时间）
FRAMES_PER_MS = SAMPLE_RATE // 1000

# 只带领域描述和认出的原文语言（接着做时按同一语言识别）
COPIED_META = ("domain_custom_text", "asr_language", "asr_language_ms", "asr_language_locked", "asr_language_streak", "asr_language_last")


def lock_source(db: Session, user_id: str, version_id: str | None) -> SubtitleVersion:
    """调用方锁住后再查同一请求是否已建好任务（独立审查低 5）。"""
    v = db.get(SubtitleVersion, version_id) if isinstance(version_id, str) and len(version_id) <= 40 else None
    if v is None or v.owner_id == user_id:
        raise AppError("version.not_continuable")
    if _grant_item(db, user_id, v.id) is not None:
        v = sharing._lock(db, v.id)  # 已拿到过：撤销与否都能复制（Q2）；锁住，复制时内容一致
    else:
        v = sharing.lock_shared(db, v.id)
    if v is None or v.owner_id == user_id or v.status == "complete" or (v.generation_metadata or {}).get("simulated"):
        raise AppError("version.not_continuable")
    if db.scalar(select(TranslatedCue.id).where(TranslatedCue.version_id == v.id, TranslatedCue.finalized.is_(True)).limit(1)) is None:
        raise AppError("version.not_continuable")
    return v


def copy_shared(db: Session, user_id: str, req: JobCreate, domain_hash: str, src: SubtitleVersion) -> SubtitleVersion:
    """src：已由 lock_source 锁住并确认能复制的那一份"""
    if not fits_request(db, src, req, domain_hash):
        raise AppError("version.not_continuable")
    # 先读识别段、再读字幕行：识别段标为已识别和写原文句子在同一个事务里，这样处理过的时间不会多于复制到的句子。
    # 已识别但还没翻好的句子在接着做时翻译
    jobs = select(Job.id).where(Job.version_id == src.id)
    segs = db.scalars(
        select(AsrSegment).where(
            or_(AsrSegment.version_id == src.id, AsrSegment.job_id.in_(jobs)),
            AsrSegment.status.in_(PROCESSED),
            AsrSegment.media_start_ms.is_not(None),
            AsrSegment.media_end_ms.is_not(None),
        )
    ).all()
    seg_rows = [(s.epoch, s.start_frame, s.end_frame, s.media_start_ms, s.media_end_ms, s.status) for s in segs]
    track = db.get(SourceTrack, src.source_track_id) if src.source_track_id else None
    source_cues = db.scalars(select(SourceCue).where(SourceCue.track_id == track.id)).all() if track is not None else []
    if not seg_rows and track is not None and track.source_type == "asr":
        # 早先转为平台公共字幕时已处理时间的记录随任务删掉了（F10.5，用户 2026-10-16 选“转公共时保留记录”之前）：
        # 按已有原文句子的时间推算，句子之间没人说话的地方仍算缺口（接着做时会再识别那一小段）
        seg_rows = [(0, c.start_ms * FRAMES_PER_MS, c.end_ms * FRAMES_PER_MS, c.start_ms, c.end_ms, "done") for c in source_cues]
    cues = db.scalars(select(TranslatedCue).where(TranslatedCue.version_id == src.id, TranslatedCue.finalized.is_(True))).all()

    meta = {k: v for k, v in (src.generation_metadata or {}).items() if k in COPIED_META}
    meta["copied_from_share"] = src.id
    if fake_model_provider(get_settings()):
        meta["simulated"] = True  # 与新建字幕相同：模拟模式下接着做出来的是模拟内容
    copy = SubtitleVersion(
        id=new_id("sub"),
        owner_id=user_id,
        video_id=src.video_id,
        source_language=src.source_language,
        target_language=src.target_language,
        domain_id=src.domain_id,
        domain_hash=src.domain_hash,
        status="partial",
        generation_metadata=meta,
    )
    db.add(copy)
    db.flush()
    if track is not None:
        evidence = {k: v for k, v in (track.origin_evidence or {}).items() if k not in ("job_id", "punct")}  # 不带共享者的任务编号与补标点状态（含占用，M4.6 独立审查低 3）
        nt = SourceTrack(id=new_id("trk"), owner_id=user_id, video_id=track.video_id, source_type=track.source_type, language=track.language, origin_evidence=evidence, coverage=track.coverage, revision=track.revision)
        db.add(nt)
        db.flush()
        db.add_all([SourceCue(track_id=nt.id, cue_id=c.cue_id, start_ms=c.start_ms, end_ms=c.end_ms, text=c.text, language=c.language, timing_quality=c.timing_quality) for c in source_cues])
        copy.source_track_id = nt.id
    now = utcnow()
    db.add_all(
        [
            TranslatedCue(version_id=copy.id, cue_id=c.cue_id, revision=c.revision, epoch=c.epoch, start_ms=c.start_ms, end_ms=c.end_ms, source_text=c.source_text, target_text=c.target_text, finalized=True, sentence_id=c.sentence_id, updated_at=now)
            for c in cues
        ]
    )
    db.add_all([AsrSegment(job_id=None, version_id=copy.id, epoch=e, start_frame=a, end_frame=b, media_start_ms=ms, media_end_ms=me, status=st) for e, a, b, ms, me, st in seg_rows])
    m = req.video_meta
    item_id = new_id("lib")
    db.add(LibraryItem(id=item_id, owner_id=user_id, video_id=copy.video_id, subtitle_version_id=copy.id, title=m.title, author=m.author, cover_url=m.cover_url, duration_ms=m.duration_ms))
    videos.remember_meta(db, copy.video_id, m.title, m.cover_url)
    # Q1：原来“只看已有的部分”拿到的那一项随之移除。先按编号锁条目、再锁授权，与网站移除那一项（deletion._lock_items）同一顺序（独立审查低 6）
    olds = select(LibraryItem.id).join(ShareGrant, ShareGrant.id == LibraryItem.share_grant_id).where(LibraryItem.owner_id == user_id, ShareGrant.recipient_user_id == user_id, ShareGrant.version_id == src.id)
    for old in db.scalars(select(LibraryItem).where(LibraryItem.id.in_(olds)).order_by(LibraryItem.id).with_for_update().execution_options(populate_existing=True)).all():
        _remove_shared(db, old)
    db.flush()
    audit(db, user_id, "sharing.copy", item_id)  # 不记共享者
    return copy
