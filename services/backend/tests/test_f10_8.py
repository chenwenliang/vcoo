"""F10.8 字幕详情按句显示 + 修改译文（PLAN-005-v4-F10.8-v2 第五节）。

按句：几行一句（与浮窗同一分句）、整句拼法、翻译没成功的几行合成一句、并入同一句的行不算没成功（ISS-070）、搜索定位到句；
修改：只改自己生成的、整句原样存、拆回各行（破折号、小数、找不到断点整句放第一行）、改回一样 = 恢复、重复提交、空 / 超长、
补写后变完整（Q4）、恢复、读译文各处用改后的（导出、资料库第一句与搜索、面板加载）、任务进行中、接着生成不覆盖（人工字幕 / 录音）。
"""

from __future__ import annotations

import pytest
from sqlalchemy import select, update

from tests.conftest import login, new_client
from tests.test_library import _lib, _seed, _uid
from vco.app import jobs as J
from vco.db import session_scope
from vco.domain.sentences import join_parts, split_edited
from vco.models import Job, LibraryItem, SentenceEdit, SourceCue, SubtitleVersion, TranslatedCue


# ---------------- 示例数据：按用户截图（Inside Blackstone）的真实断句 ----------------

BX = [
    # (行编号, 开始, 结束, 原文, 译文, 属于哪一句)
    ("c0", 6_200, 7_000, "Yeah,", "是的，", "c0"),
    ("c1", 7_000, 10_000, "so this is my respect to you and Steve.", "所以这是我对你和 Steve 的敬意。", "c0"),
    ("c2", 22_000, 23_000, "Hello and", "大家好，", "c2"),
    ("c3", 23_000, 26_000, "welcome to this week's episode of Inside Blackstone.", "欢迎收看本周的《Inside Blackstone》。", "c2"),
    ("c4", 41_000, 46_000, "And next, the main event, my late-night conversation with legendary investor", "接下来是重头戏，我与传奇投资人", "c4"),
    ("c5", 46_000, 51_000, "Masayoshi Son, Founder, Chairman, & CEO of SoftBank.", "SoftBank 创始人、董事长兼首席执行官 Masayoshi Son 的深夜对谈。", "c4"),
    ("c6", 84_000, 87_000, "I think we are at the very beginning.", "我认为我们才刚刚开始，非常非常早。", "c6"),
    ("c7", 87_000, 89_000, "Very, very beginning.", "", "c6"),  # 意思已并入同一句（ISS-033），ISS-070
]
FAILED = [("f0", 77_000, 80_000, "So let's start with the big picture —"), ("f1", 80_000, 83_000, "where are we in the AI cycle right now?")]


def _bx(owner, *, failed=True, status="partial", job_status="partial", kind="human_caption", duration=100_000):
    item, ver = _seed(owner, kind=kind, status=status, duration=duration, job_status=job_status, title="Inside Blackstone")
    with session_scope() as db:
        v = db.get(SubtitleVersion, ver)
        for cid, a, b, src, tgt, sid in BX:
            db.add(SourceCue(track_id=v.source_track_id, cue_id=cid, start_ms=a, end_ms=b, text=src))
            db.add(TranslatedCue(version_id=ver, cue_id=cid, revision=1, start_ms=a, end_ms=b, source_text=src, target_text=tgt, finalized=True, sentence_id=sid))
        for cid, a, b, src in FAILED if failed else []:
            db.add(SourceCue(track_id=v.source_track_id, cue_id=cid, start_ms=a, end_ms=b, text=src))
    return item, ver


def _tl(client, item, **params):
    r = client.get(f"/api/v1/library/{item}/timeline", params=params)
    assert r.status_code == 200, r.text
    return r.json()


def _row(client, item, sid):
    return next(x for x in _tl(client, item)["lines"] if x["cue_id"] == sid)


def _put(client, item, sid, text):
    return client.put(f"/api/v1/library/{item}/sentences/{sid}", json={"target_text": text})


