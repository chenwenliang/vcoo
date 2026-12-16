"""ISS-238：原文语言写成 und / mul 系（任何大小写、带后缀）时，后端收下后当作 auto（“自动识别”），
之后各处和选“自动识别”完全一样（PLAN-038-v1 Q1 = A）。插件面板那一半在 apps/extension/src/saved-text.test.ts。
本机后端测试库，模拟环境（假识别服务、假翻译服务）。"""

from __future__ import annotations

import json
import re

import httpx
import pytest
from sqlalchemy import select

from tests.conftest import login, new_client
from tests.test_audio_path import Capture, Fake, _profiles, _status, drive
from tests.test_audio_path import _video as _avideo
from tests.test_engine import talk
from tests.test_human_path import FakeModel, _job, _run, _translation_profile, _upload
from tests.test_human_path import _video as _hvideo
from tests.test_jobs import _create, _events, _video
from vco.db import session_scope
from vco.models import Job, SubtitleVersion
from vco.worker import main as worker

UND_LIKE = ["und", "UND", "mul", "und-Latn", "Mul-001"]


def _snap(job_id: str) -> dict:
    with session_scope() as db:
        return dict(db.get(Job, job_id).config_snapshot or {})


def _version_src(version_id: str) -> str:
    with session_scope() as db:
        return db.get(SubtitleVersion, version_id).source_language


def _done_ja(client, vid: str, key: str) -> str:
    """建任务（自动识别）→ 上传 5 行日语原文 → 翻译完成；字幕记下的原文语言是 ja。返回版本编号。"""
    job_id = _job(client, vid, _translation_profile(client), key=key)
    assert _upload(client, job_id, language="ja").json()["accepted"]
    _run(FakeModel())
    job = client.get(f"/api/v1/jobs/{job_id}").json()
    assert job["status"] == "completed", job
    assert _version_src(job["version_id"]) == "ja"
    return job["version_id"]


# ---------------- 1. 收下后当作 auto ----------------


@pytest.mark.parametrize("given", UND_LIKE)
def test_job_source_und_like_taken_as_auto(client, given):
    login(client, "iss238-job@example.com")
    r = _create(client, _video(client), key=f"key-iss238-job-{given}", source_language=given)
    assert r.status_code == 201, r.text
    job = r.json()["job"]
    assert job["source_language"] == "auto"  # 回答里的任务信息
    assert _snap(job["id"])["source_language"] == "auto"  # 任务设置（处理程序按它决定发给识别服务的语言）
    assert _version_src(job["version_id"]) == "und"  # 新字幕记下的原文语言：和自动识别一样记 und


# ---------------- 2. 录音：发给识别服务的语言和自动识别一样 ----------------


def _lang_sent(content: bytes) -> str | None:
    m = re.search(rb'name="language"\r\n\r\n([^\r]*)\r\n', content)
    return m.group(1).decode() if m else None


@pytest.mark.parametrize("given", ["und", "mul"])
def test_audio_job_und_like_lets_asr_detect_then_locks(client, given):
    login(client)
    t, a = _profiles(client)
    body = {"video_id": _avideo(client), "target_language": "zh-Hans", "source_language": given, "domain": {"id": "general"}, "source_path": "audio",
            "audio_upload": "segments", "translation_profile_id": t, "asr_profile_id": a, "video_meta": {"title": "Demo"}}
    r = client.post("/api/v1/jobs", json=body, headers={"Idempotency-Key": f"key-iss238-audio-{given}"})
    assert r.status_code == 201, r.text
    job_id = r.json()["job"]["id"]
    worker.process_one("w1")
    sent: list[str | None] = []

    class JaFake(Fake):
        def handler(self, req):
            if req.url.path.endswith("/audio/transcriptions"):
                sent.append(_lang_sent(req.content))
                res = super().handler(req)
                out = json.loads(res.content)
                out["language"] = "japanese"
                return httpx.Response(200, json=out)
            return super().handler(req)

    fake = JaFake(asr=lambda d: [{"start": 0.0, "end": min(d, 1.5), "text": "今日はいい天気ですね"}])
    cap = Capture(client, job_id)
    for _ in range(3):
        cap.send(talk(3))
        drive(fake)
    assert len(sent) >= 3, sent
    assert sent[:2] == [None, None] and sent[-1] == "ja", sent  # 先不指定，连续两段认出日语后按 ja 发
    assert "und" not in sent and "mul" not in sent, sent  # 识别服务不会收到 und / mul
    with session_scope() as db:
        assert db.scalars(select(SubtitleVersion)).one().generation_metadata.get("asr_language_locked") == "ja"
    assert _status(client, job_id)["status"] in ("running", "partial", "completed")


# ---------------- 3. 上传原文字幕：原文语言改成字幕的语言 ----------------


@pytest.mark.parametrize("given", ["und", "Mul-001"])
def test_source_track_sets_language_like_auto(client, given):
    login(client, "iss238-track@example.com")
    job_id = _job(client, _hvideo(client), key=f"key-iss238-track-{given}", source_language=given)
    r = _upload(client, job_id, language="ja")
    assert r.status_code == 200 and r.json()["accepted"], r.text
    version_id = client.get(f"/api/v1/jobs/{job_id}").json()["version_id"]
    assert _version_src(version_id) == "ja"
    kinds = [t for _seq, t, _st in _events(job_id)]
    assert "language.detected" in kinds, kinds


