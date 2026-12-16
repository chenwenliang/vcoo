/**
 * F04.11 插件与网站一起登录、一起退出（PLAN-009-v1-F04.11-v2）端到端：插件退出 → 本浏览器的网站一起退出；网站退出 → 插件也失效；
 * 其他浏览器不受影响；插件退出时连不上服务 → 恢复后补做；补做前网站想让插件跟随登录也不会自动登录回去；网页切回时确认登录、断网时保持原样。
 * 独立测试服务（scripts/e2e.sh：网站 8810、API 8800，模拟模型，插件 dist-e2e）。“连不上服务”用 stop-api / start-api 真的停掉测试 API
 * （测试按顺序一个一个跑，workers: 1），不影响开发服务。
 */
import { chromium, expect, test, type BrowserContext, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BASE, passwordLogin } from './helpers/auth';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EXT_DIR = path.join(ROOT, 'apps/extension/dist-e2e');
const EXT_ID = fs.readFileSync(path.join(ROOT, 'apps/extension/dev-extension-id.txt'), 'utf8').trim();
const POPUP = `chrome-extension://${EXT_ID}/popup.html`;
const API = 'http://127.0.0.1:8800/api/v1/health';
const uniq = () => `e2e-f0411-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
const stack = (cmd: string) => execFileSync('sh', [path.join(ROOT, 'scripts/e2e-stack.sh'), cmd], { stdio: 'ignore' });
const apiUp = () => fetch(API).then((r) => r.ok, () => false);
/**
 * 停掉测试 API，等它真的停下（stop-api 发出停止信号就返回，进程要过一会儿才退出）。
 * 停止时会等开着的连接关闭，有时很久（ISS-121）：最多等 30 秒，还没停就强制结束测试 API（只针对 8800）。
 */
async function apiDown() {
  stack('stop-api');
  const stopped = await expect.poll(apiUp, { timeout: 30000 }).toBe(false).then(() => true, () => false);
  if (!stopped) {
    try {
      execFileSync('pkill', ['-9', '-f', 'uvicorn vco.api.main:app --host 127.0.0.1 --port 8800']);
    } catch {
      // 没找到进程（刚好自己停了）
    }
    await expect.poll(apiUp, { timeout: 5000 }).toBe(false);
  }
}

// 无论测试怎样结束，都把测试 API 恢复运行（后面的测试还要用）
test.afterEach(async () => {
  if (!(await apiUp())) stack('start-api');
});

async function withExtension(): Promise<BrowserContext> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-e2e-'));
  return chromium.launchPersistentContext(dir, { channel: 'chromium', locale: 'zh-CN', baseURL: BASE, args: [`--disable-extensions-except=${EXT_DIR}`, `--load-extension=${EXT_DIR}`] });
}

/** 只在网站登录，插件跟随登录（安装页显示已登录）；返回开着的网站页面与插件面板。 */
async function followLogin(ctx: BrowserContext, email: string): Promise<{ site: Page; popup: Page }> {
  await ctx.waitForEvent('page', { predicate: (p) => p.url().includes('/install'), timeout: 15000 });
  const site = await ctx.newPage();
  await site.goto('/login?next=/install');
  await passwordLogin(site, email);
  await expect(site.locator('.install-status li').nth(2)).toContainText('已登录');
  const popup = await ctx.newPage();
  await popup.goto(POPUP);
  await expect(popup.locator('.ext-account')).toContainText(email);
  return { site, popup };
}

const siteMe = (p: Page) => p.request.get(`${BASE}/api/v1/me`).then((r) => r.status());
const pending = async (ctx: BrowserContext) => {
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  return sw.evaluate(async () => ((await chrome.storage.local.get('logoutPending')).logoutPending ?? []).length as number);
};
/**
 * 插件后台的请求：'fail' 作废请求连不上（立即失败）；'hangAll' 服务器整个卡住——所有请求都不回（直到插件自己设的超时把请求取消，没设超时的就一直等）；
 * null 恢复。'fail' 时其他请求照常。
 */
async function revokeMode(ctx: BrowserContext, mode: 'fail' | 'hangAll' | null) {
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  await sw.evaluate((m) => {
    const g = globalThis as unknown as { fetch: typeof fetch; __vcoFetch?: typeof fetch };
    g.__vcoFetch ??= g.fetch;
    const orig = g.__vcoFetch;
    g.fetch = !m
      ? orig
      : (input: RequestInfo | URL, init?: RequestInit) =>
          m === 'hangAll'
            ? new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason)))
            : !String((input as Request)?.url ?? input).includes('/auth/extension/revoke')
              ? orig(input, init)
              : Promise.reject(new TypeError('Failed to fetch'));
  }, mode);
}

/** 切回这个网页（标签页重新可见、窗口获得焦点）。 */
async function refocus(p: Page) {
  await p.bringToFront();
  await p.evaluate(() => window.dispatchEvent(new Event('focus')));
}

test.describe('插件与网站一起登录、一起退出（F04.11）', () => {
  test('面板登录 → 在插件里退出 → 切回网站显示未登录 → 再点“登录 / 注册”看到登录页、不会自动登录', async () => {
    const ctx = await withExtension();
    await ctx.waitForEvent('page', { predicate: (p) => p.url().includes('/install'), timeout: 15000 });
    const popup = await ctx.newPage();
    await popup.goto(POPUP);
    const loginPage = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('/login?from=extension'), timeout: 15000 });
    await popup.getByRole('button', { name: '登录 / 注册' }).click();
    const email = uniq();
    await passwordLogin(await loginPage, email);
    await popup.reload();
    await expect(popup.locator('.ext-account')).toContainText(email);
    const site = await ctx.newPage();
    await site.goto('/library');
    await expect(site.locator('main h1')).toHaveText('字幕资料库');

    await popup.bringToFront();
    await popup.getByRole('button', { name: '退出登录' }).click();
    await expect(popup.getByRole('button', { name: '登录 / 注册' })).toBeVisible();
    await expect.poll(() => siteMe(site), { timeout: 10000 }).toBe(401); // 通知服务器在后台做，不等它
    await refocus(site);
    await expect(site).toHaveURL(/\/login/, { timeout: 5000 });
    await expect(site.locator('#login-form')).toBeVisible();

    let exchanges = 0;
    ctx.on('request', (r) => r.url().includes('/auth/extension/exchange') && exchanges++);
    await popup.bringToFront();
    const again = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('/login?from=extension'), timeout: 15000 });
    await popup.getByRole('button', { name: '登录 / 注册' }).click();
    const login2 = await again;
    await expect(login2.locator('#login-form')).toBeVisible();
    await login2.waitForTimeout(1500);
    expect(login2.isClosed()).toBe(false);
    expect(exchanges).toBe(0);
    await popup.reload();
    await expect(popup.getByRole('button', { name: '登录 / 注册' })).toBeVisible();
    await ctx.close();
  });

  test('网站跟随登录 → 在插件里退出 → 本浏览器网站也退出；另一个浏览器同一账户仍登录', async () => {
    const ctx = await withExtension();
    const email = uniq();
    const { site, popup } = await followLogin(ctx, email);
    const other = await (await chromium.launch({ channel: 'chromium' })).newContext({ locale: 'zh-CN', baseURL: BASE });
    const op = await other.newPage();
    await op.goto('/login');
    await passwordLogin(op, email);
    await expect(op).toHaveURL(/\/library/);

    await popup.getByRole('button', { name: '退出登录' }).click();
    await expect(popup.getByRole('button', { name: '登录 / 注册' })).toBeVisible();
    await expect.poll(() => siteMe(site), { timeout: 10000 }).toBe(401);
    expect(await siteMe(op)).toBe(200);
    await other.browser()!.close();
    await ctx.close();
  });

  test('插件退出时连不上服务：插件立刻未登录、留下待补做；服务恢复后唤醒插件 → 网站那份也作废', async () => {
    const ctx = await withExtension();
    const { site, popup } = await followLogin(ctx, uniq());
    await apiDown();
    await popup.getByRole('button', { name: '退出登录' }).click();
    await expect(popup.locator('.ext-account')).not.toContainText('@');
    expect(await pending(ctx)).toBe(1);
    stack('start-api');
    expect(await siteMe(site)).toBe(200); // 还没补做：网站那份仍有效
    await popup.reload(); // 打开面板即唤醒插件补做
    await expect.poll(() => siteMe(site), { timeout: 10000 }).toBe(401);
    await expect.poll(() => pending(ctx), { timeout: 5000 }).toBe(0);
    await site.goto('/library');
    await expect(site).toHaveURL(/\/login/, { timeout: 5000 });
    await ctx.close();
  });

  test('断网退出后、补做前网站想让插件跟随登录：先补做，网站那份作废、看到登录页，插件不会自动登录回去', async () => {
    const ctx = await withExtension();
    const { site, popup } = await followLogin(ctx, uniq());
    await apiDown();
    await popup.getByRole('button', { name: '退出登录' }).click();
    await expect(popup.locator('.ext-account')).not.toContainText('@');
    await popup.close();
    stack('start-api');
    let exchanges = 0;
    ctx.on('request', (r) => r.url().includes('/auth/extension/exchange') && exchanges++);
    // 网站仍带着那份登录：打开登录页会请插件跟随登录（交接）
    await site.goto('/login');
    // 登录页在确认是否已登录期间就显示表单：等网站那份真正作废再判断，最后停在登录页（ISS-121）
    await expect.poll(() => siteMe(site), { timeout: 10000 }).toBe(401);
    await expect(site).toHaveURL(/\/login/, { timeout: 10000 });
    await expect(site.locator('#login-form')).toBeVisible({ timeout: 10000 });
    await site.waitForTimeout(2000); // 再看 2 秒：不会跳走、插件不会自动登录回去
    await expect(site).toHaveURL(/\/login/);
    await expect(site.locator('#login-form')).toBeVisible();
    expect(exchanges).toBe(0);
    const p2 = await ctx.newPage();
    await p2.goto(POPUP);
    await expect(p2.getByRole('button', { name: '登录 / 注册' })).toBeVisible();
    await ctx.close();
  });

  test('在网站上退出、插件没收到通知：插件下次打开面板时发现已失效，变成未登录', async () => {
    const ctx = await withExtension();
    const { site, popup } = await followLogin(ctx, uniq());
    await site.goto('/settings/account');
    // 让网站发给插件的“一起退出”消息送不到（相当于插件当时停用）
    await site.evaluate(() => {
      (window as unknown as { chrome: { runtime: { sendMessage: unknown } } }).chrome.runtime.sendMessage = () => undefined;
    });
    await site.getByRole('button', { name: '退出登录' }).click();
    await expect(site).toHaveURL(`${BASE}/`);
    await popup.reload();
    await expect(popup.getByRole('button', { name: '登录 / 注册' })).toBeVisible();
    await ctx.close();
  });

  test('断网退出后关掉浏览器再打开：待补做的还在，服务恢复后补做完成，网站那份作废', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-e2e-'));
    const open = () => chromium.launchPersistentContext(dir, { channel: 'chromium', locale: 'zh-CN', baseURL: BASE, args: [`--disable-extensions-except=${EXT_DIR}`, `--load-extension=${EXT_DIR}`] });
    let ctx = await open();
    const { site, popup } = await followLogin(ctx, uniq());
    const cookies = await ctx.cookies(); // 登录记号挂在 /api 下，按地址取会漏掉
    await apiDown();
    await popup.getByRole('button', { name: '退出登录' }).click();
    await expect(popup.locator('.ext-account')).not.toContainText('@');
    expect(await pending(ctx)).toBe(1);
    await site.close();
    await ctx.close();
    stack('start-api');
    // 网站那份登录还没作废（用关浏览器前的登录记号核对）
    const check = await (await chromium.launch({ channel: 'chromium' })).newContext({ baseURL: BASE });
    await check.addCookies(cookies);
    const meStatus = () => check.request.get(`${BASE}/api/v1/me`).then((r) => r.status());
    expect(await meStatus()).toBe(200);
    // 重新打开浏览器：插件启动时补做
    ctx = await open();
    await expect.poll(meStatus, { timeout: 15000 }).toBe(401);
    await expect.poll(() => pending(ctx), { timeout: 5000 }).toBe(0);
    await check.browser()!.close();
    await ctx.close();
  });

  test('网页刚打开时的确认回复晚到、期间已登录：不会把刚登录的状态改回未登录', async () => {
    const b = await chromium.launch({ channel: 'chromium' });
    const ctx = await b.newContext({ locale: 'zh-CN', baseURL: BASE });
    const page = await ctx.newPage();
    const email = uniq();
    await page.goto('/login?next=/library');
    await expect(page.locator('#login-form')).toBeVisible();
    // 切回页面触发一次确认，让它的回复（未登录）晚 3 秒到
    let release!: () => void;
    const late = new Promise<void>((r) => (release = r));
    let delayed = 0;
    await page.route('**/api/v1/me', async (r) => {
      if (delayed++ === 0) {
        // 服务器在登录前就答复了“未登录”，只是回复晚到（暂停后放行的请求会带上新登录记号，所以直接给出当时的回复）
        await late;
        return r.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ code: 'auth.required', message: '', retryable: false, request_id: 'x', details: {} }) }).catch(() => undefined);
      }
      return r.continue();
    });
    await refocus(page);
    await expect.poll(() => delayed).toBe(1);
    await passwordLogin(page, email);
    await expect(page).toHaveURL(/\/library/);
    release();
    await page.waitForTimeout(1500);
    await expect(page).toHaveURL(/\/library/);
    await expect(page.locator('main h1')).toHaveText('字幕资料库');
    await b.close();
  });

  test('服务器整个卡住不回：点退出后面板马上显示未登录，不用等服务器；待补做留着，恢复后补完', async () => {
    const ctx = await withExtension();
    const { site, popup } = await followLogin(ctx, uniq());
    await revokeMode(ctx, 'hangAll');
    const t0 = Date.now();
    await popup.getByRole('button', { name: '退出登录' }).click();
    await expect(popup.getByRole('button', { name: '登录 / 注册' })).toBeVisible({ timeout: 3000 });
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(await pending(ctx)).toBe(1);
    expect(await siteMe(site)).toBe(200); // 服务器还没收到
    await revokeMode(ctx, null);
    await popup.reload(); // 再次打开面板时补做
    await expect.poll(() => siteMe(site), { timeout: 25000 }).toBe(401); // 卡住的那次作废请求要等插件 10 秒超时结束，补做才重新发
    await expect.poll(() => pending(ctx), { timeout: 25000 }).toBe(0);
    await ctx.close();
  });

  test('补不上（作废请求一直失败）时：网站请插件跟随登录、面板“登录 / 注册”的交接都被拒绝，插件不登录；恢复后补完', async () => {
    const ctx = await withExtension();
    const email = uniq();
    const { site, popup } = await followLogin(ctx, email);
    await revokeMode(ctx, 'fail');
    await popup.getByRole('button', { name: '退出登录' }).click();
    await expect(popup.getByRole('button', { name: '登录 / 注册' })).toBeVisible();
    expect(await pending(ctx)).toBe(1);
    expect(await siteMe(site)).toBe(200); // 网站那份没作废成
    let exchanges = 0;
    let codes = 0;
    ctx.on('request', (r) => {
      if (r.url().includes('/auth/extension/exchange')) exchanges++;
      if (r.url().includes('/auth/extension/code')) codes++;
    });
    // ① 网站请插件跟随登录：打开安装页（已登录的网站会请插件跟随；插件拒绝时网站拿不到 challenge，不会去换码）
    await site.goto('/install');
    await expect(site.locator('.install-status li').nth(2)).toContainText('未登录', { timeout: 15000 });
    await site.waitForTimeout(3000); // 留出跟随登录走完的时间（网站等插件回答最多 3 秒）
    expect(codes).toBe(0);
    // ② 面板“登录 / 注册”：网站已登录，直接交接 → 插件拒绝，网站提示插件登录没有完成
    await popup.bringToFront();
    const lp = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('/login?from=extension'), timeout: 15000 });
    await popup.getByRole('button', { name: '登录 / 注册' }).click();
    const login = await lp;
    await expect(login.getByText('插件登录没有完成。', { exact: false })).toBeVisible({ timeout: 15000 });
    expect(exchanges).toBe(0);
    await popup.reload();
    await expect(popup.getByRole('button', { name: '登录 / 注册' })).toBeVisible();
    // 恢复后补完：网站那份作废
    await revokeMode(ctx, null);
    await popup.reload();
    await expect.poll(() => siteMe(site), { timeout: 15000 }).toBe(401);
    await expect.poll(() => pending(ctx), { timeout: 15000 }).toBe(0);
    await ctx.close();
  });

  test('切换到自建服务：插件退出原服务，原服务上本浏览器的网站登录也一起退出（用户 2026-10-20 按建议接受）', async () => {
    const ctx = await withExtension();
    await ctx.route('https://vco.example.com/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<h1>self-hosted login</h1>' }));
    const { site, popup } = await followLogin(ctx, uniq());
    const before = await siteMe(site);
    expect(before).toBe(200);
    const cookies = await ctx.cookies();
    await site.goto('/settings/backend');
    await site.selectOption('#instance', 'self');
    await site.fill('#backend-url', 'https://vco.example.com');
    await site.getByRole('button', { name: '切换服务' }).click();
    await site.waitForURL('https://vco.example.com/login');
    await popup.reload();
    await expect(popup.locator('.ext-account')).toHaveText('未登录');
    // 用切换前的登录记号核对原服务：那份网站登录已作废
    const check = await (await chromium.launch({ channel: 'chromium' })).newContext({ baseURL: BASE });
    await check.addCookies(cookies);
    await expect.poll(() => check.request.get(`${BASE}/api/v1/me`).then((r) => r.status()), { timeout: 10000 }).toBe(401);
    await check.browser()!.close();
    await ctx.close();
  });

  test('网站页面切回时断网：保持原样，不误显示未登录；联网后切回仍是登录', async () => {
    const b = await chromium.launch({ channel: 'chromium' });
    const ctx = await b.newContext({ locale: 'zh-CN', baseURL: BASE });
    const site = await ctx.newPage();
    await site.goto('/login?next=/library');
    await passwordLogin(site, uniq());
    await expect(site).toHaveURL(/\/library/);
    let checks = 0;
    await site.route('**/api/v1/me', (r) => {
      checks++;
      return r.abort();
    });
    await refocus(site);
    await expect.poll(() => checks).toBeGreaterThan(0);
    await site.waitForTimeout(500);
    await expect(site).toHaveURL(/\/library/);
    await expect(site.locator('main h1')).toHaveText('字幕资料库');
    await site.unroute('**/api/v1/me');
    await refocus(site);
    await site.waitForTimeout(500);
    await expect(site).toHaveURL(/\/library/);
    await b.close();
  });
});
