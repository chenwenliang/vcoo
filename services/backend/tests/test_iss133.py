"""ISS-133（PLAN-013-v1）：测试连接也按真正翻译的规则检查模型抄回的原文开头结尾。

抄了但对不上 → 测试不通过（model.echo_mismatch）；一条都没抄 → 照旧通过；只在“翻译”用途检查（Q2）。
"""

from __future__ import annotations

import json

import httpx
import pytest

from tests.conftest import login
from tests.test_jobs import _create, _profiles, _video
from tests.test_profiles import provider, save  # noqa: F401  provider 为测试夹具
from vco.adapters.models import PROBE_TEXT
from vco.worker import main as worker

JA = "おはようございます。これは字幕翻訳の短いテストです。"


def _items(user_content: str, head: str | None, tail: str | None) -> str:
    items = json.loads(user_content)["items"]
    assert [i["text"] for i in items] == [PROBE_TEXT]
    out = []
    for i in items:
        o = {"id": i["id"], "text": JA}
        if head is not None:
            o["head"] = head
        if tail is not None:
            o["tail"] = tail
        out.append(o)
    return json.dumps({"items": out}, ensure_ascii=False)


def _chat(head: str | None, tail: str | None):
    def h(req):
        content = _items(json.loads(req.content)["messages"][-1]["content"], head, tail)
        return httpx.Response(200, json={"choices": [{"message": {"content": content}}], "usage": {"prompt_tokens": 20, "completion_tokens": 9}})

    return h


def _gemini(head: str | None, tail: str | None):
    def h(req):
        text = _items(json.loads(req.content)["contents"][-1]["parts"][0]["text"], head, tail)
        return httpx.Response(200, json={"candidates": [{"content": {"parts": [{"text": text}]}}]})

    return h


def _anthropic(head: str | None, tail: str | None):
    def h(req):
        text = _items(json.loads(req.content)["messages"][-1]["content"], head, tail)
        return httpx.Response(200, json={"content": [{"type": "text", "text": text}], "usage": {"input_tokens": 9, "output_tokens": 3}})

    return h


@pytest.mark.parametrize(
    ("head", "tail"),
    [
        ("Good morning. This", "the subtitle translation."),  # 照原样抄
        ("GOOD MORNING THIS", "ｔｈｅ subtitle translation"),  # 大小写、全角半角、标点不同：按真正翻译的规则放过
        (None, None),  # 一条都没抄：照旧通过
        ("Good morning. This", None),  # 只抄了开头：同“没抄”
    ],
)
def test_echo_ok_or_missing_passes(client, provider, head, tail):  # noqa: F811
    login(client)
    pid = save(client).json()["id"]
    provider.handler = _chat(head, tail)
    r = client.post(f"/api/v1/model-profiles/{pid}/test").json()
    assert r["test_status"] == "passed" and r["test_error_code"] is None and r["capabilities"] == {"translate": "supported"} and r["usable"]


@pytest.mark.parametrize(
    ("head", "tail"),
    [
        ("おはようございます。これは", "短いテストです。"),  # 把要抄的原文也翻译了
        ("Good morning. This", "字幕翻訳の短いテスト"),  # 开头对、结尾翻译了
        ("Hello there friend", "the subtitle translation."),  # 开头抄成别的
        ("", "the subtitle translation."),  # 开头是空的
    ],
)
def test_echo_mismatch_fails(client, provider, head, tail):  # noqa: F811
    login(client)
    pid = save(client).json()["id"]
    provider.handler = _chat(head, tail)
    r = client.post(f"/api/v1/model-profiles/{pid}/test").json()
    assert r["test_status"] == "failed" and r["test_error_code"] == "model.echo_mismatch" and r["capabilities"] == {} and not r["usable"]
    assert len(provider.calls) == 1  # 不重新请求


def test_echo_mismatch_same_for_gemini_and_anthropic_translation(client, provider):  # noqa: F811
    login(client)
    gid = save(client, protocol="gemini", endpoint="https://generativelanguage.example.com", model="gemini-x").json()["id"]
    provider.handler = _gemini("おはよう", "テストです。")
    assert client.post(f"/api/v1/model-profiles/{gid}/test").json()["test_error_code"] == "model.echo_mismatch"
    aid = save(client, protocol="anthropic", endpoint="https://anthropic.example.com", model="claude-x").json()["id"]
    provider.handler = _anthropic("おはよう", "テストです。")
    assert client.post(f"/api/v1/model-profiles/{aid}/test").json()["test_error_code"] == "model.echo_mismatch"


