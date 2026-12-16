"""F10.6 资料库按视频合并：一个视频一张卡、各份排序、条件相同只留最好的一份、筛选的语言排第一、按视频计数与翻页、详情 siblings、越权。"""

from __future__ import annotations

from tests.conftest import login, new_client
from tests.test_library import _groups, _seed, _uid
from vco.db import session_scope
from vco.models import LibraryItem, SubtitleVersion

FULL = [(0, 600_000, "done")]


def _vid(item):
    with session_scope() as db:
        return db.get(LibraryItem, item).video_id


def test_one_card_per_video_with_ranked_versions(client):
    login(client)
    me = _uid(client)
    zh, _ = _seed(me, title="Hide", segs=[(0, 522_000, "done")], cues=[(0, "a", "甲")], age=1)
    v = _vid(zh)
    ja, _ = _seed(me, title="Hide", video=v, target="ja", segs=[(0, 102_000, "done")], cues=[(0, "a", "ア")], age=2)
    ko, _ = _seed(me, title="Hide", video=v, target="ko", segs=[(0, 108_000, "done")], cues=[(0, "a", "가")], age=3)
    _seed(me, title="Other", segs=FULL, status="complete", job_status="completed", age=4)
    body = _groups(client)
    assert body["total"] == 2 and body["counts"]["all"] == 2
    hide = next(g for g in body["items"] if g["title"] == "Hide")
    assert hide["video_id"] == v
    assert [x["id"] for x in hide["versions"]] == [zh, ko, ja]  # 已有多的在前（87% / 18% / 17%）
    assert hide["created_at"] == max(x["created_at"] for x in hide["versions"])


def test_complete_first_then_coverage_then_newest(client):
    login(client)
    me = _uid(client)
    a, _ = _seed(me, title="V", target="ja", segs=[(0, 500_000, "done")], age=1)
    v = _vid(a)
    b, _ = _seed(me, title="V", video=v, target="ko", status="complete", segs=FULL, job_status="completed", age=2)
    c, _ = _seed(me, title="V", video=v, target="es", segs=[(0, 500_000, "done")], age=3)
    assert [x["id"] for x in _groups(client)["items"][0]["versions"]] == [b, c, a]  # 完整；同样多时新的在前


def test_same_conditions_keep_only_best(client):
    # Movie Theater：两份 auto → 简体中文，都 0 句；原文不同的不算重复
    login(client)
    me = _uid(client)
    a, va = _seed(me, title="Movie", segs=[], job_status="failed", age=1)
    v = _vid(a)
    b, vb = _seed(me, title="Movie", video=v, segs=[], job_status="failed", age=2)
    with session_scope() as db:
        for ver in (va, vb):
            db.get(SubtitleVersion, ver).source_language = "und"
    g = _groups(client)["items"][0]
    assert len(g["versions"]) == 1 and g["versions"][0]["id"] == b  # 一样时留最新的
    c, _ = _seed(me, title="Movie", video=v, source="ja", segs=[(0, 60_000, "done")], age=3)
    d, _ = _seed(me, title="Movie", video=v, source="en", segs=[(0, 30_000, "done")], age=4)
    ids = [x["id"] for x in _groups(client)["items"][0]["versions"]]
    assert ids == [c, d, b]  # 日语 → 简体中文、英语 → 简体中文 都留下；auto 那份只留一份
    # 修订后相同也算重复：把 b 修订成英语 → 与英语那份 d 条件相同，只留已有多的 d；另一份 auto 的 a 不再被 b 挡住
    assert client.put(f"/api/v1/library/{b}/source-language", json={"language": "en"}).status_code == 200
    assert [x["id"] for x in _groups(client)["items"][0]["versions"]] == [c, d, a]
    # 领域不同不算重复
    e, _ = _seed(me, title="Movie", video=v, source="ja", domain="computing", segs=[(0, 10_000, "done")], age=5)
    assert e in [x["id"] for x in _groups(client)["items"][0]["versions"]]


def test_filters_by_video_and_preferred_target_first(client):
    login(client)
    me = _uid(client)
    zh, _ = _seed(me, title="Hide", segs=[(0, 522_000, "done")], age=1)
    v = _vid(zh)
    ja, _ = _seed(me, title="Hide", video=v, target="ja", status="complete", segs=FULL, job_status="completed", age=2)
    _seed(me, title="Only zh", segs=[(0, 60_000, "done")], age=3)
    body = _groups(client, target_language="ja")
    assert [g["title"] for g in body["items"]] == ["Hide"] and body["total"] == 1
    assert [x["target_language"] for x in body["items"][0]["versions"]] == ["ja", "zh-Hans"]  # 全部语言都给，日语排第一（Q1）
    body = _groups(client, target_language="zh-Hans")
    assert {g["title"] for g in body["items"]} == {"Hide", "Only zh"} and body["items"][-1]["versions"][0]["target_language"] == "zh-Hans"
    # 完整度：有一份完整就算“完整”，有一份部分就算“部分”
    assert {g["title"] for g in _groups(client, completeness="complete")["items"]} == {"Hide"}
    assert {g["title"] for g in _groups(client, completeness="partial")["items"]} == {"Hide", "Only zh"}


