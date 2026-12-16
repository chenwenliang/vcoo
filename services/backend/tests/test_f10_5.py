"""F10.5 删除字幕 → 匿名转为平台公共字幕（PLAN-005-v4-F10.5-v2 第四节）。

转为公共 / 真删（没有译文、模拟生成的）、改过的译文按改后的、卡片删整个视频 / 详情删一份、条件相同不显示的一起处理、
来自共享只移除、别人拿到的授权照常有效、越权与不存在、重复删除、正在生成先停、临时声音立即删除（含删不掉留给兜底）、
处理程序在途调用记用量不出错、删除账户同规则、“上次看到”、数量更新。
"""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

from sqlalchemy import func, select

from tests.conftest import login, new_client
from tests.test_audio_path import Capture
from tests.test_audio_path import _start as _start_audio
from tests.test_f09_2 import talk
from tests.test_library import _groups, _seed, _uid
from vco.adapters.http_call import Attempt
from vco.app import deletion
from vco.app.audio import audio_dir
from vco.db import session_scope
from vco.ids import new_id
from vco.models import AuditLog, Job, LibraryItem, SentenceEdit, ShareGrant, SourceCue, SourceTrack, SubtitleVersion, TemporaryAsset, TranslatedCue, UsageRecord, User, WatchProgress
from vco.worker import audio as A
from vco.worker import human

CUES = [(0, "Hello.", "你好。"), (3000, "How are you?", "你好吗？")]
P = deletion.PLATFORM_USER_ID


def _del(client, item):
    return client.delete(f"/api/v1/library/{item}")


def _del_video(client, video):
    return client.delete(f"/api/v1/library/videos/{video}")


def _version(ver) -> SubtitleVersion | None:
    with session_scope() as db:
        v = db.get(SubtitleVersion, ver)
        if v is not None:
            db.expunge(v)
        return v


def _count(model, *where) -> int:
    with session_scope() as db:
        return db.scalar(select(func.count()).select_from(model).where(*where))


def _video_of(item) -> str:
    with session_scope() as db:
        return db.get(LibraryItem, item).video_id


# ---------------- 删除一份 ----------------


def test_delete_turns_into_platform_subtitles(client):
    login(client)
    me = _uid(client)
    item, ver = _seed(me, cues=CUES, status="complete", job_status="completed")
    r = _del(client, item)
    assert r.status_code == 200, r.text
    assert r.json()["counts"]["all"] == 0
    v = _version(ver)
    assert v.owner_id == P and v.sharing_enabled  # 平台所有、默认共享
    assert _count(TranslatedCue, TranslatedCue.version_id == ver) == 2  # 内容都在
    assert _count(LibraryItem, LibraryItem.subtitle_version_id == ver) == 0  # 你的资料库没有了
    assert _count(Job, Job.version_id == ver) == 0  # 任务删掉
    assert _groups(client)["items"] == []
    assert client.get(f"/api/v1/library/{item}").status_code == 404
    with session_scope() as db:
        u = db.get(User, P)
        assert u.email is None  # 平台账户：没有邮箱、没有登录身份
        logs = db.scalars(select(AuditLog).where(AuditLog.action == "version.to_public")).all()
        assert len(logs) == 1 and logs[0].user_id is None and logs[0].object_id == ver  # 不记是谁的


def test_platform_subtitles_not_visible_to_anyone(client, app):
    login(client)
    item, ver = _seed(_uid(client), cues=CUES, status="complete", job_status="completed")
    assert _del(client, item).status_code == 200
    other = new_client(app)
    login(other, "other@example.com")
    assert _groups(other)["items"] == []  # F11.2 之前不出现在任何人的资料库
    assert _groups(client)["items"] == []
    assert client.get(f"/api/v1/subtitle-versions/{ver}/cues").status_code == 404  # 面板“已保存的字幕”也不再有


def test_empty_or_simulated_really_deleted(client):
    login(client)
    me = _uid(client)
    empty, v1 = _seed(me, cues=[(0, "Hello.", None)])  # 有原文、一句译文都没有
    sim, v2 = _seed(me, cues=CUES)
    with session_scope() as db:
        db.get(SubtitleVersion, v2).generation_metadata = {"simulated": True}
    assert _del(client, empty).status_code == 200
    assert _del(client, sim).status_code == 200
    assert _version(v1) is None and _version(v2) is None
    assert _count(TranslatedCue, TranslatedCue.version_id == v2) == 0


