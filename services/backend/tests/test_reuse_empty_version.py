"""F10.6 / ISS-066：再次开始时，接着用条件相同、一句都没有的那份字幕，不再新建（原来失败后会多出一份一模一样的空字幕）。"""

from __future__ import annotations

from sqlalchemy import func, select

from tests.conftest import login
from tests.test_human_path import FakeModel, _cues, _run, _translation_profile, _upload, _video
from vco.db import session_scope
from vco.models import Job, LibraryItem, SubtitleVersion


def _start(client, vid, pid, key, **over):
    body = {"video_id": vid, "target_language": "zh-Hans", "domain": {"id": "computing"}, "source_path": "human_caption", "video_meta": {"title": "Demo"}, "translation_profile_id": pid, **over}
    r = client.post("/api/v1/jobs", json=body, headers={"Idempotency-Key": key})
    assert r.status_code in (200, 201), r.text
    return r.json()


def _stop(client, job_id):
    assert client.post(f"/api/v1/jobs/{job_id}/cancel").status_code == 200


def _counts():
    with session_scope() as db:
        return db.scalar(select(func.count()).select_from(SubtitleVersion)), db.scalar(select(func.count()).select_from(LibraryItem))


def test_second_start_reuses_empty_version_and_finishes_there(client):
    login(client)
    pid = _translation_profile(client)
    vid = _video(client)
    first = _start(client, vid, pid, "key-reuse-0001")["job"]
    _stop(client, first["id"])  # 还没收到原文就停了：一句都没有
    with session_scope() as db:
        assert db.get(SubtitleVersion, first["version_id"]).status == "partial"
    with session_scope() as db:
        old = db.scalars(select(LibraryItem.created_at)).one()
    again = _start(client, vid, pid, "key-reuse-0002")["job"]
    assert again["version_id"] == first["version_id"] and again["mode"] == "fill_gaps"
    assert _counts() == (1, 1)  # 没有新建字幕和资料库条目
    with session_scope() as db:
        assert db.scalars(select(LibraryItem.created_at)).one() > old  # 重新开始后这张卡排到最前（用户 2026-10-14 要求）
    assert _upload(client, again["id"], cues=_cues(3)).json()["accepted"]
    _run(FakeModel())
    with session_scope() as db:
        v = db.get(SubtitleVersion, first["version_id"])
        assert v.status == "complete"
        assert db.get(Job, again["id"]).status == "completed"
    lib = client.get("/api/v1/library").json()
    assert lib["total"] == 1


def test_no_reuse_when_it_has_sentences_or_conditions_differ_or_regenerate(client):
    login(client)
    pid = _translation_profile(client)
    vid = _video(client)
    first = _start(client, vid, pid, "key-reuse-0101")["job"]
    _stop(client, first["id"])
    # 目标语言不同：新建
    other = _start(client, vid, pid, "key-reuse-0102", target_language="ja")["job"]
    assert other["version_id"] != first["version_id"] and other["mode"] == "generate"
    _stop(client, other["id"])
    # 重新生成：照旧新建
    regen = _start(client, vid, pid, "key-reuse-0103", force_regenerate=True)["job"]
    assert regen["version_id"] != first["version_id"] and regen["mode"] == "generate"
    _stop(client, regen["id"])
    # 有句子的（部分字幕）：不在这里接着用（仍由面板“加载并接着生成”决定）
    vid2 = _video(client, vid="abcdefghijk")
    a = _start(client, vid2, pid, "key-reuse-0104")["job"]
    assert _upload(client, a["id"], cues=_cues(2)).json()["accepted"]
    _stop(client, a["id"])
    b = _start(client, vid2, pid, "key-reuse-0105")["job"]
    assert b["version_id"] != a["version_id"] and b["mode"] == "generate"


def test_no_reuse_when_source_kind_differs_and_audio_path_reuses(client):
    # 空的那份挂着录音原文轨道（识别全是空文本）时，人工字幕路径再开始不能接着用它（会被“来源不一致”拒绝），照旧新建（独立审查高 1）
    from tests.test_library import _seed, _uid

    login(client)
    pid = _translation_profile(client)
    me = _uid(client)
    vid = _video(client)
    _, asr_ver = _seed(me, video=vid, kind="asr", segs=[], job_status="failed", domain="computing")
    with session_scope() as db:
        v = db.get(SubtitleVersion, asr_ver)
        v.source_language, v.domain_hash = "und", __import__("vco.domain.catalog", fromlist=["x"]).domain_fingerprint("computing", None)
    body = _start(client, vid, pid, "key-reuse-0201")["job"]
    assert body["version_id"] != asr_ver and body["mode"] == "generate"
    _stop(client, body["id"])
    # 录音路径再开始：两份空的都可接着用（一份是录音轨道、一份还没有轨道），用最新的那份，不新建
    with session_scope() as db:
        n = db.scalar(select(func.count()).select_from(SubtitleVersion))
    again = _start(client, vid, pid, "key-reuse-0202", source_path="audio", audio_upload="segments", source_policy="audio_only")["job"]
    assert again["version_id"] == body["version_id"] and again["mode"] == "fill_gaps"
    _stop(client, again["id"])
    # 只剩录音轨道那份是空的时：录音路径接着用它
    with session_scope() as db:
        db.get(SubtitleVersion, body["version_id"]).target_language = "fr"  # 让另一份不再符合（换个目标语言）
        assert db.scalar(select(func.count()).select_from(SubtitleVersion)) == n
    third = _start(client, vid, pid, "key-reuse-0203", source_path="audio", audio_upload="segments", source_policy="audio_only")["job"]
    assert third["version_id"] == asr_ver and third["mode"] == "fill_gaps"


def test_restarted_card_moves_to_front(client):
    # 重新开始后这张卡排到资料库最前（用户 2026-10-14：“希望重新开始后，这张卡移到最前”）
    login(client)
    pid = _translation_profile(client)
    a = _video(client, vid="aaaaaaaaaaa")
    b = _video(client, vid="bbbbbbbbbbb")
    first = _start(client, a, pid, "key-reuse-0301", video_meta={"title": "A"})["job"]
    _stop(client, first["id"])
    other = _start(client, b, pid, "key-reuse-0302", video_meta={"title": "B"})["job"]
    _stop(client, other["id"])
    assert [g["title"] for g in client.get("/api/v1/library").json()["items"]] == ["B", "A"]
    again = _start(client, a, pid, "key-reuse-0303", video_meta={"title": "A"})["job"]
    assert again["version_id"] == first["version_id"]
    assert [g["title"] for g in client.get("/api/v1/library").json()["items"]] == ["A", "B"]
