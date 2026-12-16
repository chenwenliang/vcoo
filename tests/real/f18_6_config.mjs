// F18.6 交付前真实检查（PLAN-010-v1-F18.6 第五节“真实检查”）：本机开发服务（API 8700、后台网站 8720，开发库 vco）。
// 不打开 YouTube / X、不调用模型、不用插件，费用 0。开发库的发信设置不改（结束时把“上次测试”放回原样）；admin 不动。
// 发信服务器用本脚本临时启动的本机假 SMTP（services/backend/tests/smtp_stub.py，模拟）：8940 不加密、8941 STARTTLS、8942 SSL/TLS。
// 用后端代码临时建测试超级管理员 rc-sup（初始密码只在本次运行内存里），然后：
//   ① 打开配置管理：状态与来源和开发服务的服务器配置文件一致（开发库没在后台保存过时应是“本机测试收件箱”，Q4），页面与接口一致；
//   ② 测试信（不加密，假 SMTP 端口 8940）：页面写“测试信已发出”，假 SMTP 真的收到、标题与发送人正确；
//   ③ 测试信（STARTTLS，8941）：开发服务没有信任测试证书，应报“加密连接失败…证书无法验证”（证书检查生效，Q1）；
//   ④ 发信设置本身没被改（configured、版本号、各项不变）。
// 结束时（含出错）删除 rc-sup 及其登录记录、停掉假 SMTP、放回“上次测试”；后台操作记录只追加，保留。真实发信（你的发信账号）不在这里，见报告“你可以自己试”。
//   node tests/real/f18_6_config.mjs <结果文件.json>
import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { STATUS } from './guard.mjs';
import * as H from './helpers.mjs';

const [OUT] = process.argv.slice(2);
if (!OUT) {
  console.error('用法：node tests/real/f18_6_config.mjs <结果文件.json>');
  process.exit(2);
}
const ADMIN = process.env.VCO_ADMIN_SITE ?? 'http://127.0.0.1:8720';
const AZH = JSON.parse(fs.readFileSync(new URL('../../apps/admin/src/i18n/zh.json', import.meta.url), 'utf8'));
const T = (k, v = {}) => Object.entries(v).reduce((s, [n, x]) => s.split(`{${n}}`).join(String(x)), AZH[k]);
const SUP = 'rc-sup';
const SMTP_BASE = 8940;
const out = { at: new Date().toISOString(), env: H.ENV.name, results: [] };
const rec = { name: '配置管理：开发服务上状态与服务器配置文件一致；测试信发到本机假 SMTP（模拟）；证书检查生效；设置不被改（费用 0）', steps: [] };
out.results.push(rec);
const save = () => fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
const shot = (p, name) => p.screenshot({ path: OUT.replace(/\.json$/, `-${name}.png`), fullPage: true }).catch(() => undefined);
const step = (s) => {
  rec.steps.push(s);
  console.log(`· ${s}`);
};
const pw = () => `Rc${crypto.randomBytes(6).toString('hex')}9`;
const answer = async (id) => (await (await fetch(`${H.ENV.api}/dev/captcha-answer?captcha_id=${encodeURIComponent(id)}`)).json()).answer;
const SETTINGS_COLS = 'configured, mode, host, port, security, username, password_ct is null, from_addr, register_notice, version';

