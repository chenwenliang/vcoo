/**
 * F11.2 用别人共享的字幕（PLAN-005-v4-F11.2；原型 PROTO-001-v8 watch.html 面板各场景与浮窗“这一段还没有字幕”，差异按 Plan 第六节）。
 * 模拟环境（scripts/e2e.sh：独立测试服务 API 8800、网站 8810、数据库 vco_e2e、插件 dist-e2e，模拟模型）。结果属“模拟”，不是真实模型或真实网站证据。
 * - 视频页为本机测试页（https://www.youtube.com/watch?v=… 指向带 <video> 的模拟页面），与 f09_1 相同。
 * - 共享者是直接写入测试数据库的另一个账户（模拟生成的字幕任何模式下都不能共享，F11.1 Q3，所以写成非模拟的数据）；
 *   拿的人在测试浏览器里经网站登录（插件自动跟随）。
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
const EVIDENCE = path.resolve(ROOT, process.env.VCO_EVIDENCE_DIR ?? '.dev-logs/e2e/evidence', 'f11_2');
const BASE = 'http://127.0.0.1:8810';
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
const DUR = 620_000; // 测试页视频长度（lengthSeconds 620）

fs.mkdirSync(EVIDENCE, { recursive: true });
const sql = (q: string) => execFileSync('psql', [DB, '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' }).trim();
const uniq = () => `f112-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
let n = 0;
const id = (p: string) => `${p}_f112${Date.now().toString(36)}${(n++).toString(36)}`;
/** 11 位视频编号（与 YouTube 相同格式），每个用例一个新视频 */
const ytId = () => `F112${Math.random().toString(36).slice(2, 9).padEnd(7, 'x')}`;
// 领域指纹由后台计算（与面板查找用同一个函数），测试不另写一份
const DH = execFileSync(path.join(ROOT, 'services/backend/.venv/bin/python'), ['-c', 'from vco.domain.catalog import domain_fingerprint; print(domain_fingerprint("general", None))'], { cwd: path.join(ROOT, 'services/backend'), encoding: 'utf8' }).trim();

// ---------------- 测试视频与页面（同 f09_1） ----------------

const videoUrl = 'https://www.youtube.com/vco-test/v.webm';
let videoData: Buffer;

test.beforeAll(() => {
  const file = path.join(os.tmpdir(), 'vco-f081-test-620.webm');
  if (!fs.existsSync(file)) execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=gray:s=320x180:r=10:d=620', '-c:v', 'libvpx', '-b:v', '40k', file]);
  videoData = fs.readFileSync(file);
});
test.afterAll(() => {
  sql('delete from rate_limits');
});

function videoResponse(range: string | undefined) {
  const m = /bytes=(\d+)-(\d*)/.exec(range ?? '');
  const total = videoData.length;
  if (!m) return { status: 200, headers: { 'content-type': 'video/webm', 'accept-ranges': 'bytes', 'content-length': String(total) }, body: videoData };
  const start = Number(m[1]);
  const end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
  return { status: 206, headers: { 'content-type': 'video/webm', 'accept-ranges': 'bytes', 'content-range': `bytes ${start}-${end}/${total}`, 'content-length': String(end - start + 1) }, body: videoData.subarray(start, end + 1) };
}

function captions(count: number) {
  return JSON.stringify({ events: Array.from({ length: count }, (_, i) => ({ tStartMs: i * 2000, dDurationMs: 1900, segs: [{ utf8: `Line number ${i}.` }] })) });
}

function fakeYoutube(vid: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${vid} - YouTube</title>
<style>body{margin:0;font-family:sans-serif}#movie_player{width:800px;height:450px;margin:60px 0 0 40px;background:#000}#movie_player video{width:100%;height:100%}.below{margin:16px 40px;height:1400px}</style></head>
<body><div id="movie_player"><video class="html5-main-video" src="${videoUrl}" muted playsinline preload="auto"></video></div>
<div class="below"><h1 id="title">VCO shared test ${vid}</h1></div>
<script>
const pr = { videoDetails: { videoId: '${vid}', title: 'VCO shared test ${vid}', author: 'VCO test', lengthSeconds: '620', isLive: false }, playabilityStatus: { status: 'OK' },
  captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ languageCode: 'en', name: { simpleText: 'English' }, baseUrl: 'https://www.youtube.com/api/timedtext?v=${vid}&lang=en', kind: '' }], audioTracks: [{ defaultCaptionTrackIndex: 0 }] } } };
