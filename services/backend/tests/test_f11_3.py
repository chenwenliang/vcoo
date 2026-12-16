"""F11.3 共享的部分字幕“用这份，补上缺的部分”（PLAN-005-v4-F11.3 第四节）。

人工字幕：复制后只翻没翻的句子、共享者那份不变；录音：复制带过已处理时间（不再识别）、句子编号不重复；
能复制谁（正在共享 / 已拿到过且已撤销 Q2）、不能复制谁（自己的、完整的、模拟的、没共享也没授权、不存在、条件不同）；
复制后“来自共享”一项移除（Q1）；已有进行中任务不留半份；同一请求重发只复制一份；撤销与复制真正并发；
共享者删除后（平台公共字幕）照常；复制出的那份与共享者互不影响、没有共享者信息与“已修改”记录（Q3）、可以再共享。

模型调用用 httpx.MockTransport 模拟（不访问外部服务）。
"""

from __future__ import annotations

import pytest

import threading

from sqlalchemy import func, select, update

from tests.concurrency import wait_waiters
from tests.conftest import login, new_client
from tests.test_audio_path import Capture, Fake, _profiles
from tests.test_engine import _parallel, drive, talk  # noqa: F401（_parallel 自动使用：并行方式）
from tests.test_f09_3 import _audio_body, _human_body, _human_partial, _post_job
from tests.test_f10_5 import _del, _version
from tests.test_f11_1 import _user, _wait_for_lock_waiter
from tests.test_f11_2 import DH, _reuse, _seed_shared
from tests.test_human_path import FakeModel, _cues, _run, _translation_profile, _upload, _video
from tests.test_library import _uid
from vco.app import jobs, sharing
from vco.app.common import utcnow
from vco.db import session_scope
from vco.errors import AppError
from vco.models import AsrSegment, AuditLog, Job, LibraryItem, SentenceEdit, ShareGrant, SourceCue, SubtitleVersion, TranslatedCue
from vco.worker import main as worker

# 本文件验的规则与第一批大小无关，数字按 40 句一批写：第一批也按 40 句（ISS-180；第一批先翻 8 句见 test_iss180）
pytestmark = pytest.mark.usefixtures("big_first_batch")


def _share(ver):
    with session_scope() as db:
        db.execute(update(SubtitleVersion).where(SubtitleVersion.id == ver).values(sharing_enabled=True, shared_at=utcnow()))


def _other(app):
    other = new_client(app)
    login(other, "other@example.com")
    return other


def _body(vid, shared, **over):
    """seed 出来的字幕（录音、领域 general）上“补上缺的部分”的请求"""
    return {"video_id": vid, "target_language": "zh-Hans", "domain": {"id": "general"}, "source_path": "audio", "audio_upload": "segments", "continue_shared_version_id": shared, "video_meta": {"title": "Copy", "duration_ms": 600_000}, **over}


def _versions(owner):
    with session_scope() as db:
        return list(db.scalars(select(SubtitleVersion.id).where(SubtitleVersion.owner_id == owner)).all())


def _done(ver):
    with session_scope() as db:
        return db.scalar(select(func.count()).select_from(TranslatedCue).where(TranslatedCue.version_id == ver, TranslatedCue.finalized.is_(True)))


# ---------------- 人工字幕路径 ----------------


