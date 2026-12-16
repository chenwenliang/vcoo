"""ISS-181 S2b 工作项状态记录（PLAN-025-v4-S2b D4，查 ISS-186）：在压测容器里每秒查一次数据库，记下排队中 / 进行中的每个工作项
（状态、先后值、可以开始的时刻、租约到期）、这些工作项所属任务的状态与播放位置、识别 / 翻译服务当前的名额、暂停到何时、每分钟次数余量。
只读数据库（只读连接）；每秒把全部排队项查一遍，排队几万个时会拖慢测量，只在小规模（如 25 人）查调度问题时打开；按需打开（tests/load/run.py 在 VCO_LOAD_ITEMS=1 时启动，scripts/load-stack.sh 同名设置）；结果目录里出现 stop-sampler 时停止（与 sampler.py 相同）。
输出：/out/items_timeline.jsonl，每秒一行 {"t": 数据库时间, "items": [[编号, 任务, 类, 状态, 先后值, 可以开始, 租约到期, 段号, 开始毫秒, 配置], ...],
"jobs": {任务: [状态, 播放位置毫秒]}, "budgets": {配置: [同时数量上限, 暂停到, 每分钟次数余量, 余量上次补充时刻]}}；时间都是秒（数据库时间，与 db_items.csv 同一时钟）。
用法（容器里）：/venv/bin/python /repo/tests/load/itemsampler.py /out/items_timeline.jsonl
"""

from __future__ import annotations

import json
import os
import sys
import time

INTERVAL_S = 1.0

ITEMS_SQL = (
    "select w.id, w.job_id, w.kind, w.status, w.priority, extract(epoch from w.not_before), extract(epoch from w.lease_expires_at), "
    "w.segment_id, w.media_start_ms, w.profile_id from work_items w where w.status in ('queued', 'leased') order by w.id"
)
JOBS_SQL = "select j.id, j.status, (j.playback->>'position_ms')::bigint from jobs j where j.id = any(%s)"
BUDGETS_SQL = "select b.profile_id, b.concurrency, extract(epoch from b.paused_until), b.tokens, extract(epoch from b.refilled_at) from provider_budgets b where b.profile_id = any(%s)"


def _num(v):
    return None if v is None else float(v)


def record(now: float, items: list, jobs: list, budgets: list) -> dict:
    """把三次查询的结果整理成一行（纯函数，便于测试）"""
    return {
        "t": _num(now),
        "items": [[i, j, k, s, p, _num(nb), _num(le), seg, ms, prof] for i, j, k, s, p, nb, le, seg, ms, prof in items],
        "jobs": {j: [s, pos] for j, s, pos in jobs},
        "budgets": {p: [c, _num(pu), _num(tk), _num(rf)] for p, c, pu, tk, rf in budgets},
    }


def database_url() -> str:
    """容器里的 VCO_DATABASE_URL 是 SQLAlchemy 写法（postgresql+psycopg://…）；psycopg 直接连要去掉 +psycopg"""
    return os.environ["VCO_DATABASE_URL"].replace("postgresql+psycopg://", "postgresql://", 1)


def sample(conn) -> dict:
    with conn.cursor() as cur:
        cur.execute("select extract(epoch from clock_timestamp())")
        now = cur.fetchone()[0]
        cur.execute(ITEMS_SQL)
        items = cur.fetchall()
        job_ids = sorted({r[1] for r in items})
        profiles = sorted({r[9] for r in items if r[9]})
        cur.execute(JOBS_SQL, (job_ids,))
        jobs = cur.fetchall()
        cur.execute(BUDGETS_SQL, (profiles,))
        budgets = cur.fetchall()
    return record(now, items, jobs, budgets)


def main(path: str) -> None:
    import psycopg

    stop = os.path.join(os.path.dirname(path), "stop-sampler")
    conn = None
    with open(path, "a", encoding="utf-8") as out:
        while not os.path.exists(stop):
            t = time.time()
            try:
                if conn is None or conn.closed:
                    # 只读连接：数据库拒绝任何写操作（S2b 独立审查低 7）
                    conn = psycopg.connect(database_url(), autocommit=True, options="-c default_transaction_read_only=on")
                out.write(json.dumps(sample(conn)) + "\n")
                out.flush()
            except psycopg.Error as e:  # 数据库一时连不上：记下、下一秒再试，不让压测失败
                out.write(json.dumps({"t": time.time(), "error": type(e).__name__}) + "\n")
                conn = None
            time.sleep(max(0.0, INTERVAL_S - (time.time() - t)))


if __name__ == "__main__":
    main(sys.argv[1])
