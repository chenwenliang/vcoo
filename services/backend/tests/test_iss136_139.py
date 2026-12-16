"""PLAN-015-v1-A3（ISS-136、ISS-137、ISS-138 重试与记录部分、ISS-139）：模型调用失败后的分类与再发、限流与余额、
处理程序查域名的时机、配置失效不空转、测试连接临时失败保留能力、服务商请求编号。

服务商回答用官方文档的样例（2026-10-28 查阅，原文未实测）；模型调用用 httpx.MockTransport 或替换解析函数模拟，
不访问外部服务（T12 的 .invalid 域名真实解析放在真实检查 tests/real/iss136_139_check.mjs）；
T2b / T5b 用本机真实连接（127.0.0.1）确认 httpx / httpcore 的异常确实按“已发出 / 没发出去”区分（独立审查建议，防升级后悄悄改变）。
"""

from __future__ import annotations

import os
import socket
import subprocess
import sys

from datetime import timedelta

import httpx
import pytest
from sqlalchemy import select, update

from tests.conftest import ROOT, login
from tests.test_audio_path import Capture, Fake, _start, _status, drive
from tests.test_engine import items, plan_once, talk
from tests.test_human_path import FakeModel, _cues, _job, _translation_profile, _upload, _video
from tests.test_profiles import save
from vco.adapters import http_call
from vco.adapters.http_call import Attempt, CallError, guarded_transport
from vco.adapters.models import run_capability_test
from vco.app.common import utcnow
from vco.config import get_settings
from vco.db import session_scope
from vco.models import AsrSegment, Job, ModelProfile, UsageRecord
from vco.worker import audio as A
from vco.worker import engine as E
from vco.worker import main as worker


@pytest.fixture(autouse=True)
def _quick(monkeypatch):
    s = get_settings()
    monkeypatch.setattr(A, "SETTLE_S", 0.0)
    monkeypatch.setattr("vco.adapters.http_call.time.sleep", lambda s: None)


def _resp(status, body=None, host="api.openai.com", headers=None):
    return httpx.Response(status, json=body if body is not None else {}, headers=headers or {}, request=httpx.Request("POST", f"https://{host}/v1/chat/completions"))


def _send(build_once):
    calls, attempts = [], []

    def build():
        calls.append(1)
        return build_once()

    with pytest.raises(CallError) as e:
        http_call.send(None, "translate", attempts, build)
    return e.value, attempts, len(calls)


# ---------------- T1 分类规则逐行 ----------------

OPENAI_RATE = {"error": {"message": "Rate limit reached for gpt-x in organization org-1 on requests per min (RPM): Limit 3. Visit https://platform.openai.com/account/rate-limits to learn more. You can increase your rate limit by adding a payment method to your account at https://platform.openai.com/account/billing.", "type": "requests", "code": "rate_limit_exceeded"}}
GROQ_RATE = {"error": {"message": "Rate limit reached for model `whisper-large-v3-turbo` on seconds of audio per hour (ASPH). Need more tokens? Upgrade to Dev Tier today at https://console.groq.com/settings/billing", "type": "seconds", "code": "rate_limit_exceeded"}}
GEMINI_RATE = {"error": {"code": 429, "message": "You exceeded your current quota, please check your plan and billing details.", "status": "RESOURCE_EXHAUSTED"}}
GEMINI_DAILY = {"error": {"code": "quota_exceeded", "message": "Daily quota exceeded. Check your plan and billing details."}}
ANTHROPIC_RATE = {"type": "error", "error": {"type": "rate_limit_error", "message": "This request would exceed your organization's rate limit."}}
ANTHROPIC_CREDIT = {"type": "error", "error": {"type": "invalid_request_error", "message": "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."}}
GEMINI_BILLING = {"error": {"code": 400, "message": "This API method requires billing to be enabled.", "status": "FAILED_PRECONDITION"}}
GEMINI_LOCATION = {"error": {"code": 400, "message": "User location is not supported for the API use.", "status": "FAILED_PRECONDITION"}}
ANTHROPIC_OVERLOADED = {"type": "error", "error": {"type": "overloaded_error", "message": "Overloaded"}}

