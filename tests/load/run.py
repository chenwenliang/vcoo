"""ISS-181 S0 压测：一级测量从头到尾（PLAN-025-v3-S0 第六节）。

level：记下来历（provenance.json，PLAN-026-v2）→ 删旧环境 → 起新环境（新数据库）→ 建测试用户 → 测时钟差 → 开采样 → 模拟用户 → 停采样 → 再测时钟差 → 导出数据库 → 汇总 → 删环境。
前后各查一次开发服务健康（应为 simulated:false，压测不碰它），记在 dev_health.json。
用法（在仓库根目录，用后端的 Python）：
  services/backend/.venv/bin/python tests/load/run.py level <名称> [--count N --minutes M --captions-share x --video-minutes 最短 最长 --out 目录 --keep]
  services/backend/.venv/bin/python tests/load/run.py analyze <结果目录>
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path

import httpx

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
STACK = str(REPO / "scripts" / "load-stack.sh")
NAME = "vco-load"  # 与 scripts/load-stack.sh 的 NAME 相同
RUNS = REPO / "docs" / "m8" / "ISS-181" / "S0" / "runs"
DEV_HEALTH = "http://127.0.0.1:8700/api/v1/health"  # 开发服务（只读查健康）
PY = sys.executable
CLOCK_PROBES = 7

EXPORTS = {
    "db_jobs": "select id, owner_id, status, config_snapshot->>'source_path' as source_path, extract(epoch from created_at) as created from jobs",
    "db_events": "select job_id, event_seq, type, extract(epoch from created_at) as created from job_events",
    "db_items": "select id, job_id, kind, segment_id, sentences::text as sentences, extract(epoch from created_at) as created, extract(epoch from not_before) as not_before, status, extract(epoch from lease_expires_at) as lease_expires from work_items",
    "db_segments": "select id, job_id, epoch, start_frame, end_frame from asr_segments",
    "db_cues": "select t.owner_id, c.cue_id, c.text from source_cues c join source_tracks t on t.id = c.track_id where t.source_type = 'asr'",
}
# S2b D1：开了数据库按语句统计（VCO_LOAD_STATEMENTS=1，scripts/load-stack.sh 同名设置）时多导出这一份；不开时结果目录与以前相同
STATEMENTS_EXPORT = (
    "select queryid, calls, total_exec_time, mean_exec_time, rows, shared_blks_hit, shared_blks_read, query from pg_stat_statements "
    "where dbid = (select oid from pg_database where datname = current_database())"
)


def statements_on() -> bool:
    return os.environ.get("VCO_LOAD_STATEMENTS") == "1"


def items_on() -> bool:
    """S2b D4：按秒记录工作项状态（VCO_LOAD_ITEMS=1，scripts/load-stack.sh 同名设置；tests/load/itemsampler.py）"""
    return os.environ.get("VCO_LOAD_ITEMS") == "1"


# 产品代码与压测工具所在的位置（provenance.json 只看这些地方有没有没提交的改动；改文档不算）
PRODUCT_PATHS = ("services", "apps", "packages", "infra", "scripts", "tests/load", "package.json", "package-lock.json")
# tests/load 里不属于压测本身的文件（自检与作废登记会随时补充，不算工具变了）
NOT_TOOL = {"selfcheck.py", "selfcheck-config.json", "invalid-runs.json"}
PATHSPEC = (*PRODUCT_PATHS, *(f":(exclude)tests/load/{n}" for n in sorted(NOT_TOOL)))
# 会改变压测条件的设置（修订 2）：只记 scripts/load-stack.sh 从本机环境变量取值的那几个名字（${名字:-默认} 与原样传进去的 -e 名字），
# 名单从 load-stack.sh 读出、不另写一份；固定写死的（如数据库地址）不是从本机取的，不记（复核低-A）
LOAD_ENV_PATTERN = re.compile(r"\$\{(VCO_[A-Z0-9_]+):-|-e (VCO_[A-Z0-9_]+)(?=\s|\\|$)", re.M)
DOCKER_TIMEOUT_S = 10  # 查镜像编号最多等多久（复核低-B）


def _git(*args: str) -> bytes | None:
    try:
        r = subprocess.run(["git", "-c", "core.quotepath=off", "-C", str(REPO), *args], capture_output=True)
    except OSError:
        return None
    return r.stdout if r.returncode == 0 else None


def tool_files() -> list[Path]:
    """压测工具本身的文件：tests/load 下的文件（不含缓存、自检与作废登记）与 scripts/load-stack.sh"""
    return sorted(p for p in HERE.iterdir() if p.is_file() and p.name not in NOT_TOOL and not p.name.startswith(".")) + [Path(STACK)]


def dirty_files() -> list[str] | None:
    """产品代码与压测工具里没提交的改动（含没加入 Git 的新文件）；git 读不出时为 None"""
    out = _git("status", "--porcelain", "-z", "--untracked-files=all", "--", *PATHSPEC)
    if out is None:
        return None
    files, parts, i = [], out.split(b"\0"), 0
    while i < len(parts):
        e = parts[i]
        i += 1
        if len(e) < 4:
            continue
        files.append(e[3:].decode(errors="replace"))
        if e[:1] in (b"R", b"C"):
            i += 1  # 改名 / 复制：下一项是原来的名字
    return files


def _sha_path(p: Path) -> str | None:
    """文件按内容、文件夹按里面每个文件的名字与内容算指纹；不存在时为 None"""
    if p.is_file():
        return hashlib.sha256(p.read_bytes()).hexdigest()
    if p.is_dir():
        h = hashlib.sha256()
        for f in sorted(x for x in p.rglob("*") if x.is_file() and not x.name.startswith(".")):
            h.update(str(f.relative_to(p)).encode() + b"\0" + hashlib.sha256(f.read_bytes()).digest())
        return h.hexdigest()
    return None


def load_env_names() -> list[str]:
    return sorted({a or b for a, b in LOAD_ENV_PATTERN.findall(Path(STACK).read_text())})


def load_env() -> dict:
    return {k: os.environ[k] for k in load_env_names() if k in os.environ}


def load_image() -> str | None:
    """压测镜像编号（镜像名只在 scripts/load-stack.sh 的 IMAGE= 定义一处）；读不出时为 None"""
    m = re.search(r"^IMAGE=(\S+)", Path(STACK).read_text(), re.M)
    if not m:
        return None
    for _ in range(2):  # Docker 偶尔刚查时说没有这个镜像，几秒后正常：重试一次
        try:
            r = subprocess.run(["docker", "image", "inspect", "--format", "{{.Id}}", m.group(1)], capture_output=True, text=True, timeout=DOCKER_TIMEOUT_S)
        except (OSError, subprocess.TimeoutExpired):
            continue
        if r.returncode == 0 and r.stdout.strip():
            return r.stdout.strip()
        time.sleep(1)
    return None  # 读不出，或镜像还不存在（起压测环境时才会建）


def samples() -> dict:
    """压测用的样本（load-config.json 的 samples，有的不在仓库里）：每个按内容算指纹"""
    cfg = json.loads((HERE / "load-config.json").read_text()).get("samples", {})
    paths = [v for v in cfg.values() if isinstance(v, str)] + [x for v in cfg.values() if isinstance(v, list) for x in v]
    return {p: _sha_path(Path(os.path.expanduser(p)) if p.startswith("~") else REPO / p) for p in sorted(paths)}


def provenance(args) -> dict:
    """这一轮是用哪一版代码和工具跑的（PLAN-026-v2 K6，tests/load/selfcheck.py 读）：产品代码提交编号、有没有没提交的改动
    （有的话记改动内容的指纹）、压测工具各文件的指纹、会改变压测条件的设置、压测镜像编号、样本指纹、这一轮的命令行设置（修订 2）。
    只记录，不影响压测本身；git / docker 读不出时记 null。run.py level 与 cpucost.py 共用"""
    head = _git("rev-parse", "HEAD")
    dirty = dirty_files()
    digest = None
    if dirty:
        diff = _git("diff", "HEAD", "--binary", "--no-ext-diff", "--no-textconv", "--no-color", "--", *PATHSPEC) or b""
        h = hashlib.sha256(diff)
        for f in sorted(dirty):  # 没加入 Git 的新文件不在 diff 里：按名字与内容另算进去
            p = REPO / f
            h.update(f.encode() + b"\0" + (p.read_bytes() if p.is_file() else b""))
        digest = h.hexdigest()
    return {
        "product_commit": head.decode().strip() if head else None,
        "dirty": bool(dirty) if dirty is not None else None,
        "dirty_files": dirty,
        "diff_sha256": digest,
        "tool_files_sha256": {str(p.relative_to(REPO)): hashlib.sha256(p.read_bytes()).hexdigest() for p in tool_files()},
        "load_env": load_env(),
        "load_image": load_image(),
        "samples": samples(),
        "args": {k: v for k, v in sorted(vars(args).items())},
        "written_at": time.time(),
    }


def sh(*args: str, check: bool = True) -> str:
    r = subprocess.run(args, capture_output=True, text=True)
    if check and r.returncode != 0:
        raise SystemExit(f"{' '.join(args)} 失败：{r.stdout}{r.stderr}")
    return r.stdout


def stack_url() -> str:
    return sh("sh", STACK, "url").strip()


def dev_health() -> dict:
    try:
        return httpx.get(DEV_HEALTH, timeout=5).json()
    except (httpx.HTTPError, ValueError) as e:
        return {"error": repr(e)}


def clock_probes() -> list[list[float]]:
    out = []
    for _ in range(CLOCK_PROBES):
        a = time.time()
        c = float(sh("docker", "exec", NAME, "python3", "-c", "import time;print(repr(time.time()))"))
        b = time.time()
        out.append([a, c, b])
    return out


# ISS-181 S4（PLAN-025-v4-S4 第三节第 2 条 ①）：后端自己记的排队等待（每分钟分档），自检时与压测工具算的 p95 对照（selfcheck K8）。
# S4 之前的版本没有这张表：导不出就不导，结果目录与以前相同
OPS_EXPORT = "select extract(epoch from minute) as minute, key, proc, n, max, bins::text as bins from ops_minutes where metric = 'queue'"


def export(out: Path) -> None:
    for name, sql in EXPORTS.items():
        sh("docker", "exec", NAME, "psql", "-q", "-U", "vco", "-d", "vco", "-c", f"\\copy ({sql}) to '/out/{name}.csv' csv header")
    sh("docker", "exec", NAME, "psql", "-q", "-U", "vco", "-d", "vco", "-c", f"\\copy ({OPS_EXPORT}) to '/out/db_ops.csv' csv header", check=False)
    ops_csv = out / "db_ops.csv"
    if ops_csv.is_file() and ops_csv.stat().st_size == 0:
        ops_csv.unlink()  # 旧版本没有这张表：psql 查询失败前已建好空文件（第二次独立审查低 5）
    if not ops_csv.is_file():
        print("没有导出运行记录（db_ops.csv）：这个版本没有 ops_minutes 表或导出失败")
    if statements_on():
        sh("docker", "exec", NAME, "psql", "-q", "-U", "vco", "-d", "vco", "-c", f"\\copy ({STATEMENTS_EXPORT}) to '/out/db_statements.csv' csv header")


def level(args) -> Path:
    out = Path(args.out) if args.out else RUNS / f"{args.name}-{datetime.now():%Y%m%d-%H%M%S}"
    out.mkdir(parents=True, exist_ok=False)
    (out / "provenance.json").write_text(json.dumps(provenance(args), ensure_ascii=False, indent=2))
    health = {"before": dev_health()}
    sh("sh", STACK, "down")
    print(sh("sh", STACK, "up", str(out)).strip())
    try:
        cfg = json.loads((HERE / "load-config.json").read_text())
        lv = next((x for x in cfg["levels"] if x["name"] == args.name), None)
        count = args.count or (lv["users"] if lv else None)
        if not count:
            raise SystemExit("没有这一级：请给 --count")
        print(sh("docker", "exec", "-w", "/tmp", NAME, "/venv/bin/python", "/repo/tests/load/seed.py", str(count), "/out/users.json").strip())
        probes = clock_probes()
        sh("docker", "exec", "-d", "-w", "/tmp", NAME, "/venv/bin/python", "/repo/tests/load/sampler.py", "/out/samples.jsonl")
        if items_on():  # 与 sampler.py 一样，看到 stop-sampler 就停
            sh("docker", "exec", "-d", "-w", "/tmp", NAME, "/venv/bin/python", "/repo/tests/load/itemsampler.py", "/out/items_timeline.jsonl")
        if statements_on():  # 只统计模拟用户开始之后的语句（迁移、建用户不算）
            sh("docker", "exec", NAME, "psql", "-q", "-U", "vco", "-d", "vco", "-c", "select pg_stat_statements_reset()")
        cmd = [PY, str(HERE / "loadgen.py"), "--url", stack_url(), "--users", str(out / "users.json"), "--out", str(out), "--level", args.name, "--count", str(count)]
        if args.minutes:
            cmd += ["--minutes", str(args.minutes)]
        if args.captions_share is not None:
            cmd += ["--captions-share", str(args.captions_share)]
        if args.video_minutes:
            cmd += ["--video-minutes", *map(str, args.video_minutes)]
        subprocess.run(cmd, check=False)
        (out / "stop-sampler").touch()
        time.sleep(2)
        (out / "clock.json").write_text(json.dumps({"probes": probes + clock_probes()}))
        export(out)
    finally:
        health["after"] = dev_health()
        (out / "dev_health.json").write_text(json.dumps(health, ensure_ascii=False))
        if not args.keep:
            sh("sh", STACK, "down", check=False)
    analyze(out)
    return out


def analyze(out: Path) -> None:
    env = {**os.environ, "PYTHONPATH": str(REPO / "services" / "backend")}
    subprocess.run([PY, str(HERE / "analyze.py"), str(out)], check=True, env=env)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    lv = sub.add_parser("level")
    lv.add_argument("name")
    lv.add_argument("--count", type=int)
    lv.add_argument("--minutes", type=float)
    lv.add_argument("--captions-share", type=float)
    lv.add_argument("--video-minutes", type=float, nargs=2)
    lv.add_argument("--out")
    lv.add_argument("--keep", action="store_true")
    an = sub.add_parser("analyze")
    an.add_argument("dir")
    a = ap.parse_args()
    if a.cmd == "level":
        print(level(a))
    else:
        analyze(Path(a.dir))
