"""F11.2 用别人共享的字幕（PLAN-005-v4-F11.2 第四节）。

查找：共享推荐的选择规则（完整 → 已处理多 → 最近更新 → 编号）、平台公共字幕一起比、只找显示的那份、和自己的比、
进行中任务优先、条件不同找不到、模拟 / 没译文不推荐、返回里没有所有者信息。
加载：建授权与“来自共享”一项、不建任务不调用模型、重复加载不重复建、撤销 / 不存在 / 自己的 / 模拟的 → 找不到、
撤销与加载真正并发、共享者删除后照常、读字幕放开授权且只放开授权、还没处理的时间段。
"""

from __future__ import annotations

import threading
from datetime import timedelta

from sqlalchemy import func, select, update

from tests.conftest import login, new_client
from tests.test_f10_5 import CUES, _del, _version
from tests.test_f11_1 import _put, _user, _wait_for_lock_waiter
from tests.test_library import T0, _seed, _uid
from vco.app import saved, sharing
from vco.app.deletion import PLATFORM_USER_ID
from vco.db import session_scope
from vco.domain.catalog import domain_fingerprint
from vco.domain.coverage import coverage, missing, share_rank, shared_beats_own
from vco.errors import AppError
from vco.models import AuditLog, Job, LibraryItem, ShareGrant, SubtitleVersion, TranslatedCue, UsageRecord, Video

DH = domain_fingerprint("general", None)


def _seed_shared(owner, *, video=None, shared=True, **kw):
    """一份能被查找到的字幕（领域指纹与查找一致）。返回 (条目编号, 字幕编号, 视频编号)"""
    kw.setdefault("cues", CUES)
    item, ver = _seed(owner, video=video, shared=shared, **kw)
    with session_scope() as db:
        v = db.get(SubtitleVersion, ver)
        v.domain_hash = DH
        if shared:
            v.shared_at = T0
        vid = v.video_id
    return item, ver, vid


def _complete(owner, **kw):
    return _seed_shared(owner, status="complete", job_status="completed", **kw)


def _match(client, vid, target="zh-Hans", source="auto", domain="general"):
    r = client.post("/api/v1/subtitle-matches", json={"video_id": vid, "source_language": source, "target_language": target, "domain": {"id": domain}})
    assert r.status_code == 200, r.text
    return r.json()


def _reuse(client, ver, title="My copy"):
    return client.post(f"/api/v1/subtitle-versions/{ver}/reuse", json={"video_meta": {"title": title, "author": "A", "duration_ms": 600_000}})


def _two(client, app):
    """client = 共享者，other = 拿的人"""
    login(client)
    other = new_client(app)
    login(other, "other@example.com")
    return _uid(client), other, _uid(other)


def _counts():
    with session_scope() as db:
        return db.scalar(select(func.count()).select_from(Job)), db.scalar(select(func.count()).select_from(UsageRecord))


# ---------------- 选择规则（纯规则） ----------------


def _cov(ms, total=600_000, complete=False):
    return coverage(complete=complete, processed=[(0, ms)] if ms else [], total_ms=total)


def test_rank_rule():
    full, more, less = _cov(600_000, complete=True), _cov(400_000), _cov(200_000)
    keys = sorted([share_rank(less, 9, "a"), share_rank(full, 1, "b"), share_rank(more, 5, "c")])
    assert [k[3] for k in keys] == ["b", "c", "a"]  # 完整 → 已处理多
    assert share_rank(more, 9, "z") < share_rank(more, 5, "a")  # 一样多：最近更新的
    assert share_rank(more, 5, "a") < share_rank(more, 5, "b")  # 再一样：按编号，每次一样


def test_beats_own_rule():
    assert not shared_beats_own(_cov(600_000, complete=True), _cov(600_000, complete=True))  # 自己完整：不提
    assert shared_beats_own(_cov(600_000, complete=True), _cov(100_000))
    assert shared_beats_own(_cov(300_000), _cov(100_000))
    assert not shared_beats_own(_cov(100_000), _cov(100_000))  # 不比自己多：不提
    assert not shared_beats_own(_cov(50_000), _cov(100_000))


