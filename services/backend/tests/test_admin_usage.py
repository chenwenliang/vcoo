"""F18.5 用量与费用（PLAN-010-v1-F18.5）：用量汇总（按天 / 用户 / 模型，统计时区分天，与逐条计算一致）、价格表查看、编辑（从今天起，Q1）、
已排定新价格、新增 / 删除价格（Q3）、改汇率（Q2）、从官网获取（固定读法、只列有变化的、异常不能保存、部分 / 全部失败、官网上没找到 Q4、
Google 已排定 Q5、签名核对）、两人同时改、权限、操作记录、迁移升降。官网页面用 2026-10-22 保存的样本（tests/fixtures/price_pages），不联网。"""

from __future__ import annotations

import gzip
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import httpx
import pytest
from sqlalchemy import func, select

from tests.admin_helpers import admin_client, make_admin, role_id, super_admin
from tests.conftest import login
from tests.test_f10_9 import CUES, _job_of, _rec, _usage
from tests.test_library import _seed, _uid
from vco.adapters import price_pages
from vco.app import admin_usage, prices
from vco.config import Settings, get_settings
from vco.db import session_scope
from vco.domain import pricing
from vco.models import AdminAuditLog, Price, PricePeriod, User

A = "/api/v1/admin"
PAGES = Path(__file__).parent / "fixtures" / "price_pages"
HOSTS = {"developers.openai.com": "openai", "ai.google.dev": "google", "platform.claude.com": "anthropic", "console.groq.com": "groq"}
OPENAI, GROQ, GOOGLE = "api.openai.com", "api.groq.com", "generativelanguage.googleapis.com"
NOW = datetime(2026, 10, 22, 4, 0, tzinfo=timezone.utc)  # 北京时间 10-22 12:00


def _page(name: str) -> str:
    return gzip.decompress((PAGES / f"{name}.html.gz").read_bytes()).decode("utf-8")


@pytest.fixture(autouse=True)
def clock(monkeypatch):
    """“今天”固定为 2026-10-22（汇总的最近 N 天、改价格从今天起都按它）。"""
    state = {"now": NOW}
    monkeypatch.setattr(admin_usage, "utcnow", lambda: state["now"])
    monkeypatch.setattr(prices, "utcnow", lambda: state["now"])
    return state


@pytest.fixture
def pages(monkeypatch):
    """官网价格页换成本机样本；改 edits[名字] 可以改写页面、status[名字] 让它出错。"""
    state = {"edits": {}, "status": {}, "redirect": {}, "hits": []}

    def handler(req: httpx.Request) -> httpx.Response:
        name = HOSTS.get(req.url.host)
        state["hits"].append(name)
        if name is None:
            return httpx.Response(404)
        if name in state["redirect"] and str(req.url) != state["redirect"][name]:  # 跳过去的那个地址照常给页面
            return httpx.Response(302, headers={"location": state["redirect"][name]})
        if name in state["status"]:
            st = state["status"][name]
            if st == "timeout":
                raise httpx.ReadTimeout("slow", request=req)
            return httpx.Response(st)
        body = _page(name)
        for old, new in state["edits"].get(name, []):
            if old not in body:  # OpenAI 页面组件数据里的引号写成 &quot;
                old, new = old.replace('"', "&quot;"), new.replace('"', "&quot;")
            assert old in body, old
            body = body.replace(old, new)
        return httpx.Response(200, text=body, headers={"content-type": "text/html; charset=utf-8"})

    monkeypatch.setattr(prices, "_transport", httpx.MockTransport(handler))
    return state


@pytest.fixture
def adm(app):
    with admin_client(app) as c:
        super_admin(c)
        yield c


def _audit(action: str) -> list[AdminAuditLog]:
    with session_scope() as db:
        return list(db.scalars(select(AdminAuditLog).where(AdminAuditLog.action == action).order_by(AdminAuditLog.id)))


def _table(adm) -> dict:
    r = adm.get(f"{A}/prices")
    assert r.status_code == 200, r.text
    return r.json()


def _item(t: dict, model: str, provider: str | None = None) -> dict:
    return next(x for p in t["providers"] if provider in (None, p["name"]) for x in p["prices"] if x["model"] == model)


def _user(email: str) -> str:
    from vco.ids import new_id

    with session_scope() as db:
        uid = new_id("usr")
        db.add(User(id=uid, email=email))
    return uid


def _report(adm, days=30, by="day", page=1) -> dict:
    r = adm.get(f"{A}/usage/report", params={"days": days, "by": by, "page": page})
    assert r.status_code == 200, r.text
    return r.json()


def _cost(op, host, model, tin=None, tout=None, ms=None, at=NOW) -> float:
    with session_scope() as db:
        t = prices.table(db)
    return pricing.cost_usd(pricing.price_at(t, op, host, model, at), tin, tout, ms)


# ---------------- 用量汇总 ----------------


def test_report_empty_range_lists_every_day_with_zero(adm):
    r = _report(adm, days=7)
    assert r["total"] == {"calls": 0, "tokens_in": 0, "tokens_out": 0, "audio_ms": 0, "usd": None, "has_unpriced": False, "maybe": {"calls": 0, "usd": None, "no_usage": 0, "no_price": 0}, "free": 0}
    assert [x["label"] for x in r["rows"]] == [(date(2026, 10, 22) - timedelta(days=i)).isoformat() for i in range(7)]
    assert r["first_day"] == "2026-10-16" and r["last_day"] == "2026-10-22" and r["stats_timezone"] == "Asia/Shanghai"
    assert r["usd_to_cny"] == 6.6927 and r["rates_date"] == "2026-10-14"


