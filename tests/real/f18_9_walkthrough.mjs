// F18.9 交付前真实检查（PLAN-010-v1-F18.9 F18.9-7、Q3）：本机开发服务（API 8700、后台网站 8720，开发库 vco）。
// 不打开 YouTube / X、不调用模型、不用插件，费用 0。开发库里的 admin、你的账户和字幕都不动；不打开任何人的字幕内容（不留“查看字幕”记录）。
// 用后端代码临时建测试超级管理员 rc-sup 和“运营”管理员 rc-ops（角色“真实检查-运营”：数据看板、用户管理、内容管理；初始密码只在本次运行内存里），然后：
//   ① rc-ops 登录、改密码：左侧菜单正好是这 3 个、按固定顺序；9 个菜单的地址与下一层地址直接输入：
//      自己的菜单不显示“没有权限”（看板下一层用 /dashboard/M3，只读；内容管理下一层用不存在的编号，页面会回到列表——只核对权限，不打开任何字幕），别的显示“没有权限”、回去按钮指向数据看板；/ 与乱写的地址转到数据看板；用户详情有“查看他的字幕”；切到英文菜单与标题跟着变；退出；
//   ② rc-sup 登录、改密码：经左侧菜单依次进 9 个菜单，中英各看一遍标题、浏览器标签标题、没有露出语言键名、不横向滚动；截图；退出。
// 预期值按实际代码：菜单顺序 vco/domain/admin.py MENUS，地址判断 apps/admin/src/rules.ts resolveMenu，各页 <h1>，跨菜单入口 Users.tsx。
// 结束时（含出错）删除 rc-sup、rc-ops、临时角色及其登录 / 锁定记录；后台操作记录只追加，保留（含打开没有权限页面的记录）。
// 注意：截图（用户管理、内容管理、操作记录等页）里有开发库的真实邮箱和视频标题；证据目录 docs/m7 不进 Git，只留本机。
//   node tests/real/f18_9_walkthrough.mjs <结果文件.json>
import { chromium } from '@playwright/test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { STATUS } from './guard.mjs';
import * as H from './helpers.mjs';

const [OUT] = process.argv.slice(2);
if (!OUT) {
  console.error('用法：node tests/real/f18_9_walkthrough.mjs <结果文件.json>');
  process.exit(2);
}
const ADMIN = process.env.VCO_ADMIN_SITE ?? 'http://127.0.0.1:8720';
const pack = (l) => JSON.parse(fs.readFileSync(new URL(`../../apps/admin/src/i18n/${l}.json`, import.meta.url), 'utf8'));
const A = { zh: pack('zh'), en: pack('en') };
const T = (k, v = {}, l = 'zh') => Object.entries(v).reduce((s, [n, x]) => s.split(`{${n}}`).join(String(x)), A[l][k]);
const MENUS = ['dashboard', 'users', 'content', 'models', 'usage', 'config', 'release', 'perm', 'audit'];
const TITLE = { dashboard: 'd.title', users: 'users.title', content: 'nav.content', models: 'models.title', usage: 'usage.title', config: 'config.title', release: 'release.title', perm: 'perm.title', audit: 'audit.title' };
const OPS = ['dashboard', 'users', 'content'];
const RAW_KEY = new RegExp(`\\b(${[...new Set(Object.keys(A.zh).map((k) => k.split('.')[0]))].join('|')})\\.[a-zA-Z][\\w.]*`, 'g');
const SUP = 'rc-sup';
const OPSA = 'rc-ops';
const ROLE = '真实检查-运营';
const out = { at: new Date().toISOString(), env: H.ENV.name, results: [] };
const rec = { name: '后台整体走查：“运营”管理员权限（菜单、直接输地址、没有权限页、跨菜单入口）+ 超级管理员经菜单走 9 页中英（开发服务，费用 0）', steps: [] };
out.results.push(rec);
const save = () => fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
const shot = (p, name) => p.screenshot({ path: OUT.replace(/\.json$/, `-${name}.png`), fullPage: true }).catch(() => undefined);
const step = (s) => {
  rec.steps.push(s);
  console.log(`· ${s}`);
};
const pw = () => `Rc${crypto.randomBytes(6).toString('hex')}9`;
const fail = (m) => {
  throw new Error(m);
};

function cleanup() {
  H.sql(`delete from admin_users where account in ('${SUP}','${OPSA}')`); // 会话、角色分配随之删除（外键 cascade）
  H.sql(`delete from admin_roles where name='${ROLE}'`);
  H.sql(`delete from admin_login_failures where account in ('${SUP}','${OPSA}')`);
}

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
    if (!ok) fail('10 秒内没拿到校验码编号');
    return (await (await fetch(`${H.ENV.api}/dev/captcha-answer?captcha_id=${encodeURIComponent(id)}`)).json()).answer;
  };
}

