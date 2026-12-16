"""说明书：docs/reference/api.md 第三节、events.md（改这里时同步更新）。"""

from __future__ import annotations

import hashlib
import json
from typing import Literal

from pydantic import BaseModel, Field, field_validator
from sqlalchemy import exists, func, or_, select, text
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session
from sqlalchemy.orm.attributes import flag_modified

from vco.app.common import audit, db_now, utcnow
from vco.app.stats import record_first_cue, record_safely
from vco.app import videos
from vco.config import fake_model_provider, get_settings
from vco.domain import sources as S
from vco.domain.catalog import CUSTOM_DOMAIN_MAX, DOMAINS, canonical_language_tag, domain_fingerprint, is_language_tag, is_undetermined
from vco.domain.jobs import ACTIVE, TERMINAL, TERMINAL_EVENT, can_transition
from vco.errors import AppError
from vco.ids import new_id
from vco.models import AsrSegment, Job, JobChunk, JobEvent, LibraryItem, ModelProfile, ProcessedInterval, SourceCue, SourceTrack, SubtitleVersion, TranslatedCue, Video

SCHEMA_VERSION = 1
NOTIFY_CHANNEL = "vco_job_events"


class DomainInput(BaseModel):
    id: str
    custom_text: str | None = Field(default=None, max_length=CUSTOM_DOMAIN_MAX)

    @field_validator("id")
    @classmethod
    def _id(cls, v):
        if v not in DOMAINS and v != "custom":
            raise ValueError("invalid domain")
        return v


class VideoMeta(BaseModel):
    title: str = Field(default="", max_length=1000)
    author: str = Field(default="", max_length=300)
    cover_url: str | None = Field(default=None, max_length=1000)
    duration_ms: int | None = Field(default=None, ge=0)


class JobCreate(BaseModel):
    video_id: str
    source_language: str = "auto"
    target_language: str
    domain: DomainInput
    translation_profile_id: str | None = None
    asr_profile_id: str | None = None
    source_policy: Literal["human_then_audio", "audio_only"] = "human_then_audio"
    initial_position_ms: int = Field(default=0, ge=0)
    force_regenerate: bool = False
    video_meta: VideoMeta = VideoMeta()
    source_path: Literal["human_caption", "platform_auto", "audio"]  # 必带：没有来源的任务处理程序不会领取，会一直卡在进行中（ISS-207）
    continue_version_id: str | None = Field(default=None, max_length=40)
    continue_shared_version_id: str | None = Field(default=None, max_length=40)
    audio_upload: Literal["segments"] | None = None

    @field_validator("source_language")
    @classmethod
    def _src(cls, v):
        if v == "auto":
            return v
        if not is_language_tag(v):
            raise ValueError("invalid language tag")
        # 存统一写法，后面各处按它比（ISS-237）；und / mul 系等于没指定原文语言，和 auto 一样处理（ISS-238，PLAN-038-v1 Q1 = A）
        return "auto" if is_undetermined(v) else canonical_language_tag(v)

    @field_validator("target_language")
    @classmethod
    def _tgt(cls, v):
        if not is_language_tag(v) or is_undetermined(v):
            raise ValueError("invalid language tag")
        return canonical_language_tag(v)


# ---------------- 事件 ----------------


def emit(db: Session, job: Job, type_: str, payload: dict) -> int:
    """调用者必须已锁住 job 行（FOR UPDATE）。"""
    job.last_event_seq += 1
    seq = job.last_event_seq
    body = {"schema_version": SCHEMA_VERSION, "job_id": job.id, **payload}
    db.add(JobEvent(job_id=job.id, event_seq=seq, type=type_, schema_version=SCHEMA_VERSION, payload=body))
    db.flush()
    db.execute(text("select pg_notify(:ch, :msg)"), {"ch": NOTIFY_CHANNEL, "msg": f"{job.id}:{seq}"})
    return seq


def _lock(db: Session, job_id: str) -> Job:
    job = db.get(Job, job_id, with_for_update=True, populate_existing=True)
    if job is None:
        raise AppError("not_found")
    return job


def own_job(db: Session, user_id: str, job_id: str, lock: bool = False) -> Job:
    job = _lock(db, job_id) if lock else db.get(Job, job_id)
    if job is None or job.owner_id != user_id:
        raise AppError("not_found")  # 越权与不存在同样响应
    return job


