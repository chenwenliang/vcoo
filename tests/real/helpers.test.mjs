import { describe, expect, it } from 'vitest';
import { GuardStop, PlatformLimited, STATUS } from './guard.mjs';
import { isTarget, mergeRanges, overlapMs, ProductError, readyAtSpeechCheck, recordError, resultOf, T, Tprefix, wholeCheck } from './helpers.mjs';

describe('真实测试共用部分（A7，M4.3）', () => {
  it('界面文字从语言包读；键不存在立即报错', () => {
    expect(T('popup.saved.continue')).toBe('用这份，补上缺的部分');
    expect(T('popup.saved.loadOnly')).toBe('只看已有的部分');
    expect(T('cov.pct', { pct: 40, a: '1:00', b: '2:30' })).toBe('已有 40%（1:00 / 2:30）');
    expect(Tprefix('popup.saved.foundPartial')).toBe('找到你保存的部分字幕（');
    expect(() => T('popup.no.such.key')).toThrow(/没有/);
  });

  it('合并时间段：相邻空隙不超过 joinMs 的并成一段，空段与倒置段丢掉', () => {
    expect(mergeRanges([[5000, 9000], [0, 4000], [9500, 12000], [20000, 20000]], 0)).toEqual([[0, 4000], [5000, 9000], [9500, 12000]]);
    expect(mergeRanges([[5000, 9000], [0, 4000], [9500, 12000]], 1500)).toEqual([[0, 12000]]);
  });

  it('重叠秒数：跨边界的段只算重叠部分，已有部分重叠时不重复计算', () => {
    expect(overlapMs([[10000, 17500]], [[0, 12000]])).toBe(2000);
    expect(overlapMs([[0, 10000]], [[0, 6000], [4000, 8000]])).toBe(8000);
    expect(overlapMs([[20000, 30000]], [[0, 12000]])).toBe(0);
  });

  it('整段算处理完：首尾各 3 秒、中间 3 秒以内的空隙都算（2026-10-17 用户决定），超过的列为缺口', () => {
    expect(wholeCheck([[3000, 50000], [53000, 97000]], 100000, 3000, 3000)).toEqual({ whole: true, holes: [] });
    expect(wholeCheck([[3001, 100000]], 100000, 3000, 3000).holes).toEqual([[0, 3001]]);
    expect(wholeCheck([[0, 50000], [53001, 100000]], 100000, 3000, 3000).holes).toEqual([[50000, 53001]]);
    expect(wholeCheck([[0, 96999]], 100000, 3000, 3000).holes).toEqual([[96999, 100000]]);
    expect(wholeCheck([], 100000, 3000, 3000).whole).toBe(false);
    expect(wholeCheck([[0, 100000]], 0, 3000, 3000).whole).toBe(false);
  });

  it('浮窗是不是译文：“这一段还没有字幕”与灰色原文都不算（M4.3 核查 S2）', () => {
    const base = { visible: true, sim: '', original: false, gap: false };
    expect(isTarget({ ...base, target: '你好，这是译文' }, 'zh-Hans')).toBe(true);
    expect(isTarget({ ...base, target: T('overlay.gap'), gap: true, original: true }, 'zh-Hans')).toBe(false);
    expect(isTarget({ ...base, target: '日本語の原文です', original: true }, 'zh-Hans')).toBe(false);
    expect(isTarget({ ...base, target: 'Hello there', original: false }, 'en')).toBe(true);
    expect(isTarget({ ...base, target: '你好' }, 'en')).toBe(false);
    expect(isTarget({ ...base, target: '監査人のように証拠を' }, 'ja')).toBe(true);
    expect(isTarget({ ...base, target: 'Hello there' }, 'ja')).toBe(false);
    expect(isTarget({ ...base, target: 'Hello there', original: true }, 'ja')).toBe(false);
    expect(isTarget({ ...base, target: '你好，这是译文', full: '你好，这是译文' }, 'ja')).toBe(false);
    expect(isTarget({ ...base, target: '私の悩み', full: '監査人のように。私の悩み' }, 'ja')).toBe(true);
    expect(isTarget({ ...base, target: '監査人', full: '監査人のように証拠を' }, 'ja')).toBe(true);
    expect(isTarget({ ...base, target: 'Привет' }, 'ru')).toBe(true);
    expect(isTarget({ ...base, target: 'Hello' }, 'ru')).toBe(false);
    expect(isTarget({ ...base, visible: false, target: '你好' }, 'zh-Hans')).toBe(false);
    expect(isTarget({ ...base, sim: '模拟', target: '你好' }, 'zh-Hans')).toBe(false); // 真实运行时，模拟字幕不算
  });

  it('结果四种之一：产品问题记失败，脚本出错记需人工验证并标明（M4.3 核查 S11）', () => {
    const rec = (err) => { const r = { checks: { a: { ok: true } } }; recordError(r, err, { PlatformLimited, GuardStop }); return r; };
    expect(resultOf({ checks: { a: { ok: true }, b: { ok: true } } }, STATUS)).toBe(STATUS.PASS);
    expect(resultOf({ checks: { a: { ok: true }, b: { ok: false } } }, STATUS)).toBe(STATUS.FAIL);
    expect(resultOf({ checks: {} }, STATUS)).toBe(STATUS.FAIL);
    expect(resultOf(rec(new ProductError('没有建任务')), STATUS)).toBe(STATUS.FAIL);
    const scriptErr = rec(new Error('locator.click: Timeout 15000ms exceeded'));
    expect(scriptErr.scriptError).toBe(true);
    expect(resultOf(scriptErr, STATUS)).toBe(STATUS.MANUAL);
    expect(resultOf(rec(new PlatformLimited('youtube', '机器人验证')), STATUS)).toBe(STATUS.LIMITED);
    expect(resultOf(rec(new GuardStop('今天已打开过')), STATUS)).toBe(STATUS.MANUAL);
  });

  it('开口说话时已是译文：后台口径有可算的句子时按后台；没有（0/0，如短视频播放前整段已准备好，ISS-181 S1 X 冒烟）时按浮窗取样', () => {
    expect(readyAtSpeechCheck({ ready: 19, checked: 20, ratio: 0.95 }, { ready: 1, checked: 10, ratio: 0.1 }).ok).toBe(true);
    expect(readyAtSpeechCheck({ ready: 5, checked: 20, ratio: 0.25 }, { ready: 10, checked: 10, ratio: 1 }).ok).toBe(false);
    const empty = readyAtSpeechCheck({ ready: 0, checked: 0, ratio: null }, { ready: 7, checked: 7, ratio: 1 });
    expect(empty.ok).toBe(true);
    expect(empty.note).toContain('按浮窗实际显示判断');
    expect(readyAtSpeechCheck({ ready: 0, checked: 0, ratio: null }, { ready: 3, checked: 7, ratio: 3 / 7 }).ok).toBe(false);
    expect(readyAtSpeechCheck({ ready: 0, checked: 0, ratio: null }, { ready: 0, checked: 0, ratio: null }).ok).toBe(false); // 两边都没有可算的：不判通过
    expect(readyAtSpeechCheck({ ready: 0, checked: 0, ratio: null }, undefined).ok).toBe(false);
  });
});
