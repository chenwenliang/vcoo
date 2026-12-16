// F18.2 交付前真实检查（PLAN-010-v1-F18.2 第五节“真实检查”）：本机开发服务（API 8700、网站 8710、后台网站 8720，开发库 vco）+ apps/extension/dist。
// 不打开 YouTube / X、不调用模型，费用 0。开发库里的 admin 不碰：用后端代码临时建测试超级管理员 rc-sup（初始密码只在本次运行内存里），
// 再注册一个临时用户 rc-f182@example.com，走一遍：
//   网站登录、插件跟着登录 → 后台停用 → 网站下一次操作未登录、插件面板未登录 → 网站登录看到“这个账号已停用。” → 后台启用 → 原密码能登录
//   → 后台重置（显示一次新密码）→ 网站用新密码登录只显示“请先修改密码” → 改好后显示“密码已更新。”并进入资料库。
// 结束时（含出错）删除临时用户（按删除账户的做法）、rc-sup 及其登录记录；后台操作记录只追加，保留，报告里写明。
//   node tests/real/f18_2_users.mjs <结果文件.json>
import { chromium } from '@playwright/test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { STATUS, launchArgs } from './guard.mjs';
import * as H from './helpers.mjs';

const [OUT] = process.argv.slice(2);
if (!OUT) {
  console.error('用法：node tests/real/f18_2_users.mjs <结果文件.json>');
  process.exit(2);
}
const ADMIN = process.env.VCO_ADMIN_SITE ?? 'http://127.0.0.1:8720';
const AZH = JSON.parse(fs.readFileSync(new URL('../../apps/admin/src/i18n/zh.json', import.meta.url), 'utf8')); // 后台网站的语言包
const SUP = 'rc-sup';
const EMAIL = 'rc-f182@example.com';
const out = { at: new Date().toISOString(), env: H.ENV.name, results: [] };
const rec = { name: '用户管理：停用 → 网站和插件退出、登录提示已停用 → 启用 → 重置 → 请先修改密码 → 改好进入资料库（开发服务，费用 0）', steps: [] };
out.results.push(rec);
const save = () => fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
const shot = (p, name) => p.screenshot({ path: OUT.replace(/\.json$/, `-${name}.png`) }).catch(() => undefined);
const step = (s) => {
  rec.steps.push(s);
  console.log(`· ${s}`);
};
const pw = () => `Rc${crypto.randomBytes(6).toString('hex')}9`;
const answer = async (id) => (await (await fetch(`${H.ENV.api}/dev/captcha-answer?captcha_id=${encodeURIComponent(id)}`)).json()).answer;

function cleanup() {
  H.pyRun([
    '-c',
    `from sqlalchemy import func, select\nfrom vco.app import account\nfrom vco.db import session_scope\nfrom vco.models import User\nwith session_scope() as db:\n    for uid in db.scalars(select(User.id).where(func.lower(User.email) == "${EMAIL}")).all():\n        account.delete_account(db, uid)`,
  ]);
  H.sql(`delete from admin_users where account = '${SUP}'`);
  H.sql(`delete from admin_login_failures where account = '${SUP}'`);
  H.sql(`delete from login_failures where email = '${EMAIL}'`);
}

