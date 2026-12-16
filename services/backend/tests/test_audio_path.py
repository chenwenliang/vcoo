"""F07.3 录音路径：上传与采集结束接口、按段处理与识别、时间换算、分句翻译、结束、停止后处理完、异常。

ISS-181 S3 起插件切段、一段一段地上传（POST /audio-segments）：本文件的 Capture 用 tests/s3_plugin.py 代替插件切段
（沿用 S3 以前后端按音量切段的规则，原有测试的预期不变）；按段上传的检查见 test_iss181_s3_upload.py，切段规则见插件单元测试。

M4.1 起在流式字幕引擎（S2a）上运行（原来的逐步处理方式已删除）；引擎本身的规则见 test_engine.py。
模型调用用 httpx.MockTransport 模拟（不访问外部服务）；真实识别测试另见 docs/m2/F07.3。
"""

from __future__ import annotations

import base64
import hashlib
import json
import math
import struct
from datetime import timedelta
from pathlib import Path

import httpx
import pytest
from sqlalchemy import func, select, update

from tests import s3_plugin as P
from tests.conftest import login, new_client
from vco.app.audio import SAMPLE_RATE, audio_dir
from vco.app.common import utcnow
from vco.db import session_scope
from vco.domain import audio_rules as R
from vco.config import get_settings
from vco.models import AsrSegment, Job, JobChunk, ModelProfile, ProviderBudget, SourceCue, SubtitleVersion, TranslatedCue, UsageRecord, WorkItem
from vco.worker import audio as A
from vco.worker import engine as E
from vco.worker import main as worker

TONE = 6000  # 有声音的振幅


def pcm(seconds: float, loud: bool = True) -> bytes:
    n = int(seconds * SAMPLE_RATE)
    if not loud:
        return b"\0\0" * n
    return b"".join(struct.pack("<h", int(TONE * math.sin(2 * math.pi * 220 * i / SAMPLE_RATE))) for i in range(n))


def speech(pattern: list[tuple[float, bool]]) -> bytes:
    return b"".join(pcm(s, loud) for s, loud in pattern)


class Fake:
    """识别：每段声音按 asr(seconds) 返回逐段结果；翻译：译+原文。可按调用次数注入错误。"""

    def __init__(self, asr=None, asr_plan=None):
        self.asr_calls: list[float] = []
        self.tr_calls: list[list[dict]] = []
        self.asr = asr or (lambda d: [{"start": 0.0, "end": min(d, 1.5), "text": "Hello there."}])
        self.asr_plan = list(asr_plan or [])

    def handler(self, req: httpx.Request) -> httpx.Response:
        if req.url.path.endswith("/audio/transcriptions"):
            from vco.adapters.asr import audio_seconds

            d = audio_seconds(req.content) or 0.0
            self.asr_calls.append(d)
            action = self.asr_plan.pop(0) if self.asr_plan else None
            if isinstance(action, httpx.Response):
                return action
            if action == "timeout":
                raise httpx.ReadTimeout("t", request=req)
            return httpx.Response(200, json={"text": "", "language": "english", "segments": self.asr(d)})
        body = json.loads(req.content)
        items = json.loads(body["messages"][-1]["content"])["items"]
        self.tr_calls.append(items)
        content = json.dumps({"items": [{"id": i["id"], "text": "译" + i["text"]} for i in items]}, ensure_ascii=False)
        return httpx.Response(200, json={"choices": [{"message": {"content": content}}], "usage": {"prompt_tokens": 10, "completion_tokens": 8}})

    def factory(self):
        return lambda: httpx.Client(transport=httpx.MockTransport(self.handler))


@pytest.fixture(autouse=True)
def _fast(monkeypatch):
    # 不等真实时间：没有新段就立即视为已说完（插件那边的“没有新声音就切下尾巴”由 s3_plugin.flush_all 在处理前做）
    monkeypatch.setattr(A, "SETTLE_S", 0.0)
    monkeypatch.setattr("vco.adapters.http_call.time.sleep", lambda s: None)  # 适配层内部重试不真的等
    P.LIVE.clear()
    yield
    P.LIVE.clear()


def _profiles(client, asr_endpoint="https://93.184.216.34/v1", asr_ok=True):
    t = client.post("/api/v1/model-profiles", json={"purpose": "translation", "protocol": "openai_compatible", "endpoint": "https://93.184.216.34/v1", "model": "m-translate", "api_key": "sk-test-key-0000"}).json()["id"]
    a = client.post("/api/v1/model-profiles", json={"purpose": "asr", "protocol": "openai_compatible", "endpoint": asr_endpoint, "model": "whisper-1", "api_key": "sk-test-key-1111"}).json()["id"]
    with session_scope() as db:
        db.execute(update(ModelProfile).where(ModelProfile.id == t).values(capabilities={"translate": "supported"}))
        if asr_ok:
            db.execute(update(ModelProfile).where(ModelProfile.id == a).values(capabilities={"asr_timestamps": "supported"}))
    return t, a


