/**
 * F09.1 已保存字幕与版本：浏览器联调（模拟环境，独立测试服务 scripts/e2e-stack.sh）。结果属“模拟”，不是真实模型或真实网站证据。
 * - 视频页为本机测试页（https://www.youtube.com/watch?v=… 指向带真实 <video> 的模拟页面），插件按真实网址注入脚本。
 * - “再次打开”：清除插件的浏览器会话记录（相当于关闭浏览器后再打开），再重新载入视频页。
 * - 浮窗在 closed shadow root 中；测试通过开发者协议（CDP，pierce）读取，只用于测试。
 */
import { chromium, expect, test, type BrowserContext, type CDPSession, type Page, type Worker } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { passwordLogin } from './helpers/auth';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EXT_DIR = path.join(ROOT, 'apps/extension/dist-e2e');
// 证据目录：没有指定时写到临时目录（ISS-038）
const EVIDENCE = path.resolve(ROOT, process.env.VCO_F091_EVIDENCE ?? path.join(process.env.VCO_EVIDENCE_DIR ?? '.dev-logs/e2e/evidence', 'f09_1'));
const BASE = 'http://127.0.0.1:8810';
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
const VID1 = 'VcoTestVid1';
const VID2 = 'VcoTestVid2';

fs.mkdirSync(EVIDENCE, { recursive: true });
const sql = (q: string) => execFileSync('psql', [DB, '-At', '-c', q], { encoding: 'utf8' }).trim();
const uniq = () => `f091-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;

// ---------------- 测试视频与页面 ----------------

const videoUrl = 'https://www.youtube.com/vco-test/v.webm';
let videoData: Buffer;

test.beforeAll(() => {
  const file = path.join(os.tmpdir(), 'vco-f081-test-620.webm');
  if (!fs.existsSync(file)) execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=gray:s=320x180:r=10:d=620', '-c:v', 'libvpx', '-b:v', '40k', file]);
  videoData = fs.readFileSync(file);
});

function videoResponse(range: string | undefined) {
  const m = /bytes=(\d+)-(\d*)/.exec(range ?? '');
  const total = videoData.length;
  if (!m) return { status: 200, headers: { 'content-type': 'video/webm', 'accept-ranges': 'bytes', 'content-length': String(total) }, body: videoData };
  const start = Number(m[1]);
  const end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
  return { status: 206, headers: { 'content-type': 'video/webm', 'accept-ranges': 'bytes', 'content-range': `bytes ${start}-${end}/${total}`, 'content-length': String(end - start + 1) }, body: videoData.subarray(start, end + 1) };
}

/** 字幕：每 2 秒一行，共 n 行（第 i 行 2i 秒开始） */
function captions(n: number) {
  return JSON.stringify({ events: Array.from({ length: n }, (_, i) => ({ tStartMs: i * 2000, dDurationMs: 1900, segs: [{ utf8: `Line number ${i}.` }] })) });
}

/** noseek=1：模拟“页面不让自动跳转”（播放器把跳转拉回开头）；
 *  ad=N：模拟片头广告 N 秒（播放器带 ad-showing，广告期间跳转被拉回开头，ISS-039 ⑤）；novideo=1：页面上一直没有视频元素（等待跳转，ISS-039 ④） */
function fakeYoutube(id: string, noSeek: boolean, ad = 0, noVideo = false): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${id} - YouTube</title>
<style>body{margin:0;font-family:sans-serif}#movie_player{width:800px;height:450px;margin:60px 0 0 40px;background:#000}#movie_player video{width:100%;height:100%}.below{margin:16px 40px;height:1400px}</style></head>
<body><div id="movie_player"${ad ? ' class="ad-showing"' : ''}>${noVideo ? '' : `<video class="html5-main-video" src="${videoUrl}" muted playsinline preload="auto"></video>`}</div>
<div class="below"><h1 id="title">VCO saved test ${id}</h1></div>
<script>
const pr = { videoDetails: { videoId: '${id}', title: 'VCO saved test ${id}', author: 'VCO test', lengthSeconds: '620', isLive: false }, playabilityStatus: { status: 'OK' },
  captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ languageCode: 'en', name: { simpleText: 'English' }, baseUrl: 'https://www.youtube.com/api/timedtext?v=${id}&lang=en', kind: '' }], audioTracks: [{ defaultCaptionTrackIndex: 0 }] } } };
document.getElementById('movie_player').getPlayerResponse = () => pr;
// 与真实播放器一样：插件让播放器打开某种语言的字幕时，播放器自己请求一次（插件只在取字幕期间旁听，S2b）
{ const p = document.getElementById('movie_player'); let cc = null;
  p.getOption = (m, k) => (k === 'track' ? cc : k === 'tracklist' ? [{ languageCode: 'en', kind: '' }] : null);
  p.setOption = (m, k, v) => { if (k !== 'track') return; cc = v && v.languageCode ? v : null; if (cc) fetch('/api/timedtext?v=' + p.getPlayerResponse().videoDetails.videoId + '&lang=' + cc.languageCode + '&pot=test&fmt=json3'); };
  p.loadModule = () => {}; p.unloadModule = () => { cc = null; }; }
fetch('/api/timedtext?v=${id}&lang=en&pot=test&fmt=json3');
${noSeek ? "const v = document.querySelector('video'); v.addEventListener('seeking', () => { if (v.currentTime > 1) v.currentTime = 0; });" : ''}
${ad ? `{ const p = document.getElementById('movie_player'); const v = document.querySelector('video'); v.addEventListener('seeking', () => { if (p.classList.contains('ad-showing') && v.currentTime > 1) v.currentTime = 0; }); setTimeout(() => p.classList.remove('ad-showing'), ${ad * 1000}); }` : ''}
</script></body></html>`;
}

async function routeYoutube(ctx: BrowserContext, cueCount = 12, edited = false) {
  await ctx.route('https://www.youtube.com/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/watch') return route.fulfill({ status: 200, contentType: 'text/html', body: fakeYoutube(u.searchParams.get('v') ?? VID1, u.searchParams.get('noseek') === '1', Number(u.searchParams.get('ad') ?? 0), u.searchParams.get('novideo') === '1') });
    if (u.pathname === '/api/timedtext') return route.fulfill({ status: 200, contentType: 'application/json', body: edited ? captions(cueCount).replace('Line number 3.', 'Line number three (edited).') : captions(cueCount) });
    if (u.pathname === '/vco-test/v.webm') return route.fulfill(videoResponse(route.request().headers()['range']));
    return route.fulfill({ status: 404, body: '' });
  });
}

// ---------------- 账户与插件 ----------------

async function withExtension(locale = 'zh-CN'): Promise<BrowserContext> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-f091-'));
  return chromium.launchPersistentContext(dir, { channel: 'chromium', locale, viewport: { width: 1280, height: 860 }, args: [`--disable-extensions-except=${EXT_DIR}`, `--load-extension=${EXT_DIR}`] });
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

/** 网站登录（插件自动跟随）+ 可用的翻译服务（模拟，快速） */
async function setup(ctx: BrowserContext, { model = 'fast-model' } = {}): Promise<{ site: Page; email: string; sw: Worker }> {
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  const site = await ctx.newPage();
  const email = uniq();
  sql('delete from rate_limits'); // 仅测试库：本文件登录次数多，清掉按来源的次数计数，避免影响后面的测试
  await site.goto(`${BASE}/login?next=/install`);
  await passwordLogin(site, email);
  await expect(site).toHaveURL(/\/install/);
  await expect.poll(() => sw.evaluate(async () => !!(await chrome.storage.local.get('refresh')).refresh), { timeout: 15000 }).toBe(true);
  const saved = await api(site, 'POST', '/model-profiles', { purpose: 'translation', protocol: 'openai_compatible', endpoint: 'https://api.example.com/v1', model, api_key: 'sk-f091-test-0001' });
  expect(saved.status).toBe(200);
  expect((await api(site, 'POST', `/model-profiles/${saved.body.id}/test`)).status).toBe(200);
  return { site, email, sw };
}

