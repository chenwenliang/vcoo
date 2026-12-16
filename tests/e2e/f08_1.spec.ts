/**
 * F08.1 字幕浮窗与播放同步：浏览器联调（模拟环境）。
 * - 真实后端 + 真实网站 + 已加载的插件；模型为开发用模拟服务（scripts/e2e.sh 切换）。结果属“模拟”，不是真实模型证据。
 * - 视频页为本机测试页：把 https://www.youtube.com/watch?v=… 指向带模拟播放器（真实 <video>）的页面，插件按真实网址注入脚本。
 * - 浮窗在 closed shadow root 中（网页读不到）；测试通过开发者协议（CDP，pierce）读取与点击，只用于测试。
 */
import { chromium, expect, test, type BrowserContext, type CDPSession, type Page, type Worker } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { passwordLogin } from './helpers/auth';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
// 独立的测试服务（scripts/e2e-stack.sh）：网站 8810、数据库 vco_e2e、测试用插件 dist-e2e；不使用开发服务
const EXT_DIR = path.join(ROOT, 'apps/extension/dist-e2e');
const EVIDENCE = path.resolve(ROOT, process.env.VCO_F081_EVIDENCE ?? 'docs/m2/F08.1/e2e');
const BASE = 'http://127.0.0.1:8810';
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
const VID1 = 'VcoTestVid1';
const VID2 = 'VcoTestVid2';
// 插件取字幕时会去掉标签、还原转义字符：用转义写法让“看起来像网页代码”的文字留到浮窗，检验浮窗只按纯文字显示
const HOSTILE_RAW = '&lt;img src=x onerror="window.__pwned=1"&gt;&lt;script&gt;window.__pwned=2&lt;/script&gt;&lt;b&gt;bold&lt;/b&gt; plain text.';
const HOSTILE = '<img src=x onerror="window.__pwned=1"><script>window.__pwned=2</script><b>bold</b> plain text.';

fs.mkdirSync(EVIDENCE, { recursive: true });
const sql = (q: string) => execFileSync('psql', [DB, '-At', '-c', q], { encoding: 'utf8' }).trim();
const uniq = () => `f081-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;

// ---------------- 测试视频（经同一网址提供，支持跳转所需的 Range 请求） ----------------

const videoUrl = 'https://www.youtube.com/vco-test/v.webm';
let videoData: Buffer;

test.beforeAll(() => {
  const file = path.join(os.tmpdir(), 'vco-f081-test-620.webm');
  if (!fs.existsSync(file)) {
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=gray:s=320x180:r=10:d=620', '-c:v', 'libvpx', '-b:v', '40k', file]);
  }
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

/** 字幕：每 2 秒一行；第 5、6 行是同一句（测试按行译文）；第 10 行是恶意文字 */
function captions(n: number, step = 2000) {
  const events = [];
  for (let i = 0; i < n; i++) {
    let text = `Line number ${i}.`;
    if (i === 5) text = 'This sentence is split';
    if (i === 6) text = 'across two lines.';
    if (i === 10) text = HOSTILE_RAW;
    events.push({ tStartMs: i * step, dDurationMs: step - 100, segs: [{ utf8: text }] });
  }
  return JSON.stringify({ events });
}

function fakeYoutube(id: string, title: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title} - YouTube</title>
<style>body{margin:0;font-family:sans-serif}#movie_player{width:800px;height:450px;margin:60px 0 0 40px;background:#000}#movie_player video{width:100%;height:100%}.below{margin:16px 40px;height:1400px}</style></head>
<body><div id="movie_player"><video class="html5-main-video" src="${videoUrl}" muted playsinline preload="auto"></video></div>
<div class="below"><h1 id="title">${title}</h1><button id="fs-player">fs player</button><button id="fs-video">fs video</button><button id="nav2">to video 2</button><button id="nav1">to video 1</button></div>
<script>
const mk = (vid, t) => ({ videoDetails: { videoId: vid, title: t, author: 'VCO test', lengthSeconds: '620', isLive: false }, playabilityStatus: { status: 'OK' },
  captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ languageCode: 'en', name: { simpleText: 'English' }, baseUrl: 'https://www.youtube.com/api/timedtext?v=' + vid + '&lang=en', kind: '' }], audioTracks: [{ defaultCaptionTrackIndex: 0 }] } } });
let pr = mk('${id}', '${title}');
const mp = document.getElementById('movie_player');
mp.getPlayerResponse = () => pr;
// 与真实播放器一样：插件让播放器打开某种语言的字幕时，播放器自己请求一次（插件只在取字幕期间旁听，S2b）
{ const p = document.getElementById('movie_player'); let cc = null;
  p.getOption = (m, k) => (k === 'track' ? cc : k === 'tracklist' ? [{ languageCode: 'en', kind: '' }] : null);
  p.setOption = (m, k, v) => { if (k !== 'track') return; cc = v && v.languageCode ? v : null; if (cc) fetch('/api/timedtext?v=' + p.getPlayerResponse().videoDetails.videoId + '&lang=' + cc.languageCode + '&pot=test&fmt=json3'); };
  p.loadModule = () => {}; p.unloadModule = () => { cc = null; }; }
// 与真实播放器一样请求一次字幕（插件旁听这次请求）
const load = (vid) => fetch('/api/timedtext?v=' + vid + '&lang=en&pot=test&fmt=json3');
load('${id}');
document.getElementById('fs-player').onclick = () => mp.requestFullscreen();
document.getElementById('fs-video').onclick = () => mp.querySelector('video').requestFullscreen();
document.getElementById('nav2').onclick = () => { history.pushState({}, '', '/watch?v=${VID2}'); pr = mk('${VID2}', 'Second video'); load('${VID2}'); };
document.getElementById('nav1').onclick = () => { history.pushState({}, '', '/watch?v=${id}'); pr = mk('${id}', '${title}'); };
</script></body></html>`;
}

async function routeYoutube(ctx: BrowserContext, cueCount = 40, step = 2000) {
  await ctx.route('https://www.youtube.com/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/watch') {
      const v = u.searchParams.get('v') ?? VID1;
      return route.fulfill({ status: 200, contentType: 'text/html', body: fakeYoutube(v, v === VID2 ? 'Second video' : 'VCO overlay test') });
    }
    if (u.pathname === '/api/timedtext') return route.fulfill({ status: 200, contentType: 'application/json', body: captions(cueCount, step) });
    if (u.pathname === '/vco-test/v.webm') return route.fulfill(videoResponse(route.request().headers()['range']));
    return route.fulfill({ status: 404, body: '' });
  });
}

// ---------------- 账户与插件 ----------------

async function withExtension(locale = 'zh-CN'): Promise<BrowserContext> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-f081-'));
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

