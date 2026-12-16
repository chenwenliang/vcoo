"""PLAN-004-v3-ASR-WhisperX：语音识别新增“WhisperX（自建）”——保存、测试连接、识别调用、默认限额（模拟服务商，不访问外部服务）。"""

from __future__ import annotations

from urllib.parse import urlsplit

import httpx
import pytest
from sqlalchemy import select

from tests.conftest import login
from tests.test_audio_path import Capture, _status, _video
from tests.test_profiles import KEY, provider, save  # noqa: F401  provider 为测试夹具
from vco.config import get_settings
from vco.db import session_scope
from vco.models import ModelProfile, SourceCue, UsageRecord
from vco.worker import engine as E

URL = "https://asr.example.com/asr"
GOOD = {"language": "en", "segments": [{"start": 0.031, "end": 0.581, "text": " Good morning.", "words": [{"word": "Good", "start": 0.031, "end": 0.174, "score": 0.73}]}, {"start": 0.866, "end": 2.109, "text": "This is a short test."}]}


def test_save_and_capability_test(client, provider):  # noqa: F811
    login(client)
    r = save(client, purpose="asr", protocol="whisperx", endpoint=URL, model="whisperx")
    assert r.status_code == 200, r.text
    pid = r.json()["id"]

    def h(req):
        assert str(req.url) == URL and req.method == "POST"  # 完整地址原样使用，不拼接路径
        assert req.headers["authorization"] == f"Bearer {KEY}"
        assert b'name="file"' in req.content and b'name="model"' not in req.content  # 只发 file
        return httpx.Response(200, json=GOOD)

    provider.handler = h
    out = client.post(f"/api/v1/model-profiles/{pid}/test").json()
    assert out["capabilities"] == {"asr_timestamps": "supported"} and out["usable"] and out["protocol"] == "whisperx"
    with session_scope() as db:  # F10.9：测试连接的记录也带上模型与地址域名
        assert [(r.operation, r.model, r.endpoint_host) for r in db.scalars(select(UsageRecord))] == [("capability_test", "whisperx", urlsplit(URL).hostname)]


@pytest.mark.parametrize(
    ("resp", "code", "caps"),
    [
        (httpx.Response(401, json={"detail": "bad key"}), "model.auth_failed", {}),
        (httpx.Response(200, json={"language": "en", "text": "x"}), None, {"asr_timestamps": "unsupported"}),  # 没有逐句时间
        (httpx.Response(200, json={"language": "en", "segments": [{"start": 99, "end": 100, "text": "x"}]}), None, {"asr_timestamps": "unsupported"}),  # 开始时间超出声音（真正识别也拒收）
        (httpx.Response(200, text="not json"), "model.invalid_response", {}),
    ],
)
def test_capability_test_failures(client, provider, resp, code, caps):  # noqa: F811
    login(client)
    pid = save(client, purpose="asr", protocol="whisperx", endpoint=URL, model="whisperx").json()["id"]
    provider.handler = lambda req: resp
    out = client.post(f"/api/v1/model-profiles/{pid}/test").json()
    assert out.get("test_error_code") == code and out["capabilities"] == caps and not out["usable"]


def test_end_time_past_audio_accepted_like_real_recognition(client, provider):  # noqa: F811
    """结束时间超出声音：真正识别会截到声音末尾照常使用，测试连接也按同一检查判为可用（代码检查 A2；以前测试连接判为不可用）。"""
    login(client)
    pid = save(client, purpose="asr", protocol="whisperx", endpoint=URL, model="whisperx").json()["id"]
    provider.handler = lambda req: httpx.Response(200, json={"language": "en", "segments": [{"start": 0, "end": 99, "text": "x"}]})
    assert client.post(f"/api/v1/model-profiles/{pid}/test").json()["capabilities"] == {"asr_timestamps": "supported"}


def test_unreachable_service(client, provider):  # noqa: F811
    login(client)
    pid = save(client, purpose="asr", protocol="whisperx", endpoint=URL, model="whisperx").json()["id"]

    def down(req):
        raise httpx.ConnectError("refused", request=req)

    provider.handler = down
    out = client.post(f"/api/v1/model-profiles/{pid}/test").json()
    assert out["test_error_code"] == "model.network_error" and not out["usable"]


