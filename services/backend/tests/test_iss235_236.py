"""ISS-235：退出登录的安全记录（说明书 api.md 2.7 `POST /auth/logout`）。
ISS-236：目标语言、默认语言、上传字幕的语言不能是任何大小写的 und / mul；原文语言写成任何大小写的 und / mul 不分大小写（PLAN-036-v1，Q1 = A），
ISS-238 起这一系按自动识别处理（PLAN-038-v1，Q1 = A）。
本机后端测试库，模拟环境。"""

from __future__ import annotations

import pytest
from sqlalchemy import select

from tests.conftest import login, new_client
from tests.test_auth_google_extension import ext_login
from tests.test_human_path import _job, _upload
from tests.test_human_path import _video as _human_video
from tests.test_jobs import _create, _video
from vco.db import session_scope
from vco.models import AuditLog, AuthSession, Job, SubtitleVersion

UPPER = ["UND", "Und", "MUL", "mUl"]


def _logouts(user_id: str) -> list[str | None]:
    with session_scope() as db:
        return list(db.scalars(select(AuditLog.object_id).where(AuditLog.user_id == user_id, AuditLog.action == "auth.logout").order_by(AuditLog.id)))


def _sessions(user_id: str, kind: str) -> list[str]:
    with session_scope() as db:
        return list(db.scalars(select(AuthSession.id).where(AuthSession.user_id == user_id, AuthSession.kind == kind)))


def _invalid(r, field: str) -> None:
    assert r.status_code == 422 and r.json()["code"] == "request.invalid", r.text
    assert field in r.json()["details"]["fields"], r.text


def _version_source(job_id: str) -> str:
    with session_scope() as db:
        return db.get(SubtitleVersion, db.get(Job, job_id).version_id).source_language


# ---------------- ISS-235 ----------------


def test_web_logout_records_web_session(client):
    me = login(client, "iss235-web@example.com")
    [web] = _sessions(me["id"], "web")
    assert client.post("/api/v1/auth/logout").status_code == 200
    assert _logouts(me["id"]) == [web]


def test_extension_logout_records_extension_session_once(client):
    me = login(client, "iss235-ext@example.com")
    t = ext_login(client)
    [ext_sid] = _sessions(me["id"], "extension")
    ext = new_client(client.app)
    h = {"authorization": f"Bearer {t['access_token']}"}
    assert ext.post("/api/v1/auth/logout", headers=h).status_code == 200
    # 只记一条，对象是这份插件会话；连带作废的网站登录不另记
    assert _logouts(me["id"]) == [ext_sid]
    # 同一个令牌再调一次：登录已失效，照样回答成功，不再记
    assert ext.post("/api/v1/auth/logout", headers=h).status_code == 200
    assert _logouts(me["id"]) == [ext_sid]


# ---------------- ISS-236：不能是 und / mul（任何大小写） ----------------


@pytest.mark.parametrize("bad", UPPER + ["und", "mul"])
def test_job_target_rejects_und_mul_any_case(client, bad):
    login(client, "iss236-job@example.com")
    vid = _video(client)
    _invalid(_create(client, vid, key=f"key-iss236-{bad}", target_language=bad), "target_language")


@pytest.mark.parametrize("bad", UPPER + ["und", "mul"])
def test_match_target_rejects_und_mul_any_case(client, bad):
    login(client, "iss236-match@example.com")
    vid = _video(client)
    r = client.post("/api/v1/subtitle-matches", json={"video_id": vid, "target_language": bad, "domain": {"id": "computing"}})
    _invalid(r, "target_language")


@pytest.mark.parametrize("bad", UPPER + ["und", "mul"])
def test_preferences_reject_und_mul_any_case(client, bad):
    login(client, "iss236-prefs@example.com")
    _invalid(client.patch("/api/v1/me/preferences", json={"default_target_language": bad}), "default_target_language")
    assert "default_target_language" not in client.get("/api/v1/me/preferences").json()


@pytest.mark.parametrize("bad", UPPER + ["und", "mul"])
def test_source_track_rejects_und_mul_any_case(client, bad):
    # 要用真实任务：没有任务时改前也是 404，测不出“被收下”（设计预审低-10）
    login(client, "iss236-track@example.com")
    job_id = _job(client, _human_video(client), key=f"key-iss236-trk-{bad}")
    _invalid(_upload(client, job_id, language=bad), "language")
    assert _upload(client, job_id).json()["accepted"]  # 正常的照样收下