def test_report_counts_like_detail_page_and_totals_equal_rows(adm):
    """成功的算；结果不明另给可能收费、失败另给未收费次数（A3b 改写）；测试连接不算；没有价格的只计次数；三种汇总方式的合计都等于逐条计算。"""
    a, b = _user("a@example.com"), _user("b@example.com")
    at = NOW - timedelta(hours=2)
    _rec(a, None, tin=1_000_000, tout=100_000, at=at)
    _rec(a, None, op="asr", model="whisper-large-v3-turbo", host=GROQ, ms=3_000, at=at)  # 不足 10 秒按 10 秒
    _rec(b, None, tin=10, tout=10, outcome="unknown", at=at)  # 可能收费：不算进次数与用量
    _rec(b, None, tin=99, tout=99, outcome="error", at=at)  # 失败：只记未收费次数
    _rec(b, None, op="capability_test", tin=99, tout=99, at=at)  # 测试连接：不算
    _rec(b, None, model="qwen3-local", host="llm.example.com", tin=700, tout=500, at=at)  # 没有价格
    _rec(b, None, op="asr", model="whisperx", host="x.trycloudflare.com", protocol="whisperx", ms=60_000, at=at)  # 自建
    want = _cost("translate", OPENAI, "gpt-5.4-mini", 1_000_000, 100_000) + _cost("asr", GROQ, "whisper-large-v3-turbo", ms=3_000)
    assert _cost("asr", GROQ, "whisper-large-v3-turbo", ms=3_000) == pytest.approx(10 / 3600 * 0.04)
    for by in ("day", "user", "model"):
        r = _report(adm, by=by)
        tot = r["total"]
        assert tot["calls"] == 4 and tot["tokens_in"] == 1_000_700 and tot["tokens_out"] == 100_500 and tot["audio_ms"] == 63_000
        assert tot["usd"] == pytest.approx(want) and tot["has_unpriced"] is True
        assert tot["maybe"]["calls"] == 1 and tot["maybe"]["usd"] == pytest.approx(_cost("translate", OPENAI, "gpt-5.4-mini", 10, 10)) and tot["free"] == 1
        assert sum(x["calls"] for x in r["rows"]) == 4
        assert sum(x["usd"] or 0 for x in r["rows"]) == pytest.approx(want)
    users = _report(adm, by="user")["rows"]
    assert {x["label"]: (x["calls"], x["maybe"]["calls"], x["free"]) for x in users} == {"b@example.com": (2, 1, 1), "a@example.com": (2, 0, 0)}
    models = {(x["purpose"], x["model"]): x for x in _report(adm, by="model")["rows"]}
    assert models[("translate", "gpt-5.4-mini")]["provider"] == "OpenAI" and models[("translate", "gpt-5.4-mini")]["calls"] == 1
    assert models[("translate", "gpt-5.4-mini")]["maybe"]["calls"] == 1 and models[("translate", "gpt-5.4-mini")]["free"] == 1
    assert models[("translate", "qwen3-local")]["usd"] is None and models[("translate", "qwen3-local")]["provider"] is None
    sh = models[("asr", "whisperx")]
    assert sh["self_hosted"] is True and sh["usd"] == 0 and not sh["has_unpriced"] and sh["audio_ms"] == 60_000  # 自建算 0 元（ISS-158，C3 Q7）
    assert models[("asr", "whisper-large-v3-turbo")]["provider"] == "Groq"
    assert models[("translate", "qwen3-local")]["host"] == "llm.example.com"  # 没有价格的那一行写地址域名（审查低-7）


def test_report_days_follow_stats_timezone_and_range(adm):
    u = _user("tz@example.com")
    _rec(u, None, tin=1, tout=1, at=datetime(2026, 10, 21, 16, 30, tzinfo=timezone.utc))  # 北京时间 10-22 00:30
    _rec(u, None, tin=1, tout=1, at=datetime(2026, 10, 21, 15, 30, tzinfo=timezone.utc))  # 北京时间 10-21 23:30
    _rec(u, None, tin=1, tout=1, at=datetime(2026, 10, 15, 15, 59, tzinfo=timezone.utc))  # 北京时间 10-15 23:59：7 天范围外
    _rec(u, None, tin=1, tout=1, at=datetime(2026, 10, 15, 16, 0, tzinfo=timezone.utc))  # 北京时间 10-16 00:00：范围第一天
    days = {x["label"]: x["calls"] for x in _report(adm, days=7)["rows"]}
    assert days["2026-10-22"] == 1 and days["2026-10-21"] == 1 and days["2026-10-16"] == 1 and "2026-10-15" not in days
    assert _report(adm, days=7)["total"]["calls"] == 3 and _report(adm, days=30)["total"]["calls"] == 4


def test_report_uses_price_of_the_call_day(adm, clock):
    """跨价格分段日：2026-12-31 的调用按旧价，2027-01-01 的按新价（Gemini 3.8 Flash）。"""
    clock["now"] = datetime(2027, 1, 5, 4, tzinfo=timezone.utc)
    u = _user("g@example.com")
    _rec(u, None, model="gemini-3.8-flash", host=GOOGLE, tin=1_000_000, tout=0, at=datetime(2026, 12, 31, 12, tzinfo=timezone.utc))
    _rec(u, None, model="gemini-3.8-flash", host=GOOGLE, tin=1_000_000, tout=0, at=datetime(2027, 1, 1, 12, tzinfo=timezone.utc))
    assert _report(adm, days=7)["total"]["usd"] == pytest.approx(0.75 + 1.5)


def test_report_by_user_pages_of_15(adm):
    for i in range(17):
        u = _user(f"p{i:02d}@example.com")
        for _ in range(i + 1):
            _rec(u, None, tin=1, tout=1, at=NOW - timedelta(minutes=5))
    r1, r2 = _report(adm, by="user"), _report(adm, by="user", page=2)
    assert r1["pages"] == 2 and r1["row_count"] == 17 and len(r1["rows"]) == 15 and len(r2["rows"]) == 2
    assert r1["rows"][0]["label"] == "p16@example.com" and r2["rows"][-1]["label"] == "p00@example.com"
    assert _report(adm, by="user", page=9)["page"] == 2  # 超出最后一页：给最后一页


def test_report_rejects_other_ranges(adm):
    r = adm.get(f"{A}/usage/report", params={"days": 14})
    assert r.status_code == 422 and r.json()["details"] == {"field": "days"}
    assert adm.get(f"{A}/usage/report", params={"by": "week"}).status_code == 422


# ---------------- 价格表 ----------------