RULES = [
    # (说明, 状态码, 回答, 地址, 错误码, 费用类别, 发了几次, 稍后可再试)
    ("OpenAI 限流（带 billing 链接）", 429, OPENAI_RATE, "api.openai.com", "model.rate_limited", "error", 1, False),
    ("Groq 限流（带 billing 链接）", 429, GROQ_RATE, "api.groq.com", "model.rate_limited", "error", 1, False),
    ("Gemini 每分钟限流（正文提到 quota、billing）", 429, GEMINI_RATE, "generativelanguage.googleapis.com", "model.rate_limited", "error", 1, False),
    ("Gemini 每天额度（Q2 按限流）", 429, GEMINI_DAILY, "generativelanguage.googleapis.com", "model.rate_limited", "error", 1, False),
    ("Anthropic 限流", 429, ANTHROPIC_RATE, "api.anthropic.com", "model.rate_limited", "error", 1, False),
    ("OpenAI insufficient_quota（code）", 429, {"error": {"code": "insufficient_quota", "message": "You exceeded your current quota"}}, "api.openai.com", "model.quota_exceeded", "error", 1, False),
    ("OpenAI insufficient_quota（type）", 429, {"error": {"type": "insufficient_quota", "message": "x"}}, "api.openai.com", "model.quota_exceeded", "error", 1, False),
    ("OpenAI credit_balance_exhausted", 429, {"error": {"code": "credit_balance_exhausted", "message": "Credit balance exhausted"}}, "api.openai.com", "model.quota_exceeded", "error", 1, False),
    ("OpenAI organization_spend_limit_exceeded", 429, {"error": {"code": "organization_spend_limit_exceeded"}}, "api.openai.com", "model.quota_exceeded", "error", 1, False),
    ("OpenAI project_spend_limit_exceeded", 429, {"error": {"code": "project_spend_limit_exceeded"}}, "api.openai.com", "model.quota_exceeded", "error", 1, False),
    ("OpenAI organization_usage_limit_exceeded", 429, {"error": {"code": "organization_usage_limit_exceeded"}}, "api.openai.com", "model.quota_exceeded", "error", 1, False),
    ("402", 402, {"type": "error", "error": {"type": "billing_error", "message": "x"}}, "api.anthropic.com", "model.quota_exceeded", "error", 1, False),
    ("Anthropic 400 余额太低", 400, ANTHROPIC_CREDIT, "api.anthropic.com", "model.quota_exceeded", "error", 1, False),
    ("Gemini 400 未开通计费", 400, GEMINI_BILLING, "generativelanguage.googleapis.com", "model.quota_exceeded", "error", 1, False),
    ("Gemini 400 所在地区不支持（不是余额）", 400, GEMINI_LOCATION, "generativelanguage.googleapis.com", "model.invalid_response", "error", 1, False),
    ("400 正文顺带提到 billing（不是余额）", 400, {"error": {"code": "invalid_value", "message": "see the billing docs for limits"}}, "api.openai.com", "model.invalid_response", "error", 1, False),
    ("OpenAI 500", 500, {}, "api.openai.com", "model.provider_error", "unknown", 1, False),
    ("OpenAI 502", 502, {}, "api.openai.com", "model.provider_error", "unknown", 1, False),
    ("OpenAI 503", 503, {"error": {"type": "service_unavailable_error", "code": "server_is_overloaded"}}, "api.openai.com", "model.provider_error", "unknown", 1, False),
    ("Gemini 504", 504, {}, "generativelanguage.googleapis.com", "model.provider_error", "unknown", 1, False),
    ("Cloudflare 524", 524, {}, "asr.example.com", "model.provider_error", "unknown", 1, False),
    ("Anthropic 529（Q1 不再算可以再试）", 529, ANTHROPIC_OVERLOADED, "api.anthropic.com", "model.provider_error", "unknown", 1, False),
    ("Groq 500（官方：不收费）", 500, {}, "api.groq.com", "model.provider_error", "error", http_call.MAX_ATTEMPTS, True),
    ("Groq 502", 502, {}, "api.groq.com", "model.provider_error", "error", http_call.MAX_ATTEMPTS, True),
    ("Groq 503", 503, {}, "api.groq.com", "model.provider_error", "error", http_call.MAX_ATTEMPTS, True),
    ("Groq 504（官方没写）", 504, {}, "api.groq.com", "model.provider_error", "unknown", 1, False),
    ("Cloudflare 530（请求没到达）", 530, {}, "x.trycloudflare.com", "model.network_error", "error", 1, True),
    ("401", 401, {}, "api.openai.com", "model.auth_failed", "error", 1, False),
    ("403", 403, {}, "api.openai.com", "model.auth_failed", "error", 1, False),
    ("404", 404, {}, "api.openai.com", "model.not_found", "error", 1, False),
    ("302", 302, {}, "api.openai.com", "model.unexpected_redirect", "error", 1, False),
]


