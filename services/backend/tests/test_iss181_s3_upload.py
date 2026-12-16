"""ISS-181 S3（PLAN-025-v4-S3 D3、D5、D8）：建任务带“按段上传”、任务信息里的切段设置、按段上传的检查（插件数据不可信）、旧方式拒收。"""

from __future__ import annotations

import base64
import hashlib

import pytest
from sqlalchemy import select, update

from tests.conftest import login, new_client
from tests import s3_audio as S
from vco.app.audio import audio_dir
from vco.config import get_settings
from vco.db import session_scope
from vco.models import JobChunk, ModelProfile

URL = "/api/v1/jobs/{}/audio-segments"


def _profiles(client, asr_caps=None, protocol="openai_compatible", endpoint="https://93.184.216.34/v1"):
    t = client.post("/api/v1/model-profiles", json={"purpose": "translation", "protocol": "openai_compatible", "endpoint": "https://93.184.216.34/v1", "model": "m-translate", "api_key": "sk-test-key-0000"}).json()["id"]
    body = {"purpose": "asr", "protocol": protocol, "endpoint": endpoint, "model": "whisperx" if protocol == "whisperx" else "whisper-1", "api_key": "sk-test-key-1111"}
    r = client.post("/api/v1/model-profiles", json=body)
    assert r.status_code in (200, 201), r.text
    a = r.json()["id"]
    with session_scope() as db:
        db.execute(update(ModelProfile).where(ModelProfile.id == t).values(capabilities={"translate": "supported"}))
        db.execute(update(ModelProfile).where(ModelProfile.id == a).values(capabilities=asr_caps if asr_caps is not None else {"asr_timestamps": "supported"}))
    return t, a


def _video(client, vid="s3aaaaaaaaa"):
    return client.post("/api/v1/videos/resolve", json={"platform": "youtube", "platform_video_id": vid, "duration_ms": 600_000}).json()["video"]["id"]


def _create(client, profiles, vid, upload="segments", key="k-s3-job-01"):
    t, a = profiles
    body = {"video_id": vid, "target_language": "zh-Hans", "domain": {"id": "general"}, "source_path": "audio", "translation_profile_id": t, "asr_profile_id": a, "video_meta": {"title": "Demo"}}
    if upload is not None:
        body["audio_upload"] = upload
    return client.post("/api/v1/jobs", json=body, headers={"Idempotency-Key": key})


@pytest.fixture
def job(client):
    login(client, "s3-upload@example.com")
    p = _profiles(client, {"asr_timestamps": "supported", "asr_opus": "supported"})
    r = _create(client, p, _video(client))
    assert r.status_code == 201, r.text
    return r.json()["job"]


# ---------------- 建任务与切段设置（D3、D8） ----------------


def test_old_extension_cannot_create_audio_job(client):
    """旧插件（不带“按段上传”）建没字幕视频的任务：拒绝，不建任务（D8）"""
    login(client, "s3-old@example.com")
    r = _create(client, _profiles(client), _video(client), upload=None)
    assert r.status_code == 422
    assert r.json()["code"] == "request.invalid"
    assert r.json()["details"]["field"] == "audio_upload"
    assert client.get("/api/v1/jobs").json()["items"] == []


def test_job_view_carries_rules_from_settings(job):
    """切段的数字只在后端设置里定义一处，随任务发给插件（S3-Q2 = A）"""
    s = get_settings()
    a = job["audio"]
    assert a["format"] == "opus"
    assert a["bitrate"] == s.audio_opus_bitrate
    assert (a["vad_on"], a["vad_off"], a["min_gap_s"], a["min_speech_s"]) == (s.audio_vad_on, s.audio_vad_off, s.audio_min_gap_s, s.audio_min_speech_s)
    assert (a["min_seg_s"], a["target_seg_s"], a["max_seg_s"], a["lead_keep_s"]) == (s.audio_min_seg_s, s.audio_target_seg_s, s.audio_max_seg_s, s.audio_lead_keep_s)
    assert (a["idle_flush_s"], a["ahead_flush_s"], a["ahead_stall_s"], a["ahead_stall_window_s"], a["ahead_quiet_flush_s"]) == (s.audio_idle_flush_s, s.audio_ahead_flush_s, s.audio_ahead_stall_s, s.audio_ahead_stall_window_s, s.audio_ahead_quiet_flush_s)


