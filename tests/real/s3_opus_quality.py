"""ISS-181 S3（一级 Plan Q10、PLAN-025-v4-S3 S3-Q6 第 2 条）：浏览器编出的 Opus 24 kbps 与 WAV 的识别质量对照（真实识别服务，会产生很小的费用）。

- 切段与 Opus 片段：小验证用插件切段器切好、浏览器（WebCodecs）编好的（spikes/iss181-s3/out/browser.json 与 out/ogg/，不进仓库）；
  WAV 片段从同一段声音（送识别起点到段尾）切出，送识别的内容只差压缩与否。
- 识别服务：测试账户 f07-real 的识别配置（Groq whisper-large-v3-turbo）与它翻译配置的 OpenAI 密钥调 whisper-1（同小验证 V4）；Groq 按每分钟 20 次放慢。
- 字错率：TED（RcGyVTAoXEU，人工字幕 RcGyVTAoXEU.en.json3）、NASA（xnasa16，xnasa.EN.vtt）两段有人工字幕，按单词编辑距离算 WAV、Opus 各自对人工字幕的字错率，
  看两者之差（标准：≤ 1 个百分点）；另三段没有人工字幕，只算 Opus 对 WAV 的单词差异率（参考）。
- 时间戳：同一段两次识别的逐句开始时间，句数相同时逐句比较（标准：偏差中位数 ≤ 0.2 秒，另报 95%）。
- 结果写到 docs/m8/ISS-181/S3/real/（不进仓库），标“真实”。
用法（在 services/backend 下）：.venv/bin/python ../../tests/real/s3_opus_quality.py <结果文件>
  环境变量：OGG_DIR=ogg32（用 32 kbps 编的片段，Q10 不达标时再测）、ONLY=whisper-1（只测这个模型）、
  NOISE=1（不发 Opus，把同一个 WAV 再发一次：量识别服务自己两次结果的差别，作参考）
"""

from __future__ import annotations

import io
import json
import re
import statistics
import sys
import time
import wave
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "spikes" / "iss181-s3" / "py"))
from asr_check import targets  # noqa: E402

import httpx  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
SPIKE = ROOT / "spikes" / "iss181-s3" / "out"
REF = ROOT / "spikes" / "m0" / "data" / "ref"
REFS = {"RcGyVTAoXEU": "RcGyVTAoXEU.en.json3", "xnasa16": "xnasa.EN.vtt"}
GROQ_GAP_S = 3.2
import os  # noqa: E402

OGG_DIR = os.environ.get("OGG_DIR", "ogg")
ONLY = os.environ.get("ONLY")
NOISE = os.environ.get("NOISE") == "1"


def ref_text(name: str, dur_s: float) -> str:
    p = REF / REFS[name]
    if p.suffix == ".json3":
        d = json.loads(p.read_text())
        return " ".join("".join(s.get("utf8", "") for s in e["segs"]) for e in d["events"] if e.get("segs") and e["tStartMs"] < dur_s * 1000)
    out = []
    for block in p.read_text().split("\n\n"):
        m = re.search(r"(\d+):(\d+):(\d+)\.(\d+) --> .*?\n(.+)", block, re.S)
        if m and (int(m.group(1)) * 3600 + int(m.group(2)) * 60 + int(m.group(3))) < dur_s:
            out.append(m.group(5))
    return " ".join(out)


def words(s: str) -> list[str]:
    """英文按单词、中日文按单个字（样本里有中文：AW8aWI3W8o8、fin、naqvV_6F0ZM）"""
    return re.findall(r"[a-z0-9']+|[\u3040-\u30ff\u4e00-\u9fff]", s.lower().replace("’", "'"))


def wer(ref: list[str], hyp: list[str]) -> float:
    prev = list(range(len(hyp) + 1))
    for i, r in enumerate(ref, 1):
        cur = [i] + [0] * len(hyp)
        for j, h in enumerate(hyp, 1):
            cur[j] = min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (r != h))
        prev = cur
    return prev[-1] / max(1, len(ref))


def wav_bytes(pcm: bytes) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(16000)
        w.writeframes(pcm)
    return buf.getvalue()


