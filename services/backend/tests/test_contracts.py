"""契约：三条真实处理路径发出的事件符合 events.schema.json（B1，ISS-140）；错误码与前端语言包一致；导出的 OpenAPI 与代码一致。"""

import json
from pathlib import Path

import httpx
import pytest
from sqlalchemy import select

from tests.conftest import login
from tests.test_audio_path import Capture, speech
from tests.test_audio_path import Fake as AudioFake
from tests.test_audio_path import _run as A_run
from tests.test_audio_path import _start as A_start
from tests.test_audio_path import _step as A_step
from tests.test_f09_3 import _post_job
from tests.test_human_path import FakeModel
from tests.test_human_path import _cues as H_cues
from tests.test_human_path import _job as H_job
from tests.test_human_path import _run as H_run
from tests.test_human_path import _translation_profile as H_profile
from tests.test_human_path import _upload as H_upload
from tests.test_human_path import _video as H_video
from tests.test_iss085 import _body as _auto_body
from tests.test_iss085 import _x_upload, _x_video
from vco.config import get_settings
from vco.db import session_scope
from vco.domain.jobs import JOB_ERROR_CODES
from vco.errors import ADMIN_ERROR_CODES, ERROR_CODES
from vco.models import JobEvent
from vco.worker import audio as A
from vco.worker import main as worker

CONTRACTS = Path(__file__).resolve().parents[3] / "packages" / "contracts" / "src"
I18N = Path(__file__).resolve().parents[3] / "packages" / "i18n" / "src"
ADMIN_I18N = Path(__file__).resolve().parents[3] / "apps" / "admin" / "src" / "i18n"
# 后台接口会回答的通用错误码（不在 admin.* 一组里）
ADMIN_SHARED_CODES = ("request.invalid", "request.csrf_failed", "request.too_large", "auth.captcha_invalid", "auth.captcha_expired", "auth.rate_limited", "not_found", "service.unavailable", "internal")

TYPES = {"string": str, "integer": int, "boolean": bool, "object": dict, "array": list, "null": type(None)}
SCHEMA = json.loads((CONTRACTS / "events.schema.json").read_text())


def _check(schema: dict, value, path="$"):
    if "const" in schema:
        assert value == schema["const"], path
    if "enum" in schema:
        assert value in schema["enum"], f"{path}={value!r}"
    t = schema.get("type")
    if t:
        allowed = t if isinstance(t, list) else [t]
        ok = any(isinstance(value, TYPES[x]) and not (x == "integer" and isinstance(value, bool)) for x in allowed)
        assert ok, f"{path}: {value!r} not {allowed}"
    for k in schema.get("required", []):
        assert k in value, f"{path}.{k} missing"
    if isinstance(value, list):
        assert schema.get("minItems", 0) <= len(value) <= schema.get("maxItems", len(value)), f"{path}: {len(value)} 项"
        for i, x in enumerate(value):
            if "items" in schema:
                _check(schema["items"], x, f"{path}[{i}]")
    props = schema.get("properties")
    if props is not None and isinstance(value, dict):
        extra = set(value) - set(props)
        assert not extra, f"{path}: 实际发出了格式里没写明的字段 {sorted(extra)}"  # B1：多发未写明的字段也算不符
        for k, sub in props.items():
            if k in value:
                _check(sub, value[k], f"{path}.{k}")


def _events_match_schema(job_ids) -> set[str]:
    """核对这些任务实际发出的全部事件，返回出现过的事件种类。"""
    with session_scope() as db:
        events = db.scalars(select(JobEvent).where(JobEvent.job_id.in_(job_ids)).order_by(JobEvent.id)).all()
        for e in events:
            assert e.type in SCHEMA["x-event-map"], f"事件 {e.type} 不在格式的事件表里"
            _check(SCHEMA["$defs"][SCHEMA["x-event-map"][e.type]], e.payload, e.type)
        return {e.type for e in events}


