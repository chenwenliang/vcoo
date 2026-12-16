"""ISS-181 S2b 开销汇总（PLAN-025-v4-S2b D3）：一轮压测（开了语句统计 / 剖析）的数据库与进程时间花在哪。只读结果目录。

数据库：读 db_statements.csv（run.py 在 VCO_LOAD_STATEMENTS=1 时导出），按 statement-classes.json 分类，算每类占数据库语句总时间多少，
再按同一轮容器采样里数据库的平均 CPU 换算成大约多少核；“排队与通知”= group 为 queue_notify 的几类之和。对不上分类的语句单独列出。
限制：语句时间不完全等于 CPU；通知送达给监听连接的开销不在语句里（报告写明）。
进程：读 profile-<api|worker>-<进程号>.txt（tests/load/procprofile.py，py-spy raw 格式），按角色列出“自己花的”与“含调用的”前 N 个函数。
先用 selfcheck（PLAN-026）确认这一轮有效；不有效就不汇总（退出码 1）。
用法：services/backend/.venv/bin/python tests/load/breakdown.py <结果目录> [--out 汇总.json] [--top 20]
"""

from __future__ import annotations

import argparse
import csv
import json
import re
import sys
from collections import Counter
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
CLASSES = HERE / "statement-classes.json"
QUEUE_NOTIFY = "queue_notify"
EVENTS = "events"
TOOL = "tool"  # 压测工具自己的导出：单独列出，不算进总数

csv.field_size_limit(10_000_000)  # 语句原文可能很长


class ClassError(Exception):
    pass


def load_classes(path: Path = CLASSES) -> list[dict]:
    try:
        data = json.loads(path.read_text())
    except (OSError, ValueError) as e:
        raise ClassError(f"分类文件 {path} 读不出：{type(e).__name__}") from None
    out = []
    for i, c in enumerate(data.get("classes", []) if isinstance(data, dict) else [], 1):
        if not isinstance(c, dict) or not all(isinstance(c.get(k), str) and c[k] for k in ("name", "group", "pattern")):
            raise ClassError(f"分类文件 {path}：第 {i} 类要有 name、group、pattern（文字）")
        try:
            out.append({**c, "re": re.compile(c["pattern"])})
        except re.error:
            raise ClassError(f"分类文件 {path}：第 {i} 类的 pattern 不是有效的正则") from None
    if not out:
        raise ClassError(f"分类文件 {path}：没有分类")
    return out


def normalize(q: str) -> str:
    return " ".join(q.split()).lower()


def classify(query: str, classes: list[dict]) -> dict | None:
    q = normalize(query)
    return next((c for c in classes if c["re"].search(q)), None)


def statements(d: Path, classes: list[dict]) -> dict:
    rows = list(csv.DictReader(open(d / "db_statements.csv", newline="", encoding="utf-8")))
    by: dict[str, dict] = {}
    unmatched: list[dict] = []
    total = 0.0
    tool_ms = 0.0
    for r in rows:
        ms, calls = float(r["total_exec_time"]), int(r["calls"])
        c = classify(r["query"], classes)
        if c is not None and c["group"] == TOOL:
            tool_ms += ms
            continue
        total += ms
        if c is None:
            unmatched.append({"query": normalize(r["query"])[:300], "calls": calls, "total_ms": round(ms, 1)})
            continue
        b = by.setdefault(c["name"], {"group": c["group"], "calls": 0, "total_ms": 0.0, "statements": 0})
        b["calls"] += calls
        b["total_ms"] += ms
        b["statements"] += 1
    for b in by.values():
        b["share"] = round(b["total_ms"] / total, 4) if total else 0.0
        b["total_ms"] = round(b["total_ms"], 1)
    unmatched.sort(key=lambda x: -x["total_ms"])
    groups: Counter = Counter()
    for b in by.values():
        groups[b["group"]] += b["total_ms"]
    um = sum(x["total_ms"] for x in unmatched)
    qn = groups[QUEUE_NOTIFY] + groups[EVENTS]
    return {
        "total_ms": round(total, 1),
        "tool_ms_excluded": round(tool_ms, 1),
        "queue_notify_with_events": {"total_ms": round(qn, 1), "share": round(qn / total, 4) if total else 0.0},
        "classes": dict(sorted(by.items(), key=lambda kv: -kv[1]["total_ms"])),
        "groups": {g: {"total_ms": round(ms, 1), "share": round(ms / total, 4) if total else 0.0} for g, ms in groups.most_common()},
        "unmatched": {"statements": len(unmatched), "total_ms": round(um, 1), "share": round(um / total, 4) if total else 0.0, "top": unmatched[:20]},
    }


