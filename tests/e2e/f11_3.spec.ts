/**
 * F11.3 共享的部分字幕“用这份，补上缺的部分”（PLAN-005-v4-F11.3；按钮名称按其 3.4）。
 * 模拟环境（scripts/e2e.sh：独立测试服务 API 8800、网站 8810、数据库 vco_e2e、插件 dist-e2e，模拟模型）。结果属“模拟”，不是真实模型或真实网站证据。
 * - 视频页为本机测试页（同 f09_1）。共享者在自己的浏览器里真实走一遍翻译（模拟模型），再用测试数据库把它改成“部分、非模拟、已共享”
 *   （模拟生成的字幕任何模式下都不能共享，F11.1 Q3）；拿的人在另一个浏览器里登录，面板找到并补上缺的部分。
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
const EVIDENCE = path.resolve(ROOT, path.join(process.env.VCO_EVIDENCE_DIR ?? '.dev-logs/e2e/evidence', 'f11_3'));
const BASE = 'http://127.0.0.1:8810';
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
const VID1 = 'VcoTestVid1';

fs.mkdirSync(EVIDENCE, { recursive: true });
const sql = (q: string) => execFileSync('psql', [DB, '-At', '-c', q], { encoding: 'utf8' }).trim();
const uniq = () => `f113-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;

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

/** noseek=1：模拟“页面不让自动跳转”（播放器把跳转拉回开头） */
function fakeYoutube(id: string, noSeek: boolean): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${id} - YouTube</title>
<style>body{margin:0;font-family:sans-serif}#movie_player{width:800px;height:450px;margin:60px 0 0 40px;background:#000}#movie_player video{width:100%;height:100%}.below{margin:16px 40px;height:1400px}</style></head>
<body><div id="movie_player"><video class="html5-main-video" src="${videoUrl}" muted playsinline preload="auto"></video></div>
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
</script></body></html>`;
}

async function routeYoutube(ctx: BrowserContext, cueCount = 12, edited = false) {
  await ctx.route('https://www.youtube.com/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/watch') return route.fulfill({ status: 200, contentType: 'text/html', body: fakeYoutube(u.searchParams.get('v') ?? VID1, u.searchParams.get('noseek') === '1') });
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
async function setup(ctx: BrowserContext): Promise<{ site: Page; email: string; sw: Worker }> {
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  const site = await ctx.newPage();
  const email = uniq();
  sql('delete from rate_limits'); // 仅测试库：本文件登录次数多，清掉按来源的次数计数，避免影响后面的测试
  await site.goto(`${BASE}/login?next=/install`);
  await passwordLogin(site, email);
  await expect(site).toHaveURL(/\/install/);
  await expect.poll(() => sw.evaluate(async () => !!(await chrome.storage.local.get('refresh')).refresh), { timeout: 15000 }).toBe(true);
  const saved = await api(site, 'POST', '/model-profiles', { purpose: 'translation', protocol: 'openai_compatible', endpoint: 'https://api.example.com/v1', model: 'fast-model', api_key: 'sk-f113-test-0001' });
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

const ytId = () => `F113${Math.random().toString(36).slice(2, 9).padEnd(7, 'x')}`;
const translateCalls = (uid: string) => Number(sql(`select count(*) from usage_records where owner_id = '${uid}' and operation = 'translate'`));

/** 共享者：真实走一遍翻译（12 行），再把第 5、6 行（8 秒、10 秒）的译文删掉 → 部分字幕，标成非模拟、已共享。返回 [共享者编号, 字幕编号] */
async function sharerPartial(pv: string): Promise<[string, string]> {
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  const { page, cdp } = await openVideo(ctx, `https://www.youtube.com/watch?v=${pv}`);
  await translate(ctx, sw, page, cdp);
  const uid = userId(email);
  await expect.poll(() => sql(`select status from jobs where owner_id = '${uid}'`), { timeout: 30000 }).toBe('completed');
  const ver = latestVersion(email);
  await ctx.close();
  sql(`delete from translated_cues where version_id = '${ver}' and start_ms in (8000, 10000); update subtitle_versions set status = 'partial', generation_metadata = generation_metadata - 'simulated', sharing_enabled = true, shared_at = now() where id = '${ver}'`);
  return [uid, ver];
}