def _video(client, vid="aaaaaaaaaaa", duration_ms=600_000):
    return client.post("/api/v1/videos/resolve", json={"platform": "youtube", "platform_video_id": vid, "duration_ms": duration_ms}).json()["video"]["id"]


def _job(client, vid, profiles, key="key-audio-001"):
    t, a = profiles
    body = {"video_id": vid, "target_language": "zh-Hans", "domain": {"id": "general"}, "source_path": "audio", "audio_upload": "segments", "audio_upload": "segments", "translation_profile_id": t, "asr_profile_id": a, "video_meta": {"title": "Demo"}}
    r = client.post("/api/v1/jobs", json=body, headers={"Idempotency-Key": key})
    assert r.status_code == 201, r.text
    return r.json()["job"]["id"]


class Capture:
    """模拟插件：每 1 秒一块交给“测试用插件切段”（tests/s3_plugin.py），切好一段就按新方式上传；时间点在每块开头。
    同一段号里帧号连续的声音尾巴先留着，处理程序运行前（drive / _run / _step）全部切下（原来后端“没有新声音就切下”）"""

    def __init__(self, client, job_id, media_ms=0, rate=1.0, epoch=0, frame=48_000):
        self.client, self.job_id, self.media, self.rate, self.epoch, self.frame, self.seq = client, job_id, media_ms, rate, epoch, frame, 0
        self.stream: P.Stream | None = None
        audio = client.get(f"/api/v1/jobs/{job_id}").json().get("audio") or {}
        self.min_s = audio.get("min_seg_s", 2.0)

    def _seq(self) -> int:
        self.seq += 1
        return self.seq - 1

    def _post(self, body):
        return self.client.post(f"/api/v1/jobs/{self.job_id}/audio-segments", json=body)

    def send(self, data: bytes, anchors=True, flush=False, **over):
        """返回这次切下、上传的各段的回答。尾巴留到之后；flush：传完就把尾巴也切下（相当于播放停住后插件切下尾巴）"""
        source = over.get("source", "c")
        st = self.stream
        if st is None or st.epoch != self.epoch or st.end != self.frame or st.source != source or st.over != over:
            if st is not None:
                st.cut(True)
            st = self.stream = P.Stream(self._post, self.epoch, self.frame, [], source, self.min_s, self._seq, over)
            P.LIVE.append(st)
        before = len(st.responses)
        for i in range(0, len(data), 2 * SAMPLE_RATE):
            part = data[i : i + 2 * SAMPLE_RATE]
            st.push(part, [{"f": self.frame, "m": round(self.media), "r": self.rate}] if anchors else [])
            n = len(part) // 2
            self.frame += n
            self.media += n * 1000 / SAMPLE_RATE * self.rate
        if flush:
            st.cut(True)
        return st.responses[before:]

    def flush(self):
        if self.stream is not None:
            self.stream.cut(True)
            return self.stream.responses
        return []

    def seek(self, media_ms, rate=None):
        if self.stream is not None:
            self.stream.cut(True)  # 换段：手上的声音属于旧段
        self.epoch += 1
        self.media = media_ms
        if rate is not None:
            self.rate = rate
        self.frame += SAMPLE_RATE // 2  # 拖动期间音频时钟继续走


def _wake():
    """忽略所有等待（任务的 run_after、工作项的 not_before、服务限额的暂停）"""
    with session_scope() as db:
        db.execute(update(Job).values(run_after=utcnow() - timedelta(seconds=1)))
        db.execute(update(WorkItem).values(not_before=None))
        db.execute(update(ProviderBudget).values(paused_until=None, tokens=100.0))


def drive(fake: Fake, limit=400, wake=True):
    """安排一次、执行一项，交替进行，直到都没有事做"""
    for _ in range(limit):
        P.flush_all()
        if wake:
            _wake()
        a = worker.process_one("w1", http_factory=fake.factory())
        b = E.process_item("w1:s0", http_factory=fake.factory())
        if not a and not b:
            return


def _run(fake: Fake, limit=400):
    """一直处理到没有可做的事（忽略等待）"""
    drive(fake, limit)


def _step(fake: Fake) -> None:
    """做一步（不忽略等待）：安排一次、执行一项"""
    P.flush_all()
    worker.process_one("w1", http_factory=fake.factory())
    E.process_item("w1:s0", http_factory=fake.factory())


def _status(client, job_id):
    return client.get(f"/api/v1/jobs/{job_id}").json()


def _start(client, duration_ms=600_000, asr_endpoint="https://93.184.216.34/v1"):
    login(client)
    profiles = _profiles(client, asr_endpoint)
    job_id = _job(client, _video(client, duration_ms=duration_ms), profiles)
    worker.process_one("w1")
    assert _status(client, job_id)["status"] == "awaiting_capture"
    return job_id


# ---------------- 纯规则 ----------------


# 切段规则（原 test_choose_cut_pause_max_and_flush）：S3 起在插件里，见 apps/extension/src/segment/rules.test.ts（与原后端 400 组结果核对）


