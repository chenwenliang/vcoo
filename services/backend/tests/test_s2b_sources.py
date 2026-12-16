"""S2b 后台（PLAN-004-v3-S2b P1）：上传的声音来源（a 播放器已下载 / b 字幕缓冲预读 / c 边看边录）、各来源时间换算、
同一段视频时间只识别一次、提前拿到的声音只处理当前位置附近且不因暂时没有新声音就切断句子、提前来源的先后、
“字幕已准备到哪里”有变化就推送、偏好“字幕缓冲”。

模型调用用 httpx.MockTransport 模拟（不访问外部服务）。复用 test_audio_path / test_engine 的模拟插件与模拟服务。
"""

from __future__ import annotations

from sqlalchemy import func, select

from tests.conftest import login
from tests.test_audio_path import Capture, Fake, _start, speech
from tests.test_engine import _parallel, drive, items, plan_once, talk  # noqa: F401（_parallel 为自动夹具）
from vco.db import session_scope
from vco.domain import audio_rules as R
from vco.models import AsrSegment, JobChunk, JobEvent, SubtitleVersion
from vco.worker import audio as A
from vco.worker import engine as E


def _pos(client, job_id, ms, epoch=0):
    r = client.post(f"/api/v1/jobs/{job_id}/playback", json={"position_ms": ms, "rate": 1.0, "epoch": epoch})
    assert r.status_code == 200, r.text


# ---------------- 上传 ----------------


def test_source_recorded_and_ahead_sources_not_shifted(client):
    job_id = _start(client)
    Capture(client, job_id, media_ms=5_000).send(talk(3), source="a")
    old = Capture(client, job_id, media_ms=20_000, epoch=1)
    old.send(talk(3))  # 旧插件：不带来源
    with session_scope() as db:
        rows = {c.epoch: c for c in db.scalars(select(JobChunk).where(JobChunk.job_id == job_id, JobChunk.seq == 0))}
        assert rows[0].source == "a" and rows[1].source == "c"
        assert rows[0].media_intervals[0].get("l") == 0 and "l" not in rows[1].media_intervals[0]
        assert R.media_ms(rows[0].media_intervals, rows[0].sample_start) == 5_000  # 时间戳即视频时间，不扣录音延迟
        assert R.media_ms(rows[1].media_intervals, rows[1].sample_start) == 20_000 - R.LATENCY_MS  # 边看边录照旧扣 80 毫秒


def test_one_epoch_one_source(client):
    job_id = _start(client)
    cap = Capture(client, job_id)
    assert cap.send(talk(3)[: 2 * 16_000 * 2], source="b", flush=True)[0].status_code == 200
    r = cap.send(talk(3)[: 2 * 16_000 * 2], source="c", flush=True)[0]
    assert r.status_code == 422 and r.json()["code"] == "request.invalid"  # 同一段里来源不一致
    r = Capture(client, job_id, epoch=0).send(talk(3)[: 2 * 16_000 * 2], source="x", flush=True)[0]
    assert r.status_code == 422  # 未知来源


def test_ahead_sources_have_higher_rate_limit(client):
    job_id = _start(client)
    a = Capture(client, job_id)
    got = a.send(speech([(1.0, True)] * 200), source="a")  # 一分钟内 200 秒（开头 + 几次拖动）
    assert all(r.status_code == 200 for r in got)
    c = Capture(client, job_id, epoch=1)
    got = c.send(speech([(1.0, True)] * 20))
    assert got[-1].status_code == 429 and got[-1].json()["code"] == "audio.rate_limited"  # 边看边录仍是每分钟 150 秒


# ---------------- 只识别一次 ----------------


def test_overlap_between_prefetch_windows_recognized_once(client):
    """字幕缓冲前后多取 1 秒：第二段开头与第一段（排队中、尚未识别）重叠的部分不再送识别"""
    job_id = _start(client)
    _pos(client, job_id, 0)
    Capture(client, job_id, media_ms=0, epoch=0).send(talk(12), source="b")
    plan_once()  # 第一段切成几段排队（还没识别）
    assert items("asr", "queued")
    Capture(client, job_id, media_ms=10_000, epoch=1, frame=10**6).send(talk(12), source="b")  # 10–22 秒，与 10–12 秒重叠
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "user"})
    fake = Fake()
    drive(fake)
    with session_scope() as db:
        cov = db.scalars(select(AsrSegment).where(AsrSegment.job_id == job_id, AsrSegment.epoch == 1, AsrSegment.status == "covered")).all()
        assert cov and cov[0].media_start_ms == 10_000 and cov[0].media_end_ms >= 11_500
    assert sum(fake.asr_calls) <= 22.0 - 1.5  # 重叠部分只识别一次（不是 24 秒）


