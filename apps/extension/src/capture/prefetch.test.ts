import { describe, expect, it } from 'vitest';
import { END_GUARD_MS, EXTRA_MS, Joiner, LATENCY_MS, latencyFor, OUTPUT_LATENCY_REF_MS, placeBlocks, prefetchEndMs, READ_SHIFT_MS, type Block } from './prefetch';

const block = (mediaNowUs: number, frames = 1024, sampleRate = 48000): Block => ({ mediaNowUs, frames, sampleRate, mono: new Float32Array(frames) });

describe('字幕缓冲预读（S2b 来源 B）', () => {
  it('每块的视频位置：按样本数首尾相接（8 倍速 1024 样本 = 170.7 毫秒视频），基准扣录音延迟 × 倍速、取中位数（个别块到得晚不影响）', () => {
    const dur = (1024 / 48000) * 1e6 * 8;
    const latency = 40_000 * 8;
    // 真实开头 10 秒；每块读到时播放位置 = 块末尾 + 延迟 × 倍速；第 3 块到得晚 200 毫秒视频
    const blocks = Array.from({ length: 9 }, (_, i) => block(10e6 + (i + 1) * dur + latency + (i === 2 ? 200_000 : 0)));
    const starts = placeBlocks(blocks, 8, 40);
    expect(starts[0]).toBeCloseTo(10e6, 0);
    expect(starts[5] - starts[4]).toBeCloseTo(dur, 3);
  });

  it('按声音输出延迟修正（ISS-062）：蓝牙耳机输出延迟大时，读到声音时的播放位置更落后，按“多出的输出延迟 × 倍速”往后修正', () => {
    expect(latencyFor(null)).toBe(LATENCY_MS); // 读不到：不修正
    expect(latencyFor(OUTPUT_LATENCY_REF_MS)).toBe(LATENCY_MS + READ_SHIFT_MS); // 与校准时相同：只扣掉读取本身带来的偏移
    const dur = (1024 / 48000) * 1e6 * 8;
    // AirPods（168 毫秒）：播放位置比扬声器时再落后（168 − 基准）毫秒 × 8；修正后仍放回真实位置 10 秒
    const extra = (168 - OUTPUT_LATENCY_REF_MS) * 1000 * 8;
    const blocks = Array.from({ length: 9 }, (_, i) => block(10e6 + (i + 1) * dur + (LATENCY_MS + READ_SHIFT_MS) * 1000 * 8 - extra));
    expect(placeBlocks(blocks, 8, latencyFor(168))[0]).toBeCloseTo(10e6, 0);
    expect(10e6 - placeBlocks(blocks, 8, LATENCY_MS + READ_SHIFT_MS)[0]).toBeCloseTo(extra, 0); // 不按输出延迟修正时被标早约 1.1 秒（M2.9 实测）
  });

  it('相邻两次预读：重叠的 1 秒去掉、帧号接上、同一段号；跳开（拖动）另起一段', () => {
    const got: [number, number, number][] = [];
    let n = 0;
    const j = new Joiner({ alloc: () => ++n, pushAhead: (_s, epoch, start, pcm) => got.push([epoch, start, pcm.length]) });
    j.push(0, new Int16Array(16000 * 31)); // 第一次：0–31 秒
    j.push(16000 * 29, new Int16Array(16000 * 32)); // 第二次：29–61 秒，与上一次重叠 2 秒
    expect(got[1]).toEqual([1, 16000 * 31, 16000 * 30]);
    j.push(16000 * 200, new Int16Array(16000)); // 拖到 200 秒
    expect(got[2][0]).toBe(2);
    j.push(16000 * 199, new Int16Array(16000)); // 完全在已上传部分之内：不上传
    expect(got.length).toBe(3);
  });

  it('ISS-182：预读终点停在片尾前 END_GUARD_MS（1 秒），不让视频真正播完（X 会把之后的接着播立即暂停）；不到片尾的窗口照旧多读 1 秒', () => {
    expect(END_GUARD_MS).toBe(1000);
    expect(prefetchEndMs(60_000, 60_000)).toBe(59_000); // 窗口到片尾：停在片尾前 1 秒
    expect(prefetchEndMs(60_000, 59_500)).toBe(59_000); // 多读的 1 秒也不越过留白
    expect(prefetchEndMs(120_000, 30_000)).toBe(30_000 + EXTRA_MS); // 不到片尾：照旧
    expect(prefetchEndMs(120_000, 118_000)).toBe(119_000);
  });
});