function cleanup() {
  H.sql(`delete from admin_users where account = '${SUP}'`);
  H.sql(`delete from admin_login_failures where account = '${SUP}'`);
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

let browser;
let stub;
let lastTest = null;
const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-real-smtp-'));
try {
  const problem = H.envProblem();
  if (problem) throw new Error(problem);
  cleanup(); // 上次中断留下的
  rec.settingsBefore = H.sql(`select ${SETTINGS_COLS} from mail_settings where id = 1`);
  lastTest = H.sql("select coalesce(last_test_ok::text, 'null') || '|' || coalesce(to_char(last_test_at at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"'), 'null') from mail_settings where id = 1");

  // 本机假 SMTP（模拟）
  stub = spawn(path.join(H.ROOT, 'services/backend/.venv/bin/python'), ['tests/smtp_stub.py', '--dir', stubDir, '--base-port', String(SMTP_BASE)], { cwd: path.join(H.ROOT, 'services/backend'), stdio: 'ignore' });
  const up = await H.waitFor(() => fs.existsSync(path.join(stubDir, 'ca.pem')), Boolean, 15000);
  if (!up.ok) throw new Error('本机假 SMTP 没能启动');
  await H.sleep(500);
  step(`启动本机假 SMTP（模拟）：${SMTP_BASE} 不加密、${SMTP_BASE + 1} STARTTLS、${SMTP_BASE + 2} SSL/TLS`);

  const supPw = pw();
  H.pyRun([
    '-c',
    `import sys\nfrom sqlalchemy import select\nfrom vco import security\nfrom vco.db import session_scope\nfrom vco.ids import new_id\nfrom vco.models import AdminRole, AdminUser, AdminUserRole\nwith session_scope() as db:\n    role = db.scalars(select(AdminRole).where(AdminRole.is_super)).one()\n    a = AdminUser(id=new_id("adm"), account="${SUP}", display_name="真实检查", password_hash=security.hash_password(sys.argv[1]), must_change_password=True)\n    db.add(a)\n    db.flush()\n    db.add(AdminUserRole(admin_id=a.id, role_id=role.id))`,
    supPw,
  ]);
  step(`临时建测试超级管理员 ${SUP}`);

  browser = await chromium.launch();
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

  // ① 状态与来源
  await a.goto(`${ADMIN}/config`);
  await a.locator('#cs-status').waitFor({ timeout: 15000 });
  const view = await a.evaluate(async () => (await fetch('/api/v1/admin/config/mail', { credentials: 'include' })).json());
  rec.view = { source: view.source, status: view.status, mode: view.mode, host: view.host, port: view.port, security: view.security, from_addr: view.from_addr, register_notice: view.register_notice, version: view.version };
  const want = {
    ok: T('config.statusOk', { s: T(view.source === 'admin' ? 'config.srcAdmin' : 'config.srcEnv') }),
    off: T('config.statusOff'),
    incomplete: T('config.statusIncomplete'),
    dev_outbox: T('config.statusDevOutbox'),
    password_unreadable: T('config.statusPwUnreadable'),
  }[view.status];
  const shown = (await a.locator('#cs-status').innerText()).trim();
  if (shown !== want) throw new Error(`页面状态“${shown}” ≠ 接口状态 ${view.status}（应为“${want}”）`);
  const rulesAvail = (await (await fetch(`${H.ENV.api}/auth/rules`)).json()).mail_available;
  if (rulesAvail !== (view.status === 'ok' || view.status === 'dev_outbox')) throw new Error(`/auth/rules mail_available=${rulesAvail} 与状态 ${view.status} 不一致`);
  await shot(a, 'status');
  step(`配置管理：来源 ${view.source === 'admin' ? '后台设置' : '服务器配置文件'}，页面状态“${shown}”与接口一致；用户网站 /auth/rules mail_available=${rulesAvail}`);

  // ② 不加密测试信 → 假 SMTP 收到
  const to = `rc-f186-${Date.now()}@example.com`;
  const fillForm = async (port, sec) => {
    await a.click('[data-mode="smtp"]');
    await a.fill('#s-host', 'localhost');
    await a.fill('#s-port', String(port));
    await a.selectOption('#s-sec', sec);
    await a.fill('#s-user', 'vco-test');
    await a.fill('#s-pw', 'smtp-pass-1');
    await a.fill('#s-from', 'VCO <no-reply@example.com>');
    await a.fill('#t-to', to);
  };
  await fillForm(SMTP_BASE, 'none');
  await a.click('#t-send');
  await H.waitFor(() => a.locator('#t-res').innerText().then((x) => x.trim()), Boolean, 60000); // 等页面写出结果（发送中按钮文字会变，不能只看按钮）
  const res1 = (await a.locator('#t-res').innerText()).trim();
  if (res1 !== T('config.testOk', { e: to })) throw new Error(`不加密测试信结果“${res1}”`);
  const got = await H.waitFor(() => (fs.existsSync(path.join(stubDir, 'messages.jsonl')) ? fs.readFileSync(path.join(stubDir, 'messages.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []), (m) => m.some((x) => x.to.includes(to)), 10000);
  const m = got.value.find((x) => x.to.includes(to));
  if (!m || m.subject !== 'VCO 测试信' || !m.body.includes(`发送人：${SUP}`) || !m.auth) throw new Error(`假 SMTP 收到的信不对：${JSON.stringify(m)?.slice(0, 300)}`);
  rec.received = { subject: m.subject, header_from: m.header_from, auth: m.auth, tls: m.tls };
  step(`测试信（不加密，端口 ${SMTP_BASE}）：页面“${res1}”；假 SMTP 收到 1 封，标题“${m.subject}”、发送人 ${SUP}、已登录`);

  // ③ STARTTLS：开发服务不信任测试证书 → 证书检查生效
  await fillForm(SMTP_BASE + 1, 'starttls');
  await a.click('#t-send');
  await H.waitFor(() => a.locator('#t-res').innerText().then((x) => x.trim()), (x) => Boolean(x) && x !== res1, 60000); // 等这一次的结果（与上一次不同）
  const res2 = (await a.locator('#t-res').innerText()).trim();
  const want2 = T('config.testFail', { r: T('config.reason.tls_failed') });
  await shot(a, 'tls');
  if (res2 !== want2) throw new Error(`STARTTLS 测试信结果“${res2}”，应为“${want2}”`);
  step(`测试信（STARTTLS，端口 ${SMTP_BASE + 1}，测试证书不被信任）：页面“${res2}”——证书检查生效（Q1）`);

  // ④ 设置没被改
  rec.settingsAfter = H.sql(`select ${SETTINGS_COLS} from mail_settings where id = 1`);
  if (rec.settingsAfter !== rec.settingsBefore) throw new Error(`发信设置被改了：${rec.settingsBefore} → ${rec.settingsAfter}`);
  step('发信设置本身没有改（测试信不保存设置）');
  rec.pageErrors = errs;
  if (errs.length) throw new Error(`页面脚本出错：${errs.join(' | ')}`);
  rec.result = STATUS.PASS;
} catch (e) {
  rec.result = STATUS.FAIL;
  rec.error = String(e?.message ?? e).slice(0, 500);
  console.error(rec.error);
} finally {
  await browser?.close().catch(() => undefined);
  stub?.kill('SIGTERM');
  try {
    cleanup();
    if (lastTest) {
      const [ok, at] = lastTest.split('|');
      H.sql(`update mail_settings set last_test_ok = ${ok === 'null' ? 'null' : ok}, last_test_at = ${at === 'null' ? 'null' : `'${at}'`} where id = 1`);
    }
    rec.cleanup = `已删除 ${SUP} 及其登录 / 锁定记录；停掉本机假 SMTP；“上次测试”放回原样；发信设置未改；后台操作记录按只追加保留`;
  } catch (e) {
    rec.cleanup = `清理失败：${String(e?.message ?? e).slice(0, 200)}`;
    rec.result = STATUS.FAIL;
  }
  save();
  console.log(`${rec.result}，结果已写入 ${OUT}`);
}
