"""B2 依赖与运行环境固定（PLAN-015-v1-B2，R-P2-17、27）。

T3：代码直接 import 的第三方库都写在 pyproject.toml 里；pyproject.toml 与 requirements.lock 版本一致；本机装的与锁定的一致。
T6、T7：API、处理程序启动时自检防内网访问的连接方式真的生效（http_call.check_guard），没生效就拒绝启动。
全部不联网、不调用模型。
"""

from __future__ import annotations

import ast
import importlib.metadata as md
import re
import sys
import tomllib
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

from vco.adapters import http_call

BACKEND = Path(__file__).resolve().parents[1]
LOCK = BACKEND / "requirements.lock"
SCANNED = ("vco", "migrations", "tests")
# 不由锁定文件管的：本项目自己、安装工具本身
NOT_LOCKED = {"vco-backend", "pip", "setuptools", "wheel"}


def _norm(name: str) -> str:
    return re.sub(r"[-_.]+", "-", name).lower()


def _split(req: str) -> tuple[str, str | None]:
    """'psycopg[binary]==3.3.6' → ('psycopg', '3.3.6')；不是写死版本的写法版本为 None。"""
    m = re.fullmatch(r"\s*([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*(?:==\s*([^\s;,]+)|[<>!~=][^;]*)?\s*(?:;.*)?", req)
    assert m, f"看不懂的依赖写法：{req}"
    return _norm(m.group(1)), m.group(2)


def declared() -> dict[str, str | None]:
    project = tomllib.loads((BACKEND / "pyproject.toml").read_text())["project"]
    reqs = list(project["dependencies"]) + [r for group in project.get("optional-dependencies", {}).values() for r in group]
    return dict(_split(r) for r in reqs)


def locked(text: str | None = None) -> dict[str, str]:
    out = {}
    for line in (LOCK.read_text() if text is None else text).splitlines():
        line = line.split("#", 1)[0].strip()
        if line:
            name, version = _split(line)
            assert version, f"锁定文件每一行都要写死版本：{line}"
            out[name] = version
    return out


def imported_modules(roots: list[Path]) -> set[str]:
    """这些目录下 .py 文件直接 import 的顶层模块（不含相对导入）。"""
    mods: set[str] = set()
    for root in roots:
        for p in root.rglob("*.py"):
            for n in ast.walk(ast.parse(p.read_text(), str(p))):
                if isinstance(n, ast.Import):
                    mods |= {a.name.split(".")[0] for a in n.names}
                elif isinstance(n, ast.ImportFrom) and n.level == 0 and n.module:
                    mods.add(n.module.split(".")[0])
    return mods


def undeclared(roots: list[Path], decl: dict[str, str | None]) -> dict[str, list[str]]:
    """直接 import 了、但没写进 pyproject.toml 的第三方库：{模块: 它所属的安装包}。"""
    local = {p.stem for root in roots for p in root.rglob("*.py")} | {p.name for root in roots for p in root.rglob("*") if p.is_dir()} | {r.name for r in roots}
    owners = md.packages_distributions()
    out = {}
    for mod in sorted(imported_modules(roots) - set(sys.stdlib_module_names) - local):
        dists = owners.get(mod)
        if not dists or not any(_norm(d) in decl for d in dists):
            out[mod] = dists or []
    return out


def installed() -> dict[str, str]:
    return {_norm(d.metadata["Name"]): d.version for d in md.distributions() if _norm(d.metadata["Name"]) not in NOT_LOCKED}


def mismatches(have: dict[str, str | None], want: dict[str, str]) -> list[str]:
    out = [f"{n}：{v} ≠ 锁定的 {want[n]}" for n, v in sorted(have.items()) if n in want and v != want[n]]
    out += [f"{n}：锁定文件里没有" for n in sorted(set(have) - set(want))]
    return out


# ---------------- T3 依赖都声明了、版本一致 ----------------


def test_t3_imports_declared():
    bad = undeclared([BACKEND / r for r in SCANNED], declared())
    assert not bad, f"代码直接 import 了、但 pyproject.toml 没写的库（请写进依赖并重新生成 requirements.lock）：{bad}"