/** 网站登录（插件自动跟随）+ 配置可用的翻译服务（模拟） */
async function setup(ctx: BrowserContext, model = 'slow-model'): Promise<{ site: Page; email: string; sw: Worker }> {
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  const site = await ctx.newPage();
  const email = uniq();
  await site.goto(`${BASE}/login?next=/install`);
  await passwordLogin(site, email);
  await expect(site).toHaveURL(/\/install/);
  await expect(site.locator('.install-status li').nth(2)).toContainText('已登录');
  await setModel(site, model);
  return { site, email, sw };
}

async function setModel(site: Page, model: string) {
  const saved = await api(site, 'POST', '/model-profiles', { purpose: 'translation', protocol: 'openai_compatible', endpoint: 'https://api.example.com/v1', model, api_key: 'sk-f081-test-0001' });
  expect(saved.status).toBe(200);
  const tested = await api(site, 'POST', `/model-profiles/${saved.body.id}/test`);
  expect(tested.status).toBe(200);
}

async function openPanel(ctx: BrowserContext, sw: Worker): Promise<Page> {
  const popupP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('popup.html'), timeout: 10000 });
  // 面板以独立窗口打开、不抢焦点：后台查询“当前标签页”时仍是视频页
  await sw.evaluate(() => chrome.windows.create({ url: chrome.runtime.getURL('popup.html'), type: 'popup', width: 380, height: 760, focused: false }));
  const popup = await popupP;
  await popup.waitForLoadState();
  return popup;
}

async function startFromPanel(ctx: BrowserContext, sw: Worker, video: Page): Promise<Page> {
  await video.bringToFront();
  const popup = await openPanel(ctx, sw);
  const start = popup.getByRole('button', { name: '开始翻译' });
  await expect(start).toBeEnabled({ timeout: 20000 });
  await start.click();
  return popup;
}

// ---------------- 读取 / 操作浮窗（closed shadow root） ----------------

interface OverlayState {
  present: boolean;
  visible: boolean;
  status: string;
  sim: string;
  source: string | null;
  target: string;
  targetOriginal: boolean;
  marked: boolean;
  footer: string;
  bilingual: string;
  fontSize: string;
  rect: { x: number; y: number; width: number; height: number } | null;
  parentId: string;
  modal: boolean;
  /** F08.1-v2：整句文字、段数、当前段序号；专注模式按钮文字、蒙版是否显示 */
  fullSource: string | null;
  fullTarget: string;
  segs: number;
  curIndex: number;
  focusBtn: string;
  masks: number;
}

async function rootObject(cdp: CDPSession): Promise<string | null> {
  const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const find = (n: any): any => {
    if (n.shadowRoots?.[0] && JSON.stringify(n.shadowRoots[0]).includes('"drag-handle"')) return n; // 浮窗外壳：封闭的内部有拖动把手（外壳不带固定属性，S2b）
    for (const c of [...(n.children ?? []), ...(n.shadowRoots ?? []), ...(n.contentDocument ? [n.contentDocument] : [])]) {
      const f = find(c);
      if (f) return f;
    }
    return null;
  };
  const host = find(root);
  if (!host?.shadowRoots?.[0]) return null;
  const { object } = await cdp.send('DOM.resolveNode', { backendNodeId: host.shadowRoots[0].backendNodeId });
  return object.objectId ?? null;
}

async function overlay(cdp: CDPSession): Promise<OverlayState> {
  const id = await rootObject(cdp);
  if (!id) return { present: false, visible: false, status: '', sim: '', source: null, target: '', targetOriginal: false, marked: false, footer: '', bilingual: '', fontSize: '', rect: null, parentId: '', modal: false, fullSource: null, fullTarget: '', segs: 0, curIndex: -1, focusBtn: '', masks: 0 };
  const { result } = await cdp.send('Runtime.callFunctionOn', {
    objectId: id,
    returnByValue: true,
    functionDeclaration: `function () {
      const q = (s) => this.querySelector(s);
      const box = q('.overlay'); const src = q('.source'); const tgt = q('.target'); const r = box.getBoundingClientRect();
      const cur = (el) => { const c = el.querySelector('.seg.cur'); return c ? c.textContent : el.textContent; };
      const segs = [...tgt.querySelectorAll('.seg')];
      return { present: true, visible: !box.hidden, status: q('.drag-handle .status').textContent, sim: q('.drag-handle .sim').hidden ? '' : q('.drag-handle .sim').textContent, source: src.hidden ? null : cur(src),
        target: cur(tgt), targetOriginal: tgt.classList.contains('original'), marked: !!tgt.querySelector('mark:not([hidden])'),
        footer: q('.overlay-footer').textContent, bilingual: q('.overlay-head .btn:not(.focus-btn)').textContent, fontSize: tgt.style.fontSize,
        fullSource: src.hidden ? null : src.textContent, fullTarget: tgt.textContent, segs: segs.length, curIndex: segs.findIndex((x) => x.classList.contains('cur')),
        focusBtn: q('.focus-btn').textContent, masks: [...this.querySelectorAll('.mask')].filter((m) => !m.hidden).length,
        rect: box.hidden ? null : { x: r.x, y: r.y, width: r.width, height: r.height }, parentId: this.host.parentElement ? (this.host.parentElement.id || this.host.parentElement.tagName) : '',
        modal: !q('.modal-wrap').hidden };
    }`,
  });
  return result.value as OverlayState;
}

/** 在浮窗内执行（点击按钮、填写样式）；selector 在 shadow root 内 */
async function inOverlay(cdp: CDPSession, fn: string): Promise<void> {
  const id = await rootObject(cdp);
  if (!id) throw new Error('overlay missing');
  await cdp.send('Runtime.callFunctionOn', { objectId: id, functionDeclaration: `function () { ${fn} }` });
}

async function handleCenter(cdp: CDPSession): Promise<{ x: number; y: number }> {
  const id = await rootObject(cdp);
  const { result } = await cdp.send('Runtime.callFunctionOn', { objectId: id!, returnByValue: true, functionDeclaration: `function () { const r = this.querySelector('.drag-handle').getBoundingClientRect(); return { x: r.x + 20, y: r.y + r.height / 2 }; }` });
  return result.value;
}

const expected = (i: number) => (i === 5 ? '〔译〕This sentence is split' : i === 6 ? 'across two lines.' : i === 10 ? '〔译〕' + HOSTILE : `〔译〕Line number ${i}.`);
const video = (page: Page) => page.locator('#movie_player video');
const setTime = (page: Page, s: number) => page.evaluate((t) => new Promise<void>((r) => { const v = document.querySelector('video')!; v.addEventListener('seeked', () => r(), { once: true }); v.currentTime = t; }), s);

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

