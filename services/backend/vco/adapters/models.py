"""说明书：docs/reference/api.md 5.4 测试连接、5.2，以及 3.6 的 test_timeout_s、probe_s（改这里时同步更新）。

测试连接与真正干活用同一套请求代码（代码检查 A2），不另写一份。不把供应商原始响应返回给前端。
"""

from __future__ import annotations

import wave
from dataclasses import dataclass, field
from pathlib import Path

import httpx

from vco.adapters import asr, translate
from vco.adapters.http_call import Attempt, CallError, guarded_transport
from vco.domain import translation as T
from vco.domain.audio_rules import SAMPLE_RATE
from vco.errors import AppError

PROBE_AUDIO = Path(__file__).resolve().parent.parent / "assets" / "asr_probe.wav"
# 同一句话的 OGG/Opus 版（浏览器 WebCodecs 编码，24 kbps，与插件上传的格式相同；ISS-181 S3 D7）
PROBE_OPUS = PROBE_AUDIO.with_suffix(".ogg")
PROBE_TEXT = "Good morning. This is a short test of the subtitle translation."
PROBE_TARGET = "ja"
OP = "capability_test"  # 费用记录中与真正翻译 / 识别区分

SUPPORTED, UNSUPPORTED, UNKNOWN = "supported", "unsupported", "unknown"


@dataclass
class TestResult:
    capabilities: dict[str, str]
    error_code: str | None = None
    retry_after_s: int | None = None
    attempts: list[Attempt] = field(default_factory=list)


def _probe_translate(http: httpx.Client, protocol: str, endpoint: str, model: str, key: str, attempts: list[Attempt], check_echo: bool = False) -> None:
    """check_echo（只在“翻译”用途，ISS-133）：一条都没抄回原文时照旧通过，与真正翻译相同。"""
    sentence = T.Sentence("s1", (T.Cue("c1", 0, 2000, PROBE_TEXT),))
    system, user = T.build_prompt([sentence], [], PROBE_TARGET, "general", None)
    try:
        content = translate.translate(http, protocol, endpoint, model, key, system, user, attempts, OP)
    except CallError as e:
        # 固定测试句被拒答（极少见）：沿用“回答无法识别”，网站没有拒答的提示文字（用户 2026-10-18：拒答提示放 M4.5）
        if e.code == "model.refused":
            raise CallError("model.invalid_response") from None
        raise
    good, bad = T.evaluate([sentence], T.parse_items(content), PROBE_TARGET)
    if bad:
        raise CallError("model.invalid_response")
    if check_echo:
        echoes = T.parse_echo(content)
        if echoes and T.first_misaligned([sentence], good, echoes) is not None:
            raise CallError("model.echo_mismatch")


def _probe_pcm() -> bytes:
    with wave.open(str(PROBE_AUDIO), "rb") as w:
        return w.readframes(w.getnframes())


def probe_seconds() -> float:
    """测试连接送的固定声音有几秒（说明页用，保留一位小数）。"""
    with wave.open(str(PROBE_AUDIO), "rb") as w:
        return round(w.getnframes() / w.getframerate(), 1)


def _probe_asr(http: httpx.Client, protocol: str, endpoint: str, model: str, key: str, attempts: list[Attempt], fmt: str = "wav") -> str:
    """fmt = wav 查 asr_timestamps，opus 查 asr_opus。"""
    if fmt == "opus":
        audio = PROBE_OPUS.read_bytes()
        from vco.domain import ogg

        samples = ogg.parse(audio).samples_16k
    else:
        pcm = _probe_pcm()
        audio, samples = asr.to_wav(pcm), len(pcm) // 2
    try:
        data = asr.request(http, protocol, endpoint, model, key, audio, fmt, samples, None, "", attempts, OP)
    except CallError as e:
        # OpenAI 兼容服务拒绝请求（4xx）：多为不支持 verbose_json / 逐段时间，或不收这种声音格式
        if protocol == "openai_compatible" and e.code == "model.invalid_response" and attempts and attempts[-1].outcome == "error":
            return UNSUPPORTED
        raise
    try:
        segs = asr.parse_segments(data, samples / SAMPLE_RATE)
    except CallError:
        return UNSUPPORTED
    return SUPPORTED if segs else UNSUPPORTED