def test_t3_declared_pinned_and_locked():
    decl = declared()
    assert all(decl.values()), f"pyproject.toml 的依赖都要写死版本：{[n for n, v in decl.items() if not v]}"
    bad = mismatches(decl, locked())
    assert not bad, f"pyproject.toml 与 requirements.lock 不一致：{bad}"


def test_t3_installed_matches_lock():
    have, want = installed(), locked()
    bad = mismatches(have, want) + [f"{n}：锁定了 {v} 但没装" for n, v in sorted(want.items()) if n not in have]
    assert not bad, f"本机装的与 requirements.lock 不一致（按 README 的命令重新安装，或确实要升级时重新生成锁定文件）：{bad}"


# ---------------- T4 依赖检查真的能抓住问题（模拟） ----------------


def test_t4_catches_undeclared_import(tmp_path):
    (tmp_path / "pkg").mkdir()
    (tmp_path / "pkg" / "a.py").write_text("import httpx\nimport anyio\nfrom pkg import b\n")
    (tmp_path / "pkg" / "b.py").write_text("import os\n")
    assert undeclared([tmp_path / "pkg"], {"httpx": "0.28.1"}) == {"anyio": ["anyio"]}


def test_t4_catches_version_drift():
    want = {"httpx": "0.28.1", "anyio": "4.15.1"}
    assert mismatches({"httpx": "0.28.1", "anyio": "4.15.1"}, want) == []
    assert mismatches({"httpx": "0.28.2", "anyio": "4.15.1"}, want) == ["httpx：0.28.2 ≠ 锁定的 0.28.1"]
    assert mismatches({"httpx": "0.28.1", "rich": "14.0.0"}, want) == ["rich：锁定文件里没有"]


def test_t4_lock_lines_must_be_pinned():
    assert locked("# 说明\nhttpx==0.28.1  # 注释\n\nPyJWT==2.15.0\n") == {"httpx": "0.28.1", "pyjwt": "2.15.0"}
    with pytest.raises(AssertionError, match="写死版本"):
        locked("httpx>=0.28\n")


# ---------------- T6、T7 启动自检 ----------------


def test_t6_guard_check_passes():
    http_call.check_guard()


class _NoPool:
    """内部写法变了：连接池不在原来的地方。"""

    def __init__(self, *a, **k):
        pass


def test_t7_fails_when_pool_internals_change(monkeypatch):
    monkeypatch.setattr(http_call.httpx, "HTTPTransport", _NoPool)
    with pytest.raises(http_call.GuardCheckFailed, match="防内网访问"):
        http_call.check_guard()


def test_t7_fails_when_guarded_backend_not_used(monkeypatch):
    # 连接池换上了，但实际连接没经过我们的检查（连接方式被忽略）：走默认连接，这里让它连不上，不联网
    def plain(exempt=None, resolver=None):
        return httpx.HTTPTransport(trust_env=False)

    def refuse(self, host, port, timeout=None, local_address=None, socket_options=None):
        raise http_call.httpcore.ConnectError("test: no network")

    monkeypatch.setattr(http_call, "guarded_transport", plain)
    monkeypatch.setattr(http_call.httpcore.SyncBackend, "connect_tcp", refuse)
    with pytest.raises(http_call.GuardCheckFailed, match="ConnectError"):
        http_call.check_guard()


def test_t7_fails_when_request_succeeds(monkeypatch):
    monkeypatch.setattr(http_call, "guarded_transport", lambda exempt=None, resolver=None: httpx.MockTransport(lambda r: httpx.Response(200)))
    with pytest.raises(http_call.GuardCheckFailed, match="意外"):
        http_call.check_guard()


def _broken(monkeypatch):
    def fail():
        raise http_call.GuardCheckFailed("防内网访问的连接检查没有生效（测试）")

    monkeypatch.setattr(http_call, "check_guard", fail)


def test_t7_api_refuses_to_start(monkeypatch, app):
    _broken(monkeypatch)
    with pytest.raises(http_call.GuardCheckFailed):
        with TestClient(app):
            pass


def test_t7_worker_refuses_to_start(monkeypatch):
    from vco.worker import main as worker

    _broken(monkeypatch)
    monkeypatch.setattr(worker, "beat", lambda *a, **k: pytest.fail("自检没通过却开始工作"))
    with pytest.raises(http_call.GuardCheckFailed):
        worker.run()
