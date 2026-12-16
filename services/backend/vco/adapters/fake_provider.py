"""仅开发/测试：模拟的模型服务（VCO_FAKE_MODEL_PROVIDER=1 时启用，生产环境禁止）。

用于在浏览器端到端测试中走通“测试连接”界面，不访问任何外部服务。不能作为真实模型集成的证据（P3 未实测）。
模型名包含以下词时返回对应结果：fail-auth → 401；quota → 余额不足；text-only → 识别不给时间码；其他 → 成功。
字幕翻译请求（内容为 {"items": [...]}，F07.2）：逐条返回“〔译〕+原文”；模型名含 bad-json → 返回无法解析的内容
（测试连接那一句固定文字除外：测试连接与真正翻译是同一种请求（F12.1），用于模拟“测试通过、某些字幕翻译失败”）。
多行句子（带 "lines"，DEC-009）同时按行返回（首行加“〔译〕”）；模型名含 bad-lines → 按行结果少一行（用于测试退回规则拆行）。
补标点请求（内容为 {"lines": [...]}，ISS-086）：各行原样返回（模拟“没有要补的”，不改变模拟测试里的分句）。
模型名含 rate-limit → 429“请求太多”、Retry-After 1 秒（M4.11 故障注入：一直限流时有限次重试后停下）。
模型名含 bad-echo → 抄回的原文开头结尾对不上（ISS-133：测试连接不通过）。
模型名含 slow → 每次翻译请求等 3 秒（F08.1 浏览器测试观察“译文未到先显示原文”）。
模型名含 very-slow → 翻译请求等 20 秒（ISS-179 浏览器测试：开头等字幕最多 15 秒后先继续）；测试连接那一句按 slow 等 3 秒。
录音路径的识别请求（文件名 audio.wav 或 audio.ogg，F07.3）：按声音长度每 2 秒一句“Simulated speech n of …s.”。
压测模式（ISS-181 S0，PLAN-025-v3-S0 D1；再开 VCO_FAKE_MODEL_LOAD=<参数文件> 才生效，见 config.fake_model_load）：
翻译、补标点、识别按参数文件的分布等一会儿再回答，偶发限流 / 超时（超时 = 一直等到这次调用的截止时间）；
VCO_FAKE_MODEL_LOAD_LOG 给了文件时每次调用追加一行记录（调用序号、开始 / 结束时间、哪类、模型名、结果、句子编号或声音长度）。
压测模式下识别的每句末尾带上这次调用的序号（“, call n.”），之后的翻译请求里能看到句子来自哪次识别（记为 calls），
压测工具据此把识别、翻译调用对到数据库里的工作项上（同一任务里句子编号 s1、s2… 每批重新数，对不上）。
异步连接（ISS-181 S1，PLAN-025-v4-S1 D3，fake_ahttp）：回答与同步连接相同；只开模拟时要等的（slow 等）放到后台线程里等，
压测模式下按分布的等待改为异步等待，都不卡住处理程序的执行器。
"""

from __future__ import annotations

import asyncio
import json
import os
import math
import random
import re
import statistics
import threading
import time
from functools import lru_cache

import httpx

from vco.adapters.steps import adrive, drive

def _items(text: str) -> list[dict] | None:
    try:
        data = json.loads(text)
    except ValueError:
        return None
    items = data.get("items") if isinstance(data, dict) else None
    return items if isinstance(items, list) else None


def _reply(text: str, model: str) -> str | None:
    """字幕翻译或补标点请求的回答；都不是返回 None"""
    items = _items(text)
    if items is not None:
        return _translated(items, model)
    try:
        data = json.loads(text)
    except ValueError:
        return None
    lines = data.get("lines") if isinstance(data, dict) else None
    if isinstance(lines, list):
        return json.dumps({"lines": [{"id": x.get("id"), "text": x.get("text")} for x in lines if isinstance(x, dict)]}, ensure_ascii=False)
    return None


def _is_probe(items: list[dict]) -> bool:
    from vco.adapters.models import PROBE_TEXT

    return len(items) == 1 and items[0].get("text") == PROBE_TEXT