document.getElementById('movie_player').getPlayerResponse = () => pr;
{ const p = document.getElementById('movie_player'); let cc = null;
  p.getOption = (m, k) => (k === 'track' ? cc : k === 'tracklist' ? [{ languageCode: 'en', kind: '' }] : null);
  p.setOption = (m, k, v) => { if (k !== 'track') return; cc = v && v.languageCode ? v : null; if (cc) fetch('/api/timedtext?v=' + p.getPlayerResponse().videoDetails.videoId + '&lang=' + cc.languageCode + '&pot=test&fmt=json3'); };
  p.loadModule = () => {}; p.unloadModule = () => { cc = null; }; }
fetch('/api/timedtext?v=${vid}&lang=en&pot=test&fmt=json3');
</script></body></html>`;
}

async function routeYoutube(ctx: BrowserContext) {
  await ctx.route('https://www.youtube.com/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/watch') return route.fulfill({ status: 200, contentType: 'text/html', body: fakeYoutube(u.searchParams.get('v') ?? 'F112xxxxxxx') });
    if (u.pathname === '/api/timedtext') return route.fulfill({ status: 200, contentType: 'application/json', body: captions(12) });
    if (u.pathname === '/vco-test/v.webm') return route.fulfill(videoResponse(route.request().headers()['range']));
    return route.fulfill({ status: 404, body: '' });
  });
}

// ---------------- 测试数据：共享者的字幕 ----------------

function newUser(): string {
  const u = id('usr');
  sql(`insert into users (id, email, preferences) values ('${u}', '${u}@example.com', '{}')`);
  return u;
}

interface Seed {
  status?: 'complete' | 'partial';
  segs?: [number, number, string][];
  cues?: [number, string, string][];
  shared?: boolean;
  library?: boolean; // 在所有者的资料库里（自己的一份）
}

/** 写入一份录音生成的字幕（非模拟）。视频没有时先建（与面板识别出的同一个视频：同平台、同视频编号）。返回字幕编号 */
function seed(owner: string, pv: string, s: Seed): string {
  const ver = id('sub'), tr = id('trk'), job = id('job');
  const q: string[] = [
    `insert into videos (id, platform, platform_video_id, canonical_url, duration_ms) values ('${id('vid')}', 'youtube', '${pv}', 'https://www.youtube.com/watch?v=${pv}', ${DUR}) on conflict do nothing`,
  ];
  const vid = `(select id from videos where platform = 'youtube' and platform_video_id = '${pv}')`;
  q.push(
    `insert into source_tracks (id, owner_id, video_id, source_type, language) values ('${tr}', '${owner}', ${vid}, 'asr', 'en')`,
    `insert into subtitle_versions (id, owner_id, video_id, source_track_id, source_language, target_language, domain_id, domain_hash, status, generation_metadata, sharing_enabled, shared_at) values ('${ver}', '${owner}', ${vid}, '${tr}', 'en', 'zh-Hans', 'general', '${DH}', '${s.status ?? 'complete'}', '{}', ${s.shared ?? true}, ${s.shared ?? true ? 'now()' : 'null'})`,
    `insert into jobs (id, owner_id, video_id, version_id, mode, source_policy, status, config_snapshot, idempotency_key, request_hash) values ('${job}', '${owner}', ${vid}, '${ver}', 'generate', 'audio', '${s.status === 'partial' ? 'partial' : 'completed'}', '{}', '${job}', 'x')`,
  );
  (s.segs ?? [[0, DUR, 'done']]).forEach(([a, b, st], i) => q.push(`insert into asr_segments (job_id, epoch, start_frame, end_frame, media_start_ms, media_end_ms, status, version_id) values ('${job}', 0, ${i * 1000}, ${i * 1000 + 999}, ${a}, ${b}, '${st}', '${ver}')`));
  (s.cues ?? CUES).forEach(([a, src, tgt], i) => {
    q.push(`insert into source_cues (track_id, cue_id, start_ms, end_ms, text) values ('${tr}', 'c${i}', ${a}, ${a + 2000}, '${src}')`);
    q.push(`insert into translated_cues (version_id, cue_id, revision, start_ms, end_ms, source_text, target_text, finalized) values ('${ver}', 'c${i}', 1, ${a}, ${a + 2000}, '${src}', '${tgt}', true)`);
  });
  if (s.library ?? true) q.push(`insert into library_items (id, owner_id, video_id, subtitle_version_id, title, author, duration_ms) values ('${id('lib')}', '${owner}', ${vid}, '${ver}', 'Owner title', 'Author', ${DUR})`);
  sql(`begin; ${q.join('; ')}; commit;`);
  return ver;
}

const CUES: [number, string, string][] = [[0, 'Hello there.', '你好。'], [4000, 'How are you?', '你好吗？'], [310_000, 'See you.', '再见。']];

// ---------------- 账户与插件（同 f09_1） ----------------

async function withExtension(locale = 'zh-CN'): Promise<BrowserContext> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-e2e-f112-'));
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

/** 拿的人：网站登录（插件自动跟随）+ 翻译服务（“改用自己的模型生成”可用） */
async function setup(ctx: BrowserContext): Promise<{ site: Page; email: string; sw: Worker; uid: string }> {
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  const site = await ctx.newPage();
  const email = uniq();
  sql('delete from rate_limits');
  await site.goto(`${BASE}/login?next=/install`);
  await passwordLogin(site, email);
  await expect(site).toHaveURL(/\/install/);
  await expect.poll(() => sw.evaluate(async () => !!(await chrome.storage.local.get('refresh')).refresh), { timeout: 15000 }).toBe(true);
  const saved = await api(site, 'POST', '/model-profiles', { purpose: 'translation', protocol: 'openai_compatible', endpoint: 'https://api.example.com/v1', model: 'fast-model', api_key: 'sk-f112-test-0001' });
  expect(saved.status).toBe(200);
  return { site, email, sw, uid: sql(`select id from users where email = '${email}'`) };
}

async function openPanel(ctx: BrowserContext, sw: Worker): Promise<Page> {
  const popupP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('popup.html'), timeout: 10000 });
  await sw.evaluate(() => chrome.windows.create({ url: chrome.runtime.getURL('popup.html'), type: 'popup', width: 380, height: 760, focused: false }));
  const popup = await popupP;
  await popup.waitForLoadState();
  return popup;
}

async function failRequests(sw: Worker, pattern: string | null): Promise<void> {
  await sw.evaluate((p) => {
    const g = globalThis as any;
    g.__vcoFetch ??= g.fetch;
    g.fetch = p ? (input: any, init?: any) => (String(input?.url ?? input).includes(p) ? Promise.reject(new TypeError('Failed to fetch')) : g.__vcoFetch(input, init)) : g.__vcoFetch;
  }, pattern);
}

// ---------------- 浮窗（closed shadow root，同 f09_1） ----------------

interface OverlayState {
  present: boolean;
  visible: boolean;
  status: string;
  target: string;
  targetOriginal: boolean;
  marked: boolean;
}

async function overlay(cdp: CDPSession): Promise<OverlayState> {
  const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const find = (x: any): any => {
    if (x.shadowRoots?.[0] && JSON.stringify(x.shadowRoots[0]).includes('"drag-handle"')) return x;
    for (const c of [...(x.children ?? []), ...(x.shadowRoots ?? [])]) {
      const f = find(c);
      if (f) return f;
    }
    return null;
  };
  const host = find(root);
  if (!host?.shadowRoots?.[0]) return { present: false, visible: false, status: '', target: '', targetOriginal: false, marked: false };
  const { object } = await cdp.send('DOM.resolveNode', { backendNodeId: host.shadowRoots[0].backendNodeId });
  const { result } = await cdp.send('Runtime.callFunctionOn', {
    objectId: object.objectId!,
    returnByValue: true,
    functionDeclaration: `function () {
      const q = (s) => this.querySelector(s); const box = q('.overlay'); const tgt = q('.target');
      const c = tgt.querySelector('.seg.cur');
      return { present: true, visible: !box.hidden && getComputedStyle(this.host).display !== 'none', status: q('.drag-handle .status').textContent, target: c ? c.textContent : tgt.textContent,
        targetOriginal: tgt.classList.contains('original'), marked: !!tgt.querySelector('mark:not([hidden])') };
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
const grants = (uid: string) => Number(sql(`select count(*) from share_grants where recipient_user_id = '${uid}'`));
const work = (uid: string) => sql(`select (select count(*) from jobs where owner_id = '${uid}') || '|' || (select count(*) from usage_records where owner_id = '${uid}')`);

async function openVideo(ctx: BrowserContext, url: string): Promise<{ page: Page; cdp: CDPSession }> {
  const page = await ctx.newPage();
  await page.goto(url);
  await expect(video(page)).toHaveJSProperty('readyState', 4, { timeout: 15000 });
  return { page, cdp: await ctx.newCDPSession(page) };
}

// ---------------- 测试 ----------------

test('别人共享的完整字幕：面板找到 → 加载（不花钱、不建任务）→ 浮窗“共享字幕”→ 资料库“来自共享”→ 回看链接', async () => {
  test.setTimeout(180_000);
  const owner = newUser();
  const pv = ytId();
  const ver = seed(owner, pv, {});
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { site, sw, uid } = await setup(ctx);
  const { page, cdp } = await openVideo(ctx, `https://www.youtube.com/watch?v=${pv}`);
  const before = work(uid);
  const popup = await openPanel(ctx, sw);
  await expect(popup.getByText(/找到别人共享的完整字幕（\d+ 月 \d+ 日 · 简体中文 · 通用）。直接加载，不调用模型，也不会创建翻译任务。/)).toBeVisible({ timeout: 20000 });
  await expect(popup.getByRole('button', { name: '自己从头生成' })).toBeVisible();
  await expect(popup.getByRole('button', { name: '用这份，补上缺的部分' })).toHaveCount(0);
  await expect(popup.locator('body')).not.toContainText(owner);
  await popup.screenshot({ path: `${EVIDENCE}/01-found-shared-complete.png` });
  // 改用自己的模型生成：先确认，文字按原型；取消后回到原样
  await popup.getByRole('button', { name: '自己从头生成' }).click();
  await expect(popup.getByRole('alertdialog')).toContainText('会用你的模型从头翻译，可能产生费用。别人共享的那一份不受影响。');
  await popup.getByRole('button', { name: '取消' }).click();
  await popup.getByRole('button', { name: '加载共享字幕' }).click();
  await expect(popup.getByText('字幕已加载')).toBeVisible({ timeout: 10000 });
  await expect(popup.locator('#loaded-status .badge')).toHaveText(['共享字幕']);
  await expect(popup.getByText('来自别人共享 · 已加入你的资料库“来自共享”。')).toBeVisible();
  await expect(popup.getByText('模型请求 0 · 未创建翻译任务')).toBeVisible();
  await expect(popup.getByRole('button', { name: '补上缺的部分', exact: true })).toHaveCount(0);
  await popup.screenshot({ path: `${EVIDENCE}/02-loaded-shared-panel.png` });
  const s = await waitOverlay(cdp, (x) => x.visible && x.marked && x.status === '共享字幕');
  expect(s.target).toBe('你好。');
  await page.screenshot({ path: `${EVIDENCE}/02-loaded-shared-overlay.png` });
  expect(work(uid)).toBe(before); // 不建任务、不调用模型
  expect(grants(uid)).toBe(1);
  // 网站资料库：“来自共享”多一项，标题是拿的人这边的视频信息
  const lib = await api(site, 'GET', '/library?tab=shared_with_me');
  expect(lib.body.counts.shared_with_me).toBe(1);
  const item = lib.body.items[0].versions[0];
  expect(item.origin).toBe('shared');
  expect(item.title).toBe(`VCO shared test ${pv}`);
  await site.goto(`${BASE}/library/${item.id}`);
  await expect(site.getByText(`VCO shared test ${pv}`).first()).toBeVisible({ timeout: 15000 });
  await site.screenshot({ path: `${EVIDENCE}/03-site-detail-shared.png` });
  // 再加载一次（关闭浏览器后再打开）：不重复建
  await popup.close();
  await sw.evaluate(() => chrome.storage.session.remove(['jobs', 'saved', 'overlayHidden']));
  // 回看链接（网站“在原站从这里看”）：来自共享的一份也能直接加载并跳转
  await page.goto(`https://www.youtube.com/watch?v=${pv}#vco=${ver}&vco_t=4`);
  await expect(video(page)).toHaveJSProperty('readyState', 4, { timeout: 15000 });
  const cdp2 = await ctx.newCDPSession(page);
  await waitOverlay(cdp2, (x) => x.visible && x.status === '共享字幕' && x.target === '你好吗？', 20000);
  const p2 = await openPanel(ctx, sw);
  await expect(p2.getByText('字幕已加载')).toBeVisible({ timeout: 20000 });
  await p2.getByRole('button', { name: '换语言或领域' }).click();
  await p2.getByRole('button', { name: '加载共享字幕' }).click();
  await expect(p2.getByText('字幕已加载')).toBeVisible({ timeout: 10000 });
  expect(grants(uid)).toBe(1);
  await ctx.close();
});

test('别人共享的部分字幕：已有 % 与覆盖条；来源与这次不同（录音字幕、页面有人工字幕）时只有“只看已有的部分”并说明（F11.3）；浮窗播到还没处理的地方“这一段还没有字幕”，播回恢复', async () => {
  test.setTimeout(180_000);
  const owner = newUser();
  const pv = ytId();
  seed(owner, pv, { status: 'partial', segs: [[0, 200_000, 'done'], [300_000, DUR, 'done']] });
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { sw } = await setup(ctx);
  const { page, cdp } = await openVideo(ctx, `https://www.youtube.com/watch?v=${pv}`);
  const popup = await openPanel(ctx, sw);
  await expect(popup.getByText(/找到别人共享的字幕（.+），还不完整：/)).toBeVisible({ timeout: 20000 });
  await expect(popup.getByText('已有 84%（08:40 / 10:20）').first()).toBeVisible();
  await expect(popup.locator('.cov-bar i')).toHaveCount(2);
  await expect(popup.getByRole('button', { name: '只看已有的部分' })).toBeVisible();
  await expect(popup.getByRole('button', { name: '用这份，补上缺的部分' })).toHaveCount(0);
  await expect(popup.getByText('这份字幕当时用视频声音识别生成，这次只能用人工字幕，不能接着生成。可以只看已有的部分，或重新生成一份。')).toBeVisible(); // F11.3：来源不同
  await popup.screenshot({ path: `${EVIDENCE}/04-found-shared-partial.png` });
  await popup.getByRole('button', { name: '只看已有的部分' }).click();
  await expect(popup.getByText('字幕已加载')).toBeVisible({ timeout: 10000 });
  await expect(popup.locator('#loaded-status .badge')).toHaveText(['共享字幕', '部分字幕']);
  await expect(popup.getByRole('button', { name: '补上缺的部分', exact: true })).toHaveCount(0);
  await popup.screenshot({ path: `${EVIDENCE}/05-loaded-shared-partial.png` });
  await waitOverlay(cdp, (x) => x.visible && x.status === '共享字幕 · 部分' && x.marked);
  await setTime(page, 250);
  let s = await waitOverlay(cdp, (x) => x.target === '这一段还没有字幕');
  expect(s.targetOriginal).toBe(true);
  expect(s.marked).toBe(false);
  await page.screenshot({ path: `${EVIDENCE}/06-overlay-gap.png` });
  await setTime(page, 310.5);
  s = await waitOverlay(cdp, (x) => x.marked && x.target === '再见。');
  // 有字幕的地方之间（不在缺口里）什么都不显示
  await setTime(page, 100);
  s = await waitOverlay(cdp, (x) => x.target === '' && !x.marked);
  await ctx.close();
});

test('自己有部分字幕、别人共享的更完整：先显示自己的 +“另有……改用这份”→ 可返回；自己的部分字幕也显示“这一段还没有字幕”', async () => {
  test.setTimeout(180_000);
  const owner = newUser();
  const pv = ytId();
  seed(owner, pv, {});
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { sw, uid } = await setup(ctx);
  seed(uid, pv, { status: 'partial', shared: false, segs: [[0, 100_000, 'done']], cues: [[0, 'Mine.', '我的。']] });
  const { page, cdp } = await openVideo(ctx, `https://www.youtube.com/watch?v=${pv}`);
  const popup = await openPanel(ctx, sw);
  await expect(popup.getByText(/找到你保存的部分字幕/)).toBeVisible({ timeout: 20000 });
  await expect(popup.locator('#alt-line')).toContainText('另有别人共享的更完整字幕 · 完整');
  await popup.screenshot({ path: `${EVIDENCE}/07-own-and-better-shared.png` });
  await popup.getByRole('button', { name: '改用这份' }).click();
  await expect(popup.getByText(/找到别人共享的完整字幕/)).toBeVisible();
  await popup.screenshot({ path: `${EVIDENCE}/08-use-alt.png` });
  await popup.getByRole('button', { name: '返回' }).click();
  await expect(popup.getByText(/找到你保存的部分字幕/)).toBeVisible();
  await expect(popup.locator('#alt-line')).toBeVisible();
  // 加载自己的部分字幕：播到还没处理的地方同样提示
  await popup.getByRole('button', { name: '加载已保存字幕' }).click();
  await expect(popup.getByText('字幕已加载')).toBeVisible({ timeout: 10000 });
  await waitOverlay(cdp, (x) => x.visible && x.status === '已保存字幕 · 部分 · 灰色为没有翻译成功的原文');
  await setTime(page, 150);
  await waitOverlay(cdp, (x) => x.target === '这一段还没有字幕');
  expect(grants(uid)).toBe(0);
  await ctx.close();
});

test('查到后共享者撤销：点加载时“已不可用”，没有加载、没有授权，回到开始翻译；加载时断网：可重试', async () => {
  test.setTimeout(180_000);
  const owner = newUser();
  const pv = ytId();
  const ver = seed(owner, pv, {});
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { sw, uid } = await setup(ctx);
  await openVideo(ctx, `https://www.youtube.com/watch?v=${pv}`);
  let popup = await openPanel(ctx, sw);
  await expect(popup.getByRole('button', { name: '加载共享字幕' })).toBeVisible({ timeout: 20000 });
  // 加载时断网：说明后可重试，什么都没建
  await failRequests(sw, '/reuse');
  await popup.getByRole('button', { name: '加载共享字幕' }).click();
  await expect(popup.getByText('暂时无法加载已保存字幕，请稍后再试。')).toBeVisible({ timeout: 10000 });
  expect(grants(uid)).toBe(0);
  await failRequests(sw, null);
  // 共享者撤销
  sql(`update subtitle_versions set sharing_enabled = false, shared_at = null where id = '${ver}'`);
  await popup.getByRole('button', { name: '加载共享字幕' }).click();
  await expect(popup.getByText('这份共享字幕已不可用（共享者已停止共享或已删除），没有加载，也没有花钱。可以用自己的模型开始翻译。')).toBeVisible({ timeout: 10000 });
  await expect(popup.getByRole('button', { name: '开始翻译' })).toBeVisible();
  await popup.screenshot({ path: `${EVIDENCE}/09-gone.png` });
  expect(grants(uid)).toBe(0);
  await popup.close();
  popup = await openPanel(ctx, sw); // 再打开面板：没有共享推荐
  await expect(popup.getByRole('button', { name: '开始翻译' })).toBeEnabled({ timeout: 20000 });
  await expect(popup.getByRole('button', { name: '加载共享字幕' })).toHaveCount(0);
  await ctx.close();
});

for (const [locale, found, status, gap] of [
  ['en-US', 'Found complete subtitles shared by someone', 'Shared subtitles', 'No subtitles here yet'],
  ['ja-JP', 'ほかの人が共有した完全な字幕が見つかりました', '共有字幕', 'この部分はまだ字幕がありません'],
] as const) {
  test(`界面语言 ${locale}：面板与浮窗文字`, async () => {
    test.setTimeout(180_000);
    const owner = newUser();
    const pv = ytId();
    seed(owner, pv, { status: 'partial', segs: [[0, 200_000, 'done'], [300_000, DUR, 'done']] });
    const pv2 = ytId();
    seed(owner, pv2, {});
    const ctx = await withExtension(locale);
    await routeYoutube(ctx);
    const { sw } = await setup(ctx);
    const one = await openVideo(ctx, `https://www.youtube.com/watch?v=${pv2}`);
    let popup = await openPanel(ctx, sw);
    // 默认目标语言随界面语言（英文 / 日文）；共享的是简体中文
    await popup.locator('#target-language').selectOption('zh-Hans', { timeout: 20000 });
    await expect(popup.getByText(found)).toBeVisible({ timeout: 20000 });
    await popup.screenshot({ path: `${EVIDENCE}/10-${locale}-found.png` });
    await popup.close();
    await one.page.close();
    const { page, cdp } = await openVideo(ctx, `https://www.youtube.com/watch?v=${pv}`);
    popup = await openPanel(ctx, sw);
    await popup.locator('#target-language').selectOption('zh-Hans', { timeout: 20000 });
    await popup.locator('#load-shared').click({ timeout: 20000 });
    await waitOverlay(cdp, (x) => x.visible && x.status.startsWith(status));
    await setTime(page, 250);
    await waitOverlay(cdp, (x) => x.target === gap);
    await ctx.close();
  });
}

/** 让插件后台的某类请求得到服务出错（500）；pattern 为空时恢复 */
async function serverError(sw: Worker, pattern: string | null): Promise<void> {
  await sw.evaluate((p) => {
    const g = globalThis as any;
    g.__vcoFetch ??= g.fetch;
    g.fetch = p
      ? (input: any, init?: any) =>
          String(input?.url ?? input).includes(p)
            ? Promise.resolve(new Response(JSON.stringify({ code: 'internal', message: 'test', retryable: true, request_id: 'req_test', details: {} }), { status: 500, headers: { 'content-type': 'application/json' } }))
            : g.__vcoFetch(input, init)
      : g.__vcoFetch;
  }, pattern);
}

test('独立审查后补充：加载时服务出错可重试、加载时登录失效；没人说话的地方不显示“这一段还没有字幕”', async () => {
  test.setTimeout(180_000);
  const owner = newUser();
  const pv = ytId();
  // 0–200 秒有字幕；200–300 秒没人说话（算已处理）；300–400 秒还没处理；之后有字幕
  seed(owner, pv, { status: 'partial', segs: [[0, 200_000, 'done'], [200_000, 300_000, 'silent'], [400_000, DUR, 'done']] });
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { sw, uid } = await setup(ctx);
  const { page, cdp } = await openVideo(ctx, `https://www.youtube.com/watch?v=${pv}`);
  const popup = await openPanel(ctx, sw);
  await expect(popup.getByRole('button', { name: '只看已有的部分' })).toBeVisible({ timeout: 20000 });
  // 服务出错：说明，可再点；什么都没建
  await serverError(sw, '/reuse');
  await popup.getByRole('button', { name: '只看已有的部分' }).click();
  await expect(popup.getByText('暂时无法加载已保存字幕，请稍后再试。')).toBeVisible({ timeout: 10000 });
  expect(grants(uid)).toBe(0);
  await serverError(sw, null);
  await popup.getByRole('button', { name: '只看已有的部分' }).click();
  await expect(popup.getByText('字幕已加载')).toBeVisible({ timeout: 10000 });
  expect(grants(uid)).toBe(1);
  // 没人说话：不显示提示；还没处理：显示提示
  await setTime(page, 250);
  await page.waitForTimeout(800);
  let s = await overlay(cdp);
  expect(s.target).toBe('');
  await setTime(page, 350);
  s = await waitOverlay(cdp, (x) => x.target === '这一段还没有字幕');
  await page.screenshot({ path: `${EVIDENCE}/11-silent-vs-gap.png` });
  // 加载时登录失效：面板请你重新登录
  await popup.getByRole('button', { name: '换语言或领域' }).click();
  await expect(popup.getByRole('button', { name: '只看已有的部分' })).toBeVisible({ timeout: 10000 });
  sql(`update sessions set revoked_at = now() where user_id = '${uid}' and kind = 'extension'`);
  await popup.getByRole('button', { name: '只看已有的部分' }).click();
  await expect(popup.getByText('登录已失效，请重新登录。登录后可以继续加载。')).toBeVisible({ timeout: 15000 });
  await popup.screenshot({ path: `${EVIDENCE}/12-auth-lost.png` });
  await ctx.close();
});
