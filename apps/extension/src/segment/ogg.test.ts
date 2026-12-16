import { describe, expect, it } from 'vitest';
import fixture from './ogg.fixture.json';
import { muxOgg, packetSamples, preSkip48, wav } from './ogg';

const b64 = (s: string) => Uint8Array.from(Buffer.from(s, 'base64'));

describe('OGG / WAV 封装（ISS-181 S3 D4）', () => {
  it('与后端（vco/domain/ogg.mux）封装的结果逐字节相同，后端能通过检查', () => {
    for (const c of fixture.cases) {
      const out = muxOgg(c.preSkip, c.packets.map(b64), c.samples);
      expect(Buffer.from(out).toString('base64')).toBe(c.expect);
    }
  });

  it('编码器给的 pre-skip 按 16 kHz 计时换算成 48 kHz（小验证 V2：不换算时声音整体晚约 4 毫秒）', () => {
    const head = new Uint8Array(19);
    new DataView(head.buffer).setUint16(10, 104, true);
    expect(preSkip48(head)).toBe(312);
    new DataView(head.buffer).setUint16(10, 312, true);
    expect(preSkip48(head)).toBe(312); // 以后按标准写了：原样用
    expect(preSkip48(null)).toBe(312);
  });

  it('每包时长按包头算', () => {
    expect(packetSamples(Uint8Array.of(0xf8))).toBe(960); // CELT 20 毫秒
    expect(packetSamples(Uint8Array.of((18 << 3) | 1, 0))).toBe(960); // 10 毫秒 × 2 帧
  });

  it('WAV：16 kHz 单声道 16 位，长度对', () => {
    const w = wav(Int16Array.of(1, -2, 3));
    const v = new DataView(w.buffer);
    expect(new TextDecoder().decode(w.subarray(0, 4))).toBe('RIFF');
    expect(v.getUint16(22, true)).toBe(1);
    expect(v.getUint32(24, true)).toBe(16000);
    expect(v.getUint32(40, true)).toBe(6);
    expect(v.getInt16(46, true)).toBe(-2);
  });
});
