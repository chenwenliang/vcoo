"""C3 字幕数据与计算（PLAN-015-v1-C3）：人工字幕路径已处理时长按已翻译比例（R-P2-3，Q1、Q2）、拼句时韩文加空格（R-P2-4，Q3）、
并入上一句只在上一句没说完时（Q4）、TXT 停止过写“还没翻译”（Q5）、记下用过的全部提示词版本（Q6）。
自建服务费用（ISS-158，Q7）与看板的测试在 test_admin_usage.py、test_dashboard.py。数据都是本文件造的模拟数据。"""

from __future__ import annotations

import pytest
from sqlalchemy import select

from tests import s3_plugin as P
from tests.conftest import login
from tests.test_human_path import FakeModel, _job, _run, _translation_profile, _upload, _video
from tests.test_library import _groups, _lib, _seed, _uid
from vco.app.library import version_coverage
from vco.config import get_settings
from vco.db import session_scope
from vco.domain import export
from vco.domain import translation as T
from vco.domain.coverage import Line, coverage, share_rank, shared_beats_own
from vco.models import LibraryItem, SubtitleVersion, TranslatedCue, Video
from vco.worker import audio as A
from vco.worker import human

MIN = 60_000


def _caption(me, *, total_ms=20 * MIN, n=100, done=0, age=0, video=None, job_status="partial", status="partial"):
    """一份人工字幕：n 行原文平均铺满视频，前 done 行有译文。返回 (条目, 字幕)"""
    step = (total_ms or 20 * MIN) // n
    cues = [(i * step, f"line {i}", f"译 {i}" if i < done else None) for i in range(n)]
    return _seed(me, kind="human_caption", duration=total_ms, cues=cues, age=age, video=video, job_status=job_status, status=status)


def _cov(ver):
    with session_scope() as db:
        v = db.get(SubtitleVersion, ver)
        item = db.scalars(select(LibraryItem).where(LibraryItem.subtitle_version_id == ver)).one()
        return version_coverage(db, v, db.get(Video, v.video_id).duration_ms or item.duration_ms)[0]


def _video_of(ver):
    with session_scope() as db:
        return db.get(SubtitleVersion, ver).video_id


# ---------------- T1 已处理时长按已翻译比例（R-P2-3，Q1） ----------------


def test_t1_caption_processed_follows_translated_share(client):
    login(client)
    me = _uid(client)
    got = {}
    for done in (0, 10, 90):
        _, ver = _caption(me, done=done)
        cov = _cov(ver)
        got[done] = (cov.processed_ms, cov.percent)
    assert got == {0: (0, 0), 10: (2 * MIN, 10), 90: (18 * MIN, 90)}
    _, ver = _caption(me, done=100, status="complete")
    assert (_cov(ver).processed_ms, _cov(ver).percent, _cov(ver).complete) == (20 * MIN, 100, True)


def test_t1_all_translated_but_not_complete_and_running(client):
    """全部有译文但状态不是完整：整片、最多 99%；任务进行中：按已翻译的比例（卡片写“正在翻译”）"""
    login(client)
    me = _uid(client)
    _, ver = _caption(me, done=100)
    assert (_cov(ver).processed_ms, _cov(ver).percent, _cov(ver).complete) == (20 * MIN, 99, False)
    _, ver = _caption(me, done=50, job_status="running", status="in_progress")
    cov = _cov(ver)
    assert (cov.processed_ms, cov.percent, cov.label) == (10 * MIN, 50, "translating")


def test_t1_merged_line_counts_as_translated(client):
    """并入上一句的行（空译文、句子编号是上一句的）算已有译文，与“没翻译的句子”同一规则"""
    login(client)
    me = _uid(client)
    _, ver = _caption(me, n=4, done=1)
    with session_scope() as db:
        db.add(TranslatedCue(version_id=ver, cue_id="c1", revision=1, start_ms=0, end_ms=1, source_text="line 1", target_text="", finalized=True, sentence_id="c0"))
    assert _cov(ver).processed_ms == 10 * MIN


def test_t1_caption_unknown_length_scales_source_span(client):
    login(client)
    me = _uid(client)
    _, ver = _seed(me, kind="human_caption", duration=None, cues=[(i * 10_000, f"l{i}", f"t{i}" if i < 3 else None) for i in range(10)])
    cov = _cov(ver)
    span = 9 * 10_000 + 2000  # 原文从 0 到最后一行结尾
    assert cov.total_ms is None and cov.percent is None and cov.processed_ms == round(span * 3 / 10)


def test_t1_library_api_shows_real_percent(client):
    login(client)
    me = _uid(client)
    _caption(me, done=10, job_status="cancelled")
    cov = _lib(client)["items"][0]["coverage"]
    assert (cov["processed_ms"], cov["percent"]) == (2 * MIN, 10)


# ---------------- T2 只显示最好的一份 ----------------


