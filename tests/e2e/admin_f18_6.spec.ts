/**
 * F18.6 配置管理（PLAN-010-v1-F18.6）：已确认原型 PROTO-002-v3 的 A9，改为对真实后台网站。
 * 原型 check.mjs 配置管理的检查（两种发信方式、端口 / 发件人错误输入、密码掩码与“不改就不用填”、测试信成功 / 失败、
 * 测试没通过也能保存但提示、断网保留）逐项对应到下面，另加 Plan 确认的：本机测试收件箱显示（Q4）、改了服务器要重填密码（Q2）、
 * 改回用服务器配置文件（Q3）、两人同时改、保存“不发信”后用户网站找回密码马上显示“当前还不支持找回密码”、保存 SMTP 后注册通知信按新设置发。
 * 独立测试服务（scripts/e2e.sh：管理后台 8820、用户网站 8810、API 8800、数据库 vco_e2e，模拟模型）；
 * 发信服务器是测试服务里的本机假 SMTP（8840 不加密、8841 STARTTLS、8842 SSL/TLS，模拟），收到的信记在 .dev-logs/e2e/smtp/messages.jsonl。
 * 结束时把测试库的发信设置改回“未在后台设置”（其他测试用本机收件箱读信）。
 * 没有“配置管理”菜单时页面与接口的拒绝：admin_f18_1.spec.ts（财务角色打开 /config）与后端 test_admin_config.py 权限交叉。
 */
