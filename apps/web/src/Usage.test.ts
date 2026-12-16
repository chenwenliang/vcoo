import { describe, expect, it } from 'vitest';
import { translate, type UiLang } from '@vco/i18n';
import { maybeAmount, moneyOf } from './Usage';

/** “用了多少”里可能收费一行的括号写法（PLAN-015-v1-A3b Q2，原型 PROTO-001-v25 ②–⑦）。汇率与原型相同：1 美元 = 6.6927 元 = 158.45 円 */
const u = {
  rates: { USD: 1, CNY: 6.6927, JPY: 158.45 },
  currencies: { zh: { code: 'CNY', decimals: 2 }, en: { code: 'USD', decimals: 2 }, ja: { code: 'JPY', decimals: 0 } },
} as never;
const t = (lang: UiLang) => (k: string, p?: Record<string, string | number>) => translate(lang, k, p);
const mb = (calls: number, usd: number | null, no_usage = 0, no_price = 0) => ({ calls, usd, no_usage, no_price, prices: [] });
const amt = (lang: UiLang, m: ReturnType<typeof mb>) => maybeAmount(t(lang), m, moneyOf(u, lang));
const line = (lang: UiLang, m: ReturnType<typeof mb>, only = false) => translate(lang, only ? 'use.maybeOnly' : 'use.maybe', { n: m.calls, v: amt(lang, m) });

const w1 = (ms: number) => (ms / 60_000) * 0.006;

describe('可能收费的写法（A3b）', () => {
  it('② 能算出金额：约多少', () => {
    expect(line('zh', mb(3, w1(31_000 + 29_500 + 30_200)))).toBe('另有 3 次结果不确定，可能已收费（约 ¥0.06），未计入上面的花费。');
    expect(line('ja', mb(3, w1(31_000 + 29_500 + 30_200)))).toBe('ほかに結果が不明な呼び出しが 3 回あり、課金された可能性があります（約 ¥1）。上の費用には含まれていません。');
    expect(amt('en', mb(3, w1(90_700)))).toBe('less than $0.01');
  });
  it('③ 翻译没拿到回答：用量不明', () => {
    expect(line('zh', mb(1, null, 1))).toBe('另有 1 次结果不确定，可能已收费（用量不明），未计入上面的花费。');
    expect(amt('en', mb(1, null, 1))).toBe('usage unknown');
  });
  it('④ 一部分算不出', () => {
    expect(line('zh', mb(3, w1(58_000), 1))).toBe('另有 3 次结果不确定，可能已收费（约 ¥0.04，其中 1 次算不出金额），未计入上面的花费。');
    expect(amt('ja', mb(3, w1(58_000), 1))).toBe('¥1 未満、うち 1 回は金額を算出できません');
  });
  it('⑤ 只有可能收费：另一种句子', () => {
    expect(line('zh', mb(2, w1(7_900)), true)).toBe('有 2 次结果不确定，可能已收费（不到 ¥0.01）；没有确定收费的调用。');
  });
  it('⑥ 没有参考价格；两种算不出都有', () => {
    expect(line('zh', mb(1, null, 0, 1))).toBe('另有 1 次结果不确定，可能已收费（没有参考价格），未计入上面的花费。');
    expect(amt('zh', mb(2, null, 1, 1))).toBe('算不出金额');
  });
  it('⑦ 不到最小单位', () => {
    expect(line('zh', mb(1, w1(3_460)))).toBe('另有 1 次结果不确定，可能已收费（不到 ¥0.01），未计入上面的花费。');
  });
});
