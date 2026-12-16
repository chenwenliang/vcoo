"""F10.7 资料库里的任务入口：需要处理 / 进行中的任务状态（ISS-068）、能否在原站接着生成与跳到哪里、恢复的越权与已结束。"""

from __future__ import annotations

from sqlalchemy import update

from tests.conftest import login, new_client
from tests.test_library import _groups, _seed, _uid
from vco.db import session_scope
from vco.models import Job, SubtitleVersion


def _set_job(ver: str, **values) -> str:
    with session_scope() as db:
        db.execute(update(Job).where(Job.version_id == ver).values(**values))
        return db.query(Job.id).filter(Job.version_id == ver).scalar()


def _entry(client, item: str) -> dict:
    r = client.get(f"/api/v1/library/{item}")
    assert r.status_code == 200, r.text
    return r.json()


def test_blocked_job_shown_as_blocked_with_reason(client):
    login(client)
    me = _uid(client)
    item, ver = _seed(me, kind="human_caption", duration=60_000, cues=[(0, "a", "甲"), (3000, "b", None)], job_status="blocked_configuration")
    job = _set_job(ver, error_code="model.quota_exceeded", error_purpose="translation", config_snapshot={"source_path": "human_caption"})
    it = _groups(client)["items"][0]["versions"][0]
    assert it["job"] == {"id": job, "status": "blocked", "error_code": "model.quota_exceeded", "error_purpose": "translation", "source_path": "human_caption"}
    assert it["continue_at_ms"] is None  # 有需要处理的任务：不能接着生成
    d = _entry(client, item)
    assert d["job"]["status"] == "blocked"
    # 覆盖计算不变：没译文的句子仍是“还没翻译到”，详情不显示成翻译没成功
    lines = client.get(f"/api/v1/library/{item}/timeline").json()["lines"]
    assert [x["kind"] for x in lines if x["kind"] in ("cue", "failed")] == ["cue"]


def test_running_job(client):
    login(client)
    me = _uid(client)
    _, ver = _seed(me, segs=[(0, 60_000, "done")], job_status="running")
    _set_job(ver, config_snapshot={"source_path": "audio"})
    it = _groups(client)["items"][0]["versions"][0]
    assert it["job"]["status"] == "running" and it["job"]["source_path"] == "audio" and it["continue_at_ms"] is None


def test_finished_job_has_no_job(client):
    login(client)
    me = _uid(client)
    _seed(me, segs=[(0, 60_000, "done")], job_status="partial")
    it = _groups(client)["items"][0]["versions"][0]
    assert it["job"] is None


def test_continue_at_first_gap(client):
    login(client)
    me = _uid(client)
    _seed(me, duration=600_000, segs=[(0, 100_000, "done"), (200_000, 600_000, "done")])
    assert _groups(client)["items"][0]["versions"][0]["continue_at_ms"] == 100_000


def test_continue_at_unknown_duration_goes_to_end(client):
    login(client)
    me = _uid(client)
    _seed(me, duration=None, segs=[(0, 130_000, "done")])
    assert _groups(client)["items"][0]["versions"][0]["continue_at_ms"] == 130_000


def test_continue_at_first_untranslated(client):
    login(client)
    me = _uid(client)
    _seed(me, kind="human_caption", duration=60_000, cues=[(0, "a", "甲"), (12_000, "b", None), (20_000, "c", None)])
    assert _groups(client)["items"][0]["versions"][0]["continue_at_ms"] == 12_000


def test_not_continuable_cases(client, app):
    login(client)
    me = _uid(client)
    segs = [(0, 100_000, "done")]
    _seed(me, title="complete", status="complete", segs=segs, job_status="completed")
    _, changed = _seed(me, title="changed", kind="human_caption", duration=60_000, cues=[(0, "a", "甲"), (3000, "b", None)], job_status="failed")
    _set_job(changed, error_code="source.changed")
    other = new_client(app)
    login(other, "other-f107@example.com")
    _, shared = _seed(me, title="from-share", segs=segs, grant_from=_uid(other))
    with session_scope() as db:
        db.get(SubtitleVersion, shared).owner_id = _uid(other)  # 别人的字幕，共享给我
    got = {v["title"]: v["continue_at_ms"] for g in _groups(client)["items"] for v in g["versions"]}
    assert got["complete"] is None and got["changed"] is None and got["from-share"] is None


