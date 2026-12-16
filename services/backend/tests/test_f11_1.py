"""F11.1 共享与撤销（PLAN-005-v4-F11.1 第四节）。

门槛（完整随时可以；部分 2 分钟或一半、时长不知道只看 2 分钟、至少一句译文）、模拟生成的不能共享（真实模式）、
来自共享的不能开关、别人的 / 不存在 / 藏着的“找不到”、重复开关、撤销后再开启、撤销与发授权锁同一行、
撤销后已有授权照常、共享后改译文别人看到改后的、删除已共享的转为公共仍共享、数量与审计。
"""

from __future__ import annotations

import threading
import time
from datetime import datetime, timedelta

from sqlalchemy import func, select, text

from tests.conftest import login, new_client
from tests.test_f10_5 import CUES, _del, _share_to, _version
from tests.test_library import _groups, _seed, _uid
from vco.app import deletion, sharing
from vco.db import session_scope
from vco.errors import AppError
from vco.domain.coverage import SHARE_MIN_MS, coverage, share_block
from vco.ids import new_id
from vco.models import AuditLog, LibraryItem, SentenceEdit, ShareGrant, SubtitleVersion, TranslatedCue, User


def _put(client, item, enabled: bool):
    return client.put(f"/api/v1/library/{item}/sharing", json={"enabled": enabled})


def _entry(client, item) -> dict:
    r = client.get(f"/api/v1/library/{item}")
    assert r.status_code == 200, r.text
    return r.json()


def _reason(r) -> str:
    assert r.status_code == 409, r.text
    body = r.json()
    assert body["code"] == "library.not_shareable"
    return body["details"]["reason"]


# ---------------- 门槛（纯规则） ----------------


def _cov(processed_ms, total_ms, complete=False):
    return coverage(complete=complete, processed=[(0, processed_ms)] if processed_ms else [], total_ms=total_ms)


def test_threshold_rule():
    assert share_block(_cov(30_000, 600_000, complete=True), has_translation=True) is None  # 完整随时可以
    assert share_block(_cov(SHARE_MIN_MS, 600_000), has_translation=True) is None  # 正好 2 分钟
    assert share_block(_cov(SHARE_MIN_MS - 1, 600_000), has_translation=True) == "below_threshold"
    assert share_block(_cov(30_000, 60_000), has_translation=True) is None  # 短视频：一半
    assert share_block(_cov(29_999, 60_000), has_translation=True) == "below_threshold"
    assert share_block(_cov(SHARE_MIN_MS, None), has_translation=True) is None  # 时长不知道：只看 2 分钟
    assert share_block(_cov(SHARE_MIN_MS - 1, None), has_translation=True) == "below_threshold"
    assert share_block(_cov(600_000, 600_000), has_translation=False) == "no_content"
    assert share_block(_cov(600_000, 600_000, complete=True), has_translation=True, simulated=True) == "simulated"
    assert share_block(_cov(600_000, 600_000, complete=True), has_translation=True, own=False) == "not_owner"


# ---------------- 开启与撤销 ----------------


def test_share_complete_then_revoke(client):
    login(client)
    me = _uid(client)
    item, ver = _seed(me, cues=CUES, status="complete", job_status="completed")
    e = _entry(client, item)
    assert e["share_block"] is None and e["sharing_enabled"] is False and e["shared_at"] is None
    r = _put(client, item, True)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["entry"]["sharing_enabled"] is True and body["entry"]["shared_at"]
    assert body["counts"]["shared_by_me"] == 1
    assert _entry(client, item)["sharing_enabled"] is True
    assert [g["versions"][0]["id"] for g in _groups(client, tab="shared_by_me")["items"]] == [item]
    r = _put(client, item, False)
    assert r.status_code == 200, r.text
    assert r.json()["entry"]["sharing_enabled"] is False and r.json()["entry"]["shared_at"] is None
    assert r.json()["counts"]["shared_by_me"] == 0
    v = _version(ver)
    assert v.sharing_enabled is False and v.shared_at is None
    with session_scope() as db:
        acts = db.scalars(select(AuditLog.action).where(AuditLog.user_id == me, AuditLog.action.like("sharing.%")).order_by(AuditLog.id)).all()
    assert acts == ["sharing.on", "sharing.off"]