def test_price_table_lists_imported_prices(adm):
    t = _table(adm)
    assert [p["name"] for p in t["providers"]] == ["OpenAI", "Google", "Anthropic", "Groq"]
    assert sum(len(p["prices"]) for p in t["providers"]) == 33 and t["version"] == 1
    assert all(p["fetchable"] for p in t["providers"])
    mini = _item(t, "gpt-5.4-mini")
    assert mini["current"]["usd_in"] == 0.75 and mini["current"]["source"] == "official" and mini["current"]["updated_at"].startswith("2026-10-18")
    g = _item(t, "gemini-3.8-flash")
    assert g["next"] == {"usd_in": 1.5, "usd_out": 7.5, "usd_minute": None, "start": "2027-01-01"}
    groq = _item(t, "whisper-large-v3-turbo")
    assert groq["current"]["usd_minute"] == pytest.approx(0.04 / 60) and groq["current"]["min_seconds"] == 10
    assert t["rates"]["usd_to"] == {"CNY": 6.6927, "JPY": 158.45} and t["rates"]["date"] == "2026-10-14"
    assert t["model_pattern"] and t["price_max"] == pricing.PRICE_MAX


def _periods(model: str) -> list[PricePeriod]:
    with session_scope() as db:
        pid = db.scalar(select(Price.id).where(Price.model == model))
        return list(db.scalars(select(PricePeriod).where(PricePeriod.price_id == pid).order_by(PricePeriod.start.asc().nulls_first())))


def test_edit_applies_from_today_and_keeps_old_calls_at_old_price(adm, client, clock):
    """Q1：改价格从今天起；以前的调用（字幕详情“用了多少”、用量汇总）仍按旧价；同一天再改改的是今天这一段。"""
    login(client)
    me = _uid(client)
    item, ver = _seed(me, kind="asr", cues=CUES)
    j = _job_of(ver)
    _rec(me, j, tin=1_000_000, tout=0, at=NOW - timedelta(days=1))  # 昨天
    t = _table(adm)
    mini = _item(t, "gpt-5.4-mini")
    r = adm.put(f"{A}/prices/{mini['id']}", json={"version": t["version"], "usd_in": 2.0, "usd_out": 8.0})
    assert r.status_code == 200, r.text
    got = _item(r.json(), "gpt-5.4-mini")
    assert got["current"]["usd_in"] == 2.0 and got["current"]["source"] == "manual" and got["current"]["start"] == "2026-10-22"
    assert r.json()["version"] == t["version"] + 1
    _rec(me, j, tin=1_000_000, tout=0, at=NOW)  # 今天
    u = _usage(client, item)
    assert u["rows"][0]["usd"] == pytest.approx(0.75 + 2.0)
    assert u["prices_updated"] == "2026-10-22"  # “价格抄录日期”= 最近一次改价格
    assert _report(adm, days=7)["total"]["usd"] == pytest.approx(0.75 + 2.0)
    # 同一天再改：改今天这一段，不再加一段
    r = adm.put(f"{A}/prices/{mini['id']}", json={"version": r.json()["version"], "usd_in": 3.0, "usd_out": 8.0})
    assert r.status_code == 200 and [(p.start, p.usd_in) for p in _periods("gpt-5.4-mini")] == [(None, 0.75), (date(2026, 10, 22), 3.0)]
    # 第二天再改：加一段
    clock["now"] = NOW + timedelta(days=1)
    r = adm.put(f"{A}/prices/{mini['id']}", json={"version": r.json()["version"], "usd_in": 4.0, "usd_out": 8.0})
    assert [p.start for p in _periods("gpt-5.4-mini")] == [None, date(2026, 10, 22), date(2026, 10, 23)]
    assert [x.target_label for x in _audit("price_save")] == ["OpenAI / gpt-5.4-mini"] * 3


def test_edit_scheduled_price_keeps_its_date(adm):
    t = _table(adm)
    g = _item(t, "gemini-3.8-flash")
    r = adm.put(f"{A}/prices/{g['id']}", json={"version": t["version"], "usd_in": 0.75, "usd_out": 3.75, "next": {"usd_in": 1.8, "usd_out": 9.0}})
    assert r.status_code == 200, r.text
    assert _item(r.json(), "gemini-3.8-flash")["next"] == {"usd_in": 1.8, "usd_out": 9.0, "usd_minute": None, "start": "2027-01-01"}
    mini = _item(r.json(), "gpt-5.4-mini")
    bad = adm.put(f"{A}/prices/{mini['id']}", json={"version": r.json()["version"], "usd_in": 1, "usd_out": 1, "next": {"usd_in": 1, "usd_out": 1}})
    assert bad.status_code == 422 and bad.json()["details"]["field"] == "next"  # 没有已排定的新价格


@pytest.mark.parametrize(
    "body,field",
    [
        ({"usd_in": -1, "usd_out": 1}, "usd_in"),
        ({"usd_in": 1, "usd_out": None}, "usd_out"),
        ({"usd_in": 1, "usd_out": pricing.PRICE_MAX + 1}, "usd_out"),
        ({"usd_minute": 0.01}, "usd_in"),  # 翻译价格填成识别的
    ],
)
def test_edit_rejects_bad_numbers(adm, body, field):
    t = _table(adm)
    mini = _item(t, "gpt-5.4-mini")
    r = adm.put(f"{A}/prices/{mini['id']}", json={"version": t["version"], **body})
    assert r.status_code == 422 and r.json()["code"] == "request.invalid" and r.json()["details"]["field"] == field
    assert _table(adm)["version"] == t["version"] and len(_periods("gpt-5.4-mini")) == 1


def test_edit_asr_price_needs_minute_and_keeps_minimum_seconds(adm):
    t = _table(adm)
    groq = _item(t, "whisper-large-v3-turbo")
    assert adm.put(f"{A}/prices/{groq['id']}", json={"version": t["version"], "usd_in": 1, "usd_out": 1}).json()["details"]["field"] == "usd_minute"
    r = adm.put(f"{A}/prices/{groq['id']}", json={"version": t["version"], "usd_minute": 0.001})
    assert r.status_code == 200 and _item(r.json(), "whisper-large-v3-turbo")["current"]["min_seconds"] == 10


