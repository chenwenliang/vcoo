"""压测结果自检（PLAN-026-v2，S3 复盘第 22 条之 ①）：逐轮判断“有效 / 作废 / 需要重新汇总 / 无法判断”，写出原因。只读，不改结果目录。

检查（界线在 selfcheck-config.json，作废登记在 invalid-runs.json）：
  K1 跑完整了：meta.json 标已跑完（loadstats.usable_run）、必需文件都在且每行都读得出、实际时长与设定时长相符（按规则停止的不查时长）
  K2 压测工具自己没卡：工具事件循环延迟 p95（report._gen_lag_p95）不超过界线；没有记录的一级测量 → 无法判断
  K3 没有工具一侧原因的断开：没收到回答（status 0）且错误种类在 disconnect_errors（连接被断开、工具自己的连接用完）里的请求占比不超过界线；
     不为 0 时写提醒；其他没收到回答的（后端超时、拒绝连接等，或当时没记错误种类）只列数字、不判作废（修订 1、2，用户 2026-11-08 决定）
  K4 汇总是用现在的方法算的：在内存里用现在的 analyze.analyze / cpucost.costs 重算，与保存的 summary.json / cpu_cost.json 逐项比较
  K5 单位与口径：重算出的数字——时间不为负、不超过这一轮时长；比例在 0–1；CPU 不超过容器核数 × 100%；分位数不倒挂；
     按段上传的轮次，单项成本“上传声音”必须按每秒声音算；单项成本为负的标“不可信”（只提醒）
  K7 调用编号不撞号：calls.jsonl 里同一（模型, 编号）出现两次以上时提醒“排队等待类数字不可信”（压测统计按编号对应调用；S2 起两个处理程序时
     模拟服务各自编号会撞号，PLAN-025-v4-S2b C3），只提醒、不改结论（CPU、接口等数字不受影响）
  K6 来历：作废登记里的轮次（按 level + started 认，改目录名也认得）；provenance.json 与登记里作废的版本相同
K1–K5 是“按内容”判出的，K6 是“按登记 / 来历”判出的，结果里分开写。

用法（仓库根目录，用后端的 Python）：
  services/backend/.venv/bin/python tests/load/selfcheck.py <结果目录或 runs 文件夹>... [--out 结果.json]
退出码：0 全部有效；1 有作废或需要重新汇总的；2 有无法判断的（没有 1 的情况时）或一轮都没找到；3 界线文件、作废登记或容器核数读不出（不检查）。
"""

from __future__ import annotations

import argparse
import json
import math
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(REPO / "services" / "backend"))

CONFIG = HERE / "selfcheck-config.json"
REGISTRY = HERE / "invalid-runs.json"
STACK = REPO / "scripts" / "load-stack.sh"

VALID, UNKNOWN, STALE, INVALID = "有效", "无法判断", "需要重新汇总", "作废"
RANK = {VALID: 0, UNKNOWN: 1, STALE: 2, INVALID: 3}
BY_CONTENT, BY_RECORD = "按内容", "按登记 / 来历"
SEGMENT_EP = "POST /jobs/{id}/audio-segments"
CPU_COST = "cpu-cost"
DIST_KEYS = {"n", "p50", "p95", "p99", "max"}
PROVENANCE_KEYS = ("product_commit", "diff_sha256", "tool_files_sha256", "load_env", "load_image", "samples")


class ConfigError(Exception):
    """界线文件、作废登记写错或读不出：直接报错退出，不用默认值猜"""


# ---------------- 配置与登记 ----------------


def _why(e: Exception) -> str:
    """出错说明：JSON 写错时给出行号、列号（不含文件内容）"""
    if isinstance(e, json.JSONDecodeError):
        return f"第 {e.lineno} 行第 {e.colno} 列格式不对"
    return type(e).__name__


