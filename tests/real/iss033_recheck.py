"""ISS-033 修正（选 A）的真实复查：用已保存的斯坦福原文字幕走后台真实翻译流程，不访问 YouTube / X。

做法与 f08_1_line_recheck.py 相同（测试账户、简体中文、通用领域、重新生成，会产生费用），只看：
- 只有标点的行是否为 0（修正前 13:16 “of humans.” 一行只显示“。”）；
- 13:16 那一行及前一行的译文；重新请求次数、记为“没有翻译成功”的行数。
依赖：本机 API 与处理程序为真实模型连接（健康检查 simulated=false）。
用法（在 services/backend 下）：.venv/bin/python ../../tests/real/iss033_recheck.py [输出文件名，默认 iss033-stanford.json；不覆盖已有结果时另取名]
"""

from __future__ import annotations

import importlib.util
import json
import sys
import time
from pathlib import Path

import httpx
from sqlalchemy import select

from vco.db import session_scope
from vco.models import SubtitleVersion, TranslatedCue

HERE = Path(__file__).resolve().parent
OUT = HERE.parents[1] / "docs" / "m2" / "F08.1" / "followup"
spec = importlib.util.spec_from_file_location("line_recheck", HERE / "f08_1_line_recheck.py")
recheck = importlib.util.module_from_spec(spec)
spec.loader.exec_module(recheck)

TARGET_MS = 796_310  # 13:16 “of humans.”


def main() -> None:
    name = sys.argv[1] if len(sys.argv) > 1 else "iss033-stanford.json"
    if (OUT / name).exists():
        raise SystemExit(f"{name} 已存在，不覆盖；请另取文件名")
    health = httpx.get("http://127.0.0.1:8700/api/v1/health", timeout=5).json()
    if health.get("simulated") is not False:
        raise SystemExit(f"本机服务不是真实模型连接：{health}")
    r = recheck.run("yt-stanford")
    with session_scope() as db:
        ver = db.get(SubtitleVersion, r["version_id"])
        rows = {c.start_ms: (c.source_text, c.target_text) for c in db.scalars(select(TranslatedCue).where(TranslatedCue.version_id == ver.id))}
        merged = int((ver.generation_metadata or {}).get("merged_sentences", 0))
    around = [{"start_ms": ms, "source": rows[ms][0], "target": rows[ms][1]} for ms in sorted(rows) if 791_000 <= ms <= 801_000]
    out = {
        "at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "environment": "真实模型（gpt-5.4-mini），字幕来自已保存样本（2026-10-09 采集），未访问 YouTube / X",
        **{k: v for k, v in r.items() if k != "rows"},
        "merged_sentences": merged,
        "target_line": {"start_ms": TARGET_MS, **({"source": rows[TARGET_MS][0], "target": rows[TARGET_MS][1]} if TARGET_MS in rows else {"missing": "未保存（记为没有翻译成功）"})},
        "around": around,
    }
    # 四种结果之一（guard.mjs）：没有只有标点的行、时间一致、13:16 不再只显示标点 → 通过
    t = out["target_line"]
    fixed = "missing" not in t and not out["punct_only_lines"]
    out["name"] = "ISS-033 斯坦福样本复查"
    out["result"] = "通过" if not r["punct_only_lines"] and not r["time_mismatch"] and fixed else "失败"
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / name).write_text(json.dumps(out, ensure_ascii=False, indent=2))
    print(json.dumps({k: v for k, v in out.items() if k not in ("around",)}, ensure_ascii=False, indent=2))
    print(json.dumps(around, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
