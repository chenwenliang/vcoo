/**
 * 注册与密码登录（PLAN-009-v1-F04.9）端到端：按已确认原型 PROTO-001-v22 的检查项（prototypes/PROTO-001-v22/check.mjs 登录、注册部分）
 * 改写成对真实网站的测试。独立测试服务（scripts/e2e.sh：网站 8810、API 8800，模拟模型）；不加载插件（插件注册见 m1.spec.ts）。
 */
import { chromium, expect, test, type BrowserContext, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { sitePaletteViolations } from './site-palette';
import { BASE, TEST_PASSWORD, captchaAnswer, ensureAccount, fillLogin } from './helpers/auth';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EVIDENCE = path.resolve(ROOT, process.env.VCO_EVIDENCE_DIR ?? '.dev-logs/e2e/evidence', 'auth');
const LANGS = ['zh', 'en', 'ja'] as const;
const LOCALE = { zh: 'zh-CN', en: 'en-US', ja: 'ja-JP' } as const;
fs.mkdirSync(EVIDENCE, { recursive: true });
const uniq = (p = 'auth') => `${p}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;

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
const focused = (p: Page) => p.evaluate(() => document.activeElement?.id);
const capId = (p: Page) => p.locator('img[data-captcha-id]').getAttribute('data-captcha-id');
async function fillCaptcha(p: Page) {
  await expect(p.locator('img[data-captcha-id]')).toBeVisible();
  await p.fill('#captcha', await captchaAnswer((await capId(p))!));
}

test.describe('注册与密码登录（F04.9）', () => {
  for (const lang of LANGS) {
    test(`登录、注册、找回页 × 四种宽度：无错误、不横向滚动、无漏翻、只用四色 · ${lang}`, async () => {
      test.setTimeout(180_000);
      for (const w of [390, 768, 1280, 1440]) {
        const ctx = await ctxFor(lang, w);
        const page = await ctx.newPage();
        const errs: string[] = [];
        page.on('pageerror', (e) => errs.push(e.message));
        for (const url of ['/login', '/register', '/forgot-password']) {
          await page.goto(url);
          await expect(page.locator('h1')).toBeVisible();
          await expect(page.locator('img[data-captcha-id]')).toBeVisible(); // F04.10 起找回页也有校验码
          const r = await page.evaluate(() => ({
            over: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            raw: document.body.innerText.match(/\b(?:login|reg|done|fp|err|error|legal|consent)\.[a-zA-Z][\w.-]*/g) ?? [],
            placeholders: document.body.innerText.match(/\{(?:min|max|email|terms|privacy)\}/g) ?? [],
          }));
          const where = `${lang} ${url} ${w}px`;
          expect(r.over, `${where} 横向滚动`).toBeLessThanOrEqual(1);
          expect(r.raw, `${where} 漏翻`).toEqual([]);
          expect(r.placeholders, `${where} 占位符没替换`).toEqual([]);
          expect(await sitePaletteViolations(page), `${where} 颜色`).toEqual([]);
          if (w === 1440 || w === 390) await page.screenshot({ path: path.join(EVIDENCE, `${url.slice(1)}-${lang}-${w}.png`), fullPage: true });
        }
        expect(errs, `${lang} ${w}px 脚本错误`).toEqual([]);
        await ctx.close();
      }
    });
  }

  test('登录：不填提交三处提示、焦点到邮箱；Enter 提交；校验码错 → 换一张并清空', async () => {
    const ctx = await ctxFor();
    const page = await ctx.newPage();
    await page.goto('/login');
    await page.click('#login-form button[type=submit]');
    await expect(err(page, 'email')).toHaveText('请输入邮箱地址。');
    await expect(err(page, 'password')).toHaveText('请输入密码。');
    await expect(err(page, 'captcha')).toHaveText('请输入校验码。');
    expect(await focused(page)).toBe('email');
    const email = uniq();
    await ensureAccount(email);
    await page.fill('#email', email);
    await page.fill('#password', TEST_PASSWORD);
    const before = await capId(page);
    await page.fill('#captcha', 'ZZZZ');
    await page.press('#captcha', 'Enter');
    await expect(err(page, 'captcha')).toHaveText('校验码不正确，已换一张，请重新输入。');
    await expect.poll(() => capId(page)).not.toBe(before);
    await expect(page.locator('#captcha')).toHaveValue('');
    expect(await focused(page)).toBe('captcha');
    await ctx.close();
  });

  test('登录：密码大小写不对、邮箱不存在都是同一句；密码清空、焦点回密码框', async () => {
    const ctx = await ctxFor();
    const page = await ctx.newPage();
    const email = uniq();
    await ensureAccount(email);
    await page.goto('/login');
    await fillLogin(page, email, TEST_PASSWORD.toLowerCase());
    await page.click('#login-form button[type=submit]');
    await expect(page.locator('#login-form .error-text')).toHaveText('邮箱或密码不正确。');
    await expect(page.locator('#password')).toHaveValue('');
    expect(await focused(page)).toBe('password');
    await fillLogin(page, uniq('nobody'), 'Whatever1');
    await page.click('#login-form button[type=submit]');
    await expect(page.locator('#login-form .error-text')).toHaveText('邮箱或密码不正确。');
    await ctx.close();
  });

  test('登录：同一邮箱连续错 5 次锁 15 分钟，锁定期间密码对也不行', async () => {
    const ctx = await ctxFor();
    const page = await ctx.newPage();
    const email = uniq();
    await ensureAccount(email);
    await page.goto('/login');
    for (let i = 0; i < 5; i++) {
      await fillLogin(page, email, 'Wrong-pass1');
      await page.click('#login-form button[type=submit]');
      await expect(page.locator('#login-form .error-text')).toHaveText(i < 4 ? '邮箱或密码不正确。' : '尝试次数过多，请 15 分钟后再试。');
    }
    await fillLogin(page, email);
    await page.click('#login-form button[type=submit]');
    await expect(page.locator('#login-form .error-text')).toHaveText(/尝试次数过多，请 1?\d 分钟后再试。/);
    await expect(page).toHaveURL(/\/login/);
    await ctx.close();
  });

  test('登录：邮箱大小写不同也能登录，进入原来要去的页面；断网时提示、邮箱保留', async () => {
    const ctx = await ctxFor();
    const page = await ctx.newPage();
    const email = uniq('Mix');
    await ensureAccount(email);
    await page.goto('/login?next=/settings/account');
    await page.route('**/api/v1/auth/login', (r) => r.abort());
    await fillLogin(page, email.toUpperCase());
    await page.click('#login-form button[type=submit]');
    await expect(page.locator('#login-form .error-text')).toHaveText('网络连接失败，请检查网络后重试。');
    await expect(page.locator('#email')).toHaveValue(email.toUpperCase());
    await page.unroute('**/api/v1/auth/login');
    await fillLogin(page, email.toUpperCase());
    await page.click('#login-form button[type=submit]');
    await expect(page).toHaveURL(/\/settings\/account/);
    await expect(page.locator('.sidebar .profile')).toContainText(email.split('@')[0]);
    await ctx.close();
  });

  test('登录：Google 按钮保留，点击后在下方提示暂时不可用、不跳转；密码显示 / 隐藏；入口链接', async () => {
    const ctx = await ctxFor();
    const page = await ctx.newPage();
    await page.goto('/login?next=/library');
    await page.getByRole('button', { name: '使用 Google 继续' }).click();
    await expect(page.locator('.google-note')).toHaveText('Google 登录暂时不可用，请用邮箱和密码登录。');
    await expect(page).toHaveURL(/\/login\?next=\/library$/);
    await page.fill('#password', 'abc');
    await page.getByRole('button', { name: '显示密码' }).click();
    await expect(page.locator('#password')).toHaveAttribute('type', 'text');
    await page.getByRole('button', { name: '隐藏密码' }).click();
    await expect(page.locator('#password')).toHaveAttribute('type', 'password');
    await expect(page.locator('img[data-captcha-id]')).toHaveAttribute('alt', '校验码图片，看不清可以换一张');
    const before = await capId(page);
    await page.getByRole('button', { name: '换一张' }).click();
    await expect.poll(() => capId(page)).not.toBe(before);
    expect(await focused(page)).toBe('captcha');
    await page.getByRole('link', { name: '注册' }).click();
    await expect(page).toHaveURL(/\/register\?next=\/library$/);
    await page.goto('/login');
    await page.getByRole('link', { name: '忘记密码？' }).click();
    await expect(page).toHaveURL(/\/forgot-password$/);
    await expect(page.locator('#forgot-form #email')).toBeVisible(); // F04.10 起有可用发信时显示填写框（详见 f04_10.spec.ts）
    await page.getByRole('link', { name: '返回登录' }).click();
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.locator('#otp')).toHaveCount(0); // 验证码登录已去掉
    await ctx.close();
  });

  test('注册：不填提交每项都提示（含没勾协议）；邮箱、密码边界；两次不一致（区分大小写）', async () => {
    const ctx = await ctxFor();
    const page = await ctx.newPage();
    await page.goto('/register');
    await expect(page.locator('#email-hint')).toHaveText('用作登录用户名，最多 100 位。');
    await expect(page.locator('#password-hint')).toHaveText('6–20 位，区分大小写；可以用英文字母、数字和符号，不能有汉字或空格。');
    const submit = () => page.click('#register-form button[type=submit]');
    await submit();
    await expect(err(page, 'email')).toHaveText('请输入邮箱地址。');
    await expect(err(page, 'password')).toHaveText('请输入密码。');
    await expect(err(page, 'confirm')).toHaveText('请再输入一次密码。');
    await expect(err(page, 'captcha')).toHaveText('请输入校验码。');
    await expect(err(page, 'agree')).toHaveText('请先阅读并同意注册协议和隐私说明。');
    expect(await focused(page)).toBe('email');
    const emailCase = async (v: string, expected: string) => {
      await page.fill('#email', v);
      await submit();
      await expect(err(page, 'email')).toHaveText(expected);
    };
    await emailCase('a@b', '邮箱格式不正确。');
    await emailCase('x'.repeat(89) + '@example.com', '邮箱地址不能超过 100 位。');
    await page.fill('#email', 'x'.repeat(88) + '@example.com');
    await submit();
    await expect(err(page, 'email')).toBeHidden();
    const pwCase = async (v: string, expected: string | null) => {
      await page.fill('#password', v);
      await submit();
      if (expected) await expect(err(page, 'password')).toHaveText(expected);
      else await expect(err(page, 'password')).toBeHidden();
    };
    await pwCase('Ab1!x', '密码需要 6–20 位。');
    await pwCase('A'.repeat(21), '密码需要 6–20 位。');
    await pwCase('abc 123', '密码只能用英文字母、数字和符号，不能有汉字或空格。');
    await pwCase('abc密码123', '密码只能用英文字母、数字和符号，不能有汉字或空格。');
    await pwCase('Ab1!x9', null);
    await pwCase('A'.repeat(20), null);
    await pwCase('~!@#$%^&*()_+-=', null);
    await page.fill('#password', 'Secret1');
    await page.fill('#confirm', 'secret1');
    await submit();
    await expect(err(page, 'confirm')).toHaveText('两次输入的密码不一致。');
    await ctx.close();
  });

  test('注册：已注册（大小写不同）→ 提示并给“去登录”“忘记密码”；协议链接新标签打开；断网与次数过多', async () => {
    const ctx = await ctxFor();
    const page = await ctx.newPage();
    const email = uniq('Taken');
    await ensureAccount(email);
    await page.goto('/register');
    const fillAll = async (e: string) => {
      await page.fill('#email', e);
      await page.fill('#password', 'Secret-1');
      await page.fill('#confirm', 'Secret-1');
      await fillCaptcha(page);
      await page.check('#agree');
    };
    await fillAll(email.toLowerCase());
    await page.click('#register-form button[type=submit]');
    const taken = page.locator('#register-form .notice');
    await expect(taken).toContainText('这个邮箱已注册。');
    await expect(taken.getByRole('link', { name: '去登录' })).toHaveAttribute('href', '/login');
    await expect(taken.getByRole('link', { name: '忘记密码' })).toHaveAttribute('href', '/forgot-password');
    const [tab] = await Promise.all([ctx.waitForEvent('page'), page.locator('label[for=agree] a[href="/terms"]').click()]);
    await expect(tab).toHaveURL(/\/terms$/);
    await tab.close();
    await page.route('**/api/v1/auth/register', (r) => r.abort());
    await fillAll(uniq());
    await page.click('#register-form button[type=submit]');
    await expect(page.locator('#register-form .error-text')).toHaveText('网络连接失败，请检查网络后重试。');
    await page.unroute('**/api/v1/auth/register');
    await page.route('**/api/v1/auth/register', (r) => r.fulfill({ status: 429, contentType: 'application/json', body: JSON.stringify({ code: 'auth.register_limited', message: '', retryable: true, request_id: 'x', details: { retry_after_s: 600 } }) }));
    await fillAll(uniq());
    await page.click('#register-form button[type=submit]');
    await expect(page.locator('#register-form .error-text')).toHaveText('注册次数过多，请稍后再试。');
    await expect(page).toHaveURL(/\/register$/);
    await ctx.close();
  });

  test('注册成功：自动登录、已同意协议（不再补同意）、显示输入的邮箱写法与通知信一句；两个按钮；没发通知信时不提', async () => {
    const ctx = await ctxFor();
    const page = await ctx.newPage();
    const email = uniq('New.User');
    await page.goto('/register');
    await page.fill('#email', email);
    await page.fill('#password', 'Secret-1');
    await page.fill('#confirm', 'Secret-1');
    await fillCaptcha(page);
    await page.check('#agree');
    await page.click('#register-form button[type=submit]');
    const done = page.locator('[data-register-done]');
    await expect(done.locator('h1')).toHaveText('注册成功');
    await expect(done).toContainText(`你已登录：${email}`);
    await expect(done).toContainText(`我们给 ${email} 发了一封注册成功通知信。`);
    await page.screenshot({ path: path.join(EVIDENCE, 'register-done-zh-1440.png') });
    const me = await (await page.request.get('/api/v1/me')).json();
    expect(me.terms.accepted_version).toBe(me.terms.current_version);
    await expect(done.getByRole('link', { name: '下载最新插件' })).toHaveAttribute('href', '/install');
    await done.getByRole('link', { name: '进入我的资料库' }).click();
    await expect(page).toHaveURL(/\/library$/);
    await expect(page.locator('[data-terms-consent]')).toHaveCount(0);
    // 已登录再打开注册页：直接进入下一页
    await page.goto('/register');
    await expect(page).toHaveURL(/\/library$/);
    await ctx.close();

    const ctx2 = await ctxFor();
    const p2 = await ctx2.newPage();
    await p2.route('**/api/v1/auth/register', async (r) => {
      const res = await r.fetch();
      await r.fulfill({ response: res, json: { ...(await res.json()), notice_sent: false } });
    });
    await p2.goto('/register');
    const e2 = uniq();
    await p2.fill('#email', e2);
    await p2.fill('#password', 'Secret-1');
    await p2.fill('#confirm', 'Secret-1');
    await fillCaptcha(p2);
    await p2.check('#agree');
    await p2.click('#register-form button[type=submit]');
    await expect(p2.locator('[data-register-done] h1')).toHaveText('注册成功');
    await expect(p2.locator('[data-register-done]')).not.toContainText('通知信');
    await ctx2.close();
  });

  // ISS-113：已显示提示时改对，直接点一次按钮就提交（原来离开输入框那一下提示消失、按钮上移，这一下点击落空）
  test('注册：确认密码、邮箱、密码有提示时改对，直接点一次“注册”就成功', async () => {
    const cases = [
      { id: 'confirm', bad: 'Secret-2', good: 'Secret-1', msg: '两次输入的密码不一致。' },
      { id: 'email', bad: 'a@b', good: '', msg: '邮箱格式不正确。' },
      { id: 'password', bad: 'Ab1!x', good: 'Secret-1', msg: '密码需要 6–20 位。' },
    ];
    for (const c of cases) {
      const ctx = await ctxFor(); // 注册成功后已登录，每种情况用新的浏览器环境
      const page = await ctx.newPage();
      await page.goto('/register');
      await page.fill('#email', uniq('Once'));
      await page.fill('#password', 'Secret-1');
      await page.fill('#confirm', 'Secret-1');
      await fillCaptcha(page);
      await page.check('#agree');
      const good = c.good || uniq('Once');
      await page.fill(`#${c.id}`, c.bad);
      await page.locator(`#${c.id}`).blur();
      await expect(err(page, c.id)).toHaveText(c.msg);
      let posts = 0;
      page.on('request', (r) => r.method() === 'POST' && r.url().endsWith('/api/v1/auth/register') && posts++);
      await page.fill(`#${c.id}`, good); // 焦点留在输入框里，下一步直接点按钮
      await expect(err(page, c.id)).toBeHidden();
      await page.click('#register-form button[type=submit]');
      await expect(page.locator('[data-register-done] h1'), c.id).toHaveText('注册成功', { timeout: 5000 });
      expect(posts, c.id).toBe(1);
      await ctx.close();
    }
  });

  test('注册：确认密码有提示时改密码，提示按新密码跟着变；没有提示时打字不冒提示，离开才检查', async () => {
    const ctx = await ctxFor();
    const page = await ctx.newPage();
    await page.goto('/register');
    // 还没有提示：打字过程中不出现，离开后才出现
    await page.locator('#email').pressSequentially('a@b');
    await expect(err(page, 'email')).toBeHidden();
    await page.locator('#email').blur();
    await expect(err(page, 'email')).toHaveText('邮箱格式不正确。');
    await page.fill('#password', 'Secret-1');
    await page.locator('#confirm').pressSequentially('Secret-2');
    await expect(err(page, 'confirm')).toBeHidden();
    await page.locator('#confirm').blur();
    await expect(err(page, 'confirm')).toHaveText('两次输入的密码不一致。');
    // 已有提示：改密码时按新密码重算
    await page.fill('#password', 'Secret-3');
    await expect(err(page, 'confirm')).toHaveText('两次输入的密码不一致。');
    await page.fill('#password', 'Secret-2');
    await expect(err(page, 'confirm')).toBeHidden();
    // 已有提示：边输入边更新（改错又改对）
    await page.fill('#password', 'Ab1');
    await page.locator('#password').blur();
    await expect(err(page, 'password')).toHaveText('密码需要 6–20 位。');
    await page.fill('#password', 'Ab1 xyz');
    await expect(err(page, 'password')).toHaveText('密码只能用英文字母、数字和符号，不能有汉字或空格。');
    await page.fill('#password', 'Ab1-xyz');
    await expect(err(page, 'password')).toBeHidden();
    await ctx.close();
  });

  test('登录：邮箱有提示时改对，直接点一次“登录”就成功；没有提示时打字不冒提示', async () => {
    const ctx = await ctxFor();
    const page = await ctx.newPage();
    const email = uniq('LoginOnce');
    await ensureAccount(email);
    await page.goto('/login');
    await page.locator('#email').pressSequentially('a@b');
    await expect(err(page, 'email')).toBeHidden();
    await fillLogin(page, 'a@b'); // 填密码时离开邮箱框，显示提示
    await expect(err(page, 'email')).toHaveText('邮箱格式不正确。');
    let posts = 0;
    page.on('request', (r) => r.method() === 'POST' && r.url().endsWith('/api/v1/auth/login') && posts++);
    await page.fill('#email', email);
    await expect(err(page, 'email')).toBeHidden();
    await page.click('#login-form button[type=submit]');
    await expect(page).toHaveURL(/\/library$/, { timeout: 5000 });
    expect(posts).toBe(1);
    await ctx.close();
  });

  test('切换语言：已填邮箱保留、页面换成日文；规则数字跟着换', async () => {
    const ctx = await ctxFor();
    const page = await ctx.newPage();
    await page.goto('/register');
    await page.fill('#email', 'keep@example.com');
    await page.selectOption('#app-lang', 'ja');
    await expect(page.locator('h1')).toHaveText('VCO アカウントを作成');
    await expect(page.locator('#email')).toHaveValue('keep@example.com');
    await expect(page.locator('#password-hint')).toContainText('6〜20 文字');
    await ctx.close();
  });
});
