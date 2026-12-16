"""M3.9 越权总测（PLAN-005-v4-M3.9 第一节 M3.9-4）。

一个毫不相干的账户，把 M3 每个接口（资料库、详情、时间线、导出、改译文、共享开关、加载共享、复制再补、删除、移除、
读字幕、任务）都试一遍：一律与“不存在”同样回答，所有者的数据不变；撤销后没有新授权，已拿到的人照常。
"""

from __future__ import annotations

from sqlalchemy import func, select

from tests.conftest import login, new_client
from tests.test_audio_path import _profiles
from tests.test_f11_2 import DH, _match, _reuse
from tests.test_library import _seed, _uid
from vco.db import session_scope
from vco.models import Job, LibraryItem, SentenceEdit, ShareGrant, SubtitleVersion, TranslatedCue

CUES = [(0, "Hello.", "你好。"), (3000, "How are you?", "你好吗？")]


def _owner_version(owner, *, shared, status="partial"):
    """所有者的一份字幕（部分字幕已处理 0–5 分钟，够共享门槛）。返回 (条目, 字幕, 视频, 任务)"""
    item, ver = _seed(owner, shared=shared, status=status, job_status="completed" if status == "complete" else "partial", segs=[(0, 300_000, "done")], cues=CUES)
    with session_scope() as db:
        v = db.get(SubtitleVersion, ver)
        v.domain_hash = DH
        if shared:
            from tests.test_library import T0

            v.shared_at = T0
        job = db.scalars(select(Job.id).where(Job.version_id == ver)).one()
        return item, ver, v.video_id, job


def _snapshot(ver):
    with session_scope() as db:
        v = db.get(SubtitleVersion, ver)
        cues = sorted((c.cue_id, c.revision, c.target_text) for c in db.scalars(select(TranslatedCue).where(TranslatedCue.version_id == ver)))
        return (v.status, v.sharing_enabled, v.owner_id, tuple(cues), db.scalar(select(func.count()).select_from(SentenceEdit).where(SentenceEdit.version_id == ver)))


def _not_found(r):
    assert r.status_code == 404 and r.json()["code"] == "not_found", (r.request.method, r.request.url, r.status_code, r.text)


def _probe_library(c, item, vid):
    """资料库的每个接口：对别人的条目一律“找不到”"""
    _not_found(c.get(f"/api/v1/library/{item}"))
    _not_found(c.get(f"/api/v1/library/{item}/timeline"))
    for fmt in ("txt", "srt"):
        _not_found(c.get(f"/api/v1/library/{item}/export", params={"format": fmt, "lang": "zh"}))
    _not_found(c.put(f"/api/v1/library/{item}/sentences/c0", json={"target_text": "改掉"}))
    _not_found(c.delete(f"/api/v1/library/{item}/sentences/c0/edit"))
    _not_found(c.put(f"/api/v1/library/{item}/sharing", json={"enabled": True}))
    _not_found(c.put(f"/api/v1/library/{item}/sharing", json={"enabled": False}))
    _not_found(c.put(f"/api/v1/library/{item}/source-language", json={"source_language": "ja"}))
    _not_found(c.delete(f"/api/v1/library/{item}"))
    r = c.delete(f"/api/v1/library/videos/{vid}")  # 自己在这个视频上什么都没有：同“找不到”
    _not_found(r)
    # “上次看到”带别人的资料条目：同“找不到”（account.report_watch_progress）
    _not_found(c.post("/api/v1/watch-progress", json={"video_id": vid, "position_ms": 1000, "library_item_id": item}))
    groups = c.get("/api/v1/library").json()["items"]
    assert all(v["id"] != item for g in groups for v in g["versions"])


def _probe_jobs(c, job):
    _not_found(c.get(f"/api/v1/jobs/{job}"))
    _not_found(c.get(f"/api/v1/jobs/{job}/snapshot"))
    _not_found(c.post(f"/api/v1/jobs/{job}/cancel"))
    _not_found(c.post(f"/api/v1/jobs/{job}/resume"))
    _not_found(c.post(f"/api/v1/jobs/{job}/playback", json={"position_ms": 0, "rate": 1.0, "epoch": 0}))
    _not_found(c.post(f"/api/v1/jobs/{job}/capture-end", json={"reason": "user"}))
    assert all(j["id"] != job for j in c.get("/api/v1/jobs").json()["items"])


def _start_on(c, vid, prof, key, **over):
    t, a = prof
    body = {"video_id": vid, "target_language": "zh-Hans", "domain": {"id": "general"}, "source_path": "audio", "audio_upload": "segments", "translation_profile_id": t, "asr_profile_id": a, "video_meta": {"title": "X", "duration_ms": 600_000}, **over}
    return c.post("/api/v1/jobs", json=body, headers={"Idempotency-Key": key})


