"""F05：模型配置、密钥只写不读、测试连接（模拟服务商；P3：OpenAI 真实调用未实测）。"""

from __future__ import annotations

import json

import httpx
import pytest
from sqlalchemy import select

from tests.conftest import login, new_client
from vco.db import session_scope
from vco.models import AuditLog, ProviderCredential, UsageRecord

KEY = "sk-test-abcdefgh-1234"


@pytest.fixture
def provider(app):
    """可编程的模拟服务商；记录收到的请求。"""

    class P:
        handler = None
        calls: list[httpx.Request] = []

    def transport_handler(req: httpx.Request):
        P.calls.append(req)
        return P.handler(req)

    app.state.model_http_factory = lambda: httpx.Client(transport=httpx.MockTransport(transport_handler), follow_redirects=False)
    app.state.endpoint_resolver = lambda h, p: ["93.184.216.34"]
    return P


def save(client, purpose="translation", protocol="openai_compatible", endpoint="https://api.example.com/v1", model="gpt-x", api_key=KEY):
    body = {"purpose": purpose, "protocol": protocol, "endpoint": endpoint, "model": model}
    if api_key is not None:
        body["api_key"] = api_key
    return client.post("/api/v1/model-profiles", json=body)


def test_save_never_returns_key(client, provider):
    login(client)
    r = save(client)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["key_mask"] == "••••1234" and body["has_key"] and body["test_status"] == "untested" and not body["usable"]
    text = json.dumps(client.get("/api/v1/model-profiles").json())
    assert KEY not in text and "sk-test" not in text
    with session_scope() as db:
        cred = db.scalars(select(ProviderCredential)).one()
        assert KEY.encode() not in cred.encrypted_secret
    assert provider.calls == []  # 保存不调用模型


def test_endpoint_change_requires_key(client, provider):
    login(client)
    save(client)
    r = save(client, endpoint="https://other.example.com/v1", api_key=None)
    assert r.status_code == 422 and r.json()["code"] == "profile.key_required"
    r = save(client, protocol="gemini", api_key=None)
    assert r.json()["code"] == "profile.key_required"
    # 只改模型名可不重输密钥
    assert save(client, model="gpt-y", api_key=None).status_code == 200


def test_first_save_requires_key(client, provider):
    login(client)
    assert save(client, api_key=None).json()["code"] == "profile.key_required"


def test_unsafe_endpoint_rejected(client, app):
    login(client)
    app.state.endpoint_resolver = lambda h, p: ["10.0.0.1"]
    r = save(client)
    assert r.status_code == 422 and r.json()["code"] == "profile.endpoint_blocked"


def test_replacing_key_deletes_old_credential(client, provider):
    login(client)
    save(client)
    save(client, api_key="sk-another-key-9999")
    with session_scope() as db:
        creds = db.scalars(select(ProviderCredential)).all()
        assert len(creds) == 1 and creds[0].mask == "••••9999"


def ja_items(user_content: str) -> str:
    """按真正翻译的 JSON 约定回复：每条给日文译文（测试连接与真正翻译用同一格式，代码检查 A2）。"""
    items = json.loads(user_content)["items"]
    return json.dumps({"items": [{"id": i["id"], "text": "おはようございます。これは字幕翻訳の短いテストです。"} for i in items]}, ensure_ascii=False)


def ok_chat(req):
    assert req.url.path == "/v1/chat/completions" and req.headers["authorization"] == f"Bearer {KEY}"
    content = ja_items(json.loads(req.content)["messages"][-1]["content"])
    return httpx.Response(200, json={"choices": [{"message": {"content": content}}], "usage": {"prompt_tokens": 20, "completion_tokens": 5}})


def test_translation_test_passes(client, provider):
    login(client)
    pid = save(client).json()["id"]
    provider.handler = ok_chat
    r = client.post(f"/api/v1/model-profiles/{pid}/test").json()
    assert r["test_status"] == "passed" and r["capabilities"] == {"translate": "supported"} and r["usable"]
    with session_scope() as db:
        u = db.scalars(select(UsageRecord)).one()
        assert (u.operation, u.outcome, u.tokens_in, u.tokens_out) == ("capability_test", "ok", 20, 5)