async function recipient(pv: string, locale = 'zh-CN') {
  const ctx = await withExtension(locale);
  await routeYoutube(ctx);
  const s = await setup(ctx);
  const v = await openVideo(ctx, `https://www.youtube.com/watch?v=${pv}`);
  return { ctx, ...s, ...v, uid: userId(s.email) };
}

const ownVersions = (uid: string) => sql(`select id from subtitle_versions where owner_id = '${uid}'`).split('\n').filter(Boolean);

test('用这份，补上缺的部分：复制成自己的一份、只翻缺的 2 句、变完整；共享者那份不变；资料库“我的字幕”', async () => {
  test.setTimeout(240_000);
  const pv = ytId();
  const [owner, ver] = await sharerPartial(pv);
  const b = await recipient(pv);
  const popup = await openPanel(b.ctx, b.sw);
  await expect(popup.getByText(/找到别人共享的字幕（.+），还不完整：/)).toBeVisible({ timeout: 20000 });
  await expect(popup.getByText('用这份，补上缺的部分：把已有的部分复制成你自己的一份，缺的部分用你自己的模型生成，只为缺的部分花钱。复制的那一份属于你，共享者之后撤销也不影响。')).toBeVisible();
  await expect(popup.getByRole('button', { name: '用这份，补上缺的部分' })).toBeVisible();
  await expect(popup.getByRole('button', { name: '只看已有的部分' })).toBeVisible();
  await expect(popup.getByRole('button', { name: '自己从头生成' })).toBeVisible();
  await expect(popup.locator('body')).not.toContainText(owner);
  await popup.screenshot({ path: `${EVIDENCE}/01-found-shared-partial.png` });
  const calls = translateCalls(b.uid);
  await popup.getByRole('button', { name: '用这份，补上缺的部分' }).click();
  await expect(popup.getByText('已把共享的字幕复制成你自己的一份（资料库“我的字幕”），之后与共享者那份互不影响。')).toBeVisible({ timeout: 20000 });
  await expect(popup.getByText('已完成 · 字幕已保存')).toBeVisible({ timeout: 30000 });
  await popup.screenshot({ path: `${EVIDENCE}/02-copied-completed.png` });
  const mine = ownVersions(b.uid);
  expect(mine.length).toBe(1);
  expect(mine[0]).not.toBe(ver);
  expect(sql(`select mode || '|' || version_id from jobs where owner_id = '${b.uid}'`)).toBe(`fill_gaps|${mine[0]}`);
  expect(translateCalls(b.uid) - calls).toBe(1); // 一批，只含缺的 2 句
  expect(sql(`select status || '|' || (select count(*) from translated_cues where version_id = '${mine[0]}' and finalized) from subtitle_versions where id = '${mine[0]}'`)).toBe('complete|12');
  expect(sql(`select status || '|' || (select count(*) from translated_cues where version_id = '${ver}') from subtitle_versions where id = '${ver}'`)).toBe('partial|10'); // 共享者那份不变
  await setTime(b.page, 8.5);
  await waitOverlay(b.cdp, (x) => x.marked && x.target === '〔译〕Line number 4.');
  const lib = await api(b.site, 'GET', '/library');
  expect(lib.body.counts.shared_with_me).toBe(0);
  expect(lib.body.items.flatMap((g: any) => g.versions.map((v: any) => v.origin))).toEqual(['mine']);
  expect(JSON.stringify(lib.body)).not.toContain(owner);
  await b.ctx.close();
});

