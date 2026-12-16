"""ISS-157（PLAN-017-v1）：录音路径的翻译项被收回（处理程序崩溃 / 租约到期）时，已发出调用的不再重发，记为没翻译成功。

模型调用用 httpx.MockTransport 模拟（不访问外部服务）。
"""

from __future__ import annotations

import itertools
import json
from datetime import timedelta

import httpx
import pytest
from sqlalchemy import func, select, update

from tests import s3_plugin as P
from tests.test_audio_path import Capture, Fake, _status, _wake, drive
from tests.test_audio_path import _start as _start_audio
from tests.test_engine import plan_once, talk
from tests.test_f09_2 import _heartbeat
from tests.test_f09_3 import _audio_body, _post_job
from vco.app.common import utcnow
from vco.app.jobs import upsert_cue
from vco.config import get_settings
from vco.db import session_scope
from vco.models import AsrSegment, Job, ProcessedInterval, SourceCue, SubtitleVersion, TranslatedCue, UsageRecord, WorkItem
from vco.worker import audio as A
from vco.worker import engine as E
from vco.worker import human
from vco.worker import main as worker


@pytest.fixture(autouse=True)
def _parallel(monkeypatch):
    monkeypatch.setattr(A, "SETTLE_S", 0.0)
    monkeypatch.setattr("vco.adapters.http_call.time.sleep", lambda s: None)
    P.LIVE.clear()
    yield
    P.LIVE.clear()


def _numbered():
    """每段识别出一句不同的话，好分辨哪一句被翻译过"""
    n = itertools.count(1)
    return lambda d: [{"start": 0.0, "end": min(d, 1.5), "text": f"Line {next(n)} here."}]


class TrFake(Fake):
    """翻译按 tr_plan 依次注入：httpx.Response、"connect"（确定没发出去）、可调用对象（调用时执行，再正常回答）"""

    def __init__(self, asr=None, tr_plan=None):
        super().__init__(asr=asr or _numbered())
        self.tr_plan = list(tr_plan or [])

    def handler(self, req):
        if req.url.path.endswith("/chat/completions") and self.tr_plan:
            action = self.tr_plan.pop(0)
            if isinstance(action, httpx.Response):
                self.tr_calls.append(json.loads(json.loads(req.content)["messages"][-1]["content"])["items"])
                return action
            if action == "connect":
                raise httpx.ConnectError("refused", request=req)
            action()
        return super().handler(req)


def _queued_translate(client, fake: Fake) -> tuple[str, Capture, int]:
    """开始录音任务，识别一段，排好一批翻译；返回（任务编号, 模拟插件, 翻译项编号）"""
    job_id = _start_audio(client, duration_ms=12_000)
    cap = Capture(client, job_id)
    cap.send(talk(3))
    plan_once()
    E.process_item("w1:s0", http_factory=fake.factory())  # 识别
    plan_once()  # 排翻译
    queued = _translate_items("queued")
    assert len(queued) == 1
    return job_id, cap, queued[0]


def _translate_items(status=None) -> list[int]:
    with session_scope() as db:
        q = select(WorkItem.id).where(WorkItem.kind == "translate")
        if status:
            q = q.where(WorkItem.status == status)
        return list(db.scalars(q.order_by(WorkItem.id)).all())


def _lease(iid: int, owner: str) -> None:
    """模拟某个执行槽领取了这一项"""
    with session_scope() as db:
        it = db.get(WorkItem, iid, with_for_update=True)
        it.status, it.lease_owner, it.lease_expires_at = "leased", owner, utcnow() + timedelta(seconds=human.CALL_LEASE_S)


def _prepare(iid: int) -> human.Plan:
    """准备好调用（之后就会发出去），然后“崩溃”"""
    with session_scope() as db:
        it = db.get(WorkItem, iid, with_for_update=True)
        job = db.get(Job, it.job_id)
        plan = E._prepare_translate(db, job, it, db.get(SubtitleVersion, job.version_id))
        assert plan is not None
        return plan


