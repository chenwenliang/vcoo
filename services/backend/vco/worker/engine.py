"""说明书：docs/reference/modules.md 1.3（改这里时同步更新）。录音路径的“安排”与“执行”分开（S2a，PLAN-004-v3-S2a）。

识别一旦发出调用且结果未知，不再重做（不重复收费），记为缺口；只有确定服务没处理的失败才自动重试（PLAN-015-v1-A3）。
"""

from __future__ import annotations

import logging
import re
import time
import zlib
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta

import httpx
from sqlalchemy import func, or_, select, text, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session, object_session
from sqlalchemy.orm.attributes import flag_modified

from vco import security
from vco.app.audio import utc_iso
from vco.app.common import db_now
from vco.app.jobs import continued, emit, epoch_base, job_progress, prepared_until, transition
from vco.config import get_settings
from vco.db import session_scope
from vco.domain import ops
from vco.domain import translation as T
from vco.domain.audio_rules import AHEAD
from vco.domain.catalog import asr_language_code
from vco.domain.endpoints import check_endpoint
from vco.errors import AppError
from vco.models import AsrSegment, GlossaryTerm, Job, JobChunk, ModelProfile, ProcessedInterval, ProviderBudget, ProviderCredential, ProviderFullness, SourceCue, SubtitleVersion, TranslatedCue, WorkItem
from vco.adapters import asr
from vco.worker import audio as A
from vco.worker import human
from vco.worker.ready import profile_ready

log = logging.getLogger("vco.worker.engine")

ACTIVE = ("queued", "leased")
REPLAN_S = 1.0
BEHIND_MS = 10_000  # 播放位置往前 10 秒以内仍算“当前”（边看边录时，声音切成段时已比播放位置晚几秒）
LOW = 10**12  # 已经过去的位置、旧段：排在后面，仍会做完（存起来，回退时用）
RETRY_WAITS = (5, 15, 45)
REQUEUE_S = 5  # 执行时配置暂不可用：稍后再试（安排者会把任务转为“需要处理”）
DRAIN_WAIT_LOG_S = 5  # 接着生成等上一个任务收尾超时后，这么多秒内记日志（_wait_drain）
OK_TO_GROW = 10
MAX_TERMS = 200
PROMPT_TERMS = 30
LANG_STREAK = 2
LANG_MIN_WORDS = 3  # 按 T.word_count 数（ISS-146）


# ---------------- 规则（纯函数） ----------------


def position(job: Job) -> int | None:
    pb = job.playback or {}
    return int(pb["position_ms"]) if "position_ms" in pb else None


def priority(pos: int | None, epoch: int, newest_epoch: int, start_ms: int, end_ms: int) -> int:
    if pos is None:
        return start_ms if epoch == newest_epoch else LOW + start_ms
    if epoch == newest_epoch and end_ms >= pos - BEHIND_MS:
        return max(0, start_ms - (pos - BEHIND_MS))
    return LOW + start_ms


def lang_code(name: str | None) -> str | None:
    """对照表统一用 catalog（ISS-146）"""
    return asr_language_code(name)


def limits(profile: ModelProfile) -> tuple[int, int]:
    s = get_settings()
    if profile.purpose == "asr":
        if profile.protocol == "whisperx":
            return s.whisperx_concurrency, 0
        if "groq.com" in (profile.endpoint or ""):
            return s.groq_asr_concurrency, s.groq_asr_rpm
        return s.asr_concurrency, s.asr_rpm
    return s.translate_concurrency, s.translate_rpm