def transition(db: Session, job: Job, dst: str, *, error_code: str | None = None, details: dict | None = None) -> None:
    if not can_transition(job.status, dst):
        raise AppError("job.invalid_transition", details={"from": job.status, "to": dst})
    job.status = dst
    now = db_now(db)  # 状态变化时间、结束时间：处理程序拿来比，按数据库时间（C6）
    job.updated_at = now
    if error_code is not None or dst not in ("blocked_configuration", "failed"):
        job.error_code = error_code
        job.error_purpose = (details or {}).get("purpose") if error_code is not None else None
    payload = {"status": dst, "error_code": job.error_code}
    if details:
        payload["details"] = details
    emit(db, job, "job.state", payload)
    if dst == "blocked_configuration":
        emit(db, job, "configuration.required", {"error_code": job.error_code, "details": details or {}})
    if dst in TERMINAL:
        job.finished_at = now
        job.lease_owner, job.lease_expires_at = None, None
        v = db.get(SubtitleVersion, job.version_id, with_for_update=True)
        if v is not None and v.status == "in_progress":
            v.status = "complete" if dst == "completed" else "partial"
        emit(db, job, TERMINAL_EVENT[dst], {"status": dst, "error_code": job.error_code, "version_id": job.version_id})


def upsert_cue(db: Session, job: Job, cue: dict) -> bool:
    """幂等合并字幕：较新 revision 才写入；定稿不再改写。返回是否产生新事件。"""
    for k in ("cue_id", "revision", "start_ms", "end_ms", "source_text", "target_text", "finalized"):
        if k not in cue:
            raise AppError("request.invalid", f"cue 缺少 {k}")
    if not (0 <= cue["start_ms"] < cue["end_ms"]):
        raise AppError("request.invalid", "cue 时间区间无效")
    if cue["finalized"] is not True:
        raise AppError("request.invalid", "只保存定稿的字幕行")  # ISS-164：真实路径都直接写定稿，未定稿的消息 cue.upsert 已删除
    existing = db.scalars(
        select(TranslatedCue).where(TranslatedCue.version_id == job.version_id, TranslatedCue.cue_id == cue["cue_id"]).with_for_update()
    ).first()
    if existing is not None and (existing.finalized or existing.revision >= cue["revision"]):
        return False
    stmt = insert(TranslatedCue).values(
        version_id=job.version_id,
        cue_id=cue["cue_id"],
        revision=cue["revision"],
        epoch=cue.get("epoch", 0),
        start_ms=cue["start_ms"],
        end_ms=cue["end_ms"],
        source_text=cue["source_text"],
        target_text=cue["target_text"],
        finalized=cue["finalized"],
        sentence_id=cue.get("sentence_id"),
        updated_at=utcnow(),
    )
    stmt = stmt.on_conflict_do_update(
        index_elements=["version_id", "cue_id"],
        set_={c: getattr(stmt.excluded, c) for c in ("revision", "epoch", "start_ms", "end_ms", "source_text", "target_text", "finalized", "sentence_id", "updated_at")},
    )
    db.execute(stmt)
    payload = {"version_id": job.version_id, **{k: cue[k] for k in ("cue_id", "revision", "start_ms", "end_ms", "source_text", "target_text", "finalized")}, "epoch": cue.get("epoch", 0), "sentence_id": cue.get("sentence_id")}
    emit(db, job, "cue.finalized", payload)
    if cue["target_text"] and job.first_cue_ms is None:
        record_safely(db, "首条字幕", lambda: record_first_cue(db, job))
    return True


# ---------------- 用例 ----------------


def _request_hash(req: JobCreate) -> str:
    return hashlib.sha256(json.dumps(req.model_dump(mode="json"), sort_keys=True).encode()).hexdigest()


def _check_profile(db: Session, user_id: str, profile_id: str | None, purpose: str) -> None:
    if profile_id is None:
        return
    p = db.get(ModelProfile, profile_id)
    if p is None or p.owner_id != user_id or p.purpose != purpose:
        raise AppError("not_found", details={"field": f"{purpose}_profile_id"})


