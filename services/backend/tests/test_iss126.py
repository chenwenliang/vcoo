"""ISS-126 自建语音识别服务的格式说明（PLAN-010-v1-ISS-126，PROTO-001-v23）：
说明页的数字接口与代码里实际用的值一致；说明页写的请求格式就是 VCO 真发的请求；说明页的回答例子能通过“测试连接”，
写明会作废的几种回答确实作废。改了规则却没改说明页（或反过来），这里会失败。"""

from __future__ import annotations

import io
import json
import wave
from pathlib import Path

import httpx
import pytest

from tests.conftest import login
from tests.test_profiles import provider, save  # noqa: F401  provider 为测试夹具
from vco.adapters import asr, http_call, models
from vco.adapters.http_call import CallError
from vco.config import get_settings
from vco.domain import audio_rules, endpoints
from vco.worker import engine, human

EXAMPLES = json.loads((Path(__file__).resolve().parents[3] / "apps/web/src/site/self-hosted-asr-examples.json").read_text(encoding="utf-8"))
SPEC = "/api/v1/asr/self-hosted-spec"
EP = "https://asr.example.com/asr"


def _probe_s() -> float:
    from vco.adapters.models import PROBE_AUDIO

    with wave.open(str(PROBE_AUDIO), "rb") as w:
        return w.getnframes() / w.getframerate()


# ---------------- 数字接口 ----------------


def test_spec_numbers_are_the_values_the_code_uses_and_need_no_login(client):
    r = client.get(SPEC)  # 不登录（Plan Q1：说明页不需要登录）
    assert r.status_code == 200, r.text
    assert r.json() == {
        "sample_rate": audio_rules.SAMPLE_RATE,
        "in_flight": get_settings().whisperx_concurrency,
        "time_slack_s": asr.TIME_SLACK_S,
        "no_speech_prob": asr.NO_SPEECH_PROB,
        "avg_logprob": asr.LOW_LOGPROB,
        "language_max": asr.LANGUAGE_MAX,
        "max_attempts": http_call.MAX_ATTEMPTS,
        "timeout_s": asr.ASR_TIMEOUT_S,
        "test_timeout_s": models.TEST_TIMEOUT_S,
        "ports": list(endpoints.ALLOWED_PORTS),
        "probe_s": round(_probe_s(), 1),
    }


def test_spec_matches_what_the_page_says_today():
    """说明页现在写的数字（16000 Hz、1 段、1 秒、0.6、−1、35 字、3 次、60 秒、测试 20 秒、端口 443 / 8443、约 2.2 秒）。"""
    assert (audio_rules.SAMPLE_RATE, get_settings().whisperx_concurrency, asr.TIME_SLACK_S, asr.NO_SPEECH_PROB, asr.LOW_LOGPROB, asr.LANGUAGE_MAX, http_call.MAX_ATTEMPTS, asr.ASR_TIMEOUT_S, models.TEST_TIMEOUT_S, endpoints.ALLOWED_PORTS, round(_probe_s(), 1)) == (16000, 1, 1.0, 0.6, -1.0, 35, 3, 60.0, 20.0, (443, 8443), 2.2)


def test_timeouts_the_page_names_are_the_ones_actually_used():
    """测试连接用 models.default_http（最多等 TEST_TIMEOUT_S），真正识别用 asr.http_client（ASR_TIMEOUT_S）（审查中-1）。"""
    with models.default_http() as h:
        assert h.timeout.read == models.TEST_TIMEOUT_S
    with asr.http_client() as h:
        assert h.timeout.read == asr.ASR_TIMEOUT_S
    assert asr.to_wav(b"\x00\x00")[24:28] == audio_rules.SAMPLE_RATE.to_bytes(4, "little")  # 发出去的 WAV 用同一个采样率（审查低-5）


# ---------------- 地址：说明页第 1 节（审查中-3） ----------------


@pytest.mark.parametrize("url,ok", [("https://asr.example.com/asr", True), ("https://asr.example.com:8443/asr", True), ("https://asr.example.com:9000/asr", False), ("https://asr.example.com:8000/asr", False), ("https://asr.example.com/asr?x=1", False), ("http://asr.example.com/asr", False)])
def test_address_rules_on_the_page(url, ok):
    from vco.errors import AppError

    try:
        endpoints.check_endpoint(url, public_instance=True, allowlist=[], resolver=lambda h, p: ["93.184.216.34"])
        assert ok
    except AppError:
        assert not ok


# ---------------- 请求：说明页第 2 节 ----------------


def _ok(req: httpx.Request) -> httpx.Response:
    return httpx.Response(200, json=json.loads(EXAMPLES["responses"][0]))


