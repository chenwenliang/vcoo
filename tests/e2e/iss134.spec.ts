/**
 * ISS-134 后台权限（PLAN-015-v1-A1 第 2 版）：有“权限管理”菜单的普通管理员越权时，页面在原来的位置显示服务器给的说明（中英），
 * 不出现原始键名；超级管理员在操作记录里看到对应的“被拒绝”结果。
 * 独立测试服务（scripts/e2e.sh：管理后台 8820、API 8800、数据库 vco_e2e，模拟模型）。开始前清空测试库的管理员数据并重启测试 API。结果属“模拟”环境。
 */
import { expect, test, type Browser, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { captchaAnswer } from './helpers/auth';

const ADMIN = 'http://127.0.0.1:8820';
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
const SUPER_PW = 'Admin-pass1';
const P_PW = 'Perm-pass12';
const apack = (l: string): Record<string, string> => JSON.parse(fs.readFileSync(path.join(ROOT, `apps/admin/src/i18n/${l}.json`), 'utf8'));
const A = { zh: apack('zh'), en: apack('en') };
type Lang = keyof typeof A;
const T = (k: string, l: Lang = 'zh') => A[l][k];
const sql = (q: string) => execFileSync('psql', [DB, '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' }).trim();
const RAW_KEY = new RegExp(`\\b(${[...new Set(Object.keys(A.zh).map((k) => k.split('.')[0]))].join('|')})\\.[a-zA-Z][\\w.]*`, 'g');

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

async function signedIn(browser: Browser, account: string, pw: string, next: string) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'zh-CN' });
  const p = await ctx.newPage();
  const errs: string[] = [];
  p.on('pageerror', (e) => errs.push(e.message));
  const cap = trackCaptcha(p);
  await p.goto(`${ADMIN}/login`);
  await p.fill('#l-acc', account);
  await p.fill('#l-pw', pw);
  await p.fill('#cap', await cap());
  await p.click('#submit');
  await expect(p).toHaveURL(`${ADMIN}/password`);
  await p.fill('#p-old', pw);
  await p.fill('#p-new', next);
  await p.fill('#p-new2', next);
  await p.click('#submit');
  await expect(p).not.toHaveURL(`${ADMIN}/password`);
  return { p, errs };
}

/** 在已登录的后台页面里调后台接口（带后台的防伪记号）。 */
const call = (p: Page, method: string, q: string, body?: unknown) =>
  p.evaluate(async ([m, s, b]) => {
    const csrf = document.cookie.split('; ').find((x) => x.startsWith('vco_admin_csrf='))?.split('=')[1] ?? '';
    const r = await fetch(`/api/v1/admin/${s}`, { method: m as string, credentials: 'include', headers: { 'content-type': 'application/json', 'x-vco-csrf': decodeURIComponent(csrf) }, body: b === undefined ? undefined : JSON.stringify(b) });
    return { status: r.status, body: await r.json() };
  }, [method, q, body] as const);

const rawKeys = (p: Page) => p.evaluate((re) => document.body.innerText.match(new RegExp(re, 'g')) ?? [], RAW_KEY.source);

