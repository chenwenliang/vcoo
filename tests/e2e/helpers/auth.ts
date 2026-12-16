import { expect, request, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';

/**
 * 测试共用的登录步骤（PLAN-009-v1-F04.8 Q2 收成一处；F04.9 改为邮箱 + 密码 + 校验码）。
 * 校验码答案从测试环境的 /dev/captcha-answer 读（PLAN-009-v1-F04.9 Q4；正式环境没有这个接口）。
 */
export const BASE = 'http://127.0.0.1:8810';
export const TEST_PASSWORD = 'Test-pass1';
const E2E_DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';

/** 读一张校验码的答案（测试环境）。 */
export async function captchaAnswer(captchaId: string): Promise<string> {
  const ctx = await request.newContext({ baseURL: BASE });
  const r = await ctx.get(`/api/v1/dev/captcha-answer?captcha_id=${encodeURIComponent(captchaId)}`);
  const answer = (await r.json()).answer as string;
  await ctx.dispose();
  return answer;
}

/**
 * 用单独的请求环境（不带页面的 Cookie，不会让页面登录）注册账户并同意协议；已注册就什么也不做。
 * 页面上的登录仍走登录页（插件登录桥接、补同意等照常经过）。
 */
export async function ensureAccount(email: string, password = TEST_PASSWORD, lang = 'zh'): Promise<void> {
  const ctx = await request.newContext({ baseURL: BASE, extraHTTPHeaders: { origin: BASE } });
  const cap = await (await ctx.get('/api/v1/auth/captcha')).json();
  const version = (await (await ctx.get('/api/v1/legal')).json()).version;
  const r = await ctx.post('/api/v1/auth/register', {
    data: { email, password, terms_version: version, captcha_id: cap.captcha_id, captcha_answer: await captchaAnswer(cap.captcha_id), ui_language: lang },
  });
  const body = await r.json();
  await ctx.dispose();
  if (!r.ok() && body.code !== 'auth.email_taken') throw new Error(`注册测试账户失败：${r.status()} ${JSON.stringify(body)}`);
}

/** 没同意过注册协议的老账户（F04.8 补同意测试用）：注册后在测试库里清掉同意记录。 */
export async function oldAccount(email: string, password = TEST_PASSWORD): Promise<void> {
  await ensureAccount(email, password);
  execFileSync('psql', [E2E_DB, '-At', '-v', 'ON_ERROR_STOP=1', '-c', `update users set terms_version = null, terms_accepted_at = null where lower(email) = lower('${email}')`]);
}

/**
 * 在已打开的登录页上填好邮箱、密码与校验码（不提交）。
 * 页面刚打开时校验码可能再取一次（换图并清空输入，ISS-119）：填完稍等再核对图还是那张、答案还在，不是就重填。
 */
export async function fillLogin(page: Page, email: string, password = TEST_PASSWORD): Promise<void> {
  await page.fill('#email', email);
  await page.fill('#password', password);
  const img = page.locator('img[data-captcha-id]');
  for (let i = 0; i < 5; i++) {
    await expect(img).toBeVisible();
    const id = (await img.getAttribute('data-captcha-id'))!;
    const answer = await captchaAnswer(id);
    await page.fill('#captcha', answer);
    await page.waitForTimeout(500);
    const still = await img.getAttribute('data-captcha-id').catch(() => null);
    if (still === id && (await page.inputValue('#captcha')) === answer) return;
  }
  throw new Error('校验码一直在换，没能填上');
}

/** 页面当前的界面语言（zh / en / ja）：新注册的账户用它，与原来验证码登录时按页面语言建账户一致。 */
async function pageLang(page: Page): Promise<string> {
  const l = await page.evaluate(() => document.documentElement.lang);
  return l.startsWith('zh') ? 'zh' : l.startsWith('ja') ? 'ja' : 'en';
}

/** 在已打开的登录页上用密码登录（账户不存在时先注册），登录后按需补同意。 */
export async function passwordLogin(page: Page, email: string, password = TEST_PASSWORD): Promise<void> {
  await ensureAccount(email, password, await pageLang(page));
  await fillLogin(page, email, password);
  await clickLogin(page);
}

/** 点“登录”（已填好），然后按需补同意。 */
export async function clickLogin(page: Page): Promise<void> {
  const me = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/v1/me' && r.request().method() === 'GET' && r.ok());
  await page.click('#login-form button[type=submit]');
  await acceptTermsFrom(page, await (await me).json());
}

/** 按 /me 的结果补同意注册协议；已同意当前版本时什么也不做。 */
export async function acceptTermsFrom(page: Page, me: { terms: { accepted_version: string | null; current_version: string } }): Promise<void> {
  if (me.terms.accepted_version === me.terms.current_version) return;
  const box = page.locator('[data-terms-consent]');
  await expect(box).toBeVisible();
  const done = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/v1/me/terms' && r.ok());
  await box.locator('.btn.primary').click();
  await done;
  // 从插件来的登录页在插件登录后可能马上被关掉，关掉也算完成
  await expect(box).toBeHidden().catch((e) => {
    if (!page.isClosed()) throw e;
  });
}
