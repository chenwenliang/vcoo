"""F10.9 用了多少 + 参考花费（PLAN-005-v4-F10.9 第四节）。

价格表：格式检查、按日期分段、只认官方地址、每次最少按几秒、自建不计费；
汇总：多次任务、多种模型、没有参考价格、没记下型号、失败 / 测试连接不算、结果不明有数字算、别人的记录不算、
没有记录 / 还没有用量 / 模拟生成 / 来自共享；写记录时带上模型与域名；Gemini 输出含思考；早期记录补齐规则。
"""

from __future__ import annotations

import importlib.util
import json
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import httpx
import pytest
from sqlalchemy import select, text, update

from tests.conftest import login, new_client
from tests.test_human_path import FakeModel, _job, _run, _translation_profile, _upload, _video
from tests.test_library import _seed, _uid
from vco.adapters import translate as tr
from vco.adapters.http_call import Attempt
from vco.app import prices
from vco.db import session_scope
from vco.domain import pricing
from vco.ids import new_id
from vco.models import Job, ModelProfile, SubtitleVersion, UsageRecord

T1 = datetime(2026, 10, 15, tzinfo=timezone.utc)
OPENAI, GROQ = "api.openai.com", "api.groq.com"


ORIGINAL = Path(__file__).parent / "fixtures" / "pricing-2026-10-18.json"  # 改动前的 pricing.json 原样（F18.5 起价格表在数据库）


def _t() -> pricing.Table:
    with session_scope() as db:
        return prices.table(db)


def _row(provider="A", hosts=("a.com",), purpose="translate", model="m", periods=((None, 1.0, 1.0, None, 0.0),)) -> pricing.EntryRow:
    return pricing.EntryRow(provider, tuple(hosts), "s", purpose, model, tuple(pricing.PeriodRow(*p) for p in periods))


def _build(**over):
    args = {"updated": "2026-10-18", "rates_date": "2026-10-14", "usd_to": {"USD": 1, "CNY": 6.69}, "currencies": {"zh": {"code": "CNY", "decimals": 2}}, "self_hosted": ["whisperx"], "rows": [_row()]}
    args.update(over)
    return pricing.build(**args)


def _rec(owner, job, op="translate", model="gpt-5.4-mini", host=OPENAI, protocol="openai_compatible", tin=None, tout=None, ms=None, outcome="ok", at=T1):
    with session_scope() as db:
        db.add(UsageRecord(owner_id=owner, job_id=job, protocol=protocol, model=model, endpoint_host=host, operation=op, tokens_in=tin, tokens_out=tout, audio_ms=ms, outcome=outcome, created_at=at))


def _job_of(ver):
    with session_scope() as db:
        return db.scalars(select(Job.id).where(Job.version_id == ver)).first()


def _more_job(owner, ver):
    """接着生成的一次任务"""
    with session_scope() as db:
        v = db.get(SubtitleVersion, ver)
        jid = new_id("job")
        db.add(Job(id=jid, owner_id=owner, video_id=v.video_id, version_id=ver, mode="fill_gaps", source_policy="audio", status="partial", config_snapshot={}, idempotency_key=jid, request_hash="x"))
    return jid


def _usage(client, item):
    r = client.get(f"/api/v1/library/{item}")
    assert r.status_code == 200, r.text
    return r.json()["usage"]


CUES = [(1000, "Hello.", "你好。")]


# ---------------- 价格表（纯规则） ----------------


def test_pricing_table_is_valid_and_has_rates_for_every_ui_language():
    t = _t()
    assert t.rates["USD"] == 1 and {c["code"] for c in t.currencies.values()} <= set(t.rates)
    assert set(t.currencies) == {"zh", "en", "ja"} and t.currencies["ja"]["decimals"] == 0
    assert "whisperx" in t.self_hosted


