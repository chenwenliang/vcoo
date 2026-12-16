// F18.4 交付前真实检查（PLAN-010-v1-F18.4 第五节“真实检查”）：本机开发服务（API 8700、网站 8710、后台网站 8720，开发库 vco）。
// 不打开 YouTube / X、不调用模型、不用插件，费用 0。开发库里的 admin、你的账户和模型配置都不动。
// 用后端代码临时建测试超级管理员 rc-sup（初始密码只在本次运行内存里），注册临时用户 rc-f184@example.com，然后：
//   用户设置页记下下拉内容 → 后台模型管理新增一个临时模型（OpenAI 兼容 · 翻译）→ 用户设置页刷新看到它（自动填地址、提示）
//   → 后台停用 → 用户设置页刷新看不到 → 用户下拉与开始时完全相同；操作记录有“保存模型”“停用模型”各一条。
// 临时模型按 Plan Q8 停用后保留（后台没有删除功能）。结束时（含出错）删除临时用户（按删除账户的做法）、rc-sup 及其登录记录；后台操作记录只追加，保留。
//   node tests/real/f18_4_models.mjs <结果文件.json>
import { chromium } from '@playwright/test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { STATUS } from './guard.mjs';
import * as H from './helpers.mjs';

const [OUT] = process.argv.slice(2);
if (!OUT) {
  console.error('用法：node tests/real/f18_4_models.mjs <结果文件.json>');
  process.exit(2);
}
const ADMIN = process.env.VCO_ADMIN_SITE ?? 'http://127.0.0.1:8720';
const AZH = JSON.parse(fs.readFileSync(new URL('../../apps/admin/src/i18n/zh.json', import.meta.url), 'utf8'));
const SUP = 'rc-sup';
const EMAIL = 'rc-f184@example.com';
const MODEL = `rc-f184-${Date.now().toString(36)}`;
const EP = 'https://api.rc-f184-check.example.com/v1';
const HINT = '真实检查用的临时模型（检查结束后停用）';
const out = { at: new Date().toISOString(), env: H.ENV.name, results: [] };
const rec = { name: '模型管理：新增后用户设置页刷新可选、停用后看不到、用户下拉恢复原样（开发服务，临时模型停用保留，费用 0）', steps: [] };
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
  // 中途出错时临时模型可能还显示着：停用（照 Q8 保留这一行；不经后台接口，所以没有操作记录）
  H.sql(`update model_options set enabled = false, version = version + 1, updated_at = now() where model like 'rc-f184-%' and enabled`);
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

/** 用户设置页（翻译）下拉的全部选项。 */
async function userOptions(site) {
  await site.goto(`${H.ENV.site}/settings/translation`);
  await site.locator('#model-choice').waitFor({ timeout: 15000 });
  return site.locator('#model-choice option').allTextContents();
}