async function loginAndChange(p, cap, account, oldPw) {
  await p.goto(`${ADMIN}/login`);
  await p.fill('#l-acc', account);
  await p.fill('#l-pw', oldPw);
  await p.fill('#cap', await cap());
  await p.click('#submit');
  await p.waitForURL(`${ADMIN}/password`);
  const next = pw();
  await p.fill('#p-old', oldPw);
  await p.fill('#p-new', next);
  await p.fill('#p-new2', next);
  await p.click('#submit');
}

const navHrefs = (p) => p.$$eval('.nav a', (a) => a.map((x) => x.getAttribute('href')));
const h1 = async (p) => (await p.locator('#main h1').first().textContent({ timeout: 15000 }))?.trim();
const layout = (p) => p.evaluate((re) => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, raw: document.body.innerText.match(new RegExp(re, 'g')) ?? [] }), RAW_KEY.source);
async function setLang(p, l) {
  await p.selectOption('#a-lang', l);
  await p.waitForFunction((x) => document.documentElement.lang === x, l === 'zh' ? 'zh-Hans' : 'en');
}

function makeAdmin(account, roleExpr) {
  const password = pw();
  H.pyRun([
    '-c',
    `import sys\nfrom sqlalchemy import select\nfrom vco import security\nfrom vco.db import session_scope\nfrom vco.ids import new_id\nfrom vco.models import AdminRole, AdminUser, AdminUserRole\nwith session_scope() as db:\n    role = ${roleExpr}\n    a = AdminUser(id=new_id("adm"), account="${account}", display_name="真实检查", password_hash=security.hash_password(sys.argv[1]), must_change_password=True)\n    db.add(a)\n    db.flush()\n    db.add(AdminUserRole(admin_id=a.id, role_id=role.id))`,
    password,
  ]);
  return password;
}

