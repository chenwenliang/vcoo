"""F18.8 数据看板（PLAN-010-v1-F18.8）：看板与详情页的每个指标按手算核对、5 种显示、只到昨天、筛选、按类型的详情页（第十一节）、
参数检查、权限、每天定时计算与保存（第十二节）、处理程序状态（Q7）、失败原因归类（Q9）、记录开始日（Q1）、速度；
第十二节审查后修正（M4 只算记录开始后、M29 超时与不合格的回答、Aha 不按平台、M16 按语言对、M5 只到昨天、参数格式）。

“今天”固定为北京时间 2026-10-22（昨天 10-21）；记录开始日 2026-09-01。数据都是本文件造的模拟数据。"""

from __future__ import annotations

import os
import subprocess
import sys
import time
from datetime import date, datetime, timedelta, timezone

import pytest
from sqlalchemy import func, select, text, update

from tests.admin_helpers import admin_client, make_admin, role_id, super_admin
from tests.dashboard_data import Builder, at, seed
from vco.app import dashboard as D
from vco.app.library import version_coverage
from vco.config import get_settings
from vco.db import session_scope
from vco.domain import jobs as job_rules
from vco.domain import metrics as M
from vco.models import AdminAuditLog, DashboardCache, DashboardSettings, SubtitleVersion, Video, WorkerHeartbeat

A = "/api/v1/admin"
TODAY = date(2026, 10, 22)
Y = TODAY - timedelta(days=1)
REC = date(2026, 9, 1)
NOW = datetime(2026, 10, 22, 4, 0, tzinfo=timezone.utc)  # 北京时间 12:00
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


@pytest.fixture(autouse=True)
def clock(monkeypatch):
    monkeypatch.setattr(D, "utcnow", lambda: NOW)


def d(m: int, day: int) -> date:
    return date(2026, m, day)


def last(n: int) -> list[date]:
    return M.last_days(Y, n)


@pytest.fixture
def s1():
    """手算场景（30 天 = 09-22–10-21，上一时段 08-23–09-21 有一部分在记录开始前）。"""
    ids: dict[str, str] = {}
    with session_scope() as db:
        b = Builder(db, "s")
        b.record_start(REC)
        u1 = ids["u1"] = b.user(d(10, 1), country="CN", via="extension", acq={"utm_source": "nl"}, ui="zh", first_gen=at(d(10, 1), 13))
        u2 = ids["u2"] = b.user(d(10, 10), country="JP", via="web", ui="ja")
        u3 = ids["u3"] = b.user(d(9, 25), country="US", via="extension", ui="en")
        u4 = ids["u4"] = b.user(d(10, 18), country="CN", ui="zh")
        u5 = ids["u5"] = b.user(d(8, 25), country=None, ui="zh")
        b.extension_login(u1)
        b.profile(u1)
        b.extension_login(u3)
        b.profile(u3, test_status="failed")
        b.extension_login(u5)
        b.profile(u5)
        va = ids["va"] = b.video("youtube", 600)
        vb = ids["vb"] = b.video("x", 300)
        vc = b.video("youtube", 300)
        v1 = ids["v1"] = b.version(u1, va, d(10, 1), src="en", dst="zh-Hans", source_type="human_caption", status="complete", shared=True, cues=4, translated=4, edits=1)
        v2 = ids["v2"] = b.version(u1, vb, d(10, 9), src="ja", dst="en", source_type="asr", status="partial", cues=4, translated=0, model="my-local-llm")
        v5 = b.version(u5, vc, d(8, 25), status="partial", cues=2, translated=2)
        j1 = ids["j1"] = b.job(u1, va, v1, d(10, 1), status="completed", wait_ms=2000, source_path="human_caption")
        b.job(u1, vb, v2, d(10, 9), status="failed", error="translation.all_failed", source_path="audio")
        b.job(u5, vc, v5, d(8, 25), status="failed", error="model.rate_limited")
        b.call(u1, d(10, 1), job=j1, model="gpt-4o-mini", tokens_in=1_000_000)
        b.call(u1, d(10, 9), outcome="error", error="model.rate_limited")
        b.usage(u1, d(10, 1), gen=1)
        b.usage(u1, d(10, 9), own=1)
        b.load(u1, d(10, 9), v1, "own")
        b.load(None, d(10, 3), v5, "public")  # 已删除账户的匿名记录
        b.watch(u1, d(10, 1), va, 200)
        b.watch(None, d(10, 5), vb, 100)
        for _ in range(3):
            b.download(d(10, 1), country="CN", ref="google.com")
        b.download(d(10, 5), country="JP", utm={"utm_source": "nl"})
        b.download(d(9, 10), country="CN")
        b.download(d(9, 10), country="CN")
        b.install(d(10, 1), uid=u1, linked=at(d(10, 1), 11), browser="zh-CN")
        b.install(d(10, 2), country="JP", browser="ja")
        b.install(d(10, 3), kind="update")
        b.flush()
    return ids


_open: list = []


@pytest.fixture(autouse=True)
def _close_sessions():
    """data() 读出的数据还会按需查数据库（句子数、已处理时长），会话留到测试结束再关，免得留下没结束的事务锁住下一个测试的清空。"""
    yield
    while _open:
        db = _open.pop()
        db.rollback()
        db.close()


def data():
    from vco.db import get_engine
    from sqlalchemy.orm import Session

    db = Session(get_engine())
    _open.append(db)
    return D.load(db, get_settings())


def tiles(n: int = 30, f: dict | None = None):
    with session_scope() as db:
        return D.dashboard(D.load(db, get_settings()), n, f or {})