# 三条真实处理路径（B1，ISS-140）各自至少要出现的事件；合起来正好是格式里的全部事件（见 test_event_paths_cover_schema；
# ISS-164 删去了真实路径从不发出的 cue.upsert）。
AUDIO_EVENTS = {"job.state", "cue.finalized", "progress.updated", "job.warning", "job.completed"}
HUMAN_EVENTS = {"job.state", "source.selected", "language.detected", "cue.finalized", "cue.failed", "progress.updated", "job.warning", "configuration.required", "job.completed", "job.partial", "job.failed", "job.cancelled"}
AUTO_EVENTS = {"job.state", "source.selected", "language.detected", "cue.finalized", "progress.updated", "job.completed"}


def test_event_paths_cover_schema():
    assert AUDIO_EVENTS | HUMAN_EVENTS | AUTO_EVENTS == set(SCHEMA["x-event-map"])


@pytest.fixture
def audio_fast(monkeypatch):
    """与 test_audio_path._fast 相同的设置，只给录音路径这一项用（那边是 autouse，导入会作用到本文件全部测试）。"""
    monkeypatch.setattr(A, "SETTLE_S", 0.0)
    monkeypatch.setattr("vco.adapters.http_call.time.sleep", lambda s: None)


@pytest.mark.usefixtures("audio_fast")
def test_audio_path_events_match_schema(client):
    """录音路径（流式字幕引擎）：识别限流提示、出字幕、进度、完成。"""
    job_id = A_start(client, duration_ms=8_000)
    cap = Capture(client, job_id, media_ms=0)
    cap.send(speech([(2.5, True), (0.5, False), (2.5, True), (0.5, False), (2.0, True)]))
    fake = AudioFake(asr=lambda d: [{"start": 0.1, "end": min(d, 2.4), "text": "Hello there, my friend."}], asr_plan=[httpx.Response(429, headers={"retry-after": "7"})])
    A_step(fake)  # 第一次识别被限流 → job.warning
    A_run(fake)
    assert client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "ended"}).status_code == 200
    A_run(fake)
    assert client.get(f"/api/v1/jobs/{job_id}").json()["status"] == "completed"
    seen = _events_match_schema([job_id])
    assert AUDIO_EVENTS <= seen, AUDIO_EVENTS - seen


def test_human_caption_events_match_schema(client):
    """视频自带字幕：完成（自动识别语言）、限流提示后停止、部分完成、全部失败、没配置后停止。"""
    login(client)
    pid = H_profile(client)
    ids = []

    def job(key, profile=pid, cues=None):
        j = H_job(client, H_video(client, f"ctvideo000{len(ids)}"), profile, key=key)  # 每次换一个视频，免得直接用已有字幕
        ids.append(j)
        H_upload(client, j, cues)
        return j

    job("key-ct-h1")
    H_run(FakeModel())
    j = job("key-ct-h2")
    H_run(FakeModel(plan=[httpx.Response(429, headers={"retry-after": "30"}, json={})]))
    assert client.post(f"/api/v1/jobs/{j}/cancel").status_code == 200
    drop_s2 = lambda it: "" if it["id"] == "s2" else "译" + it["text"]  # noqa: E731
    job("key-ct-h3", cues=H_cues(3))
    H_run(FakeModel(plan=[drop_s2, drop_s2]))
    job("key-ct-h4", cues=H_cues(2))
    H_run(FakeModel(plan=["bad", "bad"]))
    j = job("key-ct-h5", profile=None)
    worker.process_one("w1")
    assert client.post(f"/api/v1/jobs/{j}/cancel").status_code == 200
    assert [client.get(f"/api/v1/jobs/{i}").json()["status"] for i in ids] == ["completed", "cancelled", "partial", "failed", "cancelled"]
    seen = _events_match_schema(ids)
    assert HUMAN_EVENTS <= seen, HUMAN_EVENTS - seen


