// F04.11 交付前真实检查（PLAN-009-v1-F04.11-v2 第五节 Q4）：本机开发服务（真实模式）+ 测试浏览器资料（~/.vco-test-profile/m2 的副本）
// + 测试账户 f07-real：面板登录 → 在插件里退出 → 网站一起退出 → 再点“登录 / 注册”看到登录页、不自动登录 → 重新登录；
// 再测一次插件退出时连不上后端：停掉本机开发 API → 退出 → 留下待补做 → 重新启动 API → 打开面板补做 → 网站那份作废。
// 只打开本机网站与插件面板，不打开 YouTube / X，不调用模型（费用 0）。结束时测试账户为退出状态。
// 注意：会短暂停掉本机开发 API（8700）再按 scripts/dev.sh 的命令重新启动（真实模式）。
//   set -a; . ~/.config/vco-m0/test-account.env; set +a; node tests/real/f04_11_logout.mjs <结果文件.json>
import { chromium } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchArgs } from './guard.mjs';
import * as H from './helpers.mjs';

const OUT = process.argv[2];
const EMAIL = 'f07-real@example.com';
const result = { name: '插件与网站一起退出（真实开发服务）', env: H.ENV.name, at: new Date().toISOString(), steps: [] };
const step = (name, ok, extra = {}) => {
  result.steps.push({ name, ok, ...extra });
  if (!ok) throw new Error(`步骤失败：${name}`);
};
const shot = (page, name) => page.screenshot({ path: OUT.replace(/\.json$/, `-${name}.png`) });
const siteMe = (page) => page.request.get(`${H.ENV.api}/me`).then((r) => r.status());
const apiUp = () => fetch(`${H.ENV.api}/health`).then((r) => r.ok, () => false);
const openPairs = () => Number(H.sql(`select count(*) from sessions where user_id = ${H.uid(EMAIL)} and revoked_at is null`));

function stopApi() {
  const pids = execFileSync('lsof', ['-t', '-iTCP:8700', '-sTCP:LISTEN'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
  for (const p of pids) process.kill(Number(p));
}
function startApi() {
  const log = fs.openSync(path.join(H.ROOT, '.dev-logs/api.log'), 'a');
  spawn('.venv/bin/uvicorn', ['vco.api.main:app', '--host', '127.0.0.1', '--port', '8700'], { cwd: path.join(H.ROOT, 'services/backend'), detached: true, stdio: ['ignore', log, log] }).unref();
}

async function fillLogin(page) {
  await page.fill('#email', EMAIL);
  await page.fill('#password', H.TEST_PASSWORD);
  const img = page.locator('img[data-captcha-id]');
  await img.waitFor({ timeout: 15000 });
  await H.sleep(500); // 开发模式会取两次校验码，等稳定
  const cid = await img.getAttribute('data-captcha-id');
  await page.fill('#captcha', (await (await fetch(`${H.ENV.api}/dev/captcha-answer?captcha_id=${encodeURIComponent(cid)}`)).json()).answer);
}

/** 从面板“登录 / 注册”登录，返回面板页。 */
async function panelLogin(ctx, extId) {
  const popup = await ctx.newPage();
  await popup.goto(`chrome-extension://${extId}/popup.html`);
  const lp = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('from=extension'), timeout: 15000 });
  await popup.getByRole('button', { name: H.T('popup.login') }).click();
  const login = await lp;
  await fillLogin(login);
  await login.click('#login-form button[type=submit]');
  await login.waitForEvent('close', { timeout: 15000 }).catch(() => undefined);
  await popup.reload();
  return popup;
}