def test_edited_translation_goes_public_as_edited(client):
    login(client)
    me = _uid(client)
    item, ver = _seed(me, cues=CUES, status="complete", job_status="completed")
    assert client.put(f"/api/v1/library/{item}/sentences/c0", json={"target_text": "您好。"}).status_code == 200
    assert _del(client, item).status_code == 200
    with session_scope() as db:
        assert db.scalar(select(TranslatedCue.target_text).where(TranslatedCue.version_id == ver, TranslatedCue.cue_id == "c0")) == "您好。"
    assert _count(SentenceEdit, SentenceEdit.version_id == ver) == 0  # 只去掉“原来是什么”的记录


def test_partial_and_in_progress_become_partial(client):
    login(client)
    me = _uid(client)
    item, ver = _seed(me, cues=CUES, status="in_progress", job_status="running")
    assert _del(client, item).status_code == 200  # 正在生成：先停再处理
    v = _version(ver)
    assert v.owner_id == P and v.status == "partial"
    assert _count(Job, Job.owner_id == me) == 0


def test_running_job_stopped_frees_slot(client):
    login(client)
    me = _uid(client)
    item, _ = _seed(me, cues=CUES, status="in_progress", job_status="running")
    assert _del(client, item).status_code == 200
    assert _count(Job, Job.owner_id == me, Job.status.in_(("created", "probing", "awaiting_capture", "running", "blocked_configuration"))) == 0


# ---------------- 卡片删除整个视频 / 详情删一份 / 条件相同 ----------------


def test_card_deletes_whole_video(client):
    login(client)
    me = _uid(client)
    a, va = _seed(me, cues=CUES, target="zh-Hans")
    b, vb = _seed(me, cues=CUES, target="ja", video=_video_of(a))
    c, vc = _seed(me, cues=[(0, "x", None)], target="es", video=_video_of(a))
    keep, vk = _seed(me, cues=CUES)  # 另一个视频
    r = _del_video(client, _video_of(a))
    assert r.status_code == 200 and r.json()["counts"]["all"] == 1
    assert _version(va).owner_id == P and _version(vb).owner_id == P and _version(vc) is None
    assert _version(vk).owner_id == me
    assert [g["versions"][0]["id"] for g in _groups(client)["items"]] == [keep]


def test_detail_deletes_only_current_language(client):
    login(client)
    me = _uid(client)
    a, va = _seed(me, cues=CUES, target="zh-Hans")
    b, vb = _seed(me, cues=CUES, target="ja", video=_video_of(a))
    assert _del(client, a).status_code == 200
    assert _version(va).owner_id == P and _version(vb).owner_id == me
    g = _groups(client)["items"]
    assert len(g) == 1 and [v["id"] for v in g[0]["versions"]] == [b]


def test_hidden_same_condition_copies_go_together(client):
    login(client)
    me = _uid(client)
    best, v1 = _seed(me, cues=CUES, status="complete", job_status="completed")
    hidden, v2 = _seed(me, cues=CUES[:1], video=_video_of(best))  # 条件相同、不显示
    assert [v["id"] for v in _groups(client)["items"][0]["versions"]] == [best]
    assert _del(client, best).status_code == 200
    assert _groups(client)["items"] == []  # 不会“冒出来”
    assert _version(v1).owner_id == P and _version(v2).owner_id == P


# ---------------- 共享 ----------------


def _share_to(owner_ver, owner, recipient) -> str:
    """recipient“只加载”了 owner 的字幕：一条授权 + recipient 资料库里一项"""
    with session_scope() as db:
        v = db.get(SubtitleVersion, owner_ver)
        v.sharing_enabled = True
        g = new_id("grt")
        db.add(ShareGrant(id=g, owner_user_id=owner, recipient_user_id=recipient, version_id=owner_ver))
        db.flush()
        item = new_id("lib")
        db.add(LibraryItem(id=item, owner_id=recipient, video_id=v.video_id, subtitle_version_id=owner_ver, share_grant_id=g, title="Shared"))
    return item


def test_remove_shared_item_only_removes_mine(client, app):
    login(client)
    owner = _uid(client)
    _, ver = _seed(owner, cues=CUES, status="complete", job_status="completed")
    other = new_client(app)
    login(other, "other@example.com")
    mine = _share_to(ver, owner, _uid(other))
    assert _del(other, mine).status_code == 200
    assert _count(ShareGrant, ShareGrant.version_id == ver) == 0
    v = _version(ver)
    assert v.owner_id == owner  # 所有者的字幕不动
    assert len(_groups(client)["items"]) == 1


