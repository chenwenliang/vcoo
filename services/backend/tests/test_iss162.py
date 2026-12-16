"""ISS-162（PLAN-018-v1）：视频自带字幕路径（human_caption / platform_auto）——处理程序崩溃或调用超时被接手时，
已发出的翻译批不再重发、记为没翻译成功（Q1）；补标点那一批按补标点失败（unknown）照原样翻译、不再补（Q2）；
占用它的任务已停止时照旧放开、留给之后的任务（Q3）。

模型调用用 httpx.MockTransport 模拟（不访问外部服务）。
"""

from __future__ import annotations

from datetime import timedelta

import httpx
import pytest
from sqlalchemy import func, select, update

from tests.conftest import login
from tests.test_f09_2 import _heartbeat
from tests.test_f09_3 import _human_body, _post_job
from tests.test_human_path import FakeModel, _cues, _job, _run, _status, _translation_profile, _upload, _video
from tests.test_iss085 import _body as _x_body
from tests.test_iss085 import _x_upload, _x_video
from tests.test_m4_6 import PunctModel, _caption_job, _pid, _prun, _punct_state, _raw, _running, _texts
from tests.test_m4_6 import _status as _pstatus
from vco.app.common import utcnow
from vco.db import session_scope
from vco.models import Job, JobEvent, ProcessedInterval, SourceTrack, SubtitleVersion, TranslatedCue, UsageRecord
from vco.worker import human
from vco.worker import main as worker

# 本文件验的规则与第一批大小无关，数字按 40 句一批写：第一批也按 40 句（ISS-180；第一批先翻 8 句见 test_iss180）
pytestmark = pytest.mark.usefixtures("big_first_batch")

DEAD = "dead:1:aaaaaa"


def _start(client, n=45):
    login(client)
    pid = _translation_profile(client)
    vid = _video(client)
    job_id = _job(client, vid, pid)
    assert _upload(client, job_id, _cues(n)).json()["accepted"]
    worker.process_one("w0", http_factory=FakeModel().factory())  # 配置检查 → running
    assert _status(client, job_id)["status"] == "running"
    return job_id, vid, pid


def _crash_mid_call(job_id, owner=DEAD):
    """处理程序领取任务、选好一批（已保存）后，在调用期间崩溃：之后再也不保存"""
    with session_scope() as db:
        assert worker.claim(db, owner) == job_id
        plan = human.plan_batch(db, worker._locked_job(db, job_id, owner))
    assert isinstance(plan, human.Plan)
    return plan


def _gaps(job_id):
    with session_scope() as db:
        return db.scalar(select(func.count()).select_from(ProcessedInterval).where(ProcessedInterval.job_id == job_id, ProcessedInterval.stage == "translated", ProcessedInterval.result_type == "gap"))


def _capture(job_id):
    with session_scope() as db:
        return dict(db.get(Job, job_id).capture or {})


def _done(job_id):
    with session_scope() as db:
        v = db.get(Job, job_id).version_id
        return db.scalar(select(func.count()).select_from(TranslatedCue).where(TranslatedCue.version_id == v, TranslatedCue.finalized.is_(True)))


def _usage(job_id):
    with session_scope() as db:
        return db.scalar(select(func.count()).select_from(UsageRecord).where(UsageRecord.job_id == job_id, UsageRecord.operation == "translate"))


# ---------------- 翻译（Q1） ----------------


def test_t1_crashed_worker_batch_marked_failed_not_resent(client):
    job_id, _, _ = _start(client)
    plan = _crash_mid_call(job_id)
    assert len(plan.batch) == 40
    _heartbeat(DEAD, 31)  # 31 秒没报到：判为崩溃
    fake = FakeModel()
    _run(fake)
    j = _status(client, job_id)
    assert j["status"] == "partial" and j["progress"]["done"] == 5 and j["progress"]["failed"] == 40
    assert len(fake.calls) == 1 and [it["text"] for it in fake.calls[0]] == [f"Sentence number {i}." for i in range(40, 45)]  # 那 40 句不再发
    assert _gaps(job_id) == 40 and _done(job_id) == 5
    assert "in_flight" not in _capture(job_id)
    with session_scope() as db:  # 接手时先发一次进度（这 40 句已算没翻译成功），再翻剩下的
        first = db.scalars(select(JobEvent).where(JobEvent.job_id == job_id, JobEvent.type == "progress.updated", JobEvent.payload["failed"].as_integer() == 40).order_by(JobEvent.event_seq)).first()
        assert first is not None and first.payload["done"] == 0


