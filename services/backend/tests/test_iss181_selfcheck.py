"""PLAN-026-v2：压测结果自检（tests/load/selfcheck.py），用造出来的结果目录测 K1–K6、界线与登记文件、只读。

真实结果目录在 docs/m8（不进 Git），这里不依赖它们；对 S0 / S2 / S3 真实结果的试跑见 docs/m8/PLAN-026/trial。
故意改坏检验时用环境变量 VCO_SELFCHECK_DIR 指向改坏的副本（不碰原文件）。
"""

from __future__ import annotations

import hashlib
import importlib
import json
import os
import sys
from pathlib import Path

import pytest

LOAD = Path(os.environ.get("VCO_SELFCHECK_DIR") or Path(__file__).resolve().parents[3] / "tests" / "load")
sys.path.insert(0, str(LOAD))
# 压测工具是仓库里的本地文件（tests/load/），不是第三方库：按名字加载
SC = importlib.import_module("selfcheck")

T0 = 1_800_000_000.0
CFG = SC.load_config()
EMPTY_REG = {"runs": [], "versions": []}
CPUS = SC.container_cpus()


@pytest.fixture(autouse=True)
def _no_docker(monkeypatch, request):
    """测试不真的去问 Docker 镜像编号（本机 Docker 偶尔连续半分钟按名字查不到，会让测试变慢或前后两次结果不同；第二次复核中-1）；
    只有专门测查镜像的那条用真函数"""
    if not request.node.name.startswith("test_load_image"):
        monkeypatch.setattr(importlib.import_module("run"), "load_image", lambda: "sha256:test")


def _jsonl(path: Path, rows) -> None:
    path.write_text("".join(json.dumps(r) + "\n" for r in rows))


def make_run(root: Path, name: str = "mixed-2-x", *, lag: float | None = 0.002, requests=None, meta=None, summary=True) -> Path:
    """最小的一级测量结果目录（现在的 analyze 能算），summary.json 用现在的方法算好"""
    d = root / name
    d.mkdir(parents=True)
    m = {"complete": True, "level": "mixed-2", "users": 2, "captions_share": 0.5, "minutes": 1, "video_minutes": {"short": [1, 2], "long": [3, 4], "long_share": 0},
         "started": T0, "stopped": None, "connections_per_user": 6, "ended": T0 + 60}
    m.update(meta or {})
    (d / "meta.json").write_text(json.dumps(m))
    (d / "clock.json").write_text(json.dumps({"probes": [[T0 - 1, T0 - 0.5, T0]] * 3}))
    (d / "users.json").write_text("[]")
    for f in ("users.jsonl", "calls.jsonl", "events.jsonl", "samples.jsonl"):
        (d / f).write_text("")
    reqs = requests if requests is not None else [{"t": T0 + 1 + i, "dur": 0.01, "ep": "POST /auth/refresh", "status": 200, "user": 1} for i in range(1000)]
    _jsonl(d / "requests.jsonl", reqs)
    if lag is not None:
        _jsonl(d / "loadgen_loop.jsonl", [{"t": T0 + i, "lag_max_s": lag, "lag_mean_s": lag / 2} for i in range(20)])
    (d / "db_jobs.csv").write_text("id,owner_id,status,source_path,created\n")
    (d / "db_events.csv").write_text("job_id,event_seq,type,created\n")
    (d / "db_items.csv").write_text("id,job_id,kind,segment_id,sentences,created,not_before,status,lease_expires\n")
    (d / "db_segments.csv").write_text("id,job_id,epoch,start_frame,end_frame\n")
    (d / "db_cues.csv").write_text("owner_id,cue_id,text\n")
    if summary:
        (d / "summary.json").write_text(json.dumps(SC.recompute(d, "level"), ensure_ascii=False))
    return d


def check(d: Path, reg=None, cfg=None) -> dict:
    return SC.check_run(d, cfg or CFG, reg or EMPTY_REG, CPUS)


def checks(r: dict, verdict: str) -> set[str]:
    return {f["check"] for f in r["findings"] if f["verdict"] == verdict}


# ---------------- 有效 ----------------


def test_valid_run(tmp_path):
    r = check(make_run(tmp_path))
    assert (r["verdict"], r["content"], r["record"]) == (SC.VALID, SC.VALID, SC.VALID)
    assert r["findings"] == []
    assert any("没有来历记录" in n for n in r["notes"])
    assert r["numbers"]["tool_lag_p95_s"] == 0.002


# ---------------- K1 跑完整了 ----------------


def test_k1_incomplete(tmp_path):
    r = check(make_run(tmp_path, meta={"complete": False}))
    assert r["verdict"] == SC.INVALID and "K1" in checks(r, SC.INVALID)
    assert any("K4、K5 不查" in n for n in r["notes"])


def test_k1_missing_file(tmp_path):
    d = make_run(tmp_path)
    (d / "db_items.csv").unlink()
    r = check(d)
    assert r["verdict"] == SC.INVALID
    assert any("缺文件：db_items.csv" in f["text"] for f in r["findings"])


def test_k1_half_written_line(tmp_path):
    d = make_run(tmp_path)
    with open(d / "requests.jsonl", "a") as f:
        f.write('{"t": 1, "dur"')
    r = check(d)
    assert r["verdict"] == SC.INVALID
    assert any("requests.jsonl 第 1001 行读不出" in f["text"] for f in r["findings"])


def test_k1_bad_meta(tmp_path):
    d = make_run(tmp_path)
    (d / "meta.json").write_text("{")
    r = check(d)
    assert r["verdict"] == SC.INVALID and r["findings"][0]["text"] == "meta.json 读不出"


