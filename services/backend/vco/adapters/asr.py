"""说明书：docs/reference/modules.md 1.7（改这里时同步更新）。

声音原样发出、不解码不重新编码；长度用后端核对过的样本数，不信插件也不靠识别服务的回答（ISS-181 S3）。识别结果是不可信数据，重新检查。
"""

from __future__ import annotations

import io
import struct
import wave
from dataclasses import dataclass

import httpx

from vco.adapters.http_call import Attempt, CallError, apost, asend, async_guarded_transport, guarded_transport, note_failure, post, read_json, send
from vco.adapters.steps import Steps, adrive, drive
from vco.adapters.translate import Req
from vco.domain import ops
from vco.domain.audio_rules import SAMPLE_RATE

ASR_TIMEOUT_S = 60.0
WAV_HEADER = 44
_FILE = {"opus": ("audio.ogg", "audio/ogg"), "wav": ("audio.wav", "audio/wav")}
TIME_SLACK_S = 1.0
LANGUAGE_MAX = 35  # 说明页“自建语音识别服务的格式”经接口读这个值（ISS-126）


@dataclass(frozen=True)
class Segment:
    start_s: float
    end_s: float
    text: str


_TIMEOUT = httpx.Timeout(ASR_TIMEOUT_S, connect=10.0)


def http_client() -> httpx.Client:
    return httpx.Client(timeout=_TIMEOUT, follow_redirects=False, trust_env=False, transport=guarded_transport())


def async_http_client() -> httpx.AsyncClient:
    return httpx.AsyncClient(timeout=_TIMEOUT, follow_redirects=False, trust_env=False, transport=async_guarded_transport())


def to_wav(pcm: bytes, sample_rate: int = SAMPLE_RATE) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sample_rate)
        w.writeframes(pcm)
    return buf.getvalue()


def audio_seconds(data: bytes) -> float | None:
    """只用于模拟服务与测试。"""
    i = data.find(b"OggS")
    if i >= 0:
        from vco.domain import ogg

        o, last = i, None
        while data[o : o + 4] == b"OggS" and o + 27 <= len(data):
            nseg = data[o + 26]
            size = 27 + nseg + sum(data[o + 27 : o + 27 + nseg])
            last = data[o : o + size] if data[o + 5] & 0x04 else None
            o += size
            if last is not None:
                break
        try:
            return ogg.parse(data[i:o]).samples_16k / SAMPLE_RATE
        except ValueError:
            return None
    return wav_seconds(data)


def wav_seconds(data: bytes) -> float | None:
    """只用于模拟服务。"""
    i = data.find(b"RIFF")
    if i < 0 or data[i + 8 : i + 12] != b"WAVE":
        return None
    j = data.find(b"data", i)
    if j < 0:
        return None
    (size,) = struct.unpack("<I", data[j + 4 : j + 8])
    rate = struct.unpack("<I", data[i + 24 : i + 28])[0] or SAMPLE_RATE
    return size / 2 / rate


# 识别服务在没有说话的地方（音乐、静音）编出文字（如 “Thank you for watching!”）：按服务商自己给出的
# “无语音概率”与平均置信度过滤（与 Whisper 默认判定相同：no_speech_prob > 0.6 且 avg_logprob < -1）
NO_SPEECH_PROB = 0.6
LOW_LOGPROB = -1.0


def parse_segments(data: dict, duration_s: float) -> list[Segment]:
    """结束时间略超出时截到声音末尾：2026-10-11 真实测试中偶见。"""
    segs = data.get("segments")
    if not isinstance(segs, list):
        raise CallError("model.invalid_response")
    out: list[Segment] = []
    for s in segs:
        if not isinstance(s, dict):
            raise CallError("model.invalid_response")
        st, en, text = s.get("start"), s.get("end"), s.get("text")
        if not isinstance(st, (int, float)) or not isinstance(en, (int, float)) or not isinstance(text, str):
            raise CallError("model.invalid_response")
        if not (0 <= st <= duration_s + TIME_SLACK_S) or en < st:
            raise CallError("model.invalid_response")
        nsp, lp = s.get("no_speech_prob"), s.get("avg_logprob")
        if isinstance(nsp, (int, float)) and isinstance(lp, (int, float)) and nsp > NO_SPEECH_PROB and lp < LOW_LOGPROB:
            continue
        st = min(float(st), duration_s)
        out.append(Segment(st, max(st, min(float(en), duration_s)), text))
    return out