@pytest.mark.parametrize(("name", "status", "body", "host", "code", "outcome", "sent", "later"), RULES, ids=[r[0] for r in RULES])
def test_t1_rules(name, status, body, host, code, outcome, sent, later):
    err, attempts, n = _send(lambda: _resp(status, body, host))
    assert (err.code, n, err.safe_retry) == (code, sent, later), name
    assert [a.outcome for a in attempts] == [outcome] * sent, name
    assert err.outcome == outcome, name


# ---------------- T2、T5 传输错误 ----------------


@pytest.mark.parametrize("exc", [httpx.ReadError, httpx.RemoteProtocolError, httpx.WriteError])
def test_t2_sent_then_broken_is_not_sent_again(exc):
    def boom():
        raise exc("broken", request=httpx.Request("POST", "https://api.openai.com/v1"))

    err, attempts, n = _send(boom)
    assert (err.code, n, err.safe_retry, err.outcome) == ("model.network_error", 1, False, "unknown")
    assert [(a.outcome, a.error) for a in attempts] == [("unknown", "model.network_error")]


@pytest.mark.parametrize("exc", [httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout])
def test_t5_not_sent_is_sent_again(exc):
    def boom():
        raise exc("down", request=httpx.Request("POST", "https://api.openai.com/v1"))

    err, attempts, n = _send(boom)
    assert (err.code, n, err.safe_retry, err.outcome) == ("model.network_error", http_call.MAX_ATTEMPTS, True, "error")
    assert [a.outcome for a in attempts] == ["error"] * http_call.MAX_ATTEMPTS


# ---------------- T3 / T6 / T7 / T8 处理程序里不再重发 ----------------


class TrFake(Fake):
    """翻译按 tr_plan 依次给出错误回答，之后正常。"""

    def __init__(self, tr_plan=None, **kw):
        super().__init__(**kw)
        self.tr_plan = list(tr_plan or [])
        self.tr_errors = 0

    def handler(self, req):
        if not req.url.path.endswith("/audio/transcriptions") and self.tr_plan:
            self.tr_errors += 1
            return self.tr_plan.pop(0)
        return super().handler(req)


def _outcomes(op):
    with session_scope() as db:
        return db.scalars(select(UsageRecord.outcome).where(UsageRecord.operation == op).order_by(UsageRecord.id)).all()