def test_asr_purpose_not_checked(client, provider):  # noqa: F811
    """Q2：“语音识别”用途借翻译这句话只验证密钥，不检查抄回，结果和以前一样。"""
    login(client)
    gid = save(client, purpose="asr", protocol="gemini", endpoint="https://generativelanguage.example.com", model="gemini-audio").json()["id"]
    provider.handler = _gemini("おはよう", "テストです。")
    r = client.post(f"/api/v1/model-profiles/{gid}/test").json()
    assert r["test_error_code"] is None and r["capabilities"] == {"asr_timestamps": "unknown"}
    aid = save(client, purpose="asr", protocol="anthropic", endpoint="https://anthropic.example.com", model="claude-x").json()["id"]
    provider.handler = _anthropic("おはよう", "テストです。")
    r = client.post(f"/api/v1/model-profiles/{aid}/test").json()
    assert r["test_error_code"] is None and r["capabilities"] == {"asr_timestamps": "unsupported"}


def test_verified_profile_retested_with_mismatch_blocks_new_job(client, provider):  # noqa: F811
    """Q3：已验证的不动；重新测试抄错后变“测试未通过”，用它开始生成停在“需要处理”。"""
    login(client)
    p = _profiles(client)  # 已验证（能力为 supported）
    assert {x["purpose"]: x["usable"] for x in client.get("/api/v1/model-profiles").json()["items"]}["translation"]
    provider.handler = _chat("おはよう", "テストです。")
    r = client.post(f"/api/v1/model-profiles/{p['translation']}/test").json()
    assert r["test_status"] == "failed" and r["test_error_code"] == "model.echo_mismatch" and not r["usable"]
    job_id = _create(client, _video(client), profiles=p).json()["job"]["id"]
    worker.process_one("w1")
    j = client.get(f"/api/v1/jobs/{job_id}").json()
    assert j["status"] == "blocked_configuration" and j["error_code"] == "configuration.capability_unverified"


def test_fake_provider_bad_echo_model(client, app):
    """模拟模式：模型名带 bad-echo 时抄回的原文对不上，供浏览器测试用。"""
    from vco.adapters.fake_provider import fake_http, fake_resolver

    app.state.model_http_factory = fake_http
    app.state.endpoint_resolver = fake_resolver
    login(client)
    pid = save(client, model="bad-echo-model").json()["id"]
    assert client.post(f"/api/v1/model-profiles/{pid}/test").json()["test_error_code"] == "model.echo_mismatch"
    pid = save(client, model="gpt-test").json()["id"]
    assert client.post(f"/api/v1/model-profiles/{pid}/test").json()["test_status"] == "passed"


@pytest.mark.parametrize(
    ("head", "tail"),
    [
        ("Good morning. This", "the subtitle translation."),
        ("GOOD MORNING THIS", "ｔｈｅ subtitle translation"),
        (None, None),
        ("Good morning. This", None),
        ("おはようございます。これは", "短いテストです。"),
        ("Good morning. This", "字幕翻訳の短いテスト"),
        ("", "the subtitle translation."),
        ("Good morning. This", ""),
        ("!!!", "the subtitle translation."),
    ],
)
def test_probe_and_real_translation_agree(head, tail):
    """独立审查低-2：同一份回答，测试连接不通过 ⇔ 真正翻译判为错开（两边用同一组函数，防止以后只改一边）。"""
    from vco.adapters.models import run_capability_test
    from vco.domain import translation as T
    from vco.worker import human

    handler = _chat(head, tail)
    with httpx.Client(transport=httpx.MockTransport(handler)) as http:
        probe = run_capability_test(http, "openai_compatible", "translation", "https://93.184.216.34/v1", "m", "k")
    plan = human.Plan("j", "u", None, "openai_compatible", "https://93.184.216.34/v1", "m", "k", [T.Sentence("s1", (T.Cue("c1", 0, 2000, PROBE_TEXT),))], [], "ja", "general", None)
    with httpx.Client(transport=httpx.MockTransport(handler)) as http:
        res = human.call(plan, http)
    assert probe.error_code in (None, "model.echo_mismatch")
    assert (probe.error_code == "model.echo_mismatch") == (res.misaligned > 0)
    assert (probe.error_code is None) == ("s1" in res.good)
