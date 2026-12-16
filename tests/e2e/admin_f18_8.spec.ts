/**
 * F18.8 数据看板（PLAN-010-v1-F18.8）：已确认原型 PROTO-002-v4（看板、没有数据 / 数据不够、截至昨天）与 PROTO-002-v5（点进详情页、按类型的详情页、Recharts）
 * 的检查逐项对应到真实后台网站。独立测试服务（scripts/e2e.sh：管理后台 8820、API 8800、数据库 vco_e2e，模拟模型）。
 * 数据是模拟数据：services/backend/tests/dashboard_data.py 按“数据情况”（normal / launch / few / zero）造进测试库。
 * 开始前清空测试库里与看板有关的记录（账户及其字幕、任务、用量，下载、安装、每天使用、加载、看字幕时长），只动 vco_e2e。
 */
import { expect, test, type Browser, type Page, type Route } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { captchaAnswer } from './helpers/auth';

const ADMIN = 'http://127.0.0.1:8820';
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const BACKEND = path.join(ROOT, 'services/backend');
const EVIDENCE = path.resolve(ROOT, process.env.VCO_EVIDENCE_DIR ?? '.dev-logs/e2e/evidence', 'admin_f18_8');
fs.mkdirSync(EVIDENCE, { recursive: true });
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
const SUPER_PW = 'Admin-pass1';
const apack = (l: string): Record<string, string> => JSON.parse(fs.readFileSync(path.join(ROOT, `apps/admin/src/i18n/${l}.json`), 'utf8'));
const A = { zh: apack('zh'), en: apack('en') };
const T = (k: string, v: Record<string, string | number> = {}) => Object.entries(v).reduce((s, [n, x]) => s.split(`{${n}}`).join(String(x)), A.zh[k]);
const sql = (q: string) => execFileSync('psql', [DB, '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' }).trim();
const RAW_KEY = /\b(d|m|app|common|nav|error)\.[a-zA-Z][\w.]*/g;

/** 按“数据情况”造模拟数据（会先删掉上次造的）。 */
function seed(mode: 'normal' | 'launch' | 'few' | 'zero'): { rec_start: string } {
  const out = execFileSync(path.join(BACKEND, '.venv/bin/python'), ['-m', 'tests.dashboard_data', mode], {
    cwd: BACKEND, encoding: 'utf8', env: { ...process.env, VCO_DATABASE_URL: DB.replace('postgresql://', 'postgresql+psycopg://') },
  });
  return JSON.parse(out.trim().split('\n').pop()!.replace(/'/g, '"'));
}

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

async function login(p: Page, account: string, pw: string) {
  const cap = trackCaptcha(p);
  await p.goto(`${ADMIN}/login`);
  await p.fill('#l-acc', account);
  await p.fill('#l-pw', pw);
  await p.fill('#cap', await cap());
  await p.click('#submit');
}

async function adminPage(browser: Browser, opts: { width?: number; lang?: 'zh' | 'en' } = {}) {
  const ctx = await browser.newContext({ viewport: { width: opts.width ?? 1440, height: 900 }, locale: opts.lang === 'en' ? 'en-US' : 'zh-CN' });
  const p = await ctx.newPage();
  const errs: string[] = [];
  p.on('pageerror', (e) => errs.push(e.message));
  p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errs.push(m.text()); });
  const first = sql("select must_change_password from admin_users where account = 'admin'") === 't';
  await login(p, 'admin', first ? 'admin' : SUPER_PW);
  if (first) {
    await expect(p).toHaveURL(`${ADMIN}/password`);
    await p.fill('#p-old', 'admin');
    await p.fill('#p-new', SUPER_PW);
    await p.fill('#p-new2', SUPER_PW);
    await p.click('#submit');
  }
  await expect(p).toHaveURL(`${ADMIN}/dashboard`);
  await ready(p);
  return { p, errs };
}

/** 看板或详情页读完（有“数据截至”）。 */
async function ready(p: Page) {
  await expect(p.locator('[data-asof]').first()).toBeVisible();
}

