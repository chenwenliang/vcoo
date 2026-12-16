// F18.1 交付前真实检查（PLAN-010-v1-F18.1 第五节“真实检查”、Q3、Q5）：本机开发服务（API 8700 + 后台网站 8720，开发库 vco）。
// 不打开 YouTube / X、不调用模型，费用 0。开发库里的 admin 留给用户第一次登录（Q3），本脚本不碰它：
// 用后端代码临时建一个测试超级管理员 rc-sup（初始密码只在本次运行内存里），在浏览器里走
// “登录 → 首次改密码 → 新建角色（只有操作记录）和管理员 rc-aud → 退出 → rc-aud 登录、改密码 → 只看到操作记录菜单 → 退出”。
// 结束时（含出错）删除 rc-sup、rc-aud、临时角色及其登录 / 锁定记录；操作记录只追加（PLAN 第四节），保留，报告里写明。
//   node tests/real/f18_1_admin.mjs <结果文件.json>
import { chromium } from '@playwright/test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { STATUS } from './guard.mjs';
import * as H from './helpers.mjs';

const [OUT] = process.argv.slice(2);
if (!OUT) {
  console.error('用法：node tests/real/f18_1_admin.mjs <结果文件.json>');
  process.exit(2);
}
const ADMIN = process.env.VCO_ADMIN_SITE ?? 'http://127.0.0.1:8720';
const ZH = JSON.parse(fs.readFileSync(new URL('../../apps/admin/src/i18n/zh.json', import.meta.url), 'utf8')); // 后台网站的语言包
const SUP = 'rc-sup';
const AUD = 'rc-aud';
const ROLE = '真实检查-审计';
const out = { at: new Date().toISOString(), env: H.ENV.name, results: [] };
const rec = { name: '后台：测试管理员登录、改密码、建角色和管理员、换账号只看到对应菜单、退出（开发服务，费用 0）', steps: [] };
out.results.push(rec);
const save = () => fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
const shot = (p, name) => p.screenshot({ path: OUT.replace(/\.json$/, `-${name}.png`) }).catch(() => undefined);
const step = (s) => {
  rec.steps.push(s);
  console.log(`· ${s}`);
};
const pw = () => `Rc${crypto.randomBytes(6).toString('hex')}9`;

function cleanup() {
  H.sql(`delete from admin_users where account in ('${SUP}','${AUD}')`); // 会话、角色分配随之删除（外键 cascade）
  H.sql(`delete from admin_roles where name='${ROLE}'`);
  H.sql(`delete from admin_login_failures where account in ('${SUP}','${AUD}')`);
}

/** 记下每张校验码图片对应的编号，按页面上正在显示的那张读答案（开发服务的 /dev/captcha-answer） */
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
    return (await (await fetch(`${H.ENV.api}/dev/captcha-answer?captcha_id=${encodeURIComponent(id)}`)).json()).answer;
  };
}

async function login(p, cap, account, password) {
  await p.goto(`${ADMIN}/login`);
  await p.fill('#l-acc', account);
  await p.fill('#l-pw', password);
  await p.fill('#cap', await cap());
  await p.click('#submit');
}

async function changePassword(p, old, next) {
  await p.waitForURL(`${ADMIN}/password`);
  await p.fill('#p-old', old);
  await p.fill('#p-new', next);
  await p.fill('#p-new2', next);
  await p.click('#submit');
}

async function logout(p) {
  await p.click('#logout');
  await p.waitForURL(`${ADMIN}/login`);
}

