"""ISS-210 用户真的删除一份字幕时，原文没有别的字幕在用就一起删掉（PLAN-031-v1 第四节第 9 条 ①–⑨；独立审查中-1、低-4 各补 1 项）。

真的删除 = 没有一句译文或模拟生成的（F10.5）；转为平台公共字幕的那条路不变。
"""

from __future__ import annotations

import importlib.util
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
from sqlalchemy import func, select, text

from tests.concurrency import run_queued, wait_waiters
from tests.conftest import login, new_client
from tests.test_human_path import _job, _translation_profile, _upload, _video
from tests.test_library import T0, _seed, _uid
from vco.app import deletion
from vco.db import session_scope
from vco.models import Job, LibraryItem, SourceCue, SourceTrack, SubtitleVersion, TranslatedCue

P = deletion.PLATFORM_USER_ID
CUES = [(0, "Hello.", "你好。"), (3000, "How are you?", "你好吗？")]
MIGRATION = Path(__file__).resolve().parents[1] / "migrations" / "versions" / "c1e3a5b7d9f2_iss210_drop_unused_tracks.py"


def _track_of(ver: str) -> str:
    with session_scope() as db:
        return db.get(SubtitleVersion, ver).source_track_id


def _tracks(*where) -> int:
    with session_scope() as db:
        return db.scalar(select(func.count()).select_from(SourceTrack).where(*where))


def _cues(track: str) -> int:
    with session_scope() as db:
        return db.scalar(select(func.count()).select_from(SourceCue).where(SourceCue.track_id == track))


def _share_track(ver: str, track: str) -> None:
    """让 ver 改用 track 这份原文（同一账户上传内容一样的字幕时就是这样复用的，source_track.upload），删掉它自己那份"""
    with session_scope() as db:
        v = db.get(SubtitleVersion, ver)
        own = v.source_track_id
        v.source_track_id = track
        db.flush()
        db.execute(text("delete from source_tracks where id = :id"), {"id": own})


def _video_of(item: str) -> str:
    with session_scope() as db:
        return db.get(LibraryItem, item).video_id


@pytest.mark.parametrize("kind", ["human_caption", "asr"])
def test_real_delete_removes_unused_source(client, kind):
    """①② 只有这份字幕用的原文（视频自带字幕 / 录音）：真的删除后原文轨道和每一行原文都没了"""
    login(client)
    me = _uid(client)
    item, ver = _seed(me, kind=kind, untranslated=3)
    track = _track_of(ver)
    assert _cues(track) == 3
    assert client.delete(f"/api/v1/library/{item}").status_code == 200
    assert _tracks(SourceTrack.id == track) == 0 and _cues(track) == 0
    assert _tracks(SourceTrack.owner_id == me) == 0


def test_shared_source_kept_until_last_user_deleted(client):
    """③ 同一账户两份字幕共用一份原文：删掉一份原文还在、另一份照常读出；再删另一份，原文没了"""
    login(client)
    me = _uid(client)
    item1, ver1 = _seed(me, kind="human_caption", untranslated=3, target="zh-Hans")
    item2, ver2 = _seed(me, kind="human_caption", untranslated=3, target="ja", video=_video_of(item1))
    track = _track_of(ver1)
    _share_track(ver2, track)
    assert client.delete(f"/api/v1/library/{item1}").status_code == 200
    assert _tracks(SourceTrack.id == track) == 1 and _cues(track) == 3
    r = client.get(f"/api/v1/library/{item2}")
    assert r.status_code == 200 and r.json()["coverage"]["total_cues"] == 3
    lines = client.get(f"/api/v1/library/{item2}/timeline").json()["lines"]
    assert " ".join(x["source_text"] for x in lines if x["kind"] != "gap") == "untranslated 0 untranslated 1 untranslated 2"  # 三行没有句末标点，拼成一句
    assert client.delete(f"/api/v1/library/{item2}").status_code == 200
    assert _tracks(SourceTrack.id == track) == 0 and _cues(track) == 0


