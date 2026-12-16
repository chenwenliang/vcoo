import { describe, expect, it } from 'vitest';
import { autoStartNote } from './auto-note';
import type { Job } from '@vco/contracts';

describe('自动开始后的说明（F10.7-v2；PLAN-006-v2-ISS-088-089-r1 补充 A）', () => {
  it('开始了 / 字幕被作者改过 / 录不到声音 / 已经完整', () => {
    expect(autoStartNote({ result: 'job', job: {} as Job })).toBe('started');
    expect(autoStartNote({ result: 'changed' })).toBe('changed');
    expect(autoStartNote({ result: 'noaudio', reason: 'no_audio' })).toBe('noAudio');
    expect(autoStartNote({ result: 'cache' })).toBe('done');
  });

  it('页面上的视频变了、暂时认不出这个视频：没能自动开始（不建任务、不花钱）', () => {
    expect(autoStartNote({ result: 'moved' })).toBe('failed');
    expect(autoStartNote({ result: 'notready' })).toBe('failed');
  });

  it('其余开始失败都是没能自动开始', () => {
    for (const result of ['capture', 'active', 'rejected', 'unavailable', 'error', 'notcontinuable'] as const) expect(autoStartNote({ result })).toBe('failed');
  });
});
