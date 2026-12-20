"""ISS-258（PLAN-051-v1）：POST /subtitle-matches 多回答 others、others_total——这个视频你自己其他设置（目标语言 / 领域）的字幕，
一种设置一行；点哪一行，按它的设置（switch_source）再查一次，选中的就是那一行的那一份。"""

from __future__ import annotations

import hashlib
from datetime import timedelta

from sqlalchemy import func, select, update

from tests.conftest import login, new_client
from tests.test_human_path import _job, _translation_profile, _video
from tests.test_saved import _done, _match
from vco.app import saved
from vco.db import session_scope
from vco.domain.catalog import domain_fingerprint
from vco.ids import new_id
from vco.models import Job, LibraryItem, SubtitleVersion, TranslatedCue, UsageRecord

LONG = "半导体制造工艺与良率分析（晶圆厂内部培训用，术语保持英文原样）"


def _clone(src: str, *, target="zh-Hans", domain="computing", custom=None, status="complete", source=None, hours=0, meta=None, owner=None, cues=True) -> str:
    """复制一份已翻译的字幕（同一原文、同样的译文行），换成别的设置；hours：建立时间往前推几小时。"""
    with session_scope() as db:
        v = db.get(SubtitleVersion, src)
        m = {k: x for k, x in (v.generation_metadata or {}).items() if k != "domain_custom_text"}
        m["domain_custom_text"] = custom
        m.update(meta or {})
        nid = new_id("sub")
        db.add(SubtitleVersion(id=nid, owner_id=owner or v.owner_id, video_id=v.video_id, source_track_id=v.source_track_id, source_language=source or v.source_language,
                               target_language=target, domain_id=domain, domain_hash=domain_fingerprint(domain, custom), status=status, generation_metadata=m))
        db.flush()
        db.execute(update(SubtitleVersion).where(SubtitleVersion.id == nid).values(created_at=func.now() - timedelta(hours=hours)))
        if cues:
            for c in db.scalars(select(TranslatedCue).where(TranslatedCue.version_id == src)).all():
                db.add(TranslatedCue(version_id=nid, cue_id=c.cue_id, revision=c.revision, epoch=c.epoch, start_ms=c.start_ms, end_ms=c.end_ms,
                                     source_text=c.source_text, target_text=c.target_text, finalized=c.finalized, sentence_id=c.sentence_id))
    return nid


def _set(version_id: str, **values) -> None:
    with session_scope() as db:
        db.execute(update(SubtitleVersion).where(SubtitleVersion.id == version_id).values(**values))


def _age(version_id: str, hours: int) -> None:
    _set(version_id, created_at=func.now() - timedelta(hours=hours))


def _ask(client, vid, target="zh-Hans", domain="general", custom=None, source="auto") -> dict:
    return _match(client, vid, target=target, domain={"id": domain, "custom_text": custom}, source=source)


def _rows(m: dict) -> list[tuple]:
    return [(r["target_language"], r["domain"]["id"], r["status"]) for r in m["others"]]


def _picked(m: dict) -> str | None:
    if m["active_job"]:
        return m["active_job"]["version_id"]
    return m["match"]["id"] if m["match"] else None


def _switch_each(client, vid, m: dict) -> None:
    """点哪一行就选中那一份：每一行都按它的设置再查一次（Plan 第六节 3 ④）。"""
    for r in m["others"]:
        again = _match(client, vid, target=r["target_language"], domain=r["domain"], source=r["switch_source"])
        assert _picked(again) == r["id"], (r, again)


def _counts() -> tuple:
    with session_scope() as db:
        return tuple(db.scalar(select(func.count()).select_from(t)) for t in (SubtitleVersion, TranslatedCue, Job, LibraryItem, UsageRecord))


def _base(client, key="key-iss258-0001", **over) -> tuple[str, str, str]:
    login(client)
    pid = _translation_profile(client)
    vid = _video(client)
    return pid, vid, _done(client, vid, pid, key, **over)


