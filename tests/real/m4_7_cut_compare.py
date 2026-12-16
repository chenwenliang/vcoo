"""M4.7 第 1 项（PLAN-006-v2-M4.7-v2）：切段停顿门槛不同时，“半句被识别服务加了句号”的比例与字幕晚多少。只测量，不改产品代码，不访问网站。

- 样本：本机 M0 存下的视频声音 spikes/m0/data/ref/（16 kHz 单声道，不进仓库）：ted（TED 英语 220 秒，作者字幕 RcGyVTAoXEU.en.json3）、
  nasa（X NASA 英语 89 秒，作者字幕 xnasa.EN.vtt）、fin（金融英语 87 秒）、zh（中文 75 秒）、ja（日语 75 秒）。
- 切段：用产品同一套规则（worker/vad.py：语音检测概率 → choose_cut；一段至少 MIN_SEG_S 秒（Groq 6 秒）、最长 10 秒；段首静音去掉保留 0.1 秒；
  全静音不送识别）。模拟边看边录：声音每 1 秒到一包，每到一包就按规则看能不能切；放完后把剩下的切下。只把停顿门槛 vad.MIN_GAP_S
  换成 --gaps 给的值（0.2 为现在的值），在本进程内替换，不改产品代码。
- 识别：用户账户的识别配置（PLAN Q1：Groq whisper-large-v3-turbo），密钥只在本进程内解密使用；与产品一样把前面已识别的最多 3 行作提示；
  识别结果按产品同样的行内拆句（engine.split_lines）。不建任务、不写数据库。--fake：用模拟模型服务试跑（不花钱，结果不能当证据）。
- 算什么（每个样本 × 每个门槛）：
  - 切点：相邻两段（都不是静音）之间的切开处。前一段识别结果最后一行以句末标点结束，记“加了句号”；
    其中“半句”的判断——有作者字幕的（ted、nasa）：切点前后 0.7 秒内没有作者字幕的句末；英文另看下一段是否小写开头；中日文列出切点两边的文字，由人逐个判断。
  - 字幕晚多少：每行识别结果从它开始说（声音时间）到它所在的段被切下（第几秒的那一包到达后）的等待，取中位数与 p90；另记平均段长。
  - 识别准确度：ted、nasa 与作者字幕比错词率（只比英文字母与数字，同 tests/real/s2a_quality.py）。
- 结果：docs/m4/M4.7/real/cut-<样本>-<门槛>.json 与 docs/m4/M4.7/real/cut-summary.json。
用法（在 services/backend 下）：.venv/bin/python ../../tests/real/m4_7_cut_compare.py [--fake] [--gaps 0.2,0.4,0.6] [样本…]
"""

from __future__ import annotations

import argparse
import json
import re
import statistics
import time
import unicodedata
import wave
from pathlib import Path

from sqlalchemy import select

from vco import security
from vco.adapters import asr
from vco.config import get_settings
from vco.db import session_scope
from vco.models import ModelProfile, ProviderCredential, User
from vco.worker import audio as A
from vco.worker import engine as E
from vco.worker import vad

ROOT = Path(__file__).resolve().parents[2]
REF = ROOT / "spikes" / "m0" / "data" / "ref"
OUT = ROOT / "docs" / "m4" / "M4.7" / "real"
EMAIL = "test-account@example.com"  # PLAN-006-v2-M4.7-v2 Q1：用户账户的 Groq
SAMPLES = {
    "ted": ("RcGyVTAoXEU.wav", "RcGyVTAoXEU.en.json3", "en"),
    "nasa": ("xnasa16.wav", "xnasa.EN.vtt", "en"),
    "fin": ("fin.wav", None, "en"),
    "zh": ("AW8aWI3W8o8.wav", None, "zh"),
    "ja": ("naqvV_6F0ZM.wav", None, "ja"),
}
SR = vad.SAMPLE_RATE
TRUE_END_WINDOW_MS = 700  # 切点前后这么近内有作者字幕的句末：算真的句末
GROQ_RPM_GAP_S = 3.2  # Groq 识别每分钟 20 次：两次调用至少间隔这么久
TERMINAL = re.compile(r"[.!?。！？…][\"'”’」』)\]）】]*$")


