/**
 * 找回密码（PLAN-009-v1-F04.10）端到端：按已确认原型 PROTO-001-v22 的检查项（prototypes/PROTO-001-v22/check.mjs 第 4、5 部分）
 * 改写成对真实网站的测试。独立测试服务（scripts/e2e.sh：网站 8810、API 8800，模拟模型）；邮件从本机收件箱读（模拟发信）。
 */
import { chromium, expect, request, test, type BrowserContext, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { sitePaletteViolations } from './site-palette';
import { BASE, TEST_PASSWORD, captchaAnswer, clickLogin, ensureAccount, fillLogin } from './helpers/auth';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EVIDENCE = path.resolve(ROOT, process.env.VCO_EVIDENCE_DIR ?? '.dev-logs/e2e/evidence', 'f04_10');
const E2E_DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
const LANGS = ['zh', 'en', 'ja'] as const;
const LOCALE = { zh: 'zh-CN', en: 'en-US', ja: 'ja-JP' } as const;
const NEW_PASSWORD = 'New-pass2';
fs.mkdirSync(EVIDENCE, { recursive: true });
const uniq = (p = 'fp') => `${p}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;

async function ctxFor(lang: (typeof LANGS)[number] = 'zh', width = 1440): Promise<BrowserContext> {
  const b = await chromium.launch({ channel: 'chromium' });
  const ctx = await b.newContext({ locale: LOCALE[lang], viewport: { width, height: 900 }, baseURL: BASE });
  await ctx.addInitScript((l) => {
    try {
      if (!localStorage.getItem('vco-ui-lang')) localStorage.setItem('vco-ui-lang', l);
    } catch {
      /* 无本地存储时跟随浏览器语言 */
    }
  }, lang);
  return ctx;
}
const err = (p: Page, id: string) => p.locator(`#${id}-err`);
const focused = (p: Page) => p.evaluate(() => document.activeElement?.tagName + '#' + (document.activeElement?.id ?? ''));
async function fillCaptcha(p: Page) {
  const img = p.locator('img[data-captcha-id]');
  await expect(img).toBeVisible();
  // 开发模式下页面会取两次校验码（React 严格模式），等图片不再变化再读答案
  let id = '';
  await expect.poll(async () => {
    const prev = id;
    await p.waitForTimeout(250);
    id = (await img.getAttribute('data-captcha-id'))!;
    return id === prev;
  }).toBe(true);
  await p.fill('#captcha', await captchaAnswer(id));
}

/** 本机收件箱里这个邮箱最近一封信（/dev/outbox 只给最近一封）。 */
async function latestMail(email: string): Promise<{ subject: string; body: string } | null> {
  const ctx = await request.newContext({ baseURL: BASE });
  const items = (await (await ctx.get(`/api/v1/dev/outbox?email=${encodeURIComponent(email.toLowerCase())}`)).json()).items;
  await ctx.dispose();
  return items[0] ?? null;
}
async function resetLink(email: string): Promise<string> {
  await expect.poll(async () => (await latestMail(email))?.body ?? '').toMatch(/reset-password\?token=/);
  return (await latestMail(email))!.body.match(/https?:\/\/\S+\/reset-password\?token=[A-Za-z0-9_-]+/)![0];
}
/** 让这个邮箱之前的找回申请“已过去一小时”，免得受 60 秒 / 每小时 3 封的限制（限制本身由后台测试覆盖）。 */
function ageResets(email: string) {
  execFileSync('psql', [E2E_DB, '-At', '-v', 'ON_ERROR_STOP=1', '-c', `update password_resets set created_at = created_at - interval '1 hour' where user_id in (select id from users where lower(email) = lower('${email}'))`]);
}

/** 倒计时每秒走一格（页面每秒重新安排一次），假时钟一秒一秒往前拨。 */
async function waitResend(page: Page) {
  for (let i = 0; i < 61; i++) await page.clock.runFor(1000);
}

async function requestReset(page: Page, email: string) {
  await page.goto('/forgot-password');
  await page.fill('#email', email);
  await fillCaptcha(page);
  const done = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/v1/auth/password-reset');
  await page.click('#forgot-form button[type=submit]');
  expect((await done).status()).toBe(200);
  await expect(page.locator('[data-reset-sent] .notice')).toBeVisible();
}

async function layoutCheck(page: Page, where: string) {
  const r = await page.evaluate(() => ({
    over: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    raw: document.body.innerText.match(/\b(?:login|reg|fp|rp|err|error|common)\.[a-zA-Z][\w.-]*/g) ?? [],
    placeholders: document.body.innerText.match(/\{(?:min|max|email|m|s)\}/g) ?? [],
  }));
  expect(r.over, `${where} 横向滚动`).toBeLessThanOrEqual(1);
  expect(r.raw, `${where} 漏翻`).toEqual([]);
  expect(r.placeholders, `${where} 占位符没替换`).toEqual([]);
  expect(await sitePaletteViolations(page), `${where} 颜色`).toEqual([]);
}

test.describe('找回密码（F04.10）', () => {
  for (const lang of LANGS) {
    test(`找回、已发送、设置新密码、链接失效、已更新 × 四种宽度：无错误、不横向滚动、无漏翻、只用四色 · ${lang}`, async () => {
      test.setTimeout(240_000);
      const email = uniq(`lay-${lang}`);
      await ensureAccount(email, TEST_PASSWORD, lang);
      for (const w of [390, 768, 1280, 1440]) {
        const ctx = await ctxFor(lang, w);
        const page = await ctx.newPage();
        const errs: string[] = [];
        page.on('pageerror', (e) => errs.push(e.message));
        await page.goto('/forgot-password');
        await expect(page.locator('#forgot-form img[data-captcha-id]')).toBeVisible();
        await layoutCheck(page, `${lang} 找回 ${w}px`);
        ageResets(email);
        await requestReset(page, email);
        await layoutCheck(page, `${lang} 已发送 ${w}px`);
        await page.screenshot({ path: path.join(EVIDENCE, `forgot-sent-${lang}-${w}.png`), fullPage: true });
        const link = await resetLink(email);
        await page.goto(link.replace(/^https?:\/\/[^/]+/, ''));
        await expect(page.locator('#reset-form')).toBeVisible();
        await layoutCheck(page, `${lang} 设置新密码 ${w}px`);
        await page.screenshot({ path: path.join(EVIDENCE, `reset-${lang}-${w}.png`), fullPage: true });
        await page.goto('/reset-password?token=not-a-real-token');
        await expect(page.locator('[data-reset-bad]')).toBeVisible();
        await layoutCheck(page, `${lang} 链接失效 ${w}px`);
        if (w === 390) {
          await page.goto(link.replace(/^https?:\/\/[^/]+/, ''));
          await page.fill('#password', TEST_PASSWORD);
          await page.fill('#confirm', TEST_PASSWORD);
          await page.click('#reset-form button[type=submit]');
          await expect(page.locator('[data-reset-done]')).toBeVisible();
          await layoutCheck(page, `${lang} 已更新 ${w}px`);
          await page.screenshot({ path: path.join(EVIDENCE, `reset-done-${lang}-${w}.png`), fullPage: true });
        }
        expect(errs, `${lang} ${w}px 页面错误`).toEqual([]);
        await ctx.browser()!.close();
      }
    });
  }

  test('找回：不能发信时只显示“当前还不支持找回密码”，没有输入框', async () => {
    const ctx = await ctxFor('zh');
    const page = await ctx.newPage();
    // 测试服务有本机收件箱（能发信）；这里把规则改成“不能发信”看页面（后端的不能发信由后台测试覆盖）
    await page.route('**/api/v1/auth/rules', async (route) => {
      const r = await route.fetch();
      await route.fulfill({ response: r, json: { ...(await r.json()), mail_available: false } });
    });
    await page.goto('/forgot-password');
    await expect(page.locator('.notice')).toHaveText('当前还不支持找回密码。');
    await expect(page.locator('#email')).toHaveCount(0);
    await page.getByRole('link', { name: '返回登录' }).click();
    await expect(page).toHaveURL(/\/login$/);
    await ctx.browser()!.close();
  });

  test('找回：已注册与未注册的邮箱提示完全一样；60 秒后才能重新发送；换一个邮箱；不填有提示', async () => {
    const email = uniq('same');
    await ensureAccount(email);
    const ctx = await ctxFor('zh');
    const page = await ctx.newPage();
    await page.clock.install();
    const sentText = async (addr: string) => {
      await requestReset(page, addr);
      return (await page.locator('[data-reset-sent] .notice').innerText()).replace(addr, '<email>');
    };
    const a = await sentText(email);
    const b = await sentText(uniq('nobody'));
    expect(a).toBe(b);
    expect(a).toBe('找回密码邮件已发送到 <email>。邮件里的链接 15 分钟内有效。');
    expect(await focused(page)).toBe('DIV#'); // 读屏读出“已发送”
    await expect(page.locator('#resend')).toBeDisabled();
    await expect(page.locator('#resend')).toHaveText('60 秒后可重新发送');
    await waitResend(page);
    await expect(page.locator('#resend')).toBeEnabled();
    await expect(page.locator('#resend')).toHaveText('重新发送');
    await page.click('#change');
    await expect(page.locator('#forgot-form #email')).toBeVisible();
    await page.click('#forgot-form button[type=submit]');
    await expect(err(page, 'email')).toHaveText('请输入邮箱地址。');
    await expect(err(page, 'captcha')).toHaveText('请输入校验码。');
    await page.fill('#email', 'not-an-email');
    await page.click('#forgot-form button[type=submit]');
    await expect(err(page, 'email')).toHaveText('邮箱格式不正确。');
    await ctx.browser()!.close();
  });

  test('找回：重新发送在原处再输一次校验码；新邮件到达后旧链接失效', async () => {
    const email = uniq('resend');
    await ensureAccount(email);
    const ctx = await ctxFor('zh');
    const page = await ctx.newPage();
    await page.clock.install();
    await requestReset(page, email);
    const first = await resetLink(email);
    await waitResend(page);
    await page.click('#resend');
    await expect(page.locator('#resend-form img[data-captcha-id]')).toBeVisible();
    await expect(page.locator('#email')).toHaveCount(0); // 邮箱不用再填
    await page.locator('button[form=resend-form]').click(); // 不填校验码
    await expect(err(page, 'captcha')).toHaveText('请输入校验码。');
    await page.fill('#captcha', 'ZZZZ'); // 填错
    await page.locator('button[form=resend-form]').click();
    await expect(err(page, 'captcha')).toHaveText('校验码不正确，已换一张，请重新输入。');
    ageResets(email); // 跳过“同一邮箱 60 秒一封”的后端限制
    await fillCaptcha(page);
    await page.locator('button[form=resend-form]').click();
    await expect(page.locator('#toast')).toHaveText(`找回密码邮件已发送到 ${email}。邮件里的链接 15 分钟内有效。`);
    await expect(page.locator('#resend-form')).toHaveCount(0);
    await expect(page.locator('#resend')).toHaveText('60 秒后可重新发送');
    await expect.poll(() => resetLink(email)).not.toBe(first);
    await page.goto(first.replace(/^https?:\/\/[^/]+/, ''));
    await expect(page.locator('[data-reset-bad]')).toBeVisible(); // 被新链接取代
    await ctx.browser()!.close();
  });

  test('找回到用新密码登录走通；令牌从地址栏去掉、no-referrer；本浏览器与其他设备的登录都退出', async () => {
    const email = uniq('flow');
    await ensureAccount(email);
    // 另一台设备已登录
    const other = await ctxFor('zh');
    const otherPage = await other.newPage();
    await otherPage.goto('/login');
    await fillLogin(otherPage, email);
    await clickLogin(otherPage);
    await expect(otherPage).toHaveURL(/\/library/);

    const ctx = await ctxFor('zh');
    const page = await ctx.newPage();
    await page.goto('/login');
    await fillLogin(page, email);
    await clickLogin(page);
    await expect(page).toHaveURL(/\/library/);
    await page.goto('/forgot-password'); // 已登录时登录页会直接进资料库；从登录页进入找回页见 auth.spec.ts
    await page.fill('#email', email.toUpperCase()); // 不分大小写
    await fillCaptcha(page);
    await page.click('#forgot-form button[type=submit]');
    await expect(page.locator('[data-reset-sent]')).toBeVisible();
    const mail = (await latestMail(email))!;
    expect(mail.subject).toBe('VCO 找回密码');
    expect(mail.body).toContain('15 分钟内有效，只能用一次');
    expect(mail.body).toContain('如果不是你本人操作，请忽略这封邮件');

    const link = await resetLink(email);
    await page.goto(link.replace(/^https?:\/\/[^/]+/, ''));
    await expect(page.locator('#reset-form')).toBeVisible();
    expect(page.url()).not.toContain('token');
    expect(page.url()).toMatch(/\/reset-password$/);
    await expect(page.locator('meta[name=referrer]')).toHaveAttribute('content', 'no-referrer');
    await expect(page.locator('.auth-form p').first()).toHaveText(`为 ${email} 设置新密码。`);
    // 同注册规则
    await page.fill('#password', 'abc 12');
    await page.click('#reset-form button[type=submit]');
    await expect(err(page, 'password')).toHaveText('密码只能用英文字母、数字和符号，不能有汉字或空格。');
    await page.fill('#password', NEW_PASSWORD);
    await page.fill('#confirm', 'Other-pass3');
    await page.click('#reset-form button[type=submit]');
    await expect(err(page, 'confirm')).toHaveText('两次输入的密码不一致。');
    await page.fill('#confirm', NEW_PASSWORD);
    await page.click('#reset-form button[type=submit]');
    await expect(page.locator('[data-reset-done] .notice')).toHaveText('为了安全，这个账户在所有设备上的登录（网站和插件）都已退出。请用新密码重新登录。');
    expect(await focused(page)).toBe('H1#');
    await page.screenshot({ path: path.join(EVIDENCE, 'flow-done.png'), fullPage: true });

    // 其他设备：刷新后已退出
    await otherPage.goto('/library');
    await expect(otherPage).toHaveURL(/\/login/);
    await other.browser()!.close();

    // 同一链接不能再用
    await page.goto(link.replace(/^https?:\/\/[^/]+/, ''));
    await expect(page.locator('[data-reset-bad] .notice')).toHaveText('这个链接已过期、已经用过，或已被新的链接取代。请重新申请找回密码。');
    await expect(page.getByRole('link', { name: '重新找回密码' })).toHaveAttribute('href', '/forgot-password');

    // 旧密码不行，新密码可以
    await page.goto('/login');
    await fillLogin(page, email, TEST_PASSWORD);
    await page.click('#login-form button[type=submit]');
    await expect(page.locator('.error-text')).toHaveText('邮箱或密码不正确。');
    await fillLogin(page, email, NEW_PASSWORD);
    await clickLogin(page);
    await expect(page).toHaveURL(/\/library/);
    await ctx.browser()!.close();
  });

  test('设置新密码：断网时提示稍后再试、已填的保留；没有令牌直接显示链接已失效', async () => {
    const email = uniq('net');
    await ensureAccount(email);
    const ctx = await ctxFor('zh');
    const page = await ctx.newPage();
    await requestReset(page, email);
    const link = await resetLink(email);
    await page.goto(link.replace(/^https?:\/\/[^/]+/, ''));
    await page.fill('#password', NEW_PASSWORD);
    await page.fill('#confirm', NEW_PASSWORD);
    await page.route('**/api/v1/auth/password-reset/confirm', (r) => r.abort('internetdisconnected'));
    await page.click('#reset-form button[type=submit]');
    await expect(page.locator('#reset-form .error-text')).toHaveText('网络连接失败，请检查网络后重试。');
    await expect(page.locator('#password')).toHaveValue(NEW_PASSWORD);
    await page.unroute('**/api/v1/auth/password-reset/confirm');
    await page.click('#reset-form button[type=submit]');
    await expect(page.locator('[data-reset-done]')).toBeVisible();

    // 打开链接时断网：可以重试（令牌已不在地址栏，只在页面里）
    ageResets(email);
    await requestReset(page, email);
    const link2 = await resetLink(email);
    await page.route('**/api/v1/auth/password-reset/check', (r) => r.abort('internetdisconnected'));
    await page.goto(link2.replace(/^https?:\/\/[^/]+/, ''));
    await expect(page.locator('.auth-form .error-text')).toHaveText('网络连接失败，请检查网络后重试。');
    expect(page.url()).not.toContain('token');
    await page.unroute('**/api/v1/auth/password-reset/check');
    await page.getByRole('button', { name: '重试' }).click();
    await expect(page.locator('#reset-form')).toBeVisible();

    await page.goto('/reset-password');
    await expect(page.locator('[data-reset-bad]')).toBeVisible();
    await ctx.browser()!.close();
  });

  test('找回：断网时提示、已填的保留', async () => {
    const ctx = await ctxFor('zh');
    const page = await ctx.newPage();
    await page.goto('/forgot-password');
    await page.fill('#email', 'someone@example.com');
    await fillCaptcha(page);
    await page.route('**/api/v1/auth/password-reset', (r) => r.abort('internetdisconnected'));
    await page.click('#forgot-form button[type=submit]');
    await expect(page.locator('#forgot-form .error-text')).toHaveText('网络连接失败，请检查网络后重试。');
    await expect(page.locator('#email')).toHaveValue('someone@example.com');
    await ctx.browser()!.close();
  });
});
