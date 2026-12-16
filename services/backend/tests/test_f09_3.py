"""F09.3 部分字幕接着做：接着做的检查、人工字幕路径只翻没翻好的句子、人工字幕被改过、录音路径“两段 + 补中间”
（已识别部分不再识别、句子编号不冲突、按整份字幕判断完整）、上次翻译失败的句子补翻、ISS-043（需要处理时已付费结果照常保存）。

模型调用用 httpx.MockTransport 模拟（不访问外部服务）。
"""

from __future__ import annotations

import pytest

from sqlalchemy import func, select, update

from tests.conftest import login, new_client
from tests.test_audio_path import Capture, Fake, _profiles
from tests.test_engine import _parallel, drive, talk  # noqa: F401（_parallel 自动使用：并行方式）
from tests.test_human_path import FakeModel, _cues, _run, _translation_profile, _upload, _video
from vco.db import session_scope
from vco.models import AsrSegment, Job, LibraryItem, SourceCue, SubtitleVersion, TranslatedCue
from vco.worker import main as worker

# 本文件验的规则与第一批大小无关，数字按 40 句一批写：第一批也按 40 句（ISS-180；第一批先翻 8 句见 test_iss180）
pytestmark = pytest.mark.usefixtures("big_first_batch")


def _match(client, vid, target="zh-Hans", domain=None):
    r = client.post("/api/v1/subtitle-matches", json={"video_id": vid, "source_language": "auto", "target_language": target, "domain": domain or {"id": "computing"}})
    assert r.status_code == 200, r.text
    return r.json()["match"]


def _post_job(client, body, key):
    return client.post("/api/v1/jobs", json=body, headers={"Idempotency-Key": key})


def _human_body(vid, pid, **over):
    return {"video_id": vid, "target_language": "zh-Hans", "domain": {"id": "computing"}, "source_path": "human_caption", "translation_profile_id": pid, "video_meta": {"title": "Demo"}, **over}


def _human_partial(client):
    """人工字幕 50 行：第一批 40 句翻好，第二批 10 句翻译失败 → 部分字幕。返回 (视频, 配置, 版本, 第一次任务)"""
    login(client)
    pid = _translation_profile(client)
    vid = _video(client)
    r = _post_job(client, _human_body(vid, pid), "key-f093-h-001")
    assert r.status_code == 201, r.text
    job_id = r.json()["job"]["id"]
    assert _upload(client, job_id, _cues(50)).json()["accepted"]
    _run(FakeModel(plan=[None, "bad", "bad", "bad", "bad"]))
    j = client.get(f"/api/v1/jobs/{job_id}").json()
    assert j["status"] == "partial", j
    return vid, pid, j["version_id"], job_id


def _counts(version_id):
    with session_scope() as db:
        done = db.scalar(select(func.count()).select_from(TranslatedCue).where(TranslatedCue.version_id == version_id, TranslatedCue.finalized.is_(True)))
        items = db.scalar(select(func.count()).select_from(LibraryItem))
        versions = db.scalar(select(func.count()).select_from(SubtitleVersion))
        return done, items, versions


# ---------------- 人工字幕路径 ----------------


def test_human_continue_translates_only_missing_and_completes(client):
    vid, pid, ver, first = _human_partial(client)
    m = _match(client, vid)
    assert m["id"] == ver and m["status"] == "partial" and m["source_kind"] == "human_caption" and m["untranslated_cues"] == 10
    done0, items0, versions0 = _counts(ver)
    r = _post_job(client, _human_body(vid, pid, continue_version_id=ver), "key-f093-h-002")
    assert r.status_code == 201, r.text
    job = r.json()["job"]
    assert job["version_id"] == ver and job["parent_job_id"] == first and job["mode"] == "fill_gaps"
    worker.process_one("w1")
    assert client.get(f"/api/v1/jobs/{job['id']}").json()["status"] == "awaiting_capture"  # 先核对这次的人工字幕
    assert _upload(client, job["id"], _cues(50)).json()["accepted"]
    fake = FakeModel()
    _run(fake)
    j = client.get(f"/api/v1/jobs/{job['id']}").json()
    assert j["status"] == "completed", j
    assert sum(len(c) for c in fake.calls) == 10  # 只翻上次没翻好的 10 句
    done1, items1, versions1 = _counts(ver)
    assert done1 == 50 and items1 == items0 and versions1 == versions0  # 写进原来那一份，不另建
    m = _match(client, vid)
    assert m["id"] == ver and m["status"] == "complete" and m["untranslated_cues"] == 0