def test_search_hit_belongs_to_matching_version(client):
    login(client)
    me = _uid(client)
    zh, _ = _seed(me, title="Hide", segs=FULL, cues=[(0, "simple rules", "简单规则")], age=1)
    v = _vid(zh)
    ja, _ = _seed(me, title="Hide", video=v, target="ja", segs=FULL, cues=[(0, "virtual world", "仮想世界")], age=2)
    g = _groups(client, q="仮想世界")["items"][0]
    hits = {x["id"]: x["hit"] for x in g["versions"]}
    assert hits[ja]["target_text"] == "仮想世界" and hits[zh] is None


def test_paging_by_video_no_repeat(client):
    login(client)
    me = _uid(client)
    firsts = []
    for i in range(8):
        a, _ = _seed(me, title=f"V{i}", segs=FULL, age=i * 2)
        _seed(me, title=f"V{i}", video=_vid(a), target="ja", segs=FULL, age=i * 2 + 1)
        firsts.append(a)
    p1 = _groups(client, limit=3)
    assert p1["total"] == 8 and len(p1["items"]) == 3 and p1["next_cursor"].startswith(p1["items"][-1]["video_id"] + ":")
    # 翻页期间第一页的某个视频、以及作为游标的那个视频（第一页最后一张）又保存了一份：都不重复出现（独立审查中 2）
    _seed(me, title="V7", video=p1["items"][0]["video_id"], target="ko", segs=FULL, age=100)
    _seed(me, title="Vx", video=p1["items"][-1]["video_id"], target="es", segs=FULL, age=101)
    seen = [g["video_id"] for g in p1["items"]]
    cur = p1["next_cursor"]
    while cur:
        p = _groups(client, limit=3, cursor=cur)
        seen += [g["video_id"] for g in p["items"]]
        cur = p["next_cursor"]
    assert len(seen) == 8 and len(set(seen)) == 8
    for bad in (firsts[0], f"{_vid(firsts[0])}:abc", "vid_notmine:123", "x" * 81):  # 条目编号、时间不是数字、不是自己的视频、太长
        r = client.get("/api/v1/library", params={"cursor": bad})
        assert r.status_code == 422, bad


def test_counts_by_video_and_other_users_excluded(client, app):
    login(client)
    me = _uid(client)
    other = new_client(app)
    login(other, "other@example.com")
    them = _uid(other)
    a, _ = _seed(me, title="Mine", shared=True, segs=FULL, age=1)
    v = _vid(a)
    _seed(me, title="Mine", video=v, target="ja", shared=True, segs=FULL, age=2)
    _seed(them, title="Theirs", video=v, target="ko", segs=FULL, age=3)  # 别人在同一视频上的字幕
    body = _groups(client)
    assert body["counts"]["all"] == 1 and body["counts"]["shared_by_me"] == 1
    assert [x["target_language"] for x in body["items"][0]["versions"]] == ["ja", "zh-Hans"]  # 一样多时新的在前；别人的韩语不出现
    d = client.get(f"/api/v1/library/{a}").json()
    assert [x["target_language"] for x in d["siblings"]] == ["ja", "zh-Hans"]


def test_detail_siblings_same_order_and_dedup(client):
    login(client)
    me = _uid(client)
    zh, _ = _seed(me, title="Hide", segs=[(0, 522_000, "done")], age=1)
    v = _vid(zh)
    ja, _ = _seed(me, title="Hide", video=v, target="ja", segs=[(0, 102_000, "done")], age=2)
    dup, _ = _seed(me, title="Hide", video=v, target="ja", segs=[], age=3)  # 与日语那份条件相同、什么都没有
    d = client.get(f"/api/v1/library/{ja}").json()
    assert [x["id"] for x in d["siblings"]] == [zh, ja]
    # 直接打开被隐藏的那份：仍可读（自己的），页签里没有它
    d = client.get(f"/api/v1/library/{dup}").json()
    assert d["id"] == dup and [x["id"] for x in d["siblings"]] == [zh, ja]


def test_hidden_duplicates_do_not_count_in_filters_search_or_order(client):
    # 被隐藏的那份不参与筛选、搜索、数量和排序（独立审查中 3、低 5；Plan 3.2）
    login(client)
    me = _uid(client)
    full, _ = _seed(me, title="Dup", status="complete", segs=FULL, cues=[(0, "visible line", "看得见")], job_status="completed", age=1)
    v = _vid(full)
    _seed(me, title="Dup", video=v, segs=[(0, 30_000, "done")], cues=[(0, "hidden secret line", "藏起来")], age=50)  # 重新生成后停下：同条件、较少
    _seed(me, title="Newer", segs=FULL, age=10)
    body = _groups(client)
    assert [g["title"] for g in body["items"]] == ["Newer", "Dup"]  # 按显示出来那份的时间排序
    dup = body["items"][1]
    assert [x["id"] for x in dup["versions"]] == [full] and dup["created_at"] == dup["versions"][0]["created_at"]
    assert _groups(client, q="hidden secret")["total"] == 0
    assert {g["title"] for g in _groups(client, completeness="partial")["items"]} == {"Newer"}
    assert _groups(client)["counts"]["partial"] == 1