def test_k1_duration(tmp_path):
    tol = CFG["duration_tolerance_s"]
    r = check(make_run(tmp_path, "long", meta={"ended": T0 + 60 + tol + 1}))
    assert r["verdict"] == SC.INVALID and "K1" in checks(r, SC.INVALID)
    assert check(make_run(tmp_path, "edge", meta={"ended": T0 + 60 + tol}))["verdict"] == SC.VALID
    # 按保护规则停止的不查时长
    r = check(make_run(tmp_path, "stopped", meta={"ended": T0 + 10, "stopped": "overload_audio"}))
    assert r["verdict"] == SC.VALID and any("不查时长" in n for n in r["notes"])
    r = check(make_run(tmp_path, "noend", meta={"ended": None}, summary=False))
    assert r["verdict"] == SC.INVALID


# ---------------- K2 压测工具自己没卡 ----------------


def test_k2_tool_lag(tmp_path):
    lim = CFG["tool_lag_p95_max_s"]
    r = check(make_run(tmp_path, "slow", lag=lim + 0.001))
    assert r["verdict"] == SC.INVALID and checks(r, SC.INVALID) == {"K2"}
    assert check(make_run(tmp_path, "edge", lag=lim))["verdict"] == SC.VALID
    r = check(make_run(tmp_path, "none", lag=None))
    assert r["verdict"] == SC.UNKNOWN and checks(r, SC.UNKNOWN) == {"K2"}


def test_k2_uses_report_function(tmp_path, monkeypatch):
    """工具延迟 p95 用 report._gen_lag_p95（S3 报告压测区块同一个函数），不另写一份"""
    report = importlib.import_module("report")  # 本地文件按名字加载（依赖检查 test_b2_env 只看 import 语句）

    d = make_run(tmp_path)
    monkeypatch.setattr(report, "_gen_lag_p95", lambda _d: 9.0)
    r = check(d)
    assert r["numbers"]["tool_lag_p95_s"] == 9.0 and r["verdict"] == SC.INVALID


# ---------------- K3 连接被断开 ----------------


def _reqs(ok: int, bad: dict[str, int]):
    rows = [{"t": T0 + 1, "dur": 0.01, "ep": "POST /jobs/{id}/playback", "status": 200, "user": 1} for _ in range(ok)]
    for err, n in bad.items():
        rows += [{"t": T0 + 2, "dur": 5.0, "ep": "POST /jobs/{id}/playback", "status": 0, "user": 1} | ({} if err == "未记录" else {"err": err}) for _ in range(n)]
    return rows


def test_k3_disconnects(tmp_path):
    r = check(make_run(tmp_path, "cut", requests=_reqs(998, {"RemoteProtocolError": 2})))  # 0.2% > 0.1%
    assert r["verdict"] == SC.INVALID and checks(r, SC.INVALID) == {"K3"}
    r = check(make_run(tmp_path, "edge", requests=_reqs(999, {"RemoteProtocolError": 1})))  # 0.1%，在界线以内
    assert r["verdict"] == SC.VALID and any("工具一侧的连接问题 1 / 1000" in n for n in r["notes"])
    # 修订 2：压测工具自己的连接用完（PoolTimeout）一起算
    r = check(make_run(tmp_path, "pool", requests=_reqs(998, {"RemoteProtocolError": 1, "PoolTimeout": 1})))
    assert r["verdict"] == SC.INVALID and r["numbers"]["disconnected"] == 2


def test_k3_backend_no_reply_only_listed(tmp_path):
    """修订 1：后端超时、拒绝连接等只列数字、不判作废；没记错误种类的写明分不出"""
    r = check(make_run(tmp_path, "slow-backend", requests=_reqs(800, {"ReadTimeout": 150, "ConnectError": 50})))
    assert r["verdict"] == SC.VALID and r["numbers"]["disconnected"] == 0
    assert any("后端没回答的请求 200 / 1000" in n and "不判作废" in n for n in r["notes"])
    r = check(make_run(tmp_path, "old-tool", requests=_reqs(800, {"未记录": 200})))
    assert r["verdict"] == SC.VALID and any("分不出是工具还是后端" in n for n in r["notes"])


# ---------------- K4 汇总是用现在的方法算的 ----------------


def test_k4_stale_summary(tmp_path):
    d = make_run(tmp_path)
    s = json.loads((d / "summary.json").read_text())
    s["queue_wait"]["n"] = 7
    s["old_field"] = 1
    (d / "summary.json").write_text(json.dumps(s))
    r = check(d)
    assert r["verdict"] == SC.STALE and checks(r, SC.STALE) == {"K4"}
    text = next(f["text"] for f in r["findings"] if f["check"] == "K4")
    assert "old_field" in text and "queue_wait.n" in text


def test_k4_recompute_failure(tmp_path, monkeypatch):
    d = make_run(tmp_path)

    def boom(*_a):
        raise KeyError("x")

    monkeypatch.setattr(SC, "recompute", boom)
    r = check(d)
    assert r["verdict"] == SC.UNKNOWN and checks(r, SC.UNKNOWN) == {"K4"}


# ---------------- K5 单位与口径 ----------------


def _with_summary(tmp_path, monkeypatch, name, change):
    d = make_run(tmp_path, name)
    s = json.loads((d / "summary.json").read_text())
    change(s)
    (d / "summary.json").write_text(json.dumps(s))
    monkeypatch.setattr(SC, "recompute", lambda *_a: json.loads(json.dumps(s)))
    return check(d)


def _dist(p50, p95, p99, mx, n=10):
    return {"n": n, "p50": p50, "p95": p95, "p99": p99, "max": mx}