const problem = H.envProblem();
const health = H.health();
rec.health = health;
let browser;
try {
  if (problem) throw new Error(`开发服务不可用：${problem}`);
  if (health.simulated !== false) throw new Error(`开发服务不是真实模式：simulated=${health.simulated}`);
  cleanup(); // 上次中断留下的
  const supPw = pw();
  H.pyRun([
    '-c',
    `import sys\nfrom sqlalchemy import select\nfrom vco import security\nfrom vco.db import session_scope\nfrom vco.ids import new_id\nfrom vco.models import AdminRole, AdminUser, AdminUserRole\nwith session_scope() as db:\n    role = db.scalars(select(AdminRole).where(AdminRole.is_super)).one()\n    a = AdminUser(id=new_id("adm"), account="${SUP}", display_name="真实检查", password_hash=security.hash_password(sys.argv[1]), must_change_password=True)\n    db.add(a)\n    db.flush()\n    db.add(AdminUserRole(admin_id=a.id, role_id=role.id))`,
    supPw,
  ]);
  step(`临时建测试超级管理员 ${SUP}（首次登录须改密码）`);

  browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'zh-CN' });
  const p = await ctx.newPage();
  const errs = [];
  p.on('pageerror', (e) => errs.push(e.message));
  const cap = trackCaptcha(p);

  await login(p, cap, SUP, supPw);
  const supPw2 = pw();
  await changePassword(p, supPw, supPw2);
  await p.waitForURL(`${ADMIN}/dashboard`);
  step('登录后先进修改密码页，改好后进数据看板');

  await p.goto(`${ADMIN}/perm`);
  await p.click('[data-ptab="roles"]');
  await p.click('#p-add');
  await p.fill('#rf-name', ROLE);
  await p.check('#rf-audit');
  await p.click('#dlg-ok');
  await p.locator(`tr[data-role="${ROLE}"]`).waitFor();
  step(`新建角色“${ROLE}”（只有操作记录菜单）`);

  await p.click('[data-ptab="admins"]');
  await p.click('#p-add');
  await p.fill('#na-acc', AUD);
  await p.locator('#ar label', { hasText: ROLE }).locator('input').check();
  await p.click('#dlg-ok');
  const audPw = (await p.textContent('#new-pw'))?.trim();
  if (!audPw) throw new Error('新建管理员后没有显示初始密码');
  await p.click('#dlg-ok');
  await p.locator(`tr[data-account="${AUD}"]`).waitFor();
  step(`新建管理员 ${AUD}，界面显示一次初始密码`);
  await shot(p, 'perm');

  await logout(p);
  step(`${SUP} 退出，回到登录页`);

  await login(p, cap, AUD, audPw);
  await changePassword(p, audPw, pw());
  await p.waitForURL(`${ADMIN}/audit`);
  const nav = await p.$$eval('.nav a', (a) => a.map((x) => x.getAttribute('href')));
  rec.navOfAud = nav;
  if (JSON.stringify(nav) !== JSON.stringify(['/audit'])) throw new Error(`${AUD} 的菜单应只有操作记录，实际 ${JSON.stringify(nav)}`);
  await p.goto(`${ADMIN}/perm`);
  const denied = (await p.locator('.denied h1').textContent({ timeout: 5000 }))?.trim();
  if (denied !== ZH['denied.title']) throw new Error(`${AUD} 打开权限页地址应显示“没有权限”，实际“${denied}”`);
  step(`${AUD} 登录、改密码后只看到操作记录菜单；直接打开权限页地址显示“${denied}”`);
  await shot(p, 'aud');

  await p.goto(`${ADMIN}/audit`);
  await logout(p);
  step(`${AUD} 退出，回到登录页`);
  rec.pageErrors = errs;
  if (errs.length) throw new Error(`页面脚本出错：${errs.join(' | ')}`);
  rec.result = STATUS.PASS;
} catch (e) {
  rec.result = STATUS.FAIL;
  rec.error = String(e?.message ?? e).slice(0, 500);
  console.error(rec.error);
} finally {
  await browser?.close().catch(() => undefined);
  try {
    cleanup();
    rec.cleanup = `已删除 ${SUP}、${AUD}、角色“${ROLE}”及其登录 / 锁定记录；操作记录按只追加保留`;
  } catch (e) {
    rec.cleanup = `清理失败：${String(e?.message ?? e).slice(0, 200)}`;
    rec.result = STATUS.FAIL;
  }
  save();
  console.log(`${rec.result}，结果已写入 ${OUT}`);
}