@pytest.mark.parametrize(
    "bad",
    [
        {"usd_to": {"USD": 1, "CNY": -1}},
        {"usd_to": {"USD": 2}},
        {"currencies": {"zh": {"code": "EUR", "decimals": 2}}},
        {"rows": [_row(periods=((None, 1.0, None, None, 0.0),))]},  # 翻译少了输出价
        {"rows": [_row(periods=((date(2027, 1, 1), 1.0, 1.0, None, 0.0),))]},  # 没有最早一段
        {"rows": [_row(periods=((None, 1.0, 1.0, None, 0.0), (None, 2.0, 2.0, None, 0.0)))]},  # 日期重复
        {"rows": [_row(purpose="asr", periods=((None, None, None, -1.0, 0.0),))]},
        {"rows": [_row(), _row(provider="B", model="M")]},  # 同一地址同名模型
        {"rows": [_row(purpose="chat")]},
        {"self_hosted": None},
    ],
)
def test_pricing_table_errors_are_rejected(bad):
    with pytest.raises(ValueError):
        _build(**bad)


def test_imported_table_equals_original_pricing_file():
    """F18.5：数据库里导入的价格表与改动前的 pricing.json 逐项相同（价格、分段、每次最少秒数、汇率、货币、自建、抄录日期）。"""
    data = json.loads(ORIGINAL.read_text(encoding="utf-8"))
    t = _t()
    assert t.updated == data["updated"] and t.rates_date == data["rates"]["date"]
    assert t.rates == {k: float(v) for k, v in data["rates"]["usd_to"].items()} and t.currencies == data["currencies"]
    assert t.self_hosted == frozenset(data["self_hosted_protocols"])
    want = {}
    for prov in data["providers"]:
        for purpose in pricing.PURPOSES:
            for model, periods in prov[purpose].items():
                ps = []
                for x in sorted(periods, key=lambda x: x.get("from") or ""):
                    start = date.fromisoformat(x["from"]) if x.get("from") else None
                    if purpose == "translate":
                        ps.append(pricing.Price(start, usd_in=float(x["in"]), usd_out=float(x["out"])))
                    else:
                        minute = x["per_minute"] if "per_minute" in x else x["per_hour"] / 60
                        ps.append(pricing.Price(start, usd_minute=float(minute), min_seconds=float(x.get("min_seconds", 0))))
                for host in prov["hosts"]:
                    want[(purpose, host, model.lower())] = (prov["name"], prov["source"], tuple(ps))
    assert len(want) == 33
    assert {k: (e.provider, e.source, e.periods) for k, e in t.entries.items()} == want


def test_price_by_date_host_and_minimum():
    t = _t()
    g = "generativelanguage.googleapis.com"
    assert pricing.price_at(t, "translate", g, "gemini-3.8-flash", T1).usd_in == 0.75
    assert pricing.price_at(t, "translate", g, "Gemini-3.8-Flash", datetime(2027, 1, 1, tzinfo=timezone.utc)).usd_in == 1.5
    assert pricing.price_at(t, "translate", "my-proxy.example.com", "gpt-5.4-mini", T1) is None  # 非官方地址（Q3）
    assert pricing.price_at(t, "translate", OPENAI, None, T1) is None and pricing.price_at(t, "translate", OPENAI, "qwen3-local", T1) is None
    groq = pricing.price_at(t, "asr", GROQ, "whisper-large-v3-turbo", T1)
    assert groq.min_seconds == 10
    assert pricing.cost_usd(groq, None, None, 3_000) == pytest.approx(10 / 3600 * 0.04)  # 每次至少按 10 秒
    assert pricing.cost_usd(groq, None, None, 60_000) == pytest.approx(0.04 / 60)
    assert pricing.cost_usd(groq, None, None, 0) == 0
    w1 = pricing.price_at(t, "asr", OPENAI, "whisper-1", T1)
    assert pricing.cost_usd(w1, None, None, 90_000) == pytest.approx(0.009)
    mini = pricing.price_at(t, "translate", OPENAI, "gpt-5.4-mini", T1)
    assert pricing.cost_usd(mini, 1_000_000, 100_000, None) == pytest.approx(0.75 + 0.45)


def test_endpoint_host():
    assert pricing.endpoint_host("https://API.OpenAI.com/v1") == "api.openai.com"
    assert pricing.endpoint_host("https://api.groq.com:443/openai/v1") == "api.groq.com"
    assert pricing.endpoint_host("") is None and pricing.endpoint_host("not a url") is None


# ---------------- 汇总 ----------------