def test_missing_rule():
    assert missing(_cov(600_000, complete=True)) == []
    assert missing(coverage(complete=False, processed=[(0, 100_000), (200_000, 600_000)], total_ms=600_000)) == [(100_000, 200_000)]
    assert missing(coverage(complete=False, processed=[(0, 100_000), (102_000, 600_000)], total_ms=600_000)) == []  # 短于 5 秒的小缝不算
    # 没人说话算已处理
    assert missing(coverage(complete=False, processed=[(0, 100_000), (100_000, 600_000)], silent=[(100_000, 600_000)], total_ms=600_000)) == []
    assert missing(coverage(complete=False, processed=[(0, 100_000)], total_ms=None)) == [(100_000, None)]  # 总长不知道：之后都算
    assert missing(coverage(complete=False, processed=[], total_ms=None)) == [(0, None)]


# ---------------- 查找 ----------------


def test_found_shared_complete_without_owner_info(client, app):
    owner, other, _ = _two(client, app)
    _, ver, vid = _complete(owner)
    before = _counts()
    m = _match(other, vid)
    assert m["match"] is None and m["active_job"] is None
    s = m["shared"]
    assert s["id"] == ver and s["origin"] == "shared" and s["coverage"]["complete"] is True and s["missing"] == []
    assert s["library_item_id"] is None and s["updated_at"]
    text = str(m)
    assert owner not in text and "lin@example.com" not in text and "owner" not in text  # 没有所有者信息
    assert _counts() == before


def test_found_shared_partial_coverage(client, app):
    owner, other, _ = _two(client, app)
    _, ver, vid = _seed_shared(owner, segs=[(0, 300_000, "done"), (400_000, 500_000, "done")])
    s = _match(other, vid)["shared"]
    assert s["id"] == ver and s["coverage"]["complete"] is False and s["coverage"]["percent"] == 67
    assert s["missing"] == [[300_000, 400_000], [500_000, 600_000]]


def test_not_shared_not_found(client, app):
    owner, other, _ = _two(client, app)
    _, _, vid = _complete(owner, shared=False)
    assert _match(other, vid)["shared"] is None


def test_complete_beats_partial_then_more_then_newer(client, app):
    owner, other, _ = _two(client, app)
    _, part, vid = _seed_shared(owner, segs=[(0, 500_000, "done")])
    third = _user()
    _, full, _ = _complete(third, video=vid)
    assert _match(other, vid)["shared"]["id"] == full
    with session_scope() as db:
        db.get(SubtitleVersion, full).sharing_enabled = False
    assert _match(other, vid)["shared"]["id"] == part
    # 两份部分：已处理多的
    fourth = _user()
    _, more, _ = _seed_shared(fourth, video=vid, segs=[(0, 550_000, "done")])
    assert _match(other, vid)["shared"]["id"] == more
    # 一样多：最近更新的
    fifth = _user()
    _, same, _ = _seed_shared(fifth, video=vid, segs=[(0, 550_000, "done")])
    with session_scope() as db:
        db.execute(update(TranslatedCue).where(TranslatedCue.version_id == more).values(updated_at=T0))
        db.execute(update(TranslatedCue).where(TranslatedCue.version_id == same).values(updated_at=T0 + timedelta(days=1)))
    assert _match(other, vid)["shared"]["id"] == same
    with session_scope() as db:
        db.execute(update(TranslatedCue).where(TranslatedCue.version_id == more).values(updated_at=T0 + timedelta(days=2)))
    assert _match(other, vid)["shared"]["id"] == more


