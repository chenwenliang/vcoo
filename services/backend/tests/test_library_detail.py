"""F10.2 字幕详情：时间线（有字幕 / 翻译没成功 / 没人说话 / 还没字幕）、分页与命中定位、只看得到自己的、修订来源语言、2 小时字幕耗时。"""

from __future__ import annotations

import time

from tests.conftest import login, new_client
from tests.test_library import _lib, _seed, _uid
from vco.db import session_scope
from vco.models import LibraryItem, SourceCue, SourceTrack, SubtitleVersion, TranslatedCue


def _detail(client, item):
    r = client.get(f"/api/v1/library/{item}")
    assert r.status_code == 200, r.text
    return r.json()


def _tl(client, item, **params):
    r = client.get(f"/api/v1/library/{item}/timeline", params=params)
    assert r.status_code == 200, r.text
    return r.json()


def _kinds(body):
    return [(x["kind"], x["start_ms"], x["end_ms"]) for x in body["lines"]]


def test_requires_login(client):
    assert client.get("/api/v1/library/lib_x").status_code == 401
    assert client.get("/api/v1/library/lib_x/timeline").status_code == 401


def test_audio_partial_timeline_with_gaps_and_silence(client):
    login(client)
    me = _uid(client)
    # 0–60 秒有字幕，60–100 秒没人说话（40 秒），100–150 秒有字幕，150–300 秒没处理，300–400 秒有字幕，400–500 秒没处理
    item, _ = _seed(me, duration=500_000, segs=[(0, 60_000, "done"), (60_000, 100_000, "silent"), (100_000, 150_000, "done"), (300_000, 400_000, "done"), (150_000, 300_000, "failed")], cues=[(2_000, "Hello", "你好"), (110_000, "Middle", "中间"), (310_000, "Late", "后面")])
    d = _detail(client, item)
    assert d["coverage"]["label"] == "percent" and d["coverage"]["percent"] == 50
    assert d["total_lines"] == 6 and d["cue_lines"] == 3
    assert _kinds(_tl(client, item)) == [
        ("cue", 2_000, 4_000),
        ("silent", 60_000, 100_000),
        ("cue", 110_000, 112_000),
        ("gap", 150_000, 300_000),
        ("cue", 310_000, 312_000),
        ("gap", 400_000, 500_000),
    ]


def test_human_failed_lines_show_source(client):
    login(client)
    me = _uid(client)
    item, _ = _seed(me, kind="human_caption", duration=844_000, cues=[(0, "Hi", "嗨")], untranslated=2, job_status="partial")
    lines = _tl(client, item)["lines"]
    # F10.8 起按句：相邻两行没成功的（没有句末标点、间隔不超过 1.5 秒）按翻译时的分句规则合成一句
    assert [(x["kind"], x["source_text"], x["target_text"]) for x in lines] == [("cue", "Hi", "嗨"), ("failed", "untranslated 0 untranslated 1", "")]
    assert lines[1]["cue_id"] == "u0" and lines[1]["cue_ids"] == ["u0", "u1"]


def test_running_job_hides_untranslated_and_unfinalized(client):
    # 任务还在进行：没译文的句子只是还没翻译到，不显示成“翻译没成功”；没定稿的句子不显示
    login(client)
    me = _uid(client)
    item, ver = _seed(me, kind="human_caption", status="in_progress", duration=844_000, cues=[(0, "Hi", "嗨")], untranslated=3, job_status="running")
    with session_scope() as db:
        db.add(TranslatedCue(version_id=ver, cue_id="u0", revision=1, start_ms=500_000, end_ms=502_000, source_text="untranslated 0", target_text="草稿", finalized=False))
    assert [x["kind"] for x in _tl(client, item)["lines"]] == ["cue"]


def test_unknown_length_has_no_tail_gap(client):
    login(client)
    me = _uid(client)
    item, _ = _seed(me, duration=None, segs=[(0, 60_000, "done"), (90_000, 130_000, "done")], cues=[(0, "a", "甲")])
    d = _detail(client, item)
    assert d["coverage"]["label"] == "processed_only" and d["duration_ms"] is None
    assert _kinds(_tl(client, item)) == [("cue", 0, 2_000), ("gap", 60_000, 90_000)]