def test_human_copy_then_translate_only_missing(client, app):
    vid, _, ver, _ = _human_partial(client)  # 共享者：50 句翻好 40 句
    _share(ver)
    other = _other(app)
    rid = _uid(other)
    pid = _translation_profile(other)
    m = other.post("/api/v1/subtitle-matches", json={"video_id": vid, "source_language": "auto", "target_language": "zh-Hans", "domain": {"id": "computing"}}).json()
    assert m["match"] is None and m["shared"]["id"] == ver and m["shared"]["status"] == "partial"
    r = _post_job(other, _human_body(vid, pid, continue_shared_version_id=ver), "key-f113-h-001")
    assert r.status_code == 201, r.text
    job = r.json()["job"]
    copy = job["version_id"]
    assert copy != ver and job["mode"] == "fill_gaps"
    with session_scope() as db:
        c = db.get(SubtitleVersion, copy)
        assert c.owner_id == rid and c.sharing_enabled is False
        assert set(c.generation_metadata) <= {"domain_custom_text", "copied_from_share", "continued", "failed_cues", "refused_cues", "simulated"}
        assert db.get(SubtitleVersion, c.id).source_track_id != db.get(SubtitleVersion, ver).source_track_id  # 原文复制成自己的
        assert db.scalar(select(func.count()).select_from(AuditLog).where(AuditLog.action == "sharing.copy")) == 1
    assert _done(copy) == 40
    worker.process_one("w1")
    assert _upload(other, job["id"], _cues(50)).json()["accepted"]  # 人工字幕与原来相同：接着翻
    fake = FakeModel()
    _run(fake)
    assert other.get(f"/api/v1/jobs/{job['id']}").json()["status"] == "completed"
    assert sum(len(x) for x in fake.calls) == 10  # 只为缺的 10 句花钱
    assert _done(copy) == 50 and _version(copy).status == "complete"
    assert _done(ver) == 40 and _version(ver).status == "partial"  # 共享者那份不变
    lib = other.get("/api/v1/library").json()
    assert [v["origin"] for g in lib["items"] for v in g["versions"]] == ["mine"]


# ---------------- 录音路径 ----------------


def test_audio_copy_keeps_processed_time_and_cue_ids(client, app):
    """共享者看了 0–9 秒与 21–30 秒；拿的人复制后从 6 秒看到 24 秒：已有部分不再识别、编号不冲突、补完变完整"""
    login(client)
    profiles = _profiles(client)
    vid = _video(client, duration_ms=30_000)
    fake = Fake(asr=lambda d: [{"start": 0.0, "end": min(d, 2.4), "text": "Hello there."}])
    first = _post_job(client, _audio_body(vid, profiles), "key-f113-a-001").json()["job"]["id"]
    worker.process_one("w1")
    cap = Capture(client, first, media_ms=0)
    cap.send(talk(9))
    cap.seek(21_000)
    cap.send(talk(9))
    client.post(f"/api/v1/jobs/{first}/capture-end", json={"reason": "closed"})
    drive(fake)
    ver = client.get(f"/api/v1/jobs/{first}").json()["version_id"]
    assert _version(ver).status == "partial"
    _share(ver)
    other = _other(app)
    oprof = _profiles(other)
    calls0 = len(fake.asr_calls)
    r = _post_job(other, _audio_body(vid, oprof, continue_shared_version_id=ver), "key-f113-a-002")
    assert r.status_code == 201, r.text
    job, copy = r.json()["job"]["id"], r.json()["job"]["version_id"]
    with session_scope() as db:
        assert db.get(Job, job).config_snapshot["epoch_base"] == 2  # 复制来的句子用过段号 0、1
        assert db.scalar(select(func.count()).select_from(AsrSegment).where(AsrSegment.version_id == copy, AsrSegment.job_id.is_(None))) > 0
        ids_copied = set(db.scalars(select(SourceCue.cue_id).join(SubtitleVersion, SubtitleVersion.source_track_id == SourceCue.track_id).where(SubtitleVersion.id == copy)).all())
    worker.process_one("w1")
    Capture(other, job, media_ms=6_000).send(talk(18))
    other.post(f"/api/v1/jobs/{job}/capture-end", json={"reason": "closed"})
    drive(fake)
    assert other.get(f"/api/v1/jobs/{job}").json()["status"] == "completed"
    with session_scope() as db:
        sent = [(s.media_start_ms, s.media_end_ms) for s in db.scalars(select(AsrSegment).where(AsrSegment.job_id == job, AsrSegment.status == "done"))]
        ids = set(db.scalars(select(SourceCue.cue_id).join(SubtitleVersion, SubtitleVersion.source_track_id == SourceCue.track_id).where(SubtitleVersion.id == copy)).all())
    assert sent and all(s >= 8_000 and e <= 21_000 for s, e in sent), sent  # 只识别中间缺的
    assert len(fake.asr_calls) - calls0 == len(sent)
    assert ids_copied < ids  # 复制来的句子都在，新句子没有因编号相同被丢掉
    assert _version(copy).status == "complete" and _version(ver).status == "partial"


