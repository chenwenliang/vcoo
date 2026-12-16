"""M4.8 安全与稳定性审查的修复（PLAN-006-v2-M4.8，T3 发现处置：用户 2026-10-18“F1–F11 按建议”）。

每条测试写明对应的发现编号；都在模拟环境 / 测试库中运行，不访问真实网络。
"""

from __future__ import annotations

import httpcore
import httpx
import pytest

from vco.adapters import http_call
from tests.test_engine import _parallel  # noqa: F401（录音测试与 test_audio_path 同样设置：不等真实时间、按音量切段）
from vco.adapters.http_call import Attempt, CallError, guarded_transport

# ---------- F1：连接那一刻检查实际要连的 IP（DNS 重绑定，ISS-008 ②） ----------


class _Rebinding:
    """假的域名解析：第一次（保存 / 调用前检查）给公网地址，之后给内网地址。"""

    def __init__(self, *answers: list[str]):
        self.answers, self.calls = list(answers), 0

    def __call__(self, host: str, port: int) -> list[str]:
        self.calls += 1
        return self.answers[min(self.calls - 1, len(self.answers) - 1)]


@pytest.fixture
def connects(monkeypatch):
    """记录真正建立连接时用的地址；不真的连（返回连接失败）。"""
    seen: list[tuple[str, int]] = []

    def fake_connect(self, host, port, timeout=None, local_address=None, socket_options=None):
        seen.append((host, port))
        raise httpcore.ConnectError("test: no network")

    monkeypatch.setattr(httpcore.SyncBackend, "connect_tcp", fake_connect)
    return seen


def _client(resolver, exempt=()) -> httpx.Client:
    return httpx.Client(transport=guarded_transport(exempt=exempt, resolver=resolver), follow_redirects=False, trust_env=False)


def test_f1_check_public_then_connect_private_is_refused(connects):
    from vco.domain.endpoints import check_endpoint

    dns = _Rebinding(["93.184.216.34"], ["127.0.0.1"])
    url = check_endpoint("https://ai.xiaohei.example/v1", public_instance=True, allowlist=[], resolver=dns)
    attempts: list[Attempt] = []
    with _client(dns) as http, pytest.raises(CallError) as e:
        http_call.send(http, "translate", attempts, lambda: http.post(f"{url}/chat/completions", headers={"Authorization": "Bearer sk-secret"}, json={}))
    assert e.value.code == "model.unexpected_redirect" and e.value.blocked
    assert connects == []  # 一次都没连，密钥没有发出
    assert [a.outcome for a in attempts] == ["error"]  # 不重试


@pytest.mark.parametrize("ip", ["10.0.0.5", "169.254.169.254", "::1", "::ffff:127.0.0.1", "100.64.0.1"])
def test_f1_any_private_answer_blocks(connects, ip):
    with _client(lambda h, p: ["93.184.216.34", ip]) as http, pytest.raises(CallError):
        http_call.send(http, "translate", [], lambda: http.get("https://ai.example.com/v1"))
    assert connects == []


def test_f1_connects_to_the_checked_ip(connects):
    with _client(lambda h, p: ["93.184.216.34"]) as http, pytest.raises(CallError) as e:
        http_call.send(http, "translate", [], lambda: http.get("https://ai.example.com/v1"))
    # 连的是检查过的 IP，不是让底层按域名再查一次
    assert connects and all(c == ("93.184.216.34", 443) for c in connects)
    assert e.value.code == "model.network_error" and not e.value.blocked


def test_f1_allowlisted_self_hosted_address_unchanged(connects):
    # 自建部署放行的本地模型地址照常连（按域名，交给系统解析）
    dns = _Rebinding(["127.0.0.1"])
    with _client(dns, exempt=[("localhost", 8443)]) as http, pytest.raises(CallError):
        http_call.send(http, "asr", [], lambda: http.get("https://localhost:8443/v1"))
    assert connects[0] == ("localhost", 8443) and dns.calls == 0


def test_f1_exempt_hosts_only_when_not_public():
    from vco.adapters.http_call import exempt_hosts
    from vco.config import Settings

    allow = ["https://localhost:8443/v1", "http://127.0.0.1:9000"]
    assert exempt_hosts(Settings(public_instance=True, model_endpoint_allowlist=allow)) == frozenset()
    assert exempt_hosts(Settings(public_instance=False, model_endpoint_allowlist=allow)) == frozenset({("localhost", 8443), ("127.0.0.1", 9000)})