def test_stale_version_is_conflict(adm):
    t = _table(adm)
    mini, w1 = _item(t, "gpt-5.4-mini"), _item(t, "whisper-1")
    assert adm.put(f"{A}/prices/{mini['id']}", json={"version": t["version"], "usd_in": 1, "usd_out": 1}).status_code == 200
    for r in (
        adm.put(f"{A}/prices/{w1['id']}", json={"version": t["version"], "usd_minute": 1}),
        adm.put(f"{A}/prices/rates", json={"version": t["version"], "cny": 7, "jpy": 150, "date": "2026-10-20"}),
        adm.post(f"{A}/prices", json={"version": t["version"], "provider_id": "ppr_openai", "purpose": "translate", "model": "gpt-x", "usd_in": 1, "usd_out": 1}),
        adm.delete(f"{A}/prices/{w1['id']}", params={"version": t["version"]}),
    ):
        assert r.status_code == 409 and r.json()["code"] == "admin.conflict"
    assert _item(_table(adm), "whisper-1")["current"]["usd_minute"] == 0.006


def test_two_admins_edit_at_once_only_one_wins(app, adm):
    t = _table(adm)
    mini = _item(t, "gpt-5.4-mini")
    other = make_admin(adm, "fin2", [role_id(adm, "usage-only", ["usage"])], app=app)

    def put(c, v):
        return c.put(f"{A}/prices/{mini['id']}", json={"version": t["version"], "usd_in": v, "usd_out": v}).status_code

    with ThreadPoolExecutor(2) as ex:
        codes = sorted(ex.map(lambda a: put(*a), [(adm, 1.0), (other, 2.0)]))
    assert codes == [200, 409] and _table(adm)["version"] == t["version"] + 1


def test_unknown_price_not_found(adm):
    v = _table(adm)["version"]
    assert adm.put(f"{A}/prices/prc_nope", json={"version": v, "usd_in": 1, "usd_out": 1}).json()["code"] == "not_found"
    assert adm.delete(f"{A}/prices/prc_nope", params={"version": v}).json()["code"] == "not_found"


# ---------------- 新增 / 删除价格（Q3） ----------------


def test_add_price_prices_that_model_including_earlier_calls(adm):
    u = _user("n@example.com")
    _rec(u, None, model="deepseek-chat", host=OPENAI, tin=1_000_000, tout=0, at=NOW - timedelta(days=2))
    assert _report(adm, days=7)["total"]["usd"] is None
    t = _table(adm)
    r = adm.post(f"{A}/prices", json={"version": t["version"], "provider_id": "ppr_openai", "purpose": "translate", "model": " deepseek-chat ", "usd_in": 0.5, "usd_out": 1})
    assert r.status_code == 200, r.text
    got = _item(r.json(), "deepseek-chat", "OpenAI")
    assert got["current"]["source"] == "manual" and got["current"]["start"] is None
    assert _report(adm, days=7)["total"]["usd"] == pytest.approx(0.5)
    r2 = adm.post(f"{A}/prices", json={"version": r.json()["version"], "provider_id": "ppr_groq", "purpose": "asr", "model": "whisper-large-v3", "usd_minute": 0.00185})
    assert r2.status_code == 200 and _item(r2.json(), "whisper-large-v3")["current"]["usd_minute"] == 0.00185
    assert [x.target_label for x in _audit("price_add")] == ["OpenAI / deepseek-chat", "Groq / whisper-large-v3"]


@pytest.mark.parametrize(
    "over,code,field",
    [
        ({"model": "GPT-5.4-MINI"}, "admin.price_taken", None),
        ({"model": "has space"}, "request.invalid", "model"),
        ({"model": ""}, "request.invalid", "model"),
        ({"provider_id": "ppr_nope"}, "request.invalid", "provider_id"),
        ({"usd_in": -0.1}, "request.invalid", "usd_in"),
    ],
)
def test_add_price_rejects(adm, over, code, field):
    t = _table(adm)
    body = {"version": t["version"], "provider_id": "ppr_openai", "purpose": "translate", "model": "new-model", "usd_in": 1, "usd_out": 1, **over}
    r = adm.post(f"{A}/prices", json=body)
    assert r.json()["code"] == code and (field is None or r.json()["details"]["field"] == field)
    assert _table(adm)["version"] == t["version"]


def test_same_model_name_for_other_purpose_is_allowed(adm):
    t = _table(adm)
    r = adm.post(f"{A}/prices", json={"version": t["version"], "provider_id": "ppr_openai", "purpose": "asr", "model": "gpt-5.4-mini", "usd_minute": 0.01})
    assert r.status_code == 200


def test_delete_price_makes_calls_unpriced(adm):
    u = _user("d@example.com")
    _rec(u, None, tin=1_000_000, tout=0, at=NOW)
    t = _table(adm)
    mini = _item(t, "gpt-5.4-mini")
    r = adm.delete(f"{A}/prices/{mini['id']}", params={"version": t["version"]})
    assert r.status_code == 200 and all(x["model"] != "gpt-5.4-mini" for p in r.json()["providers"] for x in p["prices"])
    assert _report(adm, days=7)["total"]["usd"] is None and _report(adm, days=7)["total"]["has_unpriced"] is True
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(PricePeriod).where(PricePeriod.price_id == mini["id"])) == 0
    assert [x.target_label for x in _audit("price_delete")] == ["OpenAI / gpt-5.4-mini"]


# ---------------- 汇率（Q2） ----------------


def test_save_rates_used_everywhere(adm, client):
    login(client)
    me = _uid(client)
    item, ver = _seed(me, kind="asr", cues=CUES)
    _rec(me, _job_of(ver), tin=1, tout=1, at=NOW)
    t = _table(adm)
    r = adm.put(f"{A}/prices/rates", json={"version": t["version"], "cny": 7.1, "jpy": 150.5, "date": "2026-10-21"})
    assert r.status_code == 200, r.text
    assert r.json()["rates"] == {"usd_to": {"CNY": 7.1, "JPY": 150.5}, "date": "2026-10-21", "source": None}
    u = _usage(client, item)
    assert u["rates"] == {"USD": 1.0, "CNY": 7.1, "JPY": 150.5} and u["rates_date"] == "2026-10-21"
    assert _report(adm)["usd_to_cny"] == 7.1
    assert [x.target_label for x in _audit("rate_save")] == ["CNY 7.1 · JPY 150.5"]