def test_not_allowed_for_translation(client, provider):  # noqa: F811
    login(client)
    r = save(client, purpose="translation", protocol="whisperx", endpoint=URL, model="whisperx")
    assert r.status_code == 422 and r.json()["code"] == "request.invalid"


def test_requires_https_public_address(client, provider):  # noqa: F811
    login(client)
    assert save(client, purpose="asr", protocol="whisperx", endpoint="http://asr.example.com/asr", model="whisperx").status_code == 422


def test_default_limit_is_one_at_a_time():
    p = ModelProfile(purpose="asr", protocol="whisperx", endpoint=URL, model="whisperx")
    assert E.limits(p) == (get_settings().whisperx_concurrency, 0) == (1, 0)


def test_live_subtitles_with_whisperx(client, monkeypatch):
    """边看边出：识别经自建 WhisperX，结果按视频时间保存并翻译（并行方式）"""
    from tests.test_engine import drive, talk
    from tests.test_audio_path import Fake

    login(client)
    t = client.post("/api/v1/model-profiles", json={"purpose": "translation", "protocol": "openai_compatible", "endpoint": "https://93.184.216.34/v1", "model": "m-translate", "api_key": "sk-test-key-0000"}).json()["id"]
    a = client.post("/api/v1/model-profiles", json={"purpose": "asr", "protocol": "whisperx", "endpoint": "https://93.184.216.34/asr", "model": "whisperx", "api_key": "wx-test-key-1111"}).json()["id"]
    with session_scope() as db:
        db.get(ModelProfile, t).capabilities = {"translate": "supported"}
        db.get(ModelProfile, a).capabilities = {"asr_timestamps": "supported"}
    vid = _video(client, duration_ms=6_000)
    body = {"video_id": vid, "target_language": "zh-Hans", "domain": {"id": "general"}, "source_path": "audio", "audio_upload": "segments", "translation_profile_id": t, "asr_profile_id": a, "video_meta": {"title": "Demo"}}
    job_id = client.post("/api/v1/jobs", json=body, headers={"Idempotency-Key": "key-wx-0001"}).json()["job"]["id"]
    seen = []

    class WX(Fake):
        def handler(self, req):
            if req.url.path == "/asr":
                seen.append(req)
                from vco.adapters.asr import audio_seconds

                d = audio_seconds(req.content) or 0.0
                return httpx.Response(200, json={"language": "en", "segments": [{"start": 0.0, "end": min(d, 1.5), "text": " Hello there.", "words": []}]})
            return super().handler(req)

    fake = WX()
    drive(fake)  # 配置检查
    Capture(client, job_id).send(talk(6))
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "ended"})
    drive(fake)
    assert seen and all(r.headers["authorization"] == "Bearer wx-test-key-1111" for r in seen)
    assert _status(client, job_id)["status"] == "completed"
    with session_scope() as db:
        assert db.query(SourceCue).filter(SourceCue.text == "Hello there.").count() >= 1


# ---------------- 独立审查后补充（2026-10-12）：任务进行中的异常（以 WhisperX 身份） ----------------


def _wx_job(client, monkeypatch, key="wx-test-key-1111"):
    login(client)
    t = client.post("/api/v1/model-profiles", json={"purpose": "translation", "protocol": "openai_compatible", "endpoint": "https://93.184.216.34/v1", "model": "m-translate", "api_key": "sk-test-key-0000"}).json()["id"]
    a = client.post("/api/v1/model-profiles", json={"purpose": "asr", "protocol": "whisperx", "endpoint": "https://93.184.216.34/asr", "model": "whisperx", "api_key": key}).json()["id"]
    with session_scope() as db:
        db.get(ModelProfile, t).capabilities = {"translate": "supported"}
        db.get(ModelProfile, a).capabilities = {"asr_timestamps": "supported"}
    vid = _video(client, duration_ms=60_000)
    body = {"video_id": vid, "target_language": "zh-Hans", "domain": {"id": "general"}, "source_path": "audio", "audio_upload": "segments", "translation_profile_id": t, "asr_profile_id": a, "video_meta": {"title": "Demo"}}
    job_id = client.post("/api/v1/jobs", json=body, headers={"Idempotency-Key": "key-wx-0002"}).json()["job"]["id"]
    from tests.test_engine import plan_once

    plan_once()
    return job_id, a


