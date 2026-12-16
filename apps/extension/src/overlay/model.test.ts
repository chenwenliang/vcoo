import { describe, expect, it, vi } from 'vitest';
import type { CueEvent } from '@vco/contracts';
import fixture from '../../../../tests/fixtures/sentence-groups.json';
import heights from '../../../../tests/fixtures/overlay-height.json';
import { activeAt, clampPosition, CueStore, cueView, DEFAULT_STYLE, LateQueue, LATE_MIN_SHOW_MS, defaultPosition, focusGrowDelta, focusPosition, focusScrollDelta, focusWidth, USER_SCROLL_QUIET_MS, playerOnScreen, fromAccount, fromRatio, groupSentences, inMissing, needsSpace, overlayWidth, parseOffset, sanitizeStyle, savedStatusKey, sortCues, SourceIndex, statusKey, Throttle, toAccount, toRatio, type SourceCue, clampHeight, DEFAULT_LINES, defaultHeight, fitFont, FIT_SLACK_PX, heightMode, heldView, HOLD_GAP_MS, KEY_STEP_PX, MAX_GAP_MS, MAX_HEIGHT_RATIO, maxHeight, MIN_FONT, minHeight, sanitizeHeights, scaledHeight, textHeight } from './model';

const cue = (id: string, start: number, end: number, target = `译${id}`, revision = 1, finalized = true, sentence: string | null = id): CueEvent => ({
  schema_version: 1,
  job_id: 'job_1',
  version_id: 'sub_1',
  cue_id: id,
  revision,
  epoch: 0,
  start_ms: start,
  end_ms: end,
  source_text: `src ${id}`,
  target_text: target,
  finalized,
  sentence_id: sentence,
});

const store = (cues: CueEvent[]) => {
  const s = new CueStore();
  s.reset(cues);
  return s;
};
const srcIndex = (cues: SourceCue[]) => new SourceIndex(cues);
const NONE = srcIndex([]);
const curText = (v: ReturnType<typeof cueView>, key: 'source' | 'target') => (v.kind === 'translated' ? v[key].find((x) => x.cur)?.text : v.kind !== 'none' && v.kind !== 'gap' && key === 'source' ? v.source.find((x) => x.cur)?.text : undefined);

describe('按时间选当前句（开始 ≤ 时间 + 偏移 < 结束）', () => {
  const list = sortCues([cue('c2', 2000, 4000), cue('c1', 0, 2000), cue('c3', 5000, 6000)]);
  it('边界：开始时刻显示、结束时刻不显示', () => {
    expect(activeAt(list, 0)?.cue_id).toBe('c1');
    expect(activeAt(list, 1999)?.cue_id).toBe('c1');
    expect(activeAt(list, 2000)?.cue_id).toBe('c2');
    expect(activeAt(list, 4000)).toBeNull(); // 间隙
    expect(activeAt(list, 5999)?.cue_id).toBe('c3');
    expect(activeAt(list, 6000)).toBeNull();
    expect(activeAt(list, -1)).toBeNull();
    expect(activeAt([], 10)).toBeNull();
  });
  it('重叠：取开始最晚且仍覆盖的一句；前一句更长时仍能找到', () => {
    const o = sortCues([cue('long', 0, 10_000), cue('short', 1000, 2000)]);
    expect(activeAt(o, 1500)?.cue_id).toBe('short');
    expect(activeAt(o, 5000)?.cue_id).toBe('long');
  });
  it('偏移：正偏移提前显示后面的句子', () => {
    expect(curText(cueView(store(list), NONE, 'running', 1500, 1000), 'target')).toBe('译c2');
    expect(curText(cueView(store(list), NONE, 'running', 2500, -1000), 'target')).toBe('译c1');
  });
});