def test_owner_delete_keeps_recipients_working(client, app):
    login(client)
    owner = _uid(client)
    item, ver = _seed(owner, cues=CUES, status="complete", job_status="completed")
    other = new_client(app)
    login(other, "other@example.com")
    shared = _share_to(ver, owner, _uid(other))
    assert _del(client, item).status_code == 200
    with session_scope() as db:
        assert db.scalar(select(ShareGrant.owner_user_id).where(ShareGrant.version_id == ver)) == P
    r = other.get(f"/api/v1/library/{shared}")
    assert r.status_code == 200, r.text  # 别人“只加载”的照常能看
    assert other.get(f"/api/v1/library/{shared}/export", params={"format": "srt", "lang": "zh"}).status_code == 200


# ---------------- 越权、不存在、重复 ----------------


def test_not_mine_or_missing_is_not_found(client, app):
    login(client)
    item, ver = _seed(_uid(client), cues=CUES)
    other = new_client(app)
    login(other, "other@example.com")
    assert _del(other, item).status_code == 404
    assert _del_video(other, _video_of(item)).status_code == 404
    assert _del(other, "lib_nope").status_code == 404
    assert _del(other, "x" * 300).status_code == 404
    assert _version(ver).owner_id == _uid(client)  # 什么都没动


def test_repeat_delete_is_not_found(client):
    login(client)
    item, _ = _seed(_uid(client), cues=CUES)
    assert _del(client, item).status_code == 200
    assert _del(client, item).status_code == 404
    assert _del_video(client, "vid_gone").status_code == 404


def test_requires_login(client):
    assert client.delete("/api/v1/library/lib_x").status_code == 401


# ---------------- “上次看到”、用量 ----------------


def test_last_watched_still_points_to_video(client):
    login(client)
    me = _uid(client)
    item, _ = _seed(me, cues=CUES)
    vid = _video_of(item)
    assert client.post("/api/v1/watch-progress", json={"video_id": vid, "position_ms": 5000, "library_item_id": item}).status_code == 204
    assert _del(client, item).status_code == 200
    lw = client.get("/api/v1/me/last-watched").json()["last_watched"]
    assert lw["video"]["id"] == vid and lw["position_ms"] == 5000 and lw["library_item"] is None
    assert _count(WatchProgress, WatchProgress.owner_id == me) == 1


def test_usage_stays_on_account(client):
    login(client)
    me = _uid(client)
    item, ver = _seed(me, cues=CUES)
    with session_scope() as db:
        job = db.scalar(select(Job.id).where(Job.version_id == ver))
        db.add(UsageRecord(owner_id=me, job_id=job, protocol="openai_compatible", operation="translate", tokens_in=10, tokens_out=5, outcome="ok"))
    assert _del(client, item).status_code == 200
    with session_scope() as db:
        rows = db.scalars(select(UsageRecord).where(UsageRecord.owner_id == me)).all()
        assert len(rows) == 1 and rows[0].job_id is None


def test_worker_usage_after_job_deleted():
    """处理程序调用模型期间任务被删：用量照记在账户上，不报错（F10.5 二.8）"""
    with session_scope() as db:
        db.add(User(id="usr_w", email=None, preferences={}))
    plan = SimpleNamespace(owner_id="usr_w", job_id="job_gone", profile_id=None, protocol="openai_compatible", model="m", endpoint="https://api.openai.com/v1")
    with session_scope() as db:
        human.record_usage(db, plan, SimpleNamespace(attempts=[Attempt(operation="translate", outcome="ok", tokens_in=1, tokens_out=1)]))
        A.record_asr_usage(db, plan, SimpleNamespace(attempts=[Attempt(operation="asr", outcome="ok", audio_ms=1000)]))
    assert _count(UsageRecord, UsageRecord.owner_id == "usr_w", UsageRecord.job_id.is_(None)) == 2


# ---------------- 临时声音 ----------------


def _audio_item(client, job_id) -> str:
    with session_scope() as db:
        ver = db.get(Job, job_id).version_id
        return db.scalar(select(LibraryItem.id).where(LibraryItem.subtitle_version_id == ver))


