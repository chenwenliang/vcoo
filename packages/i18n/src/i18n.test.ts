/// <reference types="node" />
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { errorText, fromBrowser, packs, translate } from './index';

const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',');

describe('language packs', () => {
  it('every key exists in all three languages and is non-empty', () => {
    const keys = Object.keys(packs.zh);
    for (const lang of ['en', 'ja'] as const) {
      expect(Object.keys(packs[lang]).sort()).toEqual([...keys].sort());
      for (const k of keys) expect(packs[lang][k].trim().length, `${lang}:${k}`).toBeGreaterThan(0);
    }
  });

  it('placeholders match across languages', () => {
    for (const k of Object.keys(packs.zh)) {
      expect(placeholders(packs.en[k]), k).toBe(placeholders(packs.zh[k]));
      expect(placeholders(packs.ja[k]), k).toBe(placeholders(packs.zh[k]));
    }
  });

  it('no Chinese left in English pack and no untranslated copies in Japanese', () => {
    const han = /[㐀-鿿]/;
    for (const [k, v] of Object.entries(packs.en)) expect(han.test(v), `en:${k} ${v}`).toBe(false);
    for (const [k, v] of Object.entries(packs.ja)) if (han.test(packs.zh[k]) && packs.zh[k].length > 4) expect(v, `ja:${k}`).not.toBe(packs.zh[k]);
  });

  it('every backend error code has a message in every language', () => {
    const codes: { errors: string[]; job_errors: string[] } = JSON.parse(fs.readFileSync(new URL('../../contracts/src/error-codes.json', import.meta.url), 'utf8'));
    for (const lang of ['zh', 'en', 'ja'] as const) {
      for (const c of codes.errors) expect(packs[lang][`error.${c}`], `${lang} error.${c}`).toBeTruthy();
      for (const c of codes.job_errors) expect(packs[lang][`job_error.${c}`], `${lang} job_error.${c}`).toBeTruthy();
      // 服务出错类：语音识别另有一套文字（ISS-051）
      for (const c of codes.job_errors.filter((x) => x.startsWith('model.'))) expect(packs[lang][`job_error.asr.${c}`], `${lang} job_error.asr.${c}`).toBeTruthy();
    }
  });

  // ISS-246：运营方不写“Vco.ai”；ISS-177：删除账户后字幕转为平台公共字幕、给别人的授权照常有效，不能说“停止共享”（PLAN-043-v1）
  it('legal texts name no operator and do not say deleting the account stops sharing', () => {
    for (const lang of ['zh', 'en', 'ja'] as const) {
      for (const [k, v] of Object.entries(packs[lang])) if (k.startsWith('legal.') || k.startsWith('settings.account.delete')) expect(v, `${lang}:${k}`).not.toMatch(/vco\.ai/i);
    }
    const sharing = { zh: /共享/, en: /shar(e|ing)/i, ja: /共有/ };
    for (const k of ['legal.privacy.s7.p1', 'settings.account.deleteDesc', 'settings.account.deleteConfirmBody']) {
      for (const lang of ['zh', 'en', 'ja'] as const) expect(packs[lang][k], `${lang}:${k}`).not.toMatch(sharing[lang]);
    }
  });
});

describe('runtime', () => {
  it('browser language rule (R19)', () => {
    expect(fromBrowser(['zh-TW'])).toBe('zh');
    expect(fromBrowser(['ja-JP', 'en'])).toBe('ja');
    expect(fromBrowser(['fr-FR', 'zh-CN'])).toBe('en');
    expect(fromBrowser([])).toBe('en');
  });
  it('placeholders and unknown error codes', () => {
    expect(translate('en', 'done.body', { email: 'a@b.com' })).toBe('Welcome to VCO. You’re logged in as a@b.com'); // F04.9：原用的验证码文字已删除
    expect(errorText('ja', 'auth.bad_credentials')).toBe('メールアドレスまたはパスワードが正しくありません。');
    expect(errorText('zh', 'something.unknown')).toBe(packs.zh['error.internal']);
  });
});