@pytest.mark.parametrize("body,field", [({"cny": 0, "jpy": 150}, "rate_CNY"), ({"cny": 7, "jpy": -1}, "rate_JPY"), ({"cny": 7, "jpy": 150, "date": "2026-10-23"}, "rates_date")])
def test_save_rates_rejects(adm, body, field):
    t = _table(adm)
    r = adm.put(f"{A}/prices/rates", json={"version": t["version"], "date": "2026-10-20", **body})
    assert r.status_code == 422 and r.json()["details"]["field"] == field


# ---------------- 从官网获取 ----------------


def _fetch(adm) -> dict:
    r = adm.post(f"{A}/prices/fetch")
    assert r.status_code == 200, r.text
    return r.json()


def test_fetch_reads_all_33_and_nothing_changed(adm, pages):
    f = _fetch(adm)
    assert f["rows"] == [] and f["failed"] == [] and f["not_found"] == [] and f["unchanged"] == 33 and not f["all_failed"]
    assert sorted(pages["hits"]) == ["anthropic", "google", "groq", "openai"]
    assert _table(adm)["version"] == 1  # 只读不存


def test_fetch_lists_changes_and_apply_saves_only_selected_as_official(adm, pages):
    pages["edits"]["openai"] = [('[0,"gpt-5.4-mini"],[0,0.75],[0,0.075],[0,4.5]', '[0,"gpt-5.4-mini"],[0,0.8],[0,0.075],[0,4.8]'), ('[0,"gpt-4o"],[0,2.5]', '[0,"gpt-4o"],[0,3]')]
    pages["edits"]["groq"] = [('pr-6">$0.04</td>', 'pr-6">$0.05</td>')]
    f = _fetch(adm)
    rows = {r["model"]: r for r in f["rows"]}
    assert set(rows) == {"gpt-5.4-mini", "gpt-4o", "whisper-large-v3-turbo"} and f["unchanged"] == 30
    assert rows["gpt-5.4-mini"]["now"] == {"usd_in": 0.75, "usd_out": 4.5, "usd_minute": None}
    assert rows["gpt-5.4-mini"]["official"] == {"usd_in": 0.8, "usd_out": 4.8, "usd_minute": None} and not rows["gpt-5.4-mini"]["odd"]
    assert rows["whisper-large-v3-turbo"]["official"]["usd_minute"] == pytest.approx(0.05 / 60)
    r = adm.post(f"{A}/prices/apply", json={"version": f["version"], "token": f["token"], "price_ids": [rows["gpt-5.4-mini"]["price_id"], rows["whisper-large-v3-turbo"]["price_id"]]})
    assert r.status_code == 200, r.text
    t = r.json()
    mini = _item(t, "gpt-5.4-mini")
    assert mini["current"]["usd_in"] == 0.8 and mini["current"]["source"] == "official" and mini["current"]["start"] == "2026-10-22"
    assert _item(t, "gpt-4o")["current"]["usd_in"] == 2.5  # 没勾：原价
    assert _item(t, "whisper-large-v3-turbo")["current"]["min_seconds"] == 10
    assert [x.target_label for x in _audit("price_fetch")] == ["OpenAI / gpt-5.4-mini", "Groq / whisper-large-v3-turbo"]  # 每个模型一条（审查低-4）
    # 再取一次：已经一样的不再列出
    assert {r["model"] for r in _fetch(adm)["rows"]} == {"gpt-4o"}


def test_odd_official_price_cannot_be_saved(adm, pages):
    pages["edits"]["openai"] = [('[0,"gpt-4o"],[0,2.5]', '[0,"gpt-4o"],[0,0]'), ('[0,"gpt-5.4-nano"],[0,0.2],[0,0.02],[0,1.25]', '[0,"gpt-5.4-nano"],[0,0.2],[0,0.02],[0,13]')]
    f = _fetch(adm)
    rows = {r["model"]: r for r in f["rows"]}
    assert rows["gpt-4o"]["odd"] and rows["gpt-5.4-nano"]["odd"]  # 为 0；变化超过 10 倍
    r = adm.post(f"{A}/prices/apply", json={"version": f["version"], "token": f["token"], "price_ids": [rows["gpt-4o"]["price_id"]]})
    assert r.status_code == 409 and r.json()["code"] == "admin.price_odd"
    assert _item(_table(adm), "gpt-4o")["current"]["usd_in"] == 2.5


def test_google_scheduled_price_change_is_listed_and_saved(adm, pages):
    """Q5：官网写的“某日起”新价格一起读出来对比，勾选后保存到那一天的那一段。"""
    pages["edits"]["google"] = [("$1.50 starting January 1, 2027", "$1.80 starting January 1, 2027")]
    f = _fetch(adm)
    assert len(f["rows"]) == 2  # 3.8 Flash 与 3.6 Flash 的输入价同一句写法
    row = next(r for r in f["rows"] if r["model"] == "gemini-3.8-flash")
    assert row["official"]["usd_in"] == 0.75 and row["next_official"] == {"start": "2027-01-01", "usd_in": 1.8, "usd_out": 7.5, "usd_minute": None}
    assert row["next_now"]["usd_in"] == 1.5 and not row["odd"]
    r = adm.post(f"{A}/prices/apply", json={"version": f["version"], "token": f["token"], "price_ids": [row["price_id"]]})
    g = _item(r.json(), "gemini-3.8-flash")
    assert g["next"]["usd_in"] == 1.8 and g["current"]["source"] == "official" and g["current"]["start"] is None  # 现在的价格没变：不加今天一段
    assert len(_periods("gemini-3.8-flash")) == 2


def test_partial_failure_and_not_found(adm, pages):
    pages["status"]["groq"] = 500
    pages["edits"]["anthropic"] = [("Claude Opus 4.7", "Claude Opus X")]
    f = _fetch(adm)
    assert f["failed"] == ["Groq"] and not f["all_failed"]
    assert f["not_found"] == [{"provider": "Anthropic", "model": "claude-opus-4-7"}]
    assert f["unchanged"] == 31