def ref_cues(name: str) -> list[tuple[int, int, str]]:
    f = SAMPLES[name][1]
    if f is None:
        return []
    p = REF / f
    if p.suffix == ".json3":
        d = json.loads(p.read_text())
        return [(e["tStartMs"], e["tStartMs"] + e.get("dDurationMs", 0), "".join(s.get("utf8", "") for s in e["segs"]).replace("\n", " ")) for e in d["events"] if e.get("segs")]
    out = []
    for block in p.read_text().split("\n\n"):
        m = re.search(r"(\d+):(\d+):(\d+)\.(\d+) --> (\d+):(\d+):(\d+)\.(\d+)\n(.+)", block, re.S)
        if m:
            g = list(map(int, m.groups()[:8]))
            out.append(((g[0] * 3600 + g[1] * 60 + g[2]) * 1000 + g[3], (g[4] * 3600 + g[5] * 60 + g[6]) * 1000 + g[7], m.group(9).replace("\n", " ")))
    return out


def sentence_ends(ref: list[tuple[int, int, str]]) -> list[int]:
    """作者字幕里句子结束的时刻（行尾是句末标点的那一行的结束时间）"""
    return [e for _s, e, t in ref if TERMINAL.search(t.strip())]


def norm_words(s: str) -> list[str]:
    s = re.sub(r"\([^)]*\)|\[[^\]]*\]", " ", s)
    s = unicodedata.normalize("NFKC", s).lower().replace("’", "'")
    return re.findall(r"[a-z0-9']+", s)


def edit(a: list[str], b: list[str]) -> int:
    prev = list(range(len(b) + 1))
    for i, x in enumerate(a, 1):
        cur = [i] + [0] * len(b)
        for j, y in enumerate(b, 1):
            cur[j] = min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (x != y))
        prev = cur
    return prev[-1]


def pct(xs: list[float], q: float) -> float | None:
    """中位数用通常的算法（偶数个取中间两个的平均，M4.7 独立审查中 1）；p90 取第 90% 位置的值"""
    if not xs:
        return None
    if q == 0.5:
        return round(statistics.median(xs), 2)
    xs = sorted(xs)
    return round(xs[min(len(xs) - 1, int(q * len(xs)))], 2)


def cut_plan(probs: list[float], total_frames: int, min_s: float) -> list[tuple[int, int, float]]:
    """模拟边看边录：返回 [(起点帧, 终点帧, 切下时刻（声音秒数）)]。每秒到一包；放完后剩下的切下（产品里 2.5 秒没有新声音就切下，这里按放完计）"""
    out: list[tuple[int, int, float]] = []
    frontier = 0
    total_s = total_frames // SR
    for t in range(1, total_s + 2):
        avail = min(total_frames, t * SR)
        last = t > total_s
        while frontier < avail:
            a = frontier // vad.FRAME
            n = (avail - frontier) // vad.FRAME
            cut = vad.choose_cut(probs[a : a + n], min_s, last)
            if cut is None or cut == 0:
                break
            end = avail if (last and cut >= n) else frontier + cut * vad.FRAME
            out.append((frontier, end, min(t, total_frames / SR)))
            frontier = end
    return out