def test_no_others_when_nothing_else(client):
    _, vid, ver = _base(client)
    m = _ask(client, vid, domain="computing")
    assert m["match"]["id"] == ver and m["others"] == [] and m["others_total"] == 0  # 只有现在这一种设置：不列
    other = _video(client, vid="aaaaaaaaaaa")
    m = _ask(client, other)
    assert m["match"] is None and m["others"] == [] and m["others_total"] == 0  # 一份都没有（情况 D）


def test_case_a_other_domain_one_row_and_switch(client):
    """这次的情况：只有“简体中文 · 计算机 · 部分字幕”（原文 und，识别为英语），面板默认“通用”。"""
    _, vid, ver = _base(client)
    _set(ver, status="partial", source_language="und", generation_metadata={"domain_custom_text": None, "asr_language": "english"})
    m = _ask(client, vid)
    assert m["match"] is None and m["shared"] is None and m["active_job"] is None
    assert m["others_total"] == 1 and len(m["others"]) == 1
    r = m["others"][0]
    assert r["id"] == ver and r["target_language"] == "zh-Hans" and r["domain"] == {"id": "computing", "custom_text": None}
    assert r["source_language"] == "und" and r["detected_source_language"] == "en"  # 显示识别出的语言（同资料库）
    assert r["switch_source"] == "auto" and r["status"] == "partial" and r["created_at"]
    _switch_each(client, vid, m)
    _set(ver, generation_metadata={"domain_custom_text": None})
    assert _ask(client, vid)["others"][0]["detected_source_language"] is None  # 识别不出：插件写“自动识别”


def test_non_custom_domain_row_has_no_custom_text(client):
    """独立审查低-1：直接调接口、非自定义领域带了只有空格的描述也会记下（算指纹时去掉空格，和没带一样）；列表这一行回 null，
    和面板改用它时发的一致；自定义领域照样回描述。"""
    _, vid, ver = _base(client)
    _set(ver, generation_metadata={"domain_custom_text": "   "})
    custom = _clone(ver, domain="custom", custom="数据库内核讲座", hours=1)
    m = _ask(client, vid)
    assert {r["id"]: r["domain"] for r in m["others"]} == {ver: {"id": "computing", "custom_text": None}, custom: {"id": "custom", "custom_text": "数据库内核讲座"}}
    _switch_each(client, vid, m)


def test_one_row_per_setting_grouped_and_ordered(client):
    """一个视频 5 种设置，计算机那一种有 3 份（重新生成留下的）：只列 5 行，按目标语言分组排好。"""
    pid, vid, best = _base(client)
    _age(best, 48)
    newer = _clone(best, status="partial", hours=24)  # 同设置更新的部分字幕：被完整的那份盖住
    older = _clone(best, status="partial", hours=240)
    edu = _clone(best, domain="education", status="partial", hours=120)
    ja = _clone(best, target="ja", domain="general", hours=192)
    ko = _clone(best, target="ko", domain="custom", custom=LONG, status="partial", hours=360)
    job_id = _job(client, vid, pid, key="key-iss258-0002", target_language="en", domain={"id": "general"})  # 英语正在生成（不跑）
    running = client.get(f"/api/v1/jobs/{job_id}").json()["version_id"]
    m = _ask(client, vid)
    assert m["match"] is None and m["others_total"] == 5
    ids = [r["id"] for r in m["others"]]
    assert ids == [best, edu, running, ja, ko]  # 现在的目标语言一组在前（完整 → 部分），其他目标语言按语言代码（en、ja、ko）
    assert newer not in ids and older not in ids
    assert _rows(m) == [("zh-Hans", "computing", "complete"), ("zh-Hans", "education", "partial"), ("en", "general", "in_progress"), ("ja", "general", "complete"), ("ko", "custom", "partial")]
    assert m["others"][4]["domain"] == {"id": "custom", "custom_text": LONG}
    assert all(r["switch_source"] == "auto" for r in m["others"])
    _switch_each(client, vid, m)  # 改用“正在生成”那一行 → 任务进度；自定义那一行带描述
    # 同设置里最新的一份变完整：那一行换成它（与查找选中的一致）
    _set(newer, status="complete")
    m = _ask(client, vid)
    assert m["others"][0]["id"] == newer and m["others_total"] == 5
    _switch_each(client, vid, m)