def test_media_ms_rate_and_latency():
    anchors = [{"f": 1000, "m": 5000, "r": 1.0}, {"f": 1000 + SAMPLE_RATE, "m": 20_000, "r": 2.0}]
    assert R.media_ms(anchors, 1000) == 5000 - R.LATENCY_MS
    assert R.media_ms(anchors, 1000 + SAMPLE_RATE // 2) == 5500 - R.LATENCY_MS
    assert R.media_ms(anchors, 1000 + SAMPLE_RATE * 2) == 22_000 - R.LATENCY_MS  # 2 倍速：1 秒声音 = 2 秒视频
    assert R.media_ms(anchors, 0) == max(0, 5000 - 62 - R.LATENCY_MS)  # 第一个时间点之前：向前推算


# ---------------- 上传接口 ----------------


def test_upload_rules(client, app):
    """采集结束接口：别人的任务同“没有”、结束后不再接收、重复结束无副作用。
    按段上传本身的检查（重复、冲突、格式、长度、时间点、重叠、每分钟上限）S3 起见 test_iss181_s3_upload.py"""
    job_id = _start(client)
    cap = Capture(client, job_id)
    r = cap.send(pcm(1.0), flush=True)[0]
    assert r.status_code == 200 and r.json()["accepted"] is True
    other_client = new_client(app)
    login(other_client, "other@example.com")
    assert other_client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "user"}).status_code == 404
    assert client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "closed"}).status_code == 200
    assert client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "user"}).status_code == 200
    with session_scope() as db:
        assert db.get(Job, job_id).capture["reason"] == "closed"
    r = cap.send(pcm(1.0), flush=True)[0]
    assert r.status_code == 409 and r.json()["code"] == "audio.not_accepting"
    assert client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "bogus"}).status_code == 422


def test_upload_rate_limit_and_human_job(client):
    job_id = _start(client)
    cap = Capture(client, job_id)
    rs = cap.send(speech([(2.5, True), (0.5, False)] * 51), flush=True)  # 一分钟内 153 秒声音（每段 3 秒）
    assert all(r.status_code == 200 for r in rs[:50])
    assert rs[50].status_code == 429 and rs[50].json()["code"] == "audio.rate_limited"
    # 人工字幕任务不接收声音
    with session_scope() as db:
        db.execute(update(Job).values(status="cancelled"))
    vid = _video(client, "bbbbbbbbbbb")
    t = client.post("/api/v1/jobs", json={"video_id": vid, "target_language": "zh-Hans", "domain": {"id": "general"}, "source_path": "human_caption"}, headers={"Idempotency-Key": "key-human-xyz"}).json()["job"]["id"]
    r = client.post(f"/api/v1/jobs/{t}/audio-segments", json={"epoch": 0, "seq": 0, "source": "c", "start_frame": 0, "end_frame": 16000, "format": "silent", "anchors": [{"f": 0, "m": 0, "r": 1.0}]})
    assert r.status_code == 409 and r.json()["code"] == "audio.not_accepting"


# ---------------- 处理流程 ----------------


def test_happy_path_times_translation_and_cleanup(client):
    job_id = _start(client, duration_ms=8_000)
    cap = Capture(client, job_id, media_ms=0)
    # 约 2.5 秒说话 + 0.5 秒停顿，重复，共 8 秒
    cap.send(speech([(2.5, True), (0.5, False), (2.5, True), (0.5, False), (2.0, True)]), flush=True)  # 播完：插件把尾巴也切下传来
    j = _status(client, job_id)
    assert j["status"] == "running" and j["progress"]["received_ms"] == 8000
    fake = Fake(asr=lambda d: [{"start": 0.1, "end": min(d, 2.4), "text": "Hello there, my friend."}])
    _run(fake)
    assert _status(client, job_id)["status"] == "completed"  # 整段 8 秒都处理完且没有缺口：不等“播完”信号就自动完成
    assert client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "ended"}).status_code == 200
    _run(fake)
    j = _status(client, job_id)
    assert j["status"] == "completed", j
    assert 2 <= len(fake.asr_calls) <= 4 and all(1.9 <= d <= 10.0 for d in fake.asr_calls)
    snap = client.get(f"/api/v1/jobs/{job_id}/snapshot").json()
    first = snap["cues"][0]
    assert first["start_ms"] == 100 - R.LATENCY_MS + 0 and first["target_text"].startswith("译Hello there")  # 帧 → 视频时间，扣 80 毫秒
    assert all(c["epoch"] == 0 and c["finalized"] and c["sentence_id"] for c in snap["cues"])
    assert j["progress"]["done"] == len({c["sentence_id"] for c in snap["cues"]})
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(UsageRecord).where(UsageRecord.operation == "asr", UsageRecord.audio_ms > 0)) == len(fake.asr_calls)
        # F10.9：识别记录带上模型与地址域名（参考花费按它们查价格）
        assert {(r.model, r.endpoint_host) for r in db.scalars(select(UsageRecord).where(UsageRecord.operation == "asr"))} == {("whisper-1", "93.184.216.34")}
        assert db.scalars(select(SubtitleVersion)).one().status == "complete"
    assert not audio_dir(job_id).exists()  # 临时声音已删除