def test_request_is_exactly_what_the_page_describes(client, provider):
    login(client)
    provider.handler = _ok
    pid = save(client, purpose="asr", protocol="whisperx", endpoint=EP, model="whisperx").json()["id"]
    assert client.post(f"/api/v1/model-profiles/{pid}/test").status_code == 200
    req = provider.calls[-1]
    assert req.method == "POST" and str(req.url) == EP  # 完整地址，不加路径
    assert req.headers["authorization"] == "Bearer sk-test-abcdefgh-1234"
    ctype = req.headers["content-type"]
    assert ctype.startswith("multipart/form-data")
    body = req.read()
    boundary = ctype.split("boundary=")[1].encode()
    parts = [p for p in body.split(b"--" + boundary) if p.strip() not in (b"", b"--")]
    assert len(parts) == 1  # 只有一个表单字段
    head, _, data = parts[0].partition(b"\r\n\r\n")
    assert b'name="file"' in head and b'filename="audio.wav"' in head and b"Content-Type: audio/wav" in head
    with wave.open(io.BytesIO(data.rstrip(b"\r\n")), "rb") as w:
        assert (w.getframerate(), w.getnchannels(), w.getsampwidth()) == (audio_rules.SAMPLE_RATE, 1, 2)  # 16 位
    for word in (b"model", b"language", b"prompt"):
        assert b'name="' + word + b'"' not in body  # 不发模型名、语言、提示


def test_page_request_example_matches(client):
    cmd = EXAMPLES["request"]
    assert "-X POST" in cmd and '"Authorization: Bearer YOUR_API_KEY"' in cmd and '-F "file=@audio.wav;type=audio/wav"' in cmd


# ---------------- 回答：说明页第 3、4、6 节 ----------------


@pytest.mark.parametrize("i", range(len(EXAMPLES["responses"])))
def test_page_response_examples_pass_the_real_check(i):
    data = json.loads(EXAMPLES["responses"][i])
    segs = asr.parse_segments(data, 6.0)
    assert segs and all(s.text for s in segs)


@pytest.mark.parametrize("i", range(len(EXAMPLES["responses"])))
def test_page_response_examples_make_test_connection_usable(client, provider, i):
    login(client)
    provider.handler = lambda req: httpx.Response(200, content=EXAMPLES["responses"][i].encode(), headers={"content-type": "application/json"})
    pid = save(client, purpose="asr", protocol="whisperx", endpoint=EP, model="whisperx").json()["id"]
    r = client.post(f"/api/v1/model-profiles/{pid}/test").json()
    assert r["usable"] and r["capabilities"]["asr_timestamps"] == "supported", r


@pytest.mark.parametrize(
    "data",
    [
        {"segments": [{"start": 0.0, "end": 1.0}]},  # 缺 text
        {"segments": [{"start": "0", "end": 1.0, "text": "x"}]},  # 类型不对
        {"segments": [{"start": 2.0, "end": 1.0, "text": "x"}]},  # end 小于 start
        {"segments": [{"start": 4.5, "end": 5.0, "text": "x"}]},  # start 超出声音长度 + 1 秒（声音 3 秒）
        {"segments": [{"start": -0.1, "end": 1.0, "text": "x"}]},  # start 小于 0
        {"text": "no segments"},  # 没有 segments
        {"segments": [{"start": 0.0, "end": 1.0, "text": "ok"}, {"start": 1.0, "end": 2.0}]},  # 一句不对，整段作废
    ],
)
def test_answers_the_page_says_are_discarded_are_discarded(data):
    with pytest.raises(CallError):
        asr.parse_segments(data, 3.0)


def test_page_rules_end_cut_slack_and_silence_filter():
    segs = asr.parse_segments({"segments": [{"start": 3.9, "end": 9.0, "text": "late"}]}, 3.0)  # 1 秒以内可以，end 截到末尾
    assert [(s.start_s, s.end_s) for s in segs] == [(3.0, 3.0)]
    silent = {"segments": [{"start": 0.0, "end": 1.0, "text": "Thank you.", "no_speech_prob": 0.61, "avg_logprob": -1.01}, {"start": 1.0, "end": 2.0, "text": "kept", "no_speech_prob": 0.9}]}
    assert [s.text for s in asr.parse_segments(silent, 3.0)] == ["kept"]  # 两项都有且都过门槛才去掉
    assert asr.parse_segments({"segments": []}, 3.0) == []  # 没人说话：空数组


def test_empty_answer_is_not_usable_for_subtitles(client, provider):
    login(client)
    provider.handler = lambda req: httpx.Response(200, json={"segments": []})
    pid = save(client, purpose="asr", protocol="whisperx", endpoint=EP, model="whisperx").json()["id"]
    r = client.post(f"/api/v1/model-profiles/{pid}/test").json()
    assert not r["usable"] and r["capabilities"]["asr_timestamps"] == "unsupported"


# ---------------- 出错时：说明页第 5 节 ----------------


@pytest.mark.parametrize("status,code", [(401, "model.auth_failed"), (403, "model.auth_failed"), (402, "model.quota_exceeded"), (429, "model.rate_limited"), (404, "model.not_found"), (302, "model.unexpected_redirect")])
def test_error_statuses_mean_what_the_page_says(client, provider, status, code):
    login(client)
    provider.handler = lambda req: httpx.Response(status, headers={"location": "https://elsewhere.example.com/"} if status == 302 else {})
    pid = save(client, purpose="asr", protocol="whisperx", endpoint=EP, model="whisperx").json()["id"]
    r = client.post(f"/api/v1/model-profiles/{pid}/test").json()
    assert r["test_error_code"] == code


