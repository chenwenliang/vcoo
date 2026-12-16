/**
 * ISS-179（PLAN-023-v2，原型 PROTO-001-v26）有字幕的视频开始翻译时先等第一句译文：浏览器联调（模拟环境）。
 * - 独立测试服务 + 已加载的测试用插件；模型为开发用模拟服务（slow 3 秒、very-slow 20 秒）。结果属“模拟”，不是真实模型证据。
 * - 视频页为本机测试页（与 f08_1 相同的做法）：把 https://www.youtube.com/watch?v=… 指向带真实 <video> 与模拟字幕的页面。
 * - 浮窗在 closed shadow root 中：测试通过开发者协议（CDP，pierce）读取，只用于测试。
 */
import { chromium, expect, test, type BrowserContext, type CDPSession, type Page, type Worker } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { passwordLogin } from './helpers/auth';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EXT_DIR = path.join(ROOT, 'apps/extension/dist-e2e');
const EVIDENCE = path.resolve(ROOT, process.env.VCO_EVIDENCE_DIR ?? '.dev-logs/e2e/evidence', 'iss179');
const BASE = 'http://127.0.0.1:8810';
const VID = 'VcoHoldVid1';
fs.mkdirSync(EVIDENCE, { recursive: true });
const uniq = () => `iss179-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
const sql = (q: string) => execFileSync('psql', [DB, '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' }).trim();

/**
 * 处理程序一次处理一个任务的一步（按排队先后轮流）：测试库里之前留下的进行中任务（上一次运行、前面的用例；测试库一直保留）
 * 会让新任务迟迟开始，超过 15 秒就测不出“马上继续”。要计时的用例开始前、本文件结束后（本文件“译文很慢”“开关关闭”留下的任务不挡后面的测试文件，复核审查低-4）用：
 * 把这些剩下的任务标为已停止，等手上的调用做完
 */
async function quietWorker(): Promise<void> {
  sql(`update jobs set status = 'cancelled', finished_at = now(), updated_at = now(), run_after = now(), capture = coalesce(capture, '{}'::jsonb) || '{"drain": false}' where status in ('created', 'probing', 'running', 'awaiting_capture', 'waiting_input', 'blocked_configuration')`);
  await expect.poll(() => sql('select count(*) from jobs where lease_owner is not null and lease_expires_at > now()'), { timeout: 30000, intervals: [500] }).toBe('0');
}

const videoUrl = 'https://www.youtube.com/vco-test/v.webm';
let videoData: Buffer;
test.beforeAll(() => {
  const file = path.join(os.tmpdir(), 'vco-f081-test-620.webm'); // 与 f08_1 共用同一个本机测试视频
  if (!fs.existsSync(file)) execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=gray:s=320x180:r=10:d=620', '-c:v', 'libvpx', '-b:v', '40k', file]);
  videoData = fs.readFileSync(file);
});
test.afterAll(quietWorker);
function videoResponse(range: string | undefined) {
  const m = /bytes=(\d+)-(\d*)/.exec(range ?? '');
  const total = videoData.length;
  if (!m) return { status: 200, headers: { 'content-type': 'video/webm', 'accept-ranges': 'bytes', 'content-length': String(total) }, body: videoData };
  const start = Number(m[1]);
  const end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
  return { status: 206, headers: { 'content-type': 'video/webm', 'accept-ranges': 'bytes', 'content-range': `bytes ${start}-${end}/${total}`, 'content-length': String(end - start + 1) }, body: videoData.subarray(start, end + 1) };
}
/** 人工字幕：从 1 秒起每 2 秒一行 */
const captions = (n = 60) => JSON.stringify({ events: Array.from({ length: n }, (_, i) => ({ tStartMs: 1000 + i * 2000, dDurationMs: 1900, segs: [{ utf8: `Line number ${i}.` }] })) });
const fakeYoutube = () => `<!doctype html><html><head><meta charset="utf-8"><title>Hold test - YouTube</title>
<style>body{margin:0;font-family:sans-serif}#movie_player{width:800px;height:450px;margin:60px 0 0 40px;background:#000}#movie_player video{width:100%;height:100%}.below{margin:16px 40px;height:800px}</style></head>
<body><div id="movie_player"><video class="html5-main-video" src="${videoUrl}" muted playsinline preload="auto"></video></div><div class="below"><h1>Hold test</h1></div>
<script>
const pr = { videoDetails: { videoId: '${VID}', title: 'Hold test', author: 'VCO test', lengthSeconds: '620', isLive: false }, playabilityStatus: { status: 'OK' },
  captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ languageCode: 'en', name: { simpleText: 'English' }, baseUrl: 'https://www.youtube.com/api/timedtext?v=${VID}&lang=en', kind: '' }], audioTracks: [{ defaultCaptionTrackIndex: 0 }] } } };
