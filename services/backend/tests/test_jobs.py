"""F06.3 任务规则、F06.4 推送与恢复、F06.5 处理程序骨架（含崩溃接手）。"""

from __future__ import annotations

import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta

import httpx
import pytest
from sqlalchemy import delete, func, select, update

from tests.concurrency import wait_waiters
from tests.conftest import login, new_client
from tests.sse_live import LIVE_LIMIT_S, SHORT_HEARTBEAT_S, assert_real_heartbeat, live_server, wait_subscribed
from vco.db import session_scope
from vco.models import Job, JobEvent, ModelProfile, SubtitleVersion, TranslatedCue
from vco.worker import main as worker
from vco.worker.testing_pipeline import run_fake_pipeline


def _video(client, vid="dQw4w9WgXcQ"):
    return client.post("/api/v1/videos/resolve", json={"platform": "youtube", "platform_video_id": vid}).json()["video"]["id"]


def _profiles(client, usable=True):
    out = {}
    for purpose in ("translation", "asr"):
        r = client.post("/api/v1/model-profiles", json={"purpose": purpose, "protocol": "openai_compatible", "endpoint": "https://93.184.216.34/v1", "model": f"m-{purpose}", "api_key": "sk-test-key-0000"})
        out[purpose] = r.json()["id"]
    if usable:
        with session_scope() as db:
            db.execute(update(ModelProfile).where(ModelProfile.purpose == "translation").values(capabilities={"translate": "supported"}))
            db.execute(update(ModelProfile).where(ModelProfile.purpose == "asr").values(capabilities={"asr_timestamps": "supported"}))
    return out


def _create(client, vid, key="key-00000001", profiles=None, **over):
    body = {"video_id": vid, "target_language": "zh-Hans", "domain": {"id": "computing"}, "source_path": "human_caption", "video_meta": {"title": "Demo"}, **over}
    if profiles:
        body |= {"translation_profile_id": profiles["translation"], "asr_profile_id": profiles["asr"]}
    return client.post("/api/v1/jobs", json=body, headers={"Idempotency-Key": key})


def _events(job_id):
    with session_scope() as db:
        return [(e.event_seq, e.type, e.payload.get("status")) for e in db.scalars(select(JobEvent).where(JobEvent.job_id == job_id).order_by(JobEvent.event_seq))]


def test_create_idempotent_and_conflict(client):
    login(client)
    vid = _video(client)
    r1 = _create(client, vid)
    assert r1.status_code == 201
    job = r1.json()["job"]
    assert job["status"] == "created" and job["initiated_by"] == "extension" and job["title"] == "Demo"
    r2 = _create(client, vid)
    assert r2.status_code == 200 and r2.json()["job"]["id"] == job["id"]
    r3 = _create(client, vid, target_language="ja")
    assert r3.status_code == 409 and r3.json()["code"] == "job.idempotency_conflict"
    assert _events(job["id"]) == [(1, "job.state", "created")]


def test_one_active_job_per_user(client):
    login(client)
    vid = _video(client)
    first = _create(client, vid).json()["job"]["id"]
    r = _create(client, vid, key="key-00000002", target_language="ja")
    assert r.status_code == 409 and r.json()["code"] == "job.active_exists" and r.json()["details"]["active_job_id"] == first


def test_concurrent_create_only_one_active(client, app):
    login(client)
    vid = _video(client)
    cookies, headers = dict(client.cookies), dict(client.headers)

    def go(i):
        c = new_client(app)
        c.cookies.update(cookies)
        c.headers.update(headers)
        return _create(c, vid, key=f"key-concurrent-{i}", target_language="ja").status_code

    with ThreadPoolExecutor(8) as ex:
        codes = list(ex.map(go, range(8)))
    assert codes.count(201) == 1 and codes.count(409) == 7
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(Job)) == 1


def test_concurrent_same_key_returns_same_job(client, app):
    login(client)
    vid = _video(client)
    cookies, headers = dict(client.cookies), dict(client.headers)

    def go(_):
        c = new_client(app)
        c.cookies.update(cookies)
        c.headers.update(headers)
        r = _create(c, vid, key="key-same-0001")
        return r.status_code, r.json().get("job", {}).get("id") if r.status_code < 300 else r.json()["code"]

    with ThreadPoolExecutor(6) as ex:
        results = list(ex.map(go, range(6)))
    ids = {j for s, j in results if s in (200, 201)}
    assert len(ids) == 1, results