# ---------------- 能复制谁 ----------------


def _try(client, body, key):
    r = _post_job(client, body, key)
    return r.status_code, r.json()["code"] if r.status_code >= 400 else r.json()["job"]["version_id"]


def test_not_copyable_cases(client, app):
    other = _other(app)
    rid = _uid(other)
    owner = _user()
    _, own, ovid = _seed_shared(rid)  # 自己的
    _, complete, cvid = _seed_shared(owner, status="complete", job_status="completed", cues=[(0, "A.", "甲。")])
    _, unshared, uvid = _seed_shared(owner, shared=False)
    _, sim, svid = _seed_shared(owner)
    _, empty, evid = _seed_shared(owner, cues=[(0, "A.", None)])
    with session_scope() as db:
        db.get(SubtitleVersion, sim).generation_metadata = {"simulated": True}
    before = len(_versions(rid))
    for i, (vid, ver) in enumerate([(ovid, own), (cvid, complete), (uvid, unshared), (svid, sim), (evid, empty), (cvid, "sub_missing")]):
        code, err = _try(other, _body(vid, ver), f"key-f113-n-{i:03d}")
        assert (code, err) == (409, "version.not_continuable"), (ver, code, err)
    _, ok, okvid = _seed_shared(owner)
    code, err = _try(other, _body(okvid, ok, target_language="ja"), "key-f113-n-100")  # 条件不同
    assert (code, err) == (409, "version.not_continuable")
    code, err = _try(other, _body(okvid, ok, force_regenerate=True), "key-f113-n-101")
    assert err == "request.invalid" and code in (400, 422)
    assert len(_versions(rid)) == before  # 什么都没建
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(Job).where(Job.owner_id == rid, Job.mode == "fill_gaps")) == 0


def test_revoked_but_already_granted_can_copy_q2(client, app):
    other = _other(app)
    owner = _user()
    item, ver, vid = _seed_shared(owner)
    assert _reuse(other, ver).status_code == 200
    with session_scope() as db:
        sharing.set_sharing(db, owner, item, sharing.SharingIn(enabled=False))
    code, copy = _try(other, _body(vid, ver), "key-f113-q2-001")
    assert code == 201 and copy != ver


def test_revoked_never_granted_cannot_copy(client, app):
    other = _other(app)
    owner = _user()
    item, ver, vid = _seed_shared(owner)
    with session_scope() as db:
        sharing.set_sharing(db, owner, item, sharing.SharingIn(enabled=False))
    assert _try(other, _body(vid, ver), "key-f113-rv-001") == (409, "version.not_continuable")


def test_copy_removes_from_shared_item_q1(client, app):
    other = _other(app)
    rid = _uid(other)
    owner = _user()
    _, ver, vid = _seed_shared(owner)
    shared_item = _reuse(other, ver).json()["library_item_id"]
    code, copy = _try(other, _body(vid, ver), "key-f113-q1-001")
    assert code == 201
    with session_scope() as db:
        assert db.get(LibraryItem, shared_item) is None
        assert db.scalar(select(func.count()).select_from(ShareGrant).where(ShareGrant.recipient_user_id == rid)) == 0
        items = db.scalars(select(LibraryItem).where(LibraryItem.owner_id == rid)).all()
        assert [(i.subtitle_version_id, i.share_grant_id, i.title) for i in items] == [(copy, None, "Copy")]


def _processed(ver):
    with session_scope() as db:
        return sorted((s.media_start_ms, s.media_end_ms, s.status, s.job_id) for s in db.scalars(select(AsrSegment).where(AsrSegment.version_id == ver)))


