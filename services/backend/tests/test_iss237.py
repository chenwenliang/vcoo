"""ISS-237：语言代码收下时统一大小写（语言小写、文字首字母大写、地区大写），`EN` 和 `en` 算一种；
`und` / `mul` 带后缀的写法（`und-Latn`、`mul-001`）目标语言等一律不收，原文语言按 `und` / `mul` 记（PLAN-037-v1，Q1 = A），
ISS-238 起原文语言的 und / mul 系按自动识别处理（PLAN-038-v1，Q1 = A）；
末尾带换行的代码不算合法（用户 2026-12-12 选“一起修”）。
规则在后端 vco/domain/catalog.py 与插件 apps/extension/src/detect/types.ts 各有一份，两边都按共用用例表
packages/contracts/src/language-tags.json 核对（插件那一半在 apps/extension/src/detect/lang-tags.test.ts）。
本机后端测试库，模拟环境。"""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from sqlalchemy import select

from tests.conftest import login, new_client
from tests.test_human_path import _job, _translation_profile, _upload
from tests.test_human_path import _video as _human_video
from tests.test_jobs import _create, _video
from tests.test_library import _lib, _seed, _uid
from tests.test_saved import _done
from vco.db import session_scope
from vco.domain import catalog
from vco.models import Job, SourceTrack, SubtitleVersion, User

TABLE = json.loads((Path(__file__).resolve().parents[3] / "packages" / "contracts" / "src" / "language-tags.json").read_text())["cases"]
UND_LIKE = ["und-Latn", "UND-latn", "Mul-001", "und-US"]


def _invalid(r, field: str) -> None:
    assert r.status_code == 422 and r.json()["code"] == "request.invalid", r.text
    assert field in r.json()["details"]["fields"], r.text


def _match(client, vid, target, source="auto"):
    r = client.post("/api/v1/subtitle-matches", json={"video_id": vid, "source_language": source, "target_language": target, "domain": {"id": "computing"}})
    assert r.status_code == 200, r.text
    return r.json()


def _version(job_id: str) -> SubtitleVersion:
    with session_scope() as db:
        v = db.get(SubtitleVersion, db.get(Job, job_id).version_id)
        db.expunge(v)
        return v


def _snap(job_id: str) -> dict:
    with session_scope() as db:
        return dict(db.get(Job, job_id).config_snapshot or {})


# ---------------- 共用用例表：后端这一份 ----------------


def test_shared_table_has_both_kinds():
    assert sum(c["valid"] for c in TABLE) > 5 and sum(not c["valid"] for c in TABLE) > 5


@pytest.mark.parametrize("case", TABLE, ids=[repr(c["input"]) for c in TABLE])
def test_backend_rules_match_shared_table(case):
    assert catalog.is_language_tag(case["input"]) is case["valid"]
    if case["valid"]:
        assert catalog.canonical_language_tag(case["input"]) == case["canonical"]
        assert catalog.is_undetermined(case["input"]) is case["undetermined"]


# ---------------- 收下时统一写法 ----------------


@pytest.mark.parametrize(("given", "stored"), [("EN", "en"), ("zh-hans", "zh-Hans"), ("PT-br", "pt-BR"), ("es-419", "es-419")])
def test_job_target_stored_canonical(client, given, stored):
    login(client, "iss237-tgt@example.com")
    r = _create(client, _video(client), key=f"key-iss237-tgt-{given}", target_language=given)
    assert r.status_code == 201, r.text
    job = r.json()["job"]
    assert job["target_language"] == stored  # 回答也是统一写法
    assert _version(job["id"]).target_language == stored
    assert _snap(job["id"])["target_language"] == stored  # 翻译要求里写的目标语言


@pytest.mark.parametrize(("given", "stored"), [("EN", "en"), ("zh-HANT-tw", "zh-Hant-TW"), ("und-Latn", "und"), ("MUL-001", "und"), ("auto", "und")])
def test_job_source_stored_canonical(client, given, stored):
    login(client, "iss237-src@example.com")
    r = _create(client, _video(client), key=f"key-iss237-src-{given}", source_language=given)
    assert r.status_code == 201, r.text
    job_id = r.json()["job"]["id"]
    assert _version(job_id).source_language == stored
    # 任务设置里的原文语言（录音时发给识别服务的就是它的第一段）：auto 照旧记 auto；und / mul 系同 auto（ISS-238）
    assert _snap(job_id)["source_language"] == ("auto" if given in ("auto", "und-Latn", "MUL-001") else stored)


def test_preferences_stored_canonical(client):
    login(client, "iss237-prefs@example.com")
    for given, stored in (("EN", "en"), ("zh-hans", "zh-Hans"), ("PT-br", "pt-BR")):
        r = client.patch("/api/v1/me/preferences", json={"default_target_language": given})
        assert r.status_code == 200 and r.json()["default_target_language"] == stored, r.text
        assert client.get("/api/v1/me").json()["preferences"]["default_target_language"] == stored
    with session_scope() as db:
        assert db.get(User, _uid(client)).preferences["default_target_language"] == "pt-BR"


