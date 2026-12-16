// F18.8 交付前真实检查（PLAN-010-v1-F18.8 第六节“真实检查”）：本机开发服务（API 8700、后台网站 8720，开发库 vco）。
// 须先迁移开发库、重启开发服务（scripts/dev.sh）再运行。不打开 YouTube / X、不调用模型、不用插件，费用 0。
// 只读：不改任何业务数据（打开看板时后端会照常写当天的看板缓存 dashboard_cache，属于正常使用）。
// 用后端代码临时建测试超级管理员 rc-sup（初始密码只在本次运行内存里），然后：
//   ① 打开数据看板（默认最近 30 天），再切到最近 90 天；
//   ② 每个时段把 M1、M2、M3、M10、M11、M17、M27、M31 页面上的数，与直接查开发库算出的数逐项对比
//      （开发库的数由本脚本自己写的查询算出，不调用看板的算法；M27 的单次费用按 F18.5 价格表的同一算法）；
//   ③ 打开 M17 详情页，页面没有出错；截图。
// 结束时（含出错）删除 rc-sup 及其登录记录；后台操作记录只追加，保留。
//   node tests/real/f18_8_dashboard.mjs <结果文件.json>
import { chromium } from '@playwright/test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { STATUS } from './guard.mjs';
import * as H from './helpers.mjs';

const [OUT] = process.argv.slice(2);
if (!OUT) {
  console.error('用法：node tests/real/f18_8_dashboard.mjs <结果文件.json>');
  process.exit(2);
}
const ADMIN = process.env.VCO_ADMIN_SITE ?? 'http://127.0.0.1:8720';
const AZH = JSON.parse(fs.readFileSync(new URL('../../apps/admin/src/i18n/zh.json', import.meta.url), 'utf8'));
const SUP = 'rc-sup';
const IDS = ['M1', 'M2', 'M3', 'M10', 'M11', 'M17', 'M27', 'M31'];
const out = { at: new Date().toISOString(), env: H.ENV.name, results: [] };
const rec = { name: '数据看板：开发服务上关键数（M1、M2、M3、M10、M11、M17、M27、M31）与直接查开发库一致，30 / 90 天两个时段（只读，费用 0）', steps: [] };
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

// 直接查开发库（本脚本自己的查询，按 PLAN 第三节的定义）；算不出的为 null
const EXPECT_PY = `
import json, sys
from datetime import timedelta
from sqlalchemy import text
from vco.app import prices
from vco.config import get_settings
from vco.db import session_scope
from vco.domain import pricing
n = int(sys.argv[1])
s = get_settings()
with session_scope() as db:
    def one(sql, **k):
        return db.execute(text(sql), {"tz": s.stats_timezone, "plat": "usr_platform", **k}).scalar()
    y = one("select (now() at time zone :tz)::date - 1")
    a = y - timedelta(days=n - 1)
    rec = one("select record_start from dashboard_settings where id = 1")
    U = "(select id from users where id <> :plat)"
    D = lambda col: f"({col} at time zone :tz)::date between :a and :y"
    out = {"yesterday": str(y), "from": str(a), "rec": str(rec)}
    out["M1"] = one(f"select count(*) from extension_downloads where {D('created_at')}", a=a, y=y)
    out["M2"] = one(f"select count(*) from extension_installs where kind = 'install' and {D('created_at')}", a=a, y=y)
    out["M3"] = one(f"select count(*) from users where id <> :plat and {D('created_at')}", a=a, y=y)
    ra = max(a, rec)
    days = (y - ra).days + 1
    pd = one(f"""select count(*) from (select distinct user_id, day from daily_usage where user_id in {U} and day between :ra and :y
                 and (generations > 0 or loads_own + loads_shared + loads_public > 0)) t""", ra=ra, y=y)
    out["M10"] = pd / days if days > 0 else None
    w0 = y - timedelta(days=6)
    out["M11"] = one(f"""select count(*) from (select user_id from daily_watch where user_id in {U} and day between :w0 and :y
                         group by user_id having sum(seconds) >= :ns) t""", w0=w0, y=y, ns=s.dashboard_north_s) if w0 >= rec else None
    out["M17"] = one(f"select count(*) from jobs where owner_id in {U} and {D('created_at')}", a=a, y=y)
    t = prices.table(db)
    usd = 0.0
    no_price = 0
    for r in db.execute(text(f"""select operation, protocol, endpoint_host, model, tokens_in, tokens_out, audio_ms, created_at from usage_records
                                 where operation in ('translate', 'asr') and outcome = 'ok' and owner_id in {U} and {D('created_at')}"""),
                        {"tz": s.stats_timezone, "plat": "usr_platform", "a": a, "y": y}).mappings():
        if r["protocol"] in t.self_hosted or not pricing.source_of(t, r["operation"], r["endpoint_host"], r["model"]):
            no_price += 1
            continue
        usd += pricing.cost_usd(pricing.price_at(t, r["operation"], r["endpoint_host"], r["model"], r["created_at"]), r["tokens_in"], r["tokens_out"], r["audio_ms"])
    out["M27"] = usd  # 只算已确认收费（PLAN-015-v1-A3b 改写；以前含结果不确定的 unknown）
    out["M27_no_price"] = no_price
    out["M31"] = one("select count(distinct video_id) from subtitle_versions where (created_at at time zone :tz)::date <= :y", y=y)
    print(json.dumps(out))
`;
const expectFor = (n) => JSON.parse(H.pyRun(['-c', EXPECT_PY, String(n)]));

