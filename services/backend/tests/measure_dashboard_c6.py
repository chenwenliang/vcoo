"""PLAN-015-v1-C6 T1：看板大数据量一次性测量（R-P2-7）。不在每次的测试里（文件名不以 test_ 开头）。

造数用 tests/dashboard_data.seed（与 test_dashboard.py 速度测试同一方法），按比例放大到 1 万个账户 × 730 天（记录了 365 天）。
测三项：首页现算（90 天、带一个筛选）、详情页 9 个指标现算（自定 365 天）、每天定时整批计算。上限沿用现有速度测试与配置：
首页 3 秒、详情页 5 秒、整批不超过 dashboard_build_lease_s。

跑法（先确认没有其他测试在运行：node scripts/tests-busy.mjs）：
  cd services/backend && .venv/bin/python -m pytest tests/measure_dashboard_c6.py -q -s -p no:cacheprovider
可用 VCO_MEASURE_USERS / VCO_MEASURE_DAYS 改规模。结果打印在输出里（以“C6-T1”开头的一行 JSON）。
"""

from __future__ import annotations

import json
import os
import time
from datetime import UTC, date, datetime, timedelta

from sqlalchemy import func, select, text

from tests.dashboard_data import seed
from vco.app import dashboard as D
from vco.config import get_settings
from vco.db import session_scope

TODAY = date(2026, 10, 22)
Y = TODAY - timedelta(days=1)
NOW = datetime(2026, 10, 22, 4, 0, tzinfo=UTC)  # 北京时间 10-22 12:00（与 test_dashboard.py 相同）
USERS = int(os.environ.get("VCO_MEASURE_USERS", "10000"))
DAYS = int(os.environ.get("VCO_MEASURE_DAYS", "730"))
METRICS = ("M3", "M10", "M17", "M20", "M22", "M23", "M27", "M28", "M13")  # 与 test_performance_detail_2000_users_365_days 相同


def test_measure_dashboard_large(monkeypatch):
    monkeypatch.setattr("tests.dashboard_data.today", lambda: TODAY)
    monkeypatch.setattr(D, "utcnow", lambda: NOW)  # 看板自己的“今天”也固定在造数的那天（审查低-3：原来按真实日期算，最近十几天是空的）
    s = get_settings()
    t0 = time.time()
    with session_scope() as db:
        seed(db, "normal", users=USERS, days=DAYS, rec_days=DAYS // 2)
    seeded = time.time() - t0
    with session_scope() as db:
        db.execute(text("analyze"))  # 大量写入后先更新统计信息（ISS-025 中 F10.2 / F10.6 的教训），量的是查询本身
        rows = {t: db.scalar(select(func.count()).select_from(text(t))) for t in ("users", "jobs", "usage_records", "daily_usage", "daily_watch", "daily_loads", "subtitle_versions")}
    with session_scope() as db:
        t1 = time.time()
        data = D.load(db, s)
        load_s = time.time() - t1
        t1 = time.time()
        D.dashboard(D.load(db, s), 90, {"country": "CN"})  # 带筛选的组合第一次打开要现算（含读数据）
        home_s = time.time() - t1
        detail = {}
        for k in METRICS:
            t1 = time.time()
            D.detail(data, k, D.check_detail(s, k, Y - timedelta(days=364), Y, None, {}, None, None, None))
            detail[k] = round(time.time() - t1, 2)
    with session_scope() as db:
        t1 = time.time()
        assert D.build(db, s)
        build_s = time.time() - t1
    out = {
        "users": USERS, "days": DAYS, "rows": rows, "seed_s": round(seeded, 1), "load_s": round(load_s, 2), "home_first_s": round(home_s, 2),
        "detail_s": detail, "detail_worst_s": max(detail.values()), "detail_worst_with_load_s": round(max(detail.values()) + load_s, 2), "daily_build_s": round(build_s, 1),
        "limits": {"home_s": 3, "detail_s": 5, "daily_build_s": s.dashboard_build_lease_s},
    }
    print("C6-T1 " + json.dumps(out, ensure_ascii=False))
