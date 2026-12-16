"""PLAN-025-v4-S2b 阶段一测量工具：数据库按语句统计（run.py 导出、load-stack / entrypoint 按需打开）、
开销汇总（tests/load/breakdown.py + statement-classes.json）、进程剖析（tests/load/procprofile.py）。压测本身用替身，不起环境。"""

from __future__ import annotations

import csv
import importlib
import json
import os
import subprocess as sp
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

REPO = Path(__file__).resolve().parents[3]
# 故意改坏检验时用环境变量 VCO_SELFCHECK_DIR 指向改坏的副本（不碰原文件）
sys.path.insert(0, os.environ.get("VCO_SELFCHECK_DIR") or str(REPO / "tests" / "load"))
# 压测工具是仓库里的本地文件（tests/load/），不是第三方库：按名字加载（依赖检查 test_b2_env 只看 import 语句）
BD = importlib.import_module("breakdown")
PR = importlib.import_module("procprofile")
RUN = importlib.import_module("run")
CLASSES = BD.load_classes()


def cls(query: str) -> str | None:
    c = BD.classify(query, CLASSES)
    return c["name"] if c else None


# ---------------- 分类（与产品代码里的真实语句对上） ----------------


def test_claim_statements_from_product_code_are_queue():
    """领取工作项、领取任务用产品代码里的原文分类：代码改了写法，这里会提醒分类规则跟着改"""
    engine = importlib.import_module("vco.worker.engine")
    main = importlib.import_module("vco.worker.main")
    import inspect

    # ISS-181 S4：领取任务的语句移到 _claim_row（多返回已等秒数），claim 调用它
    claim_job_sql = next(line for line in inspect.getsource(main._claim_row).splitlines() if "update jobs set lease_owner" in line)
    assert cls(str(engine.CLAIM_SQL)) == "领取工作项"
    assert cls(claim_job_sql.strip().strip('"')) == "领取任务"
    # 数据库把值换成 $1 之后的样子（S2b 试跑里实际导出的）
    assert cls("select w.id, w.profile_id from work_items w join jobs j on j.id = w.job_id where w.status = $1 and (w.not_before is null)") == "领取工作项"


@pytest.mark.parametrize(
    "query,name,group",
    [
        ("select pg_notify($1, $2)", "通知（pg_notify / LISTEN）", "queue_notify"),
        ("LISTEN vco_jobs", "通知（pg_notify / LISTEN）", "queue_notify"),
        ("INSERT INTO work_items (job_id, kind) VALUES ($1, $2)", "建工作项（排队）", "queue_notify"),
        ("UPDATE work_items SET status=$1 WHERE work_items.id = $2", "工作项状态更新", "queue_notify"),
        ("SELECT work_items.id, work_items.job_id FROM work_items WHERE work_items.job_id = $1", "读工作项（安排）", "queue_notify"),
        ("insert into job_events (job_id, event_seq) values ($1, $2)", "任务事件（写）", "events"),
        ("SELECT job_events.id FROM job_events WHERE job_events.job_id = $1", "推送补读事件", "events"),
        ("SELECT jobs.id AS jobs_id, jobs.owner_id AS jobs_owner_id FROM jobs WHERE jobs.id = $1::VARCHAR FOR UPDATE", "读任务并加锁", "jobs"),
        ("select jobs.id from jobs where jobs.id = $1::varchar for no key update", "读任务并加锁", "jobs"),
        ("SELECT jobs.id AS jobs_id FROM jobs WHERE jobs.id = $1::VARCHAR", "读任务", "jobs"),
        ("UPDATE jobs SET playback=$1::JSONB WHERE jobs.id = $2", "报播放位置", "playback"),
        ("UPDATE job_chunks SET stage=$1 WHERE job_chunks.id = $2", "收声音段", "audio"),
        ("copy ( select id from work_items ) to stdout csv header", "压测工具导出（不算）", "tool"),
    ],
)
def test_classes(query, name, group):
    c = BD.classify(query, CLASSES)
    assert (c["name"], c["group"]) == (name, group)


def test_bad_class_file(tmp_path):
    p = tmp_path / "c.json"
    for text in ("{", json.dumps({"classes": []}), json.dumps({"classes": [{"name": "a", "group": "b"}]}), json.dumps({"classes": [{"name": "a", "group": "b", "pattern": "("}]})):
        p.write_text(text)
        with pytest.raises(BD.ClassError):
            BD.load_classes(p)


# ---------------- 汇总 ----------------


