"""ISS-181 S2 修订 2：压测专用的用时记录（查 200 / 300 人时接口慢的原因）。只在设了 api_timing_log 时记，默认不记。"""

from __future__ import annotations

import json
import time

from fastapi.testclient import TestClient

from tests.conftest import WEB, login
from vco.config import get_settings


def _app(monkeypatch, out=None):
    if out is not None:
        monkeypatch.setenv("VCO_API_TIMING_LOG", str(out))
    get_settings.cache_clear()
    from vco.api.main import create_app

    return create_app()


def test_timing_log_records_requests_and_loop(monkeypatch, tmp_path):
    """每个请求一行：接口用路径模板、状态码、用时；用了数据库的记等名额的秒数，没用的为空；每秒一行事件循环延迟、线程、名额"""
    try:
        app = _app(monkeypatch, tmp_path)
        with TestClient(app, base_url=WEB) as c:
            login(c)
            assert c.get("/api/v1/me/preferences").status_code == 200
            assert c.get("/api/v1/jobs/job_nope/snapshot").status_code == 404
            time.sleep(1.3)
        rows = [json.loads(x) for f in tmp_path.glob("requests-*.jsonl") for x in f.read_text().splitlines()]
        pref = [r for r in rows if r["ep"] == "/me/preferences"]  # 路由里的写法（不带 /api/v1，与压测工具的接口名一致）
        assert len(pref) == 1 and pref[0]["status"] == 200 and pref[0]["m"] == "GET"
        assert pref[0]["db_wait_s"] is not None and 0 <= pref[0]["db_wait_s"] < 1
        assert 0 <= pref[0]["first_s"] <= pref[0]["dur_s"]
        assert any(r["ep"] == "/jobs/{job_id}/snapshot" and r["status"] == 404 for r in rows)  # 路径模板，不带具体编号
        loops = [json.loads(x) for f in tmp_path.glob("loop-*.jsonl") for x in f.read_text().splitlines()]
        assert loops and {"lag_max_s", "lag_mean_s", "threads_busy", "slots_in_use"} <= loops[0].keys()
    finally:
        get_settings.cache_clear()


def test_timing_log_off_by_default(monkeypatch, tmp_path):
    """默认不记（正式运行不设这一项）"""
    monkeypatch.delenv("VCO_API_TIMING_LOG", raising=False)
    monkeypatch.chdir(tmp_path)
    try:
        assert get_settings().api_timing_log == ""
        app = _app(monkeypatch)
        assert "RequestTiming" not in [getattr(m.cls, "__name__", "") for m in app.user_middleware]
    finally:
        get_settings.cache_clear()