def val(c: dict) -> float | None:
    return None if c["v"] is None else round(c["v"], 4)


# ---------------- 手算核对：看板格子 ----------------


def test_tiles_match_hand_count(s1):
    out = tiles(30)
    t = out["tiles"]
    assert out["dates"][0] == "2026-09-22" and out["dates"][-1] == "2026-10-21"  # 只到昨天
    assert out["cover_cur"] == "full" and out["cover_prev"] == "part"
    assert (t["M1"]["st"], t["M1"]["v"], t["M1"]["delta"]) == ("ok", 4, None)  # 上一时段没记录全，不比较
    assert t["M2"]["v"] == 2  # 新安装 2 次（更新不算）
    assert (t["M3"]["v"], t["M3"]["delta"]) == (4, {"dir": "up", "pct": 300.0})
    assert (t["M4"]["st"], val(t["M4"])) == ("small", 100.0) and t["M4"]["notes"] == [{"k": "small", "n": 4, "u": "times"}]
    assert (t["M5"]["st"], val(t["M5"]), t["M5"]["r"]["num"], t["M5"]["r"]["den"]) == ("small", 50.0, 1, 2)
    assert (t["M6"]["st"], round(t["M6"]["v"], 1), t["M6"]["r"]["den"]) == ("small", 33.3, 3)  # u4 注册不满 7 天不算
    assert (round(t["M7"]["v"], 1), t["M7"]["r"]["num"]) == (33.3, 1)
    assert (t["M8"]["v"], out["dist"]["stages"]) == (2, {"notUsed": 1, "noModel": 0, "testFailed": 1, "genFailed": 0})
    assert (t["M9"]["st"], val(t["M9"])) == ("small", 3.0)
    assert val(t["M10"]) == round(2 / 30, 4)
    assert (t["M11"]["st"], t["M11"]["v"]) == ("zero", 0)  # 近 7 天没人看
    assert (t["M12"]["st"], round(t["M12"]["v"], 2)) == ("small", round(2 / 30 * 100, 2))
    assert (t["M13"]["st"], val(t["M13"])) == ("small", 100.0)
    assert (t["M16"]["st"], t["M16"]["v"]) == ("ok", 1)  # u5 用过（生成），最近 30 天没用
    assert (t["M17"]["v"], t["M17"]["r"]["extra"]["done"], t["M17"]["delta"]) == (2, 1, {"dir": "up", "pct": 100.0})
    assert (t["M18"]["v"], out["dist"]["loads"]) == (2, {"own": 1, "shared": 0, "public": 1})  # 匿名的加载也算次数
    assert (t["M19"]["st"], t["M19"]["v"], t["M19"]["r"]["extra"]["viewers"]) == ("small", 300, 1)
    assert out["dist"]["pairs"] == {"en>zh-Hans": {"times": 1, "users": 1}, "ja>en": {"times": 1, "users": 1}}
    assert (t["M22"]["st"], val(t["M22"])) == ("small", 50.0) and out["dist"]["fail_reasons"] == {"all_failed": 1}
    assert (val(t["M23"]), t["M23"]["r"]["num"], t["M23"]["r"]["den"]) == (50.0, 4, 8)
    assert (val(t["M24"]), t["M24"]["r"]["num"], t["M24"]["r"]["den"]) == (25.0, 1, 4)
    assert (t["M25"]["st"], val(t["M25"])) == ("small", 2.0)
    assert (val(t["M26"]), t["M26"]["r"]["extra"]["loads"], t["M26"]["delta"]) == (50.0, 0, None)
    assert round(t["M27"]["v"], 4) == 0.15 and out["dist"]["providers"] == {"OpenAI": pytest.approx(0.15)}
    assert (val(t["M29"]), out["dist"]["call_fail"]) == (50.0, {"rate_limited": 1})
    assert (t["M31"]["v"], t["M31"]["r"]["extra"]) == (3, {"complete": 1, "fresh": 2})
    assert (val(t["M32"]), out["dist"]["versions"]) == (1.0, {"1": 3, "2": 0, "3": 0, "4": 0})
    # 增长漏斗：记录开始之后、已满 14 天的日子（09-22–10-08）
    assert out["funnel"] == [["download", 4], ["install", 2], ["register", 2], ["activate", 1], ["aha", 1], ["retain", 1]]
    # 地区、渠道、语言：本时段新注册的人
    assert out["dist"]["country"] == {"CN": 2, "JP": 1, "US": 1}
    assert out["dist"]["channel"] == {"nl": 1, "direct": 3}


def test_m28_model_cost_low_to_high_and_same_processed_as_library(s1):
    out = tiles(30)
    models = out["dist"]["models"]
    assert [m["model"] for m in models] == ["gpt-4o-mini", "my-local-llm"]  # 没有价格的放最后（Q19）
    assert models[0]["per_hour"] == pytest.approx(0.15 / (600 / 3600))  # 人工字幕路径完整：已处理 = 视频总长
    assert models[1]["per_hour"] is None and not models[1]["priced"]
    with session_scope() as db:
        dt = D.load(db, get_settings())
        for v in db.scalars(select(SubtitleVersion)):
            cov, _, _ = version_coverage(db, v, db.get(Video, v.video_id).duration_ms)
            assert dt.processed_ms([v.id])[v.id] == int(cov.processed_ms or 0)


def test_only_up_to_yesterday(s1):
    with session_scope() as db:
        b = Builder(db, "y")
        b.download(TODAY, country="CN")  # 今天的下载照常记，今天不出现在看板
        b.user(TODAY, country="CN")
        b.flush()
    t = tiles(30)["tiles"]
    assert (t["M1"]["v"], t["M3"]["v"]) == (4, 4)


