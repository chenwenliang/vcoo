"""ISS-181 S3（PLAN-025-v4-S3 D6、D7、D8）：处理程序按段处理插件切好的声音，Opus / WAV 原样转发给识别服务，不解码、不做语音检测。

模型调用用 httpx.MockTransport 模拟（不访问外部服务）。识别服务按收到的声音长度回答（OGG 读文件里记的长度，WAV 读头部）。
"""

from __future__ import annotations

import json
from datetime import timedelta

import httpx
import pytest
from sqlalchemy import func, select, update

from tests import s3_audio as S
from tests.conftest import login
from vco.adapters import asr
from vco.app.audio import audio_dir
from vco.app.common import utcnow
from vco.db import session_scope
from vco.domain import ogg
from vco.models import AsrSegment, Job, JobChunk, ModelProfile, ProcessedInterval, ProviderBudget, SourceCue, WorkItem
from vco.worker import audio as A
from vco.worker import engine as E
from vco.worker import main as worker

URL = "/api/v1/jobs/{}/audio-segments"


class Fake:
    """识别：记下每次收到的格式与长度，按 asr(秒数) 回答；可按调用次数注入回答。翻译：译 + 原文。"""

    def __init__(self, asr_fn=None, plan=None):
        self.asr_calls: list[tuple[str, float]] = []
        self.files: list[bytes] = []
        self.asr = asr_fn or (lambda d: [{"start": 0.0, "end": min(d, 1.5), "text": "Hello there."}])
        self.plan = list(plan or [])

    def handler(self, req: httpx.Request) -> httpx.Response:
        if req.url.path.endswith("/audio/transcriptions"):
            mime = "audio/ogg" if b"Content-Type: audio/ogg" in req.content else "audio/wav" if b"Content-Type: audio/wav" in req.content else "?"
            d = asr.audio_seconds(req.content) or 0.0
            self.asr_calls.append((mime, round(d, 4)))
            action = self.plan.pop(0) if self.plan else None
            if isinstance(action, httpx.Response):
                return action
            return httpx.Response(200, json={"text": "", "language": "english", "segments": self.asr(d)})
        body = json.loads(req.content)
        items = json.loads(body["messages"][-1]["content"])["items"]
        content = json.dumps({"items": [{"id": i["id"], "text": "译" + i["text"]} for i in items]}, ensure_ascii=False)
        return httpx.Response(200, json={"choices": [{"message": {"content": content}}], "usage": {"prompt_tokens": 10, "completion_tokens": 8}})

    def factory(self):
        return lambda: httpx.Client(transport=httpx.MockTransport(self.handler))


@pytest.fixture(autouse=True)
def _fast(monkeypatch):
    monkeypatch.setattr(A, "SETTLE_S", 0.0)
    monkeypatch.setattr("vco.adapters.http_call.time.sleep", lambda s: None)


def _wake():
    with session_scope() as db:
        db.execute(update(Job).values(run_after=utcnow() - timedelta(seconds=1)))
        db.execute(update(WorkItem).values(not_before=None))
        db.execute(update(ProviderBudget).values(paused_until=None, tokens=100.0))


def drive(fake: Fake, limit=200):
    for _ in range(limit):
        _wake()
        a = worker.process_one("w1", http_factory=fake.factory())
        b = E.process_item("w1:s0", http_factory=fake.factory())
        if not a and not b:
            return


def _start(client, caps=None, email="s3-worker@example.com", vid="s3wwwwwwwww"):
    login(client, email)
    t = client.post("/api/v1/model-profiles", json={"purpose": "translation", "protocol": "openai_compatible", "endpoint": "https://93.184.216.34/v1", "model": "m-translate", "api_key": "sk-test-key-0000"}).json()["id"]
    a = client.post("/api/v1/model-profiles", json={"purpose": "asr", "protocol": "openai_compatible", "endpoint": "https://93.184.216.34/v1", "model": "whisper-1", "api_key": "sk-test-key-1111"}).json()["id"]
    with session_scope() as db:
        db.execute(update(ModelProfile).where(ModelProfile.id == t).values(capabilities={"translate": "supported"}))
        db.execute(update(ModelProfile).where(ModelProfile.id == a).values(capabilities=caps or {"asr_timestamps": "supported", "asr_opus": "supported"}))
    v = client.post("/api/v1/videos/resolve", json={"platform": "youtube", "platform_video_id": vid, "duration_ms": 600_000}).json()["video"]["id"]
    body = {"video_id": v, "target_language": "zh-Hans", "domain": {"id": "general"}, "source_path": "audio", "audio_upload": "segments", "translation_profile_id": t, "asr_profile_id": a, "video_meta": {"title": "Demo"}}
    r = client.post("/api/v1/jobs", json=body, headers={"Idempotency-Key": "k-s3-worker-1"})
    assert r.status_code == 201, r.text
    jid = r.json()["job"]["id"]
    worker.process_one("w1")
    return jid, a


