"""ISS-181 S1.2（PLAN-025-v4-S1 D3）：模拟模型的异步连接。

只开模拟模式时，异步连接拿到的回答与同步连接完全相同；需要等的（模型名含 slow 等）不卡住执行器（别的调用照常进行）。
压测模式下按分布等待改为异步等待：几十个调用同时等，总用时约等于最长的一个而不是相加；超时同样等到这次调用的截止时间；
调用记录与同步版同样写法。都在测试环境里运行（模拟）。
"""

from __future__ import annotations

import asyncio
import json
import time

import httpx
import pytest

from tests.test_iss181_load import _lines, load  # noqa: F401（压测模式开关）
from vco.adapters import asr, fake_provider, translate
from vco.adapters.http_call import Attempt, CallError, deadline
from vco.adapters.models import PROBE_TEXT
from vco.domain.audio_rules import SAMPLE_RATE

EP = "https://api.example.com/v1"


@pytest.fixture
def fake(monkeypatch):
    monkeypatch.setenv("VCO_FAKE_MODEL_PROVIDER", "1")
    monkeypatch.delenv("VCO_FAKE_MODEL_LOAD", raising=False)
    fake_provider.reset_load()
    yield
    fake_provider.reset_load()


def _user(ids=("s1", "s2"), text=None) -> str:
    return json.dumps({"items": [{"id": i, "text": text or f"text {i}", **({"lines": ["a", "b"]} if i == "s2" else {})} for i in ids]})


def _sync_translate(model, user, protocol="openai_compatible", ep=EP):
    attempts: list[Attempt] = []
    with fake_provider.fake_http() as http:
        try:
            return translate.translate(http, protocol, ep, model, "k", "sys", user, attempts), attempts
        except CallError as e:
            return e.code, attempts


async def _async_translate(model, user, protocol="openai_compatible", ep=EP):
    attempts: list[Attempt] = []
    async with fake_provider.fake_ahttp() as http:
        try:
            return await translate.atranslate(http, protocol, ep, model, "k", "sys", user, attempts), attempts
        except CallError as e:
            return e.code, attempts


@pytest.mark.parametrize(
    "model,protocol,ep,user",
    [
        ("gpt-test", "openai_compatible", EP, _user()),
        ("gpt-bad-lines", "openai_compatible", EP, _user()),
        ("gpt-bad-echo", "openai_compatible", EP, _user()),
        ("gpt-bad-json", "openai_compatible", EP, _user()),
        ("gpt-bad-json", "openai_compatible", EP, _user(("s1",), PROBE_TEXT)),
        ("fail-auth", "openai_compatible", EP, _user()),
        ("quota-x", "openai_compatible", EP, _user()),
        ("rate-limit-x", "openai_compatible", EP, _user()),
        ("gpt-test", "openai_compatible", EP, json.dumps({"lines": [{"id": "c1", "text": "hello world"}]})),
        ("gpt-test", "openai_compatible", EP, "plain question"),
        ("gemini-x", "gemini", "https://generativelanguage.googleapis.com", _user()),
        ("claude-x", "anthropic", "https://api.anthropic.com", _user()),
    ],
)
def test_same_answers_without_load(fake, model, protocol, ep, user):
    assert asyncio.run(_async_translate(model, user, protocol, ep)) == _sync_translate(model, user, protocol, ep)


