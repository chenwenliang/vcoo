import { describe, expect, it } from 'vitest';
import { ApiError } from '@vco/contracts';
import { translate } from '@vco/i18n';
import { startOutcome, uploadFailure } from './start-outcome';

describe('上传字幕出错时面板显示哪句（ISS-208）', () => {
  const invalid = (details: Record<string, unknown>) => new ApiError('job.invalid_transition', 409, false, details);

  it('需要配置时内容不合格（不能直接转为失败）：这份字幕无法使用', () => {
    expect(uploadFailure(invalid({ from: 'blocked_configuration', to: 'failed' }))).toBe('rejected');
  });

  it('其他状态不对（任务不在可上传的状态、不是字幕路径）：仍是没能开始', () => {
    expect(uploadFailure(invalid({ from: 'running', to: 'source_track' }))).toBe('error');
    expect(uploadFailure(invalid({ from: 'blocked_configuration', to: 'source_track' }))).toBe('error');
    expect(uploadFailure(invalid({}))).toBe('error');
  });

  it('其他错误码：仍是没能开始', () => {
    expect(uploadFailure(new ApiError('job.source_exists', 409, false, { from: 'blocked_configuration', to: 'failed' }))).toBe('error');
    expect(uploadFailure(new ApiError('request.invalid', 422))).toBe('error');
    expect(uploadFailure(new ApiError('internal', 500, true))).toBe('error');
  });

  it('断网等不是接口回答的错误：仍是没能开始', () => {
    expect(uploadFailure(new TypeError('Failed to fetch'))).toBe('error');
    expect(uploadFailure(undefined)).toBe('error');
  });

  it('面板对 rejected 用的是已有的那句话', () => {
    expect(translate('zh', 'popup.sourceRejected')).toBe('这份字幕无法使用（时间或内容异常），已停止。');
    expect(translate('zh', 'popup.startFailed')).toBe('没能开始翻译，请稍后再试。');
  });
});

describe('录不到声音的提示（F09.2）', () => {
  it('浏览器不支持与录不到声音分开', () => {
    expect(startOutcome({ result: 'noaudio', reason: 'unsupported' })).toBe('unsupported');
    expect(startOutcome({ result: 'noaudio', reason: 'no_audio' })).toBe('noaudio');
    expect(startOutcome({ result: 'capture', reason: 'no_response' })).toBe('capture');
  });

  it('三种语言的文字', () => {
    expect(translate('zh', 'popup.noAudio')).toBe('这个视频录不到声音（可能受版权保护，或视频本身没有声音），暂不支持生成字幕。');
    expect(translate('zh', 'popup.captureUnsupported')).toBe('当前浏览器版本不支持录视频声音，请把 Chrome 更新到最新版本后再试。');
    expect(translate('zh', 'job_error.job.blocked_expired')).toBe('“需要处理”超过 24 小时没有处理，已自动停止；已生成的字幕已保存。');
    for (const lang of ['en', 'ja'] as const) {
      for (const k of ['popup.noAudio', 'popup.captureUnsupported', 'job_error.job.blocked_expired']) {
        expect(translate(lang, k)).not.toBe(k);
        expect(translate(lang, k)).not.toBe(translate('zh', k));
      }
    }
    expect(translate('en', 'popup.noAudio')).not.toMatch(/whole tab/);
  });
});
