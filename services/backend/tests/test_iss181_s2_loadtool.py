"""ISS-181 S2.3（PLAN-025-v4-S2 D6）：压测工具认多进程与 PgBouncer、报告的 S2 表格（用构造的数据测）。"""

from __future__ import annotations

import importlib
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "tests" / "load"))
# 压测工具是仓库里的本地文件（tests/load/），不是第三方库：按名字加载，依赖检查（test_b2_env）只看 import 语句
sampler = importlib.import_module("sampler")
report = importlib.import_module("report")


def test_sampler_groups():
    assert sampler.group("/venv/bin/python3 /venv/bin/uvicorn vco.api.main:app --workers 2") == "api"
    assert sampler.group("/venv/bin/python -m vco.worker.main") == "worker"
    assert sampler.group("postgres: vco vco 127.0.0.1(40712) idle") == "db"
    assert sampler.group("pgbouncer /tmp/pgb/pgbouncer.ini") == "pgbouncer"
    assert sampler.group("/venv/bin/python3 -B -c from multiprocessing.spawn import spawn_main") is None  # 子进程按父进程认（processes）
    assert sampler.GROUPS == ("api", "worker", "db", "pgbouncer")


def test_sampler_children_of_uvicorn_count_as_api(monkeypatch):
    """uvicorn --workers 的子进程（命令行是 multiprocessing 的启动语句）按父进程算作后端；别的 multiprocessing 进程不算"""
    procs = {
        "10": "/venv/bin/uvicorn vco.api.main:app --workers 2",
        "11": "/venv/bin/python3 -B -c from multiprocessing.spawn import spawn_main; spawn_main(tracker_fd=5)",
        "12": "/venv/bin/python3 -B -c from multiprocessing.resource_tracker import main;main(6)",
        "20": "/usr/bin/python3 -c from multiprocessing.spawn import spawn_main",
        "30": "pgbouncer /tmp/pgb/pgbouncer.ini",
    }
    parents = {11: 10, 12: 10, 20: 1}

    class _F:
        def __init__(self, data):
            self.data = data

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def read(self):
            return self.data

    def fake_open(path, mode="r"):
        pid = path.split("/")[2]
        if path.endswith("cmdline"):
            return _F(procs[pid].replace(" ", "\0").encode())
        raise OSError

    monkeypatch.setattr(sampler.os, "listdir", lambda d: [*procs, "self"])
    monkeypatch.setattr("builtins.open", fake_open)
    monkeypatch.setattr(sampler, "parent", lambda pid: parents.get(pid))
    got = {pid: g for pid, (g, _) in sampler.processes().items()}
    assert got == {10: "api", 11: "api", 12: "api", 30: "pgbouncer"}


def _summary(**over):
    s = {"api_all": {"p95": 0.05}, "stopped": None, "stack": {"api_procs": 2, "workers": 2, "pgbouncer": 1}, "pool_timeouts_in_logs": 0, "error_status": {}}
    return s | over


def test_no_collapse_table():
    levels = {
        "mixed-200": [_summary(), _summary(error_status={"503": 3, "0": 1})],
        "mixed-300": [_summary(pool_timeouts_in_logs=2, error_status={"500": 7}, stopped="overload_errors", stack={"api_procs": 3, "workers": 2, "pgbouncer": 0})],
    }
    rows = [r for r in report.no_collapse(levels, ["mixed-200", "mixed-300", "audio-300"]) if r.startswith("| mixed")]
    assert rows[0] == "| mixed-200（第 1 次） | 2 / 2 / 是 | 0 | 无 | 0.050 | 否 | 是 |"
    assert rows[1] == "| mixed-200（第 2 次） | 2 / 2 / 是 | 0 | 0：1、503：3 | 0.050 | 否 | 是 |"  # 503 / 没回答如实列出，不算压垮
    assert rows[2] == "| mixed-300 | 3 / 2 / 否 | 2 | 500：7 | 0.050 | overload_errors | 否 |"
    assert len(rows) == 3  # 没有测量结果的级别不出行