def test_complete_and_zero_cues(client):
    login(client)
    me = _uid(client)
    full, _ = _seed(me, status="complete", duration=60_000, segs=[(0, 60_000, "done")], cues=[(0, "a", "甲")], job_status="completed", age=1)
    empty, _ = _seed(me, duration=60_000, segs=[], job_status="failed", age=2)
    assert [x["kind"] for x in _tl(client, full)["lines"]] == ["cue"]
    assert _detail(client, empty)["cue_lines"] == 0 and _kinds(_tl(client, empty)) == [("gap", 0, 60_000)]


def test_paging_and_locate_hit(client):
    login(client)
    me = _uid(client)
    cues = [(i * 3_000, f"line {i}", f"第 {i} 句") for i in range(400)]
    item, _ = _seed(me, kind="human_caption", status="complete", duration=1_200_000, cues=cues, job_status="completed")
    first = _tl(client, item)
    assert len(first["lines"]) == 150 and first["total"] == 400 and first["offset"] == 0 and first["cue_index"] is None
    second = _tl(client, item, offset=150)
    assert second["lines"][0]["source_text"] == "line 150" and len(second["lines"]) == 150
    assert len(_tl(client, item, offset=390)["lines"]) == 10
    hit = _tl(client, item, cue_id="c300")
    assert hit["cue_index"] == 300 and len(hit["lines"]) == 321 and hit["lines"][300]["cue_id"] == "c300"
    near = _tl(client, item, cue_id="c10")
    assert near["cue_index"] == 10 and len(near["lines"]) == 150
    gone = _tl(client, item, cue_id="c9999")
    assert gone["cue_index"] is None and len(gone["lines"]) == 150


def test_only_own_items_and_same_not_found(client, app):
    login(client)
    other = new_client(app)
    login(other, "other@example.com")
    theirs, _ = _seed(_uid(other), title="Theirs")
    for bad in (theirs, "lib_doesnotexist", "x" * 200):
        for path in (f"/api/v1/library/{bad}", f"/api/v1/library/{bad}/timeline"):
            r = client.get(path)
            assert r.status_code == 404 and r.json()["code"] == "not_found", (path, r.text)
        r = client.put(f"/api/v1/library/{bad}/source-language", json={"language": "ja"})
        assert r.status_code == 404 and r.json()["code"] == "not_found"
    with session_scope() as db:
        assert db.get(LibraryItem, theirs).source_language_override is None


def test_invalid_timeline_params(client):
    login(client)
    item, _ = _seed(_uid(client))
    for params in ({"limit": 0}, {"limit": 501}, {"offset": -1}, {"cue_id": "c" * 41}):
        r = client.get(f"/api/v1/library/{item}/timeline", params=params)
        assert r.status_code == 422 and r.json()["code"] == "request.invalid", params


def test_revise_source_language(client):
    login(client)
    me = _uid(client)
    item, ver = _seed(me, age=1)
    other_item, _ = _seed(me, title="Other", age=2)
    with session_scope() as db:
        v = db.get(SubtitleVersion, ver)
        v.source_language = "und"
        v.generation_metadata = {"asr_language": "welsh"}
    assert _detail(client, item)["detected_source_language"] == "cy"
    r = client.put(f"/api/v1/library/{item}/source-language", json={"language": "ja"})
    assert r.status_code == 200 and r.json()["source_language_override"] == "ja"
    assert _detail(client, item)["source_language_override"] == "ja"
    got = {x["title"]: x["source_language_override"] for x in _lib(client)["items"]}
    assert got == {"Lecture": "ja", "Other": None}  # 只改这一份
    with session_scope() as db:
        assert db.get(SubtitleVersion, ver).source_language == "und"  # 字幕本身不改
    # 与识别结果相同 = 改回；null = 改回
    assert client.put(f"/api/v1/library/{item}/source-language", json={"language": "cy"}).json()["source_language_override"] is None
    client.put(f"/api/v1/library/{item}/source-language", json={"language": "ja"})
    assert client.put(f"/api/v1/library/{item}/source-language", json={"language": None}).json()["source_language_override"] is None
    # 开始时指定了语言的也能修订
    assert client.put(f"/api/v1/library/{other_item}/source-language", json={"language": "de"}).json()["source_language_override"] == "de"
    # 大小写统一（独立审查低 4）
    assert client.put(f"/api/v1/library/{other_item}/source-language", json={"language": "JA"}).json()["source_language_override"] == "ja"
    assert client.put(f"/api/v1/library/{other_item}/source-language", json={"language": "zh-hans"}).json()["source_language_override"] == "zh-Hans"
    assert client.put(f"/api/v1/library/{item}/source-language", json={"language": "CY"}).json()["source_language_override"] is None  # 与识别结果相同 = 改回
    for bad in ("und", "UND", "mul", "not a tag", "x" * 36, 3):
        r = client.put(f"/api/v1/library/{item}/source-language", json={"language": bad})
        assert r.status_code == 422 and r.json()["code"] == "request.invalid", bad