def _wx_fake(responses):
    from tests.test_audio_path import Fake

    class WX(Fake):
        def handler(self, req):
            if req.url.path == "/asr":
                self.asr_calls.append(1)
                r = responses.pop(0) if responses else None
                if isinstance(r, Exception):
                    raise r
                if r is not None:
                    return r
                return httpx.Response(200, json={"language": "en", "segments": [{"start": 0.0, "end": 1.0, "text": " Hello there."}]})
            return super().handler(req)

    return WX()


def test_job_401_becomes_needs_attention(client, monkeypatch):
    from tests.test_engine import items, plan_once, talk

    job_id, _ = _wx_job(client, monkeypatch)
    Capture(client, job_id).send(talk(3))
    plan_once()
    E.process_item("w:s0", http_factory=_wx_fake([httpx.Response(401)]).factory())
    assert _status(client, job_id)["status"] == "blocked_configuration"
    assert items("asr")[0][2] == "queued"  # 修好后继续这一段


@pytest.mark.parametrize("bad", [httpx.Response(530, text="origin unreachable"), "connect"])
def test_job_tunnel_down_is_retried(client, monkeypatch, bad):
    from tests.test_engine import items, plan_once, talk

    job_id, _ = _wx_job(client, monkeypatch)
    Capture(client, job_id).send(talk(3))
    plan_once()
    req = httpx.Request("POST", "https://93.184.216.34/asr")
    first = httpx.ConnectError("refused", request=req) if bad == "connect" else bad
    E.process_item("w:s0", http_factory=_wx_fake([first] * 3).factory())  # 适配层内部试 3 次都不通
    assert items("asr")[0][2] == "queued" and items("asr")[0][6] == 1  # Cloudflare 530 / 连不上：没有被处理，稍后自动重试


def test_job_bad_format_marks_segment_failed(client, monkeypatch):
    from tests.test_engine import items, plan_once, talk

    job_id, _ = _wx_job(client, monkeypatch)
    Capture(client, job_id).send(talk(3))
    plan_once()
    E.process_item("w:s0", http_factory=_wx_fake([httpx.Response(200, json={"language": "en", "text": "no segments"})]).factory())
    assert items("asr")[0][2] == "failed"


def test_job_endpoint_no_longer_resolves_becomes_needs_attention(client, monkeypatch):
    """Colab 重启后旧的 trycloudflare 域名不存在：任务转“需要处理”，不无限排队。
    PLAN-015-v1-A3（ISS-136）：安排时不再查域名，真正连接时发现域名不存在（EAI_NONAME）才转"""
    import socket

    from tests.test_engine import plan_once, talk
    from vco.adapters.http_call import guarded_transport

    job_id, pid = _wx_job(client, monkeypatch)
    Capture(client, job_id).send(talk(3))
    with session_scope() as db:
        db.get(ModelProfile, pid).endpoint = "https://old-tunnel.trycloudflare.com/asr"

    def gone(host, port):
        raise socket.gaierror(socket.EAI_NONAME, "nxdomain")

    plan_once()
    E.process_item("w1:s0", http_factory=lambda: httpx.Client(transport=guarded_transport(exempt=frozenset(), resolver=gone), follow_redirects=False))
    assert _status(client, job_id)["status"] == "blocked_configuration"


def test_one_segment_at_a_time(client, monkeypatch):
    from tests.test_engine import plan_once, talk

    job_id, _ = _wx_job(client, monkeypatch)
    Capture(client, job_id).send(talk(12))
    plan_once()
    with session_scope() as db:
        assert E.claim_item(db, "x:s0") is not None
    with session_scope() as db:
        assert E.claim_item(db, "x:s1") is None  # 自建服务一次只送一段


def test_switching_service_resets_budget(client, monkeypatch):
    from vco.models import ProviderBudget

    job_id, pid = _wx_job(client, monkeypatch)
    with session_scope() as db:
        db.add(ProviderBudget(profile_id=pid, concurrency=3))
    client.post("/api/v1/model-profiles", json={"purpose": "asr", "protocol": "whisperx", "endpoint": "https://93.184.216.35/asr", "model": "whisperx", "api_key": "wx-test-key-2222"})
    with session_scope() as db:
        assert db.get(ProviderBudget, pid) is None  # 换了服务地址：旧的限额记录作废