def test_order_within_group_running_complete_partial_then_newest(client):
    pid, vid, a = _base(client)
    _age(a, 30)
    b = _clone(a, domain="finance", hours=5)
    c = _clone(a, domain="education", status="partial", hours=1)
    d = _clone(a, domain="news", status="partial", hours=50)
    job_id = _job(client, vid, pid, key="key-iss258-0011", domain={"id": "gaming"})
    running = client.get(f"/api/v1/jobs/{job_id}").json()["version_id"]
    m = _ask(client, vid)
    assert [r["id"] for r in m["others"]] == [running, b, a, c, d]
    _switch_each(client, vid, m)


def test_found_current_setting_lists_other_settings_only(client):
    """情况 B：现在的设置已找到，列表不含它，只列其他设置。"""
    _, vid, ver = _base(client)
    ja = _clone(ver, target="ja", hours=3)
    edu = _clone(ver, domain="education", status="partial", hours=9)
    m = _ask(client, vid, domain="computing")
    assert m["match"]["id"] == ver and [r["id"] for r in m["others"]] == [edu, ja] and m["others_total"] == 2
    _switch_each(client, vid, m)


def test_same_setting_other_source_both_ways(client):
    """同设置只差源语言：你明确选了日语、选中日语那份，另有一份英语的。"""
    _, vid, en = _base(client)
    _set(en, status="partial")
    _age(en, 200)
    ja = _clone(en, source="ja", hours=10)
    und = _clone(en, source="und", status="partial", hours=300)  # 原文 und 的不单列（切过去用“自动识别”选不中它）
    m = _ask(client, vid, domain="computing", source="ja")
    assert m["match"]["id"] == ja
    assert [(r["id"], r["switch_source"]) for r in m["others"]] == [(en, "en")] and m["others_total"] == 1
    _switch_each(client, vid, m)
    m = _ask(client, vid, domain="computing", source="en")  # 切过去以后，能切回日语那份（用“自动识别”就选得中）
    assert m["match"]["id"] == en
    assert [(r["id"], r["switch_source"]) for r in m["others"]] == [(ja, "auto")]
    _switch_each(client, vid, m)
    m = _ask(client, vid, domain="computing")  # 自动识别选中日语那份：英语那份另列、用它的源语言
    assert m["match"]["id"] == ja and [(r["id"], r["switch_source"]) for r in m["others"]] == [(en, "en")]
    m = _ask(client, vid, domain="computing", source="fr")  # 选了没有的源语言：两份都能切过去
    assert m["match"] is None and [(r["id"], r["switch_source"]) for r in m["others"]] == [(ja, "auto"), (en, "en")]
    _switch_each(client, vid, m)
    assert und not in [r["id"] for r in m["others"]]


def test_active_same_setting_others_empty(client):
    pid, vid, ver = _base(client)
    _clone(ver, target="ja")
    job_id = _job(client, vid, pid, key="key-iss258-0021", force_regenerate=True)
    m = _ask(client, vid, domain="computing")
    assert m["active_job"]["id"] == job_id and m["others"] == [] and m["others_total"] == 0


def test_in_progress_needs_running_job(client):
    _, vid, ver = _base(client)
    stale = _clone(ver, domain="education", status="in_progress")  # 没有进行中的任务在做它：不列（切过去也选不中）
    m = _ask(client, vid)
    assert [r["id"] for r in m["others"]] == [ver] and stale not in [r["id"] for r in m["others"]]