@pytest.mark.parametrize(
    "caps,protocol,endpoint,fmt,min_seg",
    [
        ({"asr_timestamps": "supported"}, "openai_compatible", "https://93.184.216.34/v1", "wav", "audio_min_seg_s"),  # S3 以前保存、没测过 Opus（S3-Q5）
        ({"asr_timestamps": "supported", "asr_opus": "unsupported"}, "openai_compatible", "https://93.184.216.34/v1", "wav", "audio_min_seg_s"),
        ({"asr_timestamps": "supported", "asr_opus": "supported"}, "openai_compatible", "https://api.groq.com/openai/v1", "opus", "audio_groq_min_seg_s"),
        ({"asr_timestamps": "supported", "asr_opus": "supported"}, "whisperx", "https://93.184.216.34/asr", "wav", "audio_min_seg_s"),  # WhisperX 一律 WAV（Q9）
    ],
)
def test_format_and_min_segment_by_profile(client, caps, protocol, endpoint, fmt, min_seg):
    login(client, f"s3-fmt-{fmt}-{protocol}-{min_seg}@example.com")
    r = _create(client, _profiles(client, caps, protocol, endpoint), _video(client))
    assert r.status_code == 201, r.text
    a = r.json()["job"]["audio"]
    assert a["format"] == fmt
    assert a["min_seg_s"] == getattr(get_settings(), min_seg)


def test_caption_jobs_have_no_audio_block(client):
    login(client, "s3-cap@example.com")
    t, _a = _profiles(client)
    r = client.post("/api/v1/jobs", json={"video_id": _video(client), "target_language": "zh-Hans", "domain": {"id": "general"}, "source_path": "human_caption", "translation_profile_id": t, "video_meta": {"title": "x"}}, headers={"Idempotency-Key": "k-caption-01"})
    assert r.status_code == 201, r.text
    assert r.json()["job"].get("audio") is None


# ---------------- 收段（D5） ----------------


def test_accept_opus_wav_silent(client, job):
    jid = job["id"]
    r = client.post(URL.format(jid), json=S.body(0, 0, 16_000, 64_000, audio_start=20_000))
    assert r.status_code == 200, r.text
    assert r.json() == {"accepted": True, "duplicate": False, "status": job["status"], "format": "opus"}
    assert client.post(URL.format(jid), json=S.body(0, 1, 64_000, 80_000, fmt="silent")).status_code == 200
    assert client.post(URL.format(jid), json=S.body(0, 2, 80_000, 112_000, fmt="wav")).status_code == 200
    with session_scope() as db:
        rows = db.scalars(select(JobChunk).where(JobChunk.job_id == jid).order_by(JobChunk.seq)).all()
        assert [(c.format, c.sample_start, c.sample_end, c.audio_start, c.stage) for c in rows] == [("opus", 16_000, 64_000, 20_000, "received"), ("silent", 64_000, 80_000, None, "received"), ("wav", 80_000, 112_000, 80_000, "received")]
    files = sorted(p.name for p in audio_dir(jid).iterdir())
    assert files == ["0_0.ogg", "0_2.wav"]  # 静音段没有声音文件


def test_duplicate_and_conflict(client, job):
    jid = job["id"]
    b = S.body(0, 0, 0, 32_000)
    assert client.post(URL.format(jid), json=b).json()["duplicate"] is False
    assert client.post(URL.format(jid), json=b).json()["duplicate"] is True
    other = S.body(0, 0, 0, 32_000, fmt="wav")
    r = client.post(URL.format(jid), json=other)
    assert r.status_code == 409 and r.json()["code"] == "audio.chunk_conflict"


def _invalid(client, jid, b):
    r = client.post(URL.format(jid), json=b)
    assert r.status_code == 422, r.text
    assert r.json()["code"] == "request.invalid"


def test_rejects_bad_audio(client, job):
    jid = job["id"]
    good = S.body(0, 0, 0, 32_000)
    raw = base64.b64decode(good["audio"])
    bad = raw[:40] + bytes([raw[40] ^ 0xFF]) + raw[41:]
    _invalid(client, jid, {**good, "audio": base64.b64encode(bad).decode(), "sha256": hashlib.sha256(bad).hexdigest()})  # OGG 校验值不符
    _invalid(client, jid, {**good, "sha256": "0" * 64})  # 校验值不符
    _invalid(client, jid, {**good, "audio": "%%%"})  # 不是 base64
    _invalid(client, jid, S.body(0, 1, 0, 32_000, data=S.opus(31_000)))  # 文件里的长度与声明不符
    _invalid(client, jid, S.body(0, 2, 0, 32_000, fmt="wav", data=S.wav(16_000)))  # WAV 长度不符
    w = bytearray(S.wav(32_000))
    w[22] = 2  # 双声道
    _invalid(client, jid, S.body(0, 3, 0, 32_000, fmt="wav", data=bytes(w)))
    _invalid(client, jid, {**S.body(0, 4, 0, 32_000, fmt="silent"), "audio": good["audio"], "sha256": good["sha256"]})  # 静音段不带声音
    _invalid(client, jid, {**good, "seq": 5, "audio": None, "sha256": None})  # 说话的段必须带声音


