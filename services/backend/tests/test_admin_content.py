"""F18.3 内容管理（PLAN-010-v1-F18.3）：按视频列出、搜索筛选、公共字幕 4 个数、视频详情、查看（操作记录、不记使用统计）、真正删除（单份、批量、已不存在、同时删除）、权限、迁移。"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone

import pytest
from sqlalchemy import func, select, text, update

from tests.admin_helpers import admin_client, make_admin, role_id, super_admin
from tests.concurrency import run_queued
from tests.conftest import login, new_client
from tests.test_f10_5 import _share_to
from tests.test_library import _seed, _uid
from vco.app import admin_content, deletion, videos
from vco.app.deletion import PLATFORM_USER_ID, ensure_platform
from vco.config import get_settings
from vco.db import session_scope
from vco.ids import new_id
from vco.models import (
    AdminAuditLog,
    AsrSegment,
    DailyLoad,
    GlossaryTerm,
    Job,
    LibraryItem,
    SentenceEdit,
    ShareGrant,
    SourceCue,
    SourceTrack,
    SubtitleVersion,
    TranslatedCue,
    Video,
)

C = "/api/v1/admin/content"
CUES = [(0, "hello world", "你好世界"), (3000, "second line", "第二行")]


@pytest.fixture
def adm(app):
    with admin_client(app) as c:
        super_admin(c)
        yield c


def _owner(app, email: str):
    c = new_client(app)
    login(c, email)
    return c, _uid(c)


def _title(ver: str, title: str, cover: str | None = None) -> str:
    with session_scope() as db:
        v = db.get(SubtitleVersion, ver)
        db.execute(update(Video).where(Video.id == v.video_id).values(title=title, cover_url=cover))
        return v.video_id


def _to_public(ver: str, at: datetime | None = None) -> None:
    with session_scope() as db:
        ensure_platform(db)
        db.execute(update(SubtitleVersion).where(SubtitleVersion.id == ver).values(owner_id=PLATFORM_USER_ID, sharing_enabled=True, public_at=at or datetime.now(timezone.utc)))


def _count(model, *where) -> int:
    with session_scope() as db:
        return db.scalar(select(func.count()).select_from(model).where(*where)) or 0


def _vids(r) -> list[str]:
    assert r.status_code == 200, r.text
    return [x["video"]["id"] for x in r.json()["items"]]


# ---------------- 权限 ----------------


def test_without_content_menu_every_content_api_is_denied_and_logged(app, adm):
    _, uid = _owner(app, "p@example.com")
    _, ver = _seed(uid, cues=CUES)
    other = make_admin(adm, "ops-only", [role_id(adm, "运营", ["users"])], app=app)
    calls = [("get", f"{C}/videos", None), ("get", f"{C}/public-stats", None), ("get", f"{C}/videos/vid_x", None), ("get", f"{C}/versions/{ver}", None), ("get", f"{C}/versions/{ver}/lines", None), ("post", f"{C}/delete", {"ids": [ver]})]
    for method, path, body in calls:
        r = other.post(path, json=body) if method == "post" else other.get(path)
        assert r.status_code == 403 and r.json()["details"]["menu"] == "content", path
    assert _count(AdminAuditLog, AdminAuditLog.account == "ops-only", AdminAuditLog.result == "denied") == len(calls)
    assert _count(SubtitleVersion, SubtitleVersion.id == ver) == 1


def test_content_menu_alone_is_enough(app, adm):
    _, uid = _owner(app, "p@example.com")
    _seed(uid, cues=CUES)
    o = make_admin(adm, "reviewer", [role_id(adm, "内容", ["content"])], app=app)
    assert o.get(f"{C}/videos").json()["total"] == 1


def test_user_site_cookie_cannot_call_admin_content_api(app):
    web, uid = _owner(app, "p@example.com")
    _, ver = _seed(uid, cues=CUES)
    r = web.post(f"{C}/delete", json={"ids": [ver]}, headers={"origin": "http://127.0.0.1:8710"})
    assert r.status_code in (401, 403)
    assert _count(SubtitleVersion, SubtitleVersion.id == ver) == 1


# ---------------- 列表、搜索、筛选 ----------------


def test_grouped_by_video_kinds_completeness_and_order(app, adm):
    _, a = _owner(app, "a@example.com")
    _, b = _owner(app, "b@example.com")
    _, v1 = _seed(a, cues=CUES, status="complete", age=1)
    v1b_vid = _title(v1, "Video One")
    _, v1b = _seed(b, cues=CUES, status="partial", video=v1b_vid, shared=True)  # 同一视频第二份（别人的、已共享）
    _, v2 = _seed(b, cues=CUES, status="partial")
    _title(v2, "Video Two")
    _, v3 = _seed(a, cues=CUES, status="partial")
    _to_public(v3)
    with session_scope() as db:  # 更新时间：v2 最新，其次 v1 视频，再 v3
        now = datetime.now(timezone.utc)
        db.execute(update(TranslatedCue).where(TranslatedCue.version_id == v2).values(updated_at=now + timedelta(hours=2)))
        db.execute(update(TranslatedCue).where(TranslatedCue.version_id == v1b).values(updated_at=now + timedelta(hours=1)))
        db.execute(update(TranslatedCue).where(TranslatedCue.version_id == v3).values(updated_at=now - timedelta(days=1)))
        vid2, vid3 = db.get(SubtitleVersion, v2).video_id, db.get(SubtitleVersion, v3).video_id
    r = adm.get(f"{C}/videos").json()
    assert [x["video"]["id"] for x in r["items"]] == [vid2, v1b_vid, vid3] and r["total"] == 3
    one = r["items"][1]
    assert one["versions"] == 2 and one["version_ids"] == sorted([v1, v1b]) and one["complete"] is True and one["video"]["title"] == "Video One"
    assert r["items"][0]["complete"] is False
    assert _vids(adm.get(f"{C}/videos", params={"kind": "private"})) == [vid2, v1b_vid]  # v2 与 v1 是私人
    shared = adm.get(f"{C}/videos", params={"kind": "shared"}).json()["items"]
    assert [x["video"]["id"] for x in shared] == [v1b_vid] and shared[0]["versions"] == 1  # 份数按筛选后算、完整情况也是
    assert shared[0]["complete"] is False
    assert _vids(adm.get(f"{C}/videos", params={"kind": "public"})) == [vid3]
    assert _vids(adm.get(f"{C}/videos", params={"done": "complete"})) == [v1b_vid]
    assert _vids(adm.get(f"{C}/videos", params={"done": "partial"})) == [vid2, vid3]
    o = adm.get(f"{C}/videos", params={"owner": b}).json()
    assert [x["video"]["id"] for x in o["items"]] == [vid2, v1b_vid] and o["owner_email"] == "b@example.com"


def test_search_title_id_url_and_text(app, adm):
    _, a = _owner(app, "a@example.com")
    _, v1 = _seed(a, cues=[(0, "quantum physics", "量子物理")])
    vid1 = _title(v1, "Cooking Show")
    _, v2 = _seed(a, cues=[(0, "100% sure_thing", "百分百")])
    vid2 = _title(v2, "Other")
    with session_scope() as db:  # 改过的整句也能搜
        db.add(SentenceEdit(version_id=v2, sentence_id="c0", cue_ids=["c0"], text="我改过的句子", machine={"c0": "百分百"}))
        yt = db.get(Video, vid2).platform_video_id
    s = lambda q: _vids(adm.get(f"{C}/videos", params={"q": q}))  # noqa: E731
    assert s("cooking") == [vid1]
    assert s(vid2[-6:]) == [vid2]
    assert s(yt) == [vid2]
    assert s("量子") == [vid1] and s("QUANTUM") == [vid1]
    assert s("我改过") == [vid2]
    assert s("100%") == [vid2] and s("e_t") == [vid2] and s("%") == [vid2]  # % _ 按普通字符（“_”本身会命中所有 vid_ 编号，不单独测）
    assert s("nothing-matches") == []
    assert adm.get(f"{C}/videos", params={"q": "x" * 101}).status_code == 422


def test_paging_and_bad_params(app, adm):
    _, a = _owner(app, "a@example.com")
    for i in range(5):
        _seed(a, cues=CUES, age=i)
    p1 = adm.get(f"{C}/videos", params={"page_size": 2}).json()
    p3 = adm.get(f"{C}/videos", params={"page_size": 2, "page": 3}).json()
    assert p1["total"] == 5 and len(p1["items"]) == 2 and len(p3["items"]) == 1
    assert adm.get(f"{C}/videos", params={"kind": "nope"}).status_code == 422
    assert adm.get(f"{C}/videos", params={"page": 0}).status_code == 422
    assert adm.get(f"{C}/videos", params={"tab": "x"}).status_code == 422


def test_video_without_title_or_cover(app, adm):
    _, a = _owner(app, "a@example.com")
    _seed(a, cues=CUES)
    v = adm.get(f"{C}/videos").json()["items"][0]["video"]
    assert v["title"] == "" and v["cover_url"] is None and v["duration_ms"] == 600_000


# ---------------- 平台公共字幕页签 ----------------


def test_public_tab_order_and_stats(app, adm, monkeypatch):
    _, a = _owner(app, "a@example.com")
    _, b = _owner(app, "b@example.com")
    now = datetime(2026, 10, 22, 4, 0, tzinfo=timezone.utc)  # 北京时间 10-22（周四）12:00
    monkeypatch.setattr(admin_content, "utcnow", lambda: now)
    _, p_old = _seed(a, cues=CUES)
    _to_public(p_old, datetime(2026, 9, 30, 12, 0, tzinfo=timezone.utc))  # 上个月
    _, p_month = _seed(a, cues=CUES)
    _to_public(p_month, datetime(2026, 10, 1, 0, 0, tzinfo=timezone.utc))  # 北京时间 10-01 08:00：本月、不是本周
    _, p_week = _seed(a, cues=CUES)
    _to_public(p_week, datetime(2026, 10, 18, 16, 30, tzinfo=timezone.utc))  # 北京时间 10-19（周一）00:30：本周
    wk_vid = _title(p_week, "Week")
    _, p_week2 = _seed(b, cues=CUES, video=wk_vid)
    _to_public(p_week2, datetime(2026, 10, 18, 15, 30, tzinfo=timezone.utc))  # 北京时间 10-18（周日）23:30：上周
    _, p_none = _seed(a, cues=CUES)
    _to_public(p_none)
    with session_scope() as db:
        db.execute(update(SubtitleVersion).where(SubtitleVersion.id == p_none).values(public_at=None))  # 补不到转入时间（Q2）
        none_vid = db.get(SubtitleVersion, p_none).video_id
        for i, (ver, kind) in enumerate([(p_week, "public"), (p_week, "public"), (p_month, "shared"), (p_month, "own"), (p_old, "public")]):
            db.add(DailyLoad(user_id=None, day=date(2026, 10, 1 + i), version_id=ver, kind=kind))
        db.add(DailyLoad(user_id=None, day=date(2026, 10, 9), version_id="sub_gone", kind="public"))  # 已删的不算
    _, private = _seed(a, cues=CUES)
    st = adm.get(f"{C}/public-stats").json()
    assert (st["total"], st["videos"], st["week"], st["month"], st["loads"]) == (5, 4, 1, 3, 4)
    assert st["loads_since"] == "2026-10-01" and st["stats_timezone"] == get_settings().stats_timezone
    items = adm.get(f"{C}/videos", params={"tab": "public"}).json()["items"]
    assert [x["video"]["id"] for x in items][0] == wk_vid and items[0]["versions"] == 2
    assert items[-1]["video"]["id"] == none_vid and items[-1]["public_at"] is None  # 没有转入时间的排最后
    assert private not in [x["video"]["id"] for x in items]


def test_week_start_is_monday_in_statistics_timezone():
    s = get_settings()
    assert admin_content.week_start(s, datetime(2026, 10, 18, 16, 30, tzinfo=timezone.utc)).isoformat() == "2026-10-19T00:00:00+08:00"
    assert admin_content.week_start(s, datetime(2026, 10, 18, 15, 30, tzinfo=timezone.utc)).isoformat() == "2026-10-12T00:00:00+08:00"


# ---------------- 视频详情与查看 ----------------


def test_video_detail_lists_every_version(app, adm):
    _, a = _owner(app, "a@example.com")
    _, b = _owner(app, "b@example.com")
    _, v1 = _seed(a, cues=CUES, status="complete")
    vid = _title(v1, "Same")
    _, v2 = _seed(a, cues=CUES, video=vid)  # 条件相同、资料库里不显示的一份也列出
    _, v3 = _seed(b, cues=CUES, video=vid, target="ja")
    _to_public(v3)
    with session_scope() as db:
        db.add(DailyLoad(user_id=None, day=date(2026, 10, 22), version_id=v3, kind="public"))
        db.add(DailyLoad(user_id=None, day=date(2026, 10, 22), version_id=v1, kind="own"))
    d = adm.get(f"{C}/videos/{vid}").json()
    rows = {x["id"]: x for x in d["versions"]}
    assert set(rows) == {v1, v2, v3} and d["video"]["title"] == "Same"
    assert rows[v1]["owner_email"] == "a@example.com" and rows[v1]["kind"] == "private" and rows[v1]["percent"] == 100 and rows[v1]["loads"] == 0
    assert rows[v3]["owner_email"] is None and rows[v3]["owner_id"] is None and rows[v3]["kind"] == "public" and rows[v3]["loads"] == 1 and rows[v3]["target_language"] == "ja"
    p1 = adm.get(f"{C}/videos/{vid}", params={"page_size": 2}).json()
    p2 = adm.get(f"{C}/videos/{vid}", params={"page_size": 2, "page": 2}).json()
    assert p1["total"] == 3 and len(p1["versions"]) == 2 and len(p2["versions"]) == 1
    assert {x["id"] for x in p1["versions"] + p2["versions"]} == {v1, v2, v3}
    assert adm.get(f"{C}/videos/vid_nope").status_code == 404
    assert adm.get(f"{C}/videos/{'x' * 41}").status_code == 404


def test_view_logs_once_and_does_not_count_as_load(app, adm, monkeypatch):
    _, a = _owner(app, "a@example.com")
    _, ver = _seed(a, cues=CUES + [(9000, "no translation yet", None)], untranslated=0)
    _title(ver, "Viewed")
    r = adm.get(f"{C}/versions/{ver}")
    assert r.status_code == 200 and r.json()["lines"] == 3 and r.json()["version"]["owner_email"] == "a@example.com"
    monkeypatch.setattr(get_settings(), "admin_content_cues_page", 2)
    l1 = adm.get(f"{C}/versions/{ver}/lines").json()
    l2 = adm.get(f"{C}/versions/{ver}/lines", params={"offset": 2}).json()
    assert [x["source_text"] for x in l1["lines"]] == ["hello world", "second line"] and l1["total"] == 3
    assert l1["lines"][0]["target_text"] == "你好世界"
    assert l2["lines"] == [{"start_ms": 9000, "end_ms": 11000, "source_text": "no translation yet", "target_text": ""}]
    assert _count(DailyLoad) == 0
    with session_scope() as db:
        logs = db.scalars(select(AdminAuditLog).where(AdminAuditLog.action == "content_view")).all()
        assert len(logs) == 1 and logs[0].target_id == ver and "Viewed" in logs[0].target_label and "a@example.com" in logs[0].target_label
    assert adm.get(f"{C}/versions/sub_nope").status_code == 404


def test_lines_of_old_version_without_source_track(app, adm):
    _, a = _owner(app, "a@example.com")
    _, ver = _seed(a, cues=CUES)
    with session_scope() as db:
        db.execute(update(SubtitleVersion).where(SubtitleVersion.id == ver).values(source_track_id=None))
        db.add(TranslatedCue(version_id=ver, cue_id="d1", revision=1, start_ms=5000, end_ms=6000, source_text="draft", target_text="不该显示", finalized=False))
    lines = adm.get(f"{C}/versions/{ver}/lines").json()["lines"]
    assert [x["source_text"] for x in lines] == ["hello world", "second line", "draft"] and lines[2]["target_text"] == ""


# ---------------- 删除 ----------------


def test_delete_is_real_and_removes_everything(app, adm):
    owner_web, a = _owner(app, "a@example.com")
    rec_web, b = _owner(app, "b@example.com")
    item, ver = _seed(a, cues=CUES, segs=[(0, 5000, "done")], job_status="running")
    rec_item = _share_to(ver, a, b)
    _title(ver, "To delete")
    with session_scope() as db:
        job_id = db.scalars(select(Job.id).where(Job.version_id == ver)).one()
        track = db.get(SubtitleVersion, ver).source_track_id
        db.add(GlossaryTerm(version_id=ver, source="Foo", source_key="foo", target="福"))
        db.add(SentenceEdit(version_id=ver, sentence_id="c0", cue_ids=["c0"], text="改过", machine={"c0": "你好世界"}))
    publics = _count(SubtitleVersion, SubtitleVersion.owner_id == PLATFORM_USER_ID)
    r = adm.post(f"{C}/delete", json={"ids": [ver]})
    assert r.status_code == 200 and r.json() == {"deleted": 1, "missing": 0}
    assert _count(SubtitleVersion, SubtitleVersion.id == ver) == 0
    assert _count(SubtitleVersion, SubtitleVersion.owner_id == PLATFORM_USER_ID) == publics  # 不转平台公共（D10）
    for model, cond in [(TranslatedCue, TranslatedCue.version_id == ver), (SentenceEdit, SentenceEdit.version_id == ver), (GlossaryTerm, GlossaryTerm.version_id == ver), (ShareGrant, ShareGrant.version_id == ver), (AsrSegment, AsrSegment.version_id == ver), (Job, Job.id == job_id), (SourceTrack, SourceTrack.id == track), (SourceCue, SourceCue.track_id == track)]:
        assert _count(model, cond) == 0, model
    assert _count(LibraryItem, LibraryItem.id.in_([item, rec_item])) == 0
    for c in (owner_web, rec_web):
        assert c.get(f"/api/v1/subtitle-versions/{ver}/cues").status_code == 404
    with session_scope() as db:
        log = db.scalars(select(AdminAuditLog).where(AdminAuditLog.action == "content_delete")).one()
        assert (log.target_type, log.target_id, log.result) == ("subtitle", ver, "ok") and "To delete" in log.target_label and "a@example.com" in log.target_label


def test_delete_keeps_source_used_by_another_version(app, adm):
    _, a = _owner(app, "a@example.com")
    _, v1 = _seed(a, cues=CUES)
    with session_scope() as db:
        old = db.get(SubtitleVersion, v1)
        v2 = new_id("sub")
        db.add(SubtitleVersion(id=v2, owner_id=a, video_id=old.video_id, source_track_id=old.source_track_id, source_language="en", target_language="ja", domain_id="general", domain_hash="h"))
        track = old.source_track_id
    assert adm.post(f"{C}/delete", json={"ids": [v1]}).status_code == 200
    assert _count(SourceTrack, SourceTrack.id == track) == 1 and _count(SourceCue, SourceCue.track_id == track) == 2


def test_delete_running_generation_stops_it(app, adm):
    _, a = _owner(app, "a@example.com")
    _, ver = _seed(a, cues=CUES, job_status="running")
    with session_scope() as db:
        job_id = db.scalars(select(Job.id).where(Job.version_id == ver)).one()
    seen = []
    orig = deletion.transition

    def spy(db, job, to, *a, **k):
        seen.append((job.id, to))
        return orig(db, job, to, *a, **k)

    import vco.app.deletion as d

    d.transition = spy
    try:
        assert adm.post(f"{C}/delete", json={"ids": [ver]}).status_code == 200
    finally:
        d.transition = orig
    assert seen == [(job_id, "cancelled")] and _count(Job, Job.id == job_id) == 0


def test_bulk_delete_with_some_already_gone(app, adm):
    _, a = _owner(app, "a@example.com")
    ids = []
    for _ in range(3):
        _, v = _seed(a, cues=CUES)
        _to_public(v)
        ids.append(v)
    r = adm.post(f"{C}/delete", json={"ids": ids + ["sub_gone"]})
    assert r.status_code == 200 and r.json() == {"deleted": 3, "missing": 1}
    assert _count(AdminAuditLog, AdminAuditLog.action == "content_delete") == 3
    assert adm.post(f"{C}/delete", json={"ids": ids}).json()["code"] == "not_found"


def test_delete_bad_requests(app, adm, monkeypatch):
    _, a = _owner(app, "a@example.com")
    _, ver = _seed(a, cues=CUES)
    assert adm.post(f"{C}/delete", json={"ids": []}).status_code == 422
    assert adm.post(f"{C}/delete", json={"ids": ["x" * 41]}).json()["code"] == "request.invalid"
    monkeypatch.setattr(get_settings(), "admin_content_delete_max", 2)
    assert adm.post(f"{C}/delete", json={"ids": [ver, "sub_a", "sub_b"]}).json()["code"] == "request.invalid"
    assert _count(SubtitleVersion, SubtitleVersion.id == ver) == 1


def test_delete_failure_rolls_back_everything(app, adm, monkeypatch):
    _, a = _owner(app, "a@example.com")
    _, v1 = _seed(a, cues=CUES)
    _, v2 = _seed(a, cues=CUES)
    first, second = sorted([v1, v2])
    orig = admin_content.audit

    def boom(db, admin, action, *args, **kw):
        if action == "content_delete" and args[1] == second:
            raise RuntimeError("disk full")
        return orig(db, admin, action, *args, **kw)

    monkeypatch.setattr(admin_content, "audit", boom)
    with pytest.raises(RuntimeError):
        adm.post(f"{C}/delete", json={"ids": [v1, v2]})
    assert _count(SubtitleVersion, SubtitleVersion.id.in_([v1, v2])) == 2


def test_two_admins_delete_same_at_once(app, adm):
    """两个管理员同时删同一份：只删一次，后到的“找不到”。
    用所有者已删除、转为平台公共的那份（后台常删的对象）：没有任务、没有资料库条目，只靠删除时锁住这一份挡住；
    先锁住这一行、确认两个请求都在排队再放开，两边真的同时（B3，R-P2-29，审查中 1）。"""
    web, a = _owner(app, "a@example.com")
    item, ver = _seed(a, cues=CUES, job_status="running")
    assert web.delete(f"/api/v1/library/{item}").status_code == 200
    assert _count(SubtitleVersion, SubtitleVersion.id == ver, SubtitleVersion.owner_id == PLATFORM_USER_ID) == 1
    assert _count(Job, Job.version_id == ver) == 0 and _count(LibraryItem, LibraryItem.subtitle_version_id == ver) == 0
    other = make_admin(adm, "rev2", [role_id(adm, "内容2", ["content"])], app=app)
    calls = [lambda c=c: c.post(f"{C}/delete", json={"ids": [ver]}) for c in (adm, other)]
    rs = run_queued(select(SubtitleVersion).where(SubtitleVersion.id == ver), "subtitle_versions", calls)
    assert sorted(r.status_code for r in rs) == [200, 404]
    assert _count(AdminAuditLog, AdminAuditLog.action == "content_delete") == 1


def test_admin_and_owner_delete_at_once(app, adm):
    """所有者在网站删除（会转为平台公共）与管理员真正删除同时发生：不报 500，最后一份都不留。"""
    web, a = _owner(app, "a@example.com")
    item, ver = _seed(a, cues=CUES, job_status="running")
    with ThreadPoolExecutor(2) as ex:
        fu = ex.submit(web.delete, f"/api/v1/library/{item}")
        fa = ex.submit(adm.post, f"{C}/delete", json={"ids": [ver]})
        ru, ra = fu.result(), fa.result()
    # 先到的是用户：字幕转为平台公共，管理员随后把它删掉；先到的是管理员：用户那边“找不到”。两种都不会留下这份字幕
    assert ra.status_code == 200 and ru.status_code in (200, 404), (ru.text, ra.text)
    assert _count(SubtitleVersion, SubtitleVersion.id == ver) == 0


def test_admin_delete_while_sharing_regroup_holds_version(app, adm):
    """共享整理（sharing._move → _move_grants）的加锁顺序是：字幕 → 拿到共享的人的条目 → 授权。
    它先锁住字幕时管理员来删：管理员等字幕，不能先占着拿到共享的人的条目（否则两边互等，审查中-1）。"""
    import time

    _, a = _owner(app, "a@example.com")
    _, b = _owner(app, "b@example.com")
    _, ver = _seed(a, cues=CUES, status="complete", job_status="completed")
    rec_item = _share_to(ver, a, b)
    with ThreadPoolExecutor(1) as ex, session_scope() as x:
        x.execute(select(SubtitleVersion.id).where(SubtitleVersion.id == ver).with_for_update())  # 整理方先锁字幕
        fut = ex.submit(adm.post, f"{C}/delete", json={"ids": [ver]})
        time.sleep(1.0)  # 管理员已在等字幕锁
        x.execute(text("set local lock_timeout = '3s'"))
        got = x.scalars(select(LibraryItem.id).where(LibraryItem.id == rec_item).with_for_update()).all()  # 再锁拿到共享的人的条目：不能被管理员占着
        assert got == [rec_item]
        x.scalars(select(ShareGrant.id).where(ShareGrant.version_id == ver).with_for_update()).all()
    r = fut.result()
    assert r.status_code == 200, r.text
    assert _count(SubtitleVersion, SubtitleVersion.id == ver) == 0 and _count(LibraryItem, LibraryItem.id == rec_item) == 0


# ---------------- 记下标题截图、转入时间 ----------------


def test_remember_meta_keeps_latest_non_empty_https_only(app):
    _, a = _owner(app, "a@example.com")
    _, ver = _seed(a, cues=CUES)
    with session_scope() as db:
        vid = db.get(SubtitleVersion, ver).video_id
        videos.remember_meta(db, vid, " First ", "https://i.ytimg.com/vi/x/hq.jpg")
        videos.remember_meta(db, vid, "", None)
        videos.remember_meta(db, vid, "Second", "javascript:alert(1)")
        videos.remember_meta(db, "vid_missing", "x", None)
    with session_scope() as db:
        v = db.get(Video, vid)
        assert (v.title, v.cover_url) == ("Second", "https://i.ytimg.com/vi/x/hq.jpg")


def test_release_to_public_records_time(client):
    login(client)
    item, ver = _seed(_uid(client), cues=CUES, status="complete", job_status="completed")
    assert client.delete(f"/api/v1/library/{item}").status_code == 200
    with session_scope() as db:
        v = db.get(SubtitleVersion, ver)
        assert v.owner_id == PLATFORM_USER_ID and v.public_at is not None


def test_reuse_remembers_title_and_cover(app):
    owner, a = _owner(app, "a@example.com")
    other, _b = _owner(app, "b@example.com")
    _, ver = _seed(a, cues=CUES, status="complete", shared=True)
    r = other.post(f"/api/v1/subtitle-versions/{ver}/reuse", json={"video_meta": {"title": "From reuse", "cover_url": "https://pbs.twimg.com/a.jpg"}})
    assert r.status_code == 200, r.text
    with session_scope() as db:
        v = db.get(Video, db.get(SubtitleVersion, ver).video_id)
        assert (v.title, v.cover_url) == ("From reuse", "https://pbs.twimg.com/a.jpg")


def test_migration_down_and_up_with_backfill():
    """迁移 e7a9c1d3f5b6 可降可升；升级时从资料库条目补标题截图、从安全记录补转入时间（在临时数据库上，不动测试库）。"""
    import os
    import subprocess
    import sys

    from tests.conftest import ROOT

    db = "vco_test_mig_f183"
    url = f"postgresql+psycopg://vco:vco-dev-only@127.0.0.1:5432/{db}"
    subprocess.run(["dropdb", "--if-exists", db], check=True)
    subprocess.run(["createdb", "-O", "vco", db], check=True)
    env = {**os.environ, "VCO_DATABASE_URL": url}
    psql = lambda q: subprocess.run(["psql", "-d", db, "-v", "ON_ERROR_STOP=1", "-Atc", q], check=True, capture_output=True, text=True).stdout.strip()  # noqa: E731
    alembic = lambda *a: subprocess.run([sys.executable, "-m", "alembic", *a], cwd=ROOT, env=env, check=True, capture_output=True)  # noqa: E731
    cols = ("select count(*) from information_schema.columns where table_schema = 'public' and ((table_name = 'videos' and column_name in ('title','cover_url'))"
            " or (table_name = 'subtitle_versions' and column_name = 'public_at'))")
    try:
        alembic("upgrade", "d5f7a9c1e3b4")
        psql(
            "insert into users (id, email, preferences) values ('usr_a', 'a@x.com', '{}'), ('usr_platform', null, '{}');"
            "insert into videos (id, platform, platform_video_id, canonical_url) values ('vid_1', 'youtube', 'aaaaaaaaaaa', 'u1'), ('vid_2', 'youtube', 'bbbbbbbbbbb', 'u2');"
            "insert into subtitle_versions (id, owner_id, video_id, source_language, target_language, domain_id, domain_hash) values"
            " ('sub_1', 'usr_a', 'vid_1', 'en', 'zh', 'g', 'h'), ('sub_2', 'usr_platform', 'vid_2', 'en', 'zh', 'g', 'h'), ('sub_3', 'usr_platform', 'vid_2', 'en', 'ja', 'g', 'h');"
            "insert into library_items (id, owner_id, video_id, subtitle_version_id, title, cover_url, created_at) values"
            " ('lib_1', 'usr_a', 'vid_1', 'sub_1', 'Old', 'https://c/old.jpg', now() - interval '1 day'),"
            " ('lib_2', 'usr_a', 'vid_1', 'sub_1', 'New', null, now());"
            "insert into audit_log (user_id, action, object_id, result, created_at) values (null, 'version.to_public', 'sub_2', 'ok', '2026-10-15T00:00:00Z');"
        )
        alembic("upgrade", "head")
        assert psql(cols) == "3"
        assert psql("select title || '|' || cover_url from videos where id = 'vid_1'") == "New|https://c/old.jpg"
        assert psql("select coalesce(title, '-') from videos where id = 'vid_2'") == "-"
        assert psql("select id || ':' || coalesce(public_at::date::text, '-') from subtitle_versions where owner_id = 'usr_platform' order by id") == "sub_2:2026-10-15\nsub_3:-"
        alembic("downgrade", "d5f7a9c1e3b4")
        assert psql(cols) == "0"
        alembic("upgrade", "head")
        assert psql(cols) == "3"
    finally:
        subprocess.run(["dropdb", "--if-exists", db], check=True)