def _restore(client, item, sid):
    return client.delete(f"/api/v1/library/{item}/sentences/{sid}/edit")


def _export(client, item, fmt):
    r = client.get(f"/api/v1/library/{item}/export", params={"format": fmt, "lang": "zh"})
    assert r.status_code == 200, r.text
    return r.json()


def _lines_of(ver):
    with session_scope() as db:
        return {c.cue_id: c.target_text for c in db.scalars(select(TranslatedCue).where(TranslatedCue.version_id == ver))}


# ---------------- 规则（纯函数） ----------------


def test_join_rule():
    assert join_parts(["Yeah,", "so this"]) == "Yeah, so this"
    assert join_parts(["我与传奇投资人", "SoftBank 创始人"]) == "我与传奇投资人 SoftBank 创始人"
    assert join_parts(["大家好，", "欢迎"]) == "大家好，欢迎"
    assert join_parts(["民間の", "会社が"]) == "民間の会社が"
    assert join_parts(["민간의", "회사가"]) == "민간의 회사가"  # 韩文按空格分词，不当中日文直接相连
    assert join_parts(["今年は", "3月20日"]) == "今年は 3月20日"
    assert join_parts(["a", "", "  b "]) == "a b"


def test_split_edited_rule():
    assert split_edited("接下来是重头戏：我和传奇投资人、软银创始人孙正义的深夜对谈。", [5000, 5000]) == ["接下来是重头戏：我和传奇投资人、", "软银创始人孙正义的深夜对谈。"]
    assert split_edited("那我们先从大局说起——现在 AI 周期走到哪一步了？", [3000, 3000]) == ["那我们先从大局说起——", "现在 AI 周期走到哪一步了？"]  # 认破折号
    assert split_edited("Growth was 3.5 percent and inflation fell", [1500, 1500]) == ["Growth was 3.5 percent", "and inflation fell"]  # 小数不断开（ISS-072）
    assert split_edited("重头戏传奇投资人孙正义深夜访谈节目", [5000, 5000]) == ["重头戏传奇投资人孙正义深夜访谈节目", ""]  # 找不到可靠断点：整句放第一行
    assert split_edited("短", [1000, 1000, 1000]) == ["短", "", ""]
    assert split_edited("one line", [3000]) == ["one line"]


# ---------------- 按句显示 ----------------


def test_detail_by_sentence(client):
    login(client)
    item, _ = _bx(_uid(client))
    lines = _tl(client, item)["lines"]
    view = [(x["kind"], x["start_ms"], x["source_text"], x["target_text"]) for x in lines if x["kind"] in ("cue", "failed")]
    assert view == [
        ("cue", 6_200, "Yeah, so this is my respect to you and Steve.", "是的，所以这是我对你和 Steve 的敬意。"),
        ("cue", 22_000, "Hello and welcome to this week's episode of Inside Blackstone.", "大家好，欢迎收看本周的《Inside Blackstone》。"),
        ("cue", 41_000, "And next, the main event, my late-night conversation with legendary investor Masayoshi Son, Founder, Chairman, & CEO of SoftBank.", "接下来是重头戏，我与传奇投资人 SoftBank 创始人、董事长兼首席执行官 Masayoshi Son 的深夜对谈。"),
        ("failed", 77_000, "So let's start with the big picture — where are we in the AI cycle right now?", ""),
        ("cue", 84_000, "I think we are at the very beginning. Very, very beginning.", "我认为我们才刚刚开始，非常非常早。"),
    ]
    first = next(x for x in lines if x["cue_id"] == "c4")
    assert first["cue_ids"] == ["c4", "c5"] and first["end_ms"] == 51_000 and first["edited"] is False and first["machine_text"] is None
    d = client.get(f"/api/v1/library/{item}").json()
    assert d["cue_lines"] == 4 and d["coverage"]["untranslated_cues"] == 2  # 并入同一句的 c7 不算没译文（ISS-070），只有 f0、f1


