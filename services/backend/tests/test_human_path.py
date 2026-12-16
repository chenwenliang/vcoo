"""F07.2 人工字幕路径：上传字幕接口、只需翻译服务、分批整句翻译、检查与修复、限流、密钥失效、停止、崩溃接手。

模型调用用 httpx.MockTransport 模拟（不访问外部服务）；真实模型测试另见 docs/m2/F07.2。
"""

from __future__ import annotations

import json
from datetime import timedelta

import httpx
from sqlalchemy import func, select, update

from tests.conftest import login, new_client
from vco.app.common import utcnow
from vco.db import session_scope
from vco.models import Job, JobEvent, ModelProfile, ProcessedInterval, SourceTrack, SubtitleVersion, TranslatedCue, UsageRecord
from vco.worker import human
from vco.worker import main as worker


class FakeModel:
    """按句子返回“译+原文”；可按调用次数注入错误。"""

    def __init__(self, plan=None, transform=None, lines=None):
        self.plan = list(plan or [])  # 每次调用的行为：None 正常 / httpx.Response / "bad" / "timeout"
        self.calls: list[list[dict]] = []
        self.transform = transform or (lambda it: "译" + it["text"])
        self.lines = lines  # 多行句子按行返回的内容（DEC-009）：item -> list | None

    def _item(self, it, text):
        out = {"id": it["id"], "text": text}
        if self.lines and "lines" in it:
            ls = self.lines(it)
            if ls is not None:
                out["lines"] = ls
        return out

    def handler(self, req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content)
        items = json.loads(body["messages"][-1]["content"])["items"]
        self.calls.append(items)
        action = self.plan.pop(0) if self.plan else None
        if isinstance(action, httpx.Response):
            return action
        if action == "timeout":
            raise httpx.ReadTimeout("t", request=req)
        if action == "bad":
            content = "sorry"
        elif callable(action):
            content = json.dumps({"items": [{"id": i["id"], "text": action(i)} for i in items]}, ensure_ascii=False)
        else:
            content = json.dumps({"items": [self._item(i, self.transform(i)) for i in items]}, ensure_ascii=False)
        return httpx.Response(200, json={"choices": [{"message": {"content": content}}], "usage": {"prompt_tokens": 10, "completion_tokens": 8}})

    def factory(self):
        return lambda: httpx.Client(transport=httpx.MockTransport(self.handler))


def _translation_profile(client, usable=True):
    r = client.post("/api/v1/model-profiles", json={"purpose": "translation", "protocol": "openai_compatible", "endpoint": "https://93.184.216.34/v1", "model": "m-translate", "api_key": "sk-test-key-0000"})
    if usable:
        with session_scope() as db:
            db.execute(update(ModelProfile).values(capabilities={"translate": "supported"}))
    return r.json()["id"]


def _video(client, vid="dQw4w9WgXcQ", duration_ms=600_000):
    return client.post("/api/v1/videos/resolve", json={"platform": "youtube", "platform_video_id": vid, "duration_ms": duration_ms}).json()["video"]["id"]


def _job(client, vid, profile=None, key="key-human-001", **over):
    body = {"video_id": vid, "target_language": "zh-Hans", "domain": {"id": "computing"}, "source_path": "human_caption", "video_meta": {"title": "Demo"}, **over}
    if profile:
        body["translation_profile_id"] = profile
    r = client.post("/api/v1/jobs", json=body, headers={"Idempotency-Key": key})
    assert r.status_code == 201, r.text
    return r.json()["job"]["id"]


def _cues(n, start=0, step=2000):
    return [{"start_ms": start + i * step, "end_ms": start + i * step + step - 100, "text": f"Sentence number {i}."} for i in range(n)]


def _upload(client, job_id, cues=None, **over):
    body = {"platform": "youtube", "language": "en", "kind": "manual", "label": "English", "cues": cues if cues is not None else _cues(5), **over}
    return client.post(f"/api/v1/jobs/{job_id}/source-track", json=body)


