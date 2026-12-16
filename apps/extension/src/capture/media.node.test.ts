/// <reference types="node" />
// 需要 Node（用 ffmpeg 生成样本）：由 vitest 运行；类型检查时用上面引用的 Node 类型说明（B1）

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { AudioExtractor, opusDuration, primingSeconds, sniff } from './media';

// 本机用 ffmpeg 生成样本（不访问网站）：4 秒正弦声音 + 画面，分别为 WebM/Opus 与分段 MP4/AAC
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-media-'));
const files: Record<string, Uint8Array> = {};

beforeAll(() => {
  const gen = (name: string, args: string[]) => {
    const out = path.join(dir, name);
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', ...args, out]);
    files[name] = new Uint8Array(fs.readFileSync(out));
  };
  gen('a.webm', ['-c:a', 'libopus', '-b:a', '64k']);
  gen('a.mp4', ['-c:a', 'aac', '-b:a', '64k', '-ar', '44100', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-frag_duration', '500000']);
});

/** 按 appendBuffer 的样子分块送入 */
function feed(x: AudioExtractor, data: Uint8Array, size = 3000) {
  const frames = [];
  for (let i = 0; i < data.length; i += size) frames.push(...x.push(data.slice(i, i + size)));
  return frames;
}

describe('来源 A：从播放器数据里拆出声音帧（S2b）', () => {
  it('WebM/Opus：认出声音轨道，帧时间连续、覆盖整段', () => {
    const x = new AudioExtractor('audio/webm; codecs="opus"');
    const frames = feed(x, files['a.webm']);
    expect(x.config?.codec).toBe('opus');
    expect(x.config?.sampleRate).toBe(48000);
    expect(frames.length).toBeGreaterThan(150);
    for (let i = 1; i < frames.length; i++) expect(Math.abs(frames[i].t - (frames[i - 1].t + frames[i - 1].d))).toBeLessThan(0.002);
    expect(frames.at(-1)!.t + frames.at(-1)!.d).toBeGreaterThan(3.9);
  });

  it('分段 MP4/AAC：取出解码配置与每帧时间（每帧 1024 个样本）', () => {
    const x = new AudioExtractor('audio/mp4; codecs="mp4a.40.2"');
    const frames = feed(x, files['a.mp4']);
    expect(x.config?.codec).toBe('mp4a.40.2');
    expect(x.config?.sampleRate).toBe(44100);
    expect(x.config?.description?.length).toBeGreaterThanOrEqual(2);
    expect(frames.length).toBeGreaterThan(150);
    expect(frames[1].t - frames[0].t).toBeCloseTo(1024 / 44100, 5);
    expect(primingSeconds(x.config!)).toBeCloseTo(0.0232, 4);
  });

  it('点开始后才挂接（没看到开头的初始化段、不知道格式）：WebM 按数据特征认出是 Opus 声音', () => {
    const all = files['a.webm'];
    const cluster = all.findIndex((_, i) => all[i] === 0x1f && all[i + 1] === 0x43 && all[i + 2] === 0xb6 && all[i + 3] === 0x75);
    expect(cluster).toBeGreaterThan(0);
    const x = new AudioExtractor();
    const frames = feed(x, all.slice(cluster));
    expect(x.isVideo).toBe(false);
    expect(x.config?.codec).toBe('opus');
    expect(frames.length).toBeGreaterThan(150);
  });

  it('点开始后才挂接：MP4 没有初始化段也认出 AAC，按 44100 计时', () => {
    const all = files['a.mp4'];
    const moof = all.findIndex((_, i) => all[i + 4] === 0x6d && all[i + 5] === 0x6f && all[i + 6] === 0x6f && all[i + 7] === 0x66 && i > 8);
    const x = new AudioExtractor();
    const frames = feed(x, all.slice(moof));
    expect(x.config?.codec).toBe('mp4a.40.2');
    expect(frames.length).toBeGreaterThan(100);
  });

  it('画面数据与认不出的数据：不取任何东西', () => {
    const v = new AudioExtractor('video/webm; codecs="vp9"');
    expect(v.push(files['a.webm'])).toEqual([]);
    const junk = new AudioExtractor();
    expect(junk.push(new Uint8Array(5000).fill(7))).toEqual([]);
    expect(sniff(new Uint8Array([1, 2, 3]))).toBeNull();
  });

  it('Opus 帧时长按帧头计算', () => {
    expect(opusDuration(new Uint8Array([0xfc]))).toBeCloseTo(0.02); // 配置 31：20 毫秒
    expect(opusDuration(new Uint8Array([(3 << 3) | 0]))).toBeCloseTo(0.06);
  });
});