def db_cpu_mean(d: Path, meta: dict) -> float | None:
    """这一轮测量期间（开始到结束）数据库的平均 CPU（%，100 = 一个核），来自容器采样"""
    t0, t1 = meta.get("started"), meta.get("ended")
    if not (d / "samples.jsonl").exists() or t0 is None or t1 is None:
        return None
    v = []
    for line in open(d / "samples.jsonl", encoding="utf-8"):
        if line.strip():
            r = json.loads(line)
            if t0 <= r["t"] <= t1 and r.get("cpu", {}).get("db") is not None:
                v.append(r["cpu"]["db"])
    return sum(v) / len(v) if v else None


FRAME_LINE = re.compile(r":\d+\)$")


def profile(d: Path, top: int) -> dict:
    """py-spy raw：每行“帧;帧;…;帧 次数”。自己花的 = 最内层的帧；含调用的 = 栈里出现过的每个帧（同一栈里只算一次）"""
    out = {}
    for f in sorted(d.glob("profile-*-*.txt")):
        role = f.name.split("-")[1]
        own, incl = out.setdefault(role, {"samples": 0, "own": Counter(), "incl": Counter(), "files": 0})["own"], out[role]["incl"]
        out[role]["files"] += 1
        for line in f.read_text(errors="replace").splitlines():
            stack, _, n = line.rpartition(" ")
            if not stack or not n.isdigit():
                continue
            frames = [FRAME_LINE.sub(")", x) for x in stack.split(";")]
            k = int(n)
            out[role]["samples"] += k
            own[frames[-1]] += k
            for fr in set(frames):
                incl[fr] += k
    res = {}
    for role, x in out.items():
        s = x["samples"] or 1
        res[role] = {"samples": x["samples"], "files": x["files"],
                     "own": [{"frame": fr, "share": round(n / s, 4)} for fr, n in x["own"].most_common(top)],
                     "inclusive": [{"frame": fr, "share": round(n / s, 4)} for fr, n in x["incl"].most_common(top)]}
    return res


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("dir")
    ap.add_argument("--out")
    ap.add_argument("--top", type=int, default=20)
    a = ap.parse_args(argv)
    d = Path(a.dir)
    import selfcheck

    try:
        classes = load_classes()
        sc = selfcheck.check_run(d, selfcheck.load_config(), selfcheck.load_registry(), selfcheck.container_cpus())
    except (ClassError, selfcheck.ConfigError) as e:
        print(f"不汇总：{e}", file=sys.stderr)
        return 3
    if sc["verdict"] != selfcheck.VALID:
        print(f"不汇总：自检结论是“{sc['verdict']}”——" + "；".join(f["text"] for f in sc["findings"]), file=sys.stderr)
        return 1
    meta = json.loads((d / "meta.json").read_text())
    res: dict = {"dir": str(d), "environment": "模拟（压测容器里是模拟模型）"}
    if (d / "db_statements.csv").exists():
        st = statements(d, classes)
        cpu = db_cpu_mean(d, meta)
        st["db_cpu_mean_percent"] = None if cpu is None else round(cpu, 1)
        for b in list(st["classes"].values()) + list(st["groups"].values()) + [st["queue_notify_with_events"]]:
            b["approx_cores"] = None if cpu is None else round(b["share"] * cpu / 100, 3)
        res["statements"] = st
        res["note"] = "语句时间不完全等于 CPU；通知送达给监听连接的开销不在语句里"
    else:
        res["statements"] = None
    res["profile"] = profile(d, a.top) or None
    text = json.dumps(res, ensure_ascii=False, indent=2)
    if a.out:
        Path(a.out).write_text(text)
    print(text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