def test_delete_removes_temp_audio_now(client):
    job_id = _start_audio(client, duration_ms=30_000)
    Capture(client, job_id).send(talk(6))
    assert Path(audio_dir(job_id)).is_dir()
    assert _del(client, _audio_item(client, job_id)).status_code == 200
    assert not Path(audio_dir(job_id)).exists()
    with session_scope() as db:
        a = db.scalars(select(TemporaryAsset).where(TemporaryAsset.storage_key == f"audio/{job_id}")).all()
        assert a and all(x.deleted_at is not None for x in a)
    assert client.get(f"/api/v1/jobs/{job_id}").status_code == 404


def test_audio_delete_failure_left_to_fallback(client, monkeypatch):
    job_id = _start_audio(client, duration_ms=30_000)
    Capture(client, job_id).send(talk(6))

    def busy(jid):
        raise PermissionError("文件被占用")

    monkeypatch.setattr("vco.app.audio.remove_all", busy)
    assert _del(client, _audio_item(client, job_id)).status_code == 200  # 字幕照常处理
    assert Path(audio_dir(job_id)).is_dir()
    monkeypatch.undo()
    from vco.worker import main as worker

    worker.maintenance()  # 兜底：任务已不存在 → 删除
    assert not Path(audio_dir(job_id)).exists()


# ---------------- 删除账户 ----------------


def test_delete_account_releases_subtitles_and_audio(client, app):
    job_id = _start_audio(client, duration_ms=30_000)
    Capture(client, job_id).send(talk(6))
    me = _uid(client)
    _, ver = _seed(me, cues=CUES, status="complete", job_status="completed")
    _, empty = _seed(me, cues=[(0, "x", None)])
    other = new_client(app)
    login(other, "other@example.com")
    shared = _share_to(ver, me, _uid(other))
    assert client.request("DELETE", "/api/v1/me", json={"confirm": True}).status_code == 200
    assert not Path(audio_dir(job_id)).exists()  # 立即删除
    assert _version(ver).owner_id == P and _version(empty) is None
    assert other.get(f"/api/v1/library/{shared}").status_code == 200  # 别人拿到的照常
    with session_scope() as db:
        assert db.get(User, me) is None
        assert db.scalar(select(func.count()).select_from(SubtitleVersion).where(SubtitleVersion.owner_id == me)) == 0


def test_delete_during_worker_call(client):
    """处理程序正在调用模型时，网站上删除：删除不被挡住；调用回来后不写字幕、用量照记在账户上、不报错"""
    from tests.test_human_path import FakeModel, _job, _run, _translation_profile, _upload, _video

    login(client)
    me = _uid(client)
    job_id = _job(client, _video(client), _translation_profile(client))
    _upload(client, job_id)
    with session_scope() as db:
        ver = db.get(Job, job_id).version_id
        item = db.scalar(select(LibraryItem.id).where(LibraryItem.subtitle_version_id == ver))

    def delete_then_answer(it):
        if it["id"] == "s1":
            assert _del(client, item).status_code == 200
        return "译" + it["text"]

    _run(FakeModel(plan=[delete_then_answer]))
    assert client.get(f"/api/v1/jobs/{job_id}").status_code == 404
    assert _version(ver) is None  # 删除时还没有一句译文：真的删除
    assert _count(UsageRecord, UsageRecord.owner_id == me, UsageRecord.job_id.is_(None), UsageRecord.operation == "translate") == 1


def test_stream_ends_as_stopped_when_deleted():
    """插件正在接收推送时，网站上删除这份字幕：推送以“已停止”结束，不是“登录失效”（否则插件会退出登录；F10.5 S3 发现）"""
    import threading

    import httpx
    from fastapi.testclient import TestClient

    from tests.sse_live import LIVE_LIMIT_S, assert_real_heartbeat, live_server, wait_subscribed
    from vco.api.main import create_app

    assert_real_heartbeat()  # 删除时靠数据库通知结束推送（正式心跳 15 秒，3 秒内结束；R-P2-28）
    app = create_app()
    with live_server(app) as base:
        tc = TestClient(app, base_url="http://127.0.0.1:8710")
        login(tc)
        item, ver = _seed(_uid(tc), cues=CUES, status="in_progress", job_status="running")
        with session_scope() as db:
            job_id = db.scalar(select(Job.id).where(Job.version_id == ver))
        got: list[tuple[str, str]] = []

        def listen():
            ev = None
            with httpx.Client(base_url=base, cookies={"vco_session": tc.cookies.get("vco_session")}, timeout=30) as h, h.stream("GET", f"/api/v1/jobs/{job_id}/events") as r:
                for line in r.iter_lines():
                    if line.startswith("event: "):
                        ev = line[7:]
                    elif line.startswith("data: ") and ev:
                        got.append((ev, line[6:]))

        lt = threading.Thread(target=listen, daemon=True)
        lt.start()
        wait_subscribed(app, job_id)
        assert _del(tc, item).status_code == 200
        lt.join(timeout=LIVE_LIMIT_S)
        assert not lt.is_alive(), got
        assert [e for e, _ in got] == ["job.state", "job.cancelled"]
        assert '"status":"cancelled"' in got[0][1] and f'"version_id":"{ver}"' in got[1][1]
        assert tc.get("/api/v1/me").status_code == 200  # 登录照常


