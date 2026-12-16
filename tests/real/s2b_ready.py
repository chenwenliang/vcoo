"""S2b 真实识别 + 翻译的“开始说话时字幕是否已是译文”测量（用样本，不访问 YouTube / X；PLAN-004-v3-S2b 第七节真实模型一行）。

- 样本：与 S2a 相同（spikes/m0/data/ref/）：ted（220 秒）、nasa（89 秒，背景音乐）、fin（金融 87 秒）、long（约 616 秒拼接）。
- 模拟插件提前拿声音（不经浏览器）：
  · a（来源 A，YouTube）：开头一次送到“当前位置 + 40 秒”，之后始终保持送到“当前位置 + 40 秒”（真实 YouTube 播放器的缓冲量，S1）。
    开头缺口（ISS-052）按用户决定由一次预读补上：开头 30 秒按来源 b 的节奏送（8 倍速，约 4 秒送完），之后来源 a。
  · b（来源 B，X）：每次预读 30 秒（前后多取 1 秒），按 8 倍速约 4 秒送完，期间视频停住；已预读的部分剩不足 10 秒时预读下一段（Q2）。
- 模拟浮窗的字幕缓冲（3.4，与 apps/extension/src/capture/buffering.ts 相同的数字）：开头 / 预读后当前位置往后 6 秒准备好才播放；
  播放中追到“已准备到”0.5 秒以内自动暂停，准备到 +6 秒继续；最长等 15 秒，之后 60 秒内不再暂停。“已准备到”取后台推送给插件的
  prepared_from_ms / prepared_until_ms（与插件相同）。
- 指标：每句第一次可见（已定稿有译文）时，视频是否还没播到这句开头（即开始说话时字幕已是译文，S2b-1 ≥ 90%）；开头等待（S2b-3）；
  自动暂停次数与总时长；预读停顿次数与总时长；ISS-049（长句拖后）看 nasa、fin 的“开始说话时未就绪”句。
- 账户：用户账户 test-account@example.com（用户 2026-10-12 确认 Q4：Groq 识别 + gpt-5.4-mini 翻译）；样本建在专用记录上（s2b-sample-），
  测试结束用 cleanup 删除；运行时该账户不能有进行中的任务。依赖本机开发服务为真实模式（健康检查 simulated=false）。会产生费用。
用法（在 services/backend 下）：
  .venv/bin/python ../../tests/real/s2b_ready.py run a ted nasa fin long
  .venv/bin/python ../../tests/real/s2b_ready.py run b ted nasa fin
  .venv/bin/python ../../tests/real/s2b_ready.py run a-seek ted     # 拖动场景（S2b-3）：看 30 秒后拖到 150 秒（没处理过），量拖动后等待，看到 190 秒结束
  .venv/bin/python ../../tests/real/s2b_ready.py run b-seek ted
  .venv/bin/python ../../tests/real/s2b_ready.py cleanup
结果：docs/m2/S2b/real/<a|b>/<样本>.json（环境变量 S2B_OUT 可改目录，M2.9 用 docs/m2/M2.9/evidence/real/samples；S2B_EMAIL 可改账户）
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import sys
import threading
import time
import uuid
import wave
from pathlib import Path

import httpx
from sqlalchemy import delete, func, select

from vco.app import audio, jobs
from vco.db import session_scope
from vco.models import AsrSegment, Job, LibraryItem, ModelProfile, ShareGrant, SourceTrack, SubtitleVersion, TranslatedCue, UsageRecord, User, Video, WatchProgress

ROOT = Path(__file__).resolve().parents[2]
REF = ROOT / "spikes" / "m0" / "data" / "ref"
OUT = Path(os.environ["S2B_OUT"]) if os.environ.get("S2B_OUT") else ROOT / "docs" / "m2" / "S2b" / "real"  # M2.9 复用时另放，不覆盖 S2b 证据
EMAIL = os.environ.get("S2B_EMAIL", "test-account@example.com")
TARGET, DOMAIN = "zh-Hans", "general"
PREFIX = "s2b-sample-"
SAMPLES = {"ted": ["RcGyVTAoXEU.wav"], "nasa": ["xnasa16.wav"], "fin": ["fin.wav"], "long": ["RcGyVTAoXEU.wav", "fin.wav", "xnasa16.wav", "RcGyVTAoXEU.wav"]}
TERMINAL = ("completed", "partial", "failed", "cancelled", "blocked_configuration")
SR = 16_000
A_AHEAD_MS = 40_000
WINDOW_MS, TRIGGER_MS, EXTRA_MS, SPEED = 30_000, 10_000, 1_000, 8
AHEAD_MS, CATCH_MS, MAX_WAIT_MS, SLOW_COOLDOWN_MS = 6_000, 500, 15_000, 60_000
TICK = 0.1


def load(name: str) -> bytes:
    out = bytearray()
    for f in SAMPLES[name]:
        with wave.open(str(REF / f)) as w:
            assert w.getframerate() == SR and w.getnchannels() == 1 and w.getsampwidth() == 2
            out += w.readframes(w.getnframes())
    return bytes(out)


def sample_video(db, name: str, duration_ms: int) -> Video:
    vid = PREFIX + name
    v = db.scalars(select(Video).where(Video.platform == "youtube", Video.platform_video_id == vid)).first()
    if v is None:
        from vco.ids import new_id

        v = Video(id=new_id("vid"), platform="youtube", platform_video_id=vid, media_variant="", canonical_url=f"https://example.invalid/{vid}", duration_ms=duration_ms)
        db.add(v)
        db.flush()
    return v


def pct(xs: list[float], p: float) -> float | None:
    if not xs:
        return None
    s = sorted(xs)
    return round(s[min(len(s) - 1, max(0, int(round(p * (len(s) - 1)))))], 2)


class Uploader:
    """按视频时间送声音（帧号 = 视频毫秒 × 16，与插件来源 a / b 相同）；同一来源相邻送的接上同一段号"""

    def __init__(self, user_id: str, job_id: str, pcm: bytes):
        self.user_id, self.job_id, self.pcm = user_id, job_id, pcm
        self.sent_until = 0  # 已送到的视频毫秒
        self.epoch = -1
        self.source = ""
        self.seq = 0

    def send(self, source: str, upto_ms: int, start_ms: int | None = None) -> None:
        upto_ms = min(upto_ms, len(self.pcm) // 32)
        if start_ms is not None and start_ms != self.sent_until:
            self.sent_until = start_ms
            self.epoch += 1
        if source != self.source:
            self.source = source
            self.epoch += 1
        while self.sent_until < upto_ms:
            a = self.sent_until
            b = min(upto_ms, a + 1000)
            part = self.pcm[a * 32 : b * 32]
            frame = a * 16
            body = audio.ChunkIn(epoch=self.epoch, seq=self.seq, start_frame=frame, pcm=base64.b64encode(part).decode(), sha256=hashlib.sha256(part).hexdigest(), anchors=[audio.Anchor(f=frame, m=a, r=1.0)], source=source)
            for _ in range(20):
                try:
                    with session_scope() as db:
                        audio.upload_chunk(db, self.user_id, self.job_id, body)
                    break
                except Exception as e:  # noqa: BLE001 - 每分钟上限：等一下再送
                    if "rate_limited" not in repr(e):
                        raise
                    time.sleep(2)
            self.seq += 1
            self.sent_until = b


SEEK_AT_MS, SEEK_TO_MS, SEEK_END_MS = 30_000, 150_000, 190_000


def run(label: str, name: str) -> dict:
    mode = label.split("-")[0]
    seek = label.endswith("-seek")
    pcm = load(name)
    dur_ms = len(pcm) // 32
    end_ms = min(dur_ms, SEEK_END_MS) if seek else dur_ms
    with session_scope() as db:
        user = db.scalars(select(User).where(User.email == EMAIL)).one()
        if db.scalar(select(func.count()).select_from(Job).where(Job.owner_id == user.id, Job.status.in_(("created", "probing", "awaiting_capture", "running", "waiting_input", "blocked_configuration")))):
            raise SystemExit("该账户有进行中的任务，先结束它再测")
        tr = db.scalars(select(ModelProfile).where(ModelProfile.owner_id == user.id, ModelProfile.purpose == "translation")).one()
        asr = db.scalars(select(ModelProfile).where(ModelProfile.owner_id == user.id, ModelProfile.purpose == "asr")).one()
        video = sample_video(db, f"{label}-{name}", dur_ms)
        req = jobs.JobCreate(video_id=video.id, source_language="auto", target_language=TARGET, domain=jobs.DomainInput(id=DOMAIN), translation_profile_id=tr.id, asr_profile_id=asr.id, source_path="audio", force_regenerate=True, video_meta=jobs.VideoMeta(title=f"S2b 样本 {mode} {name}"))
        res, _ = jobs.create_job(db, user.id, f"s2b-{uuid.uuid4()}", req)
        job_id, user_id, asr_model, tr_model = res["job"]["id"], user.id, asr.model, tr.model
        version_id = res["job"]["version_id"]
    t_wait = time.time()
    while True:
        with session_scope() as db:
            st = db.get(Job, job_id).status
        if st not in ("created", "probing"):
            break
        if time.time() - t_wait > 60:
            raise SystemExit(f"{name}: 处理程序没有领取任务（状态 {st}）")
        time.sleep(0.3)
    if st != "awaiting_capture":
        raise SystemExit(f"{name}: 任务状态 {st}")

    # 每句第一次可见时的“视频播放位置”（由主循环记录）
    seen: dict[str, tuple[float, int, int]] = {}
    pos = {"ms": 0.0}
    stop = threading.Event()

    def watch() -> None:
        while not stop.is_set():
            with session_scope() as db:
                for cid, s, e in db.execute(select(TranslatedCue.cue_id, TranslatedCue.start_ms, TranslatedCue.end_ms).where(TranslatedCue.version_id == version_id, TranslatedCue.finalized.is_(True), TranslatedCue.target_text != "")).all():
                    if cid not in seen:
                        seen[cid] = (pos["ms"], s, e)
            stop.wait(0.2)

    th = threading.Thread(target=watch, daemon=True)
    th.start()
    up = Uploader(user_id, job_id, pcm)
    prepared: list[list[int]] = []

    def report() -> None:
        with session_scope() as db:
            jobs.update_playback(db, user_id, job_id, int(pos["ms"]), 1.0, 0)
            prog = jobs.job_progress(db, db.get(Job, job_id)) or {}
        f, u = prog.get("prepared_from_ms"), prog.get("prepared_until_ms")
        if f is not None and u is not None and u >= f:
            prepared.append([f, u])

    def ready_until(t: float) -> float | None:
        best = None
        for f, u in prepared:
            if f - 120 <= t <= u and (best is None or u > best):
                best = u
        return best

    t0 = time.time()
    stats = {"seek_wait_s": None, "start_wait_s": None, "auto_pauses": 0, "auto_pause_s": 0.0, "prefetches": 0, "prefetch_s": 0.0, "slow_resumes": 0}
    events: list[dict] = []  # 每次停顿：类型、视频位置、时长、当时“已准备到”
    b_until = 0

    def prefetch(frm: int, to: int) -> None:
        nonlocal b_until
        s0 = time.time()
        to = min(to, dur_ms)
        seconds = (to - frm + 2 * EXTRA_MS) / 1000 / SPEED + 0.6  # 8 倍速播放 + 跳转来回
        step = 1000
        a = max(0, frm - EXTRA_MS)
        if a < up.sent_until <= to:
            a = up.sent_until
        t_end = s0 + seconds
        cur = a
        up.send("b", a, start_ms=a) if a != up.sent_until else None
        while cur < min(dur_ms, to + EXTRA_MS):
            cur = min(min(dur_ms, to + EXTRA_MS), cur + step * SPEED // 2)
            up.send("b", cur)
            time.sleep(max(0.0, (t_end - time.time()) * step * SPEED / 2 / max(1, (to + EXTRA_MS - a))))
        while time.time() < t_end:
            time.sleep(0.05)
        b_until = max(b_until, to)
        events.append({"kind": "prefetch", "at_ms": round(pos["ms"]), "range_ms": [frm, to], "s": round(time.time() - s0, 1)})
        stats["prefetches"] += 1
        stats["prefetch_s"] += time.time() - s0

    playing = False
    fresh = True
    auto = True  # 开头：等字幕准备好
    wait_since = time.time()
    cooldown_until = 0.0
    last_tick = time.time()
    last_report = 0.0
    # 开头：a 先预读补开头缺口（ISS-052），之后来源 a；b 直接预读
    prefetch(0, min(WINDOW_MS, dur_ms) if mode == "b" or dur_ms > 60_000 else dur_ms)
    seeked = False
    while pos["ms"] < end_ms:
        now = time.time()
        if seek and not seeked and pos["ms"] >= SEEK_AT_MS:
            # 拖到没处理过的地方：来源 A 由播放器从新位置下载（新段），来源 B 在新位置预读；字幕缓冲重新要求先准备 6 秒
            seeked = True
            pos["ms"] = SEEK_TO_MS
            seek_t0 = time.time()
            playing, auto, fresh, wait_since = False, True, True, time.time()
            events.append({"kind": "seek", "to_ms": SEEK_TO_MS})
            if mode == "a":
                up.send("a", SEEK_TO_MS + A_AHEAD_MS, start_ms=SEEK_TO_MS)
            else:
                b_until = SEEK_TO_MS
                up.sent_until = -1
                prefetch(SEEK_TO_MS, SEEK_TO_MS + WINDOW_MS)
            last_tick = time.time()
            continue
        if playing:
            pos["ms"] = min(dur_ms, pos["ms"] + (now - last_tick) * 1000)
        last_tick = now
        if mode == "a":
            up.send("a", int(pos["ms"]) + A_AHEAD_MS)
        elif b_until - pos["ms"] < TRIGGER_MS and b_until < dur_ms:
            was = playing
            playing = False
            prefetch(b_until, b_until + WINDOW_MS)
            last_tick = time.time()
            if was or auto:
                auto, fresh, wait_since = True, True, time.time()
        if now - last_report > 0.5:
            report()
            last_report = now
        ru = ready_until(pos["ms"])
        left = dur_ms - pos["ms"]
        if auto:
            if (ru is not None and ru >= pos["ms"] + min(AHEAD_MS, left - 300)) or left <= 300:
                auto, fresh, playing = False, False, True
                if seeked and stats["seek_wait_s"] is None:
                    stats["seek_wait_s"] = round(time.time() - seek_t0, 1)
                events.append({"kind": "resume", "at_ms": round(pos["ms"]), "waited_s": round(time.time() - wait_since, 1), "ready_until": ru})
                if stats["start_wait_s"] is None:
                    stats["start_wait_s"] = round(time.time() - t0, 1)
                else:
                    stats["auto_pause_s"] += time.time() - wait_since
            elif time.time() - wait_since > MAX_WAIT_MS / 1000:
                events.append({"kind": "slow_resume", "at_ms": round(pos["ms"]), "waited_s": round(time.time() - wait_since, 1), "ready_until": ru, "recent_prepared": prepared[-3:]})
                auto, fresh, playing = False, False, True
                cooldown_until = time.time() + SLOW_COOLDOWN_MS / 1000
                stats["slow_resumes"] += 1
                if stats["start_wait_s"] is None:
                    stats["start_wait_s"] = round(time.time() - t0, 1)
                else:
                    stats["auto_pause_s"] += time.time() - wait_since
        elif playing and time.time() >= cooldown_until:
            need = AHEAD_MS if fresh else CATCH_MS
            if left > AHEAD_MS and (ru is None or ru < pos["ms"] + need):
                auto, playing, wait_since = True, False, time.time()
                events.append({"kind": "auto_pause", "at_ms": round(pos["ms"]), "ready_until": ru})
                stats["auto_pauses"] += 1
            else:
                fresh = False
        time.sleep(TICK)
    up.send(mode, end_ms)
    with session_scope() as db:
        audio.capture_end(db, user_id, job_id, audio.CaptureEndIn(reason="ended"))
    t_end = time.time()
    while True:
        with session_scope() as db:
            st = db.get(Job, job_id).status
        if st in TERMINAL or time.time() - t_end > 600:
            break
        time.sleep(1)
    time.sleep(0.6)
    stop.set()
    th.join()

    per = sorted([{"start_ms": s, "end_ms": e, "seen_at_video_ms": round(p), "ready_at_start": p <= s} for p, s, e in seen.values()], key=lambda x: x["start_ms"])
    played = [x for x in per if x["start_ms"] < end_ms and not (seek and SEEK_AT_MS + 2000 <= x["start_ms"] < SEEK_TO_MS)]
    ok = sum(1 for x in played if x["ready_at_start"])
    with session_scope() as db:
        job = db.get(Job, job_id)
        segs = dict(db.execute(select(AsrSegment.status, func.count()).where(AsrSegment.job_id == job_id).group_by(AsrSegment.status)).all())
        use = {op: db.execute(select(func.count(), func.coalesce(func.sum(UsageRecord.audio_ms), 0), func.coalesce(func.sum(UsageRecord.tokens_in), 0), func.coalesce(func.sum(UsageRecord.tokens_out), 0), func.count().filter(UsageRecord.outcome != "ok")).where(UsageRecord.job_id == job_id, UsageRecord.operation == op)).one() for op in ("asr", "translate")}
        total = db.scalar(select(func.count()).select_from(TranslatedCue).where(TranslatedCue.version_id == version_id))
        status = job.status
    stats["auto_pause_s"] = round(stats["auto_pause_s"], 1)
    stats["prefetch_s"] = round(stats["prefetch_s"], 1)
    return {
        "mode": label,
        "sample": name,
        "files": SAMPLES[name],
        "environment": f"真实（本机开发服务；识别 {asr_model}，翻译 {tr_model}；样本声音按来源 {mode} 的节奏上传，浮窗字幕缓冲按插件规则模拟，不经浏览器）",
        "run_at": time.strftime("%Y-%m-%dT%H:%M:%S%z", time.localtime(t0)),
        "job_id": job_id,
        "status": status,
        "audio_s": round(dur_ms / 1000, 1),
        "wall_s": round(time.time() - t0, 1),
        "cues_total": total,
        "cues_seen": len(seen),
        "ready_at_start": ok,
        "ready_ratio": round(ok / len(played), 3) if played else None,
        **stats,
        "segments": segs,
        "asr_calls": use["asr"][0],
        "asr_audio_s": round(float(use["asr"][1]) / 1000, 1),
        "translate_calls": use["translate"][0],
        "tokens_in": int(use["translate"][2]),
        "tokens_out": int(use["translate"][3]),
        "failed_calls": use["asr"][4] + use["translate"][4],
        "not_ready": [x for x in played if not x["ready_at_start"]],
        "events": events,
    }


def cleanup() -> None:
    """删除 s2b-sample- 专用视频上的全部测试记录。用量记录保留（费用证据），只解除与任务的关联。"""
    with session_scope() as db:
        vids = db.scalars(select(Video.id).where(Video.platform_video_id.like(PREFIX + "%"))).all()
        if not vids:
            print("没有需要删除的样本记录")
            return
        jids = db.scalars(select(Job.id).where(Job.video_id.in_(vids))).all()
        if db.scalar(select(func.count()).select_from(Job).where(Job.id.in_(jids), Job.status.not_in(TERMINAL))):
            raise SystemExit("还有进行中的样本任务，等它结束再删")
        vers = db.scalars(select(SubtitleVersion.id).where(SubtitleVersion.video_id.in_(vids))).all()
        db.execute(UsageRecord.__table__.update().where(UsageRecord.job_id.in_(jids)).values(job_id=None))
        db.execute(delete(LibraryItem).where(LibraryItem.video_id.in_(vids)))
        db.execute(delete(WatchProgress).where(WatchProgress.video_id.in_(vids)))
        db.execute(delete(ShareGrant).where(ShareGrant.version_id.in_(vers)))
        db.execute(delete(Job).where(Job.id.in_(jids)))
        db.execute(delete(TranslatedCue).where(TranslatedCue.version_id.in_(vers)))
        db.execute(delete(SubtitleVersion).where(SubtitleVersion.id.in_(vers)))
        db.execute(delete(SourceTrack).where(SourceTrack.video_id.in_(vids)))
        db.execute(delete(Video).where(Video.id.in_(vids)))
        print(f"已删除：视频 {len(vids)}、任务 {len(jids)}、字幕版本 {len(vers)}")


def main() -> None:
    args = sys.argv[1:]
    if args[:1] == ["cleanup"]:
        cleanup()
        return
    if len(args) < 3 or args[0] != "run" or args[1] not in ("a", "b", "a-seek", "b-seek"):
        raise SystemExit(__doc__)
    label, names = args[1], args[2:]
    r = httpx.get("http://127.0.0.1:8700/api/v1/health").json()
    if r.get("simulated") is not False:
        raise SystemExit(f"开发服务不是真实模式：{r}")
    out = OUT / label
    out.mkdir(parents=True, exist_ok=True)
    for name in names:
        if (out / f"{name}.json").exists():
            print(f"跳过 {name}：已有结果（避免重复收费）")
            continue
        print(f"== {label} {name}", flush=True)
        res = run(label, name)
        (out / f"{name}.json").write_text(json.dumps(res, ensure_ascii=False, indent=2) + "\n")
        print(json.dumps({k: v for k, v in res.items() if k not in ("not_ready", "events")}, ensure_ascii=False), flush=True)
        print("events:", json.dumps(res["events"], ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