def test_two_hour_timeline_time(client, record_property):
    # 2 小时、约 2400 句的人工字幕：每段读取都要在 1 秒内（PLAN-005-v2-F10.2 第七节）
    login(client)
    me = _uid(client)
    item, ver = _seed(me, kind="human_caption", status="partial", duration=7_200_000, cues=[], job_status="partial")
    with session_scope() as db:
        tr = db.get(SubtitleVersion, ver).source_track_id
        for i in range(2400):
            db.add(SourceCue(track_id=tr, cue_id=f"h{i}", start_ms=i * 3_000, end_ms=i * 3_000 + 2_500, text=f"Sentence {i}"))
            if i % 50:
                db.add(TranslatedCue(version_id=ver, cue_id=f"h{i}", revision=1, start_ms=i * 3_000, end_ms=i * 3_000 + 2_500, source_text=f"Sentence {i}", target_text=f"第 {i} 句", finalized=True))
    t = time.perf_counter()
    d = _detail(client, item)
    detail_s = time.perf_counter() - t
    t = time.perf_counter()
    last = _tl(client, item, offset=2250)
    page_s = time.perf_counter() - t
    t = time.perf_counter()
    _tl(client, item, cue_id="h2000")
    hit_s = time.perf_counter() - t
    record_property("detail_s", round(detail_s, 3))
    record_property("page_s", round(page_s, 3))
    record_property("hit_s", round(hit_s, 3))
    assert d["total_lines"] == 2400 and d["cue_lines"] == 2352 and len(last["lines"]) == 150
    assert max(detail_s, page_s, hit_s) < 1.0, (detail_s, page_s, hit_s)


def test_detected_language_prefers_locked(client):
    # 处理程序已锁定的语言（连续两段认出同一种，之后识别都按它做）优先于累计结果
    login(client)
    item, ver = _seed(_uid(client))
    with session_scope() as db:
        v = db.get(SubtitleVersion, ver)
        v.source_language = "und"
        v.generation_metadata = {"asr_language": "welsh", "asr_language_locked": "ja"}
    assert _detail(client, item)["detected_source_language"] == "ja"


def test_audio_untranslated_after_stop_is_failed_and_blocked_counts_as_running(client):
    # 录音字幕：任务停止后，识别出来但没译文的句子显示为“翻译没成功”；“需要处理”（blocked_configuration）仍算进行中，不显示（独立审查低 9）
    login(client)
    me = _uid(client)
    stopped, _ = _seed(me, duration=120_000, segs=[(0, 120_000, "done")], cues=[(0, "a", "甲")], untranslated=1, job_status="cancelled", age=1)
    blocked, _ = _seed(me, status="in_progress", duration=120_000, segs=[(0, 120_000, "done")], cues=[(0, "a", "甲")], untranslated=1, job_status="blocked_configuration", age=2)
    assert [x["kind"] for x in _tl(client, stopped)["lines"]] == ["cue", "failed"]
    assert [x["kind"] for x in _tl(client, blocked)["lines"]] == ["cue"]
