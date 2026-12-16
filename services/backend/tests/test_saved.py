"""F09.1 已保存字幕：查找规则（完整优先、最新、模拟不算、只查自己的、源语言自动、同条件任务进行中）、读取与越权、观看位置。"""

from __future__ import annotations

from datetime import timedelta

from sqlalchemy import delete, func, select, update

from tests.conftest import login, new_client
from tests.test_human_path import FakeModel, _job, _run, _translation_profile, _upload, _video
from vco.db import session_scope
from vco.models import Job, SubtitleVersion, TranslatedCue, UsageRecord, WatchProgress


def _done(client, vid, pid, key, **over):
    """建任务 → 上传 5 行原文 → 翻译完成；返回版本编号。"""
    job_id = _job(client, vid, pid, key=key, **over)
    assert _upload(client, job_id).json()["accepted"]
    _run(FakeModel())
    job = client.get(f"/api/v1/jobs/{job_id}").json()
    assert job["status"] == "completed", job
    return job["version_id"]


def _match(client, vid, target="zh-Hans", domain=None, source="auto"):
    r = client.post("/api/v1/subtitle-matches", json={"video_id": vid, "source_language": source, "target_language": target, "domain": domain or {"id": "computing"}})
    assert r.status_code == 200, r.text
    return r.json()


def _counts():
    with session_scope() as db:
        return db.scalar(select(func.count()).select_from(Job)), db.scalar(select(func.count()).select_from(UsageRecord))


def _age(version_id, days):
    with session_scope() as db:
        db.execute(update(SubtitleVersion).where(SubtitleVersion.id == version_id).values(created_at=func.now() - timedelta(days=days)))


def test_found_complete_and_load_without_task_or_model(client):
    login(client)
    pid = _translation_profile(client)
    vid = _video(client)
    ver = _done(client, vid, pid, "key-saved-0001")
    before = _counts()
    m = _match(client, vid)
    assert m["active_job"] is None
    v = m["match"]
    assert v["id"] == ver and v["status"] == "complete" and v["source_language"] == "en" and v["target_language"] == "zh-Hans"
    assert v["domain"] == {"id": "computing", "custom_text": None}
    assert v["total_cues"] == 5 and v["untranslated_cues"] == 0 and v["stopped"] is False and v["simulated"] is False
    assert v["library_item_id"]
    r = client.get(f"/api/v1/subtitle-versions/{ver}/cues")
    assert r.status_code == 200
    body = r.json()
    assert body["video"]["platform"] == "youtube" and body["video"]["platform_video_id"] == "dQw4w9WgXcQ"
    assert len(body["cues"]) == 5 and all(c["target_text"].startswith("译") for c in body["cues"])
    assert all(c["sentence_id"] for c in body["cues"])
    assert len(body["source"]) == 5 and body["source"][0]["text"] == "Sentence number 0."
    assert _counts() == before  # 查找与读取都不建任务、不调用模型


def test_complete_preferred_then_newest(client):
    login(client)
    pid = _translation_profile(client)
    vid = _video(client)
    old = _done(client, vid, pid, "key-saved-0011")
    new = _done(client, vid, pid, "key-saved-0012", force_regenerate=True)
    _age(old, 2)
    assert _match(client, vid)["match"]["id"] == new  # 都完整：取最新
    with session_scope() as db:  # 最新的一份变成部分字幕：完整的旧一份优先
        db.execute(update(SubtitleVersion).where(SubtitleVersion.id == new).values(status="partial"))
        db.execute(delete(TranslatedCue).where(TranslatedCue.version_id == new, TranslatedCue.cue_id == "c5"))
    assert _match(client, vid)["match"]["id"] == old
    with session_scope() as db:
        db.execute(update(SubtitleVersion).where(SubtitleVersion.id == old).values(status="partial"))
    v = _match(client, vid)["match"]  # 都是部分：取最新
    assert v["id"] == new and v["status"] == "partial" and v["untranslated_cues"] == 1 and v["total_cues"] == 5


def test_conditions_target_domain_custom_and_source(client):
    login(client)
    pid = _translation_profile(client)
    vid = _video(client)
    ver = _done(client, vid, pid, "key-saved-0021")
    assert _match(client, vid, target="ja")["match"] is None
    assert _match(client, vid, domain={"id": "finance"})["match"] is None
    assert _match(client, vid, source="en")["match"]["id"] == ver
    assert _match(client, vid, source="ja")["match"] is None
    custom = _done(client, vid, pid, "key-saved-0022", domain={"id": "custom", "custom_text": "量子计算讲座"})
    assert _match(client, vid, domain={"id": "custom", "custom_text": " 量子计算讲座 "})["match"]["id"] == custom
    assert _match(client, vid, domain={"id": "custom", "custom_text": "别的描述"})["match"] is None
    other = _video(client, vid="aaaaaaaaaaa")
    assert _match(client, other)["match"] is None


