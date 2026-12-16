"""PLAN-006-v2-M4.4-v2：Anthropic 翻译按官方规范核对后的补齐（没有真实密钥，全部用模拟的 Anthropic 回答）。

官方规范（claude-api 技能 shared/error-codes.md、models.md）：先看 stop_reason 再读内容——"refusal" 为服务方安全规则拒答（HTTP 200、内容可能为空），
"max_tokens" 为被截断；529 为服务过载、请求没有被处理，可以再试；回答里可能先有 thinking 块。
"""

from __future__ import annotations

import json

import httpx
import pytest
from sqlalchemy import func, select, update

from tests.conftest import login
from tests.test_human_path import _cues, _job, _status, _upload, _video
from tests.test_profiles import KEY, ja_items, provider, save  # noqa: F401  provider 为测试夹具
from vco.db import session_scope
from vco.domain import pricing
from vco.models import ModelProfile, SubtitleVersion, UsageRecord
from vco.worker import main as worker


class FakeAnthropic:
    """模拟 Anthropic /v1/messages：按句子返回“译+原文”；可按调用次数注入拒答、截断、错误码。"""

    def __init__(self, plan=None):
        self.plan = list(plan or [])  # None 正常 / "refusal" / "max_tokens" / httpx.Response
        self.calls: list[list[dict]] = []

    def handler(self, req: httpx.Request) -> httpx.Response:
        assert req.url.path == "/v1/messages" and req.headers["anthropic-version"] == "2023-06-01"
        body = json.loads(req.content)
        assert "temperature" not in body and "thinking" not in body  # 新模型不接受 / 不能关思考（规范 S3）
        items = json.loads(body["messages"][-1]["content"])["items"]
        self.calls.append(items)
        action = self.plan.pop(0) if self.plan else None
        if isinstance(action, httpx.Response):
            return action
        if callable(action):  # 按句子给译文（返回空串 = 这句没译出）
            text = json.dumps({"items": [{"id": i["id"], "text": action(i)} for i in items]}, ensure_ascii=False)
            return httpx.Response(200, json={"content": [{"type": "text", "text": text}], "stop_reason": "end_turn", "usage": {"input_tokens": 10, "output_tokens": 8}})
        usage = {"input_tokens": 10, "output_tokens": 8}
        if action == "refusal":
            return httpx.Response(200, json={"content": [], "stop_reason": "refusal", "stop_details": {"type": "refusal", "category": None}, "usage": usage})
        text = json.dumps({"items": [{"id": i["id"], "text": "译" + i["text"]} for i in items]}, ensure_ascii=False)
        if action == "max_tokens":
            return httpx.Response(200, json={"content": [{"type": "text", "text": text[: len(text) // 2]}], "stop_reason": "max_tokens", "usage": usage})
        return httpx.Response(200, json={"content": [{"type": "thinking", "thinking": ""}, {"type": "text", "text": text}], "stop_reason": "end_turn", "usage": usage})

    def factory(self):
        return lambda: httpx.Client(transport=httpx.MockTransport(self.handler))


def _anthropic_profile(client, model="claude-sonnet-5-5"):
    r = client.post("/api/v1/model-profiles", json={"purpose": "translation", "protocol": "anthropic", "endpoint": "https://93.184.216.34", "model": model, "api_key": "sk-ant-test-0000"})
    assert r.status_code == 200, r.text
    with session_scope() as db:
        db.execute(update(ModelProfile).values(capabilities={"translate": "supported"}))
    return r.json()["id"]


def _run(fake: FakeAnthropic, limit=50):
    for _ in range(limit):
        if not worker.process_one("w1", http_factory=fake.factory()):
            return


def _meta():
    with session_scope() as db:
        return dict(db.scalars(select(SubtitleVersion.generation_metadata)).one() or {})


def test_anthropic_translation_with_thinking_block_completes(client):
    """正常：回答先有 thinking 块再有文字，只取文字；任务完成，用量按 Anthropic 的 input / output token 记。"""
    login(client)
    job_id = _job(client, _video(client), _anthropic_profile(client))
    _upload(client, job_id, _cues(3))
    fake = FakeAnthropic()
    _run(fake)
    assert _status(client, job_id)["status"] == "completed" and len(fake.calls) == 1
    with session_scope() as db:
        assert db.scalars(select(UsageRecord.tokens_in)).all() == [10]


def test_refusal_not_retried_marks_sentences_failed(client):
    """S7：拒答（stop_reason refusal）不当成“回答格式不对”去重试——这批句子记为没翻译成功（灰色原文），只调用 1 次；记下被拒句数；下一批照常。"""
    login(client)
    job_id = _job(client, _video(client), _anthropic_profile(client))
    _upload(client, job_id, _cues(45))
    fake = FakeAnthropic(plan=["refusal"])
    _run(fake)
    j = _status(client, job_id)
    assert len(fake.calls) == 2  # 被拒的那批不重试（原来会把整批再请求一次）；下一批照常
    assert j["status"] == "partial" and j["progress"]["failed"] == 8 and j["progress"]["done"] == 37  # 被拒的是第一批 8 句（ISS-180）
    meta = _meta()
    assert meta["refused_cues"] == 8 and meta["failed_cues"] == 8
    assert j["error_code"] is None  # 不是配置问题，不进“需要处理”


def test_refusal_on_every_batch_is_failed_job(client):
    login(client)
    job_id = _job(client, _video(client), _anthropic_profile(client))
    _upload(client, job_id, _cues(3))
    fake = FakeAnthropic(plan=["refusal"])
    _run(fake)
    assert len(fake.calls) == 1
    assert _status(client, job_id)["status"] == "failed"
    assert _meta()["refused_cues"] == 3


def test_refusal_on_repair_request_keeps_done_sentences(client):
    """第一次请求 s2 没译出、对 s2 补一次请求时被拒：已译好的 s1、s3 保存，只记 s2 没翻译成功、被拒 1 句（独立审查中 2）。"""
    login(client)
    job_id = _job(client, _video(client), _anthropic_profile(client))
    _upload(client, job_id, _cues(3))
    fake = FakeAnthropic(plan=[lambda it: "" if it["id"] == "s2" else "译" + it["text"], "refusal"])
    _run(fake)
    assert [len(c) for c in fake.calls] == [3, 1]
    j = _status(client, job_id)
    assert j["status"] == "partial" and j["progress"]["done"] == 2 and j["progress"]["failed"] == 1
    assert _meta()["refused_cues"] == 1


def test_refusal_in_audio_path_not_requeued(client, monkeypatch):
    """录声音路径（worker/engine.py _apply_translate）：一批被拒——不再排队、工作项记为失败、计被拒句数，任务不进“需要处理”（独立审查中 2）。"""
    from tests.test_audio_path import Capture, Fake, _job as audio_job, _profiles, speech
    from tests.test_audio_path import _status as audio_status
    from vco.models import WorkItem
    from vco.worker import engine as E

    class FakeRefuse(Fake):
        def handler(self, req):
            if req.url.path.endswith("/v1/messages"):
                items = json.loads(json.loads(req.content)["messages"][-1]["content"])["items"]
                self.tr_calls.append(items)
                return httpx.Response(200, json={"content": [], "stop_reason": "refusal", "usage": {"input_tokens": 10, "output_tokens": 0}})
            return super().handler(req)

    from vco.config import get_settings
    from vco.worker import audio as A

    # 与 test_audio_path.py 的自动设置相同：不等真实时间、“嘟嘟”声按音量切段、适配层重试不真的等
    monkeypatch.setattr(A, "SETTLE_S", 0.0)
    monkeypatch.setattr("vco.adapters.http_call.time.sleep", lambda s: None)
    login(client)
    t, a = _profiles(client)
    with session_scope() as db:
        db.execute(update(ModelProfile).where(ModelProfile.id == t).values(protocol="anthropic", endpoint="https://93.184.216.34", model="claude-sonnet-5-5"))
    job_id = audio_job(client, _video(client, "bbbbbbbbbbb"), (t, a))
    Capture(client, job_id).send(speech([(2.5, True), (0.5, False)] * 2))
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "ended"})
    fake = FakeRefuse()
    from tests.test_audio_path import drive

    drive(fake)
    assert fake.asr_calls and len(fake.tr_calls) >= 1
    with session_scope() as db:
        tr = db.scalars(select(WorkItem.status).where(WorkItem.kind == "translate")).all()
        assert tr and set(tr) == {"failed"}  # 不再排队
        assert db.scalar(select(func.count()).select_from(WorkItem).where(WorkItem.status.in_(E.ACTIVE))) == 0
    meta = _meta()
    assert meta["refused_cues"] >= 1 and meta["refused_cues"] == meta["failed_cues"]
    j = audio_status(client, job_id)
    assert j["status"] in ("failed", "partial") and j["error_code"] in (None, "translation.all_failed")
    assert len(fake.tr_calls) == len(tr)  # 每批只请求一次


def test_max_tokens_truncated_is_repaired_once(client):
    """stop_reason max_tokens（被截断）：按回答不完整处理——照现有规则重新请求一次。"""
    login(client)
    job_id = _job(client, _video(client), _anthropic_profile(client))
    _upload(client, job_id, _cues(3))
    fake = FakeAnthropic(plan=["max_tokens", None])
    _run(fake)
    assert len(fake.calls) == 2 and _status(client, job_id)["status"] == "completed"
    assert _meta().get("refused_cues", 0) == 0


def test_overloaded_529_is_not_safe_to_retry():
    """S6 已由 DEC-011 ① / PLAN-015-v1-A3 Q1 修订：Anthropic 官方只说 529 是“暂时过载”，没有写明不收费，
    与 502 / 503 / 500 一样记“可能收费”、不再发；只有 Groq 官方写明不收费的 5xx 可以再试。"""
    from vco.adapters.http_call import map_status

    for status in (500, 502, 503, 529):
        e = map_status(httpx.Response(status, json={"type": "error", "error": {"type": "overloaded_error", "message": "Overloaded"}}, request=httpx.Request("POST", "https://api.anthropic.com/v1/messages")))
        assert e.code == "model.provider_error" and not e.safe_retry and e.outcome == "unknown", status


def test_overloaded_529_not_sent_again_within_request(client):
    """人工字幕路径：529 只发 1 次，这批记为缺口（PLAN-015-v1-A3 Q1；原为请求内最多试 3 次）。"""
    login(client)
    job_id = _job(client, _video(client), _anthropic_profile(client))
    _upload(client, job_id, _cues(3))
    overloaded = httpx.Response(529, json={"type": "error", "error": {"type": "overloaded_error", "message": "Overloaded"}})
    fake = FakeAnthropic(plan=[overloaded, overloaded, None])
    _run(fake)
    assert len(fake.calls) == 1 and _status(client, job_id)["status"] == "failed"


@pytest.mark.parametrize(
    ("status", "body", "code"),
    [
        (401, {"type": "error", "error": {"type": "authentication_error", "message": "invalid x-api-key"}}, "model.auth_failed"),
        (403, {"type": "error", "error": {"type": "permission_error", "message": "not allowed"}}, "model.auth_failed"),
        (402, {"type": "error", "error": {"type": "billing_error", "message": "Your credit balance is too low"}}, "model.quota_exceeded"),
        (404, {"type": "error", "error": {"type": "not_found_error", "message": "model: claude-x"}}, "model.not_found"),
        (429, {"type": "error", "error": {"type": "rate_limit_error", "message": "Rate limited"}}, "model.rate_limited"),
    ],
)
def test_anthropic_error_codes_in_test_connection(client, provider, status, body, code):  # noqa: F811
    """官方错误码（shared/error-codes.md）在测试连接里的结果。"""
    login(client)
    pid = save(client, protocol="anthropic", endpoint="https://anthropic.example.com", model="claude-sonnet-5-5").json()["id"]
    provider.handler = lambda req: httpx.Response(status, json=body, headers={"retry-after": "7"} if status == 429 else {})
    r = client.post(f"/api/v1/model-profiles/{pid}/test").json()
    assert r["test_error_code"] == code and not r["usable"]


def test_refusal_in_test_connection_shows_existing_message(client, provider):  # noqa: F811
    """测试连接的固定句子被拒答（极少见）：沿用现有“回答无法识别”，不出现网站没有文字的新错误码（用户 2026-10-18：提示放 M4.5）。"""
    login(client)
    pid = save(client, protocol="anthropic", endpoint="https://anthropic.example.com", model="claude-fable-5-1").json()["id"]
    provider.handler = lambda req: httpx.Response(200, json={"content": [], "stop_reason": "refusal", "usage": {"input_tokens": 5, "output_tokens": 0}})
    r = client.post(f"/api/v1/model-profiles/{pid}/test").json()
    assert r["test_error_code"] == "model.invalid_response" and not r["usable"]
    assert len(provider.calls) == 1


def test_test_connection_ok_for_new_model(client, provider):  # noqa: F811
    login(client)
    pid = save(client, protocol="anthropic", endpoint="https://anthropic.example.com", model="claude-opus-5-5").json()["id"]

    def h(req):
        return httpx.Response(200, json={"content": [{"type": "thinking", "thinking": ""}, {"type": "text", "text": ja_items(json.loads(req.content)["messages"][-1]["content"])}], "stop_reason": "end_turn", "usage": {"input_tokens": 5, "output_tokens": 5}})

    provider.handler = h
    assert client.post(f"/api/v1/model-profiles/{pid}/test").json()["usable"]


SETTINGS_ANTHROPIC = ["claude-sonnet-5-5", "claude-sonnet-5", "claude-sonnet-4-6", "claude-sonnet-4-5", "claude-haiku-5-5", "claude-haiku-4-5", "claude-opus-5-5", "claude-opus-5", "claude-opus-4-8", "claude-opus-4-7", "claude-opus-4-6", "claude-fable-5-1", "claude-fable-5"]
OFFICIAL_PRICE = {
    "claude-sonnet-5-5": (2.0, 10.0), "claude-sonnet-5": (2.0, 10.0), "claude-sonnet-4-6": (3.0, 15.0), "claude-sonnet-4-5": (3.0, 15.0),
    "claude-haiku-5-5": (0.10, 0.50), "claude-haiku-4-5": (1.0, 5.0),
    "claude-opus-5-5": (4.0, 20.0), "claude-opus-5": (5.0, 25.0), "claude-opus-4-8": (5.0, 25.0), "claude-opus-4-7": (5.0, 25.0), "claude-opus-4-6": (5.0, 25.0),
    "claude-fable-5-1": (10.0, 50.0), "claude-fable-5": (10.0, 50.0),
}


def test_every_listed_claude_model_has_official_price():
    """设置页列出的每个 Claude 模型都能算费用（价格按官方价格表，claude-api 技能缓存 2026-10-06）。"""
    from datetime import datetime, timezone

    from vco.app import prices
    from vco.db import session_scope

    with session_scope() as db:
        t = prices.table(db)
    now = datetime.now(timezone.utc)
    for m in SETTINGS_ANTHROPIC:
        p = pricing.price_at(t, "translate", "api.anthropic.com", m, now)
        assert p is not None, m
        assert (p.usd_in, p.usd_out) == OFFICIAL_PRICE[m], m


def test_settings_page_lists_same_models():
    """设置页的 Anthropic 列表与默认值（与上面的价格核对用同一份名单）。
    F18.4 起设置页的清单来自后台模型管理，初始内容由迁移写入：核对迁移写入的那份（期望不变）。"""
    from tests.test_admin_models import _migration

    rows = sorted((r for r in _migration().seed_rows() if r["purpose"] == "translation" and r["protocol"] == "anthropic"), key=lambda r: r["position"])
    assert [r["model"] for r in rows] == SETTINGS_ANTHROPIC
    assert [r["model"] for r in rows if r["is_default"]] == ["claude-sonnet-5-5"]
