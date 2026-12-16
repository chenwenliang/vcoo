"""ISS-181 S2（PLAN-025-v4-S2 D5）：经 PgBouncer（事务模式）逐项实际执行后端用到的数据库用法，结果写 JSON。

只在压测容器里、开着 PgBouncer 时运行（scripts/load-stack.sh 设 VCO_LOAD_PGBOUNCER=1）：
  docker exec -w /tmp vco-load /venv/bin/python /repo/tests/load/pgb_check.py /out/pgb_check.json
容器里的 VCO_DATABASE_URL 是直连地址（5432）；经 PgBouncer 的地址按同一地址换成 6432 端口（与 infra/load/entrypoint.sh 相同）。
逐项：事务级锁（pg_advisory_xact_lock / pg_try_advisory_xact_lock）、set local、pg_notify 提交后才送到直连的监听、
同一语句多次执行（psycopg 自动预备）、数据库那头的连接被断开后连接池照常恢复（pool_pre_ping）。
"""

from __future__ import annotations

import json
import os
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import psycopg
from sqlalchemy import create_engine, text

DIRECT = os.environ["VCO_DATABASE_URL"]
VIA = DIRECT.replace(":5432/", ":6432/")
KEY = 0x5643_F1C0  # 只在这个检查里用的锁编号


def engine():
    return create_engine(VIA, pool_pre_ping=True, pool_size=10, max_overflow=10)


def check_xact_lock(e) -> dict:
    held, release = threading.Event(), threading.Event()

    def holder():
        with e.begin() as c:
            c.execute(text("select pg_advisory_xact_lock(:k)"), {"k": KEY})
            held.set()
            release.wait(10)

    t = threading.Thread(target=holder)
    t.start()
    held.wait(10)
    with e.begin() as c:
        blocked = not c.scalar(text("select pg_try_advisory_xact_lock(:k)"), {"k": KEY})
    release.set()
    t.join()
    with e.begin() as c:
        free_after = bool(c.scalar(text("select pg_try_advisory_xact_lock(:k)"), {"k": KEY}))
    return {"ok": blocked and free_after, "blocked_while_held": blocked, "free_after_commit": free_after}


def check_set_local(e) -> dict:
    with e.begin() as c:
        default = c.scalar(text("show lock_timeout"))
    with e.begin() as c:
        c.execute(text("set local lock_timeout = '5s'"))
        inside = c.scalar(text("show lock_timeout"))
    with e.begin() as c:
        after = c.scalar(text("show lock_timeout"))
    return {"ok": inside == "5s" and after == default, "inside": inside, "after": after, "default": default}


def check_notify(e) -> dict:
    got: list[tuple[float, str]] = []
    with psycopg.connect(DIRECT.replace("postgresql+psycopg://", "postgresql://"), autocommit=True) as lc:
        lc.execute("LISTEN vco_pgb_check")
        with e.connect() as c:
            tx = c.begin()
            c.execute(text("select pg_notify('vco_pgb_check', 'x')"))
            before = list(lc.notifies(timeout=0.5, stop_after=1))
            t0 = time.time()
            tx.commit()
        for n in lc.notifies(timeout=3, stop_after=1):
            got.append((time.time() - t0, n.payload))
    return {"ok": not before and len(got) == 1 and got[0][1] == "x", "before_commit": len(before), "after_commit": len(got), "delay_s": round(got[0][0], 3) if got else None}


def check_prepared(e) -> dict:
    """同一语句在很多并发事务里各执行多次（超过 psycopg 的自动预备门槛 5 次），PgBouncer 换着服务器连接给"""
    errors: list[str] = []

    def work(i: int) -> None:
        try:
            for j in range(20):
                with e.begin() as c:
                    v = c.scalar(text("select cast(:a as int) + cast(:b as int)"), {"a": i, "b": j})
                    assert v == i + j
                    c.execute(text("select count(*) from jobs where owner_id = :o"), {"o": f"u{i}"})
        except Exception as ex:  # 记下来，作为结果
            errors.append(repr(ex)[:300])

    with ThreadPoolExecutor(20) as ex:
        list(ex.map(work, range(40)))
    return {"ok": not errors, "errors": errors[:5], "error_count": len(errors), "transactions": 40 * 20}


def check_reconnect(e) -> dict:
    with e.begin() as c:
        c.execute(text("select 1"))
    with psycopg.connect(DIRECT.replace("postgresql+psycopg://", "postgresql://"), autocommit=True) as dc:
        killed = dc.execute(
            "select count(pg_terminate_backend(pid)) from pg_stat_activity where backend_type = 'client backend' and pid <> pg_backend_pid() and datname = current_database()"
        ).fetchone()[0]
    time.sleep(0.5)
    errors = []
    for _ in range(5):
        try:
            with e.begin() as c:
                c.execute(text("select 1"))
        except Exception as ex:
            errors.append(repr(ex)[:300])
    return {"ok": killed > 0 and not errors, "killed_server_connections": killed, "errors_after": errors}


def main(out: str) -> None:
    e = engine()
    res = {"via": VIA.split("@")[-1], "direct": DIRECT.split("@")[-1]}
    for name, fn in (("xact_lock", check_xact_lock), ("set_local", check_set_local), ("notify", check_notify), ("prepared", check_prepared), ("reconnect", check_reconnect)):
        try:
            res[name] = fn(e)
        except Exception as ex:
            res[name] = {"ok": False, "error": repr(ex)[:500]}
    res["all_ok"] = all(v.get("ok") for k, v in res.items() if isinstance(v, dict))
    with open(out, "w", encoding="utf-8") as f:
        json.dump(res, f, ensure_ascii=False, indent=2)
    print(json.dumps(res, ensure_ascii=False))


if __name__ == "__main__":
    main(sys.argv[1])
