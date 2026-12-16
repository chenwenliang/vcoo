"""F10.3 导出 TXT / 双语 SRT：文件规则逐字核对（domain/export.py）、接口（权限、零句、进行中、缺口与详情一致、三语）、
与网站语言包相同的几句一致、SRT 能被标准解析规则读出。"""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest
import srt

from tests.conftest import login, new_client
from tests.test_library import _seed, _uid
from vco.db import session_scope
from vco.domain import export as E
from vco.domain.coverage import Line, coverage, timeline
from vco.models import LibraryItem, SubtitleVersion, Video

I18N = Path(__file__).resolve().parents[3] / "packages" / "i18n" / "src"


def _info(**kw) -> E.ExportInfo:
    base = dict(title="How Cache Works", link="https://www.youtube.com/watch?v=zF4VMombo7U", platform_video_id="zF4VMombo7U", source_language="en", target_language="zh-Hans", domain_id="computing", domain_custom_text=None, total_cues=3, running=False)
    base.update(kw)
    return E.ExportInfo(**base)


def _partial():
    cov = coverage(complete=False, processed=[(0, 60_000), (100_000, 150_000)], silent=[(20_000, 55_000)], total_ms=150_000, untranslated=1)
    cues = [Line("cue", 12_300, 15_800, "c0", "A cache avoids repeated requests.", "缓存可以避免重复请求。"), Line("failed", 110_000, 112_500, "c1", "Second line", "")]
    return timeline(cues, cov), cov


# ---------------- 文件规则 ----------------


def test_srt_exact():
    lines, cov = _partial()
    assert E.to_srt(lines, cov.total_ms) == "1\n00:00:12,300 --> 00:00:15,800\nA cache avoids repeated requests.\n缓存可以避免重复请求。\n\n2\n00:01:50,000 --> 00:01:52,500\nSecond line\n"


def test_txt_exact_partial():
    lines, cov = _partial()
    assert E.to_txt(lines, cov, _info(), "zh") == (
        "标题：How Cache Works\n"
        "链接：https://www.youtube.com/watch?v=zF4VMombo7U\n"
        "语言：en → zh-Hans\n"
        "领域：计算机\n"
        "状态：部分完成 · 缺：00:01:00.000–00:01:40.000、1 句翻译没成功\n"
        "\n"
        "[00:00:12.300 --> 00:00:15.800]\n原文：A cache avoids repeated requests.\n译文：缓存可以避免重复请求。\n"
        "\n"
        "[00:01:00.000 --> 00:01:40.000]\n这部分还没有字幕\n"
        "\n"
        "[00:01:50.000 --> 00:01:52.500]\n原文：Second line\n译文：（翻译没成功）\n"
    )


def test_txt_complete_en_ja_and_custom_domain():
    cov = coverage(complete=True, processed=[(0, 10_000)], total_ms=10_000)
    lines = timeline([Line("cue", 0, 2_000, "c0", "Hi", "嗨")], cov)
    en = E.to_txt(lines, cov, _info(domain_id="custom", domain_custom_text="Rugby"), "en")
    assert en.startswith("Title: How Cache Works\nLink: https://www.youtube.com/watch?v=zF4VMombo7U\nLanguages: en → zh-Hans\nDomain: Rugby\nStatus: Complete\n\n[00:00:00.000 --> 00:00:02.000]\nOriginal: Hi\nTranslation: 嗨\n")
    ja = E.to_txt(lines, cov, _info(), "ja")
    assert "タイトル：How Cache Works" in ja and "分野：コンピューター" in ja and "状態：完全" in ja and "訳文：嗨" in ja


def test_status_variants():
    i = _info()
    stopped = coverage(complete=False, processed=[(0, 100_000)], total_ms=100_000, untranslated=2, stopped=True)
    assert E.status_text("zh", stopped, _info(stopped=True)) == "部分完成 · 2 句还没翻译（中途停止过）"
    running = coverage(complete=False, processed=[(0, 100_000)], total_ms=100_000, untranslated=2, running=True)
    assert E.status_text("zh", running, _info(total_cues=5, running=True)) == "部分完成 · 正在翻译 · 已翻译 3 / 5 句"
    failed = coverage(complete=False, processed=[(0, 100_000)], total_ms=100_000, untranslated=1)
    assert E.status_text("en", failed, i) == "Partial · Not translated: 1"
    unknown = coverage(complete=False, processed=[(0, 130_000)], total_ms=None)
    assert E.status_text("zh", unknown, i) == "部分完成 · 已有 02:10"


