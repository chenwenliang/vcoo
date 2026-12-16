"""ISS-181 S0 压测：模拟 N 个用户按插件的请求节奏使用后端（不开浏览器，PLAN-025-v3-S0 D3）。

只发插件会发的请求（地址、内容、节奏按插件实际代码，见 load-config.json 的说明）：
- 有字幕视频：读视频信息 → 读偏好、模型配置 → 建任务 → 上传字幕（本机字幕样本截到视频长度）→ 读快照 → 订阅推送 →
  报一次播放位置 → 收到“完成”（或这一级结束）为止；看字幕时长每 5 分钟与看完时报。
- 没字幕视频（字幕缓冲开着时的预读，默认开；capture/session.ts X 的规则）：读视频信息 → 读偏好、模型配置 → 建任务（录音）→ 读偏好 →
  读快照 → 订阅推送 → 预读 30 秒（60 秒以内的短视频一次读完）按 8 倍速一包一包上传（来源 b，前后接上的算同一段）→ 播放，每 2 秒报位置；
  已预读的部分不足 10 秒时再预读下一段（预读时视频停着、不报位置）→ 视频结束报“采集结束”→ 等任务结束（或这一级结束）。
  一级 Plan PLAN-025-v3 的负载模型“跟着播放走（提前约 30 秒）、含 8 倍速预读突发”与此一致；不模拟“等字幕自动暂停”，
  字幕晚于播放位置的比例即“会让视频停下等字幕”的比例。
记录（结果目录）：requests.jsonl 每个请求（本机时间、耗时、接口、状态码）、events.jsonl 每条推送（收到时间、字幕开始、当时的播放位置）、
users.jsonl 每个模拟用户的时间点、meta.json（complete / stopped）、hostload.jsonl（本机整体负载）。
保护规则（loadstats.guard）每 check_s 秒检查一次：触发即停止这一级，meta.json 记原因。
用法（由 run.py 调用）：python loadgen.py --url <后端> --users <users.json> --out <目录> --level <名称> [--count N --minutes M --captions-share x]
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import contextlib
import hashlib
import json
import os
import random
import shutil
import sys
import time
import uuid
import wave
from collections import deque
from pathlib import Path

import httpx

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import loadstats as L  # noqa: E402

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
SAMPLE_RATE = 16000  # 插件录音的采样率（apps/extension/src/capture/model.ts SAMPLE_RATE）
ANCHOR_MS = 100  # 插件每 0.1 秒记一个时间点（同上 ANCHOR_MS）
TERMINAL = {"job.completed", "job.partial", "job.failed", "job.cancelled"}
SSE_RETRY_S = 2.0  # 推送断开后多久重连（后端发的 retry: 2000）


def load_config() -> dict:
    return json.loads((HERE / "load-config.json").read_text())


def load_captions(path: str) -> list[dict]:
    return json.loads(Path(os.path.expanduser(path)).read_text())


def load_pcm(paths: list[str]) -> bytes:
    """本机已存的声音样本（16 kHz 单声道 16 位）首尾相接；不进仓库"""
    out = bytearray()
    for p in paths:
        with wave.open(str(REPO / p)) as w:
            if (w.getframerate(), w.getnchannels(), w.getsampwidth()) != (SAMPLE_RATE, 1, 2):
                raise SystemExit(f"声音样本格式不对：{p}")
            out += w.readframes(w.getnframes())
    return bytes(out)


def load_segments(d: str) -> list[dict]:
    """插件切好、压好的段（ISS-181 S3，tests/load/make_segments.mjs 生成，本机测试样本目录，不进仓库）：
    每段 start / end / audio_start（帧，相对样本开头）、format、audio（base64）、sha256"""
    root = Path(os.path.expanduser(d))
    m = json.loads((root / "manifest.json").read_text())
    out = []
    for s in m["segments"]:
        data = (root / s["file"]).read_bytes() if s["file"] else None
        out.append({**s, "data": data, "audio": base64.b64encode(data).decode() if data else None, "sha256": hashlib.sha256(data).hexdigest() if data else None, "ahead_flush_s": m["rules"]["ahead_flush_s"]})
    return out


_OGG = None


def _ogg():
    """后端的 OGG 截取（不解码）：模拟插件“离播放位置不到 8 秒就把手上的切下”时，从预切段里截出半段。
    按文件路径载入后端的 ogg.py（模块名 loadgen_ogg，不必把整个后端包放进压测工具的搜索路径）；校验值算法用后端自己的
    （S2b C6 起后端已是快算法，压测工具不再另换一份）"""
    global _OGG
    if _OGG is None:
        import importlib.util

        spec = importlib.util.spec_from_file_location("loadgen_ogg", REPO / "services" / "backend" / "vco" / "domain" / "ogg.py")
        mod = importlib.util.module_from_spec(spec)
        sys.modules["loadgen_ogg"] = mod  # dataclass 要按模块名找到自己
        spec.loader.exec_module(mod)
        _OGG = mod
    return _OGG


class Feeder:
    """模拟插件切段器交出的段（ISS-181 S3）：预读时每秒到一块声音（帧号 avail 之前的已到手）。
    - 预切好的段（插件同一套切段器算的）整段到手才送出；从半段接着时先送那半段；
    - 预读暂停（paused）时：已到手的末尾离播放位置不到 ahead_flush_s，把手上不满一段的尾巴也切下送出（同插件 segmenter.checkAhead：
      离位置近时照常按规则切，安静 ahead_quiet_flush_s 后才切尾巴，PLAN-025-v4-S3 修订 4；工具在预读这一轮结束时就切，比插件早约 0.5 秒）；
    - force（录音结束）：手上的全部切下。
    半段的声音用后端的 OGG 截取从预切段里截出（只截掉开头 / 末尾，不重新编码）；落在段首不说话部分的报静音。"""

    def __init__(self, timeline: list[dict]):
        self.tl = timeline
        self.i = 0
        self.cursor = 0
        self.flush_ms = timeline[0].get("ahead_flush_s", 8.0) * 1000 if timeline else 8000

    def arrive(self, avail: int, pos_ms: float | None, force: bool = False, paused: bool = False) -> list[dict]:
        near = force or (paused and pos_ms is not None and avail * 1000 / SAMPLE_RATE - pos_ms <= self.flush_ms)
        out = []
        while self.i < len(self.tl):
            seg = self.tl[self.i]
            if near:
                end = min(seg["end"], avail)
            else:
                end = seg["end"] if seg["end"] <= avail else None
            if end is None or end <= self.cursor:
                break
            out.append(self._piece(seg, self.cursor, end))
            self.cursor = end
            if end >= seg["end"]:
                self.i += 1
        return out

    @staticmethod
    def _piece(seg: dict, a: int, b: int) -> dict:
        if (a, b) == (seg["start"], seg["end"]):
            return seg
        st = seg.get("audio_start")
        if seg["format"] == "silent" or st is None or b <= st:
            return {"start": a, "end": b, "format": "silent"}
        s0 = max(a, st)
        data, _ = _ogg().trim(seg["data"], s0 - st, b - s0)
        return {"start": a, "end": b, "format": "opus", "audio_start": s0, "audio": base64.b64encode(data).decode(), "sha256": hashlib.sha256(data).hexdigest()}


class Tracer:
    """S2 修订 2：记一个请求在压测工具（httpx）里的几个时刻，分清慢在发出之前还是发出之后。
    sent_s：开始发请求头（之前是在连接池里找连接、新建连接）；body_s：请求内容发完；head_s：收到回答的开头；connect_s：这次新建连接用了多久（复用旧连接时没有）"""

    def __init__(self):
        self.at: dict[str, float] = {}

    async def __call__(self, name: str, info: dict) -> None:
        self.at.setdefault(name, time.time())

    def marks(self, t: float) -> dict:
        a, out = self.at, {}
        if "http11.send_request_headers.started" in a:
            out["sent_s"] = round(a["http11.send_request_headers.started"] - t, 4)
        if "http11.send_request_body.complete" in a:
            out["body_s"] = round(a["http11.send_request_body.complete"] - t, 4)
        if "http11.receive_response_headers.complete" in a:
            out["head_s"] = round(a["http11.receive_response_headers.complete"] - t, 4)
        if "connection.connect_tcp.complete" in a and "connection.connect_tcp.started" in a:
            out["connect_s"] = round(a["connection.connect_tcp.complete"] - a["connection.connect_tcp.started"], 4)
        return out


class Recorder:
    def __init__(self, out: Path, error_window_s: float):
        self.req = open(out / "requests.jsonl", "a", encoding="utf-8")
        self.ev = open(out / "events.jsonl", "a", encoding="utf-8")
        self.users = open(out / "users.jsonl", "a", encoding="utf-8")
        self.window = error_window_s
        self.recent: deque = deque()

    def request(self, user: int, ep: str, t: float, dur: float, status: int, err: str | None = None, marks: dict | None = None) -> None:
        row = {"t": t, "dur": dur, "ep": ep, "status": status, "user": user}
        if err:
            row["err"] = err  # S2：没回答（状态 0）时记下是哪种错误（连不上、超时、对方断开……）
        if marks:  # S2 修订 2：这个请求在压测工具里的几个时刻（相对 t 的秒数），见 Tracer
            row.update(marks)
        self.req.write(json.dumps(row) + "\n")
        # 出错 = 连不上 / 超时（状态 0）或后端 5xx；4xx 是后端按规则拒绝，不算后端撑不住。
        # 按结束时间算（超时的请求 60 秒后才知道结果，按发出时间算会落在“最近 1 分钟”之外，保护规则停不下来）
        end = t + dur
        self.recent.append({"t": end, "ok": status != 0 and status < 500})
        while self.recent and self.recent[0]["t"] < end - self.window:
            self.recent.popleft()

    def event(self, row: dict) -> None:
        self.ev.write(json.dumps(row, ensure_ascii=False) + "\n")

    def user(self, row: dict) -> None:
        self.users.write(json.dumps(row, ensure_ascii=False) + "\n")
        self.users.flush()

    def flush(self) -> None:
        self.req.flush()
        self.ev.flush()


class SimUser:
    def __init__(self, i: int, refresh: str, kind: str, video_s: int, start_at: float, cfg: dict, client: httpx.AsyncClient, rec: Recorder, cues: list[dict], segs: list[dict], rng: random.Random):
        self.i, self.refresh, self.kind, self.video_s, self.start_at = i, refresh, kind, video_s, start_at
        self.cfg, self.client, self.rec, self.cues, self.segs = cfg, client, rec, cues, segs
        self.seg_off = rng.randrange(0, len(segs)) if segs else 0  # 从样本的哪一段开始（各用户错开）
        self.access, self.access_exp = "", 0.0
        self.refresh_lock = asyncio.Lock()  # 同一用户同一时间只换一次令牌（插件 token-refresh.ts 同样只发一个）
        self.seq = 0
        self.row: dict = {"user": i, "kind": kind, "video_s": video_s, "start_at": start_at}
        self.done = asyncio.Event()
        self.started = False
        self.pos_base, self.resume_t = 0.0, None  # 播放位置：暂停时的位置 + 继续播放以来的时间
        self.last_seq = 0

    # ---------------- 播放位置 ----------------

    def position(self) -> float:
        return min(float(self.video_s), self.pos_base + (time.time() - self.resume_t if self.resume_t else 0.0))

    def _pause(self) -> None:
        self.pos_base, self.resume_t = self.position(), None

    def _resume(self) -> None:
        self.resume_t = time.time()
        if not self.started:
            self.started = True
            self.row["play_start"] = self.resume_t

    # ---------------- 请求 ----------------

    def _fresh(self) -> bool:
        return bool(self.access) and time.time() < self.access_exp - 60

    async def _refresh(self, force: bool = False) -> None:
        async with self.refresh_lock:
            if not force and self._fresh():
                return  # 别的请求刚换过
            await self._do_refresh()

    async def _do_refresh(self) -> None:
        t, tr = time.time(), Tracer()
        try:
            r = await self.client.post("/auth/refresh", json={"refresh_token": self.refresh}, extensions={"trace": tr})
            status, err = r.status_code, None
        except httpx.HTTPError as e:
            status, err = 0, type(e).__name__
        self.rec.request(self.i, "POST /auth/refresh", t, time.time() - t, status, err, tr.marks(t))
        if status != 200:
            raise RuntimeError(f"refresh {status}")
        d = r.json()
        self.access, self.access_exp, self.refresh = d["access_token"], d["access_expires_at"], d["refresh_token"]

    async def call(self, method: str, path: str, ep: str, **kw) -> httpx.Response | None:
        """插件的登录请求：访问令牌快到期先换（插件同样在到期前换）；被拒为未登录时换一次再发"""
        extra = kw.pop("headers", {})
        for attempt in range(2):
            if attempt or not self._fresh():
                await self._refresh(force=bool(attempt))
            t, tr = time.time(), Tracer()
            try:
                r = await self.client.request(method, path, headers={"authorization": f"Bearer {self.access}", **extra}, extensions={"trace": tr}, **kw)
                status, err = r.status_code, None
            except httpx.HTTPError as e:
                r, status, err = None, 0, type(e).__name__
            self.rec.request(self.i, ep, t, time.time() - t, status, err, tr.marks(t))
            if status != 401:
                return r
        return r

    # ---------------- 流程 ----------------

    async def run(self, stop: asyncio.Event) -> None:
        await asyncio.sleep(max(0.0, self.start_at - time.time()))
        try:
            await self._run(stop)
        except asyncio.CancelledError:
            raise
        except Exception as e:  # 某个模拟用户出错：记下，不影响其他人
            self.row["error"] = repr(e)[:300]
        finally:
            self.row["chunks"] = self.seq
            self.rec.user(self.row)

    async def _run(self, stop: asyncio.Event) -> None:
        vid = f"loadu{self.i:06d}"
        tracks = [{"lang": self.cfg["source_language"], "kind": "manual"}] if self.kind == "captions" else []
        probe = {"is_live": False, "playable": "ok", "captions_known": True, "caption_tracks": tracks}
        r = await self.call("POST", "/videos/resolve", "POST /videos/resolve", json={"platform": "youtube", "platform_video_id": vid, "media_variant": "", "post_id": None, "duration_ms": self.video_s * 1000, "probe": probe})
        video_id = r.json()["video"]["id"]
        await self.call("GET", "/me/preferences", "GET /me/preferences")
        self.row["click"] = time.time()  # 点“开始翻译”：插件先读模型配置再建任务
        profiles = (await self.call("GET", "/model-profiles", "GET /model-profiles")).json()["items"]
        pid = {p["purpose"]: p["id"] for p in profiles}
        body = {
            "video_id": video_id, "source_language": self.cfg["source_language"], "target_language": self.cfg["target_language"],
            "domain": {"id": self.cfg["domain"], "custom_text": None}, "translation_profile_id": pid.get("translation"),
            "source_path": "human_caption" if self.kind == "captions" else "audio", **({} if self.kind == "captions" else {"audio_upload": "segments"}), "force_regenerate": False, "initial_position_ms": 0,
            "video_meta": {"title": f"load {vid}", "author": "load", "cover_url": None, "duration_ms": self.video_s * 1000},
        }
        if self.kind == "audio":
            body["asr_profile_id"] = pid.get("asr")
        r = await self.call("POST", "/jobs", "POST /jobs", json=body, headers={"Idempotency-Key": str(uuid.uuid4())})
        if r is None or r.status_code not in (200, 201) or not r.json().get("job"):
            raise RuntimeError(f"create job {r.status_code if r is not None else 0}")
        job = r.json()["job"]
        self.job, self.version = job["id"], job["version_id"]
        self.row.update(job=self.job, version=self.version, created=time.time())
        if self.kind == "captions":
            cues = [c for c in self.cues if c["end_ms"] <= self.video_s * 1000]
            r = await self.call("POST", f"/jobs/{self.job}/source-track", "POST /jobs/{id}/source-track", json={"platform": "youtube", "language": self.cfg["source_language"], "kind": "manual", "auto_translated": False, "label": "English", "cues": cues})
            self.row["upload_done"] = time.time()
            if r is None or r.status_code != 200 or not r.json().get("accepted"):
                raise RuntimeError(f"source-track {r.status_code if r is not None else 0}")
        else:
            await self.call("GET", "/me/preferences", "GET /me/preferences")
        await self.call("GET", f"/jobs/{self.job}/snapshot", "GET /jobs/{id}/snapshot")
        sse = asyncio.create_task(self._events(stop))
        watch = asyncio.create_task(self._watch(stop))
        try:
            if self.kind == "captions":
                self._resume()
                await self._playback(0)  # 浮窗收到任务时报一次（之后只在拖动 / 改倍速时报）
                await self._until(stop, self.done)
            else:
                await self._audio(stop)
                await self._until(stop, self.done)
        finally:
            for t in (sse, watch):
                t.cancel()

    async def _until(self, stop: asyncio.Event, ev: asyncio.Event) -> None:
        await asyncio.wait([asyncio.create_task(stop.wait()), asyncio.create_task(ev.wait())], return_when=asyncio.FIRST_COMPLETED)

    async def _playback(self, position_ms: int) -> None:
        await self.call("POST", f"/jobs/{self.job}/playback", "POST /jobs/{id}/playback", json={"position_ms": position_ms, "rate": 1, "epoch": int(time.time() * 1000)})

    async def _watch(self, stop: asyncio.Event) -> None:
        """看字幕时长：每 watch_report_s 报一次（插件的兜底间隔），看完时再报一次"""
        every = self.cfg["watch_report_s"]
        sent = 0.0
        while not stop.is_set():
            await asyncio.sleep(1)
            if not self.started:
                continue
            watched = self.position()
            if watched - sent >= every or (watched >= self.video_s and watched > sent):
                await self.call("POST", "/usage/watch", "POST /usage/watch", json={"report_id": str(uuid.uuid4()), "items": [{"version_id": self.version, "seconds": max(1, int(watched - sent))}]})
                sent = watched
            if sent >= self.video_s:
                return

    async def _events(self, stop: asyncio.Event) -> None:
        """订阅推送；断开后按 Last-Event-ID 重连（与插件相同）"""
        while not stop.is_set() and not self.done.is_set():
            t = time.time()
            try:
                if not self._fresh():
                    await self._refresh()
                headers = {"authorization": f"Bearer {self.access}", "accept": "text/event-stream"}
                if self.last_seq:
                    headers["last-event-id"] = str(self.last_seq)
                async with self.client.stream("GET", f"/jobs/{self.job}/events", headers=headers, timeout=httpx.Timeout(None, connect=10)) as r:
                    self.rec.request(self.i, "GET /jobs/{id}/events (connect)", t, time.time() - t, r.status_code)
                    if r.status_code != 200:
                        await asyncio.sleep(SSE_RETRY_S)
                        continue
                    seq, typ, data = None, None, []
                    async for line in r.aiter_lines():
                        if line.startswith("id:"):
                            seq = int(line[3:].strip())
                        elif line.startswith("event:"):
                            typ = line[6:].strip()
                        elif line.startswith("data:"):
                            data.append(line[5:].strip())
                        elif line == "" and typ:
                            self._on_event(seq, typ, json.loads("".join(data)) if data else {})
                            if self.done.is_set():
                                return
                            seq, typ, data = None, None, []
            except httpx.HTTPError as e:
                self.rec.request(self.i, "GET /jobs/{id}/events (connect)", t, time.time() - t, 0, type(e).__name__)
            await asyncio.sleep(SSE_RETRY_S)

    def _on_event(self, seq: int | None, typ: str, payload: dict) -> None:
        recv = time.time()
        if seq is not None:
            self.last_seq = seq
        row = {"user": self.i, "kind": self.kind, "job": self.job, "seq": seq, "type": typ, "recv": recv, "position_ms": int(self.position() * 1000)}
        if typ == "cue.finalized":
            row["start_ms"] = payload.get("start_ms")
            self.row.setdefault("first_cue", recv)
        self.rec.event(row)
        if typ in TERMINAL or typ == "stream.closed":
            self.row["done"], self.row["done_type"] = recv, typ
            self.done.set()

    # ---------------- 录音 ----------------

    def _timeline(self):
        """这个用户视频里的一段段（ISS-181 S3）：从 seg_off 起把样本的段循环接上，帧号从 0 起；最后一段跨过片尾的改成静音段截到片尾"""
        end_f = self.video_s * SAMPLE_RATE
        v, k = 0, self.seg_off
        while v < end_f:
            s = self.segs[k % len(self.segs)]
            n = s["end"] - s["start"]
            if v + n > end_f:
                yield {"start": v, "end": end_f, "format": "silent"}
                return
            yield {"start": v, "end": v + n, "format": s["format"], "audio_start": None if s["audio_start"] is None else v + s["audio_start"] - s["start"], "audio": s["audio"], "sha256": s["sha256"], "data": s.get("data"), "ahead_flush_s": s.get("ahead_flush_s", 8.0)}
            v += n
            k += 1

    async def _upload(self, source: str, epoch: int, seg: dict, stop: asyncio.Event) -> bool:
        """上传一段；断网、后端暂时不可用、上传过快时稍后重发（插件 sw.ts onAudio retry），被后端按规则拒绝时停止录音"""
        body = {"epoch": epoch, "seq": self.seq, "source": source, "start_frame": seg["start"], "end_frame": seg["end"], "audio_start_frame": seg.get("audio_start"), "format": seg["format"], "audio": seg.get("audio"), "sha256": seg.get("sha256"), "anchors": [{"f": seg["start"], "m": round(seg["start"] * 1000 / SAMPLE_RATE), "r": 1}], "gap_ms": 0}
        self.seq += 1
        for _ in range(self.cfg["upload_max_attempts"]):
            if stop.is_set():
                return False
            r = await self.call("POST", f"/jobs/{self.job}/audio-segments", "POST /jobs/{id}/audio-segments", json=body)
            if r is not None and r.status_code == 200:
                return True
            if r is not None and 400 <= r.status_code < 500 and r.status_code != 429:
                self.row["audio_rejected"] = r.status_code
                return False
            self.row["chunk_retries"] = self.row.get("chunk_retries", 0) + 1
            await asyncio.sleep(self.cfg["upload_retry_s"])
        return False

    async def _audio(self, stop: asyncio.Event) -> None:
        """字幕缓冲预读（来源 b）：每次预读 prefetch_s 秒，最快 prefetch_speed 倍速；切段器交出一段就传（ISS-181 S3，见 Feeder；段由 make_segments.mjs 预先算好）"""
        window, trigger, speed = self.cfg["prefetch_s"], self.cfg["prefetch_trigger_s"], self.cfg["prefetch_speed"]
        feeder = Feeder(list(self._timeline()))
        ahead = 0  # 已预读到视频的第几秒
        pos: asyncio.Task | None = None
        try:
            while not stop.is_set():
                p = self.position()
                if p >= self.video_s:
                    break
                if ahead < self.video_s and ahead - p < trigger:
                    short = not self.started and self.video_s <= self.cfg["short_video_s"]
                    end = self.video_s if short else min(ahead + window, self.video_s)
                    self._pause()  # 预读时视频停着（浮窗盖板），不报位置；切段器用预读前的位置（同插件）
                    t0 = time.time()
                    for k in range(ahead, end):  # 最快 speed 倍速，一秒一块到手
                        await asyncio.sleep(max(0.0, t0 + (k + 1 - ahead) / speed - time.time()))
                        for seg in feeder.arrive((k + 1) * SAMPLE_RATE, self.position() * 1000):
                            if not await self._upload("b", 1, seg, stop):
                                return
                    for seg in feeder.arrive(end * SAMPLE_RATE, self.position() * 1000, paused=True):  # 这一轮预读结束：离位置近时切下尾巴（修订 4）
                        if not await self._upload("b", 1, seg, stop):
                            return
                    ahead = end
                    first = not self.started
                    self._resume()
                    if first:
                        await self._playback(int(p * 1000))
                        pos = asyncio.create_task(self._positions(stop))
                    continue
                # 播放到下一次要预读的位置（或片尾）
                target = ahead - trigger if ahead < self.video_s else self.video_s
                await asyncio.sleep(max(0.05, target - p + 0.01))
            if not stop.is_set():
                for seg in feeder.arrive(self.video_s * SAMPLE_RATE, None, force=True):  # 录音结束：手上的全部切下
                    if not await self._upload("b", 1, seg, stop):
                        return
                await self.call("POST", f"/jobs/{self.job}/capture-end", "POST /jobs/{id}/capture-end", json={"reason": "ended"})
                self.row["capture_end"] = time.time()
        finally:
            if pos:
                pos.cancel()

    async def _positions(self, stop: asyncio.Event) -> None:
        """播放中每 audio_position_s 秒报一次位置；预读时（暂停）不报"""
        every = self.cfg["audio_position_s"]
        while not stop.is_set():
            await asyncio.sleep(every)
            if self.position() >= self.video_s:
                return
            if self.resume_t is not None:
                await self._playback(int(self.position() * 1000))


def plan_users(cfg: dict, users: list[dict], count: int, captions_share: float, t0: float) -> list[tuple]:
    """各用户：有字幕 / 没字幕（按比例，固定种子打乱）、视频长度（2–15 分钟为主，long_share 为 30–60 分钟）、开始时间（同一段时间里随机）"""
    rng = random.Random(cfg["seed"])
    n_cap = round(count * captions_share)
    kinds = ["captions"] * n_cap + ["audio"] * (count - n_cap)
    rng.shuffle(kinds)
    vm = cfg["video_minutes"]
    out = []
    for u, kind in zip(users[:count], kinds, strict=True):
        lo, hi = vm["long"] if rng.random() < vm["long_share"] else vm["short"]
        out.append((u["user"], u["refresh"], kind, int(rng.uniform(lo, hi) * 60), t0 + rng.uniform(0, cfg["start_spread_s"])))
    return out


async def guard_loop(cfg: dict, out: Path, rec: Recorder, stop: asyncio.Event, meta: dict) -> None:
    g = cfg["guard"]
    hl = open(out / "hostload.jsonl", "a", encoding="utf-8")
    while not stop.is_set():
        await asyncio.sleep(g["check_s"])
        rec.flush()
        sample = {"audio_used": 0, "audio_limit": 0}
        try:
            with open(out / "samples.jsonl", "rb") as f:
                f.seek(max(0, os.path.getsize(out / "samples.jsonl") - 4096))
                last = f.read().splitlines()[-1]
            sample = json.loads(last)
        except (OSError, IndexError, ValueError):
            pass
        now = time.time()
        reqs = [r for r in rec.recent if r["t"] > now - g["error_window_s"]]
        state = {"audio_used": sample.get("audio_used", 0), "audio_limit": sample.get("audio_limit", 0), "disk_free": shutil.disk_usage(out).free,
                 "errors": L.error_ratio(reqs, now, g["error_window_s"]), "requests": len(reqs)}
        hl.write(json.dumps({"t": now, "loadavg": os.getloadavg(), **state}) + "\n")
        hl.flush()
        reason = L.guard(state, g)
        if reason:
            meta["stopped"], meta["stopped_at"], meta["stopped_state"] = reason, now, state
            stop.set()


async def loop_lag(out: Path) -> None:
    """S2 修订 2：压测工具自己事件循环的延迟（每 0.1 秒醒一次，实际晚了多少；每秒写一行这一秒的最大、平均）。
    延迟大时，压测工具量到的接口用时里含有它自己没能及时处理的时间。"""
    loop = asyncio.get_running_loop()
    lags: list[float] = []
    nxt = loop.time() + 1
    with (out / "loadgen_loop.jsonl").open("a", buffering=1) as f:
        while True:
            t = loop.time()
            await asyncio.sleep(0.1)
            lags.append(max(0.0, loop.time() - t - 0.1))
            if loop.time() >= nxt:
                f.write(json.dumps({"t": round(time.time(), 3), "lag_max_s": round(max(lags), 4), "lag_mean_s": round(sum(lags) / len(lags), 4)}) + "\n")
                lags.clear()
                nxt = loop.time() + 1


async def main(args) -> None:
    cfg = load_config()
    out = Path(args.out)
    users = json.loads(Path(args.users).read_text())
    count = args.count or len(users)
    level = next((x for x in cfg["levels"] if x["name"] == args.level), {"name": args.level, "users": count, "captions_share": 0.5})
    share = level["captions_share"] if args.captions_share is None else args.captions_share
    minutes = args.minutes or cfg["level_minutes"]
    if args.video_minutes:  # 只给试跑用：全部用这个范围的短视频，核对“采集结束”“看字幕时长”等视频播完才有的请求
        cfg["video_minutes"] = {"short": args.video_minutes, "long": args.video_minutes, "long_share": 0}
    rec = Recorder(out, cfg["guard"]["error_window_s"])
    cues, segs = load_captions(cfg["samples"]["captions"]), load_segments(cfg["samples"]["segments"])
    t0 = time.time() + 2
    meta = {"complete": False, "level": level["name"], "users": count, "captions_share": share, "minutes": minutes, "video_minutes": cfg["video_minutes"], "started": t0, "stopped": None,
            "connections_per_user": cfg["connections_per_user"]}  # S2 修订 2 起每人各用自己的连接池；之前的结果没有这一项（共用一个池）
    (out / "meta.json").write_text(json.dumps(meta))
    stop = asyncio.Event()
    # 每个模拟用户各用自己的连接池（S2 修订 2：原来 300 个用户共用一个池，请求在压测工具里发出前排队，量到的接口用时偏大）；
    # 每人最多 connections_per_user 条连接，与浏览器对同一网站的 HTTP/1.1 连接上限相同
    limits = httpx.Limits(max_connections=cfg["connections_per_user"], max_keepalive_connections=cfg["connections_per_user"])
    async with contextlib.AsyncExitStack() as clients:
        rng = random.Random(cfg["seed"] + 1)
        sims = [SimUser(i, rf, kind, vs, st, cfg, await clients.enter_async_context(httpx.AsyncClient(base_url=args.url, timeout=httpx.Timeout(60, connect=10), limits=limits)), rec, cues, segs, rng)
                for i, rf, kind, vs, st in plan_users(cfg, users, count, share, t0)]
        guard = asyncio.create_task(guard_loop(cfg, out, rec, stop, meta))
        lag = asyncio.create_task(loop_lag(out))
        tasks = [asyncio.create_task(s.run(stop)) for s in sims]
        end = t0 + minutes * 60
        done = asyncio.create_task(asyncio.wait(tasks))
        await asyncio.wait([done, asyncio.create_task(stop.wait()), asyncio.create_task(asyncio.sleep(max(0.0, end - time.time())))], return_when=asyncio.FIRST_COMPLETED)
        stop.set()
        await asyncio.sleep(1)
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        guard.cancel()
        lag.cancel()
    rec.flush()
    meta.update(complete=True, ended=time.time())
    (out / "meta.json").write_text(json.dumps(meta))
    print(json.dumps({"level": level["name"], "stopped": meta["stopped"]}))


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", required=True)
    ap.add_argument("--users", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--level", required=True)
    ap.add_argument("--count", type=int)
    ap.add_argument("--minutes", type=float)
    ap.add_argument("--captions-share", type=float)
    ap.add_argument("--video-minutes", type=float, nargs=2)
    asyncio.run(main(ap.parse_args()))