def test_t2_lease_expired_taken_over_and_late_result_only_recorded(client):
    job_id, _, _ = _start(client)
    late = FakeModel()

    def takeover(it):
        if it["id"] == "s1":  # 调用进行中：租约到期，另一处理程序接手
            with session_scope() as db:
                db.execute(update(Job).where(Job.id == job_id).values(lease_expires_at=utcnow() - timedelta(seconds=1)))
            _run(late)
        return "旧" + it["text"]

    worker.process_one("slow", http_factory=FakeModel(plan=[takeover]).factory())
    j = _status(client, job_id)
    assert j["status"] == "partial" and j["progress"]["done"] == 5 and j["progress"]["failed"] == 40
    assert len(late.calls) == 1 and len(late.calls[0]) == 5
    assert _gaps(job_id) == 40 and _done(job_id) == 5
    with session_scope() as db:
        assert not db.scalars(select(TranslatedCue).where(TranslatedCue.target_text.like("旧%"))).all()  # 晚到的结果不写
    assert _usage(job_id) == 2  # 晚到的那次调用照记用量


def test_t3_lease_expired_without_takeover_saves_normally(client):
    job_id, _, _ = _start(client, 5)

    def expire(it):
        if it["id"] == "s1":
            with session_scope() as db:
                db.execute(update(Job).where(Job.id == job_id).values(lease_expires_at=utcnow() - timedelta(seconds=1)))
        return "译" + it["text"]

    fake = FakeModel(plan=[expire])
    _run(fake)
    assert _status(client, job_id)["status"] == "completed" and len(fake.calls) == 1
    assert _gaps(job_id) == 0 and _done(job_id) == 5 and "in_flight" not in _capture(job_id)


def test_t4_only_batch_lost_ends_failed_without_calls(client):
    job_id, _, _ = _start(client, 5)
    _crash_mid_call(job_id)
    _heartbeat(DEAD, 31)
    fake = FakeModel()
    _run(fake)
    j = _status(client, job_id)
    assert j["status"] == "failed" and j["error_code"] == "translation.all_failed"
    assert fake.calls == [] and _gaps(job_id) == 5


def test_t5_rate_limited_result_clears_mark_and_batch_retried_by_other_worker(client):
    job_id, _, _ = _start(client, 5)
    worker.process_one("w1", http_factory=FakeModel(plan=[httpx.Response(429, headers={"retry-after": "30"}, json={})]).factory())
    assert "in_flight" not in _capture(job_id)
    with session_scope() as db:
        db.execute(update(Job).where(Job.id == job_id).values(run_after=utcnow()))
    fake = FakeModel()
    for _ in range(5):
        if not worker.process_one("w2", http_factory=fake.factory()):
            break
    assert _status(client, job_id)["status"] == "completed" and len(fake.calls) == 1 and _gaps(job_id) == 0


def test_t5_blocked_then_resumed_by_other_worker_translates_batch(client):
    job_id, _, _ = _start(client)
    _run(FakeModel(plan=[None, httpx.Response(401, json={"error": "bad key"})]))
    assert _status(client, job_id)["status"] == "blocked_configuration" and "in_flight" not in _capture(job_id)
    client.post(f"/api/v1/jobs/{job_id}/resume")
    fake = FakeModel()
    for _ in range(10):
        if not worker.process_one("w2", http_factory=fake.factory()):
            break
    assert _status(client, job_id)["status"] == "completed" and len(fake.calls) == 1 and len(fake.calls[0]) == 5 and _gaps(job_id) == 0


def test_t5_cancel_during_call_no_gaps_and_not_claimed_again(client):
    """停止时接口已结束任务、清掉租约：原处理程序回来后只记用量（记号留在已结束的任务上，不会再被领取，不起作用）"""
    job_id, _, _ = _start(client, 5)

    def cancel(it):
        if it["id"] == "s1":
            assert client.post(f"/api/v1/jobs/{job_id}/cancel").json()["status"] == "cancelled"
        return "译" + it["text"]

    _run(FakeModel(plan=[cancel]))
    assert _status(client, job_id)["status"] == "cancelled"
    assert _gaps(job_id) == 0 and _done(job_id) == 0 and _usage(job_id) == 1
    with session_scope() as db:
        db.execute(update(Job).where(Job.id == job_id).values(run_after=utcnow() - timedelta(seconds=1)))
        assert worker.claim(db, "w2") is None


