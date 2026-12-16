"""S2a 真实样本对比：读 docs/m2/S2a/real/baseline/ 与 after/（tests/real/s2a_latency.py 的结果），按 PLAN-004-v3-S2a 第一、八节的标准
生成 docs/m2/S2a/evidence/real/s2a-latency.json（报告“自动生成”区块读取，scripts/report-evidence.mjs）。只读结果文件，不调用任何服务。

标准（每个样本）：
- S2a-1 迟到减少：改造后“一句开始说到译文可见”的 P90 小于改造前；
- S2a-1 不累积：改造后后半段 P90 不超过前半段 P90 + 3 秒；
- 字幕齐全：改造后任务完成（completed / partial 均可，但不能 failed），译文句数不少于改造前的 90%（切段方式不同，句数会有差别）；
- S2a-7 限额：改造后失败调用 0（含限流）。
用法：python3 tests/real/s2a_compare.py
"""

from __future__ import annotations

import json
import os
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
AFTER = os.environ.get("S2A_AFTER", "after2")  # 最终代码的一轮（after 为独立审查修正前的第一轮，保留作历史）
REAL = ROOT / "docs" / "m2" / "S2a" / "real"
OUT = ROOT / "docs" / "m2" / "S2a" / "evidence" / "real" / "s2a-latency.json"
SAMPLES = ["ted", "nasa", "fin", "long"]
ACCUM_SLACK_S = 3.0


def main() -> None:
    rows, results = [], []
    for name in SAMPLES:
        b, a = REAL / "baseline" / f"{name}.json", REAL / AFTER / f"{name}.json"
        if not b.exists() or not a.exists():
            results.append({"name": f"迟到对比 {name}", "result": "失败", "note": "缺少改造前或改造后的结果文件"})
            continue
        B, A = json.loads(b.read_text()), json.loads(a.read_text())
        checks = {
            "P90 下降": A["late_start_s"]["p90"] < B["late_start_s"]["p90"],
            "后半段不更晚": A["second_half_p90_s"] <= A["first_half_p90_s"] + ACCUM_SLACK_S,
            "字幕齐全": A["status"] in ("completed", "partial") and A["cues_seen"] >= 0.9 * B["cues_seen"],
            "无失败调用": A["failed_calls"] == 0,
        }
        bad = [k for k, ok in checks.items() if not ok]
        rows.append({"sample": name, "audio_s": A["audio_s"], "before": {k: B[k] for k in ("late_start_s", "late_end_s", "first_half_p90_s", "second_half_p90_s", "cues_seen", "asr_calls", "translate_calls", "failed_calls", "status")}, "after": {k: A[k] for k in ("late_start_s", "late_end_s", "first_half_p90_s", "second_half_p90_s", "cues_seen", "asr_calls", "translate_calls", "failed_calls", "status", "segments")}, "checks": checks})
        results.append({"name": f"迟到对比 {name}（{A['audio_s']} 秒）", "result": "失败" if bad else "通过", "note": f"P90 {B['late_start_s']['p90']} → {A['late_start_s']['p90']} 秒；中位 {B['late_start_s']['median']} → {A['late_start_s']['median']} 秒；后/前半 P90 {A['second_half_p90_s']} / {A['first_half_p90_s']} 秒；句数 {B['cues_seen']} → {A['cues_seen']}" + (f"；未达标：{'、'.join(bad)}" if bad else "")})
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps({"environment": "真实（本机开发服务，用户账户 Groq whisper-large-v3-turbo + gpt-5.4-mini；样本按 1 倍速实时上传模拟边看边录）", "results": results, "rows": rows}, ensure_ascii=False, indent=2) + "\n")
    for r in results:
        print(r["result"], r["name"], r["note"])


if __name__ == "__main__":
    main()