# ---------------- 独立审查后补充：原文也归平台、生成记录去掉个人信息 ----------------


def _seed_with_failed(owner):
    """5 句原文、2 句有译文（录音轨道带任务编号）"""
    item, ver = _seed(owner, cues=CUES, untranslated=3, status="partial", job_status="partial")
    with session_scope() as db:
        v = db.get(SubtitleVersion, ver)
        db.get(SourceTrack, v.source_track_id).origin_evidence = {"job_id": "job_x", "kind": "asr"}
        v.generation_metadata = {"translation_models": ["ft:my-org-model"], "translation_model": "ft:my-org-model", "asr_models": ["whisper-1"], "asr_failed_reasons": {"x": 1}, "asr_language": "en", "domain_custom_text": None}
    return item, ver


def test_public_keeps_nothing_pointing_to_user(client):
    login(client)
    me = _uid(client)
    item, ver = _seed_with_failed(me)
    assert _del(client, item).status_code == 200
    with session_scope() as db:
        v = db.get(SubtitleVersion, ver)
        t = db.get(SourceTrack, v.source_track_id)
        assert t.owner_id == P and "job_id" not in t.origin_evidence  # 原文轨道也归平台
        assert db.scalar(select(func.count()).select_from(SourceCue).where(SourceCue.track_id == t.id)) == 5
        assert v.generation_metadata == {"asr_language": "en", "domain_custom_text": None}  # 去掉模型名与失败原因
        assert db.scalar(select(func.count()).select_from(SourceTrack).where(SourceTrack.owner_id == me)) == 0
        assert db.scalar(select(func.count()).select_from(AuditLog).where(AuditLog.user_id == me, AuditLog.object_id.is_not(None), AuditLog.action.like("library.%"))) == 0


def test_account_deletion_keeps_public_source_text(client, app):
    login(client)
    me = _uid(client)
    item, ver = _seed_with_failed(me)
    other = new_client(app)
    login(other, "other@example.com")
    shared = _share_to(ver, me, _uid(other))
    before = other.get(f"/api/v1/library/{shared}").json()
    assert _del(client, item).status_code == 200
    assert client.request("DELETE", "/api/v1/me", json={"confirm": True}).status_code == 200
    after = other.get(f"/api/v1/library/{shared}").json()
    assert (after["total_lines"], after["coverage"]["untranslated_cues"], after["source_kind"]) == (before["total_lines"], before["coverage"]["untranslated_cues"], before["source_kind"]) == (before["total_lines"], 3, "audio")
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(SourceCue).join(SourceTrack, SourceTrack.id == SourceCue.track_id).where(SourceTrack.owner_id == P)) == 5


def test_shared_human_track_is_copied(client):
    """同一份人工字幕原文被你的两份字幕共用：转为公共的那份用平台的副本，另一份仍用你的"""
    login(client)
    me = _uid(client)
    a, va = _seed(me, kind="human_caption", cues=CUES, status="complete", job_status="completed", target="zh-Hans")
    with session_scope() as db:
        track = db.get(SubtitleVersion, va).source_track_id
    b, vb = _seed(me, kind="human_caption", cues=CUES, status="complete", job_status="completed", target="ja", video=_video_of(a))
    with session_scope() as db:
        db.get(SubtitleVersion, vb).source_track_id = track
    assert _del(client, a).status_code == 200
    with session_scope() as db:
        pa, pb = db.get(SubtitleVersion, va).source_track_id, db.get(SubtitleVersion, vb).source_track_id
        assert pb == track and pa != track
        assert db.get(SourceTrack, pa).owner_id == P and db.get(SourceTrack, track).owner_id == me
        assert db.scalar(select(func.count()).select_from(SourceCue).where(SourceCue.track_id == pa)) == db.scalar(select(func.count()).select_from(SourceCue).where(SourceCue.track_id == track)) == 2
