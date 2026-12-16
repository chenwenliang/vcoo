"""说明书：docs/reference/modules.md 1.1（改这里时同步更新）。领取任务并安排；模型调用由执行器（executor.py）或执行槽完成。

每一步都先检查当前状态，重复执行没有副作用：中断后别的处理程序接手照样对（F06.5，DEC-006）。

运行：python -m vco.worker.main
"""

from __future__ import annotations

import logging
import os
import secrets
import signal
import socket
import threading
import time
from collections.abc import Callable
from datetime import timedelta

import httpx
from sqlalchemy import delete, func, select, text
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from vco.adapters import http_call
from vco.app import admin, dashboard, releases, stats
from vco.app import ops as ops_app
from vco.app.common import audit, db_now, utcnow
from vco.app.jobs import transition
from vco.config import get_settings
from vco.db import session_scope
from vco.domain import ops
from vco.domain import sources as S
from vco.domain.jobs import TERMINAL, can_transition
from vco.models import AuditLog, AuthSession, Captcha, DevOutbox, ExtensionAuthCode, Job, JobEvent, LoginFailure, OAuthState, PasswordReset, RateLimit, ServiceMode, WorkerHeartbeat
from vco.worker import audio, engine, human
from vco.worker.executor import IDLE_S, Executor, ExecutorGone
from vco.worker.ready import profile_ready

log = logging.getLogger("vco.worker")
LEASE_S = 30
CLAIMABLE = ("created", "probing")

Pipeline = Callable[[Session, Job], None]
Submit = Callable[[str, "human.Plan | human.PunctPlan"], None]


def claim(db: Session, worker_id: str, statuses: tuple[str, ...] = CLAIMABLE) -> str | None:
    row = _claim_row(db, worker_id, statuses)
    return row[0] if row else None


def _claim_row(db: Session, worker_id: str, statuses: tuple[str, ...] = CLAIMABLE):
    """同 claim，多返回后两项给运行状态用（S4 修订 2、11）"""
    return db.execute(
        text(
            "update jobs set lease_owner = :w, lease_expires_at = now() + make_interval(secs => :lease), attempts = attempts + 1 "
            "where id = (select id from jobs where (status = any(:st) or (status in ('awaiting_capture', 'running') "
            "and config_snapshot->>'source_path' in ('human_caption', 'platform_auto', 'audio')) "
            "or (status = 'cancelled' and config_snapshot->>'source_path' = 'audio' and (capture->>'drain')::boolean)) and run_after <= now() "
            "and (lease_expires_at is null or lease_expires_at < now() or " + engine.dead_owner("jobs.lease_owner") + ") "
            "and (error_retry_at is null or error_retry_at <= now()) "
            "order by run_after for update skip locked limit 1) returning id, extract(epoch from clock_timestamp() - run_after), run_after"
        ),
        {"w": worker_id, "lease": LEASE_S, "st": list(statuses), "dead_s": get_settings().worker_dead_s},
    ).first()


# 有字幕视频的排队等待（S4 修订 2、11）：可以开始 = 上一批调用结束（与压测工具一样，保存那段也算排队；被限流的按 run_after）；
# 本进程不知道上一批何时结束的（第一批、别的处理程序做的）按 run_after
_BATCH_READY: dict[str, float] = {}
# 领取时 run_after 对得上才用：两个处理程序交替做同一任务时，本进程记的可能是更早一批的（改后压测发现）
_CALL_END: dict[str, tuple[float, object]] = {}
_CALL_END_KEEP_S = 3600