def _run(fake: FakeModel, limit=50):
    """一直处理到没有可领取的任务（忽略 run_after 的等待）。"""
    for _ in range(limit):
        if not worker.process_one("w1", http_factory=fake.factory()):
            return


def _status(client, job_id):
    return client.get(f"/api/v1/jobs/{job_id}").json()


def _types(job_id):
    with session_scope() as db:
        return [e.type for e in db.scalars(select(JobEvent).where(JobEvent.job_id == job_id).order_by(JobEvent.event_seq))]


def test_human_path_needs_only_translation_and_completes(client):
    login(client)
    pid = _translation_profile(client)  # 没有语音识别配置（A02、A05）
    job_id = _job(client, _video(client), pid)
    worker.process_one("w1")
    assert _status(client, job_id)["status"] == "awaiting_capture"
    r = _upload(client, job_id, _cues(50))
    assert r.status_code == 200 and r.json()["accepted"] is True
    fake = FakeModel()
    _run(fake)
    j = _status(client, job_id)
    assert j["status"] == "completed" and j["progress"] == {"done": 50, "total": 50, "failed": 0, "refused": 0}
    assert [len(c) for c in fake.calls] == [8, 40, 2]  # 分批，不重复；刚开始那批先翻 8 句（ISS-180）
    snap = client.get(f"/api/v1/jobs/{job_id}/snapshot").json()
    assert snap["cues"][0]["target_text"] == "译Sentence number 0." and all(c["finalized"] for c in snap["cues"])
    assert snap["cues"][0]["start_ms"] == 0 and snap["cues"][0]["end_ms"] == 1900  # 时间不变
    types = _types(job_id)
    assert "source.selected" in types and "language.detected" in types and types.count("cue.finalized") == 50 and types[-1] == "job.completed"
    assert types.count("progress.updated") >= 2
    with session_scope() as db:
        v = db.scalars(select(SubtitleVersion)).one()
        assert v.status == "complete" and v.source_language == "en"
        assert db.scalar(select(func.count()).select_from(UsageRecord).where(UsageRecord.operation == "translate")) == 3  # 8 + 40 + 2 句三次调用


def test_multi_line_sentence_translated_once_and_split(client):
    login(client)
    pid = _translation_profile(client)
    job_id = _job(client, _video(client), pid)
    cues = [{"start_ms": 0, "end_ms": 2000, "text": "So today we're"}, {"start_ms": 2000, "end_ms": 4000, "text": "going to talk about caching."}]
    _upload(client, job_id, cues)
    fake = FakeModel(transform=lambda it: "所以今天，我们来讲讲缓存。")
    _run(fake)
    assert fake.calls[0] == [{"id": "s1", "text": "So today we're going to talk about caching.", "lines": ["So today we're", "going to talk about caching."]}]
    snap = client.get(f"/api/v1/jobs/{job_id}/snapshot").json()
    # 模型没有按行返回：退回规则拆行（DEC-009）
    assert [c["target_text"] for c in snap["cues"]] == ["所以今天，", "我们来讲讲缓存。"]
    assert [c["source_text"] for c in snap["cues"]] == ["So today we're", "going to talk about caching."]
    with session_scope() as db:
        meta = db.scalars(select(SubtitleVersion)).one().generation_metadata
        assert meta["prompt_version"] == 4 and meta["line_split_fallbacks"] == 1  # 4：每条抄回原文开头结尾（ISS-132，PLAN-012-v1）


TWO_LINES = [{"start_ms": 0, "end_ms": 3000, "text": "The joy of discovery"}, {"start_ms": 3000, "end_ms": 4000, "text": "never fades."}]
TWO_LINES_ZH = "发现的喜悦永远不会消退。"


