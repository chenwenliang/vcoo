import { describe, expect, it } from 'vitest';
import { translate, type UiLang } from '@vco/i18n';
import { shareNote } from './Share';

/** 不能共享时的门槛说明（ISS-078：英文按单复数） */
const entry = (minMs: number, totalMs: number | null) => ({ sharing_enabled: false, share_block: 'below_threshold', share_min_ms: minMs, share_min_percent: 50, coverage: { total_ms: totalMs } }) as never;
const t = (lang: UiLang) => (k: string, p?: Record<string, string | number>) => translate(lang, k, p);

describe('共享门槛说明（ISS-078）', () => {
  it('英文：1 分钟用单数，其他用复数', () => {
    expect(shareNote(t('en'), entry(60_000, 600_000))).toBe('Not enough subtitles to share yet (needs 1 minute or 50%).');
    expect(shareNote(t('en'), entry(60_000, null))).toBe('Not enough subtitles to share yet (needs 1 minute).');
    expect(shareNote(t('en'), entry(120_000, 600_000))).toBe('Not enough subtitles to share yet (needs 2 minutes or 50%).');
    expect(shareNote(t('en'), entry(90_000, null))).toBe('Not enough subtitles to share yet (needs 1.5 minutes).');
  });
  it('中文、日文不受影响', () => {
    expect(shareNote(t('zh'), entry(60_000, 600_000))).toBe('字幕还太少，暂时不能共享（需满 1 分钟或 50%）。');
    expect(shareNote(t('ja'), entry(60_000, null))).toBe('字幕がまだ少ないため、共有できません（1 分以上が必要）。');
  });
});