def test_human_continue_captions_changed_ends_without_model_calls(client):
    vid, pid, ver, _ = _human_partial(client)
    job_id = _post_job(client, _human_body(vid, pid, continue_version_id=ver), "key-f093-h-003").json()["job"]["id"]
    worker.process_one("w1")
    changed = _cues(50)
    changed[3]["text"] = "Edited by the creator."
    r = _upload(client, job_id, changed)
    assert r.status_code == 200 and r.json()["accepted"] is False
    fake = FakeModel()
    _run(fake)
    j = client.get(f"/api/v1/jobs/{job_id}").json()
    assert j["status"] == "failed" and j["error_code"] == "source.changed"
    assert fake.calls == []
    m = _match(client, vid)
    assert m["id"] == ver and m["status"] == "partial" and m["untranslated_cues"] == 10  # 原字幕不变


def test_human_continue_stopped_then_continue_again(client):
    """接着做中途停止：字幕保留为部分，还能再接着做"""
    vid, pid, ver, _ = _human_partial(client)
    j1 = _post_job(client, _human_body(vid, pid, continue_version_id=ver), "key-f093-h-004").json()["job"]["id"]
    client.post(f"/api/v1/jobs/{j1}/cancel")
    assert _match(client, vid)["status"] == "partial"
    j2 = _post_job(client, _human_body(vid, pid, continue_version_id=ver), "key-f093-h-005")
    assert j2.status_code == 201, j2.text
    j2 = j2.json()["job"]["id"]
    worker.process_one("w1")
    _upload(client, j2, _cues(50))
    _run(FakeModel())
    assert client.get(f"/api/v1/jobs/{j2}").json()["status"] == "completed"


def test_not_continuable_cases(client, app):
    vid, pid, ver, _ = _human_partial(client)
    cases = [
        ({"continue_version_id": ver, "target_language": "ja"}, 409, "version.not_continuable"),  # 目标语言不同
        ({"continue_version_id": ver, "domain": {"id": "general"}}, 409, "version.not_continuable"),  # 领域不同
        ({"continue_version_id": ver, "source_path": "audio", "audio_upload": "segments"}, 409, "version.not_continuable"),  # 来源不同
        ({"continue_version_id": ver, "source_language": "ja"}, 409, "version.not_continuable"),  # 源语言不同
        ({"continue_version_id": "sub_nonexistent"}, 409, "version.not_continuable"),
        ({"continue_version_id": ver, "force_regenerate": True}, 422, "request.invalid"),
    ]
    for i, (over, status, code) in enumerate(cases):
        r = _post_job(client, _human_body(vid, pid, **over), f"key-f093-nc-{i:03d}")
        assert r.status_code == status and r.json()["code"] == code, (over, r.text)
    # 别人的字幕：同样不能（不透露是否存在）
    other = new_client(app)
    login(other, "other@example.com")
    opid = _translation_profile(other)
    r = _post_job(other, _human_body(vid, opid, continue_version_id=ver), "key-f093-nc-100")
    assert r.status_code == 409 and r.json()["code"] == "version.not_continuable"
    # 完整字幕：不能接着做
    with session_scope() as db:
        db.execute(update(SubtitleVersion).where(SubtitleVersion.id == ver).values(status="complete"))
    r = _post_job(client, _human_body(vid, pid, continue_version_id=ver), "key-f093-nc-101")
    assert r.status_code == 409 and r.json()["code"] == "version.not_continuable"
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(Job)) == 1  # 都没有建任务


def test_continue_blocked_by_active_job(client):
    vid, pid, ver, _ = _human_partial(client)
    other_vid = _video(client, vid="bbbbbbbbbbb")
    assert _post_job(client, _human_body(other_vid, pid), "key-f093-act-001").status_code == 201
    r = _post_job(client, _human_body(vid, pid, continue_version_id=ver), "key-f093-act-002")
    assert r.status_code == 409 and r.json()["code"] == "job.active_exists"
    assert _match(client, vid)["status"] == "partial"  # 没建任务时这份字幕不改状态


# ---------------- 录音路径：前后两段 + 补中间（Plan 5.1） ----------------