# ---------------- 详情页 = 看板（同一个算法） ----------------


@pytest.mark.parametrize("n", [7, 30, 90])
def test_detail_summary_equals_tile(s1, n):
    s = get_settings()
    dt = data()
    out = D.dashboard(dt, n, {})
    for k, df in D.DEFS.items():
        if k not in out["tiles"]:
            continue  # M14 不是格子（只在卡片里）
        if k in ("M12", "M16"):
            p = D.check_detail(s, k, Y - timedelta(days=29), Y, None, {}, None, None, None)
        else:
            p = D.check_detail(s, k, Y - timedelta(days=n - 1), Y, None, {}, None, None, None)
        det = D.detail(dt, k, p)
        a, b = det["summary"], out["tiles"][k]
        assert (a["st"], a["v"]) == (b["st"], b["v"]), k


@pytest.mark.parametrize("f", [{"country": "JP"}, {"country": "CN"}, {"pair": "en>zh-Hans"}, {"platform": "x"}, {"country": "CN", "platform": "youtube"}])
def test_detail_summary_equals_tile_filtered(s1, f):
    """看板带筛选点进详情页（带上同样的条件）：每个格子 = 详情页总数（第 10.3 节；复核中-1：M12、M18、M26、M28、M29 曾对不上）。"""
    s = get_settings()
    dt = data()
    out = D.dashboard(dt, 30, f)
    for k in D.DEFS:
        if k not in out["tiles"]:
            continue
        det = D.detail(dt, k, D.check_detail(s, k, Y - timedelta(days=29), Y, None, f, None, None, None))
        a, b = det["summary"], out["tiles"][k]
        assert (a["st"], a["v"]) == (b["st"], b["v"]), (k, f)


def test_detail_by_type(s1):
    s = get_settings()
    dt = data()
    p = lambda k, **kw: D.check_detail(s, k, Y - timedelta(days=29), Y, kw.pop("gran", None), kw.pop("f", {}), kw.pop("dim", None), kw.pop("val", None), kw.pop("tab", None))  # noqa: E731
    # 数量类：趋势 + 构成（只属于一组的维度；每行小趋势线）
    m3 = D.detail(dt, "M3", p("M3"))
    assert m3["type"] == "count" and len(m3["trend"]) == 30 and m3["compose_tab"] == "channel"
    # 这段时间和上一时段都是 0 的不列；u5（记录开始前注册，渠道未知）上一时段 1 人、这段时间 0 人，照列
    assert {x["val"]: x["cell"]["v"] for x in m3["compose"]} == {"direct": 3, "nl": 1, "—": 0} and all("spark" in x for x in m3["compose"])
    sel = D.detail(dt, "M3", p("M3", dim="channel", val="nl"))
    assert sel["summary"]["v"] == 1  # 点一行只看这一部分
    # 比率类：趋势按周（超过 14 天默认）+ 分组对比（各组自己的比率，不算占比）
    m6 = D.detail(dt, "M6", p("M6"))
    assert m6["gran"] == "week" and m6["groups_tab"] == "channel"
    g = {x["val"]: (x["cell"]["v"], x["cell"]["r"]["den"]) for x in D.detail(dt, "M6", p("M6", tab="country"))["groups"]}
    assert g == {"CN": (100.0, 1), "JP": (0.0, 1), "US": (0.0, 1)}
    # 比率类有原因构成：失败次数按原因
    assert [(x["val"], x["v"]) for x in D.detail(dt, "M22", p("M22"))["reasons"]] == [("all_failed", 1)]
    # 分布类：排行（固定顺序的不按多少排）、没有合计趋势；M20 另有源 × 目标
    m20 = D.detail(dt, "M20", p("M20"))
    assert "trend" not in m20 and m20["matrix"] == {"en>zh-Hans": 1, "ja>en": 1} and {x["val"]: x["users"] for x in m20["rank"]} == {"en>zh-Hans": 1, "ja>en": 1}
    assert [x["val"] for x in D.detail(dt, "M8", p("M8"))["rank"]] == ["notUsed", "noModel", "testFailed", "genFailed"]
    assert [x["val"] for x in D.detail(dt, "M18", p("M18"))["rank"]] == ["own", "shared", "public"]
    m21 = D.detail(dt, "M21", p("M21", tab="ui"))
    assert m21["rank_tab"] == "ui" and {x["val"]: x["v"] for x in m21["rank"]} == {"zh": 2, "ja": 1, "en": 1}
    # 时长类：中位数趋势 + 区间分布（Q21）+ 分组对比；M28 按模型对比表
    m9 = D.detail(dt, "M9", p("M9"))
    assert m9["bins"] == {"edges": [1, 24, 72], "counts": [0, 1, 0, 0], "n": 1} and m9["groups_tab"] == "channel"
    assert [m["model"] for m in D.detail(dt, "M28", p("M28"))["models"]] == ["gpt-4o-mini", "my-local-llm"]
    # 留存：M13 留存表（第 1–8 周）、M14 按注册周
    m13 = D.detail(dt, "M13", p("M13"))
    assert m13["gran"] == "week" and all(len(r["cells"]) == 8 for r in m13["cohort"])
    first = next(r for r in m13["cohort"] if r["size"])
    assert first["start"] == "2026-09-28" and first["cells"][0] == {"st": "ok", "v": 100.0}
    m14 = D.detail(dt, "M14", p("M14"))
    assert any(w["n_yes"] == 1 and w["yes"] == 100.0 for w in m14["aha_weekly"])
    # M10：平均日活 + 近 7 / 30 天
    assert D.detail(dt, "M10", p("M10"))["m10"] == {"wau": {"st": "zero", "v": 0}, "mau": {"st": "ok", "v": 1}}