def test_t2_better_caption_version_is_shown(client):
    login(client)
    me = _uid(client)
    good, ver = _caption(me, done=90, age=1)
    _caption(me, done=10, age=2, video=_video_of(ver))  # 较新，但只翻了 10%
    group = _groups(client)["items"]
    assert len(group) == 1 and [v["id"] for v in group[0]["versions"]] == [good]


def test_t2_versions_of_one_video_sorted_by_translated_share(client):
    """同一视频不同语言的两份都显示（语言页签）：翻得多的排前面"""
    login(client)
    me = _uid(client)
    good, ver = _caption(me, done=90, age=1)
    few, few_ver = _caption(me, done=10, age=2, video=_video_of(ver))
    with session_scope() as db:
        db.get(SubtitleVersion, few_ver).target_language = "ja"
    versions = _groups(client)["items"][0]["versions"]
    assert [v["id"] for v in versions] == [good, few]


# ---------------- T3 共享推荐 ----------------


def test_t3_share_rank_prefers_more_translated(client):
    login(client)
    me = _uid(client)
    _, a = _caption(me, done=30)
    _, b = _caption(me, done=70)
    _, own = _caption(me, done=50)
    ca, cb, co = _cov(a), _cov(b), _cov(own)
    assert share_rank(cb, 0, "z") < share_rank(ca, 1, "a")  # 70% 胜过较新的 30%
    assert shared_beats_own(cb, co) and not shared_beats_own(ca, co)


# ---------------- T4 共享门槛（Q2） ----------------


def test_t4_share_threshold_applies_to_caption_path(client):
    login(client)
    me = _uid(client)
    _caption(me, done=5, age=1)  # 20 分钟的 5% = 1 分钟
    _caption(me, done=15, age=2)  # 3 分钟
    _caption(me, total_ms=10 * MIN, done=60, age=3)  # 10 分钟视频的 60%
    items = _lib(client)["items"]
    assert [x["share_block"] for x in items] == [None, None, "below_threshold"]


def test_t4_already_shared_below_threshold_can_still_be_revoked(client):
    """以前已经共享出去、按新规则不到门槛的：不撤销，仍能自己关掉"""
    login(client)
    me = _uid(client)
    item, _ = _caption(me, done=5)
    with session_scope() as db:
        db.scalars(select(SubtitleVersion)).one().sharing_enabled = True
    assert _lib(client)["items"][0]["sharing_enabled"] is True
    r = client.put(f"/api/v1/library/{item}/sharing", json={"enabled": False})
    assert r.status_code == 200, r.text
    assert _lib(client)["items"][0]["sharing_enabled"] is False


# ---------------- T5 文字与覆盖条不变 ----------------


def test_t5_caption_label_and_bar_unchanged(client):
    login(client)
    me = _uid(client)
    _, stopped = _caption(me, done=10, job_status="cancelled")
    _, failed = _caption(me, done=97)
    for ver, label in ((stopped, "stopped"), (failed, "untranslated")):
        cov = _cov(ver)
        assert (cov.label, cov.blocks, cov.gaps) == (label, [(0, 20 * MIN)], [])


def test_t5_audio_path_unchanged():
    cov = coverage(complete=False, processed=[(0, 5 * MIN), (6 * MIN, 8 * MIN)], total_ms=10 * MIN)
    assert (cov.processed_ms, cov.percent, cov.label) == (7 * MIN, 70, "percent")


# ---------------- T7 拼句（R-P2-4，Q3） ----------------


def _sentence(*texts):
    return T.Sentence("s", tuple(T.Cue(f"c{i}", i * 1000, i * 1000 + 900, x) for i, x in enumerate(texts)))


def test_t7_korean_lines_keep_space():
    assert _sentence("안녕하세요", "여러분").text == "안녕하세요 여러분"


def test_t7_sentence_text_same_rule_as_overlay():
    """发给模型的整句与插件浮窗 needsSpace 同一规则（overlay/model.test.ts 的用例）；弯引号两侧看最近的字（审查中-2）"""
    cases = {
        ("你好，", "世界"): "你好，世界",  # 全角逗号后不再多空格
        ("今日は。", "明日"): "今日は。明日",
        ("私は", "ここにいます。"): "私はここにいます。",
        ("投资人", "SoftBank"): "投资人 SoftBank",
        ("Yeah, so", "we went"): "Yeah, so we went",
        ("He said", "“Hello there.”"): "He said “Hello there.”",
        ("He said “yes”", "and left."): "He said “yes” and left.",
        ("the students’", "work was great."): "the students’ work was great.",
        ("wait—", "what"): "wait— what",
        ("他说：", "“我们走吧。”"): "他说：“我们走吧。”",
        ("“我们走吧。”", "他说"): "“我们走吧。”他说",
        ("这不是结束——", "而是开始"): "这不是结束——而是开始",
        ("他说——", "Hello"): "他说—— Hello",
        ("……", "……"): "…… ……",
    }
    for (a, b), want in cases.items():
        assert _sentence(a, b).text == want, (a, b)


