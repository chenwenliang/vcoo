"""S2a 流式字幕引擎核心：安排与执行分开、多段同时进行、按播放位置排先后、限额、回退不重做、
补缺口不重做、确定未处理的失败有限重试、结果未知不重做、超前上限、语音检测切段与退回、术语表、字幕已准备到哪里、识别语言。

模型调用用 httpx.MockTransport 模拟（不访问外部服务）。复用 test_audio_path 的模拟插件与模拟服务。
"""

from __future__ import annotations

import json
import shutil
import subprocess
import tempfile
import wave
from datetime import timedelta
from pathlib import Path

import httpx
import pytest
from sqlalchemy import func, select, update

from tests import s3_plugin as P
from tests.conftest import login
from tests.test_audio_path import Capture, Fake, _job, _profiles, _start, _status, _video, _wake, drive, speech
from vco.app.common import utcnow
from vco.config import get_settings
from vco.db import session_scope
from vco.domain import translation as T
from vco.models import AsrSegment, GlossaryTerm, Job, JobChunk, ModelProfile, ProviderBudget, SourceCue, SubtitleVersion, TranslatedCue, UsageRecord, WorkItem
from vco.worker import audio as A
from vco.worker import engine as E
from vco.worker import main as worker


@pytest.fixture(autouse=True)
def _parallel(monkeypatch):
    s = get_settings()
    monkeypatch.setattr(A, "SETTLE_S", 0.0)
    monkeypatch.setattr("vco.adapters.http_call.time.sleep", lambda s: None)  # 适配层内部重试不真的等
    P.LIVE.clear()
    yield
    P.LIVE.clear()


def plan_once():
    with session_scope() as db:
        db.execute(update(Job).values(run_after=utcnow() - timedelta(seconds=1)))
    worker.process_one("w1")


def items(kind=None, status=None):
    with session_scope() as db:
        q = select(WorkItem)
        if kind:
            q = q.where(WorkItem.kind == kind)
        if status:
            q = q.where(WorkItem.status == status)
        return [(w.id, w.kind, w.status, w.media_start_ms, w.priority, w.epoch, w.retries) for w in db.scalars(q.order_by(WorkItem.id))]


def db_item_status(iid: int) -> str:
    with session_scope() as db:
        return db.get(WorkItem, iid).status


def talk(seconds: int) -> bytes:
    """说 2.5 秒、停 0.5 秒，重复"""
    return speech([(2.5, True), (0.5, False)] * (seconds // 3))


# ---------------- 纯规则 ----------------


def test_priority_rules():
    B = E.BEHIND_MS
    assert E.priority(10_000, 1, 1, 12_000, 15_000) == 12_000 - (10_000 - B)  # 当前位置（往前 BEHIND_MS）之后：按远近
    assert E.priority(10_000, 1, 1, 9_000, 9_500) == 9_000 - (10_000 - B)
    assert E.priority(10_000, 1, 1, 30_000, 33_000) > E.priority(10_000, 1, 1, 12_000, 15_000)
    assert E.priority(30_000, 1, 1, 2_000, 5_000) >= E.LOW  # 已经过去的
    assert E.priority(10_000, 0, 1, 12_000, 15_000) >= E.LOW  # 拖走后留下的旧位置
    assert E.priority(None, 0, 0, 5_000, 6_000) == 5_000  # 没有播放位置：按时间先后


def test_bucket_never_exceeds_rpm_in_any_minute():
    # Groq 每分钟 20 次：容量 5，每分钟补 15；从满桶开始连续取，任意 60 秒内不超过 20 次
    rpm, tokens, last, starts = 20, None, None, []
    t = 0.0
    while t < 300:
        tk = E.bucket(tokens or 0.0, None if last is None else t - last, rpm)
        last = t
        if tk >= 1:
            starts.append(t)
            tk -= 1
        tokens = tk
        t += 0.25
    assert max(sum(1 for s in starts if w <= s < w + 60) for w in [x * 0.25 for x in range(0, 960)]) <= 20
    assert len(starts) >= 15 * 4  # 持续每分钟约 15 次


def test_lang_code():
    assert E.lang_code("English") == "en" and E.lang_code("japanese") == "ja" and E.lang_code("en") == "en"
    assert E.lang_code("Klingon") is None and E.lang_code(None) is None


def test_terms_parse_and_validate():
    s = T.Sentence("s1", (T.Cue("a", 0, 1000, "Jensen Huang runs Nvidia."),))
    content = json.dumps({"items": [{"id": "s1", "text": "x"}], "terms": [{"source": "Jensen Huang", "target": "黄仁勋"}, {"source": "Intel", "target": "英特尔"}, {"source": "nvidia", "target": "英伟达"}, {"source": "Nvidia", "target": "辉达"}, {"source": "x" * 90, "target": "y"}, {"source": "runs", "target": ""}]})
    got = T.valid_terms([s], T.parse_terms(content), {"s1": "黄仁勋经营英伟达和辉达。"})  # 术语译法要出现在合格译文里（ISS-144）
    assert got == [("Jensen Huang", "黄仁勋"), ("nvidia", "英伟达")]  # 原文里没有的、重复的、过长的、空译文的都不要
    assert T.parse_terms("not json") == [] and T.parse_terms('{"items": []}') == []


def test_parallel_end_to_end_completes(client):
    job_id = _start(client, duration_ms=12_000)
    Capture(client, job_id).send(talk(12))
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "ended"})
    fake = Fake()
    drive(fake)
    j = _status(client, job_id)
    assert j["status"] == "completed", j
    assert fake.asr_calls and len(fake.tr_calls) >= 1
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(WorkItem).where(WorkItem.status.in_(E.ACTIVE))) == 0
        assert db.scalar(select(func.count()).select_from(TranslatedCue).where(TranslatedCue.target_text.like("译%"))) >= 1
    assert not Path(A.audio_dir(job_id)).exists()  # 临时声音已删除