def test_t5_apply_clears_mark_even_when_stopped(client):
    """保存时不论结果、不论任务是否已停止，先清掉记号（任务仍归本处理程序时）"""
    job_id, _, _ = _start(client, 5)
    with session_scope() as db:
        assert worker.claim(db, "w1") == job_id
        plan = human.plan_batch(db, worker._locked_job(db, job_id, "w1"))
    assert "in_flight" in _capture(job_id)
    with session_scope() as db:
        job = db.get(Job, job_id)
        job.status = "cancelled"  # 只为走到“已停止”的分支；不经接口，租约仍在
        human.apply(db, job, plan, human.Result(good={s.sid: "译" for s in plan.batch}))
    assert "in_flight" not in _capture(job_id) and _done(job_id) == 0


@pytest.mark.worker_errors_expected
def test_t6_unexpected_error_before_call_treated_as_sent(client):
    job_id, _, _ = _start(client, 5)

    def boom():
        raise RuntimeError("意外错误")

    worker.process_one("w9", http_factory=boom)  # 意外错误当场处理（C1 Q3）：不再抛出，放开租约、稍后再试
    with session_scope() as db:
        job = db.get(Job, job_id)
        assert job.lease_owner is None and job.error_streak == 1 and human.IN_FLIGHT in job.capture  # 选批已保存
        db.execute(update(Job).where(Job.id == job_id).values(run_after=utcnow() - timedelta(seconds=1), error_retry_at=None))  # 过了出错后的等待
    fake = FakeModel()
    _run(fake)
    assert _status(client, job_id)["status"] == "failed" and fake.calls == [] and _gaps(job_id) == 5


def test_t7_platform_auto_same_rule(client):
    login(client)
    pid = _translation_profile(client)
    r = _post_job(client, _x_body(_x_video(client), pid), "key-162-x")
    assert r.status_code == 201, r.text
    job_id = r.json()["job"]["id"]
    worker.process_one("w0")
    assert _x_upload(client, job_id, cues=_cues(45)).json()["accepted"]
    with session_scope() as db:
        human.awaiting_step(db, db.get(Job, job_id))
    _crash_mid_call(job_id)
    _heartbeat(DEAD, 31)
    fake = FakeModel()
    _run(fake)
    j = _status(client, job_id)
    assert j["status"] == "partial" and j["progress"]["failed"] == 40 and len(fake.calls) == 1 and len(fake.calls[0]) == 5


def test_t8_continue_translates_lost_sentences_once(client):
    job_id, vid, pid = _start(client)
    _crash_mid_call(job_id)
    _heartbeat(DEAD, 31)
    _run(FakeModel())
    ver = _status(client, job_id)["version_id"]
    r = _post_job(client, _human_body(vid, pid, continue_version_id=ver), "key-162-continue")
    assert r.status_code == 201, r.text
    job2 = r.json()["job"]["id"]
    worker.process_one("w1")
    assert _upload(client, job2, _cues(45)).json()["accepted"]
    fake = FakeModel()
    _run(fake)
    assert _status(client, job2)["status"] == "completed"
    assert sum(len(c) for c in fake.calls) == 40 and _done(job2) == 45


# ---------------- 补标点（Q2、Q3） ----------------


def test_t9_crashed_worker_punct_window_not_redone(client):
    job_id, pid = _caption_job(client, _raw(6))
    _running(job_id)
    with session_scope() as db:
        db.get(Job, job_id).lease_owner = DEAD
    with session_scope() as db:
        p1 = human.plan_batch(db, db.get(Job, job_id))
    assert isinstance(p1, human.PunctPlan)
    _heartbeat(DEAD, 31)
    fake = PunctModel()
    _prun(fake)
    assert _pstatus(client, job_id) == "completed"
    assert [k for k, _ in fake.kinds] == ["t"]  # 不再补，照原样翻译
    st = _punct_state(job_id)
    assert st["state"] == "done" and st["settled"] == [0] and st["failed"] == {"0": "unknown"} and not st.get("busy")
    assert _texts()[0] == "word number 0 and more"
    with session_scope() as db:  # 晚到的旧结果不写
        human.apply(db, db.get(Job, job_id), p1, human.PunctResult(texts={c: t + "!" for c, t in p1.lines}))
    assert _texts()[0] == "word number 0 and more"


