/**
 * M6 账户全流程（PLAN-009-v1-F04.12 F04.12-1）：把 F04.8–F04.11 分开测过的各步连起来走一遍。
 * 从插件面板注册（同意协议）→ 插件跟着登录 → 网站已登录 → 在插件里退出、网站一起退出 → 面板再登录 → 忘记密码 → 本机收件箱拿链接 →
 * 设置新密码（本浏览器网站、另一个浏览器、插件的登录都退出；旧密码不能登录）→ 从面板用新密码登录、再退出 →
 * 没同意当前版本协议时先补同意 → 同意后继续。
 * 独立测试服务（scripts/e2e.sh：网站 8810、API 8800，模拟模型，插件 dist-e2e）；邮件从本机收件箱读（模拟发信）。
 */
import { chromium, expect, request, test, type BrowserContext, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BASE, TEST_PASSWORD, captchaAnswer, fillLogin, passwordLogin } from './helpers/auth';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EXT_DIR = path.join(ROOT, 'apps/extension/dist-e2e');
const EXT_ID = fs.readFileSync(path.join(ROOT, 'apps/extension/dev-extension-id.txt'), 'utf8').trim();
const POPUP = `chrome-extension://${EXT_ID}/popup.html`;
const E2E_DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
const EVIDENCE = path.resolve(ROOT, process.env.VCO_EVIDENCE_DIR ?? '.dev-logs/e2e/evidence', 'm6_flow');
const NEW_PASSWORD = 'New-pass2';
fs.mkdirSync(EVIDENCE, { recursive: true });

async function withExtension(): Promise<BrowserContext> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-e2e-'));
  return chromium.launchPersistentContext(dir, { channel: 'chromium', locale: 'zh-CN', baseURL: BASE, args: [`--disable-extensions-except=${EXT_DIR}`, `--load-extension=${EXT_DIR}`] });
}

const siteMe = (p: Page) => p.request.get(`${BASE}/api/v1/me`).then((r) => r.status());

/** 填校验码：等图片编号不再变化再填，填完核对图没换、答案还在（ISS-119）。 */
async function fillCaptcha(p: Page) {
  const img = p.locator('img[data-captcha-id]');
  for (let i = 0; i < 5; i++) {
    await expect(img).toBeVisible();
    const id = (await img.getAttribute('data-captcha-id'))!;
    const answer = await captchaAnswer(id);
    await p.fill('#captcha', answer);
    await p.waitForTimeout(500);
    if ((await img.getAttribute('data-captcha-id').catch(() => null)) === id && (await p.inputValue('#captcha')) === answer) return;
  }
  throw new Error('校验码一直在换，没能填上');
}

/** 本机收件箱里这个邮箱最近一封信里的设置新密码链接（只要路径部分）。 */
async function resetLink(email: string): Promise<string> {
  const latest = async () => {
    const ctx = await request.newContext({ baseURL: BASE });
    const items = (await (await ctx.get(`/api/v1/dev/outbox?email=${encodeURIComponent(email.toLowerCase())}`)).json()).items;
    await ctx.dispose();
    return (items[0]?.body ?? '') as string;
  };
  await expect.poll(latest).toMatch(/reset-password\?token=/);
  return (await latest()).match(/https?:\/\/\S+(\/reset-password\?token=[A-Za-z0-9_-]+)/)![1];
}

/** 打开插件面板，看账户一栏。 */
async function panelAccount(ctx: BrowserContext) {
  const p = await ctx.newPage();
  await p.goto(POPUP);
  return p;
}