def test_several_segments_in_flight_at_once(client):
    job_id = _start(client)
    Capture(client, job_id).send(talk(12))
    plan_once()
    queued = items("asr", "queued")
    assert len(queued) >= 3
    with session_scope() as db:
        a = E.claim_item(db, "x:s0")
    with session_scope() as db:
        b = E.claim_item(db, "x:s1")
    with session_scope() as db:
        c = E.claim_item(db, "x:s2")
    with session_scope() as db:
        d = E.claim_item(db, "x:s3")
    assert len({a, b, c}) == 3 and None not in (a, b, c)  # 同一任务 3 段同时识别（非 Groq 服务默认 3）
    assert d is None  # 达到同时数量上限


def test_groq_limits_concurrency_and_rate(client):
    job_id = _start(client)
    with session_scope() as db:
        db.execute(update(ModelProfile).where(ModelProfile.purpose == "asr").values(endpoint="https://api.groq.com/openai/v1"))
    Capture(client, job_id).send(speech([(6.5, True), (0.5, False)] * 6))
    plan_once()
    assert len(items("asr", "queued")) >= 3
    got = []
    for i in range(3):
        with session_scope() as db:
            got.append(E.claim_item(db, f"x:s{i}"))
    assert got[0] and got[1] and got[2] is None  # Groq 同时 2 个
    with session_scope() as db:
        db.execute(update(WorkItem).where(WorkItem.status == "leased").values(status="done"))
        b = db.scalars(select(ProviderBudget)).one()
        assert b.tokens == pytest.approx(3.0, abs=0.1)  # 桶容量 5，已用 2
        b.tokens = 0.0
        b.refilled_at = utcnow()
    with session_scope() as db:
        assert E.claim_item(db, "x:s9") is None  # 每分钟次数用完：等补充


def test_seek_puts_new_position_first(client):
    job_id = _start(client)
    cap = Capture(client, job_id)
    cap.send(talk(9))
    cap.seek(120_000)
    cap.send(talk(9))
    client.post(f"/api/v1/jobs/{job_id}/playback", json={"position_ms": 120_500, "rate": 1.0, "epoch": 1})
    plan_once()
    with session_scope() as db:
        first = E.claim_item(db, "x:s0")
        it = db.get(WorkItem, first)
        assert it.epoch == 1 and it.media_start_ms >= 119_000  # 新位置先做
    old = [x for x in items("asr", "queued") if x[5] == 0]
    assert old and all(p >= E.LOW for *_, p, _e, _r in [(x[0], x[1], x[2], x[3], x[4], x[5], x[6]) for x in old])  # 旧位置排在后面但仍会做


def test_rewind_does_not_call_services_again(client):
    job_id = _start(client)
    cap = Capture(client, job_id)
    cap.send(talk(12))
    fake = Fake()
    drive(fake)
    asr_n, tr_n = len(fake.asr_calls), len(fake.tr_calls)
    assert asr_n >= 1 and tr_n >= 1
    cap.seek(0)  # 拖回开头重看
    cap.send(talk(12))
    client.post(f"/api/v1/jobs/{job_id}/playback", json={"position_ms": 500, "rate": 1.0, "epoch": 1})
    drive(fake)
    assert len(fake.asr_calls) == asr_n and len(fake.tr_calls) == tr_n  # 不再识别、不再翻译
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(UsageRecord).where(UsageRecord.job_id == job_id)) == asr_n + tr_n