const jobOf = (email: string) => sql(`select j.id || '|' || j.status || '|' || coalesce(j.playback->>'position_ms','') from jobs j join users u on u.id = j.owner_id where u.email = '${email}' order by j.created_at desc limit 1`).split('|');

// ---------------- 测试 ----------------

test('浮窗主流程：开始 → 原文先显示 → 译文 → 播放/暂停/跳转/倍速 → 双语 → 样式 → 拖动 → 隐藏/显示 → 全屏 → 换视频 → 停止 → 重新打开', async () => {
  test.setTimeout(240_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { site, email, sw } = await setup(ctx, 'slow-model');
  // 模拟模式提示条（ISS-029）：网站每页顶部
  await site.goto(`${BASE}/`);
  await expect(site.locator('.sim-banner')).toHaveText('模拟模式 · 结果不是真实模型');
  await site.screenshot({ path: `${EVIDENCE}/web-simulated-banner.png` });

  const page = await ctx.newPage();
  await page.goto(`https://www.youtube.com/watch?v=${VID1}`);
  await expect(video(page)).toHaveJSProperty('readyState', 4, { timeout: 15000 });
  const cdp = await ctx.newCDPSession(page);
  // DEC-002：打开视频页不会自动出现浮窗
  await page.waitForTimeout(1500);
  expect((await overlay(cdp)).present).toBe(false);

  const popup = await startFromPanel(ctx, sw, page);
  await expect(popup.locator('.sim-banner')).toHaveText('模拟模式 · 结果不是真实模型');
  // Q1 选 1：译文未到（模拟模型每次请求 3 秒）→ 先显示原文（灰色、不带黄色底）
  let s = await waitOverlay(cdp, (x) => x.visible && x.targetOriginal);
  expect(s.target).toBe('Line number 0.');
  expect(s.status).toBe('这一句还在翻译，先显示原文');
  expect(s.sim).toBe('模拟'); // ISS-031 ⑤：模拟模型生成的字幕，浮窗标“模拟”
  expect(s.marked).toBe(false);
  await page.screenshot({ path: `${EVIDENCE}/01-pending-original.png` });
  // 译文到达自动换上；双语：原文在上、译文在下（黄色底）
  s = await waitOverlay(cdp, (x) => x.marked);
  expect(s.target).toBe('〔译〕Line number 0.');
  expect(s.source).toBe('Line number 0.');
  expect(s.footer).toContain('已暂停 · 当前字幕已冻结');
  // Q2 选 1：播放器正下方居中
  const player = (await page.locator('#movie_player').boundingBox())!;
  expect(Math.abs(s.rect!.y - (player.y + player.height + 8))).toBeLessThanOrEqual(2);
  expect(Math.abs(s.rect!.x + s.rect!.width / 2 - (player.x + player.width / 2))).toBeLessThanOrEqual(2);
  await page.screenshot({ path: `${EVIDENCE}/02-translated-below-player.png` });
  // 面板运行中 / 已完成：隐藏字幕、（运行中）停止任务
  await expect(popup.getByRole('button', { name: '隐藏字幕' })).toBeVisible({ timeout: 15000 });
  await popup.screenshot({ path: `${EVIDENCE}/03-panel.png` });
  // 工具栏图标小圆点（按标签页）
  const tabId = await sw.evaluate(async () => (await chrome.tabs.query({ url: 'https://www.youtube.com/*' }))[0].id!);
  await expect.poll(() => sw.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId)).toBe('•');

  // 按行译文（DEC-009）：第 5、6 行同一句，模型按行返回
  await setTime(page, 10.5);
  s = await waitOverlay(cdp, (x) => x.marked && x.source === 'This sentence is split');
  expect(s.target).toBe('〔译〕This sentence is split');
  // F08.1-v2 整句显示：整句原文与译文都在，当前是第 1 段
  expect(s.fullSource).toBe('This sentence is split across two lines.');
  expect(s.fullTarget).toBe('〔译〕This sentence is split across two lines.');
  expect([s.segs, s.curIndex]).toEqual([2, 0]);
  await setTime(page, 12.5);
  s = await waitOverlay(cdp, (x) => x.source === 'across two lines.');
  expect(s.target).toBe('across two lines.');
  expect([s.segs, s.curIndex, s.fullTarget]).toEqual([2, 1, '〔译〕This sentence is split across two lines.']); // 突出部分移到第 2 段，整句不变
  await page.screenshot({ path: `${EVIDENCE}/v2-01-whole-sentence.png` });
  // YouTube：专注模式默认关闭，可手动开启；浮窗在视频正下方；点暗处不退出、点不到页面；按钮与 Esc 退出
  expect([s.masks, s.focusBtn]).toEqual([0, '专注模式']);
  await inOverlay(cdp, `this.querySelector('.focus-btn').click()`);
  s = await waitOverlay(cdp, (x) => x.masks === 4 && x.focusBtn === '退出专注');
  const pl = (await page.locator('#movie_player').boundingBox())!;
  expect(Math.abs(s.rect!.y - (pl.y + pl.height + 8))).toBeLessThanOrEqual(2);
  expect(s.rect!.width).toBeGreaterThanOrEqual(pl.width);
  await page.screenshot({ path: `${EVIDENCE}/v2-02-focus.png` });
  // 统计“点到了页面本身”的次数：点在 VCO 蒙版上时，事件目标是 VCO 的外壳，不算
  // 浮窗外壳不带固定属性（S2b）：测试先经调试接口记下外壳，再按它判断
  await cdp.send('Runtime.callFunctionOn', { objectId: (await rootObject(cdp))!, functionDeclaration: 'function () { window.__testOverlayHost = this.host; }' });
  await page.evaluate(() => { (window as any).__pageClicks = 0; document.addEventListener('click', (e) => { if (e.target !== (window as any).__testOverlayHost) (window as any).__pageClicks += 1; }, true); });
  await page.mouse.click(Math.max(5, pl.x / 2), pl.y + pl.height / 2); // 视频左侧的暗处，下面是页面
  expect((await overlay(cdp)).masks).toBe(4);
  expect(await page.evaluate(() => (window as any).__pageClicks)).toBe(0);
  // ISS-036 ①：专注模式下打开“字幕样式”弹窗，按 Esc 只关弹窗、不退出专注；再按 Esc 才退出专注
  const styleOpen = async () => (await cdp.send('Runtime.callFunctionOn', { objectId: (await rootObject(cdp))!, returnByValue: true, functionDeclaration: `function () { return !this.querySelector('.modal-wrap').hidden; }` })).result.value as boolean;
  await inOverlay(cdp, `this.querySelectorAll('.icon-btn')[0].click()`);
  await expect.poll(styleOpen).toBe(true);
  await page.keyboard.press('Escape');
  await expect.poll(styleOpen).toBe(false);
  await page.waitForTimeout(300);
  expect([(await overlay(cdp)).masks, (await overlay(cdp)).focusBtn]).toEqual([4, '退出专注']);
  await page.keyboard.press('Escape');
  s = await waitOverlay(cdp, (x) => x.masks === 0 && x.focusBtn === '专注模式');
  await inOverlay(cdp, `this.querySelector('.focus-btn').click()`);
  await waitOverlay(cdp, (x) => x.masks === 4);
  await inOverlay(cdp, `this.querySelector('.focus-btn').click()`);
  await waitOverlay(cdp, (x) => x.masks === 0);

  // 播放：跟随播放，字幕随时间变化
  await setTime(page, 0.2);
  await page.evaluate(() => document.querySelector('video')!.play());
  s = await waitOverlay(cdp, (x) => x.target === '〔译〕Line number 1.', 6000);
  expect(s.footer).toContain('跟随播放');
  // 暂停：冻结
  await page.evaluate(() => document.querySelector('video')!.pause());
  const frozen = (await waitOverlay(cdp, (x) => x.footer.includes('已暂停'))).target;
  await page.waitForTimeout(1200);
  expect((await overlay(cdp)).target).toBe(frozen);
  // 跳转：立即重算（任务已完成，不再上报位置；运行中的上报见“停止任务”一项）
  await setTime(page, 31);
  s = await waitOverlay(cdp, (x) => x.target === '〔译〕Line number 15.', 3000);
  // 倍速：0.5× 与 2× 都按视频时间对准
  for (const rate of [2, 0.5]) {
    const t0 = await page.evaluate((r) => { const v = document.querySelector('video')!; v.playbackRate = r; void v.play(); return v.currentTime; }, rate);
    await page.waitForTimeout(1500);
    let t = await page.evaluate(() => { const v = document.querySelector('video')!; v.pause(); return v.currentTime; });
    // 确实按该倍速播放：2× 走了约 3 秒，0.5× 约 0.75 秒
    if (rate === 2) expect(t - t0).toBeGreaterThan(2.4);
    else expect(t - t0).toBeLessThan(1.2);
    if (t % 2 >= 1.85 || t % 2 < 0.1) {
      await setTime(page, Math.floor(t / 2) * 2 + 1); // 落在句间空隙：移到本句中间
      t = Math.floor(t / 2) * 2 + 1;
    }
    const st = await waitOverlay(cdp, (x) => x.target === expected(Math.floor(t / 2)), 2000);
    expect(st.footer).toContain('已暂停');
  }
  await page.evaluate(() => { const v = document.querySelector('video')!; v.pause(); v.playbackRate = 1; });

  // 恶意字幕文字按纯文字显示，不执行
  await setTime(page, 20.5);
  s = await waitOverlay(cdp, (x) => x.source === HOSTILE);
  expect(s.target).toBe('〔译〕' + HOSTILE);
  expect(await page.evaluate(() => (window as any).__pwned)).toBeUndefined();
  // 网页伪造消息：网页连不上插件后台；伪造页面回传事件不影响浮窗
  const forged = await page.evaluate((id) => {
    try {
      const c = (window as any).chrome?.runtime?.connect;
      if (!c) return 'no-runtime';
      (window as any).chrome.runtime.connect(id, { name: 'vco-overlay' });
      return 'connected';
    } catch {
      return 'blocked';
    }
  }, fs.readFileSync(path.join(ROOT, 'apps/extension/dev-extension-id.txt'), 'utf8').trim());
  expect(forged).not.toBe('connected');
  await page.evaluate(() => {
    for (const ev of ['vco-page-res', 'vco-page-req']) document.dispatchEvent(new CustomEvent(ev, { detail: JSON.stringify({ type: 'cue', cue: { cue_id: 'c11', target_text: 'FORGED', start_ms: 20000, end_ms: 22000, revision: 99, finalized: true } }) }));
    window.postMessage({ type: 'cue', key: 'youtube:VcoTestVid1', cue: { target_text: 'FORGED' } }, '*');
  });
  await page.waitForTimeout(500);
  expect((await overlay(cdp)).target).toBe('〔译〕' + HOSTILE);

  // 双语 / 译文切换
  await inOverlay(cdp, `this.querySelector('.overlay-head .btn:not(.focus-btn)').click()`);
  s = await waitOverlay(cdp, (x) => x.source === null);
  expect(s.bilingual).toBe('译文');
  await inOverlay(cdp, `this.querySelector('.overlay-head .btn:not(.focus-btn)').click()`);
  await waitOverlay(cdp, (x) => x.source !== null);

  // 样式：字号 24、偏移 +2 秒；随账户保存
  await setTime(page, 0.5);
  await inOverlay(cdp, `this.querySelectorAll('.icon-btn')[0].click()`);
  s = await waitOverlay(cdp, (x) => x.modal);
  await page.screenshot({ path: `${EVIDENCE}/04-style-dialog.png` });
  await inOverlay(cdp, `const o = this.querySelector('#offset'); o.value = '12'; this.querySelector('.modal .btn.primary').click();`);
  await page.waitForTimeout(200);
  expect((await overlay(cdp)).modal).toBe(true); // 超出 ±10 秒不保存
  await inOverlay(cdp, `const f = this.querySelector('#font-size'); f.value = '24'; f.dispatchEvent(new Event('input')); this.querySelector('#offset').value = '2'; this.querySelector('.modal .btn.primary').click();`);
  s = await waitOverlay(cdp, (x) => !x.modal && x.fontSize === '24px');
  expect(s.target).toBe('〔译〕Line number 1.'); // 0.5 秒 + 偏移 2 秒 → 第 1 行
  await expect.poll(async () => (await api(site, 'GET', '/me/preferences')).body.overlay_styles?.youtube?.offset_ms).toBe(2000);

  // 拖动：位置在本机记住；方向键微调
  const h = await handleCenter(cdp);
  await page.mouse.move(h.x, h.y);
  await page.mouse.down();
  await page.mouse.move(h.x - 150, h.y - 300, { steps: 5 });
  await page.mouse.up();
  const moved = (await overlay(cdp)).rect!;
  expect(moved.y).toBeLessThan(s.rect!.y - 200);
  // 窗口变小：回到可见区域
  await page.setViewportSize({ width: 700, height: 500 });
  await page.waitForTimeout(400);
  const small = (await overlay(cdp)).rect!;
  expect(small.x).toBeGreaterThanOrEqual(8);
  expect(small.y + small.height).toBeLessThanOrEqual(500 - 8 + 1);
  await page.setViewportSize({ width: 1280, height: 860 });

  // 关闭浮窗 = 隐藏；面板“显示字幕”重新打开
  await inOverlay(cdp, `this.querySelectorAll('.icon-btn')[1].click()`);
  await waitOverlay(cdp, (x) => !x.visible);
  // 任务已完成且字幕隐藏：图标小圆点消失
  await expect.poll(() => sw.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId)).toBe('');
  await popup.close();
  const p2 = await openPanel(ctx, sw);
  // 任务已完成：只说已隐藏（ISS-083，PROTO-001-v17）
  await expect(p2.getByText('字幕浮窗已隐藏。', { exact: true })).toBeVisible({ timeout: 15000 });
  await p2.screenshot({ path: `${EVIDENCE}/05-panel-hidden.png` });
  await p2.getByRole('button', { name: '显示字幕' }).click();
  await waitOverlay(cdp, (x) => x.visible);
  await expect.poll(() => sw.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId)).toBe('•');
  await p2.close();

  // 全屏：浮窗跟进全屏（挂在播放器内）；视频元素本身全屏时无法挂载，退出后提示
  await page.click('#fs-player');
  s = await waitOverlay(cdp, (x) => x.visible && x.parentId === 'movie_player', 5000);
  await page.screenshot({ path: `${EVIDENCE}/06-fullscreen.png` });
  await page.evaluate(() => document.exitFullscreen());
  await waitOverlay(cdp, (x) => x.parentId === 'HTML');
  await page.click('#fs-video');
  await waitOverlay(cdp, (x) => !x.visible, 5000);
  await page.evaluate(() => document.exitFullscreen());
  s = await waitOverlay(cdp, (x) => x.visible && x.footer.includes('全屏时无法显示字幕'));

  // 页面内换视频：浮窗隐藏；回到原视频重新显示
  await page.click('#nav2');
  await waitOverlay(cdp, (x) => !x.visible, 5000);
  await page.click('#nav1');
  await waitOverlay(cdp, (x) => x.visible, 5000);

  // 重新载入页面：本次浏览器会话开始过任务 → 浮窗重新显示（读快照），位置与样式保留
  await page.reload();
  await expect(video(page)).toHaveJSProperty('readyState', 4, { timeout: 15000 });
  const cdp2 = await ctx.newCDPSession(page);
  s = await waitOverlay(cdp2, (x) => x.visible && x.marked);
  expect(s.fontSize).toBe('24px');
  expect(Math.abs(s.rect!.y - moved.y)).toBeLessThanOrEqual(4);
  await page.screenshot({ path: `${EVIDENCE}/07-after-reload.png` });

  // 插件后台被 Chrome 休眠 / 重启：重新连接后先读快照，浮窗继续显示
  const killed = await cdp2.send('Target.getTargets').then(async ({ targetInfos }) => {
    const t = targetInfos.find((i: any) => i.type === 'service_worker' && i.url.endsWith('/sw.js'));
    if (!t) return false;
    return (await cdp2.send('Target.closeTarget', { targetId: t.targetId }).catch(() => ({ success: false }))).success;
  });
  expect(killed).toBe(true);
  await setTime(page, 41);
  s = await waitOverlay(cdp2, (x) => x.target === '〔译〕Line number 21.', 20000); // 41 秒 + 偏移 2 秒

  // 已完成：面板显示隐藏字幕，不再显示“下一步提供”（插件后台刚被关闭过：用重新启动后的后台打开面板）
  const swNow = ctx.serviceWorkers().find((w) => w.url().endsWith('/sw.js')) ?? (await ctx.waitForEvent('serviceworker'));
  const p3 = await openPanel(ctx, swNow);
  await expect(p3.getByText('已完成', { exact: true })).toBeVisible({ timeout: 15000 });
  await expect(p3.getByText('字幕浮窗将在下一步提供。')).toHaveCount(0);
  await expect(p3.getByRole('button', { name: '隐藏字幕' })).toBeVisible();
  await p3.screenshot({ path: `${EVIDENCE}/08-panel-completed.png` });
  await ctx.close();
});