def _stmts(d: Path, rows: list[tuple[str, int, float]]) -> None:
    with open(d / "db_statements.csv", "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["queryid", "calls", "total_exec_time", "mean_exec_time", "rows", "shared_blks_hit", "shared_blks_read", "query"])
        for i, (q, calls, ms) in enumerate(rows):
            w.writerow([i, calls, ms, ms / calls, 0, 0, 0, q])


def test_statements_breakdown(tmp_path):
    _stmts(tmp_path, [
        ("select w.id, w.profile_id from work_items w join jobs j on j.id = w.job_id where w.status = $1", 10, 40.0),
        ("select pg_notify($1, $2)", 100, 10.0),
        ("insert into job_events (job_id) values ($1)", 5, 10.0),
        ("UPDATE jobs SET playback=$1 WHERE jobs.id = $2", 20, 20.0),
        ("select something_new from somewhere", 3, 20.0),  # 对不上分类：单独列出
        ("copy ( select 1 ) to stdout", 1, 999.0),  # 压测工具导出：不算进总数
    ])
    st = BD.statements(tmp_path, CLASSES)
    assert st["total_ms"] == 100.0 and st["tool_ms_excluded"] == 999.0
    assert st["groups"]["queue_notify"]["share"] == 0.5
    assert st["queue_notify_with_events"]["share"] == 0.6
    assert st["unmatched"]["statements"] == 1 and st["unmatched"]["share"] == 0.2 and "something_new" in st["unmatched"]["top"][0]["query"]
    assert st["classes"]["领取工作项"]["calls"] == 10 and abs(sum(c["share"] for c in st["classes"].values()) + st["unmatched"]["share"] - 1) < 1e-9


def test_db_cpu_mean_only_measurement_window(tmp_path):
    rows = [{"t": t, "cpu": {"db": v}} for t, v in ((5, 999), (10, 20), (15, 40), (25, 999))]
    (tmp_path / "samples.jsonl").write_text("".join(json.dumps(r) + "\n" for r in rows))
    assert BD.db_cpu_mean(tmp_path, {"started": 10, "ended": 20}) == 30
    assert BD.db_cpu_mean(tmp_path, {"started": 10}) is None


def test_profile_summary(tmp_path):
    (tmp_path / "profile-worker-79.txt").write_text(
        "run (threading.py:975);_save_step (vco/worker/main.py:248);upsert_cue (vco/app/jobs.py:173) 6\n"
        "run (threading.py:975);_save_step (vco/worker/main.py:250);wait (psycopg/connection.py:1) 3\n"
        "run (threading.py:975);claim_item (vco/worker/engine.py:489) 1\n"
        "run (threading.py:975);walk (vco/x.py:10);walk (vco/x.py:12) 2\n"  # 同一函数在一个栈里出现两次（递归）
        "broken line without count\n"
    )
    (tmp_path / "profile-api-82.txt").write_text("handle (vco/api/main.py:1) 2\n")
    p = BD.profile(tmp_path, 8)
    w = p["worker"]
    assert w["samples"] == 12 and w["files"] == 1
    assert w["own"][0] == {"frame": "upsert_cue (vco/app/jobs.py)", "share": 0.5}  # 行号去掉
    incl = {x["frame"]: x["share"] for x in w["inclusive"]}
    assert incl["_save_step (vco/worker/main.py)"] == 0.75 and incl["run (threading.py)"] == 1.0
    assert incl["walk (vco/x.py)"] == round(2 / 12, 4)  # 同一栈里只算一次，不会超过总数
    assert p["api"]["samples"] == 2


def test_breakdown_refuses_invalid_run(tmp_path, monkeypatch, capsys):
    sc = importlib.import_module("selfcheck")
    monkeypatch.setattr(sc, "check_run", lambda *a: {"verdict": sc.INVALID, "findings": [{"text": "压测工具自己卡"}]})
    assert BD.main([str(tmp_path)]) == 1
    assert "压测工具自己卡" in capsys.readouterr().err
    bad = tmp_path / "c.json"
    bad.write_text("{")
    monkeypatch.setattr(BD, "CLASSES", bad)
    load = BD.load_classes
    monkeypatch.setattr(BD, "load_classes", lambda: load(bad))
    assert BD.main([str(tmp_path)]) == 3


# ---------------- run.py：只在打开时清零与导出 ----------------


def _level(tmp_path, monkeypatch, on: bool) -> list[tuple]:
    calls = []
    if on:
        monkeypatch.setenv("VCO_LOAD_STATEMENTS", "1")
    else:
        monkeypatch.delenv("VCO_LOAD_STATEMENTS", raising=False)
    for name, fake in {"provenance": lambda a: {}, "sh": lambda *a, **k: calls.append(a) or "", "dev_health": lambda: {}, "clock_probes": lambda: [],
                       "analyze": lambda out: None, "stack_url": lambda: "http://x"}.items():
        monkeypatch.setattr(RUN, name, fake)
    monkeypatch.setattr(RUN.time, "sleep", lambda _s: None)
    monkeypatch.setattr(RUN.subprocess, "run", lambda cmd, **kw: calls.append(("loadgen",)) or sp.CompletedProcess(cmd, 0, "", ""))
    RUN.level(SimpleNamespace(name="mixed-25", count=3, minutes=None, captions_share=None, video_minutes=None, out=str(tmp_path / ("on" if on else "off")), keep=False))
    return calls


def test_run_statements_only_when_on(tmp_path, monkeypatch):
    off = _level(tmp_path, monkeypatch, False)
    assert not any("pg_stat_statements" in " ".join(map(str, c)) for c in off)  # 不开：与以前一样
    on = _level(tmp_path, monkeypatch, True)
    flat = [" ".join(map(str, c)) for c in on]
    reset = next(i for i, c in enumerate(flat) if "pg_stat_statements_reset" in c)
    loadgen = flat.index("loadgen")
    assert reset < loadgen  # 模拟用户开始之前清零（迁移、建用户不算）
    assert any("db_statements.csv" in c and "pg_stat_statements" in c for c in flat[loadgen:])  # 结束后导出


def test_load_stack_and_entrypoint_switches():
    """默认不开：load-stack.sh 默认 0、剖析权限只在 1 时给；entrypoint 只在 1 时加启动参数、建扩展"""
    stack = (REPO / "scripts" / "load-stack.sh").read_text()
    assert "STATEMENTS=${VCO_LOAD_STATEMENTS:-0}" in stack and "PROFILE=${VCO_LOAD_PROFILE:-0}" in stack
    assert '$([ "$PROFILE" = 1 ] && echo --cap-add SYS_PTRACE)' in stack and '-e VCO_LOAD_STATEMENTS="$STATEMENTS"' in stack
    entry = (REPO / "infra" / "load" / "entrypoint.sh").read_text()
    assert '[ "$STATEMENTS" = 1 ] && PG_EXTRA="-c shared_preload_libraries=pg_stat_statements' in entry
    assert 'if [ "$STATEMENTS" = 1 ]; then' in entry and "create extension if not exists pg_stat_statements" in entry
    for name in ("VCO_LOAD_STATEMENTS", "VCO_LOAD_PROFILE"):
        assert name in RUN.load_env_names()  # 来历文件会记下这两个开关


# ---------------- procprofile.py ----------------


def test_profile_roles_from_process_tree():
    procs = [(1, 0, "/bin/sh /repo/infra/load/entrypoint.sh"), (78, 1, "/venv/bin/python /venv/bin/uvicorn vco.api.main:app --workers 2"),
             (81, 78, "/venv/bin/python -c from multiprocessing.spawn import spawn_main"), (82, 81, "/venv/bin/python -c x"),
             (79, 1, "/venv/bin/python -m vco.worker.main"), (80, 1, "/venv/bin/python -m vco.worker.main"), (90, 1, "postgres: vco vco")]
    assert PR.roles(procs) == {"api": [78, 81, 82], "worker": [79, 80]}


def test_profile_never_fails_the_load_test(tmp_path, monkeypatch):
    monkeypatch.setattr(PR.time, "sleep", lambda _s: None)
    monkeypatch.setattr(PR, "processes", lambda: [])
    assert PR.main([str(tmp_path), "--after", "0"]) == 0
    assert json.loads((tmp_path / "profile.json").read_text())["error"] == "容器里没找到后端或处理程序进程"

    class Failed:
        returncode = 1

        def communicate(self, timeout=None):
            return "", "Permission Denied: try running with --cap-add SYS_PTRACE"

    monkeypatch.setattr(PR, "processes", lambda: [(5, 1, "/venv/bin/python -m vco.worker.main")])
    monkeypatch.setattr(PR, "record", lambda *a: Failed())
    assert PR.main([str(tmp_path), "--after", "0"]) == 0
    p = json.loads((tmp_path / "profile.json").read_text())["processes"]
    assert p == [{"role": "worker", "pid": 5, "ok": False, "error": "Permission Denied: try running with --cap-add SYS_PTRACE"}]

    def no_docker():
        raise FileNotFoundError("docker")

    monkeypatch.setattr(PR, "processes", no_docker)
    assert PR.main([str(tmp_path), "--after", "0"]) == 0
    assert json.loads((tmp_path / "profile.json").read_text())["error"] == "FileNotFoundError"


def test_processes_parses_proc_listing(monkeypatch):
    out = "1 0 /bin/sh entry\n78 1 /venv/bin/uvicorn vco.api.main:app\nbad line\n90 1\n"
    monkeypatch.setattr(PR, "docker", lambda *a, **k: sp.CompletedProcess(a, 0, out, ""))
    assert PR.processes() == [(1, 0, "/bin/sh entry"), (78, 1, "/venv/bin/uvicorn vco.api.main:app"), (90, 1, "")]
    monkeypatch.setattr(PR, "docker", lambda *a, **k: sp.CompletedProcess(a, 1, "", "no"))
    assert PR.processes() == []


def test_profile_record_mode(monkeypatch):
    """默认每次采样短暂暂停被测进程（S2b 实测 300 人时不暂停模式下 py-spy 自己出错）；--nonblocking 只在要求时加"""
    seen = []
    monkeypatch.setattr(PR.subprocess, "Popen", lambda cmd, **kw: seen.append(cmd) or None)
    PR.record("/out", "worker", 5, 120, 50)
    PR.record("/out", "worker", 5, 120, 50, True)
    assert "--nonblocking" not in seen[0] and "--nonblocking" in seen[1]
    assert seen[0][seen[0].index("--pid") + 1] == "5" and "/out/profile-worker-5.txt" in seen[0]


# ---------------- itemsampler.py（S2b D4，查 ISS-186） ----------------


def test_itemsampler_record_and_url(monkeypatch):
    IS = importlib.import_module("itemsampler")
    from decimal import Decimal

    row = IS.record(Decimal("100.5"), [(7, "job_a", "asr", "queued", 1200, Decimal("99.0"), None, 3, 5000, "prof1")],
                    [("job_a", "running", 4000)], [("prof1", 3, None, Decimal("12.5"), Decimal("98.0"))])
    assert row == {"t": 100.5, "items": [[7, "job_a", "asr", "queued", 1200, 99.0, None, 3, 5000, "prof1"]],
                   "jobs": {"job_a": ["running", 4000]}, "budgets": {"prof1": [3, None, 12.5, 98.0]}}
    json.dumps(row)  # 数据库给的 Decimal 都换成了数字，能写成 JSON
    monkeypatch.setenv("VCO_DATABASE_URL", "postgresql+psycopg://vco:x@127.0.0.1:5432/vco")
    assert IS.database_url() == "postgresql://vco:x@127.0.0.1:5432/vco"


def test_run_starts_itemsampler_only_when_on(tmp_path, monkeypatch):
    monkeypatch.delenv("VCO_LOAD_ITEMS", raising=False)
    off = [" ".join(map(str, c)) for c in _level(tmp_path / "a", monkeypatch, False)]
    assert not any("itemsampler.py" in c for c in off)
    monkeypatch.setenv("VCO_LOAD_ITEMS", "1")
    on = [" ".join(map(str, c)) for c in _level(tmp_path / "b", monkeypatch, False)]
    assert on.index(next(c for c in on if "itemsampler.py" in c)) < on.index("loadgen")  # 模拟用户开始之前就在记
    assert "VCO_LOAD_ITEMS" in RUN.load_env_names()


def test_lockwatch_record():
    """S2b C5 等锁记录：数据库给的 Decimal、None 都能写成 JSON；挡着它的进程列成列表"""
    LW = importlib.import_module("lockwatch")
    from decimal import Decimal

    row = LW.record(Decimal("100.123456"), [(11, "Lock", "transactionid", Decimal("0.5"), "SELECT jobs.id FROM jobs WHERE jobs.id = $1 FOR UPDATE", [22])],
                    [(22, "idle in transaction", Decimal("1.25"), "UPDATE jobs SET playback=$1")])
    assert row == {"t": 100.123, "waits": [[11, "Lock", "transactionid", 0.5, "SELECT jobs.id FROM jobs WHERE jobs.id = $1 FOR UPDATE", [22]]],
                   "blockers": {"22": ["idle in transaction", 1.25, "UPDATE jobs SET playback=$1"]}}
    json.dumps(row)
    assert LW.record(1, [(1, "Lock", "tuple", None, "q", None)], [])["waits"][0][5] == []