def test_combos_table(tmp_path):
    d = tmp_path / "combo-a"
    d.mkdir()
    s = {
        "stack": {"api_procs": 3, "workers": 2, "pgbouncer": 1},
        "queue_wait_strict_incl_pending": {"p95": 0.31, "p99": 1.2},
        "first_cue_captions_s": {"p50": 5.04},
        "first_cue_audio_s": {"p50": 12.3},
        "api_all": {"p95": 0.0412},
        "push_delay": {"p95": 0.27},
        "resources": {"cpu_total": {"mean": 250.0}, "cpu_api": {"mean": 60.4}, "cpu_worker": {"mean": 120.2}, "cpu_db": {"mean": 50.0}, "cpu_pgbouncer": {"mean": 9.6}, "db_conns_max": 31},
    }
    (d / "summary.json").write_text(json.dumps(s))
    rows = report.combos({"api3-w2-pgb": str(d)})
    assert "| api3-w2-pgb | 3 / 2 / 是 | 0.31 / 1.20 | 5.0 / 12.3 | 0.041 | 0.27 | 2.50 | 60 / 120 / 50 / 10 | 31 |" in rows


def test_entrypoint_has_no_own_defaults():
    """压测组合的默认值只在 scripts/load-stack.sh 定义（Plan D6，审查低-7）：容器启动脚本没传就报错，不另给默认值"""
    import re

    text = (Path(__file__).resolve().parents[3] / "infra" / "load" / "entrypoint.sh").read_text()
    for name in ("VCO_LOAD_API_PROCS", "VCO_LOAD_WORKERS", "VCO_LOAD_PGBOUNCER", "VCO_LOAD_PGB_POOL", "VCO_LOAD_PG_MAX_CONN"):
        assert not re.search(r"\$\{" + name + r":-", text), name
        assert re.search(r"\$\{" + name + r":\?", text), name


def test_timing_summary(tmp_path):
    """S2 修订 2：接口用时拆分——压测工具量到的与后端记下的按接口对上（{job_id} 与 {id} 视为同一个），等名额、两边事件循环延迟"""
    analyze = importlib.import_module("analyze")
    (tmp_path / "api-timing").mkdir()
    srv = [{"t": 1, "first_s": 0.02, "dur_s": 0.02, "status": 200, "m": "GET", "ep": "/me/preferences", "db_wait_s": 0.01},
           {"t": 2, "first_s": 0.04, "dur_s": 9.0, "status": 200, "m": "GET", "ep": "/jobs/{job_id}/events", "db_wait_s": 0.0},
           {"t": 3, "first_s": 0.01, "dur_s": 0.01, "status": 200, "m": "GET", "ep": "/health", "db_wait_s": None}]
    (tmp_path / "api-timing" / "requests-7.jsonl").write_text("".join(json.dumps(r) + "\n" for r in srv))
    (tmp_path / "api-timing" / "loop-7.jsonl").write_text(json.dumps({"t": 1, "lag_max_s": 0.2, "lag_mean_s": 0.1, "threads_busy": 3, "slots_in_use": 2}) + "\n"
                                                           + json.dumps({"t": 2, "lag_max_s": 1.5, "lag_mean_s": 0.5, "threads_busy": 5, "slots_in_use": 1}) + "\n")
    (tmp_path / "loadgen_loop.jsonl").write_text(json.dumps({"t": 1, "lag_max_s": 3.0, "lag_mean_s": 1.0}) + "\n")
    reqs = [{"ep": "GET /me/preferences", "dur": 5.0, "status": 200}, {"ep": "GET /jobs/{id}/events (connect)", "dur": 6.0, "status": 200},
            {"ep": "GET /me/preferences", "dur": 1.0, "status": 0}]  # 没回答的不算
    tm = analyze.timing(tmp_path, reqs)
    assert set(tm["by_endpoint"]) == {"GET /me/preferences", "GET /jobs/{id}/events"}  # 压测工具不请求的 /health 不列
    assert tm["by_endpoint"]["GET /me/preferences"]["client"]["max"] == 5.0
    assert tm["by_endpoint"]["GET /jobs/{id}/events"]["server"]["max"] == 0.04  # 推送按开始回答算，不按整条连接时长
    assert tm["db_wait_s"]["n"] == 2 and tm["api_loop_lag_over_1s_ratio"] == 0.5
    assert (tm["api_threads_busy_max"], tm["api_slots_in_use_max"]) == (5, 2)
    assert tm["server_requests_per_s"] == 1.5  # 3 个请求、第一个到最后一个 2 秒
    assert tm["loadgen_loop_lag_max_s"]["max"] == 3.0 and tm["loadgen_loop_lag_over_1s_ratio"] == 1.0
    assert tm["client_marks_s"] is None  # 压测工具没记各时刻（第一次补查时）就不列
    reqs[0] |= {"sent_s": 4.0, "body_s": 4.1, "head_s": 4.9, "connect_s": 0.01}
    tm = analyze.timing(tmp_path, reqs)
    assert tm["client_marks_s"]["sent_s"]["max"] == 4.0 and tm["client_marks_s"]["head_s"]["n"] == 1
    assert report._mark_rows(tm["client_marks_s"])[0] == "| 压测工具：请求头开始发出（之前在找连接 / 新建连接）（秒） | 4.000 | 4.000 | 4.00 |"