def test_platform_subtitles_copyable(client, app):
    """共享者删除后变成平台公共字幕：已处理时间（录音识别段）留给这份字幕、不属于任务（独立审查中 1，用户选“转公共时保留记录”）；
    复制照常，已处理时间一起带过去，接着做时已有部分不再识别"""
    login(client)
    owner = _uid(client)
    other = _other(app)
    item, ver, vid = _seed_shared(owner, segs=[(0, 100_000, "done"), (100_000, 150_000, "silent"), (150_000, 200_000, "failed")])
    assert _del(client, item).status_code == 200
    assert _version(ver).owner_id != owner
    assert _processed(ver) == [(0, 100_000, "done", None), (100_000, 150_000, "silent", None)]  # 失败的本来就是缺口，不保留
    code, copy = _try(other, _body(vid, ver), "key-f113-pf-001")
    assert code == 201 and copy != ver
    assert [x[:3] for x in _processed(copy)] == [(0, 100_000, "done"), (100_000, 150_000, "silent")]


def test_platform_subtitles_without_records_inferred_from_cues(client, app):
    """以前转为公共、已处理时间记录已经丢了的：复制时按已有原文句子的时间推算（用户 2026-10-16 决定）"""
    login(client)
    owner = _uid(client)
    other = _other(app)
    item, ver, vid = _seed_shared(owner, segs=[(0, 100_000, "done")])
    assert _del(client, item).status_code == 200
    with session_scope() as db:
        db.execute(AsrSegment.__table__.delete().where(AsrSegment.version_id == ver))  # 模拟修复前转为公共的字幕
    code, copy = _try(other, _body(vid, ver), "key-f113-pf-002")
    assert code == 201
    assert [x[:3] for x in _processed(copy)] == [(0, 2000, "done"), (3000, 5000, "done")]  # 两句原文各自的时间


def test_true_delete_removes_segments(client):
    """真删（模拟生成的）时识别段随字幕一起删除，不会留下不属于任何字幕的记录"""
    login(client)
    owner = _uid(client)
    item, ver, _ = _seed_shared(owner, segs=[(0, 100_000, "done")])
    with session_scope() as db:
        db.get(SubtitleVersion, ver).generation_metadata = {"simulated": True}
    assert _del(client, item).status_code == 200
    assert _version(ver) is None and _processed(ver) == []


# ---------------- 不留半份、重发、并发 ----------------


def test_active_job_leaves_no_copy(client, app):
    other = _other(app)
    rid = _uid(other)
    owner = _user()
    _, ver, vid = _seed_shared(owner)
    _, ver2, vid2 = _seed_shared(owner)
    assert _try(other, _body(vid, ver), "key-f113-ac-001")[0] == 201
    before = _versions(rid)
    code, err = _try(other, _body(vid2, ver2), "key-f113-ac-002")
    assert (code, err) == (409, "job.active_exists")
    assert _versions(rid) == before


def test_same_key_copies_once(client, app):
    other = _other(app)
    rid = _uid(other)
    owner = _user()
    _, ver, vid = _seed_shared(owner)
    a = _try(other, _body(vid, ver), "key-f113-id-001")
    b = _try(other, _body(vid, ver), "key-f113-id-001")
    assert a[0] == 201 and b[0] == 200 and a[1] == b[1] and len(_versions(rid)) == 1  # 重发返回原来的任务


def _copy_thread(rid, vid, ver, out):
    try:
        with session_scope() as db:
            req = jobs.JobCreate(**_body(vid, ver))
            out.append(jobs.create_job(db, rid, "key-f113-cc-001", req)[0]["job"]["version_id"])
    except AppError as e:
        out.append(e.code)


def test_revoke_first_then_copy_fails():
    owner, rid = _user(), _user()
    item, ver, vid = _seed_shared(owner)
    got: list = []
    t = threading.Thread(target=_copy_thread, args=(rid, vid, ver, got))
    with session_scope() as db:
        sharing.set_sharing(db, owner, item, sharing.SharingIn(enabled=False))  # 撤销持有行锁，还没提交
        t.start()
        _wait_for_lock_waiter()
        assert got == []
    t.join(5)
    assert got == ["version.not_continuable"] and _versions(rid) == []


