import { describe, expect, it } from 'vitest';
import fixture from './rules.fixture.json';
import { chooseCut, firstSpeech, isSilent, speechFlags, type AudioRules } from './rules';

/** 原后端（S3 以前 worker/vad.py）的数字；产品里由后端设置发来（config.audio_*），这里只用来和原后端算出的结果对照 */
const R: AudioRules = {
  format: 'opus',
  bitrate: 24000,
  vad_on: fixture.params.ON,
  vad_off: fixture.params.OFF,
  min_gap_s: fixture.params.MIN_GAP_S,
  min_speech_s: fixture.params.MIN_SPEECH_S,
  min_seg_s: 2,
  target_seg_s: fixture.params.TARGET_SEG_S,
  max_seg_s: fixture.params.MAX_SEG_S,
  lead_keep_s: 0.1,
  idle_flush_s: 2.5,
  ahead_flush_s: 8,
  ahead_stall_s: 5,
  ahead_stall_window_s: 30,
  ahead_quiet_flush_s: 0.5,
};

describe('切段规则与原后端完全一致（ISS-181 S3 D3）', () => {
  it('400 组随机说话概率：切点、静音、第一个说话格都与原后端相同', () => {
    let n = 0;
    for (const c of fixture.cases) {
      expect(chooseCut(c.probs, c.min_s, c.flush, R), JSON.stringify({ i: n, min_s: c.min_s, flush: c.flush })).toBe(c.cut);
      expect(isSilent(c.probs, R)).toBe(c.silent);
      expect(firstSpeech(c.probs, R)).toBe(c.first);
      n++;
    }
    expect(n).toBe(400);
  });

  it('开 / 关两个门槛：说话中降到“关”以下才算停下', () => {
    expect(speechFlags([0.4, 0.6, 0.4, 0.34, 0.5], R)).toEqual([false, true, true, false, true]);
  });

  it('数字由后端发来：换了数字结果跟着变', () => {
    const probs = [...Array(100).fill(0.9), ...Array(10).fill(0.1), ...Array(100).fill(0.9)];
    expect(chooseCut(probs, 2, false, R)).toBe(102); // 停顿满 6 格（0.2 秒）处往回半个停顿：切在停顿中间
    expect(chooseCut(probs, 2, false, { ...R, min_gap_s: 0.5 })).toBeNull(); // 要 16 格的停顿：不够
    expect(chooseCut(probs, 6, false, R)).toBeNull(); // Groq 每段至少 6 秒
  });
});
