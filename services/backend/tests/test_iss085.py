"""ISS-085：X 没有作者上传字幕时，用 X 平台自动字幕翻译（platform_auto）；有作者字幕仍用作者字幕；YouTube 不变。

模型调用用 httpx.MockTransport 模拟（不访问外部服务）。
"""

from __future__ import annotations

import pytest

from sqlalchemy import func, select

from tests.conftest import login
from tests.test_f09_3 import _match, _post_job
from tests.test_human_path import FakeModel, _cues, _run, _translation_profile, _upload
from vco.db import session_scope
from vco.models import LibraryItem, SourceTrack, SubtitleVersion, UsageRecord
from vco.worker import main as worker

# 本文件验的规则与第一批大小无关，数字按 40 句一批写：第一批也按 40 句（ISS-180；第一批先翻 8 句见 test_iss180）
pytestmark = pytest.mark.usefixtures("big_first_batch")

AUTO_JA = {"lang": "ja", "kind": "auto"}
MANUAL_EN = {"lang": "en", "kind": "manual"}


def _resolve(client, platform, tracks, vid=None, known=True):
    body = {"platform": platform, "platform_video_id": vid or ("2111141984752779264" if platform == "x" else "dQw4w9WgXcQ"), "duration_ms": 90_000, "probe": {"playable": "ok", "captions_known": known, "caption_tracks": tracks}}
    if platform == "x":
        body["post_id"] = "2111142161584628060"
    r = client.post("/api/v1/videos/resolve", json=body)
    assert r.status_code == 200, r.text
    return r.json()


def _x_video(client, tracks=(AUTO_JA,)):
    return _resolve(client, "x", list(tracks))["video"]["id"]


def _body(vid, pid, path="platform_auto", **over):
    return {"video_id": vid, "target_language": "zh-Hans", "domain": {"id": "news"}, "source_path": path, "translation_profile_id": pid, "video_meta": {"title": "Demo"}, **over}


def _x_upload(client, job_id, kind="auto", cues=None, lang="ja"):
    return _upload(client, job_id, cues if cues is not None else _cues(20), platform="x", kind=kind, language=lang, label=f"{lang} (auto-generated)" if kind == "auto" else lang)


# ---------------- 探测 ----------------


def test_x_only_auto_captions_use_platform_auto(client):
    login(client)
    p = _resolve(client, "x", [AUTO_JA])["probe"]
    assert p["source_path"] == "platform_auto" and p["platform_auto_languages"] == ["ja"]
    assert p["human_caption"] == "unavailable" and p["human_caption_languages"] == []


def test_x_creator_captions_still_preferred(client):
    login(client)
    p = _resolve(client, "x", [AUTO_JA, MANUAL_EN])["probe"]
    assert p["source_path"] == "human_caption" and p["human_caption_languages"] == ["en"] and p["platform_auto_languages"] == ["ja"]


def test_x_no_captions_or_unknown_uses_audio(client):
    login(client)
    assert _resolve(client, "x", [])["probe"]["source_path"] == "audio"
    assert _resolve(client, "x", [], vid="2111141984752779265", known=False)["probe"]["source_path"] == "audio"


def test_youtube_auto_captions_still_ignored(client):
    login(client)
    p = _resolve(client, "youtube", [{"lang": "en", "kind": "auto"}])["probe"]
    assert p["source_path"] == "audio" and p["platform_auto_languages"] == []


# ---------------- 翻译 ----------------


def test_platform_auto_needs_only_translation_and_completes(client):
    login(client)
    pid = _translation_profile(client)  # 没有语音识别配置
    vid = _x_video(client)
    r = _post_job(client, _body(vid, pid), "key-085-001")
    assert r.status_code == 201, r.text
    job_id = r.json()["job"]["id"]
    worker.process_one("w1")
    assert client.get(f"/api/v1/jobs/{job_id}").json()["status"] == "awaiting_capture"
    up = _x_upload(client, job_id)
    assert up.status_code == 200 and up.json()["accepted"] is True
    _run(FakeModel())
    j = client.get(f"/api/v1/jobs/{job_id}").json()
    assert j["status"] == "completed" and j["source_path"] == "platform_auto"
    with session_scope() as db:
        v = db.get(SubtitleVersion, j["version_id"])
        t = db.get(SourceTrack, v.source_track_id)
        assert v.status == "complete" and v.source_language == "ja"
        assert t.source_type == "platform_auto" and t.origin_evidence["kind"] == "auto"
        ops = dict(db.execute(select(UsageRecord.operation, func.count()).group_by(UsageRecord.operation)).all())
        assert ops == {"translate": 1}  # 只调用翻译，不识别
        item = db.scalar(select(LibraryItem.id).where(LibraryItem.subtitle_version_id == v.id))
    assert _match(client, vid, domain={"id": "news"})["source_kind"] == "platform_auto"
    d = client.get(f"/api/v1/library/{item}").json()
    assert d["source_kind"] == "platform_auto" and d["coverage"]["complete"] is True


def test_upload_kind_must_match_job_source(client):
    """来源与任务不符的字幕不收（插件取到的字幕种类变了）：任务结束为失败，不调用模型"""
    login(client)
    pid = _translation_profile(client)
    vid = _x_video(client, [AUTO_JA, MANUAL_EN])
    j1 = _post_job(client, _body(vid, pid), "key-085-010").json()["job"]["id"]
    assert _x_upload(client, j1, kind="manual", lang="en").json()["accepted"] is False
    j2 = _post_job(client, _body(vid, pid, path="human_caption"), "key-085-011").json()["job"]["id"]
    assert _x_upload(client, j2, kind="auto").json()["accepted"] is False
    for j in (j1, j2):
        s = client.get(f"/api/v1/jobs/{j}").json()
        assert s["status"] == "failed" and s["error_code"] == "source.invalid"
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(UsageRecord)) == 0