def test_invalid_inputs(client):
    login(client)
    vid = _video(client)
    assert _create(client, vid, key="short").json()["code"] == "request.invalid"
    assert _create(client, "vid_missing").status_code == 404
    assert _create(client, vid, target_language="xx_YY").status_code == 422
    assert _create(client, vid, domain={"id": "custom"}).json()["code"] == "request.invalid"
    assert _create(client, vid, domain={"id": "custom", "custom_text": "x" * 201}).status_code == 422
    assert client.post("/api/v1/jobs", json={"video_id": vid, "target_language": "ja", "domain": {"id": "general"}, "source_path": "human_caption"}).status_code == 422  # 缺 Idempotency-Key


def test_foreign_profile_rejected(client, app):
    login(client, "a@example.com")
    pa = _profiles(client)
    c2 = new_client(app)
    login(c2, "b@example.com")
    vid = _video(c2)
    r = _create(c2, vid, profiles=pa)
    assert r.status_code == 404


def test_worker_blocks_without_config_then_resume(client):
    login(client)
    vid = _video(client)
    job_id = _create(client, vid).json()["job"]["id"]
    assert worker.process_one("w1")
    j = client.get(f"/api/v1/jobs/{job_id}").json()
    assert j["status"] == "blocked_configuration" and j["error_code"] == "configuration.translation_missing"
    types = [t for _, t, _ in _events(job_id)]
    assert types == ["job.state", "job.state", "job.state", "configuration.required"]
    # 不能从 blocked 以外恢复；恢复后重新验证
    r = client.post(f"/api/v1/jobs/{job_id}/resume")
    assert r.json()["status"] == "probing"
    assert worker.process_one("w1")
    assert client.get(f"/api/v1/jobs/{job_id}").json()["status"] == "blocked_configuration"
    r2 = client.post(f"/api/v1/jobs/{job_id}/cancel").json()
    assert r2["status"] == "cancelled"
    r3 = client.post(f"/api/v1/jobs/{job_id}/resume")
    assert r3.status_code == 409 and r3.json()["code"] == "job.invalid_transition"


def test_worker_capability_unverified_blocks(client):
    login(client)
    p = _profiles(client, usable=False)
    job_id = _create(client, _video(client), profiles=p).json()["job"]["id"]
    worker.process_one("w1")
    assert client.get(f"/api/v1/jobs/{job_id}").json()["error_code"] == "configuration.capability_unverified"


def test_worker_ready_waits_for_audio(client):
    login(client)
    p = _profiles(client)
    job_id = _create(client, _video(client), profiles=p).json()["job"]["id"]
    worker.process_one("w1")
    assert client.get(f"/api/v1/jobs/{job_id}").json()["status"] == "awaiting_capture"
    assert not worker.process_one("w1")  # 没有可领取的任务


def test_delete_key_blocks_active_job(client):
    login(client)
    p = _profiles(client)
    job_id = _create(client, _video(client), profiles=p).json()["job"]["id"]
    worker.process_one("w1")
    client.delete(f"/api/v1/model-profiles/{p['translation']}/key")
    j = client.get(f"/api/v1/jobs/{job_id}").json()
    assert j["status"] == "blocked_configuration" and j["error_code"] == "configuration.key_missing"


def test_fake_pipeline_and_snapshot(client):
    login(client)
    p = _profiles(client)
    vid = _video(client)
    job_id = _create(client, vid, profiles=p).json()["job"]["id"]
    worker.process_one("w1", run_fake_pipeline)
    snap = client.get(f"/api/v1/jobs/{job_id}/snapshot").json()
    assert snap["job"]["status"] == "completed"
    assert [c["cue_id"] for c in snap["cues"]] == ["cue_1", "cue_2", "cue_3"] and all(c["finalized"] and c["revision"] == 2 for c in snap["cues"])
    seqs = [s for s, _, _ in _events(job_id)]
    assert seqs == list(range(1, len(seqs) + 1)) and snap["last_event_seq"] == seqs[-1]
    with session_scope() as db:
        assert db.scalars(select(SubtitleVersion.status)).one() == "complete"
    # 已完成的同条件版本：再次请求命中缓存，不创建任务
    r = _create(client, vid, key="key-00000009", profiles=p)
    assert r.status_code == 200 and r.json()["cache_hit"] and r.json()["job"] is None
    # 强制重新生成：新版本
    r = _create(client, vid, key="key-00000010", profiles=p, force_regenerate=True)
    assert r.status_code == 201