def test_silence_not_written_and_end_clipped_to_duration():
    cov = coverage(complete=False, processed=[(0, 100_000)], silent=[(10_000, 60_000)], total_ms=100_000)
    lines = timeline([Line("cue", 98_000, 103_000, "c0", "end", "尾")], cov)
    assert any(r.kind == "silent" for r in lines)
    txt = E.to_txt(lines, cov, _info(), "zh")
    assert "没有人说话" not in txt and "00:00:10.000" not in txt
    assert "00:01:38,000 --> 00:01:40,000" in E.to_srt(lines, cov.total_ms)


def test_srt_text_edge_cases_and_sorting():
    cov = coverage(complete=True, processed=[(0, 9_000_000)], total_ms=9_000_000)
    cues = [
        Line("cue", 3_725_042, 3_727_000, "c2", "late --> arrow <b>&amp;</b>", "后面"),
        Line("cue", 0, 1_000, "c0", "line one\r\n\r\nline two  ", "第一行\n\n第二行"),
        Line("cue", 5_000, 6_000, "c1", "", ""),
    ]
    out = E.to_srt(timeline(cues, cov), cov.total_ms)
    assert out == "1\n00:00:00,000 --> 00:00:01,000\nline one\nline two\n第一行\n第二行\n\n2\n01:02:05,042 --> 01:02:07,000\nlate --> arrow <b>&amp;</b>\n后面\n"
    _parse_srt(out)


def _parse_srt(text: str) -> list[tuple[int, str, str, str]]:
    """按 SRT 标准规则读出每一条（编号、开始、结束、文字）：空行分条，第二行是时间"""
    out = []
    stamp = re.compile(r"^(\d{2}):(\d{2}):(\d{2}),(\d{3}) --> (\d{2}):(\d{2}):(\d{2}),(\d{3})$")
    for n, block in enumerate(text.strip("\n").split("\n\n"), start=1):
        rows = block.split("\n")
        assert rows[0] == str(n), block
        m = stamp.match(rows[1])
        assert m, block
        g = [int(x) for x in m.groups()]
        a = ((g[0] * 60 + g[1]) * 60 + g[2]) * 1000 + g[3]
        b = ((g[4] * 60 + g[5]) * 60 + g[6]) * 1000 + g[7]
        assert 0 <= a < b, block
        assert len(rows) >= 3 and all(rows[2:]), block
        out.append((n, rows[1], rows[2], "\n".join(rows[3:])))
    # 再用开源的 SRT 解析库（srt）读一遍：条数、时间、文字都一致（Plan 第六节）
    subs = list(srt.parse(text))
    assert len(subs) == len(out)
    for sub, (n, stamp, *_rest) in zip(subs, out):
        assert sub.index == n and srt.timedelta_to_srt_timestamp(sub.start) + " --> " + srt.timedelta_to_srt_timestamp(sub.end) == stamp
        assert sub.start < sub.end
    return out


def test_srt_skips_invalid_times_txt_keeps_them():
    """产品基线 5.3：0 ≤ 开始 < 结束 ≤ 总长（独立审查中 2）"""
    cov = coverage(complete=True, processed=[(0, 10_000)], total_ms=10_000)
    cues = [Line("cue", 1_000, 2_000, "c0", "ok", "好"), Line("cue", 5_000, 4_000, "c1", "back", "倒"), Line("cue", 9_000, 9_000, "c2", "zero", "零"), Line("cue", 10_000, 12_000, "c3", "after", "后")]
    lines = timeline(cues, cov)
    out = E.to_srt(lines, cov.total_ms)
    assert out == "1\n00:00:01,000 --> 00:00:02,000\nok\n好\n"
    _parse_srt(out)
    assert "原文：back" in E.to_txt(lines, cov, _info(), "zh")


def test_status_stopped_with_gaps_and_percent_without_gaps():
    gaps = coverage(complete=False, processed=[(0, 60_000)], total_ms=120_000, untranslated=2, stopped=True)
    assert E.status_text("zh", gaps, _info(stopped=True)) == "部分完成 · 缺：00:01:00.000–00:02:00.000、2 句还没翻译（中途停止过）"
    unknown = coverage(complete=False, processed=[(0, 60_000)], total_ms=None, untranslated=1, stopped=True)
    assert E.status_text("zh", unknown, _info(stopped=True)) == "部分完成 · 1 句还没翻译（中途停止过）"
    full_not_done = coverage(complete=False, processed=[(0, 100_000)], total_ms=100_000)
    assert full_not_done.label == "percent" and not full_not_done.gaps
    assert E.status_text("zh", full_not_done, _info()) == "部分完成 · 已有 99%（01:40 / 01:40）"
    assert E.status_text("en", full_not_done, _info()) == "Partial · 99% done (01:40 / 01:40)"