def test_fill_gaps_job_skips_what_the_version_already_has(client):
    job_id = _start(client)
    cap = Capture(client, job_id)
    cap.send(talk(12))
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "user"})
    fake = Fake()
    drive(fake)
    assert _status(client, job_id)["status"] == "partial"
    n = len(fake.asr_calls)
    with session_scope() as db:  # 接着生成（F09.3）：POST /jobs 带 continue_version_id（原 retry 接口已删，ISS-055）
        parent = db.get(Job, job_id)
        snap, vid, ver = parent.config_snapshot, parent.video_id, parent.version_id
    body = {"video_id": vid, "target_language": "zh-Hans", "domain": {"id": "general"}, "source_path": "audio", "audio_upload": "segments", "translation_profile_id": snap["translation_profile_id"], "asr_profile_id": snap["asr_profile_id"], "continue_version_id": ver}
    r = client.post("/api/v1/jobs", json=body, headers={"Idempotency-Key": "continue-key-0001"})
    assert r.status_code == 201, r.text
    child = r.json()["job"]["id"]
    worker.process_one("w1")
    assert _status(client, child)["status"] == "awaiting_capture"
    c2 = Capture(client, child)
    c2.send(talk(12))  # 同样的 0–12 秒：这份字幕已有
    c2.send(talk(6))  # 12–18 秒：还没有
    client.post(f"/api/v1/jobs/{child}/capture-end", json={"reason": "user"})
    drive(fake)
    new = fake.asr_calls[n:]
    assert new and sum(new) <= 7.0  # 只识别了没有的 12–18 秒
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(AsrSegment).where(AsrSegment.job_id == child, AsrSegment.status == "covered")) >= 1


def test_rate_limited_waits_then_continues(client):
    job_id = _start(client, duration_ms=6_000)
    Capture(client, job_id).send(talk(6))
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "ended"})
    fake = Fake(asr_plan=[httpx.Response(429, headers={"retry-after": "7"})])
    plan_once()
    assert E.process_item("w1:s0", http_factory=fake.factory())
    rows = items("asr")
    assert any(st == "queued" for _i, _k, st, *_ in rows)
    with session_scope() as db:
        b = db.scalars(select(ProviderBudget)).one()
        assert b.paused_until > utcnow() + timedelta(seconds=5) and b.concurrency == 1  # 暂停并减半（3 → 1）
        it = db.scalars(select(WorkItem).where(WorkItem.kind == "asr").order_by(WorkItem.id)).first()
        assert it.not_before is not None
        assert db.get(AsrSegment, it.segment_id).attempts == 0  # 没有被处理：可以重做
    assert _status(client, job_id)["rate_limited"] is True
    assert not E.process_item("w1:s0", http_factory=fake.factory())  # 等待期内不领取
    drive(fake)
    assert _status(client, job_id)["status"] == "completed"


def test_temporary_failure_retried_up_to_three_times_then_gap(client):
    """确定没发出去（连不上）：适配层每次调用内部试 3 次；工作项再自动重试 3 次，仍不行记缺口（PLAN-015-v1-A3：原用 503，503 已不再发）"""
    job_id = _start(client, duration_ms=3_000)
    Capture(client, job_id).send(talk(3))
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "ended"})

    class Down(Fake):
        def handler(self, req):
            if req.url.path.endswith("/audio/transcriptions"):
                raise httpx.ConnectError("refused", request=req)
            return super().handler(req)

    fake = Down()
    plan_once()
    for n in range(1, 4):
        E.process_item("w1:s0", http_factory=fake.factory())
        rows = items("asr")
        assert rows[0][2] == "queued" and rows[0][6] == n  # 第 n 次自动重试排队
        _wake()
    E.process_item("w1:s0", http_factory=fake.factory())
    assert items("asr")[0][2] == "failed"  # 仍失败：记为缺口
    drive(fake)
    assert _status(client, job_id)["status"] == "partial"
    with session_scope() as db:
        assert set(db.scalars(select(UsageRecord.outcome).where(UsageRecord.operation == "asr")).all()) == {"error"}  # 没发出去：确认未收费


def test_timeout_is_unknown_and_not_redone(client):
    job_id = _start(client, duration_ms=3_000)
    Capture(client, job_id).send(talk(3))
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "ended"})
    fake = Fake(asr_plan=["timeout"])
    drive(fake)
    assert len(fake.asr_calls) == 1  # 结果未知：不重做（不重复收费）
    assert items("asr")[0][2] == "unknown"
    assert _status(client, job_id)["status"] == "partial"


def test_auth_failure_blocks_and_item_resumes_after_fix(client):
    job_id = _start(client)
    Capture(client, job_id).send(talk(3))
    fake = Fake(asr_plan=[httpx.Response(401)])
    plan_once()
    E.process_item("w1:s0", http_factory=fake.factory())
    j = _status(client, job_id)
    assert j["status"] == "blocked_configuration" and j["error_purpose"] == "asr"  # ISS-051（并行方式）
    assert items("asr")[0][2] == "queued"  # 修好后继续这一段
    assert not E.process_item("w1:s0", http_factory=fake.factory())  # 需要处理期间不执行


