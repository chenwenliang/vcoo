// F18.5 交付前真实检查（PLAN-010-v1-F18.5 第五节“真实检查”）：本机开发服务（API 8700、后台网站 8720，开发库 vco）。
// 不打开 YouTube / X、不调用模型、不用插件，费用 0。开发库里的 admin、价格表和用量记录都不改。
// 用后端代码临时建测试超级管理员 rc-sup（初始密码只在本次运行内存里），然后：
//   ① 用量汇总（最近 30 天，按天 / 按用户 / 按模型）：页面合计与接口一致；接口合计与本脚本按开发库逐条记录、价格表另算的结果一致（独立算法：只认官方地址、
//      按调用当天 UTC 日期取段、识别每次最少几秒、自建不计费、成功和结果不明的翻译 / 识别才算，按北京时间分天）；
//   ② 价格表页点“获取最新价格”：开发服务真实读 4 家官网（OpenAI、Google、Anthropic、Groq），记下对比结果（有变化的、没读到的、官网上没找到的）；
//      照 Plan Q7 只看不保存（按 Esc 关闭），价格表版本号不变。
// 结束时（含出错）删除 rc-sup 及其登录记录；后台操作记录只追加，保留。
//   node tests/real/f18_5_prices.mjs <结果文件.json>
import { chromium } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { STATUS } from './guard.mjs';
import * as H from './helpers.mjs';

const [OUT] = process.argv.slice(2);
if (!OUT) {
  console.error('用法：node tests/real/f18_5_prices.mjs <结果文件.json>');
  process.exit(2);
}
const ADMIN = process.env.VCO_ADMIN_SITE ?? 'http://127.0.0.1:8720';
const AZH = JSON.parse(fs.readFileSync(new URL('../../apps/admin/src/i18n/zh.json', import.meta.url), 'utf8'));
const SUP = 'rc-sup';
const out = { at: new Date().toISOString(), env: H.ENV.name, results: [] };
const rec = { name: '用量与费用：汇总与开发库逐条另算一致；真实读 4 家官网价格并对比（只看不保存，费用 0）', steps: [] };
out.results.push(rec);
const save = () => fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
const shot = (p, name) => p.screenshot({ path: OUT.replace(/\.json$/, `-${name}.png`), fullPage: true }).catch(() => undefined);
const step = (s) => {
  rec.steps.push(s);
  console.log(`· ${s}`);
};
const pw = () => `Rc${crypto.randomBytes(6).toString('hex')}9`;
const answer = async (id) => (await (await fetch(`${H.ENV.api}/dev/captcha-answer?captcha_id=${encodeURIComponent(id)}`)).json()).answer;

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

/** 本脚本自己的算法（不经后端代码）：开发库最近 30 天（按统计时区分天）的调用次数与估算费用。 */
function independentTotal(tz) {
  // 开发库记录多（几千条），读结果用大一点的缓冲
  const json = (q) => JSON.parse(execFileSync('psql', [H.DB, '-At', '-v', 'ON_ERROR_STOP=1', '-c', `select coalesce(json_agg(t), '[]') from (${q}) t`], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }).trim());
  const providers = json('select id, hosts from price_providers');
  const prices = json('select id, provider_id, purpose, lower(model) as model from prices');
  const periods = json('select price_id, start, usd_in, usd_out, usd_minute, min_seconds from price_periods');
  const selfHosted = JSON.parse(H.sql('select self_hosted from pricing_settings where id = 1'));
  const table = new Map();
  for (const pr of prices) {
    const hosts = providers.find((p) => p.id === pr.provider_id).hosts;
    const ps = periods.filter((x) => x.price_id === pr.id).sort((a, b) => (a.start ?? '').localeCompare(b.start ?? ''));
    for (const h of hosts) table.set(`${pr.purpose}|${h.toLowerCase()}|${pr.model}`, ps);
  }
  const recs = json(
    `select operation, protocol, lower(model) as model, lower(endpoint_host) as host, tokens_in, tokens_out, audio_ms, (created_at at time zone 'UTC')::date::text as utc_day from usage_records
     where created_at >= (date_trunc('day', now() at time zone '${tz}') - interval '29 days') at time zone '${tz}' and operation in ('translate', 'asr') and outcome = 'ok'`, // 只算已确认收费（PLAN-015-v1-A3b 改写；以前含结果不确定的 unknown）
  );
  let calls = 0;
  let usd = 0;
  let priced = 0;
  for (const r of recs) {
    calls += 1;
    if (selfHosted.includes(r.protocol)) continue;
    const ps = table.get(`${r.operation}|${r.host}|${r.model}`);
    if (!ps) continue;
    let p = ps[0];
    for (const x of ps.slice(1)) if (x.start && x.start <= r.utc_day) p = x;
    priced += 1;
    if (p.usd_minute != null) usd += r.audio_ms ? (Math.max(r.audio_ms, p.min_seconds * 1000) / 60000) * p.usd_minute : 0;
    else usd += ((r.tokens_in ?? 0) * p.usd_in + (r.tokens_out ?? 0) * p.usd_out) / 1e6;
  }
  return { calls, usd: priced ? usd : null };
}