@pytest.mark.parametrize(
    "status,body,code",
    [
        (401, {"error": "bad key"}, "model.auth_failed"),
        (403, {}, "model.auth_failed"),
        (429, {"error": {"code": "insufficient_quota"}}, "model.quota_exceeded"),
        (402, {}, "model.quota_exceeded"),
        (429, {"error": "slow down"}, "model.rate_limited"),
        (404, {}, "model.not_found"),
        (302, {}, "model.unexpected_redirect"),
    ],
)
def test_provider_errors(client, provider, status, body, code):
    login(client)
    pid = save(client).json()["id"]
    provider.handler = lambda req: httpx.Response(status, json=body, headers={"retry-after": "7", "location": "https://evil.example/"})
    r = client.post(f"/api/v1/model-profiles/{pid}/test").json()
    assert r["test_status"] == "failed" and r["test_error_code"] == code and not r["usable"]
    if code == "model.rate_limited":
        assert r["retry_after_s"] == 7
    # 不跟随重定向：只请求了一次原地址
    assert all(c.url.host == "api.example.com" for c in provider.calls)


def test_5xx_not_sent_again_marked_unknown(client, provider, monkeypatch):
    """服务商出错可能已处理：只发 1 次，记“可能收费”（PLAN-015-v1-A3；原为连发 3 次）。"""
    monkeypatch.setattr("vco.adapters.http_call.time.sleep", lambda s: None)
    login(client)
    pid = save(client).json()["id"]
    provider.handler = lambda req: httpx.Response(503)
    r = client.post(f"/api/v1/model-profiles/{pid}/test").json()
    assert r["test_error_code"] == "model.provider_error" and len(provider.calls) == 1
    with session_scope() as db:
        assert db.scalars(select(UsageRecord.outcome)).all() == ["unknown"]


def test_5xx_then_success(client, provider, monkeypatch):
    """Groq 官方写明 5xx 不收费：再发，第二次成功（PLAN-015-v1-A3 Q1）。"""
    monkeypatch.setattr("vco.adapters.http_call.time.sleep", lambda s: None)
    login(client)
    pid = save(client, endpoint="https://api.groq.com/v1").json()["id"]
    seq = iter([httpx.Response(500), None])

    def h(req):
        r = next(seq)
        return r if r is not None else ok_chat(req)

    provider.handler = h
    assert client.post(f"/api/v1/model-profiles/{pid}/test").json()["test_status"] == "passed"


def test_timeout_not_retried_marked_unknown(client, provider):
    login(client)
    pid = save(client).json()["id"]

    def h(req):
        raise httpx.ReadTimeout("t", request=req)

    provider.handler = h
    r = client.post(f"/api/v1/model-profiles/{pid}/test").json()
    assert r["test_error_code"] == "model.timeout" and len(provider.calls) == 1
    with session_scope() as db:
        assert db.scalars(select(UsageRecord.outcome)).all() == ["unknown"]


def test_malformed_response(client, provider):
    login(client)
    pid = save(client).json()["id"]
    provider.handler = lambda req: httpx.Response(200, json={"choices": []})
    assert client.post(f"/api/v1/model-profiles/{pid}/test").json()["test_error_code"] == "model.invalid_response"
    provider.handler = lambda req: httpx.Response(200, text="<html>")
    assert client.post(f"/api/v1/model-profiles/{pid}/test").json()["test_error_code"] == "model.invalid_response"


def _real_translate_body(protocol: str, endpoint: str, model: str) -> dict:
    """真正翻译（adapters/translate.py）对同一句测试文字发出的请求。"""
    from vco.adapters import translate
    from vco.adapters.models import PROBE_TARGET, PROBE_TEXT
    from vco.domain import translation as T

    seen: list[httpx.Request] = []

    def h(req):
        seen.append(req)
        return httpx.Response(500)

    s1 = T.Sentence("s1", (T.Cue("c1", 0, 2000, PROBE_TEXT),))
    system, user = T.build_prompt([s1], [], PROBE_TARGET, "general", None)
    http = httpx.Client(transport=httpx.MockTransport(h))
    try:
        translate.translate(http, protocol, endpoint, model, KEY, system, user, [])
    except Exception:  # noqa: BLE001 只取请求
        pass
    return json.loads(seen[0].content)