// 与后台网站 dashboard/format.ts 的写法相同（中文）
const money = (v) => (v > 0 && v < 0.01 ? `$${Number(v.toPrecision(2))}` : `$${v.toFixed(2)}`);
const fmt = (id, v) => (id === 'M10' ? Number(v.toFixed(1)).toLocaleString('zh-CN') : id === 'M27' ? money(v) : Number(v).toLocaleString('zh-CN'));

async function compare(a, n) {
  const exp = expectFor(n);
  const asOf = await a.locator('[data-asof]').innerText();
  if (!asOf.includes(exp.yesterday)) throw new Error(`页面写的截止日“${asOf}”不是开发库的昨天 ${exp.yesterday}`);
  const rows = [];
  for (const id of IDS) {
    // M10 首屏有两块：周活（近 7 天）与日活（平均），这里比日活
    const tile = id === 'M10' ? a.locator('.tiles .tile[data-metric="M10"]').filter({ hasText: AZH['d.mode.dau'] }) : a.locator(`.tiles .tile[data-metric="${id}"]`);
    const st = await tile.getAttribute('data-st');
    const shown = await tile.locator('.val').evaluate((e) => (e.firstChild?.textContent ?? '').trim());
    const want = exp[id] == null ? null : fmt(id, exp[id]);
    const ok = want == null ? ['none', 'na', 'wait'].includes(st) : shown === want;
    rows.push({ id, page: shown, st, db: exp[id], want: want ?? '算不出（— / 无数据）', ok });
  }
  rec[`d${n}`] = { range: `${exp.from} – ${exp.yesterday}`, recStart: exp.rec, m27NoPrice: exp.M27_no_price, rows };
  const bad = rows.filter((r) => !r.ok);
  if (bad.length) throw new Error(`最近 ${n} 天不一致：${bad.map((r) => `${r.id} 页面 ${r.page} / 开发库 ${r.want}`).join('；')}`);
  step(`最近 ${n} 天（${exp.from} – ${exp.yesterday}）：${rows.map((r) => `${r.id}=${r.page}`).join('，')}，与开发库一致`);
}

let browser;
try {
  const problem = H.envProblem();
  if (problem) throw new Error(problem);
  cleanup(); // 上次中断留下的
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

  // ① ② 默认最近 30 天
  await a.locator('.tiles .tile[data-metric="M1"]').waitFor({ timeout: 30000 });
  await shot(a, 'd30');
  await compare(a, 30);

  // 切到最近 90 天
  const resp = a.waitForResponse((r) => r.url().includes('/admin/dashboard?days=90') && r.ok(), { timeout: 30000 });
  await a.click('button[data-range="90"]');
  await resp;
  await a.waitForFunction(() => document.querySelector('button[data-range="90"]')?.getAttribute('aria-pressed') === 'true');
  await a.waitForTimeout(500);
  await shot(a, 'd90');
  await compare(a, 90);

  // ③ M17 详情页
  await a.locator('.tiles .tile[data-metric="M17"]').click();
  await a.waitForURL(/\/dashboard\/M17/);
  await a.locator('.page-head h1').waitFor();
  await a.waitForTimeout(1500);
  await shot(a, 'm17');
  step(`打开 M17 详情页：${a.url().replace(ADMIN, '')}`);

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
    rec.cleanup = `已删除 ${SUP} 及其登录 / 锁定记录；没有改业务数据；后台操作记录按只追加保留`;
  } catch (e) {
    rec.cleanup = `清理失败：${String(e?.message ?? e).slice(0, 200)}`;
    rec.result = STATUS.FAIL;
  }
  save();
  console.log(`${rec.result}，结果已写入 ${OUT}`);
}