def _up(client, jid, b):
    r = client.post(URL.format(jid), json=b)
    assert r.status_code == 200, r.text
    return r.json()


def _segs(jid):
    with session_scope() as db:
        return [(s.start_frame, s.end_frame, s.status) for s in db.scalars(select(AsrSegment).where(AsrSegment.job_id == jid).order_by(AsrSegment.start_frame)).all()]


def _cues(jid):
    with session_scope() as db:
        job = db.get(Job, jid)
        from vco.models import SubtitleVersion

        v = db.get(SubtitleVersion, job.version_id)
        return [(c.start_ms, c.end_ms, c.text) for c in db.scalars(select(SourceCue).where(SourceCue.track_id == v.source_track_id).order_by(SourceCue.start_ms)).all()] if v.source_track_id else []


def test_speech_segment_forwarded_as_is(client):
    """有人说话的段：原样转发（audio/ogg），长度 = 送识别的起点到段尾；识别结果按“送识别的起点”换算回视频时间"""
    jid, _ = _start(client)
    _up(client, jid, S.body(0, 0, 16_000, 64_000, audio_start=20_000, media_ms=1_000))
    fake = Fake()
    drive(fake)
    assert fake.asr_calls == [("audio/ogg", 2.75)]
    assert _segs(jid) == [(16_000, 64_000, "done")]
    (start, end, text), = _cues(jid)
    assert text == "Hello there."
    assert start == 1_000 + 250 - 80  # 段从视频 1 秒开始，送识别的起点晚 0.25 秒；边看边录扣 80 毫秒
    assert end == start + 1_500


def test_forwarded_bytes_identical(client):
    """不需要截取时，发给识别服务的就是插件传来的文件本身（不解码、不重新编码）"""
    jid, _ = _start(client)
    b = S.body(0, 0, 0, 40_000)
    _up(client, jid, b)
    seen = []
    fake = Fake()
    orig = fake.handler

    def spy(req):
        if req.url.path.endswith("/audio/transcriptions"):
            seen.append(req.content)
        return orig(req)

    fake.handler = spy
    drive(fake)
    import base64

    assert base64.b64decode(b["audio"]) in seen[0]


def test_wav_and_silent(client):
    jid, _ = _start(client, caps={"asr_timestamps": "supported"})  # 没测过 Opus：插件传 WAV
    _up(client, jid, S.body(0, 0, 0, 16_000, fmt="silent"))
    _up(client, jid, S.body(0, 1, 16_000, 48_000, fmt="wav"))
    fake = Fake()
    drive(fake)
    assert fake.asr_calls == [("audio/wav", 2.0)]  # 静音段不送识别（不花钱）
    assert _segs(jid) == [(0, 16_000, "silent"), (16_000, 48_000, "done")]
    with session_scope() as db:
        kinds = [r.result_type for r in db.scalars(select(ProcessedInterval).where(ProcessedInterval.job_id == jid, ProcessedInterval.stage == "transcribed").order_by(ProcessedInterval.start_ms)).all()]
    assert kinds == ["silence", "speech"]


def test_files_removed_after_done(client):
    jid, _ = _start(client)
    _up(client, jid, S.body(0, 0, 0, 32_000))
    _up(client, jid, S.body(0, 1, 32_000, 64_000, fmt="wav"))
    drive(Fake())
    assert not audio_dir(jid).exists() or not any(audio_dir(jid).iterdir())
    with session_scope() as db:
        assert {c.stage for c in db.scalars(select(JobChunk).where(JobChunk.job_id == jid)).all()} == {"done"}


