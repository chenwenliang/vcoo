"""ISS-029：健康检查标明是否模拟。API 与处理程序任一使用模拟模型服务都算模拟（真实、仅 API 模拟、仅处理程序模拟三种状态）。"""

from __future__ import annotations

from fastapi.testclient import TestClient

from vco.config import get_settings
from vco.worker import main as worker


def _health(monkeypatch, api_fake: bool) -> dict:
    monkeypatch.setenv("VCO_FAKE_MODEL_PROVIDER", "1" if api_fake else "0")
    from vco.api.main import create_app

    with TestClient(create_app()) as c:
        r = c.get("/api/v1/health")
    assert r.status_code == 200
    return r.json()


def _worker_starts(monkeypatch, fake: bool) -> bool:
    monkeypatch.setenv("VCO_FAKE_MODEL_PROVIDER", "1" if fake else "0")
    return worker.record_mode()


def test_real_mode_not_simulated(monkeypatch):
    assert _worker_starts(monkeypatch, False) is False
    # ISS-181 S4 D5：多了 worker（测试库里没有处理程序报到 = none），status、simulated 不变
    assert _health(monkeypatch, api_fake=False) == {"status": "ok", "simulated": False, "worker": "none"}


def test_api_simulated(monkeypatch):
    _worker_starts(monkeypatch, False)
    assert _health(monkeypatch, api_fake=True)["simulated"] is True


def test_only_worker_simulated(monkeypatch):
    assert _worker_starts(monkeypatch, True) is True
    assert _health(monkeypatch, api_fake=False)["simulated"] is True
    # 处理程序以真实方式重启后恢复
    _worker_starts(monkeypatch, False)
    assert _health(monkeypatch, api_fake=False)["simulated"] is False


def test_no_worker_record_uses_api_mode(monkeypatch):
    assert _health(monkeypatch, api_fake=False)["simulated"] is False


def test_production_never_simulated(monkeypatch):
    from vco.config import fake_model_provider

    monkeypatch.setenv("VCO_FAKE_MODEL_PROVIDER", "1")
    s = get_settings().model_copy(update={"env": "production"})
    assert fake_model_provider(s) is False