def test_f1_real_clients_use_the_guard():
    from vco.adapters import asr, models, translate

    for make in (translate.http_client, asr.http_client, models.default_http):
        with make() as http:
            assert isinstance(http._transport._pool._network_backend, http_call.GuardedBackend)


def test_f1_httpcore_version_checked():
    # guarded_transport 用到 httpcore 连接池的内部属性，只在这个版本上核对过；升级 httpcore 时须重新核对再改这里
    assert httpcore.__version__ == "1.0.9"
    t = guarded_transport(exempt=())
    assert t._pool._ssl_context is not None and isinstance(t._pool._network_backend, http_call.GuardedBackend)


def test_f1_tries_next_address_after_timeout(monkeypatch):
    """第一个地址连接超时、第二个能连：按系统给的顺序接着试（与系统自己连接时相同；独立审查低 1）"""
    seen = []

    def fake_connect(self, host, port, timeout=None, local_address=None, socket_options=None):
        seen.append(host)
        if host == "2606:4700::1111":
            raise httpcore.ConnectTimeout("IPv6 dropped")
        return "connected"

    monkeypatch.setattr(httpcore.SyncBackend, "connect_tcp", fake_connect)
    backend = http_call.GuardedBackend((), lambda h, p: ["2606:4700::1111", "93.184.216.34"])
    assert backend.connect_tcp("ai.example.com", 443)._inner == "connected"  # A2 起连接外面包一层总时长检查（_DeadlineStream）
    assert seen == ["2606:4700::1111", "93.184.216.34"]


def test_f1_system_resolver_keeps_order(monkeypatch):
    import socket

    from vco.domain import endpoints

    # 系统先给 IPv4、再给 IPv6（按字符串排序会颠倒）；重复的去掉
    infos = [(socket.AF_INET, 1, 6, "", ("93.184.216.34", 443)), (socket.AF_INET6, 1, 6, "", ("2606:4700::1111", 443, 0, 0)), (socket.AF_INET, 1, 6, "", ("93.184.216.34", 443))]
    monkeypatch.setattr(endpoints.socket, "getaddrinfo", lambda *a, **k: infos)
    assert endpoints.system_resolver("ai.example.com", 443) == ["93.184.216.34", "2606:4700::1111"]


def test_f1_client_ignores_cert_env(monkeypatch, tmp_path):
    from vco.adapters import translate

    monkeypatch.setenv("SSL_CERT_FILE", str(tmp_path / "missing.pem"))  # trust_env=True 时会读它并报错
    with translate.http_client() as http:
        assert isinstance(http._transport._pool._network_backend, http_call.GuardedBackend)


def test_f1_capability_test_reports_blocked_address(connects):
    from vco.adapters.models import run_capability_test

    with _client(lambda h, p: ["192.168.1.10"]) as http:
        r = run_capability_test(http, "openai_compatible", "translation", "https://ai.example.com/v1", "gpt-x", "sk-secret")
    assert r.error_code == "profile.endpoint_blocked"  # 与保存时同样的说明（网站已有文字）
    assert connects == []


def test_f1_translation_job_blocked_code_is_blocking():
    from vco.worker import human

    assert "model.unexpected_redirect" in human.BLOCKING  # 任务进入“需要处理”（与调用前检查不通过时相同）


# ---------- F2：建任务时后台检查视频最长 2 小时 ----------


def _resolve(client, vid="dQw4w9WgXcQ", duration_ms=None):
    body = {"platform": "youtube", "platform_video_id": vid, **({"duration_ms": duration_ms} if duration_ms is not None else {})}
    return client.post("/api/v1/videos/resolve", json=body).json()["video"]["id"]


@pytest.mark.parametrize("video_ms,meta_ms", [(None, 5 * 3600_000), (600_000, 2 * 3600_000 + 1)])
def test_f2_create_job_over_two_hours_refused(client, video_ms, meta_ms):
    from sqlalchemy import func, select

    from tests.conftest import login
    from vco.db import session_scope
    from vco.models import Job

    login(client)
    vid = _resolve(client, duration_ms=video_ms)
    r = client.post("/api/v1/jobs", json={"video_id": vid, "target_language": "zh-Hans", "domain": {"id": "computing"}, "source_path": "human_caption", "video_meta": {"title": "Live", "duration_ms": meta_ms}}, headers={"Idempotency-Key": "key-f2-00001"})
    assert r.status_code == 422
    body = r.json()
    assert body["code"] == "request.invalid" and body["details"]["reason"] == "too_long"  # 与面板认出视频时的原因相同
    assert body["details"]["max_duration_ms"] == 2 * 3600_000
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(Job)) == 0