def load_config(path: Path = CONFIG) -> dict:
    try:
        cfg = json.loads(path.read_text())
    except (OSError, ValueError) as e:
        raise ConfigError(f"界线文件 {path} 读不出：{_why(e)}") from None
    if not isinstance(cfg, dict):
        raise ConfigError(f"界线文件 {path}：必须是一个 JSON 对象")
    nums = ("tool_lag_p95_max_s", "disconnect_ratio_max", "duration_tolerance_s", "span_slack_s", "cpu_tolerance_ratio")
    for k in nums:
        v = cfg.get(k)
        if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) or v < 0:
            raise ConfigError(f"界线文件 {path}：{k} 必须是不小于 0 的数字")
    for k in ("level_files", "cpu_cost_files", "disconnect_errors", "seconds_fields"):
        v = cfg.get(k)
        if not isinstance(v, list) or not v or not all(isinstance(x, str) and x for x in v):
            raise ConfigError(f"界线文件 {path}：{k} 必须是文件名列表")
    return cfg


def load_registry(path: Path = REGISTRY) -> dict:
    try:
        reg = json.loads(path.read_text())
    except (OSError, ValueError) as e:
        raise ConfigError(f"作废登记 {path} 读不出：{_why(e)}") from None
    if not isinstance(reg, dict):
        raise ConfigError(f"作废登记 {path}：必须是一个 JSON 对象")
    runs, versions = reg.get("runs"), reg.get("versions")
    if not isinstance(runs, list) or not isinstance(versions, list):
        raise ConfigError(f"作废登记 {path}：必须有 runs 与 versions 两个列表")
    for i, r in enumerate(runs, 1):
        if not isinstance(r, dict) or not isinstance(r.get("level"), str) or isinstance(r.get("started"), bool) or not isinstance(r.get("started"), (int, float)) or not isinstance(r.get("reason"), str) or not r["reason"]:
            raise ConfigError(f"作废登记 {path}：runs 第 {i} 项要有 level（文字）、started（数字）、reason（文字）")
    for i, v in enumerate(versions, 1):
        if not isinstance(v, dict) or not isinstance(v.get("reason"), str) or not v["reason"] or not any(k in v for k in PROVENANCE_KEYS):
            raise ConfigError(f"作废登记 {path}：versions 第 {i} 项要有 reason，以及 {' / '.join(PROVENANCE_KEYS)} 至少一项")
    return reg


def container_cpus(path: Path = STACK) -> int:
    """压测容器的核数只在 scripts/load-stack.sh 定义一处（CPUS=），这里读它，不另写一份"""
    try:
        m = re.search(r"^CPUS=(\d+)", path.read_text(), re.M)
    except OSError:
        m = None
    if not m:
        raise ConfigError(f"读不出压测容器核数（{path} 里的 CPUS=）")
    return int(m.group(1))


# ---------------- 读结果 ----------------


def _read_lines(path: Path) -> tuple[int, str | None]:
    """数一个 jsonl 文件的行数，每行都要能读出；返回 (行数, 读不出的说明)"""
    n = 0
    with open(path, encoding="utf-8", errors="strict") as f:
        for i, line in enumerate(f, 1):
            if not line.strip():
                continue
            try:
                ok = isinstance(json.loads(line), dict)
            except ValueError:
                ok = False
            if not ok:
                return n, f"{path.name} 第 {i} 行读不出（文件写了一半？）"
            n += 1
    return n, None


def requests_stats(d: Path) -> tuple[int, dict[str, int], bool]:
    """(请求数, 没收到回答的请求按错误种类计数（没记种类的算“未记录”）, 有没有按段上传声音)"""
    total = 0
    unanswered: dict[str, int] = {}
    segments = False
    with open(d / "requests.jsonl", encoding="utf-8") as f:
        for line in f:
            if not line.strip():
                continue
            r = json.loads(line)
            if not isinstance(r, dict):
                raise ValueError("不是一条记录")
            total += 1
            if r.get("status") == 0:
                kind = str(r.get("err") or "未记录")
                unanswered[kind] = unanswered.get(kind, 0) + 1
            if r.get("ep") == SEGMENT_EP:
                segments = True
    return total, unanswered, segments