def _audio_body(vid, profiles, **over):
    t, a = profiles
    return {"video_id": vid, "target_language": "zh-Hans", "domain": {"id": "general"}, "source_path": "audio", "audio_upload": "segments", "translation_profile_id": t, "asr_profile_id": a, "video_meta": {"title": "Demo"}, **over}


def _segments(version_id):
    with session_scope() as db:
        return [(s.job_id, s.status, s.media_start_ms, s.media_end_ms) for s in db.scalars(select(AsrSegment).where(AsrSegment.version_id == version_id).order_by(AsrSegment.id))]


def test_audio_two_parts_then_fill_middle_becomes_complete(client):
    login(client)
    profiles = _profiles(client)
    vid = _video(client, duration_ms=30_000)
    fake = Fake(asr=lambda d: [{"start": 0.0, "end": min(d, 2.4), "text": "Hello there."}])
    # 第一次：看 0–9 秒，拖到 21 秒看到结束，关浏览器
    first = _post_job(client, _audio_body(vid, profiles), "key-f093-a-001").json()["job"]["id"]
    worker.process_one("w1")
    cap = Capture(client, first, media_ms=0)
    cap.send(talk(9))
    cap.seek(21_000)
    cap.send(talk(9))
    client.post(f"/api/v1/jobs/{first}/capture-end", json={"reason": "closed"})
    drive(fake)
    j = client.get(f"/api/v1/jobs/{first}").json()
    assert j["status"] == "partial", j
    ver = j["version_id"]
    m = _match(client, vid, domain={"id": "general"})
    assert m["id"] == ver and m["status"] == "partial" and m["source_kind"] == "audio"
    calls_first = len(fake.asr_calls)
    with session_scope() as db:
        ids_first = set(db.scalars(select(SourceCue.cue_id).join(SubtitleVersion, SubtitleVersion.source_track_id == SourceCue.track_id).where(SubtitleVersion.id == ver)).all())
    # 接着做：插件段号、帧号又从 0 起算（与第一次相同），从 6 秒看到 24 秒（前后各与已有部分重叠 3 秒）
    r = _post_job(client, _audio_body(vid, profiles, continue_version_id=ver), "key-f093-a-002")
    assert r.status_code == 201, r.text
    job = r.json()["job"]["id"]
    worker.process_one("w1")
    cap2 = Capture(client, job, media_ms=6_000)
    cap2.send(talk(18))
    client.post(f"/api/v1/jobs/{job}/capture-end", json={"reason": "closed"})
    drive(fake)
    j = client.get(f"/api/v1/jobs/{job}").json()
    assert j["status"] == "completed", (j, _segments(ver))
    # 已有部分没有再识别：这次送识别的段都在 9–21 秒附近
    sent = [(s, e) for jid, st, s, e in _segments(ver) if jid == job and st == "done"]
    assert sent and all(s >= 8_000 and e <= 21_000 for s, e in sent), sent  # 交界处已识别的部分也截掉了（第一次的字幕扣了 80 毫秒录音延迟）
    assert len(fake.asr_calls) - calls_first == len(sent)
    with session_scope() as db:
        rows = db.execute(select(SourceCue.cue_id, SourceCue.start_ms).join(SubtitleVersion, SubtitleVersion.source_track_id == SourceCue.track_id).where(SubtitleVersion.id == ver)).all()
        ids = {r[0] for r in rows}
        assert ids_first <= ids and len(ids) > len(ids_first)  # 上次的句子都在，新句子没有因编号相同被丢掉
        starts = sorted(r[1] for r in rows)
        assert all(b - a >= 500 for a, b in zip(starts, starts[1:])), (str(starts), str([x[1:] for x in _segments(ver) if x[0] == job]))  # 没有重复的句子
        assert db.scalar(select(func.count()).select_from(TranslatedCue).where(TranslatedCue.version_id == ver, TranslatedCue.finalized.is_(True))) == len(ids)
    m = _match(client, vid, domain={"id": "general"})
    assert m["id"] == ver and m["status"] == "complete"