def test_partial_over_two_minutes(client):
    login(client)
    item, _ = _seed(_uid(client), segs=[(0, 130_000, "done")], cues=CUES)
    assert _entry(client, item)["share_block"] is None
    assert _put(client, item, True).status_code == 200


def test_partial_short_video_half(client):
    login(client)
    item, _ = _seed(_uid(client), duration=60_000, segs=[(0, 31_000, "done")], cues=CUES)
    assert _entry(client, item)["share_block"] is None
    assert _put(client, item, True).status_code == 200


def test_silence_counts_toward_threshold(client):
    """“已处理”与资料库百分比同一个数：没人说话的时间也算（Q1）"""
    login(client)
    item, _ = _seed(_uid(client), segs=[(0, 60_000, "done"), (60_000, 125_000, "silent")], cues=CUES)
    assert _entry(client, item)["share_block"] is None


def test_partial_below_threshold_rejected(client):
    login(client)
    item, ver = _seed(_uid(client), segs=[(0, 60_000, "done")], cues=CUES)
    assert _entry(client, item)["share_block"] == "below_threshold"
    assert _reason(_put(client, item, True)) == "below_threshold"
    assert _version(ver).sharing_enabled is False  # 数据不变


def test_no_translation_rejected(client):
    login(client)
    item, _ = _seed(_uid(client), segs=[(0, 300_000, "done")], cues=[(0, "Hello.", None)])
    assert _entry(client, item)["share_block"] == "no_content"
    assert _reason(_put(client, item, True)) == "no_content"


def test_in_progress_can_share(client):
    login(client)
    item, ver = _seed(_uid(client), status="in_progress", job_status="running", segs=[(0, 130_000, "done")], cues=CUES)
    assert _put(client, item, True).status_code == 200
    with session_scope() as db:  # 之后新增的句子仍在这一份里，共享状态不变
        db.add(TranslatedCue(version_id=ver, cue_id="c9", revision=1, start_ms=200_000, end_ms=202_000, source_text="Later.", target_text="之后。", finalized=True))
    assert _version(ver).sharing_enabled is True


def test_simulated_rejected_in_any_mode(client, monkeypatch):
    """模拟生成的任何模式下都不能共享（Q3；独立审查中 2：不放开模拟环境）"""
    login(client)
    item, ver = _seed(_uid(client), cues=CUES, status="complete", job_status="completed")
    with session_scope() as db:
        db.get(SubtitleVersion, ver).generation_metadata = {"simulated": True}
    for fake in ("0", "1"):
        monkeypatch.setenv("VCO_FAKE_MODEL_PROVIDER", fake)
        assert _entry(client, item)["share_block"] == "simulated"
        assert _reason(_put(client, item, True)) == "simulated"
    assert _version(ver).sharing_enabled is False


def test_repeat_is_idempotent_and_keeps_time(client):
    login(client)
    item, ver = _seed(_uid(client), cues=CUES, status="complete", job_status="completed")
    first = _put(client, item, True).json()["entry"]["shared_at"]
    again = _put(client, item, True)
    assert again.status_code == 200 and again.json()["entry"]["shared_at"] == first
    assert _put(client, item, False).status_code == 200
    assert _put(client, item, False).status_code == 200  # 重复撤销不报错
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(AuditLog).where(AuditLog.action.like("sharing.%"))) == 2  # 只记真正变化的两次


def test_reshare_after_revoke_gets_new_time(client):
    login(client)
    item, ver = _seed(_uid(client), cues=CUES, status="complete", job_status="completed")
    _put(client, item, True)
    with session_scope() as db:  # 把第一次开启时间往前挪，便于比较
        v = db.get(SubtitleVersion, ver)
        v.shared_at = v.shared_at - timedelta(days=3)
        old = v.shared_at
    _put(client, item, False)
    _put(client, item, True)
    assert _version(ver).shared_at > old


# ---------------- 权限 ----------------


def test_shared_with_me_cannot_toggle(client, app):
    login(client)
    owner = _uid(client)
    _, ver = _seed(owner, cues=CUES, status="complete", job_status="completed")
    other = new_client(app)
    login(other, "other@example.com")
    theirs = _share_to(ver, owner, _uid(other))
    e = _entry(other, theirs)
    assert e["share_block"] == "not_owner" and e["sharing_enabled"] is False and e["shared_at"] is None
    assert _reason(_put(other, theirs, True)) == "not_owner"
    assert _reason(_put(other, theirs, False)) == "not_owner"  # 不能替所有者撤销
    assert _version(ver).sharing_enabled is True