def job_progress(db: Session, job: Job) -> dict | None:
    v = db.get(SubtitleVersion, job.version_id)
    if (job.config_snapshot or {}).get("source_path") == "audio":
        out = 0
        if v is not None:
            out = db.scalar(
                select(func.count(func.distinct(func.coalesce(TranslatedCue.sentence_id, TranslatedCue.cue_id)))).where(
                    TranslatedCue.version_id == v.id, TranslatedCue.finalized.is_(True), TranslatedCue.target_text != ""
                )
            ) or 0
        failed = int(((v.generation_metadata or {}) if v else {}).get("failed_cues", 0))
        refused = int(((v.generation_metadata or {}) if v else {}).get("refused_cues", 0))
        until = prepared_until(db, job, v) if v is not None else None
        return {"done": out, "total": out, "failed": failed, "refused": refused, "received_ms": int((job.capture or {}).get("received_ms", 0)), "prepared_until_ms": until, "prepared_from_ms": int((job.playback or {}).get("position_ms", 0)) if until is not None else None}
    if v is None or v.source_track_id is None:
        return None
    total = db.scalar(select(func.count()).select_from(SourceCue).where(SourceCue.track_id == v.source_track_id)) or 0
    done = db.scalar(select(func.count()).select_from(TranslatedCue).where(TranslatedCue.version_id == v.id, TranslatedCue.finalized.is_(True))) or 0
    failed = int((v.generation_metadata or {}).get("failed_cues", 0))
    refused = int((v.generation_metadata or {}).get("refused_cues", 0))
    return {"done": done, "total": total, "failed": failed, "refused": refused}


PREPARED_GAP_MS = 1_500  # 已处理的视频时间之间小于这么长的空隙（切段与换算误差）不算断开


def prepared_until(db: Session, job: Job, v: SubtitleVersion) -> int | None:
    pos = int((job.playback or {}).get("position_ms", 0))
    # 不算“已覆盖”的段：它也可能指同一段时间还在排队 / 识别中（来源 a / b / c 重叠），还没准备好（S2b 真实冒烟发现）
    rows = db.execute(select(AsrSegment.media_start_ms, AsrSegment.media_end_ms).where(AsrSegment.version_id == v.id, AsrSegment.status.in_(("done", "silent")), AsrSegment.media_start_ms.is_not(None))).all()
    ranges: list[list[int]] = []
    for a, b in sorted((a, b) for a, b in rows if b > a):
        if ranges and a <= ranges[-1][1] + PREPARED_GAP_MS:
            ranges[-1][1] = max(ranges[-1][1], b)
        else:
            ranges.append([a, b])
    hit = next((r for r in ranges if r[0] - PREPARED_GAP_MS <= pos <= r[1]), None)
    if hit is None:
        return None
    end = hit[1]
    if v.source_track_id:
        done = select(TranslatedCue.cue_id).where(TranslatedCue.version_id == v.id, TranslatedCue.finalized.is_(True))
        first = db.scalar(select(func.min(SourceCue.start_ms)).where(SourceCue.track_id == v.source_track_id, SourceCue.cue_id.not_in(done), SourceCue.end_ms > pos, SourceCue.start_ms < end))
        if first is not None:
            end = max(pos, first)
    return end


def _rate_limited(db: Session, job: Job) -> bool:
    """只看“按服务商要求等到何时”：下一次处理时间在将来还可能是出错后等待、等补标点，不是限流（ISS-206）"""
    if job.status != "running":
        return False
    from vco.app.audio import waiting  # app.audio 引用本模块，放函数里避免互相引用

    return waiting(job.capture or {}, db_now(db))


def _audio_view(db: Session, job: Job) -> dict | None:
    from vco.app.audio import audio_view  # app.audio 引用本模块，放函数里避免互相引用

    return audio_view(db, job)


def job_view(db: Session, job: Job) -> dict:
    item = db.scalars(select(LibraryItem).where(LibraryItem.owner_id == job.owner_id, LibraryItem.subtitle_version_id == job.version_id)).first()
    video = db.get(Video, job.video_id)
    snap = job.config_snapshot or {}
    return {
        "id": job.id,
        "status": job.status,
        "mode": job.mode,
        "error_code": job.error_code,
        "error_purpose": job.error_purpose,
        "version_id": job.version_id,
        "parent_job_id": job.parent_job_id,
        "video": {"id": video.id, "platform": video.platform, "canonical_url": video.canonical_url, "duration_ms": video.duration_ms} if video else None,
        "title": item.title if item else "",
        "source_language": snap.get("source_language"),
        "target_language": snap.get("target_language"),
        "domain": snap.get("domain"),
        "source_path": snap.get("source_path"),
        "audio": _audio_view(db, job),
        "progress": job_progress(db, job),
        "rate_limited": _rate_limited(db, job),
        "initiated_by": "extension",
        "last_event_seq": job.last_event_seq,
        "created_at": job.created_at.isoformat(),
        "updated_at": job.updated_at.isoformat(),
        "finished_at": job.finished_at.isoformat() if job.finished_at else None,
    }


def epoch_base(job: Job) -> int:
    """录音路径句子编号的段号起点（F09.3）：插件每次都从 0 起算，接着做的任务从这份字幕已用过的段号之后编号，免得和上一次重复。"""
    return int((job.config_snapshot or {}).get("epoch_base", 0))