# ---------------- 4. 开始任务时找已有字幕 ----------------


@pytest.mark.parametrize("given", ["und", "MUL"])
def test_existing_complete_version_found_like_auto(client, given):
    login(client, "iss238-cache@example.com")
    vid = _hvideo(client)
    version = _done_ja(client, vid, f"key-iss238-cache-{given}")
    r = _create(client, vid, key=f"key-iss238-cache2-{given}", source_language=given)
    assert r.status_code == 200 and r.json()["cache_hit"] is True and r.json()["version_id"] == version, r.text


def test_mul_reuses_empty_version_like_auto(client):
    """一句都没有的空字幕（自动识别建的，原文语言 und）：手输 mul 开始也接着用（改前只找 mul 的）"""
    login(client, "iss238-empty@example.com")
    pid = _translation_profile(client)
    vid = _hvideo(client)
    body = {"video_id": vid, "target_language": "zh-Hans", "domain": {"id": "computing"}, "source_path": "human_caption", "video_meta": {"title": "Demo"}, "translation_profile_id": pid}
    first = client.post("/api/v1/jobs", json=body, headers={"Idempotency-Key": "key-iss238-empty-1"}).json()["job"]
    assert client.post(f"/api/v1/jobs/{first['id']}/cancel").status_code == 200  # 还没收到原文就停了：一句都没有
    r = client.post("/api/v1/jobs", json={**body, "source_language": "mul"}, headers={"Idempotency-Key": "key-iss238-empty-2"})
    assert r.status_code == 201, r.text
    assert r.json()["job"]["version_id"] == first["version_id"] and r.json()["job"]["mode"] == "fill_gaps"


# ---------------- 5. 面板查找已保存字幕、进行中的任务 ----------------


def test_match_und_finds_saved_version_and_active_job(client):
    login(client, "iss238-match@example.com")
    vid = _hvideo(client)
    version = _done_ja(client, vid, "key-iss238-match")

    def match(v, source):
        r = client.post("/api/v1/subtitle-matches", json={"video_id": v, "source_language": source, "target_language": "zh-Hans", "domain": {"id": "computing"}})
        assert r.status_code == 200, r.text
        return r.json()

    for given in ("und", "UND", "mul", "und-Latn"):
        assert match(vid, given)["match"]["id"] == version, given
    # 进行中的任务（另一个视频，原文语言 ja）：自动识别能找到，手输 und 也一样
    vid2 = _hvideo(client, "aaaaaaaaaaa")
    job_id = _job(client, vid2, key="key-iss238-active", source_language="ja")
    assert _snap(job_id)["source_language"] == "ja"
    for given in ("auto", "und", "Mul-001"):
        m = match(vid2, given)
        assert m["match"] is None and m["active_job"]["id"] == job_id, (given, m)


# ---------------- 6. 同一个请求编号 ----------------


def test_same_key_und_then_auto_is_same_request(client):
    login(client, "iss238-idem@example.com")
    vid = _video(client)
    r1 = _create(client, vid, key="key-iss238-idem", source_language="und")
    assert r1.status_code == 201, r1.text
    for again in ("auto", "MUL", "und-Latn"):
        r2 = _create(client, vid, key="key-iss238-idem", source_language=again)
        assert r2.status_code == 200 and r2.json()["job"]["id"] == r1.json()["job"]["id"], (again, r2.text)
    with session_scope() as db:
        assert len(db.scalars(select(Job)).all()) == 1


# ---------------- 7. 写错的、没登录：照旧 ----------------


@pytest.mark.parametrize("bad", ["xx_1", "und\n", "u", "AUTO"])
def test_invalid_source_still_rejected(client, bad):
    login(client, "iss238-bad@example.com")
    vid = _video(client)
    r = _create(client, vid, key="key-iss238-bad", source_language=bad)
    assert r.status_code == 422 and r.json()["code"] == "request.invalid", r.text
    assert "source_language" in r.json()["details"]["fields"], r.text
    r = client.post("/api/v1/subtitle-matches", json={"video_id": vid, "source_language": bad, "target_language": "zh-Hans", "domain": {"id": "computing"}})
    assert r.status_code == 422 and "source_language" in r.json()["details"]["fields"], r.text


def test_not_signed_in_unchanged(client):
    login(client, "iss238-anon@example.com")
    vid = _video(client)
    anon = new_client(client.app)
    r = anon.post("/api/v1/jobs", json={"video_id": vid, "target_language": "zh-Hans", "source_language": "und", "domain": {"id": "computing"}, "source_path": "human_caption"},
                  headers={"Idempotency-Key": "key-iss238-anon"})
    assert r.status_code == 401 and r.json()["code"] == "auth.required", r.text
    r = anon.post("/api/v1/subtitle-matches", json={"video_id": vid, "source_language": "und", "target_language": "zh-Hans", "domain": {"id": "computing"}})
    assert r.status_code == 401 and r.json()["code"] == "auth.required", r.text
