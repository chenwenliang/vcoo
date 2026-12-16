import { describe, expect, it } from 'vitest';
import { addWatch, rotateWatch, sendable, settle, WATCH_ITEMS_MAX, WATCH_KEEP_MS, WATCH_REPORT_MS, type WatchStore } from './watch-report';

const A = { user: 'usr_a', server: 'https://vco.example' };
const B = { user: 'usr_b', server: 'https://vco.example' };
let n = 0;
const id = () => `id-${++n}`;
const empty: WatchStore = { queue: [] };

describe('看字幕时长的汇总与上报（F18.1b Q3）', () => {
  it('不到 5 分钟只累计；到了冻结成一份（秒）', () => {
    let st = addWatch(empty, A, [{ versionId: 'sub_1', ms: 61_400 }], 0, id);
    st = rotateWatch(st, WATCH_REPORT_MS - 1, false, id);
    expect(st.queue).toEqual([]);
    st = addWatch(st, A, [{ versionId: 'sub_1', ms: 1_000 }, { versionId: 'sub_2', ms: 400 }], WATCH_REPORT_MS - 1, id);
    st = rotateWatch(st, WATCH_REPORT_MS, false, id);
    expect(st.current).toBeUndefined();
    expect(st.queue).toHaveLength(1);
    expect(st.queue[0].items).toEqual({ sub_1: 62 }); // 不足 1 秒的不报
  });

  it('看完、换视频、关页面：立刻冻结', () => {
    const st = rotateWatch(addWatch(empty, A, [{ versionId: 'sub_1', ms: 30_000 }], 0, id), 1_000, true, id);
    expect(st.queue.map((b) => b.items)).toEqual([{ sub_1: 30 }]);
    expect(rotateWatch(empty, 0, true, id)).toEqual(empty); // 没有可报的
  });

  it('断网时一份份留着，每份都有自己的编号；成功的去掉', () => {
    let st = addWatch(empty, A, [{ versionId: 'sub_1', ms: 10_000 }], 0, id);
    st = rotateWatch(st, 1, true, id);
    st = rotateWatch(addWatch(st, A, [{ versionId: 'sub_1', ms: 20_000 }], 2, id), 3, true, id);
    expect(st.queue).toHaveLength(2);
    expect(new Set(st.queue.map((b) => b.id)).size).toBe(2);
    const { ready } = sendable(st, A, 10);
    st = settle(st, ready[0].id);
    expect(st.queue.map((b) => b.items)).toEqual([{ sub_1: 20 }]);
  });

  it('超过 7 天没报出去的丢弃', () => {
    const st = rotateWatch(addWatch(empty, A, [{ versionId: 'sub_1', ms: 10_000 }], 0, id), 0, true, id);
    expect(sendable(st, A, WATCH_KEEP_MS).ready).toHaveLength(1);
    const late = sendable(st, A, WATCH_KEEP_MS + 1);
    expect(late.ready).toEqual([]);
    expect(late.store.queue).toEqual([]);
  });

  it('换了账户：原来的冻结，只报给原来的账户；没登录不报', () => {
    let st = addWatch(empty, A, [{ versionId: 'sub_1', ms: 10_000 }], 0, id);
    st = addWatch(st, B, [{ versionId: 'sub_9', ms: 5_000 }], 1, id);
    expect(st.queue.map((b) => [b.user, b.items])).toEqual([['usr_a', { sub_1: 10 }]]);
    expect(st.current?.user).toBe('usr_b');
    expect(sendable(st, B, 2).ready).toEqual([]);
    expect(sendable(st, A, 2).ready).toHaveLength(1);
    expect(sendable(st, null, 2).ready).toEqual([]);
  });

  it('不合格的项不记；一项最多算两个间隔；超过 50 项分成几份', () => {
    let st = addWatch(empty, A, [{ versionId: '', ms: 5 }, { versionId: 'sub_1', ms: Number.NaN }, { versionId: 'sub_2', ms: -1 }], 0, id);
    expect(st).toEqual(empty);
    st = addWatch(empty, A, [{ versionId: 'sub_1', ms: 10 * WATCH_REPORT_MS }], 0, id);
    expect(st.current?.items.sub_1).toBe(2 * WATCH_REPORT_MS);
    const many = Array.from({ length: WATCH_ITEMS_MAX + 3 }, (_, i) => ({ versionId: `sub_${i}`, ms: 2_000 }));
    st = rotateWatch(addWatch(empty, A, many, 0, id), 0, true, id);
    expect(st.queue.map((b) => Object.keys(b.items).length)).toEqual([WATCH_ITEMS_MAX, 3]);
  });
});