def _two_line_run(client, lines_fn):
    login(client)
    pid = _translation_profile(client)
    job_id = _job(client, _video(client), pid)
    _upload(client, job_id, TWO_LINES)
    fake = FakeModel(transform=lambda it: TWO_LINES_ZH, lines=lines_fn)
    _run(fake)
    assert len(fake.calls) == 1  # 按行结果不合格也不额外重试
    snap = client.get(f"/api/v1/jobs/{job_id}/snapshot").json()
    with session_scope() as db:
        meta = db.scalars(select(SubtitleVersion)).one().generation_metadata
    return [c["target_text"] for c in snap["cues"]], meta


def test_model_lines_used_when_valid(client):
    got, meta = _two_line_run(client, lambda it: ["发现的喜悦", " 永远不会消退。"])
    assert got == ["发现的喜悦", "永远不会消退。"] and meta["line_split_fallbacks"] == 0


def test_model_lines_wrong_count_falls_back(client):
    got, meta = _two_line_run(client, lambda it: ["发现的喜悦永远不会消退。"])
    assert len(got) == 2
    assert "".join(got) == TWO_LINES_ZH and meta["line_split_fallbacks"] == 1


def test_model_lines_empty_line_falls_back(client):
    got, meta = _two_line_run(client, lambda it: ["发现的喜悦永远不会消退。", "  "])
    assert len(got) == 2 and all(got) and meta["line_split_fallbacks"] == 1


def test_model_lines_content_mismatch_falls_back(client):
    got, meta = _two_line_run(client, lambda it: ["今天天气很好", "我们去公园。"])
    assert "".join(got) == TWO_LINES_ZH and meta["line_split_fallbacks"] == 1


def test_translation_starts_from_playback_position(client):
    login(client)
    pid = _translation_profile(client)
    job_id = _job(client, _video(client), pid, initial_position_ms=100_000)
    _upload(client, job_id, _cues(60))  # 句子 i 在 i*2 秒
    fake = FakeModel()
    _run(fake)
    assert fake.calls[0][0]["text"] == "Sentence number 50." and len(fake.calls[0]) == 8  # 当前位置那批先翻 8 句（ISS-180）
    assert fake.calls[1][0]["text"] == "Sentence number 58." and len(fake.calls[1]) == 2
    assert fake.calls[2][0]["text"] == "Sentence number 0."
    assert _status(client, job_id)["status"] == "completed"


def test_missing_translation_profile_blocks(client):
    login(client)
    job_id = _job(client, _video(client))
    worker.process_one("w1")
    j = _status(client, job_id)
    assert j["status"] == "blocked_configuration" and j["error_code"] == "configuration.translation_missing"
    # 已上传的字幕在恢复后直接翻译
    assert _upload(client, job_id).json()["accepted"]
    pid = _translation_profile(client)
    with session_scope() as db:
        job = db.get(Job, job_id)
        job.config_snapshot = {**job.config_snapshot, "translation_profile_id": pid}
    client.post(f"/api/v1/jobs/{job_id}/resume")
    _run(FakeModel())
    assert _status(client, job_id)["status"] == "completed"


def test_bad_output_repaired_once_then_gap(client):
    login(client)
    pid = _translation_profile(client)
    job_id = _job(client, _video(client), pid)
    _upload(client, job_id, _cues(3))
    # 第一次：s2 返回空译文；修复请求只发 s2，并成功
    fake = FakeModel(plan=[lambda it: "" if it["id"] == "s2" else "译" + it["text"], None])
    _run(fake)
    assert [len(c) for c in fake.calls] == [3, 1] and fake.calls[1][0]["id"] == "s2"
    assert _status(client, job_id)["status"] == "completed"


def test_bad_output_twice_marks_gap_partial(client):
    login(client)
    pid = _translation_profile(client)
    job_id = _job(client, _video(client), pid)
    _upload(client, job_id, _cues(3))
    drop_s2 = lambda it: "" if it["id"] == "s2" else "译" + it["text"]  # noqa: E731
    _run(FakeModel(plan=[drop_s2, drop_s2]))
    j = _status(client, job_id)
    assert j["status"] == "partial" and j["progress"] == {"done": 2, "total": 3, "failed": 1, "refused": 0}
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(ProcessedInterval).where(ProcessedInterval.result_type == "gap")) == 1
        assert db.scalars(select(SubtitleVersion.status)).one() == "partial"
        assert db.scalar(select(func.count()).select_from(TranslatedCue).where(TranslatedCue.cue_id == "c2")) == 0  # 不写猜测文字