def test_silence_not_sent_and_two_x_rate(client):
    job_id = _start(client)
    cap = Capture(client, job_id, media_ms=30_000, rate=2.0)
    cap.send(pcm(3.0, loud=False))  # 全静音：不送识别
    cap.send(speech([(2.0, True), (0.5, False)]))
    fake = Fake(asr=lambda d: [{"start": 1.0, "end": 1.8, "text": "Fast speech."}])
    # 告诉后台正看到第 30 秒（流式字幕引擎只处理观看位置往后 30 秒以内的声音；M4.1 改到引擎上时补上）
    client.post(f"/api/v1/jobs/{job_id}/playback", json={"position_ms": 30_000, "rate": 2.0, "epoch": 0})
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "user"})
    _run(fake)
    assert len(fake.asr_calls) == 1
    snap = client.get(f"/api/v1/jobs/{job_id}/snapshot").json()
    # 2 倍速：声音 1 秒 = 视频 2 秒。说话从声音第 3 秒开始，送识别时保留其前 0.1 秒；识别结果在送去的声音的 1.0 秒处
    assert snap["cues"][0]["start_ms"] == 30_000 + round((3.0 - 0.1 + 1.0) * 2000) - R.LATENCY_MS
    assert _status(client, job_id)["status"] == "partial"  # 没看完整片


def test_seek_new_epoch_and_covered_range_not_retranscribed(client):
    job_id = _start(client)
    cap = Capture(client, job_id, media_ms=0)
    cap.send(speech([(2.5, True), (0.5, False)]))
    fake = Fake(asr=lambda d: [{"start": 0.0, "end": 2.4, "text": "First part."}])
    _run(fake)
    cap.seek(60_000)  # 拖到 1 分钟处
    cap.send(speech([(2.5, True), (0.5, False)]))
    _run(fake)
    cap.seek(0)  # 拖回开头重看：这段已识别过，不再花钱
    cap.send(speech([(2.5, True), (0.5, False)]))
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "navigate"})
    _run(fake)
    assert len(fake.asr_calls) == 2
    snap = client.get(f"/api/v1/jobs/{job_id}/snapshot").json()
    assert sorted((c["epoch"], c["start_ms"]) for c in snap["cues"]) == [(0, 0), (1, 60_000 - R.LATENCY_MS)]
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(AsrSegment).where(AsrSegment.status == "covered")) == 1
    assert _status(client, job_id)["status"] == "partial"


def test_sentence_not_split_across_segments(client, monkeypatch):
    """一句话被切成两段识别：等后一段到了再整句翻译"""
    monkeypatch.setattr(A, "SETTLE_S", 60.0)
    job_id = _start(client)
    cap = Capture(client, job_id)
    texts = iter(["So what we found", "was really surprising."])
    fake = Fake(asr=lambda d: [{"start": 0.0, "end": min(d, 2.2), "text": next(texts)}])
    cap.send(speech([(2.4, True), (0.6, False)]))
    _run(fake)
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(TranslatedCue)) == 0  # 第一段没说完：不翻译
    cap.send(speech([(2.4, True), (0.6, False)]))
    _run(fake)
    snap = client.get(f"/api/v1/jobs/{job_id}/snapshot").json()
    assert len(snap["cues"]) == 2 and snap["cues"][0]["sentence_id"] == snap["cues"][1]["sentence_id"]
    assert len(fake.tr_calls) == 1 and fake.tr_calls[0][0]["text"] == "So what we found was really surprising."


def test_cancel_drains_received_audio(client):
    job_id = _start(client)
    cap = Capture(client, job_id)
    cap.send(speech([(2.5, True), (0.5, False), (2.5, True), (0.5, False)]))
    r = client.post(f"/api/v1/jobs/{job_id}/cancel")
    assert r.json()["status"] == "cancelled"
    assert cap.send(pcm(1.0), flush=True)[0].json()["code"] == "audio.not_accepting"
    fake = Fake()
    _run(fake)
    assert len(fake.asr_calls) == 2 and len(fake.tr_calls) >= 1
    with session_scope() as db:
        job = db.get(Job, job_id)
        assert job.status == "cancelled" and job.capture["drain"] is False
        assert db.scalar(select(func.count()).select_from(TranslatedCue)) == 2
        assert db.scalars(select(SubtitleVersion)).one().status == "partial"
    assert not audio_dir(job_id).exists()


def test_asr_timeout_marks_gap_not_retried(client):
    job_id = _start(client)
    cap = Capture(client, job_id)
    cap.send(speech([(2.5, True), (0.5, False), (2.5, True), (0.5, False)]))
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "ended"})
    fake = Fake(asr_plan=["timeout"])
    _run(fake)
    assert len(fake.asr_calls) == 2  # 超时那段不重做
    with session_scope() as db:
        assert [s.status for s in db.scalars(select(AsrSegment).order_by(AsrSegment.id)) if s.status != "silent"] == ["unknown", "done"]
        assert db.scalar(select(UsageRecord.outcome).where(UsageRecord.operation == "asr").order_by(UsageRecord.id).limit(1)) == "unknown"
    assert _status(client, job_id)["status"] == "partial"