def test_merged_line_not_failed_in_export(client):
    """ISS-070：并入同一句的行在 TXT 里是那一句的一部分，不写“没有译文”；双语 SRT 里那一行只有原文"""
    login(client)
    item, _ = _bx(_uid(client), failed=False, status="complete")
    txt = _export(client, item, "txt")["content"]
    assert "原文：I think we are at the very beginning. Very, very beginning.\n译文：我认为我们才刚刚开始，非常非常早。" in txt
    assert "没有译文" not in txt
    srt = _export(client, item, "srt")["content"]
    assert srt.endswith("00:01:27,000 --> 00:01:29,000\nVery, very beginning.\n")


def test_timeline_locates_sentence_by_any_line(client):
    login(client)
    item, _ = _bx(_uid(client))
    body = _tl(client, item, cue_id="c5")
    assert body["lines"][body["cue_index"]]["cue_id"] == "c4"


def test_search_hit_is_whole_sentence(client):
    login(client)
    item, _ = _bx(_uid(client))
    hit = _lib(client, q="Masayoshi")["items"][0]["hit"]
    assert hit["cue_id"] == "c4" and hit["source_text"].startswith("And next, the main event") and hit["target_text"].endswith("的深夜对谈。")
    first = _lib(client)["items"][0]["first_cue"]
    assert first["source_text"] == "Yeah, so this is my respect to you and Steve." and first["target_text"] == "是的，所以这是我对你和 Steve 的敬意。"


# ---------------- 修改 / 恢复 ----------------


def test_edit_whole_sentence_everywhere(client):
    login(client)
    item, ver = _bx(_uid(client))
    new = "接下来是重头戏：我和传奇投资人、软银创始人孙正义的深夜对谈。"
    r = _put(client, item, "c4", new)
    assert r.status_code == 200, r.text
    line = r.json()["line"]
    assert line["target_text"] == new and line["edited"] is True and line["machine_text"] == "接下来是重头戏，我与传奇投资人 SoftBank 创始人、董事长兼首席执行官 Masayoshi Son 的深夜对谈。"
    lines = _lines_of(ver)
    assert lines["c4"] == "接下来是重头戏：我和传奇投资人、" and lines["c5"] == "软银创始人孙正义的深夜对谈。"
    # 详情、TXT：你写的整句；SRT：按原始行与时间
    assert _row(client, item, "c4")["target_text"] == new
    assert f"[00:00:41.000 --> 00:00:51.000]\n原文：And next, the main event, my late-night conversation with legendary investor Masayoshi Son, Founder, Chairman, & CEO of SoftBank.\n译文：{new}" in _export(client, item, "txt")["content"]
    srt = _export(client, item, "srt")["content"]
    assert "00:00:41,000 --> 00:00:46,000\nAnd next, the main event, my late-night conversation with legendary investor\n接下来是重头戏：我和传奇投资人、" in srt
    assert "00:00:46,000 --> 00:00:51,000\nMasayoshi Son, Founder, Chairman, & CEO of SoftBank.\n软银创始人孙正义的深夜对谈。" in srt
    # 面板加载（整片字幕）：各行是拆好的当前译文、属于同一句
    cues = {c["cue_id"]: c for c in client.get(f"/api/v1/subtitle-versions/{ver}/cues").json()["cues"]}
    assert cues["c4"]["target_text"] == "接下来是重头戏：我和传奇投资人、" and cues["c5"]["sentence_id"] == "c4" and cues["c4"]["revision"] == 2
    # 搜索你写的整句里跨行的词
    assert _lib(client, q="投资人、软银")["items"][0]["hit"]["cue_id"] == "c4"


