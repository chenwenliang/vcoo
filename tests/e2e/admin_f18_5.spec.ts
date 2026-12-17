/**
 * F18.5 用量与费用（PLAN-010-v1-F18.5）：已确认原型 PROTO-002-v3 的 A8，改为对真实后台网站。
 * 原型 check.mjs 用量与费用的检查（按天 / 用户 / 模型汇总；改价格来源变“手动”；获取最新价格的对比表、为 0 不能勾选、部分失败、全部失败）逐项对应到下面，
 * 另加 Plan 确认的：编辑从今天起（Q1）、改汇率（Q2）、新增 / 删除价格（Q3）、官网上没找到（Q4）、两人同时改、断网保留、改价格后用户网站“用了多少”按新价。
 * 独立测试服务（scripts/e2e.sh：管理后台 8820、用户网站 8810、API 8800、数据库 vco_e2e，模拟模型）。
 * “获取最新价格”读的是本文件在 8830 上提供的本机页面（内容是 2026-10-22 保存的官网样本 services/backend/tests/fixtures/price_pages），不访问真实官网；
 * 用量记录直接写入测试数据库（模拟数据）。测试库的价格表在开始前存一份、结束后原样放回（f10_9.spec.ts 等按价格表算费用）。
 * 已排定新价格的日期在数据库和本机页面上都挪到 NEXT_START（2099-01-01），跑完随价格表放回（ISS-252）。
 */
import { expect, test, type Browser, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { BASE, captchaAnswer, passwordLogin } from './helpers/auth';

const ADMIN = 'http://127.0.0.1:8820';
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EVIDENCE = path.resolve(ROOT, process.env.VCO_EVIDENCE_DIR ?? '.dev-logs/e2e/evidence', 'admin_f18_5');
fs.mkdirSync(EVIDENCE, { recursive: true });
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
const SUPER_PW = 'Admin-pass1';
const apack = (l: string): Record<string, string> => JSON.parse(fs.readFileSync(path.join(ROOT, `apps/admin/src/i18n/${l}.json`), 'utf8'));
const A = { zh: apack('zh'), en: apack('en') };
const T = (k: string, v: Record<string, string | number> = {}) => Object.entries(v).reduce((s, [n, x]) => s.split(`{${n}}`).join(String(x)), A.zh[k]);
const sql = (q: string) => execFileSync('psql', [DB, '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' }).trim();
const RAW_KEY = /\b(app|lang|common|nav|usage|error|audit)\.[a-zA-Z][\w.]*/g;
const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const PRICED = `e2e-p${RUN}`; // 本次新增价格的模型（走 OpenAI 官方地址）
const FREE = `e2e-f${RUN}`; // 没有价格的模型（非官方地址）
const PRICE_TABLES = ['price_providers', 'prices', 'price_periods', 'pricing_settings'];
const TODAY = new Date().toISOString().slice(0, 10); // 后端按 UTC 日期
// 已排定的新价格（ISS-252）：测试库原样导入的价格表里，下面两个模型各有一段 IMPORTED_NEXT 起的新价格，本机 Google 页面也写着
// “starting January 1, 2027”。后端只把开始日期晚于今天（UTC）的算新价格，测试服务没有办法固定今天，所以 beforeAll 把这两段在数据库里、
// serve() 在页面上一起挪到 NEXT_START（只挪日期，价格不动），跑完 afterAll 随价格表放回。两边必须一起挪：2027-01-01 前只挪一边，“获取最新价格”的
// “一致”会失败；之后只挪数据库、页面不挪就发现不了（后端只比较晚于今天的新价格，“一致”看不出页面上的新价格有没有读到，原有弱点）
const IMPORTED_NEXT = '2027-01-01';
const NEXT_START = '2099-01-01';
const NEXT_MODELS = "'gemini-3.8-flash', 'gemini-3.6-flash'";
const longDate = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' }); // January 1, 2027

// ---------------- 本机官网页面（8830） ----------------

const PAGES = path.join(ROOT, 'services/backend/tests/fixtures/price_pages');
const page0 = (n: string) => zlib.gunzipSync(fs.readFileSync(path.join(PAGES, `${n}.html.gz`))).toString('utf8');
const fake = { edits: {} as Record<string, [string, string][]>, status: {} as Record<string, number> };
let server: http.Server;

function serve() {
  server = http.createServer((req, res) => {
    const name = (req.url ?? '').replace(/^\//, '');
    if (!['openai', 'google', 'anthropic', 'groq'].includes(name)) return void res.writeHead(404).end();
    if (fake.status[name]) return void res.writeHead(fake.status[name]).end();
    let body = page0(name);
    if (name === 'google') {
      // 已排定新价格的日期跟数据库一起挪（ISS-252）：全部替换；换完不能再有读法认得出的 IMPORTED_NEXT 那一年的日期
      if (!body.includes(longDate(IMPORTED_NEXT))) throw new Error(`样本里没有：${longDate(IMPORTED_NEXT)}`);
      body = body.replaceAll(longDate(IMPORTED_NEXT), longDate(NEXT_START));
      if (new RegExp(`[A-Z][a-z]+ \\d{1,2}, ${IMPORTED_NEXT.slice(0, 4)}`).test(body)) throw new Error(`样本里还有 ${IMPORTED_NEXT.slice(0, 4)} 年的日期`);
    }
    for (const [a, b] of fake.edits[name] ?? []) {
      const [x, y] = body.includes(a) ? [a, b] : [a.replaceAll('"', '&quot;'), b.replaceAll('"', '&quot;')]; // OpenAI 组件数据里的引号是 &quot;
      if (!body.includes(x)) throw new Error(`样本里没有：${a}`);
      body = body.replace(x, y);
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(body);
  });
  return new Promise<void>((ok) => server.listen(8830, '127.0.0.1', ok));
}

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
  await p.goto(`${ADMIN}/usage`);
  await expect(p.locator('.page-head h1')).toHaveText((opts.lang === 'en' ? A.en : A.zh)['usage.title']);
  return { p, errs };
}

const report = (p: Page, q: string) => p.evaluate(async (s) => (await (await fetch(`/api/v1/admin/usage/report?${s}`, { credentials: 'include' })).json()), q);
const prow = (p: Page, model: string) => p.locator(`tr[data-price="${model}"]`);
const audits = (action: string, label: string) => Number(sql(`select count(*) from admin_audit_log where action = '${action}' and target_label like '%${label}%'`));

async function pricesTab(p: Page) {
  await p.click('[data-utab="prices"]');
  await expect(p.locator('[data-provider]')).toHaveCount(4);
}

async function layout(p: Page) {
  return p.evaluate((re) => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, raw: document.body.innerText.match(new RegExp(re, 'g')) ?? [] }), RAW_KEY.source);
}