def test_buckets_week_month():
    w = M.buckets(d(9, 22), d(10, 21), "week")
    assert [len(x.days) for x in w] == [6, 7, 7, 7, 3] and [x.incomplete for x in w] == [True, False, False, False, True]  # 09-22 是周二
    m = M.buckets(d(9, 22), d(10, 21), "month")
    assert [(x.label.isoformat(), len(x.days), x.incomplete) for x in m] == [("2026-09-22", 9, True), ("2026-10-01", 21, True)]
    assert [x.incomplete for x in M.buckets(d(9, 1), d(10, 31), "month")] == [False, False]


# ---------------- 5 种显示 ----------------


def test_five_states():
    s = get_settings()
    with session_scope() as db:
        b = Builder(db, "z")
        b.record_start(TODAY)  # 刚上线：昨天以前都没有新记录
        u = b.user(d(9, 1), country=None)
        v = b.video()
        ver = b.version(u, v, d(9, 2))
        b.job(u, v, ver, d(9, 2))
        b.flush()
    t = tiles(30)["tiles"]
    for k in ("M1", "M2", "M10", "M11", "M18", "M19", "M25"):
        assert t[k]["st"] == "none" and t[k]["notes"] == [{"k": "rec", "d": TODAY.isoformat()}], k
    assert (t["M3"]["st"], t["M17"]["st"]) == ("zero", "zero")  # 以前就有的照常算：这 30 天里是 0
    assert t["M22"]["st"] == "na" and t["M22"]["notes"] == [{"k": "na", "r": "no_gen"}]  # 算不出比例
    assert tiles(90)["tiles"]["M17"]["v"] == 1
    # 未满：7 天范围看次周留存
    with session_scope() as db:
        Builder(db, "w").record_start(REC)
    m13 = tiles(7)["tiles"]["M13"]
    assert (m13["st"], m13["notes"]) == ("wait", [{"k": "wait_range", "n": 14}])
    # 样本少的门槛放配置（Q10）
    assert s.dashboard_small_n == 20


def test_empty_database_no_errors():
    s = get_settings()
    out = tiles(30)
    assert out["funnel"] is None and out["tiles"]["M3"]["st"] == "zero"
    dt = data()
    for k, df in D.DEFS.items():
        for g in df.gran:
            D.detail(dt, k, D.check_detail(s, k, None, None, g, {}, None, None, None))


# ---------------- 筛选 ----------------


def test_filters(s1):
    t = tiles(30, {"country": "JP"})["tiles"]
    assert (t["M3"]["v"], t["M1"]["v"], t["M2"]["v"]) == (1, 1, 1)  # 下载、安装按它们自己记的国家
    t = tiles(30, {"pair": "en>zh-Hans"})["tiles"]
    assert (t["M17"]["v"], t["M3"]["v"]) == (1, 4)  # 按人的不按语言对
    t = tiles(30, {"platform": "x"})["tiles"]
    assert (t["M17"]["v"], t["M19"]["v"]) == (1, 100)  # 看字幕时长只能按平台筛（匿名的也算）
    det = D.detail(data(), "M20", D.check_detail(get_settings(), "M20", Y - timedelta(days=29), Y, None, {"source": "asr"}, None, None, None))
    assert det["summary"]["v"] == 1 and det["matrix"] == {"ja>en": 1}
    assert D.DEFS["M1"].ignores == ("pair", "platform") and D.DEFS["M11"].ignores == ("pair",) and D.DEFS["M31"].ignores == ("country",)


def test_ignored_filters_do_not_change_tiles(s1):
    """页面写“这项不按…筛选”的，选了那个条件数也不变（审查中-2：M7、M14、漏斗的 Aha 曾随平台变）。"""
    base = tiles(30)
    for f in ({"pair": "en>zh-Hans"}, {"platform": "x"}, {"pair": "ja>en", "platform": "youtube"}):
        out = tiles(30, f)
        for k, df in D.DEFS.items():
            if k in out["tiles"] and all(x in df.ignores for x in f):
                assert (out["tiles"][k]["st"], out["tiles"][k]["v"]) == (base["tiles"][k]["st"], base["tiles"][k]["v"]), (k, f)
        assert out["funnel"] == base["funnel"] and out["dist"]["aha"] == base["dist"]["aha"], f
    assert tiles(30, {"platform": "x"})["tiles"]["M7"]["r"]["num"] == 1  # u1 在 YouTube 上看到 Aha：选 X 也照算


def test_m4_only_after_record_start():
    """M4：注册、下载都只算记录开始日起的日子（第十二节；下载在那以前没有记录）。"""
    with session_scope() as db:
        b = Builder(db, "r")
        b.record_start(d(10, 20))
        for _ in range(30):
            b.user(d(9, 25))
        b.user(d(10, 20))
        b.download(d(10, 20))
        b.download(d(10, 21))
        b.flush()
    t = tiles(30)["tiles"]["M4"]
    assert (t["r"]["num"], t["r"]["den"], round(t["v"], 1)) == (1, 2, 50.0)
    assert tiles(30)["tiles"]["M3"]["v"] == 31  # 注册数本身照常算