describe('Q1 选 1：译文未到 / 失败时先显示原文（整句）', () => {
  const tr = store([cue('c1', 0, 2000)]);
  const src = srcIndex([
    { start_ms: 0, end_ms: 2000, text: 'Hello.' },
    { start_ms: 2000, end_ms: 4000, text: 'World is' },
    { start_ms: 4000, end_ms: 6000, text: 'big.' },
  ]);
  const seg = (texts: string[], cur: number) => texts.map((text, i) => ({ text, cur: i === cur }));
  it('运行中：整句原文（当前行标出）', () => expect(cueView(tr, src, 'running', 2500, 0)).toEqual({ kind: 'pending', source: seg(['World is', 'big.'], 0) }));
  it('部分完成 / 失败：没有翻译成功', () => {
    expect(cueView(tr, src, 'partial', 4500, 0)).toEqual({ kind: 'failed', source: seg(['World is', 'big.'], 1) });
    expect(cueView(tr, src, 'failed', 2500, 0).kind).toBe('failed');
  });
  it('已停止：只显示原文', () => expect(cueView(tr, src, 'cancelled', 2500, 0).kind).toBe('stopped'));
  it('已有译文优先；拆行后译文为空的行仍算已翻译', () => {
    expect(curText(cueView(tr, src, 'running', 500, 0), 'target')).toBe('译c1');
    const empty = store([cue('c2', 2000, 4000, '')]);
    expect(cueView(empty, src, 'completed', 2500, 0)).toMatchObject({ kind: 'translated', target: [{ text: '', cur: true }] });
  });
  it('没有原文也没有译文：不显示', () => expect(cueView(store([]), NONE, 'running', 100, 0)).toEqual({ kind: 'none' }));
});

describe('F08.1-v2 整句显示（按句子编号）', () => {
  const lines = [cue('c1', 0, 3000, '所以我们确实有食物，', 1, true, 'c1'), cue('c2', 3000, 5000, '之后好好吃，', 1, true, 'c1'), cue('c3', 5000, 8000, '聊聊明天的计划。', 1, true, 'c1'), cue('c4', 8500, 9500, '好。', 1, true, 'c4')];
  it('一句多行：整句各段都在，当前行随时间移动', () => {
    const s = store(lines);
    const a = cueView(s, NONE, 'completed', 1000, 0);
    expect(a).toEqual({ kind: 'translated', source: lines.slice(0, 3).map((c, i) => ({ text: c.source_text, cur: i === 0 })), target: lines.slice(0, 3).map((c, i) => ({ text: c.target_text, cur: i === 0 })) });
    const b = cueView(s, NONE, 'completed', 6000, 0);
    expect(b.kind === 'translated' && b.target.map((x) => x.cur)).toEqual([false, false, true]);
  });
  it('一行一句：只有一段', () => {
    const v = cueView(store(lines), NONE, 'completed', 9000, 0);
    expect(v.kind === 'translated' && v.target).toEqual([{ text: '好。', cur: true }]);
  });
  it('没有句子编号的旧数据：只显示当前行', () => {
    const v = cueView(store([cue('c1', 0, 1000, 'a', 1, true, null), cue('c2', 1000, 2000, 'b', 1, true, null)]), NONE, 'completed', 1500, 0);
    expect(v.kind === 'translated' && v.target).toEqual([{ text: 'b', cur: true }]);
  });
  it('推送乱序：同句的行分批到达，已到的先显示，其余到达后补齐', () => {
    const s = store([lines[2]]);
    let v = cueView(s, NONE, 'running', 6000, 0);
    expect(v.kind === 'translated' && v.target.length).toBe(1);
    s.merge(lines[0]);
    s.merge(lines[1]);
    v = cueView(s, NONE, 'running', 6000, 0);
    expect(v.kind === 'translated' && v.target.map((x) => x.text)).toEqual(['所以我们确实有食物，', '之后好好吃，', '聊聊明天的计划。']);
  });
  it('段间空格：中日韩文字与全角标点之间不加，其他加', () => {
    expect(needsSpace('食物，', '之后')).toBe(false);
    expect(needsSpace('私は', 'ここに')).toBe(false);
    expect(needsSpace('make sure we', 'eat it')).toBe(true);
    expect(needsSpace('Google', '的模型')).toBe(true);
    expect(needsSpace('', 'x')).toBe(false);
  });
  it('C3（R-P2-4）：韩文按空格分词，两行之间加空格；中日文照旧直接相连', () => {
    expect(needsSpace('안녕하세요', '여러분')).toBe(true);
    expect(needsSpace('私は', 'ここに')).toBe(false);
    expect(needsSpace('食物，', '之后')).toBe(false);
  });
  it('ISS-036 ②：中文弯引号、破折号、省略号两侧都是中日韩文字时不加空格；英文里照常加', () => {
    expect(needsSpace('他说：', '“我们走吧。”')).toBe(false);
    expect(needsSpace('“我们走吧。”', '他说')).toBe(false);
    expect(needsSpace('我们等了很久……', '终于到了')).toBe(false);
    expect(needsSpace('这不是结束——', '而是开始')).toBe(false);
    expect(needsSpace('他说‘好’', '然后走了')).toBe(false);
    expect(needsSpace('他喊道——', '“快跑”')).toBe(false);
    expect(needsSpace('He said…', '“Hello”')).toBe(true);
    expect(needsSpace('“Stop”', 'she said')).toBe(true);
    expect(needsSpace('wait—', 'what')).toBe(true);
    expect(needsSpace('他说——', 'Hello')).toBe(true);
    expect(needsSpace('Google…', '的模型')).toBe(true);
    expect(needsSpace('……', '……')).toBe(true); // 两边都只有标点：按原规则（不是中日韩文字）加
  });
  it('原文合句规则（ISS-033：句末标点、停顿 > 1.5 秒；满 4 行 / 超过 15 秒时逗号处断开；满 4 行 / 超过 25 秒时最后一个逗号或停顿最长处断开）', () => {
    const c = (a: number, b: number, text: string) => ({ start_ms: a, end_ms: b, text });
    const g = groupSentences([c(0, 1000, 'one'), c(1000, 2000, 'two.'), c(2000, 3000, 'three'), c(5000, 6000, 'four'), c(6000, 7000, 'a'), c(7000, 8000, 'b'), c(8000, 9000, 'c'), c(9000, 10000, 'd'), c(10000, 26000, 'long')]);
    expect(g.map((x) => x.map((y) => y.text))).toEqual([['one', 'two.'], ['three'], ['four', 'a', 'b', 'c'], ['d', 'long']]);
    const hard = groupSentences([c(0, 7000, 'a,'), c(7000, 14000, 'b'), c(14000, 21000, 'c'), c(21000, 27000, 'd')]);
    expect(hard.map((x) => x.map((y) => y.text))).toEqual([['a,'], ['b', 'c', 'd']]);
  });
  it('与后台规则一致：核对同一份对照用例（tests/fixtures/sentence-groups.json，由后台规则生成）', () => {
    for (const k of fixture as { cues: (SourceCue & { cue_id: string })[]; groups: string[][] }[]) {
      expect(groupSentences(k.cues).map((g) => g.map((x) => x.cue_id))).toEqual(k.groups);
    }
  });
});

