/**
 * PLAN-038-v1（ISS-238 / ISS-240）插件面板原文语言：浏览器联调，页面 / 接口 / 数据库三方核对（模拟环境）。
 * - 独立测试服务 + 已加载的测试用插件；翻译用开发用模拟服务（fast-model）。结果属“模拟”，不是真实模型或真实网站证据。
 * - 视频页为本机测试页（与 iss206_208 相同的做法）：把 https://www.youtube.com/watch?v=… 指向带真实 <video> 与模拟英语人工字幕的页面。
 * - 接口：截住插件后台的网络请求函数，记下查找已保存字幕、开始任务两种请求的内容与回答；流程结束恢复。
 */
import { chromium, expect, test, type BrowserContext, type Page, type Worker } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { passwordLogin } from './helpers/auth';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EXT_DIR = path.join(ROOT, 'apps/extension/dist-e2e');
const EVIDENCE = path.resolve(ROOT, process.env.VCO_EVIDENCE_DIR ?? '.dev-logs/e2e/evidence', 'iss238_240');
const BASE = 'http://127.0.0.1:8810';
const VID = 'VcoIss238V1';
fs.mkdirSync(EVIDENCE, { recursive: true });
const uniq = () => `iss238-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
const sql = (q: string) => execFileSync('psql', [DB, '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' }).trim();
const save = (name: string, data: unknown) => fs.writeFileSync(path.join(EVIDENCE, name), JSON.stringify(data, null, 2));

/** 测试库里之前留下的进行中任务会让新任务迟迟开始（同 iss206_208）：开始前、本文件结束后把它们标为已停止，等手上的调用做完 */
async function quietWorker(): Promise<void> {
  sql(`update jobs set status = 'cancelled', finished_at = now(), updated_at = now(), run_after = now(), capture = coalesce(capture, '{}'::jsonb) || '{"drain": false}' where status in ('created', 'probing', 'running', 'awaiting_capture', 'waiting_input', 'blocked_configuration')`);
  await expect.poll(() => sql('select count(*) from jobs where lease_owner is not null and lease_expires_at > now()'), { timeout: 30000, intervals: [500] }).toBe('0');
}

const videoUrl = 'https://www.youtube.com/vco-test/v.webm';
let videoData: Buffer;
test.beforeAll(async () => {
  const file = path.join(os.tmpdir(), 'vco-f081-test-620.webm'); // 与 f08_1、iss179、iss206_208 共用同一个本机测试视频
  if (!fs.existsSync(file)) execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=gray:s=320x180:r=10:d=620', '-c:v', 'libvpx', '-b:v', '40k', file]);
  videoData = fs.readFileSync(file);
  await quietWorker();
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
/** 只有英语人工字幕：从 1 秒起每 2 秒一行，共 12 行 */
const captions = (n = 12) => JSON.stringify({ events: Array.from({ length: n }, (_, i) => ({ tStartMs: 1000 + i * 2000, dDurationMs: 1900, segs: [{ utf8: `Line number ${i}.` }] })) });
const fakeYoutube = () => `<!doctype html><html><head><meta charset="utf-8"><title>ISS-238 test - YouTube</title>
<style>body{margin:0;font-family:sans-serif}#movie_player{width:800px;height:450px;margin:60px 0 0 40px;background:#000}#movie_player video{width:100%;height:100%}.below{margin:16px 40px;height:800px}</style></head>
<body><div id="movie_player"><video class="html5-main-video" src="${videoUrl}" muted playsinline preload="auto"></video></div><div class="below"><h1>ISS-238 test</h1></div>
<script>
const pr = { videoDetails: { videoId: '${VID}', title: 'ISS-238 test', author: 'VCO test', lengthSeconds: '620', isLive: false }, playabilityStatus: { status: 'OK' },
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-e2e-iss238-'));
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
async function setup(ctx: BrowserContext): Promise<{ site: Page; sw: Worker; email: string }> {
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  const site = await ctx.newPage();
  const email = uniq();
  await site.goto(`${BASE}/login?next=/install`);
  await passwordLogin(site, email);
  await expect(site).toHaveURL(/\/install/);
  await expect.poll(() => sw.evaluate(async () => !!(await chrome.storage.local.get('refresh')).refresh), { timeout: 15000 }).toBe(true);
  const saved = await api(site, 'POST', '/model-profiles', { purpose: 'translation', protocol: 'openai_compatible', endpoint: 'https://api.example.com/v1', model: 'fast-model', api_key: 'sk-iss238-test-0001' });
  expect(saved.status).toBe(200);
  expect((await api(site, 'POST', `/model-profiles/${saved.body.id}/test`)).status).toBe(200);
  return { site, sw, email };
}
const jobs = (email: string) =>
  sql(`select coalesce(string_agg(j.id || ':' || j.status || ':' || (j.config_snapshot->>'source_language') || ':' || (j.config_snapshot->>'source_path'), ',' order by j.created_at), '') from jobs j join users u on u.id = j.owner_id where u.email = '${email}'`)
    .split(',')
    .filter(Boolean)
    .map((s) => {
      const [id, status, source_language, source_path] = s.split(':');
      return { id, status, source_language, source_path };
    });
async function openVideo(ctx: BrowserContext): Promise<Page> {
  const page = await ctx.newPage();
  await page.goto(`https://www.youtube.com/watch?v=${VID}`);
  await page.locator('#movie_player video').evaluate((v: HTMLVideoElement) => v.play());
  await expect.poll(() => page.locator('#movie_player video').evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: 10000 }).toBeGreaterThan(0.3);
  await page.bringToFront();
  return page;
}
async function openPanel(ctx: BrowserContext, sw: Worker): Promise<Page> {
  const popupP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('popup.html'), timeout: 10000 });
  await sw.evaluate(() => chrome.windows.create({ url: chrome.runtime.getURL('popup.html'), type: 'popup', width: 380, height: 760, focused: false }));
  const popup = await popupP;
  await popup.waitForLoadState();
  await expect(popup.locator('#source-language')).toBeVisible({ timeout: 20000 });
  return popup;
}
interface Call {
  t: number;
  kind: 'match' | 'start';
  body: any;
  status: number;
  answer: any;
}
/** 截住插件后台的请求：记下查找已保存字幕、开始任务的请求内容与回答（照常发出） */
async function recordCalls(sw: Worker): Promise<void> {
  await sw.evaluate(() => {
    const g = globalThis as any;
    g.__realFetch ??= g.fetch;
    g.__calls = [];
    g.fetch = async (u: any, o: any) => {
      const url = String(u);
      const kind = url.endsWith('/api/v1/subtitle-matches') ? 'match' : url.endsWith('/api/v1/jobs') && o?.method === 'POST' ? 'start' : null;
      const r = await g.__realFetch(u, o);
      if (kind) g.__calls.push({ t: Date.now(), kind, body: JSON.parse(o.body), status: r.status, answer: await r.clone().json().catch(() => null) });
      return r;
    };
  });
}
const calls = (sw: Worker): Promise<Call[]> => sw.evaluate(() => (globalThis as any).__calls ?? []);
async function restoreFetch(sw: Worker): Promise<void> {
  await sw.evaluate(() => {
    const g = globalThis as any;
    if (g.__realFetch) g.fetch = g.__realFetch; // 恢复插件后台的网络请求函数
  });
}
/** 面板原文语言选“其他语言…”，输入框里打 code */
async function typeSource(popup: Page, code: string): Promise<void> {
  await popup.locator('#source-language').selectOption({ label: '其他语言…' });
  await popup.locator('#source-language-custom').fill(code);
  await expect(popup.locator('#source-language-custom')).toHaveValue(code); // 输入框仍显示用户打的字
}