def test_copy_first_then_revoke_keeps_copy():
    owner, rid = _user(), _user()
    item, ver, vid = _seed_shared(owner)
    done: list = []

    def revoke():
        with session_scope() as db:
            sharing.set_sharing(db, owner, item, sharing.SharingIn(enabled=False))
        done.append("revoked")

    t = threading.Thread(target=revoke)
    with session_scope() as db:
        copy = jobs.create_job(db, rid, "key-f113-cc-002", jobs.JobCreate(**_body(vid, ver)))[0]["job"]["version_id"]  # 复制持有行锁
        t.start()
        _wait_for_lock_waiter()
        assert done == []
    t.join(5)
    assert done == ["revoked"] and _versions(rid) == [copy]


# ---------------- 复制出的那份 ----------------


def test_copy_independent_and_no_owner_info(client, app):
    """复制的是那一刻的内容：共享者之后改译文不影响复制的那份；共享者改过的译文复制过去不带“已修改”（Q3）；
    返回里没有共享者信息；复制的那份够门槛可以再共享"""
    login(client)
    owner = _uid(client)
    other = _other(app)
    rid = _uid(other)
    _, ver, vid = _seed_shared(owner, segs=[(0, 200_000, "done")], cues=[(0, "Hello.", "你好。"), (3000, "Bye.", "再见。")])
    with session_scope() as db:
        db.add(SentenceEdit(version_id=ver, sentence_id="c0", cue_ids=["c0"], text="您好。", machine={"c0": "你好。"}))
        db.execute(update(TranslatedCue).where(TranslatedCue.version_id == ver, TranslatedCue.cue_id == "c0").values(target_text="您好。"))
    code, copy = _try(other, _body(vid, ver), "key-f113-in-001")
    assert code == 201
    with session_scope() as db:
        texts = dict(db.execute(select(TranslatedCue.cue_id, TranslatedCue.target_text).where(TranslatedCue.version_id == copy)).all())
        assert texts == {"c0": "您好。", "c1": "再见。"}  # 改后的文字
        assert db.scalar(select(func.count()).select_from(SentenceEdit).where(SentenceEdit.version_id == copy)) == 0  # 不标“已修改”
        db.execute(update(TranslatedCue).where(TranslatedCue.version_id == ver, TranslatedCue.cue_id == "c1").values(target_text="拜拜。"))
    with session_scope() as db:
        assert db.scalar(select(TranslatedCue.target_text).where(TranslatedCue.version_id == copy, TranslatedCue.cue_id == "c1")) == "再见。"
    other.post(f"/api/v1/jobs/{other.get('/api/v1/jobs').json()['items'][0]['id']}/cancel")
    lib = other.get("/api/v1/library").json()
    text = str(lib)
    assert owner not in text and "copied_from_share" not in text and ver not in text
    entry = lib["items"][0]["versions"][0]
    assert entry["origin"] == "mine" and entry.get("share_block") is None
    cues = other.get(f"/api/v1/subtitle-versions/{copy}/cues").json()
    assert cues["version"]["origin"] == "mine" and owner not in str(cues) and ver not in str(cues)


def test_copy_while_owner_job_writing_waits_for_lock(client, app):
    """复制锁住共享者那一份：处理程序写结果要先锁这一行，复制提交前写不进来（复制的处理时间与句子一致）"""
    owner, rid = _user(), _user()
    _, ver, vid = _seed_shared(owner)
    wrote: list = []

    def owner_write():
        with session_scope() as db:
            db.get(SubtitleVersion, ver, with_for_update=True)  # 与 audio.apply_asr / human.plan_batch 相同的第一步
            wrote.append("locked")

    t = threading.Thread(target=owner_write)
    with session_scope() as db:
        jobs.create_job(db, rid, "key-f113-lk-001", jobs.JobCreate(**_body(vid, ver)))
        t.start()
        _wait_for_lock_waiter()
        assert wrote == []
    t.join(5)
    assert wrote == ["locked"]


def test_request_hash_differs_from_plain_continue():
    a = jobs.JobCreate(**_body("v", "s1"))
    b = jobs.JobCreate(**{**_body("v", None), "continue_version_id": "s1"})
    assert jobs._request_hash(a) != jobs._request_hash(b)
    assert DH  # 领域指纹与 seed 一致（_seed_shared 用 general）