def test_platform_public_competes_and_looks_same(client, app):
    owner, other, _ = _two(client, app)
    item, ver, vid = _complete(owner)
    assert _del(client, item).status_code == 200  # 删除 → 平台公共字幕，仍共享
    assert _version(ver).owner_id == PLATFORM_USER_ID
    s = _match(other, vid)["shared"]
    assert s["id"] == ver and s["origin"] == "shared" and PLATFORM_USER_ID not in str(s)
    # 删除的人自己以后也能像别人一样找到（F10.5-v2）
    assert _match(client, vid)["shared"]["id"] == ver
    third = _user()
    _, part, _ = _seed_shared(third, video=vid, segs=[(0, 500_000, "done")])
    assert _match(other, vid)["shared"]["id"] == ver  # 完整的平台那份胜过部分的


def test_only_shown_copy_of_owner_group(client, app):
    """共享者有藏着的旧一份：只找到显示的那份（F11.1-v2 先整理）"""
    owner, other, _ = _two(client, app)
    _, a, vid = _seed_shared(owner, segs=[(0, 300_000, "done")])
    _, b, _ = _complete(owner, video=vid, shared=False)  # 更好的 B 后来居上
    s = _match(other, vid)["shared"]
    assert s["id"] == b
    assert _version(a).sharing_enabled is False and _version(b).sharing_enabled is True


def test_own_complete_hides_shared(client, app):
    owner, other, me = _two(client, app)
    _, _, vid = _complete(owner)
    _, mine, _ = _complete(me, video=vid, shared=False)
    m = _match(other, vid)
    assert m["match"]["id"] == mine and m["match"]["origin"] == "mine" and m["shared"] is None


def test_own_partial_with_better_shared(client, app):
    owner, other, me = _two(client, app)
    _, ver, vid = _complete(owner)
    _, mine, _ = _seed_shared(me, video=vid, shared=False, segs=[(0, 100_000, "done")])
    m = _match(other, vid)
    assert m["match"]["id"] == mine and m["shared"]["id"] == ver


def test_own_partial_not_beaten(client, app):
    owner, other, me = _two(client, app)
    _, _, vid = _seed_shared(owner, segs=[(0, 200_000, "done")])
    _, mine, _ = _seed_shared(me, video=vid, shared=False, segs=[(0, 300_000, "done")])
    m = _match(other, vid)
    assert m["match"]["id"] == mine and m["shared"] is None


def test_active_job_wins(client, app):
    owner, other, me = _two(client, app)
    _, _, vid = _complete(owner)
    _, mine, _ = _seed_shared(me, video=vid, shared=False, status="in_progress", job_status="running", segs=[(0, 100_000, "done")])
    with session_scope() as db:
        db.execute(update(Job).where(Job.version_id == mine).values(config_snapshot={"source_language": "auto"}))
    m = _match(other, vid)
    assert m["active_job"] is not None and m["shared"] is None


def test_conditions_must_match(client, app):
    owner, other, _ = _two(client, app)
    _, _, vid = _complete(owner)
    assert _match(other, vid, target="ja")["shared"] is None
    assert _match(other, vid, domain="news")["shared"] is None
    assert _match(other, vid, source="ja")["shared"] is None
    assert _match(other, vid, source="en")["shared"] is not None


def test_simulated_and_empty_not_offered(client, app):
    owner, other, _ = _two(client, app)
    _, ver, vid = _complete(owner)
    with session_scope() as db:
        db.get(SubtitleVersion, ver).generation_metadata = {"simulated": True}
    assert _match(other, vid)["shared"] is None
    third = _user()
    _, _, vid2 = _seed_shared(third, cues=[(0, "Hello.", None)], segs=[(0, 300_000, "done")])
    assert _match(other, vid2)["shared"] is None


# ---------------- 加载 ----------------