def continued(job: Job) -> bool:
    """接着做的任务（F09.3 接着生成、F10.6 沿用一句都没有的部分字幕、F11.3 复制后接着做）：完成判断按整份字幕。
    按设置快照带段号起点来认（更早的 fill_gaps 任务没有）"""
    return job.mode == "fill_gaps" and "epoch_base" in (job.config_snapshot or {})


SOURCE_KIND = S.TRACK_KIND


def version_source_kind(db: Session, v: SubtitleVersion) -> str | None:
    if v.source_track_id is None:
        return None
    t = db.get(SourceTrack, v.source_track_id)
    return SOURCE_KIND.get(t.source_type) if t is not None else None


def continue_check(user_id: str, v: SubtitleVersion) -> bool:
    """F09.3 / F10.7 共用。开始任务另查是否对得上（fits_request），资料库另查（library.continue_at）。"""
    return (
        v.owner_id == user_id
        and v.status == "partial"
        and not (not fake_model_provider(get_settings()) and bool((v.generation_metadata or {}).get("simulated")))
    )


def _continuable(db: Session, user_id: str, req: JobCreate, domain_hash: str) -> SubtitleVersion:
    vid = req.continue_version_id or ""
    v = db.get(SubtitleVersion, vid, with_for_update=True) if len(vid) <= 40 else None
    if v is None or not continue_check(user_id, v) or not fits_request(db, v, req, domain_hash):
        raise AppError("version.not_continuable")
    return v


def fits_request(db: Session, v: SubtitleVersion, req: JobCreate, domain_hash: str) -> bool:
    if (
        v.video_id != req.video_id
        or v.target_language != req.target_language
        or v.domain_hash != domain_hash
        or (req.source_language != "auto" and v.source_language != req.source_language)
    ):
        return False
    kind = version_source_kind(db, v)
    return kind is None or kind == (req.source_path or "human_caption")


def _next_epoch_base(db: Session, version_id: str) -> int:
    """也看原文句子编号“a{段号}.{帧}”里的段号：复制别人共享的字幕（F11.3）时句子带过来了，任务没有。"""
    top = -1
    for job in db.scalars(select(Job).where(Job.version_id == version_id)).all():
        local = db.scalar(select(func.max(JobChunk.epoch)).where(JobChunk.job_id == job.id))
        top = max(top, epoch_base(job) + (local if local is not None else -1))
    track = db.scalar(select(SubtitleVersion.source_track_id).where(SubtitleVersion.id == version_id))
    if track is not None:
        for cue_id in db.scalars(select(SourceCue.cue_id).where(SourceCue.track_id == track, SourceCue.cue_id.like("a%.%"))).all():
            g = cue_id[1:].split(".", 1)[0]
            if g.isdigit():
                top = max(top, int(g))
    return top + 1


def _empty_same(db: Session, user_id: str, req: JobCreate, domain_hash: str) -> SubtitleVersion | None:
    q = select(SubtitleVersion).where(
        SubtitleVersion.owner_id == user_id,
        SubtitleVersion.video_id == req.video_id,
        SubtitleVersion.source_language == (req.source_language if req.source_language != "auto" else "und"),
        SubtitleVersion.target_language == req.target_language,
        SubtitleVersion.domain_hash == domain_hash,
        SubtitleVersion.status == "partial",
        ~exists().where(TranslatedCue.version_id == SubtitleVersion.id),
        or_(SubtitleVersion.source_track_id.is_(None), ~exists().where(SourceCue.track_id == SubtitleVersion.source_track_id)),
        # 来源要与这次相同（或还没有原文轨道），否则“接着做”会因来源不一致被拒，之后每次再开始都被拒（独立审查高 1）
        or_(
            SubtitleVersion.source_track_id.is_(None),
            exists().where(SourceTrack.id == SubtitleVersion.source_track_id, SourceTrack.source_type == S.track_type(req.source_path or S.HUMAN)),
        ),
    )
    if not fake_model_provider(get_settings()):
        q = q.where(SubtitleVersion.generation_metadata["simulated"].as_boolean().is_not(True))
    return db.scalars(q.order_by(SubtitleVersion.created_at.desc()).limit(1)).first()