describe('专注模式位置（F08.1-v2 第八节）', () => {
  const vp = { width: 1280, height: 900 };
  const x = { left: 357, top: 320, width: 300, height: 533 }; // X 竖屏视频
  it('宽度不窄于播放器、最宽 560、不超出窗口', () => {
    expect(focusWidth(x, 1280)).toBe(560);
    expect(focusWidth({ ...x, width: 880 }, 1280)).toBe(880);
    expect(focusWidth(x, 400)).toBe(384);
  });
  it('浮窗在视频正下方、水平居中（不夹回视频内）', () => {
    expect(focusPosition(x, { width: 560 }, 1280)).toEqual({ x: 227, y: 861 });
    expect(focusPosition({ ...x, left: 10 }, { width: 560 }, 1280).x).toBe(8);
  });
  it('进入时滚动：放得下时让字幕完整露出；放不下时优先字幕完整可见', () => {
    expect(focusScrollDelta(x, 220, vp.height)).toBe(320 + 533 + 8 + 220 + 8 - 900); // 向下滚 189
    expect(focusScrollDelta({ ...x, top: 20 }, 220, vp.height)).toBe(20 - 64); // 视频顶部被挡：向上滚
    expect(focusScrollDelta({ ...x, top: 100 }, 220, vp.height)).toBe(0); // 已完整可见：不动
    expect(focusScrollDelta(x, 220, 700)).toBe(320 + 533 + 8 + 220 + 8 - 700); // 矮窗口：字幕底边对齐窗口底部
  });
  it('ISS-036 ⑤：专注模式下字幕框变高、下方出了窗口，且你最近没有自己滚动时，补滚到刚好露全', () => {
    const quiet = USER_SCROLL_QUIET_MS;
    expect(focusGrowDelta(80, 700, 160, 800, quiet)).toBe(700 + 160 + 8 - 800); // 变高后底边出了窗口：补滚 68
    expect(focusGrowDelta(80, 600, 160, 800, quiet)).toBe(0); // 变高后仍放得下：不动
    expect(focusGrowDelta(160, 700, 160, 800, quiet)).toBe(0); // 没有变高：不动（你自己滚开的不拉回来）
    expect(focusGrowDelta(80, 700, 120, 800, quiet)).toBe(28);
    expect(focusGrowDelta(null, 700, 160, 800, quiet)).toBe(0); // 刚进入专注（进入时已滚过一次）
    expect(focusGrowDelta(80, 700, 160, 800, quiet - 1)).toBe(0); // 你刚在滚动：不打扰
    expect(focusGrowDelta(80, 820, 160, 800, quiet)).toBe(0); // 字幕框顶在窗口下面（你把它滚出去了）：不动
    expect(focusGrowDelta(80, -20, 160, 800, quiet)).toBe(0); // 字幕框顶在窗口上面：不动
    expect(focusGrowDelta(80, 100, 900, 800, quiet)).toBe(100 - 64); // 比窗口还高：最多滚到字幕框顶部留出上边距
  });
  it('视频完全移出窗口时收起蒙版，还露出一部分时保留（ISS-035 选 A）', () => {
    expect(playerOnScreen(x, vp)).toBe(true);
    expect(playerOnScreen({ ...x, top: -500 }, vp)).toBe(true); // 还露出 33 像素
    expect(playerOnScreen({ ...x, top: -533 }, vp)).toBe(false); // 滚出窗口上方
    expect(playerOnScreen({ ...x, top: 900 }, vp)).toBe(false); // 在窗口下方
    expect(playerOnScreen({ ...x, width: 0, height: 0 }, vp)).toBe(false); // 视频元素已不显示
  });
});