def call_collisions(path: Path) -> int:
    """模拟模型调用记录里（模型, 编号）出现两次以上的个数"""
    seen: dict[tuple, int] = {}
    with open(path, encoding="utf-8") as f:
        for line in f:
            if line.strip():
                r = json.loads(line)
                k = (r.get("model"), r.get("call"))
                seen[k] = seen.get(k, 0) + 1
    return sum(1 for v in seen.values() if v > 1)


def recompute(d: Path, kind: str) -> dict:
    """用现在的汇总方法在内存里重算（不写文件）"""
    if kind == CPU_COST:
        import cpucost
        from loadgen import load_config as load_tool_config

        res = json.loads((d / "cpu_cost.json").read_text())
        keep = {k: v for k, v in res.items() if k.startswith("vad") or k in ("phases", "upload_unit")}  # 与 cpucost.recost 保留的相同
        return json.loads(json.dumps(cpucost.costs(d, res["phases"], load_tool_config()) | keep, ensure_ascii=False))
    import analyze

    return json.loads(json.dumps(analyze.analyze(d), ensure_ascii=False))


def tool_lag_p95(d: Path) -> float | None:
    import report

    return report._gen_lag_p95(str(d.resolve()))


def diff_paths(a, b, path: str = "", out: list[str] | None = None) -> list[str]:
    out = [] if out is None else out
    if isinstance(a, dict) and isinstance(b, dict):
        for k in sorted(set(a) | set(b), key=str):
            p = f"{path}.{k}" if path else str(k)
            if k not in a or k not in b:
                out.append(p)
            else:
                diff_paths(a[k], b[k], p, out)
    elif a != b:
        out.append(path or "(整份)")
    return out


def _num(v) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def plausibility(summary: dict, span_s: float, cpu_max: float, kind: str, seconds_fields: list[str]) -> tuple[list[str], list[str]]:
    """K5：返回 (不合理的项, 只提醒的项)。按秒数查的分布只认 seconds_fields 名单（前缀）里的，名单外的写“未检查”提醒"""
    bad: list[str] = []
    notes: list[str] = []

    def walk(o, path: str):
        if isinstance(o, dict):
            if DIST_KEYS <= set(o):
                qs = [o[k] for k in ("p50", "p95", "p99", "max") if _num(o[k])]
                if any(x > y + 1e-9 for x, y in zip(qs, qs[1:])):
                    bad.append(f"{path} 分位数倒挂 {qs}")
                cpu = path.startswith("resources.cpu_")
                secs = not cpu and any(path.startswith(f) for f in seconds_fields)
                if not cpu and not secs:
                    notes.append(f"{path} 不知道单位，没查上限（新字段请写进界线文件 seconds_fields）")
                for k in ("p50", "p95", "p99", "max", "mean"):
                    v = o.get(k)
                    if not _num(v):
                        continue
                    if v < 0:
                        bad.append(f"{path}.{k} = {v} 为负")
                    elif cpu and v > cpu_max:
                        bad.append(f"{path}.{k} = {v}% 超过容器 {cpu_max:.0f}%")
                    elif secs and kind != CPU_COST and v > span_s:
                        bad.append(f"{path}.{k} = {v} 秒，超过这一轮时长 {span_s:.0f} 秒")
                if _num(o.get("n")) and o["n"] < 0:
                    bad.append(f"{path}.n 为负")
            for k, v in o.items():
                walk(v, f"{path}.{k}" if path else str(k))
        elif _num(o) and path.endswith("_ratio") and not 0 <= o <= 1:
            bad.append(f"{path} = {o} 不在 0–1")
        elif _num(o) and kind == CPU_COST and re.search(r"\.cpu_ms_per_[a-z_]+\.", path) and o < 0:
            notes.append(f"{path} = {o:.3f} 低于空闲底数（测量噪声），不可信")
        elif _num(o) and kind == CPU_COST and re.search(r"(^|\.)(idle|baseline|extra)_cpu_percent\.(api|worker|db|total)$", path) and o > cpu_max:
            bad.append(f"{path} = {o}% 超过容器 {cpu_max:.0f}%")

    walk(summary, "")
    return bad, notes