def find_cached_version(db: Session, user_id: str, req: JobCreate, domain_hash: str) -> SubtitleVersion | None:
    q = select(SubtitleVersion).where(
        SubtitleVersion.owner_id == user_id,
        SubtitleVersion.video_id == req.video_id,
        SubtitleVersion.target_language == req.target_language,
        SubtitleVersion.domain_hash == domain_hash,
        SubtitleVersion.status == "complete",
    )
    if not fake_model_provider(get_settings()):
        # 真实模式不复用模拟模型生成的字幕（ISS-031 ⑤：假译文不能被当成已保存字幕）
        q = q.where(SubtitleVersion.generation_metadata["simulated"].as_boolean().is_not(True))
    if req.source_language != "auto":
        q = q.where(SubtitleVersion.source_language == req.source_language)
    return db.scalars(q.order_by(SubtitleVersion.created_at.desc()).limit(1)).first()


def create_job(db: Session, user_id: str, idem_key: str, req: JobCreate) -> tuple[dict, bool]:
    """返回 (结果, 是否新建)。"""
    if not (8 <= len(idem_key) <= 100):
        raise AppError("request.invalid", "Idempotency-Key 长度应为 8–100")
    if req.source_path == "audio" and req.audio_upload != "segments":
        # 旧插件（S3 D8）：面板显示现有的“开始失败”，不新增文字（S3-Q4）
        raise AppError("request.invalid", "插件版本太旧", {"field": "audio_upload"})
    rh = _request_hash(req)
    existing = db.scalars(select(Job).where(Job.owner_id == user_id, Job.idempotency_key == idem_key)).first()
    if existing is not None:
        if existing.request_hash != rh:
            raise AppError("job.idempotency_conflict")
        return {"job": job_view(db, existing), "cache_hit": False}, False
    if db.get(Video, req.video_id) is None:
        raise AppError("not_found", details={"field": "video_id"})
    # 只看这次带的时长，不看视频登记的：登记的所有账户共用，登记错了会挡住所有人（独立审查中 1，用户 2026-10-18 决定）
    max_ms = get_settings().max_video_duration_s * 1000
    if req.video_meta.duration_ms is not None and req.video_meta.duration_ms > max_ms:
        raise AppError("request.invalid", "视频超过时长上限", {"reason": "too_long", "max_duration_ms": max_ms})
    _check_profile(db, user_id, req.translation_profile_id, "translation")
    _check_profile(db, user_id, req.asr_profile_id, "asr")
    if req.domain.id == "custom" and not (req.domain.custom_text or "").strip():
        raise AppError("request.invalid", "自定义领域需要描述", {"field": "domain.custom_text"})
    dh = domain_fingerprint(req.domain.id, req.domain.custom_text)
    if req.continue_shared_version_id is not None:
        if req.force_regenerate or req.continue_version_id is not None:
            raise AppError("request.invalid", "补上共享字幕缺的部分不能与接着做 / 重新生成同时选", {"field": "continue_shared_version_id"})
        return _continue_shared(db, user_id, idem_key, rh, req, dh)
    if req.continue_version_id is not None:
        if req.force_regenerate:
            raise AppError("request.invalid", "接着做与重新生成不能同时选", {"field": "continue_version_id"})
        return _continue(db, user_id, idem_key, rh, req, dh)
    if not req.force_regenerate:
        cached = find_cached_version(db, user_id, req, dh)
        if cached is not None:
            return {"job": None, "cache_hit": True, "version_id": cached.id}, False
    active = db.scalars(select(Job.id).where(Job.owner_id == user_id, Job.status.in_(ACTIVE))).first()
    if active:
        raise AppError("job.active_exists", details={"active_job_id": active})
    if not req.force_regenerate:
        # F10.6 / ISS-066
        empty = _empty_same(db, user_id, req, dh)
        if empty is not None:
            out = _continue(db, user_id, idem_key, rh, req.model_copy(update={"continue_version_id": empty.id}), dh)
            if out[1]:
                # 重新开始的这张卡排到资料库最前（与原来新建一份时一样；用户 2026-10-14 要求）
                for item in db.scalars(select(LibraryItem).where(LibraryItem.owner_id == user_id, LibraryItem.subtitle_version_id == empty.id)).all():
                    item.created_at = utcnow()
            return out

    version = SubtitleVersion(
        id=new_id("sub"),
        owner_id=user_id,
        video_id=req.video_id,
        source_language=req.source_language if req.source_language != "auto" else "und",
        target_language=req.target_language,
        domain_id=req.domain.id,
        domain_hash=dh,
        generation_metadata={"domain_custom_text": req.domain.custom_text, **({"simulated": True} if fake_model_provider(get_settings()) else {})},
    )
    m = req.video_meta
    item = LibraryItem(id=new_id("lib"), owner_id=user_id, video_id=req.video_id, subtitle_version_id=version.id, title=m.title, author=m.author, cover_url=m.cover_url, duration_ms=m.duration_ms)
    videos.remember_meta(db, req.video_id, m.title, m.cover_url)
    job = Job(
        id=new_id("job"),
        owner_id=user_id,
        video_id=req.video_id,
        version_id=version.id,
        mode="generate",
        source_policy=req.source_policy,
        status="created",
        config_snapshot={
            "source_language": req.source_language,
            "target_language": req.target_language,
            "domain": req.domain.model_dump(),
            "translation_profile_id": req.translation_profile_id,
            "asr_profile_id": req.asr_profile_id,
            "source_policy": req.source_policy,
            "source_path": req.source_path,
        },
        idempotency_key=idem_key,
        request_hash=rh,
        playback={"position_ms": req.initial_position_ms, "rate": 1.0, "epoch": 0},
    )
    try:
        with db.begin_nested():
            db.add(version)
            db.flush()
            db.add_all([item, job])
            db.flush()
    except IntegrityError as e:
        # 并发：另一请求已用同一键创建，或已有进行中任务
        if "ux_jobs_one_active_per_owner" in str(e.orig):
            active = db.scalars(select(Job.id).where(Job.owner_id == user_id, Job.status.in_(ACTIVE))).first()
            raise AppError("job.active_exists", details={"active_job_id": active}) from None
        again = db.scalars(select(Job).where(Job.owner_id == user_id, Job.idempotency_key == idem_key)).first()
        if again is not None and again.request_hash == rh:
            return {"job": job_view(db, again), "cache_hit": False}, False
        raise AppError("job.idempotency_conflict") from None
    job = _lock(db, job.id)
    emit(db, job, "job.state", {"status": "created", "error_code": None})
    audit(db, user_id, "job.create", job.id)
    return {"job": job_view(db, job), "cache_hit": False}, True


