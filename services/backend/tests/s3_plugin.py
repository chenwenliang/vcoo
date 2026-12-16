"""测试用的“插件切段”（ISS-181 S3）：后端测试用它代替真实插件，把原始声音切成段、按新方式（POST /audio-segments，WAV）上传。

S3 起切段在插件里做（真实插件用 Silero 语音检测，见 apps/extension/src/segment/）；后端测试的声音多是“嘟嘟”声（不是人声），
这里沿用 S3 以前后端按音量切段的规则（原 worker/audio.py windows_rms / choose_cut / is_silent 与段首去静音），
使原有测试对“切成几段、每段多长”的预期保持不变；切段规则本身的测试在插件单元测试里。
- 每段至少 min_s 秒（任务的切段设置 audio.min_seg_s，Groq 6 秒）；第一个至少 200 毫秒的停顿处切（停顿中间）；到 6 秒没有停顿就等到 10 秒，切在 6–10 秒最安静处。
- 一段里有声音的窗口不足 3 个（150 毫秒）：静音段，不带声音。
- 送识别的起点：第一个有声音的窗口往前留 0.1 秒。
- 尾巴：同一段号里连续的声音先留着；flush()（相当于原来“没有新声音就切下”，测试里在处理程序运行前调用）时全部切下；
  切到末尾的那一段带 idle_ms = 0（手上已没有声音），其余为空（后端据此判断最后一句是否说完）。
"""

from __future__ import annotations

import array
import base64
import hashlib
import io
import math
import wave

SR = 16_000
WIN = SR // 20  # 50 毫秒
SILENCE_RMS = 180.0
PAUSE_WINDOWS = 4
MIN_SPEECH_WINDOWS = 3
LEAD_KEEP = SR // 10
TARGET_S, MAX_S = 6.0, 10.0

LIVE: list["Stream"] = []  # 还有尾巴没切下的流（flush_all 一起切下）


def windows_rms(pcm: bytes) -> list[float]:
    a = array.array("h")
    a.frombytes(pcm[: len(pcm) - len(pcm) % 2])
    out = []
    for i in range(0, len(a), WIN):
        w = a[i : i + WIN]
        if len(w) < WIN // 4:
            break
        out.append(math.sqrt(sum(x * x for x in w) / len(w)))
    return out


def choose_cut(rms: list[float], min_s: float, flush: bool) -> int | None:
    per_s = SR / WIN
    n = len(rms)
    lo = int(min_s * per_s)
    hi = min(n, int(MAX_S * per_s))
    run = 0
    for i in range(max(lo - PAUSE_WINDOWS, 0), hi):
        run = run + 1 if rms[i] < SILENCE_RMS else 0
        if run >= PAUSE_WINDOWS and i - run // 2 >= lo:
            return i - run // 2
    if n >= int(MAX_S * per_s):
        a, b = int(TARGET_S * per_s), int(MAX_S * per_s)
        return min(range(a, b), key=lambda i: rms[i])
    return n if flush and n > 0 else None


def wav(pcm: bytes) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(pcm)
    return buf.getvalue()


class Stream:
    """同一段号、帧号连续的一串声音"""

    def __init__(self, post, epoch: int, start: int, anchors: list[dict], source: str, min_s: float, next_seq, over: dict):
        self.post, self.epoch, self.start, self.anchors, self.source, self.min_s, self.next_seq, self.over = post, epoch, start, anchors, source, min_s, next_seq, over
        self.pcm = b""
        self.responses: list = []

    @property
    def end(self) -> int:
        return self.start + len(self.pcm) // 2

    def push(self, data: bytes, anchors: list[dict]) -> None:
        self.pcm += data
        self.anchors += anchors
        self.cut(False)

    def cut(self, flush: bool) -> None:
        while self.pcm:
            rms = windows_rms(self.pcm)
            c = choose_cut(rms, self.min_s, flush)
            if c is None:
                return
            n = len(self.pcm) // 2
            frames = min(n, c * WIN) if c < len(rms) else n
            if frames < SR // 10 and not flush:
                return
            frames = max(frames, 1)
            seg = self.pcm[: frames * 2]
            w = windows_rms(seg)[: max(1, frames // WIN)]
            silent = sum(1 for r in w if r >= SILENCE_RMS) < MIN_SPEECH_WINDOWS
            first = next((i for i, r in enumerate(windows_rms(seg)) if r >= SILENCE_RMS), 0) * WIN
            lead = min(max(0, first - LEAD_KEEP), frames - 1)
            self._send(self.start, self.start + frames, silent, lead, seg, idle_ms=0 if frames == n else None)
            self.pcm = self.pcm[frames * 2 :]
            self.start += frames

    def _send(self, s: int, e: int, silent: bool, lead: int, seg: bytes, idle_ms: int | None = None) -> None:
        before = [a for a in self.anchors if a["f"] <= s]
        anchors = ([max(before, key=lambda a: a["f"])] if before else []) + [a for a in self.anchors if s < a["f"] < e]
        # idle_ms：切下这一段后手上已没有声音（切到了末尾）时为 0（测试里切尾巴就在声音停下时），还有声音为空（同插件 segmenter.idleAfterCut）
        body = {"epoch": self.epoch, "seq": self.next_seq(), "source": self.source, "start_frame": s, "end_frame": e, "anchors": anchors[-60:], "gap_ms": 0, "idle_ms": idle_ms}
        if silent:
            body.update(format="silent", audio_start_frame=None, audio=None, sha256=None)
        else:
            data = wav(seg[lead * 2 :])
            body.update(format="wav", audio_start_frame=s + lead, audio=base64.b64encode(data).decode(), sha256=hashlib.sha256(data).hexdigest())
        body.update(self.over)
        self.responses.append(self.post(body))


def flush_all() -> None:
    while LIVE:
        LIVE.pop(0).cut(True)
