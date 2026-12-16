import { describe, expect, it } from 'vitest';
import { Ranges } from './ahead';

describe('来源 A：已拿到声音的时间段（S2b）', () => {
  it('连续的小段合并；从某个位置往后连续有声音到哪里', () => {
    const r = new Ranges();
    for (let t = 20_000; t < 40_000; t += 20) r.add(t, t + 20);
    expect(r.list).toEqual([[20_000, 40_000]]);
    expect(r.until(25_000)).toBe(40_000);
    expect(r.until(5_000)).toBeNull(); // 点开始前已缓冲的部分（ISS-052）：没有
  });

  it('拖动后的新位置另起一段；回到中间时两段之间不相连；很小的空隙不算断开', () => {
    const r = new Ranges();
    r.add(60_000, 90_000);
    r.add(20_000, 40_000);
    expect(r.until(30_000)).toBe(40_000);
    expect(r.until(50_000)).toBeNull();
    r.add(40_100, 59_950);
    expect(r.list).toEqual([[20_000, 90_000]]);
  });
});