@pytest.mark.parametrize(
    "name,change",
    [
        ("negative", lambda s: s.__setitem__("cut_latency_s", _dist(-3.0, 0.1, 0.2, 0.3))),  # S3 旧口径的负数
        ("too-long", lambda s: s.__setitem__("first_cue_audio_s", _dist(1.0, 2.0, 3.0, 60 + CFG["span_slack_s"] + 1))),  # 比这一轮还长（单位错）
        ("ratio", lambda s: s.__setitem__("queue_unmatched_ratio", 1.5)),
        ("cpu", lambda s: s.setdefault("resources", {}).__setitem__("cpu_total", _dist(1, 2, 3, CPUS * 100 * (1 + CFG["cpu_tolerance_ratio"]) + 1) | {"mean": 1})),
        ("order", lambda s: s.__setitem__("api_all", _dist(0.5, 0.2, 0.3, 0.4))),
    ],
)
def test_k5_implausible(tmp_path, monkeypatch, name, change):
    r = _with_summary(tmp_path, monkeypatch, name, change)
    assert r["verdict"] == SC.INVALID and checks(r, SC.INVALID) == {"K5"}, r["findings"]


def test_k5_edges_are_fine(tmp_path, monkeypatch):
    def change(s):
        s["first_cue_audio_s"] = _dist(0.0, 1.0, 2.0, 60 + CFG["span_slack_s"])
        s["queue_unmatched_ratio"] = 1.0
        s.setdefault("resources", {})["cpu_total"] = _dist(0, 1, 2, CPUS * 100 * (1 + CFG["cpu_tolerance_ratio"])) | {"mean": 1}

    assert _with_summary(tmp_path, monkeypatch, "edges", change)["verdict"] == SC.VALID


def make_cost(root: Path, name: str, *, segments: bool, unit: str | None, uploaded_s, negative: bool = False) -> Path:
    d = root / name
    d.mkdir()
    (d / "meta.json").write_text(json.dumps({"complete": True, "level": SC.CPU_COST, "started": T0}))
    ph = {"name": "audio_chunk", "t0": T0, "t1": T0 + 60, "ok": 10, "uploaded_s": uploaded_s} | ({"upload_unit": unit} if unit else {})
    cost = {"idle_cpu_percent": {"api": 1.0}, "playback": {"cpu_ms_per_request": {"api": 3.0, "db": -0.02 if negative else 0.1, "worker": 0.0, "total": 3.1}},
            "phases": [ph]} | ({"upload_unit": unit} if unit else {})
    (d / "cpu_cost.json").write_text(json.dumps(cost))
    (d / "samples.jsonl").write_text("")
    ep = SC.SEGMENT_EP if segments else "POST /jobs/{id}/audio-chunks"
    _jsonl(d / "requests.jsonl", [{"t": T0 + 1, "dur": 0.01, "ep": ep, "status": 200, "user": 1}])
    return d


def test_k5_cpu_cost_unit(tmp_path, monkeypatch):
    """按段上传的轮次，单项成本“上传声音”必须按每秒声音算（S3 复量发现按请求数除、偏大约 4 倍）"""
    monkeypatch.setattr(SC, "recompute", lambda d, _k: json.loads((d / "cpu_cost.json").read_text()))
    r = check(make_cost(tmp_path, "per-request", segments=True, unit=None, uploaded_s=None))
    assert r["verdict"] == SC.INVALID and checks(r, SC.INVALID) == {"K5"}
    r = check(make_cost(tmp_path, "zero", segments=True, unit="segment", uploaded_s=0))
    assert r["verdict"] == SC.INVALID
    r = check(make_cost(tmp_path, "ok", segments=True, unit="segment", uploaded_s=42.0, negative=True))
    assert r["verdict"] == SC.VALID
    assert any("playback.cpu_ms_per_request.db" in n and "不可信" in n for n in r["notes"])  # 负数只提醒
    assert any("K2 不适用" in n for n in r["notes"])
    assert check(make_cost(tmp_path, "old-way", segments=False, unit=None, uploaded_s=None))["verdict"] == SC.VALID  # 旧方式每秒一包，不查


# ---------------- K6 来历 ----------------


def test_k6_registry_by_level_and_started(tmp_path):
    d = make_run(tmp_path, "renamed-later")  # 目录名随便改，按 level + started 认
    reg = {"runs": [{"level": "mixed-2", "started": T0, "reason": "数据看不出的作废"}], "versions": []}
    r = check(d, reg)
    assert (r["verdict"], r["content"], r["record"]) == (SC.INVALID, SC.VALID, SC.INVALID)
    assert next(f for f in r["findings"] if f["check"] == "K6")["by"] == SC.BY_RECORD
    assert check(d, {"runs": [{"level": "mixed-2", "started": T0 + 1, "reason": "别的"}], "versions": []})["verdict"] == SC.VALID
    assert check(d, {"runs": [{"level": "mixed-3", "started": T0, "reason": "别的"}], "versions": []})["verdict"] == SC.VALID


def test_k6_provenance(tmp_path):
    d = make_run(tmp_path)
    prov = {"product_commit": "abc123def4567890", "dirty": True, "diff_sha256": "d" * 64, "tool_files_sha256": {"tests/load/loadgen.py": "1" * 64}}
    (d / "provenance.json").write_text(json.dumps(prov))
    r = check(d)
    assert r["verdict"] == SC.VALID and any("abc123def456" in n and "有没提交的改动" in n for n in r["notes"])
    bad = {"runs": [], "versions": [{"tool_files_sha256": prov["tool_files_sha256"], "reason": "这一版工具自己卡"}]}
    r = check(d, bad)
    assert r["verdict"] == SC.INVALID and r["record"] == SC.INVALID
    both = {"runs": [], "versions": [{"product_commit": "abc123def4567890", "diff_sha256": "e" * 64, "reason": "写出的字段要全部相同"}]}
    assert check(d, both)["verdict"] == SC.VALID
    (d / "provenance.json").write_text("[")
    assert check(d)["verdict"] == SC.UNKNOWN