def test_f2_wrong_registered_duration_does_not_block(client, app):
    """视频登记的时长（所有账户共用，第一次认出时写入）错了也不挡：只看这次请求带的时长，与面板相同（独立审查中 1）"""
    from tests.conftest import login, new_client

    login(client, "a@example.com")
    vid = _resolve(client, duration_ms=10 * 3600_000)  # 有人先报了 10 小时
    c2 = new_client(app)
    login(c2, "b@example.com")
    r = c2.post("/api/v1/jobs", json={"video_id": vid, "target_language": "zh-Hans", "domain": {"id": "computing"}, "source_path": "human_caption", "video_meta": {"title": "Ok", "duration_ms": 600_000}}, headers={"Idempotency-Key": "key-f2-00003"})
    assert r.status_code == 201


def test_f2_exactly_two_hours_still_allowed(client):
    from tests.conftest import login

    login(client)
    vid = _resolve(client, duration_ms=2 * 3600_000)
    r = client.post("/api/v1/jobs", json={"video_id": vid, "target_language": "zh-Hans", "domain": {"id": "computing"}, "source_path": "human_caption", "video_meta": {"title": "Ok", "duration_ms": 2 * 3600_000}}, headers={"Idempotency-Key": "key-f2-00002"})
    assert r.status_code == 201


# ---------- F3：删掉不起作用的设置项 ----------


def test_f3_no_dead_active_jobs_setting():
    from vco.config import Settings

    assert "max_active_jobs_per_user" not in Settings.model_fields  # 实际固定为 1 个（数据库规则），见 test_jobs 同时只能一个任务的测试


# ---------- F6：每天清理过期 / 退出超过 30 天的登录记录 ----------


def test_f6_maintenance_removes_old_sessions(client):
    from datetime import timedelta

    from sqlalchemy import select, update

    from tests.conftest import login
    from tests.test_auth_google_extension import ext_login
    from vco.db import session_scope
    from vco.app.common import utcnow
    from vco.models import AuthSession, RefreshToken
    from vco.worker import main as worker

    login(client)
    ext_login(client)  # 一个插件登录（带换新凭据）
    now = utcnow()
    with session_scope() as db:
        ids = [s.id for s in db.scalars(select(AuthSession).order_by(AuthSession.created_at))]
        assert len(ids) == 2 and db.scalars(select(RefreshToken)).first() is not None
        web, ext = ids
    # 插件登录 31 天前过期、网站登录 31 天前退出：都该删；另造两份“过期 / 退出不到 30 天”与一份正常的，不能删
    with session_scope() as db:
        db.execute(update(AuthSession).where(AuthSession.id == ext).values(expires_at=now - timedelta(days=31)))
        db.execute(update(AuthSession).where(AuthSession.id == web).values(revoked_at=now - timedelta(days=31), revoked_reason="logout"))
        uid = db.get(AuthSession, web).user_id
        for sid, exp, rev in [("ses_recent_expired", now - timedelta(days=29), None), ("ses_recent_logout", now + timedelta(days=1), now - timedelta(days=29)), ("ses_alive", now + timedelta(days=10), None)]:
            db.add(AuthSession(id=sid, user_id=uid, kind="web", expires_at=exp, revoked_at=rev))
    worker.maintenance()
    with session_scope() as db:
        left = set(db.scalars(select(AuthSession.id)))
        assert left == {"ses_recent_expired", "ses_recent_logout", "ses_alive"}
        assert db.scalars(select(RefreshToken)).first() is None  # 随插件登录一起删掉


# ---------- F7：补越权与密钥测试（代码已有检查，只加测试） ----------


def _b(app):
    from tests.conftest import login, new_client

    c2 = new_client(app)
    login(c2, "b@example.com")
    return c2