def _expire(iid: int) -> None:
    with session_scope() as db:
        db.execute(update(WorkItem).where(WorkItem.id == iid).values(lease_expires_at=utcnow() - timedelta(seconds=1)))


def _gaps(job_id: str) -> set[tuple[int, int]]:
    with session_scope() as db:
        return set(db.execute(select(ProcessedInterval.start_ms, ProcessedInterval.end_ms).where(ProcessedInterval.job_id == job_id, ProcessedInterval.stage == "translated", ProcessedInterval.result_type == "gap")).all())


def _failed_cues(job_id: str) -> int:
    with session_scope() as db:
        job = db.get(Job, job_id)
        return int((db.get(SubtitleVersion, job.version_id).generation_metadata or {}).get("failed_cues", 0))


def _clean(job_id: str) -> bool:
    """没有缺口（识别、断网丢声音、翻译失败都没有）：“部分完成”是否因为有句子没翻译成功，看这个"""
    with session_scope() as db:
        return A._clean(db, db.get(Job, job_id))


def _attempts(iid: int) -> int:
    with session_scope() as db:
        return db.get(WorkItem, iid).attempts


def _status_of(iid: int) -> str:
    with session_scope() as db:
        return db.get(WorkItem, iid).status


def _active_cues() -> set[str]:
    with session_scope() as db:
        return {c for it in db.scalars(select(WorkItem).where(WorkItem.kind == "translate", WorkItem.status.in_(E.ACTIVE))) for s in it.sentences for c in s}


def _texts_sent(fake: Fake) -> list[str]:
    return [i["text"] for call in fake.tr_calls for i in call]


def _assert_marked_failed(job_id: str, iid: int, plan: human.Plan) -> None:
    assert _status_of(iid) == "unknown"
    assert _gaps(job_id) == {(s.start_ms, s.end_ms) for s in plan.batch}
    assert _failed_cues(job_id) == sum(len(s.cues) for s in plan.batch)
    assert not ({c.cue_id for s in plan.batch for c in s.cues} & _active_cues())  # 没有重新排队


# ---------------- T1–T3 已发出调用后被收回 ----------------


def test_t1_crashed_after_call_marked_failed_not_requeued(client):
    job_id, _cap, iid = _queued_translate(client, TrFake())
    _lease(iid, "deadhost:21:aaaaaa:s1")
    plan = _prepare(iid)
    _heartbeat("deadhost:21:aaaaaa", 31)
    plan_once()
    _assert_marked_failed(job_id, iid, plan)


def test_t2_lease_expired_worker_alive_marked_failed(client):
    job_id, _cap, iid = _queued_translate(client, TrFake())
    _lease(iid, "livehost:22:bbbbbb:s1")
    plan = _prepare(iid)
    _heartbeat("livehost:22:bbbbbb", 1)  # 还在报到：只按租约到期收回
    plan_once()
    assert _status_of(iid) == "leased"  # 租约没到期不收回
    _expire(iid)
    plan_once()
    _assert_marked_failed(job_id, iid, plan)


def test_t3_crashed_batch_sent_once_rest_translated_job_partial(client):
    fake = TrFake()
    job_id, cap, iid = _queued_translate(client, fake)
    _lease(iid, "deadhost:23:cccccc:s1")
    plan = _prepare(iid)  # 这一次就算已发出（模拟崩溃前发出的那次）
    lost = [s.text for s in plan.batch]
    _heartbeat("deadhost:23:cccccc", 31)
    plan_once()
    cap.send(talk(3))
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "user"})
    drive(fake)
    assert not set(lost) & set(_texts_sent(fake))  # 崩溃那批没有再发
    assert _texts_sent(fake)  # 后来的句子照常翻译
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(TranslatedCue).where(TranslatedCue.target_text.like("译Line%"))) >= 1
        assert db.scalar(select(func.count()).select_from(WorkItem).where(WorkItem.status.in_(E.ACTIVE))) == 0
    assert _status(client, job_id)["status"] == "partial"
    assert not _clean(job_id) and _failed_cues(job_id) == sum(len(s.cues) for s in plan.batch)  # 是这批没翻译成功造成的