def test_cue_idempotent_merge(client):
    from vco.app.jobs import upsert_cue

    login(client)
    job_id = _create(client, _video(client)).json()["job"]["id"]
    with session_scope() as db:
        job = db.get(Job, job_id, with_for_update=True)
        # 库里已有的未定稿行（ISS-164 起 upsert_cue 不再写未定稿；旧数据或直接写库的才有），用来测版本号规则
        db.add(TranslatedCue(version_id=job.version_id, cue_id="c1", revision=2, start_ms=0, end_ms=1000, source_text="a", target_text="草稿", finalized=False))
        db.flush()
        base = {"cue_id": "c1", "start_ms": 0, "end_ms": 1000, "source_text": "a", "target_text": "甲", "finalized": True}
        assert not upsert_cue(db, job, {**base, "revision": 1, "target_text": "旧"})  # 旧 revision 不倒退
        assert not upsert_cue(db, job, {**base, "revision": 2})  # 同一版本不重写
        assert upsert_cue(db, job, {**base, "revision": 3})  # 更新的版本写成定稿
        assert not upsert_cue(db, job, {**base, "revision": 3})  # 重复
        assert not upsert_cue(db, job, {**base, "revision": 4, "target_text": "改"})  # 定稿后不改写
    with session_scope() as db:
        c = db.scalars(select(TranslatedCue)).one()
        assert (c.revision, c.target_text, c.finalized) == (3, "甲", True)


def test_non_final_cue_rejected(client):
    """ISS-164：只保存定稿的字幕行；未定稿的当作程序错误拒绝，不保存、不发消息（真实路径都直接写定稿）。"""
    from vco.app.jobs import upsert_cue
    from vco.errors import AppError

    login(client)
    job_id = _create(client, _video(client)).json()["job"]["id"]
    with session_scope() as db:
        job = db.get(Job, job_id, with_for_update=True)
        before = job.last_event_seq
        with pytest.raises(AppError) as e:
            upsert_cue(db, job, {"cue_id": "c1", "revision": 1, "start_ms": 0, "end_ms": 1000, "source_text": "a", "target_text": "甲", "finalized": False})
        assert e.value.code == "request.invalid" and job.last_event_seq == before
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(TranslatedCue)) == 0
        assert db.scalar(select(func.count()).select_from(JobEvent).where(JobEvent.job_id == job_id, JobEvent.type == "cue.upsert")) == 0


def test_cancel_idempotent_and_terminal(client):
    login(client)
    job_id = _create(client, _video(client)).json()["job"]["id"]
    assert client.post(f"/api/v1/jobs/{job_id}/cancel").json()["status"] == "cancelled"
    n = len(_events(job_id))
    assert client.post(f"/api/v1/jobs/{job_id}/cancel").json()["status"] == "cancelled"
    assert len(_events(job_id)) == n  # 重复停止不产生新事件


def test_cancel_vs_worker_race(client):
    """停止与处理程序同时操作同一任务：终态只有一个，事件序号不重复。
    处理程序拿着任务锁处理时，确认停止请求真的在等这个锁再继续：两边真的同时（B3，R-P2-29；原来只在开头一起出发）。"""
    login(client)
    p = _profiles(client)
    job_id = _create(client, _video(client), profiles=p).json()["job"]["id"]
    entered = threading.Event()
    waited: list = []

    def pipeline(db, job):
        entered.set()
        try:
            wait_waiters(1, "jobs")
            waited.append(True)
        except AssertionError as e:  # 在处理程序线程里报错不会让测试失败：记下来，回到测试里再判断（审查低 1）
            waited.append(e)
        run_fake_pipeline(db, job)

    wt = threading.Thread(target=worker.process_one, args=("w1", pipeline))
    wt.start()
    assert entered.wait(10)
    with ThreadPoolExecutor(1) as ex:
        cancel = ex.submit(client.post, f"/api/v1/jobs/{job_id}/cancel")
        wt.join(15)
        assert cancel.result(15).status_code == 200
    assert waited == [True], waited
    final = client.get(f"/api/v1/jobs/{job_id}").json()["status"]
    assert final in ("completed", "cancelled")
    ev = _events(job_id)
    assert [s for s, _, _ in ev] == list(range(1, len(ev) + 1))
    terminal = [t for _, t, _ in ev if t in ("job.completed", "job.cancelled")]
    assert len(terminal) == 1


def test_job_list_pagination(client):
    login(client)
    vid = _video(client)
    ids = []
    for i in range(5):
        j = _create(client, vid, key=f"key-list-{i:04d}", target_language=["ja", "ko", "fr", "de", "es"][i]).json()["job"]["id"]
        client.post(f"/api/v1/jobs/{j}/cancel")
        ids.append(j)
    page1 = client.get("/api/v1/jobs", params={"limit": 2}).json()
    page2 = client.get("/api/v1/jobs", params={"limit": 2, "cursor": page1["next_cursor"]}).json()
    page3 = client.get("/api/v1/jobs", params={"limit": 2, "cursor": page2["next_cursor"]}).json()
    got = [j["id"] for p in (page1, page2, page3) for j in p["items"]]
    assert got == list(reversed(ids)) and page3["next_cursor"] is None


