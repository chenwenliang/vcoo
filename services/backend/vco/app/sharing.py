"""说明书：docs/reference/api.md 4.3、4.8（改这里时同步更新）。
发共享授权必须用 lock_shared 在同一把锁里确认“还在共享”：撤销一提交就不会再有新授权（A07）。"""

from __future__ import annotations

from pydantic import BaseModel
from sqlalchemy import select, update
from sqlalchemy.orm import Session

from vco.app.common import audit, utcnow
from vco.app.library import _hidden_ids, _own_item, _view, counts, ranked_groups
from vco.errors import AppError
from vco.models import LibraryItem, ShareGrant, SubtitleVersion, Video


class SharingIn(BaseModel):
    enabled: bool


def _lock(db: Session, version_id: str) -> SubtitleVersion | None:
    return db.scalars(select(SubtitleVersion).where(SubtitleVersion.id == version_id).with_for_update().execution_options(populate_existing=True)).first()


def lock_shared(db: Session, version_id: str) -> SubtitleVersion | None:
    """调用方要在同一个事务里建授权（A07）"""
    v = db.get(SubtitleVersion, version_id)
    if v is not None:
        regroup(db, v.owner_id, [v.video_id])
    v = _lock(db, version_id)
    return v if v is not None and v.sharing_enabled else None


def regroup(db: Session, owner_id: str, video_ids: list[str] | None = None) -> None:
    """只看有共享记号的视频（第二次审查中 3）；插件面板查找时只整理一个视频（ISS-077）"""
    q = select(SubtitleVersion.video_id).where(SubtitleVersion.owner_id == owner_id, SubtitleVersion.sharing_enabled.is_(True))
    if video_ids is not None:
        q = q.where(SubtitleVersion.video_id.in_(video_ids))
    videos = db.scalars(q.distinct()).all()
    if not videos:
        return
    for group in ranked_groups(db, owner_id, videos):
        own = [(i, v) for i, v in group if i.share_grant_id is None and v.owner_id == owner_id]
        if not any(v.sharing_enabled for _, v in own):
            continue
        shown_item, shown = group[0]
        flagged = [v for _, v in own if v.sharing_enabled]
        if flagged == [shown]:
            continue
        _move(db, owner_id, shown_item, shown, [v.id for v in flagged])


def _move(db: Session, owner_id: str, shown_item: LibraryItem, shown: SubtitleVersion, flagged_ids: list[str]) -> None:
    """锁的顺序（几份字幕按编号 → 拿到的人的资料库条目 → 授权）与删除、拿到的人移除一项同一方向，不会互相锁死（第二次审查中 1、中 2）"""
    ids = sorted({shown.id, *flagged_ids})
    locked = {v.id: v for v in db.scalars(select(SubtitleVersion).where(SubtitleVersion.id.in_(ids)).order_by(SubtitleVersion.id).with_for_update().execution_options(populate_existing=True))}
    # 锁住后再核对：等锁期间可能已被删除或转为平台公共字幕，不是本人的不动（第二次审查高 1）
    old = [locked[i] for i in flagged_ids if i in locked and locked[i].sharing_enabled and locked[i].owner_id == owner_id and locked[i].id != shown.id]
    if not old:
        return  # 等锁期间别处已整理、已撤销或已删除
    target = locked.get(shown.id)
    still = db.scalar(select(LibraryItem.id).where(LibraryItem.id == shown_item.id)) is not None
    can = (
        target is not None
        and still
        and target.owner_id == owner_id
        and shown_item.share_grant_id is None
        and _view(db, shown_item, target, db.get(Video, shown_item.video_id), None)["share_block"] is None
    )
    since = min(v.shared_at for v in old if v.shared_at) if any(v.shared_at for v in old) else utcnow()
    for v in old:
        v.sharing_enabled, v.shared_at = False, None
    if not can:
        if target is not None and target.sharing_enabled and target.owner_id == owner_id:
            target.sharing_enabled, target.shared_at = False, None
        audit(db, owner_id, "sharing.stop", shown_item.id)
        db.flush()
        return
    target.sharing_enabled = True
    target.shared_at = min(since, target.shared_at) if target.shared_at else since
    target.content_updated_at = utcnow()  # 别人看到的内容换了（最近更新）
    _move_grants(db, [v.id for v in old], target)
    audit(db, owner_id, "sharing.switch", shown_item.id)
    db.flush()


def _move_grants(db: Session, srcs: list[str], dst: SubtitleVersion) -> None:
    """先锁对方的资料库条目、再锁授权（与拿到的人移除一项同一顺序）"""
    grant_ids = select(ShareGrant.id).where(ShareGrant.version_id.in_(srcs))
    db.scalars(select(LibraryItem.id).where(LibraryItem.share_grant_id.in_(grant_ids)).order_by(LibraryItem.id).with_for_update()).all()
    for g in db.scalars(select(ShareGrant).where(ShareGrant.version_id.in_(srcs)).order_by(ShareGrant.id).with_for_update()).all():
        dup = db.scalar(select(ShareGrant.id).where(ShareGrant.version_id == dst.id, ShareGrant.recipient_user_id == g.recipient_user_id))
        if dup is not None:
            db.delete(g)  # 对方资料库里旧的那一项随之删除
            continue
        g.version_id, g.owner_user_id = dst.id, dst.owner_id
        db.execute(update(LibraryItem).where(LibraryItem.share_grant_id == g.id).values(subtitle_version_id=dst.id))


def regroup_for(db: Session, user_id: str) -> None:
    """所有者那边换了显示的那份会影响我这边的排序，所以先整理他们的，再整理自己的（第二次审查低 1）"""
    owners = db.scalars(
        select(SubtitleVersion.owner_id).join(LibraryItem, LibraryItem.subtitle_version_id == SubtitleVersion.id).where(LibraryItem.owner_id == user_id, LibraryItem.share_grant_id.is_not(None)).distinct()
    ).all()
    for owner in sorted(o for o in owners if o != user_id):
        regroup(db, owner)
    regroup(db, user_id)


def set_sharing(db: Session, user_id: str, item_id: str, body: SharingIn) -> dict:
    regroup(db, user_id)
    item, v, video = _own_item(db, user_id, item_id)
    if item.share_grant_id is not None or v.owner_id != user_id:
        raise AppError("library.not_shareable", details={"reason": "not_owner"})
    if item.id in _hidden_ids(db, user_id):
        raise AppError("not_found")
    v = _lock(db, v.id)
    # 锁住后再核对：等锁期间可能已转为平台公共字幕，不能动平台的那份（独立审查中 1）
    if v is None or v.owner_id != user_id or db.scalar(select(LibraryItem.id).where(LibraryItem.id == item.id)) is None:
        raise AppError("not_found")
    if body.enabled and not v.sharing_enabled:
        block = _view(db, item, v, video, None)["share_block"]  # 锁住后再算门槛
        if block is not None:
            raise AppError("library.not_shareable", details={"reason": block})
        v.sharing_enabled, v.shared_at = True, utcnow()
        audit(db, user_id, "sharing.on", item.id)
    elif not body.enabled and v.sharing_enabled:
        v.sharing_enabled, v.shared_at = False, None
        audit(db, user_id, "sharing.off", item.id)
    db.flush()
    return {"entry": _view(db, item, v, video, None), "counts": counts(db, user_id)}