def test_others_and_missing_not_found(client, app):
    login(client)
    item, ver = _seed(_uid(client), cues=CUES, status="complete", job_status="completed")
    other = new_client(app)
    login(other, "other@example.com")
    assert _put(other, item, True).status_code == 404
    assert _put(client, "lib_nope", True).status_code == 404
    assert _put(client, "x" * 200, True).status_code == 404
    assert new_client(app).put(f"/api/v1/library/{item}/sharing", json={"enabled": True}).status_code in (401, 403)
    assert client.put(f"/api/v1/library/{item}/sharing", json={}).status_code == 422
    assert _version(ver).sharing_enabled is False


def test_hidden_same_key_copy_not_found(client):
    """条件相同的几份只显示最好的一份（F10.6）；藏着的那份不能单独共享"""
    login(client)
    me = _uid(client)
    best, _ = _seed(me, cues=CUES, status="complete", job_status="completed")
    with session_scope() as db:
        vid = db.get(LibraryItem, best).video_id
    hidden, hver = _seed(me, video=vid, segs=[(0, 300_000, "done")], cues=CUES)
    assert _put(client, hidden, True).status_code == 404
    assert _version(hver).sharing_enabled is False
    assert _put(client, best, True).status_code == 200


# ---------------- 撤销与已有授权 ----------------


def test_revoke_keeps_existing_grants(client, app):
    login(client)
    owner = _uid(client)
    item, ver = _seed(owner, cues=CUES, status="complete", job_status="completed")
    other = new_client(app)
    login(other, "other@example.com")
    theirs = _share_to(ver, owner, _uid(other))
    assert _put(client, item, False).status_code == 200
    assert other.get(f"/api/v1/library/{theirs}").status_code == 200
    assert other.get(f"/api/v1/library/{theirs}/export", params={"format": "srt", "lang": "zh"}).status_code == 200


def _user() -> str:
    with session_scope() as db:
        uid = new_id("usr")
        db.add(User(id=uid, email=f"{uid}@example.com", preferences={}))
    return uid


def _wait_for_lock_waiter(timeout=5.0) -> None:
    """等到另一个连接真的在等行锁（pg_stat_activity），而不是靠睡眠猜（独立审查低 1）"""
    end = time.time() + timeout
    while time.time() < end:
        with session_scope() as db:
            if db.scalar(select(func.count()).select_from(text("pg_stat_activity")).where(text("wait_event_type = 'Lock' and datname = current_database()"))):
                return
        time.sleep(0.05)
    raise AssertionError("另一方没有在等锁")


def test_revoke_then_grant_sees_not_shared():
    """撤销与发授权锁同一行：撤销没提交时发授权一方在等锁；撤销提交后它看到“未共享”，不发新授权（A07）"""
    uid = _user()
    item, ver = _seed(uid, cues=CUES, status="complete", job_status="completed", shared=True)
    seen: list = []
    t = threading.Thread(target=lambda: seen.append(_grant(ver)))
    with session_scope() as db:
        out = sharing.set_sharing(db, uid, item, sharing.SharingIn(enabled=False))
        assert out["entry"]["sharing_enabled"] is False
        t.start()
        _wait_for_lock_waiter()  # 发授权一方确实在等这一行
        assert seen == []
    t.join(5)
    assert seen == [None]


def _grant(ver):
    with session_scope() as db:
        v = sharing.lock_shared(db, ver)
        return v.id if v is not None else None


def test_toggle_after_concurrent_delete_is_not_found():
    """撤销与删除同时：删除先拿到锁、转为平台公共字幕；撤销等锁后按“找不到”，不动平台那份（独立审查中 1）"""
    uid = _user()
    item, ver = _seed(uid, cues=CUES, status="complete", job_status="completed", shared=True)
    got: list = []

    def revoke():
        try:
            with session_scope() as db:
                sharing.set_sharing(db, uid, item, sharing.SharingIn(enabled=False))
            got.append("ok")
        except AppError as e:
            got.append(e.code)

    t = threading.Thread(target=revoke)
    with session_scope() as db:
        db.scalars(select(SubtitleVersion).where(SubtitleVersion.id == ver).with_for_update()).one()  # 删除一方先锁住这一份
        t.start()
        _wait_for_lock_waiter()
        deletion.delete_item(db, uid, item)
    t.join(5)
    assert got == ["not_found"]
    v = _version(ver)
    assert v.owner_id == deletion.PLATFORM_USER_ID and v.sharing_enabled and v.shared_at is not None