def test_normal_tags_still_accepted(client):
    login(client, "iss236-ok@example.com")
    vid = _video(client)
    for tag, stored in (("en", "en"), ("pt-BR", "pt-BR"), ("EN", "en"), ("zh-hans", "zh-Hans")):
        r = client.post("/api/v1/subtitle-matches", json={"video_id": vid, "target_language": tag, "domain": {"id": "computing"}})
        assert r.status_code == 200, (tag, r.text)
        r = client.patch("/api/v1/me/preferences", json={"default_target_language": tag})
        assert r.status_code == 200 and r.json()["default_target_language"] == stored, (tag, r.text)  # 合法的都收下，存统一写法（PLAN-037-v1，ISS-237）
    r = _create(client, vid, key="key-iss236-ok", target_language="pt-BR")
    assert r.status_code == 201, r.text
    assert client.get("/api/v1/me").status_code == 200


def test_not_signed_in_unchanged(client):
    login(client, "iss236-anon@example.com")
    vid = _video(client)
    anon = new_client(client.app)
    body = {"video_id": vid, "target_language": "en", "domain": {"id": "computing"}}
    assert anon.post("/api/v1/subtitle-matches", json=body).json()["code"] == "auth.required"
    assert anon.post("/api/v1/jobs", json={**body, "source_path": "human_caption"}, headers={"Idempotency-Key": "key-iss236-anon"}).json()["code"] == "auth.required"
    assert anon.patch("/api/v1/me/preferences", json={"default_target_language": "en"}).json()["code"] == "auth.required"
    job_id = _job(client, _human_video(client), key="key-iss236-anon-trk")
    assert _upload(anon, job_id).json()["code"] == "auth.required"  # 独立审查低-1：source-track 也测


# ---------------- ISS-236 Q1 = A：原文语言 und / mul 不分大小写（ISS-238 起按自动识别：字幕原文记 und，同 auto） ----------------


@pytest.mark.parametrize(("given", "stored"), [("UND", "und"), ("Und", "und"), ("MUL", "und"), ("und", "und"), ("en", "en")])
def test_job_source_und_mul_stored_lowercase(client, given, stored):
    login(client, "iss236-src@example.com")
    vid = _video(client)
    r = _create(client, vid, key=f"key-iss236-src-{given}", source_language=given)
    assert r.status_code == 201, r.text
    assert _version_source(r.json()["job"]["id"]) == stored


def test_same_key_upper_then_lower_source_is_same_request(client):
    # 防重复提交按检查后的值比：同一个请求编号先 UND 后 und，算同一个请求（ISS-236 改前是 job.idempotency_conflict；ISS-238 起两者都按 auto 算）
    login(client, "iss236-idem@example.com")
    vid = _video(client)
    r1 = _create(client, vid, key="key-iss236-idem", source_language="UND")
    assert r1.status_code == 201, r1.text
    r2 = _create(client, vid, key="key-iss236-idem", source_language="und")
    assert r2.status_code == 200 and r2.json()["job"]["id"] == r1.json()["job"]["id"], r2.text


def test_match_source_upper_same_as_lower(client):
    # ISS-238 起 und / UND 都按自动识别找（原来测“按 und 找”）；两种大小写结果仍一样
    login(client, "iss236-msrc@example.com")
    vid = _human_video(client)
    from tests.test_human_path import _translation_profile
    from tests.test_saved import _done

    pid = _translation_profile(client)
    version = _done(client, vid, pid, "key-iss236-msrc")
    with session_scope() as db:
        db.get(SubtitleVersion, version).source_language = "und"

    def found(source):
        r = client.post("/api/v1/subtitle-matches", json={"video_id": vid, "source_language": source, "target_language": "zh-Hans", "domain": {"id": "computing"}})
        assert r.status_code == 200, r.text
        return (r.json()["match"] or {}).get("id")

    assert found("und") == version
    assert found("UND") == found("und")


def test_job_source_upper_hits_existing_complete_version(client):
    # 独立审查低-1：原文语言 UND 开始任务时，找已有的完整字幕不因大小写找不到（ISS-236 改前按 UND 找不到，会新建任务）。
    # ISS-238 起 UND 和自动识别一样不限原文语言，所以已有字幕原文用 ja（PLAN-038-v1 第七节）
    login(client, "iss236-cache@example.com")
    vid = _human_video(client)
    from tests.test_human_path import _translation_profile
    from tests.test_saved import _done

    pid = _translation_profile(client)
    version = _done(client, vid, pid, "key-iss236-cache")
    with session_scope() as db:
        db.get(SubtitleVersion, version).source_language = "ja"
    r = client.post("/api/v1/jobs", json={"video_id": vid, "source_language": "UND", "target_language": "zh-Hans", "domain": {"id": "computing"}, "source_path": "human_caption"}, headers={"Idempotency-Key": "key-iss236-cache-2"})
    assert r.status_code == 200 and r.json()["cache_hit"] is True and r.json()["version_id"] == version, r.text
