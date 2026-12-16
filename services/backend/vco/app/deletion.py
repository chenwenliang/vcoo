"""说明书：docs/reference/api.md 4.9（改这里时同步更新）。锁的顺序：先任务（还没结束的，停任务时同时锁字幕）、再工作项、识别段、字幕，最后原文轨道。
和处理程序不完全同序：处理程序准备识别、要记缺口时，以及维护清理时，可能和删除互等（ISS-233 实测）；转为公共时移交原文（_take_track）
在逐份处理中就锁原文，几份一起删又碰上处理程序时也可能互等（ISS-212）。用户删除由互等重做接住；管理后台删除、删除账户不重做（用户决定不改）。"""

from __future__ import annotations

from sqlalchemy import delete, exists, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from vco.app import audio
from vco.app.common import audit, utcnow
from vco.app.jobs import transition
from vco.app.library import PROCESSED, _translated, counts, same_key
from vco.domain.jobs import TERMINAL
from vco.errors import AppError
from vco.ids import new_id
from vco.models import AsrSegment, Job, LibraryItem, SentenceEdit, ShareGrant, SourceCue, SourceTrack, SubtitleVersion, User, WorkItem

# 平台公共字幕的所有者；没有登录方式，不能登录
PLATFORM_USER_ID = "usr_platform"
# 转为公共时去掉，不留与本人配置有关的信息（copied_from_share：F11.3 独立审查低 7）
PERSONAL_META = ("translation_model", "translation_models", "asr_model", "asr_models", "asr_failed_reasons", "copied_from_share")


def ensure_platform(db: Session) -> None:
    db.execute(insert(User).values(id=PLATFORM_USER_ID, email=None, preferences={}).on_conflict_do_nothing(index_elements=["id"]))


def _has_content(db: Session, v: SubtitleVersion) -> bool:
    return bool(db.scalar(select(exists().where(_translated(v.id)))))


def _clear_jobs(db: Session, v: SubtitleVersion) -> None:
    jobs = db.scalars(select(Job).where(Job.version_id == v.id).order_by(Job.id).with_for_update().execution_options(populate_existing=True)).all()
    for job in jobs:
        if job.status not in TERMINAL:
            transition(db, job, "cancelled")
        audio.discard(db, job.id)  # 删不掉的不写删除时间，兜底清理再删
    if jobs:
        # 与处理程序领取时同一顺序：先工作项、再识别段（独立审查低 2）
        ids = [j.id for j in jobs]
        db.scalars(select(WorkItem.id).where(WorkItem.job_id.in_(ids)).order_by(WorkItem.id).with_for_update()).all()
        db.scalars(select(AsrSegment.id).where(AsrSegment.job_id.in_(ids)).order_by(AsrSegment.id).with_for_update()).all()
        # 已处理的识别段留给字幕：转公共后覆盖情况不变、别人接着做不重复识别（F11.3 独立审查中 1，用户 2026-10-16 选“转公共时保留记录”）
        db.execute(update(AsrSegment).where(AsrSegment.job_id.in_(ids), AsrSegment.status.in_(PROCESSED), AsrSegment.media_start_ms.is_not(None), AsrSegment.media_end_ms.is_not(None)).values(job_id=None, version_id=v.id))
    db.execute(delete(Job).where(Job.version_id == v.id))


def _release(db: Session, v: SubtitleVersion, tracks: set[str]) -> str:
    """真的删除时把原文轨道编号记进 tracks，由调用方等这次的字幕都处理完再交给 drop_unused_tracks"""
    _clear_jobs(db, v)
    v = db.scalars(select(SubtitleVersion).where(SubtitleVersion.id == v.id).with_for_update().execution_options(populate_existing=True)).one()
    if bool((v.generation_metadata or {}).get("simulated")) or not _has_content(db, v):
        if v.source_track_id is not None:
            tracks.add(v.source_track_id)
        db.delete(v)  # 句子、资料库条目、授权随之删除
        db.flush()
        return "deleted"
    ensure_platform(db)
    _take_track(db, v)
    meta = {k: x for k, x in (v.generation_metadata or {}).items() if k not in PERSONAL_META}
    v.generation_metadata = meta
    db.execute(delete(SentenceEdit).where(SentenceEdit.version_id == v.id))  # 各行的当前译文已是改后的，只去掉“原来是什么”
    db.execute(delete(LibraryItem).where(LibraryItem.subtitle_version_id == v.id, LibraryItem.share_grant_id.is_(None)))
    db.execute(update(ShareGrant).where(ShareGrant.version_id == v.id).values(owner_user_id=PLATFORM_USER_ID))
    if v.status == "in_progress":
        v.status = "partial"
    v.owner_id = PLATFORM_USER_ID
    v.sharing_enabled = True
    v.shared_at = v.shared_at or utcnow()
    v.public_at = utcnow()
    audit(db, None, "version.to_public", v.id)  # 不记是谁的
    return "public"


def drop_unused_tracks(db: Session, track_ids: set[str]) -> None:
    """这次要删的字幕都已删掉（并已 flush）后：原文轨道没有别的字幕在用就删掉，原文行随之删除（ISS-210；管理后台删除也用，F18.3 Q5）。
    放在最后、按编号顺序锁轨道：一次删几份时，不会先锁住原文再去锁下一份的任务，与处理程序“任务 → 字幕 → 原文”的顺序相反而互等（PLAN-031-v1 独立审查中-1）。
    先锁住轨道再查：几处同时删除共用这份原文的字幕时，最后一个删掉它"""
    for track_id in sorted(track_ids):
        t = db.get(SourceTrack, track_id, with_for_update=True)
        if t is not None and not db.scalar(select(exists().where(SubtitleVersion.source_track_id == track_id))):
            db.execute(delete(SourceTrack).where(SourceTrack.id == track_id))


