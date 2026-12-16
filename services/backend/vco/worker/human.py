"""说明书：docs/reference/modules.md 1.5（改这里时同步更新）。每次只处理一批：安排加锁、调用不锁、保存加锁并确认租约。

已保存的句子不会再次翻译；崩溃或调用超时被接手时，上一位已发出的那一批结果不确定，记为没翻译成功、不再发（ISS-162）。
补标点（ISS-086）失败不挡翻译：那一批照原样翻译，不重试。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta

import httpx
from sqlalchemy import select
from sqlalchemy.orm import Session
from sqlalchemy.orm.attributes import flag_modified

from vco import security
from vco.adapters import translate as tr
from vco.adapters.http_call import Attempt, CallError, deadline
from vco.adapters.steps import Steps, adrive, drive
from vco.app.audio import utc_iso
from vco.app.common import db_now
from vco.app.jobs import continued, emit, epoch_base, job_progress, transition, upsert_cue
from vco.config import fake_model_provider, get_settings
from vco.domain import sources as S
from vco.domain import translation as T
from vco.domain.catalog import source_language_of
from vco.domain.endpoints import check_endpoint
from vco.domain.pricing import endpoint_host
from vco.errors import AppError
from vco.app.source_track import MAX_CUE_CHARS
from vco.ids import new_id
from vco.worker.ready import profile_ready
from vco.models import Job, ModelProfile, ProcessedInterval, ProviderCredential, SourceCue, SourceTrack, SubtitleVersion, TranslatedCue, UsageRecord

TRACK_WAIT_S = 120
# 一批调用所需的租约：1 次整批 + 最多 ceil(BATCH_SENTENCES / RETRY_BATCH) 个小批重新请求（ISS-132），每次最长等 TRANSLATE_TIMEOUT_S，另留 100 秒
CALL_LEASE_S = int(tr.TRANSLATE_TIMEOUT_S * (1 + -(-T.BATCH_SENTENCES // T.RETRY_BATCH))) + 100
CALL_MARGIN_S = 20  # 整次调用最多用到租约到期前这么多秒，留给保存结果：调用不会比租约长（C1 Q2，R-P2-9）；识别（audio.ASR_LEASE_S）同样用它
MAX_RATE_LIMITED = 8
BLOCKING = frozenset({"model.auth_failed", "model.quota_exceeded", "model.not_found", "model.unexpected_redirect"})


def call_deadline(lease_s: float):
    """处理程序里的识别、翻译、补标点调用都套上它"""
    return deadline(lease_s - CALL_MARGIN_S)


def _fake() -> bool:
    return fake_model_provider(get_settings())


def http_factory() -> httpx.Client:
    if _fake():
        from vco.adapters.fake_provider import fake_http

        return fake_http()
    return tr.http_client()


def ahttp_factory() -> httpx.AsyncClient:
    if _fake():
        from vco.adapters.fake_provider import fake_ahttp

        return fake_ahttp()
    return tr.async_http_client()


@dataclass
class Plan:
    job_id: str
    owner_id: str
    profile_id: str
    protocol: str
    endpoint: str
    model: str
    key: str = field(repr=False)
    batch: list[T.Sentence]
    context: list[str]
    target: str
    domain_id: str
    custom_text: str | None
    before: tuple[str, str, str] | None = None  # 本批第一句之前那一句的原文、已保存译文、句子编号（ISS-033 重新请求时参考）
    glossary: list[tuple[str, str]] | None = None  # 流式字幕引擎（S2a）：与本批有关的已有术语
    want_terms: bool = False  # 流式字幕引擎（S2a）：请模型顺带列出本批术语
    source: str | None = None  # 原文语言，不知道为 None（判断原样照抄是否放行，PLAN-015-v1-A+）


@dataclass
class Result:
    good: dict[str, str] = field(default_factory=dict)
    failed: list[T.Sentence] = field(default_factory=list)
    error: str | None = None
    retry_after: int | None = None
    attempts: list[Attempt] = field(default_factory=list)
    numbers_flagged: int = 0
    lines: dict[str, list[str]] = field(default_factory=dict)  # 模型按行给出且检查通过的译文（DEC-009）
    line_fallbacks: int = 0  # 多行句子退回规则拆行的次数
    merged: dict[str, str] = field(default_factory=dict)  # 并入上一句的句子 → 上一句的句子编号（PLAN-004-v1-ISS-033 Q2 选 1）
    terms: list[tuple[str, str]] = field(default_factory=list)  # 模型顺带给出的术语（S2a，未校验）
    safe_retry: bool = False  # 确定服务没有处理（S2a 引擎据此自动重试）
    misaligned: int = 0  # 发现译文与原文错开的次数（ISS-132）
    echo_missing: int = 0  # 回答里一条原文开头结尾都没抄、因而没做错开检查的次数（ISS-132）
    copied_untranslated: int = 0  # 判为原样照抄、没有翻译的句次（ISS-145）


@dataclass
class PunctPlan:
    """补标点的一次调用（ISS-086）"""

    job_id: str
    owner_id: str
    profile_id: str
    protocol: str
    endpoint: str
    model: str
    key: str = field(repr=False)
    track_id: str
    window: int
    token: str  # 本次占用这一批的标记，保存时核对（崩溃接手、别的任务已接手时不写）
    lines: list[tuple[str, str]]  # (原文行编号, 原文)
    language: str


@dataclass
class PunctResult:
    texts: dict[str, str] | None = None  # 校验通过的整批：原文行编号 → 补过标点的原文；None = 这一批不补
    reason: str | None = None  # 不补的原因（invalid 校验不通过 / 出错代码）
    error: str | None = None
    retry_after: int | None = None
    attempts: list[Attempt] = field(default_factory=list)


# ---------------- 状态步骤 ----------------


def _has_track(db: Session, job: Job) -> bool:
    v = db.get(SubtitleVersion, job.version_id)
    if continued(job):
        # 接着做（F09.3）：这份字幕本来就有原文，要等插件这次上传、核对与原来的相同后才开始（作者改过时结束为 source.changed）
        return v is not None and v.source_track_id is not None and (job.config_snapshot or {}).get("source_track_id") == v.source_track_id
    return v is not None and v.source_track_id is not None


def after_probe(db: Session, job: Job) -> None:
    if _has_track(db, job):
        transition(db, job, "running")
        job.run_after = db_now(db)
    else:
        transition(db, job, "awaiting_capture")
        job.run_after = db_now(db) + timedelta(seconds=TRACK_WAIT_S)


def awaiting_step(db: Session, job: Job) -> None:
    now = db_now(db)
    if _has_track(db, job):
        transition(db, job, "running")
        job.run_after = now
    elif now - job.updated_at >= timedelta(seconds=TRACK_WAIT_S - 1):
        transition(db, job, "failed", error_code="source.track_missing")
    else:
        job.run_after = job.updated_at + timedelta(seconds=TRACK_WAIT_S)


def _sentences(db: Session, version: SubtitleVersion) -> list[T.Sentence]:
    rows = db.scalars(select(SourceCue).where(SourceCue.track_id == version.source_track_id).order_by(SourceCue.start_ms, SourceCue.id)).all()
    return T.group_sentences([T.Cue(r.cue_id, r.start_ms, r.end_ms, r.text) for r in rows])


def _pending(db: Session, job: Job, version: SubtitleVersion, sentences: list[T.Sentence]) -> list[T.Sentence]:
    done = set(db.scalars(select(TranslatedCue.cue_id).where(TranslatedCue.version_id == version.id, TranslatedCue.finalized.is_(True))).all())
    gaps = {(s, e) for s, e in db.execute(select(ProcessedInterval.start_ms, ProcessedInterval.end_ms).where(ProcessedInterval.job_id == job.id, ProcessedInterval.stage == "translated", ProcessedInterval.result_type == "gap")).all()}
    return [s for s in sentences if (s.start_ms, s.end_ms) not in gaps and not all(c.cue_id in done for c in s.cues)]


def _finish(db: Session, job: Job, version: SubtitleVersion) -> None:
    prog = job_progress(db, job) or {"done": 0, "total": 0, "failed": 0}
    emit(db, job, "progress.updated", prog)
    if prog["failed"] == 0:
        transition(db, job, "completed")
    elif prog["done"] == 0:
        transition(db, job, "failed", error_code="translation.all_failed")
    else:
        transition(db, job, "partial")


IN_FLIGHT = "in_flight"  # 记在任务的 capture 上（这一路的 capture 只有它和限流时的 wait_until）


def _lose_in_flight(db: Session, job: Job, version: SubtitleVersion, pending: list[T.Sentence]) -> list[T.Sentence]:
    """DEC-011 ①，ISS-162 Q1"""
    cap = dict(job.capture or {})
    marked = cap.pop(IN_FLIGHT, None)
    if marked is None:
        return pending
    job.capture = cap
    flag_modified(job, "capture")
    keys = {(s, e) for s, e in marked}
    lost = [s for s in pending if (s.start_ms, s.end_ms) in keys]
    if not lost:
        return pending
    meta = dict(version.generation_metadata or {})
    add_failed(db, job, meta, lost)
    version.generation_metadata = meta
    flag_modified(version, "generation_metadata")
    db.flush()
    emit(db, job, "progress.updated", job_progress(db, job) or {})
    return [s for s in pending if (s.start_ms, s.end_ms) not in keys]


def _mark_in_flight(job: Job, batch: list[T.Sentence]) -> None:
    job.capture = {**(job.capture or {}), IN_FLIGHT: [[s.start_ms, s.end_ms] for s in batch]}
    flag_modified(job, "capture")


def _clear_in_flight(job: Job) -> None:
    """只在有记号时改 capture：录音路径也调 apply，它的 capture 由接口同时在改，不能整列重写"""
    if IN_FLIGHT in (job.capture or {}):
        cap = dict(job.capture)
        del cap[IN_FLIGHT]
        job.capture = cap
        flag_modified(job, "capture")


def _provider_wait(job: Job, until: datetime | None) -> None:
    """任务信息的 rate_limited 只看它（ISS-206）。录音路径的等待由 worker/audio.py、engine.py 自己记，这里不碰"""
    if not S.is_caption_path((job.config_snapshot or {}).get("source_path")):
        return
    cap = dict(job.capture or {})
    if until is not None:
        cap["wait_until"] = utc_iso(until)
    elif cap.pop("wait_until", None) is None:
        return
    job.capture = cap
    flag_modified(job, "capture")


def unplan(db: Session, job: Job) -> None:
    """先锁这一份字幕、再锁原文轨道（与 apply_punct 同一顺序，ISS-181 S1）"""
    _clear_in_flight(job)
    version = db.get(SubtitleVersion, job.version_id, with_for_update=True)
    track = db.get(SourceTrack, version.source_track_id, with_for_update=True) if version is not None and version.source_track_id else None
    if track is None:
        return
    st = dict((track.origin_evidence or {}).get("punct") or {})
    busy = dict(st.get("busy") or {})
    keep = {w: b for w, b in busy.items() if b.get("job") != job.id}
    if keep != busy:
        st["busy"] = keep
        _save_punct(track, st)


def plan_batch(db: Session, job: Job) -> Plan | None:
    version = db.get(SubtitleVersion, job.version_id, with_for_update=True)
    assert version is not None
    sentences = _sentences(db, version)
    pending = _lose_in_flight(db, job, version, _pending(db, job, version, sentences))
    if not pending:
        _finish(db, job, version)
        return None
    pos = int((job.playback or {}).get("position_ms", 0))
    punct = _punct_gate(db, job, version, pending, pos)
    if isinstance(punct, PunctPlan) or punct is None:
        return punct
    pending = punct
    ordered = T.order_from(pending, pos)
    # 一批不跨越“回头”处：当前位置往后的部分翻完，再从开头翻前面的部分（上下文保持连续）
    segment = [s for s in ordered if s.end_ms > pos] or ordered
    # 你正等着的那一批先少翻几句，第一句更快到（ISS-180）
    waiting = segment[0] == next((s for s in sentences if s.end_ms > pos), None)
    plan = build_plan(db, job, version, sentences, T.make_batches(segment, T.FIRST_BATCH_SENTENCES if waiting else None)[0])
    if plan is not None:
        _mark_in_flight(job, plan.batch)
    return plan


# ---------------- 补标点（ISS-086） ----------------

PUNCT_WAIT_S = 2  # 剩下要补的批次正被另一个任务补着：过这么久再看


def _punct_state(db: Session, track: SourceTrack) -> dict:
    ev = dict(track.origin_evidence or {})
    st = ev.get("punct")
    if st is not None:
        return dict(st)
    texts = list(db.scalars(select(SourceCue.text).where(SourceCue.track_id == track.id)).all())
    if not T.needs_punctuation(texts):
        st = {"state": "skipped", "reason": "has_punctuation"}
    elif db.scalar(select(TranslatedCue.id).join(SubtitleVersion, SubtitleVersion.id == TranslatedCue.version_id).where(SubtitleVersion.source_track_id == track.id).limit(1)) is not None:
        st = {"state": "skipped", "reason": "already_translated"}  # 补了会改变已翻译句子的划分（重复翻译）
    else:
        st = {"state": "running", "windows": -(-len(texts) // T.PUNCT_WINDOW), "settled": [], "failed": {}, "busy": {}}
    _save_punct(track, st)
    return st


def _save_punct(track: SourceTrack, st: dict) -> None:
    ev = dict(track.origin_evidence or {})
    ev["punct"] = st
    track.origin_evidence = ev
    flag_modified(track, "origin_evidence")


def _punct_gate(db: Session, job: Job, version: SubtitleVersion, pending: list[T.Sentence], pos: int) -> list[T.Sentence] | PunctPlan | None:
    track = db.get(SourceTrack, version.source_track_id, with_for_update=True)
    if track is None:
        return pending
    st = _punct_state(db, track)
    if st.get("state") != "running":
        return pending
    now = db_now(db)
    if _settle_lost(db, st, now):
        _save_punct(track, st)
    rows = db.execute(select(SourceCue.cue_id, SourceCue.text, SourceCue.end_ms).where(SourceCue.track_id == track.id).order_by(SourceCue.start_ms, SourceCue.id)).all()
    index = {r[0]: i for i, r in enumerate(rows)}
    settled = set(st.get("settled") or [])
    n_win = int(st.get("windows") or 0)
    if len(settled) >= n_win:
        st["state"] = "done"
        _save_punct(track, st)
        return pending
    win = lambda i: i // T.PUNCT_WINDOW  # noqa: E731

    def ready(s: T.Sentence) -> bool:
        # 整句、前一行、后一行都在已补完的批次里：之后补别的批次也不会改变这句的划分
        lo, hi = index[s.cues[0].cue_id], index[s.cues[-1].cue_id]
        return all(win(i) in settled for i in range(max(0, lo - 1), min(len(rows) - 1, hi + 1) + 1))

    ok = [s for s in pending if all(c.cue_id in index for c in s.cues) and ready(s)]
    if any(s.end_ms > pos for s in ok):
        return ok
    busy = {int(w): b for w, b in (st.get("busy") or {}).items() if _hold_state(db, b, now) == "holding"}
    first = win(next((i for i, r in enumerate(rows) if r[2] > pos), max(0, len(rows) - 1)))  # 当前位置所在的那一批
    order = [w for w in list(range(first, n_win)) + list(range(0, first)) if w not in settled and w not in busy]
    if order:
        got = profile_for(db, job, "translation")
        if got is None:
            return None
        profile, _cred, endpoint, key = got
        w = order[0]
        token = new_id("pun")
        busy[w] = {"token": token, "until": (now + timedelta(seconds=CALL_LEASE_S)).isoformat(), "job": job.id, "worker": job.lease_owner}
        st["busy"] = {str(k): v for k, v in busy.items()}
        _save_punct(track, st)
        job.lease_expires_at = now + timedelta(seconds=CALL_LEASE_S)
        lines = [(r[0], r[1]) for r in rows[w * T.PUNCT_WINDOW : (w + 1) * T.PUNCT_WINDOW]]
        return PunctPlan(job.id, job.owner_id, profile.id, profile.protocol, endpoint, profile.model, key, track.id, w, token, lines, track.language)
    if ok:
        return ok  # 当前位置往前已补好的部分
    job.run_after = now + timedelta(seconds=PUNCT_WAIT_S)  # 剩下的批次正被另一个任务补着
    return None


def _hold_state(db: Session, b: dict, now: datetime) -> str:
    """released：调用结果不再保存，立即放开（M4.6 独立审查高 1，ISS-162 Q3）；lost：结果不确定（M4.6 独立审查中 1，ISS-162 Q2）"""
    holder = db.get(Job, b.get("job")) if b.get("job") else None
    if holder is None or holder.status != "running":
        return "released"
    if datetime.fromisoformat(b["until"]) <= now or holder.lease_owner != b.get("worker"):
        return "lost"
    return "holding"


def _settle_lost(db: Session, st: dict, now: datetime) -> bool:
    """结果不确定的那几批不再补（DEC-011 ①）"""
    busy = dict(st.get("busy") or {})
    lost = [w for w, b in busy.items() if _hold_state(db, b, now) == "lost"]
    if not lost:
        return False
    failed = dict(st.get("failed") or {})
    settled = set(st.get("settled") or [])
    for w in lost:
        del busy[w]
        failed[w] = "unknown"
        settled.add(int(w))
    st["busy"], st["failed"], st["settled"] = busy, failed, sorted(settled)
    return True


def _punct_steps(plan: PunctPlan, res: PunctResult) -> Steps[PunctResult]:
    system, user = T.build_punct_prompt(plan.lines, plan.language)
    try:
        content = yield system, user
    except CallError as e:
        res.error, res.retry_after, res.reason = e.code, e.retry_after, e.code
        return res
    res.texts = T.punctuate_window(plan.lines, T.parse_punct(content))
    if res.texts is None:
        res.reason = "invalid"
    return res


def call_punct(plan: PunctPlan, http: httpx.Client) -> PunctResult:
    res = PunctResult()
    return drive(_punct_steps(plan, res), _ask_with(http, plan, res.attempts))


def apply_punct(db: Session, job: Job, plan: PunctPlan, res: PunctResult) -> None:
    """先锁这一份字幕、再锁原文轨道（与安排时同一顺序；复制字幕也先锁这一份，F11.3）"""
    db.get(SubtitleVersion, job.version_id, with_for_update=True)
    track = db.get(SourceTrack, plan.track_id, with_for_update=True)
    if track is None:
        return
    st = dict((track.origin_evidence or {}).get("punct") or {})
    busy = dict(st.get("busy") or {})
    mine = (busy.get(str(plan.window)) or {}).get("token") == plan.token
    if not mine:
        return  # 占用已过期、别的任务已接手这一批：只记用量
    busy.pop(str(plan.window), None)
    st["busy"] = busy
    if job.status != "running":
        _save_punct(track, st)  # 已停止：已付费的结果只记用量，这一批留给之后的任务
        return
    if res.error in BLOCKING:
        _save_punct(track, st)
        transition(db, job, "blocked_configuration", error_code=res.error, details={"purpose": "translation"})
        return
    settled = set(st.get("settled") or [])
    if res.texts is not None:
        rows = {r.cue_id: r for r in db.scalars(select(SourceCue).where(SourceCue.track_id == track.id, SourceCue.cue_id.in_([c for c, _t in plan.lines]))).all()}
        if all(cid in rows and rows[cid].text == text for cid, text in plan.lines):
            for cid, text in res.texts.items():
                rows[cid].text = text[:MAX_CUE_CHARS]
            st["punctuated"] = int(st.get("punctuated", 0)) + 1
        else:
            res.reason = "changed"
    if res.reason is not None:
        failed = dict(st.get("failed") or {})
        failed[str(plan.window)] = res.reason
        st["failed"] = failed
    settled.add(plan.window)
    st["settled"] = sorted(settled)
    if len(settled) >= int(st.get("windows") or 0):
        st["state"] = "done"
    _save_punct(track, st)
    job.run_after = db_now(db)


def profile_for(db: Session, job: Job, purpose: str) -> tuple[ModelProfile, ProviderCredential, str, str] | None:
    pid = (job.config_snapshot or {}).get(f"{purpose}_profile_id")
    reason = profile_ready(db, job.owner_id, pid, purpose)
    if reason is not None:
        transition(db, job, "blocked_configuration", error_code=reason, details={"purpose": purpose})
        return None
    profile = db.get(ModelProfile, pid)
    cred = db.get(ProviderCredential, profile.credential_id)
    settings = get_settings()
    try:
        # 这里锁着任务，不查域名；域名不存在、指向内网在真正连接时发现（GuardedBackend，ISS-136）
        endpoint = check_endpoint(profile.endpoint, public_instance=settings.public_instance, allowlist=settings.model_endpoint_allowlist, resolve=False)
    except AppError:
        transition(db, job, "blocked_configuration", error_code="model.unexpected_redirect", details={"purpose": purpose})
        return None
    key = security.decrypt_secret(settings, job.owner_id, cred.id, cred.endpoint, cred.encrypted_secret, cred.nonce, cred.key_version)
    return profile, cred, endpoint, key


def build_plan(db: Session, job: Job, version: SubtitleVersion, sentences: list[T.Sentence], batch: list[T.Sentence], got=None, extend_lease: bool = True) -> Plan | None:
    """录音路径的执行者传入已取好的配置 got、不延长任务租约：它持有的是工作项租约，不锁任务（S2a）。"""
    snap = job.config_snapshot or {}
    if got is None:
        got = profile_for(db, job, "translation")
    if got is None:
        return None
    profile, _cred, endpoint, key = got
    first = batch[0].start_ms
    context = [s.text for s in sentences if s.end_ms <= first][-T.CONTEXT_SENTENCES :]
    before = None
    prev = [s for s in sentences if s.end_ms <= first]
    if prev:
        ids = [c.cue_id for c in prev[-1].cues]
        rows = db.execute(select(TranslatedCue.cue_id, TranslatedCue.target_text, TranslatedCue.sentence_id).where(TranslatedCue.version_id == version.id, TranslatedCue.cue_id.in_(ids))).all()
        saved = {r[0]: r[1] for r in rows}
        if saved:
            sid_of = {r[0]: r[2] for r in rows}
            before = (prev[-1].text, " ".join(saved.get(i, "") for i in ids).strip(), sid_of.get(ids[0]) or ids[0])
    if extend_lease:
        job.lease_expires_at = db_now(db) + timedelta(seconds=CALL_LEASE_S)
    domain = snap.get("domain") or {}
    track = db.get(SourceTrack, version.source_track_id) if version.source_track_id else None
    source = source_language_of(version.source_language, track.language if track else None, version.generation_metadata or {})
    return Plan(job.id, job.owner_id, profile.id, profile.protocol, endpoint, profile.model, key, batch, context, snap.get("target_language") or "en", domain.get("id", "general"), domain.get("custom_text"), before, source=source)


# ---------------- 调用（无数据库锁） ----------------


def _ask_with(http: httpx.Client, plan: Plan | PunctPlan, attempts: list[Attempt]):
    return lambda prompt: tr.translate(http, plan.protocol, plan.endpoint, plan.model, plan.key, prompt[0], prompt[1], attempts)


def _aask_with(http: httpx.AsyncClient, plan: Plan | PunctPlan, attempts: list[Attempt]):
    return lambda prompt: tr.atranslate(http, plan.protocol, plan.endpoint, plan.model, plan.key, prompt[0], prompt[1], attempts)


def _ask(plan: Plan, batch: list[T.Sentence], res: Result, previous: dict[str, tuple[str, str, str]] | None = None) -> Steps[tuple[dict[str, str], list[T.Sentence]]]:
    system, user = T.build_prompt(batch, plan.context, plan.target, plan.domain_id, plan.custom_text, previous, plan.glossary, plan.want_terms)
    content = yield system, user
    if plan.want_terms:
        res.terms += T.parse_terms(content)
    items = T.parse_items(content)
    good, bad = T.evaluate(batch, items, plan.target, plan.source)
    res.copied_untranslated += sum(1 for s in bad if T.check_item(s.text, (items or {}).get(s.sid), plan.target, plan.source) == "untranslated")
    echoes = T.parse_echo(content)
    if not echoes:
        if good:
            res.echo_missing += 1  # 模型没按“抄回原文开头结尾”的格式回答：不做错开检查，照旧使用（ISS-132）
    else:
        i = T.first_misaligned(batch, good, echoes)
        if i is not None:
            # 错开会一路传下去：从第一句对不上起，这一批后面的译文都不用，交给小批重新请求（ISS-132）
            res.misaligned += 1
            for s in batch[i:]:
                if s.sid in good:
                    del good[s.sid]
                    bad.append(s)
            bad.sort(key=batch.index)
    for s in list(batch):
        # 重新请求的结果只是重复前一句的译文、且前一句原文没说完：意思已译进上一句，算“已并入上一句”，不算失败（PLAN-004-v1-ISS-033 Q2 选 1；PLAN-015-v1-C3 Q4）
        if previous and s.sid in good and s.sid in previous and T.repeats_previous(good[s.sid], previous[s.sid][1], previous[s.sid][0]):
            del good[s.sid]
            res.merged[s.sid] = previous[s.sid][2]
    lines = T.parse_lines(content)
    for s in batch:
        if s.sid in good and len(s.cues) > 1:
            ok = T.check_lines(s, good[s.sid], lines.get(s.sid))
            if ok is None:
                res.line_fallbacks += 1  # 行数不对或内容不符：保存时退回规则拆行，不额外重试
            else:
                res.lines[s.sid] = ok
    return good, bad


def _previous(plan: Plan, bad: list[T.Sentence], good: dict[str, str]) -> dict[str, tuple[str, str, str]]:
    out: dict[str, tuple[str, str, str]] = {}
    for s in bad:
        i = plan.batch.index(s)
        if i == 0:
            if plan.before and plan.before[1]:
                out[s.sid] = plan.before
        elif plan.batch[i - 1].sid in good:
            p = plan.batch[i - 1]
            out[s.sid] = (p.text, good[p.sid], p.cues[0].cue_id)
    return out


def _call_steps(plan: Plan, res: Result) -> Steps[Result]:
    try:
        good, bad = yield from _ask(plan, plan.batch, res)
        res.good.update(good)
        if bad:  # 不合格的只重新请求一次，每批最多 RETRY_BATCH 句（ISS-132）；附上前一句及其译文，避免与前一句重复（ISS-033）
            failed: list[T.Sentence] = []
            for k in range(0, len(bad), T.RETRY_BATCH):
                chunk = bad[k : k + T.RETRY_BATCH]
                good2, bad2 = yield from _ask(plan, chunk, res, _previous(plan, chunk, res.good))
                res.good.update(good2)
                failed += bad2
            res.failed = failed
    except CallError as e:
        res.error, res.retry_after, res.safe_retry = e.code, e.retry_after, e.safe_retry
        done = set(res.good) | set(res.merged)  # 已判为并入上一句的不再记缺口（ISS-132 独立审查中-1）
        if e.code not in BLOCKING and e.code != "model.rate_limited":
            # 临时故障已重试仍失败、结果未知（不自动重做）或格式无法识别：这批未完成的句子记为缺口
            res.failed = [s for s in plan.batch if s.sid not in done]
            # 拒答（model.refused）也走这里：不重试（再请求也会再拒），这批记为没翻译成功；被拒句数在保存时按最终的 failed 计（PLAN-006-v2-M4.4-v2）
    res.numbers_flagged = sum(1 for s in plan.batch if s.sid in res.good and T.numbers_differ(s.text, res.good[s.sid]))
    return res


def call(plan: Plan | PunctPlan, http: httpx.Client) -> Result | PunctResult:
    if isinstance(plan, PunctPlan):
        return call_punct(plan, http)
    res = Result()
    return drive(_call_steps(plan, res), _ask_with(http, plan, res.attempts))


async def acall(plan: Plan | PunctPlan, http: httpx.AsyncClient) -> Result | PunctResult:
    if isinstance(plan, PunctPlan):
        res = PunctResult()
        return await adrive(_punct_steps(plan, res), _aask_with(http, plan, res.attempts))
    res = Result()
    return await adrive(_call_steps(plan, res), _aask_with(http, plan, res.attempts))


# ---------------- 保存 ----------------


def used_models(meta: dict, purpose: str, model: str) -> list[str]:
    """F09.3 Q4；最早的一个仍在 <purpose>_model"""
    seen = list(meta.get(f"{purpose}_models") or ([meta[f"{purpose}_model"]] if meta.get(f"{purpose}_model") else []))
    return seen if model in seen else [*seen, model]


def record_prompt(meta: dict, version: int) -> None:
    """PLAN-015-v1-C3 Q6。prompt_version 原样不动；以前只记了 prompt_version 的，从它开始列"""
    seen = list(meta.get("prompt_versions") or ([meta["prompt_version"]] if meta.get("prompt_version") is not None else []))
    meta["prompt_versions"] = seen if version in seen else [*seen, version]


def _live_profile(db: Session, profile_id: str | None) -> str | None:
    """记用量时配置可能已在调用期间被删除（ISS-043）：用量照记，不再关联已删除的配置（否则整次写入失败、已付费的结果丢失）"""
    return profile_id if profile_id and db.get(ModelProfile, profile_id) is not None else None


def _live_job(db: Session, job_id: str | None) -> str | None:
    """记用量时任务可能已在调用期间随字幕一起删除（F10.5）：用量照记在你的账户上，不再关联已删除的任务。
    锁住任务行（只防删除），记完之前不会被删"""
    return db.scalar(select(Job.id).where(Job.id == job_id).with_for_update(key_share=True)) if job_id else None


def record_usage(db: Session, plan: Plan | PunctPlan, res: Result | PunctResult) -> None:
    """不记字幕正文与密钥。补标点（ISS-086）用同一个翻译模型、同样价格，记为翻译"""
    job_id = _live_job(db, plan.job_id)
    for a in res.attempts:
        db.add(UsageRecord(owner_id=plan.owner_id, job_id=job_id, profile_id=_live_profile(db, plan.profile_id), protocol=plan.protocol, model=plan.model, endpoint_host=endpoint_host(plan.endpoint), operation="translate", tokens_in=a.tokens_in, tokens_out=a.tokens_out, outcome=a.outcome, error_code=a.error, request_id=a.request_id))


def epoch_of(cue_id: str) -> int:
    if cue_id.startswith("a") and "." in cue_id:
        head = cue_id[1:].split(".", 1)[0]
        if head.isdigit():
            return int(head)
    return 0


def add_failed(db: Session, job: Job, meta: dict, sentences: list[T.Sentence]) -> None:
    """调用方写回 meta。cue.failed：插件开头等字幕时把这些句子算“已准备好”，不必等满上限（ISS-179，PLAN-023-v3）；录音路径不发"""
    for s in sentences:
        db.add(ProcessedInterval(job_id=job.id, stage="translated", start_ms=s.start_ms, end_ms=s.end_ms, result_type="gap"))
    meta["failed_cues"] = int(meta.get("failed_cues", 0)) + sum(len(s.cues) for s in sentences)
    if sentences and (job.config_snapshot or {}).get("source_path") != "audio":
        emit(db, job, "cue.failed", {"version_id": job.version_id, "ranges": [[s.start_ms, s.end_ms] for s in sentences]})


def apply(db: Session, job: Job, plan: Plan | PunctPlan, res: Result | PunctResult, *, draining: bool = False) -> None:
    if isinstance(plan, PunctPlan):
        apply_punct(db, job, plan, res)  # type: ignore[arg-type]
        return
    _clear_in_flight(job)
    if job.status != "running" and not draining:
        return  # 已停止：在途调用只记用量（录音路径停止后处理完已收到的声音时 draining=True）
    version = db.get(SubtitleVersion, job.version_id, with_for_update=True)
    meta = dict(version.generation_metadata or {})
    if _fake():
        meta["simulated"] = True  # 模拟模型写入的译文：真实模式下不作为已保存字幕复用（ISS-031 ⑤）
    for s in plan.batch:
        text = res.good.get(s.sid)
        if text is None:
            continue
        for cue, part in zip(s.cues, res.lines.get(s.sid) or T.split_translation(text, s.cues), strict=True):
            upsert_cue(db, job, {"cue_id": cue.cue_id, "revision": 1, "epoch": epoch_of(cue.cue_id) - epoch_base(job), "start_ms": cue.start_ms, "end_ms": cue.end_ms, "source_text": cue.text, "target_text": part, "finalized": True, "sentence_id": s.cues[0].cue_id})
    for s in plan.batch:
        target_sid = res.merged.get(s.sid)
        if target_sid is None:
            continue
        # 并入上一句：这几行保存为空译文、句子编号记为上一句的，浮窗把它们和上一句当成同一句显示；不记缺口
        for cue in s.cues:
            upsert_cue(db, job, {"cue_id": cue.cue_id, "revision": 1, "epoch": epoch_of(cue.cue_id) - epoch_base(job), "start_ms": cue.start_ms, "end_ms": cue.end_ms, "source_text": cue.text, "target_text": "", "finalized": True, "sentence_id": target_sid})
    meta["merged_sentences"] = int(meta.get("merged_sentences", 0)) + len(res.merged)
    add_failed(db, job, meta, res.failed)
    if res.error == "model.refused" and res.failed:  # 按保存时的 failed 计：调用期间被替换掉的句子已从中去掉（独立审查低 1）
        meta["refused_cues"] = int(meta.get("refused_cues", 0)) + sum(len(s.cues) for s in res.failed)
    meta["numbers_flagged"] = int(meta.get("numbers_flagged", 0)) + res.numbers_flagged
    meta["line_split_fallbacks"] = int(meta.get("line_split_fallbacks", 0)) + res.line_fallbacks
    if res.misaligned:
        meta["misaligned"] = int(meta.get("misaligned", 0)) + res.misaligned
    if res.echo_missing:
        meta["echo_missing"] = int(meta.get("echo_missing", 0)) + res.echo_missing
    if res.copied_untranslated:
        meta["copied_untranslated"] = int(meta.get("copied_untranslated", 0)) + res.copied_untranslated
    meta.setdefault("translation_model", plan.model)
    meta["translation_models"] = used_models(meta, "translation", plan.model)  # 前后用过的全部模型（F09.3 Q4）
    record_prompt(meta, T.PROMPT_VERSION_GLOSSARY if plan.want_terms else T.PROMPT_VERSION)  # 先记：以前只记了 prompt_version 的从它开始列
    meta.setdefault("prompt_version", T.PROMPT_VERSION)
    if res.error == "model.rate_limited":
        n = int(meta.get("rate_limited", 0)) + 1
        meta["rate_limited"] = n
        wait = res.retry_after or min(120, 5 * 2 ** min(n, 5))
        version.generation_metadata = meta
        flag_modified(version, "generation_metadata")
        if n > MAX_RATE_LIMITED and not draining:
            transition(db, job, "blocked_configuration", error_code="model.rate_limited", details={"purpose": "translation"})
            return
        if not draining:
            emit(db, job, "job.warning", {"code": "model.rate_limited", "retry_after_s": wait})
        # 停止后收尾（录音路径）也按要求等待，不连续重试（2026-10-11 独立审查 B1）；收尾超过上限由调用方结束
        job.run_after = db_now(db) + timedelta(seconds=wait)
        _provider_wait(job, job.run_after)
        return
    _provider_wait(job, None)
    if res.good:
        meta["rate_limited"] = 0
    version.generation_metadata = meta
    flag_modified(version, "generation_metadata")
    db.flush()
    emit(db, job, "progress.updated", job_progress(db, job) or {})
    if res.error in BLOCKING:
        if not draining:
            transition(db, job, "blocked_configuration", error_code=res.error, details={"purpose": "translation"})
        return
    job.run_after = db_now(db)