def _batch_done(job_id: str, result) -> None:
    """只用于运行状态：出错只记日志，不影响这一批的保存（第二次独立审查 M-a）"""
    try:
        if not engine.sampled_key(job_id):
            return
        now = time.monotonic()
        if getattr(result, "error", None) == "model.rate_limited":
            _CALL_END.pop(job_id, None)
            return
        _CALL_END[job_id] = (now, None)
        if len(_CALL_END) > 1000:
            for k, v in list(_CALL_END.items()):  # 先复制再遍历：别的线程（领取、保存）也在改
                if now - v[0] > _CALL_END_KEEP_S:
                    _CALL_END.pop(k, None)
    except Exception:
        log.warning("ops: batch end not recorded", exc_info=True)


def _caption_wait(job_id: str) -> None:
    try:
        t = _BATCH_READY.pop(job_id, None)
        if t is not None:
            ops.REC.observe(ops.QUEUE, "caption", time.monotonic() - t)
    except Exception:
        log.warning("ops: caption wait not recorded", exc_info=True)


def _locked_job(db: Session, job_id: str, worker_id: str) -> Job | None:
    """防止租约过期、被别人接手后还继续写入。"""
    job = db.get(Job, job_id, with_for_update=True, populate_existing=True)
    if job is None or job.lease_owner != worker_id:
        return None
    return job


def _human(job: Job) -> bool:
    return S.is_caption_path((job.config_snapshot or {}).get("source_path"))


def probe_step(db: Session, job: Job) -> None:
    if job.status == "created":
        transition(db, job, "probing")
    snap = job.config_snapshot or {}
    reason = profile_ready(db, job.owner_id, snap.get("translation_profile_id"), "translation")
    purpose = "translation"
    if reason is None and _human(job):
        human.after_probe(db, job)
        return
    if reason is None:
        reason = profile_ready(db, job.owner_id, snap.get("asr_profile_id"), "asr")
        purpose = "asr"
    if reason is not None:
        transition(db, job, "blocked_configuration", error_code=reason, details={"purpose": purpose})
        return
    transition(db, job, "awaiting_capture")


def process_one(worker_id: str, pipeline: Pipeline | None = None, http_factory: Callable[[], httpx.Client] | None = None, submit: Submit | None = None) -> bool:
    """意外出错（不是模型服务的错误）时当场按 _job_error 处理（C1 Q3，R-P2-10）"""
    with session_scope() as db:
        row = _claim_row(db, worker_id)
    if row is None:
        return False
    job_id = row[0]
    ready = time.monotonic() - max(0.0, float(row[1] or 0))
    got = _CALL_END.pop(job_id, None)
    if not engine.sampled_key(job_id):  # S4 修订 13
        got = None
    # 只认“保存时把任务设为可以继续”正是这一次 run_after 的那一批（S4 改后压测发现）
    if engine.sampled_key(job_id):
        _BATCH_READY[job_id] = got[0] if got is not None and got[1] is not None and got[1] == row[2] else ready
    called: list = []
    try:
        _step(worker_id, job_id, pipeline, http_factory, called, submit)
    except ExecutorGone:
        _BATCH_READY.pop(job_id, None)
        log.error("job %s: executor gone, batch handed back", job_id)
        _hand_back(worker_id, job_id)
    except Exception:
        _BATCH_READY.pop(job_id, None)
        log.exception("job %s step failed", job_id)
        with session_scope() as db:
            _job_error(db, worker_id, job_id, called)
    return True


def _hand_back(worker_id: str, job_id: str) -> None:
    with session_scope() as db:
        job = _locked_job(db, job_id, worker_id)
        if job is None:
            return
        human.unplan(db, job)
        job.lease_owner, job.lease_expires_at = None, None


def _ok(job: Job) -> None:
    if job.error_streak:
        job.error_streak = 0


def _job_error(db: Session, worker_id: str, job_id: str, called: list) -> None:
    """保存时出错的要补记这次调用的用量：保存与记用量一起回滚了"""
    s = get_settings()
    job = _locked_job(db, job_id, worker_id)
    if called:
        human.record_usage(db, *called[0])
    if job is None:
        return
    job.error_streak += 1
    job.lease_owner, job.lease_expires_at = None, None
    if job.error_streak >= s.worker_job_error_limit:
        stop_on_errors(db, job)
    else:
        # 上传声音、工作项出结果等会把 run_after 改回“现在”：另记最早再试时间，领取时遵守（审查中 1）
        job.error_retry_at = job.run_after = db_now(db) + timedelta(seconds=s.worker_error_wait_s)


