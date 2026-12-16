/**
 * F18.2 用户管理（PLAN-010-v1-F18.2）：已确认原型 PROTO-002-v3 的 A5（后台用户管理）、U1（停用后登录）、U2（请先修改密码）、
 * U5 说明（停用 / 重置后插件面板显示未登录），改为对真实后台网站、用户网站与测试用插件。
 * 独立测试服务（scripts/e2e.sh：管理后台 8820、用户网站 8810、API 8800、数据库 vco_e2e，模拟模型，插件 dist-e2e）。
 * 开始前清空测试库的管理员数据并重启测试 API（重新建默认 admin / admin）。结果属“模拟”环境。
 */
import { chromium, expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BASE, TEST_PASSWORD, captchaAnswer, ensureAccount, fillLogin, passwordLogin } from './helpers/auth';

const ADMIN = 'http://127.0.0.1:8820';
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EXT_DIR = path.join(ROOT, 'apps/extension/dist-e2e');
const EXT_ID = fs.readFileSync(path.join(ROOT, 'apps/extension/dev-extension-id.txt'), 'utf8').trim();
const POPUP = `chrome-extension://${EXT_ID}/popup.html`;
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
const SUPER_PW = 'Admin-pass1';
const MY_PW = 'Mine-pass7';
const apack = (l: string): Record<string, string> => JSON.parse(fs.readFileSync(path.join(ROOT, `apps/admin/src/i18n/${l}.json`), 'utf8'));
const wpack = (l: string): Record<string, string> => JSON.parse(fs.readFileSync(path.join(ROOT, `packages/i18n/src/${l}.json`), 'utf8'));
const A = { zh: apack('zh'), en: apack('en') };
const W = { zh: wpack('zh'), en: wpack('en'), ja: wpack('ja') };
const fill = (s: string, vars: Record<string, string | number> = {}) => Object.entries(vars).reduce((x, [n, v]) => x.split(`{${n}}`).join(String(v)), s);
const T = (k: string, vars: Record<string, string | number> = {}) => fill(A.zh[k], vars);
const sql = (q: string) => execFileSync('psql', [DB, '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' }).trim();
const RAW_KEY = /\b(app|lang|common|nav|users|d|error|mc)\.[a-zA-Z][\w.]*/g;
const uniq = (tag: string) => `e2e-f182-${tag}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;

function trackCaptcha(p: Page) {
  const ids = new Map<string, string>();
  p.on('response', async (r) => {
    if (!r.url().endsWith('/api/v1/admin/captcha') || !r.ok()) return;
    try {
      const b = await r.json();
      ids.set(b.image, b.captcha_id);
    } catch {
      /* 页面已离开 */
    }
  });
  return async () => {
    await expect(p.locator('#cap-img')).toBeVisible();
    const src = (await p.getAttribute('#cap-img', 'src'))!;
    await expect.poll(() => ids.has(src)).toBe(true);
    return captchaAnswer(ids.get(src)!);
  };
}

/** 后台：超级管理员登录（第一次把 admin / admin 改成 SUPER_PW），停在用户管理页。 */
async function adminPage(browser: Browser, width = 1280, locale = 'zh-CN') {
  const ctx = await browser.newContext({ viewport: { width, height: 900 }, locale });
  const p = await ctx.newPage();
  const errs: string[] = [];
  p.on('pageerror', (e) => errs.push(e.message));
  const cap = trackCaptcha(p);
  const first = sql("select must_change_password from admin_users where account = 'admin'") === 't';
  await p.goto(`${ADMIN}/login`);
  await p.fill('#l-acc', 'admin');
  await p.fill('#l-pw', first ? 'admin' : SUPER_PW);
  await p.fill('#cap', await cap());
  await p.click('#submit');
  if (first) {
    await expect(p).toHaveURL(`${ADMIN}/password`);
    await p.fill('#p-old', 'admin');
    await p.fill('#p-new', SUPER_PW);
    await p.fill('#p-new2', SUPER_PW);
    await p.click('#submit');
  }
  await expect(p).toHaveURL(`${ADMIN}/dashboard`);
  await p.goto(`${ADMIN}/users`);
  await expect(p.locator('.page-head h1')).toHaveText(T('users.title'));
  return { p, errs };
}

async function layout(p: Page) {
  return p.evaluate((re) => ({
    sw: document.documentElement.scrollWidth,
    cw: document.documentElement.clientWidth,
    raw: document.body.innerText.match(new RegExp(re, 'g')) ?? [],
    tableOverflow: [...document.querySelectorAll('.table-wrap')].filter((w) => (w as HTMLElement).offsetParent && w.scrollWidth > w.clientWidth + 1).length,
  }), RAW_KEY.source);
}

/** 在后台搜一个邮箱，等表格只剩这一行。 */
async function find(p: Page, email: string) {
  await p.fill('#u-q', email);
  await expect(p.locator('tbody tr')).toHaveCount(1);
  await expect(p.locator(`tr[data-user="${email}"]`)).toBeVisible();
  return p.locator(`tr[data-user="${email}"]`);
}

async function withExtension(): Promise<BrowserContext> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-e2e-'));
  return chromium.launchPersistentContext(dir, { channel: 'chromium', locale: 'zh-CN', baseURL: BASE, args: [`--disable-extensions-except=${EXT_DIR}`, `--load-extension=${EXT_DIR}`] });
}

/** 网站登录、插件跟随登录（安装页显示已登录）。 */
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

/** 用户网站登录页：填好后提交，返回表单下方的提示。 */
async function siteLogin(p: Page, email: string, password: string) {
  await p.goto('/login');
  await fillLogin(p, email, password);
  await p.click('#login-form button[type=submit]');
}

test.describe.serial('F18.2 用户管理', () => {
  test.beforeAll(() => {
    sql('truncate admin_audit_log, admin_sessions, admin_login_failures, admin_user_roles, admin_users, admin_roles restart identity cascade');
    sql('delete from rate_limits');
    execFileSync('sh', [path.join(ROOT, 'scripts/e2e-stack.sh'), 'restart-api'], { stdio: 'ignore' });
  });

  test('A5 列表、搜索、筛选、详情抽屉（中英；1024 / 1280 / 1440 宽）', async ({ browser }) => {
    const a = uniq('list-a');
    const b = uniq('list-b');
    await ensureAccount(a);
    await ensureAccount(b, TEST_PASSWORD, 'en');
    // 用过插件的那一天、停用状态（测试库里直接写，模拟数据）
    sql(`insert into daily_usage (user_id, day, generations, loads_own, loads_shared, loads_public) select id, date '2026-10-22', 1, 0, 0, 0 from users where email = '${a}'`);
    sql(`update users set disabled_at = now() where email = '${b}'`);
    const { p, errs } = await adminPage(browser);
    await expect(p.locator('thead th')).toHaveText([T('users.colEmail'), T('common.status'), T('users.colCreated'), T('users.colLastUsed'), T('users.colSubs'), T('users.colCost'), T('common.actions')]);
    const row = await find(p, a);
    await expect(row.locator('td').nth(1)).toHaveText(T('users.st.active'));
    await expect(row.locator('td').nth(3)).toHaveText('2026-10-22');
    await expect(row.locator('td').nth(4)).toHaveText('0');
    await expect(row.locator('td').nth(5)).toHaveText('—');
    await expect(row.locator('[data-act]')).toHaveText([T('users.disable'), T('users.reset')]);
    // 搜索不分大小写
    await p.fill('#u-q', b.toUpperCase());
    await expect(p.locator(`tr[data-user="${b}"]`)).toBeVisible();
    await expect(p.locator(`tr[data-user="${b}"] td`).nth(1)).toHaveText(T('users.st.disabled'));
    await expect(p.locator(`tr[data-user="${b}"] td`).nth(3)).toHaveText(T('users.noRecord'));
    await expect(p.locator(`tr[data-user="${b}"] [data-act]`).first()).toHaveText(T('users.enable'));
    // 按状态筛选
    await p.fill('#u-q', 'e2e-f182-list');
    await p.selectOption('#u-st', 'disabled');
    await expect(p.locator(`tr[data-user="${b}"]`)).toBeVisible();
    await expect(p.locator(`tr[data-user="${a}"]`)).toHaveCount(0);
    await p.selectOption('#u-st', 'active');
    await expect(p.locator(`tr[data-user="${a}"]`)).toBeVisible();
    await expect(p.locator(`tr[data-user="${b}"]`)).toHaveCount(0);
    await p.fill('#u-q', 'no-such-user-anywhere');
    await expect(p.locator('tbody td').first()).toHaveText(T('common.empty'));
    await expect(p.locator('tbody tr')).toHaveCount(1);
    await p.selectOption('#u-st', '');

    // 详情抽屉
    await (await find(p, a)).locator('[data-u]').click();
    const d = p.locator('dialog#drawer');
    await expect(d).toBeVisible();
    await expect(d.locator('h2')).toHaveText(a);
    await expect(d.locator('dt')).toHaveText([T('common.status'), T('users.dCreated'), T('users.dLastUsed'), T('users.dFirst'), T('users.dSubs'), T('users.dCalls'), T('users.dCost'), T('users.dMaybe'), T('users.dModels'), T('users.dSessions'), T('users.dTerms'), T('d.country'), `${T('d.uiLang')} / ${T('d.browserLang')}`, T('d.channel')]);
    await expect(d.locator('dd').nth(9)).toHaveText(T('users.dSessionsV', { w: 1, x: 0 })); // 注册即登录：网站 1 处（A3b 起“本月估算费用”后面多一行“可能收费”）
    await expect(d.locator('[data-calls]')).toHaveText(T('users.callsSplit', { a: 0, b: 0, c: 0 }));
    await expect(d.locator('[data-maybe]')).toHaveText('0');
    await expect(d).toContainText(T('users.dNoKey'));
    await expect(d).toContainText(T('users.monthTz', { tz: '中国标准时间（GMT+08:00）' })); // T2：“本月”按统计时区（测试服务为北京时间）
    await expect(d).toContainText(T('users.recordSince', { d: sql('select min(day) from daily_usage') }));
    // F18.3 起：有内容管理菜单的管理员多一个“查看他的字幕”（F18.2 Q4 当时不显示；按新逻辑改写，见 F18.3 报告测试脚本核对）
    await expect(d.locator('[data-ua]')).toHaveText([T('users.disable'), T('users.reset'), T('users.dViewSubs')]);
    await p.keyboard.press('Escape');
    await expect(d).toHaveCount(0);
    await expect(p.locator('.table-foot')).toContainText(T('users.monthTz', { tz: '中国标准时间（GMT+08:00）' }));
    expect(await layout(p)).toMatchObject({ raw: [], tableOverflow: 0 });

    // 英文
    await p.selectOption('#a-lang', 'en');
    await expect(p.locator('.page-head h1')).toHaveText(A.en['users.title']);
    await expect(p.locator('thead th').first()).toHaveText(A.en['users.colEmail']);
    expect((await layout(p)).raw).toEqual([]);
    await p.selectOption('#a-lang', 'zh');

    for (const w of [1024, 1440]) {
      await p.setViewportSize({ width: w, height: 900 });
      await p.fill('#u-q', '');
      const l = await layout(p);
      expect(l.sw, `${w}`).toBeLessThanOrEqual(l.cw);
      expect(l.tableOverflow, `${w}`).toBe(0);
    }
    expect(errs).toEqual([]);
    await p.context().close();
  });

  test('U1 停用：网站和插件马上退出；密码对才说“已停用”；启用后原密码能登录', async ({ browser }) => {
    test.setTimeout(120_000);
    const email = uniq('dis');
    const ctx = await withExtension();
    const { site, popup } = await followLogin(ctx, email);
    const { p } = await adminPage(browser);
    await (await find(p, email)).locator('[data-act="disable"]').click();
    const dlg = p.locator('dialog#dlg');
    await expect(dlg.locator('h2')).toHaveText(T('users.disableTitle'));
    await expect(dlg.locator('ul.conseq li')).toHaveText([T('users.disableL1'), T('users.disableL2'), T('users.disableL3'), T('users.disableL4')]);
    await p.click('#dlg-ok');
    await expect(p.locator('#toast')).toHaveText(T('users.disabledToast', { e: email }));
    await expect(p.locator(`tr[data-user="${email}"] td`).nth(1)).toHaveText(T('users.st.disabled'));
    expect(sql(`select action || ':' || target_label from admin_audit_log where action = 'user_disable' order by id desc limit 1`)).toBe(`user_disable:${email}`);

    // 网站：下一次操作就是未登录；插件：打开面板就是未登录
    expect(await siteMe(site)).toBe(401);
    await site.goto('/library');
    await expect(site).toHaveURL(/\/login/);
    await popup.reload();
    await expect(popup.getByRole('button', { name: '登录 / 注册' })).toBeVisible();
    await expect(popup.locator('.ext-account')).not.toContainText('@');

    await siteLogin(site, email, TEST_PASSWORD);
    await expect(site.locator('#login-form')).toContainText(W.zh['error.auth.account_disabled']);
    expect(await site.inputValue('#password')).toBe('');
    await siteLogin(site, email, 'Wrong-pass9');
    await expect(site.locator('#login-form')).toContainText(W.zh['error.auth.bad_credentials']);
    await expect(site.locator('#login-form')).not.toContainText(W.zh['error.auth.account_disabled']);

    // 启用 → 原密码能登录
    await p.click(`tr[data-user="${email}"] [data-act="enable"]`);
    await expect(p.locator('dialog#dlg p').first()).toHaveText(T('users.enableBody', { e: email }));
    await p.click('#dlg-ok');
    await expect(p.locator('#toast')).toHaveText(T('users.enabledToast', { e: email }));
    await siteLogin(site, email, TEST_PASSWORD);
    await expect(site).toHaveURL(/\/library/);
    expect(await siteMe(site)).toBe(200);
    await ctx.close();
    await p.context().close();
  });

  test('U2 重置密码：新密码只显示一次；从插件发起登录先“请先修改密码”，改完插件登录', async ({ browser }) => {
    test.setTimeout(150_000);
    const email = uniq('reset');
    const ctx = await withExtension();
    const { site, popup } = await followLogin(ctx, email);
    const { p, errs } = await adminPage(browser);
    await (await find(p, email)).locator('[data-u]').click();
    await p.click('dialog#drawer [data-ua="reset"]');
    await expect(p.locator('dialog#dlg h2')).toHaveText(T('users.resetTitle'));
    await p.click('#dlg-ok');
    await expect(p.locator('#new-pw')).toBeVisible();
    const temp = (await p.textContent('#new-pw'))!;
    expect(temp).toMatch(/^[A-Za-z0-9]{12}$/);
    await expect(p.locator('dialog#dlg')).toContainText(T('users.newPwBody', { e: email }));
    await p.click('#dlg-ok'); // “我已记下，关闭”
    await expect(p.locator('#new-pw')).toHaveCount(0);
    await expect(p.locator(`tr[data-user="${email}"] td`).nth(1)).toHaveText(T('users.st.mustChange'));
    await p.click(`tr[data-user="${email}"] [data-u]`);
    await expect(p.locator('dialog#drawer')).not.toContainText(temp); // 关闭后看不到
    await p.keyboard.press('Escape');
    expect(sql(`select count(*) from admin_audit_log where target_label like '%${temp}%' or coalesce(target_id, '') like '%${temp}%'`)).toBe('0');

    // 网站和插件都已退出；旧密码不行
    expect(await siteMe(site)).toBe(401);
    await popup.reload();
    await expect(popup.getByRole('button', { name: '登录 / 注册' })).toBeVisible();

    // 从插件面板去登录，用管理员给的密码
    const lp = ctx.waitForEvent('page', { predicate: (x) => x.url().includes('from=extension'), timeout: 15000 });
    await popup.getByRole('button', { name: '登录 / 注册' }).click();
    const login = await lp;
    await fillLogin(login, email, temp);
    await login.click('#login-form button[type=submit]');
    const mc = login.locator('[data-must-change]');
    await expect(mc.locator('h1')).toHaveText(W.zh['mc.title']);
    await expect(mc).toContainText(W.zh['mc.lead']);
    // 改完前插件仍未登录；其他页面也只显示这一页
    const check = await ctx.newPage();
    await check.goto(POPUP);
    await expect(check.locator('.ext-account')).toHaveText('未登录');
    await check.close();
    // 规则：两次不一致 / 太短 / 与管理员给的相同
    await login.fill('#password', MY_PW);
    await login.fill('#confirm', MY_PW + 'x');
    await login.click('#mc-form button[type=submit]');
    await expect(login.locator('#confirm-err')).toHaveText(W.zh['err.pwMismatch']);
    await login.fill('#password', 'abc');
    await login.fill('#confirm', 'abc');
    await login.click('#mc-form button[type=submit]');
    await expect(login.locator('#password-err')).toHaveText(fill(W.zh['err.pwLength'], { min: 6, max: 20 }));
    await login.fill('#password', temp);
    await login.fill('#confirm', temp);
    await login.click('#mc-form button[type=submit]');
    await expect(login.locator('#password-err')).toHaveText(W.zh['mc.same']);
    // 正确 → 插件接着登录（登录页随后被插件关掉）
    await login.fill('#password', MY_PW);
    await login.fill('#confirm', MY_PW);
    await login.click('#mc-form button[type=submit]');
    await login.waitForEvent('close').catch(() => undefined);
    const after = await ctx.newPage();
    await after.goto(POPUP);
    await expect(after.locator('.ext-account')).toContainText(email);
    const lib = await ctx.newPage();
    await lib.goto('/library');
    await expect(lib.locator('main h1')).toHaveText('字幕资料库');
    await expect(lib.locator('[data-must-change]')).toHaveCount(0);
    // 旧密码、管理员给的密码都不行，新密码可以
    const other = await browser.newContext({ locale: 'zh-CN', baseURL: BASE });
    const op = await other.newPage();
    await siteLogin(op, email, temp);
    await expect(op.locator('#login-form')).toContainText(W.zh['error.auth.bad_credentials']);
    await siteLogin(op, email, MY_PW);
    await expect(op).toHaveURL(/\/library/);
    await expect(p.locator(`tr[data-user="${email}"] td`).nth(1)).toHaveText(T('users.st.mustChange')); // 页面没刷新前不变
    await p.reload();
    await expect((await find(p, email)).locator('td').nth(1)).toHaveText(T('users.st.active'));
    expect(errs).toEqual([]);
    await other.close();
    await ctx.close();
    await p.context().close();
  });

  test('U2 网站直接登录：只显示“请先修改密码”；断网时已填的保留；英文与日文文字', async ({ browser }) => {
    const email = uniq('web');
    await ensureAccount(email);
    const { p } = await adminPage(browser);
    await (await find(p, email)).locator('[data-act="reset"]').click();
    await p.click('#dlg-ok');
    const temp = (await p.textContent('#new-pw'))!;
    await p.context().close();

    const ctx = await browser.newContext({ locale: 'zh-CN', baseURL: BASE, viewport: { width: 1280, height: 900 } });
    const s = await ctx.newPage();
    await siteLogin(s, email, temp);
    await expect(s.locator('[data-must-change] h1')).toHaveText(W.zh['mc.title']);
    await s.goto('/settings/account'); // 直接输其他地址也只显示这一页
    await expect(s.locator('[data-must-change]')).toBeVisible();
    expect((await s.request.get(`${BASE}/api/v1/library`)).status()).toBe(403);
    // 断网：提示，已填的还在
    await s.route('**/api/v1/me/password', (r) => r.abort());
    await s.fill('#password', MY_PW);
    await s.fill('#confirm', MY_PW);
    await s.click('#mc-form button[type=submit]');
    await expect(s.locator('[data-must-change] .error-text')).toHaveText(W.zh['error.network']);
    expect(await s.inputValue('#password')).toBe(MY_PW);
    await s.unroute('**/api/v1/me/password');
    for (const l of ['en', 'ja'] as const) {
      await s.selectOption('#app-lang', l);
      await expect(s.locator('[data-must-change] h1')).toHaveText(W[l]['mc.title']);
    }
    await s.selectOption('#app-lang', 'zh');
    await s.click('#mc-form button[type=submit]');
    await expect(s.locator('[data-must-change-done] h1')).toHaveText(W.zh['mc.done']); // 原型 U2：先显示“密码已更新。”
    await expect(s.locator('[data-must-change-done]')).toHaveCount(0); // 然后回到原来要去的页面
    await expect(s.locator('[data-must-change]')).toHaveCount(0);
    expect(await siteMe(s)).toBe(200);
    await ctx.close();
  });
});