test('停止任务（面板内确认）与停止并切换；已完成字幕保留并继续显示', async () => {
  test.setTimeout(180_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx, 300); // 300 行 → 8 批，每批 3 秒，足够在运行中停止
  const { email, sw } = await setup(ctx, 'slow-model');
  const page = await ctx.newPage();
  await page.goto(`https://www.youtube.com/watch?v=${VID1}`);
  await expect(video(page)).toHaveJSProperty('readyState', 4, { timeout: 15000 });
  const cdp = await ctx.newCDPSession(page);
  const popup = await startFromPanel(ctx, sw, page);
  await waitOverlay(cdp, (x) => x.marked, 20000);
  // 运行中跳转：后台记录新位置（节流），并先翻译新位置（按顺序要到第 6 批才轮到 400 秒处）
  await setTime(page, 400.5);
  await expect.poll(() => Number(jobOf(email)[2]), { timeout: 8000 }).toBeGreaterThanOrEqual(400_000);
  const jumped = await waitOverlay(cdp, (x) => x.marked, 12000);
  expect(jumped.target).toBe('〔译〕Line number 200.');
  await setTime(page, 0.5);
  await popup.getByRole('button', { name: '停止任务' }).click();
  await expect(popup.getByRole('alertdialog')).toContainText('停止翻译任务？');
  await expect(popup.getByRole('alertdialog')).toContainText('停止后不再继续处理，已完成的字幕会保留。已经发给模型的请求可能仍会计费。');
  await popup.screenshot({ path: `${EVIDENCE}/09-stop-confirm.png` });
  await popup.getByRole('button', { name: '取消' }).click();
  await expect(popup.getByRole('alertdialog')).toHaveCount(0);
  expect(jobOf(email)[1]).toBe('running');
  await popup.getByRole('button', { name: '停止任务' }).click();
  await popup.getByRole('button', { name: '停止并保留字幕' }).click();
  await expect.poll(() => jobOf(email)[1]).toBe('cancelled');
  let s = await waitOverlay(cdp, (x) => x.status === '已停止 · 已完成的字幕保留');
  expect(s.marked).toBe(true); // 已翻译的部分继续显示
  // 未翻译的句子：显示原文
  await setTime(page, 590);
  s = await waitOverlay(cdp, (x) => x.targetOriginal);
  expect(s.target).toBe('Line number 295.');
  await page.screenshot({ path: `${EVIDENCE}/10-stopped.png` });
  await popup.close();

  // 停止并切换：视频 1 再开始一个任务（进行中），在视频 2 点开始
  // 停止后在同一页面、同一视频重新开始：浮窗换到新任务（不再停在旧任务上）
  // F09.1（PROTO-001-v7）：停止过的字幕算已保存的部分字幕，面板显示“加载已保存字幕”；重新开始改为“重新生成一份”（面板内确认）
  await page.bringToFront();
  const p1 = await openPanel(ctx, sw);
  await expect(p1.getByText(/翻译中途停止过/)).toBeVisible({ timeout: 20000 });
  await p1.getByRole('button', { name: '重新生成一份' }).click();
  await p1.getByRole('button', { name: '生成新的一份' }).click();
  await expect(p1.getByRole('button', { name: '停止任务' })).toBeVisible({ timeout: 20000 });
  s = await waitOverlay(cdp, (x) => x.status !== '已停止 · 已完成的字幕保留' && x.visible, 20000);
  expect(s.status).not.toContain('没有翻译成功');
  await setTime(page, 0.5);
  s = await waitOverlay(cdp, (x) => x.marked && x.status === '翻译中', 20000);
  await page.screenshot({ path: `${EVIDENCE}/10b-restarted-same-video.png` });
  await p1.close();
  const firstJob = jobOf(email)[0];
  const page2 = await ctx.newPage();
  await page2.goto(`https://www.youtube.com/watch?v=${VID2}`);
  await expect(video(page2)).toHaveJSProperty('readyState', 4, { timeout: 15000 });
  const p2 = await startFromPanel(ctx, sw, page2);
  await expect(p2.getByRole('alertdialog')).toContainText('当前有一个翻译任务正在进行。停止它并开始这个视频吗？', { timeout: 20000 });
  await p2.screenshot({ path: `${EVIDENCE}/11-switch-confirm.png` });
  await p2.getByRole('button', { name: '停止并切换' }).click();
  await expect(p2.getByRole('button', { name: '停止任务' })).toBeVisible({ timeout: 20000 });
  expect(sql(`select status from jobs where id = '${firstJob}'`)).toBe('cancelled');
  expect(jobOf(email)[0]).not.toBe(firstJob);
  const cdpB = await ctx.newCDPSession(page2);
  await waitOverlay(cdpB, (x) => x.visible, 20000);
  await ctx.close();
});