def test_reuse_creates_grant_and_item(client, app):
    owner, other, rid = _two(client, app)
    _, ver, vid = _complete(owner)
    before = _counts()
    r = _reuse(other, ver)
    assert r.status_code == 200, r.text
    body = r.json()
    item = body["library_item_id"]
    assert body["version"]["id"] == ver and body["version"]["library_item_id"] == item and body["version"]["origin"] == "shared"
    assert _counts() == before  # 不建任务、不调用模型
    with session_scope() as db:
        li = db.get(LibraryItem, item)
        assert li.owner_id == rid and li.title == "My copy" and li.share_grant_id
        g = db.get(ShareGrant, li.share_grant_id)
        assert (g.owner_user_id, g.recipient_user_id, g.version_id) == (owner, rid, ver)
        acts = db.scalars(select(AuditLog).where(AuditLog.user_id == rid, AuditLog.action == "sharing.reuse")).all()
        assert [a.object_id for a in acts] == [item]
    lib = other.get("/api/v1/library", params={"tab": "shared_with_me"}).json()
    assert lib["counts"]["shared_with_me"] == 1
    d = other.get(f"/api/v1/library/{item}").json()
    assert d["origin"] == "shared" and d["share_block"] == "not_owner"
    assert other.get(f"/api/v1/library/{item}/export", params={"format": "srt", "lang": "zh"}).status_code == 200
    # 之后再查：仍推荐这一份，并带上我资料库里那一项
    assert _match(other, vid)["shared"]["library_item_id"] == item


def test_reuse_twice_no_duplicate(client, app):
    owner, other, rid = _two(client, app)
    _, ver, _ = _complete(owner)
    a = _reuse(other, ver).json()["library_item_id"]
    b = _reuse(other, ver).json()["library_item_id"]
    assert a == b
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(ShareGrant).where(ShareGrant.recipient_user_id == rid)) == 1


def test_reuse_after_revoke_not_found(client, app):
    owner, other, rid = _two(client, app)
    item, ver, _ = _complete(owner)
    assert _put(client, item, False).status_code == 200
    r = _reuse(other, ver)
    assert r.status_code == 404 and r.json()["code"] == "not_found"
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(ShareGrant).where(ShareGrant.recipient_user_id == rid)) == 0
        assert db.scalar(select(func.count()).select_from(LibraryItem).where(LibraryItem.owner_id == rid)) == 0


def test_existing_grant_survives_revoke_and_still_found(client, app):
    owner, other, _ = _two(client, app)
    item, ver, vid = _complete(owner)
    mine = _reuse(other, ver).json()["library_item_id"]
    assert _put(client, item, False).status_code == 200
    assert other.get(f"/api/v1/subtitle-versions/{ver}/cues").status_code == 200
    s = _match(other, vid)["shared"]  # 已拿到的：仍能找到并直接加载
    assert s["id"] == ver and s["library_item_id"] == mine
    assert _reuse(other, ver).json()["library_item_id"] == mine


def test_reuse_bad_ids(client, app):
    owner, other, _ = _two(client, app)
    _, mine, _ = _complete(owner)
    assert _reuse(client, mine).status_code == 404  # 自己的：走已保存字幕
    assert _reuse(other, "sub_nope").status_code == 404
    assert _reuse(other, "x" * 200).status_code == 404
    assert new_client(app).post(f"/api/v1/subtitle-versions/{mine}/reuse", json={}).status_code in (401, 403)


def test_reuse_simulated_not_found(client, app):
    owner, other, _ = _two(client, app)
    _, ver, _ = _complete(owner)
    with session_scope() as db:
        db.get(SubtitleVersion, ver).generation_metadata = {"simulated": True}
    assert _reuse(other, ver).status_code == 404


def test_reuse_after_owner_deleted_still_works(client, app):
    owner, other, _ = _two(client, app)
    item, ver, _ = _complete(owner)
    assert _del(client, item).status_code == 200
    r = _reuse(other, ver)
    assert r.status_code == 200
    with session_scope() as db:
        g = db.scalar(select(ShareGrant).where(ShareGrant.version_id == ver))
        assert g.owner_user_id == PLATFORM_USER_ID


