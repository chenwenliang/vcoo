"""F10.1 资料库列表：分类与数量、完整度与覆盖条、搜索与命中句、筛选、翻页、只看得到自己的、非法参数、1000 份耗时。"""

from __future__ import annotations

import time
from datetime import datetime, timedelta, timezone

from sqlalchemy import text

from tests.conftest import login, new_client
from tests.test_human_path import FakeModel, _job, _run, _translation_profile, _upload, _video
from vco.db import session_scope
from vco.ids import new_id
from vco.models import AsrSegment, Job, LibraryItem, ShareGrant, SourceCue, SourceTrack, SubtitleVersion, TranslatedCue, Video

T0 = datetime(2026, 10, 1, tzinfo=timezone.utc)


def _uid(client) -> str:
    return client.get("/api/v1/me").json()["id"]


def _seed(owner, *, title="Lecture", created=None, kind="asr", status="partial", duration=600_000, platform="youtube", segs=(), cues=(), untranslated=0, target="zh-Hans", age=0, shared=False, grant_from=None, job_status="partial", video=None, source="en", domain="general"):
    """直接写入一份字幕与资料库条目。segs: (开始, 结束, 识别段状态)；cues: (开始, 原文, 译文)。video：放进已有的视频（F10.6 同一视频多份）。返回 (条目编号, 字幕编号)。"""
    with session_scope() as db:
        vid = video or new_id("vid")
        if video is None:
            db.add(Video(id=vid, platform=platform, platform_video_id=vid[-11:], canonical_url=f"https://www.youtube.com/watch?v={vid[-11:]}", duration_ms=duration))
            db.flush()
        ver = new_id("sub")
        tr = new_id("trk")
        db.add(SourceTrack(id=tr, owner_id=owner, video_id=vid, source_type=kind, language="en"))
        db.flush()
        db.add(SubtitleVersion(id=ver, owner_id=owner, video_id=vid, source_track_id=tr, source_language=source, target_language=target, domain_id=domain, domain_hash="h" + domain, status=status, sharing_enabled=shared))
        db.flush()
        job = new_id("job")
        db.add(Job(id=job, owner_id=owner, video_id=vid, version_id=ver, mode="generate", source_policy="audio", status=job_status, config_snapshot={}, idempotency_key=job, request_hash="x"))
        db.flush()
        for i, (s, e, st) in enumerate(segs):
            db.add(AsrSegment(job_id=job, epoch=0, start_frame=i * 1000, end_frame=i * 1000 + 999, media_start_ms=s, media_end_ms=e, status=st, version_id=ver))
        for i, (s, src, tgt) in enumerate(cues):
            db.add(SourceCue(track_id=tr, cue_id=f"c{i}", start_ms=s, end_ms=s + 2000, text=src))
            if tgt is not None:
                db.add(TranslatedCue(version_id=ver, cue_id=f"c{i}", revision=1, start_ms=s, end_ms=s + 2000, source_text=src, target_text=tgt, finalized=True))
        for j in range(untranslated):
            db.add(SourceCue(track_id=tr, cue_id=f"u{j}", start_ms=500_000 + j * 3000, end_ms=500_000 + j * 3000 + 2000, text=f"untranslated {j}"))
        grant = None
        if grant_from:
            grant = new_id("grt")
            db.add(ShareGrant(id=grant, owner_user_id=grant_from, recipient_user_id=owner, version_id=ver))
            db.flush()
        item = new_id("lib")
        db.add(LibraryItem(id=item, owner_id=owner, video_id=vid, subtitle_version_id=ver, share_grant_id=grant, title=title, author="Author", duration_ms=duration, created_at=created or T0 + timedelta(minutes=age)))
    return item, ver


def _groups(client, **params):
    r = client.get("/api/v1/library", params=params)
    assert r.status_code == 200, r.text
    return r.json()


def _lib(client, **params):
    """F10.1 的测试：每次 _seed 都是一个新视频，一张卡只有一份——取那一份（F10.6 起列表按视频合并）"""
    body = _groups(client, **params)
    assert all(len(g["versions"]) == 1 for g in body["items"])
    body["items"] = [g["versions"][0] for g in body["items"]]
    return body