@pytest.mark.parametrize("how", ["timeout", 404, "redirect", "layout", "big"])
def test_one_provider_unreadable(adm, pages, monkeypatch, how):
    if how == "timeout" or isinstance(how, int):
        pages["status"]["openai"] = how
    elif how == "redirect":
        pages["redirect"]["openai"] = "https://evil.example.com/pricing"
    elif how == "layout":
        pages["edits"]["openai"] = [('component-export="TextTokenPricingTables"', 'component-export="NewTables"')]
    else:
        monkeypatch.setattr(get_settings(), "price_fetch_max_bytes", 100_000)  # OpenAI 页面约 57 万字节；其他家也超过
    f = _fetch(adm)
    if how == "big":
        assert f["all_failed"] and len(f["failed"]) == 4
    else:
        assert f["failed"] == ["OpenAI"] and f["unchanged"] == 33 - 15
    assert "evil.example.com" not in str(pages["hits"])


def test_all_failed(adm, pages):
    for n in ("openai", "google", "anthropic", "groq"):
        pages["status"][n] = 503
    f = _fetch(adm)
    assert f["all_failed"] and f["rows"] == [] and sorted(f["failed"]) == ["Anthropic", "Google", "Groq", "OpenAI"]


def test_redirect_within_same_site_is_followed(adm, pages):
    seen = []
    orig = prices._transport

    def handler(req):
        seen.append(str(req.url))
        if req.url.host == "developers.openai.com" and req.url.path == "/api/docs/pricing":
            return httpx.Response(301, headers={"location": "/api/docs/pricing/"})
        return orig.handle_request(req)

    prices._transport = httpx.MockTransport(handler)
    assert _fetch(adm)["failed"] == []
    assert "https://developers.openai.com/api/docs/pricing/" in seen


def _changed(pages):
    pages["edits"]["openai"] = [('[0,"gpt-5.4-mini"],[0,0.75],[0,0.075],[0,4.5]', '[0,"gpt-5.4-mini"],[0,0.8],[0,0.075],[0,4.8]')]


def test_apply_rejects_tampered_or_expired_token(adm, pages, monkeypatch):
    _changed(pages)
    f = _fetch(adm)
    pid = f["rows"][0]["price_id"]
    body, _, sig = f["token"].partition(".")
    import base64
    import json

    data = json.loads(base64.urlsafe_b64decode(body))
    data["rows"][pid]["usd_in"] = 99
    forged = base64.urlsafe_b64encode(json.dumps(data, separators=(",", ":"), sort_keys=True).encode()).decode() + "." + sig
    for token in (forged, "junk", f["token"] + "x"):
        r = adm.post(f"{A}/prices/apply", json={"version": f["version"], "token": token, "price_ids": [pid]})
        assert r.status_code == 409 and r.json()["code"] == "admin.price_fetch_expired"
    import time

    later = time.time() + get_settings().price_fetch_token_ttl_s + 5
    monkeypatch.setattr(prices.time, "time", lambda: later)
    r = adm.post(f"{A}/prices/apply", json={"version": f["version"], "token": f["token"], "price_ids": [pid]})
    assert r.json()["code"] == "admin.price_fetch_expired"
    assert _item(_table(adm), "gpt-5.4-mini")["current"]["usd_in"] == 0.75


def test_apply_after_someone_else_changed_prices_is_conflict(adm, pages):
    _changed(pages)
    f = _fetch(adm)
    t = _table(adm)
    w1 = _item(t, "whisper-1")
    assert adm.put(f"{A}/prices/{w1['id']}", json={"version": t["version"], "usd_minute": 0.007}).status_code == 200
    r = adm.post(f"{A}/prices/apply", json={"version": f["version"], "token": f["token"], "price_ids": [f["rows"][0]["price_id"]]})
    assert r.status_code == 409 and r.json()["code"] == "admin.conflict"
    # 带上新版本号也不行：对比是按旧价格算的
    r = adm.post(f"{A}/prices/apply", json={"version": f["version"] + 1, "token": f["token"], "price_ids": [f["rows"][0]["price_id"]]})
    assert r.json()["code"] == "admin.conflict"


def test_apply_rejects_ids_not_in_comparison(adm, pages):
    _changed(pages)
    f = _fetch(adm)
    w1 = _item(_table(adm), "whisper-1")
    for ids in ([], [w1["id"]], [f["rows"][0]["price_id"]] * 2):
        r = adm.post(f"{A}/prices/apply", json={"version": f["version"], "token": f["token"], "price_ids": ids})
        assert r.status_code == 422 and r.json()["details"]["field"] == "price_ids"


def test_reader_names():
    assert price_pages.anthropic_name("claude-sonnet-5-5") == "Claude Sonnet 5.5"
    assert price_pages.anthropic_name("claude-opus-5") == "Claude Opus 5"
    assert price_pages.anthropic_name("claude-haiku-4-5") == "Claude Haiku 4.5"


def test_google_reader_does_not_mix_up_flash_and_flash_lite():
    w = [price_pages.Wanted("a", "translate", "gemini-2.5-flash", None), price_pages.Wanted("b", "translate", "gemini-2.5-flash-lite", None)]
    got = price_pages.read_google(_page("google"), w)
    assert got["a"].usd_in == 0.3 and got["a"].usd_out == 2.5
    assert "b" not in got or got["b"] != got["a"]


def test_price_pages_base_not_allowed_in_production():
    import base64

    keys = "1:" + base64.b64encode(b"k" * 32).decode()
    common = dict(env="production", email_mode="off", web_origin="https://example.com", admin_origin="https://admin.example.com", token_secret="x" * 40, master_keys=keys, admin_initial_password="Initial-pass-1")
    Settings(**common)
    with pytest.raises(ValueError):
        Settings(**common, price_pages_base="http://127.0.0.1:9")


# ---------------- 权限 ----------------


