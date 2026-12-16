"""ISS-181 S0 报告的压测数字区块（报告防错：数字只从证据生成，不手改；测试结果区块仍由 scripts/report-evidence.mjs 生成）。

清单文件（如 docs/m8/ISS-181/S0/baseline.json）列出报告用到的结果目录：
  {"cpu_cost": "<目录>", "levels": {"mixed-25": ["<第一次>", "<重测>"], ...}}
ISS-181 S1 起清单可再给（不给时区块与原来逐字相同）：
  "stage": "S1"                                   标题写“S1 复量”，执行槽一列按执行器在途上限
  "compare": "docs/m8/ISS-181/S0/baseline.json"   加“S0 → S1 对照”与 S1-Q4 验收表
  "accept": ["mixed-25", ...]、"record": ["mixed-100", ...]   验收表里判断的级别 / 只如实列出的级别（PLAN-025-v4-S1 修订 2）
ISS-181 S3 起还可再给（不给时区块与原来逐字相同）：
  "refs": [{"title": "<对照名>", "note": "<说明>", "label": "<对照列名>", "levels": {"mixed-25": ["<目录>", ...]}}]
      同一压测工具量的参照（如 S3 改代码前的旧方式基线）：逐级列出本阶段每次测量与参照每次测量的主要数字
ISS-181 S2 起还可再给（不给时区块与原来逐字相同）：
  "compare_prev": "docs/m8/ISS-181/S1/baseline.json"   对照表多一列上一阶段（S0 → S1 → S2）
  "no_collapse": ["mixed-200", ...]                  S2-Q4 ④“接口不被压垮”表（日志等连接超时、出错请求按状态码）
  "combos": {"<组合名>": "<结果目录>", ...}           组合选择表（PLAN-025-v4-S2 S2.5）
用法：
  python tests/load/report.py write <报告.md> <清单.json>   生成 / 更新 <!-- vco:load:start --> … <!-- vco:load:end --> 区块
  python tests/load/report.py check <报告.md> <清单.json>   核对区块与证据一致（不一致退出码 1）
所有数字都是模拟模式（模拟模型、压测容器 4 核 / 10 GB，本机 Apple M1 上的近似值）。
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

START, END = "<!-- vco:load:start -->", "<!-- vco:load:end -->"
REPO = Path(__file__).resolve().parents[2]


def _s(x, nd: int = 1) -> str:
    return "—" if x is None else f"{x:.{nd}f}"


def _pct(a, b) -> str:
    if a is None or b is None or max(abs(a), abs(b)) == 0:
        return "—"
    return f"{abs(a - b) / max(abs(a), abs(b)) * 100:.0f}%"


def load(manifest: Path) -> tuple[dict, dict]:
    m = json.loads(manifest.read_text())
    levels = {name: [json.loads((REPO / d / "summary.json").read_text()) | {"_dir": d} for d in dirs] for name, dirs in m["levels"].items()}
    cpu = json.loads((REPO / m["cpu_cost"] / "cpu_cost.json").read_text()) | {"_dir": m["cpu_cost"]}
    return levels, cpu


def block(manifest: Path) -> str:
    levels, cpu = load(manifest)
    m = json.loads(manifest.read_text())
    stage = m.get("stage")
    title = f"{stage} 复量" if stage else "现状基线"
    out = [START, "", "_以下由 `tests/load/report.py` 从结果目录生成（模拟模式），不要手改。_", ""]
    first = {name: runs[0] for name, runs in levels.items()}
    out += [f"### {title} · 用户感受（每级第一次测量）", "",
            "| 级别 | 人数（有字幕 / 没字幕） | 开头就失败的用户 | 第一句字幕 p50（秒，有字幕 / 没字幕） | 结束时没翻完的有字幕任务 | 一句字幕都没收到的没字幕用户 | 没字幕视频字幕晚于播放 |",
            "| --- | --- | --- | --- | --- | --- | --- |"]
    for name, s in first.items():
        k, un, late = s["users_by_kind"], s["unfinished"], s["audio_late_cues"]
        late_txt = "—" if late["late_ratio"] is None else f"{late['late']}/{late['n']}（{late['late_ratio'] * 100:.0f}%）"
        out.append(f"| {name} | {s['users']}（{k.get('captions', 0)} / {k.get('audio', 0)}） | {un['users_no_job']} | {_s(s['first_cue_captions_s']['p50'])} / {_s(s['first_cue_audio_s']['p50'])} "
                   f"| {un['captions_not_completed']}/{s['captions_users']} | {un['audio_users_no_cue']} | {late_txt} |")
    out += ["", f"### {title} · 排队", "",
            "| 级别 | 排队等待 p50 / p95 / p99（秒，只含轮上的调用；次数） | 含结束时没轮上的 p95 / p99（秒，下限；次数） | 结束时仍在排队的工作项（已等 p50 秒） | 声音上传 → 识别工作项建立 p50 / p95（秒；对不上的段数） | 结束时还没切段的声音（秒，合计） | 调用对不上的比例 |",
            "| --- | --- | --- | --- | --- | --- | --- |"]
    for name, s in first.items():
        q, qi, pa = s["queue_wait"], s["queue_wait_incl_pending"], s["pending_wait_audio_items"]
        out.append(f"| {name} | {_s(q['p50'])} / {_s(q['p95'])} / {_s(q['p99'])}（{q['n']}） | {_s(qi['p95'])} / {_s(qi['p99'])}（{qi['n']}） | {s['unfinished']['queued_items_at_end']}（{_s(pa['p50'])}） "
                   f"| {_s(s['cut_latency_s']['p50'])} / {_s(s['cut_latency_s']['p95'])}（{'—' if s['cut_unmatched'] is None else s['cut_unmatched']}） | {_s(s['uncut_audio_s']['total'], 0)} | {_s((s['queue_unmatched_ratio'] or 0) * 100, 2)}% |")
    full_col = "执行槽 / 执行器在途全满的时间占比（执行器按在途上限；同时在途最多）" if stage else "执行槽全满的时间占比"
    # 这一列的排队按原算法（S0 口径）判断；S1 起验收用按定义修正的口径（验收表），两者不同（S1 独立审查中 3）
    verdict_col = "达标·原算法（S0 口径；排队 / 接口 / 推送）" if stage else "达标（排队 / 接口 / 推送）"
    out += ["", f"### {title} · 后端与资源", "",
            f"| 级别 | 接口 p95（秒） | 出错请求 | 推送 p95（秒） | {full_col} | 容器 CPU 平均（核） | 处理程序 CPU p95（%，100 = 一个核） | 容器内存最高（MB） | 本机负载最高（1 分钟） | 保护规则本应停止（开始后秒） | {verdict_col} |",
            "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |"]
    for name, s in first.items():
        res, v = s["resources"], s["verdict"]
        full = f"{_s((s['slot_calls_at_limit_ratio'] or 0) * 100, 0)}%"
        if "executor_calls_at_limit_ratio" in s:
            full = f"执行器 {_s((s['executor_calls_at_limit_ratio'] or 0) * 100, 0)}%（上限 {s['executor_max_inflight']}；最多同时 {s['executor_peak_calls']}）"
        out.append(f"| {name} | {_s(s['api_all']['p95'], 3)} | {s['requests'].get('error', 0)} | {_s(s['push_delay']['p95'], 2)} | {full} "
                   f"| {_s((res['cpu_total']['mean'] or 0) / 100, 2)} | {_s(res['cpu_worker']['p95'], 0)} | {_s((res['mem_total_max'] or 0) / 2**20, 0)} | {_s(res['host_loadavg_1m_max'], 1)} "
                   f"| {_s(s['guard_trip_after_start_s'], 0)} | {'是' if v['queue'] else '否'} / {'是' if v['api'] else '否'} / {'是' if v['push'] else '否'} |")
    out += ["", "目标（一级 Plan Q2）：排队等待 p95 ≤ 0.5 秒、p99 ≤ 2 秒（“达标·排队”按含没轮上的口径判断）；接口 p95 ≤ 0.3 秒；推送 p95 ≤ 0.5 秒。", ""]
    if stage:
        out += ["上面三张表的排队等待与“达标·原算法”一列都按原算法（S0 口径）：同一用户几件工作同时等时，把等这个用户自己模型名额的时间也算成了排队，所以偏大。"
                f"{stage} 验收按定义修正的口径，见下方对照表与验收表。", ""]
    if m.get("compare"):
        out += compare(first, stage, REPO / m["compare"], m.get("accept", []), m.get("record", []), levels, REPO / m["compare_prev"] if m.get("compare_prev") else None)
    if m.get("no_collapse"):
        out += no_collapse(levels, m["no_collapse"])
    if m.get("combos"):
        out += combos(m["combos"])
    if m.get("repro"):
        out += repro(m["repro"])
    if m.get("timing"):
        out += timing(m["timing"])
    for ref in m.get("refs") or []:
        out += refs(levels, ref, stage)
    out += ["### 重复性（同一级两次测量）", "", "| 级别 | 指标 | 第一次 | 第二次 | 相差 |", "| --- | --- | --- | --- | --- |"]
    for name, runs in levels.items():
        if len(runs) < 2:
            continue
        a, b = runs[0], runs[1]
        rows = [
            ("排队等待 p50（秒）", a["queue_wait"]["p50"], b["queue_wait"]["p50"]),
            ("排队等待 p95（秒）", a["queue_wait"]["p95"], b["queue_wait"]["p95"]),
            ("含没轮上的排队等待 p95（秒）", a["queue_wait_incl_pending"]["p95"], b["queue_wait_incl_pending"]["p95"]),
            ("第一句字幕 p50（秒，有字幕）", a["first_cue_captions_s"]["p50"], b["first_cue_captions_s"]["p50"]),
            ("第一句字幕 p50（秒，没字幕）", a["first_cue_audio_s"]["p50"], b["first_cue_audio_s"]["p50"]),
            ("接口 p95（秒）", a["api_all"]["p95"], b["api_all"]["p95"]),
            ("容器 CPU 平均（核）", a["resources"]["cpu_total"]["mean"] / 100, b["resources"]["cpu_total"]["mean"] / 100),
            ("模型调用次数", sum(a["model_calls"].values()), sum(b["model_calls"].values())),
        ]
        for label, x, y in rows:
            out.append(f"| {name} | {label} | {_s(x, 2)} | {_s(y, 2)} | {_pct(x, y)} |")
    out += ["", "### 单项 CPU 成本（每项单独施加 60 秒，扣除空闲底数；毫秒 CPU）", "",
            "后端服务、数据库按施加期间的平均；处理程序按从这一项开始到它留下的工作做完多用的 CPU 合计（各项之间等积压清空）；底数都用这一项开始前几秒的读数。"
            "处理程序不参与的几项，处理程序一列的小数值（含负数）是测量误差（处理程序自己的定时工作），合计里按 0 计。"
            "上传声音一项：边传边每 2 秒报一次播放位置（与插件相同，报位置的开销也算在里面），传完报“采集结束”，等这些任务处理完（进入结束状态）；处理程序一列按实际识别了的秒数除，包含处理期间的空转（见表下）。", "",
            "| 项目 | 实际速度（次/秒） | 后端服务 | 处理程序 | 数据库 | 合计 | 处理程序计算时长（秒） | 之后等积压清空（秒） |", "| --- | --- | --- | --- | --- | --- | --- | --- |"]
    seg = cpu.get("upload_unit") == "segment"  # ISS-181 S3 起：上传的是插件切好、压好的段
    names = {"playback": "报播放位置（每次）", "snapshot": "读快照（每次）", "watch": "看字幕时长（每次）", "audio_chunk": "上传声音（插件切好的段；每秒声音：后端服务、数据库按上传的秒数，处理程序按识别了的秒数）" if seg else "上传一包声音（每包 1 秒）",
             "create_cancel": "建任务 + 停止（每次）", "create_upload_cancel": "建任务 + 上传字幕 + 停止（每次）"}
    for key, label in names.items():
        r = cpu[key]
        c = r["cpu_ms_per_request"]
        dr = r.get("drain_after") or {}
        out.append(f"| {label}{'（' + str(r['users']) + (' 人边看边传）' if seg else ' 人各每秒 1 包）') if r.get('users') else ''} | {_s(r['rate_per_s'])} | {_s(c['api'], 2)} | {_s(c['worker'], 2)} | {_s(c['db'], 2)} | {_s(c['total'], 2)} "
                   f"| {_s(r.get('worker_window_s'), 0)} | {_s(dr.get('waited_s'), 0)}{'（超时）' if dr.get('timeout') else ''} |")
    sse = cpu["sse_idle"]["cpu_ms_per_connection_minute"]
    dr = cpu["sse_idle"].get("drain_after") or {}
    out.append(f"| 推送连接（每条每分钟，{cpu['sse_idle']['connections_alive']} 条；底数取在打开连接之前） | — | {_s(sse['api'], 2)} | {_s(sse['worker'], 2)} | {_s(sse['db'], 2)} | {_s(sse['total'], 2)} | — | {_s(dr.get('waited_s'), 0)} |")
    au = cpu["audio_chunk"]
    pi = cpu["pending_idle"]["cpu_ms_per_job_second"]
    names_st = {"completed": "完成", "partial": "部分完成", "failed": "失败", "cancelled": "已停止", None: "未结束"}
    statuses: dict[str, int] = {}
    for v in (au.get("job_statuses") or {}).values():
        k = names_st.get(v["status"], str(v["status"]))
        statuses[k] = statuses.get(k, 0) + 1
    st_txt = "、".join(f"{k} {v} 个" for k, v in statuses.items())
    out += ["", f"上传声音一项：上传 {_s(au['uploaded_s'], 0)} 秒、送去识别并成功 {_s(au['processed_audio_s'], 0)} 秒（被判为静音、没送去识别的不算在内，所以每秒数字偏大）；"
            f"报“采集结束”后任务都已结束：{st_txt}（单项测量登记的视频比实际传的声音长，没传的部分记为缺口，所以是“部分完成”，不是处理失败）。",
            f"有待处理的声音时处理程序的空转（{cpu['pending_idle']['jobs']} 个任务各有超出处理窗口的声音，能处理的已处理完；每个任务每秒，毫秒 CPU）："
            f"处理程序 {_s(pi['worker'], 2)}、数据库 {_s(pi['db'], 2)}、后端服务 {_s(pi['api'], 2)}——与任务数、时长成正比，不是每秒声音的单价"
            f"（模型调用停下后、任务因长时间没有声音自动结束之前量的；量完时仍在进行的任务 {cpu['pending_idle']['jobs_still_active']} 个）。"]
    idle = cpu["idle_cpu_percent"]
    out += ["", f"开头空闲时（100 个等声音的任务，CPU %）：后端服务 {_s(idle['api'])}、处理程序 {_s(idle['worker'])}、数据库 {_s(idle['db'])}、容器合计 {_s(idle['total'])}。",
            f"语音检测：{_s(cpu['vad_cpu_ms_per_audio_second'], 1)} 毫秒 CPU / 每秒声音（{cpu.get('vad_method', '')}）"
            + (f"；第一次测得 {_s(cpu['vad_first_value_discarded'], 1)} 已作废（{cpu['vad_first_value_reason']}）。" if cpu.get("vad_first_value_discarded") else "。"), ""]
    # 300 人（各半）按实测单价换算稳定时的 CPU（核）：只换算后端服务与数据库处理请求的部分，以及处理程序处理声音的部分
    cfg = json.loads((REPO / "tests" / "load" / "load-config.json").read_text())
    big = next(x for x in cfg["levels"] if x["name"] == "mixed-300")
    n_cap = round(big["users"] * big["captions_share"])
    n_audio = big["users"] - n_cap
    c = {k: cpu[k]["cpu_ms_per_request"] for k in names}
    pi_w = cpu["pending_idle"]["cpu_ms_per_job_second"]
    rows = [
        ("没字幕视频上传声音（每人每秒声音，含每 2 秒报位置）：后端服务 + 数据库" if seg else "没字幕视频上传声音（每人每秒 1 包，含每 2 秒报位置）：后端服务 + 数据库", n_audio * 1.0, c["audio_chunk"]["api"] + c["audio_chunk"]["db"]),
        ("没字幕视频的任务有待处理声音时的空转：处理程序 + 数据库（每个任务每秒）", n_audio * 1.0, (pi_w["worker"] or 0) + (pi_w["db"] or 0)),
        ("语音检测（单测的模型成本，每秒声音；S3 起在用户浏览器，后端为 0）" if seg else "语音检测（单测的模型成本，每秒声音）", n_audio * 1.0, cpu["vad_cpu_ms_per_audio_second"]),
        ("推送连接（只算后端服务）", (n_audio + n_cap) / 60, sse["api"]),
    ]
    out += [f"### {big['users']} 人（有字幕 {n_cap} / 没字幕 {n_audio}）按实测单价换算的稳定 CPU（核，不含模型调用排队本身）", "",
            "| 项目 | 每秒次数 | 每次毫秒 | 合计（核） |", "| --- | --- | --- | --- |"]
    for label, rate, ms in rows:
        out.append(f"| {label} | {_s(rate)} | {_s(ms, 2)} | {_s(rate * ms / 1000, 2)} |")
    out += ["", "说明：报播放位置已含在上传声音一行（测的时候每 2 包报一次）。空转一行假设每个没字幕任务时时刻刻都有超出处理窗口的待处理声音"
            "（实测条件：有超出窗口的声音、且没有模型调用），按插件的预读节奏实际只在一部分时间如此，这一行可能偏高也可能偏低；"
            "处理程序处理声音时，除空转与语音检测外的部分（保存识别结果、安排翻译等）没有单独测出，未列入，就这一部分而言换算偏低；"
            "单项表里“上传一包声音”的处理程序一列包含处理期间这些任务的空转（处理受执行槽限制、拖得越久空转越多），不能当作每秒声音的单价。"
            "有字幕视频的建任务、上传字幕平均每人每段视频一次，量很小，未列入。", ""]
    out += ["### 证据目录", ""] + [f"- {name}：" + "、".join(f"`{r['_dir']}`" for r in runs) for name, runs in levels.items()] + [f"- 单项 CPU 成本：`{cpu['_dir']}`", "", END]
    return "\n".join(out)


def compare(first: dict, stage: str, base_manifest: Path, accept: list[str], record: list[str], levels: dict | None = None, prev_manifest: Path | None = None) -> list[str]:
    """S0 → S1 对照（每级第一次测量）与 S1-Q4 验收表；S2 起可多一列上一阶段（prev_manifest）"""
    base, _ = load(base_manifest)
    b0 = {name: runs[0] for name, runs in base.items()}
    # S0 的结果按修正后的排队等待口径重新算一次（只读原始数据，不改 S0 的文件；需 PYTHONPATH=services/backend）
    sys.path.insert(0, str(REPO / "services" / "backend"))
    from analyze import analyze

    for name, s in b0.items():
        b0[name] = s | {k: v for k, v in analyze(REPO / s["_dir"], strict=True).items() if k.endswith("_strict") or k.startswith("queue_wait_strict")}
    prev, pname = {}, None
    if prev_manifest is not None:
        pm = json.loads(prev_manifest.read_text())
        pname = pm.get("stage")
        prev = {name: runs[0] for name, runs in load(prev_manifest)[0].items()}
    if prev:
        out = [f"### S0 → {pname} → {stage} 对照（每级第一次测量）", "", f"| 级别 | 指标 | S0 | {pname} | {stage} |", "| --- | --- | --- | --- | --- |"]
    else:
        out = [f"### S0 → {stage} 对照（每级第一次测量）", "", f"| 级别 | 指标 | S0 | {stage} |", "| --- | --- | --- | --- |"]

    def rows(s):
        k = s["unfinished"]
        return [
            ("按定义修正的排队等待（含没轮上的）p95 / p99（秒）", f"{_s(s['queue_wait_strict_incl_pending']['p95'], 2)} / {_s(s['queue_wait_strict_incl_pending']['p99'], 2)}"),
            ("原算法：含没轮上的排队等待 p95 / p99（秒）", f"{_s(s['queue_wait_incl_pending']['p95'], 2)} / {_s(s['queue_wait_incl_pending']['p99'], 2)}"),
            ("只含轮上的排队等待 p50 / p95（秒）", f"{_s(s['queue_wait']['p50'], 2)} / {_s(s['queue_wait']['p95'], 2)}"),
            ("第一句字幕 p50（秒，有字幕 / 没字幕）", f"{_s(s['first_cue_captions_s']['p50'])} / {_s(s['first_cue_audio_s']['p50'])}"),
            ("结束时没翻完的有字幕任务", f"{k['captions_not_completed']}/{s['captions_users']}"),
            ("一句字幕都没收到的没字幕用户 / 开头就失败的用户", f"{k['audio_users_no_cue']} / {k['users_no_job']}"),
            ("声音上传 → 识别工作项建立 p95（秒）", _s(s["cut_latency_s"]["p95"], 2)),
            ("接口 p95（秒） / 出错请求", f"{_s(s['api_all']['p95'], 3)} / {s['requests'].get('error', 0)}"),
            ("推送 p95（秒） / 推送记录数", f"{_s(s['push_delay']['p95'], 2)} / {s['push_delay']['n']}"),
            ("处理程序 CPU p95（%） / 容器 CPU 平均（核）", f"{_s(s['resources']['cpu_worker']['p95'], 0)} / {_s((s['resources']['cpu_total']['mean'] or 0) / 100, 2)}"),
            ("模型调用次数", str(sum(s["model_calls"].values()))),
        ]

    for name, s in first.items():
        if name not in b0:
            continue
        if prev:
            mid = rows(prev[name]) if name in prev else [(label, "—") for label, _v in rows(s)]
            for (label, new), (_l, old), (_m, p) in zip(rows(s), rows(b0[name]), mid, strict=True):
                out.append(f"| {name} | {label} | {old} | {p} | {new} |")
            continue
        for (label, new), (_l, old) in zip(rows(s), rows(b0[name]), strict=True):
            out.append(f"| {name} | {label} | {old} | {new} |")
    t0 = next(iter(first.values()))["targets"]
    # 验收规则是 S1-Q4（S1 定的排队 / 第一句 / 接口推送标准）；S1、S2 的标题照旧写本阶段名，S3 起写明 S1-Q4（S3 独立审查 M5：S3-Q4 在 S3 Plan 里是别的问题）
    rule = f"{stage}-Q4" if stage in ("S1", "S2") else "S1-Q4"
    out += ["", f"### {rule} 验收（判断：{' / '.join(accept)}；只如实列出、不作验收：{' / '.join(record) or '无'}）", "",
            "规则：① 含没轮上的排队等待（按定义修正的口径，见报告正文“工具口径核对”）p95 ≤ 0.5 秒、p99 ≤ 2 秒；② 有字幕视频第一句字幕 p50 ≤ 这一级有字幕翻译调用用时 p50 + 1 秒；"
            f"③ 接口、推送 p95 在一级 Plan 目标以内（接口 ≤ {t0['api_p95_s']} 秒、推送 ≤ {t0['push_p95_s']} 秒，取自 load-config.json；PLAN-025-v4-S1 修订 3，用户决定），同时列出 S0 作对比。", "",
            f"| 级别 | ① 排队 p95 / p99（秒） | ② 第一句 p50 / 翻译调用 p50 + 1（秒） | ③ 接口 p95 S0 → {stage} | ③ 推送 p95 S0 → {stage} | 通过 |", "| --- | --- | --- | --- | --- | --- |"]
    runs = [(name, i, r) for name in [*accept, *record] for i, r in enumerate((levels or {}).get(name) or [first.get(name)])]
    for name, i, s in runs:
        o = b0.get(name)
        label = name if len((levels or {}).get(name) or []) < 2 else f"{name}（第 {i + 1} 次）"
        if s is None or o is None:
            out.append(f"| {label} | 没有测量结果 | — | — | — | 否 |")
            continue
        t = s["targets"]
        qi = s["queue_wait_strict_incl_pending"]
        ok1 = qi["p95"] is not None and qi["p95"] <= t["queue_p95_s"] and qi["p99"] <= t["queue_p99_s"]
        first_cue, model = s["first_cue_captions_s"]["p50"], (s.get("translate_call_s") or {}).get("p50")
        ok2 = first_cue is not None and model is not None and first_cue <= model + 1
        api_new, api_old, push_new, push_old = s["api_all"]["p95"], o["api_all"]["p95"], s["push_delay"]["p95"], o["push_delay"]["p95"]
        ok3a = api_new is not None and api_new <= t["api_p95_s"]
        ok3b = push_new is not None and push_new <= t["push_p95_s"]
        out.append(f"| {label} | {_s(qi['p95'], 2)} / {_s(qi['p99'], 2)} {'✓' if ok1 else '✗'} | {_s(first_cue, 2)} / {_s(None if model is None else model + 1, 2)} {'✓' if ok2 else '✗'} "
                   f"| {_s(api_old, 3)} → {_s(api_new, 3)} {'✓' if ok3a else '✗'} | {_s(push_old, 2)} → {_s(push_new, 2)} {'✓' if ok3b else '✗'} | {('是' if ok1 and ok2 and ok3a and ok3b else '否') if name in accept else '不作验收（如实列出）'} |")
    out.append("")
    return out


def _gen_lag_p95(d: str) -> float | None:
    """压测工具自己的事件循环延迟（每秒最大）p95：大了说明压测工具自己跟不上，数字不可信（S3 复量发现）"""
    f = REPO / d / "loadgen_loop.jsonl"
    if not f.exists():
        return None
    v = sorted(json.loads(x)["lag_max_s"] for x in f.read_text().splitlines() if x.strip())
    return v[int(0.95 * (len(v) - 1))] if v else None


def refs(levels: dict, ref: dict, stage: str | None) -> list[str]:
    """ISS-181 S3：与同一压测工具量的参照逐级对照（本阶段每次 / 参照每次）"""
    out = [f"### {ref['title']}", "", ref.get("note", ""), "",
           "| 级别 | 测量 | 按定义修正的排队 p95 / p99（秒，含没轮上的） | 第一句字幕 p50（秒，有字幕 / 没字幕） | 没字幕视频字幕晚于播放 | 接口 p95（秒） / 出错请求 | CPU 平均（%：后端 / 处理程序 / 数据库 / 合计） | 结束时仍在排队的工作项 | 压测工具延迟 p95（秒） |",
           "| --- | --- | --- | --- | --- | --- | --- | --- | --- |"]

    def row(name: str, label: str, d: str, s: dict) -> str:
        qi, late, res = s["queue_wait_strict_incl_pending"], s["audio_late_cues"], s["resources"]
        late_txt = "—" if late["late_ratio"] is None else f"{late['late_ratio'] * 100:.0f}%"
        cpu = " / ".join(_s(res[k]["mean"], 0) for k in ("cpu_api", "cpu_worker", "cpu_db", "cpu_total"))
        return (f"| {name} | {label} | {_s(qi['p95'], 2)} / {_s(qi['p99'], 2)} | {_s(s['first_cue_captions_s']['p50'])} / {_s(s['first_cue_audio_s']['p50'])} | {late_txt} "
                f"| {_s(s['api_all']['p95'], 3)} / {s['requests'].get('error', 0)} | {cpu} | {s['unfinished']['queued_items_at_end']} | {_s(_gen_lag_p95(d), 3)} |")

    for name, dirs in ref["levels"].items():
        for i, s in enumerate(levels.get(name) or []):
            out.append(row(name, f"{stage or '本阶段'} 第 {i + 1} 次", s["_dir"], s))
        for i, d in enumerate(dirs):
            out.append(row(name, f"{ref.get('label', '参照')} 第 {i + 1} 次", d, json.loads((REPO / d / "summary.json").read_text())))
    return out + [""]


def no_collapse(levels: dict, names: list[str]) -> list[str]:
    """S2-Q4 ④：200 / 300 人接口不被压垮——日志里没有等连接超时、没有 500（503 = 数据库名额等待超时、0 = 没回答，另列）"""
    out = ["### S2-Q4 ④ 接口不被压垮（每级每次测量）", "",
           "规则：日志里等连接超时 0 次，且没有 500；其余出错（503 数据库名额等待超时、0 没回答）如实列出。排队等数字见上方各表，不作验收。", "",
           "| 级别 | 组合（后端进程 / 处理程序 / PgBouncer） | 日志等连接超时 | 出错请求按状态码 | 接口 p95（秒） | 保护规则停止 | 通过 |", "| --- | --- | --- | --- | --- | --- | --- |"]
    for name in names:
        for i, s in enumerate(levels.get(name) or []):
            st = s.get("stack") or {}
            errs = s.get("error_status") or {}
            ok = s.get("pool_timeouts_in_logs") == 0 and not errs.get("500")
            label = name if len(levels[name]) < 2 else f"{name}（第 {i + 1} 次）"
            err_txt = "、".join(f"{k}：{v}" for k, v in sorted(errs.items())) or "无"
            out.append(f"| {label} | {st.get('api_procs', '—')} / {st.get('workers', '—')} / {'是' if st.get('pgbouncer') else '否'} | {s.get('pool_timeouts_in_logs', '—')} | {err_txt} "
                       f"| {_s(s['api_all']['p95'], 3)} | {s.get('stopped') or '否'} | {'是' if ok else '否'} |")
    return out + [""]


def repro(dirs: dict) -> list[str]:
    """S2-Q4 ①：ISS-184 复现脚本（tests/load/repro_iss184.py）各次的结果对照"""
    res = {name: json.loads((REPO / d / "results.json").read_text()) for name, d in dirs.items()}
    groups = sorted({int(k) for r in res.values() for k in r["preferences_burst"]})
    names = list(res)
    out = ["### S2-Q4 ① ISS-184 复现（同时到达的请求）", "",
           "每格：成功数 / 总数；中位 / 最长用时（秒）。“组合”是这次复现时的后端进程 / 处理程序 / PgBouncer。", "",
           "| 项目 | " + " | ".join(names) + " |", "| --- |" + " --- |" * len(names)]

    def cell(b: dict) -> str:
        return f"{b['status'].get('200', 0)} / {b['n']}；{_s(b['median_s'], 2)} / {_s(b['max_s'], 2)}"

    st = [r.get("stack") or {} for r in res.values()]
    out.append("| 组合 | " + " | ".join(f"{s['api_procs']} / {s['workers']} / {'是' if s['pgbouncer'] else '否'}" if s else "1 / 1 / 否（S0 当时的环境）" for s in st) + " |")
    for g in groups:
        out.append(f"| {g} 个同时读偏好 | " + " | ".join(cell(r["preferences_burst"][str(g)]) for r in res.values()) + " |")
    out.append("| 100 个同时换令牌 | " + " | ".join(cell(r["refresh_burst"]) for r in res.values()) + " |")
    out.append("| 日志里等连接超时（读偏好 / 换令牌） | " + " | ".join(f"{r['preferences_pool_timeouts_in_log']} / {r['refresh_pool_timeouts_in_log']}" for r in res.values()) + " |")
    out += ["", "证据目录：" + "、".join(f"`{d}`" for d in dirs.values()), ""]
    return out


def timing(dirs: dict) -> list[str]:
    """S2 修订 2：接口用时拆分（压测专用用时记录，scripts/load-stack.sh VCO_LOAD_TIMING=1）"""
    out = ["### 接口用时拆分（压测专用用时记录）", "",
           "“压测工具量到”= 从发出请求到收到回答；“后端记下”= 从后端收到请求到开始回答（含等数据库名额、等线程、处理）。"
           "两者之差是请求在路上、排在后端门外（后端事件循环还没接手）的时间，以及压测工具自己没能及时处理的时间。"
           "事件循环延迟：每 0.1 秒醒一次，实际晚了多少，按每秒最大值统计。", ""]
    for name, d in dirs.items():
        s = json.loads((REPO / d / "summary.json").read_text())
        tm = s["timing"]
        cpu = s.get("connections_per_user")
        out += [f"#### {name}", "", f"压测工具的连接：{f'每个模拟用户各用自己的（每人最多 {cpu} 条）' if cpu else '所有模拟用户共用一个连接池'}；接口 p95（压测工具量到）{_s(s['api_all']['p95'], 3)} 秒；"
                f"后端每秒处理请求 {_s(tm.get('server_requests_per_s'), 0)} 个；后端进程 CPU 合计平均 {_s((s['resources']['cpu_api']['mean'] or 0) / 100, 2)} 核、容器 {_s((s['resources']['cpu_total']['mean'] or 0) / 100, 2)} 核；保护规则停止：{s.get('stopped') or '否'}；"
                f"日志里等连接超时 {s.get('pool_timeouts_in_logs', '—')} 次、出错请求按状态码：{'、'.join(f'{k}：{v}' for k, v in sorted((s.get('error_status') or {}).items())) or '无'}。", "",
                "| 项目 | p50 | p95 | 最长 |", "| --- | --- | --- | --- |",
                f"| 后端记下的接口用时（全部接口，秒） | {_s(tm['server_all_s']['p50'], 3)} | {_s(tm['server_all_s']['p95'], 3)} | {_s(tm['server_all_s']['max'], 2)} |",
                f"| 等数据库名额（秒） | {_s(tm['db_wait_s']['p50'], 3)} | {_s(tm['db_wait_s']['p95'], 3)} | {_s(tm['db_wait_s']['max'], 2)} |",
                f"| 后端事件循环延迟（每秒最大，秒） | {_s(tm['api_loop_lag_max_s']['p50'], 3)} | {_s(tm['api_loop_lag_max_s']['p95'], 3)} | {_s(tm['api_loop_lag_max_s']['max'], 2)} |",
                f"| 压测工具事件循环延迟（每秒最大，秒） | {_s(tm['loadgen_loop_lag_max_s']['p50'], 3)} | {_s(tm['loadgen_loop_lag_max_s']['p95'], 3)} | {_s(tm['loadgen_loop_lag_max_s']['max'], 2)} |",
                *_mark_rows(tm.get("client_marks_s")),
                "",
                f"延迟超过 1 秒的秒数占比：后端 {_pct_of(tm['api_loop_lag_over_1s_ratio'])}、压测工具 {_pct_of(tm['loadgen_loop_lag_over_1s_ratio'])}。"
                f"后端每个进程同时借出的线程最多 {tm['api_threads_busy_max']} 个、同时拿走的数据库名额最多 {tm['api_slots_in_use_max']} 个。", "",
                "| 接口 | 压测工具量到 p50 / p95 / 最长（秒） | 后端记下 p50 / p95 / 最长（秒） | 次数 |", "| --- | --- | --- | --- |"]
        for ep, v in tm["by_endpoint"].items():
            c, sv = v["client"], v["server"]
            out.append(f"| {ep} | {_s(c['p50'], 3)} / {_s(c['p95'], 3)} / {_s(c['max'], 2)} | {_s(sv['p50'], 3)} / {_s(sv['p95'], 3)} / {_s(sv['max'], 2)} | {c['n']} |")
        out += ["", f"证据目录：`{d}`", ""]
    return out


def _mark_rows(marks) -> list[str]:
    """压测工具里的几个时刻（从开始发请求算起，全部接口；修订 2 补查第二步起才有）"""
    if not marks:
        return []
    names = [("sent_s", "压测工具：请求头开始发出（之前在找连接 / 新建连接）（秒）"), ("body_s", "压测工具：请求内容发完（秒）"),
             ("head_s", "压测工具：收到回答开头（秒）"), ("connect_s", "压测工具：新建连接用时（只算新建的，秒）")]
    return [f"| {label} | {_s(marks[k]['p50'], 3)} | {_s(marks[k]['p95'], 3)} | {_s(marks[k]['max'], 2)} |" for k, label in names if marks[k]["n"]]


def _pct_of(x) -> str:
    return "—" if x is None else f"{x * 100:.0f}%"


def combos(dirs: dict) -> list[str]:
    """组合选择（PLAN-025-v4-S2 S2.5）：同一级（mixed-100）不同的后端进程数 / 处理程序数 / 是否经 PgBouncer"""
    out = ["### 组合选择（mixed-100，各一次）", "",
           "| 组合 | 后端进程 / 处理程序 / PgBouncer | 排队（含没轮上，修正口径）p95 / p99（秒） | 第一句 p50（秒，有字幕 / 没字幕） | 接口 p95（秒） | 推送 p95（秒） "
           "| 容器 CPU 平均（核） | 后端 / 处理程序 / 数据库 / PgBouncer CPU 平均（%，100 = 一个核） | 数据库连接最多 |",
           "| --- | --- | --- | --- | --- | --- | --- | --- | --- |"]
    for name, d in dirs.items():
        s = json.loads((REPO / d / "summary.json").read_text())
        st, r = s.get("stack") or {}, s["resources"]
        q = s.get("queue_wait_strict_incl_pending") or {}
        pg = (r.get("cpu_pgbouncer") or {}).get("mean")
        out.append(f"| {name} | {st.get('api_procs')} / {st.get('workers')} / {'是' if st.get('pgbouncer') else '否'} | {_s(q.get('p95'), 2)} / {_s(q.get('p99'), 2)} "
                   f"| {_s(s['first_cue_captions_s']['p50'])} / {_s(s['first_cue_audio_s']['p50'])} | {_s(s['api_all']['p95'], 3)} | {_s(s['push_delay']['p95'], 2)} "
                   f"| {_s((r['cpu_total']['mean'] or 0) / 100, 2)} | {_s(r['cpu_api']['mean'], 0)} / {_s(r['cpu_worker']['mean'], 0)} / {_s(r['cpu_db']['mean'], 0)} / {_s(pg, 0)} | {r['db_conns_max']} |")
    out += ["", "证据目录：" + "、".join(f"`{d}`" for d in dirs.values()), ""]
    return out


def main() -> None:
    cmd, report, manifest = sys.argv[1], Path(sys.argv[2]), Path(sys.argv[3])
    text = report.read_text()
    if START not in text or END not in text:
        raise SystemExit(f"报告里没有 {START} … {END} 区块")
    new = text[: text.index(START)] + block(manifest) + text[text.index(END) + len(END) :]
    if cmd == "write":
        report.write_text(new)
        print("已生成压测数字区块")
    elif cmd == "check":
        # 也核对 summary.json 与原始数据一致（独立审查低-6）：重新汇总一次比较（需 PYTHONPATH=services/backend）
        sys.path.insert(0, str(REPO / "services" / "backend"))
        from analyze import analyze

        mm = json.loads(manifest.read_text())
        ref_dirs = [d for ref in mm.get("refs") or [] for dirs in ref["levels"].values() for d in dirs]  # S3 参照也核对
        for dirs in [*mm["levels"].values(), list((mm.get("timing") or {}).values()), ref_dirs]:  # 用时拆分的测量也核对（S2 修订 2）
            for d in dirs:
                again = json.loads(json.dumps(analyze(REPO / d), ensure_ascii=False))
                if again != json.loads((REPO / d / "summary.json").read_text()):
                    print(f"{d} 的 summary.json 与原始数据重新汇总的结果不一致：请重新 analyze")
                    sys.exit(1)
        # 单项 CPU 成本也按保存的采样与各项时间重新计算一次核对（复核低-F）
        from cpucost import costs
        from loadgen import load_config

        cdir = REPO / json.loads(manifest.read_text())["cpu_cost"]
        stored = json.loads((cdir / "cpu_cost.json").read_text())
        again = json.loads(json.dumps(costs(cdir, stored["phases"], load_config()), ensure_ascii=False))
        if any(stored.get(k) != v for k, v in again.items()):
            print(f"{cdir} 的 cpu_cost.json 与按采样重新计算的结果不一致：请 cpucost.py --recost")
            sys.exit(1)
        if new != text:
            print("报告的压测数字区块与证据不一致：请重新 write")
            sys.exit(1)
        print("压测数字区块与证据一致")
    else:
        raise SystemExit("用法：report.py write|check <报告.md> <清单.json>")


if __name__ == "__main__":
    main()