def test_all_failed_is_failed(client):
    login(client)
    pid = _translation_profile(client)
    job_id = _job(client, _video(client), pid)
    _upload(client, job_id, _cues(2))
    _run(FakeModel(plan=["bad", "bad"]))
    j = _status(client, job_id)
    assert j["status"] == "failed" and j["error_code"] == "translation.all_failed"


def test_auth_failure_blocks_and_keeps_done(client):
    login(client)
    pid = _translation_profile(client)
    job_id = _job(client, _video(client), pid)
    _upload(client, job_id, _cues(45))
    fake = FakeModel(plan=[None, httpx.Response(401, json={"error": "bad key"})])
    _run(fake)
    j = _status(client, job_id)
    assert j["status"] == "blocked_configuration" and j["error_code"] == "model.auth_failed"
    assert j["error_purpose"] == "translation"  # ISS-051
    assert j["progress"]["done"] == 8 and j["progress"]["failed"] == 0  # 已翻译的保留（第一批 8 句，ISS-180）；未翻译的不算失败
    assert "configuration.required" in _types(job_id)
    client.post(f"/api/v1/jobs/{job_id}/resume")
    fake2 = FakeModel()
    _run(fake2)
    assert _status(client, job_id)["status"] == "completed" and len(fake2.calls) == 1 and len(fake2.calls[0]) == 37


def test_quota_exceeded_blocks(client):
    login(client)
    pid = _translation_profile(client)
    job_id = _job(client, _video(client), pid)
    _upload(client, job_id)
    _run(FakeModel(plan=[httpx.Response(429, json={"error": {"code": "insufficient_quota"}})]))
    assert _status(client, job_id)["error_code"] == "model.quota_exceeded"


def test_rate_limited_waits_then_continues(client):
    login(client)
    pid = _translation_profile(client)
    job_id = _job(client, _video(client), pid)
    _upload(client, job_id)
    fake = FakeModel(plan=[httpx.Response(429, headers={"retry-after": "30"}, json={})])
    _run(fake)
    j = _status(client, job_id)
    assert j["status"] == "running" and j["progress"]["done"] == 0 and j["rate_limited"] is True
    with session_scope() as db:
        job = db.get(Job, job_id)
        assert job.run_after > utcnow() + timedelta(seconds=25)  # 按服务商要求等待，不立即重试
        warn = db.scalars(select(JobEvent).where(JobEvent.job_id == job_id, JobEvent.type == "job.warning")).one()
        assert warn.payload["code"] == "model.rate_limited" and warn.payload["retry_after_s"] == 30
        db.execute(update(Job).where(Job.id == job_id).values(run_after=utcnow()))
    _run(fake)
    assert _status(client, job_id)["status"] == "completed"


def test_rate_limited_repeatedly_blocks(client):
    login(client)
    pid = _translation_profile(client)
    job_id = _job(client, _video(client), pid)
    _upload(client, job_id)
    fake = FakeModel(plan=[httpx.Response(429, headers={"retry-after": "1"}, json={})] * 20)
    for _ in range(20):
        with session_scope() as db:
            db.execute(update(Job).where(Job.id == job_id).values(run_after=utcnow()))
        worker.process_one("w1", http_factory=fake.factory())
    j = _status(client, job_id)
    assert j["status"] == "blocked_configuration" and j["error_code"] == "model.rate_limited"
    assert len(fake.calls) == human.MAX_RATE_LIMITED + 1