def test_expired_lease_after_call_becomes_gap(client):
    job_id = _start(client)
    Capture(client, job_id).send(talk(3))
    plan_once()
    with session_scope() as db:
        iid = E.claim_item(db, "dead:s0")
    with session_scope() as db:
        it = db.get(WorkItem, iid)
        job = db.get(Job, job_id)
        plan = E._prepare_asr(db, job, it, db.get(SubtitleVersion, job.version_id))  # 发出调用后“崩溃”
        assert plan is not None
    with session_scope() as db:
        db.execute(update(WorkItem).values(lease_expires_at=utcnow() - timedelta(seconds=1)))
    plan_once()
    assert db_item_status(iid) == "unknown"
    with session_scope() as db:
        assert db.get(AsrSegment, db.get(WorkItem, iid).segment_id).status == "unknown"
    # 迟到的结果不写入
    fake = Fake()
    with fake.factory()() as http:
        res = A.call_asr(plan, http)
    with session_scope() as db:
        job = db.get(Job, job_id, with_for_update=True)
        it = db.get(WorkItem, iid, with_for_update=True)
        assert not E._mine(it, "dead:s0")


def test_cancel_drains_received_audio(client):
    job_id = _start(client)
    Capture(client, job_id).send(talk(9))
    plan_once()
    r = client.post(f"/api/v1/jobs/{job_id}/cancel")
    assert r.status_code in (200, 202), r.text
    fake = Fake()
    drive(fake)
    assert fake.asr_calls  # 已收到的声音照常处理完
    with session_scope() as db:
        job = db.get(Job, job_id)
        assert job.status == "cancelled" and not (job.capture or {}).get("drain")
        assert db.scalar(select(func.count()).select_from(WorkItem).where(WorkItem.status.in_(E.ACTIVE))) == 0
        assert db.scalar(select(func.count()).select_from(TranslatedCue)) >= 1


def test_lead_limit_waits_for_playback(client, monkeypatch):
    job_id = _start(client, duration_ms=120_000)
    Capture(client, job_id).send(talk(60))  # 一下子收到 60 秒（超前来源 A 的情形）
    client.post(f"/api/v1/jobs/{job_id}/playback", json={"position_ms": 0, "rate": 1.0, "epoch": 0})
    plan_once()
    with session_scope() as db:
        far = db.scalar(select(func.max(AsrSegment.media_start_ms)))
    assert far is not None and far <= 31_000  # 只安排到当前位置往后 30 秒
    client.post(f"/api/v1/jobs/{job_id}/playback", json={"position_ms": 25_000, "rate": 1.0, "epoch": 0})
    plan_once()
    with session_scope() as db:
        assert db.scalar(select(func.max(AsrSegment.media_start_ms))) > 40_000  # 播放位置接近，再往后安排
    client.post(f"/api/v1/jobs/{job_id}/playback", json={"position_ms": 25_000, "rate": 1.0, "epoch": 0})
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "user"})
    fake = Fake()
    drive(fake)
    assert _status(client, job_id)["status"] == "partial"  # 关掉时离播放位置太远的声音不处理（不花钱）
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(JobChunk).where(JobChunk.stage == "received")) == 0
        meta = db.scalars(select(SubtitleVersion)).one().generation_metadata
        assert meta.get("beyond_lead_dropped_ms", 0) > 0
    assert sum(fake.asr_calls) < 60


def test_glossary_saved_and_sent_with_later_batches(client):
    job_id = _start(client)

    class TermFake(Fake):
        def handler(self, req):
            if req.url.path.endswith("/chat/completions"):
                body = json.loads(req.content)
                data = json.loads(body["messages"][-1]["content"])
                self.tr_calls.append(data)
                # 译文里用了术语译法（ISS-144：译法没出现在合格译文里的不收）
                out = {"items": [{"id": i["id"], "text": "译" + i["text"].replace("Nvidia", "英伟达") + "编造"} for i in data["items"]], "terms": [{"source": "Nvidia", "target": "英伟达"}, {"source": "Made Up", "target": "编造"}]}
                return httpx.Response(200, json={"choices": [{"message": {"content": json.dumps(out, ensure_ascii=False)}}], "usage": {"prompt_tokens": 10, "completion_tokens": 8}})
            return super().handler(req)

    fake = TermFake(asr=lambda d: [{"start": 0.0, "end": min(d, 1.5), "text": "Nvidia makes chips."}])
    cap = Capture(client, job_id)
    cap.send(talk(3))
    drive(fake)
    with session_scope() as db:
        terms = db.execute(select(GlossaryTerm.source, GlossaryTerm.target)).all()
    assert terms == [("Nvidia", "英伟达")]  # 原文里没有的 “Made Up” 不收
    cap.send(talk(3))
    drive(fake)
    assert any(c.get("glossary") == [{"source": "Nvidia", "target": "英伟达"}] for c in fake.tr_calls[1:])
    assert "glossary" not in fake.tr_calls[0]
    with session_scope() as db:
        sys = None  # 系统提示中要求按表翻译（见 test_translation_rules / build_prompt）
        assert db.scalars(select(SubtitleVersion)).one().generation_metadata.get("glossary") is True