def test_asr_rate_limited_waits_then_retries_same_segment(client):
    job_id = _start(client)
    cap = Capture(client, job_id)
    cap.send(speech([(2.5, True), (0.5, False)]))
    fake = Fake(asr_plan=[httpx.Response(429, headers={"retry-after": "7"})])
    _step(fake)
    with session_scope() as db:
        assert db.scalars(select(ProviderBudget)).one().paused_until > utcnow() + timedelta(seconds=5)  # 按要求等待
        it = db.scalars(select(WorkItem).where(WorkItem.kind == "asr").order_by(WorkItem.id)).first()
        assert it.status == "queued" and db.get(AsrSegment, it.segment_id).attempts == 0  # 同一段之后重试
    assert _status(client, job_id)["rate_limited"] is True
    assert not E.process_item("w1:s0", http_factory=fake.factory())  # 等待期内不调用
    cap.send(pcm(0.5, loud=False))  # 新声音不提前叫醒
    worker.process_one("w1", http_factory=fake.factory())
    assert not E.process_item("w1:s0", http_factory=fake.factory())
    assert len(fake.asr_calls) == 1
    _run(fake)
    assert len(fake.asr_calls) == 2
    with session_scope() as db:
        assert db.scalars(select(AsrSegment).order_by(AsrSegment.id)).first().status == "done"
    assert any(e for e in client.get(f"/api/v1/jobs/{job_id}/snapshot").json()["cues"])


def test_asr_bad_response_marks_gap(client):
    job_id = _start(client)
    cap = Capture(client, job_id)
    cap.send(speech([(2.5, True), (0.5, False)]))
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "user"})
    fake = Fake(asr=lambda d: [{"start": d + 3, "end": d + 5, "text": "Out of range."}])  # 开始时间超出这段声音
    _run(fake)
    with session_scope() as db:
        assert db.scalars(select(AsrSegment).where(AsrSegment.status != "silent")).one().status == "failed"
        assert db.scalar(select(func.count()).select_from(SourceCue)) == 0  # 不写猜测文字
    assert _status(client, job_id)["status"] == "partial"


def test_asr_auth_failed_blocks_and_stops_accepting(client):
    job_id = _start(client)
    cap = Capture(client, job_id)
    cap.send(speech([(2.5, True), (0.5, False)]))
    fake = Fake(asr_plan=[httpx.Response(401, json={"error": "bad key"})])
    _run(fake)
    j = _status(client, job_id)
    assert j["status"] == "blocked_configuration" and j["error_code"] == "model.auth_failed"
    assert j["error_purpose"] == "asr"  # 面板据此写“语音识别服务…”（ISS-051）
    assert cap.send(pcm(1.0), flush=True)[0].json()["code"] == "audio.not_accepting"
    # 修好后继续：这段没被处理，可以重试
    assert client.post(f"/api/v1/jobs/{job_id}/resume").status_code == 200
    _run(fake)
    j = _status(client, job_id)
    assert j["status"] == "running" and j["error_purpose"] is None
    assert len(fake.asr_calls) == 2


def test_missing_asr_config_blocks_at_start(client):
    login(client)
    t, a = _profiles(client, asr_ok=False)
    job_id = _job(client, _video(client), (t, a))
    worker.process_one("w1")
    j = _status(client, job_id)
    assert j["status"] == "blocked_configuration" and j["error_code"] == "configuration.capability_unverified"


def test_groq_segments_at_least_six_seconds(client):
    job_id = _start(client, asr_endpoint="https://93.184.216.35/openai/v1")
    with session_scope() as db:
        db.execute(update(ModelProfile).where(ModelProfile.purpose == "asr").values(endpoint="https://api.groq.com/openai/v1"))
    cap = Capture(client, job_id)
    cap.send(speech([(2.5, True), (0.5, False)] * 4))
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "user"})
    fake = Fake()
    _run(fake)
    assert fake.asr_calls and all(d >= 5.9 for d in fake.asr_calls[:-1])