def test_without_usage_menu_every_usage_api_is_denied_and_logged(app, adm):
    t = _table(adm)
    mini = _item(t, "gpt-5.4-mini")
    c = make_admin(adm, "nouse", [role_id(adm, "users-only", ["users"])], app=app)
    calls = [
        c.get(f"{A}/usage/report"),
        c.get(f"{A}/prices"),
        c.put(f"{A}/prices/{mini['id']}", json={"version": 1, "usd_in": 1, "usd_out": 1}),
        c.post(f"{A}/prices", json={"version": 1, "provider_id": "ppr_openai", "purpose": "translate", "model": "x", "usd_in": 1, "usd_out": 1}),
        c.delete(f"{A}/prices/{mini['id']}", params={"version": 1}),
        c.put(f"{A}/prices/rates", json={"version": 1, "cny": 7, "jpy": 150, "date": "2026-10-20"}),
        c.post(f"{A}/prices/fetch"),
        c.post(f"{A}/prices/apply", json={"version": 1, "token": "x", "price_ids": ["x"]}),
    ]
    assert [(r.status_code, r.json()["code"]) for r in calls] == [(403, "admin.forbidden")] * 8
    assert len([x for x in _audit("access_denied") if x.target_id == "usage"]) == 8
    assert _table(adm)["version"] == t["version"]


def test_only_usage_menu_is_enough(app, adm):
    c = make_admin(adm, "onlyuse", [role_id(adm, "usage-only", ["usage"])], app=app)
    assert c.get(f"{A}/usage/report").status_code == 200 and c.get(f"{A}/prices").status_code == 200


def test_user_site_session_cannot_call_admin_usage(client):
    login(client, "u@example.com")
    assert client.get(f"{A}/usage/report").status_code in (401, 403)


# ---------------- 迁移 ----------------


def test_migration_down_and_up_imports_price_table():
    """新迁移可降可升；升级时写入 4 家服务商、33 个模型、35 段价格与汇率（在临时数据库上，不动测试库）。"""
    import os
    import subprocess
    import sys

    from tests.conftest import ROOT

    db = "vco_test_mig_f185"
    url = f"postgresql+psycopg://vco:vco-dev-only@127.0.0.1:5432/{db}"
    subprocess.run(["dropdb", "--if-exists", db], check=True)
    subprocess.run(["createdb", "-O", "vco", db], check=True)
    env = {**os.environ, "VCO_DATABASE_URL": url}
    psql = lambda q: subprocess.run(["psql", "-d", db, "-v", "ON_ERROR_STOP=1", "-Atc", q], check=True, capture_output=True, text=True).stdout.strip()  # noqa: E731
    alembic = lambda *a: subprocess.run([sys.executable, "-m", "alembic", *a], cwd=ROOT, env=env, check=True, capture_output=True)  # noqa: E731
    exists = "select count(*) from information_schema.tables where table_schema = 'public' and table_name in ('prices', 'price_periods', 'price_providers', 'pricing_settings')"
    try:
        alembic("upgrade", "head")
        assert psql("select count(*) from price_providers") == "4" and psql("select count(*) from prices") == "33" and psql("select count(*) from price_periods") == "35"
        assert psql("select usd_to->>'CNY' from pricing_settings") == "6.6927"
        assert psql("select count(*) from price_periods where source = 'official'") == "35"
        alembic("downgrade", "f9b1d3e5a7c2")
        assert psql(exists) == "0"
        alembic("upgrade", "head")
        assert psql("select count(*) from prices") == "33"
    finally:
        subprocess.run(["dropdb", "--if-exists", db], check=True)


def test_period_dates_unique_per_price_in_database():
    from sqlalchemy.exc import IntegrityError

    with pytest.raises(IntegrityError):
        with session_scope() as db:
            pid = db.scalar(select(Price.id).where(Price.model == "gpt-5.4-mini"))
            db.add(PricePeriod(price_id=pid, start=None, usd_in=1, usd_out=1, source="manual"))


def test_anthropic_reader_only_uses_main_price_table():
    """主价格表里没有这个模型时算“没找到”，不能拿后面批量价表（半价）里的数（2026-10-22 浏览器测试发现）。"""
    page = _page("anthropic")
    w = [price_pages.Wanted("x", "translate", "claude-opus-4-7", None), price_pages.Wanted("y", "translate", "claude-opus-4-6", None)]
    assert price_pages.read_anthropic(page, w)["x"].usd_in == 5.0
    assert page.count("Claude Opus 4.7") > 1  # 后面别的表里也有
    got = price_pages.read_anthropic(page.replace("Claude Opus 4.7", "Claude Opus X", 1), w)
    assert "x" not in got and got["y"].usd_in == 5.0
    with pytest.raises(price_pages.PageError):
        price_pages.read_anthropic(page.replace("Additional notes", "More notes"), w)


# ---------------- 审查后补的测试（2026-10-22 独立助手审查） ----------------


def test_google_section_without_price_table_is_not_found_not_next_models_price():
    """中-1：某个模型那一节的价格表没了（页面改版）→ 算没找到，不能读到下一个模型那一节的价格。"""
    page = _page("google")
    t = price_pages._text(page)
    head = "gemini-3.6-flash Try it in Google AI Studio"
    a = t.index(head)
    b = t.index(" Try it in Google AI Studio", a + len(head))  # 下一个模型那一节
    sec = t[a:b]
    assert " Standard " in sec
    w = [price_pages.Wanted("x", "translate", "gemini-3.6-flash", None), price_pages.Wanted("y", "translate", "gemini-3.8-flash", None)]
    got = price_pages.read_google(t[:a] + "gemini-3.6-flash Try it in Google AI Studio (pricing coming soon) " + t[b:], w)
    assert "x" not in got and got["y"].usd_in == 0.75


def test_anthropic_row_without_price_does_not_borrow_next_row():
    page = price_pages._text(_page("anthropic"))
    i = page.index("Claude Opus 4.7 $5 / MTok")
    j = page.index("Claude Opus 4.6", i)
    cut = page[:i] + "Claude Opus 4.7 (retired) " + page[j:]
    got = price_pages.read_anthropic(cut, [price_pages.Wanted("x", "translate", "claude-opus-4-7", None)])
    assert "x" not in got