test('ISS-238 ①② 有英语人工字幕的视频，原文语言手输 und：和自动识别一样用人工字幕开始；之后再打开、手输 und 能找到已保存的字幕', async () => {
  test.setTimeout(180_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { sw, email } = await setup(ctx);
  try {
    await recordCalls(sw);
    await openVideo(ctx);
    let popup = await openPanel(ctx, sw);
    await typeSource(popup, 'und');
    // ① 页面：显示用人工字幕，开始按钮可点（改前：灰，提示说用视频声音）
    await expect(popup.getByText('人工字幕 → 翻译')).toBeVisible({ timeout: 20000 });
    const start = popup.getByRole('button', { name: '开始翻译' });
    await expect(start).toBeEnabled({ timeout: 20000 });
    await popup.screenshot({ path: path.join(EVIDENCE, 'iss238-01-und-human.png'), fullPage: true });
    await start.click();
    // ② 接口：开始任务的请求原文语言是 auto，回答 201
    await expect.poll(async () => (await calls(sw)).filter((c) => c.kind === 'start').length, { timeout: 20000 }).toBe(1);
    const first = (await calls(sw)).find((c) => c.kind === 'start')!;
    expect(first.body).toMatchObject({ source_language: 'auto', source_path: 'human_caption' });
    expect(first.status).toBe(201);
    expect(first.answer.job.source_language).toBe('auto');
    // ③ 数据库：任务设置的原文语言是 auto、来源人工字幕；做完
    await expect.poll(() => jobs(email).map((j) => j.status).join(','), { timeout: 60000, intervals: [500] }).toBe('completed');
    expect(jobs(email)[0]).toMatchObject({ id: first.answer.job.id, source_language: 'auto', source_path: 'human_caption' });
    const lookups1 = (await calls(sw)).filter((c) => c.kind === 'match');
    expect(lookups1.every((c) => c.body.source_language !== 'und')).toBe(true); // 查找也按自动识别
    save('iss238-01-und-start.json', { start: first, lookups: lookups1.map((c) => ({ source_language: c.body.source_language, status: c.status })), db: jobs(email) });
    await popup.close();

    // 再次打开（相当于关闭浏览器后）：手输 und，面板找到已保存的完整字幕
    await sw.evaluate(() => chrome.storage.session.remove(['jobs', 'saved', 'overlayHidden']));
    await sw.evaluate(() => ((globalThis as any).__calls = []));
    popup = await openPanel(ctx, sw);
    await typeSource(popup, 'und');
    await expect(popup.getByText(/找到你保存的完整字幕（\d+ 月 \d+ 日 · 简体中文 · 通用）/)).toBeVisible({ timeout: 20000 });
    await popup.screenshot({ path: path.join(EVIDENCE, 'iss238-02-und-found.png'), fullPage: true });
    const lookups2 = (await calls(sw)).filter((c) => c.kind === 'match');
    expect(lookups2.length).toBeGreaterThan(0);
    expect(lookups2.every((c) => c.body.source_language === 'auto' && c.status === 200)).toBe(true); // 改前：最后一次按 und 查、找不到
    expect(lookups2.at(-1)!.answer.match.id).toBeTruthy();
    expect((await calls(sw)).filter((c) => c.kind === 'start')).toHaveLength(0);
    expect(jobs(email)).toHaveLength(1); // 没有新任务
    save('iss238-02-und-found.json', { lookups: lookups2.map((c) => ({ source_language: c.body.source_language, status: c.status, match: c.answer?.match?.id ?? null })), db: jobs(email) });
  } finally {
    await restoreFetch(sw);
  }
  await ctx.close();
});

test('ISS-240 ③ 只有英语人工字幕的视频，原文语言选日语：提示字幕里没有所选语言、列出英语，不能开始；改选自动识别后照常开始', async () => {
  test.setTimeout(180_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { sw, email } = await setup(ctx);
  try {
    await recordCalls(sw);
    await openVideo(ctx);
    const popup = await openPanel(ctx, sw);
    await popup.locator('#source-language').selectOption('ja');
    // 等按日语查找已保存字幕的请求回来（查找中开始按钮也是灰的，等它结束再看按钮）
    await expect.poll(async () => (await calls(sw)).filter((c) => c.kind === 'match' && c.body.source_language === 'ja').length, { timeout: 20000 }).toBeGreaterThan(0);
    // ① 页面：新提示，列出英语；不再说录声音；开始按钮灰（改前：显示“视频声音 → 识别 → 翻译”和录声音的说明）
    await expect(popup.getByText('字幕里没有所选的源语言')).toBeVisible({ timeout: 20000 });
    await expect(popup.getByRole('status').filter({ hasText: '这个视频的字幕里没有你选的源语言' })).toHaveText('这个视频的字幕里没有你选的源语言。能用的有：英语。把源语言改成“自动识别”或其中一种，就能用这些字幕翻译。');
    await expect(popup.getByText('视频声音 → 识别 → 翻译')).toHaveCount(0);
    await expect(popup.getByText('将用视频本身的声音生成字幕', { exact: false })).toHaveCount(0);
    const start = popup.getByRole('button', { name: '开始翻译' });
    await expect(start).toBeDisabled();
    await popup.screenshot({ path: path.join(EVIDENCE, 'iss240-03-ja-nolang.png'), fullPage: true });
    // ② 接口：没有开始任务的请求；③ 数据库：没有任务
    const before = await calls(sw);
    expect(before.filter((c) => c.kind === 'start')).toHaveLength(0);
    expect(jobs(email)).toHaveLength(0);
    save('iss240-03-ja-nolang.json', { lookups: before.map((c) => ({ kind: c.kind, source_language: c.body.source_language, status: c.status })), db: jobs(email) });

    // 改选“自动识别”：回到“人工字幕 → 翻译”，能开始
    await popup.locator('#source-language').selectOption('auto');
    await expect(popup.getByText('人工字幕 → 翻译')).toBeVisible({ timeout: 20000 });
    await expect(popup.getByText('字幕里没有所选的源语言')).toHaveCount(0);
    await expect(start).toBeEnabled({ timeout: 20000 });
    await popup.screenshot({ path: path.join(EVIDENCE, 'iss240-04-auto-human.png'), fullPage: true });
    await start.click();
    await expect.poll(async () => (await calls(sw)).filter((c) => c.kind === 'start').length, { timeout: 20000 }).toBe(1);
    const first = (await calls(sw)).find((c) => c.kind === 'start')!;
    expect(first.body).toMatchObject({ source_language: 'auto', source_path: 'human_caption' });
    expect(first.status).toBe(201);
    await expect.poll(() => jobs(email).map((j) => j.status).join(','), { timeout: 60000, intervals: [500] }).toBe('completed');
    expect(jobs(email)[0]).toMatchObject({ id: first.answer.job.id, source_language: 'auto', source_path: 'human_caption' });
    save('iss240-04-auto-start.json', { start: { body: first.body, status: first.status, job: first.answer.job.id }, db: jobs(email) });
  } finally {
    await restoreFetch(sw);
  }
  await ctx.close();
});
