"""ISS-138 剩下的部分：费用分三类显示（PLAN-015-v1-A3b 第六节 2，C1–C9）。

已确认收费（ok）进用量与参考花费 / 估算费用；可能收费（unknown）单独给次数、能算出的约数金额、算不出的次数，不计入；
确认未收费（error）只在后台给次数。字幕详情、后台用户管理、用量与费用、数据看板四处同一处规则（vco/app/usage.py）。
价格按测试库的价格表：gpt-5.4-mini 输入 0.75 / 输出 4.5 美元每百万 token，whisper-1 每分钟 0.006 美元。
"""

from __future__ import annotations

import json
from datetime import date, datetime, timezone
from pathlib import Path

import pytest

from tests.admin_helpers import admin_client, super_admin
from tests.conftest import login, new_client
from tests.dashboard_data import Builder
from tests.test_f10_9 import CUES, _job_of, _rec, _usage
from tests.test_library import _seed, _uid
from vco.app import admin_usage, admin_users
from vco.app import dashboard as D
from vco.config import get_settings
from vco.db import session_scope

A = "/api/v1/admin"
NOW = datetime(2026, 10, 22, 4, 0, tzinfo=timezone.utc)  # 北京时间 10-22 12:00；看板只到昨天 10-21
AT = datetime(2026, 10, 20, 4, 0, tzinfo=timezone.utc)  # 记录都在 10-20：本月、最近 7 天、看板最近 7 天里
CONTRACT = Path(__file__).resolve().parents[3] / "packages" / "contracts" / "src" / "openapi.json"


def mini(tin, tout):
    return (tin * 0.75 + tout * 4.5) / 1e6


def w1(ms):
    return ms / 60_000 * 0.006


@pytest.fixture(autouse=True)
def clock(monkeypatch):
    for mod in (admin_users, admin_usage, D):
        monkeypatch.setattr(mod, "utcnow", lambda: NOW)


@pytest.fixture
def adm(app):
    with admin_client(app) as c:
        super_admin(c)
        yield c


def _mine(client):
    login(client)
    me = _uid(client)
    item, ver = _seed(me, kind="asr", cues=CUES)
    return me, item, _job_of(ver)


# ---------------- 字幕详情“用了多少”（C1–C6） ----------------


def test_c1_maybe_asr_not_in_total_but_listed_with_amount(client):
    me, item, j = _mine(client)
    _rec(me, j, op="asr", model="whisper-1", ms=60_000)
    _rec(me, j, op="asr", model="whisper-1", ms=30_000, outcome="unknown")
    u = _usage(client, item)
    (row,) = u["rows"]
    assert row["audio_ms"] == 60_000 and row["usd"] == pytest.approx(w1(60_000))
    assert u["usd_total"] == pytest.approx(w1(60_000))
    m = u["maybe"]
    assert (m["calls"], m["no_usage"], m["no_price"]) == (1, 0, 0) and m["usd"] == pytest.approx(w1(30_000))
    assert m["prices"] == [{"purpose": "asr", "model": "whisper-1", "price": {"usd_in": None, "usd_out": None, "usd_minute": 0.006, "min_seconds": 0}}]


def test_c2_maybe_translation_without_tokens_is_usage_unknown(client):
    me, item, j = _mine(client)
    _rec(me, j, tin=1_000_000, tout=100_000)
    _rec(me, j, outcome="unknown")  # 没拿到回答：没有 token 数
    u = _usage(client, item)
    assert u["rows"][0]["tokens_in"] == 1_000_000 and u["usd_total"] == pytest.approx(mini(1_000_000, 100_000))
    assert u["maybe"] == {"calls": 1, "usd": None, "no_usage": 1, "no_price": 0, "prices": []}


def test_c3_only_maybe_has_no_zero_total(client):
    me, item, j = _mine(client)
    _rec(me, j, op="asr", model="whisper-1", ms=4_200, outcome="unknown")
    _rec(me, j, op="asr", model="whisper-1", ms=3_700, outcome="unknown")
    u = _usage(client, item)
    assert u["state"] == "detail" and u["rows"] == [] and u["usd_total"] is None and u["has_unpriced"] is False
    assert u["maybe"]["calls"] == 2 and u["maybe"]["usd"] == pytest.approx(w1(7_900))
    assert [p["model"] for p in u["maybe"]["prices"]] == ["whisper-1"]