def test_empty(client):
    login(client)
    body = _lib(client)
    assert body == {"items": [], "total": 0, "counts": {"all": 0, "partial": 0, "shared_by_me": 0, "shared_with_me": 0}, "target_languages": [], "next_cursor": None}


def test_requires_login(client):
    assert client.get("/api/v1/library").status_code == 401


def test_human_complete_item_from_real_job(client):
    login(client)
    pid = _translation_profile(client)
    vid = _video(client)
    job_id = _job(client, vid, pid, key="key-lib-0001")
    assert _upload(client, job_id).json()["accepted"]
    _run(FakeModel())
    it = _lib(client)["items"][0]
    assert it["title"] == "Demo" and it["origin"] == "mine" and it["sharing_enabled"] is False
    assert it["video"]["platform"] == "youtube" and it["source_kind"] == "human_caption"
    assert it["coverage"]["complete"] is True and it["coverage"]["label"] == "complete" and it["coverage"]["percent"] == 100
    assert it["first_cue"]["source_text"] == "Sentence number 0." and it["first_cue"]["target_text"].startswith("译")


def test_audio_partial_percent_blocks_gaps(client):
    login(client)
    me = _uid(client)
    _seed(me, duration=750_000, segs=[(0, 300_000, "done"), (300_000, 465_000, "silent"), (465_000, 470_000, "failed")], cues=[(1000, "Every time", "每次")])
    cov = _lib(client)["items"][0]["coverage"]
    assert cov["label"] == "percent" and cov["percent"] == 62 and cov["processed_ms"] == 465_000 and cov["total_ms"] == 750_000
    assert cov["blocks"] == [[0, 465_000]] and cov["gaps"] == [[465_000, 750_000]]


def test_pending_and_failed_segments_do_not_count(client):
    login(client)
    me = _uid(client)
    _seed(me, duration=100_000, segs=[(0, 50_000, "done"), (50_000, 80_000, "pending"), (80_000, 100_000, "unknown")])
    assert _lib(client)["items"][0]["coverage"]["processed_ms"] == 50_000


def test_unknown_duration(client):
    login(client)
    me = _uid(client)
    _seed(me, duration=None, segs=[(0, 130_000, "done")])
    cov = _lib(client)["items"][0]["coverage"]
    assert (cov["label"], cov["percent"], cov["total_ms"], cov["processed_ms"]) == ("processed_only", None, None, 130_000)


def test_human_untranslated_and_stopped(client):
    login(client)
    me = _uid(client)
    _seed(me, kind="human_caption", duration=844_000, cues=[(0, "a", "甲")], untranslated=3, job_status="partial", age=1)
    _seed(me, kind="human_caption", duration=844_000, cues=[(0, "a", "甲")], untranslated=120, job_status="cancelled", age=2)
    stopped, failed = _lib(client)["items"]
    assert (failed["coverage"]["label"], failed["coverage"]["untranslated_cues"]) == ("untranslated", 3)
    assert (stopped["coverage"]["label"], stopped["coverage"]["untranslated_cues"]) == ("stopped", 120)


def test_human_running_is_translating_not_failed(client):
    # 人工字幕任务进行中：写“正在翻译 · 已翻译 m / n 句”，不写“N 句翻译没成功”（独立审查中 2）
    login(client)
    me = _uid(client)
    _seed(me, kind="human_caption", status="in_progress", duration=844_000, cues=[(0, "a", "甲"), (5_000, "b", "乙")], untranslated=80, job_status="running")
    cov = _lib(client)["items"][0]["coverage"]
    assert (cov["label"], cov["untranslated_cues"], cov["total_cues"]) == ("translating", 80, 82)


def test_zero_cues_has_no_first_cue(client):
    login(client)
    me = _uid(client)
    _seed(me, duration=125_000, segs=[(0, 8_000, "silent")])
    it = _lib(client)["items"][0]
    assert it["first_cue"] is None and it["coverage"]["percent"] == 6