def _continue(db: Session, user_id: str, idem_key: str, rh: str, req: JobCreate, dh: str) -> tuple[dict, bool]:
    # 先查进行中任务：两台电脑同时接着做时，后一个看到“已有进行中任务”（Plan 3.1；独立审查一般 7）
    active = db.scalars(select(Job.id).where(Job.owner_id == user_id, Job.status.in_(ACTIVE))).first()
    if active:
        raise AppError("job.active_exists", details={"active_job_id": active})
    version = _continuable(db, user_id, req, dh)
    parent = db.scalars(select(Job.id).where(Job.version_id == version.id).order_by(Job.created_at.desc()).limit(1)).first()
    meta = dict(version.generation_metadata or {})
    meta["failed_cues"] = 0
    meta["refused_cues"] = 0  # 没翻译成功、被模型拒绝（ISS-094）的句数都从这次重新计数：完成判断只看这份字幕现在还缺什么（F09.3）
    meta["continued"] = int(meta.get("continued", 0)) + 1
    version.generation_metadata = meta
    flag_modified(version, "generation_metadata")
    version.status = "in_progress"
    job = Job(
        id=new_id("job"),
        owner_id=user_id,
        video_id=req.video_id,
        version_id=version.id,
        parent_job_id=parent,
        mode="fill_gaps",
        source_policy=req.source_policy,
        status="created",
        config_snapshot={
            "source_language": req.source_language,
            "target_language": req.target_language,
            "domain": req.domain.model_dump(),
            "translation_profile_id": req.translation_profile_id,
            "asr_profile_id": req.asr_profile_id,
            "source_policy": req.source_policy,
            "source_path": req.source_path,
            "epoch_base": _next_epoch_base(db, version.id),
        },
        idempotency_key=idem_key,
        request_hash=rh,
        playback={"position_ms": req.initial_position_ms, "rate": 1.0, "epoch": 0},
    )
    try:
        with db.begin_nested():
            db.add(job)
            db.flush()
    except IntegrityError as e:
        if "ux_jobs_one_active_per_owner" in str(e.orig):
            active = db.scalars(select(Job.id).where(Job.owner_id == user_id, Job.status.in_(ACTIVE))).first()
            raise AppError("job.active_exists", details={"active_job_id": active}) from None
        again = db.scalars(select(Job).where(Job.owner_id == user_id, Job.idempotency_key == idem_key)).first()
        if again is not None and again.request_hash == rh:
            return {"job": job_view(db, again), "cache_hit": False}, False
        raise AppError("job.idempotency_conflict") from None
    job = _lock(db, job.id)
    emit(db, job, "job.state", {"status": "created", "error_code": None})
    audit(db, user_id, "job.continue", job.id)
    return {"job": job_view(db, job), "cache_hit": False}, True