def unit_check(cost: dict, segments: bool) -> str | None:
    """按段上传的轮次：单项成本“上传声音”必须按每秒声音算（S3 复量发现按请求数除、偏大约 4 倍）"""
    if not segments:
        return None
    ph = next((p for p in cost.get("phases", []) if p.get("name") == "audio_chunk"), None)
    if ph is None:
        return None
    if ph.get("upload_unit") != "segment" or not _num(ph.get("uploaded_s")) or ph["uploaded_s"] <= 0 or cost.get("upload_unit") != "segment":
        return "按段上传声音，但单项成本“上传声音”没有按每秒声音算（upload_unit / uploaded_s 不对）"
    return None


# ---------------- 逐轮检查 ----------------


def check_run(d: Path, cfg: dict, reg: dict, cpus: int) -> dict:
    res = {"dir": str(d), "kind": None, "verdict": VALID, "content": VALID, "record": VALID, "findings": [], "notes": [], "numbers": {}}

    def find(check: str, verdict: str, text: str):
        res["findings"].append({"check": check, "verdict": verdict, "by": BY_RECORD if check == "K6" else BY_CONTENT, "text": text})
        key = "record" if check == "K6" else "content"
        if RANK[verdict] > RANK[res[key]]:
            res[key] = verdict

    try:
        meta = json.loads((d / "meta.json").read_text())
        if not isinstance(meta, dict):
            raise ValueError
    except (OSError, ValueError):
        find("K1", INVALID, "meta.json 读不出")
        res["verdict"] = INVALID
        return res
    kind = CPU_COST if meta.get("level") == CPU_COST else "level"
    res["kind"] = kind
    import loadstats

    # K1
    k1_ok = True
    if not loadstats.usable_run(meta):
        find("K1", INVALID, "meta.json 没有标“已跑完”（中途停下或崩溃）")
        k1_ok = False
    files = cfg["cpu_cost_files"] if kind == CPU_COST else cfg["level_files"]
    missing = [f for f in files if not (d / f).is_file()]
    if missing:
        find("K1", INVALID, f"缺文件：{', '.join(missing)}")
        k1_ok = False
    for f in files:
        p = d / f
        if f in missing:
            continue
        try:
            if f.endswith(".jsonl"):
                _, err = _read_lines(p)
            elif f.endswith(".json"):
                err = None if isinstance(json.loads(p.read_text()), (dict, list)) else f"{f} 读不出"
            else:
                with open(p, encoding="utf-8") as fh:
                    err = None if fh.readline().strip() else f"{f} 没有表头"
        except (OSError, ValueError, UnicodeDecodeError):
            err = f"{f} 读不出"
        if err:
            find("K1", INVALID, err)
            k1_ok = False
    for p in sorted(d.glob("*.jsonl")):  # 不在必需清单里的记录（如工具延迟 loadgen_loop.jsonl）写了一半也算（审查中-1）
        if p.name in files:
            continue
        try:
            _, err = _read_lines(p)
        except (OSError, UnicodeDecodeError):
            err = f"{p.name} 读不出"
        if err:
            find("K1", INVALID, err)
            k1_ok = False
    span = None
    if _num(meta.get("started")) and _num(meta.get("ended")):
        span = meta["ended"] - meta["started"]
    if kind != CPU_COST and k1_ok:
        if span is None:
            find("K1", INVALID, "meta.json 没有开始 / 结束时刻")
            k1_ok = False
        elif meta.get("stopped") is None and _num(meta.get("minutes")):
            want = meta["minutes"] * 60
            res["numbers"]["duration_s"] = round(span, 1)
            if abs(span - want) > cfg["duration_tolerance_s"]:
                find("K1", INVALID, f"实际时长 {span:.0f} 秒，与设定 {want:.0f} 秒相差超过 {cfg['duration_tolerance_s']} 秒")
                k1_ok = False
        elif meta.get("stopped") is not None:
            res["notes"].append(f"按保护规则停止（{meta.get('stopped')}），不查时长")
        else:
            res["notes"].append("meta.json 没写设定时长（minutes），不查时长")

    # K2
    if kind == CPU_COST:
        res["notes"].append("单项成本测量不记工具延迟，K2 不适用")
    else:
        try:
            lag = tool_lag_p95(d)
        except (OSError, ValueError, KeyError, TypeError):
            lag = "bad"
        res["numbers"]["tool_lag_p95_s"] = None if lag == "bad" else lag
        if lag == "bad":
            find("K2", UNKNOWN, "压测工具延迟记录读不出（写了一半？），不能确认工具自己没卡")
        elif lag is None:
            find("K2", UNKNOWN, "没有压测工具延迟记录（loadgen_loop.jsonl），不能确认工具自己没卡")
        elif lag > cfg["tool_lag_p95_max_s"]:
            find("K2", INVALID, f"压测工具自己卡：事件循环延迟 p95 {lag:.3f} 秒，超过 {cfg['tool_lag_p95_max_s']} 秒")

    # K3
    segments = False
    if (d / "requests.jsonl").is_file() and "requests.jsonl" not in missing:
        try:
            total, unanswered, segments = requests_stats(d)
        except (OSError, ValueError, UnicodeDecodeError):
            total, unanswered = None, {}
            res["notes"].append("requests.jsonl 读不出，K3 不查")
    else:
        total = None
    if total is not None:
        cut = sum(n for k, n in unanswered.items() if k in cfg["disconnect_errors"])
        other = {k: n for k, n in unanswered.items() if k not in cfg["disconnect_errors"]}
        ratio = cut / total if total else 0.0
        res["numbers"].update(requests=total, unanswered=unanswered, disconnected=cut, disconnected_ratio=round(ratio, 6))
        if ratio > cfg["disconnect_ratio_max"]:
            find("K3", INVALID, f"工具一侧的连接问题（{'、'.join(cfg['disconnect_errors'])}）{cut} / {total}（{ratio:.2%}），超过 {cfg['disconnect_ratio_max']:.1%}")
        elif cut:
            res["notes"].append(f"工具一侧的连接问题 {cut} / {total}（{ratio:.3%}），在界线以内")
        if other:
            n = sum(other.values())
            kinds = "、".join(f"{k} {v}" for k, v in sorted(other.items()))
            why = "；当时没记错误种类，分不出是工具还是后端的问题" if "未记录" in other else ""
            res["notes"].append(f"后端没回答的请求 {n} / {total}（{n / total:.2%}：{kinds}），只列数字、不判作废{why}")

    # K7
    if kind != CPU_COST and (d / "calls.jsonl").is_file() and "calls.jsonl" not in missing:
        try:
            dup = call_collisions(d / "calls.jsonl")
        except (OSError, ValueError, UnicodeDecodeError):
            dup = None
        res["numbers"]["call_collisions"] = dup
        if dup:
            res["notes"].append(f"调用编号撞号 {dup} 个：排队等待类数字（queue_wait 等）不可信（多个处理程序时模拟服务各自编号，S2b C3 前的结果都有）")

    # K4、K5
    if not k1_ok:
        res["notes"].append("没跑完整或缺文件，K4、K5 不查")
    else:
        stored_name = "cpu_cost.json" if kind == CPU_COST else "summary.json"
        stored = json.loads((d / stored_name).read_text())
        try:
            new = recompute(d, kind)
        except Exception as e:  # noqa: BLE001  现在的汇总方法算不出来：如实写“无法判断”，不当作通过
            new = None
            find("K4", UNKNOWN, f"用现在的方法重算失败（{type(e).__name__}）")
        if new is not None:
            diffs = diff_paths(stored, new)
            if diffs:
                more = f" 等 {len(diffs)} 项" if len(diffs) > 8 else ""
                find("K4", STALE, f"{stored_name} 不是用现在的方法算的，不同的项：{', '.join(diffs[:8])}{more}")
            cpu_max = cpus * 100 * (1 + cfg["cpu_tolerance_ratio"])
            bad, notes = plausibility(new, (span or 0) + cfg["span_slack_s"], cpu_max, kind, cfg["seconds_fields"])
            for b in bad[:8]:
                find("K5", INVALID, f"数字不合理（按现在的方法算）：{b}")
            if len(bad) > 8:
                find("K5", INVALID, f"另有 {len(bad) - 8} 项不合理")
            res["notes"] += notes
            if kind == CPU_COST:
                u = unit_check(new, segments)
                if u:
                    find("K5", INVALID, u)

    # K8（ISS-181 S4，PLAN-025-v4-S4 第三节第 2 条 ①）：后端运行记录算的排队等待 p95（与运行状态页同一算法：几个进程的分档相加）
    # 与压测工具算的 p95 对照，差值应在一个分档宽度内。只列数字与是否在一档内，不影响这一轮有没有效（旧版本没有 db_ops.csv 时不查）
    if kind != CPU_COST and (d / "db_ops.csv").is_file() and span is not None:
        try:
            k8 = ops_queue_check(d, json.loads((d / "summary.json").read_text()), meta["started"], meta["ended"])
        except Exception as e:  # noqa: BLE001
            k8 = None
            res["notes"].append(f"K8 运行记录对照算不出来（{type(e).__name__}）")
        if k8 is not None:
            res["numbers"]["ops_queue"] = k8
            if k8["within_one_bin"] is not None:
                res["notes"].append(f"K8 排队等待 p95：后端运行记录 {k8['ops_p95']:.3f} 秒，压测工具 {k8['tool_p95']:.3f} 秒，相差 {k8['diff_s']:.3f} 秒，"
                                    f"一个分档 {k8['bin_width_s']:.3f} 秒：{'在一档内' if k8['within_one_bin'] else '超过一档'}")

    # K6
    started = meta.get("started")
    for r in reg["runs"]:
        if r["level"] == meta.get("level") and _num(started) and abs(r["started"] - started) < 1e-6:
            find("K6", INVALID, f"作废登记：{r['reason']}（{r.get('source', '')}）")
    prov_path = d / "provenance.json"
    if prov_path.is_file():
        try:
            prov = json.loads(prov_path.read_text())
            if not isinstance(prov, dict):
                raise ValueError
        except (OSError, ValueError):
            find("K6", UNKNOWN, "provenance.json 读不出")
            prov = None
        if prov is not None:
            dirty = {True: "有没提交的改动", False: "没有没提交的改动"}.get(prov.get("dirty"), "不知道有没有没提交的改动（当时 git 读不出）")
            res["notes"].append(f"来历：产品代码 {str(prov.get('product_commit'))[:12]}，{dirty}")
            for v in reg["versions"]:
                keys = [k for k in PROVENANCE_KEYS if k in v]
                if all(prov.get(k) == v[k] for k in keys):
                    find("K6", INVALID, f"来历与作废登记的版本相同：{v['reason']}")
    else:
        res["notes"].append("没有来历记录（provenance.json）")

    res["verdict"] = max(res["content"], res["record"], key=RANK.get)
    return res