def test_far_ahead_segment_waits_for_position(client):
    """离当前播放位置太远（位置 + 30 秒以外）的段先不送识别，位置接近时再送（规则同原来，按段的起点判断）"""
    jid, _ = _start(client)
    _up(client, jid, S.body(0, 0, 0, 32_000))
    _up(client, jid, S.body(0, 1, 50 * 16_000, 52 * 16_000))
    client.post(f"/api/v1/jobs/{jid}/playback", json={"position_ms": 2_000, "rate": 1.0, "epoch": 0})
    fake = Fake()
    drive(fake)
    assert len(fake.asr_calls) == 1
    with session_scope() as db:
        assert [c.stage for c in db.scalars(select(JobChunk).where(JobChunk.job_id == jid).order_by(JobChunk.seq)).all()] == ["done", "received"]
    client.post(f"/api/v1/jobs/{jid}/playback", json={"position_ms": 40_000, "rate": 1.0, "epoch": 0})
    drive(fake)
    assert len(fake.asr_calls) == 2


def test_overlap_with_recognized_is_trimmed(client):
    """提前拿到的声音（来源 b）与已识别部分交界：开头已识别的部分记为已覆盖、按 Opus 包截掉，只送剩下的（规则同原来）"""
    jid, _ = _start(client)
    # 第 1 段号：视频 0–4 秒；第 2 段号（如字幕缓冲重新预读）：视频 3–7 秒，开头 1 秒已识别
    _up(client, jid, S.body(1, 0, 0, 64_000, source="b", anchors=[{"f": 0, "m": 0, "r": 1.0}]))
    fake = Fake(lambda d: [{"start": 0.0, "end": d, "text": "One two three four."}])
    drive(fake)
    _up(client, jid, S.body(2, 0, 3 * 16_000, 7 * 16_000, source="b", anchors=[{"f": 3 * 16_000, "m": 3_000, "r": 1.0}]))
    drive(fake)
    assert fake.asr_calls[0][1] == 4.0
    assert abs(fake.asr_calls[1][1] - 3.0) < 0.001  # 已识别部分的终点按视频毫秒取整（原规则 frame_at），截点可差半毫秒
    assert fake.asr_calls[1][0] == "audio/ogg"
    assert [s[2] for s in _segs(jid)] == ["done", "covered", "done"]


def test_tail_overlap_split_around_recognized_part(client):
    """独立审查 M3：一段的中间有一截已识别过（视频 5–6 秒）：之前的送识别、这一截记为已覆盖、之后的照常送识别（同原后端分几次切段）；
    全部处理完后这一段的临时声音删除"""
    jid, _ = _start(client)
    _up(client, jid, S.body(1, 0, 5 * 16_000, 6 * 16_000, source="b", anchors=[{"f": 5 * 16_000, "m": 5_000, "r": 1.0}]))
    fake = Fake(lambda d: [{"start": 0.0, "end": d, "text": "Words here."}])
    drive(fake)
    _up(client, jid, S.body(2, 0, 3 * 16_000, 9 * 16_000, source="b", anchors=[{"f": 3 * 16_000, "m": 3_000, "r": 1.0}]))
    drive(fake)
    assert [round(d, 2) for _m, d in fake.asr_calls] == [1.0, 2.0, 3.0]  # 已识别的 1 秒；之前 2 秒；之后 3 秒（原来漏了）
    # 视频毫秒（截点按已识别部分的毫秒取整，可差半毫秒，同原规则 frame_at）
    assert [(round(a / 16), round(b / 16), st) for a, b, st in _segs(jid)] == [(3000, 5000, "done"), (5000, 6000, "covered"), (5000, 6000, "done"), (6000, 9000, "done")]
    with session_scope() as db:
        assert {c.stage for c in db.scalars(select(JobChunk).where(JobChunk.job_id == jid)).all()} == {"done"}
    assert not audio_dir(jid).exists() or not any(audio_dir(jid).iterdir())