def _continue_shared(db: Session, user_id: str, idem_key: str, rh: str, req: JobCreate, dh: str) -> tuple[dict, bool]:
    from vco.app import copying  # 避免循环引用（copying 用到本模块）

    active = db.scalars(select(Job.id).where(Job.owner_id == user_id, Job.status.in_(ACTIVE))).first()
    if active:
        raise AppError("job.active_exists", details={"active_job_id": active})
    src = copying.lock_source(db, user_id, req.continue_shared_version_id)
    # 同一请求同时发了两次：后一次等锁期间前一次已复制并建好任务，返回那个任务（独立审查低 5）
    again = db.scalars(select(Job).where(Job.owner_id == user_id, Job.idempotency_key == idem_key)).first()
    if again is not None:
        if again.request_hash != rh:
            raise AppError("job.idempotency_conflict")
        return {"job": job_view(db, again), "cache_hit": False}, False
    copy = copying.copy_shared(db, user_id, req, dh, src)
    return _continue(db, user_id, idem_key, rh, req.model_copy(update={"continue_version_id": copy.id, "continue_shared_version_id": None}), dh)


def list_jobs(db: Session, user_id: str, limit: int = 20, before: str | None = None) -> dict:
    limit = max(1, min(limit, 50))
    q = select(Job).where(Job.owner_id == user_id)
    if before:
        anchor = db.get(Job, before)
        if anchor is None or anchor.owner_id != user_id:
            raise AppError("request.invalid", "cursor 无效")
        q = q.where((Job.created_at, Job.id) < (anchor.created_at, anchor.id))
    rows = db.scalars(q.order_by(Job.created_at.desc(), Job.id.desc()).limit(limit + 1)).all()
    return {"items": [job_view(db, j) for j in rows[:limit]], "next_cursor": rows[limit - 1].id if len(rows) > limit else None}


def cancel_job(db: Session, user_id: str, job_id: str, reason: str = "user") -> dict:
    job = own_job(db, user_id, job_id, lock=True)
    if job.status not in TERMINAL:
        if (job.config_snapshot or {}).get("source_path") == "audio":
            cap = dict(job.capture or {})
            cap.setdefault("ended", True)
            cap.setdefault("reason", reason)
            cap["drain"] = True
            job.capture = cap
            flag_modified(job, "capture")
            job.run_after = db_now(db)
        transition(db, job, "cancelled")
        audit(db, user_id, "job.cancel", job.id)
    return job_view(db, job)


def resume_job(db: Session, user_id: str, job_id: str) -> dict:
    job = own_job(db, user_id, job_id, lock=True)
    if job.status != "blocked_configuration":
        raise AppError("job.invalid_transition", details={"from": job.status, "to": "probing"})
    snap = dict(job.config_snapshot or {})
    for purpose in ("translation", "asr"):
        pid = snap.get(f"{purpose}_profile_id")
        p = db.get(ModelProfile, pid) if pid else None
        if p is None or p.owner_id != user_id:
            cur = db.scalars(select(ModelProfile.id).where(ModelProfile.owner_id == user_id, ModelProfile.purpose == purpose).order_by(ModelProfile.created_at.desc()).limit(1)).first()
            if cur:
                snap[f"{purpose}_profile_id"] = cur
    if snap != job.config_snapshot:
        job.config_snapshot = snap
        flag_modified(job, "config_snapshot")
    transition(db, job, "probing")
    job.run_after = db_now(db)
    return job_view(db, job)


PREFETCH_FAILURES_KEEP = 20
DRAG_MS = 3000  # 播放位置比应该在的范围多跳这么多（毫秒）算拖动（S2a）


def dragged(cur: dict, position_ms: int, epoch: int) -> bool:
    """epoch 是插件读位置时的毫秒时间、每次都不同，不能拿“标记变了”当拖动（C4 R-P2-21）。"""
    last_epoch = int(cur.get("epoch", 0))
    last = int(cur.get("position_ms", 0))
    if last_epoch <= 0:
        return epoch != last_epoch or abs(position_ms - last) > DRAG_MS
    ahead = (epoch - last_epoch) * float(cur.get("rate", 1.0))
    return position_ms < last - DRAG_MS or position_ms > last + ahead + DRAG_MS


