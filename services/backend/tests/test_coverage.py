"""覆盖情况（F10.1 3.1）：只在 domain/coverage.py 计算，资料库、详情、导出、共享门槛共用。"""

from vco.domain.coverage import GAP_MIN_MS, coverage, merge_ranges

MIN = 60_000


def test_merge_ranges():
    assert merge_ranges([(5, 9), (0, 3), (3, 4), (8, 12)]) == [(0, 4), (5, 12)]


def test_complete_uses_version_status_only():
    c = coverage(complete=True, processed=[(0, 10 * MIN)], total_ms=10 * MIN)
    assert (c.label, c.percent, c.gaps, c.blocks) == ("complete", 100, [], [(0, 10 * MIN)])


def test_percent_and_gaps_with_middle_and_end_holes():
    # 0–8:30、12:10–28:00 有，45:12 总长（原型 CS229 的样子）
    total = 2712_000
    c = coverage(complete=False, processed=[(0, 510_000), (730_000, 1680_000)], total_ms=total)
    assert c.label == "percent"
    assert c.processed_ms == 510_000 + 950_000
    assert c.percent == round(1460_000 * 100 / total)
    assert c.gaps == [(510_000, 730_000), (1680_000, total)]


def test_small_holes_are_bridged_not_reported():
    c = coverage(complete=False, processed=[(2_000, 100_000), (103_000, 200_000)], total_ms=204_000)
    assert c.gaps == []  # 开头 2 秒、中间 3 秒、结尾 4 秒都短于 5 秒
    assert c.blocks == [(0, 204_000)]
    assert c.processed_ms == 98_000 + 97_000  # 时长按实际处理过的算


def test_partial_never_shows_100_percent():
    c = coverage(complete=False, processed=[(0, 999_000)], total_ms=1_000_000)
    assert c.percent == 99 and c.label == "percent"


def test_unknown_total_reports_processed_only():
    c = coverage(complete=False, processed=[(0, 130_000)], total_ms=None)
    assert (c.label, c.percent, c.total_ms, c.processed_ms, c.gaps) == ("processed_only", None, None, 130_000, [])


def test_unknown_total_still_reports_inner_gaps():
    c = coverage(complete=False, processed=[(0, 60_000), (90_000, 130_000)], total_ms=None)
    assert c.gaps == [(60_000, 90_000)]


def test_time_full_with_untranslated_is_untranslated_or_stopped():
    full = [(0, 10 * MIN)]
    assert coverage(complete=False, processed=full, total_ms=10 * MIN, untranslated=3).label == "untranslated"
    assert coverage(complete=False, processed=full, total_ms=10 * MIN, untranslated=120, stopped=True).label == "stopped"


def test_running_untranslated_is_translating():
    # 任务进行中：没译文的句子只是还没翻译到（独立审查中 2，用户选 A）
    full = [(0, 10 * MIN)]
    assert coverage(complete=False, processed=full, total_ms=10 * MIN, untranslated=80, running=True).label == "translating"
    assert coverage(complete=False, processed=[(0, 5 * MIN)], total_ms=10 * MIN, running=True).label == "percent"  # 录音字幕照常显示百分比


def test_gaps_win_over_untranslated():
    c = coverage(complete=False, processed=[(0, 5 * MIN)], total_ms=10 * MIN, untranslated=2)
    assert c.label == "percent" and c.gaps == [(5 * MIN, 10 * MIN)]


def test_nothing_processed():
    c = coverage(complete=False, processed=[], total_ms=125_000)
    assert (c.percent, c.blocks, c.gaps) == (0, [], [(0, 125_000)])


def test_out_of_range_segments_are_clipped():
    c = coverage(complete=False, processed=[(-500, 30_000), (100_000, 140_000)], total_ms=120_000)
    assert c.processed_ms == 30_000 + 20_000
    assert c.gaps == [(30_000, 100_000)]


def test_silences_only_long_ones():
    c = coverage(complete=False, processed=[(0, 200_000)], silent=[(10_000, 30_000), (60_000, 140_000)], total_ms=300_000)
    assert c.silences == [(60_000, 140_000)]


def test_gap_threshold_boundary():
    c = coverage(complete=False, processed=[(0, 50_000), (50_000 + GAP_MIN_MS, 100_000)], total_ms=100_000)
    assert c.gaps == [(50_000, 50_000 + GAP_MIN_MS)]


def test_timeline_orders_cues_failed_gaps_and_silences():
    from vco.domain.coverage import Line, timeline

    c = coverage(complete=False, processed=[(0, 60_000), (60_000, 150_000), (300_000, 400_000)], silent=[(60_000, 100_000), (100_000, 102_000)], total_ms=500_000)
    cues = [Line("cue", 2_000, 4_000, "c1", "Hello", "你好"), Line("failed", 120_000, 122_000, "c2", "Bye"), Line("cue", 310_000, 312_000, "c3", "Again", "再次")]
    rows = timeline(cues, c)
    assert [(r.kind, r.start_ms, r.end_ms) for r in rows] == [
        ("cue", 2_000, 4_000),
        ("silent", 60_000, 102_000),  # 相接的没人说话合并后 42 秒 ≥ 30 秒
        ("failed", 120_000, 122_000),
        ("gap", 150_000, 300_000),
        ("cue", 310_000, 312_000),
        ("gap", 400_000, 500_000),
    ]


def test_timeline_thresholds_and_complete():
    from vco.domain.coverage import Line, timeline

    # 4.999 秒的缝、29.999 秒的没人说话都不出现；5 秒、30 秒出现
    c = coverage(complete=False, processed=[(0, 10_000), (14_999, 40_000), (45_000, 100_000)], silent=[(50_000, 79_999)], total_ms=100_000)
    assert [(r.kind, r.start_ms) for r in timeline([], c)] == [("gap", 40_000)]
    c = coverage(complete=False, processed=[(0, 100_000)], silent=[(50_000, 80_000)], total_ms=100_000)
    assert [r.kind for r in timeline([], c)] == ["silent"]
    # 完整：没有缺口
    c = coverage(complete=True, processed=[(0, 50_000)], total_ms=100_000)
    assert timeline([Line("cue", 0, 1, "a", "x", "y")], c)[0].kind == "cue" and len(timeline([], c)) == 0


def test_timeline_unknown_length_has_no_tail_gap():
    from vco.domain.coverage import timeline

    c = coverage(complete=False, processed=[(0, 60_000), (90_000, 130_000)], total_ms=None)
    assert [(r.kind, r.start_ms, r.end_ms) for r in timeline([], c)] == [("gap", 60_000, 90_000)]


def test_merge_ranges_gap_bridges_only_small_seams():
    """S3 修订 4：已识别时间合并时 gap 以内的缝算连着（同一帧按不同段的时间点换算可差 1 毫秒）；超过 gap 的真空隙仍分开（要送识别）"""
    from vco.domain.audio_rules import SEAM_MS, covered

    assert merge_ranges([(0, 5631), (5632, 8639)]) == [(0, 5631), (5632, 8639)]  # 默认不合并缝
    assert merge_ranges([(0, 5631), (5632, 8639)], gap=SEAM_MS) == [(0, 8639)]
    assert merge_ranges([(0, 1000), (1000 + SEAM_MS, 2000)], gap=SEAM_MS) == [(0, 2000)]
    assert merge_ranges([(0, 1000), (1000 + SEAM_MS + 10, 2000)], gap=SEAM_MS) == [(0, 1000), (1060, 2000)]  # 60 毫秒的空隙不合并
    assert not covered(merge_ranges([(0, 1000), (1060, 2000)], gap=SEAM_MS), 500, 1500)