def test_grant_side_before_revoke_sees_shared():
    uid = _user()
    _, ver = _seed(uid, cues=CUES, status="complete", job_status="completed", shared=True)
    with session_scope() as db:
        v = sharing.lock_shared(db, ver)
        assert v is not None and v.id == ver


# ---------------- 与改译文、删除 ----------------


def test_recipient_sees_edited_translation(client, app):
    login(client)
    owner = _uid(client)
    item, ver = _seed(owner, cues=CUES, status="complete", job_status="completed")
    assert _put(client, item, True).status_code == 200
    other = new_client(app)
    login(other, "other@example.com")
    theirs = _share_to(ver, owner, _uid(other))
    assert client.put(f"/api/v1/library/{item}/sentences/c0", json={"target_text": "您好。"}).status_code == 200
    lines = other.get(f"/api/v1/library/{theirs}/timeline").json()["lines"]
    assert lines[0]["target_text"] == "您好。"
    assert client.delete(f"/api/v1/library/{item}/sentences/c0/edit").status_code == 200
    lines = other.get(f"/api/v1/library/{theirs}/timeline").json()["lines"]
    assert lines[0]["target_text"] == "你好。"


def test_delete_shared_keeps_sharing_and_time(client):
    login(client)
    item, ver = _seed(_uid(client), cues=CUES, status="complete", job_status="completed")
    t0 = _put(client, item, True).json()["entry"]["shared_at"]
    assert _del(client, item).status_code == 200
    v = _version(ver)
    assert v.owner_id == deletion.PLATFORM_USER_ID and v.sharing_enabled and v.shared_at == datetime.fromisoformat(t0)


def test_delete_private_sets_shared_time(client):
    login(client)
    item, ver = _seed(_uid(client), cues=CUES, status="complete", job_status="completed")
    assert _del(client, item).status_code == 200
    v = _version(ver)
    assert v.sharing_enabled and v.shared_at is not None


# ---------------- 短视频（v2 第四之三节） ----------------


def test_forty_second_video(client):
    """40 秒视频：已有 20 秒（一半）可以共享，不必满 2 分钟；15 秒不行；完整的随时可以"""
    login(client)
    me = _uid(client)
    half, _ = _seed(me, duration=40_000, segs=[(0, 20_000, "done")], cues=CUES)
    low, _ = _seed(me, duration=40_000, segs=[(0, 15_000, "done")], cues=CUES)
    full, _ = _seed(me, duration=40_000, status="complete", job_status="completed", segs=[(0, 40_000, "done")], cues=CUES)
    assert _entry(client, half)["share_block"] is None
    assert _entry(client, low)["share_block"] == "below_threshold"
    assert _entry(client, full)["share_block"] is None
    e = _entry(client, low)
    assert e["share_min_ms"] == SHARE_MIN_MS and e["share_min_percent"] == 50  # 说明文字的数字由后台提供


# ---------------- 按组共享（v2 第三节、第六节） ----------------


def _same_video(item) -> str:
    with session_scope() as db:
        return db.get(LibraryItem, item).video_id


def _flags(*vers) -> list[bool]:
    return [_version(v).sharing_enabled for v in vers]


def test_worse_b_keeps_a_shared(client):
    login(client)
    me = _uid(client)
    a, av = _seed(me, segs=[(0, 300_000, "done")], cues=CUES)
    assert _put(client, a, True).status_code == 200
    _seed(me, video=_same_video(a), segs=[(0, 130_000, "done")], cues=CUES, age=5)  # 新的 B 还不如 A
    assert _groups(client)["counts"]["shared_by_me"] == 1
    assert _entry(client, a)["sharing_enabled"] is True and _flags(av) == [True]