def test_edit_again_keeps_machine_and_back_to_same_is_restore(client):
    login(client)
    item, ver = _bx(_uid(client))
    _put(client, item, "c2", "大家好，欢迎来到本周的节目。")
    _put(client, item, "c2", "大家好，欢迎来到本周的《走进黑石》。")
    row = _row(client, item, "c2")
    assert row["target_text"] == "大家好，欢迎来到本周的《走进黑石》。" and row["machine_text"] == "大家好，欢迎收看本周的《Inside Blackstone》。"
    r = _put(client, item, "c2", "  大家好，欢迎收看本周的《Inside Blackstone》。 ")  # 改回与模型原来一样（去掉首尾空白比较）
    assert r.json()["line"]["edited"] is False
    assert _lines_of(ver)["c2"] == "大家好，" and _lines_of(ver)["c3"] == "欢迎收看本周的《Inside Blackstone》。"
    with session_scope() as db:
        assert db.scalar(select(SentenceEdit).where(SentenceEdit.version_id == ver)) is None


def test_same_text_without_change_is_not_edit_and_resubmit_is_idempotent(client):
    login(client)
    item, ver = _bx(_uid(client))
    assert _put(client, item, "c0", "是的，所以这是我对你和 Steve 的敬意。").json()["line"]["edited"] is False
    a = _put(client, item, "c0", "是的，这是我对你和 Steve 的敬意。").json()
    b = _put(client, item, "c0", "是的，这是我对你和 Steve 的敬意。").json()  # 连点两次保存
    assert a["line"] == b["line"] and b["line"]["edited"] is True
    with session_scope() as db:
        assert len(db.scalars(select(SentenceEdit).where(SentenceEdit.version_id == ver)).all()) == 1


def test_validation(client):
    login(client)
    item, _ = _bx(_uid(client))
    assert _put(client, item, "c0", "   ").status_code == 422
    assert _put(client, item, "c0", "长" * 501).status_code == 422
    assert _put(client, item, "c0", "长" * 500).status_code == 200
    assert _put(client, item, "nope", "x").status_code == 404
    assert client.put(f"/api/v1/library/{item}/sentences/c0", json={}).status_code == 422


def test_restore(client):
    login(client)
    item, ver = _bx(_uid(client))
    _put(client, item, "c4", "重头戏传奇投资人孙正义深夜访谈节目")
    assert _lines_of(ver)["c4"] == "重头戏传奇投资人孙正义深夜访谈节目" and _lines_of(ver)["c5"] == ""  # 找不到可靠断点：整句放第一行
    r = _restore(client, item, "c4")
    assert r.status_code == 200 and r.json()["line"]["edited"] is False
    assert _lines_of(ver)["c4"] == "接下来是重头戏，我与传奇投资人"
    assert _restore(client, item, "c4").status_code == 200  # 没改过：原样返回


def test_fill_failed_sentence_makes_complete_and_restore_back(client):
    """补写（Q4）：人工字幕视频缺的只是没成功的句子时，补写完变“完整”；恢复后又是“部分”、又显示没成功"""
    login(client)
    item, ver = _bx(_uid(client))
    r = _put(client, item, "f0", "那我们先从大局说起——现在 AI 周期走到哪一步了？")
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["line"]["kind"] == "cue" and body["line"]["edited"] is True and body["line"]["machine_text"] is None
    assert body["coverage"]["complete"] is True and body["continue_at_ms"] is None
    assert _lines_of(ver)["f0"] == "那我们先从大局说起——" and _lines_of(ver)["f1"] == "现在 AI 周期走到哪一步了？"
    with session_scope() as db:
        assert db.get(SubtitleVersion, ver).status == "complete"
    assert ".partial." not in _export(client, item, "txt")["file_name"]
    body = _restore(client, item, "f0").json()
    assert body["line"]["kind"] == "failed" and body["coverage"]["complete"] is False
    assert "f0" not in _lines_of(ver) and "f1" not in _lines_of(ver)
    with session_scope() as db:
        assert db.get(SubtitleVersion, ver).status == "partial"