# ---------------- 独立审查后补充（中 2、低 4 / 5 / 6 / 7） ----------------


def test_after_copy_each_side_independent(client, app):
    """复制后：共享者接着做（新增句子）、删除（转平台公共字幕）不影响你那份；你改译文、删除你那份不影响共享者那份"""
    login(client)
    owner = _uid(client)
    other = _other(app)
    sitem, ver, vid = _seed_shared(owner, cues=[(0, "Hello.", "你好。"), (3000, "Bye.", "再见。")])
    code, copy = _try(other, _body(vid, ver), "key-f113-ind-001")
    assert code == 201
    with session_scope() as db:
        db.add(TranslatedCue(version_id=ver, cue_id="c9", revision=1, start_ms=9000, end_ms=11000, source_text="New.", target_text="新的。", finalized=True))
    assert _done(copy) == 2  # 共享者接着做新增的，你那份没有
    assert _del(client, sitem).status_code == 200  # 共享者删除 → 平台公共字幕
    assert _done(copy) == 2 and _version(copy).owner_id == _uid(other)
    with session_scope() as db:
        db.execute(update(TranslatedCue).where(TranslatedCue.version_id == copy, TranslatedCue.cue_id == "c1").values(target_text="拜。"))
        assert db.scalar(select(TranslatedCue.target_text).where(TranslatedCue.version_id == ver, TranslatedCue.cue_id == "c1")) == "再见。"
    other.post(f"/api/v1/jobs/{other.get('/api/v1/jobs').json()['items'][0]['id']}/cancel")
    with session_scope() as db:
        mine = db.scalar(select(LibraryItem.id).where(LibraryItem.subtitle_version_id == copy))
    assert _del(other, mine).status_code == 200  # 你删除你那份
    assert _done(ver) == 3 and _version(ver) is not None


def test_usage_counts_only_my_runs(client, app):
    """复制出的那份“用了多少”只算你自己的任务（Q4）：共享者的任务与用量不带过来"""
    from vco.app.usage import version_usage
    from vco.models import UsageRecord

    other = _other(app)
    rid = _uid(other)
    owner = _user()
    _, ver, vid = _seed_shared(owner)
    with session_scope() as db:
        job = db.scalar(select(Job.id).where(Job.version_id == ver))
        db.add(UsageRecord(owner_id=owner, job_id=job, protocol="openai_compatible", operation="translate", tokens_in=100, tokens_out=50, outcome="ok"))
    code, copy = _try(other, _body(vid, ver), "key-f113-use-001")
    assert code == 201
    with session_scope() as db:
        item = db.scalars(select(LibraryItem).where(LibraryItem.subtitle_version_id == copy)).one()
        u = version_usage(db, rid, item, db.get(SubtitleVersion, copy), True)
        assert u["runs"] == 1 and all(r["tokens_in"] != 100 for r in u["rows"])  # 只有你这次接着做的任务


def test_two_devices_really_concurrent_one_copy():
    """两台电脑真正同时点（不同的请求）：一台复制并开始，另一台看到已有进行中任务，只有一份"""
    owner, rid = _user(), _user()
    _, ver, vid = _seed_shared(owner)
    got: list = []

    def go(key):
        try:
            with session_scope() as db:
                got.append(jobs.create_job(db, rid, key, jobs.JobCreate(**_body(vid, ver)))[0]["job"]["version_id"])
        except AppError as e:
            got.append(e.code)

    with session_scope() as db:
        sharing._lock(db, ver)  # 先锁住，让两边都排队，再一起放开
        ts = [threading.Thread(target=go, args=(k,)) for k in ("key-f113-two-001", "key-f113-two-002")]
        for t in ts:
            t.start()
        wait_waiters(2, "subtitle_versions")  # 两个都在排队（原来只等到一个就放开，B3，R-P2-29）
    for t in ts:
        t.join(10)
    assert sorted(x.startswith("sub_") for x in got) == [False, True] and "job.active_exists" in got
    assert len(_versions(rid)) == 1