def test_detail_usage_two_runs_two_models(client):
    login(client)
    me = _uid(client)
    item, ver = _seed(me, kind="asr", cues=CUES, segs=[(0, 60_000, "done")])
    j1 = _job_of(ver)
    j2 = _more_job(me, ver)
    _rec(me, j1, tin=1_000_000, tout=100_000)
    _rec(me, j2, tin=500_000, tout=0)
    _rec(me, j1, op="asr", model="whisper-1", ms=60_000)
    _rec(me, j2, op="asr", model="whisper-1", ms=30_000, outcome="unknown")  # 结果不明：不算进用量与花费，另给可能收费（A3b 改写）
    _rec(me, j2, op="asr", model="whisper-1", ms=99_000, outcome="error")  # 失败：不算
    _rec(me, None, op="capability_test", tin=99, tout=99)  # 测试连接：不算
    _rec(me, j2, model="qwen3-local", host="llm.example.com", tin=700, tout=500)  # 没有参考价格
    u = _usage(client, item)
    assert u["state"] == "detail" and u["runs"] == 2
    rows = u["rows"]
    assert [r["purpose"] for r in rows] == ["translate", "translate", "asr"]
    mini, qwen, w1 = rows
    assert mini["model"] == "gpt-5.4-mini" and mini["tokens_in"] == 1_500_000 and mini["tokens_out"] == 100_000 and mini["usd"] == pytest.approx(1.5 * 0.75 + 0.1 * 4.5)
    assert mini["price"] == {"usd_in": 0.75, "usd_out": 4.5, "usd_minute": None, "min_seconds": 0}
    assert qwen["priced"] is False and qwen["usd"] is None and qwen["tokens_in"] == 700
    assert w1["audio_ms"] == 60_000 and w1["usd"] == pytest.approx(0.006)
    assert u["maybe"]["calls"] == 1 and u["maybe"]["usd"] == pytest.approx(0.003)
    assert u["has_unpriced"] is True and u["usd_total"] == pytest.approx(mini["usd"] + w1["usd"])
    assert u["currencies"]["zh"]["code"] == "CNY" and u["rates"]["JPY"] > 0 and u["prices_updated"]


def test_self_hosted_and_unknown_model(client):
    login(client)
    me = _uid(client)
    item, ver = _seed(me, kind="asr", cues=CUES)
    j = _job_of(ver)
    _rec(me, j, op="asr", model="whisperx", host="abc.trycloudflare.com", protocol="whisperx", ms=120_000)
    _rec(me, j, model=None, host=None, tin=100, tout=50)  # 早期记录没记下型号
    u = _usage(client, item)
    tr_row, asr_row = u["rows"]
    assert asr_row["self_hosted"] is True and asr_row["priced"] is False and asr_row["usd"] is None
    assert tr_row["model"] is None and tr_row["priced"] is False
    assert u["usd_total"] is None and u["has_unpriced"] is True  # 全部没有参考价格：不给 0


def test_only_self_hosted_is_not_unpriced(client):
    login(client)
    me = _uid(client)
    item, ver = _seed(me, kind="asr", cues=CUES)
    _rec(me, _job_of(ver), op="asr", model="whisperx", host="x.example.com", protocol="whisperx", ms=1000)
    u = _usage(client, item)
    assert u["has_unpriced"] is False and u["usd_total"] is None


def test_states_none_empty_simulated(client):
    login(client)
    me = _uid(client)
    old, _ = _seed(me, cues=CUES)  # 有字幕、没有记录（早期）
    assert _usage(client, old)["state"] == "none"
    fresh, _ = _seed(me)  # 还没有字幕也没处理
    assert _usage(client, fresh) == {**_usage(client, fresh), "state": "empty", "rows": [], "usd_total": None}
    sim, ver = _seed(me, cues=CUES)
    _rec(me, _job_of(ver), tin=10, tout=10)
    with session_scope() as db:
        db.execute(update(SubtitleVersion).where(SubtitleVersion.id == ver).values(generation_metadata={"simulated": True}))
    u = _usage(client, sim)
    assert u["state"] == "none" and u["rows"] == []


