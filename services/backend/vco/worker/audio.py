"""说明书：docs/reference/modules.md 1.4（改这里时同步更新）。读写数据库；规则在 domain/audio_rules.py，安排与调用在 worker/engine.py。

模型调用期间不持有数据库锁（安排加锁 / 调用不锁 / 保存加锁并确认租约）。识别超时、结果未知的段记为缺口，不自动重做（不重复收费）。
"""

from __future__ import annotations

import array
import logging
import math
from dataclasses import dataclass, field
from datetime import datetime, timedelta

import httpx
from sqlalchemy import delete, func, select, text, update
from sqlalchemy.orm import Session
from sqlalchemy.orm.attributes import flag_modified

from vco.adapters import asr
from vco.adapters.http_call import Attempt, CallError
from vco.app import audio as app_audio
from vco.app.audio import SAMPLE_RATE, audio_dir, chunk_path, register_audio, remove_all, utc_iso
from vco.domain import ogg
from vco.app.common import db_now
from vco.app.jobs import continued, emit, epoch_base, job_progress, transition
from vco.domain import audio_rules as R
from vco.domain.audio_rules import media_ms
from vco.domain.coverage import merge_ranges
from vco.domain.jobs import TERMINAL
from vco.domain.pricing import endpoint_host
from vco.domain import translation as T
from vco.ids import new_id
from vco.models import AsrSegment, Job, JobChunk, ProcessedInterval, SentenceEdit, SourceCue, SourceTrack, SubtitleVersion, TemporaryAsset, TranslatedCue, UsageRecord, Video
from vco.worker import human
from vco.worker.human import _live_job, _live_profile, used_models

log = logging.getLogger("vco.worker.audio")
SETTLE_S = 4.0
LOST_S = 300
ASR_LEASE_S = 150
DRAIN_LIMIT = timedelta(minutes=10)


def is_audio(job: Job) -> bool:
    return (job.config_snapshot or {}).get("source_path") == "audio"


def draining(job: Job) -> bool:
    return job.status == "cancelled" and bool((job.capture or {}).get("drain"))


def http_factory() -> httpx.Client:
    if human._fake():
        from vco.adapters.fake_provider import fake_http

        return fake_http()
    return asr.http_client()


def ahttp_factory() -> httpx.AsyncClient:
    if human._fake():
        from vco.adapters.fake_provider import fake_ahttp

        return fake_ahttp()
    return asr.async_http_client()


@dataclass
class AsrPlan:
    job_id: str
    owner_id: str
    segment_id: int
    epoch: int
    start_frame: int  # 送识别的第一帧（插件已去掉段首不说话的部分；开头已识别、截掉时为截后的第一帧）
    profile_id: str
    protocol: str
    endpoint: str
    model: str
    key: str = field(repr=False)
    audio: bytes = field(repr=False)  # 插件传来的原样，或按段截过
    fmt: str
    samples: int
    language: str | None
    prompt: str


@dataclass
class AsrResult:
    segments: list[asr.Segment] = field(default_factory=list)
    language: str | None = None
    error: str | None = None
    retry_after: int | None = None
    outcome: str = "ok"
    attempts: list[Attempt] = field(default_factory=list)
    safe_retry: bool = False


# ---------------- 数据读取 ----------------


def _chunks(db: Session, job: Job) -> list[JobChunk]:
    return list(db.scalars(select(JobChunk).where(JobChunk.job_id == job.id, JobChunk.stage == "received").order_by(JobChunk.epoch, JobChunk.sample_start)).all())


def _dropped(db: Session, job: Job, epoch: int, start: int, end: int) -> list[JobChunk]:
    """只取已收到的包会漏掉已作废的，读出来的声音就短了一截"""
    return list(db.scalars(select(JobChunk).where(JobChunk.job_id == job.id, JobChunk.epoch == epoch, JobChunk.stage == "dropped", JobChunk.sample_end > start, JobChunk.sample_start < end)).all())


def _anchors(db: Session, job: Job, epoch: int) -> list[dict]:
    rows = db.scalars(select(JobChunk.media_intervals).where(JobChunk.job_id == job.id, JobChunk.epoch == epoch)).all()
    return [a for r in rows for a in (r or [])]


class MissingAudio(Exception):
    """调用者把这段记为缺口，不当静音（PLAN-015-v1-A4 Q1）"""

    def __init__(self, chunks: list[JobChunk]):
        super().__init__(f"{len(chunks)} 包临时声音找不到")
        self.chunks = chunks