def test_c4_c5_error_and_capability_test_not_on_site(client):
    me, item, j = _mine(client)
    _rec(me, j, tin=10, tout=10)
    _rec(me, j, tin=99, tout=99, outcome="error")
    _rec(me, None, op="capability_test", tin=99, tout=99, outcome="unknown")
    _rec(me, None, op="capability_test", tin=99, tout=99, outcome="error")
    u = _usage(client, item)
    assert u["rows"][0]["tokens_in"] == 10 and u["maybe"]["calls"] == 0
    assert "free" not in json.dumps(u)  # 确认未收费不在网站给（Q3）


def test_c4_only_error_is_like_no_record(client):
    me, item, j = _mine(client)
    _rec(me, j, tin=99, tout=99, outcome="error")
    assert _usage(client, item)["state"] == "none"  # 有句子、没有收费或可能收费的记录


def test_c6_no_price_self_hosted_shared_simulated(client, app):
    me, item, j = _mine(client)
    _rec(me, j, tin=100, tout=100)
    _rec(me, j, model="qwen3-local", host="llm.example.com", tin=700, tout=500, outcome="unknown")  # 没有参考价格
    _rec(me, j, op="asr", model="whisperx", host="x.example.com", protocol="whisperx", ms=5_000, outcome="unknown")  # 自建：不会被收费
    m = _usage(client, item)["maybe"]
    assert (m["calls"], m["usd"], m["no_usage"], m["no_price"], m["prices"]) == (1, None, 0, 1, [])
    # 来自共享：不显示所有者的用量，可能收费也不给
    other = new_client(app)
    login(other, "other@example.com")
    shared, _ = _seed(_uid(other), cues=CUES, grant_from=me)
    u = _usage(other, shared)
    assert u["state"] == "shared" and u["maybe"]["calls"] == 0
    # 模拟生成：不变（“没有记录”）
    with session_scope() as db:
        from vco.models import LibraryItem, SubtitleVersion

        db.get(SubtitleVersion, db.get(LibraryItem, item).subtitle_version_id).generation_metadata = {"simulated": True}
    u = _usage(client, item)
    assert u["state"] == "none" and u["maybe"]["calls"] == 0


# ---------------- 四处一致（C4、C5、C7） ----------------


@pytest.fixture
def mixed(app):
    """同一个人、同一份字幕：已确认收费 3 次、可能收费 4 次（识别 2 次有金额、翻译 1 次用量不明、没有价格 1 次）、确认未收费 2 次，测试连接 2 次。"""
    web = new_client(app)
    login(web, "mixed@example.com")
    me = _uid(web)
    item, ver = _seed(me, kind="asr", cues=CUES)
    j = _job_of(ver)
    with session_scope() as db:
        b = Builder(db, "c7")
        b.record_start(date(2026, 9, 1))
        b.flush()
    _rec(me, j, tin=1_000_000, tout=100_000, at=AT)
    _rec(me, j, op="asr", model="whisper-1", ms=60_000, at=AT)
    _rec(me, j, tin=500_000, tout=0, at=AT)
    _rec(me, j, op="asr", model="whisper-1", ms=30_000, outcome="unknown", at=AT)
    _rec(me, j, op="asr", model="whisper-1", ms=12_000, outcome="unknown", at=AT)
    _rec(me, j, outcome="unknown", at=AT)
    _rec(me, j, model="qwen3-local", host="llm.example.com", outcome="unknown", at=AT)
    _rec(me, j, outcome="error", at=AT)
    _rec(me, j, op="asr", model="whisper-1", outcome="error", at=AT)
    _rec(me, None, op="capability_test", tin=9, tout=9, outcome="unknown", at=AT)
    _rec(me, None, op="capability_test", tin=9, tout=9, outcome="error", at=AT)
    return {"web": web, "me": me, "item": item, "charged": mini(1_500_000, 100_000) + w1(60_000), "maybe_usd": w1(42_000)}


