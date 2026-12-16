// A3b 交付前真实检查（PLAN-015-v1-A3b 第六节 6，Q7）：本机开发服务（API 8700、网站 8710、后台 8720，开发库 vco）。
// 须先用新代码重启开发服务（scripts/dev.sh）再运行。不打开 YouTube / X、不调用模型、不用插件，费用 0。只看，不改业务数据。
// 用开发库里已有的“结果不确定”记录（测试账户 f07-real 的 3 条识别，2026-10-12、10-19）：
//   ① 网站字幕详情：参考花费只算已确认收费、可能收费那一行的次数与金额，与直接查开发库算出的一致；
//   ② 后台用户管理（f07-real 本月）：列表 †、详情三类次数；
//   ③ 后台用量与费用（最近 30 天合计）：收费调用、可能收费、未收费；
//   ④ 数据看板 M27（最近 30 天）：估算费用只算已确认收费、可能收费另写一行，详情页那一格。
// 开发库的数由本脚本自己写的查询算出（三类按 outcome 直接判断，单次费用用价格表同一算法），不调用 app/usage.py 等被检查的代码。
// 网站登录：用后端代码给 f07-real 临时建一份网站会话（不需要密码）；后台：临时建测试超级管理员 rc-a3b。结束时（含出错）删除两者。
//   node tests/real/iss138_cost_check.mjs <结果文件.json>
import { chromium } from '@playwright/test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { STATUS } from './guard.mjs';
import * as H from './helpers.mjs';

const [OUT] = process.argv.slice(2);
if (!OUT) {
  console.error('用法：node tests/real/iss138_cost_check.mjs <结果文件.json>');
  process.exit(2);
}
const ADMIN = process.env.VCO_ADMIN_SITE ?? 'http://127.0.0.1:8720';
const EMAIL = 'f07-real@example.com';
const SUP = 'rc-a3b';
const AZH = JSON.parse(fs.readFileSync(new URL('../../apps/admin/src/i18n/zh.json', import.meta.url), 'utf8'));
const WZH = JSON.parse(fs.readFileSync(new URL('../../packages/i18n/src/zh.json', import.meta.url), 'utf8'));
const fill = (s, v = {}) => Object.entries(v).reduce((a, [k, x]) => a.split(`{${k}}`).join(String(x)), s);
const AT = (k, v) => fill(AZH[k], v);
const WT = (k, v) => fill(WZH[k], v);
const out = { at: new Date().toISOString(), env: H.ENV.name, results: [] };
const rec = { name: 'A3b 费用分三类：开发服务上网站字幕详情、后台用户管理、用量与费用、数据看板 M27 与直接查开发库一致（只读，费用 0）', steps: [] };
out.results.push(rec);
const save = () => fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
const shot = (p, name) => p.screenshot({ path: OUT.replace(/\.json$/, `-${name}.png`), fullPage: true }).catch(() => undefined);
const step = (s) => {
  rec.steps.push(s);
  console.log(`· ${s}`);
};
const pw = () => `Rc${crypto.randomBytes(6).toString('hex')}9`;
const answer = async (id) => (await (await fetch(`${H.ENV.api}/dev/captcha-answer?captcha_id=${encodeURIComponent(id)}`)).json()).answer;
const near = (a, b) => (a == null || b == null ? a === b : Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b)));
const must = (ok, msg) => {
  if (!ok) throw new Error(msg);
};
let sessionId = null;

function cleanup() {
  if (sessionId) H.sql(`delete from sessions where id = '${sessionId}'`);
  H.sql(`delete from admin_users where account = '${SUP}'`);
  H.sql(`delete from admin_login_failures where account = '${SUP}'`);
}