def test_t6_streaming_translation_503_not_redone(client):
    job_id = _start(client, duration_ms=3_000)
    Capture(client, job_id).send(talk(3))
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "ended"})
    fake = TrFake(tr_plan=[httpx.Response(503)] * 12)
    drive(fake)
    assert fake.tr_errors == 1  # 只发了 1 次，不在请求内连发、也不稍后重做
    assert _outcomes("translate") == ["unknown"]
    assert [r[2] for r in items("translate")] == ["failed"]
    assert _status(client, job_id)["status"] == "partial"


def test_t7_streaming_asr_502_becomes_unknown_gap(client):
    job_id = _start(client, duration_ms=3_000)
    Capture(client, job_id).send(talk(3))
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "ended"})
    fake = Fake(asr_plan=[httpx.Response(502)] * 12)
    drive(fake)
    assert len(fake.asr_calls) == 1
    assert _outcomes("asr") == ["unknown"]
    with session_scope() as db:
        assert [s.status for s in db.scalars(select(AsrSegment)) if s.status != "silent"] == ["unknown"]


def test_t8_human_path_529_one_call_then_gap(client):
    login(client)
    pid = _translation_profile(client)
    job_id = _job(client, _video(client), pid)
    _upload(client, job_id, _cues(45))  # 两批：8 + 37（第一批先翻 8 句，ISS-180）
    fake = FakeModel(plan=[httpx.Response(529, json=ANTHROPIC_OVERLOADED)])
    for _ in range(20):
        if not worker.process_one("w1", http_factory=fake.factory()):
            break
    assert len(fake.calls) == 2  # 第一批 529 只发 1 次、记缺口；第二批照常
    j = _status(client, job_id)
    assert j["status"] == "partial" and j["progress"]["failed"] == 8
    assert _outcomes("translate") == ["unknown", "ok"]


# ---------------- T9 限流不再误判为余额不足 ----------------


def test_t9_human_path_rate_limit_with_billing_link_waits(client):
    login(client)
    pid = _translation_profile(client)
    job_id = _job(client, _video(client), pid)
    _upload(client, job_id)
    fake = FakeModel(plan=[httpx.Response(429, json=OPENAI_RATE, headers={"retry-after": "1"})])
    for _ in range(20):
        with session_scope() as db:
            db.execute(update(Job).where(Job.id == job_id).values(run_after=utcnow() - timedelta(seconds=1)))
        if not worker.process_one("w1", http_factory=fake.factory()):
            break
    j = _status(client, job_id)
    assert j["status"] == "completed" and j["error_code"] is None


def test_t9_streaming_rate_limit_with_billing_link_waits(client):
    job_id = _start(client, duration_ms=3_000)
    Capture(client, job_id).send(talk(3))
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "ended"})
    fake = Fake(asr_plan=[httpx.Response(429, json=GROQ_RATE, headers={"retry-after": "1"})])
    drive(fake)
    assert _status(client, job_id)["status"] == "completed"


# ---------------- T10–T12 查域名 ----------------


def _hostname_profiles():
    with session_scope() as db:
        db.execute(update(ModelProfile).where(ModelProfile.purpose == "asr").values(endpoint="https://asr.example.com/v1"))
        db.execute(update(ModelProfile).where(ModelProfile.purpose == "translation").values(endpoint="https://tr.example.com/v1"))


def _count_lookups(monkeypatch):
    seen = []

    def lookup(host, port):
        seen.append(host)
        return ["93.184.216.34"]

    monkeypatch.setattr("vco.domain.endpoints.system_resolver", lookup)
    return seen


def test_t10_worker_does_not_look_up_names_while_holding_the_job(client, monkeypatch):
    job_id = _start(client, duration_ms=3_000)
    _hostname_profiles()
    seen = _count_lookups(monkeypatch)
    Capture(client, job_id).send(talk(3))
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "ended"})
    drive(Fake())  # 模拟服务不经过真正连接；安排者、执行者都不该查域名
    assert _status(client, job_id)["status"] == "completed"
    assert seen == []


