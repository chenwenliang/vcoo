"""ISS-181 S0 压测：在压测容器里每秒采样一次（PLAN-025-v3-S0 D4 的 CPU / 内存 / 数据库连接数，以及保护规则要看的临时声音用量）。

后端服务（uvicorn，含多进程时的子进程）、处理程序（vco.worker.main，可多个）、数据库（所有 postgres 进程）、PgBouncer（S2）各自的 CPU（100% = 一个核）与内存（算法见 memories），
容器总计（按 cgroup，精确）；临时声音（/audio 内存空间）已用 / 上限；数据库连接数（postgres 的客户端连接进程数）。
按进程算的 CPU 只含采样时还在的进程（中途退出的数据库连接那部分会漏掉，以容器总计为准）。
  docker exec -d vco-load /venv/bin/python /repo/tests/load/sampler.py /out/samples.jsonl
目录里出现 stop-sampler 文件时停止。
"""

from __future__ import annotations

import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from loadstats import cpu_percent  # noqa: E402

HZ = os.sysconf("SC_CLK_TCK")
AUDIO_DIR = os.environ.get("VCO_AUDIO_DIR", "/audio")
INTERVAL_S = 1.0


GROUPS = ("api", "worker", "db", "pgbouncer")  # S2：多了 PgBouncer（没开时为 0）


def group(cmd: str) -> str | None:
    if "uvicorn" in cmd:
        return "api"
    if "vco.worker.main" in cmd:
        return "worker"
    if cmd.startswith("postgres"):
        return "db"
    if cmd.startswith("pgbouncer"):
        return "pgbouncer"
    return None


def parent(pid: int) -> int | None:
    try:
        with open(f"/proc/{pid}/stat") as f:
            return int(f.read().rsplit(")", 1)[1].split()[1])
    except (OSError, IndexError, ValueError):
        return None


def processes() -> dict[int, tuple[str, str]]:
    """各组进程。S2：后端多进程时（uvicorn --workers）子进程的命令行是 multiprocessing 的启动语句，按父进程是 uvicorn 认作后端"""
    out, other = {}, {}
    for d in os.listdir("/proc"):
        if not d.isdigit():
            continue
        try:
            with open(f"/proc/{d}/cmdline", "rb") as f:
                cmd = f.read().replace(b"\0", b" ").decode(errors="ignore").strip()
        except OSError:
            continue
        g = group(cmd)
        if g:
            out[int(d)] = (g, cmd)
        elif "multiprocessing" in cmd:
            other[int(d)] = cmd
    for pid, cmd in other.items():
        pp = parent(pid)
        if pp in out and out[pp][0] == "api":
            out[pid] = ("api", cmd)
    return out


def ticks(pid: int) -> int | None:
    try:
        with open(f"/proc/{pid}/stat") as f:
            rest = f.read().rsplit(")", 1)[1].split()
        return int(rest[11]) + int(rest[12])  # utime + stime（第 14、15 项）
    except (OSError, IndexError, ValueError):
        return None


def status_kb(pid: int, keys: tuple[str, ...]) -> dict[str, int]:
    out = {}
    try:
        with open(f"/proc/{pid}/status") as f:
            for line in f:
                k = line.split(":", 1)[0]
                if k in keys:
                    out[k] = int(line.split()[1]) * 1024
    except OSError:
        pass
    return out


def memories(procs: dict[int, tuple[str, str]]) -> dict[str, int]:
    """后端服务、处理程序：常驻内存（VmRSS）。数据库：各进程私有内存之和 + 共用内存（shared_buffers 等）取最大的一份——
    容器里读不到按比例分摊的内存（smaps_rollup 需要额外权限，不为此给容器加权限），这样估算不重复算共用部分"""
    mem = dict.fromkeys(GROUPS, 0)
    shm = 0
    for pid, (g, _) in procs.items():
        st = status_kb(pid, ("VmRSS", "RssAnon", "RssShmem"))
        if g == "db":
            mem["db"] += st.get("RssAnon", 0)
            shm = max(shm, st.get("RssShmem", 0))
        else:
            mem[g] += st.get("VmRSS", 0)
    mem["db"] += shm
    return mem


def cgroup_usage_us() -> int:
    with open("/sys/fs/cgroup/cpu.stat") as f:
        for line in f:
            if line.startswith("usage_usec"):
                return int(line.split()[1])
    return 0


def cgroup_memory() -> int:
    with open("/sys/fs/cgroup/memory.current") as f:
        return int(f.read())


def main(path: str) -> None:
    stop = os.path.join(os.path.dirname(path), "stop-sampler")
    prev_t, prev_ticks, prev_usage = None, {}, None
    with open(path, "a", encoding="utf-8") as out:
        while not os.path.exists(stop):
            t = time.time()
            procs = processes()
            cur = {pid: ticks(pid) for pid in procs}
            usage = cgroup_usage_us()
            if prev_t is not None:
                dt = t - prev_t
                cpu = dict.fromkeys(GROUPS, 0.0)
                for pid, (g, _) in procs.items():
                    if cur[pid] is not None and pid in prev_ticks:
                        cpu[g] += cpu_percent(prev_ticks[pid], cur[pid], dt, HZ) or 0.0
                cpu["total"] = (usage - prev_usage) / 1e6 / dt * 100
                mem = memories(procs)
                mem["total"] = cgroup_memory()
                st = os.statvfs(AUDIO_DIR)
                conns = sum(1 for g, cmd in procs.values() if g == "db" and cmd.startswith("postgres: vco"))
                row = {"t": t, "cpu": cpu, "mem": mem, "audio_used": (st.f_blocks - st.f_bfree) * st.f_frsize, "audio_limit": st.f_blocks * st.f_frsize, "db_conns": conns}
                out.write(json.dumps(row) + "\n")
                out.flush()
            prev_t, prev_ticks, prev_usage = t, {p: v for p, v in cur.items() if v is not None}, usage
            time.sleep(max(0.0, INTERVAL_S - (time.time() - t)))


if __name__ == "__main__":
    main(sys.argv[1])