# 提前拿到的声音何时把末尾切下（原 test_ahead_audio_not_cut_mid_sentence_while_more_is_coming、
# test_ahead_audio_cut_at_once_when_plugin_waits_for_subtitles、test_ahead_audio_not_cut_early_when_not_waiting、test_stale_waiting_flag_ignored，ISS-063）：
# S3 起由插件切段器决定，见 apps/extension/src/segment/segmenter.test.ts（离末尾不到 8 秒、等字幕 5 秒内的报告、知道位置时不按闲置）


def test_live_audio_still_flushes_when_idle(client):
    job_id = _start(client)
    _pos(client, job_id, 0)
    pcm = speech([(2.5, True), (0.5, False)] * 6 + [(2.0, True)])
    Capture(client, job_id).send(pcm)  # 边看边录（c）：照旧，暂时没有新声音就切下
    plan_once()
    with session_scope() as db:
        assert db.scalar(select(func.max(AsrSegment.end_frame)).where(AsrSegment.job_id == job_id)) == db.scalar(select(func.max(JobChunk.sample_end)).where(JobChunk.job_id == job_id))


def test_skipped_ahead_audio_costs_nothing(client):
    job_id = _start(client)
    _pos(client, job_id, 0)
    Capture(client, job_id).send(talk(60), source="a")  # 播放器已下载 0–60 秒
    plan_once()
    Capture(client, job_id, media_ms=200_000, epoch=1, frame=10**7).send(talk(12), source="a")  # 往前跳到 200 秒
    _pos(client, job_id, 200_000, epoch=1)
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "user"})
    fake = Fake()
    drive(fake)
    with session_scope() as db:
        assert db.scalar(select(func.max(AsrSegment.media_start_ms)).where(AsrSegment.job_id == job_id, AsrSegment.epoch == 0)) <= 31_000
        assert db.scalar(select(func.count()).select_from(JobChunk).where(JobChunk.stage == "received")) == 0
        assert db.scalars(select(SubtitleVersion)).one().generation_metadata.get("beyond_lead_dropped_ms", 0) > 20_000
    assert sum(fake.asr_calls) < 31 + 12  # 跳过的 30–60 秒不花钱


def test_jump_far_ahead_inside_already_downloaded_audio_still_recognized(client):
    """ISS-060（M2.9 真实 YouTube msipmkp_TiM）：播放器早已把后面都下载好（来源 A 一整条连续的声音），你往前拖过一大段：
    拖到的地方照样切段识别（原来整条被跳过、结束时丢弃）；中间跳过的部分不花钱、声音保留，回退到那里时再处理"""
    job_id = _start(client)
    _pos(client, job_id, 0)
    Capture(client, job_id).send(talk(200), source="a")  # 一整条 0–200 秒
    plan_once()
    _pos(client, job_id, 150_000)  # 往前拖到 150 秒（同一条声音里）
    plan_once()
    with session_scope() as db:
        segs = db.scalars(select(AsrSegment).where(AsrSegment.job_id == job_id)).all()
        # S3 起插件切段、后端按段处理：从“拖到的地方往前 2 秒”所在的那一段起（段最长 10 秒）
        assert any(138_000 <= s.media_start_ms <= 151_000 for s in segs)  # 从拖到的地方附近开始处理
        assert not any(40_000 <= s.media_start_ms < 138_000 for s in segs)  # 跳过的部分不处理（不花钱）
        kept = db.scalar(select(func.coalesce(func.sum(JobChunk.sample_end - JobChunk.sample_start), 0)).where(JobChunk.job_id == job_id, JobChunk.stage == "received", JobChunk.sample_end <= 48_000 + 140 * 16_000))
        assert kept >= 90 * 16_000  # 跳过的部分声音还在（回退时要用），没有被当成已处理删掉
    _pos(client, job_id, 80_000)  # 回退到跳过的中间
    plan_once()
    with session_scope() as db:
        segs = db.scalars(select(AsrSegment).where(AsrSegment.job_id == job_id)).all()
        assert any(77_000 <= s.media_start_ms <= 81_000 for s in segs)  # 回退的地方也切段识别
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "user"})
    fake = Fake()
    drive(fake)
    assert sum(fake.asr_calls) < 200 - 40  # 没看的部分（约 30–78、110–148 秒）仍不花钱