test('M6 账户全流程：面板注册 → 一起退出 → 找回密码 → 新密码登录 → 补同意', async () => {
  test.setTimeout(180_000);
  const email = `e2e-m6-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
  const ctx = await withExtension();
  await ctx.waitForEvent('page', { predicate: (p) => p.url().includes('/install'), timeout: 15000 });

  // 1. 从插件面板“登录 / 注册”去注册（同意协议）
  const popup = await panelAccount(ctx);
  await expect(popup.locator('.ext-account')).toHaveText('未登录');
  const lp = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('from=extension'), timeout: 15000 });
  await popup.getByRole('button', { name: '登录 / 注册' }).click();
  const reg = await lp;
  await reg.getByRole('link', { name: '注册' }).click();
  await expect(reg).toHaveURL(/\/register\?.*from=extension/);
  await reg.fill('#email', email);
  await reg.fill('#password', TEST_PASSWORD);
  await reg.fill('#confirm', TEST_PASSWORD);
  await fillCaptcha(reg);
  await reg.check('#agree');
  // 交给插件的那一步（插件登录成功后会关掉这个页面）先挡住，成功页检查完再放行，免得检查被跳过（独立审查中-2）
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  await reg.route('**/api/v1/auth/extension/code', async (route) => {
    await held;
    await route.continue();
  });
  await reg.click('#register-form button[type=submit]');
  // 2. 成功页：从插件来，不显示“下载最新插件”
  const done = reg.locator('[data-register-done]');
  await expect(done.locator('h1')).toHaveText('注册成功');
  await expect(done).toContainText(email);
  await expect(done.getByRole('link', { name: '下载最新插件' })).toHaveCount(0);
  await reg.screenshot({ path: path.join(EVIDENCE, 'register-done-ext.png') });
  release();
  await popup.close();

  // 3. 插件跟着登录；网站也已登录，资料库能打开
  const p1 = await panelAccount(ctx);
  await expect(p1.locator('.ext-account')).toContainText(email);
  const site = await ctx.newPage();
  await site.goto('/library');
  await expect(site.locator('main h1')).toHaveText('字幕资料库'); // 取回登录状态后才显示（独立审查中-3）
  await expect(site.locator('[data-terms-consent]')).toHaveCount(0);
  expect(await siteMe(site)).toBe(200);

  // 另一个浏览器（没有插件）也登录这个账户：设置新密码后它也要被退出
  const otherBrowser = await chromium.launch({ channel: 'chromium' });
  const other = await otherBrowser.newContext({ locale: 'zh-CN', baseURL: BASE });
  const op = await other.newPage();
  await op.goto('/login?next=/library');
  await passwordLogin(op, email);
  await expect(op.locator('main h1')).toHaveText('字幕资料库');
  expect(await siteMe(op)).toBe(200);

  // 4. 在插件里退出：网站这份一起退出；另一个浏览器不受影响
  await p1.getByRole('button', { name: '退出登录' }).click();
  await expect(p1.locator('.ext-account')).not.toContainText('@');
  await expect.poll(() => siteMe(site), { timeout: 10000 }).toBe(401);
  await site.goto('/library');
  await expect(site).toHaveURL(/\/login/);
  await expect(site.locator('#login-form')).toBeVisible();
  expect(await siteMe(op)).toBe(200);
  await p1.close();

  // 4b. 从面板用原密码再登录一次：设置新密码时插件这份也要被退出（独立审查中-4 ①）
  const pAgain = await panelAccount(ctx);
  const lpAgain = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('from=extension'), timeout: 15000 });
  await pAgain.getByRole('button', { name: '登录 / 注册' }).click();
  const loginAgain = await lpAgain;
  await fillLogin(loginAgain, email, TEST_PASSWORD);
  await loginAgain.click('#login-form button[type=submit]');
  await loginAgain.waitForEvent('close').catch(() => undefined);
  await pAgain.close();
  const pIn = await panelAccount(ctx);
  await expect(pIn.locator('.ext-account')).toContainText(email);
  await pIn.close();

  // 5. 忘记密码 → 已发送 → 本机收件箱的链接 → 设置新密码
  await site.goto('/forgot-password');
  await site.fill('#email', email);
  await fillCaptcha(site);
  await site.click('#forgot-form button[type=submit]');
  await expect(site.locator('[data-reset-sent] .notice')).toBeVisible();
  await site.goto(await resetLink(email));
  await expect(site.locator('#reset-form')).toBeVisible();
  expect(site.url(), '令牌要从地址栏去掉').not.toContain('token=');
  await site.fill('#password', NEW_PASSWORD);
  await site.fill('#confirm', NEW_PASSWORD);
  await site.click('#reset-form button[type=submit]');
  await expect(site.locator('[data-reset-done]')).toBeVisible();
  await site.screenshot({ path: path.join(EVIDENCE, 'reset-done.png') });

  // 6. 所有登录都退出：本浏览器网站那份、另一个浏览器那份、插件那份
  await expect.poll(() => siteMe(site), { timeout: 10000 }).toBe(401);
  await expect.poll(() => siteMe(op), { timeout: 10000 }).toBe(401);
  await other.close();
  await otherBrowser.close();
  const pOut = await panelAccount(ctx);
  await expect(pOut.locator('.ext-account')).toHaveText('未登录', { timeout: 15000 });
  await pOut.close();

  // 7. 旧密码不能登录，只说“邮箱或密码不正确”（从登录页的“忘记密码？”入口也在）
  await site.goto('/login');
  await expect(site.getByRole('link', { name: '忘记密码？' })).toBeVisible();
  await fillLogin(site, email, TEST_PASSWORD);
  await site.click('#login-form button[type=submit]');
  await expect(site.locator('#login-form')).toContainText('邮箱或密码不正确。');
  expect(await siteMe(site)).toBe(401);

  // 7b. 从面板用新密码登录，插件跟着登录（已同意协议，不出现补同意）；然后在插件里退出（独立审查中-4 ③）
  const pNew = await panelAccount(ctx);
  const lpNew = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('from=extension'), timeout: 15000 });
  await pNew.getByRole('button', { name: '登录 / 注册' }).click();
  const loginNew = await lpNew;
  await fillLogin(loginNew, email, NEW_PASSWORD);
  await loginNew.click('#login-form button[type=submit]');
  await loginNew.waitForEvent('close').catch(() => undefined);
  await pNew.close();
  const pNewIn = await panelAccount(ctx);
  await expect(pNewIn.locator('.ext-account')).toContainText(email);
  await pNewIn.getByRole('button', { name: '退出登录' }).click();
  await expect(pNewIn.locator('.ext-account')).not.toContainText('@');
  await pNewIn.close();
  await expect.poll(() => siteMe(site), { timeout: 10000 }).toBe(401);

  // 8. 没同意当前版本的协议（测试库里清掉同意记录，相当于协议改了版本、还没同意新版）
  execFileSync('psql', [E2E_DB, '-At', '-v', 'ON_ERROR_STOP=1', '-c', `update users set terms_version = null, terms_accepted_at = null where lower(email) = lower('${email}')`]);

  // 9. 再从面板用新密码登录：先补同意，同意前插件不登录，同意后插件登录
  const p2 = await panelAccount(ctx);
  const lp2 = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('from=extension'), timeout: 15000 });
  await p2.getByRole('button', { name: '登录 / 注册' }).click();
  const login = await lp2;
  await fillLogin(login, email, NEW_PASSWORD);
  await login.click('#login-form button[type=submit]');
  const consent = login.locator('[data-terms-consent]');
  await expect(consent).toBeVisible();
  await login.screenshot({ path: path.join(EVIDENCE, 'consent.png') });
  const check = await panelAccount(ctx);
  await expect(check.locator('.ext-account')).toHaveText('未登录');
  await check.close();
  await consent.locator('.btn.primary').click();
  await login.waitForEvent('close').catch(() => undefined);
  const p3 = await panelAccount(ctx);
  await expect(p3.locator('.ext-account')).toContainText(email);

  // 10. 网站已登录、不再要求同意，资料库能打开
  const lib = await ctx.newPage();
  await lib.goto('/library');
  await expect(lib.locator('main h1')).toHaveText('字幕资料库');
  await expect(lib.locator('[data-terms-consent]')).toHaveCount(0);
  expect(await siteMe(lib)).toBe(200);
  await lib.screenshot({ path: path.join(EVIDENCE, 'library-after.png') });
  await ctx.close();
});
