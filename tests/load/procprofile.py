"""ISS-181 S2b 压测剖析（PLAN-025-v4-S2b D2）：压测进行中，对压测容器里每个后端进程、每个处理程序用 py-spy 采样一段时间，
看时间花在哪些函数。只在压测环境用，不进产品；容器要用 VCO_LOAD_PROFILE=1 启动（scripts/load-stack.sh 给采样需要的权限）。

在另一个终端（或后台）与 run.py level 同时运行：先等 --after 秒（让压测进入稳定段），再对每个进程同时采样 --duration 秒。
结果写进这一轮的结果目录：profile-<api|worker>-<进程号>.txt（py-spy raw 格式：每行“调用栈 次数”）与 profile.json（采样了哪些进程、是否成功）。
采样失败（没有权限、进程不在、py-spy 不在）不让压测失败：如实记进 profile.json。
用法：services/backend/.venv/bin/python tests/load/procprofile.py <结果目录> [--after 300] [--duration 120] [--rate 50]
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from run import NAME  # noqa: E402  压测容器名只在 run.py / load-stack.sh 定义

PYSPY = "/tools/bin/py-spy"  # infra/load/Dockerfile 装的位置
# 容器里没有 ps / pgrep：用容器里的 Python 读 /proc，列出 (进程号, 父进程号, 命令行)
PROCS_PY = (
    "import os\n"
    "for p in os.listdir('/proc'):\n"
    "    if p.isdigit():\n"
    "        try:\n"
    "            cmd = open(f'/proc/{p}/cmdline', 'rb').read().replace(b'\\0', b' ').decode(errors='replace').strip()\n"
    "            ppid = open(f'/proc/{p}/stat').read().rsplit(')', 1)[1].split()[1]\n"
    "        except OSError:\n"
    "            continue\n"
    "        print(p, ppid, cmd)\n"
)


def docker(*args: str, timeout: float | None = None) -> subprocess.CompletedProcess:
    return subprocess.run(["docker", "exec", NAME, *args], capture_output=True, text=True, timeout=timeout)


def processes() -> list[tuple[int, int, str]]:
    r = docker("/tools/bin/python", "-c", PROCS_PY, timeout=30)
    out = []
    for line in r.stdout.splitlines() if r.returncode == 0 else []:
        parts = line.split(" ", 2)
        if len(parts) >= 2 and parts[0].isdigit() and parts[1].isdigit():
            out.append((int(parts[0]), int(parts[1]), parts[2] if len(parts) > 2 else ""))
    return out


def roles(procs: list[tuple[int, int, str]]) -> dict[str, list[int]]:
    """后端：uvicorn 主进程与它的全部子进程（--workers 起的子进程命令行里没有 uvicorn 字样）；处理程序：命令行含 vco.worker.main"""
    api = {p for p, _, c in procs if "uvicorn vco.api.main" in c}
    changed = True
    while changed:
        kids = {p for p, pp, _ in procs if pp in api and p not in api}
        changed = bool(kids)
        api |= kids
    worker = {p for p, _, c in procs if "vco.worker.main" in c}
    return {"api": sorted(api), "worker": sorted(worker - api)}


def record(out_dir: str, role: str, pid: int, duration: int, rate: int, nonblocking: bool = False) -> subprocess.Popen:
    """在容器里对一个进程采样；--idle 不加：只算在干活的时间。默认每次采样短暂暂停被测进程（读到的调用栈完整一致）：
    S2b 实测 300 人时 --nonblocking 模式下 py-spy 0.4.0 在线程频繁新建、结束的进程上自己出错退出（sampler.rs:264）"""
    extra = ["--nonblocking"] if nonblocking else []
    return subprocess.Popen(
        ["docker", "exec", NAME, PYSPY, "record", "--pid", str(pid), "--duration", str(duration), "--rate", str(rate), *extra, "--format", "raw", "-o", f"/out/profile-{role}-{pid}.txt"],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
    )


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("out")
    ap.add_argument("--after", type=int, default=300)
    ap.add_argument("--duration", type=int, default=120)
    ap.add_argument("--rate", type=int, default=50)
    ap.add_argument("--nonblocking", action="store_true", help="不暂停被测进程（开销更小，但高负载时 py-spy 可能自己出错）")
    a = ap.parse_args(argv)
    out = Path(a.out)
    time.sleep(a.after)
    result = {"after_s": a.after, "duration_s": a.duration, "rate": a.rate, "nonblocking": a.nonblocking, "started": time.time(), "processes": []}
    try:
        procs = []
        for role, pid_list in roles(processes()).items():
            for pid in pid_list:
                procs.append((role, pid, record("/out", role, pid, a.duration, a.rate, a.nonblocking)))
        for role, pid, p in procs:
            try:
                _, err = p.communicate(timeout=a.duration + 60)
                ok = p.returncode == 0
            except subprocess.TimeoutExpired:
                p.kill()
                ok, err = False, "超时"
            result["processes"].append({"role": role, "pid": pid, "ok": ok, "error": None if ok else (err or "")[-300:]})
        if not procs:
            result["error"] = "容器里没找到后端或处理程序进程"
    except (OSError, subprocess.SubprocessError) as e:  # docker 不在等：不让压测失败，如实记下
        result["error"] = type(e).__name__
    (out / "profile.json").write_text(json.dumps(result, ensure_ascii=False, indent=2))
    print(json.dumps({k: result.get(k) for k in ("error",)} | {"ok": sum(1 for x in result["processes"] if x["ok"]), "processes": len(result["processes"])}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