/** 网页能看到的 VCO 痕迹（与 S1 E5 同一方法，在网页自己的环境里查） */
async function pageEye(page: Page) {
  return page.evaluate(() => {
    const native = (f: unknown) => /\[native code\]/.test(Function.prototype.toString.call(f));
    const tagged = [...document.querySelectorAll('*')].filter((el) => [...el.attributes].some((a) => /vco/i.test(a.name) || /vco/i.test(a.value) && !/VcoTest|vco-test|VCO overlay test/i.test(a.value))).length;
    return {
      globals: Object.getOwnPropertyNames(window).filter((k) => /vco/i.test(k)),
      fetchNative: native(window.fetch),
      xhrOpenNative: native(XMLHttpRequest.prototype.open),
      tagged,
      extUrls: performance.getEntriesByType('resource').map((e) => e.name).filter((n) => n.startsWith('chrome-extension://')),
    };
  });
}

test('S2b 网页视角检查：点开始前没有任何改动；取人工字幕期间才旁听、取完恢复原版；浮窗外壳无固定属性', async () => {
  test.setTimeout(120_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx, 12);
  const { sw } = await setup(ctx, 'fast-model');
  const page = await ctx.newPage();
  await page.goto(`https://www.youtube.com/watch?v=${VID1}`);
  await expect(video(page)).toHaveJSProperty('readyState', 4, { timeout: 15000 });
  const before = await pageEye(page);
  console.log('page eye before start:', JSON.stringify(before));
  expect(before).toEqual({ globals: [], fetchNative: true, xhrOpenNative: true, tagged: 0, extUrls: [] });
  const cdp = await ctx.newCDPSession(page);
  await startFromPanel(ctx, sw, page);
  await waitOverlay(cdp, (x) => x.target.startsWith('〔译〕'), 30000);
  const after = await pageEye(page);
  console.log('page eye after captions loaded:', JSON.stringify(after));
  expect(after).toEqual({ globals: [], fetchNative: true, xhrOpenNative: true, tagged: 0, extUrls: [] });
  const { result } = await cdp.send('Runtime.callFunctionOn', { objectId: (await rootObject(cdp))!, functionDeclaration: 'function () { return this.host.attributes.length; }', returnByValue: true });
  expect(result.value).toBe(0); // 浮窗外壳不带任何属性
  await page.screenshot({ path: `${EVIDENCE}/s2b-page-eye.png` });
  await ctx.close();
});