def test_rewind_into_earlier_ahead_audio_goes_first(client):
    """拖回去时，旧段里已提前拿到的声音就是马上要看的：按离当前位置的远近排，不排到最后"""
    job_id = _start(client)
    _pos(client, job_id, 0)
    Capture(client, job_id).send(talk(30), source="a")
    Capture(client, job_id, media_ms=100_000, epoch=1, frame=10**7).send(talk(6), source="a")
    _pos(client, job_id, 100_000, epoch=1)
    _pos(client, job_id, 6_000, epoch=2)  # 拖回 6 秒
    plan_once()
    near = [x for x in items("asr", "queued") if x[5] == 0 and x[3] >= 6_000]
    assert near and min(x[4] for x in near) < E.LOW


# ---------------- 推送与偏好 ----------------


def test_prepared_until_pushed_when_it_changes(client):
    job_id = _start(client)
    _pos(client, job_id, 1_000)
    Capture(client, job_id).send(talk(12), source="a")
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "user"})
    drive(Fake())
    with session_scope() as db:
        vals = [e.payload.get("prepared_until_ms") for e in db.scalars(select(JobEvent).where(JobEvent.job_id == job_id, JobEvent.type == "progress.updated").order_by(JobEvent.event_seq))]
    assert any(v is not None and v >= 8_000 for v in vals)
    with session_scope() as db:
        last = [e.payload for e in db.scalars(select(JobEvent).where(JobEvent.job_id == job_id, JobEvent.type == "progress.updated").order_by(JobEvent.event_seq)) if e.payload.get("prepared_until_ms") is not None][-1]
    assert last["prepared_from_ms"] == 1_000  # 从当前播放位置算起：[1 秒, until] 整段已准备好


def test_prepared_until_not_repeated_without_change(client):
    job_id = _start(client)
    _pos(client, job_id, 1_000)
    Capture(client, job_id).send(talk(6), source="a")
    drive(Fake())
    with session_scope() as db:
        n = db.scalar(select(func.count()).select_from(JobEvent).where(JobEvent.job_id == job_id, JobEvent.type == "progress.updated"))
    plan_once()
    plan_once()
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(JobEvent).where(JobEvent.job_id == job_id, JobEvent.type == "progress.updated")) == n


def test_subtitle_buffering_preference(client):
    login(client)
    me = client.get("/api/v1/me").json()
    assert me["preferences"].get("subtitle_buffering") is None  # 不填视为开（插件按开处理）
    r = client.patch("/api/v1/me/preferences", json={"subtitle_buffering": False})
    assert r.status_code == 200, r.text
    assert client.get("/api/v1/me").json()["preferences"]["subtitle_buffering"] is False
    assert client.patch("/api/v1/me/preferences", json={"subtitle_buffering": "maybe"}).status_code == 422


def test_prepared_until_ignores_overlap_still_being_recognized(client):
    """来源 A 的一段还在排队 / 识别中，预读送来的同一段时间记为“已覆盖”：这时不能算已准备好（S2b 真实冒烟发现，字幕缓冲因此提前放行）"""
    job_id = _start(client)
    _pos(client, job_id, 0)
    Capture(client, job_id, media_ms=0, epoch=0).send(talk(12), source="a")
    plan_once()  # 来源 A 的段排队中（还没识别）
    Capture(client, job_id, media_ms=0, epoch=1, frame=10**6).send(talk(6), source="b")  # 预读送来 0–6 秒：记为已覆盖
    plan_once()
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(AsrSegment).where(AsrSegment.job_id == job_id, AsrSegment.epoch == 1, AsrSegment.status == "covered")) >= 1
        from vco.app import jobs as J
        from vco.models import Job
        job = db.get(Job, job_id)
        assert J.prepared_until(db, job, db.get(SubtitleVersion, job.version_id)) is None  # 还没准备好
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "user"})
    drive(Fake())
    with session_scope() as db:
        job = db.get(Job, job_id)
        p = J.prepared_until(db, job, db.get(SubtitleVersion, job.version_id))
    assert p is not None and p >= 8_000  # 来源 A 那段识别、翻译完后才算准备好


def test_prefetch_failure_reason_recorded(client):
    """ISS-053：预读失败原因随播放位置报告存入任务记录，只留最近 20 条；不认识的原因拒绝"""
    job_id = _start(client)
    for i in range(22):
        r = client.post(f"/api/v1/jobs/{job_id}/playback", json={"position_ms": 1000 + i, "rate": 1.0, "epoch": 0, "prefetch_failure": "timeout" if i % 2 else "seek_back"})
        assert r.status_code == 200, r.text
    assert client.post(f"/api/v1/jobs/{job_id}/playback", json={"position_ms": 1, "rate": 1.0, "epoch": 0, "prefetch_failure": "whatever"}).status_code == 422
    with session_scope() as db:
        from vco.models import Job
        fails = db.get(Job, job_id).capture["prefetch_failures"]
    assert len(fails) == 20 and fails[-1]["reason"] == "timeout" and fails[-1]["position_ms"] == 1021