def ops_queue_check(d: Path, summary: dict, started: float, ended: float) -> dict:
    """K8：这一轮里完整的每一分钟（开始后、结束前）的后端排队记录合并后的 p95，与压测工具的排队 p95（有“按定义修正”的用它）对照"""
    import csv

    from vco.domain import ops as O

    bins: list[dict] = []
    top, minutes = 0.0, set()
    with open(d / "db_ops.csv", encoding="utf-8") as fh:
        for r in csv.DictReader(fh):
            m = float(r["minute"])
            if m >= started and m + 60 <= ended:
                bins.append(json.loads(r["bins"]) if r["bins"] else {})
                top = max(top, float(r["max"] or 0))
                minutes.add(m)
    merged = O.merge_bins(*bins)
    ops_p95 = O.percentile(merged, 95, top)
    tool = (summary.get("queue_wait_strict") or summary.get("queue_wait") or {}).get("p95")
    if ops_p95 is None or tool is None:
        return {"ops_p95": ops_p95, "tool_p95": tool, "minutes": len(minutes), "samples": sum(merged.values()), "within_one_bin": None}
    width = max(O.bin_width_at(tool), O.bin_width_at(ops_p95))
    diff = abs(ops_p95 - tool)
    return {"ops_p95": round(ops_p95, 4), "tool_p95": round(tool, 4), "diff_s": round(diff, 4), "bin_width_s": round(width, 4), "within_one_bin": diff <= width + 1e-9,
            "minutes": len(minutes), "samples": sum(merged.values()), "tool_field": "queue_wait_strict" if summary.get("queue_wait_strict") else "queue_wait"}