def test_in_progress_is_partial(client):
    login(client)
    me = _uid(client)
    _seed(me, status="in_progress", job_status="running", segs=[(0, 60_000, "done")])
    body = _lib(client)
    assert body["counts"]["partial"] == 1 and body["items"][0]["coverage"]["complete"] is False


def test_tabs_counts_and_shared(client, app):
    login(client)
    me = _uid(client)
    other = new_client(app)
    login(other, "other@example.com")
    them = _uid(other)
    _seed(me, status="complete", segs=[(0, 600_000, "done")], age=1)
    _seed(me, shared=True, age=2)
    _, ver = _seed(them, title="Theirs", age=3)
    _seed(me, title="Shared copy", grant_from=them, age=4)
    body = _lib(client)
    assert body["counts"] == {"all": 3, "partial": 2, "shared_by_me": 1, "shared_with_me": 1}
    assert [i["title"] for i in _lib(client, tab="shared_with_me")["items"]] == ["Shared copy"]
    sh = _lib(client, tab="shared_with_me")["items"][0]
    assert sh["origin"] == "shared" and sh["sharing_enabled"] is False
    assert len(_lib(client, tab="shared_by_me")["items"]) == 1
    assert len(_lib(client, tab="partial")["items"]) == 2 and _lib(client, tab="partial")["total"] == 2
    # 别人的条目不出现在列表、数量与搜索里
    assert all(i["title"] != "Theirs" for i in body["items"])
    assert _lib(client, q="Theirs")["items"] == []
    assert _lib(other)["counts"]["all"] == 1


def test_filters(client):
    login(client)
    me = _uid(client)
    _seed(me, platform="x", target="ja", status="complete", segs=[(0, 600_000, "done")], age=1)
    _seed(me, platform="youtube", target="zh-Hans", age=2)
    assert [i["video"]["platform"] for i in _lib(client, platform="x")["items"]] == ["x"]
    assert [i["target_language"] for i in _lib(client, target_language="ja")["items"]] == ["ja"]
    assert len(_lib(client, completeness="complete")["items"]) == 1
    assert len(_lib(client, completeness="partial")["items"]) == 1
    assert _lib(client)["target_languages"] == ["ja", "zh-Hans"]


def test_search_title_and_text_with_hit(client):
    login(client)
    me = _uid(client)
    _seed(me, title="Inside the mind", kind="human_caption", status="complete", cues=[(0, "Hello there", "你好"), (5000, "The panic monster wakes up", "恐慌怪兽醒了"), (9000, "panic again", "又恐慌")], age=1)
    _seed(me, title="Cache works", age=2)
    hit = _lib(client, q="PANIC")["items"]
    assert len(hit) == 1 and hit[0]["hit"] == {"cue_id": "c1", "start_ms": 5000, "source_text": "The panic monster wakes up", "target_text": "恐慌怪兽醒了"}
    assert _lib(client, q="恐慌")["items"][0]["hit"]["cue_id"] == "c1"
    t = _lib(client, q="cache")["items"]
    assert len(t) == 1 and t[0]["title"] == "Cache works" and t[0]["hit"] is None
    assert _lib(client)["items"][0]["hit"] is None  # 不搜索时不返回命中句


def test_search_untranslated_source_text(client):
    login(client)
    me = _uid(client)
    _seed(me, kind="human_caption", cues=[(0, "a", "甲")], untranslated=2)
    it = _lib(client, q="untranslated 1")["items"][0]
    # F10.8 起命中句显示整句（两行没成功的合成一句），定位用这一句第一行的编号
    assert it["hit"]["source_text"] == "untranslated 0 untranslated 1" and it["hit"]["target_text"] == "" and it["hit"]["cue_id"] == "u0"