def test_playback_old_epoch_ignored(client):
    login(client)
    job_id = _create(client, _video(client)).json()["job"]["id"]
    assert client.post(f"/api/v1/jobs/{job_id}/playback", json={"position_ms": 50000, "rate": 1.5, "epoch": 3}).json()["accepted"]
    r = client.post(f"/api/v1/jobs/{job_id}/playback", json={"position_ms": 1000, "rate": 1.0, "epoch": 2}).json()
    assert not r["accepted"] and r["playback"]["position_ms"] == 50000
    assert client.post(f"/api/v1/jobs/{job_id}/playback", json={"position_ms": 1, "rate": 9, "epoch": 4}).status_code == 422


def test_cross_user_job_access(client, app):
    login(client, "a@example.com")
    job_id = _create(client, _video(client)).json()["job"]["id"]
    c2 = new_client(app)
    login(c2, "b@example.com")
    for method, path in [
        ("get", f"/api/v1/jobs/{job_id}"),
        ("get", f"/api/v1/jobs/{job_id}/snapshot"),
        ("get", f"/api/v1/jobs/{job_id}/events"),
        ("post", f"/api/v1/jobs/{job_id}/cancel"),
        ("post", f"/api/v1/jobs/{job_id}/resume"),
    ]:
        r = getattr(c2, method)(path)
        assert r.status_code == 404 and r.json()["code"] == "not_found", path
    assert c2.get("/api/v1/jobs").json()["items"] == []


def test_worker_crash_lease_takeover(client):
    """处理程序领取后崩溃（未释放租约）：租约过期前他人不能领，过期后可以接手完成。"""
    login(client)
    p = _profiles(client)
    job_id = _create(client, _video(client), profiles=p).json()["job"]["id"]
    with session_scope() as db:
        assert worker.claim(db, "crashed") == job_id
    with session_scope() as db:
        assert worker.claim(db, "w2") is None
    with session_scope() as db:
        db.execute(update(Job).values(lease_expires_at=Job.lease_expires_at - timedelta(minutes=5)))
    assert worker.process_one("w2", run_fake_pipeline)
    assert client.get(f"/api/v1/jobs/{job_id}").json()["status"] == "completed"
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(TranslatedCue)) == 3  # 无重复落库


def test_stale_worker_cannot_write_after_takeover(client):
    login(client)
    p = _profiles(client)
    job_id = _create(client, _video(client), profiles=p).json()["job"]["id"]
    with session_scope() as db:
        worker.claim(db, "old")
        db.execute(update(Job).values(lease_owner="new"))
    with session_scope() as db:
        assert worker._locked_job(db, job_id, "old") is None


def test_maintenance_purges_old_events(client):
    login(client)
    job_id = _create(client, _video(client)).json()["job"]["id"]
    with session_scope() as db:
        db.execute(update(JobEvent).values(created_at=JobEvent.created_at - timedelta(hours=25)))
    worker.maintenance()
    assert _events(job_id) == []


# ---------------- SSE ----------------


def _parse(raw: str) -> list[dict]:
    out = []
    for block in raw.split("\n\n"):
        ev = {}
        for line in block.splitlines():
            if line.startswith(":") or not line:
                continue
            k, _, v = line.partition(": ")
            ev[k] = v
        if "event" in ev:
            out.append(ev)
    return out


def test_sse_replay_and_closes_on_terminal(client):
    login(client)
    p = _profiles(client)
    job_id = _create(client, _video(client), profiles=p).json()["job"]["id"]
    worker.process_one("w1", run_fake_pipeline)
    r = client.get(f"/api/v1/jobs/{job_id}/events")
    assert r.headers["content-type"].startswith("text/event-stream")
    evs = _parse(r.text)
    assert [int(e["id"]) for e in evs] == list(range(1, len(evs) + 1))
    assert evs[-1]["event"] == "job.completed"
    assert sum(1 for e in evs if e["event"] == "cue.finalized") == 3


def test_sse_resume_from_last_event_id(client):
    login(client)
    p = _profiles(client)
    job_id = _create(client, _video(client), profiles=p).json()["job"]["id"]
    worker.process_one("w1", run_fake_pipeline)
    all_ev = _parse(client.get(f"/api/v1/jobs/{job_id}/events").text)
    r = client.get(f"/api/v1/jobs/{job_id}/events", headers={"Last-Event-ID": "5"})
    resumed = _parse(r.text)
    assert [e["id"] for e in resumed] == [e["id"] for e in all_ev if int(e["id"]) > 5]