def _translated(items: list[dict], model: str) -> str:
    if "very-slow" in model and not _is_probe(items):
        time.sleep(20)
    elif "slow" in model:
        time.sleep(3)
    if "bad-json" in model and not _is_probe(items):
        return "not json"
    out = []
    for i in items:
        src = str(i.get("text", ""))
        o = {"id": i.get("id"), "head": src[:6], "text": "〔译〕" + src, "tail": src[-6:]}  # 抄回原文开头结尾（ISS-132）
        if "bad-echo" in model:
            o["head"], o["tail"] = "〔译〕开头", "〔译〕结尾"
        lines = i.get("lines")
        if isinstance(lines, list) and lines:
            o["lines"] = ["〔译〕" + str(lines[0]), *map(str, lines[1:])]
            if "bad-lines" in model:
                o["lines"] = o["lines"][:-1]
        out.append(o)
    return json.dumps({"items": out}, ensure_ascii=False)


def _asr(body: bytes, model: str, tag: str = "") -> dict:
    """录音路径（F07.3）的模拟识别：按声音长度每 2 秒给一句固定文字（含这段声音的长度），时间在声音之内。"""
    from vco.adapters.asr import audio_seconds

    if "slow" in model:
        time.sleep(3)
    dur = audio_seconds(body) or 0.0
    segs = []
    t = 0.0
    while t + 0.5 <= dur:
        end = min(dur, t + 1.8)
        segs.append({"start": round(t, 2), "end": round(end, 2), "text": f"Simulated speech {len(segs) + 1} of {dur:.1f}s{tag}."})
        t += 2.0
    return {"text": " ".join(x["text"] for x in segs), "language": "english", "duration": dur, "segments": segs}


def _model(body: str) -> str:
    try:
        return json.loads(body).get("model", "")
    except ValueError:
        return body  # multipart：直接在内容里查找


def _respond(req: httpx.Request, tag: str = "") -> httpx.Response:
    body = req.content.decode(errors="ignore")
    model = _model(body)
    if "fail-auth" in model:
        return httpx.Response(401, json={"error": "invalid key"})
    if "quota" in model:
        return httpx.Response(429, json={"error": {"code": "insufficient_quota"}})
    if "rate-limit" in model:
        return httpx.Response(429, headers={"retry-after": "1"}, json={"error": {"code": "rate_limit_exceeded"}})
    path = req.url.path
    if b'name="file"' in req.content and b'name="model"' not in req.content:
        # 用户自建的 WhisperX（PLAN-004-v3-ASR-WhisperX）：只发 file，返回 language + segments（含逐词时间）
        from vco.adapters.asr import audio_seconds

        dur = audio_seconds(req.content) or 0.0
        segs, t = [], 0.0
        while t + 0.5 <= dur:
            end = min(dur, t + 1.8)
            segs.append({"start": round(t, 3), "end": round(end, 3), "text": f" Simulated speech {len(segs) + 1} of {dur:.1f}s.", "words": [{"word": "Simulated", "start": round(t, 3), "end": round(t + 0.4, 3), "score": 0.9}]})
            t += 2.0
        return httpx.Response(200, json={"language": "en", "segments": segs})
    if path.endswith("/audio/transcriptions"):
        if "text-only" in model:
            return httpx.Response(200, json={"text": "Good morning."})
        if b'filename="audio.wav"' in req.content or b'filename="audio.ogg"' in req.content:  # ISS-181 S3：插件传来的 Opus 片段原样转发
            return httpx.Response(200, json=_asr(req.content, model, tag))
        return httpx.Response(200, json={"text": "Good morning.", "segments": [{"start": 0.0, "end": 1.4, "text": "Good morning."}]})
    data = {}
    try:
        data = json.loads(body)
    except ValueError:
        pass
    if path.endswith("/chat/completions"):
        reply = _reply(str((data.get("messages") or [{}])[-1].get("content", "")), model)
        if reply is not None:
            return httpx.Response(200, json={"choices": [{"message": {"content": reply}}], "usage": {"prompt_tokens": 100, "completion_tokens": 80}})
        return httpx.Response(200, json={"choices": [{"message": {"content": "おはようございます。"}}], "usage": {"prompt_tokens": 20, "completion_tokens": 5}})
    if ":generateContent" in path:
        reply = _reply(str(((data.get("contents") or [{}])[-1].get("parts") or [{}])[0].get("text", "")), path)
        if reply is not None:
            return httpx.Response(200, json={"candidates": [{"content": {"parts": [{"text": reply}]}}]})
        return httpx.Response(200, json={"candidates": [{"content": {"parts": [{"text": "おはよう"}]}}]})
    if path.endswith("/v1/messages"):
        reply = _reply(str((data.get("messages") or [{}])[-1].get("content", "")), model)
        if reply is not None:
            return httpx.Response(200, json={"content": [{"type": "text", "text": reply}]})
        return httpx.Response(200, json={"content": [{"type": "text", "text": "おはよう"}]})
    return httpx.Response(404)