const api = (p: Page, q: string) => p.evaluate(async (s) => (await (await fetch(`/api/v1/admin/${s}`, { credentials: 'include' })).json()), q);
const tileVal = (p: Page, sel: string) => p.$eval(`${sel} .val`, (e) => (e.firstChild?.textContent ?? '').trim());

async function layout(p: Page) {
  return p.evaluate((re) => {
    const els = [...document.querySelectorAll('#main .tile, #main .chart-card, #main .filter-row, #main .dash-banner, #main .page-head')].filter((e) => (e as HTMLElement).offsetParent);
    const r = els.map((e) => ({ e, b: e.getBoundingClientRect() }));
    const touch: string[] = [];
    for (const a of r) for (const c of r) {
      if (a === c || a.e.contains(c.e) || c.e.contains(a.e)) continue;
      const hx = Math.min(a.b.right, c.b.right) - Math.max(a.b.left, c.b.left);
      if (hx <= 0 || c.b.top < a.b.top || Math.abs(c.b.top - a.b.top) < 1) continue;
      if (c.b.top - a.b.bottom < 8) touch.push(`${a.e.className.split(' ')[0]} → ${c.e.className.split(' ')[0]}`);
    }
    const body = document.querySelector('#main')?.textContent ?? '';
    return { sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, raw: body.match(new RegExp(re, 'g')) ?? [], nan: /NaN|undefined|Infinity/.test(body), touch: [...new Set(touch)] };
  }, RAW_KEY.source);
}