def test_audio_continue_skipping_middle_stays_partial(client):
    """接着做时又直接拖过中间：中间仍没有字幕，仍为部分，还能再接着做"""
    login(client)
    profiles = _profiles(client)
    vid = _video(client, duration_ms=30_000)
    fake = Fake()
    first = _post_job(client, _audio_body(vid, profiles), "key-f093-a-011").json()["job"]["id"]
    worker.process_one("w1")
    cap = Capture(client, first)
    cap.send(talk(9))
    client.post(f"/api/v1/jobs/{first}/capture-end", json={"reason": "closed"})
    drive(fake)
    ver = client.get(f"/api/v1/jobs/{first}").json()["version_id"]
    job = _post_job(client, _audio_body(vid, profiles, continue_version_id=ver), "key-f093-a-012").json()["job"]["id"]
    worker.process_one("w1")
    Capture(client, job, media_ms=24_000).send(talk(6))
    client.post(f"/api/v1/jobs/{job}/capture-end", json={"reason": "ended"})
    drive(fake)
    assert client.get(f"/api/v1/jobs/{job}").json()["status"] == "partial"
    assert _match(client, vid, domain={"id": "general"})["status"] == "partial"


def test_audio_old_failed_translation_retranslated(client):
    """上次没翻译成功的句子：接着做一开始就补（Q3），即使这次没有新声音"""
    login(client)
    profiles = _profiles(client)
    vid = _video(client, duration_ms=30_000)
    first = _post_job(client, _audio_body(vid, profiles), "key-f093-a-021").json()["job"]["id"]
    worker.process_one("w1")
    Capture(client, first).send(talk(9))
    client.post(f"/api/v1/jobs/{first}/capture-end", json={"reason": "closed"})

    class Bad(Fake):
        def handler(self, req):
            if not req.url.path.endswith("/audio/transcriptions"):
                import httpx

                self.tr_calls.append([])
                return httpx.Response(200, json={"choices": [{"message": {"content": "sorry"}}], "usage": {"prompt_tokens": 1, "completion_tokens": 1}})
            return super().handler(req)

    drive(Bad())
    j = client.get(f"/api/v1/jobs/{first}").json()
    ver = j["version_id"]
    assert j["status"] in ("partial", "failed")
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(TranslatedCue).where(TranslatedCue.version_id == ver, TranslatedCue.finalized.is_(True))) == 0
        db.execute(update(SubtitleVersion).where(SubtitleVersion.id == ver).values(status="partial"))
    good = Fake()
    job = _post_job(client, _audio_body(vid, profiles, continue_version_id=ver), "key-f093-a-022").json()["job"]["id"]
    worker.process_one("w1")
    Capture(client, job, media_ms=9_000).send(talk(3))  # 刚开始，只送了一点新声音
    drive(good)
    assert good.tr_calls, "上次没翻好的句子应已补翻"
    with session_scope() as db:
        old = db.scalars(select(SourceCue.cue_id).join(SubtitleVersion, SubtitleVersion.source_track_id == SourceCue.track_id).where(SubtitleVersion.id == ver, SourceCue.start_ms < 9_000)).all()
        done = set(db.scalars(select(TranslatedCue.cue_id).where(TranslatedCue.version_id == ver, TranslatedCue.finalized.is_(True))).all())
        assert old and set(old) <= done


def test_epoch_base_separates_cue_ids(client):
    """接着做的段号起点 = 这份字幕已用过的最大段号 + 1；第一次为 0"""
    login(client)
    profiles = _profiles(client)
    vid = _video(client, duration_ms=30_000)
    first = _post_job(client, _audio_body(vid, profiles), "key-f093-a-031").json()["job"]["id"]
    worker.process_one("w1")
    cap = Capture(client, first)
    cap.send(talk(3))
    cap.seek(20_000)
    cap.send(talk(3))  # 第一次用了段号 0、1
    client.post(f"/api/v1/jobs/{first}/capture-end", json={"reason": "closed"})
    drive(Fake())
    ver = client.get(f"/api/v1/jobs/{first}").json()["version_id"]
    job = _post_job(client, _audio_body(vid, profiles, continue_version_id=ver), "key-f093-a-032").json()["job"]["id"]
    with session_scope() as db:
        assert (db.get(Job, first).config_snapshot or {}).get("epoch_base", 0) == 0
        assert db.get(Job, job).config_snapshot["epoch_base"] == 2


# ---------------- ISS-043 ----------------