// 直接查开发库：三类按 outcome 判断（ok 已确认收费 / unknown 可能收费，自建服务除外 / 其余未收费），费用用价格表同一算法
const EXPECT_PY = `
import json
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo
from sqlalchemy import text
from vco.app import prices
from vco.config import get_settings
from vco.db import session_scope
from vco.domain import pricing
s = get_settings()
tz = ZoneInfo(s.stats_timezone)
def blank():
    return {"charged_calls": 0, "charged_usd": 0.0, "maybe_calls": 0, "maybe_usd": 0.0, "maybe_cant": 0, "maybe_no_usage": 0, "maybe_no_price": 0, "free": 0}
def add(o, t, r):
    self_hosted = r["protocol"] in t.self_hosted
    priced = (not self_hosted) and pricing.source_of(t, r["operation"], r["endpoint_host"], r["model"]) is not None
    usd = pricing.cost_usd(pricing.price_at(t, r["operation"], r["endpoint_host"], r["model"], r["created_at"]), r["tokens_in"], r["tokens_out"], r["audio_ms"]) if priced else None
    if r["outcome"] == "ok":
        o["charged_calls"] += 1
        o["charged_usd"] += usd or 0.0
    elif r["outcome"] == "unknown" and not self_hosted:
        o["maybe_calls"] += 1
        used = bool(r["audio_ms"]) if r["operation"] == "asr" else bool(r["tokens_in"] or r["tokens_out"])
        if usd is None:
            o["maybe_no_price"] += 1; o["maybe_cant"] += 1
        elif not used:
            o["maybe_no_usage"] += 1; o["maybe_cant"] += 1
        else:
            o["maybe_usd"] += usd
    else:
        o["free"] += 1
COLS = "u.operation, u.protocol, u.endpoint_host, u.model, u.tokens_in, u.tokens_out, u.audio_ms, u.created_at, u.outcome"
with session_scope() as db:
    t = prices.table(db)
    q = lambda sql, **k: db.execute(text(sql), {"tz": s.stats_timezone, **k}).mappings().all()
    uid = db.execute(text("select id from users where email = :e"), {"e": "${EMAIL}"}).scalar()
    out = {"uid": uid, "cny": t.rates.get("CNY"), "items": {}}
    for it in q("select l.id, l.subtitle_version_id as ver from library_items l where l.owner_id = :u and l.share_grant_id is null and exists (select 1 from usage_records r join jobs j on j.id = r.job_id where j.version_id = l.subtitle_version_id and r.outcome = 'unknown')", u=uid):
        o = blank()
        for r in q(f"select {COLS} from usage_records u join jobs j on j.id = u.job_id where j.version_id = :v and j.owner_id = :u and u.owner_id = :u and u.operation in ('translate', 'asr') and u.outcome in ('ok', 'unknown')", v=it["ver"], u=uid):
            add(o, t, r)
        out["items"][it["id"]] = o
    now = datetime.now(tz)
    month = datetime(now.year, now.month, 1, tzinfo=tz)
    o = blank()
    for r in q(f"select {COLS} from usage_records u where u.owner_id = :u and u.created_at >= :m and u.operation in ('translate', 'asr')", u=uid, m=month):
        add(o, t, r)
    out["month"] = o
    first = now.date() - timedelta(days=29)
    o = blank()
    for r in q(f"select {COLS} from usage_records u where u.created_at >= :f and u.operation in ('translate', 'asr')", f=datetime(first.year, first.month, first.day, tzinfo=tz)):
        add(o, t, r)
    out["report30"] = o
    y = now.date() - timedelta(days=1)
    a = y - timedelta(days=29)
    o = blank()
    for r in q(f"select {COLS} from usage_records u where u.owner_id in (select id from users where id <> 'usr_platform') and u.operation in ('translate', 'asr') and (u.created_at at time zone :tz)::date between :a and :y", a=a, y=y):
        add(o, t, r)
    out["m27"] = o
    print(json.dumps(out, default=str))
`;

