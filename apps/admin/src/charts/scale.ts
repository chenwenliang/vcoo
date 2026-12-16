/** 图表的刻度与坐标轴文字（F18.8；与已确认原型 PROTO-002-v5 的 Recharts 图表同一规则）。纯函数，单元测试覆盖。 */

/** 纵轴最大值取整：1 以上至少到 4（整数刻度好读）；小于 1 的（如每小时成本 $0.1）按自己的量级取，不被压成平线；全是 0 时为 4。 */
export function niceMax(v: number): number {
  if (!(v > 0)) return 4;
  if (v >= 1 && v <= 4) return 4;
  const p = 10 ** Math.floor(Math.log10(v));
  const m = v / p;
  const steps = [1.2, 1.6, 2, 2.5, 3, 4, 5, 6, 8, 10];
  return (steps.find((s) => m <= s) ?? 10) * p;
}

/** 纵轴最大值：cap（比例图为 100）以内时最多到 cap。 */
export function axisMax(values: (number | null)[], cap?: number | null): number {
  const top = Math.max(0, ...values.filter((v): v is number => v != null));
  const m = niceMax(top);
  return cap && top <= cap ? Math.min(cap, m) : m;
}

/** 坐标轴上的数：千以上写 K。 */
export function compact(v: number): string {
  return v >= 1000 ? (v / 1000).toFixed(v >= 10000 ? 0 : 1) + 'K' : String(Math.round(v * 100) / 100);
}

/** 横轴日期：2026-10-20 → 10/20；月（2026-10）原样。 */
export function shortDate(d: string): string {
  return d.length === 10 ? d.slice(5).replace('-', '/') : d;
}

/** 横轴刻度：大约 6 个，最后一个一定在。 */
export function ticksOf<T>(labels: T[]): T[] {
  const step = Math.ceil(labels.length / 6) || 1;
  return labels.filter((_, i) => i % step === 0 || i === labels.length - 1);
}

/** 第一处有数的位置：之前一段画浅灰“无数据”。 */
export function firstValue(values: (number | null)[]): number {
  return values.findIndex((v) => v != null);
}

/** 这个点要不要单独画出来：最后一天、前后都没有数的单独一天、样本少（空心）。 */
export function dotKind(values: (number | null)[], i: number, small?: boolean): 'none' | 'end' | 'lone' | 'small' {
  if (values[i] == null) return 'none';
  if (i === values.length - 1) return 'end';
  if (values[i - 1] == null && values[i + 1] == null) return 'lone';
  return small ? 'small' : 'none';
}
