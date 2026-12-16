// ISS-053 排查（用户 2026-10-16 22:35 选“B：现在在 M3.9 里排查”）：X 上字幕缓冲预读为什么被“页面打断”（page_interrupted）。
// 用测试浏览器打开一次帖子（经 guard），新建测试账户（模型配置复制自 f07-real）在面板点“开始翻译”，之后不再碰视频，
// 只在旁边记录：
//   - 每 250 毫秒的视频状态（是不是同一个视频元素、播放位置、倍速、暂停、静音、已下载到哪里、视频源）；
//   - 视频事件（seeking / seeked / pause / play / ratechange / emptied / loadstart / waiting / stalled / ended）及发生时的状态；
//   - 媒体分段下载（浏览器调试通道，网页看不到）的时间与地址片段。
// 约 MAX_MS 后停止任务（与用户在面板点“停止任务”同一个后台函数），读出任务记录里的预读失败（prefetch_failures）对照。
// 会真实调用识别 / 翻译（一两分钟，少量费用）。不用 AutomationControlled（X）。被平台限制即停，不重试。
//   node tests/real/iss053_x_prefetch.mjs [帖子地址]
// 结果写 docs/m3/M3.9/evidence/iss053/。
import { chromium } from '@playwright/test';
import { AccessGuard, launchArgs, PlatformLimited } from './guard.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EXT_DIR = path.join(ROOT, 'apps/extension/dist');
const OUT = path.join(ROOT, 'docs/m3/M3.9/evidence/iss053');
const PROFILE = process.env.VCO_TEST_PROFILE ?? path.join(os.homedir(), '.vco-test-profile/m2');
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco';
const SITE = 'http://127.0.0.1:8710';
const API = 'http://127.0.0.1:8700/api/v1';
const SOURCE = 'f07-real@example.com';
const MAX_MS = Number(process.env.VCO_MAX_MS ?? 120_000);
const url = process.argv[2] ?? 'https://x.com/Reuters/status/2111049532310200703';
const PY = path.join(ROOT, 'services/backend/.venv/bin/python');
const sql = (q) => execFileSync('psql', [DB, '-At', '-F', '\t', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' }).trim();
const py = (...args) => JSON.parse(execFileSync(PY, [path.join(ROOT, 'tests/real/f11_3_prepare.py'), ...args], { cwd: path.join(ROOT, 'services/backend'), encoding: 'utf8' }).trim().split('\n').pop());
const cancelJob = (email, j) => execFileSync(PY, ['-c', `from vco.db import session_scope\nfrom vco.app.jobs import cancel_job\nfrom sqlalchemy import text\nwith session_scope() as db:\n    cancel_job(db, db.execute(text("select id from users where email='${email}'")).scalar(), '${j}')`], { cwd: path.join(ROOT, 'services/backend') });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, pred, ms) { const t0 = Date.now(); let v = await fn(); while (!pred(v) && Date.now() - t0 < ms) { await sleep(500); v = await fn(); } return { ok: pred(v), value: v }; }
fs.mkdirSync(OUT, { recursive: true });

/** 与 m3_9_smoke 相同的换人登录 */
async function loginAs(ctx, sw, email) {
  await ctx.clearCookies({ domain: '127.0.0.1' });
  const site = await ctx.newPage();
  await sw.evaluate(async () => {
    await chrome.storage.session.remove(['access', 'captures', 'saved', 'jobs']);
    await chrome.storage.local.remove(['refresh', 'user', 'pending', 'loginNotice']);
  });
  await site.goto(`${SITE}/login?next=/install`);
  await site.fill('#email', email);
  await site.click('#login-form button[type=submit]');
  await site.locator('#otp').waitFor({ timeout: 15000 });
  const r = await (await fetch(`${API}/dev/outbox?email=${encodeURIComponent(email)}`)).json();
  await site.fill('#otp', r.items[0].body.match(/(?<!\d)(\d{6})(?!\d)/)[1]);
  await site.click('#login-form button[type=submit]');
  await site.waitForURL(/\/install/, { timeout: 15000 });
  const ok = await waitFor(() => sw.evaluate(async () => !!(await chrome.storage.local.get('refresh')).refresh), (v) => v, 20000);
  await site.close();
  if (!ok.ok) throw new Error(`插件没有换成 ${email} 登录`);
}

const rec = { url, at: new Date().toISOString(), environment: '真实 X + 真实服务（测试账户，模型配置复制自 f07-real）', samples: [], events: [], segments: [] };
// 2026-10-16 第一次运行在采样结束后异常退出、录下的数据没存下：任何未处理的错误都先把已录的写盘
const saveNow = (why) => { try { rec.fatal = why; fs.writeFileSync(path.join(OUT, `iss053-${Date.now()}-partial.json`), JSON.stringify(rec, null, 1)); } catch { /* 尽力 */ } };
process.on('unhandledRejection', (e) => { saveNow(String(e).slice(0, 300)); });
process.on('uncaughtException', (e) => { saveNow(String(e).slice(0, 300)); process.exit(1); });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-e2e-iss053-'));
fs.cpSync(PROFILE, dir, { recursive: true, filter: (src) => !src.includes(`${path.sep}Service Worker`) && !/Singleton/.test(path.basename(src)) });
const ctx = await chromium.launchPersistentContext(dir, { channel: 'chromium', headless: false, locale: 'zh-CN', viewport: { width: 1280, height: 860 }, args: launchArgs(EXT_DIR) });
const OWNER = `iss053+${Date.now().toString(36)}@example.com`;
let job = null;
const t0 = Date.now();
try {
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  await loginAs(ctx, sw, OWNER);
  rec.profiles = py('clone-profiles', SOURCE, OWNER);
  const guard = new AccessGuard({ script: 'iss053_x_prefetch' });
  const page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Network.enable');
  cdp.on('Network.requestWillBeSent', (e) => {
    const u = e.request.url;
    if (/video\.twimg\.com/.test(u) && !/\.m3u8/.test(u)) rec.segments.push({ t: Date.now() - t0, seg: u.replace(/\?.*$/, '').split('/').slice(-3).join('/') });
  });
  await guard.open(page, url);
  await sleep(7000);
  await guard.check(page, 'x');
  await page.locator('[data-testid="videoPlayer"] video').first().click({ timeout: 15000 }).catch(() => undefined);
  await sleep(2000);
  // 旁边记录：不改视频，只听事件（插件自己的监听不受影响）
  await page.evaluate(() => {
    const w = window;
    w.__iss053 = { events: [], ids: new WeakMap(), n: 0 };
    const state = (v) => ({ id: (w.__iss053.ids.get(v) ?? (w.__iss053.ids.set(v, ++w.__iss053.n), w.__iss053.n)), t: Math.round(v.currentTime * 1000), rate: v.playbackRate, paused: v.paused, muted: v.muted, rs: v.readyState, buf: [...Array(v.buffered.length).keys()].map((i) => [Math.round(v.buffered.start(i) * 1000), Math.round(v.buffered.end(i) * 1000)]), src: (v.currentSrc || '').slice(-24) });
    w.__iss053.state = state;
    const hook = (v) => {
      if (v.__iss053) return;
      v.__iss053 = true;
      for (const ev of ['seeking', 'seeked', 'pause', 'play', 'ratechange', 'emptied', 'loadstart', 'waiting', 'stalled', 'ended', 'abort']) v.addEventListener(ev, () => w.__iss053.events.push({ at: Date.now(), ev, ...state(v) }), true);
    };
    document.querySelectorAll('video').forEach(hook);
    new MutationObserver(() => document.querySelectorAll('video').forEach(hook)).observe(document.body, { childList: true, subtree: true });
  });
  // 面板开始翻译
  const popupP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('popup.html'), timeout: 10000 });
  await page.bringToFront();
  await sw.evaluate(() => chrome.windows.create({ url: chrome.runtime.getURL('popup.html'), type: 'popup', width: 380, height: 760, focused: false }));
  const popup = await popupP;
  await popup.waitForLoadState();
  const start = popup.getByRole('button', { name: '开始翻译' });
  if (!(await start.waitFor({ timeout: 30000 }).then(() => true, () => false))) {
    rec.panel = (await popup.locator('.ext-body').innerText().catch(() => '')).replace(/\n+/g, ' | ').slice(0, 300);
    throw new Error(`面板没有“开始翻译”：${rec.panel}`);
  }
  rec.panelBefore = (await popup.locator('.ext-body').innerText().catch(() => '')).replace(/\n+/g, ' | ').slice(0, 300);
  rec.startAt = Date.now() - t0;
  await start.click();
  job = (await waitFor(() => sql(`select id from jobs where owner_id=(select id from users where email='${OWNER}') order by created_at desc limit 1`), (x) => !!x, 15000)).value;
  rec.job = job;
  await popup.close().catch(() => undefined);
  await page.bringToFront();
  // 之后不再碰视频，只采样
  const end = Date.now() + MAX_MS;
  let shot = 0;
  while (Date.now() < end) {
    const s = await page.evaluate(() => { const v = document.querySelector('[data-testid="videoPlayer"] video') ?? document.querySelector('video'); return v ? { at: Date.now(), ...window.__iss053.state(v), videos: document.querySelectorAll('video').length } : { at: Date.now(), none: true }; }).catch((e) => ({ at: Date.now(), err: String(e).slice(0, 80) }));
    s.t_rel = s.at - t0 - (rec.startAt ?? 0);
    rec.samples.push(s);
    if (Date.now() - t0 > shot * 15000 + (rec.startAt ?? 0)) { await page.screenshot({ path: path.join(OUT, `frame-${String(shot).padStart(2, '0')}.png`) }).catch(() => undefined); shot++; }
    await sleep(250);
  }
  rec.events = (await page.evaluate(() => window.__iss053.events).catch(() => [])).map((e) => ({ ...e, t_rel: e.at - t0 - rec.startAt }));
} catch (err) {
  rec.error = String(err).slice(0, 300);
  if (err instanceof PlatformLimited) rec.platformLimited = err.signal;
}
try {
if (job) {
  rec.captureBeforeStop = JSON.parse(sql(`select coalesce(capture::text,'{}') from jobs where id='${job}'`) || '{}');
  try { cancelJob(OWNER, job); } catch { /* 已结束 */ }
  rec.jobStatus = (await waitFor(() => sql(`select status from jobs where id='${job}'`), (s) => ['completed', 'partial', 'failed', 'cancelled'].includes(s), 60000)).value;
  rec.chunks = sql(`select coalesce(source,'c') || ':' || count(*) from job_chunks where job_id='${job}' group by 1 order by 1`).replace(/\n/g, ' ');
}
} catch (err) {
  rec.afterError = String(err).slice(0, 300);
}
await ctx.close().catch(() => undefined);
fs.rmSync(dir, { recursive: true, force: true });
const f = path.join(OUT, `iss053-${Date.now()}.json`);
fs.writeFileSync(f, JSON.stringify(rec, null, 1));
console.log(f, JSON.stringify({ error: rec.error, job, jobStatus: rec.jobStatus, chunks: rec.chunks, failures: rec.captureBeforeStop?.prefetch_failures, events: rec.events.length, samples: rec.samples.length, segments: rec.segments.length }));
