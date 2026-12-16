/// <reference types="node" />
// PLAN-037-v1（ISS-237）：语言代码规则在插件（isLangTag、normalizeTag）和后端（vco/domain/catalog.py）各有一份；
// 两边都按共用用例表 packages/contracts/src/language-tags.json 核对，后端那一半在 services/backend/tests/test_iss237.py。
import fs from 'node:fs';
import { expect, it } from 'vitest';
import { isLangTag, isUndetermined, normalizeTag } from './types';

interface Case {
  input: string;
  valid: boolean;
  canonical: string | null;
  undetermined: boolean | null;
}
const table = JSON.parse(fs.readFileSync(new URL('../../../../packages/contracts/src/language-tags.json', import.meta.url), 'utf8')) as { cases: Case[] };

it('the shared table has both valid and invalid cases', () => {
  expect(table.cases.filter((c) => c.valid).length).toBeGreaterThan(5);
  expect(table.cases.filter((c) => !c.valid).length).toBeGreaterThan(5);
});

it.each(table.cases)('isLangTag($input) matches the shared table', (c) => {
  expect(isLangTag(c.input)).toBe(c.valid);
});

it.each(table.cases.filter((c) => c.valid))('normalizeTag($input) gives the canonical form in the shared table', (c) => {
  expect(normalizeTag(c.input)).toBe(c.canonical);
});

// PLAN-038-v1（ISS-238）：面板手输 und / mul 系按“自动识别”，判断规则和后端 is_undetermined 相同；不合法的代码不算
it.each(table.cases)('isUndetermined($input) matches the shared table', (c) => {
  expect(isUndetermined(c.input)).toBe(c.valid ? c.undetermined : false);
});