def test_same_request_twice_at_once_returns_same_job():
    """同一请求同时发了两次（独立审查低 5）：后一次等锁后返回前一次建好的任务，不报“已有进行中任务”"""
    owner, rid = _user(), _user()
    _, ver, vid = _seed_shared(owner)
    got: list = []

    def go():
        try:
            with session_scope() as db:
                got.append(jobs.create_job(db, rid, "key-f113-same-001", jobs.JobCreate(**_body(vid, ver)))[0]["job"]["id"])
        except AppError as e:
            got.append(e.code)

    with session_scope() as db:
        sharing._lock(db, ver)
        ts = [threading.Thread(target=go) for _ in range(2)]
        for t in ts:
            t.start()
        _wait_for_lock_waiter()
    for t in ts:
        t.join(10)
    assert len(got) == 2 and got[0] == got[1] and got[0].startswith("job_"), got
    assert len(_versions(rid)) == 1


def test_profile_problems(client, app):
    """别人的 / 不存在的模型配置：开始时就查出来，不复制；没有配置：与自己的接着生成一样建任务（之后进入“需要处理”），复制的那份是你的"""
    other = _other(app)
    rid = _uid(other)
    owner = _user()
    _, ver, vid = _seed_shared(owner)
    code, err = _try(other, _body(vid, ver, translation_profile_id="mpf_not_mine"), "key-f113-pf-101")
    assert (code, err) == (404, "not_found") and _versions(rid) == []
    code, copy = _try(other, _body(vid, ver), "key-f113-pf-102")
    assert code == 201 and _versions(rid) == [copy]


def test_shared_still_generating_can_be_copied():
    """共享者还在生成的那份（推荐里状态为“生成中”）也能复制；复制的那份是部分字幕（独立审查低 4）"""
    owner, rid = _user(), _user()
    _, ver, vid = _seed_shared(owner, status="in_progress", job_status="running")
    with session_scope() as db:
        copy = jobs.create_job(db, rid, "key-f113-ip-001", jobs.JobCreate(**_body(vid, ver)))[0]["job"]["version_id"]
    assert _version(copy).status == "in_progress"  # 已开始接着做
    assert _version(ver).status == "in_progress"


def test_copy_from_share_mark_removed_when_copy_goes_public(client):
    """复制出的那份删除、转为平台公共字幕时，来源编号也去掉（独立审查低 7）"""
    login(client)
    rid = _uid(client)
    owner = _user()
    _, ver, vid = _seed_shared(owner)
    code, copy = _try(client, _body(vid, ver), "key-f113-pm-001")
    assert code == 201
    client.post(f"/api/v1/jobs/{client.get('/api/v1/jobs').json()['items'][0]['id']}/cancel")
    with session_scope() as db:
        mine = db.scalar(select(LibraryItem.id).where(LibraryItem.subtitle_version_id == copy, LibraryItem.owner_id == rid))
    assert _del(client, mine).status_code == 200
    v = _version(copy)
    assert v is not None and v.owner_id != rid and "copied_from_share" not in (v.generation_metadata or {})


def test_copy_and_remove_shared_item_concurrently_no_deadlock(client, app):
    """复制时移除“来自共享”那一项，与网站上同时移除那一项：同一锁顺序（条目 → 授权），不会互相卡死（独立审查低 6）"""
    from vco.app import deletion

    other = _other(app)
    rid = _uid(other)
    owner = _user()
    _, ver, vid = _seed_shared(owner)
    item = _reuse(other, ver).json()["library_item_id"]
    got: list = []

    def copy():
        try:
            with session_scope() as db:
                got.append(jobs.create_job(db, rid, "key-f113-dl-001", jobs.JobCreate(**_body(vid, ver)))[0]["job"]["version_id"])
        except AppError as e:
            got.append(e.code)

    t = threading.Thread(target=copy)
    with session_scope() as db:
        deletion.delete_item(db, rid, item)  # 网站移除：先锁条目、再锁授权，还没提交
        t.start()
        _wait_for_lock_waiter()
    t.join(10)
    assert len(got) == 1  # 没有卡死：移除先提交，复制随后完成（已拿到过的授权没了，但仍在共享，照常能复制）
    assert got[0].startswith("sub_"), got