async function openPanel(ctx: BrowserContext, sw: Worker): Promise<Page> {
  const popupP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('popup.html'), timeout: 10000 });
  // 面板以独立窗口打开、不抢焦点：后台查询“当前标签页”时仍是视频页
  await sw.evaluate(() => chrome.windows.create({ url: chrome.runtime.getURL('popup.html'), type: 'popup', width: 380, height: 760, focused: false }));
  const popup = await popupP;
  await popup.waitForLoadState();
  return popup;
}

/** 相当于关闭浏览器后再打开：清除插件按浏览器会话保存的任务与已保存字幕记录（Q3：浏览器关闭后不再自动显示） */
async function newBrowserSession(sw: Worker): Promise<void> {
  await sw.evaluate(() => chrome.storage.session.remove(['jobs', 'saved', 'overlayHidden']));
}

/** 让插件后台的某类请求失败（模拟断网 / 服务不可用）；pattern 为空时恢复 */
async function failRequests(sw: Worker, pattern: string | null): Promise<void> {
  await sw.evaluate((p) => {
    const g = globalThis as any;
    g.__vcoFetch ??= g.fetch;
    g.fetch = p ? (input: any, init?: any) => (String(input?.url ?? input).includes(p) ? Promise.reject(new TypeError('Failed to fetch')) : g.__vcoFetch(input, init)) : g.__vcoFetch;
  }, pattern);
}

// ---------------- 浮窗（closed shadow root） ----------------

interface OverlayState {
  present: boolean;
  visible: boolean;
  status: string;
  target: string;
  targetOriginal: boolean;
  marked: boolean;
  /** 浮窗底部左边的说明（F10.7-v2 自动开始的说明在这里） */
  foot: string;
}

async function overlay(cdp: CDPSession): Promise<OverlayState> {
  const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const find = (n: any): any => {
    if (n.shadowRoots?.[0] && JSON.stringify(n.shadowRoots[0]).includes('"drag-handle"')) return n; // 浮窗外壳：封闭的内部有拖动把手（外壳不带固定属性，S2b）
    for (const c of [...(n.children ?? []), ...(n.shadowRoots ?? [])]) {
      const f = find(c);
      if (f) return f;
    }
    return null;
  };
  const host = find(root);
  if (!host?.shadowRoots?.[0]) return { present: false, visible: false, status: '', target: '', targetOriginal: false, marked: false, foot: '' };
  const { object } = await cdp.send('DOM.resolveNode', { backendNodeId: host.shadowRoots[0].backendNodeId });
  const { result } = await cdp.send('Runtime.callFunctionOn', {
    objectId: object.objectId!,
    returnByValue: true,
    functionDeclaration: `function () {
      const q = (s) => this.querySelector(s); const box = q('.overlay'); const tgt = q('.target');
      const c = tgt.querySelector('.seg.cur');
      return { present: true, visible: !box.hidden && getComputedStyle(this.host).display !== 'none', status: q('.drag-handle .status').textContent, target: c ? c.textContent : tgt.textContent,
        targetOriginal: tgt.classList.contains('original'), marked: !!tgt.querySelector('mark:not([hidden])'), foot: q('.overlay-footer span').textContent };
    }`,
  });
  return result.value as OverlayState;
}

async function waitOverlay(cdp: CDPSession, pred: (s: OverlayState) => boolean, timeout = 15000): Promise<OverlayState> {
  const t0 = Date.now();
  let s = await overlay(cdp);
  while (!pred(s)) {
    if (Date.now() - t0 > timeout) throw new Error(`overlay state not reached: ${JSON.stringify(s)}`);
    await new Promise((r) => setTimeout(r, 200));
    s = await overlay(cdp);
  }
  return s;
}

const video = (page: Page) => page.locator('#movie_player video');
const setTime = (page: Page, s: number) => page.evaluate((t) => new Promise<void>((r) => { const v = document.querySelector('video')!; v.addEventListener('seeked', () => r(), { once: true }); v.currentTime = t; }), s);
const userId = (email: string) => sql(`select id from users where email = '${email}'`);
const counts = (email: string) => sql(`select (select count(*) from jobs where owner_id = '${userId(email)}') || '|' || (select count(*) from usage_records where owner_id = '${userId(email)}') || '|' || (select count(*) from subtitle_versions where owner_id = '${userId(email)}')`).split('|').map(Number);
const latestVersion = (email: string) => sql(`select id from subtitle_versions where owner_id = '${userId(email)}' order by created_at desc limit 1`);

async function openVideo(ctx: BrowserContext, url: string): Promise<{ page: Page; cdp: CDPSession }> {
  const page = await ctx.newPage();
  await page.goto(url);
  await expect(video(page)).toHaveJSProperty('readyState', 4, { timeout: 15000 });
  return { page, cdp: await ctx.newCDPSession(page) };
}

/** 在面板开始翻译并等到完成（模拟模型） */
async function translate(ctx: BrowserContext, sw: Worker, page: Page, cdp: CDPSession, startName = '开始翻译'): Promise<void> {
  await page.bringToFront();
  const popup = await openPanel(ctx, sw);
  const start = popup.getByRole('button', { name: startName });
  await expect(start).toBeEnabled({ timeout: 20000 });
  // F10.7：面板底部只剩“字幕资料库”“设置”（任务进度已取消；这一步也用于英文、日文界面，只核对个数）
  await expect(popup.locator('.ext-links button')).toHaveCount(2);
  await start.click();
  await waitOverlay(cdp, (x) => x.marked, 20000);
  await popup.close();
}

/**
 * 只用于测试：插件用 chrome.tabs.create 自己打开的标签页，测试工具拦不到它的网络请求（会去真的 YouTube）。
 * 这里让插件先开一个空白标签页并记下要去的网址，测试再把这个标签页导航过去（之后走测试的模拟 YouTube）；
 * 插件“记下这个标签页要自动开始”与之后的全部流程不变。
 */
async function shimTabOpen(sw: Worker): Promise<void> {
  await sw.evaluate(() => {
    const g = globalThis as any;
    if (g.__vcoTabShim) return;
    g.__vcoTabShim = true;
    const orig = chrome.tabs.create.bind(chrome.tabs);
    (chrome.tabs as any).create = async (o: chrome.tabs.CreateProperties) => {
      g.__vcoNextUrl = o.url;
      return orig({ ...o, url: 'about:blank' });
    };
  });
}

async function followTab(ctx: BrowserContext, sw: Worker, opened: Promise<Page>): Promise<Page> {
  const tab = await opened;
  const url = await sw.evaluate(() => (globalThis as any).__vcoNextUrl as string);
  await tab.goto(url);
  return tab;
}

// ---------------- 测试 ----------------