def test_after_reuse_owner_switches_to_better(client, app):
    owner, other, _ = _two(client, app)
    _, a, vid = _seed_shared(owner, segs=[(0, 300_000, "done")])
    mine = _reuse(other, a).json()["library_item_id"]
    _, b, _ = _complete(owner, video=vid, shared=False)
    d = other.get(f"/api/v1/library/{mine}").json()  # 打开时整理：换成 B
    assert d["subtitle_version_id"] == b
    assert other.get(f"/api/v1/subtitle-versions/{b}/cues").status_code == 200


def test_reuse_during_switch_moves_with_group():
    """查到 A 后共享者的 B 接上：加载时 lock_shared 先整理，A 已不共享 → 找不到（面板重新查找会找到 B）"""
    owner, rid = _user(), _user()
    _, a, vid = _seed_shared(owner, segs=[(0, 300_000, "done")])
    _complete(owner, video=vid, shared=False)
    try:
        with session_scope() as db:
            saved.reuse(db, rid, a, saved.ReuseIn())
        raise AssertionError("应为找不到")
    except AppError as e:
        assert e.code == "not_found"


# ---------------- 撤销与加载真正并发（A07） ----------------


def _reuse_thread(rid, ver, out):
    try:
        with session_scope() as db:
            out.append(saved.reuse(db, rid, ver, saved.ReuseIn())["library_item_id"])
    except AppError as e:
        out.append(e.code)


def test_revoke_first_then_reuse_fails():
    owner, rid = _user(), _user()
    item, ver, _ = _complete(owner)
    got: list = []
    t = threading.Thread(target=_reuse_thread, args=(rid, ver, got))
    with session_scope() as db:
        sharing.set_sharing(db, owner, item, sharing.SharingIn(enabled=False))  # 撤销持有行锁，还没提交
        t.start()
        _wait_for_lock_waiter()
        assert got == []
    t.join(5)
    assert got == ["not_found"]
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(ShareGrant).where(ShareGrant.recipient_user_id == rid)) == 0


def test_reuse_first_then_revoke_keeps_grant():
    owner, rid = _user(), _user()
    item, ver, _ = _complete(owner)
    done: list = []

    def revoke():
        with session_scope() as db:
            sharing.set_sharing(db, owner, item, sharing.SharingIn(enabled=False))
        done.append("revoked")

    t = threading.Thread(target=revoke)
    with session_scope() as db:
        got = saved.reuse(db, rid, ver, saved.ReuseIn())["library_item_id"]  # 加载持有行锁，还没提交
        t.start()
        _wait_for_lock_waiter()
        assert done == []
    t.join(5)
    assert done == ["revoked"] and _version(ver).sharing_enabled is False
    with session_scope() as db:
        assert db.get(LibraryItem, got) is not None  # 已拿到的照常


def test_same_user_concurrent_reuse_one_grant():
    owner, rid = _user(), _user()
    _, ver, _ = _complete(owner)
    got: list = []
    t = threading.Thread(target=_reuse_thread, args=(rid, ver, got))
    with session_scope() as db:
        first = saved.reuse(db, rid, ver, saved.ReuseIn())["library_item_id"]
        t.start()
        _wait_for_lock_waiter()
    t.join(5)
    assert got == [first]
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(ShareGrant).where(ShareGrant.recipient_user_id == rid)) == 1


# ---------------- 读字幕 ----------------


def test_cues_only_with_grant(client, app):
    owner, other, _ = _two(client, app)
    _, ver, _ = _complete(owner)
    assert other.get(f"/api/v1/subtitle-versions/{ver}/cues").status_code == 404  # 共享着但还没加载：也不能直接读
    _reuse(other, ver)
    r = other.get(f"/api/v1/subtitle-versions/{ver}/cues")
    assert r.status_code == 200
    body = r.json()
    assert body["version"]["origin"] == "shared" and [c["target_text"] for c in body["cues"]] == ["你好。", "你好吗？"]
    assert owner not in str(body)
    third = new_client(app)
    login(third, "third@example.com")
    assert third.get(f"/api/v1/subtitle-versions/{ver}/cues").status_code == 404