def test_timeout_not_retried_marks_gap(client):
    login(client)
    pid = _translation_profile(client)
    job_id = _job(client, _video(client), pid)
    _upload(client, job_id, _cues(45))
    fake = FakeModel(plan=["timeout"])
    _run(fake)
    j = _status(client, job_id)
    assert len(fake.calls) == 2  # 超时的那批不自动重做；下一批照常
    assert j["status"] == "partial" and j["progress"] == {"done": 37, "total": 45, "failed": 8, "refused": 0}  # 超时的是第一批 8 句（ISS-180）
    with session_scope() as db:
        outcomes = db.scalars(select(UsageRecord.outcome).order_by(UsageRecord.id)).all()
        assert outcomes == ["unknown", "ok"]


def test_server_error_not_sent_again(client):
    """服务商出错可能已处理：只发 1 次，这批记缺口、费用记“可能收费”（PLAN-015-v1-A3；原为连发 3 次）。"""
    login(client)
    pid = _translation_profile(client)
    job_id = _job(client, _video(client), pid)
    _upload(client, job_id, _cues(45))
    fake = FakeModel(plan=[httpx.Response(503, json={})])
    _run(fake)
    assert len(fake.calls) == 2  # 第一批 1 次、第二批照常
    assert _status(client, job_id)["progress"]["failed"] == 8  # 第一批 8 句（ISS-180）
    with session_scope() as db:
        assert db.scalars(select(UsageRecord.outcome).order_by(UsageRecord.id)).all() == ["unknown", "ok"]


def test_cancel_during_call_discards_result_but_records_usage(client):
    login(client)
    pid = _translation_profile(client)
    job_id = _job(client, _video(client), pid)
    _upload(client, job_id)

    def cancel_then_answer(it):
        if it["id"] == "s1":
            assert client.post(f"/api/v1/jobs/{job_id}/cancel").json()["status"] == "cancelled"  # 调用期间可以停止（不被锁住）
        return "译" + it["text"]

    _run(FakeModel(plan=[cancel_then_answer]))
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(TranslatedCue)) == 0
        assert db.scalar(select(func.count()).select_from(UsageRecord)) == 1
    assert _status(client, job_id)["status"] == "cancelled"


def test_lease_extended_during_call_and_takeover_does_not_resend(client):
    login(client)
    pid = _translation_profile(client)
    job_id = _job(client, _video(client), pid)
    _upload(client, job_id, _cues(45))
    _run(FakeModel(plan=[None, httpx.Response(401, json={})]))  # 第 1 批完成后停在需要处理
    client.post(f"/api/v1/jobs/{job_id}/resume")
    worker.process_one("w1", http_factory=FakeModel().factory())  # probing → running
    with session_scope() as db:
        assert worker.claim(db, "crashed") == job_id
        job = worker._locked_job(db, job_id, "crashed")
        plan = human.plan_batch(db, job)
        assert plan is not None and len(plan.batch) == 37  # 第一批 8 句之后剩下的（ISS-180）
        assert job.lease_expires_at > utcnow() + timedelta(seconds=300)
    with session_scope() as db:
        assert worker.claim(db, "w2") is None  # 调用期间他人领不到
        db.execute(update(Job).where(Job.id == job_id).values(lease_expires_at=utcnow() - timedelta(seconds=1)))
    fake = FakeModel()
    _run(fake)
    # 接手后：已翻好的第一批 8 句不重做；崩溃时在途的 37 句结果不确定，记为没翻译成功、不再发（ISS-162 Q1；第一批 8 句，ISS-180）
    j = _status(client, job_id)
    assert j["status"] == "partial" and j["progress"]["done"] == 8 and j["progress"]["failed"] == 37 and fake.calls == []


def test_track_missing_times_out(client):
    login(client)
    pid = _translation_profile(client)
    job_id = _job(client, _video(client), pid)
    worker.process_one("w1")
    assert not worker.process_one("w1")  # 等待期内不领取
    with session_scope() as db:
        db.execute(update(Job).where(Job.id == job_id).values(updated_at=utcnow() - timedelta(seconds=200), run_after=utcnow()))
    worker.process_one("w1")
    j = _status(client, job_id)
    assert j["status"] == "failed" and j["error_code"] == "source.track_missing"