def test_iss043_paid_asr_result_kept_when_profile_deleted(client):
    """识别调用进行中删除识别配置、任务转为“需要处理”：已付费的识别结果照常保存，不记缺口（并行方式；ISS-043）"""
    from tests.test_engine import plan_once
    from vco.worker import engine as E

    login(client)
    t, a = _profiles(client)
    vid = _video(client, duration_ms=30_000)
    job = _post_job(client, _audio_body(vid, (t, a)), "key-f093-i-001").json()["job"]["id"]
    worker.process_one("w1")
    Capture(client, job).send(talk(3))
    plan_once()

    class Delete(Fake):
        def handler(self, req):
            if req.url.path.endswith("/audio/transcriptions"):
                assert client.delete(f"/api/v1/model-profiles/{a}").status_code in (200, 204)
            return super().handler(req)

    E.process_item("w1:s0", http_factory=Delete().factory())
    assert client.get(f"/api/v1/jobs/{job}").json()["status"] == "blocked_configuration"
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(SourceCue)) >= 1
        assert db.scalar(select(func.count()).select_from(AsrSegment).where(AsrSegment.status.in_(("unknown", "failed")))) == 0


# ---------------- 其他异常 ----------------


def test_continue_after_blocked_expired_stop(client):
    """“需要处理”超时自动停止的字幕（F09.2）：可以接着做；停止时没送识别的段这次重新识别"""
    from datetime import timedelta

    from vco.app.common import utcnow

    login(client)
    t, a = _profiles(client)
    vid = _video(client, duration_ms=12_000)
    first = _post_job(client, _audio_body(vid, (t, a)), "key-f093-x-001").json()["job"]["id"]
    worker.process_one("w1")
    Capture(client, first).send(talk(6))
    drive(Fake())
    with session_scope() as db:
        db.execute(update(Job).where(Job.id == first).values(status="blocked_configuration", error_code="model.quota_exceeded", updated_at=utcnow() - timedelta(days=2)))
        assert worker.expire_blocked(db) == 1
    j = client.get(f"/api/v1/jobs/{first}").json()
    assert j["status"] == "cancelled" and j["error_code"] == "job.blocked_expired"
    ver = j["version_id"]
    assert _match(client, vid, domain={"id": "general"})["status"] == "partial"
    job = _post_job(client, _audio_body(vid, (t, a), continue_version_id=ver), "key-f093-x-002")
    assert job.status_code == 201, job.text
    job = job.json()["job"]["id"]
    worker.process_one("w1")
    Capture(client, job).send(talk(12))
    client.post(f"/api/v1/jobs/{job}/capture-end", json={"reason": "ended"})
    drive(Fake())
    assert client.get(f"/api/v1/jobs/{job}").json()["status"] == "completed"


def test_continue_no_audio_keeps_old_subtitles(client):
    """接着做一点声音也没收到就关页：任务失败，原来那一份仍为部分、内容不变，还能再接着做"""
    login(client)
    profiles = _profiles(client)
    vid = _video(client, duration_ms=30_000)
    first = _post_job(client, _audio_body(vid, profiles), "key-f093-x-011").json()["job"]["id"]
    worker.process_one("w1")
    Capture(client, first).send(talk(6))
    client.post(f"/api/v1/jobs/{first}/capture-end", json={"reason": "closed"})
    drive(Fake())
    ver = client.get(f"/api/v1/jobs/{first}").json()["version_id"]
    before = _counts(ver)[0]
    job = _post_job(client, _audio_body(vid, profiles, continue_version_id=ver), "key-f093-x-012").json()["job"]["id"]
    worker.process_one("w1")
    client.post(f"/api/v1/jobs/{job}/capture-end", json={"reason": "closed"})
    drive(Fake())
    j = client.get(f"/api/v1/jobs/{job}").json()
    assert j["status"] == "failed" and j["error_code"] == "capture.no_audio"
    m = _match(client, vid, domain={"id": "general"})
    assert m["id"] == ver and m["status"] == "partial" and _counts(ver)[0] == before
    assert _post_job(client, _audio_body(vid, profiles, continue_version_id=ver), "key-f093-x-013").status_code == 201


def test_continue_idempotent_same_key(client):
    vid, pid, ver, _ = _human_partial(client)
    body = _human_body(vid, pid, continue_version_id=ver)
    a = _post_job(client, body, "key-f093-idem-01")
    b = _post_job(client, body, "key-f093-idem-01")
    assert a.status_code == 201 and b.status_code == 200 and a.json()["job"]["id"] == b.json()["job"]["id"]


