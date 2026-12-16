import { describe, expect, it } from 'vitest';
import en from '../../../../packages/i18n/src/en.json';
import ja from '../../../../packages/i18n/src/ja.json';
import zh from '../../../../packages/i18n/src/zh.json';
import { legalSections, type LegalKind } from './content';
import { needsTerms } from '../layout';

const PACKS: Record<string, Record<string, string>> = { zh, en, ja };

describe('注册协议与隐私说明的内容清单（F04.8）', () => {
  for (const kind of ['terms', 'privacy'] as LegalKind[]) {
    it(`${kind}：清单里的每个键三语都有，语言包里没有清单之外的段落`, () => {
      const listed = new Set(legalSections(kind).flatMap((s) => [s.title, ...s.paragraphs]));
      for (const [lang, pack] of Object.entries(PACKS)) {
        for (const k of listed) expect(pack[k], `${lang} ${k}`).toBeTruthy();
        const inPack = Object.keys(pack).filter((k) => k.startsWith(`legal.${kind}.s`));
        expect(new Set(inPack), lang).toEqual(listed);
      }
    });
  }
  it('节数：注册协议 9 节、隐私说明 9 节（隐私说明 1.1 按 PROTO-002-v3 加“管理员访问”，F18.3）', () => {
    expect(legalSections('terms')).toHaveLength(9);
    expect(legalSections('privacy')).toHaveLength(9);
  });
});

describe('是否需要补同意', () => {
  it('未登录不需要；没同意过、同意的是旧版本需要；同意当前版本不需要', () => {
    expect(needsTerms(null)).toBe(false);
    expect(needsTerms({ terms: { accepted_version: null, current_version: '1.0' } })).toBe(true);
    expect(needsTerms({ terms: { accepted_version: '0.9', current_version: '1.0' } })).toBe(true);
    expect(needsTerms({ terms: { accepted_version: '1.0', current_version: '1.0' } })).toBe(false);
  });
});