def test_t10_human_path_does_not_look_up_names(client, monkeypatch):
    login(client)
    pid = _translation_profile(client)
    _hostname_profiles()
    seen = _count_lookups(monkeypatch)
    job_id = _job(client, _video(client), pid)
    _upload(client, job_id)
    for _ in range(20):
        if not worker.process_one("w1", http_factory=FakeModel().factory()):
            break
    assert _status(client, job_id)["status"] == "completed"
    assert seen == []


def _gai(errno):
    def resolver(host, port):
        raise socket.gaierror(errno, "test")

    return resolver


def _guarded(resolver):
    return lambda: httpx.Client(transport=guarded_transport(exempt=frozenset(), resolver=resolver), follow_redirects=False, trust_env=False)


def test_t11_temporary_lookup_failure_retried_later_job_keeps_running(client, monkeypatch):
    job_id = _start(client, duration_ms=3_000)
    _hostname_profiles()
    monkeypatch.setattr("vco.domain.endpoints.system_resolver", _gai(socket.EAI_AGAIN))  # 改前：安排者查域名失败就停任务
    Capture(client, job_id).send(talk(3))
    plan_once()
    assert _status(client, job_id)["status"] == "running"
    E.process_item("w1:s0", http_factory=_guarded(_gai(socket.EAI_AGAIN)))
    assert _status(client, job_id)["status"] == "running"
    row = items("asr")[0]
    assert row[2] == "queued" and row[6] == 1  # 稍后再试（没发出去，不收费）
    assert _outcomes("asr") == ["error"] * http_call.MAX_ATTEMPTS


def test_t12_name_does_not_exist_needs_attention(client, monkeypatch):
    job_id = _start(client, duration_ms=3_000)
    _hostname_profiles()
    monkeypatch.setattr("vco.domain.endpoints.system_resolver", _gai(socket.EAI_NONAME))
    Capture(client, job_id).send(talk(3))
    plan_once()
    E.process_item("w1:s0", http_factory=_guarded(_gai(socket.EAI_NONAME)))
    j = _status(client, job_id)
    assert j["status"] == "blocked_configuration" and j["error_code"] == "model.unexpected_redirect" and j["error_purpose"] == "asr"
    assert items("asr")[0][2] == "queued"  # 改好地址后继续这一段
    assert _outcomes("asr") == ["error"]


def test_t12_capability_test_name_does_not_exist():
    with _guarded(_gai(socket.EAI_NONAME))() as http:
        r = run_capability_test(http, "openai_compatible", "translation", "https://gone.example.com/v1", "gpt-x", "sk-test-0000")
    assert r.error_code == "profile.endpoint_invalid" and [a.outcome for a in r.attempts] == ["error"]


def test_t13_private_address_still_blocked():
    with _guarded(lambda h, p: ["10.0.0.5"])() as http:
        r = run_capability_test(http, "openai_compatible", "translation", "https://inner.example.com/v1", "gpt-x", "sk-test-0000")
    assert r.error_code == "profile.endpoint_blocked"


# ---------------- T14–T16 配置失效不空转 ----------------


def _queue_translation(client):
    job_id = _start(client, duration_ms=3_000)
    Capture(client, job_id).send(talk(3))
    fake = Fake()
    plan_once()
    E.process_item("w1:s0", http_factory=fake.factory())  # 识别
    plan_once()  # 排上翻译
    assert [r[2] for r in items("translate")] == ["queued"]
    return job_id, fake


def test_t14_translation_profile_changed_with_only_queued_items_needs_attention(client):
    job_id, fake = _queue_translation(client)
    login(client)
    r = client.post("/api/v1/model-profiles", json={"purpose": "translation", "protocol": "openai_compatible", "endpoint": "https://93.184.216.34/v1", "model": "m-other", "api_key": "sk-test-key-9999"})
    assert r.json()["test_status"] == "untested"
    E.process_item("w1:s0", http_factory=fake.factory())  # 执行者：配置不可用，放回队列
    plan_once()
    j = _status(client, job_id)
    assert j["status"] == "blocked_configuration" and j["error_code"] == "configuration.capability_unverified" and j["error_purpose"] == "translation"
    assert [r[2] for r in items("translate")] == ["queued"]