def test_lost_capture_and_no_audio(client):
    job_id = _start(client)
    # 一点声音都没收到就关页：失败（没有收到声音），不花钱
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "closed"})
    fake = Fake()
    _run(fake)
    j = _status(client, job_id)
    assert j["status"] == "failed" and j["error_code"] == "capture.no_audio" and not fake.asr_calls
    # 有声音，之后 5 分钟既没有声音也没有心跳：视为采集结束，部分
    with session_scope() as db:
        db.execute(update(Job).values(status="cancelled"))
    vid = _video(client, "ccccccccccc")
    with session_scope() as db:
        t = db.scalar(select(ModelProfile.id).where(ModelProfile.purpose == "translation"))
        a = db.scalar(select(ModelProfile.id).where(ModelProfile.purpose == "asr"))
    job2 = _job(client, vid, (t, a), key="key-audio-002")
    worker.process_one("w1")
    Capture(client, job2).send(speech([(2.5, True), (0.5, False)]))
    _run(fake)
    assert _status(client, job2)["status"] == "running"
    # 心跳（播放位置）让任务保持
    client.post(f"/api/v1/jobs/{job2}/playback", json={"position_ms": 3000, "rate": 1.0, "epoch": 1})
    with session_scope() as db:
        assert db.get(Job, job2).capture["seen"]
        j2 = db.get(Job, job2)
        j2.capture = {**j2.capture, "seen": (utcnow() - timedelta(seconds=A.LOST_S + 5)).isoformat()}
    _run(fake)
    with session_scope() as db:
        assert db.get(Job, job2).capture["reason"] == "lost"
    assert _status(client, job2)["status"] == "partial"


def test_progress_reports_received_audio(client):
    job_id = _start(client)
    Capture(client, job_id).send(speech([(2.5, True), (0.5, False)]), flush=True)
    j = _status(client, job_id)
    assert j["progress"] == {"done": 0, "total": 0, "failed": 0, "refused": 0, "received_ms": 3000, "prepared_until_ms": None, "prepared_from_ms": None}  # S2a：当前位置还没准备好（S2b 加起点）
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(JobChunk)) == 2  # 插件切成 2 段（按停顿），一段一行（S3）
    assert len(list(Path(audio_dir(job_id)).iterdir())) == 1  # 第 2 段是末尾 0.5 秒停顿：静音段，不带声音文件
    with session_scope() as db:
        db.execute(update(Job).values(run_after=utcnow() + timedelta(seconds=1)))  # 每秒排下一次处理：不是限流
    assert _status(client, job_id)["rate_limited"] is False


def test_resume_picks_up_profile_configured_later(client):
    """开始时没有识别配置 → 需要处理；之后配好再恢复：改用新的配置继续（F07.3“配置好后继续”）"""
    login(client)
    t = client.post("/api/v1/model-profiles", json={"purpose": "translation", "protocol": "openai_compatible", "endpoint": "https://93.184.216.34/v1", "model": "m-translate", "api_key": "sk-test-key-0000"}).json()["id"]
    with session_scope() as db:
        db.execute(update(ModelProfile).values(capabilities={"translate": "supported"}))
    vid = _video(client)
    r = client.post("/api/v1/jobs", json={"video_id": vid, "target_language": "zh-Hans", "domain": {"id": "general"}, "source_path": "audio", "audio_upload": "segments", "translation_profile_id": t}, headers={"Idempotency-Key": "key-audio-resume"})
    job_id = r.json()["job"]["id"]
    worker.process_one("w1")
    j = _status(client, job_id)
    assert j["status"] == "blocked_configuration" and j["error_code"] == "configuration.asr_missing"
    a = client.post("/api/v1/model-profiles", json={"purpose": "asr", "protocol": "openai_compatible", "endpoint": "https://93.184.216.34/v1", "model": "whisper-1", "api_key": "sk-test-key-1111"}).json()["id"]
    with session_scope() as db:
        db.execute(update(ModelProfile).where(ModelProfile.id == a).values(capabilities={"asr_timestamps": "supported"}))
    assert client.post(f"/api/v1/jobs/{job_id}/resume").json()["status"] == "probing"
    worker.process_one("w1")
    assert _status(client, job_id)["status"] == "awaiting_capture"
    with session_scope() as db:
        assert db.get(Job, job_id).config_snapshot["asr_profile_id"] == a


def test_asr_result_checks_unit():
    from vco.adapters.asr import parse_segments
    from vco.adapters.http_call import CallError

    # 结束时间略超出：截到声音末尾；疑似编出的文字去掉；开始时间越界：整段不合格
    segs = parse_segments({"segments": [{"start": 0.5, "end": 6.4, "text": "a"}, {"start": 1.0, "end": 2.0, "text": "Thank you for watching!", "no_speech_prob": 0.9, "avg_logprob": -1.5}]}, 6.0)
    assert [(s.start_s, s.end_s, s.text) for s in segs] == [(0.5, 6.0, "a")]
    with pytest.raises(CallError):
        parse_segments({"segments": [{"start": 8.0, "end": 9.0, "text": "x"}]}, 6.0)
    with pytest.raises(CallError):
        parse_segments({"segments": [{"start": 2.0, "end": 1.0, "text": "x"}]}, 6.0)
    with pytest.raises(CallError):
        parse_segments({"text": "no segments"}, 6.0)