def stop_on_errors(db: Session, job: Job) -> None:
    if audio.is_audio(job):
        cap = dict(job.capture or {})
        cap.setdefault("ended", True)
        cap.setdefault("reason", "internal_error")
        cap["drain"] = False
        job.capture = cap
        engine._drop_queued(db, job)
        audio._drop_audio(db, job)
    if can_transition(job.status, "failed"):
        transition(db, job, "failed", error_code="job.internal_error")
    elif job.status not in TERMINAL:  # “需要处理”只能转为停止
        transition(db, job, "cancelled", error_code="job.internal_error")
    audit(db, job.owner_id, "job.internal_error", job.id)


def _step(worker_id: str, job_id: str, pipeline: Pipeline | None, http_factory: Callable[[], httpx.Client] | None, called: list, submit: Submit | None = None) -> None:
    plan = _plan_step(worker_id, job_id, pipeline)
    if plan is None:
        _BATCH_READY.pop(job_id, None)
        return
    if submit is not None:
        submit(job_id, plan)  # 调用、保存、意外出错的处理都在 run_batch
        return
    # 调用期间不持有数据库锁；整次调用不超过租约减去留给保存的余量（C1 Q2）
    _caption_wait(job_id)
    with (http_factory or human.http_factory)() as http, human.call_deadline(human.CALL_LEASE_S):
        result = human.call(plan, http)
        called.append((plan, result))  # 关闭连接时出错也补记用量（审查低 6）
    _batch_done(job_id, result)
    _save_step(worker_id, job_id, plan, result)


async def run_batch(worker_id: str, job_id: str, plan, ahttp_factory, db) -> None:
    """任务租约仍属主循环的处理程序编号（worker_id），保存时照样核对（ISS-181 S1）"""
    called: list = []
    _caption_wait(job_id)
    try:
        async with (ahttp_factory or human.ahttp_factory)() as http:
            with human.call_deadline(human.CALL_LEASE_S):
                result = await human.acall(plan, http)
                called.append((plan, result))
        _batch_done(job_id, result)
        await db(_save_step, worker_id, job_id, plan, result)
    except Exception:
        log.exception("job %s step failed", job_id)
        await db(_job_failed, worker_id, job_id, called)


def _job_failed(worker_id: str, job_id: str, called: list) -> None:
    with session_scope() as db:
        _job_error(db, worker_id, job_id, called)


def batch_submitter(executor: Executor, worker_id: str) -> Submit:
    return lambda job_id, plan: executor.submit(lambda: run_batch(worker_id, job_id, plan, executor.ahttp_factory, executor.db))


def _plan_step(worker_id: str, job_id: str, pipeline: Pipeline | None):
    plan = None
    with session_scope() as db:
        job = _locked_job(db, job_id, worker_id)
        if job is None:
            return
        if job.status in CLAIMABLE:
            probe_step(db, job)
            # 测试用的模拟流水线（正式环境不加载，ISS-207）
            if pipeline is not None and job.status == "awaiting_capture" and not audio.is_audio(job):
                pipeline(db, job)
        elif _human(job) and job.status == "awaiting_capture":
            human.awaiting_step(db, job)
        elif _human(job) and job.status == "running":
            plan = human.plan_batch(db, job)
        elif audio.is_audio(job) and (job.status in ("awaiting_capture", "running") or job.status == "cancelled"):
            engine.plan_job(db, job)  # 只安排，调用服务由执行器 / 执行槽完成
        if plan is None:
            _ok(job)
            if job.lease_owner == worker_id:
                job.lease_owner, job.lease_expires_at = None, None
    return plan