def test_t15_asr_profile_unusable_with_only_queued_items_needs_attention(client):
    """回归（Q4 核对结论）：排队中的识别段对应的声音包在识别完之前一直是“已收到”，安排者每轮都会检查识别配置，
    按实际代码识别不会空转（engine._plan_cut、audio._cleanup）；改前改后都应通过。"""
    job_id = _start(client)
    Capture(client, job_id).send(talk(6))
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "ended"})
    plan_once()
    assert items("asr") and all(r[2] == "queued" for r in items("asr"))
    with session_scope() as db:
        db.execute(update(ModelProfile).where(ModelProfile.purpose == "asr").values(capabilities={}))
    E.process_item("w1:s0", http_factory=Fake().factory())
    plan_once()
    j = _status(client, job_id)
    assert j["status"] == "blocked_configuration" and j["error_purpose"] == "asr"


def test_t16_after_fix_queued_translation_continues(client):
    job_id, fake = _queue_translation(client)
    with session_scope() as db:
        db.execute(update(ModelProfile).where(ModelProfile.purpose == "translation").values(capabilities={}))
    plan_once()
    assert _status(client, job_id)["status"] == "blocked_configuration"
    with session_scope() as db:
        db.execute(update(ModelProfile).where(ModelProfile.purpose == "translation").values(capabilities={"translate": "supported"}))
    assert client.post(f"/api/v1/jobs/{job_id}/resume").status_code == 200
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "ended"})
    drive(fake)
    assert _status(client, job_id)["status"] == "completed"
    assert [r[2] for r in items("translate")] == ["done"]


# ---------------- T17、T18 测试连接保留能力（DEC-011 ④） ----------------


@pytest.fixture
def provider(app):
    class P:
        handler = None
        calls: list = []

    def h(req):
        P.calls.append(req)
        return P.handler(req)

    app.state.model_http_factory = lambda: httpx.Client(transport=httpx.MockTransport(h), follow_redirects=False)
    app.state.endpoint_resolver = lambda h, p: ["93.184.216.34"]
    return P


def _verified(client):
    login(client)
    pid = save(client).json()["id"]
    with session_scope() as db:
        db.execute(update(ModelProfile).where(ModelProfile.id == pid).values(capabilities={"translate": "supported"}, test_status="passed"))
    return pid


def _raise(exc):
    def h(req):
        raise exc("x", request=req)

    return h


KEEP = [
    ("限流", lambda req: httpx.Response(429, json=OPENAI_RATE), "model.rate_limited"),
    ("超时", _raise(httpx.ReadTimeout), "model.timeout"),
    ("连不上", _raise(httpx.ConnectError), "model.network_error"),
    ("回答断开", _raise(httpx.ReadError), "model.network_error"),
    ("服务商出错", lambda req: httpx.Response(503), "model.provider_error"),
    ("余额不足（Q3）", lambda req: httpx.Response(429, json={"error": {"code": "insufficient_quota"}}), "model.quota_exceeded"),
]


@pytest.mark.parametrize(("name", "handler", "code"), KEEP, ids=[k[0] for k in KEEP])
def test_t17_temporary_test_failure_keeps_verified_capability(client, provider, name, handler, code):
    pid = _verified(client)
    provider.handler = handler
    r = client.post(f"/api/v1/model-profiles/{pid}/test").json()
    assert r["test_status"] == "failed" and r["test_error_code"] == code, name
    assert r["capabilities"] == {"translate": "supported"} and r["usable"], name


CLEAR = [
    ("密钥错误", lambda req: httpx.Response(401), "model.auth_failed"),
    ("找不到模型", lambda req: httpx.Response(404), "model.not_found"),
    ("回答无法识别", lambda req: httpx.Response(200, json={"choices": []}), "model.invalid_response"),
]