describe('推送合并（重复、乱序、旧版本）', () => {
  it('快照后重复与旧 revision 不覆盖，乱序按时间排', () => {
    const s = new CueStore();
    s.reset([cue('c2', 2000, 3000, 'b', 1, false)]);
    expect(s.merge(cue('c1', 0, 1000, 'a'))).toBe(true);
    expect(s.sorted.map((c) => c.cue_id)).toEqual(['c1', 'c2']);
    expect(s.merge(cue('c1', 0, 1000, 'a'))).toBe(false); // 重复
    expect(s.merge(cue('c2', 2000, 3000, 'b2', 2, true))).toBe(true); // 新 revision
    expect(s.merge(cue('c2', 2000, 3000, 'old', 1, false))).toBe(false); // 旧 revision
    expect(s.merge(cue('c2', 2000, 3000, 'b3', 3, true))).toBe(false); // 定稿不再改写
    expect(s.sorted[1].target_text).toBe('b2');
  });
});

describe('位置（Q2 选 1）', () => {
  const vp = { width: 1280, height: 800 };
  const player = { left: 100, top: 80, width: 800, height: 450 };
  it('默认在播放器正下方居中', () => {
    expect(defaultPosition(player, { width: 600, height: 120 }, vp)).toEqual({ x: 200, y: 538 });
  });
  it('下方看不到时贴在播放器底部的可见区域', () => {
    const low = { ...player, top: 300 }; // 底部 750，下方放不下 120 高
    expect(defaultPosition(low, { width: 600, height: 120 }, vp)).toEqual({ x: 200, y: 622 });
    const offBottom = { ...player, top: 500 }; // 播放器底部超出窗口
    expect(defaultPosition(offBottom, { width: 600, height: 120 }, vp).y).toBe(800 - 120 - 8);
  });
  it('ISS-030 选 B：X 贴底时为控制条让出高度；YouTube 与“下方放得下”不受影响', () => {
    const low = { ...player, top: 300 }; // 播放器底部 750 在窗口内，下方放不下
    expect(defaultPosition(low, { width: 600, height: 120 }, vp, 64)).toEqual({ x: 200, y: 750 - 64 - 120 - 8 });
    expect(defaultPosition(low, { width: 600, height: 120 }, vp, 0).y).toBe(622); // YouTube 不变
    expect(defaultPosition(player, { width: 600, height: 120 }, vp, 64)).toEqual({ x: 200, y: 538 }); // 下方放得下：仍在正下方
    const offBottom = { ...player, top: 500 }; // 播放器底部已在窗口外：控制条看不见，不用让
    expect(defaultPosition(offBottom, { width: 600, height: 120 }, vp, 64).y).toBe(800 - 120 - 8);
    // 真实 X 帖子页尺寸（2026-10-09 测试）：播放器 182,221 287×510，窗口高 860，浮窗高 167
    const x = defaultPosition({ left: 182, top: 221, width: 287, height: 510 }, { width: 287, height: 167 }, { width: 1280, height: 860 }, 64);
    expect(x.y + 167).toBeLessThanOrEqual(731 - 64); // 浮窗底边在控制条之上
  });

  it('拖出屏幕或窗口变小时回到可见区域', () => {
    expect(clampPosition({ x: -50, y: 900 }, { width: 300, height: 100 }, vp)).toEqual({ x: 8, y: 692 });
    expect(clampPosition({ x: 2000, y: -10 }, { width: 300, height: 100 }, vp)).toEqual({ x: 972, y: 8 });
    // 窗口比浮窗还小：贴左上
    expect(clampPosition({ x: 100, y: 100 }, { width: 600, height: 300 }, { width: 400, height: 200 })).toEqual({ x: 8, y: 8 });
  });
  it('位置按比例保存，窗口变化后仍在相近位置', () => {
    const r = toRatio({ x: 640, y: 400 }, vp);
    expect(fromRatio(r, { width: 1000, height: 600 })).toEqual({ x: 500, y: 300 });
  });
  it('宽度：播放器宽度 × 百分比，不小于 280、不超出窗口', () => {
    expect(overlayWidth(player, 100, 1280)).toBe(800);
    expect(overlayWidth(player, 50, 1280)).toBe(400);
    expect(overlayWidth({ ...player, width: 300 }, 50, 1280)).toBe(280);
    expect(overlayWidth({ ...player, width: 2000 }, 100, 1280)).toBe(1264);
  });
});