const p = document.getElementById('movie_player'); let cc = null;
p.getPlayerResponse = () => pr;
p.getOption = (m, k) => (k === 'track' ? cc : k === 'tracklist' ? [{ languageCode: 'en', kind: '' }] : null);
p.setOption = (m, k, v) => { if (k !== 'track') return; cc = v && v.languageCode ? v : null; if (cc) fetch('/api/timedtext?v=${VID}&lang=' + cc.languageCode + '&pot=test&fmt=json3'); };
p.loadModule = () => {}; p.unloadModule = () => { cc = null; };
fetch('/api/timedtext?v=${VID}&lang=en&pot=test&fmt=json3');
</script></body></html>`;
async function routeYoutube(ctx: BrowserContext) {
  await ctx.route('https://www.youtube.com/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/watch') return route.fulfill({ status: 200, contentType: 'text/html', body: fakeYoutube() });
    if (u.pathname === '/api/timedtext') return route.fulfill({ status: 200, contentType: 'application/json', body: captions() });
    if (u.pathname === '/vco-test/v.webm') return route.fulfill(videoResponse(route.request().headers()['range']));
    return route.fulfill({ status: 404, body: '' });
  });
}

async function withExtension(): Promise<BrowserContext> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-e2e-iss179-'));
  return chromium.launchPersistentContext(dir, { channel: 'chromium', locale: 'zh-CN', viewport: { width: 1280, height: 860 }, args: [`--disable-extensions-except=${EXT_DIR}`, `--load-extension=${EXT_DIR}`] });
}
async function api(site: Page, method: string, p: string, body?: unknown): Promise<{ status: number; body: any }> {
  return site.evaluate(
    async ([m, pp, b]) => {
      const csrf = decodeURIComponent(document.cookie.split('; ').find((c) => c.startsWith('vco_csrf='))?.slice(9) ?? '');
      const r = await fetch(`/api/v1${pp}`, { method: m as string, headers: { 'content-type': 'application/json', 'x-vco-csrf': csrf }, body: b === undefined ? undefined : JSON.stringify(b) });
      return { status: r.status, body: await r.json().catch(() => null) };
    },
    [method, p, body] as const,
  );
}
async function setup(ctx: BrowserContext, model: string, buffering = true): Promise<{ site: Page; sw: Worker }> {
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  const site = await ctx.newPage();
  await site.goto(`${BASE}/login?next=/install`);
  await passwordLogin(site, uniq());
  await expect(site).toHaveURL(/\/install/);
  const saved = await api(site, 'POST', '/model-profiles', { purpose: 'translation', protocol: 'openai_compatible', endpoint: 'https://api.example.com/v1', model, api_key: 'sk-iss179-test-0001' });
  expect(saved.status).toBe(200);
  expect((await api(site, 'POST', `/model-profiles/${saved.body.id}/test`)).status).toBe(200);
  if (!buffering) expect((await api(site, 'PATCH', '/me/preferences', { subtitle_buffering: false })).status).toBe(200);
  return { site, sw };
}
async function startFromPanel(ctx: BrowserContext, sw: Worker, video: Page): Promise<Page> {
  await video.bringToFront();
  const popupP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('popup.html'), timeout: 10000 });
  await sw.evaluate(() => chrome.windows.create({ url: chrome.runtime.getURL('popup.html'), type: 'popup', width: 380, height: 760, focused: false }));
  const popup = await popupP;
  await popup.waitForLoadState();
  const start = popup.getByRole('button', { name: '开始翻译' });
  await expect(start).toBeEnabled({ timeout: 20000 });
  await start.click();
  return popup;
}

interface Ov {
  present: boolean;
  status: string;
  footer: string;
  target: string;
}
async function overlay(cdp: CDPSession): Promise<Ov> {
  const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const find = (n: any): any => {
    if (n.shadowRoots?.[0] && JSON.stringify(n.shadowRoots[0]).includes('"drag-handle"')) return n;
    for (const c of [...(n.children ?? []), ...(n.shadowRoots ?? [])]) {
      const f = find(c);
      if (f) return f;
    }
    return null;
  };
  const host = find(root);
  if (!host?.shadowRoots?.[0]) return { present: false, status: '', footer: '', target: '' };
  const { object } = await cdp.send('DOM.resolveNode', { backendNodeId: host.shadowRoots[0].backendNodeId });
  const { result } = await cdp.send('Runtime.callFunctionOn', {
    objectId: object.objectId!,
    returnByValue: true,
    functionDeclaration: `function () { const q = (s) => this.querySelector(s); return { present: true, status: q('.drag-handle .status').textContent, footer: q('.overlay-footer').textContent, target: q('.target').textContent }; }`,
  });
  return result.value as Ov;
}
async function waitOverlay(cdp: CDPSession, pred: (s: Ov) => boolean, timeout = 20000): Promise<Ov> {
  const t0 = Date.now();
  let s = await overlay(cdp);
  while (!pred(s)) {
    if (Date.now() - t0 > timeout) throw new Error(`overlay state not reached: ${JSON.stringify(s)}`);
    await new Promise((r) => setTimeout(r, 200));
    s = await overlay(cdp);
  }
  return s;
}
const vid = (page: Page) => page.locator('#movie_player video');
const paused = (page: Page) => vid(page).evaluate((v: HTMLVideoElement) => v.paused);
const now = (page: Page) => vid(page).evaluate((v: HTMLVideoElement) => v.currentTime);

/** 打开视频页并让视频播放（模拟广告后自动播放 / 你点了播放），再点开始 */
async function playingThenStart(ctx: BrowserContext, sw: Worker): Promise<{ page: Page; popup: Page; cdp: CDPSession }> {
  const page = await ctx.newPage();
  await page.goto(`https://www.youtube.com/watch?v=${VID}`);
  await vid(page).evaluate((v: HTMLVideoElement) => v.play());
  await expect.poll(() => now(page), { timeout: 10000 }).toBeGreaterThan(0.3);
  const popup = await startFromPanel(ctx, sw, page);
  return { page, popup, cdp: await ctx.newCDPSession(page) };
}

