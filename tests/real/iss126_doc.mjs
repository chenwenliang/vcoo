// ISS-126 交付前真实检查（PLAN-010-v1-ISS-126 第五节“真实检查”）：本机开发服务（API 8700、网站 8710，开发库 vco）。
// 不打开 YouTube / X、不调用模型、不用插件，费用 0；不动你的账户和模型配置。
// 不登录打开说明页 /help/self-hosted-asr：数字与开发服务接口一致、7 节、例子；注册临时用户 rc-iss126@example.com，
// 在设置页选 WhisperX（不保存）看到“自建服务需要的格式”链接并在新标签页打开说明页。结束时（含出错）按删除账户的做法删除临时用户。
//   node tests/real/iss126_doc.mjs <结果文件.json>
import { chromium } from '@playwright/test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { STATUS } from './guard.mjs';
import * as H from './helpers.mjs';

const [OUT] = process.argv.slice(2);
if (!OUT) {
  console.error('用法：node tests/real/iss126_doc.mjs <结果文件.json>');
  process.exit(2);
}
const ZH = JSON.parse(fs.readFileSync(new URL('../../packages/i18n/src/zh.json', import.meta.url), 'utf8'));
const EXAMPLES = JSON.parse(fs.readFileSync(new URL('../../apps/web/src/site/self-hosted-asr-examples.json', import.meta.url), 'utf8'));
const EMAIL = 'rc-iss126@example.com';
const out = { at: new Date().toISOString(), env: H.ENV.name, results: [] };
const rec = { name: '自建语音识别服务的格式：说明页（不登录、数字与接口一致）、设置页 WhisperX 链接（开发服务，费用 0）', steps: [] };
out.results.push(rec);
const save = () => fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
const shot = (p, name) => p.screenshot({ path: OUT.replace(/\.json$/, `-${name}.png`), fullPage: true }).catch(() => undefined);
const step = (s) => {
  rec.steps.push(s);
  console.log(`· ${s}`);
};
const answer = async (id) => (await (await fetch(`${H.ENV.api}/dev/captcha-answer?captcha_id=${encodeURIComponent(id)}`)).json()).answer;
const fill = (s, v) => Object.entries(v).reduce((x, [k, val]) => x.split(`{${k}}`).join(String(val)), s);

function cleanup() {
  H.pyRun([
    '-c',
    `from sqlalchemy import func, select\nfrom vco.app import account\nfrom vco.db import session_scope\nfrom vco.models import User\nwith session_scope() as db:\n    for uid in db.scalars(select(User.id).where(func.lower(User.email) == "${EMAIL}")).all():\n        account.delete_account(db, uid)`,
  ]);
  H.sql(`delete from login_failures where email = '${EMAIL}'`);
}

