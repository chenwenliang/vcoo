"""ISS-181 S2b C5 等锁记录（PLAN-025-v4-S2b 修订 1）：压测进行中在容器里每秒只读查一次数据库，记下哪些连接在等锁、被谁挡着、
双方正在执行的语句与已执行多久。只在需要查等锁时手动启动（不接进 run.py，不改其他压测工具）：
  docker exec -d -w /tmp vco-load /venv/bin/python /repo/tests/load/lockwatch.py /out/locks.jsonl
结果目录里出现 stop-sampler 时停止（与 sampler.py 相同）。每秒一行：
{"t": 数据库时间, "waits": [[等的进程, 等的类型, 等的对象, 已等秒数, 等的语句, [挡着它的进程…]], ...], "blockers": {进程: [状态, 事务已开秒数, 语句]}}
语句只留前 300 个字符（参数已是 $1 这样的占位，不含用户数据）。
"""

from __future__ import annotations

import json
import os
import sys
import time

INTERVAL_S = 1.0
QUERY_CHARS = 300

WAITS_SQL = (
    "select a.pid, a.wait_event_type, a.wait_event, extract(epoch from clock_timestamp() - a.query_start), left(a.query, %s), pg_blocking_pids(a.pid) "
    "from pg_stat_activity a where a.wait_event_type = 'Lock' and a.datname = current_database()"
)
BLOCKERS_SQL = "select a.pid, a.state, extract(epoch from clock_timestamp() - a.xact_start), left(a.query, %s) from pg_stat_activity a where a.pid = any(%s)"


def _num(v):
    return None if v is None else round(float(v), 3)


def record(now, waits: list, blockers: list) -> dict:
    """整理成一行（纯函数，便于测试）"""
    return {
        "t": _num(now),
        "waits": [[pid, wt, we, _num(age), q, list(by or [])] for pid, wt, we, age, q, by in waits],
        "blockers": {str(pid): [st, _num(age), q] for pid, st, age, q in blockers},
    }


def database_url() -> str:
    return os.environ["VCO_DATABASE_URL"].replace("postgresql+psycopg://", "postgresql://", 1)


def sample(conn) -> dict:
    with conn.cursor() as cur:
        cur.execute("select extract(epoch from clock_timestamp())")
        now = cur.fetchone()[0]
        cur.execute(WAITS_SQL, (QUERY_CHARS,))
        waits = cur.fetchall()
        pids = sorted({p for w in waits for p in (w[5] or [])})
        blockers = []
        if pids:
            cur.execute(BLOCKERS_SQL, (QUERY_CHARS, pids))
            blockers = cur.fetchall()
    return record(now, waits, blockers)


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
                out.write(json.dumps(sample(conn), ensure_ascii=False) + "\n")
                out.flush()
            except psycopg.Error as e:  # 数据库一时连不上：记下、下一秒再试，不让压测失败
                out.write(json.dumps({"t": time.time(), "error": type(e).__name__}) + "\n")
                conn = None
            time.sleep(max(0.0, INTERVAL_S - (time.time() - t)))


if __name__ == "__main__":
    main(sys.argv[1])