def test_m29_timeout_and_bad_answers_are_failures(s1):
    """M29：超时（结果记为 unknown）和服务回答了但不合格（ok 带错误码）都算失败，按 Q9 归类（审查中-1）。"""
    with session_scope() as db:
        b = Builder(db, "f")
        u = s1["u1"]
        for _ in range(17):
            b.call(u, d(10, 2))
        b.call(u, d(10, 2), outcome="unknown", error="model.timeout")
        b.call(u, d(10, 2), outcome="ok", error="model.invalid_response")
        b.call(u, d(10, 2), outcome="ok", error="model.refused")
        b.flush()
    out = tiles(30)
    t = out["tiles"]["M29"]
    assert (t["r"]["num"], t["r"]["den"]) == (4, 22)  # 原有 1 次限流 + 超时 + 2 次不合格；共 22 次调用
    assert out["dist"]["call_fail"] == {"rate_limited": 1, "timeout": 1, "other": 2}


def test_m16_by_pair():
    """M16 按语言对：只算用过这个语言对的人（与原型一致，审查低-2）。"""
    with session_scope() as db:
        b = Builder(db, "p")
        b.record_start(REC)
        u = b.user(d(9, 2))
        v = b.video()
        ver = b.version(u, v, d(9, 3), src="ja", dst="en")
        b.job(u, v, ver, d(9, 3))
        b.usage(u, d(9, 3), gen=1)
        b.flush()
    assert tiles(30)["tiles"]["M16"]["v"] == 1
    assert tiles(30, {"pair": "ja>en"})["tiles"]["M16"]["v"] == 1
    assert tiles(30, {"pair": "en>zh-Hans"})["tiles"]["M16"]["v"] == 0


def test_midnight_boundary():
    """统计时区 0 点：昨天 23:xx 的算，今天 00:xx 的不算。"""
    with session_scope() as db:
        b = Builder(db, "m")
        b.record_start(REC)
        b.user(Y, hour=23)
        b.user(TODAY, hour=0)
        b.download(Y, hour=23, minute=59)
        b.download(TODAY, hour=0, minute=1)
        b.flush()
    t = tiles(7)["tiles"]
    assert (t["M3"]["v"], t["M1"]["v"]) == (1, 1)


def test_m5_rules():
    with session_scope() as db:
        b = Builder(db, "i")
        b.record_start(REC)
        old = b.user(d(9, 2))  # 安装之前就注册了：不算“注册”
        late = b.user(d(9, 5), hour=10)
        b.install(d(9, 5), uid=late, linked=at(d(9, 14), 9), hour=8)  # 9 天后才关联：不算
        b.install(d(9, 6), uid=old, linked=at(d(9, 6), 10))
        new = b.user(d(9, 7), hour=12)
        b.install(d(9, 7), uid=new, linked=at(d(9, 7), 13), hour=9)
        b.install(d(9, 8), kind="update")
        today_link = b.user(d(10, 15), hour=12)
        b.install(d(10, 15), uid=today_link, linked=at(TODAY, 1), hour=9)  # 不到 7×24 小时，但关联在今天：今天的记录不进入指标（审查低-4）
        b.flush()
    c = D.Ctx(data())
    r = D.m5(c, M.days_between(d(9, 1), d(9, 30)))
    assert (r["num"], r["den"]) == (1, 3)
    r = D.m5(c, [d(10, 15)])
    assert (r["num"], r["den"]) == (0, 1)


def test_reasons_mapping():
    cats = {c: M.job_reason(c) for c in job_rules.JOB_ERROR_CODES}
    assert cats["model.rate_limited"] == "rate_limited" and cats["model.auth_failed"] == "bad_key" and cats["model.quota_exceeded"] == "no_balance"
    assert cats["source.invalid"] == cats["source.track_missing"] == "platform_changed"
    assert cats["configuration.key_missing"] == cats["capture.no_audio"] == "config" and cats["translation.all_failed"] == "all_failed"
    assert cats["job.blocked_expired"] == "other" and set(cats.values()) <= set(M.JOB_REASONS)
    assert [M.call_reason(c) for c in ("model.timeout", "model.network_error", "model.invalid_response", None)] == ["timeout", "network", "other", "other"]


def test_delta_rules():
    assert M.delta(5, None) is None and M.delta(0, 0) == {"dir": "flat", "pct": 0.0} and M.delta(3, 0) is None
    assert M.delta(0, 4) == {"dir": "down", "pct": 100.0} and M.delta(100.2, 100) == {"dir": "flat", "pct": 0.0}
    assert M.bin_counts([0.5, 1, 23.9, 24, 100], (1, 24, 72)) == [1, 2, 1, 1]


# ---------------- 接口：参数、权限、当天保存、处理程序 ----------------


@pytest.fixture
def ac(app):
    with admin_client(app) as c:  # 启动应用（建默认 admin）
        super_admin(c)
        yield c