def call(t: dict, data: bytes, name: str, mime: str) -> dict:
    for attempt in range(4):
        try:
            r = httpx.post(f"{t['endpoint']}/audio/transcriptions", headers={"Authorization": f"Bearer {t['key']}"}, data={"model": t["model"], "response_format": "verbose_json", "timestamp_granularities[]": "segment"}, files={"file": (name, data, mime)}, timeout=60)
        except httpx.TransportError as e:  # 网络超时等：服务没回答，等一下再发
            print("network", t["model"], type(e).__name__, flush=True)
            time.sleep(5)
            continue
        if r.status_code == 429:
            print("429", t["model"], r.headers.get("retry-after"), r.text[:200], flush=True)
            time.sleep(min(60, float(r.headers.get("retry-after") or 10 * (attempt + 1))))
            continue
        r.raise_for_status()
        d = r.json()
        return {"text": d.get("text") or "", "starts": [s.get("start") for s in d.get("segments") or []], "duration": d.get("duration")}
    raise RuntimeError("rate limited")


def main(out: Path) -> None:
    samples = json.loads((SPIKE / "browser.json").read_text())
    oggs = {}
    for f in (SPIKE / OGG_DIR).rglob("*.ogg"):
        _i, a, e = f.stem.split("-")
        oggs[(f.parent.name, int(a), int(e))] = f
    res = {"environment": "真实（识别服务）", "ogg_dir": OGG_DIR, "noise_wav_twice": NOISE, "providers": []}
    for t in targets():
        if ONLY and t["model"] != ONLY:
            continue
        groq = "groq.com" in t["endpoint"]
        prov = {"endpoint": t["endpoint"], "model": t["model"], "samples": [], "calls": 0, "audio_s": 0.0}
        for smp in samples:
            name = smp["sample"]
            pcm = wave.open(str(REF / f"{name}.wav")).readframes(10**9)
            wav_t, ogg_t, diffs = [], [], []
            for s in smp["segs"]:
                if s["silent"]:
                    continue
                a, e = s["audioStart"], s["end"]
                f = oggs[(name, a, e)]
                print("call", t["model"], name, a, e, flush=True)
                w = call(t, wav_bytes(pcm[a * 2 : e * 2]), "audio.wav", "audio/wav")
                if groq:
                    time.sleep(GROQ_GAP_S)
                o = call(t, wav_bytes(pcm[a * 2 : e * 2]), "audio.wav", "audio/wav") if NOISE else call(t, f.read_bytes(), "audio.ogg", "audio/ogg")
                if groq:
                    time.sleep(GROQ_GAP_S)
                prov["calls"] += 2
                prov["audio_s"] += 2 * (e - a) / 16000
                wav_t.append(w["text"])
                ogg_t.append(o["text"])
                if len(w["starts"]) == len(o["starts"]):
                    diffs += [abs(x - y) for x, y in zip(w["starts"], o["starts"]) if x is not None and y is not None]
            ww, ow = words(" ".join(wav_t)), words(" ".join(ogg_t))
            row = {"sample": name, "opus_vs_wav_word_diff": round(wer(ww, ow), 4), "ts_diffs_n": len(diffs), "ts_diff_median_s": round(statistics.median(diffs), 3) if diffs else None, "ts_diff_p95_s": round(sorted(diffs)[int(0.95 * (len(diffs) - 1))], 3) if diffs else None}
            if name in REFS:
                ref = words(ref_text(name, len(pcm) / 32000))
                row |= {"wer_wav": round(wer(ref, ww), 4), "wer_opus": round(wer(ref, ow), 4)}
                row["wer_diff_pct_points"] = round((row["wer_opus"] - row["wer_wav"]) * 100, 2)
            prov["samples"].append(row)
            print(t["model"], row, flush=True)
        refd = [r for r in prov["samples"] if "wer_diff_pct_points" in r]
        all_ts = [r["ts_diff_median_s"] for r in prov["samples"] if r["ts_diff_median_s"] is not None]
        prov["max_wer_diff_pct_points"] = max(r["wer_diff_pct_points"] for r in refd)
        prov["pass_wer"] = all(r["wer_diff_pct_points"] <= 1.0 for r in refd)
        prov["pass_ts"] = all(x <= 0.2 for x in all_ts)
        res["providers"].append(prov)
    res["pass"] = all(p["pass_wer"] and p["pass_ts"] for p in res["providers"])
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(res, ensure_ascii=False, indent=1))
    print(json.dumps({"pass": res["pass"], "providers": [{k: p[k] for k in ("model", "max_wer_diff_pct_points", "pass_wer", "pass_ts", "calls", "audio_s")} for p in res["providers"]]}, ensure_ascii=False))


if __name__ == "__main__":
    main(Path(sys.argv[1]))
