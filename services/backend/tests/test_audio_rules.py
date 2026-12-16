"""录音路径字幕规则的直接测试（M4.2，代码检查 A4）：不连数据库，只测 domain/audio_rules.py 的规则。
处理程序整体（读写数据库、调用服务）仍由 test_audio_path / test_engine / test_s2b_sources / test_f09_3 / test_f10_8 等覆盖。"""

from dataclasses import dataclass

from vco.domain import audio_rules as R
from vco.domain import translation as T

SR = R.SAMPLE_RATE
# 提前拿到的声音：帧号即视频时间（毫秒 × 16），不扣延迟
AHEAD = [{"f": 0, "m": 0, "r": 1, "l": 0}]


def f(ms: int) -> int:
    return ms * SR // 1000


def near(frame: int, ms: int) -> bool:
    """帧号换算成毫秒时四舍五入：第一个算作 ms 的帧比 ms × 16 早至多半毫秒（8 帧）"""
    return 0 <= f(ms) - frame <= SR // 2000


@dataclass
class Old:
    cue_id: str
    start_ms: int
    end_ms: int


# ---------------- 时间 ----------------


def test_time_conversion_and_ranges():
    live = [{"f": 1000, "m": 5000, "r": 1.0}, {"f": 1000 + SR, "m": 20_000, "r": 2.0}]
    assert R.media_ms(live, 1000) == 5000 - R.LATENCY_MS  # 边看边录扣 80 毫秒
    assert R.media_ms(live, 1000 + SR + SR // 2) == 21_000 - R.LATENCY_MS  # 2 倍速
    assert R.media_ms(AHEAD, f(12_000)) == 12_000  # 提前拿到的声音不扣
    assert near(R.frame_at(AHEAD, 3_000, 0, f(10_000)), 3_000)
    assert R.frame_at(AHEAD, 99_000, 0, f(10_000)) == f(10_000)  # 都早于目标：返回上限
    assert R.covered([(0, 5_000)], 1_000, 5_000) and not R.covered([(0, 5_000)], 1_000, 5_001)
    assert R.overlap_ms([(0, 1_000), (2_000, 3_000)], 500, 2_500) == 1_000


# ---------------- 切段窗口 ----------------


def test_jumped_over_after_long_seek():
    """往前拖过一大段（ISS-060）：这一段号里最早还没处理的部分早于“位置往前 60 秒”时，末尾不晚于“位置往前 2 秒”的段先跳过（S3 起按段判断，原 ahead_window）"""
    assert R.jumped_over(0, 97_000, 100_000)  # 最早的在 0 秒、拖到 100 秒：98 秒以前的段跳过
    assert R.jumped_over(0, 98_000, 100_000)
    assert not R.jumped_over(0, 98_001, 100_000)  # 跨过“往前 2 秒”的那一段要处理
    assert not R.jumped_over(40_000, 50_000, 100_000)  # 正好往前 60 秒：不算拖过
    assert not R.jumped_over(39_999 + 1, 50_000, 100_000)
    assert R.jumped_over(39_999, 50_000, 100_000)
    assert not R.jumped_over(0, 50_000, None)  # 不知道播放位置：不跳


# 什么时候把末尾也切下（原 test_live_window_*、test_ahead_window_fills_*、test_flush_*、test_still_waiting_*）：S3 起在插件切段器里，
# 见 apps/extension/src/segment/segmenter.test.ts


def test_defer_beyond_lead_limit():
    # 提前拿到的声音：只处理“当前位置往前 60 秒 ~ 超前上限”
    kw = dict(ahead=True, pos_ms=100_000, lead_limit_ms=130_000, newest=False)
    assert not R.defer(start_ms=100_000, **kw)
    assert not R.defer(start_ms=130_000, **kw) and R.defer(start_ms=130_001, **kw)
    assert not R.defer(start_ms=40_000, **kw) and R.defer(start_ms=39_999, **kw)
    assert not R.defer(ahead=True, start_ms=500_000, pos_ms=None, lead_limit_ms=None, newest=True)  # 不知道位置：不限
    # 边看边录：只限最新一段超过上限的
    assert R.defer(ahead=False, start_ms=130_001, pos_ms=100_000, lead_limit_ms=130_000, newest=True)
    assert not R.defer(ahead=False, start_ms=130_001, pos_ms=100_000, lead_limit_ms=130_000, newest=False)
    assert not R.defer(ahead=False, start_ms=None, pos_ms=100_000, lead_limit_ms=130_000, newest=True)  # 没有时间点
    assert not R.defer(ahead=False, start_ms=10_000, pos_ms=0, lead_limit_ms=30_000, newest=True)


# ---------------- 末尾切不切 ----------------


def test_covered_head():
    done = [(0, 12_000)]
    assert near(R.covered_head(done, AHEAD, f(10_000), f(20_000)), 12_000)
    assert R.covered_head(done, AHEAD, f(12_000), f(20_000)) is None  # 结束处不算已识别
    assert R.covered_head([(15_000, 18_000)], AHEAD, f(10_000), f(20_000)) is None  # 开头没识别过
    # 已识别部分超过这一块：整块已覆盖（返回上限）
    assert R.covered_head([(0, 50_000)], AHEAD, f(10_000), f(20_000)) == f(20_000)


def test_trim_tail_and_sliver():
    end, ms, sliver = R.trim_tail([(15_000, 30_000)], AHEAD, f(10_000), f(20_000))
    assert near(end, 15_000) and (ms, sliver) == (15_000, False)
    assert R.trim_tail([(10_900, 30_000)], AHEAD, f(10_000), f(20_000))[1:] == (10_900, True)  # 截剩不到 1 秒
    assert R.trim_tail([(11_000, 30_000)], AHEAD, f(10_000), f(20_000))[1:] == (11_000, False)  # 正好 1 秒仍送识别
    assert R.trim_tail([(25_000, 30_000)], AHEAD, f(10_000), f(20_000)) is None


def test_segment_status():
    done = [(0, 10_000)]
    assert R.segment_status(sliver=True, silent=False, start_ms=50_000, end_ms=51_000, done=done) == "covered"
    assert R.segment_status(sliver=False, silent=True, start_ms=1_000, end_ms=2_000, done=done) == "silent"  # 静音优先
    assert R.segment_status(sliver=False, silent=False, start_ms=1_000, end_ms=2_000, done=done) == "covered"  # 重看
    assert R.segment_status(sliver=False, silent=False, start_ms=9_000, end_ms=11_000, done=done) == "pending"  # 只有一部分识别过
    assert R.segment_status(sliver=False, silent=False, start_ms=None, end_ms=None, done=done) == "pending"


# ---------------- 句子说完了没有 ----------------


def _groups(*texts: str, step_ms: int = 5_000) -> list[T.Sentence]:
    cues = [T.Cue(f"a0.{i}", i * step_ms, i * step_ms + 4_000, t) for i, t in enumerate(texts)]
    return T.group_sentences(cues)


def test_settled():
    assert R.is_settled(ended=True, older_epoch=False, pending_audio=3, unsegmented=3, quiet=False)
    assert R.is_settled(ended=False, older_epoch=True, pending_audio=3, unsegmented=3, quiet=False)
    assert R.is_settled(ended=False, older_epoch=False, pending_audio=0, unsegmented=0, quiet=True)
    assert not R.is_settled(ended=False, older_epoch=False, pending_audio=1, unsegmented=0, quiet=True)  # 还有待识别的声音
    assert not R.is_settled(ended=False, older_epoch=False, pending_audio=0, unsegmented=1, quiet=True)  # 还有没切的声音
    assert not R.is_settled(ended=False, older_epoch=False, pending_audio=0, unsegmented=0, quiet=False)


def test_ready_groups_last_sentence_rule():
    g = _groups("First one.", "and then the second")
    assert len(g) == 2
    assert R.ready_groups(g, settled=False) == g[:1]  # 最后一句没有句末标点：等
    assert R.ready_groups(g, settled=True) == g  # 这一段已安定：算说完
    g2 = _groups("First one.", "Second one.")
    assert R.ready_groups(g2, settled=False) == g2  # 以句末标点结束：算说完
    assert R.ready_groups([], settled=True) == []
    g3 = _groups("we went home", "then it rained", step_ms=10_000)  # 中间停顿很长：两句
    assert len(g3) == 2 and R.ready_groups(g3, settled=False) == g3[:1]  # 不是最后一句：后面已有下一句，算说完


# ---------------- 保存识别结果 ----------------


def test_cue_span():
    live = [{"f": 0, "m": 10_000, "r": 1.0}]
    assert R.cue_span(live, SR, 0.5, 2.0) == (SR + SR // 2, 11_500 - R.LATENCY_MS, 13_000 - R.LATENCY_MS)
    _, m0, m1 = R.cue_span(live, 0, 1.0, 1.05)
    assert m1 - m0 == R.MIN_CUE_MS  # 太短：补到 0.2 秒


def test_place_cue():
    olds = [Old("a1.0", 10_000, 14_000), Old("a1.1", 14_000, 18_000)]
    assert R.place_cue(30_000, 34_000, olds, set()) == (True, [])  # 不重叠：新增
    assert R.place_cue(10_100, 13_900, olds, set()) == (False, [])  # 重看：大部分已有，不重复
    assert R.place_cue(10_000, 18_000, olds, {"a1.1"}) == (False, [])  # 碰到你改过的行：不动（F10.8）
    assert R.place_cue(9_000, 18_000, olds, {"a1.1"}) == (False, [])  # 即使新句更完整，也不替换你改过的行
    # 明显更完整（ISS-046）：替换被它大部分盖住的旧片段
    add, gone = R.place_cue(9_000, 18_000, olds, set())
    assert add and [o.cue_id for o in gone] == ["a1.0", "a1.1"]
    # 只是结尾更完整（多出 1 秒）：同样替换
    add, gone = R.place_cue(10_000, 15_000, [Old("a1.0", 10_000, 14_000)], set())
    assert add and [o.cue_id for o in gone] == ["a1.0"]
    # 更完整，但只盖住旧片段的一小部分：保留那段旧片段
    add, gone = R.place_cue(5_000, 11_000, olds, set())
    assert add and gone == []
    # 只有一小部分已有、也不更完整：新增
    assert R.place_cue(12_400, 14_100, [Old("b.0", 12_000, 12_500), Old("b.1", 14_000, 14_500)], set()) == (True, [])


def test_vote_language_by_spoken_time():
    t, best = R.vote_language(None, "English", [(0.0, 2.0)])
    assert t == {"english": 2000} and best == "english"
    t, best = R.vote_language({"english": 2000}, "German", [(0.0, 0.5)])  # 偶尔误认：说话时间少的不胜出（ISS-065）
    assert t == {"english": 2000, "german": 500} and best == "english"
    t, best = R.vote_language({"english": 2000}, "German", [(1.0, 1.0)])  # 没有说话时长：不累计
    assert t is None and best == "english"
    assert R.vote_language(None, "ja", []) == (None, "ja")


# ---------------- 完成 ----------------


def test_whole_covered():
    assert R.whole_covered([(0, 60_000)], 60_000, None)
    assert R.whole_covered([(2_900, 30_000), (33_000, 57_100)], 60_000, 59_000)  # 首尾各差不到 3 秒、中间小空隙
    assert R.whole_covered([(3_000, 60_000)], 60_000, None) and not R.whole_covered([(3_001, 60_000)], 60_000, None)  # 开头 3 秒以内
    assert R.whole_covered([(0, 57_000)], 60_000, None) and not R.whole_covered([(0, 56_999)], 60_000, None)  # 结尾 3 秒以内
    assert R.whole_covered([(0, 30_000), (33_000, 60_000)], 60_000, None)  # 中间 3 秒以内的空隙
    assert not R.whole_covered([(0, 30_000), (33_001, 60_000)], 60_000, None)
    assert not R.whole_covered([(0, 20_000), (22_000, 40_000), (43_001, 60_000)], 60_000, None)  # 任何一处空隙超过 3 秒都不算
    assert R.whole_covered([(0, 40_000), (10_000, 20_000), (25_000, 60_000)], 60_000, None)  # 重叠的段（重看、循环播放）先合并再看空隙
    assert R.whole_covered([(25_000, 60_000), (10_000, 20_000), (0, 40_000)], 60_000, None)  # 顺序打乱结果不变
    assert not R.whole_covered([(0, 60_000)], 60_000, 62_001)  # 播放位置超过视频长度 2 秒以上：长度不可信
    assert R.whole_covered([(0, 60_000)], 60_000, 62_000)
    assert not R.whole_covered([(0, 60_000)], None, None) and not R.whole_covered([(0, 60_000)], 0, None)
    assert not R.whole_covered([], 60_000, None)