def test_simulated_not_continuable_in_real_mode(client, monkeypatch):
    import vco.app.jobs as jobs

    monkeypatch.setattr(jobs, "fake_model_provider", lambda _s: False)
    login(client)
    me = _uid(client)
    _, sim = _seed(me, segs=[(0, 100_000, "done")])
    with session_scope() as db:
        db.get(SubtitleVersion, sim).generation_metadata = {"simulated": True}
    assert _groups(client)["items"][0]["versions"][0]["continue_at_ms"] is None


def test_source_changed_then_later_job_ok(client):
    """作者改过后又有一次正常结束的任务（例如改回去了）：按最近一次判断，可以接着生成"""
    login(client)
    me = _uid(client)
    item, ver = _seed(me, kind="human_caption", duration=60_000, cues=[(0, "a", "甲"), (3000, "b", None)], job_status="failed")
    _set_job(ver, error_code="source.changed")
    assert _entry(client, item)["continue_at_ms"] is None
    from datetime import timedelta

    from vco.app.common import utcnow
    from vco.ids import new_id

    with session_scope() as db:
        v = db.get(SubtitleVersion, ver)
        db.add(Job(id=new_id("job"), owner_id=me, video_id=v.video_id, version_id=ver, mode="fill_gaps", source_policy="audio", status="partial", config_snapshot={}, idempotency_key=new_id("k"), request_hash="y", created_at=utcnow() + timedelta(seconds=1)))
    assert _entry(client, item)["continue_at_ms"] == 3000


def test_resume_other_users_job_not_found(client, app):
    login(client)
    me = _uid(client)
    _, ver = _seed(me, segs=[(0, 60_000, "done")], job_status="blocked_configuration")
    job = _set_job(ver, error_code="model.quota_exceeded", error_purpose="translation")
    other = new_client(app)
    login(other, "other-f107b@example.com")
    assert other.post(f"/api/v1/jobs/{job}/resume").status_code == 404
    with session_scope() as db:
        assert db.get(Job, job).status == "blocked_configuration"


def test_resume_finished_job_rejected(client):
    login(client)
    me = _uid(client)
    _, ver = _seed(me, segs=[(0, 60_000, "done")], job_status="cancelled")
    job = _set_job(ver, error_code=None)
    r = client.post(f"/api/v1/jobs/{job}/resume")
    assert r.status_code == 409 and r.json()["code"] == "job.invalid_transition"


def test_resume_blocked_job_from_website(client):
    login(client)
    me = _uid(client)
    item, ver = _seed(me, segs=[(0, 60_000, "done")], job_status="blocked_configuration")
    job = _set_job(ver, error_code="model.quota_exceeded", error_purpose="translation")
    r = client.post(f"/api/v1/jobs/{job}/resume")
    assert r.status_code == 200 and r.json()["status"] == "probing"
    assert _entry(client, item)["job"]["status"] == "running"


def test_shared_item_has_no_owner_job(client, app):
    """来自共享的字幕不带原作者的任务状态（独立审查低 8）"""
    login(client)
    me = _uid(client)
    other = new_client(app)
    login(other, "other-f107c@example.com")
    _, ver = _seed(me, title="from-share", segs=[(0, 60_000, "done")], grant_from=_uid(other), job_status="blocked_configuration")
    _set_job(ver, error_code="model.quota_exceeded", error_purpose="translation")
    with session_scope() as db:
        db.get(SubtitleVersion, ver).owner_id = _uid(other)
    it = _groups(client)["items"][0]["versions"][0]
    assert it["job"] is None and it["continue_at_ms"] is None


def test_other_video_active_job_does_not_hide_continue(client):
    """另一个视频有任务在进行：这一份仍可在原站接着生成（Plan 3.4 ④，只看这一份）"""
    login(client)
    me = _uid(client)
    _seed(me, title="busy", segs=[(0, 60_000, "done")], job_status="running")
    _seed(me, title="partial", duration=600_000, segs=[(0, 100_000, "done")])
    got = {v["title"]: v for g in _groups(client)["items"] for v in g["versions"]}
    assert got["busy"]["continue_at_ms"] is None and got["partial"]["continue_at_ms"] == 100_000
