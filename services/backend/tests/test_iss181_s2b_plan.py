"""PLAN-025-v4-S2b 修订 1 C4：处理程序做安排时少查重复的东西，安排的结果必须与原来的写法完全相同。

原来的写法照抄在这里当参照（old_plan_job / _old_plan_cut，取自 2026-11-09 的 vco/worker/engine.py）：每处理一段都现查各段号的时间点、
每处理一段清理一次、进行中的工作项每一步都现查。新写法（engine.plan_job）：一轮里时间点只查一次、最后清理一次、进行中的工作项查一次。
同一组步骤（说话 / 静音 / 远在播放位置前面的段、另一段号的预读、拖回去重传已识别的部分、位置往后移、采集结束）
先用原来的写法跑一个任务，再用新写法跑另一个任务（依次进行、互不干扰），比较做完后的识别段、工作项（含先后值）、声音段状态、
已处理区间、原文与译文、识别调用次数，必须完全相同。
"""

from __future__ import annotations

from datetime import timedelta

import pytest
from sqlalchemy import func, select, update

from tests import s3_audio as S
from tests.test_iss181_s3_worker import Fake, _start, _up
from vco.app.common import db_now, utcnow
from vco.config import get_settings
from vco.db import session_scope
from vco.models import AsrSegment, Job, JobChunk, ProcessedInterval, ProviderBudget, SourceCue, SubtitleVersion, TranslatedCue, WorkItem
from vco.worker import audio as A
from vco.worker import engine as E
from vco.worker import main as worker

SR = 16_000


@pytest.fixture(autouse=True)
def _fast(monkeypatch):
    monkeypatch.setattr(A, "SETTLE_S", 0.0)
    monkeypatch.setattr("vco.adapters.http_call.time.sleep", lambda s: None)


def _old_plan_cut(db, job, version, s, pos) -> bool:
    """原来的 _plan_cut：每处理一段都现查时间点、每段清理（_take 不给缓存时就是原来的做法）"""
    received = db.scalar(select(func.count()).select_from(JobChunk).where(JobChunk.job_id == job.id, JobChunk.stage == "received")) or 0
    pending = 0 if received else (db.scalar(select(func.count()).select_from(AsrSegment).where(AsrSegment.job_id == job.id, AsrSegment.status == "pending")) or 0)
    if received or pending:
        if not E._ready_profile(db, job, "asr"):
            if job.status == "cancelled":
                A._drop_audio(db, job)
                E._drop_queued(db, job)
            return False
        lead = pos + s.lead_limit_s * 1000 if pos is not None else None
        for _ in range(500):
            if not A._take(db, job, lead_limit_ms=lead, pos_ms=pos):
                break
    return True


def old_plan_job(db, job) -> None:
    """原来的 plan_job：进行中的工作项在每一步都现查（各步不给 active 时就是原来的做法）"""
    s = get_settings()
    cap = dict(job.capture or {})
    now = db_now(db)
    if E._plan_stopped(db, job, cap, now) or E._plan_capture(db, job, cap, now):
        return
    E._reclaim(db, job)
    if E._wait_drain(db, job, s, now):
        return
    version = db.get(SubtitleVersion, job.version_id, with_for_update=True)
    pos = E.position(job)
    newest = db.scalar(select(func.max(JobChunk.epoch)).where(JobChunk.job_id == job.id)) or 0
    if not _old_plan_cut(db, job, version, s, pos):
        return
    rank = E._rank(db, job, newest)
    E._queue_asr(db, job, pos, newest, rank)
    if not E._plan_translate(db, job, version, pos, newest, rank):
        return
    E._reprioritize(db, job, pos, newest, rank)
    if E._plan_done(db, job, version, cap, now):
        return
    E._push_prepared(db, job, version)
    job.run_after = now + timedelta(seconds=E.REPLAN_S)


def _drive(fake: Fake, limit=200) -> None:
    for _ in range(limit):
        with session_scope() as db:
            db.execute(update(Job).values(run_after=utcnow() - timedelta(seconds=1)))
            db.execute(update(WorkItem).values(not_before=None))
            db.execute(update(ProviderBudget).values(paused_until=None, tokens=100.0))
        a = worker.process_one("w1", http_factory=fake.factory())
        b = E.process_item("w1:s0", http_factory=fake.factory())
        if not a and not b:
            return


def _pos(client, jid, ms):
    assert client.post(f"/api/v1/jobs/{jid}/playback", json={"position_ms": ms, "rate": 1.0, "epoch": 0}).status_code == 200


def _scenario(client, email: str, vid: str) -> tuple[str, Fake]:
    jid, _ = _start(client, email=email, vid=vid)
    fake = Fake()
    # 1. 边看边录：说话、静音、说话，外加一段远在播放位置前面的（先推迟）
    _up(client, jid, S.body(0, 0, 0, 2 * SR, idle_ms=None))
    _up(client, jid, S.body(0, 1, 2 * SR, 4 * SR, fmt="silent", idle_ms=None))
    _up(client, jid, S.body(0, 2, 4 * SR, 7 * SR, idle_ms=None))
    _up(client, jid, S.body(0, 3, 50 * SR, 52 * SR))
    _pos(client, jid, 2_000)
    _drive(fake)
    # 2. 另一段号的预读（来源 b）：帧号与视频时间不是一一对应（从视频 10 秒起）
    for k in range(4):
        _up(client, jid, S.body(1, k, k * 5 * SR, (k + 1) * 5 * SR, source="b", media_ms=10_000 + k * 5_000, idle_ms=None if k < 3 else 0))
    _pos(client, jid, 12_000)
    _drive(fake)
    # 3. 拖回去重传已识别的部分（来源 b，新段号）：开头已识别的记为已覆盖、末尾伸进已识别部分的截掉
    _up(client, jid, S.body(2, 0, 0, 6 * SR, source="b", media_ms=1_000))
    _pos(client, jid, 1_000)
    _drive(fake)
    # 4. 位置往后移：之前推迟的远段开始处理
    _pos(client, jid, 45_000)
    _drive(fake)
    # 5. 采集结束：收尾
    assert client.post(f"/api/v1/jobs/{jid}/capture-end", json={"reason": "user"}).status_code == 200
    _drive(fake)
    return jid, fake