def test_auto_kind_rejected_outside_x(client):
    """YouTube 的自动字幕仍不使用：即使请求写了 platform_auto，上传 YouTube 自动字幕也不收"""
    login(client)
    pid = _translation_profile(client)
    yt = _resolve(client, "youtube", [])["video"]["id"]
    job_id = _post_job(client, _body(yt, pid), "key-085-020").json()["job"]["id"]
    assert _upload(client, job_id, _cues(5), kind="auto").json()["accepted"] is False
    assert client.get(f"/api/v1/jobs/{job_id}").json()["error_code"] == "source.invalid"


# ---------------- 接着生成 ----------------


def _auto_partial(client):
    """X 平台自动字幕 45 行（视频 90 秒）：第一批 40 句翻好，第二批 5 句翻译失败 → 部分字幕"""
    login(client)
    pid = _translation_profile(client)
    vid = _x_video(client)
    job_id = _post_job(client, _body(vid, pid), "key-085-030").json()["job"]["id"]
    assert _x_upload(client, job_id, cues=_cues(45)).json()["accepted"]
    _run(FakeModel(plan=[None, "bad", "bad", "bad", "bad"]))
    j = client.get(f"/api/v1/jobs/{job_id}").json()
    assert j["status"] == "partial", j
    return vid, pid, j["version_id"]


def test_continue_platform_auto_same_source_only(client):
    vid, pid, ver = _auto_partial(client)
    # 资料库覆盖情况与人工字幕相同：按整条字幕算（不是按识别段算），差的是没翻译成功的 5 句；
    # 已处理时长按已有译文的行数比例折算：90 秒 × 40 / 45（PLAN-015-v1-C3 Q1）
    with session_scope() as db:
        item = db.scalar(select(LibraryItem.id).where(LibraryItem.subtitle_version_id == ver))
    cov = client.get(f"/api/v1/library/{item}").json()["coverage"]
    assert cov["complete"] is False and cov["processed_ms"] == 80_000 and cov["gaps"] == [] and cov["untranslated_cues"] == 5 and cov["label"] == "untranslated", cov
    # 来源不同（这次是作者字幕）：不能接着做
    bad = _post_job(client, _body(vid, pid, path="human_caption", continue_version_id=ver), "key-085-031")
    assert bad.status_code == 409 and bad.json()["code"] == "version.not_continuable"
    # 同一来源：接着翻没翻好的句子，补完变完整
    r = _post_job(client, _body(vid, pid, continue_version_id=ver), "key-085-032")
    assert r.status_code == 201, r.text
    job_id = r.json()["job"]["id"]
    assert _x_upload(client, job_id, cues=_cues(45)).json()["accepted"]
    _run(FakeModel())
    assert client.get(f"/api/v1/jobs/{job_id}").json()["status"] == "completed"
    with session_scope() as db:
        assert db.get(SubtitleVersion, ver).status == "complete"


def test_continue_platform_auto_changed_captions_not_continued(client):
    """X 自动字幕内容变了：不接着做、原字幕不变（与人工字幕被作者修改的规则相同）"""
    vid, pid, ver = _auto_partial(client)
    job_id = _post_job(client, _body(vid, pid, continue_version_id=ver), "key-085-040").json()["job"]["id"]
    changed = _cues(45)
    changed[3]["text"] = "Changed line."
    assert _x_upload(client, job_id, cues=changed).json()["accepted"] is False
    assert client.get(f"/api/v1/jobs/{job_id}").json()["error_code"] == "source.changed"
    with session_scope() as db:
        assert db.get(SubtitleVersion, ver).status == "partial"


# ---------------- 共享 ----------------


def test_shared_platform_auto_copy_keeps_source_and_continues(client, app):
    """X 平台自动字幕生成的部分字幕共享给别人：对方“用这份，补上缺的部分”，复制出的那份来源仍是 X 平台自动字幕，只为缺的句子花钱"""
    from tests.test_f11_3 import _done, _other, _share

    vid, _, ver = _auto_partial(client)
    _share(ver)
    other = _other(app)
    pid = _translation_profile(other)
    m = other.post("/api/v1/subtitle-matches", json={"video_id": vid, "source_language": "auto", "target_language": "zh-Hans", "domain": {"id": "news"}}).json()
    assert m["match"] is None and m["shared"]["id"] == ver and m["shared"]["source_kind"] == "platform_auto"
    r = _post_job(other, _body(vid, pid, continue_shared_version_id=ver), "key-085-050")
    assert r.status_code == 201, r.text
    job = r.json()["job"]
    copy = job["version_id"]
    with session_scope() as db:
        assert db.get(SourceTrack, db.get(SubtitleVersion, copy).source_track_id).source_type == "platform_auto"
    worker.process_one("w1")
    assert _x_upload(other, job["id"], cues=_cues(45)).json()["accepted"]
    fake = FakeModel()
    _run(fake)
    assert other.get(f"/api/v1/jobs/{job['id']}").json()["status"] == "completed"
    assert sum(len(x) for x in fake.calls) == 5  # 只为缺的 5 句花钱
    assert _done(copy) == 45 and _done(ver) == 40  # 共享者那份不变