def test_t10_punct_lease_expired_window_settled_unknown(client):
    job_id, _ = _caption_job(client, _raw(6))
    _running(job_id)
    with session_scope() as db:
        p1 = human.plan_batch(db, db.get(Job, job_id))
    assert isinstance(p1, human.PunctPlan)
    with session_scope() as db:  # 调用超过占用时间（处理程序还在）
        t = db.get(SourceTrack, db.scalars(select(SubtitleVersion)).one().source_track_id)
        ev = dict(t.origin_evidence)
        punct = dict(ev["punct"])
        punct["busy"] = {"0": {**punct["busy"]["0"], "until": (utcnow() - timedelta(seconds=1)).isoformat()}}
        ev["punct"] = punct
        t.origin_evidence = ev
    with session_scope() as db:
        p2 = human.plan_batch(db, db.get(Job, job_id))
    assert isinstance(p2, human.Plan)  # 不再补，直接翻译
    st = _punct_state(job_id)
    assert st["failed"] == {"0": "unknown"} and st["settled"] == [0] and st["state"] == "done"
    with session_scope() as db:
        human.apply(db, db.get(Job, job_id), p1, human.PunctResult(texts={c: t + "!" for c, t in p1.lines}))
    assert _texts()[0] == "word number 0 and more"


def test_t11_same_user_other_language_does_not_redo_lost_window(client):
    """原文轨道按用户各自保存：崩溃丢掉的那一批，之后同一用户换一种语言再用这条原文也不再补"""
    job_id, pid = _caption_job(client, _raw(6))
    _running(job_id)
    with session_scope() as db:
        db.get(Job, job_id).lease_owner = DEAD
    with session_scope() as db:
        human.plan_batch(db, db.get(Job, job_id))
    _heartbeat(DEAD, 31)
    _prun(PunctModel())
    from tests.test_human_path import _job as _hjob
    from tests.test_human_path import _video as _hvideo

    job2 = _hjob(client, _hvideo(client), pid, key="key-162-ja", target_language="ja")
    worker.process_one("w1")
    _upload(client, job2, _raw(6))
    fake = PunctModel()
    _prun(fake)
    assert _pstatus(client, job2) == "completed" and [k for k, _ in fake.kinds] == ["t"]
    assert _punct_state(job2)["failed"] == {"0": "unknown"} and _texts()[0] == "word number 0 and more"  # 那一批一直没补（改前会在接手时重新补好）


def test_t12_stopped_holder_released_for_later_job_even_after_expiry(client):
    job_id, pid = _caption_job(client, _raw(6))
    _running(job_id)
    with session_scope() as db:
        p1 = human.plan_batch(db, db.get(Job, job_id))
    assert isinstance(p1, human.PunctPlan)
    assert client.post(f"/api/v1/jobs/{job_id}/cancel").json()["status"] == "cancelled"
    with session_scope() as db:  # 停止后占用也到期了：仍按“停止”放开，不记失败（Q3）
        t = db.get(SourceTrack, db.scalars(select(SubtitleVersion)).first().source_track_id)
        ev = dict(t.origin_evidence)
        punct = dict(ev["punct"])
        punct["busy"] = {"0": {**punct["busy"]["0"], "until": (utcnow() - timedelta(seconds=1)).isoformat()}}
        ev["punct"] = punct
        t.origin_evidence = ev
    from tests.test_human_path import _job as _hjob
    from tests.test_human_path import _video as _hvideo

    job2 = _hjob(client, _hvideo(client), _pid(client), key="key-162-stop", target_language="ja")
    worker.process_one("w1")
    _upload(client, job2, _raw(6))
    fake = PunctModel()
    _prun(fake)
    assert _pstatus(client, job2) == "completed" and [k for k, _ in fake.kinds] == ["p", "t"]
    assert not (_punct_state(job2).get("failed") or {})


def test_t13_window_still_held_waits(client):
    job_id, _ = _caption_job(client, _raw(6))
    _running(job_id)
    with session_scope() as db:
        assert isinstance(human.plan_batch(db, db.get(Job, job_id)), human.PunctPlan)
    with session_scope() as db:
        assert human.plan_batch(db, db.get(Job, job_id)) is None  # 占用仍有效：稍后再来，不重复补
    st = _punct_state(job_id)
    assert st["settled"] == [] and not st.get("failed") and "0" in st["busy"]