# ---------------- 界线文件、作废登记、核数 ----------------


def test_repo_config_and_registry():
    """仓库里的界线按 Q2（用户 2026-11-08 确认）；作废登记是 S3 的 11 轮"""
    assert (CFG["tool_lag_p95_max_s"], CFG["disconnect_ratio_max"], CFG["disconnect_errors"]) == (0.1, 0.001, ["RemoteProtocolError", "PoolTimeout"])
    reg = SC.load_registry()
    assert len(reg["runs"]) == 11 and reg["versions"] == []
    assert len({(r["level"], r["started"]) for r in reg["runs"]}) == 11


@pytest.mark.parametrize(
    "text",
    ["", "{", json.dumps({**CFG, "tool_lag_p95_max_s": -1}), json.dumps({**CFG, "disconnect_ratio_max": "0.1"}), json.dumps({**CFG, "level_files": []}),
     json.dumps({k: v for k, v in CFG.items() if k != "span_slack_s"}), json.dumps({**CFG, "disconnect_errors": [""]})],
)
def test_bad_config(tmp_path, text):
    p = tmp_path / "c.json"
    p.write_text(text)
    with pytest.raises(SC.ConfigError):
        SC.load_config(p)


def test_bad_registry(tmp_path):
    p = tmp_path / "r.json"
    p.write_text(json.dumps({"runs": [{"level": "a", "started": 1, "reason": "x"}, {"level": "b", "reason": "y"}], "versions": []}))
    with pytest.raises(SC.ConfigError, match="runs 第 2 项"):
        SC.load_registry(p)
    p.write_text(json.dumps({"runs": [], "versions": [{"reason": "只有原因"}]}))
    with pytest.raises(SC.ConfigError, match="versions 第 1 项"):
        SC.load_registry(p)
    p.write_text(json.dumps({"runs": []}))
    with pytest.raises(SC.ConfigError):
        SC.load_registry(p)


def test_container_cpus(tmp_path):
    p = tmp_path / "s.sh"
    p.write_text("NAME=x\nCPUS=6   # 说明\n")
    assert SC.container_cpus(p) == 6
    p.write_text("NAME=x\n")
    with pytest.raises(SC.ConfigError):
        SC.container_cpus(p)


def test_main_refuses_bad_config(tmp_path, monkeypatch, capsys):
    bad = tmp_path / "c.json"
    bad.write_text("{")
    monkeypatch.setattr(SC, "CONFIG", bad)
    load_config = SC.load_config
    monkeypatch.setattr(SC, "load_config", lambda: load_config(bad))
    assert SC.main([str(make_run(tmp_path))]) == 3
    assert "不检查" in capsys.readouterr().err


# ---------------- 整体：目录、退出码、只读 ----------------


def _digest(root: Path) -> dict[str, str]:
    return {str(p.relative_to(root)): hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(root.rglob("*")) if p.is_file()}


def test_main_exit_codes_and_read_only(tmp_path):
    runs = tmp_path / "runs"
    make_run(runs, "a")
    (runs / "notes").mkdir()  # 不是压测结果
    (runs / "series.sh").write_text("")
    before = _digest(runs)
    out = tmp_path / "out.json"
    assert SC.main([str(runs), "--out", str(out)]) == 0
    assert _digest(runs) == before  # 只读：结果目录里一个字节都没变、没多文件
    res = json.loads(out.read_text())
    assert res["counts"][SC.VALID] == 1 and len(res["skipped"]) == 1 and "不是压测结果" in res["skipped"][0]
    make_run(runs, "b", lag=None)
    assert SC.main([str(runs)]) == 2  # 有无法判断、没有作废
    make_run(runs, "c", lag=1.0)
    assert SC.main([str(runs)]) == 1  # 有作废
    assert SC.main([str(tmp_path / "nowhere")]) == 2


# ---------------- run.py 每轮写来历 provenance.json（Q1 = A） ----------------


def _run_module():
    return importlib.import_module("run")