def test_partial_stopped_and_empty_versions(client):
    login(client)
    pid = _translation_profile(client)
    vid = _video(client)
    # 上传后立即停止：一句译文都没有 → 不算已保存
    job_id = _job(client, vid, pid, key="key-saved-0031")
    _upload(client, job_id)
    assert client.post(f"/api/v1/jobs/{job_id}/cancel").json()["status"] == "cancelled"
    assert _match(client, vid)["match"] is None
    # 翻译了一部分后停止过：部分字幕，标明停止过
    job2 = _job(client, vid, pid, key="key-saved-0032")
    _upload(client, job2)
    _run(FakeModel())
    ver = client.get(f"/api/v1/jobs/{job2}").json()["version_id"]
    with session_scope() as db:
        db.execute(delete(TranslatedCue).where(TranslatedCue.version_id == ver, TranslatedCue.cue_id.in_(["c4", "c5"])))
        db.execute(update(SubtitleVersion).where(SubtitleVersion.id == ver).values(status="partial"))
        db.execute(update(Job).where(Job.id == job2).values(status="cancelled"))
    v = _match(client, vid)["match"]
    assert v["id"] == ver and v["status"] == "partial" and v["stopped"] is True and v["untranslated_cues"] == 2
    body = client.get(f"/api/v1/subtitle-versions/{ver}/cues").json()
    assert len(body["cues"]) == 3 and len(body["source"]) == 5  # 没翻译的句子由原文显示（灰色）


def test_simulated_not_counted_in_real_mode(client, monkeypatch):
    monkeypatch.setenv("VCO_FAKE_MODEL_PROVIDER", "0")
    login(client)
    pid = _translation_profile(client)
    vid = _video(client)
    ver = _done(client, vid, pid, "key-saved-0041")
    with session_scope() as db:
        db.execute(update(SubtitleVersion).where(SubtitleVersion.id == ver).values(generation_metadata={"simulated": True}))
    assert _match(client, vid)["match"] is None
    # 直接读取（如回看链接）仍可读，带“模拟”标记
    assert client.get(f"/api/v1/subtitle-versions/{ver}/cues").json()["version"]["simulated"] is True
    monkeypatch.setenv("VCO_FAKE_MODEL_PROVIDER", "1")  # 模拟模式（浏览器测试）照常查到
    assert _match(client, vid)["match"]["id"] == ver


def test_only_own_versions(client, app):
    login(client)
    pid = _translation_profile(client)
    vid = _video(client)
    ver = _done(client, vid, pid, "key-saved-0051")
    other = new_client(app)
    login(other, email="mei@example.com")
    assert _match(other, vid)["match"] is None
    r = other.get(f"/api/v1/subtitle-versions/{ver}/cues")
    assert r.status_code == 404 and r.json()["code"] == "not_found"
    r2 = other.get("/api/v1/subtitle-versions/sub_doesnotexist/cues")
    assert r2.status_code == 404 and r2.json()["code"] == "not_found"  # 越权与不存在同样响应
    assert client.get("/api/v1/subtitle-versions/" + "x" * 300 + "/cues").status_code == 404
    anon = new_client(app)
    assert anon.get(f"/api/v1/subtitle-versions/{ver}/cues").status_code == 401
    assert anon.post("/api/v1/subtitle-matches", json={"video_id": vid, "target_language": "zh-Hans", "domain": {"id": "computing"}}).status_code == 401


def test_active_same_condition_job(client):
    login(client)
    pid = _translation_profile(client)
    vid = _video(client)
    _done(client, vid, pid, "key-saved-0061")
    job_id = _job(client, vid, pid, key="key-saved-0062", force_regenerate=True)
    m = _match(client, vid)
    assert m["match"] is None and m["active_job"]["id"] == job_id  # 进行中：显示任务进度，不显示加载
    m2 = _match(client, vid, target="ja")
    assert m2["active_job"] is None and m2["match"] is None


def test_invalid_input(client):
    login(client)
    vid = _video(client)
    bad = [
        {"video_id": vid, "target_language": "not a tag", "domain": {"id": "computing"}},
        {"video_id": vid, "target_language": "zh-Hans", "source_language": "<script>", "domain": {"id": "computing"}},
        {"video_id": vid, "target_language": "zh-Hans", "domain": {"id": "nope"}},
        {"video_id": vid, "target_language": "zh-Hans", "domain": {"id": "custom", "custom_text": "x" * 201}},
    ]
    for body in bad:
        assert client.post("/api/v1/subtitle-matches", json=body).status_code == 422, body
    r = client.post("/api/v1/subtitle-matches", json={"video_id": vid, "target_language": "zh-Hans", "domain": {"id": "custom", "custom_text": "  "}})
    assert r.json()["code"] == "request.invalid"
    r = client.post("/api/v1/subtitle-matches", json={"video_id": "vid_nope", "target_language": "zh-Hans", "domain": {"id": "computing"}})
    assert r.status_code == 404


def test_watch_progress_for_saved_version(client):
    login(client)
    pid = _translation_profile(client)
    vid = _video(client)
    ver = _done(client, vid, pid, "key-saved-0071")
    item = _match(client, vid)["match"]["library_item_id"]
    assert client.post("/api/v1/watch-progress", json={"video_id": vid, "position_ms": 754_000, "library_item_id": item}).status_code == 204
    lw = client.get("/api/v1/me/last-watched").json()["last_watched"]
    assert lw["position_ms"] == 754_000 and lw["library_item"]["subtitle_version_id"] == ver
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(WatchProgress)) == 1