def test_fill_audio_with_gap_stays_partial(client):
    """录音视频还有时间缺口：补写没成功的句子后仍是部分"""
    login(client)
    item, ver = _bx(_uid(client), kind="asr", duration=600_000)
    with session_scope() as db:
        job = db.scalar(select(Job).where(Job.version_id == ver))
        from vco.models import AsrSegment

        db.add(AsrSegment(job_id=job.id, epoch=0, start_frame=0, end_frame=1, media_start_ms=0, media_end_ms=100_000, status="done", version_id=ver))
    assert _put(client, item, "f0", "补写。").json()["coverage"]["complete"] is False
    with session_scope() as db:
        assert db.get(SubtitleVersion, ver).status == "partial"


# ---------------- 权限 ----------------


def test_only_own_generated(client, app):
    login(client)
    me = _uid(client)
    item, _ = _bx(me)
    other = new_client(app)
    login(other, "other@example.com")
    assert _put(other, item, "c0", "x").status_code == 404
    assert _restore(other, item, "c0").status_code == 404
    # 别人共享给我的：没有按钮，接口也拒绝
    them = _uid(other)
    shared_item, _ = _seed(me, kind="human_caption", cues=[(0, "Hi.", "嗨。")], grant_from=them)
    assert _put(client, shared_item, "c0", "你好。").status_code == 404
    assert client.put("/api/v1/library/lib_nope/sentences/c0", json={"target_text": "x"}).status_code == 404
    assert new_client(app).put(f"/api/v1/library/{item}/sentences/c0", json={"target_text": "x"}).status_code in (401, 403)


def test_delete_version_removes_edits(client):
    login(client)
    item, ver = _bx(_uid(client))
    _put(client, item, "c0", "是的。")
    with session_scope() as db:
        db.delete(db.get(LibraryItem, item))
        db.delete(db.get(SubtitleVersion, ver))
    with session_scope() as db:
        assert db.scalar(select(SentenceEdit).where(SentenceEdit.version_id == ver)) is None


# ---------------- 任务进行中、接着生成不覆盖 ----------------


def test_running_job_can_edit_finalized_but_not_untranslated(client):
    login(client)
    item, ver = _bx(_uid(client), status="in_progress", job_status="running")
    assert _put(client, item, "c0", "是的。").status_code == 200
    assert _put(client, item, "f0", "补写。").status_code == 404  # 进行中：没译文的只是还没翻译到，不显示、不能补写
    with session_scope() as db:
        job = db.scalar(select(Job).where(Job.version_id == ver))
        # 处理程序之后写同一行：定稿的不再改写
        assert J.upsert_cue(db, job, {"cue_id": "c0", "revision": 5, "start_ms": 6_200, "end_ms": 7_000, "source_text": "Yeah,", "target_text": "模型新译文", "finalized": True}) is False
    assert _row(client, item, "c0")["target_text"] == "是的。"


def test_continue_human_path_skips_edited_and_filled(client):
    """人工字幕接着生成：补写过的句子算已有译文，不再翻；改过的不被覆盖"""
    login(client)
    item, ver = _bx(_uid(client))
    _put(client, item, "f0", "补写的一句。")
    from vco.worker import human

    with session_scope() as db:
        v = db.get(SubtitleVersion, ver)
        job = db.scalar(select(Job).where(Job.version_id == ver))
        assert human._pending(db, job, v, human._sentences(db, v)) == []


@pytest.fixture
def audio_fast(monkeypatch):
    """与 test_audio_path 相同：不等真实时间、按音量切段（M4.1 起在流式字幕引擎上运行）"""
    from vco.config import get_settings
    from vco.worker import audio as A

    monkeypatch.setattr(A, "SETTLE_S", 0.0)