def _snapshot(jid: str, fake: Fake) -> dict:
    with session_scope() as db:
        job = db.get(Job, jid)
        v = db.get(SubtitleVersion, job.version_id)
        segs = {s.id: (s.epoch, s.start_frame, s.end_frame) for s in db.scalars(select(AsrSegment).where(AsrSegment.job_id == jid)).all()}
        return {
            "job_status": job.status,
            "segments": sorted((s.epoch, s.start_frame, s.end_frame, s.status, s.media_start_ms, s.media_end_ms, s.attempts) for s in db.scalars(select(AsrSegment).where(AsrSegment.job_id == jid)).all()),
            "items": sorted((it.kind, it.status, it.priority, it.epoch, it.media_start_ms, it.media_end_ms, segs.get(it.segment_id), str(it.sentences)) for it in db.scalars(select(WorkItem).where(WorkItem.job_id == jid)).all()),
            "chunks": sorted((c.epoch, c.seq, c.stage) for c in db.scalars(select(JobChunk).where(JobChunk.job_id == jid)).all()),
            "intervals": sorted((p.stage, p.start_ms, p.end_ms, p.result_type) for p in db.scalars(select(ProcessedInterval).where(ProcessedInterval.job_id == jid)).all()),
            "source_cues": sorted((c.cue_id, c.start_ms, c.end_ms, c.text) for c in db.scalars(select(SourceCue).where(SourceCue.track_id == v.source_track_id)).all()) if v.source_track_id else [],
            "translated": sorted((c.cue_id, c.target_text, c.finalized) for c in db.scalars(select(TranslatedCue).where(TranslatedCue.version_id == v.id)).all()),
            "asr_calls": fake.asr_calls,
        }


def test_new_planning_same_result_as_old(client, monkeypatch):
    with monkeypatch.context() as m:
        m.setattr(E, "plan_job", old_plan_job)
        old_job, old_fake = _scenario(client, "c4-old@example.com", "c4oldvideo1")
    new_job, new_fake = _scenario(client, "c4-new@example.com", "c4newvideo1")
    old, new = _snapshot(old_job, old_fake), _snapshot(new_job, new_fake)
    assert old["segments"] and old["items"] and old["source_cues"]  # 这组步骤确实走到了切段、识别、翻译
    assert any(s[3] == "covered" for s in old["segments"])  # 也走到了“已覆盖”
    for k in old:
        assert new[k] == old[k], k


def test_take_queries_anchors_once_per_epoch_with_cache(client, monkeypatch):
    """新写法一轮里每个段号的时间点只查一次（原来每处理一段就把没处理的段都重查一遍）"""
    jid, _ = _start(client, email="c4-count@example.com", vid="c4countvid1")
    for k in range(6):
        _up(client, jid, S.body(0, k, k * 2 * SR, (k + 1) * 2 * SR, idle_ms=None if k < 5 else 0))
    _pos(client, jid, 1_000)
    calls = []
    real = A._anchors
    monkeypatch.setattr(A, "_anchors", lambda db, job, epoch: calls.append(epoch) or real(db, job, epoch))
    with session_scope() as db:
        job = db.get(Job, jid, with_for_update=True)
        E.plan_job(db, job)
    assert calls == [0]


def test_processed_chunks_cleaned_up_in_the_same_round(client):
    """一轮安排里处理完的段（例如只有静音、不送识别）在这一轮就标成“已处理完、可删”（新写法挪到一轮最后清理一次，不能漏）"""
    jid, _ = _start(client, email="c4-clean@example.com", vid="c4cleanvid1")
    _up(client, jid, S.body(0, 0, 0, 2 * SR, fmt="silent"))
    _pos(client, jid, 0)
    with session_scope() as db:
        job = db.get(Job, jid, with_for_update=True)
        E.plan_job(db, job)
    with session_scope() as db:
        assert [c.stage for c in db.scalars(select(JobChunk).where(JobChunk.job_id == jid)).all()] == ["done"]


def test_active_list_always_matches_database(client, monkeypatch):
    """新写法把“进行中的工作项”只查一次、新建的随手加进来：每一轮改排先后与判断收尾时，这份清单必须与数据库里当时进行中的完全一致
    （漏加新建的翻译工作项时，收尾判断可能把任务提前结束、把超前的段提前丢弃）"""
    mismatches = []

    def checked(fn):
        def wrapper(db, job, *args):
            active = args[-1]
            db.flush()
            want = sorted(it.id for it in E._active_items(db, job))
            got = sorted(it.id for it in active)
            if got != want:
                mismatches.append((fn.__name__, got, want))
            return fn(db, job, *args)

        return wrapper

    monkeypatch.setattr(E, "_reprioritize", checked(E._reprioritize))
    monkeypatch.setattr(E, "_plan_done", checked(E._plan_done))
    _scenario(client, "c4-list@example.com", "c4listvid01")
    assert not mismatches