def test_kept_version_reads_exports_and_continues_as_before(client):
    """③ 补（独立审查低-4）：共用原文的另一份有一句译文；真的删除没有译文的那份后，
    留下的那份详情（覆盖、从哪里接着生成）和两种导出都与删除前完全相同"""
    login(client)
    me = _uid(client)
    item1, ver1 = _seed(me, kind="human_caption", untranslated=3, target="zh-Hans")
    item2, ver2 = _seed(me, kind="human_caption", target="ja", video=_video_of(item1))
    track = _track_of(ver1)
    _share_track(ver2, track)
    with session_scope() as db:
        c = db.scalars(select(SourceCue).where(SourceCue.track_id == track, SourceCue.cue_id == "u0")).one()
        db.add(TranslatedCue(version_id=ver2, cue_id="u0", revision=1, start_ms=c.start_ms, end_ms=c.end_ms, source_text=c.text, target_text="翻译 0", finalized=True))

    def view():
        d = client.get(f"/api/v1/library/{item2}").json()
        files = [client.get(f"/api/v1/library/{item2}/export", params={"format": f, "lang": "zh"}).json() for f in ("srt", "txt")]
        return d["coverage"], d["continue_at_ms"], files

    before = view()
    assert before[0]["total_cues"] == 3 and before[0]["untranslated_cues"] == 2
    assert before[1] is not None  # 能接着生成
    assert "untranslated 0" in before[2][0]["content"] and "翻译 0" in before[2][0]["content"]
    assert client.delete(f"/api/v1/library/{item1}").status_code == 200
    assert _tracks(SourceTrack.id == track) == 1 and _cues(track) == 3
    assert view() == before


def test_card_delete_of_two_sharing_one_source(client):
    """④ 卡片删除时共用原文的两份一起删：逐份处理，删到最后一份时原文没了"""
    login(client)
    me = _uid(client)
    item1, ver1 = _seed(me, kind="human_caption", untranslated=3, target="zh-Hans")
    _, ver2 = _seed(me, kind="human_caption", untranslated=3, target="ja", video=_video_of(item1))
    track = _track_of(ver1)
    _share_track(ver2, track)
    assert client.delete(f"/api/v1/library/videos/{_video_of(item1)}").status_code == 200
    assert _tracks(SourceTrack.id == track) == 0 and _cues(track) == 0
    assert _tracks(SourceTrack.owner_id == me) == 0


@pytest.mark.parametrize("public_first", [True, False])
def test_public_and_real_delete_sharing_one_source(client, public_first):
    """⑤ 共用原文的两份，一份有译文（转为平台公共）、一份没有（真的删除），一次卡片删除里先后两种顺序：
    公共那份照常有原文（归平台），用户名下的原文一份都不留"""
    login(client)
    me = _uid(client)
    item_pub, ver_pub = _seed(me, kind="human_caption", cues=CUES, status="complete", job_status="completed")
    video = _video_of(item_pub)
    track = _track_of(ver_pub)
    ver_del = "sub_" + ("z" * 24 if public_first else "0" * 24)  # 删除时按字幕编号顺序处理（deletion._process）
    with session_scope() as db:
        db.add(SubtitleVersion(id=ver_del, owner_id=me, video_id=video, source_track_id=track, source_language="en", target_language="ja", domain_id="general", domain_hash="hgeneral", status="partial"))
        db.flush()
        db.add(LibraryItem(id="lib_" + ver_del[4:], owner_id=me, video_id=video, subtitle_version_id=ver_del, title="Lecture", author="Author", duration_ms=600_000, created_at=T0))
    assert (ver_pub < ver_del) is public_first
    assert client.delete(f"/api/v1/library/videos/{video}").status_code == 200
    with session_scope() as db:
        assert db.get(SubtitleVersion, ver_del) is None
        pub = db.get(SubtitleVersion, ver_pub)
        assert pub.owner_id == P
        t = db.get(SourceTrack, pub.source_track_id)
        assert t is not None and t.owner_id == P
        assert db.scalar(select(func.count()).select_from(SourceCue).where(SourceCue.track_id == t.id)) == 2
        assert db.scalar(select(func.count()).select_from(TranslatedCue).where(TranslatedCue.version_id == ver_pub)) == 2
    assert _tracks(SourceTrack.owner_id == me) == 0