def test_sse_cursor_expired(client):
    login(client)
    p = _profiles(client)
    job_id = _create(client, _video(client), profiles=p).json()["job"]["id"]
    worker.process_one("w1", run_fake_pipeline)
    with session_scope() as db:
        db.execute(delete(JobEvent).where(JobEvent.event_seq <= 5))
    r = client.get(f"/api/v1/jobs/{job_id}/events", params={"after": 2})
    assert r.status_code == 410 and r.json()["code"] == "events.cursor_expired" and r.json()["details"]["last_event_seq"] > 5
    # 快照 + 订阅更大序号：不丢事件
    snap = client.get(f"/api/v1/jobs/{job_id}/snapshot").json()
    assert len(snap["cues"]) == 3
    tail = client.get(f"/api/v1/jobs/{job_id}/events", params={"after": snap["last_event_seq"]})
    assert tail.status_code == 200


def _live_job(app):
    """真实服务器旁的测试客户端：登录、建一个可处理的任务，返回 (客户端, 任务, 登录 cookie)。"""
    from fastapi.testclient import TestClient

    tc = TestClient(app, base_url="http://127.0.0.1:8710")
    login(tc)
    job_id = _create(tc, _video(tc), profiles=_profiles(tc)).json()["job"]["id"]
    return tc, job_id, {"vco_session": tc.cookies.get("vco_session")}


def _listen(base, cookies, job_id, out: list[str]) -> threading.Thread:
    def run():
        with httpx.Client(base_url=base, cookies=cookies, timeout=30) as h, h.stream("GET", f"/api/v1/jobs/{job_id}/events") as r:
            for line in r.iter_lines():
                if line.startswith("event: "):
                    out.append(line[7:])

    t = threading.Thread(target=run, daemon=True)
    t.start()
    return t


def _push_all_arrives(app, base, job_id, cookies, limit_s):
    received: list[str] = []
    lt = _listen(base, cookies, job_id, received)
    wait_subscribed(app, job_id)
    worker.process_one("w1", run_fake_pipeline)
    lt.join(timeout=limit_s)
    assert not lt.is_alive(), f"{limit_s} 秒内没有收齐：{received}"
    assert received[0] == "job.state" and received[-1] == "job.completed"
    assert received.count("cue.finalized") == 3


def test_sse_live_push_with_real_server():
    """真实 HTTP 服务器上订阅：处理程序在另一线程写入，推送靠数据库通知实时到达（正式心跳 15 秒，3 秒内收齐；R-P2-28）。"""
    from vco.api.main import create_app

    assert_real_heartbeat()
    app = create_app()
    with live_server(app) as base:
        _, job_id, cookies = _live_job(app)
        _push_all_arrives(app, base, job_id, cookies, LIVE_LIMIT_S)


def test_sse_heartbeat_catches_up_when_notifications_lost(monkeypatch):
    """通知监听没有运行（通知丢了）：每次心跳补读，事件仍然收齐（sse.py 的兜底）。"""
    from vco.api import sse
    from vco.api.main import create_app
    from vco.config import get_settings

    monkeypatch.setattr(get_settings(), "sse_heartbeat_s", SHORT_HEARTBEAT_S)
    monkeypatch.setattr(sse.Notifier, "start", lambda self: None)
    app = create_app()
    with live_server(app, needs_notifier=False) as base:
        assert not app.state.notifier.connected
        _, job_id, cookies = _live_job(app)
        _push_all_arrives(app, base, job_id, cookies, LIVE_LIMIT_S + SHORT_HEARTBEAT_S)


def test_sse_closes_after_logout_on_next_heartbeat(monkeypatch):
    """撤销会话不发通知：进行中的连接在下一次心跳时发现登录失效，发 stream.closed 后关闭。"""
    from vco.api.main import create_app
    from vco.config import get_settings

    monkeypatch.setattr(get_settings(), "sse_heartbeat_s", SHORT_HEARTBEAT_S)
    app = create_app()
    with live_server(app) as base:
        tc, job_id, cookies = _live_job(app)
        closed: list[str] = []
        lt = _listen(base, cookies, job_id, closed)
        wait_subscribed(app, job_id)
        tc.post("/api/v1/auth/logout")
        lt.join(timeout=LIVE_LIMIT_S)
        assert not lt.is_alive() and closed[-1] == "stream.closed", closed