def test_old_noncanonical_preference_reads_canonical(client):
    # 改前存下的非统一写法：读取时回答统一写法、不报错；库里的值下次保存偏好时才统一（风险 2）
    login(client, "iss237-oldpref@example.com")
    uid = _uid(client)
    with session_scope() as db:
        db.get(User, uid).preferences = {"default_target_language": "EN"}
    r = client.get("/api/v1/me")
    assert r.status_code == 200 and r.json()["preferences"]["default_target_language"] == "en", r.text
    with session_scope() as db:
        assert db.get(User, uid).preferences["default_target_language"] == "EN"
    assert client.patch("/api/v1/me/preferences", json={"default_domain": "computing"}).status_code == 200
    with session_scope() as db:
        assert db.get(User, uid).preferences["default_target_language"] == "en"


def test_source_track_language_stored_canonical(client):
    login(client, "iss237-track@example.com")
    job_id = _job(client, _human_video(client), key="key-iss237-track")
    r = _upload(client, job_id, language="EN-gb")
    assert r.status_code == 200 and r.json()["accepted"], r.text
    v = _version(job_id)
    assert v.source_language == "en-GB"  # 开始时选 auto：字幕的原文语言改为上传的语言
    with session_scope() as db:
        assert db.get(SourceTrack, v.source_track_id).language == "en-GB"
    # 同一份字幕换个大小写再传：指纹按统一写法算，算同一份
    again = _upload(client, job_id, language="en-gb")
    assert again.status_code == 200, again.text
    assert _version(job_id).source_track_id == v.source_track_id


# ---------------- EN 和 en 算一种 ----------------


def test_upper_target_hits_existing_complete_version(client):
    login(client, "iss237-cache@example.com")
    vid = _human_video(client)
    version = _done(client, vid, _translation_profile(client), "key-iss237-cache")
    r = client.post("/api/v1/jobs", json={"video_id": vid, "target_language": "ZH-hans", "domain": {"id": "computing"}, "source_path": "human_caption"}, headers={"Idempotency-Key": "key-iss237-cache-2"})
    assert r.status_code == 200 and r.json()["cache_hit"] is True and r.json()["version_id"] == version, r.text


def test_upper_target_reuses_empty_version(client):
    login(client, "iss237-empty@example.com")
    pid = _translation_profile(client)
    vid = _human_video(client)
    body = {"video_id": vid, "domain": {"id": "computing"}, "source_path": "human_caption", "video_meta": {"title": "Demo"}, "translation_profile_id": pid}
    first = client.post("/api/v1/jobs", json={**body, "target_language": "zh-Hans"}, headers={"Idempotency-Key": "key-iss237-empty-1"}).json()["job"]
    assert client.post(f"/api/v1/jobs/{first['id']}/cancel").status_code == 200  # 还没收到原文就停了：一句都没有
    r = client.post("/api/v1/jobs", json={**body, "target_language": "ZH-HANS"}, headers={"Idempotency-Key": "key-iss237-empty-2"})
    assert r.status_code == 201, r.text
    assert r.json()["job"]["version_id"] == first["version_id"] and r.json()["job"]["mode"] == "fill_gaps"


def test_match_upper_finds_saved_version_and_active_job(client):
    login(client, "iss237-match@example.com")
    vid = _human_video(client)
    version = _done(client, vid, _translation_profile(client), "key-iss237-match")
    assert _match(client, vid, "zh-hans")["match"]["id"] == version
    assert _match(client, vid, "ZH-HANS")["match"]["id"] == version
    # 进行中的同条件任务（另一个视频，目标 zh-Hans）：用 ZH-hans 找也能找到
    vid2 = _human_video(client, "aaaaaaaaaaa")
    job_id = _job(client, vid2, key="key-iss237-active")
    assert _snap(job_id)["target_language"] == "zh-Hans"
    m = _match(client, vid2, "ZH-hans")
    assert m["match"] is None and m["active_job"]["id"] == job_id


def test_same_key_upper_then_lower_target_is_same_request(client):
    login(client, "iss237-idem@example.com")
    vid = _video(client)
    r1 = _create(client, vid, key="key-iss237-idem", target_language="ZH-HANS")
    assert r1.status_code == 201, r1.text
    r2 = _create(client, vid, key="key-iss237-idem", target_language="zh-Hans")
    assert r2.status_code == 200 and r2.json()["job"]["id"] == r1.json()["job"]["id"], r2.text