const problem = H.envProblem();
const health = H.health();
rec.health = health;
let browser;
try {
  if (problem) throw new Error(`开发服务不可用：${problem}`);
  if (health.simulated !== false) throw new Error(`开发服务不是真实模式：simulated=${health.simulated}`);
  cleanup(); // 上次中断留下的
  rec.versionBefore = H.sql('select version from pricing_settings where id = 1');
  rec.periodsBefore = H.sql("select count(*) || ' 段，其中来源官网 ' || count(*) filter (where source = 'official') from price_periods");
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

  // ① 用量汇总
  await a.goto(`${ADMIN}/usage`);
  await a.locator('#usage-table tr.total').waitFor({ timeout: 15000 });
  const api = {};
  let tz = '';
  for (const by of ['day', 'user', 'model']) {
    const r = await a.evaluate(async (b) => (await fetch(`/api/v1/admin/usage/report?days=30&by=${b}`, { credentials: 'include' })).json(), by);
    api[by] = r.total;
    tz = r.stats_timezone; // 分天用的统计时区（后端 config.stats_timezone）
  }
  const mine = independentTotal(tz);
  rec.usage = { independent: mine, api: api.day };
  for (const by of ['day', 'user', 'model']) {
    const t = api[by];
    if (t.calls !== mine.calls) throw new Error(`按${by}汇总调用次数 ${t.calls} ≠ 另算 ${mine.calls}`);
    if ((t.usd == null) !== (mine.usd == null) || (t.usd != null && Math.abs(t.usd - mine.usd) > 1e-9 * Math.max(1, mine.usd))) throw new Error(`按${by}汇总费用 ${t.usd} ≠ 另算 ${mine.usd}`);
  }
  const shown = (await a.locator('#usage-table tr.total td').nth(1).innerText()).trim();
  if (shown !== mine.calls.toLocaleString('zh-CN')) throw new Error(`页面合计调用次数 ${shown} ≠ ${mine.calls}`);
  await shot(a, 'report');
  step(`用量汇总（最近 30 天）：调用 ${mine.calls} 次、估算 ${mine.usd == null ? '没有价格' : `$${mine.usd.toFixed(4)}`}；按天 / 按用户 / 按模型三种合计都与本脚本按开发库逐条另算一致，页面合计显示 ${shown}`);

  // ② 获取最新价格（真实读官网，只看不保存）
  await a.click('[data-utab="prices"]');
  await a.locator('[data-provider]').first().waitFor({ timeout: 15000 });
  const resp = a.waitForResponse((r) => r.url().endsWith('/api/v1/admin/prices/fetch'), { timeout: 120000 });
  const t0 = Date.now();
  await a.click('#p-fetch');
  const f = await (await resp).json();
  rec.fetchSeconds = Math.round((Date.now() - t0) / 100) / 10;
  await a.locator('#dlg').waitFor();
  rec.fetch = { failed: f.failed, not_found: f.not_found, unchanged: f.unchanged, all_failed: f.all_failed, rows: f.rows.map((r) => ({ provider: r.provider, model: r.model, now: r.now, official: r.official, next_now: r.next_now, next_official: r.next_official, odd: r.odd })) };
  await shot(a, 'fetch');
  const dlg = (await a.locator('#dlg').innerText()).replace(/\s+/g, ' ');
  if (f.all_failed && !dlg.includes(AZH['usage.fetchFailAll'])) throw new Error('全部没读到但对话框没写“没取到官网价格”');
  if (!f.all_failed && !f.rows.length && !dlg.includes(AZH['usage.fetchNone'])) throw new Error('没有变化但对话框没写“官网价格与现在一致”');
  step(`获取最新价格（${rec.fetchSeconds} 秒）：没变化 ${f.unchanged} 个、有变化 ${f.rows.length} 个${f.rows.length ? `（${f.rows.map((r) => `${r.provider} ${r.model}${r.odd ? ' 异常' : ''}`).join('、')}）` : ''}、没读到 ${f.failed.length ? f.failed.join('、') : '无'}、官网上没找到 ${f.not_found.length ? f.not_found.map((x) => `${x.provider} ${x.model}`).join('、') : '无'}`);
  await a.keyboard.press('Escape');
  await a.locator('#dlg').waitFor({ state: 'detached' });
  rec.versionAfter = H.sql('select version from pricing_settings where id = 1');
  rec.periodsAfter = H.sql("select count(*) || ' 段，其中来源官网 ' || count(*) filter (where source = 'official') from price_periods");
  if (rec.versionAfter !== rec.versionBefore || rec.periodsAfter !== rec.periodsBefore) throw new Error('只看不保存，价格表却变了');
  step(`按 Esc 关闭、不保存（Plan Q7）：价格表版本号仍是 ${rec.versionAfter}，${rec.periodsAfter}`);
  rec.pageErrors = errs;
  if (errs.length) throw new Error(`页面脚本出错：${errs.join(' | ')}`);
  // 任何一家没读到都不算通过（审查低-9）：可能是官网改版，要人看
  rec.result = f.failed.length ? STATUS.FAIL : STATUS.PASS;
  if (f.failed.length) rec.error = `没读到：${f.failed.join('、')}`;
} catch (e) {
  rec.result = STATUS.FAIL;
  rec.error = String(e?.message ?? e).slice(0, 500);
  console.error(rec.error);
} finally {
  await browser?.close().catch(() => undefined);
  try {
    cleanup();
    rec.cleanup = `已删除 ${SUP} 及其登录 / 锁定记录；价格表与用量记录未改；后台操作记录按只追加保留`;
  } catch (e) {
    rec.cleanup = `清理失败：${String(e?.message ?? e).slice(0, 200)}`;
    rec.result = STATUS.FAIL;
  }
  save();
  console.log(`${rec.result}，结果已写入 ${OUT}`);
}
