"""ISS-184 复现（ISS-181 S0 中发现）：约 100 个请求同一时刻到达时后端卡住、部分 500。结果写 results.json（每组状态码计数、耗时中位 / 最大）。

在新的压测环境里：① 建 N 个测试用户；② 先逐个换好插件令牌（不并发）；③ 依次让 20 / 40 / 60 / 100 / 300 个用户同时读偏好（GET /me/preferences），
每组之间停 2 秒；④ 另起新环境，100 个用户同时换令牌（POST /auth/refresh）。只读日志里的数据库连接超时次数。
用法：services/backend/.venv/bin/python tests/load/repro_iss184.py [结果目录]
"""

from __future__ import annotations

import asyncio
import json
import sys
import time
from collections import Counter
from datetime import datetime
from pathlib import Path

import httpx

sys.path.insert(0, str(Path(__file__).resolve().parent))

from run import NAME, RUNS, STACK, dev_health, sh, stack_url  # noqa: E402

GROUPS = (20, 40, 60, 100, 300)
REFRESH_BURST = 100


async def burst(client: httpx.AsyncClient, reqs) -> dict:
    async def one(method, path, **kw):
        t = time.time()
        try:
            r = await client.request(method, path, **kw)
            s = r.status_code
        except httpx.HTTPError as e:
            s = type(e).__name__
        return s, time.time() - t

    res = await asyncio.gather(*[one(*a, **k) for a, k in reqs])
    d = sorted(x[1] for x in res)
    return {"n": len(res), "status": {str(k): v for k, v in Counter(x[0] for x in res).items()}, "median_s": round(d[len(d) // 2], 3), "max_s": round(d[-1], 3)}


async def preferences(users: list[dict]) -> dict:
    out = {}
    async with httpx.AsyncClient(base_url=stack_url(), timeout=90, limits=httpx.Limits(max_connections=None)) as c:
        tok = []
        for u in users:  # 逐个换（不并发）
            tok.append((await c.post("/auth/refresh", json={"refresh_token": u["refresh"]})).json()["access_token"])
        for n in GROUPS:
            out[str(n)] = await burst(c, [(("GET", "/me/preferences"), {"headers": {"authorization": "Bearer " + t}}) for t in tok[:n]])
            await asyncio.sleep(2)
    return out


async def refresh(users: list[dict]) -> dict:
    async with httpx.AsyncClient(base_url=stack_url(), timeout=90, limits=httpx.Limits(max_connections=None)) as c:
        return await burst(c, [(("POST", "/auth/refresh"), {"json": {"refresh_token": u["refresh"]}}) for u in users[:REFRESH_BURST]])


def env(out: Path, n: int) -> list[dict]:
    sh("sh", STACK, "down")
    sh("sh", STACK, "up", str(out))
    sh("docker", "exec", "-w", "/tmp", NAME, "/venv/bin/python", "/repo/tests/load/seed.py", str(n), "/out/users.json")
    return json.loads((out / "users.json").read_text())


def pool_timeouts(out: Path) -> int:
    return (out / "api.log").read_text().count("QueuePool limit")


def main() -> None:
    out = Path(sys.argv[1]) if len(sys.argv) > 1 else RUNS / f"repro-iss184-{datetime.now():%Y%m%d-%H%M%S}"
    res = {"dev_health_before": dev_health()}
    try:
        a = out / "preferences"
        a.mkdir(parents=True)
        res["preferences_burst"] = asyncio.run(preferences(env(a, max(GROUPS))))
        res["preferences_pool_timeouts_in_log"] = pool_timeouts(a)
        if (a / "stack.json").exists():  # S2 起记下这次的组合（后端进程数、处理程序数、是否经 PgBouncer）
            res["stack"] = json.loads((a / "stack.json").read_text())
        b = out / "refresh"
        b.mkdir()
        res["refresh_burst"] = asyncio.run(refresh(env(b, REFRESH_BURST)))
        res["refresh_pool_timeouts_in_log"] = pool_timeouts(b)
    finally:
        sh("sh", STACK, "down", check=False)
        res["dev_health_after"] = dev_health()
        (out / "results.json").write_text(json.dumps(res, ensure_ascii=False, indent=2))
    print(json.dumps(res, ensure_ascii=False))


if __name__ == "__main__":
    main()