def _save_step(worker_id: str, job_id: str, plan, result) -> None:
    with session_scope() as db:
        job = _locked_job(db, job_id, worker_id)
        if job is None:
            human.record_usage(db, plan, result)  # 已被别人接手：不写字幕，只记已发生的调用
            return
        human.record_usage(db, plan, result)
        # 调用期间转为“需要处理”（如删除了正在用的密钥）：已付费的译文照常保存，不改任务状态（与录音路径一致，C1 Q6）
        human.apply(db, job, plan, result, draining=job.status == "blocked_configuration")
        got = _CALL_END.get(job_id)
        if got is not None and got[1] is None:
            _CALL_END[job_id] = (got[0], job.run_after)  # S4 修订 11
        _ok(job)
        job.lease_owner, job.lease_expires_at = None, None


def expire_blocked(db: Session) -> int:
    """F09.2 Q1。计时从最近一次进入“需要处理”算起（transition 写 updated_at），恢复后计时作废。"""
    cutoff = db_now(db) - timedelta(hours=get_settings().blocked_expire_h)
    ids = db.scalars(select(Job.id).where(Job.status == "blocked_configuration", Job.updated_at < cutoff).with_for_update(skip_locked=True)).all()
    for jid in ids:
        job = db.get(Job, jid, populate_existing=True)
        if audio.is_audio(job):
            cap = dict(job.capture or {})
            cap.setdefault("ended", True)
            cap.setdefault("reason", "blocked_expired")
            job.capture = cap
            engine._drop_queued(db, job)
            audio._drop_audio(db, job)
        transition(db, job, "cancelled", error_code="job.blocked_expired")
        audit(db, job.owner_id, "job.blocked_expired", job.id)
    return len(ids)


_MAINT_LOCK = 0x5643_F1B1  # 与价格表、发信设置等各把锁不同


def _maint_turn(db: Session) -> bool:
    """事务级锁：与 PgBouncer 事务模式兼容（ISS-181 S2 D3）"""
    return bool(db.scalar(text("select pg_try_advisory_xact_lock(:k)"), {"k": _MAINT_LOCK}))


def maintenance() -> bool:
    s = get_settings()
    with session_scope() as db:
        if not _maint_turn(db):
            return False
        now = db_now(db)  # C6
        expire_blocked(db)  # 先停止超时的任务，下面一并清理它们的临时声音

        db.execute(delete(JobEvent).where(JobEvent.created_at < now - timedelta(hours=s.event_retention_hours)))
        db.execute(delete(Captcha).where(Captcha.expires_at < now - timedelta(hours=1)))
        db.execute(delete(LoginFailure).where(LoginFailure.updated_at < now - timedelta(days=1), (LoginFailure.locked_until.is_(None)) | (LoginFailure.locked_until < now)))
        db.execute(delete(PasswordReset).where(PasswordReset.expires_at < now - timedelta(days=1)))
        db.execute(delete(OAuthState).where(OAuthState.expires_at < now - timedelta(hours=1)))
        db.execute(delete(ExtensionAuthCode).where(ExtensionAuthCode.expires_at < now - timedelta(hours=1)))
        db.execute(delete(RateLimit).where(RateLimit.window_start < now - timedelta(days=1)))
        db.execute(delete(DevOutbox).where(DevOutbox.created_at < now - timedelta(days=1)))
        db.execute(delete(AuditLog).where(AuditLog.created_at < now - timedelta(days=30)))
        # 插件的换新凭据随之删除（外键 ON DELETE CASCADE，M4.8 F6）
        old_login = now - timedelta(days=30)
        db.execute(delete(AuthSession).where((AuthSession.expires_at < old_login) | (AuthSession.revoked_at < old_login)))
        audio.purge_finished(db)
        db.execute(delete(WorkerHeartbeat).where(WorkerHeartbeat.seen_at < now - timedelta(days=1)))
        admin.purge(db, s)
        stats.purge(db, s)
        dashboard.purge(db, s)
        ops_app.purge(db, s)
    with session_scope() as db:
        if _maint_turn(db):  # 这一段单独一个事务，同样只一个做（purge 里提交后只剩删文件，重复删不出错）
            releases.purge(db, s)  # 先提交再删文件
    return True


