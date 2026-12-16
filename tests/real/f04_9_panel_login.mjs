// F04.9 交付前真实检查（PLAN-009-v1-F04.9 Q6）：测试浏览器（~/.vco-test-profile/m2 的副本）从插件面板“登录 / 注册”，
// 在本机网站用邮箱 + 密码 + 校验码登录测试账户 f07-real，确认插件登录。只打开本机网站与插件面板，不打开 YouTube / X，不调用模型（费用 0）。
//   set -a; . ~/.config/vco-m0/test-account.env; set +a; node tests/real/f04_9_panel_login.mjs <结果文件.json>
import { chromium } from '@playwright/test';
import { launchArgs } from './guard.mjs';
import * as H from './helpers.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const OUT = process.argv[2];
const EMAIL = 'f07-real@example.com';
const result = { name: '插件面板登录 / 注册（真实开发服务，密码登录）', env: H.ENV.name, at: new Date().toISOString() };
const problem = H.envProblem();
if (problem || !H.TEST_PASSWORD) {
  result.result = '需人工验证';
  result.note = problem || '没有设置 VCO_REAL_TEST_PASSWORD';
} else {
  const dir = H.copyProfile(path.join(os.homedir(), '.vco-test-profile/m2'), 'vco-f049-');
  const ctx = await chromium.launchPersistentContext(dir, { channel: 'chromium', headless: false, locale: 'zh-CN', viewport: { width: 1280, height: 860 }, args: launchArgs(H.ENV.ext, {}) });
  try {
    const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
    const extId = new URL(sw.url()).host;
    // 先退出：清网站登录（ISS-096 未做前插件退出不会让网站退出）与插件本地登录
    await ctx.clearCookies({ domain: new URL(H.ENV.site).hostname });
    await sw.evaluate(async () => {
      await chrome.storage.session.remove(['access', 'captures', 'saved', 'jobs']);
      await chrome.storage.local.remove(['refresh', 'user', 'pending', 'loginNotice']);
    });
    const popup = await ctx.newPage();
    await popup.goto(`chrome-extension://${extId}/popup.html`);
    result.prompt = await popup.locator('.ext-body .notice').first().textContent();
    const lp = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('from=extension'), timeout: 15000 });
    await popup.getByRole('button', { name: '登录 / 注册' }).click();
    const login = await lp;
    await login.fill('#email', EMAIL);
    await login.fill('#password', H.TEST_PASSWORD);
    const img = login.locator('img[data-captcha-id]');
    await img.waitFor({ timeout: 15000 });
    const cid = await img.getAttribute('data-captcha-id');
    const answer = (await (await fetch(`${H.ENV.api}/dev/captcha-answer?captcha_id=${encodeURIComponent(cid)}`)).json()).answer;
    await login.fill('#captcha', answer);
    await login.screenshot({ path: OUT.replace(/\.json$/, '-login.png') });
    await login.click('#login-form button[type=submit]');
    await login.waitForEvent('close', { timeout: 15000 }).catch(() => undefined);
    const ok = await H.panelShows(ctx, sw, EMAIL);
    const check = await ctx.newPage();
    await check.goto(`chrome-extension://${extId}/popup.html`);
    await check.screenshot({ path: OUT.replace(/\.json$/, '-panel.png') });
    result.panelAccount = await check.locator('.ext-account').textContent();
    result.result = ok ? '通过' : '失败';
  } catch (e) {
    result.result = '失败';
    result.error = String(e?.message ?? e).slice(0, 500);
  } finally {
    await ctx.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result));