def test_search_special_characters_are_literal(client):
    login(client)
    me = _uid(client)
    _seed(me, title="100% real_talk", age=1)
    _seed(me, title="1000 realXtalk", age=2)
    assert [i["title"] for i in _lib(client, q="100%")["items"]] == ["100% real_talk"]
    assert [i["title"] for i in _lib(client, q="real_talk")["items"]] == ["100% real_talk"]
    assert _lib(client, q="'; drop table users; --")["items"] == []
    assert _lib(client, q="  ")["counts"]["all"] == 2  # 只有空格当作不搜索


def test_cursor_paging_stable(client):
    login(client)
    me = _uid(client)
    for k in range(8):
        _seed(me, title=f"T{k}", age=k)
    p1 = _lib(client, limit=6)
    assert [i["title"] for i in p1["items"]] == [f"T{k}" for k in range(7, 1, -1)] and p1["next_cursor"] and p1["total"] == 8
    _seed(me, title="New", age=100)  # 翻页期间新增：不重复、不漏
    p2 = _lib(client, limit=6, cursor=p1["next_cursor"])
    assert [i["title"] for i in p2["items"]] == ["T1", "T0"] and p2["next_cursor"] is None


def test_invalid_params(client, app):
    login(client)
    for params in ({"tab": "nope"}, {"platform": "vimeo"}, {"completeness": "half"}, {"limit": 0}, {"limit": 51}, {"q": "x" * 101}):
        r = client.get("/api/v1/library", params=params)
        assert r.status_code == 422 and r.json()["code"] == "request.invalid", (params, r.text)
    r = client.get("/api/v1/library", params={"cursor": "lib_doesnotexist"})
    assert r.status_code == 422 and r.json()["code"] == "request.invalid"
    other = new_client(app)
    login(other, "other@example.com")
    item, _ = _seed(_uid(other))
    r = client.get("/api/v1/library", params={"cursor": item})  # 别人的条目当游标：同样无效
    assert r.status_code == 422


def test_thousand_items_search_time(client, record_property):
    login(client)
    me = _uid(client)
    with session_scope() as db:
        rows = []
        for k in range(1000):
            vid, ver, tr, job = new_id("vid"), new_id("sub"), new_id("trk"), new_id("job")
            db.add(Video(id=vid, platform="youtube", platform_video_id=vid[-11:], canonical_url="https://www.youtube.com/", duration_ms=600_000))
            rows.append((vid, ver, tr, job, k))
        db.flush()
        for vid, ver, tr, job, k in rows:
            db.add(SourceTrack(id=tr, owner_id=me, video_id=vid, source_type="human_caption", language="en"))
        db.flush()
        for vid, ver, tr, job, k in rows:
            db.add(SubtitleVersion(id=ver, owner_id=me, video_id=vid, source_track_id=tr, source_language="en", target_language="zh-Hans", domain_id="general", domain_hash="h", status="complete"))
        db.flush()
        for vid, ver, tr, job, k in rows:
            db.add(LibraryItem(id=new_id("lib"), owner_id=me, video_id=vid, subtitle_version_id=ver, title=f"Video {k}", author="A", created_at=T0 + timedelta(seconds=k)))
        db.flush()
        for vid, ver, tr, job, k in rows:
            db.add(Job(id=job, owner_id=me, video_id=vid, version_id=ver, mode="generate", source_policy="human", status="completed", config_snapshot={}, idempotency_key=job, request_hash="x"))
            for c in range(100):  # 每份 100 句，共 10 万句
                db.add(SourceCue(track_id=tr, cue_id=f"c{c}", start_ms=c * 5000, end_ms=c * 5000 + 4000, text=f"line {c} of video {k}"))
                db.add(TranslatedCue(version_id=ver, cue_id=f"c{c}", revision=1, start_ms=c * 5000, end_ms=c * 5000 + 4000, source_text=f"line {c} of video {k}", target_text=f"第 {c} 句", finalized=True))
    # 一次写入 10 万句后立刻查询时，数据库的统计信息还停在“空表”，偶尔会选出极慢的查询方式（2026-10-14 一次 83 秒，ISS-025）。
    # 正常使用时数据库会自动更新统计信息；这里先更新一次，测的是平时的耗时
    with session_scope() as db:
        db.execute(text("ANALYZE"))
    t = time.perf_counter()
    body = _lib(client)
    first = time.perf_counter() - t
    t = time.perf_counter()
    hit = _lib(client, q="line 99 of video 3")
    search = time.perf_counter() - t
    print(f"1000 份字幕：第一页 {first:.3f} 秒，搜索 {search:.3f} 秒")
    record_property("first_page_s", round(first, 3))  # 写进 backend.xml，报告可查（独立审查低 6）
    record_property("search_s", round(search, 3))
    assert body["counts"]["all"] == 1000 and len(body["items"]) == 6
    assert any(i["hit"] and i["hit"]["cue_id"] == "c99" for i in hit["items"])
    assert first < 1.0 and search < 1.0, (first, search)