def test_language_locked_after_two_agreeing_segments(client):
    job_id = _start(client)
    sent_lang = []

    class LangFake(Fake):
        def handler(self, req):
            if req.url.path.endswith("/audio/transcriptions"):
                sent_lang.append(b'name="language"' in req.content)
            return super().handler(req)

    fake = LangFake(asr=lambda d: [{"start": 0.0, "end": min(d, 1.5), "text": "This is plain English speech."}])
    cap = Capture(client, job_id)
    for _ in range(3):
        cap.send(talk(3))
        drive(fake)
    with session_scope() as db:
        assert db.scalars(select(SubtitleVersion)).one().generation_metadata.get("asr_language_locked") == "en"
    assert sent_lang[:2] == [False, False] and sent_lang[-1] is True


def test_prepared_until(client):
    job_id = _start(client)
    Capture(client, job_id).send(talk(12))
    client.post(f"/api/v1/jobs/{job_id}/playback", json={"position_ms": 1_000, "rate": 1.0, "epoch": 0})
    assert _status(client, job_id)["progress"]["prepared_until_ms"] is None  # 还没处理
    drive(Fake())
    p = _status(client, job_id)["progress"]["prepared_until_ms"]
    assert p is not None and p >= 8_000
    client.post(f"/api/v1/jobs/{job_id}/playback", json={"position_ms": 60_000, "rate": 1.0, "epoch": 0})
    assert _status(client, job_id)["progress"]["prepared_until_ms"] is None  # 拖到没处理的地方


def test_two_jobs_take_turns(client):
    from tests.conftest import new_client

    job_a = _start(client)
    other = new_client(client.app)
    login(other, "other@example.com")
    profiles = _profiles(other)
    job_b = _job(other, _video(other, "bbbbbbbbbbb"), profiles, key="key-audio-002")
    worker.process_one("w1")
    Capture(client, job_a).send(talk(12))
    Capture(other, job_b).send(talk(12))
    plan_once()
    for _ in range(4):
        worker.process_one("w1")  # 不重置等待时间：每个任务安排后下次推后 1 秒，另一个任务得以安排
    with session_scope() as db:
        assert len(set(db.scalars(select(WorkItem.job_id).where(WorkItem.status == "queued")).all())) == 2
    with session_scope() as db:
        first = db.get(WorkItem, E.claim_item(db, "x:s0")).job_id
    with session_scope() as db:
        second = db.get(WorkItem, E.claim_item(db, "x:s1")).job_id
    assert first != second  # 正在做的少的任务先：两个任务轮流


# ---------------- 语音检测 ----------------


def _say(text: str) -> bytes | None:
    if not shutil.which("say"):
        return None
    d = tempfile.mkdtemp()
    p = Path(d) / "s.wav"
    subprocess.run(["say", "-o", str(p), "--data-format=LEI16@16000", text], check=True)
    with wave.open(str(p)) as w:
        return w.readframes(w.getnframes())


def test_bucket_small_rpm_still_refills():
    t, tk, starts, last = 0.0, 0.0, [], None
    while t < 600:
        tk = E.bucket(tk, None if last is None else t - last, 1)
        last = t
        if tk >= 1:
            starts.append(t)
            tk -= 1
        t += 1.0
    assert len(starts) >= 4  # 每分钟 1 次：不会永远卡住
    assert all(b - a > 60 for a, b in zip(starts, starts[1:]))  # 任意 60 秒内不超过 1 次


def test_term_in_whole_words():
    assert T.term_in("ai", "we maintain ai systems") and not T.term_in("ai", "we maintain systems")
    assert T.term_in("英伟达", "这是英伟达的芯片")


