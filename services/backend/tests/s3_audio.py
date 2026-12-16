"""ISS-181 S3 测试共用：按新插件的方式组装“一段一段”的上传内容（PLAN-025-v4-S3 D4）。

- Opus 片段：用 tests/assets/s3_tone_3s.ogg（浏览器编出的合成音调）的包重复拼出任意长度，按 RFC 7845 封装（vco.domain.ogg.mux）。
  后端不解码，只看结构与长度，所以内容是什么声音不影响后端测试；内容与原声音逐样本对齐由小验证 V2 / V5 核对。
- WAV 片段：16 kHz 单声道 16 位。
"""

from __future__ import annotations

import base64
import hashlib
import io
import math
import struct
import wave
from pathlib import Path

from vco.domain import ogg

SR = 16_000
_TONE = ogg.parse((Path(__file__).parent / "assets" / "s3_tone_3s.ogg").read_bytes())


def opus(samples: int) -> bytes:
    """samples 个 16 kHz 样本长的 OGG/Opus（浏览器编码器的 pre-skip 312）"""
    need = _TONE.pre_skip + samples * 3
    pk = []
    while sum(ogg.packet_samples(p) for p in pk) < need:
        pk += _TONE.packets
    total = 0
    out = []
    for p in pk:
        out.append(p)
        total += ogg.packet_samples(p)
        if total >= need:
            break
    return ogg.mux(_TONE.head, out, samples)


def wav(samples: int, loud: bool = True) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(b"".join(struct.pack("<h", int(6000 * math.sin(2 * math.pi * 220 * i / SR)) if loud else 0) for i in range(samples)))
    return buf.getvalue()


def body(epoch: int, seq: int, start: int, end: int, *, fmt: str = "opus", audio_start: int | None = None, media_ms: int | None = None, source: str = "c", data: bytes | None = None, anchors: list | None = None, gap_ms: int = 0, idle_ms: int | None = 0) -> dict:
    """一段的上传内容。audio_start：送识别的声音从哪一帧开始（默认 = start）；media_ms：start 这一帧的视频时间（默认按 1 倍速 = 帧号换算）"""
    a = start if audio_start is None else audio_start
    if fmt == "silent":
        payload = None
    else:
        payload = data if data is not None else (opus(end - a) if fmt == "opus" else wav(end - a))
    m = round(start * 1000 / SR) if media_ms is None else media_ms
    out = {
        "epoch": epoch,
        "seq": seq,
        "source": source,
        "start_frame": start,
        "end_frame": end,
        "audio_start_frame": None if fmt == "silent" else a,
        "format": fmt,
        "audio": None if payload is None else base64.b64encode(payload).decode(),
        "sha256": None if payload is None else hashlib.sha256(payload).hexdigest(),
        "anchors": [{"f": start, "m": m, "r": 1.0}] if anchors is None else anchors,
        "gap_ms": gap_ms,
        "idle_ms": idle_ms,  # 默认 0：切下这一段时手上已没有声音（单段测试的常见情况）；None = 手上还有声音
    }
    return out