def bucket(tokens: float, elapsed_s: float | None, rpm: int) -> float:
    cap = max(1, rpm // 4)
    # 上限很小（< 4）时容量为 1，补充速度略低于上限（间隔 60 / (上限 − 0.5) 秒），仍保证任意 60 秒内不超过上限
    rate = (rpm - cap) / 60.0 if rpm >= 4 else (rpm - 0.5) / 60.0
    if elapsed_s is None:
        return float(cap)
    return min(float(cap), tokens + elapsed_s * rate)


# 识别结果一行之内的句末（句号、问号、感叹号、省略号后接空白与大写 / 数字 / 引号，或中日文句末标点）：在这里拆成两行，
# 前一句说完就能翻译（ISS-049，用户 2026-10-11 选 B）。缩写（Mr. Dr. U.S. 等）后面不拆；编号 “No.” 只在后接数字时不拆。
# 中日文句末标点后带空格也拆（ISS-071，M4.6）；“etc.” 后接大写时是句末（M4.6）。
_SPLIT = re.compile(r"(?<=[.!?…])\s+(?=[\"“'(\[A-Z0-9])|(?<=[。！？])\s*(?=\S)")
_ABBREV = re.compile(r"(?:\b(?:Mr|Mrs|Ms|Dr|Prof|St|Sr|Jr|vs|Inc|Ltd|Co)|\b(?:[A-Z]\.){1,3})\.?$")
_NUMBER_ABBREV = re.compile(r"\bNo\.$")
MIN_PIECE_CHARS = 2


def split_lines(segments: list[asr.Segment]) -> list[asr.Segment]:
    """每段时间按文字长度比例分配（估算，S2a 报告说明）。"""
    out: list[asr.Segment] = []
    for seg in segments:
        text = seg.text.strip()
        parts: list[str] = []
        last = 0
        for m in _SPLIT.finditer(text):
            head = text[last : m.start()].rstrip()
            if len(head) < MIN_PIECE_CHARS or _ABBREV.search(head) or (_NUMBER_ABBREV.search(head) and text[m.end() : m.end() + 1].isdigit()):
                continue
            parts.append(head)
            last = m.end()
        tail = text[last:].strip()
        if len(tail) >= MIN_PIECE_CHARS or not parts:
            parts.append(tail)
        else:
            parts[-1] = parts[-1] + ("" if re.search(r"[\u3000-\u9fff\uac00-\ud7af\uff00-\uffef]$", parts[-1]) else " ") + tail
        if len(parts) == 1:
            out.append(seg)
            continue
        total = sum(len(x) for x in parts)
        t = seg.start_s
        for i, x in enumerate(parts):
            end = seg.end_s if i == len(parts) - 1 else t + (seg.end_s - seg.start_s) * len(x) / total
            out.append(asr.Segment(t, end, x))
            t = end
    return out


# ---------------- 安排者 ----------------


def _active_items(db: Session, job: Job, kind: str | None = None) -> list[WorkItem]:
    q = select(WorkItem).where(WorkItem.job_id == job.id, WorkItem.status.in_(ACTIVE))
    if kind:
        q = q.where(WorkItem.kind == kind)
    return list(db.scalars(q.order_by(WorkItem.id)).all())


def _drop_queued(db: Session, job: Job) -> None:
    db.execute(update(WorkItem).where(WorkItem.job_id == job.id, WorkItem.status == "queued").values(status="dropped"))


def _gap(db: Session, job: Job, seg: AsrSegment) -> None:
    db.add(ProcessedInterval(job_id=job.id, stage="transcribed", start_ms=seg.media_start_ms or 0, end_ms=max(seg.media_end_ms or 0, (seg.media_start_ms or 0) + 1), result_type="gap"))


def dead_owner(col: str) -> str:
    """F09.2。没有心跳记录的领取者（如旧版本处理程序）不按此判断，只按租约到期收回。参数 :dead_s。"""
    return (
        "exists (select 1 from worker_heartbeats h where h.seen_at < now() - make_interval(secs => :dead_s) "
        f"and ({col} = h.worker_id or left({col}, length(h.worker_id) + 1) = h.worker_id || ':'))"
    )


def _reclaim(db: Session, job: Job) -> None:
    """已发出调用的不重做：识别记缺口（用户 2026-10-12 F09.2 Q2），翻译记没翻译成功（ISS-157，DEC-011 ①）。"""
    now = db_now(db)
    gone = text(dead_owner("work_items.lease_owner")).bindparams(dead_s=get_settings().worker_dead_s)
    for it in db.scalars(select(WorkItem).where(WorkItem.job_id == job.id, WorkItem.status == "leased", or_(WorkItem.lease_expires_at < now, gone)).with_for_update(skip_locked=True)).all():
        it.lease_owner, it.lease_expires_at = None, None
        if it.attempts >= 1:
            _give_up(db, job, it, "unknown")
        else:
            it.status = "queued"
            it.queued_at = func.clock_timestamp()  # 排队等待从这时算起（S4 修订 2；同一条更新，不另发语句）


def _give_up(db: Session, job: Job, it: WorkItem, status: str) -> None:
    if it.kind == "asr":
        seg = db.get(AsrSegment, it.segment_id)
        if seg is not None and seg.status == "pending":
            seg.status = "unknown" if status == "unknown" else "failed"
            _gap(db, job, seg)
    else:
        version = db.get(SubtitleVersion, job.version_id, with_for_update=True)
        batch = _unfinished(db, version, it, whole=True)
        if batch:
            meta = dict(version.generation_metadata or {})
            human.add_failed(db, job, meta, batch)
            version.generation_metadata = meta
            flag_modified(version, "generation_metadata")
    _release(it, status)


def _ready_profile(db: Session, job: Job, purpose: str) -> bool:
    pid = (job.config_snapshot or {}).get(f"{purpose}_profile_id")
    reason = profile_ready(db, job.owner_id, pid, purpose)
    if reason is None:
        # 服务地址不能再用（不再是 https、端口或放行表变了等）：与人工字幕路径（human.profile_for）一致，转为“需要处理”。
        # 这里锁着任务，不查域名；域名不存在、指向内网在真正连接时发现（GuardedBackend，ISS-136）
        s = get_settings()
        try:
            check_endpoint(db.get(ModelProfile, pid).endpoint, public_instance=s.public_instance, allowlist=s.model_endpoint_allowlist, resolve=False)
        except AppError:
            reason = "model.unexpected_redirect"
    if reason is not None and job.status == "running":
        transition(db, job, "blocked_configuration", error_code=reason, details={"purpose": purpose})
    return reason is None


def _wait_drain(db: Session, job: Job, s, now) -> bool:
    """免得同一段识别两次（C1 Q5，R-P2-11）"""
    if not continued(job):
        return False
    other = db.scalar(
        select(Job.id)
        .where(Job.owner_id == job.owner_id, Job.version_id == job.version_id, Job.created_at < job.created_at, Job.status == "cancelled", Job.capture["drain"].as_boolean().is_(True))
        .limit(1)
    )  # 只等比自己建得早的（两个都在收尾时不互相等，审查中 2）
    if other is None:
        return False
    waited = (now - job.created_at).total_seconds()
    if waited >= s.continue_drain_wait_s:
        if waited < s.continue_drain_wait_s + DRAIN_WAIT_LOG_S:  # 刚超时的这几秒里每轮记一条，之后不再记（免得每秒一条）
            log.warning("接着生成等上一个任务收尾已超过 %s 秒，照常开始: job=%s drain=%s", s.continue_drain_wait_s, job.id, other)
        return False
    job.run_after = now + timedelta(seconds=REPLAN_S)
    return True


def plan_job(db: Session, job: Job) -> None:
    s = get_settings()
    cap = dict(job.capture or {})
    now = db_now(db)
    if _plan_stopped(db, job, cap, now) or _plan_capture(db, job, cap, now):
        return
    _reclaim(db, job)
    if _wait_drain(db, job, s, now):
        return
    version = db.get(SubtitleVersion, job.version_id, with_for_update=True)
    assert version is not None
    pos = position(job)
    newest = db.scalar(select(func.max(JobChunk.epoch)).where(JobChunk.job_id == job.id)) or 0
    if not _plan_cut(db, job, version, s, pos):
        return
    rank = _rank(db, job, newest)
    active = _active_items(db, job)  # 一轮只查一次，新建的随手加进来（PLAN-025-v4-S2b C4）
    _queue_asr(db, job, pos, newest, rank, active)
    if not _plan_translate(db, job, version, pos, newest, rank, active):
        return
    _reprioritize(db, job, pos, newest, rank, active)
    if _plan_done(db, job, version, cap, now, active):
        return
    _push_prepared(db, job, version)
    job.run_after = now + timedelta(seconds=REPLAN_S)


def _plan_stopped(db: Session, job: Job, cap: dict, now) -> bool:
    if job.status == "cancelled" and (not cap.get("drain") or (job.finished_at and now - job.finished_at > A.DRAIN_LIMIT)):
        if cap.get("drain"):
            cap["drain"] = False
            job.capture = cap
            flag_modified(job, "capture")
        _drop_queued(db, job)
        A.discard(db, job.id)
        return True
    return False


def _plan_capture(db: Session, job: Job, cap: dict, now) -> bool:
    has_audio = db.scalar(select(func.count()).select_from(JobChunk).where(JobChunk.job_id == job.id)) or 0
    if job.status == "awaiting_capture":
        if has_audio:
            transition(db, job, "running")
        elif cap.get("ended") or A._age_s(cap.get("seen") or job.updated_at.isoformat(), now) > A.LOST_S:
            transition(db, job, "failed", error_code="capture.no_audio")
            A.discard(db, job.id)
            return True
        else:
            job.run_after = now + timedelta(seconds=5)
            return True
    if job.status == "running" and not cap.get("ended") and A._age_s(cap.get("seen"), now) > A.LOST_S:
        cap.update(ended=True, reason="lost", ended_at=now.isoformat())  # 插件已不在（浏览器关闭、崩溃）
        job.capture = cap
        flag_modified(job, "capture")
    return False


def _plan_cut(db: Session, job: Job, version: SubtitleVersion, s, pos: int | None) -> bool:
    """每轮都检查识别配置：执行者发现配置不可用只会放回队列，靠这里转为“需要处理”，否则一直空转（ISS-139）。
    S3 起段一转成识别段就不再是“已收到”，所以待识别的段也要算。"""
    received = db.scalar(select(func.count()).select_from(JobChunk).where(JobChunk.job_id == job.id, JobChunk.stage == "received")) or 0
    pending = 0 if received else (db.scalar(select(func.count()).select_from(AsrSegment).where(AsrSegment.job_id == job.id, AsrSegment.status == "pending")) or 0)
    if received or pending:
        if not _ready_profile(db, job, "asr"):
            if job.status == "cancelled":
                A._drop_audio(db, job)
                _drop_queued(db, job)
            return False
        lead = pos + s.lead_limit_s * 1000 if pos is not None else None
        anchors: dict = {}  # PLAN-025-v4-S2b C4
        took = False
        for _ in range(500):
            if not A._take(db, job, lead_limit_ms=lead, pos_ms=pos, anchors_cache=anchors, cleanup=False):
                break
            took = True
        if took:
            A._cleanup(db, job)
    return True


def _queue_asr(db: Session, job: Job, pos: int | None, newest: int, rank, active: list[WorkItem] | None = None) -> None:
    queued_segs = {it.segment_id for it in (active if active is not None else _active_items(db, job)) if it.kind == "asr"}
    for seg in db.scalars(select(AsrSegment).where(AsrSegment.job_id == job.id, AsrSegment.status == "pending").order_by(AsrSegment.id)).all():
        if seg.id in queued_segs:
            continue
        if seg.attempts >= 1:
            seg.status = "unknown"  # 已发出调用、结果未知：不重做，记为缺口
            _gap(db, job, seg)
            continue
        it = WorkItem(job_id=job.id, kind="asr", segment_id=seg.id, profile_id=(job.config_snapshot or {}).get("asr_profile_id"), media_start_ms=seg.media_start_ms or 0, media_end_ms=seg.media_end_ms or 0, epoch=seg.epoch, priority=priority(pos, rank(seg.epoch), newest, seg.media_start_ms or 0, seg.media_end_ms or 0))
        db.add(it)
        if active is not None:
            active.append(it)
    db.flush()


def _rank(db: Session, job: Job, newest: int):
    """回退后旧段里提前拿到的声音也是马上要看的（S2b）"""
    ahead = set(db.scalars(select(JobChunk.epoch).where(JobChunk.job_id == job.id, JobChunk.source.in_(AHEAD)).distinct()).all())
    return lambda ep: newest if ep in ahead else ep


def _plan_translate(db: Session, job: Job, version: SubtitleVersion, pos: int | None, newest: int, rank, active_all: list[WorkItem] | None = None) -> bool:
    """有排队或正在做的翻译时也每轮检查配置，理由同 _plan_cut（ISS-139）"""
    ready, _ = A._ready_sentences(db, job, version)
    active = [it for it in active_all if it.kind == "translate"] if active_all is not None else _active_items(db, job, "translate")
    inflight = {c for it in active for sent in it.sentences for c in sent}
    ready = [x for x in ready if not any(c.cue_id in inflight for c in x.cues)]
    if ready or active:
        if not _ready_profile(db, job, "translation"):
            if job.status == "cancelled":
                A._drop_audio(db, job)  # 停止后翻译配置不可用：结束收尾，不空转
                _drop_queued(db, job)
            return False
        for batch in T.make_batches(T.order_from(ready, pos or 0)):
            first, last = batch[0], batch[-1]
            ep = human.epoch_of(first.cues[0].cue_id) - epoch_base(job)  # 本任务的段号；上一次留下的句子为负，排在后面（F09.3 Q3）
            it = WorkItem(job_id=job.id, kind="translate", sentences=[[c.cue_id for c in x.cues] for x in batch], profile_id=(job.config_snapshot or {}).get("translation_profile_id"), media_start_ms=first.start_ms, media_end_ms=max(x.end_ms for x in batch), epoch=ep, priority=priority(pos, rank(ep), newest, first.start_ms, last.end_ms))
            db.add(it)
            if active_all is not None:
                active_all.append(it)
        db.flush()
    return True


def _reprioritize(db: Session, job: Job, pos: int | None, newest: int, rank, active: list[WorkItem] | None = None) -> None:
    for it in active if active is not None else _active_items(db, job):
        if it.status == "queued":
            it.priority = priority(pos, rank(it.epoch), newest, it.media_start_ms, it.media_end_ms)


def _plan_done(db: Session, job: Job, version: SubtitleVersion, cap: dict, now, active_items: list[WorkItem] | None = None) -> bool:
    active = len(active_items) if active_items is not None else len(_active_items(db, job))
    ended = bool(cap.get("ended")) or job.status == "cancelled"
    pending = db.scalar(select(func.count()).select_from(AsrSegment).where(AsrSegment.job_id == job.id, AsrSegment.status == "pending")) or 0
    if ended and active == 0 and pending == 0:
        left = db.scalars(select(JobChunk).where(JobChunk.job_id == job.id, JobChunk.stage == "received")).all()
        if left:
            # 只剩离播放位置太远、没有安排的声音（超前上限）：任务结束时不处理（不花钱）
            meta = dict(version.generation_metadata or {})
            meta["beyond_lead_dropped_ms"] = int(meta.get("beyond_lead_dropped_ms", 0)) + sum((c.sample_end - c.sample_start) * 1000 // A.SAMPLE_RATE for c in left)
            version.generation_metadata = meta
            flag_modified(version, "generation_metadata")
            for c in left:
                c.stage = "dropped"
        if not A._has_untranslated(db, job, version):
            A._finish(db, job)
            return True
    if job.status == "running" and active == 0 and A._nothing_pending(db, job, version) and A._clean(db, job) and A._whole_covered(db, job):
        # 整段都已处理完且没有缺口（自动循环播放的视频没有“播完”信号，ISS-048）：自动完成
        cap.update(ended=True, reason="covered", ended_at=now.isoformat())
        job.capture = cap
        flag_modified(job, "capture")
        A._finish(db, job)
        return True
    return False


def _push_prepared(db: Session, job: Job, version: SubtitleVersion) -> None:
    if job.status != "running":
        return
    val = prepared_until(db, job, version)
    cap = dict(job.capture or {})
    if "prepared_sent" in cap and cap["prepared_sent"] == val:
        return
    cap["prepared_sent"] = val
    job.capture = cap
    flag_modified(job, "capture")
    emit(db, job, "progress.updated", job_progress(db, job) or {})


# ---------------- 执行者 ----------------


def _budget(db: Session, profile_id: str, skip_locked: bool = False) -> tuple[ProviderBudget, ModelProfile] | None:
    """skip_locked（领取时）：别的执行槽正在用这一行就先跳过，不等待——领取时同时锁着候选工作项，等待可能互相锁住（独立审查一般 4）"""
    profile = db.get(ModelProfile, profile_id)
    if profile is None:
        return None
    lock = {"skip_locked": True} if skip_locked else True
    b = db.get(ProviderBudget, profile_id, with_for_update=lock)
    if b is None:
        db.execute(insert(ProviderBudget).values(profile_id=profile_id, concurrency=limits(profile)[0]).on_conflict_do_nothing(index_elements=["profile_id"]))
        b = db.get(ProviderBudget, profile_id, with_for_update=lock, populate_existing=True)
    if b is None:
        return None
    return b, profile


def take_budget(db: Session, profile_id: str | None) -> bool:
    """必须在领取工作项的同一事务中调用。"""
    if profile_id is None:
        return True
    if db.get(ModelProfile, profile_id) is None:
        return True
    got = _budget(db, profile_id, skip_locked=True)
    if got is None:
        return False  # 别的执行槽正在用：这次先领别的
    b, profile = got
    cap, rpm = limits(profile)
    now = db_now(db)
    if b.paused_until is not None and b.paused_until > now:
        return False
    inflight = db.scalar(select(func.count()).select_from(WorkItem).where(WorkItem.profile_id == profile_id, WorkItem.status == "leased", WorkItem.lease_expires_at > now)) or 0
    limit = max(1, min(b.concurrency, cap))
    sampled = sampled_profile(profile_id)
    if inflight >= limit:
        if sampled:
            _note_fullness(db, profile_id, now, full=True, was_full=True)
        return False
    if rpm > 0:
        tokens = bucket(b.tokens, (now - b.refilled_at).total_seconds() if b.refilled_at else None, rpm)
        b.refilled_at = now
        if tokens < 1:
            b.tokens = tokens
            return False
        b.tokens = tokens - 1
    if sampled:
        _note_fullness(db, profile_id, now, full=inflight + 1 >= limit, was_full=False)
    return True


def sampled_profile(profile_id: str | None) -> bool:
    """没抽中的不做任何额外读写（S4 修订 13）"""
    return sampled_key(profile_id)


def sampled_key(key: str | None) -> bool:
    s = get_settings()
    if key is None or not s.ops_queue_enabled:
        return False
    return s.ops_queue_sample_n <= 1 or zlib.crc32(key.encode()) % s.ops_queue_sample_n == 0


# ---------------- 同时数量“已满”的时段（S4 修订 12） ----------------
# 领取（take_budget）与保存（budget_result）只把事件记在会话里，提交后交给这一个后台线程按先后写进 provider_fullness：
# 关键路径上不写、不锁（诊断压测发现写在 provider_budgets 那一行上会让领取更常跳过、保存等锁时锁着任务，排队变多）

_FULL_MARKS = ThreadPoolExecutor(1, thread_name_prefix="ops-full")


def _note_fullness(db: Session, profile_id: str, now, *, full: bool, was_full: bool) -> None:
    """领取时：读一次这个配置的已满时段（不加锁，_note_ready 也用）；还有空位但记着已满（空出时没经过保存，如失败、被收回）→ 这时结束；
    这一次占满了（或本来就满）→ 记起点"""
    f = db.get(ProviderFullness, profile_id)
    ev = db.info.setdefault("ops_fullness", [])
    freed = not was_full and f is not None and f.full_since is not None
    if freed:
        ev.append(("free", profile_id, now))
    if full and (freed or f is None or f.full_since is None):  # 已经记着“已满”的不再重复记（第二次独立审查低 3）
        ev.append(("fill", profile_id, now))


def _note_freed(db: Session, profile_id: str) -> None:
    """保存时：一次调用成功结束、空出位置；时刻用保存最后写的 run_after（数据库时间），提交后再写（item_save）"""
    db.info.setdefault("ops_freed", set()).add(profile_id)


_TRIM = ("coalesce((select jsonb_agg(x order by ord) from (select x, ord from jsonb_array_elements(provider_fullness.full_log) with ordinality as e(x, ord) "
         "where (x->>1)::float >= :cut order by ord desc limit :n) k), '[]'::jsonb)")


def apply_fullness(events: list) -> None:
    """只用于运行状态，出错只记日志"""
    s = get_settings()
    for kind, profile_id, t in events:
        p = {"p": profile_id, "t": t, "te": round(t.timestamp(), 3), "cut": t.timestamp() - s.ops_full_log_s, "n": s.ops_full_log_max}
        try:
            with session_scope() as db:
                if kind == "fill":
                    db.execute(text(
                        "insert into provider_fullness (profile_id, full_since) values (:p, :t) on conflict (profile_id) do update "
                        f"set full_since = :t, full_log = {_TRIM} where provider_fullness.full_since is null"), p)
                else:
                    db.execute(text(
                        f"update provider_fullness set full_log = {_TRIM} || jsonb_build_array(jsonb_build_array("
                        "round(extract(epoch from full_since)::numeric, 3), :te)), full_since = null "
                        "where profile_id = :p and full_since is not null and full_since <= :t"), p)
        except Exception:
            log.warning("ops: fullness not recorded", exc_info=True)


def _submit_fullness(events: list) -> None:
    """交给后台线程（出错只记日志：只用于运行状态，不影响领取与保存，第二次独立审查低 2）"""
    try:
        _FULL_MARKS.submit(apply_fullness, events)
    except Exception:
        log.warning("ops: fullness not submitted", exc_info=True)


def full_overlap(f: ProviderFullness | None, start, end) -> float:
    if f is None:
        return 0.0
    a, z = start.timestamp(), end.timestamp()
    spans = [(float(x[0]), float(x[1])) for x in (f.full_log or [])]
    if f.full_since is not None:
        spans.append((f.full_since.timestamp(), z))
    return sum(max(0.0, min(z, e) - max(a, s0)) for s0, e in spans)


def budget_result(db: Session, profile_id: str | None, ok: bool, wait_s: int = 0) -> None:
    if profile_id is None:
        return
    got = _budget(db, profile_id)
    if got is None:
        return
    b, profile = got
    if ok:
        if sampled_profile(profile_id):
            _note_freed(db, profile_id)  # 空出位置（S4 修订 12）：提交后由后台线程结束“已满”的那一段
        b.ok_streak += 1
        if b.ok_streak >= OK_TO_GROW and b.concurrency < limits(profile)[0]:
            b.concurrency += 1
            b.ok_streak = 0
    else:
        b.paused_until = db_now(db) + timedelta(seconds=wait_s)
        b.concurrency = max(1, b.concurrency // 2)
        b.ok_streak = 0


CLAIM_SQL = text(
    "select w.id, w.profile_id from work_items w join jobs j on j.id = w.job_id "
    "left join (select x.job_id, count(*) as n from work_items x where x.status = 'leased' group by x.job_id) lj on lj.job_id = w.job_id "
    "where w.status = 'queued' and (w.not_before is null or w.not_before <= now()) "
    "and (j.status = 'running' or (j.status = 'cancelled' and coalesce((j.capture->>'drain')::boolean, false))) "
    # 被限流暂停的服务的工作项不进候选，免得占满候选让别的任务等（独立审查一般 5）
    "and not exists (select 1 from provider_budgets b where b.profile_id = w.profile_id and b.paused_until > now()) "
    # 已用满同时数量的服务的工作项同样不进候选（ISS-185，PLAN-025-v4-S1 修订 1）：排队超过 50 个时，前 50 个都属于已用满的用户，
    # 别的用户可以开始的工作项就看不到。只是预先排除；名额仍由 take_budget 按 min(concurrency, 设置上限) 检查
    # 配置已删除（profile_id 为空）的照旧进候选，由准备时放回 / 丢弃（独立审查低 1：NULL NOT IN 不成立）
    # 先按服务数好进行中的个数再连上限比（PLAN-025-v4-S2b 修订 2 C7′）：原来先连再数，数据库估错进行中的数量时逐一比对（300 个服务 × 140 个约 4 万次）；
    # 预算记录每个服务一行，两种写法数出的个数相同，没有预算记录的、profile_id 为空的都被连接排除（结果里没有空值）
    "and (w.profile_id is null or w.profile_id not in ("
    "select x.profile_id from (select profile_id, count(*) as n from work_items where status = 'leased' and lease_expires_at > now() group by profile_id) x "
    "join provider_budgets b on b.profile_id = x.profile_id where x.n >= greatest(1, b.concurrency))) "
    # 排序：同一任务正在做的数少者先 → 先后值 → 编号（规则不变）。正在做的数按任务先一次算好再连上（PLAN-025-v4-S2b C1，ISS-187）：
    # 原来对每个排队候选各跑一次 count，排队 2.7 万个时每次领取 105–114 毫秒、占满数据库；新旧选出的结果由 test_iss181_s2b_claim 逐个核对
    "order by coalesce(lj.n, 0), w.priority, w.id "
    "limit 50 for update of w skip locked"
)


def claim_item(db: Session, worker_id: str) -> int | None:
    for item_id, profile_id in db.execute(CLAIM_SQL).all():
        if not take_budget(db, profile_id):
            continue
        it = db.get(WorkItem, item_id)
        it.status, it.lease_owner = "leased", worker_id
        now = db_now(db)
        it.lease_expires_at = now + timedelta(seconds=A.ASR_LEASE_S if it.kind == "asr" else human.CALL_LEASE_S)
        if sampled_profile(profile_id):  # 只记抽中的（S4 修订 13）
            _note_ready(db, it, profile_id, now)
        return item_id
    return None


def queue_ready(it: WorkItem, budget: ProviderBudget | None):
    """取最晚的而不是 not_before 优先：带等待放回 → 领取 → 租约到期收回（只写 queued_at、不清 not_before）时，
    不从旧的 not_before 起算（独立审查 M5）"""
    marks = [it.created_at, it.queued_at, it.not_before]
    if budget is not None:
        marks.append(budget.paused_until)
    return max(m for m in marks if m is not None)


# 排队等待算到真正开始调用（S4 修订 11：与压测工具一样，领取后等数据库线程准备的时间也算）
_ITEM_READY: dict[int, tuple[str, float]] = {}


def _note_ready(db: Session, it: WorkItem, profile_id: str | None, now) -> None:
    """出错不影响领取"""
    try:
        budget = db.get(ProviderBudget, profile_id) if profile_id is not None else None  # 刚才 take_budget 已读过，不另查
        fullness = db.get(ProviderFullness, profile_id) if profile_id is not None else None  # 同上
        ready = queue_ready(it, budget)
        waited = max(0.0, (now - ready).total_seconds() - full_overlap(fullness, ready, now))  # 扣掉等用户自己模型已满的时段（修订 12）
        # 先记在会话里，领取提交后才放进 _ITEM_READY（提交失败时不留残余，第二次独立审查低 4）
        db.info["ops_ready"] = (it.id, "asr" if it.kind == "asr" else "translate", time.monotonic() - waited)
    except Exception:
        log.warning("ops: queue wait not recorded", exc_info=True)


def _item_started(item_id: int) -> None:
    """出错只记日志（第二次独立审查 M-a）"""
    try:
        got = _ITEM_READY.pop(item_id, None)
        if got is not None:
            ops.REC.observe(ops.QUEUE, got[0], time.monotonic() - got[1])
    except Exception:
        log.warning("ops: queue wait not recorded", exc_info=True)


def _mine(it: WorkItem | None, worker_id: str) -> bool:
    return it is not None and it.status == "leased" and it.lease_owner == worker_id


def _release(it: WorkItem, status: str, wait_s: float | None = None) -> None:
    it.status = status
    it.lease_owner, it.lease_expires_at = None, None
    it.not_before = db_now(object_session(it)) + timedelta(seconds=wait_s) if wait_s else None
    if status == "queued":
        it.queued_at = func.clock_timestamp()  # 排队等待从这时算起（S4 修订 2；同一条更新，不另发语句）


def _creds(db: Session, job: Job, purpose: str):
    """不改任务状态：执行者不锁任务，由安排者转为“需要处理”"""
    pid = (job.config_snapshot or {}).get(f"{purpose}_profile_id")
    if profile_ready(db, job.owner_id, pid, purpose) is not None:
        return None
    profile = db.get(ModelProfile, pid)
    cred = db.get(ProviderCredential, profile.credential_id)
    settings = get_settings()
    try:
        endpoint = check_endpoint(profile.endpoint, public_instance=settings.public_instance, allowlist=settings.model_endpoint_allowlist, resolve=False)  # 域名在连接时查（ISS-136）
    except AppError:
        return None
    key = security.decrypt_secret(settings, job.owner_id, cred.id, cred.endpoint, cred.encrypted_secret, cred.nonce, cred.key_version)
    return profile, cred, endpoint, key


def _prepare_asr(db: Session, job: Job, it: WorkItem, version: SubtitleVersion) -> A.AsrPlan | None:
    seg = db.get(AsrSegment, it.segment_id, with_for_update=True)
    if seg is None or seg.status != "pending":
        _release(it, "dropped")
        return None
    if seg.attempts >= 1:
        seg.status = "unknown"  # 已发出过调用、结果未知：不重做
        _gap(db, job, seg)
        _release(it, "unknown")
        return None
    got = _creds(db, job, "asr")
    if got is None:
        _release(it, "queued", REQUEUE_S)
        return None
    profile, _cred, endpoint, key = got
    if A.app_audio.audio_format(profile) != "opus" and _seg_format(db, job, seg) == "opus":
        # 识别配置后来改成不收 Opus：已传来的 Opus 段发了也会被拒，记为缺口、不发、不收费（S3 D7）
        seg.status = "failed"
        _gap(db, job, seg)
        _release(it, "dropped")
        return None
    try:
        lost = A._dropped(db, job, seg.epoch, seg.start_frame, seg.end_frame)  # 已发现声音找不到、作废的段（A4 独立审查中 1）
        if lost:
            raise A.MissingAudio(lost)
        chunk = _seg_chunk(db, job, seg)
        if chunk is None:
            raise A.MissingAudio([])
        audio, first = A.read_segment(job.id, chunk, seg.start_frame, seg.end_frame)
    except A.MissingAudio as e:
        # 段已转成识别段、声音文件后来没了：记为缺口，不把静音送去识别（不收费，A4 Q1）。执行者不锁任务，只改这一段
        log.warning("临时声音找不到，这段记为缺口: job=%s segment=%s chunks=%s", job.id, seg.id, [(c.epoch, c.seq) for c in e.chunks])
        seg.status = "failed"
        _gap(db, job, seg)
        _release(it, "dropped")
        return None
    prev = db.scalars(select(SourceCue.text).join(SubtitleVersion, SubtitleVersion.source_track_id == SourceCue.track_id).where(SubtitleVersion.id == version.id, SourceCue.cue_id.like(f"a{epoch_base(job) + seg.epoch}.%"), SourceCue.start_ms < (seg.media_start_ms or 0) + 1).order_by(SourceCue.start_ms.desc()).limit(3)).all() if version.source_track_id else []
    src = (job.config_snapshot or {}).get("source_language")
    language = src.split("-")[0] if src and src != "auto" else (version.generation_metadata or {}).get("asr_language_locked")
    seg.attempts += 1
    it.attempts += 1
    it.lease_expires_at = db_now(db) + timedelta(seconds=A.ASR_LEASE_S)
    return A.AsrPlan(job.id, job.owner_id, seg.id, seg.epoch, first, profile.id, profile.protocol, endpoint, profile.model, key, audio, chunk.format, seg.end_frame - first, language, " ".join(reversed(prev)))


def _seg_chunk(db: Session, job: Job, seg: AsrSegment) -> JobChunk | None:
    """S3：一个识别段只来自一段"""
    return db.scalars(select(JobChunk).where(JobChunk.job_id == job.id, JobChunk.epoch == seg.epoch, JobChunk.sample_start <= seg.start_frame, JobChunk.sample_end >= seg.end_frame, JobChunk.stage.in_(("cut", "received", "done"))).order_by(JobChunk.id).limit(1)).first()


def _seg_format(db: Session, job: Job, seg: AsrSegment) -> str | None:
    c = _seg_chunk(db, job, seg)
    return c.format if c is not None else None


def _unfinished(db: Session, version: SubtitleVersion, it: WorkItem, whole: bool = False) -> list[T.Sentence]:
    """whole：与保存结果时 _drop_replaced 同一规则（ISS-157 用户选 B）"""
    ids = [c for sent in it.sentences for c in sent]
    rows = {r.cue_id: r for r in db.scalars(select(SourceCue).where(SourceCue.track_id == version.source_track_id, SourceCue.cue_id.in_(ids))).all()} if version.source_track_id else {}
    done = set(db.scalars(select(TranslatedCue.cue_id).where(TranslatedCue.version_id == version.id, TranslatedCue.finalized.is_(True), TranslatedCue.cue_id.in_(ids))).all())
    batch: list[T.Sentence] = []
    for sent in it.sentences:
        cues = [rows[c] for c in sent if c in rows]  # 被更完整的句子替换掉的行已不存在（ISS-046）
        if not cues or (whole and len(cues) < len(sent)) or all(c.cue_id in done for c in cues):
            continue
        batch.append(T.Sentence(f"s{len(batch) + 1}", tuple(T.Cue(c.cue_id, c.start_ms, c.end_ms, c.text) for c in cues)))
    return batch


def _prepare_translate(db: Session, job: Job, it: WorkItem, version: SubtitleVersion) -> human.Plan | None:
    batch = _unfinished(db, version, it)
    if not batch:
        _release(it, "done")
        return None
    got = _creds(db, job, "translation")
    if got is None:
        _release(it, "queued", REQUEUE_S)
        return None
    sentences = T.group_sentences(A._cues(db, version))
    plan = human.build_plan(db, job, version, sentences, batch, got=got, extend_lease=False)
    text_l = " ".join(" ".join(x.text.split()) for x in batch).lower()
    terms = db.execute(select(GlossaryTerm.source, GlossaryTerm.target, GlossaryTerm.source_key).where(GlossaryTerm.version_id == version.id).order_by(GlossaryTerm.id)).all()
    plan.glossary = [(a, b) for a, b, k in terms if T.term_in(k, text_l)][:PROMPT_TERMS]
    plan.want_terms = True
    it.attempts += 1
    it.lease_expires_at = db_now(db) + timedelta(seconds=human.CALL_LEASE_S)
    return plan


def _wait_s(meta: dict, key: str, retry_after: int | None) -> tuple[int, int]:
    n = int(meta.get(key, 0)) + 1
    return n, retry_after or min(120, 5 * 2 ** min(n, 5))


def _limited(db: Session, job: Job, version: SubtitleVersion, it: WorkItem, key: str, purpose: str, retry_after: int | None) -> None:
    """沿用 F07.3"""
    meta = dict(version.generation_metadata or {})
    n, wait = _wait_s(meta, key, retry_after)
    meta[key] = n
    version.generation_metadata = meta
    flag_modified(version, "generation_metadata")
    budget_result(db, it.profile_id, False, wait)
    _release(it, "queued", wait)
    if n > human.MAX_RATE_LIMITED and job.status == "running":
        transition(db, job, "blocked_configuration", error_code="model.rate_limited", details={"purpose": purpose})
        return
    if n > human.MAX_RATE_LIMITED and A.draining(job):
        # 停止后收尾：连续限流超过上限，剩下的不再处理（沿用 F07.3 独立审查 B1）
        cap = dict(job.capture or {})
        cap["drain"] = False
        job.capture = cap
        flag_modified(job, "capture")
        _drop_queued(db, job)
        _release(it, "dropped")
        return
    if job.status == "running":
        emit(db, job, "job.warning", {"code": "model.rate_limited", "retry_after_s": wait})
        cap = dict(job.capture or {})
        cap["wait_until"] = utc_iso(db_now(db) + timedelta(seconds=wait))
        job.capture = cap
        flag_modified(job, "capture")


def _clear_wait(job: Job) -> None:
    cap = dict(job.capture or {})
    if cap.pop("wait_until", None) is not None:
        job.capture = cap
        flag_modified(job, "capture")


def _vote_language(version: SubtitleVersion, res: A.AsrResult) -> None:
    """要连续 2 段：纯音乐段曾被判成俄语（S1）"""
    code = lang_code(res.language)
    words = sum(T.word_count(s.text) for s in res.segments)
    meta = dict(version.generation_metadata or {})
    if meta.get("asr_language_locked") or code is None or words < LANG_MIN_WORDS:
        return
    streak = int(meta.get("asr_language_streak", 0)) + 1 if meta.get("asr_language_last") == code else 1
    meta["asr_language_last"], meta["asr_language_streak"] = code, streak
    if streak >= LANG_STREAK:
        meta["asr_language_locked"] = code
    version.generation_metadata = meta
    flag_modified(version, "generation_metadata")


def _alive(job: Job) -> bool:
    """“需要处理”时已付费的结果也照常保存（独立审查一般 6）"""
    return job.status in ("running", "blocked_configuration") or A.draining(job)


def _apply_asr(db: Session, job: Job, it: WorkItem, plan: A.AsrPlan, res: A.AsrResult) -> None:
    seg = db.get(AsrSegment, plan.segment_id, with_for_update=True)
    version = db.get(SubtitleVersion, job.version_id, with_for_update=True)
    if seg is None:
        _release(it, "dropped")
        return
    # 下面放回队列的几种都没有结果不确定的调用：工作项“已发出调用”的记号一并清掉，免得之后准备时出错被当成已发出（同翻译项 ISS-157，C1 审查低 3）
    if res.error == "model.rate_limited":
        seg.attempts = max(0, seg.attempts - 1)
        it.attempts = 0
        _limited(db, job, version, it, "asr_rate_limited", "asr", res.retry_after)
        return
    if res.error and res.safe_retry and it.retries < len(RETRY_WAITS) and _alive(job):
        seg.attempts = max(0, seg.attempts - 1)  # 确定没有被处理（没发出去、530、Groq 5xx）：稍后重试同一段
        it.attempts = 0
        it.retries += 1
        _release(it, "queued", RETRY_WAITS[it.retries - 1])
        return
    if res.error in human.BLOCKING and job.status == "blocked_configuration":
        seg.attempts = max(0, seg.attempts - 1)  # 已经在“需要处理”：留待修好后重试
        it.attempts = 0
        _release(it, "queued")
        return
    if res.error is None:
        res.segments = split_lines(res.segments)  # 一行里的几句拆开（ISS-049，用户选 B）
    A.apply_asr(db, job, plan, res)
    if seg.status == "pending":
        if seg.attempts == 0:
            it.attempts = 0
            _release(it, "queued")  # 密钥失效 / 余额不足：任务已转为“需要处理”，修好后继续这一段
        else:
            seg.status = "unknown"  # 任务已不接受结果（结束）：记为缺口
            _gap(db, job, seg)
            _release(it, "unknown")
        return
    _release(it, {"done": "done", "silent": "done", "covered": "done"}.get(seg.status, seg.status))
    if seg.status == "done":
        budget_result(db, it.profile_id, True)
        _vote_language(version, res)
        _clear_wait(job)


def _save_terms(db: Session, version_id: str, batch: list[T.Sentence], terms: list[tuple[str, str]], translated: dict[str, str]) -> None:
    """translated：这一批最终合格的译文；术语要在其中某一句真的用上才收（ISS-144）"""
    good = T.valid_terms(batch, terms, translated)
    if not good:
        return
    n = db.scalar(select(func.count()).select_from(GlossaryTerm).where(GlossaryTerm.version_id == version_id)) or 0
    for src, tgt in good:
        if n >= MAX_TERMS:
            break
        r = db.execute(insert(GlossaryTerm).values(version_id=version_id, source=src[:120], source_key=T.term_key(src)[:120], target=tgt[:120]).on_conflict_do_nothing(index_elements=["version_id", "source_key"]))
        n += r.rowcount or 0


def _drop_replaced(db: Session, version: SubtitleVersion, plan: human.Plan, res: human.Result) -> None:
    """调用期间原文行被更完整的句子替换掉（ISS-046 规则）：这些句子的译文不写回，免得浮窗出现两句重叠（独立审查一般 7）"""
    ids = [c.cue_id for x in plan.batch for c in x.cues]
    alive = set(db.scalars(select(SourceCue.cue_id).where(SourceCue.track_id == version.source_track_id, SourceCue.cue_id.in_(ids))).all()) if version.source_track_id else set()
    gone = [x for x in plan.batch if not all(c.cue_id in alive for c in x.cues)]
    if not gone:
        return
    sids = {x.sid for x in gone}
    plan.batch = [x for x in plan.batch if x.sid not in sids]
    res.failed = [x for x in res.failed if x.sid not in sids]
    for sid in sids:
        res.good.pop(sid, None)
        res.lines.pop(sid, None)
        res.merged.pop(sid, None)


def _apply_translate(db: Session, job: Job, it: WorkItem, plan: human.Plan, res: human.Result) -> None:
    version = db.get(SubtitleVersion, job.version_id, with_for_update=True)
    # 下面放回队列的几种都没有结果不确定的调用（没发出去、没被处理，或结果已明确）：清掉“已发出调用”的记号，免得之后领到、还没发出就被收回时当成已发出（ISS-157）
    if res.error == "model.rate_limited" and not res.good:
        it.attempts = 0
        _limited(db, job, version, it, "rate_limited", "translation", res.retry_after)
        return
    if res.error and res.safe_retry and not res.good and it.retries < len(RETRY_WAITS) and _alive(job):
        it.attempts = 0
        it.retries += 1
        _release(it, "queued", RETRY_WAITS[it.retries - 1])
        return
    if not _alive(job):
        _release(it, "dropped")  # 已停止：在途结果只记用量
        return
    _drop_replaced(db, version, plan, res)
    if job.status == "blocked_configuration":
        if res.error in human.BLOCKING:
            it.attempts = 0
            _release(it, "queued")
            return
        human.apply(db, job, plan, res, draining=True)  # 已付费的译文照常保存，不改任务状态
    else:
        A.apply_translation(db, job, plan, res)
    if res.error in human.BLOCKING:
        it.attempts = 0
        _release(it, "queued")  # 任务已转为“需要处理”，修好后继续这一批
        return
    _save_terms(db, version.id, plan.batch, res.terms, res.good)
    meta = dict(version.generation_metadata or {})
    meta["glossary"] = True
    meta["prompt_version"] = T.PROMPT_VERSION_GLOSSARY
    version.generation_metadata = meta
    flag_modified(version, "generation_metadata")
    _release(it, "failed" if res.failed and not res.good else "done")
    if res.good:
        budget_result(db, it.profile_id, True)
        _clear_wait(job)


def asr_http() -> httpx.Client:
    return A.http_factory()


def claim_one(worker_id: str) -> int | None:
    with session_scope() as db:
        item_id = claim_item(db, worker_id)
        events = db.info.pop("ops_fullness", None)
        ready = db.info.pop("ops_ready", None)
    if ready is not None:
        _ITEM_READY[ready[0]] = (ready[1], ready[2])  # 领取已提交（S4 修订 11）
    if events:
        _submit_fullness(events)  # 领取已提交：后台线程写“已满”（S4 修订 12）
    return item_id


def process_item(worker_id: str, http_factory=None) -> bool:
    """意外出错时当场按 _item_error 处理，不等租约到期（C1 Q3，R-P2-10）"""
    item_id = claim_one(worker_id)
    if item_id is None:
        return False
    called: list = []
    try:
        _run_item(worker_id, item_id, http_factory, called)
    except Exception:
        log.exception("work item %s failed", item_id)
        with session_scope() as db:
            _item_error(db, worker_id, item_id, called)
    finally:
        _ITEM_READY.pop(item_id, None)  # 没发出调用的：丢掉
    return True


def _item_error(db: Session, worker_id: str, item_id: int, called: list) -> None:
    """保存时出错的先补记这次调用的用量：保存与记用量一起回滚了"""
    s = get_settings()
    head = db.get(WorkItem, item_id)
    if head is None:
        return
    job = db.get(Job, head.job_id, with_for_update=True, populate_existing=True)  # 先锁任务、再记用量（同 _run_item）
    if called:
        kind, plan, res = called[0]
        (A.record_asr_usage if kind == "asr" else human.record_usage)(db, plan, res)
    it = db.get(WorkItem, item_id, with_for_update=True, populate_existing=True)
    if job is None or not _mine(it, worker_id):
        return
    if it.attempts >= 1:
        _give_up(db, job, it, "unknown")
    elif not _alive(job):
        _release(it, "dropped")  # 任务已停止（不收尾）或已结束：同 _run_item，不再放回队列（审查低 4）
    else:
        it.errors += 1
        if it.errors >= s.worker_item_error_limit:
            _give_up(db, job, it, "dropped")
        else:
            _release(it, "queued", s.worker_error_wait_s)
    job.run_after = db_now(db)


def item_failed(worker_id: str, item_id: int, called: list) -> None:
    with session_scope() as db:
        _item_error(db, worker_id, item_id, called)


def item_prepare(worker_id: str, item_id: int) -> tuple[str, str, A.AsrPlan | human.Plan] | None:
    with session_scope() as db:
        it = db.get(WorkItem, item_id, with_for_update=True)
        if not _mine(it, worker_id):
            return None
        job = db.get(Job, it.job_id)
        if job is None or not (job.status == "running" or A.draining(job)):
            _release(it, "queued" if job is not None and job.status == "blocked_configuration" else "dropped")
            return None
        version = db.get(SubtitleVersion, job.version_id)
        kind, job_id = it.kind, job.id
        plan = _prepare_asr(db, job, it, version) if kind == "asr" else _prepare_translate(db, job, it, version)
        if it.errors:
            it.errors = 0
    return None if plan is None else (kind, job_id, plan)


def _lease_s(kind: str) -> float:
    return A.ASR_LEASE_S if kind == "asr" else human.CALL_LEASE_S


def _run_item(worker_id: str, item_id: int, http_factory, called: list) -> None:
    got = item_prepare(worker_id, item_id)
    if got is None:
        return
    kind, job_id, plan = got
    _item_started(item_id)
    # 整次调用不超过租约（减去留给保存的余量），在上限内回来的结果都能保存（C1 Q2）
    if kind == "asr":
        with (http_factory or A.http_factory)() as http, human.call_deadline(_lease_s(kind)):
            res = A.call_asr(plan, http)
            called.append((kind, plan, res))  # 关闭连接时出错也补记用量（审查低 6）
    else:
        with (http_factory or human.http_factory)() as http, human.call_deadline(_lease_s(kind)):
            res = human.call(plan, http)
            called.append((kind, plan, res))
    item_save(worker_id, item_id, kind, job_id, plan, res)


async def arun_item(worker_id: str, item_id: int, ahttp_factory, db) -> None:
    """db(函数, 参数…) 在后台线程里做数据库读写（executor.Executor.db，ISS-181 S1）"""
    called: list = []
    try:
        got = await db(item_prepare, worker_id, item_id)
        if got is None:
            return
        kind, job_id, plan = got
        _item_started(item_id)
        factory = ahttp_factory or (A.ahttp_factory if kind == "asr" else human.ahttp_factory)
        async with factory() as http:
            with human.call_deadline(_lease_s(kind)):
                res = await (A.acall_asr(plan, http) if kind == "asr" else human.acall(plan, http))
                called.append((kind, plan, res))
        await db(item_save, worker_id, item_id, kind, job_id, plan, res)
    except Exception:
        log.exception("work item %s failed", item_id)
        await db(item_failed, worker_id, item_id, called)
    finally:
        _ITEM_READY.pop(item_id, None)  # 没发出调用的：丢掉


async def _direct(fn, *args):
    return fn(*args)


async def aprocess_item(worker_id: str, ahttp_factory=None, db=None) -> bool:
    """测试与两种方式对照用"""
    db = db or _direct
    item_id = await db(claim_one, worker_id)
    if item_id is None:
        return False
    await arun_item(worker_id, item_id, ahttp_factory, db)
    return True


def item_save(worker_id: str, item_id: int, kind: str, job_id: str, plan, res) -> None:
    with session_scope() as db:
        # 先锁任务、再记用量：记用量会对任务行加共享锁，两个执行槽都先记用量再要独占锁会互相锁死（S2a 并发测试发现）
        job = db.get(Job, job_id, with_for_update=True, populate_existing=True)
        if kind == "asr":
            A.record_asr_usage(db, plan, res)  # 每次调用都记用量（租约被他人收回时也记）
        else:
            human.record_usage(db, plan, res)
        it = db.get(WorkItem, item_id, with_for_update=True, populate_existing=True)
        if job is None or not _mine(it, worker_id):
            return
        if kind == "asr":
            _apply_asr(db, job, it, plan, res)
        else:
            _apply_translate(db, job, it, plan, res)
        job.run_after = db_now(db)  # 有新结果：尽快再安排
        freed = db.info.pop("ops_freed", None)
        t = job.run_after
    if freed:
        _submit_fullness([("free", p, t) for p in sorted(freed)])  # 保存已提交：后台线程结束“已满”的那一段（S4 修订 12）