def test_missing_price_table_stops_startup_and_never_prices_at_zero(app, client):
    """中-2：价格表读不出来（例如迁移没跑完）→ 启动报错；算费用的地方报错而不是按 0 元算。"""
    from vco.api.main import create_app
    from vco.models import PricingSettings

    with session_scope() as db:
        db.query(PricingSettings).delete()
    with session_scope() as db:
        with pytest.raises(ValueError):
            prices.table(db)
    with pytest.raises(ValueError):
        with admin_client(create_app()):
            pass


def test_fetch_gives_up_on_a_page_that_trickles_past_the_total_time(monkeypatch, adm):
    """低-1：整页总共最多等 price_fetch_timeout_s 秒（对方一点一点慢慢发也一样）。"""
    import time as _time

    class Slow(httpx.SyncByteStream):
        def __iter__(self):
            for _ in range(50):
                _time.sleep(0.05)
                yield b"x" * 10

    def handler(req):
        if req.url.host == "developers.openai.com":
            return httpx.Response(200, stream=Slow())
        return httpx.Response(200, text=_page(HOSTS[req.url.host]))

    monkeypatch.setattr(prices, "_transport", httpx.MockTransport(handler))
    monkeypatch.setattr(get_settings(), "price_fetch_timeout_s", 0.5)
    t0 = _time.monotonic()
    f = _fetch(adm)
    assert f["failed"] == ["OpenAI"] and _time.monotonic() - t0 < 2.4


def test_fetch_refuses_redirect_from_https_to_http(adm, pages):
    """低-2：同一网站但从 https 跳到 http 也不跟随。"""
    pages["redirect"]["openai"] = "http://developers.openai.com/api/docs/pricing"
    assert _fetch(adm)["failed"] == ["OpenAI"]


def test_saving_prefilled_groq_price_does_not_show_as_changed_later(adm, pages):
    """低-5：编辑框预填 6 位有效数字（0.000666667），原样保存后再取价，Groq 不再被误报“有变化”；没改的已排定价格来源不变。"""
    t = _table(adm)
    groq = _item(t, "whisper-large-v3-turbo")
    r = adm.put(f"{A}/prices/{groq['id']}", json={"version": t["version"], "usd_minute": 0.000666667})
    assert r.status_code == 200
    assert _fetch(adm)["rows"] == []
    g = _item(r.json(), "gemini-3.8-flash")
    r2 = adm.put(f"{A}/prices/{g['id']}", json={"version": r.json()["version"], "usd_in": 0.8, "usd_out": 3.75, "next": {"usd_in": 1.5, "usd_out": 7.5}})
    assert r2.status_code == 200
    sources = {(p.start, p.source) for p in _periods("gemini-3.8-flash")}
    assert (date(2027, 1, 1), "official") in sources and (date(2026, 10, 22), "manual") in sources


def test_minimum_seconds_for_asr_prices(adm):
    """审查低-8（用户决定加上）：识别价格新增 / 编辑可填每次最少按几秒；不填时新增为 0、编辑沿用；超出范围被拒；翻译价格忽略这一项。"""
    t = _table(adm)
    r = adm.post(f"{A}/prices", json={"version": t["version"], "provider_id": "ppr_groq", "purpose": "asr", "model": "whisper-large-v3", "usd_minute": 0.00185, "min_seconds": 10})
    assert r.status_code == 200 and _item(r.json(), "whisper-large-v3")["current"]["min_seconds"] == 10
    r = adm.post(f"{A}/prices", json={"version": r.json()["version"], "provider_id": "ppr_openai", "purpose": "asr", "model": "gpt-4o-transcribe", "usd_minute": 0.006})
    assert _item(r.json(), "gpt-4o-transcribe")["current"]["min_seconds"] == 0
    groq = _item(r.json(), "whisper-large-v3-turbo")
    r = adm.put(f"{A}/prices/{groq['id']}", json={"version": r.json()["version"], "usd_minute": 0.001})
    assert _item(r.json(), "whisper-large-v3-turbo")["current"]["min_seconds"] == 10  # 不填：沿用
    r = adm.put(f"{A}/prices/{groq['id']}", json={"version": r.json()["version"], "usd_minute": 0.001, "min_seconds": 5})
    assert _item(r.json(), "whisper-large-v3-turbo")["current"]["min_seconds"] == 5
    assert _cost("asr", GROQ, "whisper-large-v3-turbo", ms=1_000) == pytest.approx(5 / 60 * 0.001)
    for bad in (-1, pricing.MIN_SECONDS_MAX + 1):
        e = adm.put(f"{A}/prices/{groq['id']}", json={"version": r.json()["version"], "usd_minute": 0.001, "min_seconds": bad})
        assert e.status_code == 422 and e.json()["details"]["field"] == "min_seconds"
    mini = _item(r.json(), "gpt-5.4-mini")
    r = adm.put(f"{A}/prices/{mini['id']}", json={"version": r.json()["version"], "usd_in": 1, "usd_out": 1, "min_seconds": 99})
    assert r.status_code == 200 and _item(r.json(), "gpt-5.4-mini")["current"]["min_seconds"] == 0


def test_c3_self_hosted_costs_zero_not_unpriced(adm):
    """ISS-158（PLAN-015-v1-C3 Q7）：自建服务已确认收费的调用算 0 元、不算“没有价格”，与用户管理、网站同一规则；真正没有价格的仍提示"""
    a = _user("sh@example.com")
    at = NOW - timedelta(hours=2)
    _rec(a, None, op="asr", model="whisperx", host="x.trycloudflare.com", protocol="whisperx", ms=60_000, at=at)
    for by in ("day", "user", "model"):
        r = _report(adm, by=by)
        assert r["total"]["usd"] == 0 and r["total"]["has_unpriced"] is False, by
        assert all(x["has_unpriced"] is False for x in r["rows"]), by
    sh = _report(adm, by="model")["rows"][0]
    assert sh["self_hosted"] is True and sh["usd"] == 0 and sh["calls"] == 1
    _rec(a, None, model="qwen3-local", host="llm.example.com", tin=700, tout=500, at=at)  # 没有价格
    tot = _report(adm, by="model")["total"]
    assert tot["usd"] == 0 and tot["has_unpriced"] is True
