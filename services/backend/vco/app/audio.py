"""说明书：docs/reference/api.md 3.9（上传声音、录音结束）（改这里时同步更新）。上传内容不可信：格式、长度、帧范围、时间点、速度都重新检查。
临时声音的登记与删除（after_commit、discard 等）处理程序、删除字幕和删除账户也用。"""

from __future__ import annotations

import base64
import binascii
import hashlib
import logging
import os
import struct
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, Field
from sqlalchemy import event, func, select, text, update
from sqlalchemy.orm import Session
from sqlalchemy.orm.attributes import flag_modified

from vco.app.common import db_now, utcnow
from vco.app.jobs import job_view, own_job, transition
from vco.config import get_settings
from vco.domain import ogg
from vco.domain.audio_rules import SAMPLE_RATE
from vco.errors import AppError
from vco.ids import new_id
from vco.models import JobChunk, TemporaryAsset

log = logging.getLogger("vco.app.audio")

MAX_ANCHORS = 60
TAIL_FRAMES = 512  # 一段可比最长一段多出不足一格（语音检测每格 512 帧）的尾巴
WAV_HEADER = 44
ACCEPT_STATES = ("created", "probing", "awaiting_capture", "running")
RATE_WINDOW_S = 60
RATE_MAX_AUDIO_S = 150  # 2 倍速 + 断网后补传
RATE_MAX_AHEAD_S = 300  # 提前拿到的声音（a / b）一下子会来得多：开头、每次拖动各约 40 秒
MAX_JOB_AUDIO_S = 3 * 3600
MAX_MEDIA_MS = 24 * 3600 * 1000


class Anchor(BaseModel):
    f: int = Field(ge=0, le=2**50)
    m: int = Field(ge=0, le=10**10)
    r: float = Field(ge=0.25, le=4.0)


class SegmentIn(BaseModel):
    """插件切好的一段（S3 D4）"""

    epoch: int = Field(ge=0, le=1_000_000)
    seq: int = Field(ge=0, le=10_000_000)
    source: Literal["a", "b", "c"]
    start_frame: int = Field(ge=0, le=2**50)
    end_frame: int = Field(ge=0, le=2**50)
    audio_start_frame: int | None = Field(default=None, ge=0, le=2**50)
    format: Literal["opus", "wav", "silent"]
    # 这里只防明显过大的请求（约 90 秒的 WAV）；按设置里最长一段算的上限在 _check_audio 里查（独立审查 L5）
    audio: str | None = Field(default=None, min_length=4, max_length=4_000_000)
    sha256: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")
    anchors: list[Anchor] = Field(default_factory=list, max_length=MAX_ANCHORS)
    gap_ms: int = Field(default=0, ge=0, le=10**8)
    # 处理程序判断“段内最后一句已说完”用（worker/audio.py 的 _quiet_s，独立审查 H1）
    idle_ms: int | None = Field(default=None, ge=0, le=86_400_000)


class CaptureEndIn(BaseModel):
    reason: Literal["user", "ended", "navigate", "closed", "logout", "error"]


def utc_iso(t: datetime) -> str:
    return t.astimezone(UTC).isoformat()


def waiting(cap: dict, now: datetime) -> bool:
    """按时刻比较，不按文字比较（2026-10-11 独立审查 B6）。"""
    until = cap.get("wait_until")
    if not until:
        return False
    try:
        return datetime.fromisoformat(until) > now  # until 由处理程序按数据库时间写，now 也是数据库时间（C6）
    except ValueError:
        return False


_BACKEND = Path(__file__).resolve().parents[2]  # services/backend


def audio_root() -> Path:
    """临时声音目录：相对路径从 services/backend 算起，与从哪里启动无关（后端服务与处理程序看的是同一个，PLAN-015-v1-A4 Q3）"""
    p = Path(get_settings().audio_dir)
    return p if p.is_absolute() else _BACKEND / p


def audio_dir(job_id: str) -> Path:
    return audio_root() / job_id


def is_audio(job) -> bool:
    return (job.config_snapshot or {}).get("source_path") == "audio"


def remove_all(job_id: str) -> None:
    d = audio_dir(job_id)
    if d.is_dir():
        for p in d.iterdir():
            p.unlink(missing_ok=True)
        d.rmdir()


_AFTER_COMMIT = "vco_audio_after_commit"  # db.info 里这次事务提交后才删的临时声音
_RECORD_LOCK_TIMEOUT = "5s"  # 提交后写删除时间最多等锁多久：等不到就留给兜底清理，不卡住请求


def after_commit(db: Session, fn, *args) -> None:
    """登记一个删除动作：这次事务提交成功后才做，撤回时不做（PLAN-015-v1-A4 Q2：先删文件、后保存，保存撤回后声音就没了）。
    同一事务里登记两次同样的动作只做一次"""
    db.connection()  # 事务还没开始时先开始：撤回时一定有撤回事件，登记随之作废
    db.info.setdefault(_AFTER_COMMIT, {})[(fn, args)] = None