test('再次打开 → 加载已保存字幕（不建任务、模型请求 0）→ 刷新自动重新显示（Q3）→ 换语言生成新的一份 → 换回来加载旧的 → 重新生成一份', async () => {
  test.setTimeout(240_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  let { page, cdp } = await openVideo(ctx, `https://www.youtube.com/watch?v=${VID1}`);
  await translate(ctx, sw, page, cdp);
  await expect.poll(() => sql(`select status from jobs where owner_id = '${userId(email)}'`), { timeout: 30000 }).toBe('completed');
  const firstVersion = latestVersion(email);
  const [jobs0, usage0] = counts(email);
  expect(jobs0).toBe(1);

  // 再次打开（关闭浏览器后）：浮窗不会自己出现；面板找到完整字幕
  await newBrowserSession(sw);
  await page.reload();
  await expect(video(page)).toHaveJSProperty('readyState', 4, { timeout: 15000 });
  await page.waitForTimeout(1500);
  expect((await overlay(cdp)).visible).toBe(false);
  let popup = await openPanel(ctx, sw);
  await expect(popup.getByText(/找到你保存的完整字幕（\d+ 月 \d+ 日 · 简体中文 · 通用）/)).toBeVisible({ timeout: 20000 });
  await expect(popup.getByRole('button', { name: '重新生成一份' })).toBeVisible();
  await expect(popup.locator('#target-language')).toBeVisible(); // Q1：选择一直显示
  await popup.screenshot({ path: `${EVIDENCE}/01-found-complete.png` });
  await popup.getByRole('button', { name: '加载已保存字幕' }).click();
  await expect(popup.getByText('字幕已加载')).toBeVisible({ timeout: 10000 });
  await expect(popup.locator('.badge.amber')).toHaveText('已保存字幕');
  await expect(popup.getByText('模型请求 0 · 未创建翻译任务')).toBeVisible();
  let s = await waitOverlay(cdp, (x) => x.visible && x.marked && x.status === '已保存字幕');
  expect(s.target).toBe('〔译〕Line number 0.');
  expect(counts(email).slice(0, 2)).toEqual([jobs0, usage0]); // 不建任务、不调用模型
  await popup.screenshot({ path: `${EVIDENCE}/02-loaded-panel.png` });
  await page.screenshot({ path: `${EVIDENCE}/02-loaded-overlay.png` });
  // 工具栏图标小圆点（显示字幕中）
  const tabId = await sw.evaluate(async () => (await chrome.tabs.query({ url: 'https://www.youtube.com/*' }))[0].id!);
  await expect.poll(() => sw.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId)).toBe('•');
  // 隐藏 / 显示字幕；关闭面板再打开仍是“字幕已加载”
  await popup.getByRole('button', { name: '隐藏字幕' }).click();
  await waitOverlay(cdp, (x) => !x.visible);
  await popup.close();
  popup = await openPanel(ctx, sw);
  await expect(popup.getByText('字幕已加载')).toBeVisible({ timeout: 20000 });
  await popup.getByRole('button', { name: '显示字幕' }).click();
  await waitOverlay(cdp, (x) => x.visible && x.marked);

  // 跳转与播放：已保存字幕按时间显示；观看位置上报（给 M3“上次看到”）
  await setTime(page, 8.5);
  s = await waitOverlay(cdp, (x) => x.target === '〔译〕Line number 4.');
  await page.evaluate(() => document.querySelector('video')!.play());
  await expect.poll(() => sql(`select coalesce(max(position_ms), -1) || '|' || coalesce(max(library_item_id), '') from watch_progress where owner_id = '${userId(email)}'`), { timeout: 20000 }).toMatch(/^\d+\|lib_/);
  expect(Number(sql(`select position_ms from watch_progress where owner_id = '${userId(email)}'`))).toBeGreaterThanOrEqual(8000);
  await page.evaluate(() => document.querySelector('video')!.pause());

  // Q3：同一浏览器刷新页面，自动重新显示
  await popup.close();
  await page.reload();
  await expect(video(page)).toHaveJSProperty('readyState', 4, { timeout: 15000 });
  s = await waitOverlay(cdp, (x) => x.visible && x.status === '已保存字幕', 15000);
  await page.screenshot({ path: `${EVIDENCE}/03-reshown-after-reload.png` });

  // 换语言或领域：没保存过的日语 → 开始翻译（新的一份）
  popup = await openPanel(ctx, sw);
  await popup.getByRole('button', { name: '换语言或领域' }).click();
  await expect(popup.getByRole('button', { name: '返回' })).toBeVisible();
  await expect(popup.getByRole('button', { name: '加载已保存字幕' })).toBeVisible({ timeout: 10000 });
  await popup.getByRole('button', { name: '返回' }).click();
  await expect(popup.getByText('字幕已加载')).toBeVisible();
  await popup.getByRole('button', { name: '换语言或领域' }).click();
  await popup.locator('#target-language').selectOption('ja');
  const start = popup.getByRole('button', { name: '开始翻译' });
  await expect(start).toBeEnabled({ timeout: 10000 });
  await expect(popup.getByRole('button', { name: '加载已保存字幕' })).toHaveCount(0);
  await popup.screenshot({ path: `${EVIDENCE}/04-change-none.png` });
  await start.click();
  await expect(popup.getByText('已完成 · 字幕已保存')).toBeVisible({ timeout: 30000 });
  expect(counts(email)).toEqual([2, counts(email)[1], 2]); // 新的一份；旧的保留
  // 任务完成后：换语言或领域 → 换回简体中文 → 加载旧的一份
  await popup.getByRole('button', { name: '换语言或领域' }).click();
  await popup.locator('#target-language').selectOption('zh-Hans');
  await expect(popup.getByRole('button', { name: '加载已保存字幕' })).toBeVisible({ timeout: 10000 });
  await popup.getByRole('button', { name: '加载已保存字幕' }).click();
  await expect(popup.getByText('字幕已加载')).toBeVisible({ timeout: 10000 });
  await waitOverlay(cdp, (x) => x.marked && x.status === '已保存字幕');
  expect(await sw.evaluate(async () => Object.values((await chrome.storage.session.get('saved')).saved ?? {}).map((v: any) => v.id))).toEqual([firstVersion]);
  expect(counts(email)[0]).toBe(2);

  // 重新生成一份：面板内二次确认 → 新任务 → 新的一份为最新，旧的保留
  await popup.getByRole('button', { name: '换语言或领域' }).click();
  await popup.getByRole('button', { name: '重新生成一份' }).click();
  await expect(popup.getByRole('alertdialog')).toContainText('会用你的模型重新翻译，可能产生费用。已保存的那一份保留，不会被覆盖。');
  await popup.screenshot({ path: `${EVIDENCE}/05-regen-confirm.png` });
  await popup.getByRole('button', { name: '生成新的一份' }).click();
  await expect(popup.getByText('已完成 · 字幕已保存')).toBeVisible({ timeout: 30000 });
  const [jobs3, , versions3] = counts(email);
  expect([jobs3, versions3]).toEqual([3, 3]);
  expect(latestVersion(email)).not.toBe(firstVersion);
  expect(sql(`select count(*) from subtitle_versions where id = '${firstVersion}'`)).toBe('1');
  await ctx.close();
});