def test_better_b_takes_over_and_keeps_date(client, app):
    login(client)
    me = _uid(client)
    a, av = _seed(me, segs=[(0, 300_000, "done")], cues=CUES)
    since = _put(client, a, True).json()["entry"]["shared_at"]
    other = new_client(app)
    login(other, "other@example.com")
    theirs = _share_to(av, me, _uid(other))
    b, bv = _seed(me, video=_same_video(a), status="complete", job_status="completed", segs=[(0, 600_000, "done")], cues=[(0, "Hello.", "您好。"), (3000, "How are you?", "你好吗？")], age=5)
    body = _groups(client)  # 打开资料库时整理
    assert body["counts"]["shared_by_me"] == 1
    e = _entry(client, b)
    assert e["sharing_enabled"] is True and e["shared_at"] == since  # 开启日期沿用
    assert e["shared_updated_at"] is not None  # 换成了 B：最近更新
    assert _flags(av, bv) == [False, True]
    # 已拿到 A 的人：同一项、仍“来自共享”，内容变成 B
    d = _entry(other, theirs)
    assert d["origin"] == "shared" and d["subtitle_version_id"] == bv and d["coverage"]["complete"] is True
    assert other.get(f"/api/v1/library/{theirs}/timeline").json()["lines"][0]["target_text"] == "您好。"
    assert d["shared_updated_at"] is not None
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(AuditLog).where(AuditLog.action == "sharing.switch")) == 1


def test_recipient_opening_first_also_switches(client, app):
    """所有者还没打开资料库，拿到的人先打开：同样换成 B"""
    login(client)
    me = _uid(client)
    a, av = _seed(me, segs=[(0, 300_000, "done")], cues=CUES)
    _put(client, a, True)
    other = new_client(app)
    login(other, "other@example.com")
    theirs = _share_to(av, me, _uid(other))
    _, bv = _seed(me, video=_same_video(a), status="complete", job_status="completed", segs=[(0, 600_000, "done")], cues=CUES, age=5)
    assert _entry(other, theirs)["subtitle_version_id"] == bv
    assert _flags(av, bv) == [False, True]


def test_recipient_already_had_b_no_duplicate(client, app):
    login(client)
    me = _uid(client)
    a, av = _seed(me, segs=[(0, 300_000, "done")], cues=CUES)
    _put(client, a, True)
    _, bv = _seed(me, video=_same_video(a), status="complete", job_status="completed", segs=[(0, 600_000, "done")], cues=CUES, age=5)
    other = new_client(app)
    login(other, "other@example.com")
    ou = _uid(other)
    _share_to(av, me, ou)
    _share_to(bv, me, ou)  # 测试数据：对方两份都拿到了（B 原本也共享过）
    with session_scope() as db:
        db.get(SubtitleVersion, bv).sharing_enabled = False
    _groups(client)
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(LibraryItem).where(LibraryItem.owner_id == ou)) == 1
        assert db.scalar(select(func.count()).select_from(ShareGrant).where(ShareGrant.recipient_user_id == ou)) == 1
        assert db.scalar(select(ShareGrant.version_id).where(ShareGrant.recipient_user_id == ou)) == bv


def test_unshareable_b_stops_group_and_does_not_resume(client, app):
    login(client)
    me = _uid(client)
    a, av = _seed(me, segs=[(0, 300_000, "done")], cues=CUES)
    _put(client, a, True)
    other = new_client(app)
    login(other, "other@example.com")
    theirs = _share_to(av, me, _uid(other))
    b, bv = _seed(me, video=_same_video(a), status="complete", job_status="completed", segs=[(0, 600_000, "done")], cues=[(0, "Hello.", None)], age=5)  # 没有译文
    body = _groups(client)
    assert body["counts"]["shared_by_me"] == 0
    assert _entry(client, b)["sharing_enabled"] is False
    assert _flags(av, bv) == [False, False]
    assert _entry(other, theirs)["subtitle_version_id"] == av  # 对方保留 A
    with session_scope() as db:  # B 之后有了译文
        db.add(TranslatedCue(version_id=bv, cue_id="c0", revision=1, start_ms=0, end_ms=2000, source_text="Hello.", target_text="你好。", finalized=True))
    _groups(client)
    assert _flags(av, bv) == [False, False]  # 不自己恢复
    assert _put(client, b, True).status_code == 200  # 要你再点“共享”