test('只看已有的部分 → 补上缺的部分：同样复制再补；“来自共享”那一项移除（Q1）', async () => {
  test.setTimeout(240_000);
  const pv = ytId();
  const [, ver] = await sharerPartial(pv);
  const b = await recipient(pv);
  const popup = await openPanel(b.ctx, b.sw);
  await popup.getByRole('button', { name: '只看已有的部分' }).click({ timeout: 20000 });
  await expect(popup.locator('#loaded-status .badge')).toHaveText(['共享字幕', '部分字幕'], { timeout: 10000 });
  expect(sql(`select count(*) from share_grants where recipient_user_id = '${b.uid}'`)).toBe('1');
  await popup.screenshot({ path: `${EVIDENCE}/03-loaded-shared-fill.png` });
  await popup.getByRole('button', { name: '补上缺的部分', exact: true }).click();
  await expect(popup.getByText('已把共享的字幕复制成你自己的一份（资料库“我的字幕”），之后与共享者那份互不影响。')).toBeVisible({ timeout: 20000 });
  await expect(popup.getByText('已完成 · 字幕已保存')).toBeVisible({ timeout: 30000 });
  expect(sql(`select count(*) from share_grants where recipient_user_id = '${b.uid}'`)).toBe('0');
  expect(sql(`select count(*) || '|' || count(share_grant_id) from library_items where owner_id = '${b.uid}'`)).toBe('1|0');
  expect(ownVersions(b.uid)).not.toContain(ver);
  await b.ctx.close();
});

test('点之前共享者撤销：“已不可用”，没有复制、没有任务、没花钱', async () => {
  test.setTimeout(240_000);
  const pv = ytId();
  const [, ver] = await sharerPartial(pv);
  const b = await recipient(pv);
  const popup = await openPanel(b.ctx, b.sw);
  await expect(popup.getByRole('button', { name: '用这份，补上缺的部分' })).toBeVisible({ timeout: 20000 });
  sql(`update subtitle_versions set sharing_enabled = false, shared_at = null where id = '${ver}'`);
  await popup.getByRole('button', { name: '用这份，补上缺的部分' }).click();
  await expect(popup.getByText('这份共享字幕已不可用（共享者已停止共享或已删除），没有加载，也没有花钱。可以用自己的模型开始翻译。')).toBeVisible({ timeout: 20000 });
  await expect(popup.getByRole('button', { name: '开始翻译' })).toBeVisible();
  await popup.screenshot({ path: `${EVIDENCE}/04-gone.png` });
  expect(ownVersions(b.uid)).toEqual([]);
  expect(sql(`select (select count(*) from jobs where owner_id = '${b.uid}') || '|' || (select count(*) from usage_records where owner_id = '${b.uid}' and operation = 'translate')`)).toBe('0|0');
  await b.ctx.close();
});

test('三种界面语言：共享部分字幕的三个按钮与说明', async () => {
  test.setTimeout(300_000);
  const pv = ytId();
  await sharerPartial(pv);
  const want: Record<string, string[]> = {
    'en-US': ['Use these & fill the gaps', 'Just view what’s there', 'Start my own from scratch', 'Use these & fill the gaps: the existing part is copied'],
    'ja-JP': ['これを使って足りない部分を補う', '既存の部分だけ見る', '自分で最初から生成', 'これを使って足りない部分を補う：既存の部分を自分の字幕としてコピー'],
  };
  for (const [locale, [main, view, own, note]] of Object.entries(want)) {
    const b = await recipient(pv, locale);
    const popup = await openPanel(b.ctx, b.sw);
    await popup.locator('#target-language').selectOption('zh-Hans', { timeout: 20000 }); // 英文、日文界面默认目标语言不是简体中文
    await expect(popup.getByRole('button', { name: main })).toBeVisible({ timeout: 20000 });
    await expect(popup.getByRole('button', { name: view })).toBeVisible();
    await expect(popup.getByRole('button', { name: own })).toBeVisible();
    await expect(popup.getByText(note)).toBeVisible();
    await popup.screenshot({ path: `${EVIDENCE}/05-${locale}.png` });
    await b.ctx.close();
  }
});