def _maybe_ok(m, want_usd):
    assert (m["calls"], m["no_usage"], m["no_price"]) == (4, 1, 1) and m["usd"] == pytest.approx(want_usd)


def test_c7_four_places_agree(mixed, adm):
    want, want_maybe = mixed["charged"], mixed["maybe_usd"]
    # 字幕详情
    u = _usage(mixed["web"], mixed["item"])
    assert u["usd_total"] == pytest.approx(want)
    _maybe_ok(u["maybe"], want_maybe)
    # 用户管理：列表与详情
    row = next(x for x in adm.get(f"{A}/users").json()["items"] if x["id"] == mixed["me"])
    assert row["month_calls"] == 3 and row["month_usd"] == pytest.approx(want) and row["month_free"] == 2
    _maybe_ok(row["month_maybe"], want_maybe)
    d = adm.get(f"{A}/users/{mixed['me']}").json()["user"]
    assert (d["month_calls"], d["month_free"]) == (3, 2) and d["month_usd"] == pytest.approx(want)
    _maybe_ok(d["month_maybe"], want_maybe)
    # 用量与费用：三种汇总，合计与各行相加都一样
    for by in ("day", "user", "model"):
        r = adm.get(f"{A}/usage/report", params={"days": 7, "by": by}).json()
        tot = r["total"]
        assert (tot["calls"], tot["tokens_in"], tot["tokens_out"], tot["audio_ms"], tot["free"]) == (3, 1_500_000, 100_000, 60_000, 2), by
        assert tot["usd"] == pytest.approx(want)
        _maybe_ok(tot["maybe"], want_maybe)
        rows = r["rows"]
        assert sum(x["maybe"]["calls"] for x in rows) == 4 and sum(x["free"] for x in rows) == 2
        assert sum(x["maybe"]["usd"] or 0 for x in rows) == pytest.approx(want_maybe)
        assert sum(x["maybe"]["no_usage"] + x["maybe"]["no_price"] for x in rows) == 2
    models = {(x["purpose"], x["model"]): x for x in adm.get(f"{A}/usage/report", params={"days": 7, "by": "model"}).json()["rows"]}
    assert models[("asr", "whisper-1")]["calls"] == 1 and models[("asr", "whisper-1")]["maybe"]["calls"] == 2 and models[("asr", "whisper-1")]["free"] == 1
    assert models[("translate", "qwen3-local")]["calls"] == 0 and models[("translate", "qwen3-local")]["maybe"]["no_price"] == 1
    # 数据看板：M27 只算已确认收费，可能收费另给；M28 只算已确认收费
    with session_scope() as db:
        out = D.dashboard(D.load(db, get_settings()), 7, {})
    m27 = out["tiles"]["M27"]
    assert m27["v"] == pytest.approx(want) and out["dist"]["providers"] == {"OpenAI": pytest.approx(want)}
    _maybe_ok(m27["r"]["extra"]["maybe"], want_maybe)
    with session_scope() as db:
        det = D.detail(D.load(db, get_settings()), "M27", D.check_detail(get_settings(), "M27", date(2026, 10, 15), date(2026, 10, 21), None, {}, None, None, None))
    assert det["summary"]["v"] == pytest.approx(want)
    _maybe_ok(det["summary"]["r"]["extra"]["maybe"], want_maybe)


def test_c7_m28_counts_only_charged(app):
    """M28：同一个任务的可能收费调用不进费用。"""
    with session_scope() as db:
        b = Builder(db, "m28")
        b.record_start(date(2026, 9, 1))
        u = b.user(date(2026, 10, 1))
        v = b.video("youtube", 600)
        ver = b.version(u, v, date(2026, 10, 20), cues=2, translated=2)
        jid = b.job(u, v, ver, date(2026, 10, 20), status="completed")
        b.call(u, date(2026, 10, 20), job=jid, model="gpt-4o-mini", tokens_in=1_000_000)
        b.call(u, date(2026, 10, 20), job=jid, model="gpt-4o-mini", tokens_in=1_000_000, outcome="unknown")
        b.flush()
    with session_scope() as db:
        out = D.dashboard(D.load(db, get_settings()), 7, {})
    (m,) = out["dist"]["models"]
    assert m["cost"] == pytest.approx(0.15)  # gpt-4o-mini 输入 0.15 / 百万；可能收费那一次不算
    assert out["tiles"]["M27"]["v"] == pytest.approx(0.15) and out["tiles"]["M27"]["r"]["extra"]["maybe"]["calls"] == 1