def test_f7_other_account_cannot_touch_audio_job(client, app):
    import base64
    import hashlib

    from sqlalchemy import func, select

    from tests.test_audio_path import _start
    from vco.db import session_scope
    from vco.models import JobChunk

    job_id = _start(client)  # 账户 A 的录音任务，等待声音
    before = client.get(f"/api/v1/jobs/{job_id}").json()
    c2 = _b(app)
    from tests.test_audio_path import pcm

    data = pcm(1.0)
    chunk = {"epoch": 0, "seq": 0, "start_frame": 48_000, "pcm": base64.b64encode(data).decode(), "sha256": hashlib.sha256(data).hexdigest(), "anchors": [{"f": 48_000, "m": 0, "r": 1.0}]}
    for path, body in [("playback", {"position_ms": 50_000, "rate": 1.5, "epoch": 3}), ("audio-chunks", chunk), ("capture-end", {"reason": "user"})]:
        r = c2.post(f"/api/v1/jobs/{job_id}/{path}", json=body)
        assert r.status_code == 404 and r.json()["code"] == "not_found", path
    after = client.get(f"/api/v1/jobs/{job_id}").json()
    assert after["status"] == before["status"] == "awaiting_capture"
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(JobChunk)) == 0


def test_f7_other_account_cannot_upload_source_track(client, app):
    from sqlalchemy import func, select

    from tests.conftest import login
    from tests.test_human_path import _cues, _job, _translation_profile, _video
    from vco.db import session_scope
    from vco.models import SourceCue
    from vco.worker import main as worker

    login(client)
    job_id = _job(client, _video(client), _translation_profile(client))
    worker.process_one("w1")
    assert client.get(f"/api/v1/jobs/{job_id}").json()["status"] == "awaiting_capture"
    c2 = _b(app)
    r = c2.post(f"/api/v1/jobs/{job_id}/source-track", json={"platform": "youtube", "language": "en", "kind": "manual", "label": "English", "cues": _cues(5)})
    assert r.status_code == 404 and r.json()["code"] == "not_found"
    assert client.get(f"/api/v1/jobs/{job_id}").json()["status"] == "awaiting_capture"
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(SourceCue)) == 0


def _a_complete_human(client):
    from tests.conftest import login
    from tests.test_human_path import FakeModel, _cues, _job, _run, _translation_profile, _upload, _video

    login(client, "a@example.com")
    vid = _video(client)
    job_id = _job(client, vid, _translation_profile(client))
    from vco.worker import main as worker

    worker.process_one("w1")
    assert _upload(client, job_id, _cues(5)).json()["accepted"]
    _run(FakeModel())
    j = client.get(f"/api/v1/jobs/{job_id}").json()
    assert j["status"] == "completed"
    return vid, j


def test_f7_watch_progress_with_other_accounts_item(client, app):
    from sqlalchemy import select

    from vco.db import session_scope
    from vco.models import LibraryItem, WatchProgress

    vid, _ = _a_complete_human(client)
    with session_scope() as db:
        item_id = db.scalars(select(LibraryItem.id)).one()
    c2 = _b(app)
    r = c2.post("/api/v1/watch-progress", json={"video_id": vid, "position_ms": 1000, "library_item_id": item_id})
    assert r.status_code == 404 and r.json()["code"] == "not_found"
    with session_scope() as db:
        assert db.scalars(select(WatchProgress)).all() == []


def test_f7_subtitle_matches_do_not_return_other_accounts_private_version(client, app):
    vid, _ = _a_complete_human(client)
    body = {"video_id": vid, "source_language": "auto", "target_language": "zh-Hans", "domain": {"id": "computing"}}
    assert client.post("/api/v1/subtitle-matches", json=body).json()["match"] is not None  # A 自己能找到
    r = _b(app).post("/api/v1/subtitle-matches", json=body)
    assert r.status_code == 200
    out = r.json()
    assert out["match"] is None and out["shared"] is None and out["active_job"] is None  # 没共享：B 什么也看不到


SECRET = "sk-M48-VERY-DISTINCT-SECRET-9f3a"