def test_upload_validation(client, app):
    login(client)
    pid = _translation_profile(client)
    vid = _video(client, duration_ms=10_000)
    # 结构不符（自动字幕标记、语言代码错误）→ 422，不改变任务
    job_id = _job(client, vid, pid, key="key-val-1")
    assert _upload(client, job_id, kind="asr").status_code == 422
    assert _upload(client, job_id, language="english").status_code == 422
    assert _upload(client, job_id, cues=[{"start_ms": 0, "end_ms": 1, "text": "x"}] * 10_001).status_code == 422
    assert _status(client, job_id)["status"] == "created"
    # 越权：他人任务 → 404
    c2 = new_client(app)
    login(c2, "b@example.com")
    assert _upload(c2, job_id).status_code == 404
    # 内容异常 → 任务结束（source.invalid），不调用模型
    for i, (over, reason) in enumerate(
        [
            ({"cues": [{"start_ms": 0, "end_ms": 1000, "text": "  "}]}, "empty"),
            ({"cues": [{"start_ms": 2000, "end_ms": 1000, "text": "x"}]}, "bad_timing"),
            ({"cues": [{"start_ms": 0, "end_ms": 60_000, "text": "x"}]}, "beyond_duration"),
            ({"platform": "x"}, "platform_mismatch"),
            ({"auto_translated": True}, "auto_translated"),
        ]
    ):
        client.post(f"/api/v1/jobs/{job_id}/cancel")
        job_id = _job(client, vid, pid, key=f"key-val-{i + 2}")
        r = _upload(client, job_id, **over)
        assert r.status_code == 200 and r.json()["accepted"] is False, over
        assert r.json()["job"]["status"] == "failed" and r.json()["job"]["error_code"] == "source.invalid"
        with session_scope() as db:
            ev = db.scalars(select(JobEvent).where(JobEvent.job_id == job_id, JobEvent.type == "job.state").order_by(JobEvent.event_seq.desc())).first()
            assert ev.payload["details"]["reason"] == reason


def test_upload_idempotent_and_conflict(client):
    login(client)
    pid = _translation_profile(client)
    job_id = _job(client, _video(client), pid)
    assert _upload(client, job_id).json()["accepted"]
    assert _upload(client, job_id).json()["accepted"]  # 同内容重复上传
    r = _upload(client, job_id, _cues(6))
    assert r.status_code == 409 and r.json()["code"] == "job.source_exists"
    assert _types(job_id).count("source.selected") == 1


def test_upload_rejected_for_audio_job(client):
    login(client)
    vid = _video(client)
    r = client.post("/api/v1/jobs", json={"video_id": vid, "target_language": "zh-Hans", "domain": {"id": "general"}, "source_path": "audio", "audio_upload": "segments"}, headers={"Idempotency-Key": "key-audio-1"})
    assert _upload(client, r.json()["job"]["id"]).status_code == 409


def test_same_track_reused_across_target_languages(client):
    login(client)
    pid = _translation_profile(client)
    vid = _video(client)
    a = _job(client, vid, pid, key="key-reuse-1")
    _upload(client, a)
    _run(FakeModel())
    b = _job(client, vid, pid, key="key-reuse-2", target_language="ja")
    _upload(client, b)
    _run(FakeModel(transform=lambda it: "訳" + it["text"]))
    assert _status(client, b)["status"] == "completed"
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(SourceTrack)) == 1