def record_mode() -> bool:
    """健康检查据此标明“模拟模式”（ISS-029）。"""
    simulated = human._fake()
    with session_scope() as db:
        stmt = insert(ServiceMode).values(component="worker", simulated=simulated, updated_at=utcnow())
        db.execute(stmt.on_conflict_do_update(index_elements=["component"], set_={"simulated": simulated, "updated_at": utcnow()}))
    return simulated


def beat(worker_id: str) -> None:
    """时间用数据库的 now()：多台服务器之间不受各自时钟影响（F09.2）。"""
    with session_scope() as db:
        stmt = insert(WorkerHeartbeat).values(worker_id=worker_id, host=socket.gethostname()[:255], seen_at=func.now())
        db.execute(stmt.on_conflict_do_update(index_elements=["worker_id"], set_={"seen_at": func.now()}))


def leave(worker_id: str) -> None:
    with session_scope() as db:
        db.execute(delete(WorkerHeartbeat).where(WorkerHeartbeat.worker_id == worker_id))


def _heartbeat(worker_id: str, halt: threading.Event) -> None:
    every = get_settings().worker_heartbeat_s
    while not halt.wait(every):
        try:
            beat(worker_id)
        except Exception:
            # 数据库暂时不可用：之后恢复报到；期间若被判为中断而收回工作，写入前“确认是自己的工作”的规则保证不会写重
            log.warning("heartbeat failed", exc_info=True)


def _dashboard_builder(halt: threading.Event) -> None:
    """F18.8 第十二节。启动时看一次：升级后算法变了立刻重算。要停止时放弃本次计算，不留半截结果。"""
    every = get_settings().dashboard_build_check_s
    while True:
        try:
            with session_scope() as db:
                if dashboard.build(db, get_settings(), halt.is_set):
                    log.info("dashboard built")
        except dashboard.BuildStopped:
            return
        except Exception:
            log.exception("dashboard build failed")  # 下次再试；页面照常显示上一次算好的结果
        if halt.wait(every):
            return


def _ops_loop(worker_id: str, executor: Executor | None, halt: threading.Event, flusher: "ops_app.Flusher") -> None:
    """单独一个线程，出错只记日志，不影响字幕任务（S4 D1、D3）"""
    s = get_settings()
    judged: int | None = None
    while not halt.wait(s.ops_sample_s):
        try:
            if executor is not None:
                ops.REC.gauge(ops.INFLIGHT, "", executor.in_use(), cap=executor.max_inflight)
            if flusher.due():
                flusher.flush()
            m = ops.minute_of(time.time())
            if judged != m and time.time() - m >= s.ops_judge_delay_s:
                judged = m
                ops_app.judge_and_mail(s)
        except Exception:
            log.warning("ops step failed", exc_info=True)