def test_empty_text_not_exportable_and_empty_custom_domain():
    cov = coverage(complete=True, processed=[(0, 10_000)], total_ms=10_000)
    assert not E.exportable(timeline([Line("cue", 0, 1_000, "c0", "  ", " ")], cov))
    assert E.exportable(timeline([Line("failed", 0, 1_000, "c0", "x", "")], cov))
    txt = E.to_txt(timeline([Line("cue", 0, 1_000, "c0", "a", "甲")], cov), cov, _info(domain_id="custom", domain_custom_text="  "), "zh")
    assert "领域：自定义\n" in txt


def test_file_names():
    assert E.file_name(_info(), True, "srt") == "How-Cache-Works.zF4VMombo7U.zh-Hans.srt"
    assert E.file_name(_info(), False, "txt") == "How-Cache-Works.zF4VMombo7U.zh-Hans.partial.txt"
    weird = E.file_name(_info(title='a/b\\c:d*e?"<>| 🎬 ..', platform_video_id="2107850292305818006"), False, "srt")
    assert weird == "a-b-c-d-e.2107850292305818006.zh-Hans.partial.srt"
    long = E.file_name(_info(title="缓存" * 60), True, "srt")
    assert long == "缓存" * 24 + ".zF4VMombo7U.zh-Hans.srt"
    assert E.file_name(_info(title="🎬🎬"), True, "srt") == "subtitles.zF4VMombo7U.zh-Hans.srt"
    # 视频编号保留首尾的 - / _（独立审查低 8）；Windows 保留名前加 _
    assert E.file_name(_info(platform_video_id="-abcDEF12_"), True, "srt") == "How-Cache-Works.-abcDEF12_.zh-Hans.srt"
    assert E.file_name(_info(title="CON"), True, "srt") == "_CON.zF4VMombo7U.zh-Hans.srt"
    assert E.file_name(_info(title="com1"), True, "txt") == "_com1.zF4VMombo7U.zh-Hans.txt"


def test_texts_match_web_language_pack():
    """后台与网站都有的几句（占位、覆盖说法、领域名）必须一字不差"""
    for lang in ("zh", "en", "ja"):
        pack = json.loads((I18N / f"{lang}.json").read_text())
        for key, val in E.TEXT[lang].items():
            if key in pack:
                assert pack[key] == val, (lang, key)
        for key in ("det.gap", "cov.complete", "cov.unknown", "cov.failedOnly", "cov.stopped", "cov.translating", "domain.computing"):
            assert key in pack, (lang, key)


# ---------------- 接口 ----------------


def _exp(client, item, fmt="srt", lang="zh"):
    return client.get(f"/api/v1/library/{item}/export", params={"format": fmt, "lang": lang})


def test_requires_login(client):
    assert _exp(client, "lib_x").status_code == 401


def test_partial_export_gaps_match_detail(client):
    login(client)
    me = _uid(client)
    item, _ = _seed(me, title="Lecture: part/1", duration=500_000, segs=[(0, 60_000, "done"), (60_000, 100_000, "silent"), (100_000, 150_000, "done"), (300_000, 400_000, "done")], cues=[(2_000, "Hello", "你好"), (110_000, "Middle", "中间"), (310_000, "Late", "后面")])
    gaps = client.get(f"/api/v1/library/{item}").json()["coverage"]["gaps"]
    assert gaps == [[150_000, 300_000], [400_000, 500_000]]
    srt = _exp(client, item).json()
    assert srt["complete"] is False and srt["format"] == "srt"
    with session_scope() as db:
        pvid = db.get(Video, db.get(LibraryItem, item).video_id).platform_video_id
    assert srt["file_name"] == f"Lecture-part-1.{pvid}.zh-Hans.partial.srt"
    assert [x[2:] for x in _parse_srt(srt["content"])] == [("Hello", "你好"), ("Middle", "中间"), ("Late", "后面")]
    txt = _exp(client, item, "txt").json()["content"]
    assert "状态：部分完成 · 缺：00:02:30.000–00:05:00.000、00:06:40.000–00:08:20.000" in txt
    assert txt.count("这部分还没有字幕") == len(gaps)
    assert "[00:02:30.000 --> 00:05:00.000]\n这部分还没有字幕" in txt


def test_human_failed_lines_and_languages(client):
    login(client)
    me = _uid(client)
    item, _ = _seed(me, kind="human_caption", duration=844_000, cues=[(0, "Hi", "嗨")], untranslated=1, job_status="partial", domain="news")
    srt = _exp(client, item).json()["content"]
    assert srt.endswith("2\n00:08:20,000 --> 00:08:22,000\nuntranslated 0\n")
    en = _exp(client, item, "txt", "en").json()["content"]
    assert "Status: Partial · Not translated: 1" in en and "Translation: (translation failed)" in en and "Domain: News" in en
    ja = _exp(client, item, "txt", "ja").json()["content"]
    assert "（翻訳に失敗）" in ja