def test_cues_cleaned_sorted_and_deduplicated(client):
    login(client)
    pid = _translation_profile(client)
    job_id = _job(client, _video(client), pid)
    cues = [
        {"start_ms": 3000, "end_ms": 4000, "text": "Second."},
        {"start_ms": 0, "end_ms": 1000, "text": "First\nline."},
        {"start_ms": 0, "end_ms": 1000, "text": "First\nline."},
        {"start_ms": 5000, "end_ms": 6000, "text": "   "},
    ]
    r = _upload(client, job_id, cues)
    assert r.json()["job"]["progress"] == {"done": 0, "total": 2, "failed": 0, "refused": 0}
    fake = FakeModel()
    _run(fake)
    assert [i["text"] for i in fake.calls[0]] == ["First line.", "Second."]


def test_body_size_limit(client):
    login(client)
    r = client.post("/api/v1/jobs/x/source-track", content=b"{}", headers={"content-type": "application/json", "content-length": str(9 * 1024 * 1024)})
    assert r.status_code == 413 and r.json()["code"] == "request.too_large"


def test_sentence_id_saved_and_in_snapshot_and_events(client):
    """F08.1-v2：每行带所属句子（该句第一行的 cue_id），快照与推送事件一致。"""
    login(client)
    pid = _translation_profile(client)
    job_id = _job(client, _video(client), pid)
    cues = [{"start_ms": 0, "end_ms": 2000, "text": "So today we're"}, {"start_ms": 2000, "end_ms": 4000, "text": "going to talk about caching."}, {"start_ms": 4500, "end_ms": 6000, "text": "Okay."}]
    _upload(client, job_id, cues)
    _run(FakeModel())
    snap = client.get(f"/api/v1/jobs/{job_id}/snapshot").json()
    assert [c["sentence_id"] for c in snap["cues"]] == ["c1", "c1", "c3"]
    with session_scope() as db:
        ev = [e.payload for e in db.scalars(select(JobEvent).where(JobEvent.job_id == job_id, JobEvent.type == "cue.finalized").order_by(JobEvent.event_seq))]
    assert sorted((e["cue_id"], e["sentence_id"]) for e in ev) == [("c1", "c1"), ("c2", "c1"), ("c3", "c3")]


def test_backfill_sentence_ids_for_saved_versions(client):
    """Q2 选 1：旧字幕按同样的合句规则补句子编号；只补空的、可重复执行、不改译文。"""
    import importlib.util
    from pathlib import Path

    from vco.db import get_engine

    login(client)
    pid = _translation_profile(client)
    job_id = _job(client, _video(client), pid)
    cues = [{"start_ms": 0, "end_ms": 2000, "text": "So today we're"}, {"start_ms": 2000, "end_ms": 4000, "text": "going to talk about caching."}, {"start_ms": 4500, "end_ms": 6000, "text": "Okay."}]
    _upload(client, job_id, cues)
    _run(FakeModel())
    with session_scope() as db:
        before = {c.cue_id: c.target_text for c in db.scalars(select(TranslatedCue))}
        db.execute(update(TranslatedCue).values(sentence_id=None))  # 模拟旧数据
    path = next(Path(__file__).resolve().parents[1].glob("migrations/versions/d4a7e1c9b2f3_*.py"))
    spec = importlib.util.spec_from_file_location("mig_sentence", path)
    mig = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mig)
    with get_engine().begin() as conn:
        assert mig.backfill(conn) == 3
    with get_engine().begin() as conn:
        assert mig.backfill(conn) == 0  # 已补过：不再改动
    with session_scope() as db:
        rows = {c.cue_id: c for c in db.scalars(select(TranslatedCue))}
    assert {k: v.sentence_id for k, v in rows.items()} == {"c1": "c1", "c2": "c1", "c3": "c3"}
    assert {k: v.target_text for k, v in rows.items()} == before


ISS033_CUES = [{"start_ms": 0, "end_ms": 8000, "text": "Learning is the defining trait"}, {"start_ms": 10_000, "end_ms": 12_000, "text": "of humans."}]


def _iss033(client, retry_text):
    login(client)
    job_id = _job(client, _video(client), _translation_profile(client))
    _upload(client, job_id, ISS033_CUES)
    first = lambda it: "学习是人类的决定性特征" if it["text"].startswith("Learning") else "。"  # noqa: E731
    fake = FakeModel(plan=[first, lambda it: retry_text])
    _run(fake)
    return job_id, fake