def test_repro_table(tmp_path):
    """ISS-184 复现结果进自动区块（审查中-2），S0 没有组合记录时写明当时的环境"""
    def res(stack, med300):
        r = {"preferences_burst": {"100": {"n": 100, "status": {"200": 60, "500": 40}, "median_s": 30.37, "max_s": 30.47},
                                   "300": {"n": 300, "status": {"200": 300}, "median_s": med300, "max_s": 3.2}},
             "preferences_pool_timeouts_in_log": 80, "refresh_burst": {"n": 100, "status": {"200": 100}, "median_s": 0.24, "max_s": 0.38}, "refresh_pool_timeouts_in_log": 0}
        if stack:
            r["stack"] = stack
        return r

    for name, r in (("a", res(None, 1.088)), ("b", res({"api_procs": 1, "workers": 1, "pgbouncer": 1}, 2.358))):
        (tmp_path / name).mkdir()
        (tmp_path / name / "results.json").write_text(json.dumps(r))
    rows = report.repro({"S0": str(tmp_path / "a"), "S2 经 PgBouncer": str(tmp_path / "b")})
    assert "| 组合 | 1 / 1 / 否（S0 当时的环境） | 1 / 1 / 是 |" in rows
    assert "| 100 个同时读偏好 | 60 / 100；30.37 / 30.47 | 60 / 100；30.37 / 30.47 |" in rows
    assert "| 300 个同时读偏好 | 300 / 300；1.09 / 3.20 | 300 / 300；2.36 / 3.20 |" in rows
    assert "| 日志里等连接超时（读偏好 / 换令牌） | 80 / 0 | 80 / 0 |" in rows


def test_tracer_marks():
    """压测工具记一个请求的几个时刻（相对开始发请求）：没新建连接时不记连接用时"""
    loadgen = importlib.import_module("loadgen")
    tr = loadgen.Tracer()
    tr.at = {"http11.send_request_headers.started": 12.5, "http11.send_request_body.complete": 12.75, "http11.receive_response_headers.complete": 13.0}
    assert tr.marks(10.0) == {"sent_s": 2.5, "body_s": 2.75, "head_s": 3.0}
    tr.at |= {"connection.connect_tcp.started": 11.0, "connection.connect_tcp.complete": 11.5}
    assert tr.marks(10.0)["connect_s"] == 0.5