// 与网站 Usage.tsx（maybeAmount）、后台 rules.ts（maybeText）相同的写法（中文）；o 是开发库算出的一类数（金额只在至少一次算得出时才有）
const siteMaybe = (o, rate) => {
  let v = '';
  if (o.maybe_calls - o.maybe_cant > 0) {
    const x = o.maybe_usd * rate;
    v = x > 0 && x < 0.01 ? WT('use.under', { v: '¥0.01' }) : WT('use.about', { v: `¥${x.toFixed(2)}` });
  }
  if (v && !o.maybe_cant) return v;
  if (v) return WT('use.maybePart', { v, k: o.maybe_cant });
  if (o.maybe_no_usage && !o.maybe_no_price) return WT('use.maybeUnknown');
  if (o.maybe_no_price && !o.maybe_no_usage) return WT('use.maybeNoPrice');
  return WT('use.maybeNone');
};
const money = (v, sym = '$') => (v > 0 && v < 0.01 ? `${sym}${Number(v.toPrecision(2))}` : `${sym}${v.toFixed(2)}`);
const adminMaybe = (o, rate) => {
  const n = AT('fee.n', { n: o.maybe_calls });
  const amt = o.maybe_calls - o.maybe_cant > 0 ? (rate != null ? AT('fee.amtCny', { u: money(o.maybe_usd), c: money(o.maybe_usd * rate, '¥') }) : AT('fee.amt', { v: money(o.maybe_usd) })) : '';
  if (!o.maybe_cant) return amt ? `${n} · ${amt}` : n;
  if (o.maybe_cant === o.maybe_calls) return `${n} · ${AT('fee.cantAll')}`;
  return `${n} · ${amt}${AT('fee.cantPart', { k: o.maybe_cant })}`;
};
const sameMaybe = (api, o, where) => {
  must(api.calls === o.maybe_calls && api.no_usage === o.maybe_no_usage && api.no_price === o.maybe_no_price && near(api.usd ?? 0, o.maybe_usd), `${where}可能收费 ${JSON.stringify(api)} ≠ 开发库 ${o.maybe_calls} 次 ${o.maybe_usd} 美元（用量不明 ${o.maybe_no_usage}、没有价格 ${o.maybe_no_price}）`);
};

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
try {
  const problem = H.envProblem();
  if (problem) throw new Error(problem);
  cleanup();
  const exp = JSON.parse(H.pyRun(['-c', EXPECT_PY]).trim().split('\n').pop());
  rec.expected = exp;
  must(Object.keys(exp.items).length >= 1, `开发库里 ${EMAIL} 没有带“结果不确定”记录的字幕，无法检查`);
  step(`开发库：${EMAIL} 有 ${Object.keys(exp.items).length} 份字幕带结果不确定的调用；最近 30 天可能收费 ${exp.report30.maybe_calls} 次、未收费 ${exp.report30.free} 次`);

  browser = await chromium.launch();
  const errs = [];
  // ① 网站字幕详情
  const ws = JSON.parse(H.pyRun(['-c', `import json\nfrom vco.app.auth import create_web_session\nfrom vco.config import get_settings\nfrom vco.db import session_scope\nwith session_scope() as db:\n    w = create_web_session(db, get_settings(), "${exp.uid}")\n    print(json.dumps({"token": w.token, "csrf": w.csrf, "id": w.session_id}))`]).trim().split('\n').pop());
  sessionId = ws.id;
  step('给测试账户临时建一份网站会话（结束时删除）');
  const wctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
  const host = new URL(H.ENV.site).hostname;
  await wctx.addCookies([
    { name: 'vco_session', value: ws.token, domain: host, path: '/api' },
    { name: 'vco_csrf', value: ws.csrf, domain: host, path: '/' },
  ]);
  const w = await wctx.newPage();
  w.on('pageerror', (e) => errs.push(e.message));
  rec.items = [];
  for (const [item, o] of Object.entries(exp.items)) {
    await w.goto(`${H.ENV.site}/library/${item}`);
    await w.locator('[data-usage] h3').waitFor({ timeout: 20000 });
    const u = await w.evaluate(async (i) => (await (await fetch(`/api/v1/library/${i}`, { credentials: 'include' })).json()).usage, item);
    must(u.state === 'detail', `${item} 状态 ${u.state}`);
    must(near(u.usd_total ?? 0, o.charged_usd), `${item} 参考花费 ${u.usd_total} ≠ 开发库已确认收费 ${o.charged_usd}`);
    sameMaybe(u.maybe, o, `${item} `);
    const line = (await w.locator('[data-maybe]').innerText()).trim();
    const want = WT(u.rows.length ? 'use.maybe' : 'use.maybeOnly', { n: o.maybe_calls, v: siteMaybe(o, u.rates.CNY) });
    must(line === want, `${item} 页面“${line}” ≠ 期望“${want}”`);
    const cost = u.rows.length ? (await w.locator('[data-cost]').innerText()).trim() : null;
    rec.items.push({ item, cost, maybeLine: line, api: { usd_total: u.usd_total, maybe: u.maybe }, db: o });
    await w.locator('[data-usage]').scrollIntoViewIfNeeded();
    await shot(w, `site-${item}`);
    step(`字幕详情 ${item}：参考花费 ${cost ?? '（只有可能收费）'}；“${line}”，与开发库一致`);
  }

  // 后台登录（临时超级管理员）
  const supPw = pw();
  H.pyRun([
    '-c',
    `import sys\nfrom sqlalchemy import select\nfrom vco import security\nfrom vco.db import session_scope\nfrom vco.ids import new_id\nfrom vco.models import AdminRole, AdminUser, AdminUserRole\nwith session_scope() as db:\n    role = db.scalars(select(AdminRole).where(AdminRole.is_super)).one()\n    a = AdminUser(id=new_id("adm"), account="${SUP}", display_name="真实检查", password_hash=security.hash_password(sys.argv[1]), must_change_password=True)\n    db.add(a)\n    db.flush()\n    db.add(AdminUserRole(admin_id=a.id, role_id=role.id))`,
    supPw,
  ]);
  step(`临时建测试超级管理员 ${SUP}`);
  const actx = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'zh-CN' });
  const a = await actx.newPage();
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
  const api = (q) => a.evaluate(async (s) => (await (await fetch(`/api/v1/admin/${s}`, { credentials: 'include' })).json()), q);

  // ② 用户管理（本月）
  const m = exp.month;
  const env = await api(`users/${exp.uid}`);
  const du = env.user;
  must(du.month_calls === m.charged_calls && near(du.month_usd ?? 0, m.charged_usd) && du.month_free === m.free, `用户详情 收费 ${du.month_calls} / ${du.month_usd}、未收费 ${du.month_free} ≠ 开发库 ${m.charged_calls} / ${m.charged_usd}、${m.free}`);
  sameMaybe(du.month_maybe, m, '用户管理本月');
  await a.goto(`${ADMIN}/users`);
  await a.fill('#u-q', EMAIL);
  const row = a.locator(`tr[data-user="${EMAIL}"]`);
  await row.waitFor({ timeout: 15000 });
  must((await row.locator('[data-mark]').count()) === (m.maybe_calls ? 1 : 0), '用户列表 † 与可能收费次数不符');
  await row.locator('[data-u]').click();
  const d = a.locator('dialog#drawer');
  await d.locator('[data-calls]').waitFor();
  const calls = (await d.locator('[data-calls]').innerText()).trim();
  must(calls === AT('users.callsSplit', { a: m.charged_calls.toLocaleString('zh-CN'), b: m.maybe_calls, c: m.free }), `详情“本月调用次数”${calls}`);
  const maybeDd = (await d.locator('[data-maybe]').innerText()).trim();
  if (m.maybe_calls) must(maybeDd.startsWith(adminMaybe(m, env.usd_to_cny)), `详情“可能收费”${maybeDd} ≠ ${adminMaybe(m, env.usd_to_cny)}`);
  await shot(a, 'users');
  step(`用户管理（本月）：${calls}；可能收费“${maybeDd.split('\n')[0]}”，与开发库一致`);
  rec.users = { calls, maybe: maybeDd, api: { month_calls: du.month_calls, month_usd: du.month_usd, month_maybe: du.month_maybe, month_free: du.month_free }, db: m };
  await a.keyboard.press('Escape');

  // ③ 用量与费用（最近 30 天）
  const r30 = exp.report30;
  for (const by of ['day', 'user', 'model']) {
    const t = (await api(`usage/report?days=30&by=${by}`)).total;
    must(t.calls === r30.charged_calls && near(t.usd ?? 0, r30.charged_usd) && t.free === r30.free, `用量汇总（${by}）收费 ${t.calls} / ${t.usd}、未收费 ${t.free} ≠ 开发库 ${r30.charged_calls} / ${r30.charged_usd}、${r30.free}`);
    sameMaybe(t.maybe, r30, `用量汇总（${by}）`);
  }
  await a.goto(`${ADMIN}/usage`);
  const tot = a.locator('#usage-table tr.total');
  await tot.waitFor({ timeout: 15000 });
  must((await tot.locator('[data-maybe]').getAttribute('data-maybe')) === String(r30.maybe_calls), '用量汇总合计行可能收费次数');
  must((await tot.locator('[data-free]').innerText()).trim() === r30.free.toLocaleString('zh-CN'), '用量汇总合计行未收费次数');
  await shot(a, 'usage');
  step(`用量与费用（最近 30 天，三种汇总）：收费调用 ${r30.charged_calls}、可能收费 ${r30.maybe_calls}、未收费 ${r30.free}，与开发库一致`);
  rec.usage = { db: r30 };

  // ④ 数据看板 M27（最近 30 天）
  const e27 = exp.m27;
  await a.goto(`${ADMIN}/dashboard`);
  await a.locator('.tiles .tile[data-metric="M27"]').waitFor({ timeout: 30000 });
  const dash = await api('dashboard?days=30');
  const c27 = dash.tiles.M27;
  must(near(c27.v ?? 0, e27.charged_usd), `M27 ${c27.v} ≠ 开发库已确认收费 ${e27.charged_usd}`);
  sameMaybe(c27.r.extra.maybe, e27, 'M27 ');
  if (e27.maybe_calls) {
    const want = AT('d.maybeLine', { x: adminMaybe(e27) });
    const notes = await a.locator('.tile[data-metric="M27"] .note').allInnerTexts();
    must(notes.includes(want), `M27 格子没有“${want}”（${notes.join(' / ')}）`);
    must((await a.locator('[data-maybe-card]').innerText()).trim() === want, 'M27 卡片那一行');
    await shot(a, 'dashboard');
    await a.locator('.tile[data-metric="M27"]').click();
    await a.locator('[data-sum="maybe"]').waitFor({ timeout: 20000 });
    const val = (await a.locator('[data-sum="maybe"] .val').innerText()).trim();
    must(val === (e27.maybe_calls - e27.maybe_cant > 0 ? AT('fee.amt', { v: money(e27.maybe_usd) }) : AT('fee.cantAll')), `M27 详情页“可能收费”${val}`);
    await shot(a, 'm27');
    step(`数据看板 M27：估算费用 ${money(c27.v ?? 0)}（只算已确认收费）；“${want}”；详情页 ${val}，与开发库一致`);
  } else step(`数据看板 M27：最近 30 天没有可能收费，估算费用 ${money(c27.v ?? 0)} 与开发库一致`);
  rec.m27 = { v: c27.v, maybe: c27.r.extra.maybe, db: e27 };

  rec.pageErrors = errs;
  if (errs.length) throw new Error(`页面脚本出错：${errs.join(' | ')}`);
  rec.result = STATUS.PASS;
} catch (e) {
  rec.result = STATUS.FAIL;
  rec.error = String(e?.message ?? e).slice(0, 800);
  console.error(rec.error);
} finally {
  await browser?.close().catch(() => undefined);
  try {
    cleanup();
    rec.cleanup = `已删除临时网站会话与 ${SUP} 及其登录 / 锁定记录；没有改业务数据；后台操作记录按只追加保留`;
  } catch (e) {
    rec.cleanup = `清理失败：${String(e?.message ?? e).slice(0, 200)}`;
    rec.result = STATUS.FAIL;
  }
  rec.costUsd = 0;
  save();
  console.log(`结果：${rec.result}（${OUT}）`);
}