@pytest.mark.parametrize(("name", "handler", "code"), CLEAR, ids=[k[0] for k in CLEAR])
def test_t18_real_test_failure_still_clears_capability(client, provider, name, handler, code):
    pid = _verified(client)
    provider.handler = handler
    r = client.post(f"/api/v1/model-profiles/{pid}/test").json()
    assert r["test_error_code"] == code and r["capabilities"] == {} and not r["usable"], name


# ---------------- T19、T20 请求编号 ----------------


@pytest.mark.parametrize(("headers", "rid"), [({"x-request-id": "req_openai_1"}, "req_openai_1"), ({"request-id": "req_011CS"}, "req_011CS"), ({}, None)])
def test_t19_request_id_on_attempt(headers, rid):
    attempts: list[Attempt] = []
    http_call.send(None, "translate", attempts, lambda: _resp(200, {"ok": True}, headers=headers))
    assert attempts[-1].request_id == rid
    err, attempts, _ = _send(lambda: _resp(401, {}, headers=headers))
    assert attempts[-1].request_id == rid


def test_t19_request_id_saved_with_usage(client, provider):
    login(client)
    pid = save(client).json()["id"]
    content = '{"items":[{"id":"s1","text":"早上好。"}]}'
    provider.handler = lambda req: httpx.Response(200, headers={"x-request-id": "req_abc"}, json={"choices": [{"message": {"content": content}}], "usage": {"prompt_tokens": 20, "completion_tokens": 5}})
    client.post(f"/api/v1/model-profiles/{pid}/test")
    with session_scope() as db:
        u = db.scalars(select(UsageRecord)).one()
        assert (u.request_id, u.tokens_in, u.tokens_out) == ("req_abc", 20, 5)


def test_t19_request_id_saved_in_worker_paths(client):
    login(client)
    pid = _translation_profile(client)
    job_id = _job(client, _video(client), pid)
    _upload(client, job_id)

    class WithId(FakeModel):
        def handler(self, req):
            r = super().handler(req)
            return httpx.Response(r.status_code, headers={"x-request-id": "req_worker"}, content=r.content)

    for _ in range(20):
        if not worker.process_one("w1", http_factory=WithId().factory()):
            break
    with session_scope() as db:
        assert db.scalars(select(UsageRecord.request_id)).all() == ["req_worker"]


def test_t19_request_id_saved_in_asr_path(client):
    job_id = _start(client, duration_ms=3_000)
    Capture(client, job_id).send(talk(3))
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "ended"})

    class WithId(Fake):
        def handler(self, req):
            r = super().handler(req)
            rid = "req_asr" if req.url.path.endswith("/audio/transcriptions") else "req_tr"
            return httpx.Response(r.status_code, headers={"x-request-id": rid}, content=r.content)

    drive(WithId())
    with session_scope() as db:
        rows = db.execute(select(UsageRecord.operation, UsageRecord.request_id).order_by(UsageRecord.id)).all()
    assert [tuple(r) for r in rows] == [("asr", "req_asr"), ("translate", "req_tr")]


def test_t20_migration_up_down_up():
    db = "vco_test_mig_a3"
    url = f"postgresql+psycopg://vco:vco-dev-only@127.0.0.1:5432/{db}"
    subprocess.run(["dropdb", "--if-exists", db], check=True)
    subprocess.run(["createdb", "-O", "vco", db], check=True)
    env = {**os.environ, "VCO_DATABASE_URL": url}
    cq = "select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'usage_records' and column_name = 'request_id'"
    cols = lambda: int(subprocess.run(["psql", "-d", db, "-Atc", cq], check=True, capture_output=True, text=True).stdout.strip())  # noqa: E731
    alembic = lambda *a: subprocess.run([sys.executable, "-m", "alembic", *a], cwd=ROOT, env=env, check=True, capture_output=True)  # noqa: E731
    try:
        alembic("upgrade", "head")
        assert cols() == 1
        alembic("downgrade", "e1c3a5b7d9f2")
        assert cols() == 0
        alembic("upgrade", "head")
        assert cols() == 1
    finally:
        subprocess.run(["dropdb", "--if-exists", db], check=True)