def _request_steps(protocol: str, endpoint: str, model: str, key: str, audio: bytes, fmt: str, samples: int, language: str | None, prompt: str, attempts: list[Attempt]) -> Steps[dict]:
    if protocol not in ("openai_compatible", "whisperx") or fmt not in _FILE:
        raise CallError("model.invalid_response")
    duration_s = samples / SAMPLE_RATE
    name, mime = _FILE[fmt]
    if protocol == "whisperx":
        # 用户自建的 WhisperX：只发 file，返回 language + segments（逐词时间暂不使用）
        req = Req(endpoint, {"Authorization": f"Bearer {key}"}, {"files": {"file": (name, audio, mime)}})
    else:
        form = {"model": model, "response_format": "verbose_json", "timestamp_granularities[]": "segment"}
        if language:
            form["language"] = language
        if prompt:
            form["prompt"] = prompt[-400:]
        req = Req(f"{endpoint}/audio/transcriptions", {"Authorization": f"Bearer {key}"}, {"data": form, "files": {"file": (name, audio, mime)}})
    n = len(attempts)
    try:
        r = yield req
    finally:
        for a in attempts[n:]:
            a.audio_ms = int(duration_s * 1000)
    try:
        return read_json(r)
    except CallError as e:
        note_failure(attempts, e)
        raise


def _sent(a: Attempt) -> bool:
    """连接阶段失败、连接那一刻地址不能用的没发出（http_call._failed），其余都已发出"""
    return not (a.outcome == "error" and a.error in ("model.network_error", "model.unexpected_redirect"))


def _transcribe_steps(protocol: str, endpoint: str, model: str, key: str, audio: bytes, fmt: str, samples: int, language: str | None, prompt: str, attempts: list[Attempt]) -> Steps[tuple[list[Segment], str | None]]:
    n = len(attempts)
    try:
        data = yield from _request_steps(protocol, endpoint, model, key, audio, fmt, samples, language, prompt, attempts)
    finally:
        # 运行状态（S4 D2）：测试连接（request）不算
        sent = sum(1 for a in attempts[n:] if _sent(a))
        if sent:
            ops.REC.add(ops.AUDIO, fmt, len(audio) * sent)
    try:
        segs = parse_segments(data, samples / SAMPLE_RATE)
    except CallError as e:
        note_failure(attempts, e)
        raise
    lang = data.get("language")
    return segs, lang if isinstance(lang, str) and len(lang) <= LANGUAGE_MAX else None


def _do(http: httpx.Client, op: str, attempts: list[Attempt]):
    return lambda q: send(http, op, attempts, lambda: post(http, q.url, q.headers, **q.kw))


def _ado(http: httpx.AsyncClient, op: str, attempts: list[Attempt]):
    return lambda q: asend(http, op, attempts, lambda: apost(http, q.url, q.headers, **q.kw))


def request(http: httpx.Client, protocol: str, endpoint: str, model: str, key: str, audio: bytes, fmt: str, samples: int, language: str | None, prompt: str, attempts: list[Attempt], op: str = "asr") -> dict:
    """真正识别（transcribe）与测试连接（models.run_capability_test）共用。"""
    return drive(_request_steps(protocol, endpoint, model, key, audio, fmt, samples, language, prompt, attempts), _do(http, op, attempts))


def transcribe(http: httpx.Client, protocol: str, endpoint: str, model: str, key: str, audio: bytes, fmt: str, samples: int, language: str | None, prompt: str, attempts: list[Attempt]) -> tuple[list[Segment], str | None]:
    return drive(_transcribe_steps(protocol, endpoint, model, key, audio, fmt, samples, language, prompt, attempts), _do(http, "asr", attempts))


async def atranscribe(http: httpx.AsyncClient, protocol: str, endpoint: str, model: str, key: str, audio: bytes, fmt: str, samples: int, language: str | None, prompt: str, attempts: list[Attempt]) -> tuple[list[Segment], str | None]:
    return await adrive(_transcribe_steps(protocol, endpoint, model, key, audio, fmt, samples, language, prompt, attempts), _ado(http, "asr", attempts))