@pytest.mark.parametrize(
    ("protocol", "endpoint", "model"),
    [("openai_compatible", "https://api.example.com/v1", "gpt-x"), ("gemini", "https://generativelanguage.example.com", "gemini-x"), ("anthropic", "https://anthropic.example.com", "claude-x")],
)
def test_capability_test_sends_same_request_as_real_translation(client, provider, protocol, endpoint, model, monkeypatch):
    """代码检查 A2：测试连接发出的请求与真正翻译逐项相同（取代旧的 max_completion_tokens / Anthropic 额度两项测试，PLAN-005-v2-F12.1 Q3）。"""
    monkeypatch.setattr("vco.adapters.http_call.time.sleep", lambda s: None)
    login(client)
    pid = save(client, protocol=protocol, endpoint=endpoint, model=model).json()["id"]
    provider.handler = lambda req: httpx.Response(500)
    client.post(f"/api/v1/model-profiles/{pid}/test")
    assert json.loads(provider.calls[0].content) == _real_translate_body(protocol, endpoint, model)


def test_reasoning_model_retries_without_temperature_like_real_translation(client, provider):
    """推理模型不接受 temperature / response_format：与真正翻译一样去掉后再试一次。"""
    login(client)
    pid = save(client).json()["id"]

    def h(req):
        body = json.loads(req.content)
        if "temperature" in body:
            return httpx.Response(400, json={"error": {"message": "Unsupported value: 'temperature' does not support 0"}})
        assert "response_format" not in body and "max_tokens" not in body
        return ok_chat(req)

    provider.handler = h
    assert client.post(f"/api/v1/model-profiles/{pid}/test").json()["test_status"] == "passed"
    assert len(provider.calls) == 2


def test_service_rejecting_real_translation_request_fails_test(client, provider):
    """服务两次都拒绝真正翻译的请求（例如不支持 JSON 回复）：测试连接失败，不再误报通过（F12.1-1）。"""
    login(client)
    pid = save(client).json()["id"]
    provider.handler = lambda req: httpx.Response(400, json={"error": {"message": "response_format is not supported"}})
    r = client.post(f"/api/v1/model-profiles/{pid}/test").json()
    assert r["test_status"] == "failed" and r["test_error_code"] == "model.invalid_response" and not r["usable"]


@pytest.mark.parametrize(
    "content",
    [
        "おはようございます。",  # 普通文字，不是真正翻译要求的 JSON
        json.dumps({"items": [{"id": "s1", "text": "。"}]}),  # 只有标点
        json.dumps({"items": [{"id": "s1", "text": "Good morning. This is a short test of the subtitle translation."}]}),  # 没翻译
        json.dumps({"items": [{"id": "other", "text": "おはよう"}]}),  # 编号不对
    ],
)
def test_translation_failing_real_checks_fails_test(client, provider, content):
    """译文没通过真正翻译的检查：测试连接失败（F12.1-1）。"""
    login(client)
    pid = save(client).json()["id"]
    provider.handler = lambda req: httpx.Response(200, json={"choices": [{"message": {"content": content}}]})
    r = client.post(f"/api/v1/model-profiles/{pid}/test").json()
    assert r["test_error_code"] == "model.invalid_response" and not r["usable"]