def test_split_lines_at_real_sentence_ends():
    from vco.adapters.asr import Segment as S

    out = E.split_lines([S(0.0, 6.0, "Can you speak to that? Or are you referring to"), S(6.0, 9.0, "Mr. Smith went to the U.S. Army base."), S(9.0, 11.0, "It cost $17,449.40, so."), S(11.0, 13.0, "你好。我们走吧！好")])
    assert [x.text for x in out] == ["Can you speak to that?", "Or are you referring to", "Mr. Smith went to the U.S. Army base.", "It cost $17,449.40, so.", "你好。", "我们走吧！好"]
    assert out[0].start_s == 0.0 and out[1].end_s == 6.0 and 0 < out[0].end_s == out[1].start_s < 6.0  # 时间按文字长度分配，首尾不变


def test_split_lines_makes_first_sentence_translatable(client):
    job_id = _start(client)
    fake = Fake(asr=lambda d: [{"start": 0.0, "end": min(d, 2.5), "text": "Can you speak to that? Or are you referring to"}])
    Capture(client, job_id).send(talk(3))
    drive(fake)
    with session_scope() as db:
        rows = db.execute(select(TranslatedCue.source_text, TranslatedCue.target_text).where(TranslatedCue.finalized.is_(True))).all()
    assert ("Can you speak to that?", "译Can you speak to that?") in rows  # 前一句不用等后半句说完


def test_rewind_across_silence_costs_nothing(client):
    job_id = _start(client)
    cap = Capture(client, job_id)
    cap.send(speech([(5.0, True), (0.5, False), (4.0, False), (5.0, True), (0.5, False)]))  # 中间 4 秒确认静音
    fake = Fake()
    drive(fake)
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(AsrSegment).where(AsrSegment.status == "silent")) >= 1
    n = len(fake.asr_calls)
    cap.seek(3_000)  # 回退到 3 秒处：新段的切点与第一次不同，会跨过静音处
    cap.send(speech([(2.0, True), (0.5, False), (4.0, False), (5.0, True), (0.5, False)]))
    client.post(f"/api/v1/jobs/{job_id}/playback", json={"position_ms": 3_000, "rate": 1.0, "epoch": 1})
    drive(fake)
    assert len(fake.asr_calls) == n  # 不再识别、不再收费


def test_concurrent_items_write_same_version(client):
    import threading
    import time

    job_id = _start(client)
    Capture(client, job_id).send(talk(12))
    plan_once()
    barrier = threading.Barrier(2, timeout=10)

    class Both(Fake):
        def handler(self, req):
            if req.url.path.endswith("/audio/transcriptions"):
                barrier.wait()  # 两段识别同时在调用中
            return super().handler(req)

    fake = Both()
    errs = []

    def slot(name):
        # 与正式执行槽一样：没领到稍等再领（两个执行槽同时领取时，后到的可能领不到，ISS-112）；最多 5 秒
        # 用 Event.wait 而不是 time.sleep：本文件的 _parallel 把 time.sleep 换成了不等待
        end = time.monotonic() + 5
        try:
            while not E.process_item(name, http_factory=fake.factory()):
                assert time.monotonic() < end, f"{name} 5 秒内没领到工作项"
                threading.Event().wait(0.05)
        except Exception as e:  # noqa: BLE001
            errs.append(e)

    ts = [threading.Thread(target=slot, args=(f"w:s{i}",)) for i in range(2)]
    for t in ts:
        t.start()
    for t in ts:
        t.join()
    assert not errs and len(fake.asr_calls) == 2
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(AsrSegment).where(AsrSegment.status == "done")) == 2
    drive(Fake())
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(TranslatedCue).where(TranslatedCue.finalized.is_(True))) >= 2


def test_same_segment_cannot_have_two_active_items(client):
    from sqlalchemy.exc import IntegrityError

    job_id = _start(client)
    Capture(client, job_id).send(talk(3))
    plan_once()
    with session_scope() as db:
        it = db.scalars(select(WorkItem).where(WorkItem.kind == "asr")).first()
        seg_id = it.segment_id
    with pytest.raises(IntegrityError):
        with session_scope() as db:
            db.add(WorkItem(job_id=job_id, kind="asr", segment_id=seg_id))
            db.flush()


def test_sentences_in_flight_not_scheduled_twice(client):
    job_id = _start(client)
    Capture(client, job_id).send(talk(3))
    fake = Fake()
    plan_once()
    E.process_item("w:s0", http_factory=fake.factory())  # 识别完，有了已说完的句子
    plan_once()
    n = len(items("translate"))
    assert n >= 1
    for _ in range(3):
        plan_once()
    assert len(items("translate")) == n  # 正在排队的句子不会再排一次


def test_restart_requeues_item_that_was_never_called(client):
    job_id = _start(client)
    Capture(client, job_id).send(talk(3))
    plan_once()
    with session_scope() as db:
        iid = E.claim_item(db, "dead:s0")  # 领到后、调用前处理程序退出
    with session_scope() as db:
        db.execute(update(WorkItem).values(lease_expires_at=utcnow() - timedelta(seconds=1)))
    plan_once()
    assert db_item_status(iid) == "queued"
    fake = Fake()
    drive(fake)
    assert db_item_status(iid) == "done" and fake.asr_calls