def _count_calls(monkeypatch, name: str) -> list:
    """数 deletion.<name> 被调用几次：遇到数据库互等时接口会自动重做一次（retry_deadlock_once），次数就会多出来（独立审查建议-2）"""
    calls: list = []
    real = getattr(deletion, name)
    monkeypatch.setattr(deletion, name, lambda *a: calls.append(1) or real(*a))
    return calls


def test_two_deletes_of_sharing_versions_at_once(client, app, monkeypatch):
    """⑥ 两个连接同时删除共用原文的两份：先锁住这份原文、确认两个删除都在排队再放开；都成功、不互相锁死（没有重做），最后原文没了"""
    calls = _count_calls(monkeypatch, "delete_item")
    login(client)
    me = _uid(client)
    item1, ver1 = _seed(me, kind="human_caption", untranslated=3, target="zh-Hans")
    item2, ver2 = _seed(me, kind="human_caption", untranslated=3, target="ja", video=_video_of(item1))
    track = _track_of(ver1)
    _share_track(ver2, track)
    second = new_client(app)
    login(second)  # 同一个账户的另一个窗口（再登录一次）
    reqs = [lambda: client.delete(f"/api/v1/library/{item1}"), lambda: second.delete(f"/api/v1/library/{item2}")]
    rs = run_queued(select(SourceTrack).where(SourceTrack.id == track), "source_tracks", reqs)
    assert [r.status_code for r in rs] == [200, 200], [r.text for r in rs]
    assert len(calls) == 2
    assert _tracks(SourceTrack.id == track) == 0 and _cues(track) == 0
    assert _tracks(SourceTrack.owner_id == me) == 0


def test_card_delete_while_worker_plans_next_version(client, monkeypatch):
    """⑥ 补（独立审查中-1）卡片删除共用一份原文的两份时，处理程序正给后一份安排下一批：已锁住它的任务（_locked_job）和字幕（plan_batch），
    接着要锁原文（_punct_gate）。删除做完前一份、在等后一份的任务时不能已经锁着原文，处理程序立即拿得到；删除不互等、不重做，最后原文没了"""
    calls = _count_calls(monkeypatch, "delete_video")
    login(client)
    me = _uid(client)
    item1, ver1 = _seed(me, kind="human_caption", untranslated=3, target="zh-Hans")
    video, track = _video_of(item1), _track_of(ver1)
    ver2 = "sub_" + "z" * 24  # 排在后面：删除时按字幕编号逐份处理（deletion._process）
    with session_scope() as db:
        db.add(SubtitleVersion(id=ver2, owner_id=me, video_id=video, source_track_id=track, source_language="en", target_language="ja", domain_id="general", domain_hash="hgeneral", status="in_progress"))
        db.flush()
        db.add(Job(id="job_" + "z" * 24, owner_id=me, video_id=video, version_id=ver2, mode="generate", source_policy="human_caption", status="running", config_snapshot={}, idempotency_key="iss210-z", request_hash="x"))
        db.add(LibraryItem(id="lib_" + "z" * 24, owner_id=me, video_id=video, subtitle_version_id=ver2, title="Lecture", author="Author", duration_ms=600_000, created_at=T0))
    with ThreadPoolExecutor(1) as ex:
        with session_scope() as w:
            w.execute(select(Job.id).where(Job.version_id == ver2).with_for_update()).all()
            w.execute(select(SubtitleVersion.id).where(SubtitleVersion.id == ver2).with_for_update()).all()
            fut = ex.submit(lambda: client.delete(f"/api/v1/library/videos/{video}"))
            wait_waiters(1, "jobs")  # 删除已处理完前一份，在等后一份的任务
            w.execute(select(SourceTrack.id).where(SourceTrack.id == track).with_for_update(nowait=True)).all()  # 删除锁着原文时这里立即报错
        r = fut.result(15)
    assert r.status_code == 200, r.text
    assert calls == [1]
    assert _tracks(SourceTrack.id == track) == 0 and _cues(track) == 0


