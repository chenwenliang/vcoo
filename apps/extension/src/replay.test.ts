import { describe, expect, it } from 'vitest';
import { parseReplay, replayUrl, seekLanded, stripReplay } from './replay';

describe('回看链接参数（F09.1）', () => {
  it('正常参数', () => {
    expect(parseReplay('#vco=sub_7f3k2qz9&vco_t=754')).toEqual({ versionId: 'sub_7f3k2qz9', ms: 754_000 });
    expect(parseReplay('#vco=sub_7f3k2qz9')).toEqual({ versionId: 'sub_7f3k2qz9', ms: null });
    expect(parseReplay('#foo=1&vco=sub_abc&vco_t=0')).toEqual({ versionId: 'sub_abc', ms: 0 });
  });

  it('没有回看参数', () => {
    expect(parseReplay('')).toBeNull();
    expect(parseReplay('#t=30')).toBeNull();
  });

  it('恶意或无效参数：不加载', () => {
    for (const h of ['#vco=<script>alert(1)</script>', '#vco=sub_', '#vco=SUB_ABC', '#vco=job_abc', '#vco=sub_abc%22onload', `#vco=sub_${'a'.repeat(41)}`, `#vco=sub_a&x=${'y'.repeat(600)}`, '#vco='])
      expect(parseReplay(h), h).toBe('invalid');
  });

  it('时间无效时只加载不跳转', () => {
    for (const t of ['-5', '1e3', 'abc', '99999999', String(48 * 3600 + 1), '12.5']) expect(parseReplay(`#vco=sub_abc&vco_t=${t}`)).toEqual({ versionId: 'sub_abc', ms: null });
    expect(parseReplay(`#vco=sub_abc&vco_t=${48 * 3600}`)).toEqual({ versionId: 'sub_abc', ms: 48 * 3600 * 1000 });
  });

  it('去掉参数，保留网站自己的参数', () => {
    expect(stripReplay('#vco=sub_abc&vco_t=754')).toBe('');
    expect(stripReplay('#foo=1&vco=sub_abc&vco_t=754')).toBe('#foo=1');
    expect(stripReplay('#foo=1')).toBe('#foo=1');
  });

  it('时间参数用 vco_t，不用 YouTube 自己的 t（ISS-040 选 B）', () => {
    expect(parseReplay('#vco=sub_abc&t=30')).toEqual({ versionId: 'sub_abc', ms: null });
    expect(stripReplay('#t=30&vco=sub_abc&vco_t=60')).toBe('#t=30');
  });

  it('生成链接与解析一致', () => {
    const u = replayUrl('https://www.youtube.com/watch?v=iVWB9vV1vt8', 'sub_7f3k2qz9', 754_400);
    expect(u).toBe('https://www.youtube.com/watch?v=iVWB9vV1vt8#vco=sub_7f3k2qz9&vco_t=754');
    expect(parseReplay(new URL(u).hash)).toEqual({ versionId: 'sub_7f3k2qz9', ms: 754_000 });
  });

  it('跳转是否生效', () => {
    expect(seekLanded(754_200, 754_000)).toBe(true);
    expect(seekLanded(42_000, 754_000)).toBe(false);
  });
});