def test_leading_silence_trimmed_before_asr(client):
    """段首静音不送识别：识别结果的时间加回去掉的部分"""
    job_id = _start(client)
    cap = Capture(client, job_id, media_ms=0)
    cap.send(speech([(1.0, False), (2.0, True), (0.5, False)]))
    fake = Fake(asr=lambda d: [{"start": 0.0, "end": min(d, 1.9), "text": "Starts after silence."}])
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "user"})
    _run(fake)
    assert fake.asr_calls and fake.asr_calls[0] < 2.8  # 静音的那 1 秒没有送去
    snap = client.get(f"/api/v1/jobs/{job_id}/snapshot").json()
    assert abs(snap["cues"][0]["start_ms"] - (1000 - 100 - R.LATENCY_MS)) <= 60  # 说话开始处（保留 0.1 秒）


def test_drain_rate_limited_waits_and_gives_up(client):
    """停止后收尾时翻译一直被限流：每次都按要求等待（不连续重试），超过上限后不再翻译（独立审查 B1）"""
    job_id = _start(client)
    Capture(client, job_id).send(speech([(2.5, True), (0.5, False)]), flush=True)
    client.post(f"/api/v1/jobs/{job_id}/cancel")

    class Limited(Fake):
        def handler(self, req):
            if req.url.path.endswith("/chat/completions"):
                self.tr_calls.append([])
                return httpx.Response(429, json={"error": "slow down"})
            return super().handler(req)

    fake = Limited()
    _run(fake, limit=1)  # 识别第 1 段（之后不推进时间）
    for _ in range(5):  # 不推进时间：等待期内不再调用
        _step(fake)
    assert len(fake.tr_calls) == 1
    with session_scope() as db:
        assert db.scalars(select(ProviderBudget).where(ProviderBudget.paused_until.is_not(None))).first().paused_until > utcnow()
    _run(fake)  # 推进时间：重试到上限后结束收尾
    assert len(fake.tr_calls) == 9
    with session_scope() as db:
        job = db.get(Job, job_id)
        assert job.status == "cancelled" and job.capture["drain"] is False


def test_wait_until_compared_as_time_not_text(client):
    """不同时区写法的等待时间按时刻比较（独立审查 B6）；“现在”由调用方给（C6 起是数据库时间）"""
    from vco.app.audio import waiting

    now = utcnow()
    past_tokyo = (now - timedelta(seconds=30)).astimezone(__import__("zoneinfo").ZoneInfo("Asia/Tokyo")).isoformat()
    assert waiting({"wait_until": past_tokyo}, now) is False
    future_tokyo = (now + timedelta(seconds=30)).astimezone(__import__("zoneinfo").ZoneInfo("Asia/Tokyo")).isoformat()
    assert waiting({"wait_until": future_tokyo}, now) is True
    assert waiting({}, now) is False and waiting({"wait_until": "bad"}, now) is False


def test_wrong_registered_duration_does_not_block_audio(client):
    """视频长度登记错（如片头广告期间取到广告长度）时，正片的声音照常接收（独立审查 B5）"""
    job_id = _start(client, duration_ms=15_000)
    r = Capture(client, job_id, media_ms=600_000).send(pcm(1.0), flush=True)[0]
    assert r.status_code == 200


def test_translation_not_starved_while_audio_keeps_coming(client):
    """识别慢、声音一直进来时，已说完的句子先翻译，不被识别一直排在前面（2026-10-11 浏览器测试发现）"""
    job_id = _start(client)
    cap = Capture(client, job_id)
    cap.send(speech([(2.5, True), (0.5, False), (2.5, True), (0.5, False), (2.5, True), (0.5, False)]))
    fake = Fake()
    _step(fake)  # 识别第 1 段
    assert len(fake.asr_calls) == 1 and not fake.tr_calls
    _wake()
    _step(fake)  # 还有待识别的声音，但先翻译已说完的那一句
    assert len(fake.asr_calls) == 1 and len(fake.tr_calls) == 1


def test_partial_rerecord_keeps_sentence_crossing_boundary(client):
    """同一段视频时间先只录到一部分（循环 / 拖动打断），再播到时，跨过已录部分的整句要保留，不当重复丢掉（ISS-046，用户 X 视频）"""
    job_id = _start(client)
    cap = Capture(client, job_id, media_ms=0)
    cap.send(speech([(1.5, True), (0.5, False)]))  # 第一次只录到 0–2 秒
    first = Fake(asr=lambda d: [{"start": 0.0, "end": 1.5, "text": "Cost estimates,"}])
    _run(first)
    cap.seek(0)  # 循环回到开头，这次完整录到 0–6 秒
    cap.send(speech([(5.5, True), (0.5, False)]))
    second = Fake(asr=lambda d: [{"start": 0.0, "end": 5.5, "text": "Cost estimates, budget and funding are different."}])
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "user"})
    _run(second)
    with session_scope() as db:
        texts = [c.text for c in db.scalars(select(SourceCue).order_by(SourceCue.start_ms))]
    assert texts == ["Cost estimates, budget and funding are different."]  # 之前会被整句丢掉；更完整的整句替换旧片段，不重复保存
    # 大部分时间已有字幕的句子仍当重复不再加入
    job2 = _job(client, _video(client, "ddddddddddd"), _profiles_of(client), key="key-audio-dup")
    worker.process_one("w1")
    cap2 = Capture(client, job2, media_ms=0)
    cap2.send(speech([(2.5, True), (0.5, False)]))
    _run(Fake(asr=lambda d: [{"start": 0.0, "end": 2.4, "text": "Hello there."}]))
    cap2.seek(0)
    cap2.send(speech([(2.5, True), (0.5, False)]))
    client.post(f"/api/v1/jobs/{job2}/capture-end", json={"reason": "user"})
    _run(Fake(asr=lambda d: [{"start": 0.0, "end": 2.4, "text": "Hello there again."}]))
    with session_scope() as db:
        j = db.get(Job, job2)
        v = db.get(SubtitleVersion, j.version_id)
        assert [c.text for c in db.scalars(select(SourceCue).where(SourceCue.track_id == v.source_track_id))] == ["Hello there."]