def test_stranger_cannot_touch_private_version(client, app):
    login(client)
    owner = _uid(client)
    stranger = new_client(app)
    login(stranger, "stranger@example.com")
    prof = _profiles(stranger, "https://93.184.216.34/v1")
    item, ver, vid, job = _owner_version(owner, shared=False)
    before = _snapshot(ver)

    _probe_library(stranger, item, vid)
    _probe_jobs(stranger, job)
    # 读字幕、加载、查找
    _not_found(stranger.get(f"/api/v1/subtitle-versions/{ver}/cues"))
    _not_found(_reuse(stranger, ver))
    assert not _match(stranger, vid).get("shared")
    # 接着做别人的 / 复制没共享的：与不存在同样回答
    for i, over in enumerate(({"continue_version_id": ver}, {"continue_shared_version_id": ver})):
        r = _start_on(stranger, vid, prof, f"key-m39-priv-{i:03d}", **over)
        assert r.status_code == 409 and r.json()["code"] == "version.not_continuable", r.text
        r2 = _start_on(stranger, vid, prof, f"key-m39-none-{i:03d}", **{k: "sub_nonexistent" for k in over})
        assert r2.json()["code"] == r.json()["code"]

    assert _snapshot(ver) == before
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(ShareGrant)) == 0
        assert db.scalar(select(func.count()).select_from(SubtitleVersion).where(SubtitleVersion.owner_id != owner)) == 0
        assert db.scalar(select(func.count()).select_from(Job).where(Job.owner_id != owner)) == 0


def test_recipient_can_only_read_and_revoke_stops_new_grants(client, app):
    """拿到授权的人：能读、能加载，但不能改、不能共享、不能删所有者的那份；撤销后第三个人拿不到，已拿到的照常"""
    login(client)
    owner = _uid(client)
    recipient, late = new_client(app), new_client(app)
    login(recipient, "recipient@example.com")
    login(late, "late@example.com")
    item, ver, vid, _job = _owner_version(owner, shared=True, status="complete")

    r = _reuse(recipient, ver)
    assert r.status_code == 200, r.text
    with session_scope() as db:
        rid = _uid(recipient)
        mine = db.scalars(select(LibraryItem.id).where(LibraryItem.owner_id == rid)).one()
    before = _snapshot(ver)
    assert recipient.get(f"/api/v1/subtitle-versions/{ver}/cues").status_code == 200
    assert recipient.get(f"/api/v1/library/{mine}").status_code == 200
    # 拿的人用自己的条目也改不了、共享不了所有者的字幕
    r = recipient.put(f"/api/v1/library/{mine}/sentences/c0", json={"target_text": "改掉"})
    _not_found(r)  # 来自共享的那一项不能改译文：与“不存在”同样回答
    assert _snapshot(ver) == before
    r = recipient.put(f"/api/v1/library/{mine}/sharing", json={"enabled": True})
    assert r.status_code == 409 and r.json()["code"] == "library.not_shareable" and r.json()["details"]["reason"] == "not_owner", r.text
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(ShareGrant).where(ShareGrant.owner_user_id == rid)) == 0  # 没有以拿的人名义发出的授权
    # 所有者的条目对拿的人仍是“找不到”；拿的人删自己在这个视频上的卡片，只移除自己那一项，所有者那份不变
    _probe_library(recipient, item, "vid_not_mine")
    assert _snapshot(ver) == before

    assert _match(late, vid).get("shared")  # 撤销前第三个人找得到（下面“找不到”才有意义）
    # 撤销：第三个人找不到、加载不了；已拿到的照常读
    assert client.put(f"/api/v1/library/{item}/sharing", json={"enabled": False}).status_code == 200
    assert not _match(late, vid).get("shared")
    _not_found(_reuse(late, ver))
    _not_found(late.get(f"/api/v1/subtitle-versions/{ver}/cues"))
    assert recipient.get(f"/api/v1/subtitle-versions/{ver}/cues").status_code == 200
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(ShareGrant).where(ShareGrant.version_id == ver)) == 1
    # 移除自己那一项（删这个视频的卡片）后也读不了；所有者那份不受影响
    assert recipient.delete(f"/api/v1/library/videos/{vid}").status_code == 200
    assert _snapshot(ver)[0] == before[0] and _snapshot(ver)[2] == owner and _snapshot(ver)[3] == before[3]
    _not_found(recipient.get(f"/api/v1/subtitle-versions/{ver}/cues"))
    assert _snapshot(ver)[2] == owner
