/**
 * PLAN-015-v1-A2（ISS-135）：设置页“测试连接”遇到新的两种拒绝时显示的文字。
 * 独立测试服务（scripts/e2e.sh：网站 8810、API 8800，模拟模型）。服务端的真实行为（测试期间改配置、同时测两次）由后端 tests/test_iss135_141.py 检查；
 * 这里用 page.route 让测试连接的请求直接得到这两种回答（模拟），只检查网站显示的文字与语言包一致。
 */
import { chromium, expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { passwordLogin } from './helpers/auth';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EVIDENCE = path.resolve(ROOT, process.env.VCO_EVIDENCE_DIR ?? '.dev-logs/e2e/evidence', 'iss135');
const pack = (l: string): Record<string, string> => JSON.parse(fs.readFileSync(path.join(ROOT, `packages/i18n/src/${l}.json`), 'utf8'));
const uniq = () => `e2e-a2-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
fs.mkdirSync(EVIDENCE, { recursive: true });

// Q3 的文字按 Plan 第四节逐字（语言包里也应是这几句）
const CHANGED = {
  zh: '测试期间配置已修改，这次结果没有采用，请重新测试。',
  en: 'The settings changed during the test, so this result was not used. Please test again.',
  ja: 'テスト中に設定が変更されたため、今回の結果は使用しませんでした。もう一度テストしてください。',
} as const;

for (const lang of ['zh', 'en', 'ja'] as const) {
  test(`测试连接：测试期间配置被改、同一配置正在测试 · ${lang}`, async () => {
    const W = pack(lang);
    expect(W['error.profile.changed_during_test']).toBe(CHANGED[lang]);
    const b = await chromium.launch({ channel: 'chromium' });
    const ctx = await b.newContext({ locale: 'zh-CN' });
    const page = await ctx.newPage();
    await page.goto('/login?next=/settings/translation');
    await passwordLogin(page, uniq());
    await expect(page).toHaveURL(/\/settings\/translation/);
    await page.selectOption('select.ui-lang', lang);
    await page.fill('#endpoint', 'https://api.example.com/v1');
    await page.fill('#key', 'sk-e2e-secret-abcd1234');
    const answers = [
      { status: 409, code: 'profile.changed_during_test', text: CHANGED[lang] },
      { status: 429, code: 'auth.rate_limited', text: W['error.auth.rate_limited'] },
    ];
    for (const a of answers) {
      await page.route('**/api/v1/model-profiles/*/test', (r) =>
        r.fulfill({ status: a.status, contentType: 'application/json', body: JSON.stringify({ code: a.code, message: '', retryable: a.status === 429, request_id: 'e2e', details: {} }) }),
      );
      await page.getByRole('button', { name: W['settings.test'], exact: true }).click();
      await page.getByRole('button', { name: W['settings.test.run'] }).click();
      await expect(page.locator('.notice[role=status]')).toHaveText(a.text);
      await page.screenshot({ path: `${EVIDENCE}/${a.code}-${lang}.png`, fullPage: true });
      await page.unroute('**/api/v1/model-profiles/*/test');
    }
    await b.close();
  });
}