def collect(paths: list[str]) -> tuple[list[Path], list[str]]:
    runs: list[Path] = []
    skipped: list[str] = []
    for a in paths:
        p = Path(a)
        if not p.is_dir():
            skipped.append(f"{a}：找不到这个目录")
            continue
        if (p / "meta.json").exists():
            runs.append(p)
            continue
        for c in sorted(p.iterdir()):
            if not c.is_dir():
                continue
            if (c / "meta.json").exists():
                runs.append(c)
            else:
                skipped.append(f"{c}：不是压测结果（没有 meta.json），跳过")
    return runs, skipped


def exit_code(results: list[dict], skipped: list[str]) -> int:
    if not results:
        return 2  # 一轮都没查到，不能说“全部有效”（审查中-2）
    v = {r["verdict"] for r in results}
    if v & {INVALID, STALE}:
        return 1
    if UNKNOWN in v or any("找不到" in s for s in skipped):
        return 2
    return 0


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="压测结果自检（只读）")
    ap.add_argument("paths", nargs="+")
    ap.add_argument("--out")
    a = ap.parse_args(argv)
    try:
        cfg, reg, cpus = load_config(), load_registry(), container_cpus()
    except ConfigError as e:
        print(f"不检查：{e}", file=sys.stderr)
        return 3
    runs, skipped = collect(a.paths)
    results = []
    for d in runs:
        try:
            results.append(check_run(d, cfg, reg, cpus))
        except Exception as e:  # noqa: BLE001  某一轮检查时出意外错误：这一轮记“无法判断”，照常检查下一轮
            results.append({"dir": str(d), "kind": None, "verdict": UNKNOWN, "content": UNKNOWN, "record": UNKNOWN, "notes": ["这一轮没查完，作废登记与来历也没查"],
                            "findings": [{"check": "K1", "verdict": UNKNOWN, "by": BY_CONTENT, "text": f"检查这一轮时出错（{type(e).__name__}）"}], "numbers": {}})
    for r in results:
        print(f"[{r['verdict']}] {r['dir']}（内容：{r['content']}；登记 / 来历：{r['record']}）")
        for f in r["findings"]:
            print(f"    {f['check']} {f['verdict']}（{f['by']}）：{f['text']}")
        for n in r["notes"]:
            print(f"    提醒：{n}")
    for s in skipped:
        print(f"[跳过] {s}")
    if not results:
        print("没有找到压测结果（给的目录下面没有 meta.json）")
    counts = {k: sum(1 for r in results if r["verdict"] == k) for k in RANK}
    print("合计：" + "，".join(f"{k} {v}" for k, v in counts.items()) + f"，跳过 {len(skipped)}")
    if a.out:
        Path(a.out).write_text(json.dumps({"config": cfg, "container_cpus": cpus, "results": results, "skipped": skipped, "counts": counts}, ensure_ascii=False, indent=2))
    return exit_code(results, skipped)


if __name__ == "__main__":
    sys.exit(main())
