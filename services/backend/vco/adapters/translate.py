"""说明书：docs/reference/modules.md 1.6（改这里时同步更新）。三种协议用同一套提示与 JSON 约定（domain/translation.py）；发送规则在 http_call.py。"""

from __future__ import annotations

from collections.abc import Callable
from typing import NamedTuple

import httpx

from vco.adapters.http_call import Attempt, CallError, apost, asend, async_guarded_transport, guarded_transport, note_failure, post, read_json, send
from vco.adapters.steps import Steps, adrive, drive

TRANSLATE_TIMEOUT_S = 90.0
_TIMEOUT = httpx.Timeout(TRANSLATE_TIMEOUT_S, connect=10.0)


def http_client() -> httpx.Client:
    return httpx.Client(timeout=_TIMEOUT, follow_redirects=False, trust_env=False, transport=guarded_transport())


def async_http_client() -> httpx.AsyncClient:
    return httpx.AsyncClient(timeout=_TIMEOUT, follow_redirects=False, trust_env=False, transport=async_guarded_transport())


class Req(NamedTuple):
    url: str
    headers: dict
    kw: dict


def _openai(endpoint: str, model: str, key: str, system: str, user: str, attempts: list[Attempt]) -> Steps[str]:
    headers = {"Authorization": f"Bearer {key}"}
    msgs = [{"role": "system", "content": system}, {"role": "user", "content": user}]
    payload: dict = {"model": model, "temperature": 0, "response_format": {"type": "json_object"}, "messages": msgs}
    try:
        r = yield Req(f"{endpoint}/chat/completions", headers, {"json": payload})
    except CallError as e:
        # 推理模型不接受 temperature；部分兼容服务不支持 response_format：去掉后再试一次（请求被拒绝，未产生结果）。
        # 服务已回答（200，只是回答超过大小上限）时不再发（ISS-135）
        if e.code != "model.invalid_response" or attempts[-1].outcome != "error":
            raise
        payload = {"model": model, "messages": msgs}
        r = yield Req(f"{endpoint}/chat/completions", headers, {"json": payload})
    data = read_json(r)
    try:
        text = data["choices"][0]["message"]["content"]
    except (KeyError, IndexError, TypeError):
        raise CallError("model.invalid_response") from None
    usage = data.get("usage") or {}
    attempts[-1:] = [Attempt(attempts[-1].operation, "ok", usage.get("prompt_tokens"), usage.get("completion_tokens"), request_id=attempts[-1].request_id)]
    return text if isinstance(text, str) else ""


def _gemini(endpoint: str, model: str, key: str, system: str, user: str, attempts: list[Attempt]) -> Steps[str]:
    payload = {
        "systemInstruction": {"parts": [{"text": system}]},
        "contents": [{"role": "user", "parts": [{"text": user}]}],
        "generationConfig": {"temperature": 0, "responseMimeType": "application/json"},
    }
    r = yield Req(f"{endpoint}/v1beta/models/{model}:generateContent", {"x-goog-api-key": key}, {"json": payload})
    data = read_json(r)
    try:
        parts = data["candidates"][0]["content"]["parts"]
        text = "".join(p.get("text", "") for p in parts if isinstance(p, dict) and not p.get("thought"))
    except (KeyError, IndexError, TypeError):
        raise CallError("model.invalid_response") from None
    usage = data.get("usageMetadata") or {}
    # 输出 = 正文 + 思考（服务商按输出收费时思考部分也算在内，F10.9）
    out = usage.get("candidatesTokenCount")
    if usage.get("thoughtsTokenCount") is not None:
        out = (out or 0) + usage["thoughtsTokenCount"]
    attempts[-1:] = [Attempt(attempts[-1].operation, "ok", usage.get("promptTokenCount"), out, request_id=attempts[-1].request_id)]
    return text


def _anthropic(endpoint: str, model: str, key: str, system: str, user: str, attempts: list[Attempt]) -> Steps[str]:
    payload = {"model": model, "max_tokens": 16000, "system": system, "messages": [{"role": "user", "content": user}]}
    r = yield Req(f"{endpoint}/v1/messages", {"x-api-key": key, "anthropic-version": "2023-06-01"}, {"json": payload})
    data = read_json(r)
    usage = data.get("usage") or {}
    op = attempts[-1].operation
    # 官方规范：先看 stop_reason 再读内容。refusal = 服务方安全规则拒答（HTTP 200；按服务返回的 token 数记用量）：不是回答格式问题，重试也会再拒（PLAN-006-v2-M4.4-v2 S7）
    if data.get("stop_reason") == "refusal":
        attempts[-1:] = [Attempt(op, "ok", usage.get("input_tokens"), usage.get("output_tokens"), request_id=attempts[-1].request_id)]
        raise CallError("model.refused")
    blocks = data.get("content")
    if not isinstance(blocks, list):
        raise CallError("model.invalid_response")
    text = "".join(str(b.get("text", "")) for b in blocks if isinstance(b, dict) and b.get("type") == "text")
    attempts[-1:] = [Attempt(op, "ok", usage.get("input_tokens"), usage.get("output_tokens"), request_id=attempts[-1].request_id)]
    return text


PROTOCOLS: dict[str, Callable[..., Steps[str]]] = {"openai_compatible": _openai, "gemini": _gemini, "anthropic": _anthropic}


def _steps(protocol: str, endpoint: str, model: str, key: str, system: str, user: str, attempts: list[Attempt]) -> Steps[str]:
    fn = PROTOCOLS.get(protocol)
    if fn is None:
        raise CallError("model.invalid_response")
    return fn(endpoint, model, key, system, user, attempts)


def translate(http: httpx.Client, protocol: str, endpoint: str, model: str, key: str, system: str, user: str, attempts: list[Attempt], op: str = "translate") -> str:
    """op：用量记录的名称（真正翻译 translate，测试连接 capability_test）。"""
    try:
        return drive(_steps(protocol, endpoint, model, key, system, user, attempts), lambda q: send(http, op, attempts, lambda: post(http, q.url, q.headers, **q.kw)))
    except CallError as e:
        note_failure(attempts, e)
        raise


async def atranslate(http: httpx.AsyncClient, protocol: str, endpoint: str, model: str, key: str, system: str, user: str, attempts: list[Attempt], op: str = "translate") -> str:
    try:
        return await adrive(_steps(protocol, endpoint, model, key, system, user, attempts), lambda q: asend(http, op, attempts, lambda: apost(http, q.url, q.headers, **q.kw)))
    except CallError as e:
        note_failure(attempts, e)
        raise