# ---------------- 压测模式（ISS-181 S0） ----------------

_Z90 = statistics.NormalDist().inv_cdf(0.9)  # 标准正态分布 90% 分位
_FORM_MODEL = re.compile(rb'name="model"\r\n\r\n([^\r\n]*)')
_GEMINI_MODEL = re.compile(r"/models/([^/:]+):generateContent")
_CALL_TAG = re.compile(r", call (\d+)\b")


CALL_BASE_STEP = 10**7  # 每个进程的编号段长度：一个进程一轮压测里的调用远少于一千万次


def call_base() -> int:
    """本进程调用编号的起点（进程号 × 一千万）：同一轮里各处理程序进程的编号不会重叠"""
    return os.getpid() * CALL_BASE_STEP


class LoadState:
    """一份参数文件对应的抽样（固定种子，同样的参数、同样的调用顺序结果相同）与调用记录"""

    def __init__(self, profile: dict, log: str):
        self.profile, self.log = profile, log
        self.rng = random.Random(profile.get("seed"))
        self.lock = threading.Lock()
        self.calls = 0

    def next_call(self) -> int:
        """调用编号：本进程的起点（call_base）+ 序号。压测时有多个处理程序进程同写一个记录文件，各自从 1 数会撞号，
        压测统计按编号把调用对回工作项时会把两次调用混成一次（PLAN-025-v4-S2b C3，ISS-186 诊断）"""
        with self.lock:
            self.calls += 1
            return call_base() + self.calls

    def draw(self, kind: str) -> tuple[str, float]:
        """（结果 ok / rate_limited / timeout，等多少秒）"""
        d = self.profile[kind]
        with self.lock:
            u = self.rng.random()
            if d["dist"] == "lognormal":
                wait = self.rng.lognormvariate(math.log(d["median_s"]), math.log(d["p90_s"] / d["median_s"]) / _Z90)
            elif d["dist"] == "uniform":
                wait = self.rng.uniform(d["min_s"], d["max_s"])
            else:
                raise ValueError(f"unknown dist {d['dist']!r}")
        wait = min(wait, d.get("max_s", wait))
        limited, timeout = self.profile["rate_limited"], self.profile["timeout"]
        return ("rate_limited" if u < limited else "timeout" if u < limited + timeout else "ok"), wait

    def write(self, row: dict) -> None:
        if not self.log:
            return
        line = json.dumps(row, ensure_ascii=False) + "\n"
        with self.lock, open(self.log, "a", encoding="utf-8") as f:
            f.write(line)


@lru_cache(maxsize=4)
def _state(path: str, log: str) -> LoadState:
    with open(path, encoding="utf-8") as f:
        return LoadState(json.load(f), log)


def load_state() -> LoadState | None:
    """压测模式没开时为 None；参数文件读不了时直接报错（不悄悄按不等待回答）"""
    from vco.config import fake_model_load, get_settings

    on = fake_model_load(get_settings())
    return _state(*on) if on else None


def reset_load() -> None:
    _state.cache_clear()