test.describe.serial('F18.8 数据看板', () => {
  test.beforeAll(async () => {
    sql('truncate admin_audit_log, admin_sessions, admin_login_failures, admin_user_roles, admin_users, admin_roles restart identity cascade');
    sql('delete from rate_limits');
    // 只动测试库：清掉以前各次测试留下的账户等，让“数据很少”“全是 0”这些情况在测试库里真实出现
    sql('truncate users, videos, extension_downloads, extension_installs, daily_usage, daily_loads, daily_watch, watch_reports, dashboard_cache restart identity cascade');
    execFileSync('sh', [path.join(ROOT, 'scripts/e2e-stack.sh'), 'restart-api'], { stdio: 'ignore' });
  });

  test('正常数据：看板整页、截至昨天、格子与详情页同一个数、图表（Recharts）', async ({ browser }) => {
    seed('normal');
    const { p, errs } = await adminPage(browser);
    const data = await api(p, 'dashboard?days=30');
    await expect(p.locator('[data-asof]')).toHaveText(T('d.asOf', { d: data.meta.yesterday, t: data.meta.build_at }));
    expect(data.dates[data.dates.length - 1]).toBe(data.meta.yesterday);
    expect(await p.$$eval('[data-metric]', (e) => e.length)).toBeGreaterThan(40);
    // 每个格子都能点进详情页（处理程序状态除外）；详情页“这段时间”的数 = 格子的数
    const tiles = await p.$$eval('.tiles .tile[data-metric]', (e) => e.map((x) => ({ m: (x as HTMLElement).dataset.metric!, go: (x as HTMLElement).dataset.go ?? '', st: (x as HTMLElement).dataset.st, v: (x.querySelector('.val')?.firstChild?.textContent ?? '').trim(), label: x.querySelector('.lbl')?.textContent ?? '' })));
    expect(tiles.find((x) => x.m === 'M30')?.go).toBe('');
    const bad: string[] = [];
    for (const x of tiles.filter((y) => y.go)) {
      await p.goto(`${ADMIN}${x.go}`);
      await ready(p);
      const wau = x.m === 'M10' && x.label.includes(T('d.mode.wau'));
      const v = wau ? (await p.textContent('[data-sum="wau"] .val'))!.trim() : await tileVal(p, '.tile.hero');
      if (v !== x.v) bad.push(`${x.m}: ${x.v} → ${v}`);
    }
    expect(bad, bad.join('；')).toEqual([]);
    expect(tiles.filter((y) => y.go).length).toBeGreaterThanOrEqual(25);
    // 图表：Recharts 画的活跃趋势，悬停显示这一天的数（本时段 / 上一时段），键盘逐日
    await p.goto(`${ADMIN}/dashboard`);
    await ready(p);
    const sv = p.locator('[data-metric="M10c"] .recharts-surface');
    await sv.scrollIntoViewIfNeeded();
    const box = (await sv.boundingBox())!;
    await p.mouse.move(box.x + 100, box.y + 60);
    await p.mouse.move(box.x + box.width - 60, box.y + 80, { steps: 5 });
    await expect(p.locator('[data-metric="M10c"] .chart-tip')).toContainText(T('d.seriesThis'));
    await p.mouse.move(0, 0);
    await p.locator('[data-metric="M11c"] .recharts-surface').focus();
    await p.keyboard.press('ArrowLeft');
    await expect(p.locator('[data-metric="M11c"] .chart-tip')).toContainText(T('d.seriesThis'));
    const ticks = await p.$$eval('[data-metric="M10c"] .recharts-xAxis-tick-labels .recharts-cartesian-axis-tick-value', (e) => e.map((x) => x.textContent));
    expect(ticks).toContain(data.meta.yesterday.slice(5).replace('-', '/'));
    const l = await layout(p);
    expect(l.sw).toBeLessThanOrEqual(l.cw);
    expect(l.raw).toEqual([]);
    expect(l.nan).toBe(false);
    expect(l.touch).toEqual([]);
    await p.screenshot({ path: path.join(EVIDENCE, 'dashboard-normal-zh.png'), fullPage: true });
    expect(errs).toEqual([]);
    await p.context().close();
  });

  test('筛选、时间范围、处理程序状态、首页 M28 从低到高、页脚', async ({ browser }) => {
    const { p, errs } = await adminPage(browser);
    await p.selectOption('#f-country', 'JP');
    await expect.poll(async () => tileVal(p, '.tile[data-metric="M3"]')).toBe(String((await api(p, 'dashboard?days=30&country=JP')).tiles.M3.v));
    await p.selectOption('#f-pair', 'en>ja');
    await expect(p.locator('.tile[data-metric="M3"]')).toContainText(T('d.notFiltered', { f: T('d.pair') }));
    await expect(p.locator('.tile[data-metric="M11"]')).toContainText(T('d.notFiltered', { f: T('d.pair') }));
    await p.click('#f-clear');
    await expect(p.locator('#f-country')).toHaveValue('');
    await p.click('[data-range="7"]');
    await expect(p.locator('.funnel-card [data-empty]')).toHaveText(T('d.waitRange', { n: 14 }));
    await expect(p.locator('.tile[data-metric="M13"]')).toContainText(T('d.waitRange', { n: 14 }));
    await p.click('[data-range="90"]');
    await expect(p.locator('.tile[data-metric="M1"]')).toContainText(T('d.recNote', { d: (await api(p, 'dashboard?days=90')).meta.rec_start }));
    await p.click('[data-range="30"]');
    // 处理程序：当前状态，说明按实际配置（每 5 秒、超过 30 秒）
    await expect(p.locator('[data-metric="M30"]')).toContainText(T('d.current'));
    await expect(p.locator('[data-metric="M30"]')).toContainText(T('d.workerHelp', { s: 5, d: 30 }));
    // Q19：首页 M28 按每小时成本从低到高，没有价格的放最后
    const ph = await p.$$eval('[data-metric="M28"] tbody tr td:nth-child(4)', (e) => e.map((x) => x.textContent ?? ''));
    const nums = ph.filter((x) => x.startsWith('$')).map((x) => Number(x.slice(1)));
    expect(nums.length).toBeGreaterThan(1);
    expect(nums.every((x, i) => i === 0 || x >= nums[i - 1])).toBe(true);
    await expect(p.locator('[data-dbip]')).toHaveText(T('d.dbip'));
    expect(errs).toEqual([]);
    await p.context().close();
  });

  test('后端连不上：提示稍后再试、筛选不丢、重试能显示（第五节）', async ({ browser }) => {
    const { p, errs } = await adminPage(browser);
    await p.selectOption('#f-country', 'JP');
    await ready(p);
    const down = (r: Route) => r.abort('connectionrefused');
    await p.route('**/api/v1/admin/dashboard?*', down);
    await p.click('[data-range="7"]');
    await expect(p.locator('.form-err[role="alert"]')).toBeVisible(); // 已显示的照常留着，上面写出错
    await expect(p.locator('#f-country')).toHaveValue('JP');
    await p.reload();
    await expect(p.locator('[data-load-error]')).toContainText(T('d.loadFailed'));
    await p.unroute('**/api/v1/admin/dashboard?*', down);
    await p.click(`[data-load-error] button:has-text("${T('d.retry')}")`);
    await ready(p);
    await expect(p.locator('#f-country')).toHaveValue('JP');
    await expect(p.locator('[data-range="7"]')).toHaveAttribute('aria-pressed', 'true');
    expect(errs).toEqual([]);
    await p.context().close();
  });

  test('进入详情页的四种方式、带上筛选、返回不丢', async ({ browser }) => {
    const { p, errs } = await adminPage(browser);
    await p.click('.tile[data-metric="M3"] .help-tip');
    await expect(p).toHaveURL(`${ADMIN}/dashboard`); // 点“?”不跳
    await p.mouse.move(0, 0);
    await p.click('#ds-hero');
    await p.click('.tile[data-metric="M3"] .lbl');
    await expect(p).toHaveURL(/\/dashboard\/M3\?/);
    await ready(p);
    await expect(p.locator('[data-def]')).toHaveText(T('m.M3.def'));
    await p.click('[data-back]');
    await expect(p).toHaveURL(`${ADMIN}/dashboard`);
    await ready(p);
    await p.locator('.tile[data-metric="M17"]').focus();
    await p.keyboard.press('Enter');
    await expect(p).toHaveURL(/\/dashboard\/M17\?/);
    await p.goto(`${ADMIN}/dashboard`);
    await ready(p);
    await p.selectOption('#f-country', 'JP');
    await expect(p.locator('#f-country')).toHaveValue('JP');
    await p.click('[data-metric="M20"] .card-go');
    await expect(p).toHaveURL(/\/dashboard\/M20\?.*country=JP/);
    await ready(p);
    await expect(p.locator('#m-country')).toHaveValue('JP');
    await p.click('[data-back]');
    await ready(p);
    await expect(p.locator('#f-country')).toHaveValue('JP'); // 返回后筛选还在
    await p.click('#f-clear');
    await ready(p);
    await p.locator('[data-metric="M20"] .hbar.is-link').first().click();
    await expect(p).toHaveURL(/\/dashboard\/M20\?.*hl=/);
    await ready(p);
    await expect(p.locator('[data-rank] .dim-row.selected')).toHaveCount(1); // 分布类：排行里标出这一行（第十一节）
    await p.goto(`${ADMIN}/dashboard`);
    await ready(p);
    await p.click('.funnel li:nth-child(4)');
    await expect(p).toHaveURL(/\/dashboard\/M6\?/);
    expect(errs).toEqual([]);
    await p.context().close();
  });

  test('详情页按类型：比率、数量、分布、时长、留存；粒度、维度、选中、自定日期、直接打开地址', async ({ browser }) => {
    const { p, errs } = await adminPage(browser);
    const y = (await api(p, 'dashboard?days=30')).meta.yesterday;
    // 比率（M6）：分子分母两格、超过 14 天默认按周、图下每格分子分母、分组对比不写占比、链到 M8
    await p.goto(`${ADMIN}/dashboard/M6`);
    await ready(p);
    const num = Number((await p.textContent('[data-sum="num"] .val'))!.replace(/,/g, ''));
    const den = Number((await p.textContent('[data-sum="den"] .val'))!.replace(/,/g, ''));
    expect(den).toBeGreaterThan(0);
    expect(await tileVal(p, '.tile.hero')).toBe(`${((num / den) * 100).toFixed(1)}%`);
    await expect(p.locator('[data-gran="week"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(p.locator('[data-trend-table] thead')).toContainText(T('d.num.M6'));
    expect(await p.locator('[data-groups] thead').textContent()).not.toContain(T('d.colShare'));
    await expect(p.locator('[data-see] a')).toHaveAttribute('href', /\/dashboard\/M8/);
    await p.click('[data-gran="day"]');
    await expect(p.locator('[data-trend-table] tbody tr')).toHaveCount(30);
    await p.click('[data-gran="month"]');
    await expect(p.locator('[data-gran="month"]')).toHaveAttribute('aria-pressed', 'true');
    await p.click('[data-tab="country"]');
    await expect(p.locator('[data-tab="country"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(p.locator('[data-groups] thead th').first()).toHaveText(T('d.country')); // 等新页签读完
    const before = await tileVal(p, '.tile.hero');
    await p.locator('[data-groups] .dim-row').first().click();
    await expect(p.locator('[data-chip]')).toBeVisible();
    await expect.poll(() => tileVal(p, '.tile.hero')).not.toBe(before);
    await p.locator('[data-groups] .dim-row.selected').click();
    await expect(p.locator('[data-chip]')).toHaveCount(0);
    // 自定日期：超过 366 天、开始晚于结束都不跳转；合法的照选的起止算；地址里结束日晚于昨天 → 说明
    await p.fill('#m-from', '2025-01-01');
    await p.fill('#m-to', y);
    await p.click('#m-apply');
    await expect(p.locator('#m-date-err')).toHaveText(T('d.errSpan', { n: 366 }));
    await p.fill('#m-from', y);
    await p.fill('#m-to', '2026-01-01');
    await p.click('#m-apply');
    await expect(p.locator('#m-date-err')).toHaveText(T('d.errOrder'));
    await expect(p.locator('#m-to')).toHaveAttribute('max', y);
    await p.click('[data-preset="180"]');
    await expect(p.locator('[data-preset="180"]')).toHaveAttribute('aria-pressed', 'true');
    const link = p.url();
    const hero = await tileVal(p, '.tile.hero');
    await p.goto(`${ADMIN}/dashboard/M6?from=2026-01-01&to=2099-01-01`);
    await expect(p.locator('[data-err]')).toHaveText(T('d.errTo', { d: y })); // 改回最近 30 天并说明原因
    await p.goto(link); // 地址可以直接打开（收藏、发给同事）
    await ready(p);
    expect(await tileVal(p, '.tile.hero')).toBe(hero);
    // 数量（M3）：趋势 + 构成（占比合计 100%、每行小趋势线）；不显示无关的筛选
    await p.goto(`${ADMIN}/dashboard/M3`);
    await ready(p);
    const shares = await p.$$eval('[data-compose] tbody tr td:nth-child(3)', (e) => e.reduce((a, x) => a + (parseFloat(x.textContent ?? '') || 0), 0));
    expect(Math.abs(shares - 100)).toBeLessThan(0.6);
    await expect(p.locator('#m-source')).toHaveCount(0);
    // 分布（M20）：没有合计趋势；排行合计 = 总数；源 × 目标表合计 = 排行合计；其他维度只作筛选
    await p.goto(`${ADMIN}/dashboard/M20`);
    await ready(p);
    await expect(p.locator('[data-trend]')).toHaveCount(0);
    await expect(p.locator('[data-tab]')).toHaveCount(0);
    const total = Number((await tileVal(p, '.tile.hero')).replace(/,/g, ''));
    const rank = await p.$$eval('[data-rank] tbody tr td:nth-child(2)', (e) => e.reduce((a, x) => a + Number((x.textContent ?? '').replace(/,/g, '')), 0));
    const cells = await p.$$eval('[data-matrix] td[data-cell]', (e) => e.reduce((a, x) => a + (Number((x.textContent ?? '').replace(/,/g, '')) || 0), 0));
    expect([rank, cells]).toEqual([total, total]);
    // 固定顺序（M8、M18）
    await p.goto(`${ADMIN}/dashboard/M8`);
    await ready(p);
    expect(await p.$$eval('[data-rank] tbody tr', (e) => e.map((x) => (x as HTMLElement).dataset.row))).toEqual(['notUsed', 'noModel', 'testFailed', 'genFailed']);
    // 时长（M9）：区间 4 段合计 = 人数；纵轴有单位
    await p.goto(`${ADMIN}/dashboard/M9`);
    await ready(p);
    const bins = await p.$$eval('[data-bins] tbody tr td:nth-child(2)', (e) => e.map((x) => Number(x.textContent)));
    expect(bins).toHaveLength(4);
    expect(bins.reduce((a, b) => a + b, 0)).toBe(Number(await p.textContent('[data-sum="n"] .val')));
    // M28：按模型从低到高；M14：两条线；M13：留存表第 1–8 周、只有周 / 月
    await p.goto(`${ADMIN}/dashboard/M28`);
    await ready(p);
    const mh = await p.$$eval('[data-models] tbody tr td:nth-child(2)', (e) => e.map((x) => x.textContent ?? ''));
    const mn = mh.filter((x) => x.startsWith('$')).map((x) => Number(x.slice(1)));
    expect(mn.every((x, i) => i === 0 || x >= mn[i - 1])).toBe(true);
    await p.goto(`${ADMIN}/dashboard/M14`);
    await ready(p);
    await expect(p.locator('[data-aha-table]')).toBeVisible();
    await p.goto(`${ADMIN}/dashboard/M13`);
    await ready(p);
    await expect(p.locator('[data-gran="day"]')).toHaveCount(0);
    await expect(p.locator('[data-cohort] thead th')).toHaveCount(10);
    await p.goto(`${ADMIN}/dashboard/M30`);
    await expect(p.locator('.page-head h1')).toHaveText(T('d.noMetric'));
    expect(errs).toEqual([]);
    await p.context().close();
  });

  test('32 个详情页 × 中英：无错误、不左右滚动、没有漏翻、各块之间有间距', async ({ browser }) => {
    for (const lang of ['zh', 'en'] as const) {
      const { p, errs } = await adminPage(browser, { lang });
      if (lang === 'en') {
        await p.selectOption('#a-lang', 'en');
        await ready(p);
      }
      const ids = Object.keys((await api(p, 'dashboard?days=30')).meta.defs);
      expect(ids).toHaveLength(32);
      const fails: string[] = [];
      for (const id of ids) {
        await p.goto(`${ADMIN}/dashboard/${id}`);
        await ready(p);
        const l = await layout(p);
        if (l.sw > l.cw || l.raw.length || l.nan || l.touch.length) fails.push(`${id}: ${JSON.stringify(l)}`);
        if (lang === 'zh' && ['M3', 'M6', 'M9', 'M13', 'M20', 'M22', 'M28'].includes(id)) await p.screenshot({ path: path.join(EVIDENCE, `detail-${id}-zh.png`), fullPage: true });
      }
      expect(fails, fails.join('\n')).toEqual([]);
      expect(errs).toEqual([]);
      await p.context().close();
    }
  });

  test('刚上线没有数据：顶部说明、新记录“无数据”、图表不画坐标轴、处理程序照常', async ({ browser }) => {
    const r = seed('launch');
    const { p, errs } = await adminPage(browser);
    await expect(p.locator('[data-banner]')).toHaveText(T('d.bannerLaunch', { d: r.rec_start }));
    for (const m of ['M11', 'M1', 'M2', 'M19']) await expect(p.locator(`.tile[data-metric="${m}"]`)).toHaveAttribute('data-st', 'none');
    expect(await tileVal(p, '.tile[data-metric="M1"]')).toBe(T('d.noData'));
    await expect(p.locator('.tile[data-metric="M1"]')).toContainText(T('d.recNote', { d: r.rec_start }));
    await expect(p.locator('.tile[data-metric="M3"]')).toHaveAttribute('data-st', /ok|small/); // 以前就有的照常
    await expect(p.locator('[data-metric="M10c"] .recharts-surface')).toHaveCount(0);
    await expect(p.locator('[data-metric="M10c"] [data-empty]')).toHaveText(T('d.recNote', { d: r.rec_start }));
    await expect(p.locator('[data-metric="M30"] .status-card')).toBeVisible();
    await p.goto(`${ADMIN}/dashboard/M1`);
    await ready(p);
    await expect(p.locator('.tile.hero')).toHaveAttribute('data-st', 'none');
    await expect(p.locator('[data-trend] [data-empty]')).toHaveText(T('d.recNote', { d: r.rec_start }));
    await p.screenshot({ path: path.join(EVIDENCE, 'dashboard-launch-zh.png'), fullPage: true });
    expect(errs).toEqual([]);
    await p.context().close();
  });

  test('数据很少：记录了 5 天、样本少、未满', async ({ browser }) => {
    seed('few');
    const { p, errs } = await adminPage(browser);
    await expect(p.locator('[data-banner]')).toContainText(T('d.bannerDays', { d: (await api(p, 'dashboard?days=30')).meta.rec_start, n: 5 }));
    await expect(p.locator('.tile[data-metric="M11"]')).toHaveAttribute('data-st', 'wait');
    await expect(p.locator('.tile[data-metric="M12"]')).toContainText(T('d.waitDate', { n: 30, d: '' }).split('，')[0]);
    await expect(p.locator('[data-metric="M13"] [data-empty]')).toHaveText(T('d.noCohort'));
    await expect(p.locator('[data-metric="M10c"] .rc-nodata')).toHaveCount(1); // 记录开始前一段浅灰底
    expect(await p.locator('.tile[data-st="small"]').count()).toBeGreaterThan(0);
    for (const x of await p.$$eval('.tile[data-st="small"]', (e) => e.map((t) => t.textContent ?? ''))) {
      expect(x).toMatch(/样本少（\d+ (人|次)）/);
      expect(x).not.toMatch(/▲|▼/);
    }
    await p.screenshot({ path: path.join(EVIDENCE, 'dashboard-few-zh.png'), fullPage: true });
    expect(errs).toEqual([]);
    await p.context().close();
  });

  test('全是 0：显示 0（不是“无数据”）、持平、0 线写“本时段都是 0”、漏斗不标“掉人最多”', async ({ browser }) => {
    seed('zero');
    const { p, errs } = await adminPage(browser);
    for (const m of ['M1', 'M3', 'M17']) {
      await expect(p.locator(`.tile[data-metric="${m}"]`)).toHaveAttribute('data-st', 'zero');
      expect(await tileVal(p, `.tile[data-metric="${m}"]`)).toBe('0');
    }
    await expect(p.locator('.tile[data-metric="M3"] .delta')).toContainText(T('d.flat'));
    await expect(p.locator('[data-metric="M10c"]')).toContainText(T('d.allZero'));
    await expect(p.locator('.funnel .badge')).toHaveCount(0);
    await expect(p.locator('[data-metric="M22c"] [data-empty]')).toHaveText(T('d.noGen'));
    await p.screenshot({ path: path.join(EVIDENCE, 'dashboard-zero-zh.png'), fullPage: true });
    expect(errs).toEqual([]);
    await p.context().close();
  });

  test('A3b 估算费用只算已确认收费：M27 格子、卡片、详情页另写可能收费（PLAN-015-v1-A3b，原型 PROTO-002-v6）', async ({ browser }) => {
    seed('normal');
    const { p, errs } = await adminPage(browser);
    const before = await api(p, 'dashboard?days=30');
    expect(before.tiles.M27.r.extra.maybe).toEqual({ calls: 0, usd: null, no_usage: 0, no_price: 0 }); // 造的数据里没有结果不确定的调用
    await expect(p.locator('[data-maybe-card]')).toHaveCount(0);
    // 给一个有调用的人加 3 次结果不确定的翻译（2 次有 token 数、1 次没拿到回答），都在最近 30 天、昨天以前
    const [uid, model, host] = sql("select owner_id, model, endpoint_host from usage_records where operation = 'translate' and outcome = 'ok' and endpoint_host = 'api.openai.com' and created_at < now() - interval '3 days' and created_at > now() - interval '20 days' limit 1").split('|');
    const ins = (tin: string) => `insert into usage_records (owner_id, protocol, model, endpoint_host, operation, tokens_in, tokens_out, outcome, created_at) values ('${uid}', 'openai_compatible', '${model}', '${host}', 'translate', ${tin}, ${tin === 'null' ? 'null' : 0}, 'unknown', now() - interval '3 days')`;
    sql(`begin; ${ins('1000000')}; ${ins('500000')}; ${ins('null')}; delete from dashboard_cache; commit;`);
    await p.reload();
    await ready(p);
    const after = await api(p, 'dashboard?days=30');
    expect(after.tiles.M27.v).toBeCloseTo(before.tiles.M27.v, 9); // 估算费用不变
    const mb = after.tiles.M27.r.extra.maybe;
    expect([mb.calls, mb.no_usage, mb.no_price]).toEqual([3, 1, 0]);
    expect(mb.usd).toBeGreaterThan(0);
    const usd = (v: number) => (v > 0 && v < 0.01 ? `$${Number(v.toPrecision(2))}` : `$${v.toFixed(2)}`);
    const line = T('d.maybeLine', { x: `${T('fee.n', { n: 3 })} · ${T('fee.amt', { v: usd(mb.usd) })}${T('fee.cantPart', { k: 1 })}` });
    await expect(p.locator('.tile[data-metric="M27"] .note')).toContainText([line]);
    await expect(p.locator('[data-maybe-card]')).toHaveText(line);
    await p.screenshot({ path: path.join(EVIDENCE, 'a3b-m27.png'), fullPage: true });
    // 详情页：多一格“可能收费（未计入）”，大字只写金额，次数写在下面
    await p.locator('.tile[data-metric="M27"]').click();
    await ready(p);
    const box = p.locator('[data-sum="maybe"]');
    await expect(box.locator('.lbl')).toHaveText(T('d.maybeTile'));
    await expect(box.locator('.val')).toHaveText(T('fee.amt', { v: usd(mb.usd) }));
    await expect(box.locator('.note')).toHaveText([T('d.maybeCountCant', { n: 3, k: 1 }), T('d.maybeTileNote')]);
    await expect(p.locator('#main')).toContainText(T('m.M27.def'));
    await p.screenshot({ path: path.join(EVIDENCE, 'a3b-m27-detail.png'), fullPage: true });
    expect(errs).toEqual([]);
  });

  test('权限：没有“数据看板”菜单的管理员看不到、直接输地址被拒绝、接口拒绝', async ({ browser }) => {
    seed('normal');
    const { p } = await adminPage(browser);
    const role = await p.evaluate(async () => {
      const csrf = document.cookie.split('; ').find((x) => x.startsWith('vco_admin_csrf='))?.split('=')[1] ?? '';
      const h = { 'content-type': 'application/json', 'x-vco-csrf': csrf };
      const r = await (await fetch('/api/v1/admin/roles', { method: 'POST', headers: h, body: JSON.stringify({ name: '只看用户', menus: ['users'] }) })).json();
      return (await (await fetch('/api/v1/admin/admins', { method: 'POST', headers: h, body: JSON.stringify({ account: 'ops88', display_name: 'ops88', role_ids: [r.id] }) })).json()).password as string;
    });
    await p.context().close();
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'zh-CN' });
    const o = await ctx.newPage();
    await login(o, 'ops88', role);
    await expect(o).toHaveURL(`${ADMIN}/password`);
    await o.fill('#p-old', role);
    await o.fill('#p-new', 'Other-pass2');
    await o.fill('#p-new2', 'Other-pass2');
    await o.click('#submit');
    await expect(o).toHaveURL(`${ADMIN}/users`);
    expect(await o.$$eval('.nav a', (a) => a.map((x) => x.getAttribute('href')))).toEqual(['/users']);
    for (const u of ['/dashboard', '/dashboard/M3']) {
      await o.goto(`${ADMIN}${u}`);
      await expect(o.locator('.denied h1')).toHaveText(T('denied.title'));
    }
    for (const q of ['dashboard', 'dashboard/metric/M3']) expect((await api(o, q)).code).toBe('admin.forbidden');
    await ctx.close();
  });
});
