"""ISS-179（PLAN-023-v3 第二节第 5 条，审查中-2 = B）：视频自带字幕路径（human_caption / platform_auto）——
句子记为没翻译成功（翻译失败、超时、处理程序崩溃时在途的那批，都在 worker/human.add_failed 记缺口）时推送 cue.failed
（这些句子的时间段 + version_id），插件把它们算“已准备好”；快照多带 failed_ranges（只含本任务记下的缺口）。录音路径不发、快照为空。

模型调用用 httpx.MockTransport 模拟（不访问外部服务）。
"""

from __future__ import annotations

import json

import httpx
import pytest
from sqlalchemy import select

from tests.conftest import login
from tests.test_audio_path import Capture, speech
from tests.test_audio_path import Fake as AudioFake
from tests.test_audio_path import _run as A_run
from tests.test_audio_path import _start as A_start
from tests.test_f09_2 import _heartbeat
from tests.test_f09_3 import _human_body, _post_job
from tests.test_human_path import FakeModel, _cues, _job, _run, _status, _translation_profile, _upload, _video
from tests.test_iss162 import DEAD, _crash_mid_call
from tests.test_iss162 import _start as _start_running
from vco.config import get_settings
from vco.db import session_scope
from vco.models import JobEvent
from vco.worker import audio as A


def _start(client, n):
    login(client)
    job_id = _job(client, _video(client), _translation_profile(client))
    assert _upload(client, job_id, _cues(n)).json()["accepted"]
    return job_id


def _failed_events(job_id) -> list[dict]:
    with session_scope() as db:
        return [e.payload for e in db.scalars(select(JobEvent).where(JobEvent.job_id == job_id, JobEvent.type == "cue.failed").order_by(JobEvent.event_seq))]


def _times(idx, step=2000):
    """_cues 第 idx 句的时间段（每句一行）"""
    return [[i * step, i * step + step - 100] for i in idx]


def _snap(client, job_id) -> dict:
    r = client.get(f"/api/v1/jobs/{job_id}/snapshot")
    assert r.status_code == 200, r.text
    return r.json()


class FirstBatchBad(FakeModel):
    """第一批（以第 0 句开头的那次请求及其重试）一律回答不能解析的内容，其余照常"""

    def handler(self, req: httpx.Request) -> httpx.Response:
        items = json.loads(json.loads(req.content)["messages"][-1]["content"])["items"]
        if any(it["text"] in {f"Sentence number {i}." for i in range(8)} for it in items):
            self.plan = ["bad"]
        return super().handler(req)


def test_failed_batch_pushes_cue_failed_and_snapshot(client):
    """第一批（8 句）模型一直回答不能解析的内容：这 8 句没翻译成功 → 一条 cue.failed；下一批照常；快照带同样的时间段"""
    job_id = _start(client, 10)
    _run(FirstBatchBad())
    j = _status(client, job_id)
    assert j["status"] == "partial" and j["progress"]["failed"] == 8
    evs = _failed_events(job_id)
    assert len(evs) == 1
    assert evs[0]["ranges"] == _times(range(8)) and evs[0]["version_id"] == j["version_id"] and evs[0]["job_id"] == job_id
    assert _snap(client, job_id)["failed_ranges"] == _times(range(8))


def test_some_sentences_failed_only_those_pushed(client):
    """同一批里只有个别句子没翻译成功：只推送这几句"""
    job_id = _start(client, 5)
    drop = lambda it: "" if it["text"] in ("Sentence number 1.", "Sentence number 3.") else "译" + it["text"]  # noqa: E731
    _run(FakeModel(plan=[drop, drop]))
    assert _status(client, job_id)["progress"]["failed"] == 2
    assert [r for e in _failed_events(job_id) for r in e["ranges"]] == _times([1, 3])
    assert _snap(client, job_id)["failed_ranges"] == _times([1, 3])


def test_timeout_batch_pushed(client):
    """调用超时（结果未知，不重发）：那一批记为没翻译成功，同样推送"""
    job_id = _start(client, 3)
    _run(FakeModel(plan=["timeout"]))
    assert _status(client, job_id)["progress"]["failed"] == 3
    assert [r for e in _failed_events(job_id) for r in e["ranges"]] == _times(range(3))


def test_crashed_worker_in_flight_batch_pushed(client):
    """处理程序在调用期间崩溃，接手时那一批记为没翻译成功（PLAN-018）：同样推送"""
    job_id, _, _ = _start_running(client, n=10)
    plan = _crash_mid_call(job_id)
    lost = [[s.start_ms, s.end_ms] for s in plan.batch]
    _heartbeat(DEAD, 31)
    _run(FakeModel())
    assert _failed_events(job_id) and [r for e in _failed_events(job_id) for r in e["ranges"]] == lost
    assert _snap(client, job_id)["failed_ranges"] == lost


def test_no_failure_no_event_and_empty_snapshot(client):
    job_id = _start(client, 10)
    assert _snap(client, job_id)["failed_ranges"] == []
    _run(FakeModel())
    assert _status(client, job_id)["status"] == "completed"
    assert _failed_events(job_id) == [] and _snap(client, job_id)["failed_ranges"] == []


def test_continue_job_snapshot_excludes_previous_job_gaps(client):
    """接着生成的新任务：快照不含上一个任务记下的缺口（那些句子会重新翻）"""
    job_id, vid, pid = _start_running(client, n=10)
    _crash_mid_call(job_id)
    _heartbeat(DEAD, 31)
    _run(FakeModel())
    assert _snap(client, job_id)["failed_ranges"]
    ver = _status(client, job_id)["version_id"]
    r = _post_job(client, _human_body(vid, pid, continue_version_id=ver), "key-179-continue")
    assert r.status_code == 201, r.text
    assert _snap(client, r.json()["job"]["id"])["failed_ranges"] == []


@pytest.fixture
def audio_fast(monkeypatch):
    monkeypatch.setattr(A, "SETTLE_S", 0.0)
    monkeypatch.setattr("vco.adapters.http_call.time.sleep", lambda s: None)


class BadTranslation(AudioFake):
    """识别正常，翻译一律回答不能解析的内容"""

    def handler(self, req: httpx.Request) -> httpx.Response:
        if req.url.path.endswith("/audio/transcriptions"):
            return super().handler(req)
        self.tr_calls.append(json.loads(json.loads(req.content)["messages"][-1]["content"])["items"])
        return httpx.Response(200, json={"choices": [{"message": {"content": "sorry"}}], "usage": {"prompt_tokens": 10, "completion_tokens": 8}})


@pytest.mark.usefixtures("audio_fast")
def test_audio_path_not_pushed(client):
    """录音路径（没有人工字幕的视频）：没翻译成功照旧只记缺口，不推送，快照为空（行为不变）"""
    job_id = A_start(client, duration_ms=3_000)
    Capture(client, job_id, media_ms=0).send(speech([(2.5, True), (0.5, False)]))
    fake = BadTranslation()
    A_run(fake)
    assert client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "ended"}).status_code == 200
    A_run(fake)
    assert fake.tr_calls and _status(client, job_id)["progress"]["failed"] > 0
    assert _failed_events(job_id) == [] and _snap(client, job_id)["failed_ranges"] == []
