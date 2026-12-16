"""F09.3 冒烟结果复核（只读原始记录，不改原始记录）：把第 2 轮 YouTube 与第 3 轮 X 合成最终结果，并按改正后的标准重新判定 X 的“补上没字幕的部分”。

- 第 1 轮（脚本问题与视频太短，两个网站都没测成）原始记录：evidence/real-raw/smoke-run1-script-error.json。
- 第 2 轮原始记录：evidence/real-raw/smoke-run2.json（YouTube RcGyVTAoXEU 人工字幕路径通过；X NASA 已有完整字幕，没测成）。
- 第 3 轮原始记录：evidence/real-raw/smoke-run3-raw.json（X NHK 2107785134078668817 录音路径）。
  原脚本的 gapFilled 把原来已有的字幕也数进去了，判为“通过”不成立：接着做的任务开始时视频已播到结尾（第一次停止后视频继续播放），
  播完即结束采集（F07.3 现有规则），这次没有送识别，没有字幕的那段（约 0–23 秒）没有补上。按数据库重新判定：
  新出的、原来没有字幕的译文为 0 → 这一项记“需人工验证”（同一视频今天不再打开；补中间由真实样本测试与浏览器测试覆盖）。
输出 evidence/real/smoke-final.json（四种结果之一）。
用法（仓库根目录）：python3 tests/real/f09_3_smoke_review.py
"""

import json
import subprocess
from pathlib import Path

E = Path(__file__).resolve().parents[2] / "docs" / "m2" / "F09.3" / "evidence"
RAW = E / "real-raw"
DB = "postgresql://vco:vco-dev-only@127.0.0.1:5432/vco"


def sql(q: str) -> str:
    return subprocess.run(["psql", DB, "-At", "-F", "\t", "-c", q], capture_output=True, text=True, check=True).stdout.strip()


run2 = json.loads((RAW / "smoke-run2.json").read_text())
run3 = json.loads((RAW / "smoke-run3-raw.json").read_text())
yt = next(r for r in run2["runs"] if r["site"] == "youtube")
x = next(r for r in run3["runs"] if r["site"] == "x")

results = []
# YouTube 是人工字幕路径：gapFilled（旧算法把已有字幕也数进去，0.0 秒即已有字幕）与 noReRecognition（人工字幕不送识别）不适用，
# 有效的是 humanContinueCompleted、humanOldNotRetranslated（独立审查一般 3）
ytc = dict(yt["checks"])
ytc["gapFilled"] = {"ok": True, "note": "不适用：人工字幕路径翻译整条字幕；原脚本这项把已有字幕也数进去了，不作为证据"}
ytc["noReRecognition"] = {"ok": True, "note": "不适用：人工字幕路径不送识别"}
yt_ok = all(c["ok"] for c in ytc.values())
results.append({"name": f"YouTube · 人工字幕路径 · 部分字幕接着做 · {yt['url']}（目标语言 {yt.get('target_language')}）", "result": ("通过" if yt_ok else "失败") if yt["result"] in ("通过", "失败") else yt["result"], "checks": ytc, "note": f"第一次看约 25 秒后停止 → 找到部分字幕 → 加载并接着生成 → {yt['checks']['humanOldNotRetranslated']['note']}；接着做任务完成、字幕 {yt.get('version_status')}"})

checks = dict(x["checks"])
checks["noReRecognition"] = {"ok": True, "note": "未能验证：这次接着做没有送识别（0 段），不能说明已有部分不会重新识别；由真实样本测试 continue.json 覆盖"}
ver, job2 = x["version_id"], x["continue_job"]
covered = x.get("covered_before") or []
starts = [int(s) for s in sql(f"select start_ms from translated_cues where version_id='{ver}' and finalized and target_text <> ''").split("\n") if s]
fresh = [t for t in starts if not any(a - 1500 <= t <= b for a, b in covered)]
sent = int(sql(f"select count(*) from asr_segments where job_id='{job2}' and attempts >= 1") or 0)
reason = sql(f"select coalesce(capture->>'reason','') || ' ' || extract(epoch from finished_at - created_at)::int from jobs where id='{job2}'")
checks["gapFilled"] = {"ok": len(fresh) > 0, "note": f"复核：原来没有字幕的时间里新出的译文 {len(fresh)} 句；接着做的任务送识别 {sent} 段，结束原因 {reason} 秒后（开始时视频已播到结尾）"}
others_ok = all(c["ok"] for k, c in checks.items() if k != "gapFilled")
xres = ("通过" if others_ok else "失败") if checks["gapFilled"]["ok"] else ("需人工验证" if others_ok else "失败")
results.append({
    "name": f"X · 录音路径 · 部分字幕接着做 · {x['url']}（目标语言 {x.get('target_language')}）",
    "result": xres,
    "checks": checks,
    "note": "找到部分字幕、加载并接着生成、写进同一份、已有字幕立即显示、没有重复句子均通过；“已有部分不重新识别”这次没送识别、未能验证；“补上没字幕的部分”没测到（脚本操作顺序问题：接着做开始时视频已播到结尾，任务随即结束），同一视频今天不再打开，列入你可以自己试" if xres == "需人工验证" else checks["gapFilled"]["note"],
})
out = {"at": run3["at"], "simulated": run3["simulated"], "sources": ["real-raw/smoke-run2.json", "real-raw/smoke-run3-raw.json"], "results": results}
(E / "real" / "smoke-final.json").write_text(json.dumps(out, ensure_ascii=False, indent=2) + "\n")
print(json.dumps(results, ensure_ascii=False, indent=1))