def test_api_params(ac, s1):
    assert ac.get(f"{A}/dashboard?days=30").json()["meta"]["yesterday"] == "2026-10-21"
    for q in ("days=14", "days=x"):
        assert ac.get(f"{A}/dashboard?{q}").status_code == 422
    base = f"{A}/dashboard/metric"
    assert ac.get(f"{base}/M3").json()["from"] == "2026-09-22"  # 默认最近 30 天
    bad = {
        "M99": "metric", "M30": "metric", "M3?from=2026-10-01&to=2026-10-22": "to", "M3?from=2026-10-10&to=2026-10-01": "from",
        "M3?from=2025-10-01&to=2026-10-21": "span", "M11?gran=month": "gran", "M3?dim=pair&val=x": "dim", "M3?dim=channel": "dim", "M6?tab=pair": "tab",
    }
    for path, field in bad.items():
        r = ac.get(f"{base}/{path}")
        assert r.status_code == 422 and r.json()["details"]["field"] == field, path
    assert ac.get(f"{base}/M3?from=2025-10-21&to=2026-10-21").status_code == 200  # 366 天可以
    j = ac.get(f"{base}/M20?country=JP&platform=x").json()
    assert j["type"] == "dist" and j["meta"]["defs"]["M20"]["filters"] == ["country", "platform", "source", "model"]
    # 格式不对的筛选、点选：拒绝，不现算、不保存（第十二节 中-4）
    with session_scope() as db:
        before = db.scalar(select(func.count()).select_from(DashboardCache))
    fmt = {
        "dashboard?days=7&country=zz0-not-a-country": "country", "dashboard?days=7&pair=x": "pair", "dashboard?days=7&platform=tiktok": "platform",
        "dashboard/metric/M3?country=%3Cscript%3E": "country", "dashboard/metric/M20?model=%3Cb%3E": "model", "dashboard/metric/M20?source=whatever": "source",
        "dashboard/metric/M3?dim=channel&val=%3Cx%3E": "val", "dashboard/metric/M31?dim=done&val=complete": "dim",
        "dashboard/metric/M18?source=asr": "source", "dashboard/metric/M3?model=gpt-4o-mini": "model",  # 这个指标页面上没有的条件
    }
    for path, field in fmt.items():
        r = ac.get(f"{A}/{path}")
        assert r.status_code == 422 and r.json()["details"]["field"] == field, path
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(DashboardCache)) == before
    for path in ("dashboard/metric/M3?dim=channel&val=__other", "dashboard/metric/M3?dim=channel&val=%E2%80%94", "dashboard/metric/M20?model=gpt-5.4-mini",
                 "dashboard/metric/M8?channel=o%27reilly", "dashboard/metric/M8?channel=%E5%BE%AE%E4%BF%A1%20%E6%8E%A8%E5%B9%BF", f"dashboard/metric/M8?channel={'a' * 200}.com"):
        assert ac.get(f"{A}/{path}").status_code == 200, path  # “其他”“未知”、模型名照常
    # 这个指标不按它筛的条件不参与计算、不另存一份（M1 不按语言对）
    a = ac.get(f"{base}/M1").json()
    b = ac.get(f"{base}/M1?pair=en%3Ezh-Hans").json()
    assert a["summary"] == b["summary"]
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(DashboardCache).where(DashboardCache.pkey == D._pkey({"page": "metric", "id": "M1", "view": "default"}))) == 1


def test_api_permission(app, ac, s1):
    other = make_admin(ac, "ops2", [role_id(ac, "只看用户", ["users"])], app=app)
    for path in ("/dashboard", "/dashboard/metric/M3"):
        r = other.get(f"{A}{path}")
        assert r.status_code == 403 and r.json()["code"] == "admin.forbidden"
    with session_scope() as db:
        assert db.scalar(select(AdminAuditLog).where(AdminAuditLog.action == "access_denied", AdminAuditLog.target_label == "dashboard")) is not None
    viewer = make_admin(ac, "dash1", [role_id(ac, "看板", ["dashboard"])], app=app)
    assert viewer.get(f"{A}/dashboard").status_code == 200


def test_filtered_saved_same_day_then_next_day(ac, s1, monkeypatch):
    """带筛选的：第一次打开现算并保存当天；第二天重算；以前各天的由处理程序删除。"""
    q = f"{A}/dashboard?days=30&country=CN"
    first = ac.get(q).json()
    with session_scope() as db:
        b = Builder(db, "c")
        b.download(d(10, 20), country="CN")
        b.flush()
    assert ac.get(q).json()["tiles"]["M1"]["v"] == first["tiles"]["M1"]["v"] == 3  # 同一天直接用保存的结果
    monkeypatch.setattr(D, "utcnow", lambda: NOW + timedelta(days=1))
    assert ac.get(q).json()["tiles"]["M1"]["v"] == 4  # 第二天重算（10-20 的下载算进来）
    with session_scope() as db:
        assert D.purge(db, get_settings()) == 1  # 前一天的由处理程序删除
        assert db.scalars(select(DashboardCache.asof)).all() == [TODAY]


def _build(at_utc: datetime, **kw) -> bool:
    with session_scope() as db:
        return D.build(db, get_settings(), now=at_utc, **kw)


