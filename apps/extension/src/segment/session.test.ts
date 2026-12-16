import { describe, expect, it } from 'vitest';
import type { FromSeg, SegmentBody } from './protocol';
import type { AudioRules } from './rules';
import { SegSession } from './session';
import type { VadLike } from './segmenter';

const R: AudioRules = { format: 'opus', bitrate: 24000, vad_on: 0.5, vad_off: 0.35, min_gap_s: 0.2, min_speech_s: 0.3, min_seg_s: 2, target_seg_s: 6, max_seg_s: 10, lead_keep_s: 0.1, idle_flush_s: 2.5, ahead_flush_s: 8, ahead_stall_s: 5, ahead_stall_window_s: 30, ahead_quiet_flush_s: 0.5 };

class Vad implements VadLike {
  buf: number[] = [];
  async push(pcm: Int16Array) {
    this.buf.push(...pcm);
    const out: number[] = [];
    while (this.buf.length >= 512) out.push(this.buf.splice(0, 512)[0] / 1000);
    return out;
  }
}
const b64 = (p: Int16Array) => Buffer.from(p.buffer, p.byteOffset, p.byteLength).toString('base64');
const fromB64 = (s: string) => new Int16Array(Uint8Array.from(Buffer.from(s, 'base64')).buffer);
const talk = (s: number) => new Int16Array(Math.round(s * 16000)).fill(900);

function setup(encode = async (p: Int16Array) => Uint8Array.of(1, 2, p.length % 256)) {
  const posted: FromSeg[] = [];
  const tails: SegmentBody[] = [];
  const clock = { now: () => 0, setTimeout: () => 0, clearTimeout: () => undefined };
  const s = new SegSession((m) => posted.push(m), { makeVad: () => new Vad(), encodeOpus: encode, sha256: async () => 'h'.repeat(64), toBase64: (u) => Buffer.from(u).toString('base64'), fromBase64: fromB64, tail: (b) => tails.push(b), clock });
  return { s, posted, tails };
}

describe('隐藏页面里的切段会话（ISS-181 S3）', () => {
  it('切好一段：按顺序给序号（接着录音脚本给的起始序号）、带上这一段附近的时间点、编好再交回；结束后发 ended', async () => {
    const { s, posted } = setup();
    await s.onMessage({ type: 'rules', rules: R, seq: 10 });
    await s.onMessage({ type: 'pcm', epoch: 0, source: 'c', start: 0, pcm: b64(talk(1.5)), anchors: [{ f: 0, m: 0, r: 1 }, { f: 200_000, m: 99, r: 1 }] });
    await s.onMessage({ type: 'end' });
    const segs = posted.filter((m) => m.type === 'seg').map((m) => (m as { body: SegmentBody }).body);
    expect(segs).toHaveLength(1);
    expect(segs[0]).toMatchObject({ seq: 10, start_frame: 0, end_frame: 24000, format: 'opus', sha256: 'h'.repeat(64), anchors: [{ f: 0, m: 0, r: 1 }] });
    expect(posted.at(-1)).toEqual({ type: 'ended' });
  });

  it('格式改为 WAV 后按 WAV 编；Opus 编码出错时这一段改传 WAV', async () => {
    const { s, posted } = setup(async () => {
      throw new Error('encoder');
    });
    await s.onMessage({ type: 'rules', rules: R, seq: 0 });
    await s.onMessage({ type: 'pcm', epoch: 0, source: 'c', start: 0, pcm: b64(talk(1)), anchors: [{ f: 0, m: 0, r: 1 }] });
    await s.onMessage({ type: 'end' });
    const seg = (posted[0] as { body: SegmentBody }).body;
    expect(seg.format).toBe('wav');
    expect(Buffer.from(seg.audio!, 'base64').subarray(0, 4).toString()).toBe('RIFF');
  });

  it('连接断开（关页）：手上的尾巴切下，交插件后台上传', async () => {
    const { s, posted, tails } = setup();
    await s.onMessage({ type: 'rules', rules: R, seq: 3 });
    await s.onMessage({ type: 'pcm', epoch: 0, source: 'c', start: 0, pcm: b64(talk(1)), anchors: [{ f: 0, m: 0, r: 1 }] });
    await s.disconnected();
    expect(posted).toEqual([]);
    expect(tails).toHaveLength(1);
    expect(tails[0]).toMatchObject({ seq: 3, start_frame: 0, end_frame: 16000 });
  });
});

describe('时间点均匀挑选（独立审查 L1）', () => {
  it('多于 60 个时均匀挑 60 个，含头尾；不多于时原样', async () => {
    const { spread } = await import('./session');
    const list = Array.from({ length: 141 }, (_, i) => i);
    const got = spread(list, 60);
    expect(got).toHaveLength(60);
    expect(got[0]).toBe(0);
    expect(got[59]).toBe(140);
    expect(got.every((x, i) => i === 0 || x > got[i - 1])).toBe(true);
    expect(got.filter((x) => x < 70).length).toBeGreaterThan(25); // 前半段也有
    expect(spread([1, 2, 3], 60)).toEqual([1, 2, 3]);
  });
});