def run(pipeline: Pipeline | None = None, idle_sleep: float = 1.0) -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(levelname)s %(message)s")
    http_call.check_guard()  # PLAN-015-v1-B2
    # 加随机串：进程号可能被重用，同一编号不会被误认成已中断的旧处理程序
    worker_id = f"{socket.gethostname()[:60]}:{os.getpid()}:{secrets.token_hex(3)}"
    stop = False

    def _stop(*_):
        nonlocal stop
        stop = True  # 处理完当前任务后退出，不留半截写入

    signal.signal(signal.SIGTERM, _stop)
    signal.signal(signal.SIGINT, _stop)
    last_maint = 0.0
    simulated = record_mode()
    settings = get_settings()
    beat(worker_id)
    beating = threading.Event()
    hb = threading.Thread(target=_heartbeat, args=(worker_id, beating), name="heartbeat", daemon=True)
    hb.start()
    halt = threading.Event()
    woke = threading.Event()  # 执行器做完一件就叫醒主循环，马上安排下一批
    executor, slots = _start_runners(worker_id, settings, halt, on_done=woke.set)
    submit = batch_submitter(executor, worker_id) if executor is not None else None
    builder = threading.Thread(target=_dashboard_builder, args=(halt,), name="dashboard", daemon=True)
    builder.start()
    flusher = ops_app.Flusher(worker_id, "worker")
    recorder = threading.Thread(target=_ops_loop, args=(worker_id, executor, halt, flusher), name="ops", daemon=True)
    recorder.start()
    mode = f"executor max_inflight={settings.worker_max_inflight} db_threads={executor.db_threads}" if executor is not None else f"slots={len(slots)}"
    log.info("worker %s started%s, %s", worker_id, " (模拟模型服务)" if simulated else "", mode)
    crashed = False
    while not stop:
        if executor is not None and not executor.alive():
            # 执行器意外退出：处理程序报错退出（不留“半个处理程序”）；不删心跳，别的处理程序 30 秒后按崩溃规则收回它手上的工作
            log.error("worker %s: executor died (%r), stopping", worker_id, executor.error)
            crashed = True
            break
        try:
            busy = process_one(worker_id, pipeline, submit=submit)
            if busy and executor is not None:
                executor.poke()
            if time.monotonic() - last_maint > 600:
                maintenance()
                last_maint = time.monotonic()
        except Exception:
            log.exception("worker step failed")  # 记录后继续；任务租约到期会被重新领取
            busy = False
        if not busy:
            woke.wait(min(idle_sleep, IDLE_S))
            woke.clear()
    halt.set()
    if executor is not None:
        executor.stop()
    for t in slots:
        t.join()  # 各执行槽做完手上的调用再退出，不留半截写入
    builder.join()  # 看板计算在两页之间看到要停止就放弃本次
    recorder.join()
    flusher.flush(bye=not crashed)  # 意外退出的不标正常退出，按“没写进记录”提示（S4）
    beating.set()
    hb.join()
    if crashed:
        raise SystemExit(1)
    try:
        leave(worker_id)  # 新的处理程序直接接着做（不用等 30 秒判定）
    except Exception:
        log.warning("heartbeat removal failed", exc_info=True)  # 留下的心跳 30 秒后按中断处理，手上已没有工作，不影响
    log.info("worker %s stopped", worker_id)


def _start_runners(worker_id: str, settings, halt: threading.Event, on_done: Callable[[], None] | None = None) -> tuple[Executor | None, list[threading.Thread]]:
    if settings.worker_executor == "async":
        executor = Executor(worker_id, max_inflight=settings.worker_max_inflight, db_threads=settings.worker_db_threads, on_done=on_done)
        executor.start()
        return executor, []
    slots: list[threading.Thread] = []
    for i in range(max(1, settings.worker_slots)):
        t = threading.Thread(target=_slot, args=(f"{worker_id}:s{i}", halt), name=f"slot-{i}", daemon=True)
        t.start()
        slots.append(t)
    return None, slots


def _slot(slot_id: str, halt: threading.Event) -> None:
    while not halt.is_set():
        try:
            busy = engine.process_item(slot_id)
        except Exception:
            log.exception("slot %s step failed", slot_id)  # 记录后继续；工作项租约到期会被收回
            busy = False
        if not busy:
            halt.wait(IDLE_S)


if __name__ == "__main__":
    pipeline = None
    if get_settings().env != "production" and os.environ.get("VCO_TEST_PIPELINE") == "1":
        from vco.worker.testing_pipeline import run_fake_pipeline

        pipeline = run_fake_pipeline
    run(pipeline)