def run_capability_test(http: httpx.Client, protocol: str, purpose: str, endpoint: str, model: str, key: str) -> TestResult:
    attempts: list[Attempt] = []
    caps: dict[str, str] = {}
    try:
        if protocol == "openai_compatible":
            if model.startswith(("gpt-realtime", "gpt-live-transcribe")):
                # 实时转写（gpt-live-transcribe / gpt-realtime-whisper）不返回时间，S1 实测不能用于字幕，不对接；不发请求、不收费（PLAN-004-v3-S2c，ISS-024）
                return TestResult({"asr_timestamps": UNKNOWN} if purpose == "asr" else {}, "model.not_for_subtitles", None, attempts)
            if purpose == "translation":
                _probe_translate(http, protocol, endpoint, model, key, attempts, check_echo=True)
                caps["translate"] = SUPPORTED
            else:
                caps["asr_timestamps"] = _probe_asr(http, protocol, endpoint, model, key, attempts)
                if caps["asr_timestamps"] == SUPPORTED:
                    # 再发同一句话的 Opus 版（约 2 秒，花费极小）：收的话插件压缩成 Opus 上传、后端原样转发（ISS-181 S3-Q5）
                    try:
                        caps["asr_opus"] = _probe_asr(http, protocol, endpoint, model, key, attempts, "opus")
                    except CallError:
                        # WAV 已合格、只有 Opus 这一次超时 / 限流 / 服务出错：配置照常可用，记“不知道”（插件传 WAV），不让整次测试失败（独立审查 L6）
                        caps["asr_opus"] = UNKNOWN
        elif protocol == "gemini":
            if model.startswith("gemini-3.5-transcribe"):
                # 专用转写模型：S1 实测免费档每天 25 次、每段约 4 秒，不能用于边看边出，不对接；不发请求、不收费（PLAN-004-v3-S2c，ISS-020）
                return TestResult({"asr_timestamps": UNKNOWN} if purpose == "asr" else {}, "model.free_tier_too_limited", None, attempts)
            _probe_translate(http, protocol, endpoint, model, key, attempts, check_echo=purpose == "translation")
            if purpose == "translation":
                caps["translate"] = SUPPORTED
            else:
                # 音频理解的字幕时间戳精度尚未验证（需求 8.1）：密钥可用，但暂不启用为字幕 ASR
                caps["asr_timestamps"] = UNKNOWN
        elif protocol == "whisperx":
            if purpose != "asr":
                raise AppError("request.invalid", "WhisperX（自建）只用于语音识别")
            caps["asr_timestamps"] = _probe_asr(http, protocol, endpoint, model, key, attempts)
        elif protocol == "anthropic":
            _probe_translate(http, protocol, endpoint, model, key, attempts, check_echo=purpose == "translation")
            if purpose == "translation":
                caps["translate"] = SUPPORTED
            else:
                caps["asr_timestamps"] = UNSUPPORTED  # 首版 Anthropic 适配器不提供 ASR
        else:
            raise AppError("request.invalid", "未知协议")
    except CallError as e:
        # 连接那一刻地址指向内网（M4.8 F1）/ 域名不存在（ISS-136）：与保存时同样的说明
        code = "profile.endpoint_blocked" if e.blocked else "profile.endpoint_invalid" if e.gone else e.code
        return TestResult(caps, code, e.retry_after, attempts)
    return TestResult(caps, None, None, attempts)


TEST_TIMEOUT_S = 20.0  # 测试连接每个请求从连接到读完回答合计最多这么久（http_call.send），整次另有设置 profile_test_total_s；说明页经接口读这个值（ISS-126）


def default_http() -> httpx.Client:
    return httpx.Client(timeout=httpx.Timeout(TEST_TIMEOUT_S, connect=10.0), follow_redirects=False, trust_env=False, transport=guarded_transport())