# ---------------- T21 费用三类的记法（A3b 起按三类显示，见 test_iss138_cost） ----------------


def test_t21_counted_outcomes_unchanged():
    from vco.app import usage

    # A3 记下的三种结果对应三类（PLAN-015-v1-A3b 改写：以前这里检查旧口径 COUNTED == ("ok", "unknown")）
    assert usage.OUTCOMES == ("ok", "unknown", "error")
    assert [usage.kind_of(o, False) for o in usage.OUTCOMES] == [usage.CHARGED, usage.MAYBE, usage.FREE]


# ---------------- 独立审查后补充 ----------------


def test_deeply_nested_error_body_does_not_escape():
    """独立审查低 1：429 / 200 回答是嵌套极深的 JSON 时不抛 RecursionError（不漏记费用），按限流 / 回答无法识别处理。"""
    deep = "[" * 200_000
    err, attempts, n = _send(lambda: httpx.Response(429, content=deep.encode(), request=httpx.Request("POST", "https://api.openai.com/v1")))
    assert (err.code, n, [a.outcome for a in attempts]) == ("model.rate_limited", 1, ["error"])
    with pytest.raises(CallError) as e:
        http_call.read_json(httpx.Response(200, content=deep.encode()))
    assert e.value.code == "model.invalid_response"


def _local_server(handle):
    """本机 127.0.0.1 上的一次性服务：每个连接交给 handle(conn) 处理。返回（端口, 收到的连接数列表, 关闭函数）。"""
    import threading

    srv = socket.socket()
    srv.bind(("127.0.0.1", 0))
    srv.listen(8)
    seen: list[int] = []

    def loop():
        while True:
            try:
                conn, _ = srv.accept()
            except OSError:
                return
            seen.append(1)
            try:
                handle(conn)
            finally:
                conn.close()

    threading.Thread(target=loop, daemon=True).start()
    return srv.getsockname()[1], seen, srv.close


def _local_client(port):
    return httpx.Client(transport=guarded_transport(exempt=frozenset({("127.0.0.1", port)})), timeout=httpx.Timeout(5, connect=2), follow_redirects=False, trust_env=False)


def test_t2b_real_socket_closed_after_request_is_sent_once():
    """本机真实连接：对方读完请求就断开（没有回答）→ 只发 1 次、记“可能收费”。"""

    def handle(conn):
        conn.recv(65536)

    port, seen, close = _local_server(handle)
    try:
        attempts: list[Attempt] = []
        with _local_client(port) as http, pytest.raises(CallError) as e:
            http_call.send(http, "translate", attempts, lambda: http_call.post(http, f"http://127.0.0.1:{port}/v1/chat/completions", json={"x": 1}))
        assert (e.value.code, e.value.outcome, e.value.safe_retry, len(seen)) == ("model.network_error", "unknown", False, 1)
    finally:
        close()


def test_t5b_real_socket_refused_is_sent_again():
    """本机真实连接：端口没人监听（连接被拒绝）→ 连发 3 次、记“确认未收费”、可以稍后再试。"""
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    attempts: list[Attempt] = []
    with _local_client(port) as http, pytest.raises(CallError) as e:
        http_call.send(http, "translate", attempts, lambda: http_call.post(http, f"http://127.0.0.1:{port}/v1/chat/completions", json={"x": 1}))
    assert (e.value.code, e.value.safe_retry, [a.outcome for a in attempts]) == ("model.network_error", True, ["error"] * http_call.MAX_ATTEMPTS)