def test_c4_admin_free_and_no_maybe_zero(app, adm):
    web = new_client(app)
    login(web, "free@example.com")
    me = _uid(web)
    _rec(me, None, tin=10, tout=10, outcome="error", at=AT)
    row = next(x for x in adm.get(f"{A}/users").json()["items"] if x["id"] == me)
    assert (row["month_calls"], row["month_usd"], row["month_free"]) == (0, None, 1)
    assert row["month_maybe"] == {"calls": 0, "usd": None, "no_usage": 0, "no_price": 0}
    tot = adm.get(f"{A}/usage/report", params={"days": 7, "by": "day"}).json()["total"]
    assert (tot["calls"], tot["free"], tot["maybe"]["calls"]) == (0, 1, 0)


def test_c6_self_hosted_unknown_is_not_charged_in_admin(app, adm):
    web = new_client(app)
    login(web, "self@example.com")
    me = _uid(web)
    _rec(me, None, op="asr", model="whisperx", host="x.example.com", protocol="whisperx", ms=5_000, outcome="unknown", at=AT)
    row = next(x for x in adm.get(f"{A}/users").json()["items"] if x["id"] == me)
    assert (row["month_calls"], row["month_maybe"]["calls"], row["month_free"]) == (0, 0, 1)


# ---------------- 看板算法版本、契约（C8、C9） ----------------


def test_c8_dashboard_recomputes_when_cost_rules_change(monkeypatch):
    assert "app/usage.py" in D._ALGO_FILES
    s = get_settings()
    before = D.version(s)
    monkeypatch.setattr(D, "_code_hash", lambda: b"changed")
    assert D.version(s) != before


def test_c9_contract_has_new_fields():
    spec = json.loads(CONTRACT.read_text())["components"]["schemas"]
    assert set(spec["CostMaybe"]["properties"]) == {"calls", "usd", "no_usage", "no_price"}
    assert "maybe" in spec["VersionUsage"]["required"] and "prices" in spec["UsageMaybe"]["properties"]
    assert {"month_maybe", "month_free"} <= set(spec["EndUserRow"]["required"])
    assert {"maybe", "free"} <= set(spec["AdminUsageTotal"]["required"])
    for name in ("VersionUsage", "EndUserRow", "AdminUsageTotal"):  # 名称不变的字段含义改了，写在说明里
        assert "只算已确认收费" in spec[name].get("description", ""), name


def test_review_rows_with_no_charged_calls_listed_after(app, adm):
    """审查低 1、用户决定“都列出来”：只有可能收费或未收费的人也列出，收费调用为 0 的排后面，彼此按这两类次数多的在前；各行相加 = 合计。
    编号随机：让编号较大的那个次数多，旧排法（只按收费调用与编号）一定排反（复核低 2）。"""
    ids = {}
    for email in ("paid@example.com", "zero-a@example.com", "zero-b@example.com"):
        web = new_client(app)
        login(web, email)
        ids[email] = _uid(web)
    lo, hi = sorted(["zero-a@example.com", "zero-b@example.com"], key=lambda e: ids[e])
    _rec(ids["paid@example.com"], None, tin=10, tout=10, at=AT)
    _rec(ids[hi], None, outcome="unknown", at=AT)
    _rec(ids[hi], None, op="asr", model="whisper-1", ms=1_000, outcome="unknown", at=AT)
    _rec(ids[lo], None, outcome="error", at=AT)
    r = adm.get(f"{A}/usage/report", params={"days": 7, "by": "user"}).json()
    assert [x["label"] for x in r["rows"]] == ["paid@example.com", hi, lo]
    assert r["row_count"] == 3 and sum(x["maybe"]["calls"] for x in r["rows"]) == r["total"]["maybe"]["calls"] == 2
    assert sum(x["free"] for x in r["rows"]) == r["total"]["free"] == 1