test('Q1：这一句翻译失败时显示原文并说明', async () => {
  test.setTimeout(120_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx, 12);
  const { email, sw } = await setup(ctx, 'bad-json-model');
  const page = await ctx.newPage();
  await page.goto(`https://www.youtube.com/watch?v=${VID1}`);
  await expect(video(page)).toHaveJSProperty('readyState', 4, { timeout: 15000 });
  const cdp = await ctx.newCDPSession(page);
  await startFromPanel(ctx, sw, page);
  const s = await waitOverlay(cdp, (x) => x.status === '这一句没有翻译成功', 30000);
  expect(s.target).toBe('Line number 0.');
  expect(s.targetOriginal).toBe(true);
  expect(jobOf(email)[1]).toBe('failed');
  await page.screenshot({ path: `${EVIDENCE}/12-cue-failed.png` });
  await ctx.close();
});

test('登录失效：浮窗停止更新并提示重新登录；重新登录后恢复', async () => {
  test.setTimeout(180_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx, 1200, 500); // 任务要持续到重新登录之后
  const { email, sw } = await setup(ctx, 'slow-model');
  const page = await ctx.newPage();
  await page.goto(`https://www.youtube.com/watch?v=${VID1}`);
  await expect(video(page)).toHaveJSProperty('readyState', 4, { timeout: 15000 });
  const cdp = await ctx.newCDPSession(page);
  await startFromPanel(ctx, sw, page);
  await waitOverlay(cdp, (x) => x.marked, 20000);
  sql(`update sessions set revoked_at = now() where user_id = (select id from users where email = '${email}')`);
  let s = await waitOverlay(cdp, (x) => x.status === '登录已失效 · 请在 VCO 面板重新登录', 40000);
  expect(s.visible).toBe(true);
  await page.screenshot({ path: `${EVIDENCE}/13-auth-lost.png` });
  // 插件本地登录随之清除；在网站重新登录 → 插件跟随登录 → 浮窗恢复并继续接收新译文
  await expect.poll(() => sw.evaluate(async () => !!(await chrome.storage.local.get('refresh')).refresh), { timeout: 15000 }).toBe(false);
  const site = await ctx.newPage();
  await site.goto(`${BASE}/login?next=/install`);
  await passwordLogin(site, email);
  await expect(site.locator('.install-status li').nth(2)).toContainText('已登录', { timeout: 15000 });
  s = await waitOverlay(cdp, (x) => x.status !== '登录已失效 · 请在 VCO 面板重新登录', 20000);
  const since = sql(`select now()`);
  const ver = sql(`select version_id from jobs j join users u on u.id = j.owner_id where u.email = '${email}' order by j.created_at desc limit 1`);
  await expect.poll(() => sql(`select count(*) from translated_cues where version_id = '${ver}' and updated_at > '${since}'`), { timeout: 30000 }).not.toBe('0');
  const later = Number(sql(`select start_ms from translated_cues where version_id = '${ver}' and updated_at > '${since}' order by start_ms limit 1`));
  await page.bringToFront();
  await setTime(page, later / 1000 + 0.5);
  s = await waitOverlay(cdp, (x) => x.marked, 10000);
  await page.screenshot({ path: `${EVIDENCE}/13b-relogin-recovered.png` });
  await ctx.close();
});