const problem = H.envProblem();
const health = H.health();
rec.health = health;
let browser;
try {
  if (problem) throw new Error(`开发服务不可用：${problem}`);
  if (health.simulated !== false) throw new Error(`开发服务不是真实模式：simulated=${health.simulated}`);
  cleanup();
  const spec = await (await fetch(`${H.ENV.api}/asr/self-hosted-spec`)).json();
  rec.spec = spec;
  step(`开发服务数字接口：${JSON.stringify(spec)}`);

  browser = await chromium.launch();
  const ctx = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 900 } });
  const doc = await ctx.newPage();
  const errs = [];
  doc.on('pageerror', (e) => errs.push(e.message));
  await doc.goto(`${H.ENV.site}/help/self-hosted-asr`);
  await doc.locator('#s2').waitFor({ timeout: 15000 });
  await H.waitFor(() => doc.locator('#s2').innerText(), (t) => t.includes(String(spec.sample_rate)), 10000);
  const body = await doc.locator('.doc-body').innerText();
  const want = [
    fill(ZH['asrdoc.s2.li3'], { rate: spec.sample_rate }),
    fill(ZH['asrdoc.s2.p2'], { n: spec.in_flight }),
    fill(ZH['asrdoc.r1'], { slack: spec.time_slack_s }),
    fill(ZH['asrdoc.e.503.vco'], { n: spec.max_attempts }),
    fill(ZH['asrdoc.e.timeout'], { s: spec.timeout_s }),
    fill(ZH['asrdoc.s6.p1'], { sec: spec.probe_s, test: spec.test_timeout_s, s: spec.timeout_s }),
    fill(ZH['asrdoc.s1.p2'], { ports: spec.ports.join(' / ') }),
  ];
  const missing = want.filter((w) => !body.includes(w));
  if (missing.length) throw new Error(`说明页缺少（或数字与接口不一致）：${missing.join(' | ')}`);
  if ((await doc.locator('.legal-toc a').count()) !== 7) throw new Error('目录应为 7 节');
  const pres = await doc.locator('pre.code-block').allInnerTexts();
  if (JSON.stringify(pres) !== JSON.stringify([EXAMPLES.request, ...EXAMPLES.responses])) throw new Error('例子与例子文件不一致');
  if ((await doc.locator('#spec-down').count()) !== 0) throw new Error('不应出现“数字读不出来”');
  await shot(doc, 'doc');
  step('不登录打开说明页：7 节；请求格式、同时 1 段、1 秒、最多 3 次、约 2.2 秒等数字与开发服务接口一致；3 个例子与例子文件相同');

  // 设置页：注册临时用户，登录后选 WhisperX（不保存），看链接
  const pw = `Rc${crypto.randomBytes(6).toString('hex')}9`;
  const cap = await (await fetch(`${H.ENV.api}/auth/captcha`)).json();
  const version = (await (await fetch(`${H.ENV.api}/legal`)).json()).version;
  const reg = await fetch(`${H.ENV.api}/auth/register`, { method: 'POST', headers: { 'content-type': 'application/json', origin: H.ENV.site }, body: JSON.stringify({ email: EMAIL, password: pw, terms_version: version, captcha_id: cap.captcha_id, captcha_answer: await answer(cap.captcha_id), ui_language: 'zh' }) });
  if (!reg.ok) throw new Error(`注册临时用户失败：${reg.status}`);
  const site = await ctx.newPage();
  site.on('pageerror', (e) => errs.push(e.message));
  await site.goto(`${H.ENV.site}/login?next=/settings/asr`);
  await site.fill('#email', EMAIL);
  await site.fill('#password', pw);
  const img = site.locator('img[data-captcha-id]');
  for (let i = 0; i < 5; i++) {
    await img.waitFor();
    const id = await img.getAttribute('data-captcha-id');
    const ans = await answer(id);
    await site.fill('#captcha', ans);
    await H.sleep(800);
    if ((await img.getAttribute('data-captcha-id')) === id && (await site.inputValue('#captcha')) === ans) break;
  }
  await site.click('#login-form button[type=submit]');
  await site.waitForURL((u) => new URL(u).pathname === '/settings/asr', { timeout: 15000 });
  await site.locator('#provider').waitFor();
  if ((await site.locator('#wx-format').count()) !== 0) throw new Error('OpenAI 兼容时不应有链接');
  await site.selectOption('#provider', 'whisperx');
  const a = site.locator('#endpoint + small #wx-format');
  await a.waitFor({ timeout: 5000 });
  if ((await a.innerText()) !== ZH['settings.whisperxFormat'] || (await a.getAttribute('target')) !== '_blank') throw new Error('链接文字或打开方式不对');
  await shot(site, 'settings');
  const [tab] = await Promise.all([ctx.waitForEvent('page'), a.click()]);
  await tab.waitForLoadState();
  if (new URL(tab.url()).pathname !== '/help/self-hosted-asr') throw new Error(`链接打开了 ${tab.url()}`);
  step('临时用户在设置页选 WhisperX（没有保存）：提示末尾出现“自建服务需要的格式”，在新标签页打开说明页；OpenAI 兼容时没有链接');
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
    rec.cleanup = `已按删除账户的做法删除 ${EMAIL}`;
  } catch (e) {
    rec.cleanup = `清理失败：${String(e?.message ?? e).slice(0, 200)}`;
    rec.result = STATUS.FAIL;
  }
  save();
  console.log(`${rec.result}，结果已写入 ${OUT}`);
}