def test_whisperx_sends_same_request_as_real_recognition(client, provider):
    """代码检查 A2：WhisperX 识别测试连接与真正识别发出相同的请求（完整地址、只发 file、同样的声音）。"""
    from vco.adapters import asr
    from vco.adapters.models import _probe_pcm

    url = "https://asr.example.com/asr"
    login(client)
    pid = save(client, purpose="asr", protocol="whisperx", endpoint=url, model="whisperx").json()["id"]
    provider.handler = lambda req: httpx.Response(200, json={"segments": [{"start": 0.0, "end": 1.4, "text": "Good morning."}]})
    client.post(f"/api/v1/model-profiles/{pid}/test")
    seen: list[httpx.Request] = []

    def h(req):
        seen.append(req)
        return httpx.Response(200, json={"segments": []})

    pcm = _probe_pcm()
    asr.transcribe(httpx.Client(transport=httpx.MockTransport(h)), "whisperx", url, "whisperx", KEY, asr.to_wav(pcm), "wav", len(pcm) // 2, None, "", [])
    a, b = provider.calls[0], seen[0]
    assert (a.url, a.headers["authorization"]) == (b.url, b.headers["authorization"])
    boundary = lambda r: r.headers["content-type"].split("boundary=")[1].encode()  # noqa: E731
    assert a.content.replace(boundary(a), b"B") == b.content.replace(boundary(b), b"B")


def test_asr_sends_same_request_as_real_recognition(client, provider):
    """代码检查 A2：识别测试连接与真正识别发出相同的请求（同一地址、同样的表单字段与声音格式）。"""
    from vco.adapters import asr
    from vco.adapters.models import PROBE_OPUS, _probe_pcm
    from vco.domain import ogg

    login(client)
    pid = save(client, purpose="asr", model="whisper-1").json()["id"]
    provider.handler = lambda req: httpx.Response(200, json={"segments": [{"start": 0.0, "end": 1.4, "text": "Good morning."}]})
    client.post(f"/api/v1/model-profiles/{pid}/test")
    seen: list[httpx.Request] = []

    def h(req):
        seen.append(req)
        return httpx.Response(200, json={"segments": []})

    pcm = _probe_pcm()
    http = httpx.Client(transport=httpx.MockTransport(h))
    asr.transcribe(http, "openai_compatible", "https://api.example.com/v1", "whisper-1", KEY, asr.to_wav(pcm), "wav", len(pcm) // 2, None, "", [])
    # ISS-181 S3：测试连接接着用 Opus 样本再识别一次（记“能收 Opus”），与真正识别送 Opus 段的请求也相同
    opus = PROBE_OPUS.read_bytes()
    asr.transcribe(http, "openai_compatible", "https://api.example.com/v1", "whisper-1", KEY, opus, "opus", ogg.parse(opus).samples_16k, None, "", [])
    assert len(provider.calls) == 2 and len(seen) == 2
    boundary = lambda r: r.headers["content-type"].split("boundary=")[1].encode()  # noqa: E731
    for a, b in zip(provider.calls, seen, strict=True):
        assert (a.url, a.headers["authorization"]) == (b.url, b.headers["authorization"])
        assert a.content.replace(boundary(a), b"B") == b.content.replace(boundary(b), b"B")
    assert b'filename="audio.wav"' in seen[0].content and b'filename="audio.ogg"' in seen[1].content


def test_asr_with_segments_supported(client, provider):
    login(client)
    pid = save(client, purpose="asr", model="whisper-1").json()["id"]

    def h(req):
        assert req.url.path == "/v1/audio/transcriptions" and b"verbose_json" in req.content
        return httpx.Response(200, json={"text": "Good morning.", "segments": [{"start": 0.0, "end": 1.4, "text": "Good morning."}]})

    provider.handler = h
    r = client.post(f"/api/v1/model-profiles/{pid}/test").json()
    # ISS-181 S3：有合格时间时再用 Opus 样本识别一次，能收 Opus 的记 asr_opus（没测过的传 WAV，S3-Q5）
    assert r["capabilities"] == {"asr_timestamps": "supported", "asr_opus": "supported"} and r["usable"]
    assert [b'filename="audio.wav"' in c.content for c in provider.calls] == [True, False]


def test_asr_opus_rejected_is_unsupported_but_still_usable(client, provider):
    """ISS-181 S3（S3-Q5）：WAV 识别合格、Opus 样本被拒（如服务不认 ogg）：记 asr_opus = unsupported，配置照常可用（插件改传 WAV）"""
    login(client)
    pid = save(client, purpose="asr", model="whisper-1").json()["id"]

    def h(req):
        if b'filename="audio.ogg"' in req.content:
            return httpx.Response(400, json={"error": {"message": "Invalid file format."}})
        return httpx.Response(200, json={"text": "Good morning.", "segments": [{"start": 0.0, "end": 1.4, "text": "Good morning."}]})

    provider.handler = h
    r = client.post(f"/api/v1/model-profiles/{pid}/test").json()
    assert r["capabilities"] == {"asr_timestamps": "supported", "asr_opus": "unsupported"} and r["usable"]


def test_asr_opus_probe_timeout_keeps_test_usable(client, provider):
    """独立审查 L6：WAV 已合格、只有 Opus 样本这一次服务出错（不是拒收）：配置照常可用，asr_opus 记“不知道”（插件传 WAV）"""
    login(client)
    pid = save(client, purpose="asr", model="whisper-1").json()["id"]

    def h(req):
        if b'filename="audio.ogg"' in req.content:
            return httpx.Response(503, json={"error": {"message": "overloaded"}})
        return httpx.Response(200, json={"text": "Good morning.", "segments": [{"start": 0.0, "end": 1.4, "text": "Good morning."}]})

    provider.handler = h
    r = client.post(f"/api/v1/model-profiles/{pid}/test").json()
    assert r["capabilities"] == {"asr_timestamps": "supported", "asr_opus": "unknown"} and r["usable"] and r["test_error_code"] is None


def test_asr_without_timestamps_does_not_probe_opus(client, provider):
    """WAV 识别没有合格时间（不能用于字幕）时不再发 Opus 样本（不多花钱）"""
    login(client)
    pid = save(client, purpose="asr", model="whisper-1").json()["id"]
    provider.handler = lambda req: httpx.Response(200, json={"text": "Good morning."})
    r = client.post(f"/api/v1/model-profiles/{pid}/test").json()
    assert "asr_opus" not in r["capabilities"] and len(provider.calls) == 1


@pytest.mark.parametrize(
    "resp",
    [
        httpx.Response(200, json={"text": "Good morning."}),  # 只有文本
        httpx.Response(200, json={"text": "x", "segments": [{"start": 2.0, "end": 1.0, "text": "x"}]}),  # 时间码颠倒
        httpx.Response(200, json={"text": "x", "segments": [{"start": 99, "end": 100, "text": "x"}]}),  # 开始时间超出音频长度（真正识别也拒收；结束时间超出会截到末尾照常使用，见 test_whisperx）
        httpx.Response(200, json={"text": "x", "segments": [{"start": 0, "end": 1}]}),  # 缺文字
        httpx.Response(400, json={"error": "response_format not supported"}),
    ],
)
def test_asr_without_reliable_timestamps_not_usable(client, provider, resp):
    login(client)
    pid = save(client, purpose="asr").json()["id"]
    provider.handler = lambda req: resp
    r = client.post(f"/api/v1/model-profiles/{pid}/test").json()
    assert r["test_status"] == "passed" and r["capabilities"] == {"asr_timestamps": "unsupported"} and not r["usable"]


def test_gemini_and_anthropic(client, provider):
    login(client)
    gid = save(client, protocol="gemini", endpoint="https://generativelanguage.example.com", model="gemini-x").json()["id"]

    def gem(req):
        assert req.url.path.startswith("/v1beta/models/gemini-") and req.url.path.endswith(":generateContent") and req.headers["x-goog-api-key"] == KEY
        return httpx.Response(200, json={"candidates": [{"content": {"parts": [{"text": ja_items(json.loads(req.content)["contents"][-1]["parts"][0]["text"])}]}}]})

    provider.handler = gem
    assert client.post(f"/api/v1/model-profiles/{gid}/test").json()["usable"]

    aid = save(client, purpose="asr", protocol="anthropic", endpoint="https://anthropic.example.com", model="claude-x").json()["id"]

    def ant(req):
        assert req.url.path == "/v1/messages" and req.headers["x-api-key"] == KEY and req.headers["anthropic-version"]
        return httpx.Response(200, json={"content": [{"type": "text", "text": ja_items(json.loads(req.content)["messages"][-1]["content"])}], "usage": {"input_tokens": 9, "output_tokens": 3}})

    provider.handler = ant
    r = client.post(f"/api/v1/model-profiles/{aid}/test").json()
    assert r["capabilities"] == {"asr_timestamps": "unsupported"} and not r["usable"]

    # Gemini 用作识别：密钥可用，但字幕时间戳未验证，不启用
    gaid = save(client, purpose="asr", protocol="gemini", endpoint="https://generativelanguage.example.com", model="gemini-audio").json()["id"]
    provider.handler = gem
    r = client.post(f"/api/v1/model-profiles/{gaid}/test").json()
    assert r["capabilities"] == {"asr_timestamps": "unknown"} and not r["usable"]


def test_delete_key_and_profile(client, provider):
    login(client)
    pid = save(client).json()["id"]
    r = client.delete(f"/api/v1/model-profiles/{pid}/key").json()
    assert not r["has_key"] and r["key_mask"] is None
    r = client.post(f"/api/v1/model-profiles/{pid}/test")
    assert r.json()["code"] == "profile.key_required"
    assert client.delete(f"/api/v1/model-profiles/{pid}").status_code == 204
    assert client.get("/api/v1/model-profiles").json()["items"] == []


def test_other_users_profile_not_accessible(client, provider):
    login(client, "a@example.com")
    pid = save(client).json()["id"]
    c2 = new_client(client.app)
    login(c2, "b@example.com")
    assert c2.get("/api/v1/model-profiles").json()["items"] == []
    for method, path in [("post", f"/api/v1/model-profiles/{pid}/test"), ("delete", f"/api/v1/model-profiles/{pid}/key"), ("delete", f"/api/v1/model-profiles/{pid}")]:
        r = getattr(c2, method)(path)
        assert r.status_code == 404 and r.json()["code"] == "not_found"
    assert provider.calls == []


def test_extension_cannot_change_profiles(client, provider):
    from tests.test_auth_google_extension import ext_login

    login(client)
    t = ext_login(client)
    ext = new_client(client.app)
    r = ext.post("/api/v1/model-profiles", json={"purpose": "translation", "protocol": "openai_compatible", "endpoint": "https://api.example.com/v1", "model": "m", "api_key": KEY}, headers={"authorization": f"Bearer {t['access_token']}"})
    assert r.status_code == 401  # 模型设置只在网站进行（需求 3.1）


def test_logs_and_audit_have_no_secret(client, provider, caplog):
    login(client)
    pid = save(client).json()["id"]
    provider.handler = lambda req: httpx.Response(401, json={"error": f"invalid key {KEY}"})
    r = client.post(f"/api/v1/model-profiles/{pid}/test")
    assert KEY not in r.text
    assert KEY not in caplog.text
    with session_scope() as db:
        assert all(KEY not in (a.object_id or "") for a in db.scalars(select(AuditLog)).all())


def test_model_name_must_differ_between_purposes(client, provider):
    login(client)
    assert save(client, model="gpt-x").status_code == 200
    r = save(client, purpose="asr", model="GPT-X")
    assert r.status_code == 422 and r.json()["code"] == "profile.model_duplicate"
    assert save(client, purpose="asr", model="whisper-1").status_code == 200
    # 反过来：翻译改成与识别相同的名称也不行
    r = save(client, model="whisper-1", api_key=None)
    assert r.json()["code"] == "profile.model_duplicate"


def test_resave_unchanged_keeps_test_result(client, provider):
    login(client)
    pid = save(client).json()["id"]
    provider.handler = ok_chat
    client.post(f"/api/v1/model-profiles/{pid}/test")
    r = save(client, api_key=None).json()  # 什么都没改，只点保存
    assert r["test_status"] == "passed" and r["usable"]
    r = save(client, model="gpt-y", api_key=None).json()  # 改了模型：需要重新测试
    assert r["test_status"] == "untested" and not r["usable"]


def test_gemini_invalid_key_400_maps_to_auth_failed(client, provider):
    """真实 Gemini 对无效密钥返回 400 + API_KEY_INVALID（2026-10-09 真实调用观察）。"""
    login(client)
    pid = save(client, protocol="gemini", endpoint="https://generativelanguage.example.com", model="gemini-x").json()["id"]
    provider.handler = lambda req: httpx.Response(400, json={"error": {"code": 400, "message": "API key not valid. Please pass a valid API key.", "status": "INVALID_ARGUMENT", "details": [{"reason": "API_KEY_INVALID"}]}})
    assert client.post(f"/api/v1/model-profiles/{pid}/test").json()["test_error_code"] == "model.auth_failed"


def test_gemini_transcribe_free_tier_too_limited_without_request(client, provider):
    login(client)
    pid = save(client, purpose="asr", protocol="gemini", endpoint="https://generativelanguage.example.com", model="gemini-3.5-transcribe").json()["id"]
    r = client.post(f"/api/v1/model-profiles/{pid}/test").json()
    assert r["test_error_code"] == "model.free_tier_too_limited" and not r["usable"]
    assert provider.calls == []  # 不发请求、不收费


def test_openai_realtime_whisper_not_for_subtitles_without_request(client, provider):
    login(client)
    for name in ("gpt-realtime-whisper", "gpt-live-transcribe"):
        pid = save(client, purpose="asr", model=name).json()["id"]
        r = client.post(f"/api/v1/model-profiles/{pid}/test").json()
        assert r["test_error_code"] == "model.not_for_subtitles" and not r["usable"]
        assert provider.calls == []


def test_anthropic_thinking_block_skipped(client, provider):
    """claude-fable-5 等模型先思考再回答：返回中先有 thinking 块，只取 text 块（与真正翻译相同；请求额度见“请求相同”测试）。"""
    login(client)
    pid = save(client, protocol="anthropic", endpoint="https://anthropic.example.com", model="claude-fable-5").json()["id"]

    def h(req):
        text = ja_items(json.loads(req.content)["messages"][-1]["content"])
        return httpx.Response(200, json={"content": [{"type": "thinking", "thinking": ""}, {"type": "text", "text": text}]})

    provider.handler = h
    assert client.post(f"/api/v1/model-profiles/{pid}/test").json()["usable"]