def test_scheduled_build_daily_at_1am(ac, s1, monkeypatch):
    """每天定时计算（第十二节）：到点算好看板 7 / 30 / 90 天与每个详情页默认画面；0 点到算好之前显示上一次（写明截至日期）；
    不靠有人打开；带筛选的照常现算；只留每页最近一次。"""
    s = get_settings()
    assert s.dashboard_build_at == "01:00"
    n_views = len(s.dashboard_ranges) + len(D.DEFS)
    assert _build(NOW)  # 还没算过：算（10-22 12:00 北京时间）
    with session_scope() as db:
        st = db.get(DashboardSettings, 1)
        assert (st.built_asof, st.built_version, st.build_lease_until) == (Y, D.version(s), None)
        assert db.scalar(select(func.count()).select_from(DashboardCache).where(DashboardCache.scheduled)) == n_views
        # C6 Q10：同一批还多算常用画面（带一个筛选的首页、详情页 7 / 90 / 180 天），算作当天的结果
        n_common = db.scalar(select(func.count()).select_from(DashboardCache).where(DashboardCache.scheduled.is_(False), DashboardCache.asof == Y))
        assert n_common == len(D.common_views(D.load(db, s)))
    assert not _build(NOW)  # 今天已算过
    with session_scope() as db:
        b = Builder(db, "c")
        b.download(d(10, 21), country="CN")
        b.flush()
    home = ac.get(f"{A}/dashboard?days=30").json()
    assert home["tiles"]["M1"]["v"] == 4 and home["meta"]["build_at"] == "01:00"  # 用定时算好的，今天不再变
    assert ac.get(f"{A}/dashboard/metric/M1").json()["summary"]["v"] == 4  # 详情页默认画面同一批算好，数对得上
    # 第二天 00:30（北京时间）：还没到点，不算；看板显示上一次（截至前天），带筛选的现算到昨天
    night = datetime(2026, 10, 22, 16, 30, tzinfo=timezone.utc)
    monkeypatch.setattr(D, "utcnow", lambda: night)
    assert not _build(night)
    home = ac.get(f"{A}/dashboard?days=30").json()
    assert (home["meta"]["yesterday"], home["tiles"]["M1"]["v"]) == ("2026-10-21", 4)
    assert ac.get(f"{A}/dashboard?days=30&country=CN").json()["meta"]["yesterday"] == "2026-10-22"
    # 01:00 到点：处理程序自己算（没人打开也算）；之后看板截至昨天，10-21 的下载算进来
    one = datetime(2026, 10, 22, 17, 0, tzinfo=timezone.utc)
    monkeypatch.setattr(D, "utcnow", lambda: one)
    assert _build(one)
    home = ac.get(f"{A}/dashboard?days=30").json()
    assert (home["meta"]["yesterday"], home["tiles"]["M1"]["v"]) == ("2026-10-22", 5)
    with session_scope() as db:
        assert D.purge(db, s) == n_views + n_common  # 定时算的只留每页最近一次；前一天多算的常用画面删掉（带筛选的那份是今天的，保留）
        assert db.scalar(select(func.count()).select_from(DashboardCache).where(DashboardCache.scheduled)) == n_views


def test_scheduled_build_after_upgrade_lease_and_stop(ac, s1, monkeypatch):
    """升级后（算法版本变了）不等到点立刻重算、旧版本的结果不再用；几台处理程序只有一台算；要停止时整批放弃。"""
    s = get_settings()
    assert _build(NOW)
    night = datetime(2026, 10, 22, 16, 30, tzinfo=timezone.utc)  # 00:30，没到点
    monkeypatch.setattr(D, "utcnow", lambda: night)
    monkeypatch.setattr(D, "version", lambda settings: "v-new")
    assert ac.get(f"{A}/dashboard?days=30").json()["meta"]["yesterday"] == "2026-10-22"  # 没有新版本的结果：现算，不用旧版本的
    # 另一台处理程序正在算：这台不算
    with session_scope() as db:
        db.get(DashboardSettings, 1).build_lease_until = datetime(2099, 1, 1, tzinfo=timezone.utc)
    assert not _build(night)
    with session_scope() as db:
        db.get(DashboardSettings, 1).build_lease_until = None
    # 要停止：整批放弃，不记“已算”，放开占用
    with pytest.raises(D.BuildStopped):
        _build(night, halt=lambda: True)
    with session_scope() as db:
        st = db.get(DashboardSettings, 1)
        assert st.built_version != "v-new" and st.build_lease_until is None
    assert _build(night)  # 版本变了：没到点也立刻算
    with session_scope() as db:
        assert db.get(DashboardSettings, 1).built_version == "v-new"
        assert D.purge(db, s) > 0  # 旧版本的结果删除
        assert set(db.scalars(select(DashboardCache.version))) == {"v-new"}


def test_worker_status(ac, s1):
    assert ac.get(f"{A}/dashboard").json()["worker"]["state"] == "none"
    # 报到时间由数据库记、按数据库时间比（C6 审查中-1）：造数据也按数据库时间（本文件把看板的本机时间固定在 10-22，与此无关）
    with session_scope() as db:
        db.add(WorkerHeartbeat(worker_id="w1", host="h", started_at=NOW, seen_at=text("clock_timestamp() - interval '3 seconds'")))
    w = ac.get(f"{A}/dashboard").json()["worker"]
    assert (w["state"], round(w["ago_s"]), w["every_s"], w["dead_s"]) == ("ok", 3, 5.0, 30.0)  # 按实际配置（Q7）
    with session_scope() as db:
        db.execute(update(WorkerHeartbeat).where(WorkerHeartbeat.worker_id == "w1").values(seen_at=text("clock_timestamp() - interval '4 minutes'")))
    assert ac.get(f"{A}/dashboard").json()["worker"]["state"] == "bad"  # 每次现读，不用保存的结果


# ---------------- 记录开始日（Q1） ----------------