def test_same_asr_answers_without_load(fake):
    pcm = b"\x00\x01" * SAMPLE_RATE * 5

    def sync(protocol, ep, model):
        with fake_provider.fake_http() as http:
            return asr.transcribe(http, protocol, ep, model, "k", asr.to_wav(pcm), "wav", len(pcm) // 2, None, "", [])

    async def aio(protocol, ep, model):
        async with fake_provider.fake_ahttp() as http:
            return await asr.atranscribe(http, protocol, ep, model, "k", asr.to_wav(pcm), "wav", len(pcm) // 2, None, "", [])

    for args in (("openai_compatible", EP, "whisper-1"), ("whisperx", "https://colab.example.com/asr", "whisperx")):
        assert asyncio.run(aio(*args)) == sync(*args)


def test_slow_model_does_not_block_other_calls(fake):
    """模型名含 slow：同步版每次等 3 秒；异步连接里等的时候别的调用照常进行（两个慢的同时等，约 3 秒而不是 6 秒）"""

    async def go():
        t0 = time.monotonic()
        fast_done = []

        async def fast():
            await _async_translate("gpt-test", _user())
            fast_done.append(time.monotonic() - t0)

        res = await asyncio.gather(_async_translate("gpt-slow", _user()), _async_translate("gpt-slow", _user()), fast())
        return time.monotonic() - t0, fast_done[0], res

    took, fast_at, res = asyncio.run(go())
    assert 2.9 < took < 4.5
    assert fast_at < 1.0  # 不用等慢的那两个
    assert res[0][0].startswith('{"items"')


def test_load_waits_are_async(load):
    """压测模式：40 个调用各等约 0.3 秒，同时进行时总用时约 0.3 秒（同步方式在一个线程里要 12 秒）"""
    log = load(translate={"dist": "uniform", "min_s": 0.3, "max_s": 0.3})

    async def go():
        t0 = time.monotonic()
        res = await asyncio.gather(*[_async_translate(f"gpt-u{i}", _user()) for i in range(40)])
        return time.monotonic() - t0, res

    took, res = asyncio.run(go())
    assert took < 2.0
    assert all(r[0].startswith('{"items"') for r in res)
    rows = _lines(log)
    assert len(rows) == 40 and {r["kind"] for r in rows} == {"translate"} and {r["outcome"] for r in rows} == {"ok"}
    assert sorted(r["call"] - fake_provider.call_base() for r in rows) == list(range(1, 41))  # 编号 = 本进程起点 + 序号（S2b C3）
    assert all(0.29 <= r["end"] - r["start"] < 1.5 for r in rows)


def test_load_timeout_waits_until_deadline_async(load):
    """抽到超时：异步等到这次调用的截止时间再按读超时处理（与同步版相同），记为 timeout"""
    log = load(timeout=1.0)

    async def go():
        with deadline(0.4):
            t0 = time.monotonic()
            got = await _async_translate("gpt-t", _user())
            return time.monotonic() - t0, got

    took, (code, attempts) = asyncio.run(go())
    assert code == "model.timeout" and [a.outcome for a in attempts] == ["unknown"]
    assert 0.35 < took < 1.2
    assert [r["outcome"] for r in _lines(log)] == ["timeout"]


def test_load_rate_limited_and_asr_tag_same_as_sync(load):
    """限流与识别带调用序号：异步版与同步版的回答、记录相同"""
    load(rate_limited=1.0)
    s_code, s_att = _sync_translate("gpt-r", _user())
    fake_provider.reset_load()
    a_code, a_att = asyncio.run(_async_translate("gpt-r", _user()))
    assert s_code == a_code == "model.rate_limited" and s_att == a_att

    log = load()
    pcm = b"\x00\x01" * SAMPLE_RATE * 4

    async def go():
        async with fake_provider.fake_ahttp() as http:
            return await asr.atranscribe(http, "openai_compatible", EP, "whisper-1", "k", asr.to_wav(pcm), "wav", len(pcm) // 2, None, "", [])

    segs, _lang = asyncio.run(go())
    assert segs and all(s.text.endswith(f", call {fake_provider.call_base() + 1}.") for s in segs)
    assert _lines(log)[-1]["kind"] == "asr"  # 同一个记录文件里前面还有限流那几行


def test_async_client_timeout_matches_sync(fake, load):
    """压测模式不加 httpx 默认 5 秒（同 fake_http）；只开模拟时与同步版相同"""
    s = fake_provider.fake_http()
    a = fake_provider.fake_ahttp()
    assert a.timeout == s.timeout and a.follow_redirects is False
    load()
    assert fake_provider.fake_ahttp().timeout == httpx.Timeout(None) == fake_provider.fake_http().timeout