const problem = H.envProblem();
const health = H.health();
rec.health = health;
let browser;
try {
  if (problem) throw new Error(`开发服务不可用：${problem}`);
  if (health.simulated !== false) throw new Error(`开发服务不是真实模式：simulated=${health.simulated}`);
  cleanup(); // 上次中断留下的
  rec.optionsInDb = H.sql('select count(*) from model_options where enabled');
  const supPw = pw();
  H.pyRun([
    '-c',
    `import sys\nfrom sqlalchemy import select\nfrom vco import security\nfrom vco.db import session_scope\nfrom vco.ids import new_id\nfrom vco.models import AdminRole, AdminUser, AdminUserRole\nwith session_scope() as db:\n    role = db.scalars(select(AdminRole).where(AdminRole.is_super)).one()\n    a = AdminUser(id=new_id("adm"), account="${SUP}", display_name="真实检查", password_hash=security.hash_password(sys.argv[1]), must_change_password=True)\n    db.add(a)\n    db.flush()\n    db.add(AdminUserRole(admin_id=a.id, role_id=role.id))`,
    supPw,
  ]);
  const userPw = pw();
  await register(userPw);
  step(`临时建测试超级管理员 ${SUP}、注册临时用户 ${EMAIL}（没有模型配置）`);

  browser = await chromium.launch();
  const uctx = await browser.newContext({ locale: 'zh-CN' });
  const site = await uctx.newPage();
  await site.goto(`${H.ENV.site}/login?next=/settings/translation`);
  await site.fill('#email', EMAIL);
  await site.fill('#password', userPw);
  const img = site.locator('img[data-captcha-id]');
  for (let i = 0; i < 5; i++) {
    // 页面刚打开时校验码可能再取一次（换图并清空输入，ISS-119）：填完稍等，核对图还是那张、答案还在
    await img.waitFor();
    const id = await img.getAttribute('data-captcha-id');
    const ans = await answer(id);
    await site.fill('#captcha', ans);
    await H.sleep(800);
    if ((await img.getAttribute('data-captcha-id')) === id && (await site.inputValue('#captcha')) === ans) break;
  }
  await site.click('#login-form button[type=submit]');
  await site.waitForURL((u) => new URL(u).pathname === '/settings/translation', { timeout: 15000 });
  const before = await userOptions(site);
  rec.userOptionsBefore = before.length;
  step(`用户设置页（翻译 · OpenAI 兼容）下拉共 ${before.length} 项（含“其他模型…”）`);

  // 后台：rc-sup 登录、改密码，进模型管理
  const actx = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'zh-CN' });
  const a = await actx.newPage();
  const errs = [];
  a.on('pageerror', (e) => errs.push(e.message));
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
  await a.goto(`${ADMIN}/models`);
  await a.locator('section[data-group="openai_compatible"] tbody tr').first().waitFor({ timeout: 15000 });
  rec.adminRows = { openai: await a.locator('section[data-group="openai_compatible"] tbody tr').count(), gemini: await a.locator('section[data-group="gemini"] tbody tr').count(), anthropic: await a.locator('section[data-group="anthropic"] tbody tr').count() };
  await shot(a, 'list');
  step(`后台模型管理（翻译）：OpenAI 兼容 ${rec.adminRows.openai} 行、Gemini 原生 ${rec.adminRows.gemini} 行、Anthropic 原生 ${rec.adminRows.anthropic} 行`);

  // 新增
  await a.click('#m-add');
  await a.fill('#m-model', MODEL);
  await a.fill('#m-ep', EP);
  await a.fill('#m-hz', HINT);
  await a.click('#dlg-ok');
  await a.locator('#toast').filter({ hasText: AZH['models.saved'] }).waitFor({ timeout: 10000 });
  await a.locator(`tr[data-model="${MODEL}"]`).waitFor({ timeout: 10000 });
  step(`后台新增临时模型 ${MODEL}（OpenAI 兼容 · 翻译，地址 ${EP}）：提示“${AZH['models.saved']}”`);

  const added = await userOptions(site);
  if (added.length !== before.length + 1 || added[added.length - 2] !== MODEL) throw new Error(`用户刷新后应在“其他模型…”前看到新模型：${added.slice(-3).join(' | ')}`);
  await site.selectOption('#model-choice', MODEL);
  const ep = await site.inputValue('#endpoint');
  const hint = (await site.locator('#model-choice + small').innerText()).trim();
  if (ep !== EP || hint !== HINT) throw new Error(`选中后地址 / 提示不对：${ep} / ${hint}`);
  await shot(site, 'user-added');
  step('用户设置页刷新后，下拉在“其他模型…”前多了这个模型；选中后自动填入它的地址并显示中文提示（没有保存配置）');

  // 停用
  await a.locator(`tr[data-model="${MODEL}"] [data-mtoggle]`).click();
  await a.click('#dlg-ok');
  await a.locator('#toast').filter({ hasText: AZH['models.saved'] }).waitFor({ timeout: 10000 });
  const after = await userOptions(site);
  rec.userOptionsAfter = after.length;
  if (JSON.stringify(after) !== JSON.stringify(before)) throw new Error('停用后用户下拉应与开始时完全相同');
  step('后台停用（先确认）后，用户设置页刷新看不到这个模型，下拉与开始时完全相同');

  rec.audit = H.sql(`select string_agg(action, ',' order by id) from admin_audit_log where account = '${SUP}' and target_label = 'openai_compatible / ${MODEL}'`);
  if (rec.audit !== 'model_save,model_disable') throw new Error(`操作记录不对：${rec.audit}`);
  rec.kept = H.sql(`select enabled from model_options where model = '${MODEL}'`);
  if (rec.kept !== 'f') throw new Error(`临时模型应停用保留，实际 ${rec.kept}`);
  step(`操作记录依次是“保存模型”“停用模型”；临时模型停用后保留（Plan Q8）`);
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
    rec.cleanup = `已按删除账户的做法删除 ${EMAIL}；已删除 ${SUP} 及其登录 / 锁定记录；临时模型 ${MODEL} 停用保留；后台操作记录按只追加保留`;
  } catch (e) {
    rec.cleanup = `清理失败：${String(e?.message ?? e).slice(0, 200)}`;
    rec.result = STATUS.FAIL;
  }
  save();
  console.log(`${rec.result}，结果已写入 ${OUT}`);
}