def test_complete_file_name_and_status(client):
    login(client)
    me = _uid(client)
    item, _ = _seed(me, status="complete", duration=60_000, segs=[(0, 60_000, "done")], cues=[(0, "a", "甲")], job_status="completed")
    out = _exp(client, item, "txt").json()
    assert out["complete"] is True and ".partial" not in out["file_name"] and "状态：完整\n" in out["content"]


def test_source_language_rules(client):
    login(client)
    me = _uid(client)
    item, ver = _seed(me, status="complete", duration=60_000, segs=[(0, 60_000, "done")], cues=[(0, "a", "甲")], job_status="completed", source="und")
    assert "语言：auto → zh-Hans" in _exp(client, item, "txt").json()["content"]
    with session_scope() as db:
        db.get(SubtitleVersion, ver).generation_metadata = {"asr_language": "ja"}
    assert "语言：ja → zh-Hans" in _exp(client, item, "txt").json()["content"]
    with session_scope() as db:
        db.get(LibraryItem, item).source_language_override = "ko"
    assert "语言：ko → zh-Hans" in _exp(client, item, "txt").json()["content"]


def test_running_job_exports_finalized_only(client):
    login(client)
    me = _uid(client)
    item, _ = _seed(me, kind="human_caption", status="in_progress", duration=844_000, cues=[(0, "Hi", "嗨")], untranslated=3, job_status="running")
    out = _exp(client, item, "txt").json()
    assert out["complete"] is False and ".partial." in out["file_name"]
    assert "状态：部分完成 · 正在翻译 · 已翻译 1 / 4 句" in out["content"] and "untranslated" not in out["content"]


def test_export_carries_coverage_and_entry_exportable(client):
    login(client)
    me = _uid(client)
    item, _ = _seed(me, duration=500_000, segs=[(0, 60_000, "done")], cues=[(0, "a", "甲")])
    out = _exp(client, item).json()
    detail = client.get(f"/api/v1/library/{item}").json()
    assert out["coverage"] == detail["coverage"] and detail["exportable"] is True
    # 任务刚开始：只有原文、没有定稿的译文 → 不可导出，与接口一致（独立审查低 7）
    run, _ = _seed(me, kind="human_caption", status="in_progress", cues=[(0, "only source", None)], job_status="running", age=1)
    assert client.get(f"/api/v1/library/{run}").json()["exportable"] is False
    assert _exp(client, run).status_code == 409
    # 停止后：原文按“翻译没成功”可导出
    stop, _ = _seed(me, kind="human_caption", cues=[(0, "only source", None)], job_status="cancelled", age=2)
    assert client.get(f"/api/v1/library/{stop}").json()["exportable"] is True
    body = _exp(client, stop, "txt").json()["content"]
    assert "1 句还没翻译（中途停止过）" in body
    empty, _ = _seed(me, duration=60_000, segs=[], job_status="failed", age=3)
    assert client.get(f"/api/v1/library/{empty}").json()["exportable"] is False


def test_unknown_total_only_middle_gaps(client):
    login(client)
    me = _uid(client)
    item, _ = _seed(me, duration=None, segs=[(0, 60_000, "done"), (90_000, 130_000, "done")], cues=[(0, "a", "甲"), (100_000, "b", "乙")])
    txt = _exp(client, item, "txt").json()["content"]
    assert "状态：部分完成 · 缺：00:01:00.000–00:01:30.000\n" in txt and txt.count("这部分还没有字幕") == 1


def test_zero_cues_nothing_to_export(client):
    login(client)
    me = _uid(client)
    item, _ = _seed(me, duration=60_000, segs=[], job_status="failed")
    for fmt in ("srt", "txt"):
        r = _exp(client, item, fmt)
        assert r.status_code == 409 and r.json()["code"] == "library.nothing_to_export"


def test_only_own_items_same_not_found(client, app):
    login(client)
    other = new_client(app)
    login(other, "other@example.com")
    theirs, _ = _seed(_uid(other), title="Theirs", cues=[(0, "secret", "秘密")], segs=[(0, 10_000, "done")])
    for bad in (theirs, "lib_doesnotexist", "x" * 200):
        r = _exp(client, bad)
        assert r.status_code == 404 and r.json()["code"] == "not_found" and "秘密" not in r.text


@pytest.mark.parametrize("params", [{"format": "vtt"}, {"lang": "fr"}])
def test_invalid_params(client, params):
    login(client)
    item, _ = _seed(_uid(client), cues=[(0, "a", "甲")], segs=[(0, 10_000, "done")])
    r = client.get(f"/api/v1/library/{item}/export", params=params)
    assert r.status_code == 422 and r.json()["code"] == "request.invalid"