def _everything_visible(client, job_id, caplog) -> str:
    from sqlalchemy import select

    from vco.db import session_scope
    from vco.models import AuditLog, Job, JobEvent, SubtitleVersion, UsageRecord, WorkItem

    parts = [client.get(f"/api/v1/jobs/{job_id}").text, client.get(f"/api/v1/jobs/{job_id}/snapshot").text, client.get("/api/v1/model-profiles").text, caplog.text]
    with session_scope() as db:
        j = db.get(Job, job_id)
        parts += [repr(j.error_code), repr(j.capture), repr(j.config_snapshot), repr(j.playback)]
        parts += [repr(v.generation_metadata) for v in db.scalars(select(SubtitleVersion))]
        parts += [repr({c.key: getattr(w, c.key) for c in WorkItem.__mapper__.column_attrs}) for w in db.scalars(select(WorkItem))]
        parts += [repr(e.payload) for e in db.scalars(select(JobEvent).where(JobEvent.job_id == job_id))]
        parts += [repr((a.action, a.object_id, a.result)) for a in db.scalars(select(AuditLog))]
        parts += [repr((u.operation, u.outcome, u.endpoint_host)) for u in db.scalars(select(UsageRecord))]
    return "\n".join(parts)


def test_f7_translation_failure_does_not_leak_key(client, caplog):
    import logging

    from sqlalchemy import update

    from tests.conftest import login
    from tests.test_human_path import FakeModel, _cues, _job, _run, _upload, _video
    from vco.db import session_scope
    from vco.models import ModelProfile
    from vco.worker import main as worker

    caplog.set_level(logging.DEBUG)
    login(client)
    pid = client.post("/api/v1/model-profiles", json={"purpose": "translation", "protocol": "openai_compatible", "endpoint": "https://93.184.216.34/v1", "model": "m-translate", "api_key": SECRET}).json()["id"]
    with session_scope() as db:
        db.execute(update(ModelProfile).values(capabilities={"translate": "supported"}))
    job_id = _job(client, _video(client), pid)
    worker.process_one("w1")
    assert _upload(client, job_id, _cues(5)).json()["accepted"]
    # 服务方把密钥原样写进报错（有的服务会这样）
    _run(FakeModel(plan=[httpx.Response(401, json={"error": {"message": f"Incorrect API key provided: {SECRET}"}})]))
    j = client.get(f"/api/v1/jobs/{job_id}").json()
    assert j["status"] == "blocked_configuration" and j["error_code"] == "model.auth_failed"
    assert SECRET not in _everything_visible(client, job_id, caplog)
    assert SECRET[-12:] not in _everything_visible(client, job_id, caplog)


def test_f7_asr_failure_does_not_leak_key(client, caplog, _parallel):
    import logging

    from sqlalchemy import update

    from tests.conftest import login
    from tests.test_audio_path import Capture, Fake, _job, _run, _status, _video, speech
    from vco.db import session_scope
    from vco.models import ModelProfile
    from vco.worker import main as worker

    caplog.set_level(logging.DEBUG)
    login(client)
    t = client.post("/api/v1/model-profiles", json={"purpose": "translation", "protocol": "openai_compatible", "endpoint": "https://93.184.216.34/v1", "model": "m-translate", "api_key": SECRET}).json()["id"]
    a = client.post("/api/v1/model-profiles", json={"purpose": "asr", "protocol": "openai_compatible", "endpoint": "https://93.184.216.34/v1", "model": "whisper-1", "api_key": SECRET}).json()["id"]
    with session_scope() as db:
        db.execute(update(ModelProfile).where(ModelProfile.id == t).values(capabilities={"translate": "supported"}))
        db.execute(update(ModelProfile).where(ModelProfile.id == a).values(capabilities={"asr_timestamps": "supported"}))
    job_id = _job(client, _video(client), (t, a))
    worker.process_one("w1")
    assert _status(client, job_id)["status"] == "awaiting_capture"
    Capture(client, job_id).send(speech([(3.0, True), (1.0, False)]))
    _run(Fake(asr_plan=[httpx.Response(401, json={"error": {"message": f"Invalid API Key {SECRET}"}})] * 5))
    assert _status(client, job_id)["status"] == "blocked_configuration"
    assert SECRET not in _everything_visible(client, job_id, caplog)


# ---------- F8：加载共享、删除、开关共享遇到互等自动重试一次（ISS-079） ----------


def _deadlock_error():
    import psycopg
    from sqlalchemy.exc import OperationalError

    return OperationalError("SELECT 1", {}, psycopg.errors.DeadlockDetected("deadlock detected"))