async function register(password) {
  const cap = await (await fetch(`${H.ENV.api}/auth/captcha`)).json();
  const version = (await (await fetch(`${H.ENV.api}/legal`)).json()).version;
  const r = await fetch(`${H.ENV.api}/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: H.ENV.site },
    body: JSON.stringify({ email: EMAIL, password, terms_version: version, captcha_id: cap.captcha_id, captcha_answer: await answer(cap.captcha_id), ui_language: 'zh' }),
  });
  if (!r.ok) throw new Error(`注册临时用户失败：${r.status} ${await r.text()}`);
}

/** 用户网站登录页：填邮箱、密码、校验码并提交。 */
async function siteLogin(p, password, next = '/library') {
  await p.goto(`${H.ENV.site}/login?next=${encodeURIComponent(next)}`);
  await p.fill('#email', EMAIL);
  await p.fill('#password', password);
  const img = p.locator('img[data-captcha-id]');
  await img.waitFor();
  await H.sleep(800); // 页面刚打开时校验码可能再取一次（ISS-119）
  await p.fill('#captcha', await answer(await img.getAttribute('data-captcha-id')));
  await p.click('#login-form button[type=submit]');
}

/** 后台：记下每张校验码图片对应的编号。 */
function trackCaptcha(p) {
  const ids = new Map();
  p.on('response', async (r) => {
    if (!r.url().endsWith('/api/v1/admin/captcha') || !r.ok()) return;
    const b = await r.json().catch(() => null);
    if (b) ids.set(b.image, b.captcha_id);
  });
  return async () => {
    await p.locator('#cap-img').waitFor();
    const src = await p.getAttribute('#cap-img', 'src');
    const { ok, value: id } = await H.waitFor(() => ids.get(src), Boolean, 10000);
    if (!ok) throw new Error('10 秒内没拿到校验码编号');
    return answer(id);
  };
}

async function findUser(p) {
  await p.goto(`${ADMIN}/users`);
  await p.fill('#u-q', EMAIL);
  const row = p.locator(`tr[data-user="${EMAIL}"]`);
  await row.waitFor({ timeout: 10000 });
  return row;
}

const problem = H.envProblem();
const health = H.health();
rec.health = health;
let browser;
let ctx;
let dir;
try {
  if (problem) throw new Error(`开发服务不可用：${problem}`);
  if (health.simulated !== false) throw new Error(`开发服务不是真实模式：simulated=${health.simulated}`);
  cleanup(); // 上次中断留下的
  // 操作记录只追加、不删除：以前各次运行（同一账号 rc-sup）留下的记录不算，只核对这次运行之后新增的（F18.9 重跑时发现）
  const auditStart = H.sql('select coalesce(max(id), 0) from admin_audit_log');
  const supPw = pw();
  H.pyRun([
    '-c',
    `import sys\nfrom sqlalchemy import select\nfrom vco import security\nfrom vco.db import session_scope\nfrom vco.ids import new_id\nfrom vco.models import AdminRole, AdminUser, AdminUserRole\nwith session_scope() as db:\n    role = db.scalars(select(AdminRole).where(AdminRole.is_super)).one()\n    a = AdminUser(id=new_id("adm"), account="${SUP}", display_name="真实检查", password_hash=security.hash_password(sys.argv[1]), must_change_password=True)\n    db.add(a)\n    db.flush()\n    db.add(AdminUserRole(admin_id=a.id, role_id=role.id))`,
    supPw,
  ]);
  const userPw = pw();
  await register(userPw);
  step(`临时建测试超级管理员 ${SUP}、注册临时用户 ${EMAIL}`);

  // 用户：网站登录，插件跟着登录（安装页）
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-f182-'));
  ctx = await chromium.launchPersistentContext(dir, { channel: 'chromium', headless: false, locale: 'zh-CN', viewport: { width: 1280, height: 860 }, args: launchArgs(H.ENV.ext) });
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  const POPUP = `chrome-extension://${new URL(sw.url()).host}/popup.html`;
  const site = await ctx.newPage();
  const siteErrs = [];
  site.on('pageerror', (e) => siteErrs.push(e.message));
  await siteLogin(site, userPw, '/install');
  await site.waitForURL(/\/install/, { timeout: 15000 });
  const popup = await ctx.newPage();
  const panelHas = async (text) => (await H.waitFor(async () => { await popup.goto(POPUP); await H.sleep(1500); return popup.locator('.ext-account').innerText().catch(() => ''); }, (v) => v.includes(text), 20000)).ok;
  if (!(await panelHas(EMAIL))) throw new Error('网站登录后插件面板没有显示已登录');
  step('网站登录，插件跟着登录（面板显示这个邮箱）');

  // 后台：rc-sup 登录、改密码，到用户管理停用
  browser = await chromium.launch();
  const actx = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'zh-CN' });
  const a = await actx.newPage();
  const adminErrs = [];
  a.on('pageerror', (e) => adminErrs.push(e.message));
  const cap = trackCaptcha(a);
  await a.goto(`${ADMIN}/login`);
  await a.fill('#l-acc', SUP);
  await a.fill('#l-pw', supPw);
  await a.fill('#cap', await cap());
  await a.click('#submit');
  await a.waitForURL(`${ADMIN}/password`);
  const supPw2 = pw();
  await a.fill('#p-old', supPw);
  await a.fill('#p-new', supPw2);
  await a.fill('#p-new2', supPw2);
  await a.click('#submit');
  await a.waitForURL(`${ADMIN}/dashboard`);
  let row = await findUser(a);
  await row.locator('[data-act="disable"]').click();
  await a.click('#dlg-ok');
  await a.locator('#toast').filter({ hasText: AZH['users.disabledToast'].replace('{e}', EMAIL) }).waitFor({ timeout: 10000 });
  await shot(a, 'disabled');
  step('后台停用这个用户（提示已停用、相关登录已全部退出）');

  const me = await site.request.get(`${H.ENV.api}/me`);
  if (me.status() !== 401) throw new Error(`停用后网站仍是登录状态：/me ${me.status()}`);
  if (!(await panelHas(H.T('popup.notLoggedIn')))) throw new Error('停用后插件面板没有变成未登录');
  step('网站下一次操作就是未登录；插件面板显示未登录');

  await siteLogin(site, userPw);
  const disabledText = H.T('error.auth.account_disabled');
  if (!(await site.locator('#login-form').filter({ hasText: disabledText }).waitFor({ timeout: 10000 }).then(() => true, () => false))) throw new Error('停用后用正确密码登录没有提示“这个账号已停用。”');
  await shot(site, 'login-disabled');
  step(`用正确密码登录提示“${disabledText}”`);

  row = await findUser(a);
  await row.locator('[data-act="enable"]').click();
  await a.click('#dlg-ok');
  await a.locator('#toast').filter({ hasText: AZH['users.enabledToast'].replace('{e}', EMAIL) }).waitFor({ timeout: 10000 });
  await siteLogin(site, userPw);
  await site.waitForURL(/\/library/, { timeout: 15000 });
  step('后台启用后，用原密码登录进入资料库');

  row = await findUser(a);
  await row.locator('[data-act="reset"]').click();
  await a.click('#dlg-ok');
  const temp = (await a.textContent('#new-pw', { timeout: 10000 }))?.trim();
  if (!temp) throw new Error('重置后没有显示新密码');
  await a.click('#dlg-ok');
  step('后台重置密码，新密码只显示一次（不写进记录）');

  const me2 = await site.request.get(`${H.ENV.api}/me`);
  if (me2.status() !== 401) throw new Error(`重置后网站仍是登录状态：/me ${me2.status()}`);
  await siteLogin(site, temp);
  const mc = site.locator('[data-must-change]');
  await mc.waitFor({ timeout: 15000 });
  if ((await mc.locator('h1').innerText()).trim() !== H.T('mc.title')) throw new Error('用新密码登录后没有显示“请先修改密码”');
  await shot(site, 'must-change');
  const mine = pw();
  await site.fill('#password', mine);
  await site.fill('#confirm', mine);
  await site.click('#mc-form button[type=submit]');
  await site.locator('[data-must-change-done]').filter({ hasText: H.T('mc.done') }).waitFor({ timeout: 10000 });
  await site.waitForURL(/\/library/, { timeout: 15000 });
  await site.locator('[data-must-change-done]').waitFor({ state: 'detached', timeout: 10000 });
  step('用新密码登录只显示“请先修改密码”；改好后显示“密码已更新。”，进入资料库');

  row = await findUser(a);
  rec.statusAfter = (await row.locator('td').nth(1).innerText()).trim();
  if (rec.statusAfter !== AZH['users.st.active']) throw new Error(`改好密码后后台状态应为“正常”，实际“${rec.statusAfter}”`);
  rec.audit = H.sql(`select string_agg(action, ',' order by id) from admin_audit_log where account = '${SUP}' and target_type = 'user' and id > ${auditStart}`);
  if (rec.audit !== 'user_disable,user_enable,user_reset_password') throw new Error(`操作记录不对：${rec.audit}`);
  if (H.sql(`select count(*) from admin_audit_log where coalesce(target_label,'') like '%${temp}%'`) !== '0') throw new Error('操作记录里出现了新密码');
  step('后台状态回到“正常”；操作记录依次是停用、启用、重置，不含密码');
  rec.pageErrors = [...siteErrs, ...adminErrs];
  if (rec.pageErrors.length) throw new Error(`页面脚本出错：${rec.pageErrors.join(' | ')}`);
  rec.result = STATUS.PASS;
} catch (e) {
  rec.result = STATUS.FAIL;
  rec.error = String(e?.message ?? e).slice(0, 500);
  console.error(rec.error);
} finally {
  await browser?.close().catch(() => undefined);
  await ctx?.close().catch(() => undefined);
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  try {
    cleanup();
    rec.cleanup = `已按删除账户的做法删除 ${EMAIL}；已删除 ${SUP} 及其登录 / 锁定记录；后台操作记录按只追加保留`;
  } catch (e) {
    rec.cleanup = `清理失败：${String(e?.message ?? e).slice(0, 200)}`;
    rec.result = STATUS.FAIL;
  }
  save();
  console.log(`${rec.result}，结果已写入 ${OUT}`);
}