def test_not_listed_without_translation_simulated_or_old_fingerprint(client, monkeypatch):
    _, vid, ver = _base(client)
    empty = _clone(ver, domain="education", cues=False)  # 一句译文都没有
    sim = _clone(ver, domain="finance", meta={"simulated": True})  # 模拟生成的（真实环境下）
    old = _clone(ver, domain="news")
    _set(old, domain_hash=hashlib.sha256(b"news|v0|").hexdigest())  # 领域指纹版本号不同：切过去选不中
    m = _ask(client, vid)
    ids = [r["id"] for r in m["others"]]
    assert ids == [ver] and m["others_total"] == 1 and empty not in ids and sim not in ids and old not in ids
    monkeypatch.setenv("VCO_FAKE_MODEL_PROVIDER", "1")  # 模拟模式（浏览器测试）：模拟的照常列（与查找相同）
    m = _ask(client, vid)
    assert sim in [r["id"] for r in m["others"]]
    _switch_each(client, vid, m)


def test_only_own_versions(client, app):
    """别人的、别人共享给大家的、共享给我的都不列；我的不出现在别人的列表里。"""
    _, vid, mine = _base(client)
    other = new_client(app)
    login(other, email="mei@example.com")
    pid2 = _translation_profile(other)
    theirs = _done(other, vid, pid2, "key-iss258-0031", domain={"id": "education"})
    _set(theirs, sharing_enabled=True)
    m = _ask(client, vid)
    assert [r["id"] for r in m["others"]] == [mine]
    m2 = _ask(other, vid)
    assert [r["id"] for r in m2["others"]] == [theirs]


def test_case_c_shared_found_and_own_others(client, app):
    """情况 C：现在的设置只找到别人共享的；你自己其他设置的照常列。"""
    _, vid, mine = _base(client)
    other = new_client(app)
    login(other, email="mei@example.com")
    pid2 = _translation_profile(other)
    theirs = _done(other, vid, pid2, "key-iss258-0041", domain={"id": "general"})
    _set(theirs, sharing_enabled=True)
    m = _ask(client, vid)
    assert m["match"] is None and m["shared"]["id"] == theirs
    assert [r["id"] for r in m["others"]] == [mine] and m["others_total"] == 1
    _switch_each(client, vid, m)


def test_limit_and_total(client):
    """21 种设置：只回 OTHERS_MAX（20）行，总数写真实的 21。"""
    _, vid, ver = _base(client)
    for i in range(20):
        _clone(ver, domain="custom", custom=f"主题 {i:02d}", hours=i + 1)
    m = _ask(client, vid)
    assert saved.OTHERS_MAX == 20 and len(m["others"]) == 20 and m["others_total"] == 21
    assert m["others"][0]["id"] == ver  # 最新建立的在前
    _switch_each(client, vid, m)


def test_other_target_not_in_common_list(client):
    _, vid, ver = _base(client)
    yue = _clone(ver, target="yue", domain="general")
    m = _ask(client, vid)
    assert [r["id"] for r in m["others"]] == [ver, yue]
    _switch_each(client, vid, m)


def test_deleted_not_listed(client):
    pid, vid, ver = _base(client)
    edu = _done(client, vid, pid, "key-iss258-0051", domain={"id": "education"})
    assert [r["id"] for r in _ask(client, vid)["others"]] == [edu, ver]  # 都完整：最新建立的在前
    with session_scope() as db:
        item = db.scalar(select(LibraryItem.id).where(LibraryItem.subtitle_version_id == edu))
    assert client.delete(f"/api/v1/library/{item}").status_code == 200
    assert [r["id"] for r in _ask(client, vid)["others"]] == [ver]


def test_read_only_and_repeatable(client):
    """查找只读：重复查结果相同，字幕、译文、任务、资料库、用量的行数都不变。"""
    pid, vid, ver = _base(client)
    _clone(ver, target="ja")
    _job(client, vid, pid, key="key-iss258-0061", target_language="en")
    before = _counts()
    first = _ask(client, vid)
    assert _ask(client, vid) == first
    assert _counts() == before