import { expect, test, type Browser, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { BASE, captchaAnswer, ensureAccount } from './helpers/auth';

const ADMIN = 'http://127.0.0.1:8820';
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EVIDENCE = path.resolve(ROOT, process.env.VCO_EVIDENCE_DIR ?? '.dev-logs/e2e/evidence', 'admin_f18_6');
fs.mkdirSync(EVIDENCE, { recursive: true });
const MAILS = path.join(ROOT, '.dev-logs/e2e/smtp/messages.jsonl');
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
const SUPER_PW = 'Admin-pass1';
const SMTP = { host: 'localhost', plain: '8840', starttls: '8841', ssl: '8842', user: 'vco-test', pw: 'smtp-pass-1' };
const FROM = 'VCO <no-reply@example.com>';
const apack = (l: string): Record<string, string> => JSON.parse(fs.readFileSync(path.join(ROOT, `apps/admin/src/i18n/${l}.json`), 'utf8'));
const A = { zh: apack('zh'), en: apack('en') };
const fill = (s: string, v: Record<string, string | number>) => Object.entries(v).reduce((x, [n, y]) => x.split(`{${n}}`).join(String(y)), s);
const T = (k: string, v: Record<string, string | number> = {}) => fill(A.zh[k], v);
const sql = (q: string) => execFileSync('psql', [DB, '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' }).trim();
const RAW_KEY = /\b(app|lang|common|nav|config|error|audit)\.[a-zA-Z][\w.]*/g;
const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const UNSET = "update mail_settings set configured = false, mode = 'off', host = '', port = 587, security = 'starttls', username = '', password_ct = null, password_nonce = null, password_key_version = null, password_mask = null, from_addr = '', register_notice = true, last_test_ok = null, last_test_at = null, version = version + 1";

type Mail = { to: string[]; subject: string; body: string; header_from: string; tls: boolean; auth: boolean; port: number };
const mails = (): Mail[] => (fs.existsSync(MAILS) ? fs.readFileSync(MAILS, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const mailsTo = (to: string) => mails().filter((m) => m.to.map((x) => x.toLowerCase()).includes(to.toLowerCase()));

// ---------------- 后台登录 ----------------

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

async function adminPage(browser: Browser, opts: { width?: number; lang?: 'zh' | 'en' } = {}) {
  const ctx = await browser.newContext({ viewport: { width: opts.width ?? 1280, height: 900 }, locale: opts.lang === 'en' ? 'en-US' : 'zh-CN' });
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
  await expect(p).not.toHaveURL(/\/(login|password)$/);
  await p.goto(`${ADMIN}/config`);
  await expect(p.locator('.page-head h1')).toHaveText((opts.lang === 'en' ? A.en : A.zh)['config.title']);
  return { p, errs };
}

async function fillSmtp(p: Page, o: { host?: string; port?: string; sec?: string; user?: string; pw?: string; from?: string } = {}) {
  await p.click('[data-mode="smtp"]');
  await p.fill('#s-host', o.host ?? SMTP.host);
  await p.fill('#s-port', o.port ?? SMTP.starttls);
  await p.selectOption('#s-sec', o.sec ?? 'starttls');
  await p.fill('#s-user', o.user ?? SMTP.user);
  await p.fill('#s-pw', o.pw ?? SMTP.pw);
  await p.fill('#s-from', o.from ?? FROM);
}

async function sendTest(p: Page, to: string) {
  await p.fill('#t-to', to);
  await p.click('#t-send');
  await expect(p.locator('#t-send')).toHaveText(T('config.testSend'));
}

async function layout(p: Page) {
  return p.evaluate((re) => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, raw: document.body.innerText.match(new RegExp(re, 'g')) ?? [] }), RAW_KEY.source);
}

test.describe.serial('F18.6 配置管理', () => {
  test.beforeAll(async () => {
    sql('truncate admin_audit_log, admin_sessions, admin_login_failures, admin_user_roles, admin_users, admin_roles restart identity cascade');
    sql('delete from rate_limits');
    sql(UNSET);
    execFileSync('sh', [path.join(ROOT, 'scripts/e2e-stack.sh'), 'restart-api'], { stdio: 'ignore' });
  });

  test.afterAll(() => {
    sql(UNSET);
  });

  test('A9 没配置时：本机测试收件箱（Q4）、两种方式都不选中、不选不能保存', async ({ browser }) => {
    const { p, errs } = await adminPage(browser);
    await expect(p.locator('#cs-status')).toHaveText(T('config.statusDevOutbox'));
    await expect(p.locator('#cs-source')).toHaveText(T('config.source', { s: T('config.srcEnv') }));
    await expect(p.locator('[data-mode="smtp"]')).toHaveAttribute('aria-pressed', 'false');
    await expect(p.locator('[data-mode="off"]')).toHaveAttribute('aria-pressed', 'false');
    await expect(p.locator('#cs-reset')).toHaveCount(0);
    await expect(p.locator('#s-pw-hint')).toHaveText(T('config.pwNote'));
    await p.click('#s-save');
    await expect(p.locator('#cfg-err')).toHaveText(T('config.modeRequired'));
    // 不发信：说明对找回密码与通知信的影响，服务器各项隐藏
    await p.click('[data-mode="off"]');
    await expect(p.locator('#cfg')).toContainText(T('config.modeOffNote'));
    await expect(p.locator('#smtp-fields')).toBeHidden();
    await p.screenshot({ path: path.join(EVIDENCE, '01-dev-outbox.png'), fullPage: true });
    expect(errs).toEqual([]);
    await p.context().close();
  });

  test('A9 错误输入：服务器地址必填、端口 1–65535、发件人要有邮箱地址；收件邮箱格式', async ({ browser }) => {
    const { p, errs } = await adminPage(browser);
    await fillSmtp(p, { host: '', port: '0', from: 'VCO' });
    await p.click('#s-save');
    await expect(p.locator('#s-host-err')).toHaveText(T('common.required'));
    await expect(p.locator('#s-port-err')).toHaveText(T('config.errPort'));
    await expect(p.locator('#s-from-err')).toHaveText(T('config.errFrom'));
    await expect(p.locator('#s-host')).toBeFocused();
    await p.fill('#s-port', '70000');
    await p.click('#s-save');
    await expect(p.locator('#s-port-err')).toHaveText(T('config.errPort'));
    await p.click('#t-send');
    await expect(p.locator('#t-to-err')).toHaveText(T('common.required'));
    await p.fill('#t-to', 'not-an-email');
    await p.click('#t-send');
    await expect(p.locator('#t-to-err')).toHaveText(T('config.errEmail'));
    expect(sql('select configured from mail_settings')).toBe('f');
    expect(errs).toEqual([]);
    await p.context().close();
  });

  test('A9 测试信：用没保存的设置发出（成功）；账号密码错如实写原因（535）；不发信时不发', async ({ browser }) => {
    const { p, errs } = await adminPage(browser);
    const to = `t-ok-${RUN}@example.com`;
    await fillSmtp(p);
    await expect(p.locator('#ct-h').locator('..')).toContainText(T('config.testUnsaved'));
    await sendTest(p, to);
    await expect(p.locator('#t-res')).toHaveText(T('config.testOk', { e: to }));
    const m = mailsTo(to);
    expect(m).toHaveLength(1);
    expect(m[0].subject).toBe('VCO 测试信');
    expect(m[0].body).toContain('发送人：admin');
    expect(m[0].tls && m[0].auth).toBe(true);
    expect(m[0].header_from).toBe(FROM);
    // 设置本身没保存；上次测试“通过”
    expect(sql('select configured from mail_settings')).toBe('f');
    await expect(p.locator('#cs-status')).toHaveText(T('config.statusDevOutbox'));
    await expect(p.locator('#cs-last')).toContainText(T('config.lastTest', { r: T('config.lastTestOk'), d: '' }).trim());
    // 密码错
    const bad = `t-bad-${RUN}@example.com`;
    await p.fill('#s-pw', 'wrong-password');
    await sendTest(p, bad);
    await expect(p.locator('#t-res')).toHaveText(T('config.testFail', { r: T('config.reason.auth_failed', { c: 535 }) }));
    await expect(p.locator('#t-res')).not.toContainText('wrong-password');
    await expect(p.locator('#cs-last')).toContainText(T('config.lastTestFail'));
    expect(mailsTo(bad)).toHaveLength(0);
    // SSL 连 STARTTLS 端口 → 加密连接失败
    await p.fill('#s-pw', SMTP.pw);
    await p.selectOption('#s-sec', 'ssl');
    await sendTest(p, bad);
    await expect(p.locator('#t-res')).toHaveText(T('config.testFail', { r: T('config.reason.tls_failed') }));
    // 收件人被拒
    await p.selectOption('#s-sec', 'starttls');
    await sendTest(p, 'reject@example.com');
    await expect(p.locator('#t-res')).toHaveText(T('config.testFail', { r: T('config.reason.recipient_refused', { c: 550 }) }));
    await p.screenshot({ path: path.join(EVIDENCE, '02-test-fail.png'), fullPage: true });
    // 不发信时
    await p.click('[data-mode="off"]');
    await sendTest(p, bad);
    await expect(p.locator('#t-res')).toHaveText(T('config.testFail', { r: T('config.statusOff') }));
    expect(mailsTo(bad)).toHaveLength(0);
    expect(Number(sql("select count(*) from admin_audit_log where action = 'config_test'"))).toBe(4);
    expect(Number(sql("select count(*) from admin_audit_log where action = 'config_test' and result = 'failed'"))).toBe(3);
    expect(errs).toEqual([]);
    await p.context().close();
  });

  test('A9 测试没通过也能保存（提示）；保存后立即生效：状态、掩码、注册通知信按新设置发', async ({ browser }) => {
    const { p, errs } = await adminPage(browser);
    await expect(p.locator('#cs-last')).toContainText(T('config.lastTestFail')); // 上一项最后一次测试未通过
    await fillSmtp(p);
    await p.click('#s-save');
    await expect(p.locator('#toast')).toHaveText(T('config.saveWarn'));
    await expect(p.locator('#cs-status')).toHaveText(T('config.statusOk', { s: T('config.srcAdmin') }));
    await expect(p.locator('#s-pw')).toHaveValue('');
    await expect(p.locator('#s-pw-hint')).toHaveText(T('config.pwMask', { m: '••••' })); // 11 位以下只显示 ••••（Q7）
    await expect(p.locator('#cs-reset')).toBeVisible();
    expect(sql('select configured, mode, host, port, security, username, password_ct is not null from mail_settings')).toBe(`t|smtp|localhost|${SMTP.starttls}|starttls|vco-test|t`);
    expect(sql(`select count(*) from admin_audit_log where coalesce(target_label, '') like '%${SMTP.pw}%'`)).toBe('0');
    // 不重启：用户网站注册，通知信发到假 SMTP（不再写本机收件箱）
    const email = `reg-${RUN}@example.com`;
    await ensureAccount(email);
    await expect.poll(() => mailsTo(email).length).toBe(1);
    expect(mailsTo(email)[0].subject).toBe('欢迎注册 VCO');
    expect(sql(`select count(*) from dev_outbox where to_email = '${email}'`)).toBe('0');
    // 操作记录页：按界面语言写“改了密码”
    await p.goto(`${ADMIN}/audit`);
    await expect(p.locator('tbody')).toContainText(T('config.audit.smtp_pw', { l: `localhost:${SMTP.starttls}` }));
    expect(errs).toEqual([]);
    await p.context().close();
  });

  test('Q2 只改发件人不用填密码；改了服务器 / 端口 / 账号要重新填密码', async ({ browser }) => {
    const { p, errs } = await adminPage(browser);
    await expect(p.locator('#s-host')).toHaveValue(SMTP.host);
    const ct = sql("select encode(password_ct, 'hex') from mail_settings");
    await p.fill('#s-from', 'Other <other@example.com>');
    await p.click('#s-save');
    await expect(p.locator('#toast')).toHaveText(T('config.saveWarn'));
    expect(sql("select encode(password_ct, 'hex') from mail_settings")).toBe(ct);
    for (const [sel, v] of [['#s-host', '127.0.0.1'], ['#s-port', SMTP.plain], ['#s-user', 'someone-else']] as const) {
      await p.fill(sel, v);
      await p.click('#s-save');
      await expect(p.locator('#s-pw-err')).toHaveText(T('config.pwRequired'));
      await expect(p.locator('#s-pw')).toBeFocused();
      await sendTest(p, `t-q2-${RUN}@example.com`);
      await expect(p.locator('#s-pw-err')).toHaveText(T('config.pwRequired'));
      await p.goto(`${ADMIN}/config`);
    }
    expect(mailsTo(`t-q2-${RUN}@example.com`)).toHaveLength(0);
    // 同一服务器、没填密码：测试信沿用已保存的密码
    const to = `t-saved-${RUN}@example.com`;
    await sendTest(p, to);
    await expect(p.locator('#t-res')).toHaveText(T('config.testOk', { e: to }));
    expect(mailsTo(to)[0].header_from).toBe('Other <other@example.com>');
    expect(errs).toEqual([]);
    await p.context().close();
  });

  test('保存“不发信”后用户网站找回密码马上显示“当前还不支持找回密码”；改回用服务器配置文件（Q3）后恢复', async ({ browser }) => {
    const { p, errs } = await adminPage(browser);
    await p.click('[data-mode="off"]');
    await p.click('#s-save');
    await expect(p.locator('#cs-status')).toHaveText(T('config.statusOff'));
    const web = await (await browser.newContext({ locale: 'zh-CN' })).newPage();
    await web.goto(`${BASE}/forgot-password`);
    await expect(web.locator('.notice')).toHaveText('当前还不支持找回密码。');
    await expect(web.locator('#email')).toHaveCount(0);
    // 改回
    await p.click('#cs-reset');
    await expect(p.locator('#dlg')).toContainText(T('config.resetBody'));
    await p.click('#dlg-ok');
    await expect(p.locator('#toast')).toHaveText(T('config.resetDone'));
    await expect(p.locator('#cs-status')).toHaveText(T('config.statusDevOutbox'));
    await expect(p.locator('#cs-reset')).toHaveCount(0);
    expect(sql('select configured, password_ct is null from mail_settings')).toBe('f|t');
    await web.goto(`${BASE}/forgot-password`);
    await expect(web.locator('#forgot-form #email')).toBeVisible();
    expect(Number(sql("select count(*) from admin_audit_log where action = 'config_reset'"))).toBe(1);
    await web.context().close();
    expect(errs).toEqual([]);
    await p.context().close();
  });

  test('两人同时改：后保存的提示已被别人修改；断网时已填内容保留（密码除外不受影响）', async ({ browser }) => {
    const a = await adminPage(browser);
    const b = await adminPage(browser);
    await fillSmtp(a.p);
    await a.p.click('#s-save');
    await expect(a.p.locator('#cs-status')).toHaveText(T('config.statusOk', { s: T('config.srcAdmin') }));
    await fillSmtp(b.p, { from: 'B <b@example.com>' });
    await b.p.click('#s-save');
    await expect(b.p.locator('#cfg-err')).toHaveText(T('common.conflict'));
    await expect(b.p.locator('#s-from')).toHaveValue('B <b@example.com>');
    expect(sql('select from_addr from mail_settings')).toBe(FROM);
    // 断网
    await a.p.fill('#s-from', 'Net <net@example.com>');
    await a.p.route('**/api/v1/admin/config/**', (r) => r.abort());
    await a.p.click('#s-save');
    await expect(a.p.locator('#cfg-err')).toHaveText(T('common.network'));
    await expect(a.p.locator('#s-from')).toHaveValue('Net <net@example.com>');
    await a.p.unroute('**/api/v1/admin/config/**');
    expect(a.errs.concat(b.errs)).toEqual([]);
    await a.p.context().close();
    await b.p.context().close();
    sql(UNSET);
  });

  test('审查后补充：没选发信方式就发送、账号密码只能英文字符、测试信次数到上限、已保存的密码读不出、英文失败原因', async ({ browser }) => {
    const { p, errs } = await adminPage(browser);
    await expect(p.locator('#cs-status')).toHaveText(T('config.statusDevOutbox'));
    await sendTest(p, `t-none-${RUN}@example.com`);
    await expect(p.locator('#t-res')).toHaveText(T('config.modeRequired'));
    await fillSmtp(p, { user: '用户', pw: '密码' });
    await p.click('#s-save');
    await expect(p.locator('#s-user-err')).toHaveText(T('config.errUser'));
    await expect(p.locator('#s-pw-err')).toHaveText(T('config.errPw'));
    // 次数到上限（每人每小时 20 封，Q5）：这一小时的计数先记成 20
    const admin = sql("select id from admin_users where account = 'admin'");
    sql(`insert into rate_limits(key, window_start, count) values ('mail_test:${admin}', to_timestamp(floor(extract(epoch from now()) / 3600) * 3600), 20) on conflict (key, window_start) do update set count = 20`);
    await fillSmtp(p);
    await sendTest(p, `t-limit-${RUN}@example.com`);
    await expect(p.locator('#t-res')).toHaveText(T('error.admin.mail_test_limited'));
    expect(mailsTo(`t-limit-${RUN}@example.com`)).toHaveLength(0);
    sql(`delete from rate_limits where key = 'mail_test:${admin}'`);
    // 已保存的密码读不出（主密钥被换掉）
    await p.click('#s-save');
    await expect(p.locator('#cs-status')).toHaveText(T('config.statusOk', { s: T('config.srcAdmin') }));
    sql("update mail_settings set password_ct = 'broken'::bytea");
    await p.reload();
    await expect(p.locator('#cs-status')).toHaveText(T('config.statusPwUnreadable'));
    await p.context().close();
    // 英文界面的失败原因
    const en = await adminPage(browser, { lang: 'en' });
    await fillSmtp(en.p, { pw: 'wrong-password' });
    await en.p.fill('#t-to', `t-en-${RUN}@example.com`);
    await en.p.click('#t-send');
    await expect(en.p.locator('#t-res')).toHaveText(fill(A.en['config.testFail'], { r: fill(A.en['config.reason.auth_failed'], { c: 535 }) }));
    expect(errs.concat(en.errs)).toEqual([]);
    await en.p.context().close();
    sql(UNSET);
  });

  for (const lang of ['zh', 'en'] as const)
    for (const width of [1024, 1280, 1440])
      test(`布局：${lang} ${width} 宽不横向滚动、没有漏出的文字键`, async ({ browser }) => {
        const { p, errs } = await adminPage(browser, { width, lang });
        await p.click('[data-mode="smtp"]');
        await expect(p.locator('#s-host')).toBeVisible();
        const l = await layout(p);
        expect(l.raw).toEqual([]);
        expect(l.sw).toBeLessThanOrEqual(l.cw);
        if (width === 1280) await p.screenshot({ path: path.join(EVIDENCE, `05-${lang}-1280.png`), fullPage: true });
        expect(errs).toEqual([]);
        await p.context().close();
      });
});
