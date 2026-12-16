import { describe, expect, it } from 'vitest';
import { PACKS, translate } from '../i18n';
import { axisMax, compact, dotKind, firstValue, niceMax, shortDate, ticksOf } from '../charts/scale';
import { axisFmt, bucketLabel, cellText, deltaParts, detailHref, makeFmt, metricFmt, noteText, pairName, valName, type Cell } from './format';

const t = (k: string, v?: Record<string, string | number>) => translate('zh', k, v);
const fm = makeFmt(t, 'zh', 7);
const cell = (st: Cell['st'], v: number | null = null): Cell => ({ st, v, delta: null, notes: [], has_delta: false });

describe('图表刻度（与原型 PROTO-002-v5 相同）', () => {
  it('纵轴最大值：1–4 到 4；小于 1 按量级（不被压平）；全是 0 为 4；比例图最多 100%', () => {
    expect(niceMax(0)).toBe(4);
    expect(niceMax(3)).toBe(4);
    expect(niceMax(0.117)).toBeCloseTo(0.12);
    expect(niceMax(25)).toBe(25);
    expect(niceMax(97)).toBe(100);
    expect(axisMax([null, 0.05, 0.08])).toBeCloseTo(0.08);
    expect(axisMax([60, 100], 100)).toBe(100); // 取整后 120 → 100
    expect(axisMax([null, null])).toBe(4);
  });
  it('横轴：约 6 个刻度，最后一个一定在；日期写成 月/日', () => {
    const labels = Array.from({ length: 30 }, (_, i) => `2026-10-${String(i + 1).padStart(2, '0')}`);
    const ticks = ticksOf(labels);
    expect(ticks.length).toBeLessThanOrEqual(7);
    expect(ticks[ticks.length - 1]).toBe('2026-10-30');
    expect(shortDate('2026-10-20')).toBe('10/20');
    expect(compact(12345)).toBe('12K');
  });
  it('点：最后一天、单独一天画点；样本少空心；没记录的一段从第一处有数开始', () => {
    const v = [null, null, 3, null, 5, 6];
    expect(firstValue(v)).toBe(2);
    expect(dotKind(v, 2)).toBe('lone');
    expect(dotKind(v, 5)).toBe('end');
    expect(dotKind(v, 4)).toBe('none');
    expect(dotKind(v, 4, true)).toBe('small');
    expect(dotKind(v, 0)).toBe('none');
  });
});

describe('5 种显示与说明（第三之二节）', () => {
  it('没记录“无数据”；算不出 / 未满“—”；0 照写；样本少照写数', () => {
    expect(cellText(t, cell('none'), fm.n)).toBe('无数据');
    expect(cellText(t, cell('na'), fm.n)).toBe('—');
    expect(cellText(t, cell('wait'), fm.n)).toBe('—');
    expect(cellText(t, cell('zero', 0), fm.n)).toBe('0');
    expect(cellText(t, cell('small', 33.333), fm.pct)).toBe('33.3%');
  });
  it('说明代码 → 文字', () => {
    expect(noteText(t, { k: 'rec', d: '2026-10-21' })).toBe('2026-10-21 起才有记录，之前显示“无数据”。');
    expect(noteText(t, { k: 'wait_date', n: 7, d: '2026-10-28' })).toBe('满 7 天才算，2026-10-28 起有数');
    expect(noteText(t, { k: 'wait_range', n: 14 })).toBe('要满 14 天才算，请选 30 或 90 天');
    expect(noteText(t, { k: 'small', n: 3, u: 'people' })).toBe('样本少（3 人），仅供参考');
    expect(noteText(t, { k: 'small', n: 3, u: 'times' })).toBe('样本少（3 次），仅供参考');
    expect(noteText(t, { k: 'na', r: 'no_matured7' })).toBe('本时段没有注册满 7 天的人');
    expect(noteText(t, { k: 'need_prev' })).toContain('上一时段没有记录全');
  });
  it('升降：持平、▲▼、变化方向不好时加下划线、不比较为空', () => {
    expect(deltaParts(null)).toBeNull();
    expect(deltaParts({ dir: 'flat', pct: 0 })).toEqual({ text: 'flat', bad: false });
    expect(deltaParts({ dir: 'up', pct: 300 })).toEqual({ text: '▲ 300%', bad: false });
    expect(deltaParts({ dir: 'up', pct: 7.4 }, false)).toEqual({ text: '▲ 7%', bad: true });
  });
});

describe('数的写法（与原型 fmtFor 相同）', () => {
  it('比例、时长、金额、平均份数', () => {
    expect(metricFmt('M6', fm)(33.333)).toBe('33.3%');
    expect(metricFmt('M10', fm)(0.0667)).toBe('0.1');
    expect(metricFmt('M19', fm)(300)).toBe('5 分钟'); // 不到 1 小时按分钟，不写“0.0 小时”
    expect(metricFmt('M19', fm)(7200)).toBe('2.0 小时');
    expect(metricFmt('M27', fm)(0.0042)).toBe('$0.0042');
    expect(metricFmt('M28', fm)(0.9)).toBe('$0.900');
    expect(metricFmt('M32', fm)(1)).toBe('1.00');
    expect(fm.cny(1)).toBe('¥7.00');
    expect(axisFmt('M22', fm, t)?.(12.5)).toBe('12.5%');
    expect(axisFmt('M3', fm, t)).toBeUndefined();
  });
  it('维度取值名称、语言对、格的名称、详情页地址', () => {
    expect(pairName('en>zh-Hans', t)).toBe('英语 → 简体中文');
    expect(valName('channel', 'direct', 'zh', t)).toBe('直接访问');
    expect(valName('entry', 'extension', 'zh', t)).toBe('插件面板');
    expect(valName('reason', 'unrecorded', 'zh', t, '2026-10-21')).toBe('2026-10-21 前没有记录原因');
    expect(valName('country', 'ZZ', 'zh', t)).toBe('未知');
    expect(valName('stage', 'notUsed', 'zh', t)).toBe('没用过插件');
    expect(valName('x', '__other', 'zh', t)).toBe('其他');
    expect(bucketLabel(t, { label: '2026-10-05', first: '2026-10-05', last: '2026-10-11', incomplete: false }, 'week')).toBe('2026-10-05 – 10-11');
    expect(bucketLabel(t, { label: '2026-09-22', incomplete: true }, 'month')).toBe('2026-09 · 不完整');
    expect(detailHref('M3', { from: '2026-09-22', to: '2026-10-21', country: '', dim: 'channel', val: 'nl' })).toBe('/dashboard/M3?from=2026-09-22&to=2026-10-21&dim=channel&val=nl');
  });
});

describe('看板文字中英都有（照原型）', () => {
  it('每个 d.* / m.* 键英文也有', () => {
    const zh = Object.keys(PACKS.zh).filter((k) => k.startsWith('d.') || k.startsWith('m.'));
    expect(zh.filter((k) => !(k in PACKS.en))).toEqual([]);
    for (const id of ['M1', 'M11', 'M20', 'M30', 'M32', 'CH']) expect(PACKS.en[`m.${id}.name`]).toBeTruthy();
  });
});