def read_segment(job_id: str, c: JobChunk, start: int, end: int) -> tuple[bytes, int]:
    if c.format not in ("opus", "wav") or c.audio_start is None:
        raise MissingAudio([c])  # 旧方式的原始声音（升级前留下的）：不再处理，记为缺口（S3 D8）
    try:
        with open(chunk_path(job_id, c.epoch, c.seq, c.format), "rb") as f:
            data = f.read()
    except FileNotFoundError:
        raise MissingAudio([c]) from None
    a = max(start, c.audio_start)
    if a == c.audio_start and end == c.sample_end:
        return data, a
    if c.format == "wav":
        return asr.to_wav(data[asr.WAV_HEADER + (a - c.audio_start) * 2 : asr.WAV_HEADER + (end - c.audio_start) * 2]), a
    try:
        out, first = ogg.trim(data, a - c.audio_start, end - a)
    except ValueError:
        raise MissingAudio([c]) from None  # 截不出来（如文件里的包异常）：记为缺口，不反复重试（独立审查 L3）
    return out, c.audio_start + first


def drop_missing(job: Job, chunks: list[JobChunk]) -> None:
    """和断网丢声音、临时声音过期的记法一样"""
    log.warning("临时声音找不到，记为缺口: job=%s chunks=%s", job.id, [(c.epoch, c.seq) for c in chunks])
    cap = dict(job.capture or {})
    cap["gap_ms"] = int(cap.get("gap_ms", 0)) + sum((c.sample_end - c.sample_start) * 1000 // SAMPLE_RATE for c in chunks)
    job.capture = cap
    flag_modified(job, "capture")
    for c in chunks:
        c.stage = "dropped"


def _age_s(iso: str | None, now: datetime) -> float:
    if not iso:
        return 1e9
    return (now - datetime.fromisoformat(iso)).total_seconds()


def _quiet_s(db: Session, job: Job, epoch: int) -> float:
    """要加上插件报的 idle_ms：一段几秒才传一次，只看收到时间会把连续说话中的半句当成说完（独立审查 H1）。"""
    row = db.execute(select(func.clock_timestamp() - JobChunk.created_at, JobChunk.idle_ms).where(JobChunk.job_id == job.id, JobChunk.epoch == epoch)
                     .order_by(JobChunk.created_at.desc(), JobChunk.id.desc()).limit(1)).first()  # 按数据库时间算（C6）
    if row is None:
        return 1e9
    age, idle_ms = row
    return -1.0 if idle_ms is None else age.total_seconds() + idle_ms / 1000


def _unsegmented(db: Session, job: Job, epoch: int) -> int:
    """按 ISS-060 规则跳过、保留着的段不算（独立审查 L8）"""
    far = db.scalar(select(func.max(JobChunk.sample_end)).where(JobChunk.job_id == job.id, JobChunk.epoch == epoch, JobChunk.stage.in_(("cut", "done")))) or 0
    return db.scalar(select(func.count()).select_from(JobChunk).where(JobChunk.job_id == job.id, JobChunk.epoch == epoch, JobChunk.stage == "received", JobChunk.sample_start >= far)) or 0


def _done_media(db: Session, job: Job) -> list[tuple[int, int]]:
    # 确认静音的段也算处理过：否则回退重看时新段跨过静音处就不算已覆盖，会再识别一次、再收费（S2a 独立审查重要 3）；
    # 正在排队 / 识别中的也算（S2b：来源 a / b / c 可能送来同一段视频时间，只识别一次）；
    # 已结束任务留下的“待识别”段不算（停止时没送识别的段），接着做时这段时间要重新识别（F09.3）
    q = select(AsrSegment.media_start_ms, AsrSegment.media_end_ms).where(AsrSegment.version_id == job.version_id, AsrSegment.status.in_(("done", "silent", "pending")), AsrSegment.media_start_ms.is_not(None))
    q = q.where((AsrSegment.status != "pending") | AsrSegment.job_id.in_(select(Job.id).where(Job.version_id == job.version_id, Job.status.not_in(TERMINAL))))
    return merge_ranges([(s, e) for s, e in db.execute(q).all() if e > s], gap=R.SEAM_MS)  # 相邻段之间换算差出的毫秒级缝算连着


# ---------------- 原文轨道 ----------------


def _track(db: Session, job: Job, version: SubtitleVersion) -> SourceTrack:
    if version.source_track_id:
        t = db.get(SourceTrack, version.source_track_id)
        if t is not None:
            return t
    t = SourceTrack(id=new_id("trk"), owner_id=job.owner_id, video_id=job.video_id, source_type="asr", language=version.source_language or "und", origin_evidence={"job_id": job.id, "kind": "asr"}, coverage=[])
    db.add(t)
    db.flush()
    version.source_track_id = t.id
    return t


def _cues(db: Session, version: SubtitleVersion) -> list[T.Cue]:
    if not version.source_track_id:
        return []
    rows = db.scalars(select(SourceCue).where(SourceCue.track_id == version.source_track_id).order_by(SourceCue.start_ms, SourceCue.id)).all()
    return [T.Cue(r.cue_id, r.start_ms, r.end_ms, r.text) for r in rows]


# ---------------- 步骤 ----------------


def _cleanup(db: Session, job: Job) -> None:
    for epoch in db.scalars(select(JobChunk.epoch).where(JobChunk.job_id == job.id, JobChunk.stage == "cut").distinct()).all():
        done = merge_ranges([(int(a), int(b)) for a, b in db.execute(select(AsrSegment.start_frame, AsrSegment.end_frame).where(AsrSegment.job_id == job.id, AsrSegment.epoch == epoch, AsrSegment.status != "pending")).all()])
        if not done:
            continue
        rows = [c for c in db.scalars(select(JobChunk).where(JobChunk.job_id == job.id, JobChunk.epoch == epoch, JobChunk.stage == "cut", JobChunk.sample_start < done[-1][1])).all() if any(a <= c.sample_start and c.sample_end <= b for a, b in done)]
        for c in rows:
            c.stage = "done"
        files = tuple(chunk_path(job.id, c.epoch, c.seq, c.format) for c in rows if c.format in ("opus", "wav"))
        if files:
            app_audio.after_commit(db, app_audio.remove_files, files)  # 保存成功后才删（A4 Q2）


def discard(db: Session, job_id: str) -> None:
    """做法在 app/audio.discard 一处（F09.2）"""
    app_audio.discard(db, job_id, remove_all)


def _mark_covered(db: Session, job: Job, epoch: int, start: int, skip: int, anchors: list[dict], cleanup: bool = True) -> None:
    """cleanup=False：由调用者在这一轮安排最后统一清理（PLAN-025-v4-S2b C4）"""
    seg = AsrSegment(job_id=job.id, version_id=job.version_id, epoch=epoch, start_frame=start, end_frame=skip, status="covered", media_start_ms=media_ms(anchors, start), media_end_ms=media_ms(anchors, skip))
    db.add(seg)
    db.flush()
    db.add(ProcessedInterval(job_id=job.id, stage="transcribed", start_ms=seg.media_start_ms, end_ms=max(seg.media_end_ms, seg.media_start_ms + 1), result_type="speech"))
    if cleanup:
        _cleanup(db, job)


def _interval(db: Session, job: Job, seg: AsrSegment) -> None:
    db.add(ProcessedInterval(job_id=job.id, stage="transcribed", start_ms=seg.media_start_ms or 0, end_ms=max((seg.media_end_ms or 0), (seg.media_start_ms or 0) + 1), result_type="silence" if seg.status == "silent" else "speech"))


def _take(db: Session, job: Job, *, lead_limit_ms: int | None = None, pos_ms: int | None = None, anchors_cache: dict | None = None, cleanup: bool = True) -> bool:
    """S3 D6。anchors_cache：时间点只在收段时写入，收段与安排都要先锁任务行，所以一轮里每个段号只查一次（PLAN-025-v4-S2b C4）。
    cleanup=False：由调用者在这一轮最后清理一次（清理只改标记、提交后才删文件，不影响这一轮的判断）。"""
    chunks = _chunks(db, job)
    if not chunks:
        return False
    newest_epoch = max(c.epoch for c in chunks)
    earliest: dict[int, int] = {}
    for c in chunks:
        if anchors_cache is None:
            anchors = _anchors(db, job, c.epoch)
        elif c.epoch in anchors_cache:
            anchors = anchors_cache[c.epoch]
        else:
            anchors = anchors_cache[c.epoch] = _anchors(db, job, c.epoch)
        ahead = (c.source or "c") in R.AHEAD and bool(anchors)
        start_ms = media_ms(anchors, c.sample_start) if anchors else None
        if ahead and start_ms is not None:
            earliest.setdefault(c.epoch, start_ms)
            if R.jumped_over(earliest[c.epoch], media_ms(anchors, c.sample_end), pos_ms):
                continue
        if R.defer(ahead=ahead, start_ms=start_ms, pos_ms=pos_ms, lead_limit_ms=lead_limit_ms, newest=c.epoch == newest_epoch):
            continue
        c.stage = "cut"
        if c.format not in ("opus", "wav", "silent"):
            drop_missing(job, [c])  # 旧方式的原始声音（升级前留下的）：不再处理，记为缺口（S3 D8）
            return True
        start, end = c.sample_start, c.sample_end
        overlap = c.format != "silent" and bool(anchors) and (ahead or continued(job))
        # 一段可能分几截处理（同原后端跨几次切段）：开头已识别的记为已覆盖；末尾伸进已识别部分的截掉，截掉的那部分再按“开头已识别”处理，
        # 已识别部分之后还没识别的照常送识别（独立审查 M3：原来截掉的部分整个没登记，已识别部分之后的声音也漏了）
        while start < end:
            if overlap:
                skip = R.covered_head(_done_media(db, job), anchors, start, end)
                if skip is not None:
                    _mark_covered(db, job, c.epoch, start, min(skip, end), anchors, cleanup=cleanup)
                    start = min(skip, end)
                    if start >= end:
                        break
            seg = AsrSegment(job_id=job.id, version_id=job.version_id, epoch=c.epoch, start_frame=start, end_frame=end, status="pending")
            if anchors:
                seg.media_start_ms, seg.media_end_ms = media_ms(anchors, start), media_ms(anchors, end)
            sliver = False
            if overlap:
                trimmed = R.trim_tail(_done_media(db, job), anchors, start, end)
                if trimmed is not None:
                    seg.end_frame, seg.media_end_ms, sliver = trimmed
            silent = c.format == "silent" or (not sliver and (c.audio_start or 0) >= seg.end_frame)
            done_now = _done_media(db, job) if not sliver and not silent and seg.media_start_ms is not None else []
            seg.status = R.segment_status(sliver=sliver, silent=silent, start_ms=seg.media_start_ms, end_ms=seg.media_end_ms, done=done_now)
            db.add(seg)
            db.flush()
            if seg.status != "pending":
                _interval(db, job, seg)
            start = seg.end_frame
        if cleanup:
            _cleanup(db, job)
        return True
    return False


def _ready_sentences(db: Session, job: Job, version: SubtitleVersion) -> tuple[list[T.Sentence], list[T.Sentence]]:
    cues = _cues(db, version)
    if not cues:
        return [], []
    done = set(db.scalars(select(TranslatedCue.cue_id).where(TranslatedCue.version_id == version.id, TranslatedCue.finalized.is_(True))).all())
    gaps = {(s, e) for s, e in db.execute(select(ProcessedInterval.start_ms, ProcessedInterval.end_ms).where(ProcessedInterval.job_id == job.id, ProcessedInterval.stage == "translated", ProcessedInterval.result_type == "gap")).all()}
    by_epoch: dict[int, list[T.Cue]] = {}
    for c in cues:
        by_epoch.setdefault(human.epoch_of(c.cue_id), []).append(c)
    ended = bool((job.capture or {}).get("ended")) or job.status == "cancelled"
    newest = max(by_epoch)
    base = epoch_base(job)
    ready: list[T.Sentence] = []
    context: list[T.Sentence] = []
    for g, ecues in by_epoch.items():
        context += T.group_sentences(ecues)
        todo = [c for c in ecues if c.cue_id not in done]
        if not todo:
            continue
        groups = [s for s in T.group_sentences(todo) if (s.start_ms, s.end_ms) not in gaps]
        epoch = g - base  # 本任务的插件段号；小于 0 是上一次留下的句子（F09.3），已说完
        if epoch < 0:
            ready += groups
            continue
        pending_audio = db.scalar(select(func.count()).select_from(AsrSegment).where(AsrSegment.job_id == job.id, AsrSegment.epoch == epoch, AsrSegment.status == "pending")) or 0
        unsegmented = _unsegmented(db, job, epoch)
        quiet = pending_audio == 0 and unsegmented == 0 and _quiet_s(db, job, epoch) >= SETTLE_S
        ready += R.ready_groups(groups, R.is_settled(ended=ended, older_epoch=g < newest, pending_audio=pending_audio, unsegmented=unsegmented, quiet=quiet))
    return ready, sorted(context, key=lambda s: s.start_ms)


def _finish(db: Session, job: Job) -> None:
    version = db.get(SubtitleVersion, job.version_id, with_for_update=True)
    cap = job.capture or {}
    meta = dict(version.generation_metadata or {}) if version else {}
    if job.status == "cancelled":
        cap = dict(cap)
        cap["drain"] = False
        job.capture = cap
        flag_modified(job, "capture")
        emit(db, job, "progress.updated", job_progress(db, job) or {})
        discard(db, job.id)
        return
    total = db.scalar(select(func.count()).select_from(JobChunk).where(JobChunk.job_id == job.id)) or 0
    emit(db, job, "progress.updated", job_progress(db, job) or {})
    discard(db, job.id)
    if total == 0:
        transition(db, job, "failed", error_code="capture.no_audio")
        return
    if continued(job):
        # 接着做（F09.3）：按整份字幕判断——所有任务合起来整段都已识别（或确认静音），且没有翻译失败的句子
        transition(db, job, "completed" if _whole_covered(db, job) and int(meta.get("failed_cues", 0)) == 0 and not _has_untranslated_any(db, version) else "partial")
        return
    bad = db.scalar(select(func.count()).select_from(AsrSegment).where(AsrSegment.job_id == job.id, AsrSegment.status.in_(("failed", "unknown")))) or 0
    gap = int(cap.get("gap_ms", 0)) > 0 or int(meta.get("failed_cues", 0)) > 0 or bad > 0
    whole = cap.get("reason") in ("ended", "covered") and _whole_covered(db, job)
    transition(db, job, "completed" if whole and not gap else "partial")


def _whole_covered(db: Session, job: Job) -> bool:
    video = db.get(Video, job.video_id)
    if video is None or not video.duration_ms:
        return False
    seen_max = db.execute(text("select max((a->>'m')::bigint) from job_chunks c, jsonb_array_elements(c.media_intervals) a where c.job_id = :j"), {"j": job.id}).scalar()
    if continued(job):
        # 接着做（F09.3）：同一份字幕下所有任务中已识别 / 确认静音的时间（结果不明、失败、没送识别的段不算）
        q = select(AsrSegment.media_start_ms, AsrSegment.media_end_ms).where(AsrSegment.version_id == job.version_id, AsrSegment.status.in_(("done", "silent")), AsrSegment.media_start_ms.is_not(None))
    else:
        q = select(AsrSegment.media_start_ms, AsrSegment.media_end_ms).where(AsrSegment.job_id == job.id, AsrSegment.media_start_ms.is_not(None))
    return R.whole_covered([(s, e) for s, e in db.execute(q).all()], video.duration_ms, seen_max)


def _nothing_pending(db: Session, job: Job, version: SubtitleVersion) -> bool:
    if db.scalar(select(func.count()).select_from(AsrSegment).where(AsrSegment.job_id == job.id, AsrSegment.status == "pending")):
        return False
    if not version.source_track_id:
        return True
    done = select(TranslatedCue.cue_id).where(TranslatedCue.version_id == version.id, TranslatedCue.finalized.is_(True))
    return not db.scalar(select(func.count()).select_from(SourceCue).where(SourceCue.track_id == version.source_track_id, SourceCue.cue_id.not_in(done)))


def _clean(db: Session, job: Job) -> bool:
    version = db.get(SubtitleVersion, job.version_id)
    if continued(job):
        # 接着做（F09.3）：识别缺口由整份字幕的覆盖判断（_whole_covered）负责；这里只看这次有没有翻译失败的句子
        return int(((version.generation_metadata or {}) if version else {}).get("failed_cues", 0)) == 0
    bad = db.scalar(select(func.count()).select_from(AsrSegment).where(AsrSegment.job_id == job.id, AsrSegment.status.in_(("failed", "unknown")))) or 0
    return bad == 0 and int((job.capture or {}).get("gap_ms", 0)) == 0 and int(((version.generation_metadata or {}) if version else {}).get("failed_cues", 0)) == 0


def _has_untranslated_any(db: Session, version: SubtitleVersion) -> bool:
    if not version.source_track_id:
        return False
    done = select(TranslatedCue.cue_id).where(TranslatedCue.version_id == version.id, TranslatedCue.finalized.is_(True))
    return bool(db.scalar(select(func.count()).select_from(SourceCue).where(SourceCue.track_id == version.source_track_id, SourceCue.cue_id.not_in(done))))


def _has_untranslated(db: Session, job: Job, version: SubtitleVersion) -> bool:
    ready, _ = _ready_sentences(db, job, version)
    return bool(ready)


def _drop_audio(db: Session, job: Job) -> None:
    db.execute(update(JobChunk).where(JobChunk.job_id == job.id, JobChunk.stage.in_(("received", "cut"))).values(stage="dropped"))
    db.execute(update(AsrSegment).where(AsrSegment.job_id == job.id, AsrSegment.status == "pending").values(status="failed"))
    cap = dict(job.capture or {})
    cap["drain"] = False
    job.capture = cap
    flag_modified(job, "capture")
    discard(db, job.id)


# ---------------- 调用（无数据库锁） ----------------


def call_asr(plan: AsrPlan, http: httpx.Client) -> AsrResult:
    res = AsrResult()
    try:
        res.segments, res.language = asr.transcribe(http, plan.protocol, plan.endpoint, plan.model, plan.key, plan.audio, plan.fmt, plan.samples, plan.language, plan.prompt, res.attempts)
    except CallError as e:
        _asr_failed(res, e)
    return res


async def acall_asr(plan: AsrPlan, http: httpx.AsyncClient) -> AsrResult:
    res = AsrResult()
    try:
        res.segments, res.language = await asr.atranscribe(http, plan.protocol, plan.endpoint, plan.model, plan.key, plan.audio, plan.fmt, plan.samples, plan.language, plan.prompt, res.attempts)
    except CallError as e:
        _asr_failed(res, e)
    return res


def _asr_failed(res: AsrResult, e: CallError) -> None:
    res.error, res.retry_after, res.outcome, res.safe_retry = e.code, e.retry_after, e.outcome, e.safe_retry


# ---------------- 保存 ----------------


def record_asr_usage(db: Session, plan: AsrPlan, res: AsrResult) -> None:
    job_id = _live_job(db, plan.job_id)
    for a in res.attempts:
        db.add(UsageRecord(owner_id=plan.owner_id, job_id=job_id, profile_id=_live_profile(db, plan.profile_id), protocol=plan.protocol, model=plan.model, endpoint_host=endpoint_host(plan.endpoint), operation="asr", audio_ms=a.audio_ms, outcome=a.outcome, error_code=a.error, request_id=a.request_id))


def rejected_format(res: AsrResult) -> bool:
    """与测试连接的判断相同（adapters/models._probe_asr）"""
    return res.error == "model.invalid_response" and bool(res.attempts) and res.attempts[-1].outcome == "error"


def _no_opus(db: Session, profile_id: str) -> None:
    """ISS-181 S3 D7"""
    from vco.models import ModelProfile

    p = db.get(ModelProfile, profile_id, with_for_update=True)
    if p is not None and (p.capabilities or {}).get("asr_opus") != "unsupported":
        p.capabilities = {**(p.capabilities or {}), "asr_opus": "unsupported"}
        log.warning("识别服务拒收 Opus，这个配置之后改用 WAV: profile=%s", profile_id)


def apply_asr(db: Session, job: Job, plan: AsrPlan, res: AsrResult) -> None:
    """任务在“需要处理”时，已付费的识别结果也照常保存（ISS-043）"""
    seg = db.get(AsrSegment, plan.segment_id, with_for_update=True)
    if seg is None or seg.status != "pending":
        return
    if job.status != "running" and not draining(job) and job.status != "blocked_configuration":
        return
    version = db.get(SubtitleVersion, job.version_id, with_for_update=True)
    meta = dict(version.generation_metadata or {})
    if human._fake():
        meta["simulated"] = True
    if res.error == "model.rate_limited" or res.error in human.BLOCKING:
        seg.attempts = max(0, seg.attempts - 1)  # 请求被拒绝、没有被处理：之后可以重试这一段
    if res.error == "model.rate_limited":
        # 限流：这段没有被处理（不收费），按要求等待后重试同一段
        n = int(meta.get("asr_rate_limited", 0)) + 1
        meta["asr_rate_limited"] = n
        version.generation_metadata = meta
        flag_modified(version, "generation_metadata")
        wait = res.retry_after or min(120, 5 * 2 ** min(n, 5))
        if n > human.MAX_RATE_LIMITED and job.status == "running":
            transition(db, job, "blocked_configuration", error_code="model.rate_limited", details={"purpose": "asr"})
            return
        if job.status == "running":
            emit(db, job, "job.warning", {"code": "model.rate_limited", "retry_after_s": wait})
        until = db_now(db) + timedelta(seconds=wait)
        cap = dict(job.capture or {})
        cap["wait_until"] = utc_iso(until)
        job.capture = cap
        flag_modified(job, "capture")
        job.run_after = until
        return
    if res.error in human.BLOCKING:
        # 密钥失效 / 余额不足 / 找不到模型：这段留待修好后重试
        if job.status == "running":
            transition(db, job, "blocked_configuration", error_code=res.error, details={"purpose": "asr"})
        else:
            _drop_audio(db, job)
        return
    anchors = _anchors(db, job, seg.epoch)
    if res.error is not None or not anchors:
        # 超时（结果未知，不重做）、服务出错（已重试）或结果格式不对：这段记为缺口
        seg.status = "unknown" if res.outcome == "unknown" else "failed"
        reasons = dict(meta.get("asr_failed_reasons") or {})
        code = res.error or "no_anchor"
        reasons[code] = int(reasons.get(code, 0)) + 1
        meta["asr_failed_reasons"] = reasons
        db.add(ProcessedInterval(job_id=job.id, stage="transcribed", start_ms=seg.media_start_ms or 0, end_ms=max(seg.media_end_ms or 0, (seg.media_start_ms or 0) + 1), result_type="gap"))
        meta["asr_failed_segments"] = int(meta.get("asr_failed_segments", 0)) + 1
        if plan.fmt == "opus" and rejected_format(res):
            _no_opus(db, plan.profile_id)
    else:
        meta["asr_rate_limited"] = 0
        meta.setdefault("asr_model", plan.model)
        meta["asr_models"] = used_models(meta, "asr", plan.model)  # 前后用过的全部模型（F09.3 Q4）
        if res.language:
            tally, meta["asr_language"] = R.vote_language(meta.get("asr_language_ms"), res.language, [(x.start_s, x.end_s) for x in res.segments])
            if tally is not None:
                meta["asr_language_ms"] = tally
        track = _track(db, job, version)
        # 其他段已有的句子（拖回去重看、循环播放时同一段视频时间会再录一次）
        g = epoch_base(job) + seg.epoch  # 句子编号里的段号（F09.3：接着做的任务从起点之后编号，不与上一次相同）
        olds = list(db.scalars(select(SourceCue).where(SourceCue.track_id == track.id, ~SourceCue.cue_id.like(f"a{g}.%"))).all())
        # 你改过 / 补写的行（F10.8）：永远不删；新录到的句子和它们重叠时按“这段已有字幕”跳过
        edited = {c for ids in db.scalars(select(SentenceEdit.cue_ids).where(SentenceEdit.version_id == version.id)).all() for c in ids}
        for s in res.segments:
            text = T.clean_text(s.text)
            if not text:
                continue
            f0, m0, m1 = R.cue_span(anchors, plan.start_frame, s.start_s, s.end_s)
            add, replaced = R.place_cue(m0, m1, olds, edited)  # 跳过 / 新增 / 替换（ISS-046、F10.8）
            if not add:
                continue
            for o in replaced:
                db.execute(delete(TranslatedCue).where(TranslatedCue.version_id == version.id, TranslatedCue.cue_id == o.cue_id))
                db.delete(o)
                olds.remove(o)
            cue_id = f"a{g}.{f0}"
            exists = db.scalar(select(func.count()).select_from(SourceCue).where(SourceCue.track_id == track.id, SourceCue.cue_id == cue_id))
            if not exists:
                db.add(SourceCue(track_id=track.id, cue_id=cue_id, start_ms=m0, end_ms=m1, text=text[:1000], timing_quality="asr"))
        seg.status = "done"
        db.add(ProcessedInterval(job_id=job.id, stage="transcribed", start_ms=seg.media_start_ms or 0, end_ms=max(seg.media_end_ms or 0, (seg.media_start_ms or 0) + 1), result_type="speech"))
    version.generation_metadata = meta
    flag_modified(version, "generation_metadata")
    db.flush()
    _cleanup(db, job)
    cap = dict(job.capture or {})
    cap.pop("wait_until", None)
    job.capture = cap
    flag_modified(job, "capture")
    job.run_after = db_now(db)


def apply_translation(db: Session, job: Job, plan: human.Plan, res: human.Result) -> None:
    drain = draining(job)
    if job.status != "running" and not drain:
        return
    human.apply(db, job, plan, res, draining=drain)
    over = int(((db.get(SubtitleVersion, job.version_id).generation_metadata) or {}).get("rate_limited", 0)) > human.MAX_RATE_LIMITED
    if res.error == "model.rate_limited" and drain and over:
        # 停止后收尾：连续限流超过上限，剩下的句子不再翻译（2026-10-11 独立审查 B1）
        cap = dict(job.capture or {})
        cap["drain"] = False
        job.capture = cap
        flag_modified(job, "capture")
    elif res.error == "model.rate_limited":
        cap = dict(job.capture or {})
        cap["wait_until"] = utc_iso(job.run_after)
        job.capture = cap
        flag_modified(job, "capture")
    elif drain and res.error in human.BLOCKING:
        # 停止后翻译服务不可用：剩下的句子不再翻译
        cap = dict(job.capture or {})
        cap["drain"] = False
        job.capture = cap
        flag_modified(job, "capture")


def purge_finished(db: Session) -> int:
    """没有时间窗口：后端停了多久都会删（F09.2）。返回删除的目录数。"""
    now = db_now(db)
    cutoff = now - DRAIN_LIMIT - timedelta(minutes=5)
    n = 0
    rows = db.execute(select(TemporaryAsset, Job).outerjoin(Job, Job.id == TemporaryAsset.job_id).where(TemporaryAsset.kind == "audio", TemporaryAsset.deleted_at.is_(None))).all()
    for asset, job in rows:
        finished = job is None or (job.finished_at is not None and job.finished_at < cutoff)
        if not finished and asset.expires_at >= now:
            continue
        jid = asset.job_id or asset.storage_key.rsplit("/", 1)[-1]
        if not finished:
            job = db.get(Job, jid, with_for_update={"skip_locked": True}, populate_existing=True)
            if job is None:
                continue  # 正在被处理：下次再删
            _expire_running(db, job)
        try:
            remove_all(jid)
        except OSError:
            log.warning("临时声音删除失败，下次再试: %s", jid, exc_info=True)
            continue
        asset.deleted_at = now
        n += 1
    root = app_audio.audio_root()
    if root.is_dir():
        for d in sorted(root.iterdir()):
            if not d.is_dir():
                continue
            job = db.get(Job, d.name)
            open_rec = job is not None and db.scalar(select(TemporaryAsset.id).where(TemporaryAsset.job_id == job.id, TemporaryAsset.kind == "audio", TemporaryAsset.deleted_at.is_(None)).limit(1))
            if job is not None and (job.finished_at is None or job.finished_at >= cutoff):
                if not open_rec and db.get(Job, job.id, with_for_update={"skip_locked": True}, populate_existing=True) is not None:
                    register_audio(db, job)  # 锁住任务行再补登记，不和上传同时登记（独立审查建议 6）；正被处理时下次再补
                continue
            if open_rec:
                continue  # 第 1 条刚删除失败，下次再删
            try:
                remove_all(d.name)
            except OSError:
                log.warning("零散的临时声音删除失败，下次再试: %s", d.name, exc_info=True)
                continue
            if job is not None:
                db.add(TemporaryAsset(id=new_id("tmp"), owner_id=job.owner_id, job_id=job.id, storage_key=f"audio/{job.id}", kind="audio", expires_at=now, deleted_at=now))
            else:
                log.info("删除没有对应任务的临时声音目录: %s", d.name)  # 任务（或账户）已删除：没有可登记的所有者
            n += 1
    db.execute(text("delete from job_chunks c using jobs j where c.job_id = j.id and j.finished_at < :cutoff and c.stage <> 'received'"), {"cutoff": cutoff})
    return n


def _expire_running(db: Session, job: Job) -> None:
    """已切好还没送识别的段、排队的识别也作废：声音已删，不能再送空声音去识别（F09.2 独立审查重要 1）"""
    db.execute(update(AsrSegment).where(AsrSegment.job_id == job.id, AsrSegment.status == "pending", AsrSegment.attempts == 0).values(status="failed"))
    db.execute(text("update work_items set status = 'dropped' where job_id = :j and kind = 'asr' and status = 'queued'"), {"j": job.id})
    left = db.scalars(select(JobChunk).where(JobChunk.job_id == job.id, JobChunk.stage == "received")).all()
    if not left:
        return
    cap = dict(job.capture or {})
    cap["gap_ms"] = int(cap.get("gap_ms", 0)) + sum((c.sample_end - c.sample_start) * 1000 // SAMPLE_RATE for c in left)
    job.capture = cap
    flag_modified(job, "capture")
    for c in left:
        c.stage = "dropped"