/** 一个用户与几条今天的用量记录（模拟数据）。 */
function seedUsage(email: string, rows: [string, string, string, number | null, number | null, number | null][]): string {
  const uid = `usr_f185${RUN}${Math.floor(Math.random() * 1e6)}`;
  const v = (x: number | null) => (x === null ? 'null' : String(x));
  const q = [`insert into users (id, email) values ('${uid}', '${email}')`];
  for (const [op, model, host, tin, tout, ms] of rows) q.push(`insert into usage_records (owner_id, protocol, model, endpoint_host, operation, tokens_in, tokens_out, audio_ms, outcome) values ('${uid}', 'openai_compatible', '${model}', '${host}', '${op}', ${v(tin)}, ${v(tout)}, ${v(ms)}, 'ok')`);
  sql(`begin; ${q.join('; ')}; commit;`);
  return uid;
}

let snapshot: Record<string, string> = {};

test.describe.serial('F18.5 用量与费用', () => {
  test.beforeAll(async () => {
    sql('truncate admin_audit_log, admin_sessions, admin_login_failures, admin_user_roles, admin_users, admin_roles restart identity cascade');
    sql('delete from rate_limits');
    execFileSync('sh', [path.join(ROOT, 'scripts/e2e-stack.sh'), 'restart-api'], { stdio: 'ignore' });
    for (const t of PRICE_TABLES) snapshot[t] = sql(`select coalesce(json_agg(t), '[]') from ${t} t`);
    // 测试库经过迁移，是原样导入的价格表；不是 33 个 = 上次运行被强行中断、没来得及放回。恢复办法：只对测试库 vco_e2e 重做这一步迁移
    // （一定要带上数据库地址，否则会作用在开发库 vco 上）：
    //   cd services/backend && VCO_DATABASE_URL=postgresql+psycopg://vco:vco-dev-only@127.0.0.1:5432/vco_e2e .venv/bin/alembic downgrade f9b1d3e5a7c2
    //   cd services/backend && VCO_DATABASE_URL=postgresql+psycopg://vco:vco-dev-only@127.0.0.1:5432/vco_e2e .venv/bin/alembic upgrade head
    expect(JSON.parse(snapshot.prices), '测试库价格表不是原样的 33 个（见上方注释的恢复办法）').toHaveLength(33);
    expect(JSON.parse(snapshot.price_periods).every((x: { source: string }) => x.source === 'official')).toBe(true);
    await serve();
    // 已排定的新价格挪到 NEXT_START（ISS-252，见文件开头）。先核对这两段仍是导入的日期
    const starts = sql(`select string_agg(pp.start::text, ',' order by pp.start) from price_periods pp join prices pr on pr.id = pp.price_id where pr.model in (${NEXT_MODELS}) and pp.start is not null`);
    // 原样导入的价格表里有开始日期的只有这 2 段；多出来的 = 中断前“获取最新价格”或“编辑价格”已保存过，只改 2 行不够（独立审查低-3）
    const dated = sql('select count(*) from price_periods where start is not null');
    if (starts === `${NEXT_START},${NEXT_START}` && dated === '2')
      throw new Error(
        `测试库里这两段已排定新价格的开始日期是 ${NEXT_START}：上次运行挪完日期后被中断、没有放回。恢复办法（只改这 2 行，一定要带上测试库 vco_e2e 的地址）：\n` +
          `  psql ${DB} -c "update price_periods pp set start = '${IMPORTED_NEXT}' from prices pr where pr.id = pp.price_id and pr.model in (${NEXT_MODELS}) and pp.start = '${NEXT_START}'"`,
      );
    if (starts !== `${IMPORTED_NEXT},${IMPORTED_NEXT}`) throw new Error(`测试库里这两段已排定新价格的开始日期不是导入的 ${IMPORTED_NEXT}，或者价格表还有别的残留（实际：${starts}；有开始日期的价格段 ${dated} 段，原样导入的是 2 段）。上方注释的恢复办法会大面积回退测试库（ISS-253），用之前先问用户`);
    expect(sql(`with u as (update price_periods pp set start = '${NEXT_START}' from prices pr where pr.id = pp.price_id and pr.model in (${NEXT_MODELS}) and pp.start = '${IMPORTED_NEXT}' returning 1) select count(*) from u`)).toBe('2');
  });

  test.afterAll(async () => {
    const restore = PRICE_TABLES.map((t) => `insert into ${t} select * from json_populate_recordset(null::${t}, '${snapshot[t].replaceAll("'", "''")}')`);
    sql(`begin; truncate ${PRICE_TABLES.join(', ')} cascade; ${restore.join('; ')}; select setval(pg_get_serial_sequence('price_periods', 'id'), (select max(id) from price_periods)); commit;`);
    await new Promise((ok) => server.close(ok));
  });

  test('A8 用量汇总：三种汇总方式、三种范围、合计、没有价格', async ({ browser }) => {
    const email = `e2e-f185-${RUN}@example.com`;
    seedUsage(email, [
      ['translate', FREE, 'llm.example.com', 700, 500, null],
      ['translate', FREE, 'llm.example.com', 300, 100, null],
      ['translate', 'gpt-5.4-mini', 'api.openai.com', 1_000_000, 100_000, null],
      ['asr', 'whisper-1', 'api.openai.com', null, null, 90_000],
    ]);
    const { p, errs } = await adminPage(browser);
    await expect(p.locator('[data-urange="30"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(p.locator('[data-uby="day"]')).toHaveAttribute('aria-pressed', 'true');
    // 按天：30 天每天一行 + 合计；合计与接口一致
    await expect(p.locator('#usage-table tbody tr')).toHaveCount(31);
    const day = await report(p, 'days=30&by=day');
    const totalRow = p.locator('#usage-table tr.total td');
    await expect(totalRow.nth(1)).toHaveText(day.total.calls.toLocaleString('zh-CN'));
    await expect(totalRow.nth(5)).toHaveText(`$${day.total.usd.toFixed(2)}${day.total.has_unpriced ? ' *' : ''}`);
    await expect(p.locator('#usage-note')).toContainText(T('usage.noPriceNote'));
    await expect(p.locator('#usage-note')).toContainText('6.6927');
    await p.click('[data-urange="7"]');
    await expect(p.locator('#usage-table tbody tr')).toHaveCount(8);
    await p.click('[data-urange="90"]');
    await expect(p.locator('#usage-table tbody tr')).toHaveCount(91);
    // 按用户：按调用次数排、每页 15 人（后端 admin_usage.py USER_PAGE_SIZE）。测试库里不管有没有以前留下的用户（全新库上只有这一项建的 1 人），
    // 先补 15 个有用量的人（每人 1 条今天的已收费翻译记录），保证最近 90 天有用量的人超过一页（ISS-250）；再给这个用户补成调用最多的人，排第一页第一行
    const padIds = Array.from({ length: 15 }, (_, k) => `usr_f185pad${RUN}_${k + 1}`);
    sql(`begin; ${padIds.map((id, k) => `insert into users (id, email) values ('${id}', 'e2e-f185pad${k + 1}-${RUN}@example.com'); insert into usage_records (owner_id, protocol, model, endpoint_host, operation, tokens_in, tokens_out, outcome) values ('${id}', 'openai_compatible', 'gpt-5.4-mini', 'api.openai.com', 'translate', 1, 1, 'ok')`).join('; ')}; commit;`);
    const top = Number(sql("select coalesce(max(c), 0) from (select count(*) c from usage_records where created_at > now() - interval '90 days' and operation in ('translate', 'asr') and outcome = 'ok' group by owner_id) x"));
    sql(`insert into usage_records (owner_id, protocol, model, endpoint_host, operation, tokens_in, tokens_out, outcome) select id, 'openai_compatible', 'gpt-5.4-mini', 'api.openai.com', 'translate', 1, 1, 'ok' from users, generate_series(1, ${top + 1}) where email = '${email}'`);
    await p.click('[data-uby="day"]');
    await p.click('[data-uby="user"]');
    const urow = p.locator(`tr[data-row="${email}"] td`);
    await expect(p.locator('#usage-table tbody tr').nth(1)).toHaveAttribute('data-row', email);
    await expect(p.locator('#usage-table tbody tr')).toHaveCount(16); // 合计 + 15 人
    await expect(urow.nth(1)).toHaveText(String(4 + top + 1));
    // 三方核对（测试规范第 3 节，ISS-250）：接口——超过一页、这一页正好 15 人、第一个是这个用户；数据库——最近 90 天有用量的人至少 16 个，补的 15 人各 1 条
    const byUser = await report(p, 'days=90&by=user');
    expect(byUser.pages).toBeGreaterThanOrEqual(2);
    expect(byUser.rows).toHaveLength(15);
    expect(byUser.rows[0].label).toBe(email);
    expect(byUser.rows[0].calls).toBe(4 + top + 1);
    const people = Number(sql("select count(distinct owner_id) from usage_records where created_at > now() - interval '90 days' and operation in ('translate', 'asr') and outcome = 'ok'"));
    expect(people).toBeGreaterThanOrEqual(16);
    const padded = sql(`select count(*) || '/' || count(distinct owner_id) from usage_records where owner_id in (${padIds.map((id) => `'${id}'`).join(', ')})`);
    expect(padded).toBe('15/15');
    fs.writeFileSync(path.join(EVIDENCE, 'a8-by-user.json'), JSON.stringify({ run: RUN, top, api: { pages: byUser.pages, row_count: byUser.row_count, rows: byUser.rows.length, first: byUser.rows[0].label, first_calls: byUser.rows[0].calls }, db: { people_90d: people, padded } }, null, 2));
    // 按模型：没有价格的模型显示“没有价格”，有价格的写服务商
    await p.click('[data-uby="model"]');
    const free = p.locator(`tr[data-row="${FREE}"] td`);
    await expect(free.nth(1)).toHaveText('2');
    await expect(free.nth(2)).toHaveText('1,000');
    await expect(free.nth(4)).toHaveText('—'); // 翻译没有声音时长
    await expect(free.nth(5).locator('.badge')).toHaveText(T('usage.noPrice'));
    await expect(free.first()).toContainText('llm.example.com'); // 没有价格的那一行写地址域名（审查低-7）
    await expect(p.locator('tr[data-row="gpt-5.4-mini"] td').first()).toContainText('OpenAI');
    await expect(p.locator('tr[data-row="whisper-1"] td').nth(2)).toHaveText('—'); // 识别没有 token
    await p.screenshot({ path: path.join(EVIDENCE, '01-report-by-model.png'), fullPage: true });
    expect(errs).toEqual([]);
    await p.context().close();
  });

  test('A3b 费用分三类：用量汇总两列与说明、用户管理 † 与详情（PLAN-015-v1-A3b，原型 PROTO-002-v6）', async ({ browser }) => {
    const email = `e2e-a3b-${RUN}@example.com`;
    const uid = seedUsage(email, [['translate', 'gpt-5.4-mini', 'api.openai.com', 1_000_000, 100_000, null]]);
    const rec = (op: string, model: string, host: string, tin: string, ms: string, outcome: string) =>
      `insert into usage_records (owner_id, protocol, model, endpoint_host, operation, tokens_in, tokens_out, audio_ms, outcome) values ('${uid}', 'openai_compatible', '${model}', '${host}', '${op}', ${tin}, ${tin}, ${ms}, '${outcome}')`;
    sql(`begin; ${[
      rec('asr', 'whisper-1', 'api.openai.com', 'null', '30000', 'unknown'), // 可能收费，有金额
      rec('translate', 'gpt-5.4-mini', 'api.openai.com', 'null', 'null', 'unknown'), // 可能收费，用量不明
      rec('translate', 'gpt-5.4-mini', 'api.openai.com', '99', 'null', 'error'), // 未收费
      rec('capability_test', 'gpt-5.4-mini', 'api.openai.com', '9', 'null', 'unknown'), // 测试连接：都不算
    ].join('; ')}; commit;`);
    const { p, errs } = await adminPage(browser, { width: 1024 });
    // 用量汇总：列名、两列、三类说明
    await expect(p.locator('#usage-table thead th')).toHaveText([T('usage.colKey'), T('usage.colCalls'), T('usage.colTokIn'), T('usage.colTokOut'), T('usage.colAudio'), T('usage.colCost'), T('usage.colCny'), T('usage.colMaybe'), T('usage.colFree')]);
    await expect(p.locator('#usage-kinds')).toHaveText(T('usage.kindsNote'));
    for (const by of ['day', 'user', 'model'] as const) {
      await p.click(`[data-uby="${by}"]`);
      const r = await report(p, `days=30&by=${by}`);
      const tot = p.locator('#usage-table tr.total');
      await expect(tot.locator('[data-maybe]')).toHaveAttribute('data-maybe', String(r.total.maybe.calls));
      await expect(tot.locator('[data-free]')).toHaveText(r.total.free.toLocaleString('zh-CN'));
      if (by !== 'user') { // 按用户有翻页，只比按天、按模型：各行相加 = 合计
        expect(r.rows.reduce((a: number, x: { maybe: { calls: number } }) => a + x.maybe.calls, 0)).toBe(r.total.maybe.calls);
        expect(r.rows.reduce((a: number, x: { free: number }) => a + x.free, 0)).toBe(r.total.free);
      }
      const lay = await layout(p);
      expect(lay.sw - lay.cw, `1024 宽不超出（${by}）`).toBeLessThanOrEqual(1);
      // 日期文字只占一行（这一行可能因为“可能收费”一格分行而变高，所以数文字的行数，不看格子高度）
      const dateWrap = await p.$$eval('#usage-table td.mono', (e) => e.some((x) => { const r = document.createRange(); r.selectNodeContents(x); return new Set([...r.getClientRects()].map((b) => Math.round(b.top))).size > 1; }));
      expect(dateWrap, '日期不折行').toBe(false);
    }
    await p.click('[data-uby="user"]');
    const top = Number(sql("select coalesce(max(c), 0) from (select count(*) c from usage_records where created_at > now() - interval '30 days' and operation in ('translate', 'asr') and outcome = 'ok' group by owner_id) x"));
    sql(`insert into usage_records (owner_id, protocol, model, endpoint_host, operation, tokens_in, tokens_out, outcome) select '${uid}', 'openai_compatible', 'gpt-5.4-mini', 'api.openai.com', 'translate', 1, 1, 'ok' from generate_series(1, ${top + 1})`);
    await p.click('[data-uby="day"]');
    await p.click('[data-uby="user"]');
    const urow = p.locator(`tr[data-row="${email}"]`);
    const ur = (await report(p, 'days=30&by=user')).rows.find((x: { label: string }) => x.label === email);
    expect([ur.maybe.calls, ur.maybe.no_usage, ur.maybe.no_price, ur.free]).toEqual([2, 1, 0, 1]);
    const mcell = urow.locator('[data-maybe]');
    await expect(mcell).toContainText(T('fee.n', { n: 2 }));
    await expect(mcell.locator('.fee-sub')).toHaveText([T('fee.amt', { v: `$${Number(ur.maybe.usd.toPrecision(2))}` }), T('fee.cantK', { k: 1 })]);
    await expect(urow.locator('[data-free]')).toHaveText('1');
    await p.screenshot({ path: path.join(EVIDENCE, 'a3b-report-1024.png'), fullPage: true });
    // 用户管理：列表 †、表下说明；详情三类次数与“可能收费”一行
    await p.goto(`${ADMIN}/users`);
    await p.fill('#u-q', email);
    const row = p.locator(`tr[data-user="${email}"]`);
    await expect(row.locator('[data-mark]')).toHaveText('†');
    await expect(row.locator('[data-mark]')).toHaveAttribute('title', T('users.maybeNote'));
    await expect(p.locator('#u-maybe-note')).toHaveText(`† ${T('users.maybeNote')}`);
    await row.locator('[data-u]').click();
    const d = p.locator('dialog#drawer');
    const env = await p.evaluate(async (id) => (await (await fetch(`/api/v1/admin/users/${id}`, { credentials: 'include' })).json()), uid);
    const mu = env.user.month_maybe.usd;
    await expect(d.locator('[data-calls]')).toHaveText(T('users.callsSplit', { a: env.user.month_calls, b: 2, c: 1 }));
    const amt = (v: number) => (v > 0 && v < 0.01 ? Number(v.toPrecision(2)) : v.toFixed(2));
    await expect(d.locator('[data-maybe]')).toContainText(`${T('fee.n', { n: 2 })} · ${T('fee.amtCny', { u: `$${amt(mu)}`, c: `¥${amt(mu * env.usd_to_cny)}` })}${T('fee.cantPart', { k: 1 })}`);
    await expect(d.locator('[data-maybe]')).toContainText(T('users.dMaybeNote'));
    await p.screenshot({ path: path.join(EVIDENCE, 'a3b-user-detail.png') });
    expect(errs).toEqual([]);
    await p.context().close();
  });

  test('A8 价格表：按导入内容显示，汇率、来源、更新时间、已排定的新价格', async ({ browser }) => {
    const { p, errs } = await adminPage(browser);
    await pricesTab(p);
    await expect(p.locator('#p-rate')).toHaveText(T('usage.rate', { r: 6.6927, d: '2026-10-14' }));
    await expect(p.locator('tr[data-price]')).toHaveCount(33);
    const mini = prow(p, 'gpt-5.4-mini').locator('td');
    await expect(mini.nth(1)).toHaveText('$0.75');
    await expect(mini.nth(2)).toHaveText('$4.5');
    await expect(mini.nth(4)).toHaveText(T('usage.src.official'));
    await expect(mini.nth(5)).toHaveText('2026-10-18');
    await expect(prow(p, 'gemini-3.8-flash').locator('.sub-note')).toHaveText(T('usage.next', { d: NEXT_START, i: '$1.5', o: '$7.5' }));
    await expect(prow(p, 'whisper-large-v3-turbo').locator('td').nth(3)).toHaveText('$0.000666667');
    await expect(p.locator('[data-provider="OpenAI"] h2 a')).toHaveAttribute('href', 'https://developers.openai.com/api/docs/pricing');
    await p.screenshot({ path: path.join(EVIDENCE, '02-prices.png'), fullPage: true });
    expect(errs).toEqual([]);
    await p.context().close();
  });

  test('A8 获取最新价格：一致、有变化（勾选保存）、为 0 不能勾、部分失败、官网上没找到、全部失败', async ({ browser }) => {
    const { p, errs } = await adminPage(browser);
    await pricesTab(p);
    // 一致
    await p.click('#p-fetch');
    await expect(p.locator('#fetch-none')).toHaveText(T('usage.fetchNone'));
    await expect(p.locator('#dlg-ok')).toHaveCount(0);
    await p.keyboard.press('Escape');
    await expect(p.locator('#dlg')).toHaveCount(0);
    await expect(p.locator('#p-fetch')).toBeFocused();
    // 一家没读到、其余一致：写“其余服务商…一致”（审查低-6）
    fake.status.groq = 500;
    await p.click('#p-fetch');
    await expect(p.locator('#fetch-none')).toHaveText(T('usage.fetchNoneRest'));
    await expect(p.locator('#dlg [data-failed="Groq"]')).toBeVisible();
    await p.keyboard.press('Escape');
    fake.status = {};
    // 有变化 + 异常 + 部分失败 + 没找到
    fake.edits.openai = [
      ['[0,"gpt-4o-mini"],[0,0.15],[0,0.075],[0,0.6]', '[0,"gpt-4o-mini"],[0,0.2],[0,0.075],[0,0.8]'],
      ['[0,"gpt-4-0613"],[0,30]', '[0,"gpt-4-0613"],[0,0]'],
    ];
    fake.edits.anthropic = [['Claude Opus 4.7', 'Claude Opus X']];
    fake.status.groq = 500;
    await p.click('#p-fetch');
    await expect(p.locator('#dlg [data-fetch]')).toHaveCount(2);
    await expect(p.locator('#dlg [data-failed="Groq"]')).toHaveText(T('usage.fetchFailOne', { p: 'Groq' }));
    await expect(p.locator('#fetch-notfound')).toHaveText(T('usage.notFound', { m: 'Anthropic · claude-opus-4-7' }));
    const odd = p.locator('#dlg [data-fetch="gpt-4"]');
    await expect(odd.locator('input')).toBeDisabled();
    await expect(odd.locator('input')).not.toBeChecked();
    await expect(odd.locator('.flag')).toHaveText(T('usage.fetchOdd'));
    const chg = p.locator('#dlg [data-fetch="gpt-4o-mini"]');
    await expect(chg.locator('input')).toBeChecked();
    await expect(chg.locator('td').nth(2)).toHaveText('$0.15 / $0.6');
    await expect(chg.locator('td').nth(3)).toHaveText('$0.2 / $0.8');
    await expect(p.locator('#dlg-ok')).toHaveText(T('usage.fetchSave', { n: 1 }));
    await p.screenshot({ path: path.join(EVIDENCE, '03-fetch-compare.png') });
    await chg.locator('input').uncheck();
    await expect(p.locator('#dlg-ok')).toBeDisabled();
    await chg.locator('input').check();
    await p.click('#dlg-ok');
    await expect(p.locator('#toast')).toHaveText(T('usage.fetchSaved', { n: 1 }));
    await expect(prow(p, 'gpt-4o-mini').locator('td').nth(1)).toHaveText('$0.2');
    await expect(prow(p, 'gpt-4o-mini').locator('td').nth(4)).toHaveText(T('usage.src.official'));
    await expect(prow(p, 'gpt-4').locator('td').nth(1)).toHaveText('$30'); // 异常的没保存
    expect(sql(`select start from price_periods pp join prices pr on pr.id = pp.price_id where pr.model = 'gpt-4o-mini' and pp.start is not null`)).toBe(TODAY); // 从今天起（Q1）
    expect(audits('price_fetch', 'OpenAI / gpt-4o-mini')).toBe(1);
    // 全部失败
    for (const n of ['openai', 'google', 'anthropic', 'groq']) fake.status[n] = 503;
    await p.click('#p-fetch');
    await expect(p.locator('#dlg .notice')).toHaveText(T('usage.fetchFailAll'));
    await p.keyboard.press('Escape');
    fake.status = {};
    fake.edits = {};
    expect(errs).toEqual([]);
    await p.context().close();
  });

  test('A8 编辑价格：错误输入、保存后来源“手动”从今天起；用户网站“用了多少”按新价', async ({ browser }) => {
    const { p, errs } = await adminPage(browser);
    await pricesTab(p);
    await prow(p, 'gpt-4-turbo').locator('[data-pedit]').click();
    await expect(p.locator('#pr-usd_in')).toBeFocused();
    await expect(p.locator('#pr-usd_in')).toHaveValue('10');
    await expect(p.locator('#pr-note')).toHaveText(T('usage.fromToday'));
    await p.fill('#pr-usd_in', '-1');
    await p.fill('#pr-usd_out', 'abc');
    await p.click('#dlg-ok');
    await expect(p.locator('#pr-usd_in-err')).toHaveText(T('usage.errPrice'));
    await expect(p.locator('#pr-usd_out-err')).toHaveText(T('usage.errPrice'));
    await expect(p.locator('#pr-usd_in')).toBeFocused();
    await p.fill('#pr-usd_in', '12');
    await p.fill('#pr-usd_out', '34');
    await p.click('#dlg-ok');
    await expect(p.locator('#toast')).toHaveText(T('usage.priceSaved'));
    const cells = prow(p, 'gpt-4-turbo').locator('td');
    await expect(cells.nth(1)).toHaveText('$12');
    await expect(cells.nth(4).locator('.badge')).toHaveText(T('usage.src.manual'));
    expect(audits('price_save', 'OpenAI / gpt-4-turbo')).toBe(1);
    // 已排定的新价格一起改（日期不改）
    await prow(p, 'gemini-3.6-flash').locator('[data-pedit]').click();
    await expect(p.locator('#dlg h3')).toHaveText(T('usage.fNextHead', { d: NEXT_START }));
    await p.fill('#nx-usd_in', '1.6');
    await p.click('#dlg-ok');
    await expect(prow(p, 'gemini-3.6-flash').locator('.sub-note')).toHaveText(T('usage.next', { d: NEXT_START, i: '$1.6', o: '$7.5' }));
    // 识别价格：每次最少按几秒（审查低-8），预填现在的 10 秒；填错提示
    await prow(p, 'whisper-large-v3-turbo').locator('[data-pedit]').click();
    await expect(p.locator('#pr-usd_minute')).toHaveValue('0.000666667');
    await expect(p.locator('#pr-min_seconds')).toHaveValue('10');
    await p.fill('#pr-min_seconds', '-3');
    await p.click('#dlg-ok');
    await expect(p.locator('#pr-min_seconds-err')).toHaveText(T('usage.errMinSeconds', { n: 3600 }));
    await p.fill('#pr-min_seconds', ''); // 清空 = 0（复核低-A）
    await p.click('#dlg-ok');
    await expect(p.locator('#toast')).toHaveText(T('usage.priceSaved'));
    expect(sql(`select pp.min_seconds from price_periods pp join prices pr on pr.id = pp.price_id where pr.model = 'whisper-large-v3-turbo' and pp.start = '${TODAY}'`)).toBe('0');

    // 用户网站：今天用 gpt-4-turbo 的调用按新价
    const ctx = await browser.newContext({ locale: 'zh-CN' });
    const page = await ctx.newPage();
    sql('delete from rate_limits');
    await page.goto(`${BASE}/login?next=/library`);
    await passwordLogin(page, `e2e-f185-site-${RUN}@example.com`);
    await page.waitForURL((u) => u.pathname === '/library');
    const me = await page.evaluate(async () => (await (await fetch('/api/v1/me', { credentials: 'include' })).json()).id as string);
    const k = `${RUN}${Math.floor(Math.random() * 1e4)}`;
    const [vid, ver, tr, job, item] = ['vid', 'sub', 'trk', 'job', 'lib'].map((x) => `${x}_f185${k}`);
    sql(`begin;
      insert into videos (id, platform, platform_video_id, canonical_url, duration_ms) values ('${vid}', 'youtube', '${k.slice(-11)}', 'https://www.youtube.com/watch?v=x', 600000);
      insert into source_tracks (id, owner_id, video_id, source_type, language) values ('${tr}', '${me}', '${vid}', 'asr', 'en');
      insert into subtitle_versions (id, owner_id, video_id, source_track_id, source_language, target_language, domain_id, domain_hash, status) values ('${ver}', '${me}', '${vid}', '${tr}', 'en', 'zh-Hans', 'computing', 'h', 'partial');
      insert into jobs (id, owner_id, video_id, version_id, mode, source_policy, status, config_snapshot, idempotency_key, request_hash) values ('${job}', '${me}', '${vid}', '${ver}', 'generate', 'audio', 'partial', '{}', '${job}', 'x');
      insert into source_cues (track_id, cue_id, start_ms, end_ms, text) values ('${tr}', 'c0', 0, 3000, 'Hello.');
      insert into translated_cues (version_id, cue_id, revision, start_ms, end_ms, source_text, target_text, finalized) values ('${ver}', 'c0', 1, 0, 3000, 'Hello.', '你好。', true);
      insert into usage_records (owner_id, job_id, protocol, model, endpoint_host, operation, tokens_in, tokens_out, outcome) values ('${me}', '${job}', 'openai_compatible', 'gpt-4-turbo', 'api.openai.com', 'translate', 1000000, 0, 'ok');
      insert into library_items (id, owner_id, video_id, subtitle_version_id, title, author, duration_ms) values ('${item}', '${me}', '${vid}', '${ver}', 'Usage demo', 'Author', 600000);
      commit;`);
    await page.goto(`${BASE}/library/${item}`);
    const u = await page.evaluate(async (i) => (await (await fetch(`/api/v1/library/${i}`, { credentials: 'include' })).json()).usage, item);
    expect(u.rows[0].price.usd_in).toBe(12);
    expect(u.usd_total).toBeCloseTo(12);
    await expect(page.locator('[data-cost]')).toHaveText(`约 ¥${(12 * u.rates.CNY).toFixed(2)}`);
    await page.screenshot({ path: path.join(EVIDENCE, '04-site-usage-new-price.png') });
    await ctx.close();
    expect(errs).toEqual([]);
    await p.context().close();
  });

  test('Q3 新增价格（重复、名称格式）→ 汇总里有费用 → 删除（先确认）→ 没有价格', async ({ browser }) => {
    seedUsage(`e2e-f185-add-${RUN}@example.com`, [['translate', PRICED, 'api.openai.com', 2_000_000, 0, null]]);
    const { p, errs } = await adminPage(browser);
    await pricesTab(p);
    await p.click('#p-add');
    await expect(p.locator('#pa-provider')).toBeFocused();
    await p.fill('#pa-model', 'GPT-5.4-MINI');
    await p.fill('#pa-usd_in', '1');
    await p.fill('#pa-usd_out', '2');
    await p.click('#dlg-ok');
    await expect(p.locator('#pa-model-err')).toHaveText(T('usage.errDup'));
    await p.fill('#pa-model', 'has space');
    await p.click('#dlg-ok');
    await expect(p.locator('#pa-model-err')).toHaveText(T('usage.errModel'));
    await p.fill('#pa-model', PRICED);
    await p.click('#dlg-ok');
    await expect(p.locator('#toast')).toHaveText(T('usage.priceAdded'));
    await expect(prow(p, PRICED).locator('td').nth(1)).toHaveText('$1');
    expect(audits('price_add', PRICED)).toBe(1);
    // 汇总：这个模型有费用了
    await p.click('[data-utab="report"]');
    await p.click('[data-uby="model"]');
    await expect(p.locator(`tr[data-row="${PRICED}"] td`).nth(5)).toHaveText('$2.00');
    // 删除
    await pricesTab(p);
    await prow(p, PRICED).locator('[data-pdel]').click();
    await expect(p.locator('#dlg p').first()).toContainText(PRICED);
    await p.click('#dlg-ok');
    await expect(p.locator('#toast')).toHaveText(T('usage.priceDeleted'));
    await expect(prow(p, PRICED)).toHaveCount(0);
    expect(audits('price_delete', PRICED)).toBe(1);
    await p.click('[data-utab="report"]');
    await p.click('[data-uby="model"]');
    await expect(p.locator(`tr[data-row="${PRICED}"] td`).nth(5).locator('.badge')).toHaveText(T('usage.noPrice'));
    expect(errs).toEqual([]);
    await p.context().close();
  });

  test('Q2 改汇率：错误输入、保存后页顶与汇总说明跟着变', async ({ browser }) => {
    const { p, errs } = await adminPage(browser);
    await pricesTab(p);
    await p.click('#p-rate-edit');
    await expect(p.locator('#r-cny')).toBeFocused();
    await p.fill('#r-cny', '0');
    await p.click('#dlg-ok');
    await expect(p.locator('#r-cny-err')).toHaveText(T('usage.errRate'));
    await p.fill('#r-cny', '7.2');
    await p.fill('#r-jpy', '150');
    await p.fill('#r-date', TODAY);
    await p.click('#dlg-ok');
    await expect(p.locator('#toast')).toHaveText(T('usage.rateSaved'));
    await expect(p.locator('#p-rate')).toHaveText(T('usage.rate', { r: 7.2, d: TODAY }));
    expect(audits('rate_save', 'CNY 7.2')).toBe(1);
    await p.click('[data-utab="report"]');
    await expect(p.locator('#usage-note')).toContainText('7.2');
    expect(errs).toEqual([]);
    await p.context().close();
  });

  test('两人同时改：后保存的提示已被别人修改；断网时已填内容保留', async ({ browser }) => {
    const { p, errs } = await adminPage(browser);
    await pricesTab(p);
    await prow(p, 'gpt-4.1-nano').locator('[data-pedit]').click();
    await p.fill('#pr-usd_in', '0.11');
    sql('update pricing_settings set version = version + 1'); // 别人先保存了一次
    await p.click('#dlg-ok');
    await expect(p.locator('#dlg-err')).toHaveText(T('error.admin.conflict'));
    await expect(p.locator('#pr-usd_in')).toHaveValue('0.11');
    await p.keyboard.press('Escape');
    // 断网
    await prow(p, 'gpt-4.1-nano').locator('[data-pedit]').click();
    await p.fill('#pr-usd_in', '0.12');
    await p.route('**/api/v1/admin/prices/**', (r) => r.abort());
    await p.click('#dlg-ok');
    await expect(p.locator('#dlg-err')).toHaveText(T('common.network'));
    await expect(p.locator('#pr-usd_in')).toHaveValue('0.12');
    await p.unroute('**/api/v1/admin/prices/**');
    await p.keyboard.press('Escape');
    expect(sql("select count(*) from price_periods pp join prices pr on pr.id = pp.price_id where pr.model = 'gpt-4.1-nano'")).toBe('1');
    expect(errs).toEqual([]);
    await p.context().close();
  });

  for (const lang of ['zh', 'en'] as const)
    for (const width of [1024, 1280, 1440])
      test(`布局：${lang} ${width} 宽两个页签不横向滚动、没有漏出的文字键`, async ({ browser }) => {
        const { p, errs } = await adminPage(browser, { width, lang });
        for (const tab of ['report', 'prices']) {
          await p.click(`[data-utab="${tab}"]`);
          await expect(p.locator(tab === 'report' ? '#usage-table tr.total' : '[data-provider]').first()).toBeVisible();
          const l = await layout(p);
          expect(l.raw).toEqual([]);
          expect(l.sw).toBeLessThanOrEqual(l.cw);
        }
        if (width === 1280) await p.screenshot({ path: path.join(EVIDENCE, `05-${lang}-1280.png`), fullPage: true });
        expect(errs).toEqual([]);
        await p.context().close();
      });
});