def test_platform_auto_events_match_schema(client):
    """X 平台自动字幕（ISS-085）：source.selected 的来源是 platform_auto。"""
    login(client)
    pid = H_profile(client)
    r = _post_job(client, _auto_body(_x_video(client), pid), "key-ct-auto")
    assert r.status_code == 201, r.text
    job_id = r.json()["job"]["id"]
    worker.process_one("w1")
    assert _x_upload(client, job_id).json()["accepted"] is True
    H_run(FakeModel())
    assert client.get(f"/api/v1/jobs/{job_id}").json()["status"] == "completed"
    seen = _events_match_schema([job_id])
    assert AUTO_EVENTS <= seen, AUTO_EVENTS - seen
    with session_scope() as db:
        sel = db.scalars(select(JobEvent).where(JobEvent.job_id == job_id, JobEvent.type == "source.selected")).one()
        assert sel.payload["source_path"] == "platform_auto"


def test_error_codes_exported_and_translated():
    exported = json.loads((CONTRACTS / "error-codes.json").read_text())
    assert exported["errors"] == sorted(ERROR_CODES), "运行 npm run contracts 重新导出"
    assert exported["job_errors"] == list(JOB_ERROR_CODES)
    for lang in ("zh", "en", "ja"):
        pack = json.loads((I18N / f"{lang}.json").read_text())
        for c in ERROR_CODES:
            assert f"error.{c}" in pack, f"{lang} 缺 error.{c}"
        for c in JOB_ERROR_CODES:
            assert f"job_error.{c}" in pack, f"{lang} 缺 job_error.{c}"
    # 管理后台（F18.1）：后台错误码单独一组，文字在后台网站的中英语言包里；后台用到的通用错误码也要有
    assert exported["admin_errors"] == sorted(ADMIN_ERROR_CODES)
    for lang in ("zh", "en"):
        pack = json.loads((ADMIN_I18N / f"{lang}.json").read_text())
        for c in [*ADMIN_ERROR_CODES, *ADMIN_SHARED_CODES]:
            assert f"error.{c}" in pack, f"后台 {lang} 缺 error.{c}"


def test_openapi_export_up_to_date(app):
    exported = json.loads((CONTRACTS / "openapi.json").read_text())
    assert exported == json.loads(json.dumps(app.openapi())), "契约已变化：运行 npm run contracts 重新生成"


def test_job_states_defined_once():
    """代码检查 A3：任务状态只在 domain/jobs.py 规定；数据库索引、契约类型、事件 schema 都与它一致。"""
    import re

    from sqlalchemy import text

    from vco.db import get_engine
    from vco.domain.jobs import ACTIVE, TERMINAL

    # 数据库里“每人同时只能一个进行中任务”的真实索引条件（由迁移建立）
    with get_engine().connect() as c:
        indexdef = c.execute(text("select indexdef from pg_indexes where indexname = 'ux_jobs_one_active_per_owner'")).scalar_one()
    assert set(re.findall(r"'([a-z_]+)'", indexdef)) == ACTIVE

    ts = (CONTRACTS / "events.ts").read_text()
    union = re.search(r"export type JobStatus = ([^;]+);", ts).group(1)
    assert set(re.findall(r"'([a-z_]+)'", union)) == ACTIVE | TERMINAL
    ended = re.search(r"export const ENDED_JOB_STATUSES = \[([^\]]+)\]", ts).group(1)
    assert set(re.findall(r"'([a-z_]+)'", ended)) == TERMINAL

    # 接口返回任务时的状态列表（api/schemas.py JobOut.status，导出到 openapi.json）
    openapi = json.loads((CONTRACTS / "openapi.json").read_text())
    assert set(openapi["components"]["schemas"]["JobOut"]["properties"]["status"]["enum"]) == ACTIVE | TERMINAL

    schema = json.loads((CONTRACTS / "events.schema.json").read_text())
    assert set(schema["$defs"]["job.state"]["properties"]["status"]["enum"]) == ACTIVE | TERMINAL
    assert set(schema["$defs"]["terminal"]["properties"]["status"]["enum"]) == TERMINAL
