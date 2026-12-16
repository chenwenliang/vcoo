"""测试环境：独立数据库 vco_test（分路同时跑时每一路用自己的 vco_test_gw0、vco_test_gw1…），真实 PostgreSQL，每个测试前清空数据。"""

from __future__ import annotations

import atexit
import functools
import base64
import logging
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

# 各路共用一个库会互相清空数据（PLAN-033 修订 1）
_WORKER = os.environ.get("PYTEST_XDIST_WORKER")
TEST_DB = f"vco_test_{_WORKER}" if _WORKER else "vco_test"
if _WORKER:
    subprocess.run(["createdb", "-O", "vco", TEST_DB], capture_output=True)

os.environ.update(
    {
        "VCO_ENV": "test",
        "VCO_DATABASE_URL": f"postgresql+psycopg://vco:vco-dev-only@127.0.0.1:5432/{TEST_DB}",
        "VCO_WEB_ORIGIN": "http://127.0.0.1:8710",
        "VCO_API_ORIGIN": "http://127.0.0.1:8710",
        "VCO_EXTENSION_IDS": "abcdefghijklmnopabcdefghijklmnop",
        "VCO_MASTER_KEYS": "1:" + base64.b64encode(b"k" * 32).decode() + ",2:" + base64.b64encode(b"m" * 32).decode(),
        "VCO_CURRENT_KEY_VERSION": "1",
        "VCO_TOKEN_SECRET": "test-secret-test-secret-test-secret-0123",
        "VCO_EMAIL_MODE": "dev_outbox",
        "VCO_MAIL_HOST_ALLOWLIST": "localhost,127.0.0.1",  # 本机假 SMTP（tests/smtp_stub.py）：公共实例的内网检查放行（PLAN-015-v1-C2 Q8）
        "VCO_GOOGLE_CLIENT_ID": "",
        "VCO_GOOGLE_CLIENT_SECRET": "",
        "VCO_AUDIO_DIR": tempfile.mkdtemp(prefix="vco-audio-test-"),
        # 发布管理（F18.7）的安装包文件夹与开发服务分开
        "VCO_RELEASE_DIR": tempfile.mkdtemp(prefix="vco-release-test-"),
    }
)
# 测试结束删除本次的临时声音目录（2026-10-12 第二次独立审查：累积 103 个、约 583 MB）
atexit.register(shutil.rmtree, os.environ["VCO_AUDIO_DIR"], True)
atexit.register(shutil.rmtree, os.environ["VCO_RELEASE_DIR"], True)

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402
from sqlalchemy import text  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
WEB = "http://127.0.0.1:8710"


@pytest.fixture(scope="session", autouse=True)
def _migrate():
    subprocess.run([sys.executable, "-m", "alembic", "upgrade", "head"], cwd=ROOT, check=True, env=os.environ.copy())


@pytest.fixture(autouse=True)
def _clean(_migrate):
    from vco.db import get_engine
    from vco.models import Base

    names = ", ".join(t.name for t in Base.metadata.sorted_tables)
    with get_engine().begin() as c:
        c.execute(text(f"truncate {names} restart identity cascade"))
        # 参考价格表（F18.5）清空后补回迁移导入的内容：算费用的测试都按它算
        for table, rows in price_seed().items():
            c.execute(Base.metadata.tables[table].insert(), rows)
        # 插件当前版本（F18.7）清空后补回迁移导入的 0.2.0：安装页、下载、插件提示的测试都按它
        for table, rows in release_seed().items():
            c.execute(Base.metadata.tables[table].insert(), rows)
    yield


@pytest.fixture(autouse=True)
def _worker_executor_mode(monkeypatch):
    """ISS-181 S1.5：设 VCO_TEST_WORKER_EXECUTOR=async 时，测试里直接调用的 process_one / process_item 改走执行器方式的代码
    （见 tests/executor_mode.py）；不设时照旧（执行槽方式）"""
    if os.environ.get("VCO_TEST_WORKER_EXECUTOR") == "async":
        from tests.executor_mode import install

        install(monkeypatch)
    yield