def test_f8_real_deadlock_is_retried_once(client):
    """真的在测试库里造互等：本次操作被数据库撤回时自动重做成功，第一次写的内容不留下；本次操作一次都不报错。
    数据库撤回哪一边不固定，最多造 8 轮，至少要有一轮是本次操作被撤回（被撤回的是另一边时本次操作直接成功）。"""
    import threading
    import time

    from sqlalchemy import select, text

    from tests.conftest import login
    from vco.db import retry_deadlock_once, session_scope
    from vco.models import Video

    login(client)
    v1, v2, v3 = _resolve(client, "aaaaaaaaaaa"), _resolve(client, "bbbbbbbbbbb"), _resolve(client, "ccccccccccc")
    retried = 0
    for _ in range(8):
        other_has_v2, mine_waits = threading.Event(), threading.Event()
        attempts: list[int] = []

        def other():
            try:
                with session_scope() as db:
                    db.scalars(select(Video).where(Video.id == v2).with_for_update()).one()
                    other_has_v2.set()
                    mine_waits.wait(5)
                    time.sleep(0.3)  # 让本次操作先开始等
                    db.scalars(select(Video).where(Video.id == v1).with_for_update()).one()
            except Exception:  # noqa: BLE001  另一边被撤回：不关心
                pass

        th = threading.Thread(target=other)

        def op(db):
            attempts.append(len(attempts) + 1)
            db.execute(text("UPDATE videos SET duration_ms = :n WHERE id = :id"), {"n": len(attempts), "id": v1})  # 锁住 v1
            if len(attempts) == 1:
                db.execute(text("UPDATE videos SET duration_ms = 111 WHERE id = :id"), {"id": v3})  # 只有第一次写：撤回后不该留下
                th.start()
                other_has_v2.wait(5)
                mine_waits.set()
                db.scalars(select(Video).where(Video.id == v2).with_for_update()).one()  # 等对方 → 互等
            return "done"

        with session_scope() as db:
            assert retry_deadlock_once(db, op) == "done"
        th.join(10)
        with session_scope() as db:
            assert db.get(Video, v1).duration_ms == len(attempts)  # 只留最后一次的写入
            assert db.get(Video, v3).duration_ms == (None if attempts == [1, 2] else 111)  # 被撤回的第一次写入没有留下
            db.get(Video, v3).duration_ms = None
        if attempts == [1, 2]:
            retried += 1
            break
    assert retried == 1


def test_f8_second_deadlock_is_not_retried_again():
    from sqlalchemy.exc import OperationalError

    from vco.db import retry_deadlock_once, session_scope

    calls = []

    def op(db):
        calls.append(1)
        raise _deadlock_error()

    with pytest.raises(OperationalError), session_scope() as db:
        retry_deadlock_once(db, op)
    assert len(calls) == 2  # 只重试一次


def test_f8_other_errors_not_retried():
    from vco.db import retry_deadlock_once, session_scope
    from vco.errors import AppError

    calls = []

    def op(db):
        calls.append(1)
        raise AppError("not_found")

    with pytest.raises(AppError), session_scope() as db:
        retry_deadlock_once(db, op)
    assert calls == [1]


@pytest.mark.parametrize("target,method,path,body", [
    ("vco.app.saved.reuse", "post", "/api/v1/subtitle-versions/sub_x/reuse", {}),
    ("vco.app.deletion.delete_video", "delete", "/api/v1/library/videos/vid_x", None),
    ("vco.app.deletion.delete_item", "delete", "/api/v1/library/lib_x", None),
    ("vco.app.sharing.set_sharing", "put", "/api/v1/library/lib_x/sharing", {"enabled": False}),
])
def test_f8_endpoints_retry_once(client, monkeypatch, target, method, path, body):
    from tests.conftest import login

    login(client)
    calls = []

    def flaky(*a, **k):
        calls.append(1)
        if len(calls) == 1:
            raise _deadlock_error()
        from vco.errors import AppError

        raise AppError("not_found")  # 第二次照常走到业务判断（这里没有这条数据）

    mod, fn = target.rsplit(".", 1)
    monkeypatch.setattr(__import__(mod, fromlist=[fn]), fn, flaky)
    kw = {"json": body} if body is not None else {}
    r = getattr(client, method)(path, **kw)
    assert len(calls) == 2 and r.status_code == 404, r.text  # 重试后得到正常的回答，不是“内部错误”