test('第一批没翻译成功（模拟模型回答不能解析的内容）：后台推送后马上继续，不等满 15 秒；显示照旧（PLAN-023-v3，模拟）', async () => {
  // 放在本文件第一项，开始前先清掉剩下的进行中任务（quietWorker）；结束时停止自己的任务，不挡后面的用例
  test.setTimeout(120_000);
  await quietWorker();
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { sw } = await setup(ctx, 'slow-bad-json-model'); // 每次调用 3 秒、一律回答不能解析的内容：第一批 8 句（调用 + 重新请求一次）约 6 秒后记为没翻译成功
  const { page, popup, cdp } = await playingThenStart(ctx, sw);
  await waitOverlay(cdp, (s) => s.status === '正在准备字幕…');
  expect(await paused(page)).toBe(true);
  const t0 = Date.now();
  await expect.poll(() => paused(page), { timeout: 20000, intervals: [200] }).toBe(false);
  const waited = (Date.now() - t0) / 1000;
  const s = await overlay(cdp);
  expect(s.footer).not.toContain('字幕准备较慢，先继续播放'); // 改前：要等满 15 秒、出这句提示后才继续
  expect(waited).toBeLessThan(15); // 最多等 15 秒（BUFFER.maxWaitMs）之前就继续了
  expect(s.status).toBe('这一句还在翻译，先显示原文'); // 任务还在进行（后面几批在翻），显示照旧（Q11 = A）
  await page.screenshot({ path: path.join(EVIDENCE, 'iss179-05-failed-resume.png') });
  await popup.getByRole('button', { name: '停止任务' }).click();
  await popup.getByRole('button', { name: '停止并保留字幕' }).click();
  await waitOverlay(cdp, (x) => x.status === '已停止 · 已完成的字幕保留');
  await ctx.close();
});