def test_t3_control_without_crash_is_clean(client):
    """对照（审查低 2）：同样流程不崩溃，没有缺口——T3 里的“不干净”只来自崩溃那批"""
    fake = TrFake()
    job_id, cap, _iid = _queued_translate(client, fake)
    cap.send(talk(3))
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "user"})
    drive(fake)
    assert _clean(job_id) and _failed_cues(job_id) == 0 and not _gaps(job_id)


# ---------------- T4–T5 还没发出调用就被收回：照常重新排队 ----------------


def test_t4_crashed_before_call_requeued_and_translated(client):
    fake = TrFake()
    job_id, cap, iid = _queued_translate(client, fake)
    _lease(iid, "early:24:dddddd:s1")
    _heartbeat("early:24:dddddd", 31)
    plan_once()
    assert _status_of(iid) == "queued" and _attempts(iid) == 0
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "ended"})
    drive(fake)
    assert _status_of(iid) == "done" and _texts_sent(fake)
    assert not _gaps(job_id)


class BlockedThen401(TrFake):
    """调用期间任务已转为“需要处理”（别的调用发现密钥失效），这次也回 401"""

    def __init__(self, job_id: str):
        super().__init__()
        self.job_id = job_id

    def handler(self, req):
        if req.url.path.endswith("/chat/completions"):
            with session_scope() as db:
                db.execute(update(Job).where(Job.id == self.job_id).values(status="blocked_configuration"))
            return httpx.Response(401)
        return super().handler(req)


@pytest.mark.parametrize("case", ["rate_limited", "connect", "auth_running", "auth_blocked"])
def test_t5_requeued_after_not_processed_then_crash_before_call_requeued(client, case):
    """被限流 / 确定没发出去再试 / 密钥失效（任务运行中、已在“需要处理”）放回队列：发出记号清零；再领到、还没发出就崩溃：照常重新排队"""
    job_id, _cap, iid = _queued_translate(client, TrFake())
    fake = {
        "rate_limited": lambda: TrFake(tr_plan=[httpx.Response(429, headers={"retry-after": "3"})]),
        "connect": lambda: TrFake(tr_plan=["connect"] * 3),  # 适配层内部试 3 次都连不上
        "auth_running": lambda: TrFake(tr_plan=[httpx.Response(401)]),
        "auth_blocked": lambda: BlockedThen401(job_id),
    }[case]()
    assert E.process_item("w1:s0", http_factory=fake.factory())
    with session_scope() as db:
        it = db.get(WorkItem, iid)
        assert it.status == "queued", (case, it.status)
        assert it.attempts == 0, case  # 确定没处理：发出记号清零
        if case.startswith("auth"):
            assert db.get(Job, job_id).status == "blocked_configuration"
            db.execute(update(Job).where(Job.id == job_id).values(status="running", error_code=None))  # 修好了
    _lease(iid, "early:25:eeeeee:s1")
    _heartbeat("early:25:eeeeee", 31)
    _wake()
    plan_once()
    assert _status_of(iid) == "queued", case  # 不误记为没翻译成功
    assert not _gaps(job_id)


# ---------------- T6 那批里有已定稿、被替换的句子 ----------------