@pytest.fixture(autouse=True)
def _no_swallowed_worker_errors(request, caplog):
    """处理程序把意外错误当场处理、只写日志（C1）：测试里出了这种错误（如假服务内的检查失败）也会被吞掉、测试照样通过。
    记下了就让测试失败；预期会出错的测试标 @pytest.mark.worker_errors_expected（C1 审查低 7）"""
    yield
    if request.node.get_closest_marker("worker_errors_expected"):
        return
    records = caplog.get_records("setup") + caplog.get_records("call")  # 到这里（收尾阶段）caplog.records 只有收尾阶段的记录
    bad = [r for r in records if r.name.startswith("vco.worker") and r.levelno >= logging.ERROR and r.exc_info]
    assert not bad, "处理程序记下了意外错误：" + "; ".join(f"{r.name}: {r.getMessage()} ({r.exc_info[1]!r})" for r in bad)


@functools.lru_cache
def _migration(pattern: str):
    import importlib.util

    path = next((ROOT / "migrations" / "versions").glob(pattern))
    spec = importlib.util.spec_from_file_location(path.stem, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def release_seed() -> dict[str, list[dict]]:
    """迁移 c6e8a0b2d4f7 导入的当前版本（表名 → 行），并把安装包放回测试用的文件夹。"""
    return _migration("*_f18_7_releases.py").seed()


def price_seed() -> dict[str, list[dict]]:
    """迁移 a3c5e7f9b1d4 写入的价格表（表名 → 行；与改动前 pricing.json 相同）。"""
    import importlib.util

    path = next((ROOT / "migrations" / "versions").glob("*_f18_5_prices.py"))
    spec = importlib.util.spec_from_file_location("f18_5_prices", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod.seed()


@pytest.fixture
def big_first_batch(monkeypatch):
    """第一批也按 40 句：给验接着生成 / 共享 / 崩溃接手 / 错位重请求规则的旧测试用（用 pytestmark 引用）——那些规则与
    第一批大小无关，数字按 40 句一批写；第一批先翻 8 句由 test_iss180 验（ISS-180，PLAN-023-v2 第六节）"""
    from vco.domain import translation as T

    monkeypatch.setattr(T, "FIRST_BATCH_SENTENCES", T.BATCH_SENTENCES)


@pytest.fixture
def app():
    from vco.api.main import create_app

    return create_app()


@pytest.fixture
def client(app):
    with TestClient(app, base_url=WEB) as c:
        yield c


TEST_PASSWORD = "Test-pass1"


def captcha(client: TestClient) -> dict:
    """取一张校验码并读出答案（测试环境的 /dev/captcha-answer，PLAN-009-v1-F04.9 Q4）。"""
    cid = client.get("/api/v1/auth/captcha").json()["captcha_id"]
    return {"captcha_id": cid, "captcha_answer": client.get("/api/v1/dev/captcha-answer", params={"captcha_id": cid}).json()["answer"]}


def register(client: TestClient, email: str, password: str = TEST_PASSWORD, lang: str = "zh", **over):
    from vco.domain.legal import LEGAL_VERSION

    body = {"email": email, "password": password, "terms_version": LEGAL_VERSION, "ui_language": lang, **captcha(client), **over}
    return client.post("/api/v1/auth/register", json=body)


def login(client: TestClient, email: str = "lin@example.com", lang: str = "zh", password: str = TEST_PASSWORD) -> dict:
    """测试共用的登录：没注册过就注册（注册即登录），注册过就用密码登录。"""
    r = register(client, email, password, lang)
    if r.status_code == 409 and r.json()["code"] == "auth.email_taken":
        r = client.post("/api/v1/auth/login", json={"email": email, "password": password, **captcha(client)})
    assert r.status_code == 200, r.text
    client.headers["x-vco-csrf"] = client.cookies.get("vco_csrf")
    return r.json()["user"]


def new_client(app) -> TestClient:
    return TestClient(app, base_url=WEB)