def test_rejects_bad_frames(client, job):
    jid = job["id"]
    mx = int(get_settings().audio_max_seg_s * 16_000)
    _invalid(client, jid, S.body(0, 0, 0, mx + 600))  # 超过最长一段（容一格 512 帧的尾巴）
    _invalid(client, jid, S.body(0, 1, 100, 100, fmt="silent"))  # 空段
    _invalid(client, jid, S.body(0, 2, 0, 32_000, audio_start=32_000))  # 送识别的起点不在段内
    _invalid(client, jid, S.body(0, 3, 0, 32_000, audio_start=-1))
    _invalid(client, jid, S.body(0, 4, 48_000, 64_000, anchors=[{"f": 10**9, "m": 0, "r": 1.0}]))  # 时间点不在这一段附近
    _invalid(client, jid, S.body(0, 5, 48_000, 64_000, anchors=[{"f": 48_000, "m": 10**10, "r": 1.0}]))  # 时间不合理
    _invalid(client, jid, S.body(3, 6, 48_000, 64_000, anchors=[]))  # 每段第一次上传必须带时间点
    assert client.post(URL.format(jid), json=S.body(0, 10, mx, mx + 300)).status_code == 200  # 最后不足一格的尾巴可以很短


def test_rejects_overlap_and_mixed_source(client, job):
    jid = job["id"]
    assert client.post(URL.format(jid), json=S.body(0, 0, 0, 32_000)).status_code == 200
    _invalid(client, jid, S.body(0, 1, 16_000, 48_000))  # 与已收的段重叠
    _invalid(client, jid, S.body(0, 2, 32_000, 48_000, source="b"))  # 同一段号来源不一致
    assert client.post(URL.format(jid), json=S.body(0, 3, 32_000, 48_000)).status_code == 200  # 紧接着
    assert client.post(URL.format(jid), json=S.body(1, 0, 0, 32_000, source="b")).status_code == 200  # 别的段号可以有同样的帧号


def test_rate_limit_counts_declared_seconds(client, job, monkeypatch):
    """每分钟上限按声明的声音秒数算，静音段也算（防止用不带声音的“静音段”刷时间）"""
    jid = job["id"]
    import vco.app.audio as AA

    monkeypatch.setattr(AA, "RATE_MAX_AUDIO_S", 20)
    assert client.post(URL.format(jid), json=S.body(0, 0, 0, 160_000, fmt="silent")).status_code == 200
    assert client.post(URL.format(jid), json=S.body(0, 1, 160_000, 320_000, fmt="silent")).status_code == 200
    r = client.post(URL.format(jid), json=S.body(0, 2, 320_000, 336_000, fmt="silent"))
    assert r.status_code == 429 and r.json()["code"] == "audio.rate_limited"


def test_other_user_and_ended(app, client, job):
    jid = job["id"]
    other = new_client(app)
    login(other, "s3-other@example.com")
    assert other.post(URL.format(jid), json=S.body(0, 0, 0, 32_000)).status_code == 404
    assert client.post(f"/api/v1/jobs/{jid}/capture-end", json={"reason": "user"}).status_code == 200
    r = client.post(URL.format(jid), json=S.body(0, 0, 0, 32_000))
    assert r.status_code == 409 and r.json()["code"] == "audio.not_accepting"


# ---------------- 旧方式拒收（D8） ----------------


def test_old_chunk_upload_rejected(client, job):
    """升级那一刻正在录的旧插件：旧接口回答旧插件认得的“不接收声音”（它会停止录音），附原因"""
    pcm = b"\0\0" * 16_000
    body = {"epoch": 0, "seq": 0, "start_frame": 0, "pcm": base64.b64encode(pcm).decode(), "sha256": hashlib.sha256(pcm).hexdigest(), "anchors": [{"f": 0, "m": 0, "r": 1.0}]}
    r = client.post(f"/api/v1/jobs/{job['id']}/audio-chunks", json=body)
    assert r.status_code == 409
    assert r.json()["code"] == "audio.not_accepting"
    assert r.json()["details"]["reason"] == "client_outdated"
    with session_scope() as db:
        assert db.scalar(select(JobChunk.id).where(JobChunk.job_id == job["id"])) is None