def test_t6_only_unfinished_existing_sentences_marked(client):
    three = lambda d: [{"start": 0.0, "end": 0.5, "text": "One here."}, {"start": 0.6, "end": 1.0, "text": "Two here."}, {"start": 1.1, "end": 1.5, "text": "Three here."}]  # noqa: E731
    job_id, _cap, iid = _queued_translate(client, TrFake(asr=three))
    _lease(iid, "deadhost:26:ffffff:s1")
    plan = _prepare(iid)
    assert len(plan.batch) == 3
    done, gone, left = plan.batch
    with session_scope() as db:
        job = db.get(Job, job_id)
        c = done.cues[0]
        upsert_cue(db, job, {"cue_id": c.cue_id, "revision": 1, "epoch": 0, "start_ms": c.start_ms, "end_ms": c.end_ms, "source_text": c.text, "target_text": "已翻好", "finalized": True, "sentence_id": c.cue_id})  # 已定稿
        version = db.get(SubtitleVersion, job.version_id)
        for x in gone.cues:  # 被更完整的句子替换掉（ISS-046）
            db.delete(db.scalars(select(SourceCue).where(SourceCue.track_id == version.source_track_id, SourceCue.cue_id == x.cue_id)).one())
    _heartbeat("deadhost:26:ffffff", 31)
    plan_once()
    assert _status_of(iid) == "unknown"
    assert _gaps(job_id) == {(left.start_ms, left.end_ms)}
    assert _failed_cues(job_id) == len(left.cues)


def test_t6b_sentence_with_a_replaced_line_not_marked(client):
    """一句两行、只有一行被替换：与保存结果时 _drop_replaced 一样整句不记（审查低 1，用户选 B）；同批另一句照记"""
    lines = lambda d: [{"start": 0.0, "end": 0.5, "text": "First part of it,"}, {"start": 0.6, "end": 1.0, "text": "and the second part."}, {"start": 1.1, "end": 1.5, "text": "Another one here."}]  # noqa: E731
    job_id, _cap, iid = _queued_translate(client, TrFake(asr=lines))
    _lease(iid, "deadhost:27:ffffff:s1")
    plan = _prepare(iid)
    assert [len(s.cues) for s in plan.batch] == [2, 1]
    two, other = plan.batch
    with session_scope() as db:
        version = db.get(SubtitleVersion, db.get(Job, job_id).version_id)
        db.delete(db.scalars(select(SourceCue).where(SourceCue.track_id == version.source_track_id, SourceCue.cue_id == two.cues[0].cue_id)).one())
    _heartbeat("deadhost:27:ffffff", 31)
    plan_once()
    assert _status_of(iid) == "unknown"
    assert _gaps(job_id) == {(other.start_ms, other.end_ms)}
    assert _failed_cues(job_id) == 1


# ---------------- T7 晚到的结果 ----------------


def test_t7_late_result_records_usage_but_not_written(client):
    fake = TrFake()
    job_id, cap, iid = _queued_translate(client, fake)

    def stolen():
        # 调用进行中：租约到期，安排者把这一项收回
        _expire(iid)
        plan_once()

    slow = TrFake(tr_plan=[stolen])
    assert E.process_item("w1:s0", http_factory=slow.factory())
    assert len(slow.tr_calls) == 1
    with session_scope() as db:
        it = db.get(WorkItem, iid)
        assert it.status == "unknown"
        ids = [c for s in it.sentences for c in s]
        cues = {r.cue_id: r for r in db.scalars(select(SourceCue).where(SourceCue.cue_id.in_(ids)))}
        want = {(cues[s[0]].start_ms, cues[s[-1]].end_ms) for s in it.sentences}
        assert db.scalar(select(func.count()).select_from(UsageRecord).where(UsageRecord.job_id == job_id, UsageRecord.operation == "translate")) == 1  # 已发生的调用照记
        assert db.scalar(select(func.count()).select_from(TranslatedCue).where(TranslatedCue.cue_id.in_(ids))) == 0  # 译文不写入
    assert _gaps(job_id) == want and _failed_cues(job_id) == len(ids)  # 缺口保留


# ---------------- T8 停止后收尾中崩溃 ----------------