@event.listens_for(Session, "after_commit")
def _run_after_commit(db: Session) -> None:
    if db.in_nested_transaction():
        return  # 只是保存点提交（如数据库互等时自动重做一次），外层事务还没提交、还锁着登记记录：等外层提交再删
    for fn, args in db.info.pop(_AFTER_COMMIT, {}):
        try:
            fn(*args)
        except Exception:  # 数据已保存：删不掉的留给兜底清理，不能让已提交的请求报错
            log.warning("提交后删除临时声音失败，留给兜底清理: %s", args, exc_info=True)


@event.listens_for(Session, "after_rollback")
def _drop_after_commit(db: Session) -> None:
    # 保存点撤回时也触发：这次事务登记的全部作废，包括保存点之前登记的（宁可留给兜底清理，不误删）。
    # 删除字幕遇到数据库互等自动重做时（retry_deadlock_once），重做的那一次会重新登记
    db.info.pop(_AFTER_COMMIT, None)


def remove_files(paths: tuple[Path, ...]) -> None:
    for p in paths:
        p.unlink(missing_ok=True)


def _remove_and_record(job_id: str, remove) -> None:
    try:
        remove(job_id)
    except OSError:
        log.warning("临时声音删除失败，留给兜底清理: %s", job_id, exc_info=True)
        return
    from vco.db import session_scope

    with session_scope() as db:  # 原事务已提交：另开一个写删除时间（按存放位置，任务行可能已随删除字幕一起删掉）
        db.execute(text(f"set local lock_timeout = '{_RECORD_LOCK_TIMEOUT}'"))
        db.execute(update(TemporaryAsset).where(TemporaryAsset.storage_key == f"audio/{job_id}", TemporaryAsset.kind == "audio", TemporaryAsset.deleted_at.is_(None)).values(deleted_at=utcnow()))


def discard(db: Session, job_id: str, remove=None) -> None:
    """删除这个任务的临时声音，并在登记记录上写删除时间（F09.2；F10.5 删除字幕、删除账户时也用）。
    这次事务提交成功后才删（A4 Q2）；删除失败（文件被占用等）不写删除时间，留给兜底清理下次再删。
    remove：处理程序传入它自己的删除函数（测试里可替换）"""
    after_commit(db, _remove_and_record, job_id, remove or remove_all)


def register_audio(db: Session, job) -> None:
    """调用者已锁住任务行。"""
    if db.scalar(select(TemporaryAsset.id).where(TemporaryAsset.job_id == job.id, TemporaryAsset.kind == "audio", TemporaryAsset.deleted_at.is_(None)).limit(1)):
        return
    db.add(TemporaryAsset(id=new_id("tmp"), owner_id=job.owner_id, job_id=job.id, storage_key=f"audio/{job.id}", kind="audio", expires_at=db_now(db) + timedelta(hours=get_settings().temp_audio_max_h)))