def test_format_checked_against_profile(client):
    """独立审查 M2（D5 第 1 条）：自建 WhisperX 的任务只收 WAV（传 Opus 拒收）；兼容 OpenAI 的任务 Opus、WAV 都收（编码出错时插件改传 WAV）"""
    login(client, "s3-format@example.com")
    p = _profiles(client, protocol="whisperx", endpoint="https://93.184.216.34/asr")
    job = _create(client, p, _video(client, "s3fmtaaaaaa"), key="k-s3-fmt-01").json()["job"]
    assert job["audio"]["format"] == "wav"
    r = client.post(URL.format(job["id"]), json=S.body(0, 0, 0, 32_000, fmt="opus"))
    assert r.status_code == 422 and r.json()["code"] == "request.invalid"
    assert client.post(URL.format(job["id"]), json=S.body(0, 0, 0, 32_000, fmt="wav")).status_code == 200


def test_opus_retry_still_duplicate_after_profile_changes(client, job):
    """复核低 4：已收下的 Opus 段，识别配置中途改成只收 WAV 后插件重试：仍按重复上传回答，不拒收"""
    b = S.body(0, 0, 0, 32_000, fmt="opus")
    assert client.post(URL.format(job["id"]), json=b).status_code == 200
    with session_scope() as db:
        from vco.models import Job as J

        pid = db.get(J, job["id"]).config_snapshot["asr_profile_id"]
        db.execute(update(ModelProfile).where(ModelProfile.id == pid).values(protocol="whisperx"))
    r = client.post(URL.format(job["id"]), json=b)
    assert r.status_code == 200 and r.json()["duplicate"] is True


def test_opus_task_also_accepts_wav(client, job):
    assert job["audio"]["format"] == "opus"
    assert client.post(URL.format(job["id"]), json=S.body(0, 0, 0, 32_000, fmt="wav")).status_code == 200


def test_audio_size_limit_follows_max_segment_setting(client, job, monkeypatch):
    """独立审查 L5：声音长度上限随设置里的“最长一段”走（原来写死 700000 个字符，把最长一段调大后 WAV 段会被拒收）"""
    s = get_settings()
    monkeypatch.setattr(s, "audio_max_seg_s", 20.0)  # 调大到 20 秒：20 秒的 WAV（base64 约 85 万字符）照收
    assert client.post(URL.format(job["id"]), json=S.body(0, 0, 0, 20 * 16_000, fmt="wav")).status_code == 200
    monkeypatch.setattr(s, "audio_max_seg_s", 10.0)
    big = S.body(0, 1, 20 * 16_000, 30 * 16_000, fmt="wav")
    big["audio"] = base64.b64encode(bytes(450_000)).decode()  # 超过 10 秒 WAV 的长度：拒收
    r = client.post(URL.format(job["id"]), json=big)
    assert r.status_code == 422 and r.json()["code"] == "request.invalid"


# ---------------- 数据库迁移（D5、D8；c7e9a1b3d5f7） ----------------


def test_migration_drops_old_unsegmented_audio_as_gap_and_round_trips(job):
    """升级时：旧方式（每秒一包、没有格式）还没切的声音作废，时长记进任务的缺口；已切好的（stage 不是 received）不动。
    在有数据的库上降级再升级照常"""
    import subprocess
    import sys
    from pathlib import Path

    from sqlalchemy import text

    from vco.models import Job

    def alembic(*args):
        subprocess.run([sys.executable, "-m", "alembic", *args], cwd=Path(__file__).resolve().parents[1], check=True, capture_output=True)

    old = "insert into job_chunks (job_id, epoch, seq, sample_start, sample_end, checksum, source, stage) values (:j, 1, :s, :a, :b, :c, 'c', :st)"
    try:
        alembic("downgrade", "b5d7f9a1c3e6")  # S3 之前：没有 format 一列；模拟旧方式留下的包（两包还没切、一包已切）
        with session_scope() as db:
            db.execute(text(old), [{"j": job["id"], "s": 0, "a": 0, "b": 16000, "c": "0" * 64, "st": "cut"},
                                   {"j": job["id"], "s": 1, "a": 16000, "b": 32000, "c": "1" * 64, "st": "received"},
                                   {"j": job["id"], "s": 2, "a": 32000, "b": 48000, "c": "2" * 64, "st": "received"}])
        alembic("upgrade", "head")
        with session_scope() as db:
            rows = {c.seq: c.stage for c in db.scalars(select(JobChunk).where(JobChunk.job_id == job["id"]))}
            assert rows == {0: "cut", 1: "dropped", 2: "dropped"}
            assert db.get(Job, job["id"]).capture.get("gap_ms") == 2000  # 两包没切的旧声音各 1 秒记为缺口
        alembic("downgrade", "b5d7f9a1c3e6")
        alembic("upgrade", "head")
    finally:
        alembic("upgrade", "head")
    with session_scope() as db:
        assert db.get(Job, job["id"]).capture.get("gap_ms") == 2000  # 再升一次不重复记（都已作废）