describe('样式范围与账户保存', () => {
  it('超出范围的值被限制，非数字用默认', () => {
    expect(sanitizeStyle({ size: 50, width: 10, opacity: 20, offsetMs: 99_999 })).toEqual({ size: 30, width: 50, opacity: 65, offsetMs: 10_000 });
    expect(sanitizeStyle({ size: Number.NaN })).toEqual(DEFAULT_STYLE);
    expect(sanitizeStyle(null)).toEqual(DEFAULT_STYLE);
  });
  it('与账户偏好字段互转', () => {
    const a = toAccount({ size: 24, width: 80, opacity: 90, offsetMs: -1500 });
    expect(a).toEqual({ font_scale: 1.263, width_pct: 80, opacity_pct: 90, offset_ms: -1500 });
    expect(fromAccount(a)).toEqual({ size: 24, width: 80, opacity: 90, offsetMs: -1500 });
    expect(fromAccount(undefined)).toEqual(DEFAULT_STYLE);
    // 账户允许的范围比浮窗宽：读入时限制在浮窗范围
    expect(fromAccount({ font_scale: 2, width_pct: 40, opacity_pct: 20 })).toMatchObject({ size: 30, width: 50, opacity: 65 });
  });
  it('偏移输入必须在 ±10 秒内', () => {
    expect(parseOffset('1.5')).toBe(1500);
    expect(parseOffset('-10')).toBe(-10_000);
    expect(parseOffset('10.5')).toBeNull();
    expect(parseOffset('abc')).toBeNull();
    expect(parseOffset('')).toBeNull();
  });
});

describe('状态行与上报节流', () => {
  it('各状态对应的文案键', () => {
    expect(statusKey('running')).toBe('overlay.status.running');
    expect(statusKey('awaiting_capture')).toBe('overlay.status.preparing');
    expect(statusKey('blocked_configuration')).toBe('overlay.status.blocked');
    expect(statusKey('cancelled')).toBe('overlay.status.cancelled');
  });
  it('跳转后最多每 3 秒上报一次，最后一次一定发出', () => {
    vi.useFakeTimers();
    let now = 0;
    const fn = vi.fn();
    const th = new Throttle(3000, fn, () => now);
    now = 5000;
    th.call();
    expect(fn).toHaveBeenCalledTimes(1);
    now = 5500;
    th.call();
    th.call();
    expect(fn).toHaveBeenCalledTimes(1);
    now = 8000;
    vi.advanceTimersByTime(2500);
    expect(fn).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });
});