def test_rewatch_across_millisecond_seam_not_sent_again(client):
    """S3 修订 4 浏览器测试抓到（真实网站 YouTube 也出现过“回退重看多了调用”）：第一遍相邻两段按各自的时间点换算，
    在视频 5631 / 5632 毫秒之间留下 1 毫秒的缝；回退重看时跨过这条缝的段仍算已识别过，不再送识别"""
    jid, _ = _start(client)
    with session_scope() as db:
        job = db.get(Job, jid)
        for i, (a, b) in enumerate([(2752, 5631), (5632, 8639)]):  # 第一遍：两段之间 1 毫秒的缝
            db.add(AsrSegment(job_id=jid, version_id=job.version_id, epoch=1, start_frame=i * 100_000, end_frame=i * 100_000 + 48_000, media_start_ms=a, media_end_ms=b, status="done"))
    _up(client, jid, S.body(2, 0, 0, 48_000, anchors=[{"f": 0, "m": 5617, "r": 1.0}]))  # 回退重看：视频 5617–8617 毫秒，跨过那条缝
    fake = Fake()
    drive(fake)
    assert fake.asr_calls == []
    with session_scope() as db:
        assert db.scalars(select(AsrSegment.status).where(AsrSegment.job_id == jid, AsrSegment.epoch == 2)).all() == ["covered"]


def test_fully_recognized_segment_not_sent(client):
    jid, _ = _start(client)
    _up(client, jid, S.body(1, 0, 0, 64_000, source="b", anchors=[{"f": 0, "m": 0, "r": 1.0}]))
    fake = Fake(lambda d: [{"start": 0.0, "end": d, "text": "One two three four."}])
    drive(fake)
    _up(client, jid, S.body(2, 0, 16_000, 48_000, source="b", anchors=[{"f": 16_000, "m": 1_000, "r": 1.0}]))
    drive(fake)
    assert len(fake.asr_calls) == 1  # 拖回去重看：这段视频时间已识别过，不重复花钱


def test_opus_not_sent_when_profile_no_longer_supports(client):
    """识别配置后来改成不收 Opus（如重新测试连接）：已传来的 Opus 段不发出去（发了也会被拒），记为缺口、不收费"""
    jid, a = _start(client)
    _up(client, jid, S.body(0, 0, 0, 32_000))
    with session_scope() as db:
        db.execute(update(ModelProfile).where(ModelProfile.id == a).values(capabilities={"asr_timestamps": "supported", "asr_opus": "unsupported"}))
    fake = Fake()
    drive(fake)
    assert fake.asr_calls == []
    assert _segs(jid) == [(0, 32_000, "failed")]


def test_provider_rejects_opus_switches_to_wav(client):
    """识别服务回答“格式不支持”（4xx）：这一段记为缺口（服务没处理，不收费）、配置记为不收 Opus；之后上传的回答告诉插件改传 WAV"""
    jid, a = _start(client)
    _up(client, jid, S.body(0, 0, 0, 32_000))
    fake = Fake(plan=[httpx.Response(400, json={"error": {"message": "Invalid file format.", "type": "invalid_request_error"}})])
    drive(fake)
    assert len(fake.asr_calls) == 1
    assert _segs(jid) == [(0, 32_000, "failed")]
    with session_scope() as db:
        assert db.get(ModelProfile, a).capabilities["asr_opus"] == "unsupported"
    assert _up(client, jid, S.body(0, 1, 32_000, 48_000, fmt="wav"))["format"] == "wav"
    assert client.get(f"/api/v1/jobs/{jid}").json()["audio"]["format"] == "wav"


def test_old_format_rows_become_gap(client):
    """升级前留下的旧方式原始声音（format 为空）：不再处理，记为缺口"""
    jid, _ = _start(client)
    _up(client, jid, S.body(0, 0, 0, 32_000))
    with session_scope() as db:
        db.execute(update(JobChunk).where(JobChunk.job_id == jid).values(format=None))
    fake = Fake()
    drive(fake)
    assert fake.asr_calls == []
    with session_scope() as db:
        assert db.get(Job, jid).capture["gap_ms"] == 2_000