def test_lease_taken_over_during_call_records_usage_but_not_result(client):
    job_id = _start(client)
    Capture(client, job_id).send(talk(3))
    plan_once()

    class Steal(Fake):
        def handler(self, req):
            with session_scope() as db:
                db.execute(update(WorkItem).where(WorkItem.status == "leased").values(lease_owner="other"))
            return super().handler(req)

    E.process_item("w:s0", http_factory=Steal().factory())
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(UsageRecord).where(UsageRecord.operation == "asr")) == 1  # 已发生的调用照记
        assert db.scalar(select(func.count()).select_from(SourceCue)) == 0  # 结果不写入


def test_result_kept_when_job_became_blocked_during_call(client):
    job_id = _start(client)
    Capture(client, job_id).send(talk(3))
    plan_once()

    class Block(Fake):
        def handler(self, req):
            with session_scope() as db:
                db.execute(update(Job).values(status="blocked_configuration", error_code="model.quota_exceeded"))
            return super().handler(req)

    E.process_item("w:s0", http_factory=Block().factory())
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(SourceCue)) >= 1  # 已付费的识别结果保存，不记缺口
        assert db.scalar(select(func.count()).select_from(AsrSegment).where(AsrSegment.status.in_(("unknown", "failed")))) == 0


def test_translation_of_replaced_cue_not_written(client):
    job_id = _start(client)
    Capture(client, job_id).send(talk(3))
    fake = Fake()
    plan_once()
    E.process_item("w:s0", http_factory=fake.factory())
    plan_once()

    class Replace(Fake):
        def handler(self, req):
            if req.url.path.endswith("/chat/completions"):
                with session_scope() as db:  # 翻译期间这一行被更完整的句子替换掉
                    db.execute(SourceCue.__table__.delete())
            return super().handler(req)

    E.process_item("w:s1", http_factory=Replace().factory())
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(TranslatedCue)) == 0


def test_only_definitely_unprocessed_failures_are_retried(client):
    job_id = _start(client, duration_ms=3_000)
    Capture(client, job_id).send(talk(3))
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "ended"})
    fake = Fake(asr_plan=[httpx.Response(500)] * 3)  # 500：服务可能已处理，不自动重试
    plan_once()
    E.process_item("w1:s0", http_factory=fake.factory())
    assert len(fake.asr_calls) == 1  # 请求内也不再发（PLAN-015-v1-A3）
    assert items("asr")[0][2] == "unknown" and items("asr")[0][6] == 0  # 结果未知：记为缺口、不重做


def test_connect_error_is_retried(client):
    job_id = _start(client, duration_ms=3_000)
    Capture(client, job_id).send(talk(3))
    plan_once()

    class Down(Fake):
        n = 0

        def handler(self, req):
            if req.url.path.endswith("/audio/transcriptions") and Down.n < 3:
                Down.n += 1
                raise httpx.ConnectError("refused", request=req)
            return super().handler(req)

    E.process_item("w1:s0", http_factory=Down().factory())
    assert items("asr")[0][2] == "queued" and items("asr")[0][6] == 1  # 连不上：请求没有发出，稍后重试


def test_drain_ends_after_too_many_rate_limits(client):
    job_id = _start(client)
    Capture(client, job_id).send(talk(3))
    plan_once()
    client.post(f"/api/v1/jobs/{job_id}/cancel")
    with session_scope() as db:
        v = db.scalars(select(SubtitleVersion)).one()
        v.generation_metadata = {**(v.generation_metadata or {}), "asr_rate_limited": 8}
    fake = Fake(asr_plan=[httpx.Response(429)])
    plan_once()
    E.process_item("w1:s0", http_factory=fake.factory())
    with session_scope() as db:
        assert (db.get(Job, job_id).capture or {}).get("drain") is False  # 收尾不再空等


# ---------------- F07.3 关键场景在并行方式下 ----------------


def test_parallel_no_audio_fails(client):
    job_id = _start(client)
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "user"})
    drive(Fake())
    j = _status(client, job_id)
    assert j["status"] == "failed" and j["error_code"] == "capture.no_audio"


def test_parallel_lost_capture_ends_partial(client):
    job_id = _start(client)
    Capture(client, job_id).send(talk(3))
    drive(Fake())
    with session_scope() as db:
        job = db.get(Job, job_id)
        job.capture = {**(job.capture or {}), "seen": (utcnow() - timedelta(seconds=A.LOST_S + 5)).isoformat()}
    drive(Fake())
    with session_scope() as db:
        assert (db.get(Job, job_id).capture or {}).get("reason") == "lost"
    assert _status(client, job_id)["status"] in ("partial", "completed")