def test_account_release_removes_unused_sources(client):
    """⑦ 删除账户时逐份处理（release_account）：真的删除的那几份，原文在删账户之前就没了；转为公共的照常归平台"""
    login(client)
    me = _uid(client)
    _, ver_del = _seed(me, kind="asr", untranslated=2)
    _, ver_pub = _seed(me, kind="human_caption", cues=CUES, status="complete", job_status="completed")
    gone = _track_of(ver_del)
    with session_scope() as db:
        deletion.release_account(db, me)
    assert _tracks(SourceTrack.id == gone) == 0 and _cues(gone) == 0
    with session_scope() as db:
        t = db.get(SourceTrack, db.get(SubtitleVersion, ver_pub).source_track_id)
        assert t.owner_id == P
    assert _tracks(SourceTrack.owner_id == me) == 0


def test_upload_same_captions_after_delete_makes_new_source(client):
    """⑧ 删除后同一账户为同一视频重新上传一样的字幕：照常开始，新建一份原文（旧的已删）"""
    login(client)
    profile = _translation_profile(client)
    vid = _video(client)
    job1 = _job(client, vid, profile, key="iss210-1")
    assert _upload(client, job1).json()["accepted"] is True
    with session_scope() as db:
        item = db.scalars(select(LibraryItem).where(LibraryItem.video_id == vid)).one()
        ver1, item_id = item.subtitle_version_id, item.id
    old = _track_of(ver1)
    assert client.delete(f"/api/v1/library/{item_id}").status_code == 200  # 任务还在进行：先停止，没有译文，真的删除
    assert _tracks(SourceTrack.id == old) == 0
    job2 = _job(client, vid, profile, key="iss210-2")
    r = _upload(client, job2)
    assert r.status_code == 200 and r.json()["accepted"] is True, r.text
    with session_scope() as db:
        ver2 = db.scalars(select(LibraryItem).where(LibraryItem.video_id == vid)).one().subtitle_version_id
    new = _track_of(ver2)
    assert new is not None and new != old and _cues(new) == 5


def _cleanup_sql() -> str:
    spec = importlib.util.spec_from_file_location("iss210_migration", MIGRATION)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod.CLEANUP


def test_cleanup_migration_removes_only_unused_sources(client):
    """⑨ 一次性清理（Q1 = A）：只删没有任何字幕在用的原文；用户字幕、平台公共字幕在用的不动；再执行一次什么都不删"""
    login(client)
    me = _uid(client)
    _, ver_keep = _seed(me, kind="human_caption", untranslated=3)
    _, ver_left = _seed(me, kind="asr", untranslated=2, target="ja")
    item_pub, ver_pub = _seed(me, kind="human_caption", cues=CUES, status="complete", job_status="completed", target="fr")
    assert client.delete(f"/api/v1/library/{item_pub}").status_code == 200  # 转为平台公共：原文归平台
    keep, left, pub = _track_of(ver_keep), _track_of(ver_left), _track_of(ver_pub)
    with session_scope() as db:  # 模拟修复以前留下来的：字幕删了，原文还在
        db.execute(text("delete from subtitle_versions where id = :id"), {"id": ver_left})
    assert _tracks(SourceTrack.id == left) == 1 and _cues(left) == 2
    sql = _cleanup_sql()
    with session_scope() as db:
        db.execute(text(sql))
    assert _tracks(SourceTrack.id == left) == 0 and _cues(left) == 0
    assert _tracks(SourceTrack.id == keep) == 1 and _cues(keep) == 3
    with session_scope() as db:
        assert db.get(SourceTrack, pub).owner_id == P
    assert _cues(pub) == 2
    with session_scope() as db:
        assert db.execute(text(sql)).rowcount == 0