def test_from_shared_item_shown_stops_own_sharing(client, app):
    """同条件下显示的是别人共享给你的那份（更完整）：你自己的那份不能对外，停止共享"""
    login(client)
    me = _uid(client)
    a, av = _seed(me, segs=[(0, 300_000, "done")], cues=CUES)
    _put(client, a, True)
    owner = _user()
    _, ov = _seed(owner, video=_same_video(a), status="complete", job_status="completed", segs=[(0, 600_000, "done")], cues=CUES)
    _share_to(ov, owner, me)
    _groups(client)
    assert _flags(av) == [False]


def test_source_language_override_splits_groups(client):
    """修订原文语言后 A、B 不再同组：各按自己的组，A 仍共享"""
    login(client)
    me = _uid(client)
    a, av = _seed(me, segs=[(0, 300_000, "done")], cues=CUES)
    _put(client, a, True)
    b, bv = _seed(me, video=_same_video(a), status="complete", job_status="completed", segs=[(0, 600_000, "done")], cues=CUES, age=5)
    assert client.put(f"/api/v1/library/{b}/source-language", json={"language": "ja"}).status_code == 200
    _groups(client)
    assert _flags(av, bv) == [True, False]


def _hold_group_then(versions: list[str], target, after) -> list:
    """先按编号锁住这几份字幕，再启动 target（它会等在锁上），确认它真的在等锁后执行 after(db)，最后提交放开"""
    got: list = []

    def run():
        try:
            target()
            got.append("ok")
        except Exception as e:  # noqa: BLE001
            got.append(e)

    t = threading.Thread(target=run)
    with session_scope() as db:
        db.scalars(select(SubtitleVersion).where(SubtitleVersion.id.in_(versions)).order_by(SubtitleVersion.id).with_for_update()).all()
        t.start()
        _wait_for_lock_waiter()
        after(db)
    t.join(10)
    return got


def _regroup(owner):
    with session_scope() as db:
        sharing.regroup(db, owner)


def _a_then_better_b(client):
    login(client)
    me = _uid(client)
    a, av = _seed(me, segs=[(0, 300_000, "done")], cues=CUES)
    _put(client, a, True)
    b, bv = _seed(me, video=_same_video(a), status="complete", job_status="completed", segs=[(0, 600_000, "done")], cues=CUES, age=5)
    return me, a, av, b, bv


def test_concurrent_regroup_is_consistent(client, app):
    """两次整理同时：一个拿着锁在整理，另一个确实在等（不是靠运气），结果只移动一次"""
    me, a, av, b, bv = _a_then_better_b(client)
    other = new_client(app)
    login(other, "other@example.com")
    _share_to(av, me, _uid(other))
    got = _hold_group_then([av, bv], lambda: _regroup(me), lambda db: sharing.regroup(db, me))
    assert got == ["ok"]
    assert _flags(av, bv) == [False, True]
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(ShareGrant).where(ShareGrant.version_id == bv)) == 1
        assert db.scalar(select(func.count()).select_from(AuditLog).where(AuditLog.action == "sharing.switch")) == 1


def test_revoke_while_regroup_waits_does_not_reopen(client):
    """撤销与整理同时：撤销先拿到锁并提交，整理等锁后看到已撤销，不会重新打开"""
    me, a, av, b, bv = _a_then_better_b(client)

    def revoke(db):
        v = db.get(SubtitleVersion, av)
        v.sharing_enabled, v.shared_at = False, None

    got = _hold_group_then([av, bv], lambda: _regroup(me), revoke)
    assert got == ["ok"]
    assert _flags(av, bv) == [False, False]


def test_regroup_waiting_while_group_deleted_leaves_platform_alone(client, app):
    """整理已算好分组、等在锁上，这时整组被删除转为平台公共字幕：整理不能动平台的字幕、不记审计、不动授权（第二次审查高 1）"""
    me, a, av, b, bv = _a_then_better_b(client)
    other = new_client(app)
    login(other, "other@example.com")
    ou = _uid(other)
    _share_to(av, me, ou)
    got = _hold_group_then([av, bv], lambda: _regroup(me), lambda db: deletion.delete_item(db, me, b))
    assert got == ["ok"]
    for v in (_version(av), _version(bv)):
        assert v.owner_id == deletion.PLATFORM_USER_ID and v.sharing_enabled and v.shared_at is not None
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(AuditLog).where(AuditLog.action.in_(("sharing.stop", "sharing.switch")))) == 0
        g = db.scalars(select(ShareGrant).where(ShareGrant.recipient_user_id == ou)).one()
        assert g.version_id == av and g.owner_user_id == deletion.PLATFORM_USER_ID