describe('边看边出的延迟字幕（F07.3，需求 4.4；ISS-047 依次补播）', () => {
  const ev = (id: string, s: number, e: number, epoch = 2, sid?: string, text = '译' + id): CueEvent => ({ schema_version: 1, job_id: 'j', version_id: 'v', cue_id: id, revision: 1, epoch, start_ms: s, end_ms: e, source_text: id, target_text: text, finalized: true, sentence_id: sid ?? id }) as CueEvent;
  const now = 100_000;

  it('刚到、已过了时间、落后 15 秒以内：补播；只有一句时最多 6 秒', () => {
    const q = new LateQueue();
    q.arrive(ev('a', 1000, 3000), 5000, 2);
    expect(q.current(5000, 2, now)?.cue_id).toBe('a');
    expect(q.current(5500, 2, now + 5900)?.cue_id).toBe('a');
    expect(q.current(6000, 2, now + 6100)).toBeNull();
  });

  it('落后超过 15 秒、旧段、还没到时间、没有译文的：不补播', () => {
    const q = new LateQueue();
    q.arrive(ev('a', 1000, 3000), 18_500, 2); // 落后超过 15 秒：只保存
    q.arrive(ev('b', 1000, 3000, 1), 5000, 2); // 旧段
    q.arrive(ev('c', 6000, 8000), 5000, 2); // 还没到时间
    q.arrive(ev('d', 1000, 3000, 2, 'd', ''), 5000, 2); // 没有译文
    expect(q.current(5000, 2, now)).toBeNull();
  });

  it('几句同时迟到：按开始时间依次显示，每句至少 2.5 秒，不跳过前一句（ISS-047）', () => {
    const q = new LateQueue();
    q.arrive(ev('c', 3000, 4000), 4500, 2);
    q.arrive(ev('a', 0, 1000), 4500, 2);
    q.arrive(ev('b1', 1000, 2000, 2, 'b'), 4500, 2);
    q.arrive(ev('b2', 2000, 3000, 2, 'b'), 4500, 2); // 同一句的第二行：同一句只排一次
    expect(q.current(4500, 2, now)?.cue_id).toBe('a');
    expect(q.current(5000, 2, now + LATE_MIN_SHOW_MS - 1)?.cue_id).toBe('a');
    expect(q.current(7000, 2, now + LATE_MIN_SHOW_MS)?.cue_id).toBe('b2');
    expect(q.current(9500, 2, now + 2 * LATE_MIN_SHOW_MS)?.cue_id).toBe('c');
  });

  it('排队中的句子等到时已落后 15 秒以上：跳过；拖动换段后清掉旧段的', () => {
    const q = new LateQueue();
    q.arrive(ev('a', 0, 1000), 2000, 2);
    q.arrive(ev('b', 1000, 2000), 2000, 2);
    expect(q.current(2000, 2, now)?.cue_id).toBe('a');
    expect(q.current(17_500, 2, now + LATE_MIN_SHOW_MS)).toBeNull(); // b 已落后 15.5 秒
    q.arrive(ev('c', 0, 1000), 2000, 2);
    expect(q.current(2000, 3, now + 10_000)).toBeNull(); // 换段后不显示旧段的
  });

  it('播放位置回到某句结束之前（预读结束回到原处、往回拖）：这句不再算迟到，照常按时间显示（PLAN-025-v4-S3 修订 5）', () => {
    const q = new LateQueue();
    // 8 倍速预读、画面盖住时到达：视频已快进到 5 秒，这两句被记成迟到
    q.arrive(ev('a', 0, 1800), 5000, -1);
    q.arrive(ev('b', 2000, 2590), 5000, -1);
    // 预读结束回到 0.57 秒：两句都还没播完，不算迟到
    q.playhead(570);
    // 播完第一句后两句之间的空当：不补播
    q.playhead(1900);
    expect(q.current(1900, -1, now)).toBeNull();
  });

  it('播放位置一直在句末之后：照常补播（回到原处之前已真正过去的句子不受影响）', () => {
    const q = new LateQueue();
    q.arrive(ev('a', 0, 1000), 4000, 2);
    q.playhead(4100);
    expect(q.current(4100, 2, now)?.cue_id).toBe('a');
    q.playhead(4300);
    expect(q.current(4300, 2, now + 100)?.cue_id).toBe('a'); // 显示中的不重新计时
  });

  it('只丢一部分：正在补播的那句因位置回退被丢，后面保留的那句从头计时（修订 5 复核低 1）', () => {
    const q = new LateQueue();
    q.arrive(ev('a', 0, 3500), 4000, -1);
    q.arrive(ev('b', 500, 1000), 4000, -1);
    expect(q.current(4000, -1, now)?.cue_id).toBe('a');
    q.playhead(2000); // a 还没播完、不算迟到；b 已过去、仍是迟到
    expect(q.current(2000, -1, now + 6500)?.cue_id).toBe('b'); // 从这次起计时，没有沿用 a 的显示时间
    expect(q.current(2100, -1, now + 6500 + 5900)?.cue_id).toBe('b');
  });
});