test('有字幕的视频：开始时停住、“正在准备字幕…”、底部“跟随播放” → 第一批译文到了自动继续、显示译文（模拟）', async () => {
  test.setTimeout(120_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { sw } = await setup(ctx, 'slow-model'); // 每批 3 秒
  const { page, cdp } = await playingThenStart(ctx, sw);
  const held = await waitOverlay(cdp, (s) => s.status === '正在准备字幕…');
  expect(await paused(page)).toBe(true);
  expect(held.footer).toContain('跟随播放');
  await page.screenshot({ path: path.join(EVIDENCE, 'iss179-01-preparing.png') });
  const at = await now(page);
  const after = await waitOverlay(cdp, (s) => s.status !== '正在准备字幕…' && s.target.includes('〔译〕'));
  expect(after.target).toContain('〔译〕Line number');
  await expect.poll(() => paused(page)).toBe(false);
  await expect.poll(() => now(page), { timeout: 10000 }).toBeGreaterThan(at + 1);
  await page.screenshot({ path: path.join(EVIDENCE, 'iss179-02-resumed.png') });
  await ctx.close();
});

test('译文很慢：最多停 15 秒先继续，底部“字幕准备较慢，先继续播放”，之后不再停（模拟）', async () => {
  test.setTimeout(150_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { sw } = await setup(ctx, 'very-slow-model'); // 每批 20 秒
  const { page, cdp } = await playingThenStart(ctx, sw);
  await waitOverlay(cdp, (s) => s.status === '正在准备字幕…');
  const t0 = Date.now();
  const slow = await waitOverlay(cdp, (s) => s.footer.includes('字幕准备较慢，先继续播放'), 25000);
  const waited = (Date.now() - t0) / 1000;
  expect(waited).toBeGreaterThan(12);
  expect(waited).toBeLessThan(19);
  expect(slow.status).toBe('这一句还在翻译，先显示原文');
  expect(await paused(page)).toBe(false);
  await page.screenshot({ path: path.join(EVIDENCE, 'iss179-03-slow-resume.png') });
  for (let i = 0; i < 8; i++) {
    await page.waitForTimeout(1000);
    expect(await paused(page)).toBe(false); // 开始阶段已结束：不再停
  }
  await ctx.close();
});

test('网站设置“字幕缓冲”关闭：开始后不停，和以前一样（模拟）', async () => {
  test.setTimeout(120_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { sw } = await setup(ctx, 'slow-model', false);
  const { page, cdp } = await playingThenStart(ctx, sw);
  await waitOverlay(cdp, (s) => s.present && s.status !== '');
  for (let i = 0; i < 6; i++) {
    await page.waitForTimeout(500);
    expect(await paused(page)).toBe(false);
    expect((await overlay(cdp)).status).not.toBe('正在准备字幕…');
  }
  await ctx.close();
});

test('停住时点“停止任务”：视频马上继续播放，浮窗“已停止 · 已完成的字幕保留”（模拟）', async () => {
  test.setTimeout(120_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { sw } = await setup(ctx, 'very-slow-model');
  const { page, popup, cdp } = await playingThenStart(ctx, sw);
  await waitOverlay(cdp, (s) => s.status === '正在准备字幕…');
  expect(await paused(page)).toBe(true);
  await popup.getByRole('button', { name: '停止任务' }).click();
  await popup.getByRole('button', { name: '停止并保留字幕' }).click(); // 面板先确认（与 f08_1 相同）
  await waitOverlay(cdp, (s) => s.status === '已停止 · 已完成的字幕保留');
  await expect.poll(() => paused(page), { timeout: 5000 }).toBe(false);
  await ctx.close();
});