# ---------------- T9 并入上一句（Q4） ----------------


def test_t9_repeats_previous_needs_unfinished_previous():
    assert T.repeats_previous("人类的。", "学习是人类的决定性特征", "Learning is the defining trait")
    assert T.repeats_previous("人类的。", "学习是人类的决定性特征", "Learning is the defining trait,")
    assert not T.repeats_previous("是的", "你同意吗？是的", "Do you agree with that?")
    assert not T.repeats_previous("是的", "你同意吗。是的", "你同意吗。")


def test_t9_finished_previous_keeps_own_translation(client):
    login(client)
    job_id = _job(client, _video(client), _translation_profile(client))
    _upload(client, job_id, [{"start_ms": 0, "end_ms": 3000, "text": "Do you agree with that?"}, {"start_ms": 5000, "end_ms": 6000, "text": "Yes."}])
    first = lambda it: "你同意吗？是的" if it["text"].startswith("Do") else "。"  # noqa: E731
    _run(FakeModel(plan=[first, lambda it: "是的"]))
    with session_scope() as db:
        rows = {c.source_text: c for c in db.scalars(select(TranslatedCue))}
    assert rows["Yes."].target_text == "是的" and rows["Yes."].sentence_id != rows["Do you agree with that?"].sentence_id


# ---------------- T10 TXT 停止过（Q5） ----------------


def _txt(lang, stopped):
    line = Line("failed", 0, 2000, "c0", "hello")
    cov = coverage(complete=False, processed=[(0, 10_000)], total_ms=10_000, untranslated=1, stopped=stopped)
    info = export.ExportInfo(title="T", link="https://x", platform_video_id="x", source_language="en", target_language="zh-Hans", domain_id="general", domain_custom_text=None, total_cues=1, running=False, stopped=stopped)
    return export.to_txt([line], cov, info, lang)


def test_t10_txt_stopped_says_not_yet():
    for lang, new, old in (("zh", "（还没翻译）", "（翻译没成功）"), ("en", "(not translated yet)", "(translation failed)"), ("ja", "（未翻訳）", "（翻訳に失敗）")):
        out = _txt(lang, True)
        assert new in out and old not in out, lang
        out = _txt(lang, False)
        assert old in out and new not in out, lang


# ---------------- T11 提示词版本（Q6） ----------------


def test_t11_prompt_versions_recorded_on_human_path(client):
    login(client)
    job_id = _job(client, _video(client), _translation_profile(client))
    _upload(client, job_id)
    with session_scope() as db:  # 这份字幕以前用版本 3 翻译过（升级前）
        v = db.scalars(select(SubtitleVersion)).one()
        v.generation_metadata = {**(v.generation_metadata or {}), "prompt_version": 3}
    _run(FakeModel())
    with session_scope() as db:
        meta = db.scalars(select(SubtitleVersion.generation_metadata)).one()
    assert meta["prompt_version"] == 3 and meta["prompt_versions"] == [3, T.PROMPT_VERSION]


def test_t11_record_prompt_keeps_first_and_lists_all():
    meta = {}
    human.record_prompt(meta, T.PROMPT_VERSION_GLOSSARY)
    human.record_prompt(meta, T.PROMPT_VERSION_GLOSSARY)
    assert meta == {"prompt_versions": [T.PROMPT_VERSION_GLOSSARY]}
    meta = {"prompt_version": 3}
    human.record_prompt(meta, 5)
    assert meta == {"prompt_version": 3, "prompt_versions": [3, 5]}


@pytest.fixture
def fast_audio(monkeypatch):
    """与 test_iss144_146 的 _fast 相同：不等真实时间；“嘟嘟”声按音量切段"""
    monkeypatch.setattr(A, "SETTLE_S", 0.0)
    monkeypatch.setattr("vco.adapters.http_call.time.sleep", lambda s: None)
    P.LIVE.clear()
    yield
    P.LIVE.clear()


def test_t11_prompt_versions_recorded_on_audio_path(client, fast_audio):
    """录音路径（流式字幕引擎）用带术语表的提示词：记下的是 PROMPT_VERSION_GLOSSARY"""
    from tests.test_audio_path import Capture, drive
    from tests.test_engine import talk
    from tests.test_iss144_146 import TermFake, _audio_job

    job_id = _audio_job(client)
    cap = Capture(client, job_id)
    cap.send(talk(3))
    drive(TermFake(lambda t: "译" + t, [], asr=lambda d: [{"start": 0.0, "end": min(d, 1.5), "text": "Nvidia makes chips."}]))
    with session_scope() as db:
        meta = db.scalars(select(SubtitleVersion.generation_metadata)).one()
    assert meta["prompt_version"] == T.PROMPT_VERSION_GLOSSARY and meta["prompt_versions"] == [T.PROMPT_VERSION_GLOSSARY]