def _take_track(db: Session, v: SubtitleVersion) -> None:
    """原文轨道属于本人、删账户时会随账户删掉，所以也归平台（独立审查高 1）；本人别的字幕也用到时复制一份"""
    if v.source_track_id is None:
        return
    t = db.get(SourceTrack, v.source_track_id, with_for_update=True)
    if t is None:
        return
    evidence = {k: x for k, x in (t.origin_evidence or {}).items() if k != "job_id"}
    shared = db.scalar(select(exists().where(SubtitleVersion.source_track_id == t.id, SubtitleVersion.id != v.id)))
    if not shared:
        t.owner_id = PLATFORM_USER_ID
        t.origin_evidence = evidence
        return
    nt = SourceTrack(id=new_id("trk"), owner_id=PLATFORM_USER_ID, video_id=t.video_id, source_type=t.source_type, language=t.language, origin_evidence=evidence, coverage=t.coverage, revision=t.revision)
    db.add(nt)
    db.flush()
    db.add_all([SourceCue(track_id=nt.id, cue_id=c.cue_id, start_ms=c.start_ms, end_ms=c.end_ms, text=c.text, language=c.language, timing_quality=c.timing_quality) for c in db.scalars(select(SourceCue).where(SourceCue.track_id == t.id))])
    v.source_track_id = nt.id


def _remove_shared(db: Session, item: LibraryItem) -> None:
    grant = db.get(ShareGrant, item.share_grant_id, with_for_update=True)
    if grant is not None and grant.recipient_user_id == item.owner_id:
        db.delete(grant)  # 资料库这一项随之删除
    db.delete(item)


def _process(db: Session, user_id: str, items: list[LibraryItem]) -> None:
    mine: dict[str, SubtitleVersion] = {}
    for item in items:
        if item.share_grant_id is not None:
            _remove_shared(db, item)
            continue
        v = db.get(SubtitleVersion, item.subtitle_version_id)
        if v is None or v.id in mine:
            continue
        if v.owner_id != user_id:
            db.delete(item)  # 不是本人生成、又没有授权（不应出现）：只删这一项
            continue
        mine[v.id] = v
    tracks: set[str] = set()
    for vid in sorted(mine):  # 与整理共享（sharing._move）锁字幕的顺序相同，不会互相锁死（F11.1 第二次审查中 1）
        _release(db, mine[vid], tracks)
    drop_unused_tracks(db, tracks)


def _lock_items(db: Session, q) -> list[LibraryItem]:
    return list(db.scalars(q.order_by(LibraryItem.id).with_for_update().execution_options(populate_existing=True)).all())


def delete_item(db: Session, user_id: str, item_id: str) -> dict:
    """几项按编号顺序一次锁住，与卡片删除同一顺序，两种删除同时进行时不会互相等待（独立审查低 3）"""
    item = db.get(LibraryItem, item_id) if isinstance(item_id, str) and len(item_id) <= 40 else None
    if item is None or item.owner_id != user_id:
        raise AppError("not_found")
    ids = [item.id]
    if item.share_grant_id is None:
        key = same_key(item, db.get(SubtitleVersion, item.subtitle_version_id))
        others = db.execute(
            select(LibraryItem, SubtitleVersion).join(SubtitleVersion, SubtitleVersion.id == LibraryItem.subtitle_version_id).where(LibraryItem.owner_id == user_id, LibraryItem.video_id == item.video_id, LibraryItem.share_grant_id.is_(None), LibraryItem.id != item.id)
        ).all()
        ids += [o.id for o, v in others if same_key(o, v) == key]
    items = _lock_items(db, select(LibraryItem).where(LibraryItem.id.in_(ids), LibraryItem.owner_id == user_id))
    if not any(x.id == item_id for x in items):
        raise AppError("not_found")  # 等锁期间已被别处删除
    _process(db, user_id, items)
    audit(db, user_id, "library.delete")  # 不记编号：与“转为公共”那条对不上是谁的（独立审查低 6）
    db.flush()
    return {"counts": counts(db, user_id)}


def delete_video(db: Session, user_id: str, video_id: str) -> dict:
    items = _lock_items(db, select(LibraryItem).where(LibraryItem.owner_id == user_id, LibraryItem.video_id == video_id)) if isinstance(video_id, str) and len(video_id) <= 40 else []
    if not items:
        raise AppError("not_found")
    _process(db, user_id, items)
    audit(db, user_id, "library.delete_video")
    db.flush()
    return {"counts": counts(db, user_id)}


def release_account(db: Session, user_id: str) -> None:
    """说明书：docs/reference/api.md 2.8 删除账户"""
    tracks: set[str] = set()
    for v in db.scalars(select(SubtitleVersion).where(SubtitleVersion.owner_id == user_id).order_by(SubtitleVersion.id)).all():
        _release(db, v, tracks)
    drop_unused_tracks(db, tracks)
    for job in db.scalars(select(Job).where(Job.owner_id == user_id)).all():
        audio.discard(db, job.id)  # 其余任务（一般没有）的临时声音也立即删除