def test_cues_after_removing_item(client, app):
    owner, other, _ = _two(client, app)
    _, ver, _ = _complete(owner)
    mine = _reuse(other, ver).json()["library_item_id"]
    assert other.delete(f"/api/v1/library/{mine}").status_code == 200  # 移除来自共享的一项
    assert other.get(f"/api/v1/subtitle-versions/{ver}/cues").status_code == 404


def test_own_cues_carry_missing(client):
    login(client)
    me = _uid(client)
    _, ver, _ = _seed_shared(me, shared=False, segs=[(0, 100_000, "done"), (100_000, 200_000, "silent"), (300_000, 600_000, "done")])
    body = client.get(f"/api/v1/subtitle-versions/{ver}/cues").json()
    assert body["version"]["origin"] == "mine" and body["version"]["missing"] == [[200_000, 300_000]]


def test_unknown_duration_missing_tail(client):
    login(client)
    me = _uid(client)
    _, ver, vid = _seed_shared(me, shared=False, segs=[(0, 100_000, "done")], duration=None)
    with session_scope() as db:
        assert db.get(Video, vid).duration_ms is None
    assert client.get(f"/api/v1/subtitle-versions/{ver}/cues").json()["version"]["missing"] == [[100_000, None]]


# ---------------- 独立审查后补充 ----------------


def test_lookup_only_settles_best_owner(client, app):
    """中 1：查找只整理选出的那份的所有者；别的所有者的组不动"""
    owner, other, _ = _two(client, app)
    _, a, vid = _seed_shared(owner, segs=[(0, 300_000, "done")])
    _, b, _ = _seed_shared(owner, video=vid, shared=False, segs=[(0, 400_000, "done")])  # 更好的 B，共享记号还在 A 上
    third = _user()
    _, full, _ = _complete(third, video=vid)
    assert _match(other, vid)["shared"]["id"] == full
    assert _version(a).sharing_enabled is True and _version(b).sharing_enabled is False  # 没被整理
    with session_scope() as db:
        db.get(SubtitleVersion, full).sharing_enabled = False
    assert _match(other, vid)["shared"]["id"] == b  # 现在选到这个所有者：整理后换成显示的 B
    assert _version(a).sharing_enabled is False and _version(b).sharing_enabled is True


def test_loaded_then_owner_deletes_still_readable(client, app):
    """低 3：已加载、共享者再删除（转为平台公共字幕）→ 照常能读"""
    owner, other, _ = _two(client, app)
    item, ver, _ = _complete(owner)
    _reuse(other, ver)
    assert _del(client, item).status_code == 200
    r = other.get(f"/api/v1/subtitle-versions/{ver}/cues")
    assert r.status_code == 200 and PLATFORM_USER_ID not in r.text and owner not in r.text


def test_unknown_duration_uses_viewer_item(client, app):
    """低 5：视频总长不知道时，拿的人用自己资料库那一项的时长（与他资料库显示一致）"""
    owner, other, rid = _two(client, app)
    _, ver, vid = _seed_shared(owner, status="partial", segs=[(0, 300_000, "done")], duration=None)
    with session_scope() as db:
        db.execute(update(LibraryItem).where(LibraryItem.subtitle_version_id == ver).values(duration_ms=None))
    assert _match(other, vid)["shared"]["coverage"]["percent"] is None  # 谁都不知道
    _reuse(other, ver)  # 拿的人的面板送来 600 秒
    body = other.get(f"/api/v1/subtitle-versions/{ver}/cues").json()["version"]
    assert body["coverage"]["percent"] == 50 and body["missing"] == [[300_000, 600_000]]


def test_reuse_without_any_shared_copy_not_found(client, app):
    """低 2：这个视频上所有者一份共享的都没有：直接找不到（不加锁）"""
    owner, other, rid = _two(client, app)
    _, ver, _ = _complete(owner, shared=False)
    assert _reuse(other, ver).status_code == 404
    assert _version(ver).sharing_enabled is False