def test_5xx_is_not_sent_again(client, provider, monkeypatch):
    """自建服务的 5xx：服务可能已处理，只发 1 次（PLAN-015-v1-A3；原为连发 MAX_ATTEMPTS 次）。"""
    monkeypatch.setattr(http_call.time, "sleep", lambda s: None)
    login(client)
    provider.handler = lambda req: httpx.Response(500)
    pid = save(client, purpose="asr", protocol="whisperx", endpoint=EP, model="whisperx").json()["id"]
    n0 = len(provider.calls)
    r = client.post(f"/api/v1/model-profiles/{pid}/test").json()
    assert r["test_error_code"] == "model.provider_error" and len(provider.calls) - n0 == 1


@pytest.mark.parametrize("status,again", [(500, False), (502, False), (503, False), (530, True)])
def test_which_server_errors_are_sent_again_later(status, again):
    """说明页第 5 节：自建服务的 5xx 都不再送（可能已处理，PLAN-015-v1-A3）；530 与连不上时稍后再把这一段送几次。"""
    assert http_call.map_status(httpx.Response(status, request=httpx.Request("POST", EP))).safe_retry is again
    assert len(engine.RETRY_WAITS) >= 1


def test_refused_connection_and_connect_timeout_are_sent_again(monkeypatch):
    """连接被拒绝、连接超时：请求没有发出，稍后再送（PLAN-015-v1-A3；原来连接超时按超时处理、不再送）。"""
    monkeypatch.setattr(http_call.time, "sleep", lambda s: None)

    def boom(exc):
        def build():
            raise exc

        return build

    with pytest.raises(CallError) as e:
        http_call.send(None, "asr", [], boom(httpx.ConnectError("refused")))
    assert e.value.code == "model.network_error" and e.value.safe_retry
    with pytest.raises(CallError) as e:
        http_call.send(None, "asr", [], boom(httpx.ConnectTimeout("slow")))
    assert e.value.code == "model.network_error" and e.value.safe_retry


@pytest.mark.parametrize(
    "status,code,in_a_row,later,pauses",
    [
        (502, "model.provider_error", False, False, False),
        (503, "model.provider_error", False, False, False),
        (529, "model.provider_error", False, False, False),
        (530, "model.network_error", False, True, False),
        (500, "model.provider_error", False, False, False),
        (504, "model.provider_error", False, False, False),
        (400, "model.invalid_response", False, False, False),
        (413, "model.invalid_response", False, False, False),
    ],
)
def test_error_table_rows_match_the_code(monkeypatch, status, code, in_a_row, later, pauses):
    """出错表每一行（2026-10-22 用户决定的 4 列写法）：一次连发几次、稍后是否再送、是否暂停任务，与代码一致。"""
    monkeypatch.setattr(http_call.time, "sleep", lambda s: None)
    calls = []

    def build():
        calls.append(1)
        return httpx.Response(status, request=httpx.Request("POST", EP))

    with pytest.raises(CallError) as e:
        http_call.send(None, "asr", [], build)
    assert e.value.code == code
    assert len(calls) == (http_call.MAX_ATTEMPTS if in_a_row else 1)
    assert e.value.safe_retry is later
    assert (e.value.code in human.BLOCKING) is pauses


def test_errors_that_pause_the_task():
    """401 / 402 / 404 / 3xx：任务暂停等用户处理（审查低-6）。"""
    assert {"model.auth_failed", "model.quota_exceeded", "model.not_found", "model.unexpected_redirect"} <= human.BLOCKING


def test_language_codes_the_page_describes():
    """两个字母的代码或英文名称能用；zh-CN 这种写法不用来判断语言（审查低-4）。"""
    assert engine.lang_code("en") == "en" and engine.lang_code("english") == "en" and engine.lang_code("zh-CN") is None


def test_language_longer_than_limit_is_ignored():
    pcm = b"\x00\x00" * audio_rules.SAMPLE_RATE

    # 假服务用 MockTransport（A2 起识别请求经 http_call.post 边收边读，只有 post 方法的假对象不再适用）
    def H(language):
        return httpx.Client(transport=httpx.MockTransport(lambda req: httpx.Response(200, json={"language": language, "segments": [{"start": 0, "end": 0.5, "text": "hi"}]})))

    segs, lang = asr.transcribe(H("x" * (asr.LANGUAGE_MAX + 1)), "whisperx", EP, "whisperx", "k", asr.to_wav(pcm), "wav", len(pcm) // 2, None, "", [])
    assert segs and lang is None
    assert asr.transcribe(H("english"), "whisperx", EP, "whisperx", "k", asr.to_wav(pcm), "wav", len(pcm) // 2, None, "", [])[1] == "english"