def test_migration_record_start(tmp_path):
    db = "vco_test_mig_f188"
    url = f"postgresql+psycopg://vco:vco-dev-only@127.0.0.1:5432/{db}"
    subprocess.run(["dropdb", "--if-exists", db], check=True)
    subprocess.run(["createdb", "-O", "vco", db], check=True)
    env = {**os.environ, "VCO_DATABASE_URL": url, "VCO_RELEASE_DIR": str(tmp_path / "rel")}
    psql = lambda q: subprocess.run(["psql", "-d", db, "-v", "ON_ERROR_STOP=1", "-Atc", q], check=True, capture_output=True, text=True).stdout.strip()  # noqa: E731
    alembic = lambda *a: subprocess.run([sys.executable, "-m", "alembic", *a], cwd=ROOT, env=env, check=True, capture_output=True)  # noqa: E731
    try:
        alembic("upgrade", "head")
        today_bj = datetime.now(timezone.utc).astimezone(__import__("zoneinfo").ZoneInfo(get_settings().stats_timezone)).date()
        assert psql("select record_start from dashboard_settings") == today_bj.isoformat()  # 一条新记录都没有：迁移当天
        alembic("downgrade", "c6e8a0b2d4f7")
        assert psql("select count(*) from information_schema.tables where table_name in ('dashboard_settings', 'dashboard_cache')") == "0"
        psql("insert into users (id, preferences) values ('u1', '{}'); insert into daily_usage (user_id, day, generations) values ('u1', '2026-09-03', 1);"
             "insert into extension_downloads (created_at) values ('2026-08-30 20:00+00')")  # 北京时间 08-31 04:00
        alembic("upgrade", "head")
        assert psql("select record_start from dashboard_settings") == "2026-08-31"  # 新记录里最早的一天（按统计时区）
    finally:
        subprocess.run(["dropdb", "--if-exists", db], check=False)


# ---------------- 速度（第五节：2,000 个用户 × 90 天，首页 3 秒内；10.3：× 365 天，详情页 5 秒内、再次打开 1 秒内） ----------------


def test_performance_home_2000_users_90_days(monkeypatch):
    monkeypatch.setattr("tests.dashboard_data.today", lambda: TODAY)
    with session_scope() as db:
        seed(db, "normal", users=2000, days=90, rec_days=45)
    s = get_settings()
    with session_scope() as db:
        t0 = time.time()
        D.dashboard(D.load(db, s), 90, {"country": "CN"})  # 带筛选的组合第一次打开要现算
        first = time.time() - t0
    print(f"dashboard 90d first {first:.2f}s")
    assert first < 3


def test_performance_detail_2000_users_365_days(monkeypatch):
    monkeypatch.setattr("tests.dashboard_data.today", lambda: TODAY)
    with session_scope() as db:
        seed(db, "normal", users=2000, days=365, rec_days=180)
    s = get_settings()
    with session_scope() as db:
        dt = D.load(db, s)
        worst = 0.0
        for k in ("M3", "M10", "M17", "M20", "M22", "M23", "M27", "M28", "M13"):
            t1 = time.time()
            D.detail(dt, k, D.check_detail(s, k, Y - timedelta(days=364), Y, None, {}, None, None, None))
            worst = max(worst, time.time() - t1)
    with session_scope() as db:
        t0 = time.time()
        assert D.build(db, s)  # 每天定时计算一整批（看板 3 个范围 + 每个详情页默认画面）
        whole = time.time() - t0
    with session_scope() as db:
        t0 = time.time()
        D.cached(db, s, {"page": "dashboard", "days": 90}, lambda data: {}, scheduled=True)  # 再次打开：直接用算好的
        again = time.time() - t0
    print(f"detail 365d worst {worst:.2f}s; daily build {whole:.1f}s; open again {again:.3f}s")
    assert worst < 5 and again < 1


# ---------------- C3（PLAN-015-v1-C3）：人工字幕已处理时长按已翻译比例（R-P2-3）、自建服务算 0 元（ISS-158） ----------------


@pytest.fixture
def c3():
    with session_scope() as db:
        b = Builder(db, "c")
        b.record_start(REC)
        u = b.user(d(10, 1), country="CN", ui="zh", first_gen=at(d(10, 1), 13))
        va, vb = b.video("youtube", 600), b.video("youtube", 600)
        half = b.version(u, va, d(10, 5), source_type="human_caption", status="partial", cues=4, translated=2, model="gpt-4o-mini")
        local = b.version(u, vb, d(10, 5), source_type="human_caption", status="complete", cues=4, translated=4, model="local-whisper-job")
        jh = b.job(u, va, half, d(10, 5), status="cancelled", source_path="human_caption")
        jl = b.job(u, vb, local, d(10, 5), status="completed", source_path="human_caption")
        b.call(u, d(10, 5), job=jh, model="gpt-4o-mini", tokens_in=1_000_000)
        b.call(u, d(10, 5), job=jl, model="large-v3", host="10.0.0.2", op="asr", protocol="whisperx", tokens_in=0)  # 自建服务
        b.flush()
    return {"half": half, "local": local}


def test_c3_caption_processed_is_translated_share_same_as_library(c3):
    with session_scope() as db:
        dt = D.load(db, get_settings())
        assert dt.processed_ms([c3["half"]])[c3["half"]] == 300_000  # 10 分钟、翻了一半
        for v in db.scalars(select(SubtitleVersion)):
            cov, _, _ = version_coverage(db, v, db.get(Video, v.video_id).duration_ms)
            assert dt.processed_ms([v.id])[v.id] == int(cov.processed_ms or 0)


def test_c3_self_hosted_costs_zero_not_unpriced(c3):
    out = tiles(30)
    assert out["dist"]["no_price"] is False
    assert out["tiles"]["M27"]["r"]["extra"]["no_price"] is False
    assert out["dist"]["providers"] == {"OpenAI": pytest.approx(0.15)}  # 自建不列进服务商分布（不出现“—”0 元一项）
    models = {m["model"]: m for m in out["dist"]["models"]}
    assert models["local-whisper-job"]["priced"] is True and models["local-whisper-job"]["per_hour"] == 0
    assert models["gpt-4o-mini"]["per_hour"] == pytest.approx(0.15 / (300 / 3600))  # 时长按翻了的一半算