def test_settled_after_quiet(client):
    """一段的最后一句：插件 2.5 秒没新声音就把尾巴切下传来；后端这一段没有待识别、没有未处理的段且一会儿没有新段，就算说完、可以翻译"""
    jid, _ = _start(client)
    _up(client, jid, S.body(0, 0, 0, 32_000))
    fake = Fake(lambda d: [{"start": 0.0, "end": 1.0, "text": "no period here"}])
    drive(fake)
    with session_scope() as db:
        from vco.models import TranslatedCue

        assert db.scalar(select(TranslatedCue.cue_id).where(TranslatedCue.finalized.is_(True))) is not None


def test_continuous_speech_last_sentence_waits_for_next_segment(client, monkeypatch):
    """独立审查 H1：连续说话时插件每 6–10 秒才传一段，段与段之间常超过“安静”时长；插件手上还有声音（idle_ms 为空）时，
    这一段末尾没有句末标点的半句不能当成说完先翻译，要等下一段接上；下一段切到末尾（手上已没有声音）且“插件闲着的时长 + 收到后的时长”够久才算说完。
    （处理程序跑一轮要几秒，这里把“安静”时长设为 30 秒，用改收到时间模拟时间过去）"""
    from vco.models import TranslatedCue

    def finalized():
        with session_scope() as db:
            return db.scalar(select(func.count()).select_from(TranslatedCue).where(TranslatedCue.finalized.is_(True)))

    def age(seq, s):
        with session_scope() as db:
            db.execute(update(JobChunk).where(JobChunk.job_id == jid, JobChunk.seq == seq).values(created_at=utcnow() - timedelta(seconds=s)))

    monkeypatch.setattr(A, "SETTLE_S", 30.0)
    jid, _ = _start(client)
    _up(client, jid, S.body(0, 0, 0, 96_000, idle_ms=None))  # 6 秒，插件手上还有后面的声音
    texts = iter(["so what I wanted to say", "is this one here"])  # 都没有句末标点：只能靠“安静够久”判为说完
    fake = Fake(lambda d: [{"start": 0.0, "end": d, "text": next(texts)}])  # 一直在说：两段的话首尾相接
    drive(fake)
    age(0, 120)  # 收到已过 2 分钟，插件手上还有声音：仍不翻译这半句
    drive(fake)
    assert finalized() == 0
    _up(client, jid, S.body(0, 1, 96_000, 160_000, idle_ms=2_500))  # 下一段：切到末尾，插件已 2.5 秒没收到声音
    drive(fake)
    assert finalized() == 0  # 2.5 秒 + 刚收到 < 30 秒：还不算说完
    age(1, 28)  # 2.5 + 28 ≥ 30 秒
    drive(fake)
    assert finalized() == len(_cues(jid)) == 2


def test_skipped_kept_segments_do_not_block_quiet(client):
    """独立审查 L8：按 ISS-060 规则跳过、保留着的段（还是“已收到”，在已处理到的最远处之前）不算“还没处理的段”，
    不挡住最后一句判为说完；已处理到最远处之后的“已收到”段照算（同原规则只数已切到最远处之后的）"""
    jid, _ = _start(client)
    row = dict(job_id=jid, epoch=0, checksum="0" * 64, source="c", format="silent", media_intervals=[])
    with session_scope() as db:
        db.add(JobChunk(seq=0, sample_start=0, sample_end=32_000, stage="received", **row))  # 跳过、保留着
        db.add(JobChunk(seq=1, sample_start=32_000, sample_end=64_000, stage="done", **row))
        job = db.get(Job, jid)
        assert A._unsegmented(db, job, 0) == 0
        db.add(JobChunk(seq=2, sample_start=64_000, sample_end=96_000, stage="received", **row))  # 最远处之后：还没处理
        db.flush()
        assert A._unsegmented(db, job, 0) == 1


def test_audio_seconds_helper():
    """模拟识别服务从请求里读声音长度：OGG 读文件里记的长度（不解码），WAV 读头部"""
    o = S.opus(24_000)
    assert asr.audio_seconds(b"--x\r\nContent-Type: audio/ogg\r\n\r\n" + o + b"\r\n--x--\r\n") == 1.5
    assert asr.audio_seconds(b"--x\r\n\r\n" + S.wav(8_000) + b"\r\n--x--\r\n") == 0.5
    assert ogg.parse(o).samples_16k == 24_000