def update_playback(db: Session, user_id: str, job_id: str, position_ms: int, rate: float, epoch: int, prefetch_failure: str | None = None, waiting: bool = False) -> dict:
    if position_ms < 0 or not (0.25 <= rate <= 4.0) or epoch < 0:
        raise AppError("request.invalid")
    job = own_job(db, user_id, job_id, lock=True)
    cur = job.playback or {}
    if epoch < int(cur.get("epoch", 0)):
        return {"accepted": False, "playback": cur}
    now = db_now(db)
    if (job.config_snapshot or {}).get("source_path") == "audio" and dragged(cur, position_ms, epoch):
        job.run_after = now
    job.playback = {"position_ms": position_ms, "rate": rate, "epoch": epoch}
    if (job.config_snapshot or {}).get("source_path") == "audio" and job.status not in TERMINAL:
        # 也算“插件还在”：暂停时没有声音上传（F07.3）
        cap = dict(job.capture or {})
        cap["seen"] = now.isoformat()
        cap["pos_at"] = cap["seen"]
        cap["waiting"] = bool(waiting)
        if prefetch_failure:
            fails = list(cap.get("prefetch_failures") or [])[-(PREFETCH_FAILURES_KEEP - 1) :]
            fails.append({"at": utcnow().isoformat(), "position_ms": position_ms, "reason": prefetch_failure})
            cap["prefetch_failures"] = fails
        job.capture = cap
        flag_modified(job, "capture")
    return {"accepted": True, "playback": job.playback}


def snapshot(db: Session, user_id: str, job_id: str) -> dict:
    job = own_job(db, user_id, job_id, lock=True)
    cues = db.scalars(select(TranslatedCue).where(TranslatedCue.version_id == job.version_id).order_by(TranslatedCue.start_ms, TranslatedCue.cue_id)).all()
    version = db.get(SubtitleVersion, job.version_id)
    return {
        "job": job_view(db, job),
        "simulated": bool((version.generation_metadata or {}).get("simulated")) if version else False,
        "last_event_seq": job.last_event_seq,
        "cues": [
            {"cue_id": c.cue_id, "revision": c.revision, "epoch": c.epoch, "start_ms": c.start_ms, "end_ms": c.end_ms, "source_text": c.source_text, "target_text": c.target_text, "finalized": c.finalized, "sentence_id": c.sentence_id}
            for c in cues
        ],
        "failed_ranges": failed_ranges(db, job),
    }


def failed_ranges(db: Session, job: Job) -> list[list[int]]:
    """与推送 cue.failed 同一口径（ISS-179）。"""
    if (job.config_snapshot or {}).get("source_path") == "audio":
        return []
    rows = db.execute(
        select(ProcessedInterval.start_ms, ProcessedInterval.end_ms)
        .where(ProcessedInterval.job_id == job.id, ProcessedInterval.stage == "translated", ProcessedInterval.result_type == "gap")
        .order_by(ProcessedInterval.start_ms, ProcessedInterval.end_ms)
    ).all()
    return [[a, b] for a, b in rows]


EVENTS_PAGE = 200  # 推送每次补读最多几条（S4 推送延迟据此判断“补发历史是否已追平”）


def events_after(db: Session, job_id: str, after_seq: int, limit: int = EVENTS_PAGE) -> list[JobEvent]:
    return list(db.scalars(select(JobEvent).where(JobEvent.job_id == job_id, JobEvent.event_seq > after_seq).order_by(JobEvent.event_seq).limit(limit)).all())


def gone_events(job_id: str, version_id: str, after_seq: int) -> list[tuple[int, str, dict]]:
    base = {"schema_version": SCHEMA_VERSION, "job_id": job_id, "status": "cancelled", "error_code": None}
    return [(after_seq + 1, "job.state", base), (after_seq + 2, TERMINAL_EVENT["cancelled"], {**base, "version_id": version_id})]


def cursor_expired(db: Session, job: Job, after_seq: int) -> bool:
    if after_seq >= job.last_event_seq:
        return False
    oldest = db.scalar(select(func.min(JobEvent.event_seq)).where(JobEvent.job_id == job.id))
    return oldest is None or oldest > after_seq + 1


def block_jobs_using_profile(db: Session, user_id: str, profile_id: str, code: str) -> None:
    """删除密钥或配置后，使用它的进行中任务进入“需要处理”。"""
    rows = db.scalars(select(Job).where(Job.owner_id == user_id, Job.status.in_(ACTIVE)).with_for_update()).all()
    for job in rows:
        snap = job.config_snapshot or {}
        if profile_id in (snap.get("translation_profile_id"), snap.get("asr_profile_id")) and can_transition(job.status, "blocked_configuration"):
            transition(db, job, "blocked_configuration", error_code=code)
