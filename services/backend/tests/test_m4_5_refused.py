"""M4.5 ISS-094：被模型拒绝翻译的句数交给插件——任务进度 progress.refused、已保存字幕 refused_cues；
接着生成时从这次重新计数（与 failed_cues 相同），已保存字幕里不超过还没翻译的句数。模型调用用 httpx.MockTransport 模拟。
"""

from __future__ import annotations

from sqlalchemy import select, update

from tests.conftest import login
from tests.test_human_path import _cues, _job, _status, _upload, _video
from tests.test_m4_4_anthropic import FakeAnthropic, _anthropic_profile, _run
from vco.db import session_scope
from vco.models import SubtitleVersion
from vco.worker import main as worker


def _match(client, vid):
    r = client.post("/api/v1/subtitle-matches", json={"video_id": vid, "source_language": "auto", "target_language": "zh-Hans", "domain": {"id": "computing"}})
    assert r.status_code == 200, r.text
    return r.json()["match"]


def _refused_partial(client):
    """45 行：第一批 8 句被拒、第二批 37 句翻好 → 部分完成，8 句被拒（第一批先翻 8 句，ISS-180）"""
    login(client)
    pid = _anthropic_profile(client)
    vid = _video(client)
    job_id = _job(client, vid, pid)
    _upload(client, job_id, _cues(45))
    _run(FakeAnthropic(plan=["refusal"]))
    return vid, pid, job_id


def test_refused_count_in_job_progress_and_saved_match(client):
    vid, _, job_id = _refused_partial(client)
    j = _status(client, job_id)
    assert j["status"] == "partial" and j["progress"]["failed"] == 8 and j["progress"]["refused"] == 8  # 被拒的是第一批 8 句（ISS-180）
    m = _match(client, vid)
    assert m["untranslated_cues"] == 8 and m["refused_cues"] == 8
    cues = client.get(f"/api/v1/subtitle-versions/{m['id']}/cues").json()
    assert cues["version"]["refused_cues"] == 8


def test_no_refusal_reports_zero(client):
    login(client)
    vid = _video(client)
    job_id = _job(client, vid, _anthropic_profile(client))
    _upload(client, job_id, _cues(3))
    _run(FakeAnthropic())
    j = _status(client, job_id)
    assert j["status"] == "completed" and j["progress"]["refused"] == 0
    assert _match(client, vid)["refused_cues"] == 0


def test_continue_recounts_refused(client):
    """接着生成：被拒的句子再翻成功后，不再显示旧的被拒句数"""
    vid, pid, _ = _refused_partial(client)
    ver = _match(client, vid)["id"]
    r = client.post("/api/v1/jobs", json={"video_id": vid, "target_language": "zh-Hans", "domain": {"id": "computing"}, "source_path": "human_caption", "translation_profile_id": pid, "video_meta": {"title": "Demo"}, "continue_version_id": ver}, headers={"Idempotency-Key": "key-m45-refused-002"})
    assert r.status_code == 201, r.text
    job2 = r.json()["job"]["id"]
    assert _status(client, job2)["progress"] is None or _status(client, job2)["progress"]["refused"] == 0
    worker.process_one("w1")
    _upload(client, job2, _cues(45))
    _run(FakeAnthropic())
    j = _status(client, job2)
    assert j["status"] == "completed" and j["progress"]["refused"] == 0
    m = _match(client, vid)
    assert m["untranslated_cues"] == 0 and m["refused_cues"] == 0


def test_saved_refused_not_more_than_untranslated(client):
    """已保存字幕：被拒句数不超过还没翻译的句数（记录与字幕不一致时按字幕为准）"""
    vid, _, _ = _refused_partial(client)
    with session_scope() as db:
        v = db.scalars(select(SubtitleVersion)).one()
        db.execute(update(SubtitleVersion).where(SubtitleVersion.id == v.id).values(generation_metadata={**(v.generation_metadata or {}), "refused_cues": 999}))
    m = _match(client, vid)
    assert m["untranslated_cues"] == 8 and m["refused_cues"] == 8


def test_audio_path_refused_count_in_progress_and_saved(client, monkeypatch):
    """录声音路径（独立审查中 1）：被拒的句子也计入任务进度与已保存字幕（录声音的字幕也有原文记录，面板同样显示句数与被拒说明）"""
    from tests.test_m4_4_anthropic import test_refusal_in_audio_path_not_requeued

    test_refusal_in_audio_path_not_requeued(client, monkeypatch)
    with session_scope() as db:
        from vco.models import Job

        job_id, ver = db.execute(select(Job.id, Job.version_id)).one()
    j = _status(client, job_id)
    assert j["progress"]["refused"] >= 1 and j["progress"]["refused"] == j["progress"]["failed"]
    v = client.get(f"/api/v1/subtitle-versions/{ver}/cues").json()["version"]
    assert v["untranslated_cues"] >= 1 and v["refused_cues"] == v["untranslated_cues"]