test('Q2：部分字幕可以加载，没翻译的句子显示灰色原文；停止过的单独说明', async () => {
  test.setTimeout(180_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  const { page, cdp } = await openVideo(ctx, `https://www.youtube.com/watch?v=${VID1}`);
  await translate(ctx, sw, page, cdp);
  await expect.poll(() => sql(`select status from jobs where owner_id = '${userId(email)}'`), { timeout: 30000 }).toBe('completed');
  const ver = latestVersion(email);
  // 第 4、5 行（8–11.9 秒）没有翻译成功
  sql(`delete from translated_cues where version_id = '${ver}' and start_ms in (8000, 10000); update subtitle_versions set status = 'partial' where id = '${ver}'`);
  await newBrowserSession(sw);
  await page.reload();
  await expect(video(page)).toHaveJSProperty('readyState', 4, { timeout: 15000 });
  const popup = await openPanel(ctx, sw);
  await expect(popup.getByText(/找到你保存的部分字幕（.+）：共 12 句，2 句没有翻译成功/)).toBeVisible({ timeout: 20000 });
  // F09.3：旧承诺文字改为“接着生成”的说明；主按钮“加载并接着生成”，次按钮“只加载”
  await expect(popup.getByText('补上缺的部分：已有字幕直接显示，只处理还没有字幕的部分和没翻译成功的句子，已做过的不再花钱。')).toBeVisible();
  await expect(popup.getByRole('button', { name: '用这份，补上缺的部分' })).toBeVisible();
  await popup.screenshot({ path: `${EVIDENCE}/06-found-partial.png` });
  await popup.getByRole('button', { name: '只看已有的部分' }).click();
  await expect(popup.locator('.ext-status .badge')).toHaveText('部分字幕', { timeout: 10000 });
  await expect(popup.getByText(/部分字幕 · .+ · 2 句没有翻译成功，显示灰色原文/)).toBeVisible();
  await setTime(page, 8.5);
  let s = await waitOverlay(cdp, (x) => x.visible && x.target === 'Line number 4.');
  expect(s.targetOriginal).toBe(true);
  expect(s.status).toBe('已保存字幕 · 部分 · 灰色为没有翻译成功的原文');
  await page.screenshot({ path: `${EVIDENCE}/07-partial-overlay.png` });
  await setTime(page, 2.5);
  s = await waitOverlay(cdp, (x) => x.marked && x.target === '〔译〕Line number 1.');
  // 停止过的部分字幕：换语言或领域后重新查找，单独说明；加载后同样说明
  sql(`update jobs set status = 'cancelled' where version_id = '${ver}'`);
  await popup.getByRole('button', { name: '换语言或领域' }).click();
  await expect(popup.getByText(/翻译中途停止过，共 12 句，后面 2 句没有翻译/)).toBeVisible({ timeout: 10000 });
  await popup.screenshot({ path: `${EVIDENCE}/08-found-stopped.png` });
  await popup.getByRole('button', { name: '只看已有的部分' }).click();
  await expect(popup.getByText(/部分字幕 · .+ · 中途停止过，2 句没有翻译，显示灰色原文/)).toBeVisible({ timeout: 10000 });
  await popup.screenshot({ path: `${EVIDENCE}/08b-loaded-stopped.png` });
  await ctx.close();
});

test('M4.5 ISS-083 / ISS-094：隐藏字幕的提示按任务是否结束；“N 句没有翻译成功”下面的被拒说明（PROTO-001-v17）', async () => {
  test.setTimeout(180_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx, { model: 'slow-model' }); // 模拟翻译每次等 3 秒：任务进行中能点“隐藏字幕”
  const { page, cdp } = await openVideo(ctx, `https://www.youtube.com/watch?v=${VID1}`);
  let popup = await openPanel(ctx, sw);
  const start = popup.getByRole('button', { name: '开始翻译' });
  await expect(start).toBeEnabled({ timeout: 20000 });
  await start.click();
  // 任务进行中隐藏：保持原话
  await popup.getByRole('button', { name: '隐藏字幕' }).click();
  await expect(popup.getByText('字幕浮窗已隐藏，后台任务继续处理。')).toBeVisible();
  expect(sql(`select status from jobs where owner_id = '${userId(email)}'`)).not.toMatch(/completed|partial/);
  await popup.screenshot({ path: `${EVIDENCE}/m45-01-hidden-running.png` });
  // 隐藏期间任务结束：提示改为只说已隐藏
  await expect(popup.getByText('已完成 · 字幕已保存')).toBeVisible({ timeout: 30000 });
  await expect(popup.getByText('字幕浮窗已隐藏。', { exact: true })).toBeVisible({ timeout: 10000 });
  await expect(popup.getByText('字幕浮窗已隐藏，后台任务继续处理。')).toHaveCount(0);
  await expect(popup.locator('#refused-note')).toHaveCount(0); // 没有被拒的句子：不显示
  await popup.screenshot({ path: `${EVIDENCE}/m45-02-hidden-ended.png` });
  await popup.getByRole('button', { name: '显示字幕' }).click();
  await waitOverlay(cdp, (x) => x.visible);
  await popup.close();

  // 任务结束“部分完成”：2 句没翻译成功，其中 1 句被模型拒绝（被拒句数由后台记在这份字幕上，M4.4）
  const ver = latestVersion(email);
  sql(`delete from translated_cues where version_id = '${ver}' and start_ms in (8000, 10000); update subtitle_versions set status = 'partial', generation_metadata = generation_metadata || '{"failed_cues": 2, "refused_cues": 1}'::jsonb where id = '${ver}'; update jobs set status = 'partial' where version_id = '${ver}'`);
  popup = await openPanel(ctx, sw);
  await expect(popup.getByText('部分完成 · 2 句没有翻译成功，已保存其余字幕')).toBeVisible({ timeout: 20000 });
  await expect(popup.locator('#refused-note')).toHaveText('其中 1 句被模型拒绝翻译（服务方的安全规则）。');
  await popup.getByRole('button', { name: '隐藏字幕' }).click();
  await expect(popup.getByText('字幕浮窗已隐藏。', { exact: true })).toBeVisible();
  await popup.screenshot({ path: `${EVIDENCE}/m45-03-done-refused.png` });
  await popup.getByRole('button', { name: '显示字幕' }).click();
  await popup.close();

  // 找到你保存的部分字幕 → 只看已有的部分：两处都有被拒说明；只加载（没有任务）时隐藏只说已隐藏
  await newBrowserSession(sw);
  await page.reload();
  await expect(video(page)).toHaveJSProperty('readyState', 4, { timeout: 15000 });
  popup = await openPanel(ctx, sw);
  await expect(popup.getByText(/找到你保存的部分字幕（.+）：共 12 句，2 句没有翻译成功/)).toBeVisible({ timeout: 20000 });
  await expect(popup.locator('#refused-note')).toHaveText('其中 1 句被模型拒绝翻译（服务方的安全规则）。');
  await popup.screenshot({ path: `${EVIDENCE}/m45-04-found-refused.png` });
  await popup.getByRole('button', { name: '只看已有的部分' }).click();
  await expect(popup.getByText(/部分字幕 · .+ · 2 句没有翻译成功，显示灰色原文/)).toBeVisible({ timeout: 10000 });
  await expect(popup.locator('#loaded-status #refused-note')).toHaveText('其中 1 句被模型拒绝翻译（服务方的安全规则）。');
  await popup.getByRole('button', { name: '隐藏字幕' }).click();
  await expect(popup.getByText('字幕浮窗已隐藏。', { exact: true })).toBeVisible();
  await expect(popup.getByText('字幕浮窗已隐藏，后台任务继续处理。')).toHaveCount(0);
  await popup.screenshot({ path: `${EVIDENCE}/m45-05-loaded-hidden.png` });
  await ctx.close();
});

test('ISS-039 ①：有进行中的任务时打开这个视频的回看链接：只跳到回看位置，浮窗与面板继续显示这个任务，不加回看提示', async () => {
  test.setTimeout(240_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx, { model: 'slow-model' });
  let v = await openVideo(ctx, `https://www.youtube.com/watch?v=${VID1}`);
  await translate(ctx, sw, v.page, v.cdp);
  await expect.poll(() => sql(`select status from jobs where owner_id = '${userId(email)}'`), { timeout: 30000 }).toBe('completed');
  const ver = latestVersion(email);
  await v.page.close();
  // 这个视频再开一个要做很久的任务（300 行，模拟模型每批等 3 秒；模拟视频 620 秒）
  await ctx.unroute('https://www.youtube.com/**');
  await routeYoutube(ctx, 300);
  await newBrowserSession(sw);
  v = await openVideo(ctx, `https://www.youtube.com/watch?v=${VID1}`);
  let popup = await openPanel(ctx, sw);
  await popup.getByRole('button', { name: '重新生成一份' }).click();
  await popup.getByRole('button', { name: '生成新的一份' }).click();
  await expect(popup.getByRole('button', { name: '停止任务' })).toBeVisible({ timeout: 20000 });
  await popup.close();
  const running = sql(`select id from jobs where owner_id = '${userId(email)}' and status not in ('completed','partial','failed','cancelled') order by created_at desc limit 1`);
  expect(running).not.toBe('');
  // 同一标签页打开第一份字幕的回看链接（跳到 00:20）
  await v.page.goto(`https://www.youtube.com/watch?v=${VID1}#vco=${ver}&vco_t=20`);
  await expect.poll(() => v.page.evaluate(() => Math.round(document.querySelector('video')!.currentTime)), { timeout: 20000 }).toBeGreaterThanOrEqual(19);
  await expect.poll(() => v.page.url(), { timeout: 10000 }).toBe(`https://www.youtube.com/watch?v=${VID1}`);
  const s = await waitOverlay(v.cdp, (x) => x.visible, 20000);
  expect(s.status).not.toContain('已保存字幕');
  expect(await sw.evaluate(async () => Object.values((await chrome.storage.session.get('jobs')).jobs ?? {}))).toContain(running);
  expect(await sw.evaluate(async () => Object.keys((await chrome.storage.session.get('saved')).saved ?? {}).length)).toBe(0);
  popup = await openPanel(ctx, sw);
  await expect(popup.getByRole('button', { name: '停止任务' })).toBeVisible({ timeout: 20000 });
  await expect(popup.getByText(/回看链接/)).toHaveCount(0);
  await popup.screenshot({ path: `${EVIDENCE}/m45-replay-running-job.png` });
  await v.page.screenshot({ path: `${EVIDENCE}/m45-replay-running-job-page.png` });
  await ctx.close();
});

test('F09.3 人工字幕：部分字幕 → 加载并接着生成（只翻没翻好的句子）→ 完整；只加载后“接着生成”（Q2）；作者改过字幕时说明原因、不花钱', async () => {
  test.setTimeout(240_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  const { page, cdp } = await openVideo(ctx, `https://www.youtube.com/watch?v=${VID1}`);
  await translate(ctx, sw, page, cdp);
  await expect.poll(() => sql(`select status from jobs where owner_id = '${userId(email)}'`), { timeout: 30000 }).toBe('completed');
  const ver = latestVersion(email);
  const uid = userId(email);
  const translateCalls = () => Number(sql(`select count(*) from usage_records where owner_id = '${uid}' and operation = 'translate'`));
  const breakCues = (starts: number[]) => sql(`delete from translated_cues where version_id = '${ver}' and start_ms in (${starts.join(',')}); update subtitle_versions set status = 'partial' where id = '${ver}'`);
  const reopen = async () => {
    await newBrowserSession(sw);
    await page.reload();
    await expect(video(page)).toHaveJSProperty('readyState', 4, { timeout: 15000 });
    return openPanel(ctx, sw);
  };

  // 1. 找到部分字幕 → 加载并接着生成：只翻第 4、5 行，写进原来那一份
  breakCues([8000, 10000]);
  let calls = translateCalls();
  let popup = await reopen();
  await expect(popup.getByText(/找到你保存的部分字幕（.+）：共 12 句，2 句没有翻译成功/)).toBeVisible({ timeout: 20000 });
  await popup.screenshot({ path: `${EVIDENCE}/f093-01-found-partial-continue.png` });
  await popup.getByRole('button', { name: '用这份，补上缺的部分' }).click();
  await expect(popup.getByText('已完成 · 字幕已保存')).toBeVisible({ timeout: 30000 });
  expect(sql(`select mode || '|' || version_id from jobs where owner_id = '${uid}' order by created_at desc limit 1`)).toBe(`fill_gaps|${ver}`);
  expect(counts(email)[2]).toBe(1); // 没有另生成一份
  expect(sql(`select status from subtitle_versions where id = '${ver}'`)).toBe('complete');
  expect(sql(`select count(*) from translated_cues where version_id = '${ver}' and finalized`)).toBe('12');
  expect(translateCalls() - calls).toBe(1); // 一批，只含没翻好的 2 句
  await setTime(page, 8.5);
  await waitOverlay(cdp, (x) => x.marked && x.target === '〔译〕Line number 4.');
  await popup.close();

  // 2. 只加载后，在“字幕已加载 · 部分字幕”状态点“接着生成”（Q2）
  breakCues([12000]);
  calls = translateCalls();
  popup = await reopen();
  await popup.getByRole('button', { name: '只看已有的部分' }).click({ timeout: 20000 });
  await expect(popup.locator('.ext-status .badge')).toHaveText('部分字幕', { timeout: 10000 });
  await popup.screenshot({ path: `${EVIDENCE}/f093-02-loaded-continue.png` });
  await popup.getByRole('button', { name: '补上缺的部分', exact: true }).click();
  await expect(popup.getByText('已完成 · 字幕已保存')).toBeVisible({ timeout: 30000 });
  expect(translateCalls() - calls).toBe(1);
  expect(sql(`select status from subtitle_versions where id = '${ver}'`)).toBe('complete');
  await popup.close();

  // 3. 再次打开：显示“找到你保存的完整字幕”，直接加载，模型请求 0
  popup = await reopen();
  await expect(popup.getByText(/找到你保存的完整字幕/)).toBeVisible({ timeout: 20000 });
  await expect(popup.getByRole('button', { name: '用这份，补上缺的部分' })).toHaveCount(0);
  await popup.close();

  // 4. 作者改过人工字幕：说明原因；原来那一份不变；不调用模型
  breakCues([14000]);
  await ctx.unroute('https://www.youtube.com/**');
  await routeYoutube(ctx, 12, true);
  calls = translateCalls();
  popup = await reopen();
  await popup.getByRole('button', { name: '用这份，补上缺的部分' }).click({ timeout: 20000 });
  await expect(popup.getByText(/这个视频的人工字幕已被作者修改，不能在原来的字幕上接着生成/)).toBeVisible({ timeout: 20000 });
  await popup.screenshot({ path: `${EVIDENCE}/f093-03-captions-changed.png` });
  expect(sql(`select status || '|' || error_code from jobs where owner_id = '${uid}' order by created_at desc limit 1`)).toBe('failed|source.changed');
  expect(sql(`select status from subtitle_versions where id = '${ver}'`)).toBe('partial');
  expect(translateCalls()).toBe(calls);
  await ctx.close();
});

// PLAN-006-v2-ISS-088-089-r1 T-e、T-f：面板开着时页面换成另一个视频，再点开始 / 补上缺的部分 → 不建任务、不花钱，面板换成当前视频并提示“视频变了”
test('r1 T-e / T-f：YouTube 面板开着时页面换了视频——点“开始翻译”或已加载字幕后的“补上缺的部分”都不建任务，提示视频变了', async () => {
  test.setTimeout(180_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  const uid = userId(email);
  const jobCount = () => Number(sql(`select count(*) from jobs where owner_id = '${uid}'`));
  const MOVED = '页面上的视频变了，已换成当前视频，请确认后再开始。';

  // T-e：开始翻译
  const { page, cdp } = await openVideo(ctx, `https://www.youtube.com/watch?v=${VID1}`);
  let popup = await openPanel(ctx, sw);
  await expect(popup.locator('.ext-target b')).toHaveText(`VCO saved test ${VID1}`, { timeout: 20000 });
  await expect(popup.getByRole('button', { name: '开始翻译', exact: true })).toBeEnabled({ timeout: 20000 });
  await page.goto(`https://www.youtube.com/watch?v=${VID2}`);
  await expect(video(page)).toHaveJSProperty('readyState', 4, { timeout: 15000 });
  let jobs0 = jobCount();
  await popup.getByRole('button', { name: '开始翻译', exact: true }).click();
  await expect(popup.locator('.ext-body')).toContainText(MOVED, { timeout: 20000 });
  await expect(popup.locator('.ext-target b')).toHaveText(`VCO saved test ${VID2}`, { timeout: 20000 });
  expect(jobCount()).toBe(jobs0);
  await popup.screenshot({ path: `${EVIDENCE}/r1-01-youtube-moved.png` });
  await popup.close();

  // T-f：VID1 有部分字幕 → 只看已有的部分 → 页面换成 VID2 → 补上缺的部分
  await page.goto(`https://www.youtube.com/watch?v=${VID1}`);
  await expect(video(page)).toHaveJSProperty('readyState', 4, { timeout: 15000 });
  await translate(ctx, sw, page, cdp);
  await expect.poll(() => sql(`select status from jobs where owner_id = '${uid}'`), { timeout: 30000 }).toBe('completed');
  const ver = latestVersion(email);
  sql(`delete from translated_cues where version_id = '${ver}' and start_ms in (8000); update subtitle_versions set status = 'partial' where id = '${ver}'`);
  await newBrowserSession(sw);
  await page.reload();
  await expect(video(page)).toHaveJSProperty('readyState', 4, { timeout: 15000 });
  popup = await openPanel(ctx, sw);
  await popup.getByRole('button', { name: '只看已有的部分' }).click({ timeout: 20000 });
  await expect(popup.getByRole('button', { name: '补上缺的部分', exact: true })).toBeVisible({ timeout: 10000 });
  await page.goto(`https://www.youtube.com/watch?v=${VID2}`);
  await expect(video(page)).toHaveJSProperty('readyState', 4, { timeout: 15000 });
  jobs0 = jobCount();
  await popup.getByRole('button', { name: '补上缺的部分', exact: true }).click();
  await expect(popup.locator('.ext-body')).toContainText(MOVED, { timeout: 20000 });
  await expect(popup.locator('.ext-target b')).toHaveText(`VCO saved test ${VID2}`, { timeout: 20000 });
  expect(jobCount()).toBe(jobs0);
  expect(sql(`select status from subtitle_versions where id = '${ver}'`)).toBe('partial'); // 原来那一份不变
  await popup.screenshot({ path: `${EVIDENCE}/r1-02-youtube-continue-moved.png` });
  await ctx.close();
});

test('F10.7-v2 资料库“在原站接着生成”（人工字幕）：插件打开原视频、跳到缺口、自动接着翻译（不用开面板）；刷新不再开始；作者改过时说明原因、不花钱', async () => {
  test.setTimeout(240_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { site, email, sw } = await setup(ctx);
  const { page, cdp } = await openVideo(ctx, `https://www.youtube.com/watch?v=${VID1}`);
  await translate(ctx, sw, page, cdp);
  await expect.poll(() => sql(`select status from jobs where owner_id = '${userId(email)}'`), { timeout: 30000 }).toBe('completed');
  await page.close();
  const ver = latestVersion(email);
  const uid = userId(email);
  const item = sql(`select id from library_items where subtitle_version_id = '${ver}'`);
  const translateCalls = () => Number(sql(`select count(*) from usage_records where owner_id = '${uid}' and operation = 'translate'`));
  const jobCount = () => Number(sql(`select count(*) from jobs where owner_id = '${uid}'`));
  const breakCues = (starts: number[]) => sql(`delete from translated_cues where version_id = '${ver}' and start_ms in (${starts.join(',')}); update subtitle_versions set status = 'partial' where id = '${ver}'`);
  const continueFromSite = async () => {
    await site.bringToFront();
    await site.goto(`${BASE}/library/${item}`);
    await site.click('[data-continue]');
    await expect(site.locator('dialog[open] [data-cont-auto]')).toContainText('并自动开始接着生成');
    await shimTabOpen(sw);
    const opened = ctx.waitForEvent('page');
    await site.click('dialog[open] [data-cont-go]');
    await expect(site.locator('#toast')).toHaveText('已在新标签打开原视频');
    const tab = await followTab(ctx, sw, opened);
    return { tab, cdp: await ctx.newCDPSession(tab) };
  };

  // 1. 第 4、5 行没翻译成功（08 秒起）→ 网站点“打开并开始”：插件打开原视频并跳到 8 秒，自动只翻这 2 句，完整
  breakCues([8000, 10000]);
  await newBrowserSession(sw);
  let calls = translateCalls();
  const jobs0 = jobCount();
  let t = await continueFromSite();
  await expect.poll(() => t.tab.url(), { timeout: 15000 }).not.toContain('vco='); // 回看参数用完即去掉
  await waitOverlay(t.cdp, (x) => x.foot.includes('正在接着生成'), 20000);
  await t.tab.screenshot({ path: `${EVIDENCE}/f107v2-01-auto-started.png` });
  expect(await t.tab.evaluate(() => document.querySelector('video')!.currentTime)).toBeGreaterThanOrEqual(7);
  await expect.poll(() => sql(`select status from subtitle_versions where id = '${ver}'`), { timeout: 30000 }).toBe('complete');
  expect(jobCount() - jobs0).toBe(1);
  expect(sql(`select mode || '|' || version_id || '|' || status from jobs where owner_id = '${uid}' order by created_at desc limit 1`)).toBe(`fill_gaps|${ver}|completed`);
  expect(translateCalls() - calls).toBe(1); // 一批，只含没翻好的 2 句
  // 2. 刷新这个页面：只加载，不再自动开始（只开始一次）
  breakCues([12000]);
  await t.tab.reload();
  await expect(video(t.tab)).toHaveJSProperty('readyState', 4, { timeout: 15000 });
  await t.tab.waitForTimeout(4000);
  expect(jobCount() - jobs0).toBe(1);
  await t.tab.close();

  // 3. 作者改过人工字幕：浮窗说明原因；任务以 source.changed 结束；原来那一份不变；不调用模型
  await ctx.unroute('https://www.youtube.com/**');
  await routeYoutube(ctx, 12, true);
  await newBrowserSession(sw);
  calls = translateCalls();
  t = await continueFromSite();
  await waitOverlay(t.cdp, (x) => x.foot.includes('人工字幕已被作者修改'), 30000);
  await t.tab.screenshot({ path: `${EVIDENCE}/f107v2-02-auto-changed.png` });
  expect(sql(`select status || '|' || error_code from jobs where owner_id = '${uid}' order by created_at desc limit 1`)).toBe('failed|source.changed');
  expect(sql(`select status from subtitle_versions where id = '${ver}'`)).toBe('partial');
  expect(translateCalls()).toBe(calls);
  await ctx.close();
});

test('F10.7-v2 自动开始：这份已经完整 → 只加载、浮窗说明，不建任务；不存在或格式不对的字幕编号不打开标签页', async () => {
  test.setTimeout(180_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { site, email, sw } = await setup(ctx);
  const { page, cdp } = await openVideo(ctx, `https://www.youtube.com/watch?v=${VID1}`);
  await translate(ctx, sw, page, cdp);
  await expect.poll(() => sql(`select status from jobs where owner_id = '${userId(email)}'`), { timeout: 30000 }).toBe('completed');
  await page.close();
  const ver = latestVersion(email);
  const uid = userId(email);
  const jobs0 = Number(sql(`select count(*) from jobs where owner_id = '${uid}'`));
  await newBrowserSession(sw);
  // 网站说明框打开后这一份已被补完：直接请求插件（网站上已经不给按钮）
  const reply = (versionId: string) => site.evaluate((v) => new Promise((r) => chrome.runtime.sendMessage('kmokjkeacfimiihgepihgejlopjfkfbe', { type: 'vco.continue', versionId: v, ms: 0 }, r)), versionId);
  await shimTabOpen(sw);
  const opened = ctx.waitForEvent('page');
  expect(await reply(ver)).toEqual({ ok: true });
  const tab = await followTab(ctx, sw, opened);
  const tcdp = await ctx.newCDPSession(tab);
  await waitOverlay(tcdp, (x) => x.foot.includes('这份字幕已经完整'), 20000);
  expect(Number(sql(`select count(*) from jobs where owner_id = '${uid}'`))).toBe(jobs0);
  // 结果类说明不会一直留着：约 30 秒后回到平时的底注（独立审查中 1）
  await tab.evaluate(() => void document.querySelector('video')!.play());
  await waitOverlay(tcdp, (x) => !x.foot.includes('这份字幕已经完整'), 40000);
  await tab.close();
  // 不存在 / 不是自己的字幕：不打开任何标签页
  const pages = ctx.pages().length;
  expect(await reply('sub_doesnotexist000')).toEqual({ ok: false, reason: 'not_found' });
  expect(await reply('../bad')).toEqual({ ok: false, reason: 'bad_request' });
  expect(ctx.pages().length).toBe(pages);
  await ctx.close();
});

test('回看链接：正常加载并跳转、去掉参数；不让跳转；视频不对；不存在；恶意参数', async () => {
  test.setTimeout(240_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  let v = await openVideo(ctx, `https://www.youtube.com/watch?v=${VID1}`);
  await translate(ctx, sw, v.page, v.cdp);
  await expect.poll(() => sql(`select status from jobs where owner_id = '${userId(email)}'`), { timeout: 30000 }).toBe('completed');
  const ver = latestVersion(email);
  await v.page.close();
  const [jobs0, usage0] = counts(email);

  // 正常：自动加载并跳到 00:30，地址栏去掉参数
  await newBrowserSession(sw);
  v = await openVideo(ctx, `https://www.youtube.com/watch?v=${VID1}#vco=${ver}&vco_t=30`);
  await waitOverlay(v.cdp, (x) => x.visible && x.status === '已保存字幕', 20000);
  await expect.poll(() => v.page.evaluate(() => Math.round(document.querySelector('video')!.currentTime)), { timeout: 10000 }).toBeGreaterThanOrEqual(29);
  await expect.poll(() => v.page.url(), { timeout: 10000 }).toBe(`https://www.youtube.com/watch?v=${VID1}`);
  let popup = await openPanel(ctx, sw);
  await expect(popup.getByText('已从回看链接加载字幕，并跳到 00:30。')).toBeVisible({ timeout: 20000 });
  await expect(popup.getByText('字幕已加载')).toBeVisible();
  await popup.screenshot({ path: `${EVIDENCE}/09-replay-ok.png` });
  await v.page.screenshot({ path: `${EVIDENCE}/09-replay-ok-page.png` });
  expect(counts(email).slice(0, 2)).toEqual([jobs0, usage0]);
  await popup.close();
  await v.page.close();

  // 页面不让自动跳转：字幕照常加载，提示手动拖到 00:30
  await newBrowserSession(sw);
  v = await openVideo(ctx, `https://www.youtube.com/watch?v=${VID1}&noseek=1#vco=${ver}&vco_t=30`);
  await waitOverlay(v.cdp, (x) => x.visible && x.status === '已保存字幕', 20000);
  // 跳转后约 1.5 秒确认是否生效，之后地址栏参数去掉
  await expect.poll(() => v.page.url(), { timeout: 10000 }).toBe(`https://www.youtube.com/watch?v=${VID1}&noseek=1`);
  expect(await v.page.evaluate(() => Math.round(document.querySelector('video')!.currentTime))).toBeLessThan(5);
  popup = await openPanel(ctx, sw);
  await expect(popup.getByText('已从回看链接加载字幕，但这个页面不让自动跳转。请手动拖到 00:30。')).toBeVisible({ timeout: 20000 });
  await popup.screenshot({ path: `${EVIDENCE}/10-replay-seekfail.png` });
  await popup.close();
  await v.page.close();

  // ISS-039 ⑤：片头广告期间不跳（广告时跳转会被拉回开头）；广告结束后再跳到 00:30，不提示“不让跳转”
  await newBrowserSession(sw);
  v = await openVideo(ctx, `https://www.youtube.com/watch?v=${VID1}&ad=4#vco=${ver}&vco_t=30`);
  await waitOverlay(v.cdp, (x) => x.visible && x.status === '已保存字幕', 20000);
  await expect.poll(() => v.page.evaluate(() => Math.round(document.querySelector('video')!.currentTime)), { timeout: 15000 }).toBeGreaterThanOrEqual(29);
  expect(await v.page.evaluate(() => document.getElementById('movie_player')!.classList.contains('ad-showing'))).toBe(false);
  await expect.poll(() => v.page.url(), { timeout: 10000 }).toBe(`https://www.youtube.com/watch?v=${VID1}&ad=4`); // 跳转确认后去掉参数
  popup = await openPanel(ctx, sw);
  await expect(popup.getByText('已从回看链接加载字幕，并跳到 00:30。')).toBeVisible({ timeout: 20000 });
  await expect(popup.getByText(/不让自动跳转/)).toHaveCount(0);
  await popup.screenshot({ path: `${EVIDENCE}/m45-replay-after-ad.png` });
  await popup.close();
  await v.page.close();

  // ISS-039 ④：等待跳转期间在站内换了视频 → 放弃跳转，15 秒后不提示“不让跳转”
  await newBrowserSession(sw);
  {
    const p = await ctx.newPage(); // 页面上一直没有视频元素：插件等着跳转
    await p.goto(`https://www.youtube.com/watch?v=${VID1}&novideo=1#vco=${ver}&vco_t=30`);
    await expect.poll(() => sw.evaluate(async () => Object.keys((await chrome.storage.session.get('saved')).saved ?? {}).length), { timeout: 20000 }).toBe(1); // 字幕已加载、开始等跳转
    // 站内换到另一个视频（与真实 YouTube 一样不重新载入页面：地址变、播放器换成新视频）
    await p.evaluate(([id, src]) => {
      history.pushState({}, '', `/watch?v=${id}`);
      const mp = document.getElementById('movie_player') as any;
      const pr = mp.getPlayerResponse();
      pr.videoDetails.videoId = id;
      pr.videoDetails.title = `VCO saved test ${id}`;
      const v = document.createElement('video');
      Object.assign(v, { className: 'html5-main-video', src, muted: true, playsInline: true, preload: 'auto' });
      mp.append(v);
    }, [VID2, videoUrl]);
    await expect(video(p)).toHaveJSProperty('readyState', 4, { timeout: 15000 });
    await p.waitForTimeout(16_000);
    popup = await openPanel(ctx, sw);
    await expect(popup.getByRole('button', { name: '开始翻译' })).toBeVisible({ timeout: 20000 });
    await expect(popup.getByText(/不让自动跳转/)).toHaveCount(0);
    await popup.screenshot({ path: `${EVIDENCE}/m45-replay-switched.png` });
    await popup.close();
    await p.close();
  }

  // 视频不对：不加载并说明，参数去掉，可在下面选择后加载或开始翻译
  await newBrowserSession(sw);
  v = await openVideo(ctx, `https://www.youtube.com/watch?v=${VID2}#vco=${ver}&vco_t=30`);
  await expect.poll(() => v.page.url(), { timeout: 10000 }).toBe(`https://www.youtube.com/watch?v=${VID2}`);
  await v.page.waitForTimeout(1500);
  expect((await overlay(v.cdp)).visible).toBe(false);
  popup = await openPanel(ctx, sw);
  await expect(popup.getByText('回看链接对应的不是这个视频，没有加载字幕。可以在下面选择语言后加载或开始翻译。')).toBeVisible({ timeout: 20000 });
  await expect(popup.getByRole('button', { name: '开始翻译' })).toBeEnabled({ timeout: 10000 });
  await popup.screenshot({ path: `${EVIDENCE}/11-replay-mismatch.png` });
  await popup.close();
  await v.page.close();

  // 不存在（或不是你的，同样处理）
  for (const forged of ['sub_zz00forged', 'sub_' + 'a'.repeat(24)]) {
    v = await openVideo(ctx, `https://www.youtube.com/watch?v=${VID1}#vco=${forged}&vco_t=30`);
    await expect.poll(() => v.page.url(), { timeout: 10000 }).toBe(`https://www.youtube.com/watch?v=${VID1}`);
    popup = await openPanel(ctx, sw);
    await expect(popup.getByText('回看链接里的字幕不存在，或不是你的，没有加载。可以在下面选择语言后加载或开始翻译。')).toBeVisible({ timeout: 20000 });
    expect((await overlay(v.cdp)).visible).toBe(false);
    await popup.close();
    await v.page.close();
  }
  // 恶意参数：不加载、不报错细节，参数去掉
  v = await openVideo(ctx, `https://www.youtube.com/watch?v=${VID1}#vco=%3Cscript%3Ealert(1)%3C/script%3E&vco_t=30`);
  await expect.poll(() => v.page.url(), { timeout: 10000 }).toBe(`https://www.youtube.com/watch?v=${VID1}`);
  popup = await openPanel(ctx, sw);
  await expect(popup.getByRole('button', { name: '加载已保存字幕' })).toBeVisible({ timeout: 20000 });
  await expect(popup.locator('.notice.warn')).toHaveCount(0);
  expect((await overlay(v.cdp)).visible).toBe(false);
  await ctx.close();
});

test('回看链接：未登录时说明，登录后自动加载', async () => {
  test.setTimeout(180_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { email, sw, site } = await setup(ctx);
  let v = await openVideo(ctx, `https://www.youtube.com/watch?v=${VID1}`);
  await translate(ctx, sw, v.page, v.cdp);
  await expect.poll(() => sql(`select status from jobs where owner_id = '${userId(email)}'`), { timeout: 30000 }).toBe('completed');
  const ver = latestVersion(email);
  await v.page.close();
  // 插件登录失效（网站仍登录）：清掉插件存的登录，与续期失败时插件清掉的相同；不是用户点“退出”（F04.11 起点“退出”会连网站一起退出）
  await sw.evaluate(async () => {
    await chrome.storage.session.remove(['access', 'jobs', 'saved']);
    await chrome.storage.local.remove(['refresh', 'user']);
  });
  v = await openVideo(ctx, `https://www.youtube.com/watch?v=${VID1}#vco=${ver}&vco_t=30`);
  const popup = await openPanel(ctx, sw);
  await expect(popup.getByText('这是一个回看链接。登录后会自动加载其中的字幕。')).toBeVisible({ timeout: 20000 });
  await expect(popup.getByRole('button', { name: '登录 / 注册' })).toBeVisible();
  await popup.screenshot({ path: `${EVIDENCE}/12-replay-login.png` });
  expect(v.page.url()).toContain('#vco='); // 未加载前保留参数
  expect((await overlay(v.cdp)).visible).toBe(false);
  // 网站已登录：打开网站时插件跟随登录 → 自动加载并跳转
  await site.goto(`${BASE}/install`);
  await expect.poll(() => sw.evaluate(async () => !!(await chrome.storage.local.get('refresh')).refresh), { timeout: 20000 }).toBe(true);
  await waitOverlay(v.cdp, (x) => x.visible && x.status === '已保存字幕', 20000);
  await expect.poll(() => v.page.evaluate(() => Math.round(document.querySelector('video')!.currentTime)), { timeout: 10000 }).toBeGreaterThanOrEqual(29);
  await expect.poll(() => v.page.url(), { timeout: 10000 }).toBe(`https://www.youtube.com/watch?v=${VID1}`);
  await v.page.screenshot({ path: `${EVIDENCE}/12b-replay-after-login.png` });
  await ctx.close();
});

test('查找时断网（可重试）、加载时服务不可用、加载时登录失效', async () => {
  test.setTimeout(180_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  const { page, cdp } = await openVideo(ctx, `https://www.youtube.com/watch?v=${VID1}`);
  await translate(ctx, sw, page, cdp);
  await expect.poll(() => sql(`select status from jobs where owner_id = '${userId(email)}'`), { timeout: 30000 }).toBe('completed');
  await newBrowserSession(sw);
  await page.reload();
  await expect(video(page)).toHaveJSProperty('readyState', 4, { timeout: 15000 });
  // 查找失败：说明 + 重试，不能开始
  await failRequests(sw, '/subtitle-matches');
  const popup = await openPanel(ctx, sw);
  await expect(popup.getByText('暂时无法查找已保存字幕，请稍后再试。')).toBeVisible({ timeout: 20000 });
  await expect(popup.getByRole('button', { name: '开始翻译' })).toHaveCount(0);
  await popup.screenshot({ path: `${EVIDENCE}/13-lookup-failed.png` });
  await failRequests(sw, null);
  await popup.getByRole('button', { name: '重试' }).click();
  await expect(popup.getByRole('button', { name: '加载已保存字幕' })).toBeVisible({ timeout: 10000 });
  // 加载失败：说明，可再点
  await failRequests(sw, '/subtitle-versions/');
  await popup.getByRole('button', { name: '加载已保存字幕' }).click();
  await expect(popup.getByText('暂时无法加载已保存字幕，请稍后再试。')).toBeVisible({ timeout: 10000 });
  expect((await overlay(cdp)).visible).toBe(false);
  await popup.screenshot({ path: `${EVIDENCE}/14-load-failed.png` });
  await failRequests(sw, null);
  // 恢复后加载成功，插件记下这一份（Q3）
  await popup.getByRole('button', { name: '加载已保存字幕' }).click();
  await expect(popup.getByText('字幕已加载')).toBeVisible({ timeout: 10000 });
  const savedIds = () => sw.evaluate(async () => Object.keys((await chrome.storage.session.get('saved')).saved ?? {}).length);
  expect(await savedIds()).toBe(1);
  await popup.getByRole('button', { name: '换语言或领域' }).click();
  await expect(popup.getByRole('button', { name: '加载已保存字幕' })).toBeVisible({ timeout: 10000 });
  // 加载时登录失效：登录页说明“登录后可以继续加载”；加载过的已保存字幕记录随登录清除（换账户后不显示上一个账户的字幕）
  sql(`update sessions set revoked_at = now() where user_id = '${userId(email)}' and kind = 'extension'`);
  await popup.getByRole('button', { name: '加载已保存字幕' }).click();
  await expect(popup.getByText('登录已失效，请重新登录。登录后可以继续加载。')).toBeVisible({ timeout: 15000 });
  await expect(popup.getByRole('button', { name: '登录 / 注册' })).toBeVisible();
  await popup.screenshot({ path: `${EVIDENCE}/15-auth-lost.png` });
  expect(await savedIds()).toBe(0);
  await ctx.close();
});

for (const [locale, lang, start, found, loaded] of [
  ['en-US', 'en', 'Start translating', 'Found your saved complete subtitles', 'Subtitles loaded'],
  ['ja-JP', 'ja', '翻訳を開始', '保存済みの完全な字幕が見つかりました', '字幕を読み込みました'],
] as const) {
  test(`界面语言 ${lang}：找到已保存字幕、字幕已加载`, async () => {
    test.setTimeout(120_000);
    const ctx = await withExtension(locale);
    await routeYoutube(ctx);
    const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
    const site = await ctx.newPage();
    const email = uniq();
    await site.goto(`${BASE}/login?next=/install`);
    await passwordLogin(site, email);
    await expect(site).toHaveURL(/\/install/);
    await expect.poll(() => sw.evaluate(async () => !!(await chrome.storage.local.get('refresh')).refresh), { timeout: 15000 }).toBe(true);
    const saved = await api(site, 'POST', '/model-profiles', { purpose: 'translation', protocol: 'openai_compatible', endpoint: 'https://api.example.com/v1', model: 'fast-model', api_key: 'sk-f091-test-0001' });
    await api(site, 'POST', `/model-profiles/${saved.body.id}/test`);
    const { page, cdp } = await openVideo(ctx, `https://www.youtube.com/watch?v=${VID1}`);
    await translate(ctx, sw, page, cdp, start);
    await expect.poll(() => sql(`select status from jobs where owner_id = '${userId(email)}'`), { timeout: 30000 }).toBe('completed');
    await newBrowserSession(sw);
    await page.reload();
    await expect(video(page)).toHaveJSProperty('readyState', 4, { timeout: 15000 });
    const popup = await openPanel(ctx, sw);
    await expect(popup.getByText(found)).toBeVisible({ timeout: 20000 });
    expect(await popup.locator('body').innerText()).not.toMatch(/popup\.saved|overlay\./);
    await popup.screenshot({ path: `${EVIDENCE}/lang-${lang}-found.png` });
    await popup.locator('.btn.primary').click();
    await expect(popup.getByText(loaded)).toBeVisible({ timeout: 10000 });
    const text = await popup.locator('.ext-body').innerText();
    expect(text).not.toMatch(/popup\.saved|overlay\./);
    if (lang === 'en') expect(text.replace(/VCO saved test \w+/g, '')).not.toMatch(/[㐀-鿿]/);
    await waitOverlay(cdp, (x) => x.visible && x.status === (lang === 'en' ? 'Saved subtitles' : '保存済みの字幕'));
    await popup.screenshot({ path: `${EVIDENCE}/lang-${lang}-loaded.png` });
    await ctx.close();
  });
}