test('ISS-036 ⑤：专注模式下字幕框变高、下方露不全时补滚一次；你刚滚动过时不打扰', async () => {
  test.setTimeout(120_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { sw } = await setup(ctx, 'fast-model');
  const page = await ctx.newPage();
  await page.setViewportSize({ width: 1100, height: 600 });
  await page.goto(`https://www.youtube.com/watch?v=${VID1}`);
  await expect(video(page)).toHaveJSProperty('readyState', 4, { timeout: 15000 });
  const cdp = await ctx.newCDPSession(page);
  const popup = await startFromPanel(ctx, sw, page);
  await popup.close();
  await setTime(page, 2.5);
  await waitOverlay(cdp, (x) => x.marked, 20000);
  await inOverlay(cdp, `this.querySelector('.focus-btn').click()`);
  let s = await waitOverlay(cdp, (x) => x.masks === 4);
  const bottom = (r: { y: number; height: number }) => r.y + r.height;
  expect(bottom(s.rect!)).toBeLessThanOrEqual(600); // 进入专注时滚过一次，字幕框完整可见
  const grow = (size: string, width: string) => inOverlay(cdp, `this.querySelectorAll('.icon-btn')[0].click(); const f = this.querySelector('#font-size'); f.value = '${size}'; f.dispatchEvent(new Event('input')); const w = this.querySelector('#overlay-width'); w.value = '${width}'; w.dispatchEvent(new Event('input')); this.querySelector('.modal .btn.primary').click();`);
  // 你几秒没滚动：字幕框变高（字号变大、宽度变窄）后下方出了窗口 → 自动补滚到刚好露全
  await page.waitForTimeout(3200);
  const y0 = await page.evaluate(() => window.scrollY);
  const h0 = s.rect!.height;
  await grow('30', '50');
  await expect.poll(async () => (await overlay(cdp)).rect!.height).toBeGreaterThan(h0 + 10);
  await expect.poll(async () => bottom((await overlay(cdp)).rect!)).toBeLessThanOrEqual(600);
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(y0);
  await page.screenshot({ path: `${EVIDENCE}/m45-focus-grow-scrolled.png` });
  // 先回到小字号；你刚用滚轮滚过页面 → 再变高时不自动滚动
  await grow('14', '100');
  await page.waitForTimeout(500);
  await page.mouse.move(550, 300);
  await page.mouse.wheel(0, -120);
  await page.waitForTimeout(300);
  const y1 = await page.evaluate(() => window.scrollY);
  await grow('30', '50');
  await page.waitForTimeout(800);
  expect(await page.evaluate(() => window.scrollY)).toBe(y1);
  await ctx.close();
});

test('ISS-034 ②③：重新登录时读取账户信息失败，浮窗也恢复（不再一直显示“登录已失效”）', async () => {
  test.setTimeout(180_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx, 1200, 500);
  const { email, sw } = await setup(ctx, 'slow-model');
  const page = await ctx.newPage();
  await page.goto(`https://www.youtube.com/watch?v=${VID1}`);
  await expect(video(page)).toHaveJSProperty('readyState', 4, { timeout: 15000 });
  const cdp = await ctx.newCDPSession(page);
  await startFromPanel(ctx, sw, page);
  await waitOverlay(cdp, (x) => x.marked, 20000);
  sql(`update sessions set revoked_at = now() where user_id = (select id from users where email = '${email}')`);
  await waitOverlay(cdp, (x) => x.status === '登录已失效 · 请在 VCO 面板重新登录', 40000);
  await expect.poll(() => sw.evaluate(async () => !!(await chrome.storage.local.get('refresh')).refresh), { timeout: 15000 }).toBe(false);
  // 插件后台读取账户信息（/me）失败（模拟断网）；其余请求正常
  await sw.evaluate(() => {
    const g = globalThis as any;
    g.__vcoFetch ??= g.fetch;
    g.fetch = (input: any, init?: any) => (/\/api\/v1\/me(\?|$)/.test(String(input?.url ?? input)) ? Promise.reject(new TypeError('Failed to fetch')) : g.__vcoFetch(input, init));
  });
  const site = await ctx.newPage();
  await site.goto(`${BASE}/login?next=/install`);
  await passwordLogin(site, email);
  // 插件凭据已存好（读取账户信息失败不影响）→ 浮窗恢复显示、继续接收
  await expect.poll(() => sw.evaluate(async () => !!(await chrome.storage.local.get('refresh')).refresh), { timeout: 15000 }).toBe(true);
  const s = await waitOverlay(cdp, (x) => x.status !== '登录已失效 · 请在 VCO 面板重新登录', 20000);
  expect(s.visible).toBe(true);
  await page.screenshot({ path: `${EVIDENCE}/m45-relogin-me-failed.png` });
  await sw.evaluate(() => { const g = globalThis as any; g.fetch = g.__vcoFetch; });
  await ctx.close();
});

/** 某时刻之后新保存的第一句译文（用来证明它是经推送收到的，而不是之前读取快照时已有的） */
async function cueSavedAfter(email: string, since: string): Promise<number> {
  const ver = sql(`select version_id from jobs j join users u on u.id = j.owner_id where u.email = '${email}' order by j.created_at desc limit 1`);
  await expect.poll(() => sql(`select count(*) from translated_cues where version_id = '${ver}' and updated_at > '${since}'`), { timeout: 40000 }).not.toBe('0');
  return Number(sql(`select start_ms from translated_cues where version_id = '${ver}' and updated_at > '${since}' order by updated_at, start_ms limit 1`));
}

function restartApi() {
  // 仅测试：模拟服务中断（相当于断网）——停掉测试 API 几秒后重启（只影响独立的测试服务）
  execFileSync('sh', [path.join(ROOT, 'scripts/e2e-stack.sh'), 'restart-api']);
}

test('推送中断与恢复：任务进行中插件后台被关闭、服务中断后，新译文仍经推送到达；关闭标签页后任务继续翻完', async () => {
  test.setTimeout(240_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx, 300);
  const { email, sw } = await setup(ctx, 'slow-model');
  const page = await ctx.newPage();
  await page.goto(`https://www.youtube.com/watch?v=${VID1}`);
  await expect(video(page)).toHaveJSProperty('readyState', 4, { timeout: 15000 });
  const cdp = await ctx.newCDPSession(page);
  await startFromPanel(ctx, sw, page);
  await waitOverlay(cdp, (x) => x.marked, 20000);
  expect(jobOf(email)[1]).toBe('running');

  // 1. 任务进行中关闭插件后台
  const { targetInfos } = await cdp.send('Target.getTargets');
  const t = targetInfos.find((i: any) => i.type === 'service_worker' && i.url.endsWith('/sw.js'));
  expect(t).toBeTruthy();
  expect((await cdp.send('Target.closeTarget', { targetId: t!.targetId })).success).toBe(true);
  await page.waitForTimeout(3000); // 浮窗重连、重新读取快照
  let since = sql(`select now()`);
  let at = await cueSavedAfter(email, since);
  await page.waitForTimeout(500);
  await setTime(page, at / 1000 + 0.5);
  let s = await waitOverlay(cdp, (x) => x.marked, 8000);
  expect(s.status).not.toContain('还在翻译');
  await page.screenshot({ path: `${EVIDENCE}/14-after-sw-restart.png` });

  // 2. 服务中断（API 停止约 4 秒后恢复）
  restartApi();
  await page.waitForTimeout(3000);
  since = sql(`select now()`);
  at = await cueSavedAfter(email, since);
  await page.waitForTimeout(500);
  await setTime(page, at / 1000 + 0.5);
  s = await waitOverlay(cdp, (x) => x.marked, 15000);
  expect(jobOf(email)[1]).toBe('running');
  await page.screenshot({ path: `${EVIDENCE}/15-after-api-restart.png` });

  // 3. 关闭标签页：人工字幕任务在后台继续翻完（需求 3.6）
  await page.close();
  await expect.poll(() => jobOf(email)[1], { timeout: 90000, intervals: [2000] }).toBe('completed');
  await ctx.close();
});

for (const [locale, lang, start] of [
  ['en-US', 'en', 'Start translating'],
  ['ja-JP', 'ja', '翻訳を開始'],
] as const) {
  test(`界面语言 ${lang}：浮窗、样式弹窗、面板新状态`, async () => {
    test.setTimeout(120_000);
    const ctx = await withExtension(locale);
    await routeYoutube(ctx, 12);
    const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
    const site = await ctx.newPage();
    const email = uniq();
    await site.goto(`${BASE}/login?next=/install`);
    await passwordLogin(site, email);
    await expect(site).toHaveURL(/\/install/);
    await expect.poll(() => sw.evaluate(async () => !!(await chrome.storage.local.get('refresh')).refresh), { timeout: 15000 }).toBe(true);
    await setModel(site, 'fast-model');
    const page = await ctx.newPage();
    await page.goto(`https://www.youtube.com/watch?v=${VID1}`);
    await expect(video(page)).toHaveJSProperty('readyState', 4, { timeout: 15000 });
    const cdp = await ctx.newCDPSession(page);
    const popup = await openPanel(ctx, sw);
    await expect(popup.getByRole('button', { name: start })).toBeEnabled({ timeout: 20000 });
    await popup.getByRole('button', { name: start }).click();
    // 12 行现在分 8 + 4 两次调用（第一批先翻 8 句，ISS-180）：测试服务刚启动或整组偏慢时 20 秒可能不够，放宽到 40 秒（只等任务翻完，界面文字检查不变）
    await waitOverlay(cdp, (x) => x.marked && x.status === (lang === 'en' ? 'Saved subtitles' : '保存済みの字幕'), 40000);
    await page.screenshot({ path: `${EVIDENCE}/lang-${lang}-overlay.png` });
    await inOverlay(cdp, `this.querySelectorAll('.icon-btn')[0].click()`);
    await waitOverlay(cdp, (x) => x.modal);
    await page.screenshot({ path: `${EVIDENCE}/lang-${lang}-style.png` });
    await popup.screenshot({ path: `${EVIDENCE}/lang-${lang}-panel.png` });
    await ctx.close();
  });
}

test('F10.5 正在生成时在网站上删除：浮窗与面板平稳收尾（不卡住、不报错）', async () => {
  test.setTimeout(180_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx, 300);
  const { site, email, sw } = await setup(ctx, 'slow-model');
  const page = await ctx.newPage();
  await page.goto(`https://www.youtube.com/watch?v=${VID1}`);
  await expect(video(page)).toHaveJSProperty('readyState', 4, { timeout: 15000 });
  const cdp = await ctx.newCDPSession(page);
  const popup = await startFromPanel(ctx, sw, page);
  await waitOverlay(cdp, (x) => x.marked, 20000);
  const [jobId, status] = jobOf(email);
  expect(status).toBe('running');
  const ver = sql(`select version_id from jobs where id = '${jobId}'`);
  const item = sql(`select id from library_items where subtitle_version_id = '${ver}'`);
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  popup.on('pageerror', (e) => errors.push(e.message));
  expect((await api(site, 'DELETE', `/library/${item}`)).status).toBe(200);
  expect(sql(`select count(*) from subtitle_versions where id = '${ver}'`)).toBe('0'); // 测试服务是模拟模式：模拟生成的真的删除
  // 浮窗显示“已停止”、已显示的字幕保留；插件不退出登录（S3 发现：之前被当成登录失效）
  const s = await waitOverlay(cdp, (x) => x.status === '已停止 · 已完成的字幕保留', 20000);
  expect(s.marked).toBe(true);
  await page.waitForTimeout(3000);
  expect((await overlay(cdp)).status).toBe('已停止 · 已完成的字幕保留');
  await page.screenshot({ path: `${EVIDENCE}/f10_5-overlay-after-delete.png` });
  await popup.close();
  const p2 = await openPanel(ctx, sw);
  await expect(p2.getByText('未登录')).toHaveCount(0);
  await expect(p2.getByRole('button', { name: /开始翻译|重新生成一份|加载已保存字幕/ }).first()).toBeVisible({ timeout: 20000 });
  await p2.screenshot({ path: `${EVIDENCE}/f10_5-popup-after-delete.png` });
  expect(errors).toEqual([]);
  await ctx.close();
});