def test_other_users_records_and_shared(client, app):
    login(client)
    me = _uid(client)
    other = new_client(app)
    login(other, "other@example.com")
    them = _uid(other)
    item, ver = _seed(me, cues=CUES)
    j = _job_of(ver)
    _rec(me, j, tin=100, tout=100)
    _rec(them, j, tin=999_999, tout=999_999)  # 不应出现（防御：只算本人的）
    assert _usage(client, item)["rows"][0]["tokens_in"] == 100
    assert other.get(f"/api/v1/library/{item}").status_code == 404  # 别人的仍是找不到
    shared, _ = _seed(them, cues=CUES, grant_from=me)  # 来自共享（F11.2 前的数据形态）
    u = _usage(other, shared)
    assert u["state"] == "shared" and u["rows"] == [] and u["runs"] == 0


def test_running_job_shows_usage_so_far(client):
    login(client)
    me = _uid(client)
    item, ver = _seed(me, cues=CUES, job_status="running")
    _rec(me, _job_of(ver), tin=10, tout=5)
    assert _usage(client, item)["rows"][0]["tokens_out"] == 5


def test_deleted_profile_keeps_model(client):
    login(client)
    me = _uid(client)
    item, ver = _seed(me, cues=CUES)
    _rec(me, _job_of(ver), tin=1000, tout=1000)  # 记录里已有模型名，profile_id 为空
    assert _usage(client, item)["rows"][0]["priced"] is True


# ---------------- 写记录时带上模型与域名 ----------------


def test_worker_records_model_and_host(client):
    login(client)
    pid = _translation_profile(client)
    job_id = _job(client, _video(client), pid, key="key-f109-0001")
    assert _upload(client, job_id).json()["accepted"]
    _run(FakeModel())
    with session_scope() as db:
        recs = db.scalars(select(UsageRecord).where(UsageRecord.job_id == job_id)).all()
    assert recs and all(r.model == "m-translate" and r.endpoint_host == "93.184.216.34" for r in recs)


def test_gemini_output_includes_thinking():
    def handler(req):
        return httpx.Response(200, json={"candidates": [{"content": {"parts": [{"text": "{}"}]}}], "usageMetadata": {"promptTokenCount": 100, "candidatesTokenCount": 20, "thoughtsTokenCount": 300}})

    attempts: list[Attempt] = []
    with httpx.Client(transport=httpx.MockTransport(handler)) as http:
        tr.translate(http, "gemini", "https://generativelanguage.googleapis.com", "gemini-3.8-flash", "k", "s", "u", attempts)
    assert (attempts[-1].tokens_in, attempts[-1].tokens_out) == (100, 320)


# ---------------- 早期记录补齐（迁移，Q4） ----------------


def _backfill_sql() -> str:
    path = Path(__file__).resolve().parent.parent / "migrations" / "versions" / "c8e1f3a5b7d9_f10_9_usage_model.py"
    spec = importlib.util.spec_from_file_location("m_f10_9", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod.BACKFILL_SQL


def test_backfill_rule(client):
    login(client)
    me = _uid(client)
    saved_at = T1
    with session_scope() as db:
        db.add(ModelProfile(id="mp_f109", owner_id=me, purpose="asr", protocol="openai_compatible", endpoint="https://API.groq.com/openai/v1", model="whisper-large-v3-turbo", updated_at=saved_at))
        for i, (at, proto) in enumerate([(saved_at + timedelta(hours=1), "openai_compatible"), (saved_at - timedelta(hours=1), "openai_compatible"), (saved_at + timedelta(hours=1), "whisperx")]):
            db.add(UsageRecord(id=9100 + i, owner_id=me, profile_id="mp_f109", protocol=proto, operation="asr", audio_ms=1000, outcome="ok", created_at=at))
    with session_scope() as db:
        db.execute(text(_backfill_sql()))
        got = {r.id: (r.model, r.endpoint_host) for r in db.scalars(select(UsageRecord).where(UsageRecord.id.in_([9100, 9101, 9102])))}
    assert got[9100] == ("whisper-large-v3-turbo", "api.groq.com")  # 配置之后没改过：补上
    assert got[9101] == (None, None)  # 配置后来又保存过：认不准
    assert got[9102] == (None, None)  # 协议不同：认不准