describe('已加载的部分字幕：还没处理的地方（F11.2，PLAN-005-v2 Q6）', () => {
  it('在缺口里才算；开始算、结束不算', () => {
    const m: [number, number | null][] = [[100_000, 200_000]];
    expect(inMissing(m, 99_999)).toBe(false);
    expect(inMissing(m, 100_000)).toBe(true);
    expect(inMissing(m, 199_999)).toBe(true);
    expect(inMissing(m, 200_000)).toBe(false);
  });
  it('视频总长不知道：已处理部分之后都算', () => {
    expect(inMissing([[300_000, null]], 10_000_000)).toBe(true);
    expect(inMissing([[300_000, null]], 299_000)).toBe(false);
  });
  it('没有缺口（完整的、旧会话没有这一项）', () => {
    expect(inMissing([], 5)).toBe(false);
    expect(inMissing(undefined, 5)).toBe(false);
  });
  it('状态行：自己的“已保存字幕”，共享的“共享字幕”', () => {
    expect(savedStatusKey({ partial: false })).toBe('overlay.status.completed');
    expect(savedStatusKey({ partial: true })).toBe('overlay.status.savedPartial');
    expect(savedStatusKey({ partial: false, shared: true })).toBe('overlay.status.shared');
    expect(savedStatusKey({ partial: true, shared: true })).toBe('overlay.status.sharedPartial');
  });
});

describe('字幕浮窗固定高度（PLAN-039，ISS-241）：按共用数值表 tests/fixtures/overlay-height.json，原型检查脚本也按这张表', () => {
  const F = heights.frame;
  it('可变的数都是命名常量，和表里一样', () => {
    expect({ HOLD_GAP_MS, MIN_FONT, MAX_HEIGHT_RATIO, DEFAULT_LINES, KEY_STEP_PX }).toEqual(heights.constants);
  });
  it.each(heights.default)('默认高度：字号 $size、双语 $bilingual → $px 像素（Q1 A：原文 2 行 + 译文 2 行）', (c) => {
    expect(defaultHeight(F, c.size, c.bilingual)).toBeCloseTo(c.px, 1);
  });
  it.each(heights.min)('最矮：字号 $size、双语 $bilingual → $px 像素（1 + 1 行）', (c) => {
    expect(minHeight(F, c.size, c.bilingual)).toBeCloseTo(c.px, 2);
  });
  it.each(heights.max)('最高：窗口 $viewportH 高、固定边到窗口边缘 $room → $px（两者取小）', (c) => {
    expect(maxHeight(c.viewportH, c.room)).toBe(c.px);
  });
  it.each(heights.scaled)('拉过 $saved.px 像素（字号 $saved.size）后字号改成 $size → $px（Q5 A：头尾不变、文字区按比例）', (c) => {
    expect(scaledHeight(c.saved, F, c.size)).toBeCloseTo(c.px, 1);
  });
  it('只看译文时没有原文那一部分；字号变大文字区跟着变', () => {
    expect(textHeight(19, false, 2)).toBeCloseTo(2 * 19 * 1.75, 6);
    expect(textHeight(19, true, 2) - textHeight(19, false, 2)).toBeCloseTo(2 * 14 * 1.6 + 6, 6);
    expect(textHeight(30, false, 2)).toBeGreaterThan(textHeight(19, false, 2));
  });
  it('夹回范围：不超出窗口优先，窗口比“最矮”还矮时可以更矮（修订 1）', () => {
    expect(clampHeight(500, 167, 279)).toBe(279);
    expect(clampHeight(100, 167, 279)).toBe(167);
    expect(clampHeight(222.9, 167, 279)).toBe(222.9);
    expect(clampHeight(222.9, 167, 150)).toBe(150);
  });
  it('双语 / 只看译文各记各的', () => {
    expect(heightMode(true)).toBe('bi');
    expect(heightMode(false)).toBe('tgt');
  });
});

describe('放不下先缩字，再临时变高（Q3 A）', () => {
  /** 每像素字号要 10 像素高：avail 190 → 19 号放得下 */
  const need = (s: number) => s * 10;
  it('放得下：字号不变，不变高', () => {
    expect(fitFont(190, need, 19)).toEqual({ size: 19, extra: 0 });
  });
  it('放不下：每次缩 1，缩到放得下为止', () => {
    expect(fitFont(170, need, 19)).toEqual({ size: 17, extra: 0 });
  });
  it('缩到 14 还放不下：停在 14，这一句临时变高差的那么多', () => {
    expect(fitFont(120, need, 19)).toEqual({ size: 14, extra: 20 });
  });
  it('量出来差半个像素以内算放得下', () => {
    expect(fitFont(190 - FIT_SLACK_PX, need, 19).size).toBe(19);
    expect(fitFont(190 - FIT_SLACK_PX - 0.1, need, 19).size).toBe(18);
  });
});

