/**
 * F18.1 后台底座与权限管理（PLAN-010-v1-F18.1）：已确认原型 PROTO-002-v3 的 A1、A2、A3、A11、A12、A13 检查项，改为对真实后台网站与接口。
 * 独立测试服务（scripts/e2e.sh：管理后台 8820、用户网站 8810、API 8800、数据库 vco_e2e，模拟模型）。开始前清空测试库的管理员数据并重启测试 API，
 * 由 API 启动时重新建默认 admin / admin（与开发库无关）。结果属“模拟”环境。
 */
import { expect, test, type Browser, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { BASE, captchaAnswer } from './helpers/auth';

const ADMIN = 'http://127.0.0.1:8820';
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const pack = (l: string): Record<string, string> => JSON.parse(fs.readFileSync(path.join(ROOT, `apps/admin/src/i18n/${l}.json`), 'utf8'));
const zh = pack('zh');
const en = pack('en');
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
const SUPER_PW = 'Admin-pass1';
const FIN_PW = 'Finance2026';
const T = (k: string, vars: Record<string, string | number> = {}) => Object.entries(vars).reduce((s, [n, v]) => s.split(`{${n}}`).join(String(v)), zh[k]);
const sql = (q: string) => execFileSync('psql', [DB, '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' }).trim();
const RAW_KEY = /\b(app|lang|common|nav|login|pw|idle|denied|perm|audit|wip|error|users|models|usage)\.[a-zA-Z][\w.]*/g;

/** 记下每张校验码图片对应的编号；按页面上正在显示的那张图读答案（测试环境）。 */
function trackCaptcha(p: Page) {
  const ids = new Map<string, string>();
  p.on('response', async (r) => {
    if (!r.url().endsWith('/api/v1/admin/captcha') || !r.ok()) return;
    try {
      const b = await r.json();
      ids.set(b.image, b.captcha_id);
    } catch {
      /* 页面已离开、回答读不到：这张图本来也不会再显示 */
    }
  });
  return async () => {
    await expect(p.locator('#cap-img')).toBeVisible();
    const src = (await p.getAttribute('#cap-img', 'src'))!;
    await expect.poll(() => ids.has(src)).toBe(true);
    return captchaAnswer(ids.get(src)!);
  };
}

async function newPage(browser: Browser, width = 1280, locale = 'zh-CN') {
  const ctx = await browser.newContext({ viewport: { width, height: 900 }, locale });
  const p = await ctx.newPage();
  const errs: string[] = [];
  p.on('pageerror', (e) => errs.push(e.message));
  return { p, errs, cap: trackCaptcha(p) };
}

async function login(p: Page, cap: () => Promise<string>, account: string, password: string) {
  await p.goto(`${ADMIN}/login`);
  await p.fill('#l-acc', account);
  await p.fill('#l-pw', password);
  await p.fill('#cap', await cap());
  await p.click('#submit');
}

const fieldErr = (p: Page, id: string) => p.locator(`#${id}-err`).evaluate((e) => ((e as HTMLElement).hidden ? '' : e.textContent ?? ''));
const navHrefs = (p: Page) => p.$$eval('.nav a', (a) => a.map((x) => x.getAttribute('href')));

async function layout(p: Page) {
  return p.evaluate((re) => ({
    sw: document.documentElement.scrollWidth,
    cw: document.documentElement.clientWidth,
    lang: document.documentElement.lang,
    raw: document.body.innerText.match(new RegExp(re, 'g')) ?? [],
    broken: [...document.images].filter((i) => i.complete && i.naturalWidth === 0).length,
    tableOverflow: [...document.querySelectorAll('.table-wrap')].filter((w) => (w as HTMLElement).offsetParent && w.scrollWidth > w.clientWidth + 1).length,
    app: getComputedStyle(document.querySelector('.admin-app')!).display,
  }), RAW_KEY.source);
}

test.describe.serial('F18.1 管理后台', () => {
  test.beforeAll(() => {
    sql('truncate admin_audit_log, admin_sessions, admin_login_failures, admin_user_roles, admin_users, admin_roles restart identity cascade');
    sql('delete from rate_limits');
    execFileSync('sh', [path.join(ROOT, 'scripts/e2e-stack.sh'), 'restart-api'], { stdio: 'ignore' });
  });

  test('A1 登录与 A2 首次改密码', async ({ browser }) => {
    const { p, errs, cap } = await newPage(browser);
    await p.goto(`${ADMIN}/perm`);
    await expect(p).toHaveURL(`${ADMIN}/login`); // 没登录：回登录页
    await p.click('#submit');
    expect(await fieldErr(p, 'l-acc')).toBe(T('common.required'));
    expect(await fieldErr(p, 'l-pw')).toBe(T('common.required'));
    expect(await fieldErr(p, 'cap')).toBe(T('common.required'));
    expect(await p.evaluate(() => document.activeElement?.id)).toBe('l-acc');
    expect(await p.textContent('.auth-foot')).toBe(T('login.foot', { n: 5, m: 15 }));

    // 校验码错 → 提示、换一张、清空；不计入输错
    await cap();
    const before = await p.getAttribute('#cap-img', 'src');
    await p.fill('#l-acc', 'admin');
    await p.fill('#l-pw', 'admin');
    await p.fill('#cap', 'ZZZZ');
    await p.click('#submit');
    await expect(p.locator('#cap-err')).toHaveText(T('login.captchaBad'));
    await expect.poll(() => p.getAttribute('#cap-img', 'src')).not.toBe(before);
    expect(await p.inputValue('#cap')).toBe('');

    // 密码错、账号不存在：同一句，密码清空
    await p.fill('#l-pw', 'wrong-pass1');
    await p.fill('#cap', await cap());
    await p.click('#submit');
    await expect(p.locator('#form-err')).toHaveText(T('login.bad'));
    expect(await p.inputValue('#l-pw')).toBe('');
    await login(p, cap, 'nobody', 'wrong-pass1');
    await expect(p.locator('#form-err')).toHaveText(T('login.bad'));

    // admin / admin（Enter 提交）→ 只能进修改密码页
    await p.goto(`${ADMIN}/login`);
    await p.fill('#l-acc', 'admin');
    await p.fill('#l-pw', 'admin');
    await p.fill('#cap', await cap());
    await p.press('#cap', 'Enter');
    await expect(p).toHaveURL(`${ADMIN}/password`);
    expect(await p.$$('.nav a')).toHaveLength(0);
    await p.goto(`${ADMIN}/perm`);
    await expect(p).toHaveURL(`${ADMIN}/password`); // 改密码前直接输地址也回来

    await p.fill('#p-old', 'wrong');
    await p.fill('#p-new', SUPER_PW);
    await p.fill('#p-new2', SUPER_PW);
    await p.click('#submit');
    await expect(p.locator('#p-old-err')).toHaveText(T('pw.errOld'));
    const tries: [string, string][] = [['Ab1', 'pw.errLen'], ['abcdefgh', 'pw.errMix'], ['abc defg1', 'pw.errChars'], ['admin', 'pw.errLen']];
    await p.fill('#p-old', 'admin');
    for (const [pw, key] of tries) {
      await p.fill('#p-new', pw);
      await p.fill('#p-new2', pw);
      await p.click('#submit');
      expect(await fieldErr(p, 'p-new'), pw).toBe(T(key, { min: 8, max: 64 }));
    }
    await p.fill('#p-new', SUPER_PW);
    await p.fill('#p-new2', SUPER_PW + 'x');
    await p.click('#submit');
    expect(await fieldErr(p, 'p-new2')).toBe(T('pw.errMatch'));
    expect(await p.evaluate(() => document.activeElement?.id)).toBe('p-new2');
    await p.fill('#p-new2', SUPER_PW);
    await p.click('#submit');
    // 改好 → 进入第一个菜单（数据看板；F18.8 起已做好，不再是“建设中”），菜单 10 个（ISS-181 S4 加“运行状态”）
    await expect(p).toHaveURL(`${ADMIN}/dashboard`);
    expect(await p.$$('.nav a')).toHaveLength(10);
    await expect(p.locator('.page-head h1')).toHaveText(T('d.title'));
    expect(errs).toEqual([]);

    // 退出 → 登录页提示已退出；旧密码 admin 不能再登录
    await p.click('#logout');
    await expect(p).toHaveURL(`${ADMIN}/login`);
    await expect(p.locator('.admin-auth .notice')).toHaveText(T('login.loggedOut'));
    await login(p, cap, 'admin', 'admin');
    await expect(p.locator('#form-err')).toHaveText(T('login.bad'));
    await p.context().close();
  });

  let finPw = '';
  test('A11 / A12 权限管理', async ({ browser }) => {
    const { p, errs, cap } = await newPage(browser);
    await login(p, cap, 'Admin', SUPER_PW); // 账号不分大小写（Q4）
    await expect(p).toHaveURL(`${ADMIN}/dashboard`);
    await p.click('.nav a[href="/perm"]');
    await expect(p.locator('tbody tr')).toHaveCount(1);

    // 角色：超级管理员锁定；新建“财务”
    await p.click('[data-ptab="roles"]');
    await expect(p.locator('tbody tr').first()).toContainText(T('perm.superLocked'));
    expect(await p.$$('tbody tr:first-child [data-redit]')).toHaveLength(0);
    await p.click('#p-add');
    await p.fill('#rf-name', '超级管理员');
    await p.click('#dlg-ok');
    expect(await fieldErr(p, 'rf-name')).toBe(T('perm.errRoleDup'));
    expect(await fieldErr(p, 'rf-m')).toBe(T('perm.errMenus'));
    await p.fill('#rf-name', '财务');
    await p.check('#rf-usage');
    await p.check('#rf-dashboard');
    await p.click('#dlg-ok');
    await expect(p.locator('tbody tr[data-role="财务"]')).toContainText(`${zh['nav.dashboard']}、${zh['nav.usage']}`);
    // 服务器那边也判重（两人同时建同名：这里直接调接口）
    const dup = await p.evaluate(async () => {
      const csrf = document.cookie.split('; ').find((c) => c.startsWith('vco_admin_csrf='))!.split('=')[1];
      const r = await fetch('/api/v1/admin/roles', { method: 'POST', headers: { 'content-type': 'application/json', 'x-vco-csrf': csrf }, body: JSON.stringify({ name: '财务', menus: ['usage'] }) });
      return (await r.json()).code;
    });
    expect(dup).toBe('admin.role_taken');

    // 管理员：新建（账号太短、没选角色 → 两处提示；重复不分大小写）
    await p.click('[data-ptab="admins"]');
    await p.click('#p-add');
    await p.fill('#na-acc', 'a');
    await p.click('#dlg-ok');
    expect(await fieldErr(p, 'na-acc')).toBe(T('perm.errAccount'));
    expect(await fieldErr(p, 'ar')).toBe(T('perm.errRoles'));
    await p.fill('#na-acc', 'ADMIN');
    await p.locator('#ar input').nth(1).check();
    await p.click('#dlg-ok');
    expect(await fieldErr(p, 'na-acc')).toBe(T('perm.errAccountTaken'));
    await p.fill('#na-acc', 'fin01');
    await p.fill('#na-name', '财务 1');
    await p.click('#dlg-ok');
    await expect(p.locator('#new-pw')).toBeVisible();
    finPw = (await p.textContent('#new-pw'))!;
    expect(finPw).toMatch(/^[A-Za-z2-9]{12}$/);
    await expect(p.locator('dialog')).toContainText(T('perm.initPwBody', { a: 'fin01' }));
    await p.click('#pw-copy');
    await expect(p.locator('#pw-copy')).toHaveText(T('common.copied'));
    await p.click('#dlg-ok');
    await expect(p.locator('tr[data-account="fin01"]')).toContainText(T('users.st.mustChange'));

    // 不能停用自己；去掉自己的超级管理员角色 → 不允许并说明（PLAN-015-v1-A1：自己的一律不能去掉）
    await p.click('[data-atoggle="admin"]');
    await expect(p.locator('#toast')).toHaveText(T('perm.errSelf'));
    await p.click('[data-aroles="admin"]');
    await p.locator('#ar input').first().uncheck();
    await p.locator('#ar input').nth(1).check();
    await p.click('#dlg-ok');
    await expect(p.locator('#dlg-err')).toHaveText(T('error.admin.self_super'));
    await p.keyboard.press('Escape');
    await expect(p.locator('dialog')).toHaveCount(0);
    expect(await p.evaluate(() => (document.activeElement as HTMLElement)?.dataset.aroles)).toBe('admin'); // 焦点回到按钮

    // 删除仍有人用的角色 → 说明先改这些人
    await p.click('[data-ptab="roles"]');
    await p.click('tr[data-role="财务"] [data-rdel]');
    await expect(p.locator('dialog')).toContainText('fin01');
    await p.keyboard.press('Escape');
    expect(errs).toEqual([]);
    await p.context().close();
  });

  test('A3 新管理员只看到自己的菜单、没有权限页、30 分钟提示与自动退出', async ({ browser }) => {
    const { p, errs, cap } = await newPage(browser);
    await p.clock.install();
    await login(p, cap, 'fin01', finPw);
    await expect(p).toHaveURL(`${ADMIN}/password`); // 新管理员第一次登录 → 先改密码
    await p.fill('#p-old', finPw);
    await p.fill('#p-new', FIN_PW);
    await p.fill('#p-new2', FIN_PW);
    await p.click('#submit');
    await expect(p).toHaveURL(`${ADMIN}/dashboard`);
    expect(await navHrefs(p)).toEqual(['/dashboard', '/usage']);
    await expect(p.locator('.admin-who')).toContainText('fin01');
    await expect(p.locator('.admin-who')).toContainText(T('nav.role', { r: '财务' }));

    await p.goto(`${ADMIN}/config`);
    await expect(p.locator('.denied h1')).toHaveText(T('denied.title'));
    await expect(p.locator('.denied a')).toHaveText(T('denied.back', { m: zh['nav.dashboard'] }));
    // 接口同样拒绝
    const code = await p.evaluate(async () => (await (await fetch('/api/v1/admin/admins')).json()).code);
    expect(code).toBe('admin.forbidden');

    // 29 分钟：提示“即将自动退出”；继续使用 → 关闭
    await p.goto(`${ADMIN}/dashboard`); // F18.8 起数据看板已做好：打开时读一次看板，之后不再发请求，同样能测 30 分钟不操作
    await expect(p.locator('.page-head h1')).toHaveText(T('d.title'));
    await p.clock.fastForward((30 * 60 - 60 + 2) * 1000);
    await expect(p.locator('#idle')).toBeVisible();
    await p.click('#idle-ok');
    await expect(p.locator('#idle')).toHaveCount(0);
    expect(await navHrefs(p)).toEqual(['/dashboard', '/usage']);
    // 30 分钟没操作 → 自动退出，登录页说明原因
    await p.clock.fastForward((30 * 60 + 2) * 1000);
    await expect(p).toHaveURL(`${ADMIN}/login`);
    await expect(p.locator('.admin-auth .notice')).toHaveText(T('login.timedOut', { m: 30 }));
    expect(errs).toEqual([]);
    await p.context().close();
  });

  test('A1 连续输错锁定、已停用的管理员', async ({ browser }) => {
    const { p, cap } = await newPage(browser);
    for (let i = 0; i < 5; i += 1) await login(p, cap, 'ghost01', `wrong-${i}a`);
    await expect(p.locator('#form-err')).toHaveText(T('login.locked', { m: 15 }));
    // 超级管理员停用 fin01 后，fin01 密码正确 → “已停用”；密码错 → 仍是“账号或密码不正确”
    const s = await newPage(browser);
    await login(s.p, s.cap, 'admin', SUPER_PW);
    await expect(s.p).toHaveURL(`${ADMIN}/dashboard`);
    await s.p.goto(`${ADMIN}/perm`);
    await s.p.click('[data-atoggle="fin01"]');
    await expect(s.p.locator('dialog')).toContainText(T('perm.disableAdminBody', { a: 'fin01' }));
    await s.p.click('#dlg-ok');
    await expect(s.p.locator('tr[data-account="fin01"]')).toContainText(T('common.disabled'));
    await login(p, cap, 'fin01', 'wrong-pass9');
    await expect(p.locator('#form-err')).toHaveText(T('login.bad'));
    await login(p, cap, 'fin01', FIN_PW);
    await expect(p.locator('#form-err')).toHaveText(T('login.accountDisabled'));
    // 启用、重置密码：新密码只显示一次，对方下次必须改
    await s.p.click('[data-atoggle="fin01"]');
    await expect(s.p.locator('tr[data-account="fin01"]')).toContainText(T('common.enabled'));
    await s.p.click('[data-areset="fin01"]');
    await s.p.click('#dlg-ok');
    await expect(s.p.locator('#new-pw')).toBeVisible();
    const pw2 = (await s.p.textContent('#new-pw'))!;
    await s.p.click('#dlg-ok');
    await login(p, cap, 'fin01', pw2);
    await expect(p).toHaveURL(`${ADMIN}/password`);
    await s.p.context().close();
    await p.context().close();
  });

  test('A13 操作记录', async ({ browser }) => {
    const { p, errs, cap } = await newPage(browser);
    await login(p, cap, 'admin', SUPER_PW);
    await expect(p).toHaveURL(`${ADMIN}/dashboard`);
    await p.goto(`${ADMIN}/audit`);
    await expect(p.locator('.page-head')).toContainText('保存 1 年');
    expect(await p.$$('#main tbody button')).toHaveLength(0);
    await expect(p.locator('tbody tr').first()).toBeVisible();
    await p.selectOption('#f-ac', 'access_denied');
    // 页面上打开没权限的配置管理、直接调权限管理的接口，各留一条
    await expect(p.locator('tbody tr')).toHaveCount(2);
    await expect(p.locator('tbody')).toContainText(zh['nav.config']);
    await expect(p.locator('tbody')).toContainText(zh['nav.perm']);
    expect(await p.$$eval('tbody tr td:nth-child(2)', (t) => t.every((x) => x.textContent === 'fin01'))).toBe(true);
    await p.selectOption('#f-ac', '');
    await p.selectOption('#f-ad', { label: 'fin01' });
    await expect.poll(() => p.$$eval('tbody tr td:nth-child(2)', (t) => t.length > 0 && t.every((x) => x.textContent === 'fin01'))).toBe(true);
    await p.selectOption('#f-ad', '');
    await p.selectOption('#f-ac', 'admin_reset_password');
    await expect(p.locator('tbody tr')).toHaveCount(1);
    await expect(p.locator('tbody')).toContainText('fin01');
    await p.fill('#f-from', '2999-01-01');
    await expect(p.locator('tbody')).toContainText(T('common.empty'));
    // 记录里没有任何密码
    const all = sql("select coalesce(string_agg(coalesce(target_label,'') || ' ' || coalesce(target_id,''), ' '), '') from admin_audit_log");
    expect(all).not.toContain(SUPER_PW);
    expect(all).not.toContain(FIN_PW);
    expect(errs).toEqual([]);
    await p.context().close();
  });

  test('断网保留已填内容、两人同时改、正在用的管理员被停用、两个页签共用 30 分钟计时', async ({ browser }) => {
    // 断网：登录提示稍后再试，账号和密码都还在
    const n = await newPage(browser);
    await n.p.route('**/api/v1/admin/auth/login', (r) => r.abort());
    await login(n.p, n.cap, 'admin', SUPER_PW);
    await expect(n.p.locator('#form-err')).toHaveText(T('common.network'));
    expect(await n.p.inputValue('#l-acc')).toBe('admin');
    expect(await n.p.inputValue('#l-pw')).toBe(SUPER_PW);
    await n.p.context().close();

    // 超级管理员 A、B 两个浏览器；新建只有操作记录菜单的 aud01
    const A = await newPage(browser);
    await login(A.p, A.cap, 'admin', SUPER_PW);
    await expect(A.p).toHaveURL(`${ADMIN}/dashboard`);
    await A.p.goto(`${ADMIN}/perm`);
    await A.p.click('[data-ptab="roles"]');
    await A.p.click('#p-add');
    await A.p.fill('#rf-name', '审计');
    await A.p.check('#rf-audit');
    await A.p.click('#dlg-ok');
    await expect(A.p.locator('tr[data-role="审计"]')).toBeVisible();
    await A.p.click('[data-ptab="admins"]');
    await A.p.click('#p-add');
    await A.p.fill('#na-acc', 'aud01');
    await A.p.locator('#ar label', { hasText: '审计' }).locator('input').check();
    await A.p.click('#dlg-ok');
    const audPw = (await A.p.textContent('#new-pw'))!;
    await A.p.click('#dlg-ok');

    // 两人同时改：A 打开 aud01 的“改角色”，B 先保存；A 再保存 → “已被别人修改”，弹窗不关、没保存
    const B = await newPage(browser);
    await login(B.p, B.cap, 'admin', SUPER_PW);
    await expect(B.p).toHaveURL(`${ADMIN}/dashboard`);
    await B.p.goto(`${ADMIN}/perm`);
    await A.p.click('[data-aroles="aud01"]');
    await B.p.click('[data-aroles="aud01"]');
    await B.p.locator('#ar label', { hasText: '财务' }).locator('input').check();
    await B.p.click('#dlg-ok');
    await expect(B.p.locator('dialog')).toHaveCount(0);
    await A.p.locator('#ar label', { hasText: '财务' }).locator('input').check();
    await A.p.click('#dlg-ok');
    await expect(A.p.locator('#dlg-err')).toHaveText(T('common.conflict'));
    await expect(A.p.locator('dialog')).toBeVisible();
    await A.p.keyboard.press('Escape');
    await B.p.context().close();

    // aud01 登录（改好密码），两个页签都开着操作记录；同一浏览器的页签共用“最后一次请求”的时间
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'zh-CN' });
    await ctx.clock.install();
    const t1 = await ctx.newPage();
    const cap1 = trackCaptcha(t1);
    await login(t1, cap1, 'aud01', audPw);
    await expect(t1).toHaveURL(`${ADMIN}/password`);
    await t1.fill('#p-old', audPw);
    await t1.fill('#p-new', 'Audit2026x');
    await t1.fill('#p-new2', 'Audit2026x');
    await t1.click('#submit');
    await expect(t1).toHaveURL(`${ADMIN}/dashboard`); // B 已给他加了“财务”：第一个菜单是数据看板
    await t1.goto(`${ADMIN}/audit`);
    await expect(t1.locator('tbody tr').first()).toBeVisible();
    const t2 = await ctx.newPage();
    await t2.goto(`${ADMIN}/audit`);
    await expect(t2.locator('tbody tr').first()).toBeVisible();
    // 每一步都等服务器真正回答再判断；记下有没有页签发出退出请求（旧做法：空闲页签到点先调退出接口，把别的页签一起退掉）
    const logouts: string[] = [];
    ctx.on('request', (r) => {
      if (r.url().includes('/api/v1/admin/auth/logout')) logouts.push(r.url());
    });
    const auditOk = (p: Page, action: string) =>
      p.waitForResponse((r) => r.url().includes('/api/v1/admin/audit?') && new URL(r.url()).searchParams.get('action') === (action || null) && r.request().method() === 'GET');
    await ctx.clock.fastForward(20 * 60 * 1000);
    let res = auditOk(t1, 'login');
    await t1.selectOption('#f-ac', 'login'); // t1 在用（发出请求）
    expect((await res).status()).toBe(200);
    await expect(t1.locator('tbody tr td:nth-child(3)').first()).toHaveText(T('audit.a.login'));
    await expect(t1.locator('tbody tr td:nth-child(3)').filter({ hasNotText: T('audit.a.login') })).toHaveCount(0);
    await ctx.clock.fastForward(11 * 60 * 1000); // t2 自己已 31 分钟没请求，但这个浏览器 11 分钟前还有请求
    await expect(t2.locator('#idle')).toHaveCount(0);
    res = auditOk(t2, 'login');
    await t2.selectOption('#f-ac', 'login'); // t2 再发一次请求：登录仍有效
    expect((await res).status()).toBe(200);
    await expect(t2).toHaveURL(`${ADMIN}/audit`);
    res = auditOk(t1, '');
    await t1.selectOption('#f-ac', '');
    expect((await res).status()).toBe(200);
    await expect(t1).toHaveURL(`${ADMIN}/audit`);
    expect(logouts).toEqual([]);

    // A 停用正在用的 aud01：aud01 下一次操作就回到登录页
    await A.p.reload();
    await A.p.click('[data-atoggle="aud01"]');
    await A.p.click('#dlg-ok');
    await expect(A.p.locator('tr[data-account="aud01"]')).toContainText(T('common.disabled'));
    await t1.selectOption('#f-ac', 'login');
    await expect(t1).toHaveURL(`${ADMIN}/login`);
    // 被停用、被重置、改密码退出、登录满 12 小时：登录页说明“登录已失效”（PLAN-015-v1-C2，用户 2026-11-02 选 1A）
    await expect(t1.locator('.admin-auth .notice')).toHaveText(T('error.admin.session_expired'));
    await ctx.close();
    await A.p.context().close();
  });

  test('中英切换（刷新后保留）与用户网站发来的后台请求被拒', async ({ browser }) => {
    const { p, cap } = await newPage(browser);
    await login(p, cap, 'admin', SUPER_PW);
    await expect(p).toHaveURL(`${ADMIN}/dashboard`);
    await p.goto(`${ADMIN}/perm`);
    await p.selectOption('#a-lang', 'en');
    await expect(p.locator('#main h1')).toHaveText(en['perm.title']);
    expect(await p.evaluate(() => document.documentElement.lang)).toBe('en');
    await p.reload();
    await expect(p.locator('.nav a.active')).toContainText(en['nav.perm']);
    // 同一浏览器打开用户网站，从那里请求后台接口（浏览器会带上后台 Cookie）→ 拒绝
    const u = await p.context().newPage();
    await u.goto(`${BASE}/`);
    const r = await u.evaluate(async () => {
      const a = await fetch('/api/v1/admin/me');
      return { status: a.status, code: (await a.json()).code };
    });
    expect(r).toEqual({ status: 403, code: 'request.csrf_failed' });
    await p.context().close();
  });

  test('画面：中英 × 1024 / 1280 / 1440 不横向滚动、没有漏翻；390 / 768 只提示用电脑打开', async ({ browser }) => {
    test.setTimeout(180_000);
    for (const [lang, locale] of [['zh', 'zh-CN'], ['en', 'en-US']] as const) {
      for (const w of [1024, 1280, 1440]) {
        const { p, errs, cap } = await newPage(browser, w, locale);
        await p.goto(`${ADMIN}/login`);
        await expect(p.locator('#cap-img')).toBeVisible();
        let r = await layout(p);
        expect(r, `login ${lang} ${w}`).toMatchObject({ sw: r.cw, lang: lang === 'zh' ? 'zh-Hans' : 'en', raw: [], broken: 0, tableOverflow: 0 });
        await login(p, cap, 'admin', SUPER_PW);
        await expect(p).toHaveURL(`${ADMIN}/dashboard`);
        for (const page of ['dashboard', 'perm', 'perm#roles', 'audit', 'config']) {
          await p.goto(`${ADMIN}/${page.split('#')[0]}`);
          if (page.endsWith('#roles')) await p.click('[data-ptab="roles"]');
          await expect(p.locator('#main h1')).toBeVisible();
          if (page === 'audit') await expect(p.locator('tbody tr').first()).toBeVisible();
          r = await layout(p);
          expect(r, `${page} ${lang} ${w}`).toMatchObject({ sw: r.cw, raw: [], broken: 0, tableOverflow: 0 });
        }
        expect(errs).toEqual([]);
        await p.context().close();
      }
    }
    for (const w of [390, 768]) {
      const { p } = await newPage(browser, w);
      await p.goto(`${ADMIN}/login`);
      const r = await layout(p);
      expect(r.app).toBe('none');
      await expect(p.locator('.mobile-block')).toContainText(zh['login.mobile']);
      expect(r.sw).toBeLessThanOrEqual(r.cw);
      await p.context().close();
    }
  });
});