def test_simulated_b_stops_group(client):
    me, a, av, b, bv = _a_then_better_b(client)
    with session_scope() as db:
        db.get(SubtitleVersion, bv).generation_metadata = {"simulated": True}
    _groups(client)
    assert _flags(av, bv) == [False, False]


def test_moved_grant_keeps_owner(client, app):
    me, a, av, b, bv = _a_then_better_b(client)
    other = new_client(app)
    login(other, "other@example.com")
    ou = _uid(other)
    _share_to(av, me, ou)
    _groups(client)
    with session_scope() as db:
        g = db.scalars(select(ShareGrant).where(ShareGrant.recipient_user_id == ou)).one()
        assert g.version_id == bv and g.owner_user_id == me


def test_lock_shared_on_hidden_returns_none(client):
    """F11.2 发授权：给藏着的那份发授权前整理，它已不再共享"""
    login(client)
    me = _uid(client)
    a, av = _seed(me, segs=[(0, 300_000, "done")], cues=CUES)
    _put(client, a, True)
    _, bv = _seed(me, video=_same_video(a), status="complete", job_status="completed", segs=[(0, 600_000, "done")], cues=CUES, age=5)
    with session_scope() as db:
        assert sharing.lock_shared(db, av) is None
    with session_scope() as db:
        assert sharing.lock_shared(db, bv) is not None


# ---------------- 最近更新（v2 第四之二节） ----------------


def test_shared_updated_at(client, app):
    login(client)
    me = _uid(client)
    item, ver = _seed(me, cues=CUES + [(6000, "Bye.", None)], segs=[(0, 600_000, "done")], status="partial", job_status="completed")
    with session_scope() as db:  # 字幕是开启前生成的
        for c in db.scalars(select(TranslatedCue).where(TranslatedCue.version_id == ver)):
            c.updated_at = c.updated_at - timedelta(days=2)
    assert _put(client, item, True).status_code == 200
    assert _entry(client, item)["shared_updated_at"] is None  # 开启后没变过
    other = new_client(app)
    login(other, "other@example.com")
    theirs = _share_to(ver, me, _uid(other))
    assert _entry(other, theirs)["shared_updated_at"] is not None  # 拿到的人：这份内容最后变化的时间
    assert client.put(f"/api/v1/library/{item}/sentences/c0", json={"target_text": "您好。"}).status_code == 200
    t1 = _entry(client, item)["shared_updated_at"]
    assert t1 is not None
    time.sleep(0.01)  # 原样再保存一次：不推后（第二次审查低 4）
    assert client.put(f"/api/v1/library/{item}/sentences/c0", json={"target_text": "您好。"}).status_code == 200
    assert _entry(client, item)["shared_updated_at"] == t1
    # 补写一句没成功的，再恢复：补写的行被删掉，没有行时间可记，靠 content_updated_at
    assert client.put(f"/api/v1/library/{item}/sentences/c2", json={"target_text": "再见。"}).status_code == 200
    t2 = _entry(client, item)["shared_updated_at"]
    assert t2 > t1
    with session_scope() as db:  # 把行与改译文记录的时间都往前放，只剩 content_updated_at 能说明“变了”
        for c in db.scalars(select(TranslatedCue).where(TranslatedCue.version_id == ver)):
            c.updated_at = c.updated_at - timedelta(days=1)
        for e in db.scalars(select(SentenceEdit).where(SentenceEdit.version_id == ver)):
            e.updated_at = e.updated_at - timedelta(days=1)
    time.sleep(0.01)
    assert client.delete(f"/api/v1/library/{item}/sentences/c2/edit").status_code == 200
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(TranslatedCue).where(TranslatedCue.version_id == ver, TranslatedCue.cue_id == "c2")) == 0
    assert _entry(client, item)["shared_updated_at"] > t2