def run_sample(name: str, gap: float, http, cfg: dict, fake: bool) -> dict:
    with wave.open(str(REF / SAMPLES[name][0])) as w:
        assert w.getframerate() == SR and w.getnchannels() == 1
        pcm = w.readframes(w.getnframes())
    total = len(pcm) // 2
    vad.reset_for_tests()
    probs = vad.probs_for(f"m47-{name}", 0, 0, pcm)
    assert probs is not None, "语音检测模型不可用"
    old = vad.MIN_GAP_S
    vad.MIN_GAP_S = gap
    try:
        plan = cut_plan(probs, total, cfg["min_s"])
    finally:
        vad.MIN_GAP_S = old
    segs: list[dict] = []
    prev_texts: list[str] = []
    audio_s = 0.0
    for start, end, decided_s in plan:
        sp = probs[start // vad.FRAME : end // vad.FRAME]
        rec = {"start_s": round(start / SR, 2), "end_s": round(end / SR, 2), "decided_s": round(decided_s, 2), "silent": vad.is_silent(sp)}
        if not rec["silent"]:
            lead = max(0, vad.first_speech(sp) * vad.FRAME - A.LEAD_KEEP_FRAMES)
            body = pcm[(start + lead) * 2 : end * 2]
            attempts: list = []
            t0 = time.time()
            try:
                out, lang = asr.transcribe(http, cfg["protocol"], cfg["endpoint"], cfg["model"], cfg["key"], body, None, " ".join(prev_texts[-3:]), attempts)
                lines = E.split_lines(out)
                rec["lines"] = [{"start_s": round((start + lead) / SR + x.start_s, 2), "end_s": round((start + lead) / SR + x.end_s, 2), "text": x.text.strip()} for x in lines if x.text.strip()]
                rec["language"] = lang
            except Exception as e:  # noqa: BLE001 - 记下错误、继续下一段（测量脚本）
                rec["error"] = f"{type(e).__name__}: {e}"[:200]
                rec["lines"] = []
            rec["call_s"] = round(time.time() - t0, 2)
            audio_s += len(body) / 2 / SR
            prev_texts += [x["text"] for x in rec["lines"]]
            if not fake:
                time.sleep(max(0.0, GROQ_RPM_GAP_S - rec["call_s"]))
        segs.append(rec)
    return analyse(name, gap, segs, audio_s, total / SR)


def analyse(name: str, gap: float, segs: list[dict], audio_s: float, length_s: float) -> dict:
    ref = ref_cues(name)
    ends = sentence_ends(ref)
    lang = SAMPLES[name][2]
    spoken = [s for s in segs if not s["silent"] and s.get("lines")]
    cuts = []
    for a, b in zip(spoken, spoken[1:]):
        last, nxt = a["lines"][-1]["text"], b["lines"][0]["text"]
        marked = bool(TERMINAL.search(last))
        cut_ms = round(a["end_s"] * 1000)
        c = {"at_s": a["end_s"], "before": last[-60:], "after": nxt[:60], "marked": marked}
        if ends:
            c["ref_true_end"] = any(abs(e - cut_ms) <= TRUE_END_WINDOW_MS for e in ends)
        if lang == "en":
            c["next_lowercase"] = bool(re.match(r"[a-z]", nxt)) and not nxt.startswith(("i ", "i'"))
        cuts.append(c)
    half = {}
    if ends:
        half["by_reference"] = sum(1 for c in cuts if c["marked"] and not c["ref_true_end"])
    if lang == "en":
        half["by_lowercase"] = sum(1 for c in cuts if c["marked"] and c["next_lowercase"])
    waits = [s["decided_s"] - ln["start_s"] for s in spoken for ln in s["lines"]]
    seg_len = [s["end_s"] - s["start_s"] for s in segs if not s["silent"]]
    out = {
        "sample": name,
        "gap_s": gap,
        "length_s": round(length_s, 1),
        "segments": len(segs),
        "spoken_segments": len([s for s in segs if not s["silent"]]),
        "errors": [s["error"] for s in segs if s.get("error")],
        "mean_segment_s": round(statistics.mean(seg_len), 2) if seg_len else None,
        "cuts": len(cuts),
        "cuts_marked": sum(1 for c in cuts if c["marked"]),
        "half_marked": half,
        "wait_to_cut_s": {"p50": pct(waits, 0.5), "p90": pct(waits, 0.9), "lines": len(waits)},
        "asr_audio_s": round(audio_s, 1),
        "detail_cuts": cuts,
        "segments_detail": segs,
    }
    if ref:
        hyp = [w for s in spoken for ln in s["lines"] for w in norm_words(ln["text"])]
        end_s = max(s["end_s"] for s in segs) * 1000
        refw = [w for st, _e, t in ref if st < end_s for w in norm_words(t)]
        out["wer"] = round(edit(hyp, refw) / max(1, len(refw)), 3)
    return out


def reanalyse(gaps: list[float], names: list[str]) -> None:
    summary = []
    old = json.loads((OUT / "cut-summary.json").read_text())
    for n in names:
        for g in gaps:
            p = OUT / f"cut-{n}-{g}.json"
            d = json.loads(p.read_text())
            r = analyse(n, g, d["segments_detail"], d["asr_audio_s"], d["length_s"])
            r["environment"] = d["environment"]
            p.write_text(json.dumps(r, ensure_ascii=False, indent=1))
            summary.append({k: v for k, v in r.items() if k not in ("detail_cuts", "segments_detail")})
    (OUT / "cut-summary.json").write_text(json.dumps({**old, "results": summary, "reanalysed": "按修正后的中位数算法重算（不调用识别服务）"}, ensure_ascii=False, indent=1))
    for x in summary:
        print(x["sample"], x["gap_s"], x["wait_to_cut_s"], x["mean_segment_s"])


def config(fake: bool) -> dict:
    if fake:
        return {"protocol": "openai_compatible", "endpoint": "https://fake.local/v1", "model": "whisper-fake", "key": "fake", "min_s": A.MIN_SEG_S}
    s = get_settings()
    with session_scope() as db:
        u = db.scalars(select(User).where(User.email == EMAIL)).one()
        p = db.scalars(select(ModelProfile).where(ModelProfile.owner_id == u.id, ModelProfile.purpose == "asr")).one()
        c = db.get(ProviderCredential, p.credential_id)
        key = security.decrypt_secret(s, u.id, c.id, c.endpoint, c.encrypted_secret, c.nonce, c.key_version)
        return {"protocol": p.protocol, "endpoint": p.endpoint, "model": p.model, "key": key, "min_s": A._min_seg_s(p.endpoint)}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--fake", action="store_true")
    ap.add_argument("--gaps", default="0.2,0.4,0.6")
    ap.add_argument("--reanalyse", action="store_true", help="只按已存的 cut-*.json 重算指标（不调用识别服务）")
    ap.add_argument("samples", nargs="*")
    a = ap.parse_args()
    if a.reanalyse:
        reanalyse([float(x) for x in a.gaps.split(",")], a.samples or list(SAMPLES))
        return
    names = a.samples or list(SAMPLES)
    gaps = [float(x) for x in a.gaps.split(",")]
    cfg = config(a.fake)
    out_dir = OUT if not a.fake else ROOT / "docs" / "m4" / "M4.7" / "dry"
    out_dir.mkdir(parents=True, exist_ok=True)
    if a.fake:
        from vco.adapters.fake_provider import fake_http

        client = fake_http()
    else:
        client = asr.http_client()
    summary = []
    with client as http:
        for n in names:
            for g in gaps:
                r = run_sample(n, g, http, cfg, a.fake)
                r["environment"] = "模拟（模拟模型服务，不能当证据）" if a.fake else f"真实（{cfg['model']}，用户账户；本机样本，不访问网站）"
                (out_dir / f"cut-{n}-{g}.json").write_text(json.dumps(r, ensure_ascii=False, indent=1))
                brief = {k: v for k, v in r.items() if k not in ("detail_cuts", "segments_detail")}
                summary.append(brief)
                print(json.dumps(brief, ensure_ascii=False))
    (out_dir / "cut-summary.json").write_text(json.dumps({"model": cfg["model"], "min_segment_s": cfg["min_s"], "results": summary}, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