# ---------------- 独立审查后补充 ----------------


def test_q4_models_used_before_and_after_are_both_recorded(client):
    """接着做时换了翻译模型：字幕信息记下前后用过的模型（Q4）"""
    from vco.models import ModelProfile

    vid, pid, ver, _ = _human_partial(client)
    with session_scope() as db:
        db.execute(update(ModelProfile).where(ModelProfile.id == pid).values(model="m-translate-2"))
    job = _post_job(client, _human_body(vid, pid, continue_version_id=ver), "key-f093-q4-001").json()["job"]["id"]
    worker.process_one("w1")
    _upload(client, job, _cues(50))
    _run(FakeModel())
    with session_scope() as db:
        meta = db.get(SubtitleVersion, ver).generation_metadata
        assert meta["translation_model"] == "m-translate" and meta["translation_models"] == ["m-translate", "m-translate-2"]


def test_simulated_partial_not_continuable_in_real_mode(client, monkeypatch):
    vid, pid, ver, _ = _human_partial(client)
    with session_scope() as db:
        v = db.get(SubtitleVersion, ver)
        v.generation_metadata = {**(v.generation_metadata or {}), "simulated": True}
    import vco.app.jobs as J

    monkeypatch.setattr(J, "fake_model_provider", lambda s: False)
    r = _post_job(client, _human_body(vid, pid, continue_version_id=ver), "key-f093-sim-001")
    assert r.status_code == 409 and r.json()["code"] == "version.not_continuable"


def test_second_continue_while_first_running_says_active(client):
    """两台电脑同时接着做：后一个看到“已有进行中任务”（Plan 3.1）"""
    vid, pid, ver, _ = _human_partial(client)
    a = _post_job(client, _human_body(vid, pid, continue_version_id=ver), "key-f093-two-001")
    b = _post_job(client, _human_body(vid, pid, continue_version_id=ver), "key-f093-two-002")
    assert a.status_code == 201
    assert b.status_code == 409 and b.json()["code"] == "job.active_exists" and b.json()["details"]["active_job_id"] == a.json()["job"]["id"]


def test_old_unknown_segment_recognized_again_once(client):
    """上次结果不明（崩溃时在途）的段：接着做时这段视频时间重新识别，且只识别 1 次"""
    login(client)
    profiles = _profiles(client)
    vid = _video(client, duration_ms=12_000)
    first = _post_job(client, _audio_body(vid, profiles), "key-f093-u-001").json()["job"]["id"]
    worker.process_one("w1")
    Capture(client, first).send(talk(12))
    client.post(f"/api/v1/jobs/{first}/capture-end", json={"reason": "ended"})
    drive(Fake())
    with session_scope() as db:
        seg = db.scalars(select(AsrSegment).where(AsrSegment.job_id == first, AsrSegment.status == "done").order_by(AsrSegment.media_start_ms).offset(1).limit(1)).one()
        lo, hi = seg.media_start_ms, seg.media_end_ms
        seg.status = "unknown"  # 当时崩溃，结果不明（记为缺口）
        v = db.get(SubtitleVersion, client.get(f"/api/v1/jobs/{first}").json()["version_id"])
        v.status = "partial"
        ver = v.id
        for c in db.scalars(select(SourceCue).where(SourceCue.track_id == v.source_track_id, SourceCue.start_ms >= lo, SourceCue.start_ms < hi)).all():
            db.delete(c)
    job = _post_job(client, _audio_body(vid, profiles, continue_version_id=ver), "key-f093-u-002").json()["job"]["id"]
    worker.process_one("w1")
    Capture(client, job).send(talk(12))
    client.post(f"/api/v1/jobs/{job}/capture-end", json={"reason": "ended"})
    fake = Fake()
    drive(fake)
    with session_scope() as db:
        again = db.scalars(select(AsrSegment).where(AsrSegment.job_id == job, AsrSegment.attempts >= 1)).all()
    assert again and all(s.attempts == 1 for s in again)
    assert all(s.media_start_ms < hi and s.media_end_ms > lo for s in again)  # 只识别缺口那段附近
    assert len(fake.asr_calls) == len(again)
    assert client.get(f"/api/v1/jobs/{job}").json()["status"] == "completed"