test.describe.serial('ISS-134 后台权限', () => {
  test.beforeAll(() => {
    sql('truncate admin_audit_log, admin_sessions, admin_login_failures, admin_user_roles, admin_users, admin_roles restart identity cascade');
    sql('delete from rate_limits');
    execFileSync('sh', [path.join(ROOT, 'scripts/e2e-stack.sh'), 'restart-api'], { stdio: 'ignore' });
  });

  test('普通管理员越权：中英文说明显示在原来的位置；操作记录显示“被拒绝”的原因', async ({ browser }) => {
    test.setTimeout(180_000);
    const S = await signedIn(browser, 'admin', 'admin', SUPER_PW);
    const ops = (await call(S.p, 'POST', 'roles', { name: 'ops', menus: ['perm', 'users', 'audit'] })).body.id;
    const made = await call(S.p, 'POST', 'admins', { account: 'pman', display_name: '', role_ids: [ops] });
    expect(made.status).toBe(200);
    const P = await signedIn(browser, 'pman', made.body.password, P_PW);
    await P.p.goto(`${ADMIN}/perm`);

    // 重置超级管理员的密码：确认框里说明原因，不关闭
    await P.p.click('[data-areset="admin"]');
    await P.p.click('#dlg-ok');
    await expect(P.p.locator('#dlg-err')).toHaveText(T('error.admin.super_only'));
    await P.p.keyboard.press('Escape');
    await expect(P.p.locator('dialog')).toHaveCount(0);

    // 停用（唯一的）超级管理员：页面不再自己判断“最后一个超级管理员”，按服务器的原因说明
    await P.p.click('[data-atoggle="admin"]');
    await P.p.click('#dlg-ok');
    await expect(P.p.locator('#dlg-err')).toHaveText(T('error.admin.super_only'));
    await P.p.keyboard.press('Escape');
    await expect(P.p.locator('dialog')).toHaveCount(0);

    // 新建超出自己菜单范围的角色：角色弹窗里说明原因
    await P.p.click('[data-ptab="roles"]');
    await P.p.click('#p-add');
    await P.p.fill('#rf-name', 'big');
    await P.p.check('#rf-users');
    await P.p.check('#rf-config');
    await P.p.click('#dlg-ok');
    await expect(P.p.locator('#dlg-err')).toHaveText(T('error.admin.out_of_scope'));
    await P.p.keyboard.press('Escape');

    // 切到英文：同样的说明是英文，页面没有原始键名
    await P.p.selectOption('#a-lang', 'en');
    await expect(P.p.locator('html')).toHaveAttribute('lang', 'en');
    await P.p.click('[data-ptab="admins"]');
    await P.p.click('[data-areset="admin"]');
    await P.p.click('#dlg-ok');
    await expect(P.p.locator('#dlg-err')).toHaveText(T('error.admin.super_only', 'en'));
    expect(await rawKeys(P.p)).toEqual([]);
    await P.p.keyboard.press('Escape');
    expect(P.errs).toEqual([]);

    // 超级管理员没被停用、登录没被作废（重置密码被拒时登录也不会被作废）
    expect((await call(S.p, 'GET', 'me')).status).toBe(200);
    // 超级管理员想去掉自己的超级管理员角色：被拒（留“不能去掉自己的”记录）
    const me = (await call(S.p, 'GET', 'admins')).body.items.find((a: { account: string }) => a.account === 'admin'); // /me 的回答不带版本号
    const self = await call(S.p, 'PUT', `admins/${me.id}/roles`, { role_ids: [ops], version: me.version });
    expect([self.status, self.body.code]).toEqual([409, 'admin.self_super']);

    // 操作记录：超级管理员看到这几次“被拒绝”及原因
    await S.p.goto(`${ADMIN}/audit`);
    await S.p.selectOption('#f-ac', 'admin_reset_password');
    await expect(S.p.locator('tbody tr')).toHaveCount(2);
    await expect(S.p.locator('tbody tr').first()).toContainText(T('audit.res.denied_super'));
    await expect(S.p.locator('tbody tr').first()).toContainText('pman');
    await S.p.selectOption('#f-ac', 'admin_disable');
    await expect(S.p.locator('tbody')).toContainText(T('audit.res.denied_super'));
    await S.p.selectOption('#f-ac', 'role_save');
    await expect(S.p.locator('tbody')).toContainText(T('audit.res.denied_scope'));
    await S.p.selectOption('#f-ac', 'admin_roles');
    await expect(S.p.locator('tbody')).toContainText(T('audit.res.denied_self'));
    expect(await rawKeys(S.p)).toEqual([]);
    // 英文界面：结果文字也是英文
    await S.p.selectOption('#a-lang', 'en');
    await expect(S.p.locator('html')).toHaveAttribute('lang', 'en');
    await expect(S.p.locator('tbody')).toContainText(T('audit.res.denied_self', 'en'));
    await S.p.selectOption('#f-ac', 'admin_reset_password');
    await expect(S.p.locator('tbody tr').first()).toContainText(T('audit.res.denied_super', 'en'));
    expect(await rawKeys(S.p)).toEqual([]);
    expect(S.errs).toEqual([]);
  });
});
