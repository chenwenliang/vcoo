/**
 * ISS-181 S4 运行状态与告警（PLAN-025-v4-S4；原型 PROTO-002-v7 / v8）：原型的情况清单逐项对到真实后台网站。
 * 独立测试服务（scripts/e2e.sh：管理后台 8820、API 8800、处理程序、数据库 vco_e2e，模拟模型）。
 * 运行记录、告警由测试直接写进测试库（模拟数据）；为了画面固定，需要时把“告警判断到哪一分钟”设到很远的将来，暂停每分钟的判断。
 * 刚部署没数据、一个处理程序都没有：测试服务里处理程序一直在写记录、在报到，这两种用改写接口回答的方式看画面（后端判断由后端测试覆盖）。
 * 处理程序真的停了：强行结束测试处理程序，看 /health、看板 M30、提示条与告警，再启动后自动恢复。
 */
import { expect, test, type Browser, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { captchaAnswer } from './helpers/auth';

const ADMIN = 'http://127.0.0.1:8820';
const API = 'http://127.0.0.1:8800';
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EVIDENCE = path.resolve(ROOT, process.env.VCO_EVIDENCE_DIR ?? '.dev-logs/e2e/evidence', 'admin_s4_ops');
fs.mkdirSync(EVIDENCE, { recursive: true });
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
const SUPER_PW = 'Admin-pass1';
const apack = (l: string): Record<string, string> => JSON.parse(fs.readFileSync(path.join(ROOT, `apps/admin/src/i18n/${l}.json`), 'utf8'));
const A = { zh: apack('zh'), en: apack('en') };
type Lang = keyof typeof A;
const T = (k: string, v: Record<string, string | number> = {}, l: Lang = 'zh') => Object.entries(v).reduce((s, [n, x]) => s.split(`{${n}}`).join(String(x)), A[l][k]);
const sql = (q: string) => execFileSync('psql', [DB, '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' }).trim();
const RAW_KEY = new RegExp(`\\b(${[...new Set(Object.keys(A.zh).map((k) => k.split('.')[0]))].join('|')})\\.[a-zA-Z][\\w.]*`, 'g');
const CJK = /[぀-ヿ㐀-鿿＀-￯]/;

/** 秒数落在第几档（同 services/backend/vco/domain/ops.py bin_of） */
function binOf(s: number): number {
  if (s < 0.005) return 0;
  let i = 0;
  for (let e = 0.005; e <= s + 1e-12 && i < 100; e = 0.005 * 1.1 ** i) i += 1;
  return Math.min(i, 100);
}

/** 写最近 6 分钟的运行记录（每分钟每项 n 个样本，都是 v 秒） */
function seed(o: { queue?: number; api?: number; push?: number; n?: number; inflight?: number; audioMb?: number }) {
  const n = o.n ?? 30;
  const h = (v: number) => `'{"${binOf(v)}": ${n}}'::jsonb`;
  const rows: string[] = [];
  for (let m = 0; m <= 6; m += 1) { // 连这一分钟也写：测试中途跨过一个整分钟、“最近 5 分钟”后移一分钟，数也不变
    const at = `date_trunc('minute', clock_timestamp()) - interval '${m} minutes'`;
    const add = (metric: string, key: string, proc: string, v: number) => rows.push(`(${at}, '${metric}', '${key}', '${proc}', ${n}, ${v * n}, ${v}, null, null, ${h(v)})`);
    if (o.queue != null) for (const k of ['caption', 'asr', 'translate']) add('queue', k, 'w-seed', o.queue);
    if (o.api != null) {
      add('api', '', 'api-seed', o.api);
      add('api', 'POST /api/v1/jobs/{job_id}/audio-segments', 'api-seed', o.api);
      add('api', 'GET /api/v1/library', 'api-seed', o.api / 2);
    }
    if (o.push != null) add('push', '', 'api-seed', o.push);
    if (o.inflight != null) rows.push(`(${at}, 'inflight', '', 'w-seed', 12, ${o.inflight * 12}, ${o.inflight}, ${o.inflight}, 500, null)`);
    if (o.audioMb != null) {
      rows.push(`(${at}, 'audio', 'opus', 'w-seed', 10, ${o.audioMb * 1024 * 1024}, null, null, null, null)`);
      rows.push(`(${at}, 'audio', 'wav', 'w-seed', 2, ${(o.audioMb / 5) * 1024 * 1024}, null, null, null, null)`);
    }
  }
  if (rows.length) sql(`insert into ops_minutes (minute, metric, key, proc, n, total, max, last, cap, bins) values ${rows.join(', ')} on conflict do nothing`);
}

const freeze = () => sql("insert into ops_state (id, judged_minute) values (1, '2100-01-01') on conflict (id) do update set judged_minute = '2100-01-01'");
const unfreeze = () => sql('update ops_state set judged_minute = null');
// 配置管理那一项会把邮件存成“不发信”（configured = true），跑完要恢复成“未配置”（与 admin_f18_6 的 UNSET 相同，另清收件人），
// 否则排在后面的注册、找回密码等测试拿不到校验码和通知信（2026-11-12 整套浏览器测试发现）
const UNSET_MAIL = "update mail_settings set configured = false, mode = 'off', host = '', port = 587, security = 'starttls', username = '', password_ct = null, password_nonce = null, password_key_version = null, password_mask = null, from_addr = '', register_notice = true, last_test_ok = null, last_test_at = null, alert_to = '[]'::jsonb, version = version + 1";
function reset() {
  freeze();
  sql('delete from ops_alerts; delete from ops_minutes');
  sql("update mail_settings set alert_to = '[]'::jsonb");
}
function alert(key: string, level: 'warn' | 'alarm', value: Record<string, unknown>, mail: Record<string, unknown> = {}, minutesAgo = 4) {
  sql(`insert into ops_alerts (key, level, peak_level, started_at, seen_at, value, peak, mail) values ('${key}', '${level}', '${level}', clock_timestamp() - interval '${minutesAgo} minutes', clock_timestamp(), '${JSON.stringify(value)}', '${JSON.stringify(value)}', '${JSON.stringify(mail)}')`);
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

async function adminPage(browser: Browser, opts: { width?: number; lang?: Lang } = {}) {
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
  return { p, errs };
}

async function openOps(p: Page) {
  await p.goto(`${ADMIN}/ops`);
  await expect(p.locator('.ops-tiles')).toBeVisible();
}

const lvl = (p: Page, key: string) => p.getAttribute(`.ops-tile[data-ops="${key}"]`, 'data-lvl');

async function check(p: Page, lang: Lang = 'zh') {
  return p.evaluate(([re, cjk, en]) => {
    const main = document.querySelector('#main') as HTMLElement;
    const text = main.innerText;
    const els = [...main.querySelectorAll('.tile, .chart-card, .card-box, .page-head, .ops-banner')].filter((e) => (e as HTMLElement).offsetParent);
    const wide = els.filter((e) => e.getBoundingClientRect().right > document.documentElement.clientWidth + 1).map((e) => e.className);
    return {
      sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, wide,
      raw: text.match(new RegExp(re as string, 'g')) ?? [], nan: /NaN|undefined|Infinity/.test(text),
      cjk: en ? text.split('\n').filter((l) => new RegExp(cjk as string).test(l)) : [],
    };
  }, [RAW_KEY.source, CJK.source, lang === 'en'] as const);
}

test.describe.serial('ISS-181 S4 运行状态', () => {
  test.beforeAll(async () => {
    sql('truncate admin_audit_log, admin_sessions, admin_login_failures, admin_user_roles, admin_users, admin_roles restart identity cascade');
    sql('delete from rate_limits');
    reset();
    execFileSync('sh', [path.join(ROOT, 'scripts/e2e-stack.sh'), 'restart-api'], { stdio: 'ignore' });
  });
  test.afterAll(() => {
    unfreeze();
    sql(UNSET_MAIL);
  });

  test('全部正常：菜单、没有提示条、六张卡片、时间范围与图、五张表、告警规则（中英 × 三种宽度）', async ({ browser }) => {
    reset();
    seed({ queue: 0.08, api: 0.02, push: 0.1, audioMb: 3, inflight: 40 });
    for (const lang of ['zh', 'en'] as Lang[]) {
      const { p, errs } = await adminPage(browser, { lang });
      const nav = await p.$$eval('.nav a', (a) => a.map((x) => x.getAttribute('href')));
      expect(nav.slice(0, 2)).toEqual(['/dashboard', '/ops']); // 排在数据看板后面
      await openOps(p);
      await expect(p.locator('#ops-banner')).toHaveCount(0);
      await expect(p.locator('.ops-allok')).toContainText(T('ops.alertsNone', {}, lang));
      for (const k of ['queue', 'inflight', 'workers', 'api', 'push', 'audio']) expect(await lvl(p, k), k).toBe('ok');
      await expect(p.locator('.ops-tile[data-ops="workers"] .val')).toHaveText(T('ops.workersVal', { ok: 1, n: 1 }, lang));
      const data = await p.evaluate(async () => (await (await fetch('/api/v1/admin/ops', { credentials: 'include' })).json()));
      expect(data.window.queue.n).toBe(5 * 3 * 30); // 最近 5 分钟（第 1–5 分钟）× 3 类 × 每分钟 30 个
      // 图上最后一点就是卡片的数（1 小时）
      expect(data.series.q95[data.series.q95.length - 1]).toBeCloseTo(data.window.queue.p95, 4);
      await expect(p.locator('.ops-tile[data-ops="queue"] .val')).toContainText(data.window.queue.p95 < 0.1 ? data.window.queue.p95.toFixed(3) : data.window.queue.p95.toFixed(2));
      for (const id of ['queue', 'inflight', 'latency', 'audio']) await expect(p.locator(`[data-ops-chart="${id}"] .recharts-surface`).first()).toBeVisible();
      await expect(p.locator('[data-ops-table="slow"] tbody tr')).toHaveCount(2);
      await expect(p.locator('[data-ops-table="slow"] tbody tr').first()).toContainText('POST /api/v1/jobs/{job_id}/audio-segments');
      await expect(p.locator('[data-ops-table="queue"] tbody tr')).toHaveCount(3);
      await expect(p.locator('[data-ops-table="audio"] tbody tr')).toHaveCount(7);
      await p.click('.ops-rules summary');
      await expect(p.locator('.ops-rules tbody tr')).toHaveCount(7);
      // 时间范围：24 小时 96 点、7 天 84 点
      for (const [r, n] of [['24h', 96], ['7d', 84], ['1h', 60]] as const) {
        await p.click(`[data-range="${r}"]`);
        await expect(p.locator(`[data-range="${r}"]`)).toHaveAttribute('aria-pressed', 'true');
        const d = await p.evaluate(async (q) => (await (await fetch(`/api/v1/admin/ops?range=${q}`, { credentials: 'include' })).json()), r);
        expect(d.series.labels).toHaveLength(n);
      }
      // 悬停在图上显示那一分钟的数
      const sv = p.locator('[data-ops-chart="queue"] .recharts-surface');
      await sv.scrollIntoViewIfNeeded();
      const box = (await sv.boundingBox())!;
      await p.mouse.move(box.x + box.width - 50, box.y + box.height / 2);
      await expect(p.locator('[data-ops-chart="queue"] .chart-tip')).toBeVisible();
      await p.mouse.move(0, 0); // 移开，悬停提示框收起
      for (const width of [1024, 1280, 1440]) {
        await p.setViewportSize({ width, height: 900 });
        await p.waitForTimeout(300); // 图表按新宽度重画
        const c = await check(p, lang);
        expect(c.sw, `${lang} ${width}`).toBeLessThanOrEqual(c.cw);
        expect(c.wide, `${lang} ${width}`).toEqual([]);
        expect(c.raw, `${lang} ${width}`).toEqual([]);
        expect(c.nan).toBe(false);
        expect(c.cjk, `${lang} ${width}`).toEqual([]);
      }
      await p.screenshot({ path: path.join(EVIDENCE, `normal-${lang}.png`), fullPage: true });
      expect(errs).toEqual([]);
      await p.context().close();
    }
  });

  test('有预警：别的页面顶部黄色提示条 → 点进运行状态；卡片变黄；预警不发邮件', async ({ browser }) => {
    reset();
    seed({ queue: 0.3, api: 0.02, push: 0.1 });
    alert('queue95', 'warn', { v: 0.3, th: 0.25 });
    alert('inflight', 'warn', { v: 84, n: 420, cap: 500, th: 80 }, {}, 2);
    const { p, errs } = await adminPage(browser);
    await p.goto(`${ADMIN}/users`);
    const b = p.locator('#ops-banner');
    await expect(b).toHaveAttribute('data-lvl', 'warn');
    await expect(b).toContainText(T('ops.bannerWarn', { x: `${T('ops.a.queue95')} ${T('ops.a.val', { v: T('ops.sec', { v: '0.30' }), lvl: T('ops.lvl.warn'), th: T('ops.sec', { v: '0.25' }) })}` }));
    await expect(b).toContainText(T('ops.bannerMore', { n: 1 }));
    await b.locator('a').click();
    await expect(p).toHaveURL(`${ADMIN}/ops`);
    await expect(p.locator('#ops-banner a')).toHaveCount(0); // 已在本页：不再给链接
    expect(await lvl(p, 'queue')).toBe('warn');
    await expect(p.locator('.ops-alerts li[data-k="queue95"] [data-mail]')).toHaveText(T('ops.mailWarn'));
    await expect(p.locator('.ops-alerts li[data-k="queue95"]')).toContainText(T('ops.since', { t: '', m: 4 }).split('，')[1] ?? '');
    await p.screenshot({ path: path.join(EVIDENCE, 'warn.png'), fullPage: true });
    expect(errs).toEqual([]);
    await p.context().close();
  });

  test('有报警：红色提示条在前；邮件已发 / 正在发 / 30 分钟内不再发 / 没设收件人 / 没发出；告警记录的邮件一列', async ({ browser }) => {
    reset();
    seed({ queue: 0.08, api: 0.4, push: 0.1 });
    alert('push', 'warn', { v: 0.3, th: 0.25 }, {}, 1);
    alert('api', 'alarm', { v: 0.4, th: 0.3 }, { start: { status: 'sent', n: 2 } }, 3);
    sql("insert into ops_alerts (key, level, peak_level, started_at, seen_at, ended_at, value, peak, mail) values ('worker', 'alarm', 'alarm', now() - interval '2 days', now() - interval '2 days', now() - interval '2 days' + interval '3 minutes', '{\"state\":\"bad\",\"worker\":\"w-old\",\"ago_s\":180}', '{\"state\":\"bad\",\"worker\":\"w-old\",\"ago_s\":180}', '{\"start\":{\"status\":\"sent\",\"n\":1}}')");
    const { p, errs } = await adminPage(browser);
    await p.goto(`${ADMIN}/content`);
    await expect(p.locator('#ops-banner')).toHaveAttribute('data-lvl', 'alarm');
    await expect(p.locator('#ops-banner')).toContainText(T('ops.a.api'));
    await openOps(p);
    expect(await lvl(p, 'api')).toBe('alarm');
    const keys = await p.$$eval('.ops-alerts li', (l) => l.map((x) => (x as HTMLElement).dataset.k));
    expect(keys).toEqual(['api', 'push']); // 报警在前
    const mail = p.locator('.ops-alerts li[data-k="api"] [data-mail]');
    await expect(mail).toHaveText(T('ops.mailSent', { n: 2 }));
    const cases: [Record<string, unknown>, string, boolean][] = [
      [{ status: 'pending', n: 2 }, T('ops.mailPending', { n: 2 }), false],
      [{ status: 'limited', n: 2 }, T('ops.mailLimited'), false],
      [{ status: 'none', n: 0 }, T('ops.mailNone'), true],
      [{ status: 'failed', n: 2, reason: 'timeout' }, T('ops.mailFail', { why: T('config.reason.timeout').replace(/[。.]$/, '') }), true],
      [{ status: 'failed', n: 2, reason: 'unavailable' }, T('ops.mailFail', { why: T('ops.why.unavailable') }), true],
    ];
    for (const [st, text, bad] of cases) {
      sql(`update ops_alerts set mail = '${JSON.stringify({ start: st })}' where key = 'api' and ended_at is null`);
      await p.click('#ops-refresh');
      await expect(mail).toContainText(text);
      await expect(mail.locator('a[href="/config"]')).toHaveCount(bad ? 1 : 0);
      if (st.status === 'none') {
        await expect(p.locator('[data-ops-table="hist"] tr[data-hist="api"] td').last()).toHaveText(T('ops.t.mailNone'));
        await p.screenshot({ path: path.join(EVIDENCE, 'alarm-norcpt.png'), fullPage: true });
      }
    }
    await expect(p.locator('[data-ops-table="hist"] tr[data-hist="worker"]')).toContainText(T('ops.a.workerVal', { w: 'w-old', m: 3 }));
    await expect(p.locator('[data-ops-table="hist"] tr[data-hist="push"] td').last()).toHaveText(T('ops.t.mailNo'));
    await mail.locator('a').click();
    await expect(p).toHaveURL(`${ADMIN}/config`);
    await p.setViewportSize({ width: 1024, height: 900 });
    await openOps(p);
    const c = await check(p);
    expect(c.sw).toBeLessThanOrEqual(c.cw);
    expect(c.raw).toEqual([]);
    // 报警降回预警：已发过的邮件照实写（独立审查低 6）
    sql(`update ops_alerts set level = 'warn', mail = '${JSON.stringify({ start: { status: 'sent', n: 2 } })}' where key = 'api' and ended_at is null`);
    await openOps(p);
    await expect(p.locator('.ops-alerts li[data-k="api"] [data-mail]')).toHaveText(T('ops.mailSent', { n: 2 }));
    expect(errs).toEqual([]);
    await p.context().close();
  });

  test('样本太少：排队、推送写“不判断”', async ({ browser }) => {
    reset();
    seed({ queue: 0.9, push: 0.9, n: 1 });
    const { p, errs } = await adminPage(browser);
    await openOps(p);
    expect(await lvl(p, 'queue')).toBe('few');
    expect(await lvl(p, 'push')).toBe('few');
    await expect(p.locator('.ops-tile[data-ops="queue"]')).toContainText(T('ops.fewNote', { n: 15, min: 20 }));
    await expect(p.locator('#ops-banner')).toHaveCount(0);
    expect(errs).toEqual([]);
    await p.context().close();
  });

  test('刚部署没数据、一个处理程序都没有（改写接口回答看画面）', async ({ browser }) => {
    reset();
    const { p, errs } = await adminPage(browser);
    await p.route('**/api/v1/admin/ops?*', async (route) => {
      const r = await route.fetch();
      const d = await r.json();
      d.has_data = false;
      for (const k of ['queue', 'api', 'push']) d.window[k] = { n: 0, p50: null, p95: null, p99: null };
      for (const k of Object.keys(d.window.kinds)) d.window.kinds[k] = { n: 0, p50: null, p95: null, p99: null };
      d.window.slow = [];
      d.history = [];
      d.alerts = [{ id: 1, key: 'worker', level: 'alarm', peak_level: 'alarm', started_at: d.now, ended_at: null, value: { state: 'none' }, peak: { state: 'none' }, mail: { start: { status: 'none', n: 0 } } }];
      d.workers = { ...d.workers, state: 'none', ago_s: null, workers: [] };
      d.inflight = { n: 0, max: 0, cap: 0 };
      await route.fulfill({ response: r, json: d });
    });
    await openOps(p);
    for (const k of ['queue', 'inflight', 'api', 'push', 'audio']) expect(await lvl(p, k), k).toBe('none');
    expect(await lvl(p, 'workers')).toBe('alarm');
    await expect(p.locator('.ops-tile[data-ops="workers"] .val')).toHaveText(T('ops.workersZero'));
    await expect(p.locator('.ops-tile[data-ops="queue"]')).toContainText(T('ops.noneNote'));
    await expect(p.locator('.ops-empty')).toHaveCount(4);
    await expect(p.locator('.ops-alerts li[data-k="worker"]')).toContainText(T('ops.a.workerNone'));
    await expect(p.locator('[data-ops-table="hist"] tbody')).toContainText(T('ops.t.histNone'));
    await expect(p.locator('[data-ops-table="workers"] tbody')).toContainText(T('ops.workersNone'));
    await p.screenshot({ path: path.join(EVIDENCE, 'launch-none.png'), fullPage: true });
    expect((await check(p)).nan).toBe(false);
    expect(errs).toEqual([]);
    await p.context().close();
  });

  test('权限：没有“运行状态”的看不到菜单和提示条，直接打开是“没有权限”；加上后能看到', async ({ browser }) => {
    reset();
    alert('api', 'alarm', { v: 0.4, th: 0.3 }, { start: { status: 'sent', n: 1 } });
    const { p } = await adminPage(browser);
    const call = (m: string, s: string, b?: unknown) => p.evaluate(async ([mm, ss, bb]) => {
      const csrf = document.cookie.split('; ').find((x) => x.startsWith('vco_admin_csrf='))?.split('=')[1] ?? '';
      const r = await fetch(`/api/v1/admin/${ss}`, { method: mm as string, credentials: 'include', headers: { 'content-type': 'application/json', 'x-vco-csrf': decodeURIComponent(csrf) }, body: bb === undefined ? undefined : JSON.stringify(bb) });
      return r.json();
    }, [m, s, b] as const);
    const roleU = (await call('POST', 'roles', { name: '只看用户', menus: ['users'] })).id;
    const made = await call('POST', 'admins', { account: 'noops', display_name: 'noops', role_ids: [roleU] });
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' });
    const o = await ctx.newPage();
    await login(o, 'noops', made.password);
    await o.fill('#p-old', made.password);
    await o.fill('#p-new', 'Other-pass2');
    await o.fill('#p-new2', 'Other-pass2');
    await o.click('#submit');
    await expect(o).toHaveURL(`${ADMIN}/users`);
    expect(await o.$$eval('.nav a', (a) => a.map((x) => x.getAttribute('href')))).toEqual(['/users']);
    await expect(o.locator('#ops-banner')).toHaveCount(0);
    await o.goto(`${ADMIN}/ops`);
    await expect(o.locator('.denied')).toBeVisible();
    const roleO = (await call('POST', 'roles', { name: '只看运行状态', menus: ['ops'] })).id;
    const admins = await call('GET', 'admins');
    const me = admins.items.find((x: { account: string }) => x.account === 'noops');
    await call('PUT', `admins/${me.id}/roles`, { role_ids: [roleU, roleO], version: me.version });
    await o.goto(`${ADMIN}/users`);
    await expect(o.locator('#ops-banner')).toHaveAttribute('data-lvl', 'alarm');
    // 权限管理：新建角色时“运行状态”排在“数据看板”后面
    await p.goto(`${ADMIN}/perm`);
    await expect(p.locator('body')).toContainText(T('nav.ops'));
    await ctx.close();
    await p.context().close();
  });

  test('定时自动刷新带“后台自动请求”标记（不算操作，修订 4）', async ({ browser }) => {
    reset();
    const { p } = await adminPage(browser);
    await openOps(p);
    const req = await p.waitForRequest((r) => r.url().includes('/api/v1/admin/ops') && r.headers()['x-vco-background'] === '1', { timeout: 40_000 });
    expect(req.method()).toBe('GET');
    await p.context().close();
  });

  test('配置管理：告警邮件收件人（指出哪一个不对、去重小写、最多 10 个、不发信时也能保存）', async ({ browser }) => {
    reset();
    const { p, errs } = await adminPage(browser);
    await p.goto(`${ADMIN}/config`);
    await expect(p.locator('#s-alert')).toBeVisible();
    await expect(p.locator('#s-alert')).toHaveValue('');
    if ((await p.getAttribute('[data-mode="off"]', 'aria-pressed')) !== 'true') await p.click('[data-mode="off"]');
    await p.fill('#s-alert', 'OPS@Example.com, bad-addr');
    await p.click('#s-save');
    await expect(p.locator('#s-alert-err')).toHaveText(T('config.errAlertTo', { e: 'bad-addr' }));
    await p.fill('#s-alert', Array.from({ length: 11 }, (_, i) => `a${i}@example.com`).join('\n'));
    await p.click('#s-save');
    await expect(p.locator('#s-alert-err')).toHaveText(T('config.errAlertToMax'));
    await p.fill('#s-alert', 'OPS@Example.com, oncall@example.com\nops@example.com');
    await p.click('#s-save');
    await expect(p.locator('#s-alert-err')).toHaveText('');
    await p.reload();
    await expect(p.locator('#s-alert')).toHaveValue('ops@example.com\noncall@example.com');
    expect(sql('select alert_to::text from mail_settings')).toBe('["ops@example.com", "oncall@example.com"]');
    await p.screenshot({ path: path.join(EVIDENCE, 'config-alert.png'), fullPage: true });
    expect(errs).toEqual([]);
    await p.context().close();
  });

  test('处理程序真的停了：/health、看板 M30、提示条与告警；再启动后自动恢复（实际停一个处理程序）', async ({ browser }) => {
    test.setTimeout(6 * 60_000);
    reset();
    unfreeze();
    const stack = (cmd: string) => execFileSync('sh', [path.join(ROOT, 'scripts/e2e-stack.sh'), cmd], { stdio: 'ignore' });
    const health = async () => (await (await fetch(`${API}/api/v1/health`)).json()).worker as string;
    expect(await health()).toBe('ok');
    const { p, errs } = await adminPage(browser);
    stack('crash-worker');
    const t0 = Date.now();
    try {
      await expect.poll(health, { timeout: 60_000, intervals: [1000] }).toBe('bad');
      const after = (Date.now() - t0) / 1000;
      expect(after).toBeLessThan(45); // 30 秒没报到即异常（另有最多 5 秒报到间隔与 1 秒查看间隔）
      await p.goto(`${ADMIN}/dashboard`);
      await expect(p.locator('[data-metric="M30"]')).toHaveAttribute('data-st', 'bad');
      // 处理程序都停了：后端服务判断（每分钟一次），出现报警
      await p.goto(`${ADMIN}/users`);
      await expect(p.locator('#ops-banner')).toHaveAttribute('data-lvl', 'alarm', { timeout: 120_000 });
      await expect(p.locator('#ops-banner')).toContainText(T('ops.bannerAlarm', { x: '' }).trim());
      await openOps(p);
      expect(await lvl(p, 'workers')).toBe('alarm');
      await expect(p.locator('.ops-alerts li[data-k="worker"]')).toBeVisible();
      await p.screenshot({ path: path.join(EVIDENCE, 'worker-crashed.png'), fullPage: true });
    } finally {
      stack('start-worker');
    }
    await expect.poll(health, { timeout: 60_000, intervals: [1000] }).toBe('ok'); // 同一台机器上启动了新的：旧的视为已被替换
    await expect(p.locator('.ops-alerts li[data-k="worker"]')).toHaveCount(0, { timeout: 150_000 });
    expect(sql("select count(*) from ops_alerts where key = 'worker' and ended_at is not null")).toBe('1');
    expect(errs).toEqual([]);
    await p.context().close();
  });
});