def test_t8_crash_while_draining_marked_failed_and_job_ends(client):
    fake = TrFake()
    job_id, _cap, iid = _queued_translate(client, fake)
    assert client.post(f"/api/v1/jobs/{job_id}/cancel").json()["status"] == "cancelled"
    _lease(iid, "deadhost:28:gggggg:s1")
    plan = _prepare(iid)
    _heartbeat("deadhost:28:gggggg", 31)
    plan_once()
    _assert_marked_failed(job_id, iid, plan)
    drive(fake)
    assert not {s.text for s in plan.batch} & set(_texts_sent(fake))
    with session_scope() as db:
        job = db.get(Job, job_id)
        assert job.status == "cancelled" and (job.capture or {}).get("drain") is False
        assert db.get(SubtitleVersion, job.version_id).status == "partial"
        assert db.scalar(select(func.count()).select_from(WorkItem).where(WorkItem.status.in_(E.ACTIVE))) == 0
    assert not _clean(job_id) and _failed_cues(job_id) == sum(len(s.cues) for s in plan.batch)


# ---------------- T9 接着生成能补上 ----------------


def test_t9_continue_job_translates_failed_sentences_once(client):
    fake = TrFake()
    first, _cap, iid = _queued_translate(client, fake)
    _lease(iid, "deadhost:29:hhhhhh:s1")
    plan = _prepare(iid)
    lost = {s.text for s in plan.batch}
    _heartbeat("deadhost:29:hhhhhh", 31)
    plan_once()
    client.post(f"/api/v1/jobs/{first}/capture-end", json={"reason": "user"})
    drive(fake)
    assert not lost & set(_texts_sent(fake))  # 第一次任务里没有再发
    assert _status(client, first)["status"] == "partial"
    assert not _clean(first) and _failed_cues(first) == sum(len(s.cues) for s in plan.batch)
    ver = _status(client, first)["version_id"]
    with session_scope() as db:
        vid = db.get(Job, first).video_id
        t = db.get(Job, first).config_snapshot
    job = _post_job(client, _audio_body(vid, (t["translation_profile_id"], t["asr_profile_id"]), continue_version_id=ver), "key-iss157-t9").json()["job"]["id"]
    worker.process_one("w1")
    Capture(client, job, media_ms=6_000).send(talk(3))
    client.post(f"/api/v1/jobs/{job}/capture-end", json={"reason": "user"})
    again = TrFake(asr=lambda d: [{"start": 0.0, "end": min(d, 1.5), "text": "Fresh words here."}])  # 新声音认出的话与之前不同，免得混淆
    drive(again)
    sent = _texts_sent(again)
    assert all(sent.count(x) == 1 for x in lost), sent  # 接着生成时翻译一次
    with session_scope() as db:
        ids = [c.cue_id for s in plan.batch for c in s.cues]
        assert db.scalar(select(func.count()).select_from(TranslatedCue).where(TranslatedCue.version_id == ver, TranslatedCue.cue_id.in_(ids), TranslatedCue.finalized.is_(True))) == len(ids)


# ---------------- T10 识别项规则不变 ----------------


def test_t10_asr_and_translate_both_in_flight_when_crashed(client):
    fake = TrFake()
    job_id, cap, tid = _queued_translate(client, fake)
    cap.send(talk(3))
    plan_once()
    with session_scope() as db:
        asr_id = db.scalars(select(WorkItem.id).where(WorkItem.kind == "asr", WorkItem.status == "queued").order_by(WorkItem.id)).first()
    assert asr_id is not None
    _lease(asr_id, "deadhost:30:iiiiii:s0")
    with session_scope() as db:
        it = db.get(WorkItem, asr_id, with_for_update=True)
        job = db.get(Job, job_id)
        assert E._prepare_asr(db, job, it, db.get(SubtitleVersion, job.version_id)) is not None
    _lease(tid, "deadhost:30:iiiiii:s1")
    _prepare(tid)
    _heartbeat("deadhost:30:iiiiii", 31)
    plan_once()
    with session_scope() as db:
        asr = db.get(WorkItem, asr_id)
        assert asr.status == "unknown" and db.get(AsrSegment, asr.segment_id).status == "unknown"  # 识别：记缺口、不重做（规则不变）
    assert _status_of(tid) == "unknown"