describe('本机存的高度读出来不对时用默认高度（矩阵：本机存储读不到 / 坏了）', () => {
  it('合法的照用；坏的、缺的、字号超出范围的那一种不用，不报错', () => {
    expect(sanitizeHeights({ bi: { px: 250, size: 19 }, tgt: { px: 180, size: 22 } })).toEqual({ bi: { px: 250, size: 19 }, tgt: { px: 180, size: 22 } });
    expect(sanitizeHeights({ bi: { px: 'x', size: 19 }, tgt: { px: 180, size: 40 } })).toEqual({});
    expect(sanitizeHeights({ bi: { px: -5, size: 19 }, tgt: { px: NaN, size: 19 } })).toEqual({});
    expect(sanitizeHeights({ bi: null, tgt: { px: 180 } })).toEqual({});
    for (const raw of [null, undefined, 3, 'x', []]) expect(sanitizeHeights(raw)).toEqual({});
  });
});

describe('换句只换文字：上一句结束后最多再留 1.5 秒（Q2 A；显示例外，cueView 不变）', () => {
  // A 0–2 秒，B 2.3–5 秒（同一句里），C 10–11 秒（另一句）
  const tr = store([cue('a', 0, 2000, '译a', 1, true, 's1'), cue('b', 2300, 5000, '译b', 1, true, 's1'), cue('c', 10_000, 11_000, '译c', 1, true, 's2')]);
  const curTarget = (v: ReturnType<typeof heldView>) => (v.kind === 'translated' ? v.target.find((x) => x.cur)?.text : undefined);
  it.each(heights.held)('上一句结束 $afterEndMs 毫秒、下一句还没来：再留 = $held', (c) => {
    const v = heldView(tr, NONE, 'completed', 5000 + c.afterEndMs, 0);
    expect(v.kind === 'translated' && curTarget(v) === '译b').toBe(c.held);
    expect(cueView(tr, NONE, 'completed', 5000 + c.afterEndMs, 0).kind).toBe('none'); // cueView 照旧：空隙里没有当前句
  });
  it('一句中间的短空隙：留的是刚结束的那一行，整句照常显示', () => {
    const v = heldView(tr, NONE, 'running', 2100, 0);
    expect(v.kind).toBe('translated');
    expect(curTarget(v)).toBe('译a');
    expect(v.kind === 'translated' && v.target.map((x) => x.text)).toEqual(['译a', '译b']);
  });
  it('只看时间：拖到空隙里，也显示刚结束的那一句；拖到别处不显示旧位置的句子', () => {
    expect(curTarget(heldView(tr, NONE, 'completed', 11_400, 0))).toBe('译c');
    expect(heldView(tr, NONE, 'completed', 8000, 0).kind).toBe('none');
    expect(heldView(tr, NONE, 'completed', 500, 0).kind).toBe('none'); // 还没有结束的句子
  });
  it('按偏移后的时间算', () => {
    expect(curTarget(heldView(tr, NONE, 'completed', 4000, 1500))).toBe('译b');
    expect(heldView(tr, NONE, 'completed', 5000, 1600).kind).toBe('none');
  });
  it('还没翻译好的句子同样再留：显示灰色原文；已结束的任务按原来的种类', () => {
    const src = srcIndex([
      { start_ms: 0, end_ms: 2000, text: 'Hello.' },
      { start_ms: 6000, end_ms: 8000, text: 'Later.' },
    ]);
    const only = store([cue('a', 0, 2000, '译a')]);
    expect(heldView(only, src, 'running', 8500, 0)).toEqual({ kind: 'pending', source: [{ text: 'Later.', cur: true }] });
    expect(heldView(only, src, 'cancelled', 8500, 0).kind).toBe('stopped');
    expect(heldView(only, src, 'failed', 8500, 0).kind).toBe('failed');
    expect(curTarget(heldView(only, src, 'running', 2500, 0))).toBe('译a'); // 同一行有译文：显示译文
  });
  it('和合句的 1.5 秒是两条规则：合句是“相隔超过 1.5 秒就断开”，再留是“结束不到 1.5 秒还显示”', () => {
    expect(HOLD_GAP_MS).toBe(MAX_GAP_MS); // 数值碰巧相同，各写各的
    expect(groupSentences([{ start_ms: 0, end_ms: 1000, text: 'a' }, { start_ms: 2500, end_ms: 3000, text: 'b' }])).toHaveLength(1);
    expect(groupSentences([{ start_ms: 0, end_ms: 1000, text: 'a' }, { start_ms: 2501, end_ms: 3000, text: 'b' }])).toHaveLength(2);
  });
});