def _write(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    with open(tmp, "wb") as f:
        f.write(data)
    os.replace(tmp, path)


def _anchor(a: Anchor, source: str) -> dict:
    """a / b 的时间点已是准确的视频时间：记 l = 0（不扣录音延迟）；c 不记，按默认 80 毫秒扣"""
    d = a.model_dump()
    if source in ("a", "b"):
        d["l"] = 0
    return d


def reject_chunk(db: Session, user_id: str, job_id: str) -> dict:
    job = own_job(db, user_id, job_id)
    raise AppError("audio.not_accepting", details={"status": job.status, "reason": "client_outdated"})


# ---------------- 切段设置与格式（S3 D3、D7） ----------------


def audio_format(profile) -> str:
    """自建 WhisperX 一律 WAV（一级 Plan Q9）；没测过收不收 Opus（S3 以前保存）的用 WAV（S3-Q5）。"""
    if profile is None or profile.protocol == "whisperx":
        return "wav"
    return "opus" if (profile.capabilities or {}).get("asr_opus") == "supported" else "wav"


def min_seg_s(endpoint: str | None) -> float:
    """Groq 每分钟限 20 次，所以每段要更长。"""
    s = get_settings()
    return s.audio_groq_min_seg_s if "groq.com" in (endpoint or "") else s.audio_min_seg_s


def _profile_protocol(db: Session, job) -> str | None:
    from vco.models import ModelProfile

    pid = (job.config_snapshot or {}).get("asr_profile_id")
    profile = db.get(ModelProfile, pid) if pid else None
    return profile.protocol if profile else None


def audio_view(db: Session, job) -> dict | None:
    """数字只在后端设置里定义（S3-Q2 = A）。"""
    if not is_audio(job):
        return None
    from vco.models import ModelProfile

    pid = (job.config_snapshot or {}).get("asr_profile_id")
    profile = db.get(ModelProfile, pid) if pid else None
    return audio_rules(audio_format(profile), profile.endpoint if profile else None)


def audio_rules(fmt: str, endpoint: str | None) -> dict:
    """不读数据库；压测工具 tests/load/make_segments.mjs 也用它。"""
    s = get_settings()
    return {
        "format": fmt,
        "bitrate": s.audio_opus_bitrate,
        "vad_on": s.audio_vad_on,
        "vad_off": s.audio_vad_off,
        "min_gap_s": s.audio_min_gap_s,
        "min_speech_s": s.audio_min_speech_s,
        "min_seg_s": min_seg_s(endpoint),
        "target_seg_s": s.audio_target_seg_s,
        "max_seg_s": s.audio_max_seg_s,
        "lead_keep_s": s.audio_lead_keep_s,
        "idle_flush_s": s.audio_idle_flush_s,
        "ahead_flush_s": s.audio_ahead_flush_s,
        "ahead_stall_s": s.audio_ahead_stall_s,
        "ahead_stall_window_s": s.audio_ahead_stall_window_s,
        "ahead_quiet_flush_s": s.audio_ahead_quiet_flush_s,
    }


# ---------------- 收段（S3 D5） ----------------


def _check_wav(data: bytes, samples: int) -> None:
    ok = len(data) == WAV_HEADER + samples * 2 and data[:4] == b"RIFF" and data[8:16] == b"WAVEfmt " and data[36:40] == b"data"
    if ok:
        size, fmt, ch, rate, _br, _al, bits = struct.unpack_from("<IHHIIHH", data, 16)
        ok = size == 16 and fmt == 1 and ch == 1 and rate == SAMPLE_RATE and bits == 16 and struct.unpack_from("<I", data, 40)[0] == samples * 2
    if not ok:
        raise AppError("request.invalid", "WAV 格式或长度不对")


def _max_audio_b64() -> int:
    raw = WAV_HEADER + (round(get_settings().audio_max_seg_s * SAMPLE_RATE) + TAIL_FRAMES) * 2
    return (raw + 2) // 3 * 4


def _check_audio(body: SegmentIn) -> bytes | None:
    if body.format == "silent":
        if body.audio is not None or body.sha256 is not None or body.audio_start_frame is not None:
            raise AppError("request.invalid", "静音段不带声音")
        return None
    if body.audio is None or body.sha256 is None or body.audio_start_frame is None:
        raise AppError("request.invalid", "说话的段必须带声音")
    if not body.start_frame <= body.audio_start_frame < body.end_frame:
        raise AppError("request.invalid", "送识别的起点不在段内")
    if len(body.audio) > _max_audio_b64():
        raise AppError("request.invalid", "声音太长")
    try:
        data = base64.b64decode(body.audio, validate=True)
    except (binascii.Error, ValueError):
        raise AppError("request.invalid", "声音数据格式不对") from None
    if hashlib.sha256(data).hexdigest() != body.sha256:
        raise AppError("request.invalid", "校验值不符")
    samples = body.end_frame - body.audio_start_frame
    if body.format == "wav":
        _check_wav(data, samples)
        return data
    s = get_settings()
    if len(data) > s.audio_opus_bitrate * 2 // 8 * (samples // SAMPLE_RATE + 1) + 4096:
        raise AppError("request.invalid", "声音太大")
    try:
        o = ogg.parse(data)
    except ValueError:
        raise AppError("request.invalid", "OGG/Opus 格式不对") from None
    if o.samples_16k != samples or o.input_rate != SAMPLE_RATE:
        raise AppError("request.invalid", "声音长度与声明不符")
    return data


_EXT = {"opus": "ogg", "wav": "wav"}


def chunk_path(job_id: str, epoch: int, seq: int, fmt: str | None) -> Path:
    """fmt 为空的是旧方式的原始声音（只用于清理）。"""
    return audio_dir(job_id) / f"{epoch}_{seq}.{_EXT.get(fmt or '', 'pcm')}"


def upload_segment(db: Session, user_id: str, job_id: str, body: SegmentIn) -> dict:
    job = own_job(db, user_id, job_id, lock=True)
    cap = dict(job.capture or {})
    if not is_audio(job) or job.status not in ACCEPT_STATES or cap.get("ended"):
        raise AppError("audio.not_accepting", details={"status": job.status})
    n = body.end_frame - body.start_frame
    if not 0 < n <= round(get_settings().audio_max_seg_s * SAMPLE_RATE) + TAIL_FRAMES:
        raise AppError("request.invalid", "这一段的长度不对")
    data = _check_audio(body)
    checksum = body.sha256 or hashlib.sha256(f"silent:{body.start_frame}:{body.end_frame}".encode()).hexdigest()
    existing = db.scalars(select(JobChunk).where(JobChunk.job_id == job.id, JobChunk.epoch == body.epoch, JobChunk.seq == body.seq)).first()
    if existing is not None:
        if existing.checksum != checksum or existing.format != body.format or (existing.sample_start, existing.sample_end) != (body.start_frame, body.end_frame):
            raise AppError("audio.chunk_conflict")
        return {"accepted": True, "duplicate": True, "status": job.status, "format": audio_view(db, job)["format"]}
    if body.format == "opus" and _profile_protocol(db, job) != "openai_compatible":
        # D5 第 1 条（独立审查 M2）。兼容 OpenAI 的服务一律收：识别中途发现服务不收 Opus 时插件改传 WAV，
        # 改之前已编好的 Opus 段送识别时记缺口（worker _prepare_asr）。放在“重复上传”判断之后：已收下的段重试时照旧当作重复（复核低 4）
        raise AppError("request.invalid", "这个识别配置只收 WAV")
    for a in body.anchors:
        if not (body.start_frame - 5 * SAMPLE_RATE <= a.f <= body.end_frame + 2 * SAMPLE_RATE):
            raise AppError("request.invalid", "时间点不在这一段附近")
    # 不按登记的视频长度检查：长度可能登记错（如片头广告期间取到广告长度，2026-10-11 独立审查 B5），只拒绝明显不合理的时间
    if any(a.m > MAX_MEDIA_MS for a in body.anchors):
        raise AppError("request.invalid", "时间点不合理")
    prior = db.execute(select(JobChunk.source).where(JobChunk.job_id == job.id, JobChunk.epoch == body.epoch).limit(1)).first()
    if prior is not None and (prior[0] or "c") != body.source:
        raise AppError("request.invalid", "同一段声音的来源不一致")
    if prior is None and not body.anchors:
        raise AppError("request.invalid", "每段第一次上传必须带时间点")
    overlap = db.scalar(select(JobChunk.id).where(JobChunk.job_id == job.id, JobChunk.epoch == body.epoch, JobChunk.sample_start < body.end_frame, JobChunk.sample_end > body.start_frame).limit(1))
    if overlap is not None:
        raise AppError("request.invalid", "与已收的段重叠")
    now = db_now(db)
    since = now - timedelta(seconds=RATE_WINDOW_S)  # 收到时间由数据库记，按数据库时间比（C6）
    recent = db.scalar(select(func.coalesce(func.sum(JobChunk.sample_end - JobChunk.sample_start), 0)).where(JobChunk.job_id == job.id, JobChunk.created_at >= since)) or 0
    if recent + n > (RATE_MAX_AHEAD_S if body.source in ("a", "b") else RATE_MAX_AUDIO_S) * SAMPLE_RATE:
        raise AppError("audio.rate_limited", details={"retry_after_s": 5})
    total = int(cap.get("received_ms", 0))
    if total + n * 1000 // SAMPLE_RATE > MAX_JOB_AUDIO_S * 1000:
        raise AppError("audio.not_accepting", details={"status": job.status, "reason": "too_long"})
    register_audio(db, job)
    if data is not None:
        _write(chunk_path(job.id, body.epoch, body.seq, body.format), data)
    db.add(JobChunk(job_id=job.id, epoch=body.epoch, seq=body.seq, sample_start=body.start_frame, sample_end=body.end_frame, media_intervals=[_anchor(a, body.source) for a in body.anchors], checksum=checksum, source=body.source, format=body.format, audio_start=body.audio_start_frame, idle_ms=body.idle_ms, stage="received"))
    cap["received_ms"] = total + n * 1000 // SAMPLE_RATE
    cap["gap_ms"] = int(cap.get("gap_ms", 0)) + body.gap_ms
    cap["seen"] = now.isoformat()
    job.capture = cap
    flag_modified(job, "capture")
    if job.status == "awaiting_capture":
        transition(db, job, "running")
    if not waiting(cap, now):
        job.run_after = now
    db.flush()
    return {"accepted": True, "duplicate": False, "status": job.status, "format": audio_view(db, job)["format"]}


def capture_end(db: Session, user_id: str, job_id: str, body: CaptureEndIn) -> dict:
    job = own_job(db, user_id, job_id, lock=True)
    if not is_audio(job):
        raise AppError("audio.not_accepting", details={"status": job.status})
    cap = dict(job.capture or {})
    if not cap.get("ended"):
        cap.update(ended=True, reason=body.reason, ended_at=utcnow().isoformat())
        job.capture = cap
        flag_modified(job, "capture")
        now = db_now(db)
        if not waiting(cap, now):
            job.run_after = now
    return job_view(db, job)