def test_audio_path_never_drops_edited_lines(client, audio_fast):
    """录音路径：新录到更完整的一句时会替换被它盖住的旧片段（ISS-046）；你改过的那一行不替换，新句子跳过"""
    from tests.test_audio_path import Capture, Fake, _run, _start, speech

    job_id = _start(client)
    calls = []

    def asr(_d):
        calls.append(1)
        if len(calls) == 1:
            return [{"start": 0.0, "end": 4.5, "text": "Cost estimates, budget and"}]
        with session_scope() as db:  # 第二次识别前：你改过第一次录到的那一行
            job = db.get(Job, job_id)
            old = db.scalar(select(SourceCue))
            db.add(SentenceEdit(version_id=job.version_id, sentence_id=old.cue_id, cue_ids=[old.cue_id], text="成本估算、预算和", machine={old.cue_id: None}))
        return [{"start": 0.0, "end": 5.5, "text": "Cost estimates, budget and funding are different."}]

    cap = Capture(client, job_id, media_ms=0)
    cap.send(speech([(4.5, True), (0.5, False)]))
    cap.seek(0)
    cap.send(speech([(5.5, True), (0.5, False)]))
    client.post(f"/api/v1/jobs/{job_id}/capture-end", json={"reason": "user"})
    _run(Fake(asr=asr))
    assert len(calls) == 2
    with session_scope() as db:
        assert [c.text for c in db.scalars(select(SourceCue))] == ["Cost estimates, budget and"]


def test_edit_does_not_touch_other_versions(client):
    login(client)
    me = _uid(client)
    item, ver = _bx(me)
    item2, ver2 = _bx(me)
    _put(client, item, "c0", "是的。")
    assert _lines_of(ver2)["c0"] == "是的，"
    with session_scope() as db:
        db.execute(update(SubtitleVersion).where(SubtitleVersion.id == ver2).values(status="partial"))
    assert _row(client, item2, "c0")["edited"] is False


def test_new_lines_written_after_fill_stay_visible(client):
    """独立审查中 1：补写之后接着生成，处理程序按它自己的分句把新行记成“属于你补写的那句”时，
    新行另成一句、照常显示它的译文，不被你写的整句挡住；你那一句只含你改时的行，恢复也只动这几行"""
    login(client)
    item, ver = _bx(_uid(client))
    _put(client, item, "f0", "那我们先从大局说起——现在 AI 周期走到哪一步了？")
    with session_scope() as db:
        v = db.get(SubtitleVersion, ver)
        db.add(SourceCue(track_id=v.source_track_id, cue_id="f2", start_ms=83_000, end_ms=83_900, text="and what comes next"))
        db.add(TranslatedCue(version_id=ver, cue_id="f2", revision=1, start_ms=83_000, end_ms=83_900, source_text="and what comes next", target_text="以及接下来会怎样", finalized=True, sentence_id="f0"))
    lines = {x["cue_id"]: x for x in _tl(client, item)["lines"]}
    assert lines["f0"]["cue_ids"] == ["f0", "f1"] and lines["f0"]["target_text"] == "那我们先从大局说起——现在 AI 周期走到哪一步了？"
    assert lines["f2"]["kind"] == "cue" and lines["f2"]["target_text"] == "以及接下来会怎样"
    assert "译文：以及接下来会怎样" in _export(client, item, "txt")["content"]
    _restore(client, item, "f0")
    assert _lines_of(ver).get("f2") == "以及接下来会怎样"


def test_merged_line_is_kept_on_restore(client):
    """独立审查低 1：并入同一句的空译文行在你改那一句时记为“原来是空译文”，恢复时写回，不删掉（完整度不变）"""
    login(client)
    item, ver = _bx(_uid(client), failed=False, status="complete")
    _put(client, item, "c6", "我认为现在还只是开始。")
    with session_scope() as db:
        e = db.scalar(select(SentenceEdit).where(SentenceEdit.version_id == ver))
        assert e.machine == {"c6": "我认为我们才刚刚开始，非常非常早。", "c7": ""}
    _restore(client, item, "c6")
    assert _lines_of(ver)["c7"] == ""
    with session_scope() as db:
        assert db.get(SubtitleVersion, ver).status == "complete"
