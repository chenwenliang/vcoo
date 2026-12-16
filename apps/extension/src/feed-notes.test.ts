import { describe, expect, it } from 'vitest';
import { feedNoteKinds } from './feed-notes';

describe('X 信息流面板说明（PLAN-006-v2-ISS-088-089-v2）', () => {
  const job = (status: string, source_path: string | null) => ({ id: 'job_a', status, source_path });
  it('字幕翻译（作者字幕 / X 平台自动字幕）还没结束：说明“翻译没有停止”', () => {
    expect(feedNoteKinds(job('running', 'platform_auto'), undefined)).toEqual(['caption']);
    expect(feedNoteKinds(job('created', 'human_caption'), undefined)).toEqual(['caption']);
  });
  it('字幕翻译已结束：不说明', () => {
    for (const st of ['completed', 'partial', 'failed', 'cancelled']) expect(feedNoteKinds(job(st, 'platform_auto'), undefined)).toEqual([]);
  });
  it('录视频声音：只有在这个标签页因离开帖子页停止录音、且就是最近那个任务时才说明“已停止录音”', () => {
    expect(feedNoteKinds(job('running', 'audio'), 'job_a')).toEqual(['audio']);
    expect(feedNoteKinds(job('partial', 'audio'), 'job_a')).toEqual(['audio']);
    expect(feedNoteKinds(job('running', 'audio'), undefined)).toEqual([]); // 没有离开帖子页
    expect(feedNoteKinds(job('running', 'audio'), 'job_old')).toEqual([]); // 之后又开始了别的任务
  });
  it('没有在 X 上开始过任务：不说明', () => {
    expect(feedNoteKinds(null, 'job_a')).toEqual([]);
  });
});