def _profiles_of(client):
    with session_scope() as db:
        return (db.scalar(select(ModelProfile.id).where(ModelProfile.purpose == "translation")), db.scalar(select(ModelProfile.id).where(ModelProfile.purpose == "asr")))


def test_fuller_sentence_replaces_mostly_overlapping_fragment(client):
    """第一次录到一句的大半就被截断，第二次录到整句：整句替换旧片段，不丢句尾（第二次审查发现 2）"""
    job_id = _start(client)
    cap = Capture(client, job_id, media_ms=0)
    cap.send(speech([(4.5, True), (0.5, False)]))
    _run(Fake(asr=lambda d: [{"start": 0.0, "end": 4.5, "text": "Cost estimates, budget and"}]))
    cap.seek(0)  # 半句可能已先被翻译（停顿超过 4 秒）；替换时连译文一起换掉
    cap.send(speech([(5.5, True), (0.5, False)]))
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "user"})
    _run(Fake(asr=lambda d: [{"start": 0.0, "end": 5.5, "text": "Cost estimates, budget and funding are different."}]))
    with session_scope() as db:
        assert [c.text for c in db.scalars(select(SourceCue))] == ["Cost estimates, budget and funding are different."]
        assert [c.source_text for c in db.scalars(select(TranslatedCue))] == ["Cost estimates, budget and funding are different."]


def test_drain_without_translation_profile_ends_instead_of_spinning(client):
    """停止后收尾时翻译配置不可用：结束收尾，不空转、不挡住其他任务（第二次审查发现 1）"""
    job_id = _start(client)
    Capture(client, job_id).send(speech([(2.5, True), (0.5, False), (2.5, True), (0.5, False)]))
    fake = Fake()
    _step(fake)  # 识别第 1 段，有了已说完的句子
    with session_scope() as db:
        db.execute(update(ModelProfile).where(ModelProfile.purpose == "translation").values(capabilities={}))
    client.post(f"/api/v1/jobs/{job_id}/cancel")
    for _ in range(5):
        _step(fake)  # 不推进时间
    with session_scope() as db:
        job = db.get(Job, job_id)
        assert job.capture["drain"] is False
    assert not worker.process_one("w1", http_factory=fake.factory())  # 不再被领取
    assert not audio_dir(job_id).exists()


def test_auto_complete_when_whole_video_processed_without_ended(client):
    """循环播放的视频没有“播完”信号：整段处理完且没有缺口时自动完成（用户 2026-10-11 X 视频复测发现）"""
    job_id = _start(client, duration_ms=6_000)
    cap = Capture(client, job_id, media_ms=0)
    cap.send(speech([(2.5, True), (0.5, False), (2.5, True), (0.5, False)]))
    _run(Fake(asr=lambda d: [{"start": 0.0, "end": min(d, 2.4), "text": "Looping speech."}]))
    j = _status(client, job_id)
    assert j["status"] == "completed", j
    with session_scope() as db:
        assert db.get(Job, job_id).capture["reason"] == "covered"
    assert cap.send(pcm(1.0), flush=True)[0].json()["code"] == "audio.not_accepting"  # 完成后不再收声音


def test_no_auto_complete_when_registered_duration_untrustworthy_or_partial(client):
    """登记的视频长度不可信（播放位置超过它）或只看了一部分：不自动完成"""
    job_id = _start(client, duration_ms=6_000)
    cap = Capture(client, job_id, media_ms=0)
    cap.send(speech([(2.5, True), (0.5, False), (2.5, True), (0.5, False)]))
    cap.seek(30_000)  # 播放位置超过登记长度
    cap.send(speech([(2.5, True), (0.5, False)]))
    _run(Fake())
    assert _status(client, job_id)["status"] == "running"
    with session_scope() as db:
        db.execute(update(Job).values(status="cancelled"))
    job2 = _job(client, _video(client, "eeeeeeeeeee", duration_ms=60_000), _profiles_of(client), key="key-audio-partial")
    worker.process_one("w1")
    Capture(client, job2, media_ms=0).send(speech([(2.5, True), (0.5, False)]))
    _run(Fake())
    assert _status(client, job2)["status"] == "running"
