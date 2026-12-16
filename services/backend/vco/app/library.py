"""说明书：docs/reference/api.md 4.3–4.7（改这里时同步更新）。按句只在 version_sentences 一处组成。"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Literal

from pydantic import BaseModel, Field, field_validator
from sqlalchemy import and_, delete, exists, func, or_, select, tuple_
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from vco.app.common import utcnow
from vco.app.jobs import continue_check, version_source_kind
from vco.app.usage import version_usage
from vco.domain import export
from vco.domain import sources as S
from vco.domain.catalog import detected_from_meta as _detected  # 与翻译检查取原文语言同一规则（PLAN-015-v1-A+）
from vco.domain.catalog import canonical_language_tag, is_language_tag, is_undetermined
from vco.domain.coverage import SHARE_MIN_MS, SHARE_MIN_RATIO, Line, caption_ranges, coverage, share_block, timeline
from vco.domain import translation as T
from vco.domain.jobs import ACTIVE
from vco.domain.sentences import join_parts, split_edited
from vco.errors import AppError
from vco.models import AsrSegment, Job, LibraryItem, SentenceEdit, SourceCue, SubtitleVersion, TranslatedCue, Video

Tab = Literal["all", "partial", "shared_by_me", "shared_with_me"]
PROCESSED = ("done", "silent", "covered")  # 已处理的识别段（没人说话也算已有，原型 v8 已确认）


class LibraryQuery(BaseModel):
    tab: Tab = "all"
    q: str = Field("", max_length=100)
    platform: Literal["youtube", "x"] | None = None
    target_language: str | None = Field(None, max_length=35)
    completeness: Literal["complete", "partial"] | None = None
    cursor: str | None = Field(None, max_length=80)
    limit: int = Field(6, ge=1, le=50)

    @field_validator("target_language")
    @classmethod
    def _tgt(cls, v):
        # 是语言代码就按统一写法比（ISS-237）；不是的照原样比：查不到、回答空列表，不报错
        return canonical_language_tag(v) if v is not None and is_language_tag(v) else v


def _like(q: str) -> str:
    return "%" + q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"


def _tab_clause(tab: str):
    if tab == "partial":
        return SubtitleVersion.status != "complete"
    if tab == "shared_by_me":
        return and_(LibraryItem.share_grant_id.is_(None), SubtitleVersion.sharing_enabled.is_(True))
    if tab == "shared_with_me":
        return LibraryItem.share_grant_id.is_not(None)
    return None


def _translated(version_id):
    """译文为空但意思已并入另一句的行也算已有译文（ISS-033、ISS-070）"""
    return and_(
        TranslatedCue.version_id == version_id,
        TranslatedCue.finalized.is_(True),
        or_(TranslatedCue.target_text != "", and_(TranslatedCue.sentence_id.is_not(None), TranslatedCue.sentence_id != TranslatedCue.cue_id)),
    )


def _text_hit(pattern: str):
    in_cues = exists().where(TranslatedCue.version_id == SubtitleVersion.id, or_(TranslatedCue.source_text.ilike(pattern, escape="\\"), and_(TranslatedCue.finalized.is_(True), TranslatedCue.target_text.ilike(pattern, escape="\\"))))
    in_source = exists().where(SourceCue.track_id == SubtitleVersion.source_track_id, SourceCue.text.ilike(pattern, escape="\\"))
    in_edits = exists().where(SentenceEdit.version_id == SubtitleVersion.id, SentenceEdit.text.ilike(pattern, escape="\\"))
    return or_(in_cues, in_source, in_edits)


def _base(user_id: str):
    return (
        select(LibraryItem, SubtitleVersion, Video)
        .join(SubtitleVersion, SubtitleVersion.id == LibraryItem.subtitle_version_id)
        .join(Video, Video.id == LibraryItem.video_id)
        .where(LibraryItem.owner_id == user_id)
    )


def counts(db: Session, user_id: str, hidden: set[str] | None = None) -> dict:
    hidden = _hidden_ids(db, user_id) if hidden is None else hidden

    def n(clause=None) -> int:
        q = select(func.count(func.distinct(LibraryItem.video_id))).select_from(LibraryItem).join(SubtitleVersion, SubtitleVersion.id == LibraryItem.subtitle_version_id).where(LibraryItem.owner_id == user_id)
        if hidden:
            q = q.where(LibraryItem.id.not_in(hidden))
        return db.scalar(q if clause is None else q.where(clause)) or 0

    return {"all": n(), "partial": n(_tab_clause("partial")), "shared_by_me": n(_tab_clause("shared_by_me")), "shared_with_me": n(_tab_clause("shared_with_me"))}


def _last_job_status(db: Session, v: SubtitleVersion) -> str | None:
    return db.scalars(select(Job.status).where(Job.version_id == v.id).order_by(Job.created_at.desc()).limit(1)).first()


def _last_job(db: Session, v: SubtitleVersion) -> Job | None:
    return db.scalars(select(Job).where(Job.version_id == v.id).order_by(Job.created_at.desc()).limit(1)).first()


def _job_view(job: Job | None) -> dict | None:
    """blocked 单独给：网站据此不把“需要处理”显示成“正在翻译”（ISS-068）；覆盖计算照样算作进行中，由网站按 status 改写"""
    if job is None or job.status not in ACTIVE:
        return None
    return {
        "id": job.id,
        "status": "blocked" if job.status == "blocked_configuration" else "running",
        "error_code": job.error_code,
        "error_purpose": job.error_purpose,
        "source_path": (job.config_snapshot or {}).get("source_path"),
    }


def continue_at(db: Session, user_id: str, v: SubtitleVersion, cov, kind: str | None, last: Job | None) -> int | None:
    if not continue_check(user_id, v) or (last is not None and (last.status in ACTIVE or last.error_code == "source.changed")):
        return None
    if cov.gaps:
        return cov.gaps[0][0]
    if cov.total_ms is None and kind == "audio" and cov.blocks:
        return cov.blocks[-1][1]
    if v.source_track_id is not None:
        done = select(TranslatedCue.cue_id).where(_translated(v.id))
        first = db.scalar(select(SourceCue.start_ms).where(SourceCue.track_id == v.source_track_id, SourceCue.cue_id.not_in(done)).order_by(SourceCue.start_ms).limit(1))
        if first is not None:
            return int(first)
    return 0


def version_coverage(db: Session, v: SubtitleVersion, total_ms: int | None):
    kind = version_source_kind(db, v)
    done = select(TranslatedCue.cue_id).where(_translated(v.id))
    untranslated = total_cues = 0
    if v.source_track_id is not None:
        total_cues = db.scalar(select(func.count()).select_from(SourceCue).where(SourceCue.track_id == v.source_track_id)) or 0
        untranslated = db.scalar(select(func.count()).select_from(SourceCue).where(SourceCue.track_id == v.source_track_id, SourceCue.cue_id.not_in(done))) or 0
    last = _last_job_status(db, v)
    silent: list[tuple[int, int]] = []
    if S.is_caption_path(kind):
        span = db.execute(select(func.min(SourceCue.start_ms), func.max(SourceCue.end_ms)).where(SourceCue.track_id == v.source_track_id)).one()
        processed = caption_ranges(total_ms, span[0], span[1])
    else:
        jobs = select(Job.id).where(Job.version_id == v.id)
        rows = db.execute(
            select(AsrSegment.media_start_ms, AsrSegment.media_end_ms, AsrSegment.status).where(
                or_(AsrSegment.version_id == v.id, AsrSegment.job_id.in_(jobs)),
                AsrSegment.status.in_(PROCESSED),
                AsrSegment.media_start_ms.is_not(None),
                AsrSegment.media_end_ms.is_not(None),
            )
        ).all()
        processed = [(int(s), int(e)) for s, e, _ in rows if e > s]
        silent = [(int(s), int(e)) for s, e, st in rows if st == "silent" and e > s]
    caption = total_cues if S.is_caption_path(kind) else None
    return coverage(complete=v.status == "complete", processed=processed, silent=silent, total_ms=total_ms, untranslated=untranslated, stopped=last == "cancelled", running=last in ACTIVE, caption_cues=caption), kind, total_cues


def _sentence_of(db: Session, v: SubtitleVersion, c: TranslatedCue) -> dict:
    sid = c.sentence_id or c.cue_id
    rows = db.scalars(select(TranslatedCue).where(TranslatedCue.version_id == v.id, TranslatedCue.finalized.is_(True), or_(TranslatedCue.sentence_id == sid, TranslatedCue.cue_id == sid)).order_by(TranslatedCue.start_ms, TranslatedCue.cue_id)).all() or [c]
    edit = db.scalars(select(SentenceEdit.text).where(SentenceEdit.version_id == v.id, SentenceEdit.sentence_id == sid)).first()
    return {"cue_id": sid, "start_ms": rows[0].start_ms, "source_text": join_parts([r.source_text for r in rows]), "target_text": edit if edit is not None else join_parts([r.target_text for r in rows])}


def _first_cue(db: Session, v: SubtitleVersion) -> dict | None:
    c = db.scalars(select(TranslatedCue).where(TranslatedCue.version_id == v.id, TranslatedCue.finalized.is_(True), TranslatedCue.target_text != "").order_by(TranslatedCue.start_ms, TranslatedCue.cue_id).limit(1)).first()
    if c is not None:
        x = _sentence_of(db, v, c)
        return {"start_ms": x["start_ms"], "source_text": x["source_text"], "target_text": x["target_text"]}
    s = db.scalars(select(SourceCue).where(SourceCue.track_id == v.source_track_id).order_by(SourceCue.start_ms, SourceCue.id).limit(1)).first() if v.source_track_id else None
    return {"start_ms": s.start_ms, "source_text": s.text, "target_text": ""} if s else None


def _unlike(pattern: str) -> str:
    out, i, body = [], 0, pattern[1:-1]
    while i < len(body):
        if body[i] == "\\" and i + 1 < len(body):
            i += 1
        out.append(body[i])
        i += 1
    return "".join(out)


def _hit(db: Session, v: SubtitleVersion, pattern: str) -> dict | None:
    q = _unlike(pattern).casefold()
    for r in version_sentences(db, v, show_failed=True):
        if q in r.source_text.casefold() or (r.kind == "cue" and q in r.target_text.casefold()):
            return {"cue_id": r.cue_id, "start_ms": r.start_ms, "source_text": r.source_text, "target_text": r.target_text if r.kind == "cue" else ""}
    return _hit_line(db, v, pattern)


def _hit_line(db: Session, v: SubtitleVersion, pattern: str) -> dict | None:
    """数据库与 casefold 的大小写规则不同，整句里可能找不到，所以退回按行找"""
    c = db.scalars(
        select(TranslatedCue)
        .where(TranslatedCue.version_id == v.id, or_(TranslatedCue.source_text.ilike(pattern, escape="\\"), and_(TranslatedCue.finalized.is_(True), TranslatedCue.target_text.ilike(pattern, escape="\\"))))
        .order_by(TranslatedCue.start_ms, TranslatedCue.cue_id)
        .limit(1)
    ).first()
    s = None
    if v.source_track_id is not None:
        s = db.scalars(select(SourceCue).where(SourceCue.track_id == v.source_track_id, SourceCue.text.ilike(pattern, escape="\\")).order_by(SourceCue.start_ms, SourceCue.id).limit(1)).first()
    if c is not None and (s is None or c.start_ms <= s.start_ms):
        return {"cue_id": c.cue_id, "start_ms": c.start_ms, "source_text": c.source_text, "target_text": c.target_text if c.finalized else ""}
    if s is not None:
        return {"cue_id": s.cue_id, "start_ms": s.start_ms, "source_text": s.text, "target_text": ""}
    return None


def _view(db: Session, item: LibraryItem, v: SubtitleVersion, video: Video, pattern: str | None) -> dict:
    total = video.duration_ms or item.duration_ms
    cov, kind, total_cues = version_coverage(db, v, total)
    meta = v.generation_metadata or {}
    first = _first_cue(db, v)
    last = _last_job(db, v)
    return {
        "id": item.id,
        "subtitle_version_id": v.id,
        "video": {"id": video.id, "platform": video.platform, "platform_video_id": video.platform_video_id, "canonical_url": video.canonical_url},
        "title": item.title,
        "author": item.author,
        "cover_url": item.cover_url,
        "duration_ms": total,
        "source_language": v.source_language,
        "detected_source_language": _detected(meta) if v.source_language == "und" else None,
        "source_language_override": item.source_language_override,
        "target_language": v.target_language,
        "domain": {"id": v.domain_id, "custom_text": meta.get("domain_custom_text")},
        "source_kind": kind,
        "created_at": item.created_at.isoformat(),
        "origin": "shared" if item.share_grant_id else "mine",
        "sharing_enabled": bool(v.sharing_enabled) and item.share_grant_id is None,
        "shared_at": _utc(v.shared_at) if v.sharing_enabled and item.share_grant_id is None else None,
        "shared_updated_at": _shared_updated(db, item, v),
        "share_min_ms": SHARE_MIN_MS,
        "share_min_percent": round(SHARE_MIN_RATIO * 100),
        "share_block": share_block(
            cov,
            has_translation=bool(db.scalar(select(exists().where(_translated(v.id))))),
            own=item.share_grant_id is None and v.owner_id == item.owner_id,
            simulated=bool(meta.get("simulated")),  # 任何环境都不能共享（Q3，独立审查中 2）
        ),
        "first_cue": first,
        "hit": _hit(db, v, pattern) if pattern else None,
        "coverage": _cov_view(cov, total_cues),
        "exportable": bool(first and (first["target_text"] or (first["source_text"].strip() and (last.status if last else None) not in ACTIVE))),
        "job": _job_view(last) if v.owner_id == item.owner_id else None,  # 来自共享的不带所有者的任务
        "continue_at_ms": continue_at(db, item.owner_id, v, cov, kind, last),
    }


def last_updated(db: Session, v: SubtitleVersion) -> datetime | None:
    times = [
        db.scalar(select(func.max(TranslatedCue.updated_at)).where(TranslatedCue.version_id == v.id)),
        db.scalar(select(func.max(SentenceEdit.updated_at)).where(SentenceEdit.version_id == v.id)),
        v.content_updated_at,
    ]
    times = [t for t in times if t is not None]
    return max(times) if times else None


def _utc(t: datetime | None) -> str | None:
    return t.astimezone(timezone.utc).isoformat() if t else None


def _shared_updated(db: Session, item: LibraryItem, v: SubtitleVersion) -> str | None:
    if item.share_grant_id is not None:
        return _utc(last_updated(db, v))
    if not (v.sharing_enabled and v.shared_at):
        return None
    t = last_updated(db, v)
    return _utc(t) if t and t > v.shared_at else None


def _cov_view(cov, total_cues: int) -> dict:
    return {
        "complete": cov.complete,
        "label": cov.label,
        "processed_ms": cov.processed_ms,
        "total_ms": cov.total_ms,
        "percent": cov.percent,
        "untranslated_cues": cov.untranslated,
        "total_cues": total_cues,
        "blocks": [[s, e] for s, e in cov.blocks],
        "gaps": [[s, e] for s, e in cov.gaps],
    }


def same_key(item: LibraryItem, v: SubtitleVersion) -> tuple:
    meta = v.generation_metadata or {}
    src = item.source_language_override or (v.source_language if v.source_language != "und" else _detected(meta)) or "und"
    return (item.video_id, src, v.target_language, v.domain_id, meta.get("domain_custom_text"))


def ranked_groups(db: Session, user_id: str, video_ids: list[str] | None = None) -> list[list[tuple[LibraryItem, SubtitleVersion]]]:
    q = select(LibraryItem, SubtitleVersion, Video).join(SubtitleVersion, SubtitleVersion.id == LibraryItem.subtitle_version_id).join(Video, Video.id == LibraryItem.video_id).where(LibraryItem.owner_id == user_id)
    if video_ids is not None:
        q = q.where(LibraryItem.video_id.in_(video_ids))
    rows = db.execute(q).all()
    same: dict[tuple, list] = {}
    for item, v, video in rows:
        same.setdefault(same_key(item, v), []).append((item, v, video))
    out = []
    for group in same.values():
        if len(group) < 2:
            out.append([(group[0][0], group[0][1])])
            continue
        ranked = []
        for item, v, video in group:
            cov, _, _ = version_coverage(db, v, video.duration_ms or item.duration_ms)
            ranked.append((item, v, cov))
        ranked.sort(key=lambda x: (x[0].created_at, x[0].id), reverse=True)
        ranked.sort(key=lambda x: (not x[2].complete, -x[2].processed_ms))
        out.append([(item, v) for item, v, _ in ranked])
    return out


def _hidden_ids(db: Session, user_id: str) -> set[str]:
    return {item.id for group in ranked_groups(db, user_id) for item, _ in group[1:]}


_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)


def _cursor(vid: str, latest: datetime) -> str:
    return f"{vid}:{(latest - _EPOCH) // timedelta(microseconds=1)}"  # 整数微秒，不经浮点


def list_library(db: Session, user_id: str, req: LibraryQuery) -> dict:
    hidden = _hidden_ids(db, user_id)
    q = _base(user_id)
    if hidden:
        q = q.where(LibraryItem.id.not_in(hidden))
    tab = _tab_clause(req.tab)
    if tab is not None:
        q = q.where(tab)
    if req.platform:
        q = q.where(Video.platform == req.platform)
    if req.target_language:
        q = q.where(SubtitleVersion.target_language == req.target_language)
    if req.completeness == "complete":
        q = q.where(SubtitleVersion.status == "complete")
    elif req.completeness == "partial":
        q = q.where(SubtitleVersion.status != "complete")
    text = req.q.strip()
    pattern = _like(text) if text else None
    if pattern:
        q = q.where(or_(LibraryItem.title.ilike(pattern, escape="\\"), LibraryItem.author.ilike(pattern, escape="\\"), _text_hit(pattern)))
    lq = select(LibraryItem.video_id.label("vid"), func.max(LibraryItem.created_at).label("latest")).where(LibraryItem.owner_id == user_id)
    if hidden:
        lq = lq.where(LibraryItem.id.not_in(hidden))
    latest = lq.group_by(LibraryItem.video_id).subquery()
    # 分两步查：合成一条查询时，数据库在统计信息过时的情况下曾选出极慢的执行方式（一次 15 分钟）
    matched = list(db.scalars(q.with_only_columns(LibraryItem.video_id).distinct()).all())
    groups = select(latest.c.vid, latest.c.latest).where(latest.c.vid.in_(matched))
    total = db.scalar(select(func.count()).select_from(groups.subquery())) or 0
    if req.cursor:
        vid, _, us = req.cursor.rpartition(":")
        owned = bool(vid) and us.isdigit() and db.scalar(select(func.count()).select_from(LibraryItem).where(LibraryItem.owner_id == user_id, LibraryItem.video_id == vid))
        if not owned:
            raise AppError("request.invalid", "cursor 无效", {"field": "cursor"})
        anchor = _EPOCH + timedelta(microseconds=int(us))
        groups = groups.where(tuple_(latest.c.latest, latest.c.vid) < tuple_(anchor, vid))
    rows = db.execute(groups.order_by(latest.c.latest.desc(), latest.c.vid.desc()).limit(req.limit + 1)).all()
    page = rows[: req.limit]
    langs = db.scalars(
        select(SubtitleVersion.target_language).join(LibraryItem, LibraryItem.subtitle_version_id == SubtitleVersion.id).where(LibraryItem.owner_id == user_id).distinct().order_by(SubtitleVersion.target_language)
    ).all()
    return {
        "items": [_group(db, user_id, vid, pattern, req.target_language, hidden) for vid, _ in page],
        "total": total,
        "counts": counts(db, user_id, hidden),
        "target_languages": list(langs),
        "next_cursor": _cursor(page[-1][0], page[-1][1]) if len(rows) > req.limit else None,
    }


def video_versions(db: Session, user_id: str, video_id: str, pattern: str | None = None, prefer_target: str | None = None, hidden: set[str] | None = None) -> list[dict]:
    hidden = _hidden_ids(db, user_id) if hidden is None else hidden
    rows = db.execute(_base(user_id).where(LibraryItem.video_id == video_id)).all()
    out = [_view(db, item, v, video, pattern) for item, v, video in rows if item.id not in hidden]
    out.sort(key=lambda x: (x["created_at"], x["id"]), reverse=True)
    out.sort(key=lambda x: (not x["coverage"]["complete"], -x["coverage"]["processed_ms"]))
    if prefer_target:
        out.sort(key=lambda x: x["target_language"] != prefer_target)
    return out


def _group(db: Session, user_id: str, video_id: str, pattern: str | None, prefer_target: str | None, hidden: set[str]) -> dict:
    versions = video_versions(db, user_id, video_id, pattern, prefer_target, hidden)
    newest = max(versions, key=lambda x: (x["created_at"], x["id"]))
    return {
        "video_id": video_id,
        "video": newest["video"],
        "title": newest["title"],
        "author": newest["author"],
        "cover_url": newest["cover_url"],
        "duration_ms": newest["duration_ms"],
        "created_at": newest["created_at"],
        "versions": versions,
    }


# ---------------- 字幕详情（F10.2，PLAN-005-v2-F10.2） ----------------

TIMELINE_PAGE = 150
TIMELINE_MAX = 500
AFTER_HIT = 20


def _own_item(db: Session, user_id: str, item_id: str) -> tuple[LibraryItem, SubtitleVersion, Video]:
    """别人的、不存在的、编号乱填的同样回答 not_found（A17）"""
    item = db.get(LibraryItem, item_id) if isinstance(item_id, str) and len(item_id) <= 40 else None
    if item is None or item.owner_id != user_id:
        raise AppError("not_found")
    return item, db.get(SubtitleVersion, item.subtitle_version_id), db.get(Video, item.video_id)


def version_sentences(db: Session, v: SubtitleVersion, show_failed: bool) -> list[Line]:
    tr = {c.cue_id: c for c in db.scalars(select(TranslatedCue).where(_translated(v.id))).all()}
    edits = {e.sentence_id: e for e in db.scalars(select(SentenceEdit).where(SentenceEdit.version_id == v.id)).all()}
    src = db.scalars(select(SourceCue).where(SourceCue.track_id == v.source_track_id).order_by(SourceCue.start_ms, SourceCue.id)).all() if v.source_track_id else []
    # (行编号, 开始, 结束, 原文, 当前译文 / None, 属于哪一句 / None)
    rows = []
    for sc in src:
        c = tr.pop(sc.cue_id, None)
        rows.append((sc.cue_id, sc.start_ms, sc.end_ms, c.source_text if c else sc.text, c.target_text if c else None, (c.sentence_id or c.cue_id) if c else None))
    rows += [(c.cue_id, c.start_ms, c.end_ms, c.source_text, c.target_text, c.sentence_id or c.cue_id) for c in tr.values()]  # 没有原文行的（不应出现）
    rows.sort(key=lambda r: (r[1], r[2], r[0]))
    groups: dict[str, list] = {}
    pending: list = []

    def flush() -> None:
        by_id = {x[0]: x for x in pending}
        for snt in T.group_sentences([T.Cue(r[0], r[1], r[2], r[3]) for r in pending]):
            groups[snt.cues[0].cue_id] = [by_id[c.cue_id] for c in snt.cues]
        pending.clear()

    for r in rows:
        if r[5] is None:
            pending.append(r)
            continue
        flush()
        groups.setdefault(r[5], []).append(r)
    flush()
    for sid, edit in edits.items():
        ls = groups.get(sid)
        if not ls:
            continue
        mine = set(edit.cue_ids)
        extra = [r for r in ls if r[0] not in mine]
        if extra:
            groups[sid] = [r for r in ls if r[0] in mine]
            extra.sort(key=lambda r: (r[1], r[2], r[0]))
            groups[extra[0][0]] = extra
    out: list[Line] = []
    for sid, ls in groups.items():
        if not ls:
            continue
        ls.sort(key=lambda r: (r[1], r[2], r[0]))
        translated = ls[0][5] is not None or any(r[5] is not None for r in ls)
        edit = edits.get(sid)
        tgt = edit.text if edit is not None else join_parts([r[4] or "" for r in ls])
        kind = "cue" if translated and tgt else "failed"
        if kind == "failed" and not show_failed:
            continue
        machine = None
        if edit is not None:
            machine = join_parts([edit.machine.get(r[0]) or "" for r in ls]) or None
        parts = tuple((r[0], r[1], r[2], r[3], r[4] or "") for r in ls)
        out.append(Line(kind, ls[0][1], max(r[2] for r in ls), sid, join_parts([r[3] for r in ls]), tgt if kind == "cue" else "", parts, edit is not None, machine))
    return out


def _lines(db: Session, item: LibraryItem, v: SubtitleVersion, video: Video) -> list[Line]:
    total = video.duration_ms or item.duration_ms
    cov, _, _ = version_coverage(db, v, total)
    return timeline(version_sentences(db, v, show_failed=_last_job_status(db, v) not in ACTIVE), cov)


def _line_view(r: Line) -> dict:
    return {
        "kind": r.kind,
        "start_ms": r.start_ms,
        "end_ms": r.end_ms,
        "cue_id": r.cue_id,
        "source_text": r.source_text,
        "target_text": r.target_text,
        "cue_ids": [p[0] for p in r.parts],
        "edited": r.edited,
        "machine_text": r.machine_text,
    }


def library_detail(db: Session, user_id: str, item_id: str) -> dict:
    item, v, video = _own_item(db, user_id, item_id)
    lines = _lines(db, item, v, video)
    out = _view(db, item, v, video, None)
    out["siblings"] = video_versions(db, user_id, item.video_id)
    out["total_lines"] = len(lines)
    out["cue_lines"] = sum(1 for r in lines if r.kind == "cue")
    out["usage"] = version_usage(db, user_id, item, v, has_content=bool(out["first_cue"]) or out["coverage"]["processed_ms"] > 0)
    return out


def library_timeline(db: Session, user_id: str, item_id: str, offset: int, limit: int, cue_id: str | None) -> dict:
    item, v, video = _own_item(db, user_id, item_id)
    lines = _lines(db, item, v, video)
    found = None
    if cue_id:
        found = next((i for i, r in enumerate(lines) if r.kind in ("cue", "failed") and (r.cue_id == cue_id or any(p[0] == cue_id for p in r.parts))), None)
        if found is not None and found + AFTER_HIT + 1 > offset + limit:
            limit = found + AFTER_HIT + 1 - offset
    page = lines[offset : offset + limit]
    return {"lines": [_line_view(r) for r in page], "offset": offset, "total": len(lines), "cue_index": found}


class SourceLanguageIn(BaseModel):
    language: str | None = Field(None, max_length=35)

    @field_validator("language")
    @classmethod
    def _lang(cls, x):
        if x is not None and (not is_language_tag(x) or is_undetermined(x)):
            raise ValueError("invalid language tag")
        return None if x is None else canonical_language_tag(x)


def set_source_language(db: Session, user_id: str, item_id: str, body: SourceLanguageIn) -> dict:
    item, v, video = _own_item(db, user_id, item_id)
    base = v.source_language if v.source_language != "und" else _detected(v.generation_metadata or {})
    item.source_language_override = body.language if body.language and body.language != base else None
    db.flush()
    return _view(db, item, v, video, None)


# ---------------- 导出（F10.3，PLAN-005-v2-F10.3） ----------------


def export_item(db: Session, user_id: str, item_id: str, fmt: str, lang: str) -> dict:
    item, v, video = _own_item(db, user_id, item_id)
    lines = _lines(db, item, v, video)
    if not export.exportable(lines):
        raise AppError("library.nothing_to_export")
    total = video.duration_ms or item.duration_ms
    cov, _, total_cues = version_coverage(db, v, total)
    meta = v.generation_metadata or {}
    last = _last_job_status(db, v)
    src = item.source_language_override or (v.source_language if v.source_language != "und" else _detected(meta)) or "auto"
    info = export.ExportInfo(
        title=item.title,
        link=video.canonical_url.split("#")[0],
        platform_video_id=video.platform_video_id,
        source_language=src,
        target_language=v.target_language,
        domain_id=v.domain_id,
        domain_custom_text=meta.get("domain_custom_text"),
        total_cues=total_cues,
        running=last in ACTIVE,
        stopped=last == "cancelled",
    )
    if fmt == "srt":
        rows = [Line(r.kind, a, b, cid, st, tt if r.kind == "cue" else "") for r in lines if r.kind in ("cue", "failed") for cid, a, b, st, tt in r.parts]
        content = export.to_srt(rows, cov.total_ms)
    else:
        content = export.to_txt(lines, cov, info, lang)
    # 页面停留期间任务可能已变化，对话框以取文件这一刻的覆盖情况为准（独立审查低 6）
    return {"format": fmt, "file_name": export.file_name(info, cov.complete, fmt), "content": content, "complete": cov.complete, "coverage": _cov_view(cov, total_cues)}


# ---------------- 修改译文（F10.8，PLAN-005-v4-F10.8-v2） ----------------

EDIT_MAX = 500


class SentenceIn(BaseModel):
    target_text: str = Field(..., max_length=4000)

    @field_validator("target_text")
    @classmethod
    def _text(cls, x: str) -> str:
        x = x.strip()
        if not x:
            raise ValueError("empty")
        if len(x) > EDIT_MAX:
            raise ValueError("too long")
        return x


def _editable(db: Session, user_id: str, item_id: str) -> tuple[LibraryItem, SubtitleVersion, Video]:
    """锁住这份字幕，与处理程序写入排队"""
    item, v, video = _own_item(db, user_id, item_id)
    if item.share_grant_id is not None or v.owner_id != user_id:
        raise AppError("not_found")
    v = db.scalars(select(SubtitleVersion).where(SubtitleVersion.id == v.id).with_for_update().execution_options(populate_existing=True)).one()
    return item, v, video


def _find(db: Session, v: SubtitleVersion, sentence_id: str) -> Line:
    running = _last_job_status(db, v) in ACTIVE
    r = next((x for x in version_sentences(db, v, show_failed=not running) if x.cue_id == sentence_id), None)
    if r is None:
        raise AppError("not_found", details={"field": "sentence_id"})
    return r


def _settle(db: Session, item: LibraryItem, v: SubtitleVersion, video: Video) -> None:
    if _last_job_status(db, v) in ACTIVE or v.status not in ("complete", "partial"):
        return
    missing = 0
    if v.source_track_id is not None:
        missing = db.scalar(select(func.count()).select_from(SourceCue).where(SourceCue.track_id == v.source_track_id, SourceCue.cue_id.not_in(select(TranslatedCue.cue_id).where(_translated(v.id))))) or 0
    if v.status == "complete":
        if missing:
            v.status = "partial"
        return
    cov, kind, _ = version_coverage(db, v, video.duration_ms or item.duration_ms)
    if not missing and not cov.gaps and (cov.total_ms is not None or S.is_caption_path(kind)):
        v.status = "complete"


def _write_line(db: Session, v: SubtitleVersion, cue_id: str, a: int, b: int, src: str, text: str, sid: str) -> None:
    stmt = insert(TranslatedCue).values(version_id=v.id, cue_id=cue_id, revision=1, epoch=0, start_ms=a, end_ms=b, source_text=src, target_text=text, finalized=True, sentence_id=sid, updated_at=utcnow())
    db.execute(
        stmt.on_conflict_do_update(
            index_elements=["version_id", "cue_id"],
            set_={"target_text": stmt.excluded.target_text, "finalized": True, "sentence_id": stmt.excluded.sentence_id, "revision": TranslatedCue.revision + 1, "updated_at": stmt.excluded.updated_at},
        )
    )


def _restore(db: Session, v: SubtitleVersion, edit: SentenceEdit, r: Line) -> None:
    for cue_id in edit.cue_ids:
        old = edit.machine.get(cue_id)
        if old is None:
            db.execute(delete(TranslatedCue).where(TranslatedCue.version_id == v.id, TranslatedCue.cue_id == cue_id))
        else:
            part = next((p for p in r.parts if p[0] == cue_id), None)
            if part is not None:  # 那一行已不在（不应出现）时不新建
                _write_line(db, v, cue_id, part[1], part[2], part[3], old, edit.sentence_id)
    db.delete(edit)


def _edit_out(db: Session, item: LibraryItem, v: SubtitleVersion, video: Video, sentence_id: str) -> dict:
    db.flush()
    _settle(db, item, v, video)
    db.flush()
    r = next((x for x in version_sentences(db, v, show_failed=_last_job_status(db, v) not in ACTIVE) if x.cue_id == sentence_id), None)
    total = video.duration_ms or item.duration_ms
    cov, _, total_cues = version_coverage(db, v, total)
    return {"line": _line_view(r) if r else None, "coverage": _cov_view(cov, total_cues), "continue_at_ms": continue_at(db, item.owner_id, v, cov, version_source_kind(db, v), _last_job(db, v))}


def save_sentence(db: Session, user_id: str, item_id: str, sentence_id: str, body: SentenceIn) -> dict:
    item, v, video = _editable(db, user_id, item_id)
    r = _find(db, v, sentence_id)
    edit = db.scalars(select(SentenceEdit).where(SentenceEdit.version_id == v.id, SentenceEdit.sentence_id == sentence_id)).first()
    if edit is None:
        have = dict(db.execute(select(TranslatedCue.cue_id, TranslatedCue.target_text).where(TranslatedCue.version_id == v.id, TranslatedCue.cue_id.in_([p[0] for p in r.parts]))).all())
        machine = {p[0]: have.get(p[0]) for p in r.parts}
    else:
        machine = dict(edit.machine)
    original = join_parts([machine.get(p[0]) or "" for p in r.parts])
    if r.kind == "cue" and (edit.text if edit is not None else r.target_text) == body.target_text:
        return _edit_out(db, item, v, video, sentence_id)  # 不重写，免得推后“最近更新”（第二次审查低 4）
    if original and body.target_text == original:
        if edit is not None:
            _restore(db, v, edit, r)
            v.content_updated_at = utcnow()
        return _edit_out(db, item, v, video, sentence_id)
    texts = split_edited(body.target_text, [p[2] - p[1] for p in r.parts])
    for (cue_id, a, b, src, _), text in zip(r.parts, texts, strict=True):
        _write_line(db, v, cue_id, a, b, src, text, sentence_id)
    if edit is None:
        db.add(SentenceEdit(version_id=v.id, sentence_id=sentence_id, cue_ids=[p[0] for p in r.parts], text=body.target_text, machine=machine, updated_at=utcnow()))
    else:
        edit.text, edit.updated_at = body.target_text, utcnow()
    return _edit_out(db, item, v, video, sentence_id)


def restore_sentence(db: Session, user_id: str, item_id: str, sentence_id: str) -> dict:
    item, v, video = _editable(db, user_id, item_id)
    edit = db.scalars(select(SentenceEdit).where(SentenceEdit.version_id == v.id, SentenceEdit.sentence_id == sentence_id)).first()
    if edit is not None:
        _restore(db, v, edit, _find(db, v, sentence_id))
        v.content_updated_at = utcnow()  # 补写的行被删掉后字幕行没有时间可记“最近更新”（F11.1-v2）
    else:
        _find(db, v, sentence_id)
    return _edit_out(db, item, v, video, sentence_id)