def test_library_filter_case_insensitive(client):
    login(client, "iss237-lib@example.com")
    me = _uid(client)
    _seed(me, target="zh-Hans", age=1)
    _seed(me, target="ja", age=2)
    for given in ("zh-Hans", "ZH-hans", "zh-hans"):
        assert [i["target_language"] for i in _lib(client, target_language=given)["items"]] == ["zh-Hans"], given
    assert [i["target_language"] for i in _lib(client, target_language="JA")["items"]] == ["ja"]
    # 不合法的筛选值：照旧查不到、回答空列表，不报错
    for bad in ("xx_YY", "english", "en\n"):
        assert _lib(client, target_language=bad)["items"] == [], bad


# ---------------- und / mul 带后缀、末尾换行 ----------------


@pytest.mark.parametrize("bad", UND_LIKE)
def test_und_like_rejected_where_language_must_be_real(client, bad):
    login(client, "iss237-undlike@example.com")
    vid = _video(client)
    _invalid(_create(client, vid, key=f"key-iss237-und-{bad}", target_language=bad), "target_language")
    r = client.post("/api/v1/subtitle-matches", json={"video_id": vid, "target_language": bad, "domain": {"id": "computing"}})
    _invalid(r, "target_language")
    _invalid(client.patch("/api/v1/me/preferences", json={"default_target_language": bad}), "default_target_language")
    job_id = _job(client, _human_video(client), key=f"key-iss237-und-trk-{bad}")
    _invalid(_upload(client, job_id, language=bad), "language")
    item, _ = _seed(_uid(client), title=f"undlike {bad}")
    r = client.put(f"/api/v1/library/{item}/source-language", json={"language": bad})
    assert r.status_code == 422 and r.json()["code"] == "request.invalid", r.text


@pytest.mark.parametrize(("given", "stored"), [("und-Latn", "und"), ("UND-latn", "und"), ("Mul-001", "mul")])
def test_match_source_und_like_same_as_und(client, given, stored):
    # ISS-238 起 und / mul 系按自动识别找（原来测“按 und / mul 找”），仍能找到这份字幕
    login(client, "iss237-msrc@example.com")
    vid = _human_video(client)
    version = _done(client, vid, _translation_profile(client), "key-iss237-msrc")
    with session_scope() as db:
        db.get(SubtitleVersion, version).source_language = stored
    assert _match(client, vid, "zh-Hans", source=given)["match"]["id"] == version


@pytest.mark.parametrize("bad", ["en\n", "zh-Hans\n"])
def test_trailing_newline_rejected(client, bad):
    login(client, "iss237-nl@example.com")
    vid = _video(client)
    _invalid(_create(client, vid, key="key-iss237-nl-t", target_language=bad), "target_language")
    _invalid(_create(client, vid, key="key-iss237-nl-s", source_language=bad), "source_language")
    r = client.post("/api/v1/subtitle-matches", json={"video_id": vid, "source_language": bad, "target_language": "en", "domain": {"id": "computing"}})
    _invalid(r, "source_language")
    r = client.post("/api/v1/subtitle-matches", json={"video_id": vid, "target_language": bad, "domain": {"id": "computing"}})
    _invalid(r, "target_language")  # 独立审查低-2
    _invalid(client.patch("/api/v1/me/preferences", json={"default_target_language": bad}), "default_target_language")
    job_id = _job(client, _human_video(client), key="key-iss237-nl-trk")
    _invalid(_upload(client, job_id, language=bad), "language")
    item, _ = _seed(_uid(client), title="newline")
    r = client.put(f"/api/v1/library/{item}/source-language", json={"language": bad})
    assert r.status_code == 422 and r.json()["code"] == "request.invalid", r.text  # 独立审查低-2


def test_resolve_caption_language_newline_rejected_case_kept(client):
    # 独立审查低-2：/videos/resolve 的平台字幕语言也用同一条合法检查，末尾带换行改为 video.invalid（以前收下）；
    # 这里只检查、不统一写法，原样回答（说明书 3.6 的例外；插件发来前已统一）
    login(client, "iss237-resolve@example.com")

    def resolve(lang):
        probe = {"playable": "ok", "captions_known": True, "caption_tracks": [{"lang": lang, "kind": "manual"}]}
        return client.post("/api/v1/videos/resolve", json={"platform": "youtube", "platform_video_id": "dQw4w9WgXcQ", "duration_ms": 600_000, "probe": probe})

    r = resolve("en\n")
    assert r.status_code == 422 and r.json()["code"] == "video.invalid", r.text
    r = resolve("EN")
    assert r.status_code == 200 and r.json()["probe"]["human_caption_languages"] == ["EN"], r.text


# ---------------- 没登录：照旧 ----------------


def test_library_not_signed_in_unchanged(client):
    login(client, "iss237-anon@example.com")
    item, _ = _seed(_uid(client))
    anon = new_client(client.app)
    assert anon.get("/api/v1/library", params={"target_language": "EN"}).json()["code"] == "auth.required"
    assert anon.put(f"/api/v1/library/{item}/source-language", json={"language": "JA"}).json()["code"] == "auth.required"