def test_parallel_drain_without_translation_config_stops(client):
    job_id = _start(client)
    Capture(client, job_id).send(talk(3))
    client.post(f"/api/v1/jobs/{job_id}/cancel")
    with session_scope() as db:
        db.execute(update(ModelProfile).where(ModelProfile.purpose == "translation").values(capabilities={}))
    drive(Fake())
    with session_scope() as db:
        job = db.get(Job, job_id)
        assert job.status == "cancelled" and not (job.capture or {}).get("drain")
        assert db.scalar(select(func.count()).select_from(WorkItem).where(WorkItem.status.in_(E.ACTIVE))) == 0


def test_parallel_whole_video_auto_completes(client):
    job_id = _start(client, duration_ms=6_000)
    Capture(client, job_id).send(talk(6))  # 不发“采集结束”（循环播放的视频）
    drive(Fake())
    assert _status(client, job_id)["status"] == "completed"


def test_detected_language_is_the_most_spoken_not_the_last(client):
    # F10.2 / ISS-065：原来只记最后一段认出的语言（例：讲日语的视频最后一段被认成威尔士语）；改为按说话时长累计，记最多的
    job_id = _start(client)
    langs = iter(["english", "english", "welsh"])

    class MixFake(Fake):
        def handler(self, req):
            r = super().handler(req)
            if req.url.path.endswith("/audio/transcriptions"):
                body = json.loads(r.content)
                body["language"] = next(langs)
                return httpx.Response(200, json=body)
            return r

    fake = MixFake(asr=lambda d: [{"start": 0.0, "end": min(d, 1.5), "text": "Some words spoken here."}])
    cap = Capture(client, job_id)
    for _ in range(3):
        cap.send(talk(3))
        drive(fake)
    with session_scope() as db:
        meta = db.scalars(select(SubtitleVersion)).one().generation_metadata
    assert meta["asr_language"] == "english" and set(meta["asr_language_ms"]) == {"english", "welsh"}
    assert meta["asr_language_ms"]["english"] > meta["asr_language_ms"]["welsh"] > 0


def test_misaligned_batch_not_written_in_streaming_engine(client):
    """ISS-132（PLAN-012-v1，独立审查低-7）：流式字幕引擎里模型漏一句、后面整体错开时，错开的译文不写进字幕，小批重新请求后各句对得上。"""
    job_id = _start(client)

    class ShiftFake(Fake):
        def handler(self, req):
            if req.url.path.endswith("/chat/completions"):
                data = json.loads(json.loads(req.content)["messages"][-1]["content"])
                items = data["items"]
                self.tr_calls.append(data)
                out = []
                for j, it in enumerate(items):
                    used = items[j + 1] if len(self.tr_calls) == 1 and j >= 1 and j + 1 < len(items) else it
                    if len(self.tr_calls) == 1 and j >= 1 and j + 1 >= len(items):
                        continue  # 漏了一句
                    out.append({"id": it["id"], "head": it["text"][:8], "text": "译" + used["text"], "tail": used["text"][-6:]})
                return httpx.Response(200, json={"choices": [{"message": {"content": json.dumps({"items": out}, ensure_ascii=False)}}], "usage": {"prompt_tokens": 10, "completion_tokens": 8}})
            return super().handler(req)

    fake = ShiftFake(asr=lambda d: [{"start": 0.0, "end": 0.9, "text": "Alpha one starts here."}, {"start": 1.0, "end": 1.9, "text": "Bravo two follows next."}, {"start": 2.0, "end": min(d, 2.9), "text": "Charlie three ends it."}])
    cap = Capture(client, job_id)
    cap.send(talk(3))
    drive(fake)
    with session_scope() as db:
        rows = db.execute(select(TranslatedCue.source_text, TranslatedCue.target_text)).all()
        meta = db.scalars(select(SubtitleVersion)).one().generation_metadata
    assert rows and all(t in ("", "译" + s) for s, t in rows)  # 绝不写错开的译文
    assert any(t == "译" + s for s, t in rows if s.startswith("Bravo"))  # 重新请求后补上
    assert meta.get("misaligned", 0) >= 1 and len(fake.tr_calls[0]["items"]) >= 3


# 语音检测切段（原 test_vad_choose_cut_rules、test_vad_sends_speech_and_skips_tone、test_vad_unavailable_falls_back_to_energy）：
# ISS-181 S3 起在插件里做，见 apps/extension/src/segment/（rules.test.ts 与原后端 400 组结果核对、vad.test.ts 说话概率与原后端一致）；
# 插件跑不了语音检测时开始前就提示“不支持”、不建任务（S3-Q4），不再有按音量切段的退路
