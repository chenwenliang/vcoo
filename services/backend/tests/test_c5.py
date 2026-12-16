"""C5（PLAN-015-v1-C5 T6）：插件“同一次开始用同一个防重复编号”所依据的服务器规则（只确认现有规则，C5 不改后端）。

- 同一编号、同样内容：返回原来那个任务（插件没拿到回答再点开始时据此拿回刚才建好的任务）；
- 同一编号、内容不同（哪怕只是播放位置变了）：拒绝——所以插件重发时原样发第一次的请求；
- 同一编号、原来那个任务已经结束：仍返回那个已结束的任务——所以插件这时换新编号再建一次。
"""

from __future__ import annotations

from tests.conftest import login
from tests.test_jobs import _create, _video


def test_same_key_same_body_returns_original_job(client):
    login(client)
    vid = _video(client)
    first = _create(client, vid, key="c5-key-0001", initial_position_ms=1000)
    again = _create(client, vid, key="c5-key-0001", initial_position_ms=1000)
    assert first.status_code == 201 and again.status_code == 200
    assert again.json()["job"]["id"] == first.json()["job"]["id"]


def test_same_key_changed_position_is_conflict(client):
    login(client)
    vid = _video(client)
    assert _create(client, vid, key="c5-key-0002", initial_position_ms=1000).status_code == 201
    r = _create(client, vid, key="c5-key-0002", initial_position_ms=7000)
    assert r.status_code == 409 and r.json()["code"] == "job.idempotency_conflict"


def test_same_key_after_job_ended_returns_ended_job(client):
    login(client)
    vid = _video(client)
    job = _create(client, vid, key="c5-key-0003").json()["job"]
    assert client.post(f"/api/v1/jobs/{job['id']}/cancel").status_code == 200
    r = _create(client, vid, key="c5-key-0003")
    assert r.status_code == 200
    assert r.json()["job"]["id"] == job["id"] and r.json()["job"]["status"] == "cancelled"