const problem = H.envProblem();
const health = H.health();
rec.health = health;
let browser;
try {
  if (problem) fail(`开发服务不可用：${problem}`);
  if (health.simulated !== false) fail(`开发服务不是真实模式：simulated=${health.simulated}`);
  cleanup(); // 上次中断留下的
  const supPw = makeAdmin(SUP, 'db.scalars(select(AdminRole).where(AdminRole.is_super)).one()');
  const opsPw = makeAdmin(OPSA, `AdminRole(id=new_id("rol"), name="${ROLE}", menus=${JSON.stringify(OPS)}, is_super=False)\n    db.add(role)\n    db.flush()`);
  step(`临时建测试超级管理员 ${SUP} 与“运营”管理员 ${OPSA}（角色“${ROLE}”：${OPS.join('、')}；首次登录须改密码）`);

  browser = await chromium.launch();
  const errs = [];
  const newPage = async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'zh-CN' });
    const p = await ctx.newPage();
    p.on('pageerror', (e) => errs.push(e.message));
    return { p, cap: trackCaptcha(p) };
  };

  // ① 运营管理员
  {
    const { p, cap } = await newPage();
    await loginAndChange(p, cap, OPSA, opsPw);
    await p.waitForURL(`${ADMIN}/dashboard`);
    const nav = await navHrefs(p);
    rec.navOfOps = nav;
    if (JSON.stringify(nav) !== JSON.stringify(OPS.map((m) => `/${m}`))) fail(`${OPSA} 的菜单应为 ${OPS.join(',')}，实际 ${JSON.stringify(nav)}`);
    step(`${OPSA} 登录、改密码后进数据看板；左侧菜单 ${nav.join(' ')}`);
    const addrs = [...MENUS.map((m) => [m, `/${m}`]), ['dashboard', '/dashboard/M3'], ['content', '/content/video/vid_zz-none'], ['content', '/content/sub_zz-none']];
    const seen = [];
    for (const [m, url] of addrs) {
      await p.goto(`${ADMIN}${url}`);
      if (OPS.includes(m)) {
        await p.locator('#main h1').first().waitFor({ timeout: 15000 });
        if (await p.locator('.denied').count()) fail(`${OPSA} 打开 ${url} 不应显示“没有权限”`);
        seen.push(`${url} 没有拦（${new URL(p.url()).pathname}）`);
      } else {
        const t = (await p.locator('.denied h1').textContent({ timeout: 10000 }))?.trim();
        const back = await p.getAttribute('.denied a', 'href');
        if (t !== T('denied.title') || back !== '/dashboard') fail(`${OPSA} 打开 ${url} 应显示“没有权限”、回到数据看板，实际“${t}” / ${back}`);
        seen.push(`${url} 没有权限`);
      }
    }
    for (const u of ['/', '/zz-nowhere']) {
      await p.goto(`${ADMIN}${u}`);
      await p.waitForURL(`${ADMIN}/dashboard`, { timeout: 10000 });
    }
    rec.opsAddresses = seen;
    step(`${OPSA} 直接输入 ${addrs.length} 个地址：自己的 3 个菜单（含下一层地址）都没有被拦，其余 6 个显示“没有权限”、回去按钮指向数据看板；/ 与乱写的地址转到数据看板`);
    await p.goto(`${ADMIN}/users`);
    await p.locator('[data-u]').first().click({ timeout: 15000 });
    await p.locator('#drawer [data-ua="reset"]').waitFor({ timeout: 10000 });
    if (!(await p.locator('#drawer [data-ua="subs"]').count())) fail(`${OPSA} 有内容管理，用户详情应有“查看他的字幕”`);
    step(`${OPSA} 用户详情里有“查看他的字幕”（也有内容管理）`);
    await p.keyboard.press('Escape');
    await setLang(p, 'en');
    const navEn = (await p.locator('.nav a').allInnerTexts()).map((x) => x.trim());
    if (JSON.stringify(navEn) !== JSON.stringify(OPS.map((m) => A.en[`nav.${m}`]))) fail(`英文菜单不对：${navEn.join(' | ')}`);
    if ((await h1(p)) !== A.en['users.title']) fail(`英文标题不对：${await h1(p)}`);
    step(`切到英文：菜单 ${navEn.join(' / ')}，标题 ${A.en['users.title']}`);
    await setLang(p, 'zh');
    await shot(p, 'ops');
    await p.click('#logout');
    await p.waitForURL(`${ADMIN}/login`);
    rec.opsDenied = H.sql(`select string_agg(distinct l.target_id, ',' order by l.target_id) from admin_audit_log l join admin_users u on u.id = l.admin_id where u.account = '${OPSA}' and l.action = 'access_denied'`);
    const wantDenied = MENUS.filter((m) => !OPS.includes(m)).sort().join(',');
    if (rec.opsDenied !== wantDenied) fail(`打开没有权限的页面应各留记录（${wantDenied}），实际 ${rec.opsDenied}`);
    step(`${OPSA} 退出；6 个没有权限的菜单各留了“被拒绝”记录`);
    await p.context().close();
  }

  // ② 超级管理员经菜单走一遍
  {
    const { p, cap } = await newPage();
    await loginAndChange(p, cap, SUP, supPw);
    await p.waitForURL(`${ADMIN}/dashboard`);
    const nav = await navHrefs(p);
    if (JSON.stringify(nav) !== JSON.stringify(MENUS.map((m) => `/${m}`))) fail(`超级管理员菜单不对：${JSON.stringify(nav)}`);
    const pages = [];
    for (const m of MENUS) {
      await p.click(`.nav a[href="/${m}"]`);
      await p.waitForURL(new RegExp(`/${m}$`));
      for (const l of ['zh', 'en']) {
        await setLang(p, l);
        // 点菜单后新页面要一会儿才换上：最多等 10 秒标题变成这一页的
        const { ok: titled, value: t } = await H.waitFor(() => h1(p).catch(() => ''), (x) => x === A[l][TITLE[m]], 10000);
        if (!titled) fail(`${m} ${l} 标题应为“${A[l][TITLE[m]]}”，实际“${t}”`);
        const want = `${A[l][`nav.${m}`]} · ${A[l]['app.name']}`;
        const { ok } = await H.waitFor(() => p.title(), (x) => x === want, 5000);
        if (!ok) fail(`${m} ${l} 浏览器标签标题应为“${want}”，实际“${await p.title()}”`);
        if ((await p.getAttribute('.nav a.active', 'href')) !== `/${m}`) fail(`${m} 菜单没有高亮`);
        await p.waitForLoadState('networkidle').catch(() => undefined);
        const r = await layout(p);
        if (r.raw.length) fail(`${m} ${l} 露出语言键名：${r.raw.slice(0, 5).join(', ')}`);
        if (r.sw > r.cw) fail(`${m} ${l} 横向滚动：${r.sw} > ${r.cw}`);
        await shot(p, `${m}-${l}`);
      }
      await setLang(p, 'zh');
      pages.push(m);
    }
    rec.pages = pages;
    step(`${SUP} 经左侧菜单依次进 ${pages.length} 个菜单：中英标题、浏览器标签标题、菜单高亮正确，没有露出语言键名、不横向滚动（1280 宽）`);
    await p.click('#logout');
    await p.waitForURL(`${ADMIN}/login`);
    step(`${SUP} 退出，回到登录页`);
    await p.context().close();
  }
  rec.pageErrors = errs;
  if (errs.length) fail(`页面脚本出错：${errs.join(' | ')}`);
  rec.result = STATUS.PASS;
} catch (e) {
  rec.result = STATUS.FAIL;
  rec.error = String(e?.message ?? e).slice(0, 500);
  console.error(rec.error);
} finally {
  await browser?.close().catch(() => undefined);
  try {
    cleanup();
    rec.cleanup = `已删除 ${SUP}、${OPSA}、角色“${ROLE}”及其登录 / 锁定记录；操作记录按只追加保留`;
  } catch (e) {
    rec.cleanup = `清理失败：${String(e?.message ?? e).slice(0, 200)}`;
    rec.result = STATUS.FAIL;
  }
  save();
  console.log(`${rec.result}，结果已写入 ${OUT}`);
}