def test_iss033_punctuation_only_retried_with_previous(client):
    """ISS-033：后一段只译出“。”→ 重新请求一次，并附上前一句及其译文；新译文不重复则保存。"""
    job_id, fake = _iss033(client, "人类的特征。")
    assert len(fake.calls) == 2
    retry = fake.calls[1]
    assert [i["text"] for i in retry] == ["of humans."]
    assert retry[0]["previous"] == {"text": "Learning is the defining trait", "translation": "学习是人类的决定性特征"}
    assert _status(client, job_id)["status"] == "completed"
    with session_scope() as db:
        assert {c.source_text: c.target_text for c in db.scalars(select(TranslatedCue))}["of humans."] == "人类的特征。"


def test_iss033_retry_repeating_previous_merges_into_previous(client):
    """重新请求的结果只是重复前一句的译文 → 算“已并入上一句”（PLAN-004-v1-ISS-033 Q2 选 1）：
    这一行保存为空译文、句子编号为上一句的，不记缺口，任务“已完成”。"""
    job_id, _ = _iss033(client, "人类的。")
    assert _status(client, job_id)["status"] == "completed"
    with session_scope() as db:
        rows = {c.source_text: c for c in db.scalars(select(TranslatedCue))}
        assert rows["of humans."].target_text == "" and rows["of humans."].finalized
        assert rows["of humans."].sentence_id == rows["Learning is the defining trait"].sentence_id
        assert db.scalar(select(func.count()).select_from(ProcessedInterval).where(ProcessedInterval.result_type == "gap")) == 0
        assert db.scalars(select(SubtitleVersion.generation_metadata)).one()["merged_sentences"] == 1
    snap = client.get(f"/api/v1/jobs/{job_id}/snapshot").json()
    assert len({c["sentence_id"] for c in snap["cues"]}) == 1  # 浮窗按同一句显示


def test_iss033_previous_from_earlier_batch(client, monkeypatch):
    """前一句在上一批已保存：重新请求时用已保存的译文作参考。"""
    from vco.domain import translation as T

    monkeypatch.setattr(T, "BATCH_SENTENCES", 1)
    monkeypatch.setattr(T, "FIRST_BATCH_SENTENCES", 1)  # 每批 1 句（包括你正等着的那批，ISS-180）
    login(client)
    job_id = _job(client, _video(client), _translation_profile(client))
    _upload(client, job_id, ISS033_CUES)
    fake = FakeModel(plan=[lambda it: "学习是人类的决定性特征", lambda it: "。", lambda it: "人类的特征。"])
    _run(fake)
    assert len(fake.calls) == 3
    assert fake.calls[2][0]["previous"] == {"text": "Learning is the defining trait", "translation": "学习是人类的决定性特征"}
    assert _status(client, job_id)["status"] == "completed"


def test_iss033_merge_into_previous_from_earlier_batch(client, monkeypatch):
    """前一句在上一批已保存：并入时用已保存的句子编号。"""
    from vco.domain import translation as T

    monkeypatch.setattr(T, "BATCH_SENTENCES", 1)
    monkeypatch.setattr(T, "FIRST_BATCH_SENTENCES", 1)  # 每批 1 句（包括你正等着的那批，ISS-180）
    login(client)
    job_id = _job(client, _video(client), _translation_profile(client))
    _upload(client, job_id, ISS033_CUES)
    _run(FakeModel(plan=[lambda it: "学习是人类的决定性特征", lambda it: "。", lambda it: "人类的"]))
    assert _status(client, job_id)["status"] == "completed"
    with session_scope() as db:
        rows = {c.source_text: c for c in db.scalars(select(TranslatedCue))}
        assert rows["of humans."].sentence_id == rows["Learning is the defining trait"].sentence_id and rows["of humans."].target_text == ""