def _sha(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()


def test_run_provenance_fields():
    import subprocess
    from types import SimpleNamespace

    run = _run_module()
    args = SimpleNamespace(name="mixed-25", count=3, minutes=2.0, captions_share=None, video_minutes=None)
    p = run.provenance(args)
    repo = Path(run.REPO)
    head = subprocess.run(["git", "-C", str(repo), "rev-parse", "HEAD"], capture_output=True, text=True).stdout.strip()
    assert p["product_commit"] == head
    assert p["dirty"] == bool(p["dirty_files"])
    assert (p["diff_sha256"] is None) == (not p["dirty"])
    tools = p["tool_files_sha256"]
    assert tools["scripts/load-stack.sh"] == _sha(repo / "scripts" / "load-stack.sh")
    assert tools["tests/load/loadgen.py"] == _sha(repo / "tests" / "load" / "loadgen.py")
    assert not {"tests/load/selfcheck.py", "tests/load/invalid-runs.json", "tests/load/selfcheck-config.json"} & set(tools)  # 自检与登记不算压测工具
    assert all(not k.startswith("tests/load/__pycache__") for k in tools)
    assert p["args"] == {"name": "mixed-25", "count": 3, "minutes": 2.0, "captions_share": None, "video_minutes": None}
    q = run.provenance(args)
    assert {k: v for k, v in q.items() if k != "written_at"} == {k: v for k, v in p.items() if k != "written_at"}  # 同样的代码两次一样


def test_run_provenance_dirty_parsing_and_no_git(monkeypatch):
    from types import SimpleNamespace

    run = _run_module()
    status = " M services/a.py\0R  apps/new.ts\0apps/old.ts\0?? tests/load/中文 名.txt\0"
    monkeypatch.setattr(run, "_git", lambda *a: status.encode() if a[0] == "status" else (b"diff" if a[0] == "diff" else b"abc\n"))
    p = run.provenance(SimpleNamespace(name="x"))
    assert p["dirty_files"] == ["services/a.py", "apps/new.ts", "tests/load/中文 名.txt"] and p["dirty"] is True
    assert len(p["diff_sha256"]) == 64 and p["product_commit"] == "abc"
    monkeypatch.setattr(run, "_git", lambda *a: None)  # 没有 git：记 null，不让压测失败
    p = run.provenance(SimpleNamespace(name="x"))
    assert (p["product_commit"], p["dirty"], p["dirty_files"], p["diff_sha256"]) == (None, None, None, None)


def test_selfcheck_reads_run_provenance(tmp_path):
    from types import SimpleNamespace

    run = _run_module()
    d = make_run(tmp_path)
    p = run.provenance(SimpleNamespace(name="mixed-2"))
    (d / "provenance.json").write_text(json.dumps(p))
    r = check(d)
    assert r["verdict"] == SC.VALID and any(str(p["product_commit"])[:12] in n for n in r["notes"])
    reg = {"runs": [], "versions": [{"tool_files_sha256": p["tool_files_sha256"], "reason": "这一版工具作废"}]}
    assert check(d, reg)["verdict"] == SC.INVALID


def test_run_provenance_git_calls(monkeypatch):
    """查改动时要算上没加入 Git 的新文件，并排除自检与作废登记（它们会随时补充，不算工具变了）"""
    from types import SimpleNamespace

    run = _run_module()
    seen = []
    monkeypatch.setattr(run, "_git", lambda *a: seen.append(a) or (b" M services/a.py\0" if a[0] == "status" else b""))
    run.provenance(SimpleNamespace(name="x"))
    status = next(a for a in seen if a[0] == "status")
    assert "--untracked-files=all" in status and "-z" in status
    for n in ("selfcheck.py", "selfcheck-config.json", "invalid-runs.json"):
        assert f":(exclude)tests/load/{n}" in status
    diff = next(a for a in seen if a[0] == "diff")  # 改动指纹不受本机 git 设置影响（审查低-5）
    assert {"--no-ext-diff", "--no-textconv", "--no-color", "--binary"} <= set(diff)
    assert all(f":(exclude)tests/load/{n}" in diff for n in ("selfcheck.py", "invalid-runs.json"))


def test_run_provenance_digest_covers_untracked_content(tmp_path, monkeypatch):
    from types import SimpleNamespace

    run = _run_module()
    monkeypatch.setattr(run, "REPO", tmp_path)
    monkeypatch.setattr(run, "_git", lambda *a: b"?? services/new.py\0" if a[0] == "status" else (b"" if a[0] == "diff" else b"abc\n"))
    (tmp_path / "services").mkdir()
    (tmp_path / "services" / "new.py").write_text("a = 1\n")
    monkeypatch.setattr(run, "tool_files", lambda: [])
    one = run.provenance(SimpleNamespace(name="x"))["diff_sha256"]
    (tmp_path / "services" / "new.py").write_text("a = 2\n")
    assert run.provenance(SimpleNamespace(name="x"))["diff_sha256"] != one  # 新文件内容不同，指纹就不同



# ---------------- 修订 2 与审查后的修复 ----------------


def test_run_provenance_settings_image_samples(tmp_path, monkeypatch):
    run = _run_module()
    from types import SimpleNamespace

    monkeypatch.setenv("VCO_DB_POOL_SIZE", "7")
    monkeypatch.setenv("VCO_LOAD_SECRET_KEY", "x")  # 名字里带密钥字样的不记
    monkeypatch.setenv("VCO_OTHER_THING", "1")
    env = run.load_env()
    assert env["VCO_DB_POOL_SIZE"] == "7" and "VCO_LOAD_SECRET_KEY" not in env and "VCO_OTHER_THING" not in env
    p = run.provenance(SimpleNamespace(name="x", quick=True))
    assert p["load_env"]["VCO_DB_POOL_SIZE"] == "7" and p["args"] == {"name": "x", "quick": True}
    assert set(p["samples"]) == set(run.samples()) and "load_image" in p  # 样本清单来自 load-config.json
    # 样本按内容算指纹；不存在为 None
    here = tmp_path / "load"
    here.mkdir()
    (tmp_path / "seg").mkdir()
    (tmp_path / "seg" / "a.ogg").write_bytes(b"1")
    (tmp_path / "c.json").write_text("[]")
    (here / "load-config.json").write_text(json.dumps({"samples": {"captions": "c.json", "audio": ["missing.wav"], "segments": "seg"}}))
    monkeypatch.setattr(run, "HERE", here)
    monkeypatch.setattr(run, "REPO", tmp_path)
    one = run.samples()
    assert one["missing.wav"] is None and len(one["c.json"]) == 64 and len(one["seg"]) == 64
    (tmp_path / "seg" / "a.ogg").write_bytes(b"2")
    assert run.samples()["seg"] != one["seg"]
    # 工具文件：跳过以“.”开头的文件（如 .DS_Store）与自检、登记
    for n in ("loadgen.py", ".DS_Store", "selfcheck.py", "invalid-runs.json"):
        (here / n).write_text("x")
    names = [f.name for f in run.tool_files()]
    assert "loadgen.py" in names and ".DS_Store" not in names and "selfcheck.py" not in names and "invalid-runs.json" not in names


def test_cpucost_uses_same_provenance():
    """单项成本测量也写来历，用的是 run.py 同一个函数（不另写一份，修订 2）"""
    run = _run_module()
    cpucost = importlib.import_module("cpucost")
    assert cpucost.provenance is run.provenance


def _cost_dir(root: Path) -> Path:
    """能被 cpucost.costs 算的最小单项成本结果：空闲一段 + 报播放位置一段，每秒一个采样"""
    d = root / "cost"
    d.mkdir()
    rows = [{"t": T0 + i, "cpu": {"api": 1.0 + (i > 60) * 20, "worker": 5.0, "db": 2.0 + (i > 60) * 3, "pgbouncer": 0.0, "total": 8.0}, "audio_used": 0} for i in range(200)]
    _jsonl(d / "samples.jsonl", rows)
    phases = [{"name": "idle", "t0": T0 + 5, "t1": T0 + 40}, {"name": "playback", "t0": T0 + 70, "t1": T0 + 130, "ok": 600}]
    (d / "meta.json").write_text(json.dumps({"complete": True, "level": SC.CPU_COST}))
    cost = {"phases": phases, "upload_unit": "segment", "vad_cpu_ms_per_audio_second": 0.0, "vad_method": "x", "vad_first_value_discarded": 1.0, "stale": 1}
    (d / "cpu_cost.json").write_text(json.dumps(cost))
    _jsonl(d / "requests.jsonl", [{"t": T0 + 71, "dur": 0.01, "ep": "POST /jobs/{id}/playback", "status": 200, "user": 1}])
    return d


def test_cpu_cost_recompute_same_as_recost(tmp_path):
    """审查低-3：自检重算单项成本时“保留哪些字段”与 cpucost.recost 相同——在副本上真跑 recost，两边逐项相同"""
    import shutil

    cpucost = importlib.import_module("cpucost")
    loadgen = importlib.import_module("loadgen")
    d = _cost_dir(tmp_path)
    mine = SC.recompute(d, SC.CPU_COST)
    cp = tmp_path / "copy"
    shutil.copytree(d, cp)
    cpucost.recost(cp, loadgen.load_config())
    theirs = json.loads((cp / "cpu_cost.json").read_text())
    assert mine == theirs and "stale" not in mine and mine["vad_first_value_discarded"] == 1.0


def test_half_written_tool_lag_and_odd_request_line_do_not_stop_other_runs(tmp_path):
    """审查中-1：工具延迟记录写了一半、requests.jsonl 有一行不是记录时，这一轮作废，其他轮照常出结论"""
    runs = tmp_path / "runs"
    make_run(runs, "a-good")
    d = make_run(runs, "b-half-lag")
    with open(d / "loadgen_loop.jsonl", "a") as f:
        f.write('{"t": 1, "lag_max')
    e = make_run(runs, "c-odd-line")
    with open(e / "requests.jsonl", "a") as f:
        f.write("[1, 2]\n")
    out = tmp_path / "o.json"
    assert SC.main([str(runs), "--out", str(out)]) == 1
    res = {Path(r["dir"]).name: r for r in json.loads(out.read_text())["results"]}
    assert res["a-good"]["verdict"] == SC.VALID
    assert res["b-half-lag"]["verdict"] == SC.INVALID and any("loadgen_loop.jsonl" in f["text"] for f in res["b-half-lag"]["findings"])
    assert res["c-odd-line"]["verdict"] == SC.INVALID and any("requests.jsonl" in f["text"] for f in res["c-odd-line"]["findings"])


def test_unexpected_error_in_one_run_is_unknown(tmp_path, monkeypatch):
    runs = tmp_path / "runs"
    make_run(runs, "a")
    make_run(runs, "b")
    real = SC.check_run

    def flaky(d, *a):
        if d.name == "b":
            raise RuntimeError("x")
        return real(d, *a)

    monkeypatch.setattr(SC, "check_run", flaky)
    out = tmp_path / "o.json"
    assert SC.main([str(runs), "--out", str(out)]) == 2
    res = {Path(r["dir"]).name: r["verdict"] for r in json.loads(out.read_text())["results"]}
    assert res == {"a": SC.VALID, "b": SC.UNKNOWN}


def test_no_runs_found_is_not_all_valid(tmp_path, capsys):
    """审查中-2：一轮都没找到（例如少写了 /runs）时退出码 2，不能显示“全部有效”"""
    (tmp_path / "S3" / "evidence").mkdir(parents=True)
    assert SC.main([str(tmp_path / "S3")]) == 2
    assert "没有找到压测结果" in capsys.readouterr().out


def test_unknown_dirty_and_no_minutes_notes(tmp_path):
    d = make_run(tmp_path, meta={"minutes": None})
    (d / "provenance.json").write_text(json.dumps({"product_commit": None, "dirty": None}))
    r = check(d)
    assert r["verdict"] == SC.VALID
    assert any("不知道有没有没提交的改动" in n for n in r["notes"])  # 审查低-1
    assert any("没写设定时长" in n for n in r["notes"])


def test_json_syntax_error_says_where(tmp_path):
    """审查低-2：手工编辑写错（如少逗号）时说出第几行第几列"""
    p = tmp_path / "r.json"
    p.write_text('{\n  "runs": []\n  "versions": []\n}')
    with pytest.raises(SC.ConfigError, match="第 3 行第 3 列"):
        SC.load_registry(p)
    with pytest.raises(SC.ConfigError, match="第 3 行第 3 列"):
        SC.load_config(p)
    p.write_text("[]")
    with pytest.raises(SC.ConfigError, match="JSON 对象"):
        SC.load_registry(p)


def test_k5_unknown_unit_only_noted_and_cost_cpu_limit(tmp_path, monkeypatch):
    """审查低-4：名单外的分布（不知道单位）只提醒；单项成本的 CPU 百分比也按核数查"""
    r = _with_summary(tmp_path, monkeypatch, "mem", lambda s: s.__setitem__("mem_mb", _dist(100, 200, 300, 99999)))
    assert r["verdict"] == SC.VALID and any("mem_mb 不知道单位" in n for n in r["notes"])
    lim = CPUS * 100 * (1 + CFG["cpu_tolerance_ratio"])

    def cost_recompute(d, _k):
        c = json.loads((d / "cpu_cost.json").read_text())
        c["playback"] = {"cpu_ms_per_request": {"api": 1.0}, "extra_cpu_percent": {"api": lim + 1, "worker": 0.0, "db": 0.0, "total": 1.0}}
        return c

    d = make_cost(tmp_path, "cpu", segments=False, unit=None, uploaded_s=None)
    monkeypatch.setattr(SC, "recompute", cost_recompute)
    c = cost_recompute(d, None)
    (d / "cpu_cost.json").write_text(json.dumps(c))
    r = check(d)
    assert r["verdict"] == SC.INVALID and checks(r, SC.INVALID) == {"K5"}


@pytest.mark.parametrize("name,breakit", [("summary", lambda d: (d / "summary.json").write_text("{")), ("csv", lambda d: (d / "db_jobs.csv").write_text(""))])
def test_k1_bad_summary_or_csv_header(tmp_path, name, breakit):
    """审查低-7：summary.json 写坏、CSV 没有表头也算作废"""
    d = make_run(tmp_path, name)
    breakit(d)
    r = check(d)
    assert r["verdict"] == SC.INVALID and "K1" in checks(r, SC.INVALID)


def test_k1_no_start_or_end_time(tmp_path):
    """只缺开始 / 结束时刻（其他文件都齐）也算作废（审查低-7：原来只被“缺文件”顺带判出）"""
    d = make_run(tmp_path)
    m = json.loads((d / "meta.json").read_text())
    del m["ended"]
    (d / "meta.json").write_text(json.dumps(m))
    r = check(d)
    assert r["verdict"] == SC.INVALID and any(f["text"] == "meta.json 没有开始 / 结束时刻" for f in r["findings"])



# ---------------- 复核低等级意见（低-A、低-B、低-D） ----------------


def test_load_env_only_names_load_stack_takes_from_host(tmp_path, monkeypatch):
    """复核低-A：只记 load-stack.sh 从本机取值的名字（${名字:-默认}、原样传进去的 -e 名字）；写死值的（如数据库地址）不记"""
    run = _run_module()
    names = run.load_env_names()
    assert {"VCO_DB_POOL_SIZE", "VCO_API_DB_SLOTS", "VCO_LOAD_API_PROCS", "VCO_LOAD_TIMING"} <= set(names)
    assert not {"VCO_DATABASE_URL", "VCO_LOAD_PORT", "VCO_ENV"} & set(names)
    stack = tmp_path / "s.sh"
    stack.write_text('A=${VCO_LOAD_A:-1}\n  -e VCO_DB_B \\\n  -e VCO_DATABASE_URL="postgresql://u:p@h/d" \\\n  -e VCO_LOAD_PORT="$PORT"\n')
    monkeypatch.setattr(run, "STACK", str(stack))
    for k, v in {"VCO_LOAD_A": "7", "VCO_DB_B": "2", "VCO_DATABASE_URL": "postgresql://u:secret@h/d", "VCO_LOAD_PORT": "1"}.items():
        monkeypatch.setenv(k, v)
    assert run.load_env() == {"VCO_DB_B": "2", "VCO_LOAD_A": "7"}


def test_load_image_retries_once_and_times_out(tmp_path, monkeypatch):
    """复核低-B：Docker 偶尔刚查时说没有这个镜像——重试一次；卡住时有时间上限"""
    import subprocess as sp

    run = _run_module()
    stack = tmp_path / "s.sh"
    stack.write_text("NAME=x\n")  # 镜像名读不出时为 None
    monkeypatch.setattr(run, "STACK", str(stack))
    assert run.load_image() is None
    stack.write_text("IMAGE=vco-load:test\n")
    monkeypatch.setattr(run, "STACK", str(stack))
    monkeypatch.setattr(run.time, "sleep", lambda _s: None)
    calls = []

    def flaky(cmd, **kw):
        calls.append(kw.get("timeout"))
        return sp.CompletedProcess(cmd, 1 if len(calls) == 1 else 0, "" if len(calls) == 1 else "sha256:abc\n", "")

    monkeypatch.setattr(run.subprocess, "run", flaky)
    assert run.load_image() == "sha256:abc" and calls == [run.DOCKER_TIMEOUT_S] * 2

    def hang(cmd, **kw):
        raise sp.TimeoutExpired(cmd, kw["timeout"])

    monkeypatch.setattr(run.subprocess, "run", hang)
    assert run.load_image() is None


def test_level_writes_provenance_file(tmp_path, monkeypatch):
    """复核低-D：run.py level 每轮真的写 provenance.json（压测本身用替身，不起环境）"""
    import subprocess as sp
    from types import SimpleNamespace

    run = _run_module()
    for name, fake in {"provenance": lambda a: {"from": "run.provenance", "name": a.name}, "sh": lambda *a, **k: "", "dev_health": lambda: {}, "clock_probes": lambda: [],
                       "export": lambda out: None, "analyze": lambda out: None, "stack_url": lambda: "http://x"}.items():
        monkeypatch.setattr(run, name, fake)
    monkeypatch.setattr(run.time, "sleep", lambda _s: None)
    monkeypatch.setattr(run.subprocess, "run", lambda cmd, **kw: sp.CompletedProcess(cmd, 0, "", ""))
    out = tmp_path / "o"
    run.level(SimpleNamespace(name="mixed-25", count=3, minutes=None, captions_share=None, video_minutes=None, out=str(out), keep=False))
    assert json.loads((out / "provenance.json").read_text()) == {"from": "run.provenance", "name": "mixed-25"}


def test_cpucost_writes_provenance_file(tmp_path, monkeypatch):
    """复核低-D：cpucost.py 每轮也写 provenance.json（测量本身用替身）"""
    cpucost = importlib.import_module("cpucost")
    out = tmp_path / "c"

    def fake_sh(*a, **k):
        if any("seed.py" in str(x) for x in a):
            (out / "users.json").write_text("[]")
        return ""

    for name, fake in {"provenance": lambda a: {"from": "run.provenance", "quick": a.quick}, "sh": fake_sh, "dev_health": lambda: {}, "load_config": lambda: {"cpu_cost": {"users": 1}},
                       "phases": lambda *a: None, "costs": lambda *a: {}}.items():
        monkeypatch.setattr(cpucost, name, fake)
    monkeypatch.setattr(cpucost.time, "sleep", lambda _s: None)
    monkeypatch.setattr(cpucost.asyncio, "run", lambda _c: [])
    monkeypatch.setattr(sys, "argv", ["cpucost.py", "--out", str(out)])
    cpucost.main()
    assert json.loads((out / "provenance.json").read_text()) == {"from": "run.provenance", "quick": False}



def test_k7_call_number_collisions_only_noted(tmp_path):
    """S2b C3：模拟服务的调用编号撞号时只提醒（排队等待类数字不可信），不改结论"""
    d = make_run(tmp_path)
    rows = [{"call": 1, "model": "load-u0001-asr", "kind": "asr", "start": T0, "end": T0 + 1, "outcome": "ok"},
            {"call": 1, "model": "load-u0001-asr", "kind": "asr", "start": T0 + 9, "end": T0 + 10, "outcome": "ok"},
            {"call": 1, "model": "load-u0001", "kind": "translate", "start": T0, "end": T0 + 1, "outcome": "ok"}]
    _jsonl(d / "calls.jsonl", rows)
    (d / "summary.json").write_text(json.dumps(SC.recompute(d, "level"), ensure_ascii=False))
    r = check(d)
    assert r["verdict"] == SC.VALID and r["numbers"]["call_collisions"] == 1
    assert any("调用编号撞号 1 个" in n for n in r["notes"])
    assert SC.call_collisions(d / "calls.jsonl") == 1
    _jsonl(d / "calls.jsonl", rows[1:])
    assert SC.call_collisions(d / "calls.jsonl") == 0


# ---------------- K8 后端运行记录与压测工具的排队 p95 对照（ISS-181 S4，PLAN-025-v4-S4 第三节第 2 条 ①） ----------------


def test_k8_ops_queue_vs_tool(tmp_path):
    import csv

    from vco.domain import ops as O

    d = make_run(tmp_path, meta={"minutes": 10, "ended": T0 + 600})
    meta = json.loads((d / "meta.json").read_text())
    s0, s1 = meta["started"], meta["ended"]
    m0 = (int(s0 // 60) + 1) * 60
    summary = json.loads((d / "summary.json").read_text())
    summary["queue_wait_strict"] = {"n": 100, "p50": 0.1, "p95": 0.3, "p99": 0.4, "max": 0.5}
    (d / "summary.json").write_text(json.dumps(summary))
    with open(d / "db_ops.csv", "w", newline="", encoding="utf-8") as fh:
        w = csv.writer(fh)
        w.writerow(["minute", "key", "proc", "n", "max", "bins"])
        w.writerow([m0, "asr", "w1", 100, 0.3, json.dumps({str(O.bin_of(0.3)): 100})])
        w.writerow([m0 - 600, "asr", "w1", 100, 9.0, json.dumps({str(O.bin_of(9.0)): 100})])  # 这一轮开始前的：不算
    got = SC.ops_queue_check(d, summary, s0, s1)
    assert got["within_one_bin"] is True and got["samples"] == 100 and got["tool_field"] == "queue_wait_strict"
    r = SC.check_run(d, CFG, EMPTY_REG, CPUS)
    assert r["numbers"]["ops_queue"]["within_one_bin"] is True and any("K8" in n and "在一档内" for n in r["notes"])
    assert not any(f["check"] == "K8" for f in r["findings"])  # 只列数字，不影响这一轮有没有效（这里改了汇总，K4 会提示需要重新汇总，与 K8 无关）
    summary["queue_wait_strict"]["p95"] = 0.9
    got = SC.ops_queue_check(d, summary, s0, s1)
    assert got["within_one_bin"] is False and got["diff_s"] > got["bin_width_s"]


def test_k8_skipped_without_ops_file(tmp_path):
    r = check(make_run(tmp_path))
    assert "ops_queue" not in r["numbers"] and r["verdict"] == SC.VALID  # S4 之前的结果目录没有 db_ops.csv：不查