def test_cursor_paging_same_created_at(client):
    """保存时间完全相同的条目跨页不重复、不漏（独立审查中 1）"""
    login(client)
    me = _uid(client)
    same = T0 + timedelta(hours=1)
    titles = {f"S{k}" for k in range(9)}
    for k in range(9):
        _seed(me, title=f"S{k}", created=same)
    seen, cursor = [], None
    while True:
        page = _lib(client, limit=4, **({"cursor": cursor} if cursor else {}))
        seen += [i["title"] for i in page["items"]]
        cursor = page["next_cursor"]
        if not cursor:
            break
    assert sorted(seen) == sorted(titles) and len(seen) == 9


def test_first_cue_falls_back_to_source_when_nothing_translated(client):
    """一句译文都没有：第一句显示原文（与原型一致，独立审查低 7）"""
    login(client)
    me = _uid(client)
    _seed(me, kind="human_caption", cues=[], untranslated=2)
    it = _lib(client)["items"][0]
    assert it["first_cue"] == {"start_ms": 500_000, "source_text": "untranslated 0", "target_text": ""}


def test_unfinalized_translation_is_not_searchable(client):
    """没定稿的译文不参与搜索（独立审查低 8）"""
    login(client)
    me = _uid(client)
    _, ver = _seed(me, kind="human_caption", cues=[(0, "hello", "定稿译文")])
    with session_scope() as db:
        db.add(TranslatedCue(version_id=ver, cue_id="d1", revision=1, start_ms=9000, end_ms=11000, source_text="draft", target_text="草稿译文", finalized=False))
    assert _lib(client, q="草稿")["items"] == []
    assert _lib(client, q="定稿")["items"][0]["hit"]["cue_id"] == "c0"


def test_search_emoji_and_japanese(client):
    login(client)
    me = _uid(client)
    _seed(me, kind="human_caption", cues=[(0, "I love it 🎉 so much", "とても好き 🎉")], title="絵文字テスト")
    assert _lib(client, q="🎉")["items"][0]["hit"]["cue_id"] == "c0"
    assert _lib(client, q="とても")["items"][0]["hit"]["target_text"] == "とても好き 🎉"
    assert len(_lib(client, q="絵文字")["items"]) == 1


def test_auto_source_language_shows_detected(client):
    # 开始时选了“自动识别”：显示语音识别认出的语言，认不出为空（界面写 auto）；用户 2026-10-14 验收时要求
    login(client)
    me = _uid(client)
    metas = [("english", 1), ("en", 2), ("Chinese", 3), (None, 4), ("klingon", 5)]
    vers = {}
    for name, age in metas:
        _, ver = _seed(me, title=f"auto {age}", age=age)
        vers[ver] = name
        with session_scope() as db:
            v = db.get(SubtitleVersion, ver)
            v.source_language = "und"
            v.generation_metadata = {"asr_language": name} if name else {}
    _seed(me, title="fixed", age=6)
    got = {it["title"]: it["detected_source_language"] for it in _lib(client, limit=10)["items"]}
    assert got == {"auto 1": "en", "auto 2": "en", "auto 3": "zh", "auto 4": None, "auto 5": None, "fixed": None}