def _describe(req: httpx.Request) -> tuple[str, str, dict] | None:
    """压测要记的：（哪类调用，模型名，句子编号或声音长度）；不是模型调用（如未知地址）返回 None"""
    from vco.adapters.asr import audio_seconds

    path = req.url.path
    if path.endswith("/audio/transcriptions") or (b'name="file"' in req.content and b'name="model"' not in req.content):
        m = _FORM_MODEL.search(req.content)
        return "asr", m.group(1).decode(errors="ignore") if m else "", {"audio_s": audio_seconds(req.content)}
    try:
        data = json.loads(req.content)
    except ValueError:
        return None
    if path.endswith("/chat/completions") or path.endswith("/v1/messages"):
        text, model = str((data.get("messages") or [{}])[-1].get("content", "")), str(data.get("model", ""))
    elif ":generateContent" in path:
        m = _GEMINI_MODEL.search(path)
        text, model = str(((data.get("contents") or [{}])[-1].get("parts") or [{}])[0].get("text", "")), m.group(1) if m else ""
    else:
        return None
    items = _items(text)
    if items is not None:
        calls = sorted({int(n) for i in items if isinstance(i, dict) for n in _CALL_TAG.findall(str(i.get("text", "")))})
        return ("probe" if _is_probe(items) else "translate"), model, {"ids": [i.get("id") for i in items if isinstance(i, dict)], "calls": calls}
    try:
        lines = json.loads(text).get("lines")
    except (ValueError, AttributeError):
        lines = None
    if isinstance(lines, list):
        return "punct", model, {"ids": [x.get("id") for x in lines if isinstance(x, dict)]}
    return "probe", model, {}


def _limit(kind: str) -> float:
    """这次调用最多还能等多久：真实连接时每次请求的等待时间与这次调用剩下的时间，取小的（与 http_call 相同的规则）"""
    from vco.adapters import asr, translate
    from vco.adapters.http_call import _left

    per_request = asr.ASR_TIMEOUT_S if kind == "asr" else translate.TRANSLATE_TIMEOUT_S
    try:
        return _left(per_request, httpx.ReadTimeout)
    except httpx.ReadTimeout:
        return 0.0


def _load_steps(req: httpx.Request, st: LoadState):
    """压测模式下的一次调用（同步、异步共用，见 adapters/steps.py）：yield 要等的秒数，最后返回回答"""
    described = _describe(req)
    if described is None:
        return _respond(req)
    kind, model, info = described
    n, start = st.next_call(), time.time()
    outcome, wait = st.draw("translate" if kind == "probe" else kind)
    try:
        if outcome == "rate_limited":
            return httpx.Response(429, headers={"retry-after": str(st.profile["retry_after_s"])}, json={"error": {"code": "rate_limit_exceeded"}})
        limit = _limit(kind)
        if outcome == "timeout" or wait >= limit:
            outcome = "timeout"
            yield limit
            raise httpx.ReadTimeout("simulated: no reply", request=req)
        yield wait
        return _respond(req, f", call {n}")
    finally:
        st.write({"call": n, "start": start, "end": time.time(), "kind": kind, "model": model, "outcome": outcome, **info})


def _handler(req: httpx.Request) -> httpx.Response:
    st = load_state()
    return _respond(req) if st is None else drive(_load_steps(req, st), time.sleep)


async def _ahandler(req: httpx.Request) -> httpx.Response:
    """异步连接（S1）：只开模拟时回答与 _handler 相同，要等的（slow 等）放到后台线程里等；压测模式下异步等待"""
    st = load_state()
    if st is None:
        return await asyncio.to_thread(_respond, req)
    return await adrive(_load_steps(req, st), asyncio.sleep)


def _timeout() -> dict:
    # 压测模式：每次请求的等待时间由 _limit 按真实连接的设置模拟，这里不另加（httpx 默认 5 秒会让慢回答都变成超时）
    return {"timeout": None} if load_state() is not None else {}


def fake_http() -> httpx.Client:
    return httpx.Client(transport=httpx.MockTransport(_handler), follow_redirects=False, **_timeout())


def fake_ahttp() -> httpx.AsyncClient:
    """异步版（S1）：同 fake_http"""
    return httpx.AsyncClient(transport=httpx.MockTransport(_ahandler), follow_redirects=False, **_timeout())


def fake_resolver(host: str, port: int) -> list[str]:
    host.encode("idna")  # 和系统查询一样先给域名编码，格式不对时同样抛 UnicodeError（ISS-216，PLAN-032-v1 修订 1）
    return ["93.184.216.34"]  # 视为公网地址；不发生真实连接