const problem = H.envProblem();
if (problem || !H.TEST_PASSWORD) {
  result.result = '需人工验证';
  result.note = problem || '没有设置 VCO_REAL_TEST_PASSWORD';
} else {
  const dir = H.copyProfile(path.join(os.homedir(), '.vco-test-profile/m2'), 'vco-f0411-');
  const ctx = await chromium.launchPersistentContext(dir, { channel: 'chromium', headless: false, locale: 'zh-CN', viewport: { width: 1280, height: 860 }, args: launchArgs(H.ENV.ext, {}) });
  try {
    const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
    const extId = new URL(sw.url()).host;
    // 从退出状态开始：清掉副本里网站与插件的旧登录（改动前登录的，没有挂钩记录）
    await ctx.clearCookies({ domain: new URL(H.ENV.site).hostname });
    await sw.evaluate(async () => {
      await chrome.storage.session.remove(['access', 'captures', 'saved', 'jobs']);
      await chrome.storage.local.remove(['refresh', 'user', 'pending', 'loginNotice', 'logoutPending']);
    });

    // 1. 正常网络
    let popup = await panelLogin(ctx, extId);
    step('面板登录后插件显示测试账户', (await popup.locator('.ext-account').textContent())?.includes(EMAIL) ?? false);
    const site = await ctx.newPage();
    await site.goto(`${H.ENV.site}/library`);
    step('网站已登录（资料库）', (await siteMe(site)) === 200 && site.url().includes('/library'));
    await popup.bringToFront();
    await popup.getByRole('button', { name: H.T('popup.logout') }).click();
    await popup.getByRole('button', { name: H.T('popup.login') }).waitFor({ timeout: 15000 });
    step('在插件里退出：插件显示未登录', true);
    step('网站那份登录一起作废', (await H.waitFor(() => siteMe(site), (x) => x === 401, 10000)).ok); // 通知服务器在后台做
    await site.bringToFront();
    await site.evaluate(() => window.dispatchEvent(new Event('focus')));
    await site.waitForURL(/\/login/, { timeout: 10000 });
    step('切回网站页面显示未登录（到了登录页）', true);
    await shot(site, 'site-after-logout');
    let exchanges = 0;
    ctx.on('request', (r) => r.url().includes('/auth/extension/exchange') && exchanges++);
    await popup.bringToFront();
    const lp = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('from=extension'), timeout: 15000 });
    await popup.getByRole('button', { name: H.T('popup.login') }).click();
    const login = await lp;
    await login.locator('#login-form').waitFor({ timeout: 15000 });
    await H.sleep(2000);
    step('再点“登录 / 注册”看到登录页、没有自动登录', !login.isClosed() && exchanges === 0);
    await shot(login, 'login-page');
    await fillLogin(login);
    await login.click('#login-form button[type=submit]');
    await login.waitForEvent('close', { timeout: 15000 }).catch(() => undefined);
    step('重新登录：插件跟着登录', await H.panelShows(ctx, sw, EMAIL));

    // 2. 插件退出时连不上后端
    await popup.reload();
    await site.goto(`${H.ENV.site}/library`);
    step('重新登录后网站已登录', (await siteMe(site)) === 200);
    stopApi();
    await H.waitFor(apiUp, (up) => up === false, 15000);
    step('本机开发 API 已停', !(await apiUp()));
    await popup.bringToFront();
    await popup.getByRole('button', { name: H.T('popup.logout') }).click();
    await popup.getByRole('button', { name: H.T('popup.login') }).waitFor({ timeout: 20000 });
    const pend = await sw.evaluate(async () => ((await chrome.storage.local.get('logoutPending')).logoutPending ?? []).length);
    step('连不上后端时插件仍立刻显示未登录，留下 1 条待补做', pend === 1, { pending: pend });
    startApi();
    await H.waitFor(apiUp, (up) => up === true, 30000);
    step('本机开发 API 已重新启动（真实模式）', H.health().simulated === false);
    step('补做之前网站那份仍有效', (await siteMe(site)) === 200);
    await popup.reload(); // 打开面板即补做
    const done = await H.waitFor(() => siteMe(site), (s) => s === 401, 15000);
    step('打开面板后补做完成：网站那份作废', done.ok);
    const left = await sw.evaluate(async () => ((await chrome.storage.local.get('logoutPending')).logoutPending ?? []).length);
    step('待补做已删除', left === 0, { pending: left });
    result.openSessionsAfter = openPairs(); // 只记录：其他设备若登录着这个账户也会计入
    result.result = '通过';
  } catch (e) {
    result.result = '失败';
    result.error = String(e?.message ?? e).slice(0, 500);
  } finally {
    if (!(await apiUp())) startApi();
    await ctx.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result));
