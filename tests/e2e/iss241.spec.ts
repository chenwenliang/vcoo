/**
 * PLAN-039-v1（ISS-241）：字幕浮窗默认固定高度、可以手动拉伸、一直显示只换文字。浏览器联调（模拟环境）。
 * - 独立测试服务（scripts/e2e-stack.sh）+ 已加载的插件；翻译 / 识别为开发用模拟服务（译文加“〔译〕”），结果属“模拟”。
 * - 视频页是本机测试页（YouTube 有人工字幕；X 帖子有作者字幕；“翻译较慢”用有声音的测试视频边看边出）。
 * - 浮窗在 closed shadow root 里，用开发者协议（CDP，pierce）读取、逐帧取样，只用于测试。
 * - 三方核对：页面（浮窗高度、拉手、文字）、本机存储（overlayHeight）、后端（拉高度不发请求、不改偏好设置；恢复默认照旧发一次）。
 */
import { chromium, expect, test, type BrowserContext, type CDPSession, type Page, type Worker } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { passwordLogin } from './helpers/auth';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EXT_DIR = path.join(ROOT, 'apps/extension/dist-e2e');
const EVIDENCE = path.resolve(ROOT, `${process.env.VCO_EVIDENCE_DIR ?? '.dev-logs/e2e/evidence'}/iss241`);
const API_LOG = path.join(ROOT, '.dev-logs/e2e/api.log');
const BASE = 'http://127.0.0.1:8810';
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
const SECONDS = 60;
const VH = 860;
fs.mkdirSync(EVIDENCE, { recursive: true });
const sql = (q: string) => execFileSync('psql', [DB, '-At', '-c', q], { encoding: 'utf8' }).trim();
const uniq = () => `iss241-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
/** 后端收到的偏好设置请求次数（测试服务的访问记录；测试一个一个跑，只有本测试在用） */
const prefRequests = () => (fs.existsSync(API_LOG) ? fs.readFileSync(API_LOG, 'utf8').split('\n').filter((l) => l.includes('/api/v1/me/preferences') && !l.includes('"GET ')).length : 0);

// 默认高度（共用数值表 tests/fixtures/overlay-height.json：头尾 105.6 + 原文 2 行 + 译文 2 行）
const TABLE = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/overlay-height.json'), 'utf8'));
const DEFAULT_BI = TABLE.default.find((c: { size: number; bilingual: boolean }) => c.size === 19 && c.bilingual).px as number;
const DEFAULT_TGT = TABLE.default.find((c: { size: number; bilingual: boolean }) => c.size === 19 && !c.bilingual).px as number;
const MIN_BI = TABLE.min.find((c: { size: number; bilingual: boolean }) => c.size === 19 && c.bilingual).px as number;

// ---------------- 字幕：短句、两行的句子，空隙 0 / 0.2 / 0.3（一句中间）/ 1.0 / 2.5 秒 ----------------
const MED = (i: number) => `This is a medium caption number ${i}, long enough to wrap in the window.`;
const CUES = [
  { start: 1000, end: 3000, text: 'Short line zero.' },
  { start: 3000, end: 5000, text: MED(1) },
  { start: 5200, end: 7200, text: 'Short line two.' },
  { start: 8200, end: 10200, text: 'This sentence is split' },
  { start: 10500, end: 12500, text: 'across two lines four.' },
  { start: 15000, end: 17000, text: MED(5) },
  { start: 17200, end: 19200, text: 'Short line six.' },
  { start: 20200, end: 22200, text: 'Short line seven.' },
  { start: 24700, end: 26700, text: 'Short line eight.' },
];
const tr = (s: string) => `〔译〕${s}`;

// 长句、超长句（审查中-1）：模拟模型的译文是“〔译〕+ 原文”；宽 800 时原文 14 号约 105 字一行、译文 19 号约 77 字一行
const LONG = 'This caption is long on purpose: it keeps adding ordinary words so that the translated line needs a third line at the normal size, yet fits in two lines once the font shrinks.';
const VERY_LONG = [1, 2, 3].map((i) => `Part ${i} of a very long caption that cannot fit even at the smallest size, so the window grows for this one sentence and then comes back.`).join(' ');
const LONG_CUES = [
  { start: 1000, end: 4000, text: 'Short line zero.' },
  { start: 6000, end: 9000, text: LONG },
  { start: 11000, end: 14000, text: 'Short line two.' },
  { start: 16000, end: 19000, text: VERY_LONG },
  { start: 21000, end: 24000, text: 'Short line four.' },
];
// 翻译很慢、任务跑得久（开头等字幕停住、登录失效）：每 3 秒一句、每句 2 秒，空隙 1 秒；第一批 8 句，之后每批 40 句、每批 20 秒
const SLOW_SECONDS = 460;
const SLOW_CUES = Array.from({ length: 150 }, (_, i) => ({ start: 1000 + i * 3000, end: 3000 + i * 3000, text: `Slow line ${i}.` }));

let silent: Buffer;
let silentLong: Buffer;
let voice: Buffer;
test.beforeAll(() => {
  const gray = (sec: number) => {
    const s = path.join(os.tmpdir(), `vco-e2e-iss241-${sec}.webm`);
    if (!fs.existsSync(s)) execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=gray:s=320x180:r=10:d=${sec}`, '-c:v', 'libvpx', '-b:v', '40k', s]);
    return fs.readFileSync(s);
  };
  silent = gray(SECONDS);
  silentLong = gray(SLOW_SECONDS);
  // 有声音的视频（同 f07_3：本机朗读一句约 2.4 秒，补静音到 3 秒，循环）
  const unit = path.join(os.tmpdir(), 'vco-f073-voice-unit3.wav');
  if (!fs.existsSync(unit)) {
    const raw = path.join(os.tmpdir(), 'vco-f073-voice-raw.wav');
    execFileSync('say', ['-r', '215', '-o', raw, '--data-format=LEI16@48000', 'Hello there, this is a short test sentence.']);
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', raw, '-af', 'apad=whole_dur=3,atrim=0:3', unit]);
  }
  const v = path.join(os.tmpdir(), 'vco-f073-voice-300.webm');
  if (!fs.existsSync(v)) execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=gray:s=320x180:r=10:d=300', '-stream_loop', '99', '-i', unit, '-c:v', 'libvpx', '-b:v', '40k', '-c:a', 'libopus', '-b:a', '32k', '-shortest', v]);
  voice = fs.readFileSync(v);
});

const CORS = { 'access-control-allow-origin': '*' };
function videoResponse(data: Buffer, range: string | undefined) {
  const m = /bytes=(\d+)-(\d*)/.exec(range ?? '');
  const total = data.length;
  if (!m) return { status: 200, headers: { ...CORS, 'content-type': 'video/webm', 'accept-ranges': 'bytes', 'content-length': String(total) }, body: data };
  const start = Number(m[1]);
  const end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
  return { status: 206, headers: { ...CORS, 'content-type': 'video/webm', 'accept-ranges': 'bytes', 'content-range': `bytes ${start}-${end}/${total}`, 'content-length': String(end - start + 1) }, body: data.subarray(start, end + 1) };
}

// ---------------- YouTube 测试页（同 f08_1：播放器 800 × 450，下面放得下浮窗） ----------------
const VID = 'VcoIss241Yt';
const LIVE_VID = 'VcoIss241Lv';
const LONG_VID = 'VcoIss241Lg';
const SLOW_VID = 'VcoIss241Sl';
const AD_VID = 'VcoIss241Ad';
/** 每个测试视频：字幕（null 是没有字幕、要录声音的）、视频文件、长度、片头有没有广告（打开页面后 8 秒，同 s2b 的做法） */
const PAGES: Record<string, { cues: typeof CUES | null; src: string; seconds: number; ad?: boolean }> = {
  [VID]: { cues: CUES, src: '/vco-test/v.webm', seconds: SECONDS },
  [LIVE_VID]: { cues: null, src: '/vco-test/speech.webm', seconds: 300 },
  [LONG_VID]: { cues: LONG_CUES, src: '/vco-test/v.webm', seconds: SECONDS },
  [SLOW_VID]: { cues: SLOW_CUES, src: '/vco-test/long.webm', seconds: SLOW_SECONDS },
  [AD_VID]: { cues: CUES, src: '/vco-test/v.webm', seconds: SECONDS, ad: true },
};
function fakeYoutube(id: string): string {
  const { cues, src, seconds, ad } = PAGES[id];
  const captions = !!cues;
  return `<!doctype html><html><head><meta charset="utf-8"><title>ISS-241 overlay - YouTube</title>
<style>body{margin:0;font-family:sans-serif}#movie_player{width:800px;height:450px;margin:60px 0 0 40px;background:#000}#movie_player video{width:100%;height:100%}.below{margin:16px 40px;height:1400px}#fs-player{position:fixed;top:8px;right:8px}</style></head>
<body><div id="movie_player"><video class="html5-main-video" src="${src}" muted playsinline preload="auto"></video></div><div class="below"><h1 id="title">ISS-241</h1><button id="fs-player">fs player</button></div>
<script>
const pr = { videoDetails: { videoId: '${id}', title: 'ISS-241 overlay', author: 'VCO test', lengthSeconds: '${seconds}', isLive: false }, playabilityStatus: { status: 'OK' },
  captions: { playerCaptionsTracklistRenderer: { captionTracks: ${captions ? `[{ languageCode: 'en', name: { simpleText: 'English' }, baseUrl: 'https://www.youtube.com/api/timedtext?v=${id}&lang=en', kind: '' }], audioTracks: [{ defaultCaptionTrackIndex: 0 }]` : '[]'} } } };
const p = document.getElementById('movie_player'); p.getPlayerResponse = () => pr; let cc = null;
p.getOption = (m, k) => (k === 'track' ? cc : k === 'tracklist' ? [{ languageCode: 'en', kind: '' }] : null);
p.setOption = (m, k, v) => { if (k !== 'track') return; cc = v && v.languageCode ? v : null; if (cc) fetch('/api/timedtext?v=${id}&lang=' + cc.languageCode + '&pot=test&fmt=json3'); };
p.loadModule = () => {}; p.unloadModule = () => { cc = null; };
${captions ? `fetch('/api/timedtext?v=${id}&lang=en&pot=test&fmt=json3');` : ''}
document.getElementById('fs-player').onclick = () => p.requestFullscreen();
${ad ? "p.classList.add('ad-showing'); setTimeout(() => p.classList.remove('ad-showing'), 8000);" : ''}
</script></body></html>`;
}
async function routeYoutube(ctx: BrowserContext) {
  await ctx.route('https://www.youtube.com/**', async (route) => {
    const u = new URL(route.request().url());
    const page = PAGES[u.searchParams.get('v') ?? ''];
    if (u.pathname === '/watch' && page) return route.fulfill({ status: 200, contentType: 'text/html', body: fakeYoutube(u.searchParams.get('v')!) });
    if (u.pathname === '/api/timedtext' && page?.cues) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ events: page.cues.map((c) => ({ tStartMs: c.start, dDurationMs: c.end - c.start, segs: [{ utf8: c.text }] })) }) });
    if (u.pathname === '/vco-test/v.webm') return route.fulfill(videoResponse(silent, route.request().headers()['range']));
    if (u.pathname === '/vco-test/long.webm') return route.fulfill(videoResponse(silentLong, route.request().headers()['range']));
    if (u.pathname === '/vco-test/speech.webm') return route.fulfill(videoResponse(voice, route.request().headers()['range']));
    return route.fulfill({ status: 404, body: '' });
  });
}

// ---------------- X 帖子页（同 x_caption：作者字幕；视频上面有一段转发的帖子，视频位置偏下） ----------------
const POST = '2111150000241001';
const MEDIA = '2111140000241001';
const ts = (ms: number) => {
  const s = Math.floor(ms / 1000);
  return `00:${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`;
};
const vtt = () => `WEBVTT\n\n${CUES.map((c) => `${ts(c.start)} --> ${ts(c.end)}\n${c.text}`).join('\n\n')}\n`;
function xPage(): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Storm Brief on X</title>
<style>body{margin:0;font-family:sans-serif}article{width:600px;margin:40px}.parent{height:240px;background:#eee;margin-bottom:12px}[data-testid="videoPlayer"] video{width:560px;height:315px;background:#000}.more{height:1600px}</style></head>
<body><main><article><div class="parent">quoted post</div><a href="/StormBrief/status/${POST}"><time>17 Oct</time></a><div data-testid="User-Name"><span>Storm Brief</span></div>
<div data-testid="tweetText">ISS-241 overlay on X</div>
<div data-testid="videoPlayer"><video poster="https://pbs.twimg.com/amplify_video_thumb/${MEDIA}/img/p.jpg" src="https://video.twimg.com/amplify_video/${MEDIA}/vid/avc1/320x180/v.webm" muted playsinline preload="auto"></video></div></article><div class="more"></div></main>
<script>fetch('/i/api/graphql/vcoTest/TweetDetail?variables=1').then((r) => r.text());
const x = new XMLHttpRequest(); x.open('GET', 'https://video.twimg.com/amplify_video/${MEDIA}/pl/master.m3u8'); x.send();</script></body></html>`;
}
const graphql = () =>
  JSON.stringify({ data: { tweetResult: { result: { rest_id: POST, core: { user_results: { result: { core: { name: 'Storm Brief' } } } }, legacy: { full_text: 'ISS-241 overlay on X', entities: { urls: [] }, extended_entities: { media: [{ id_str: MEDIA, type: 'video', media_url_https: `https://pbs.twimg.com/amplify_video_thumb/${MEDIA}/img/p.jpg`, video_info: { duration_millis: SECONDS * 1000 } }] } } } } } });
async function routeX(ctx: BrowserContext) {
  await ctx.route('https://x.com/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === `/StormBrief/status/${POST}`) return route.fulfill({ status: 200, contentType: 'text/html', body: xPage() });
    if (u.pathname.startsWith('/i/api/graphql/')) return route.fulfill({ status: 200, contentType: 'application/json', body: graphql() });
    return route.fulfill({ status: 404, body: '' });
  });
  await ctx.route('https://video.twimg.com/**', async (route) => {
    const u = new URL(route.request().url());
    const base = `/amplify_video/${MEDIA}`;
    if (u.pathname === `${base}/pl/master.m3u8`) {
      const m = ['#EXTM3U', `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="StormBrief.en_US.srt",DEFAULT=NO,FORCED=NO,URI="${base}/pl/subs/en-creator.m3u8",LANGUAGE="EN",AUTOSELECT=YES,CHARACTERISTICS="twitter.show-text-when-muted"`, `#EXT-X-STREAM-INF:BANDWIDTH=256000,RESOLUTION=320x180,SUBTITLES="subs"`, `${base}/pl/avc1/320x180/a.m3u8`, ''].join('\n');
      return route.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'application/x-mpegURL' }, body: m });
    }
    if (u.pathname === `${base}/pl/subs/en-creator.m3u8`) return route.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'application/x-mpegURL' }, body: `#EXTM3U\n#EXT-X-TARGETDURATION:${SECONDS}\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:${SECONDS}.000,\n${base}/pl/subs/en-creator-0.vtt\n#EXT-X-ENDLIST\n` });
    if (u.pathname === `${base}/pl/subs/en-creator-0.vtt`) return route.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'text/vtt' }, body: vtt() });
    if (u.pathname === `${base}/vid/avc1/320x180/v.webm`) return route.fulfill(videoResponse(silent, route.request().headers()['range']));
    return route.fulfill({ status: 404, headers: CORS, body: '' });
  });
  await ctx.route('https://pbs.twimg.com/**', (route) => route.fulfill({ status: 404, body: '' }));
}

// ---------------- 账户、插件 ----------------
async function withExtension(): Promise<BrowserContext> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-e2e-iss241-'));
  return chromium.launchPersistentContext(dir, { channel: 'chromium', locale: 'zh-CN', viewport: { width: 1280, height: VH }, args: [`--disable-extensions-except=${EXT_DIR}`, `--load-extension=${EXT_DIR}`] });
}
async function api(site: Page, method: string, p: string, body?: unknown) {
  return site.evaluate(
    async ([m, pp, b]) => {
      const csrf = decodeURIComponent(document.cookie.split('; ').find((c) => c.startsWith('vco_csrf='))?.slice(9) ?? '');
      const r = await fetch(`/api/v1${pp}`, { method: m as string, headers: { 'content-type': 'application/json', 'x-vco-csrf': csrf }, body: b === undefined ? undefined : JSON.stringify(b) });
      return { status: r.status, body: await r.json().catch(() => null) };
    },
    [method, p, body] as const,
  );
}
async function addProfile(site: Page, purpose: 'translation' | 'asr', model: string) {
  const saved = await api(site, 'POST', '/model-profiles', { purpose, protocol: 'openai_compatible', endpoint: 'https://api.example.com/v1', model, api_key: `sk-iss241-${purpose}-0001` });
  expect(saved.status).toBe(200);
  expect((await api(site, 'POST', `/model-profiles/${saved.body.id}/test`)).status).toBe(200);
}
async function setup(ctx: BrowserContext, opts: { asr?: string; translation?: string; buffering?: boolean } = {}): Promise<{ email: string; sw: Worker; site: Page }> {
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  const site = await ctx.newPage();
  const email = uniq();
  sql('delete from rate_limits'); // 仅测试库
  // 仅测试库：结束前面测试留下的录音任务（同 f07_3），不让它们占着唯一的处理程序
  sql(`update jobs set status = 'failed', finished_at = now(), lease_owner = null, capture = capture || '{"drain": false}'::jsonb where config_snapshot->>'source_path' = 'audio' and (status in ('created','probing','awaiting_capture','running','blocked_configuration') or (status = 'cancelled' and (capture->>'drain')::boolean))`);
  await site.goto(`${BASE}/login?next=/install`);
  await passwordLogin(site, email);
  await expect(site).toHaveURL(/\/install/);
  await expect.poll(() => sw.evaluate(async () => !!(await chrome.storage.local.get('refresh')).refresh), { timeout: 15000 }).toBe(true);
  if (opts.asr && !opts.buffering) await api(site, 'PATCH', '/me/preferences', { subtitle_buffering: false }); // 边看边出（同 f07_3）；开着时先 8 倍速预读（同 s2b）
  await addProfile(site, 'translation', opts.translation ?? 'fast-model');
  if (opts.asr) await addProfile(site, 'asr', opts.asr);
  return { email, sw, site };
}
async function startFromPanel(ctx: BrowserContext, sw: Worker, pg: Page) {
  await pg.bringToFront();
  const popupP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('popup.html'), timeout: 10000 });
  await sw.evaluate(() => chrome.windows.create({ url: chrome.runtime.getURL('popup.html'), type: 'popup', width: 380, height: 760, focused: false }));
  const popup = await popupP;
  await popup.waitForLoadState();
  const start = popup.getByRole('button', { name: '开始翻译', exact: true });
  await expect(start).toBeEnabled({ timeout: 20000 });
  await start.click();
  await pg.bringToFront();
  await popup.close();
}
const jobStatus = (email: string) => sql(`select j.status from jobs j join users u on u.id = j.owner_id where u.email = '${email}' order by j.created_at desc limit 1`);
const prefs = (email: string) => sql(`select preferences::text from users where email = '${email}'`);
const stored = (sw: Worker) => sw.evaluate(async () => (await chrome.storage.local.get('overlayHeight')).overlayHeight ?? null);

// ---------------- 浮窗（closed shadow root） ----------------
interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}
interface OverlayState {
  visible: boolean;
  rect: Box;
  handle: Box;
  handleTop: boolean;
  handleLabel: string;
  target: string;
  all: string;
  footer: string;
  fontSize: string;
  focused: boolean;
  status: string;
}
async function rootObject(cdp: CDPSession): Promise<string | null> {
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
  if (!host?.shadowRoots?.[0]) return null;
  const { object } = await cdp.send('DOM.resolveNode', { backendNodeId: host.shadowRoots[0].backendNodeId });
  return object.objectId ?? null;
}
async function inOverlay(cdp: CDPSession, body: string): Promise<any> {
  const id = await rootObject(cdp);
  if (!id) return null;
  const { result } = await cdp.send('Runtime.callFunctionOn', { objectId: id, returnByValue: true, functionDeclaration: `function () { ${body} }` });
  return result.value;
}
async function overlay(cdp: CDPSession): Promise<OverlayState | null> {
  return inOverlay(
    cdp,
    `const q = (s) => this.querySelector(s); const box = q('.overlay'); const h = q('.resize'); const tgt = q('.target');
     const r = (el) => { const b = el.getBoundingClientRect(); return { x: b.x, y: b.y, width: b.width, height: b.height }; };
     const cur = tgt.querySelector('.seg.cur');
     return { visible: !box.hidden, rect: r(box), handle: h ? r(h) : null, handleTop: !!h && h.classList.contains('top'), handleLabel: h ? h.getAttribute('aria-label') : '',
       target: cur ? cur.textContent : tgt.textContent, all: tgt.textContent, footer: q('.overlay-footer').textContent, fontSize: tgt.style.fontSize, focused: !!h && this.activeElement === h, status: q('.status').textContent };`,
  );
}
async function waitOverlay(cdp: CDPSession, pred: (s: OverlayState) => boolean, timeout = 20000): Promise<OverlayState> {
  const t0 = Date.now();
  let s = await overlay(cdp);
  while (!s || !pred(s)) {
    if (Date.now() - t0 > timeout) throw new Error(`overlay state not reached: ${JSON.stringify(s)}`);
    await new Promise((r) => setTimeout(r, 150));
    s = await overlay(cdp);
  }
  return s;
}
const setTime = (pg: Page, s: number) => pg.evaluate((t) => new Promise<void>((r) => { const v = document.querySelector('video')!; v.addEventListener('seeked', () => r(), { once: true }); v.currentTime = t; }), s);
const near = (a: number, b: number, tol = 1) => Math.abs(a - b) <= tol;

/** 拖拉手：按住拉手中间，往下 dy 像素（负数往上），分几步移动 */
async function dragHandle(pg: Page, cdp: CDPSession, dy: number, during?: () => Promise<void>) {
  const s = (await overlay(cdp))!;
  const x = s.handle.x + s.handle.width / 2;
  const y = s.handle.y + s.handle.height / 2;
  await pg.mouse.move(x, y);
  await pg.mouse.down();
  for (let i = 1; i <= 5; i++) await pg.mouse.move(x, y + (dy * i) / 5);
  if (during) await during();
  await pg.mouse.up();
}
async function pressHandle(pg: Page, cdp: CDPSession, keys: string[]) {
  await inOverlay(cdp, `this.querySelector('.resize').focus();`);
  for (const k of keys) await pg.keyboard.press(k);
}

/** 每帧取样（视频时间、浮窗显示、高度、文字、底栏） */
async function startFrames(cdp: CDPSession) {
  await inOverlay(
    cdp,
    `const sr = this; window.__f241 = []; const v = document.querySelector('video');
     const tick = () => { const box = sr.querySelector('.overlay'); const r = box.getBoundingClientRect(); const tgt = sr.querySelector('.target'); const cur = tgt.querySelector('.seg.cur');
       window.__f241.push({ t: Math.round(v.currentTime * 1000), shown: !box.hidden, h: Math.round(r.height * 10) / 10, target: cur ? cur.textContent : tgt.textContent, all: tgt.textContent, footer: sr.querySelector('.overlay-footer span').textContent, status: sr.querySelector('.status').textContent, rate: v.playbackRate, ad: !!document.querySelector('#movie_player.ad-showing') });
       if (window.__f241.length < 30000) requestAnimationFrame(tick); };
     requestAnimationFrame(tick);`,
  );
}
/** target：当前那一行；all：整句 */
type Frame = { t: number; shown: boolean; h: number; target: string; all: string; footer: string; status: string; rate: number; ad: boolean };
const takeFrames = (pg: Page, name: string) =>
  pg.evaluate(() => (window as any).__f241.splice(0) as Frame[]).then((f) => {
    fs.writeFileSync(path.join(EVIDENCE, `${name}-frames.json`), JSON.stringify(f));
    return f;
  });

// ---------------- 测试 ----------------

test('YouTube：换句时浮窗高度不变；短空隙继续显示上一句，长空隙清空、浮窗还在；拖动 / 暂停 / 回退照同一规则', async () => {
  test.setTimeout(240_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  try {
    const { email, sw } = await setup(ctx);
    const pg = await ctx.newPage();
    await pg.goto(`https://www.youtube.com/watch?v=${VID}`);
    await expect(pg.locator('#movie_player video')).toHaveJSProperty('readyState', 4, { timeout: 15000 });
    const cdp = await ctx.newCDPSession(pg);
    await startFromPanel(ctx, sw, pg);
    await expect.poll(() => jobStatus(email), { timeout: 90000 }).toBe('completed');
    await pg.evaluate(() => document.querySelector('video')!.pause());
    await setTime(pg, 0);
    await waitOverlay(cdp, (x) => x.visible);
    await startFrames(cdp);
    await pg.evaluate(() => document.querySelector('video')!.play());
    await pg.waitForTimeout(800);
    await pg.screenshot({ path: path.join(EVIDENCE, '01-youtube-playing.png') });
    await pg.waitForFunction(() => document.querySelector('video')!.currentTime >= 27, null, { timeout: 40000 });
    await pg.evaluate(() => document.querySelector('video')!.pause());
    const f = await takeFrames(pg, 'youtube');
    const heights = [...new Set(f.map((x) => x.h))];
    const summary = `帧数 ${f.length}，隐藏 ${f.filter((x) => !x.shown).length}，出现过的高度 ${heights.join('、')}`;
    fs.writeFileSync(path.join(EVIDENCE, 'youtube-summary.txt'), summary + '\n');
    console.log(summary);
    expect(f.length).toBeGreaterThan(500);
    expect(f.every((x) => x.shown)).toBe(true); // 浮窗一直显示
    expect(f.every((x) => near(x.h, DEFAULT_BI))).toBe(true); // 换句、空隙里高度都不变（改前：95.6 / 167.2 来回变）
    // 短空隙（≤ 1.5 秒，含一句中间断开的 0.3 秒）：文字一直在，是刚结束的那一句
    const between = (a: number, b: number) => f.filter((x) => x.t >= a && x.t < b);
    const lastBefore = (end: number) => between(end - 400, end - 50).at(-1)!.all;
    for (const [a, b] of [[5000, 5200], [7200, 8200], [10200, 10500], [17000, 17200], [19200, 20200]]) {
      const g = between(a + 50, b - 50);
      const was = lastBefore(a);
      expect(g.length, `${a}–${b}`).toBeGreaterThan(0);
      expect(was !== '' && g.every((x) => x.all === was), `${a}–${b}：应一直是“${was}”`).toBe(true);
    }
    // 长空隙（2.5 秒）：1.5 秒内还是上一句，之后清空、浮窗还在
    for (const [end, next] of [[12500, 15000], [22200, 24700]]) {
      const was = lastBefore(end);
      const held = between(end + 50, end + 1400);
      const empty = between(end + 1650, next - 100);
      expect(was !== '' && held.length > 0 && held.every((x) => x.all === was), `${end} 后 1.5 秒内`).toBe(true);
      expect(empty.length > 0 && empty.every((x) => x.all === '' && x.shown), `${end} 后 1.5 秒以后`).toBe(true);
    }
    // 拖到空隙里：显示刚结束的那一句；拖到 1.5 秒以外：空着；回退：照常；暂停：不变；高度都不变
    const split = lastBefore(12500);
    await setTime(pg, 13.2);
    let s = await waitOverlay(cdp, (x) => x.all === split);
    expect(near(s.rect.height, DEFAULT_BI)).toBe(true);
    await setTime(pg, 14.3);
    s = await waitOverlay(cdp, (x) => x.all === '');
    expect(near(s.rect.height, DEFAULT_BI)).toBe(true);
    await setTime(pg, 3.5);
    s = await waitOverlay(cdp, (x) => x.target === tr(MED(1)));
    expect(near(s.rect.height, DEFAULT_BI)).toBe(true);
    await setTime(pg, 5.1);
    await pg.waitForTimeout(2000); // 暂停在空隙里：时间不走，一直是上一句
    s = (await overlay(cdp))!;
    expect(s.target).toBe(tr(MED(1)));
    expect(s.footer).toContain('已暂停');
    await pg.screenshot({ path: path.join(EVIDENCE, '02-youtube-paused-in-gap.png') });
  } finally {
    await ctx.close();
  }
});

test('拉手：拖动变高变矮、到最高 / 最矮停住；方向键；刷新后记住；双语 / 只看译文各用各的；恢复默认（页面、本机存储、后端三方）', async () => {
  test.setTimeout(240_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  try {
    const { email, sw } = await setup(ctx);
    const pg = await ctx.newPage();
    await pg.goto(`https://www.youtube.com/watch?v=${VID}`);
    await expect(pg.locator('#movie_player video')).toHaveJSProperty('readyState', 4, { timeout: 15000 });
    let cdp = await ctx.newCDPSession(pg);
    await startFromPanel(ctx, sw, pg);
    await expect.poll(() => jobStatus(email), { timeout: 90000 }).toBe('completed');
    await pg.evaluate(() => document.querySelector('video')!.pause());
    await setTime(pg, 3.5);
    let s = await waitOverlay(cdp, (x) => x.target === tr(MED(1)));
    const prefs0 = prefs(email);
    const req0 = prefRequests();
    // 拉手：浮窗下边缘中间，读屏说明、鼠标停留文字
    expect(near(s.handle.x + s.handle.width / 2, s.rect.x + s.rect.width / 2)).toBe(true);
    expect(near(s.handle.y + s.handle.height / 2, s.rect.y + s.rect.height, 2.5)).toBe(true);
    expect(s.handleTop).toBe(false);
    expect(s.handleLabel).toBe('调整字幕浮窗高度，上下方向键也可以');
    const top0 = s.rect.y;
    // 往下拉 40：上边不动，变高，松开后存本机（连同字号）
    await dragHandle(pg, cdp, 40);
    s = await waitOverlay(cdp, (x) => near(x.rect.height, DEFAULT_BI + 40, 1.5));
    expect(near(s.rect.y, top0, 0.6)).toBe(true);
    expect(await stored(sw)).toEqual({ youtube: { bi: { px: Math.round(s.rect.height * 10) / 10, size: 19 } } }); // 存的就是看到的高度
    await pg.screenshot({ path: path.join(EVIDENCE, '03-dragged-taller.png') });
    // 拉过头：停在最高（窗口一半，且不超出窗口：这里是播放器下面到窗口底边）；停在最矮（1 + 1 行）。鼠标不出窗口
    await dragHandle(pg, cdp, VH - 4 - (s.handle.y + s.handle.height / 2));
    const hi = Math.min(VH / 2, VH - top0 - 8);
    s = await waitOverlay(cdp, (x) => near(x.rect.height, hi, 1.5));
    expect(s.rect.y + s.rect.height).toBeLessThanOrEqual(VH - 8 + 0.5);
    await dragHandle(pg, cdp, -400);
    s = await waitOverlay(cdp, (x) => near(x.rect.height, MIN_BI, 1));
    // 方向键：↓↓↑ = +10；页面不滚
    const y0 = await pg.evaluate(() => window.scrollY);
    await pressHandle(pg, cdp, ['ArrowDown', 'ArrowDown', 'ArrowUp']);
    s = await waitOverlay(cdp, (x) => near(x.rect.height, MIN_BI + 10, 1));
    expect(s.focused).toBe(true);
    expect(await pg.evaluate(() => window.scrollY)).toBe(y0);
    await dragHandle(pg, cdp, 60 - 10);
    s = await waitOverlay(cdp, (x) => near(x.rect.height, MIN_BI + 60, 1.5));
    const kept = s.rect.height;
    // 后端：拉高度不发请求、不改偏好设置
    expect(prefRequests()).toBe(req0);
    expect(prefs(email)).toBe(prefs0);
    // 刷新页面：还是拉的高度
    await pg.reload();
    await expect(pg.locator('#movie_player video')).toHaveJSProperty('readyState', 4, { timeout: 15000 });
    cdp = await ctx.newCDPSession(pg);
    await pg.evaluate(() => document.querySelector('video')!.pause());
    await setTime(pg, 3.5);
    s = await waitOverlay(cdp, (x) => x.visible && x.target !== '', 30000);
    expect(near(s.rect.height, kept, 1)).toBe(true);
    // 只看译文：用它自己的（没拉过：默认 2 行）；拉一个，切回双语还是双语的
    await inOverlay(cdp, `[...this.querySelectorAll('.btn')].find((b) => b.textContent === '双语').click();`);
    s = await waitOverlay(cdp, (x) => near(x.rect.height, DEFAULT_TGT, 1));
    await dragHandle(pg, cdp, 30);
    s = await waitOverlay(cdp, (x) => near(x.rect.height, DEFAULT_TGT + 30, 1.5));
    await inOverlay(cdp, `[...this.querySelectorAll('.btn')].find((b) => b.textContent === '译文').click();`);
    s = await waitOverlay(cdp, (x) => near(x.rect.height, kept, 1));
    const st = (await stored(sw)) as { youtube: { bi: { px: number }; tgt: { px: number } } };
    expect(near(st.youtube.bi.px, kept, 1) && near(st.youtube.tgt.px, DEFAULT_TGT + 30, 1.5)).toBe(true);
    // 切换双语 / 只看译文本来就各发一次偏好设置（双语开关存账户），等这两次记下来再数
    await expect.poll(() => prefRequests()).toBe(req0 + 2);
    // 恢复默认：高度回默认、两种模式的高度都清掉；后端照旧收到一次偏好设置（样式、双语）
    const req1 = prefRequests();
    await inOverlay(cdp, `this.querySelectorAll('.icon-btn')[0].click();`);
    await inOverlay(cdp, `[...this.querySelectorAll('.modal .btn')].find((b) => b.textContent === '恢复默认').click();`);
    s = await waitOverlay(cdp, (x) => near(x.rect.height, DEFAULT_BI, 1));
    await expect.poll(() => stored(sw)).toEqual({ youtube: {} });
    await expect.poll(() => prefRequests()).toBe(req1 + 1);
    await pg.screenshot({ path: path.join(EVIDENCE, '04-reset.png') });
  } finally {
    await ctx.close();
  }
});

test('全屏：拉手在上边缘，往上拉变高、底边不动；退出全屏回到原来的放法', async () => {
  test.setTimeout(180_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  try {
    const { email, sw } = await setup(ctx);
    const pg = await ctx.newPage();
    await pg.goto(`https://www.youtube.com/watch?v=${VID}`);
    await expect(pg.locator('#movie_player video')).toHaveJSProperty('readyState', 4, { timeout: 15000 });
    const cdp = await ctx.newCDPSession(pg);
    await startFromPanel(ctx, sw, pg);
    await expect.poll(() => jobStatus(email), { timeout: 90000 }).toBe('completed');
    await pg.evaluate(() => document.querySelector('video')!.pause());
    await setTime(pg, 3.5);
    await waitOverlay(cdp, (x) => x.target === tr(MED(1)));
    await pg.click('#fs-player');
    let s = await waitOverlay(cdp, (x) => x.handleTop, 5000);
    const vh = await pg.evaluate(() => window.innerHeight);
    const bottom = s.rect.y + s.rect.height;
    expect(near(bottom, vh * 0.9, 1)).toBe(true);
    expect(near(s.rect.height, DEFAULT_BI)).toBe(true);
    expect(near(s.handle.y + s.handle.height / 2, s.rect.y, 2.5)).toBe(true);
    await dragHandle(pg, cdp, -40);
    s = await waitOverlay(cdp, (x) => near(x.rect.height, DEFAULT_BI + 40, 1.5));
    expect(near(s.rect.y + s.rect.height, bottom, 0.6)).toBe(true);
    await pg.screenshot({ path: path.join(EVIDENCE, '05-fullscreen-taller.png') });
    await pg.evaluate(() => document.exitFullscreen());
    s = await waitOverlay(cdp, (x) => !x.handleTop, 5000);
    expect(near(s.rect.height, DEFAULT_BI + 40, 1.5)).toBe(true); // 同一个网站、同一种模式：同一个高度
  } finally {
    await ctx.close();
  }
});

test('X 专注模式：拉的过程中不滚页面，松开后露不全补滚一次；拉手上按方向键后照样补滚', async () => {
  test.setTimeout(180_000);
  const ctx = await withExtension();
  await routeX(ctx);
  try {
    const { email, sw } = await setup(ctx);
    const pg = await ctx.newPage();
    await pg.goto(`https://x.com/StormBrief/status/${POST}`);
    const v = pg.locator('[data-testid="videoPlayer"] video');
    await expect(v).toHaveJSProperty('readyState', 4, { timeout: 15000 });
    await v.click();
    const cdp = await ctx.newCDPSession(pg);
    await startFromPanel(ctx, sw, pg);
    await expect.poll(() => jobStatus(email), { timeout: 90000 }).toBe('completed');
    await pg.evaluate(() => document.querySelector('video')!.pause());
    await setTime(pg, 3.5);
    let s = await waitOverlay(cdp, (x) => x.target === tr(MED(1)));
    expect(s.footer).toBeTruthy();
    const bottom = (x: OverlayState) => x.rect.y + x.rect.height;
    expect(bottom(s)).toBeLessThanOrEqual(VH - 8 + 1); // 进入专注模式时滚过一次，完整露出
    // 把页面往下滚一点（不是用滚轮、方向键，不算你在滚页面），浮窗下面留 40 像素；鼠标往下拉 44 不出窗口，松开时下面露不全
    await pg.evaluate((d) => window.scrollBy(0, d), bottom(s) - (VH - 8 - 40));
    s = await waitOverlay(cdp, (x) => near(bottom(x), VH - 8 - 40, 1.5));
    const y0 = await pg.evaluate(() => window.scrollY);
    const h0 = s.rect.height;
    // 拉的过程中不滚；松开后补滚一次，浮窗完整露出
    await dragHandle(pg, cdp, 44, async () => {
      expect(await pg.evaluate(() => window.scrollY)).toBe(y0);
      expect(bottom((await overlay(cdp))!)).toBeGreaterThan(VH - 8 + 1); // 拉着的时候先露不全
    });
    s = await waitOverlay(cdp, (x) => near(x.rect.height, h0 + 44, 1.5));
    await expect.poll(async () => bottom((await overlay(cdp))!)).toBeLessThanOrEqual(VH - 8 + 1);
    const y1 = await pg.evaluate(() => window.scrollY);
    expect(y1).toBeGreaterThan(y0);
    await pg.screenshot({ path: path.join(EVIDENCE, '06-x-focus-after-drag.png') });
    // 拉手上按 ↓：调高度，不算你在滚页面 → 照样补滚
    await pressHandle(pg, cdp, ['ArrowDown', 'ArrowDown', 'ArrowDown']);
    s = await waitOverlay(cdp, (x) => near(x.rect.height, h0 + 74, 1.5));
    await expect.poll(async () => bottom((await overlay(cdp))!)).toBeLessThanOrEqual(VH - 8 + 1);
    expect(await pg.evaluate(() => window.scrollY)).toBeGreaterThan(y1);
    expect(await stored(sw)).toEqual({ x: { bi: { px: Math.round(s.rect.height * 10) / 10, size: 19 } } });
  } finally {
    await ctx.close();
  }
});

// “迟到字幕落在再留的 1.5 秒里、不被挡住”由 controller.test.ts 的单元测试证明（模拟模型跑不出这个时机；Plan 第十二节测试做法调整 2）
test('边看边出、翻译较慢：迟到字幕第一次出现就标“延迟字幕”；浮窗高度不变', async () => {
  test.setTimeout(180_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  try {
    const { sw } = await setup(ctx, { asr: 'whisper-1', translation: 'slow-model' });
    const pg = await ctx.newPage();
    await pg.goto(`https://www.youtube.com/watch?v=${LIVE_VID}`);
    await expect(pg.locator('#movie_player video')).toHaveJSProperty('readyState', 4, { timeout: 15000 });
    await pg.locator('#movie_player video').click();
    await pg.evaluate(() => document.querySelector('video')!.play());
    const cdp = await ctx.newCDPSession(pg);
    await startFromPanel(ctx, sw, pg);
    await waitOverlay(cdp, (x) => x.visible, 30000);
    await startFrames(cdp);
    await waitOverlay(cdp, (x) => x.footer.includes('延迟字幕'), 60000);
    await pg.waitForTimeout(25000);
    const f = await takeFrames(pg, 'live-late');
    await pg.screenshot({ path: path.join(EVIDENCE, '07-live-late.png') });
    const late = new Set(f.filter((x) => x.footer.startsWith('延迟字幕') && x.target).map((x) => x.target));
    expect(late.size).toBeGreaterThan(1);
    // 每一句迟到字幕第一次出现时就标“延迟字幕”：没有先被当成再留的上一句显示
    for (const text of late) {
      const first = f.find((x) => x.target === text)!;
      expect(first.footer.startsWith('延迟字幕'), `${text} 第一次出现时底栏：${first.footer}`).toBe(true);
    }
    expect(f.every((x) => x.shown && near(x.h, DEFAULT_BI))).toBe(true);
    fs.writeFileSync(path.join(EVIDENCE, 'live-late-summary.txt'), `帧数 ${f.length}；迟到字幕 ${late.size} 句；出现过的高度 ${[...new Set(f.map((x) => x.h))].join('、')}\n`);
  } finally {
    await ctx.close();
  }
});

// ---------------- 审查中-1 补：Plan 第八节写“浏览器”的各行、第六节第 4 条跟时间有关的情况 ----------------

/** 测试库：这个账户的任务已有译文的句子（开始、结束毫秒） */
const translatedCues = (email: string) =>
  sql(`select coalesce(string_agg(c.start_ms || ':' || c.end_ms, ',' order by c.start_ms), '') from translated_cues c join jobs j on j.version_id = c.version_id join users u on u.id = j.owner_id where u.email = '${email}' and c.target_text <> ''`)
    .split(',')
    .filter(Boolean)
    .map((x) => x.split(':').map(Number) as [number, number]);
const fontPx = (s: OverlayState) => parseFloat(s.fontSize || '19');

test('长句：这一句译文缩字、高度不变；超长句：缩到 14 仍放不下就临时变高，只从固定边往外长（全屏时往上长、底边不动）；下一句都恢复', async () => {
  test.setTimeout(240_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  try {
    const { email, sw } = await setup(ctx);
    const pg = await ctx.newPage();
    await pg.goto(`https://www.youtube.com/watch?v=${LONG_VID}`);
    await expect(pg.locator('#movie_player video')).toHaveJSProperty('readyState', 4, { timeout: 15000 });
    const cdp = await ctx.newCDPSession(pg);
    await startFromPanel(ctx, sw, pg);
    await expect.poll(() => jobStatus(email), { timeout: 90000 }).toBe('completed');
    await pg.evaluate(() => document.querySelector('video')!.pause());
    const at = async (sec: number, text: string, more: (s: OverlayState) => boolean = () => true) => {
      await setTime(pg, sec);
      return waitOverlay(cdp, (x) => x.all === tr(text) && more(x));
    };
    let s = await at(2, 'Short line zero.');
    const top0 = s.rect.y;
    expect(near(s.rect.height, DEFAULT_BI)).toBe(true);
    expect(fontPx(s)).toBe(19);
    // 长句：只缩这一句译文的字号（最小 14），高度不变
    s = await at(7, LONG);
    await pg.screenshot({ path: path.join(EVIDENCE, '08-long-shrink.png') });
    expect(fontPx(s)).toBeLessThan(19);
    expect(fontPx(s)).toBeGreaterThanOrEqual(14);
    expect(near(s.rect.height, DEFAULT_BI)).toBe(true);
    s = await at(12, 'Short line two.');
    expect(fontPx(s)).toBe(19);
    // 超长句：缩到 14 仍放不下 → 这一句临时变高；上边不动，不超出窗口
    s = await at(17, VERY_LONG, (x) => x.rect.height > DEFAULT_BI + 1);
    await pg.screenshot({ path: path.join(EVIDENCE, '09-very-long-grow.png') });
    expect(fontPx(s)).toBe(14);
    expect(near(s.rect.y, top0, 0.6)).toBe(true);
    expect(s.rect.y + s.rect.height).toBeLessThanOrEqual(VH - 8 + 0.5);
    const grown = s.rect.height;
    // 下一句：回到设的高度和字号
    s = await at(22, 'Short line four.', (x) => near(x.rect.height, DEFAULT_BI));
    expect(fontPx(s)).toBe(19);
    // 全屏：底边固定，超长句往上长；下一句回到设的高度，底边一直不动
    await pg.click('#fs-player');
    s = await waitOverlay(cdp, (x) => x.handleTop, 5000);
    const bottom = s.rect.y + s.rect.height;
    s = await at(17, VERY_LONG, (x) => x.rect.height > DEFAULT_BI + 1);
    await pg.screenshot({ path: path.join(EVIDENCE, '10-fullscreen-very-long.png') });
    expect(near(s.rect.y + s.rect.height, bottom, 0.6)).toBe(true);
    s = await at(22, 'Short line four.', (x) => near(x.rect.height, DEFAULT_BI));
    expect(near(s.rect.y + s.rect.height, bottom, 0.6)).toBe(true);
    await pg.evaluate(() => document.exitFullscreen());
    fs.writeFileSync(path.join(EVIDENCE, 'long-summary.txt'), `超长句临时变高到 ${grown}（设的高度 ${DEFAULT_BI}）\n`);
  } finally {
    await ctx.close();
  }
});

test('窗口变小：拉过的高度放不下时压到播放器底部（拉手在上边缘）、高度夹回窗口一半以内，本机存的值不变；窗口变大后回到存的值', async () => {
  test.setTimeout(180_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  try {
    const { email, sw } = await setup(ctx);
    const pg = await ctx.newPage();
    await pg.goto(`https://www.youtube.com/watch?v=${VID}`);
    await expect(pg.locator('#movie_player video')).toHaveJSProperty('readyState', 4, { timeout: 15000 });
    const cdp = await ctx.newCDPSession(pg);
    await startFromPanel(ctx, sw, pg);
    await expect.poll(() => jobStatus(email), { timeout: 90000 }).toBe('completed');
    await pg.evaluate(() => document.querySelector('video')!.pause());
    await setTime(pg, 3.5);
    await waitOverlay(cdp, (x) => x.target === tr(MED(1)));
    await dragHandle(pg, cdp, 60);
    let s = await waitOverlay(cdp, (x) => near(x.rect.height, DEFAULT_BI + 60, 1.5));
    expect(s.handleTop).toBe(false);
    const kept = s.rect.height;
    const saved = await stored(sw);
    const playerBottom = await pg.evaluate(() => document.getElementById('movie_player')!.getBoundingClientRect().bottom);
    // 窗口 760：默认高度在播放器下面放得下，拉过的放不下 → 压在播放器底部、底边固定，高度不变
    expect(playerBottom + 8 + DEFAULT_BI).toBeLessThanOrEqual(760 - 8);
    expect(playerBottom + 8 + kept).toBeGreaterThan(760 - 8);
    await pg.setViewportSize({ width: 1280, height: 760 });
    s = await waitOverlay(cdp, (x) => x.handleTop, 5000);
    await pg.screenshot({ path: path.join(EVIDENCE, '11-window-760.png') });
    expect(near(s.rect.height, kept, 1)).toBe(true);
    expect(s.rect.y + s.rect.height).toBeLessThanOrEqual(playerBottom - 8 + 0.5);
    expect(s.rect.y).toBeGreaterThanOrEqual(8 - 0.5);
    // 窗口 500：高度夹回窗口一半（250），不超出窗口；本机存的值不变
    await pg.setViewportSize({ width: 1280, height: 500 });
    s = await waitOverlay(cdp, (x) => near(x.rect.height, 250, 1), 5000);
    await pg.screenshot({ path: path.join(EVIDENCE, '12-window-500.png') });
    expect(s.rect.y).toBeGreaterThanOrEqual(8 - 0.5);
    expect(s.rect.y + s.rect.height).toBeLessThanOrEqual(500 - 8 + 0.5);
    expect(await stored(sw)).toEqual(saved);
    // 窗口变大：回到存的值，放回播放器下面
    await pg.setViewportSize({ width: 1280, height: VH });
    s = await waitOverlay(cdp, (x) => !x.handleTop && near(x.rect.height, kept, 1), 5000);
    expect(near(s.rect.y, playerBottom + 8, 1)).toBe(true);
    expect(await stored(sw)).toEqual(saved);
  } finally {
    await ctx.close();
  }
});

test('8 倍速预读（字幕缓冲开、录声音的视频）：预读期间不显示字幕、高度不变；字幕同步后句子之间的短空隙照常再留上一句', async () => {
  test.setTimeout(240_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  try {
    const { email, sw } = await setup(ctx, { asr: 'whisper-1', buffering: true });
    const pg = await ctx.newPage();
    await pg.goto(`https://www.youtube.com/watch?v=${LIVE_VID}`);
    await expect(pg.locator('#movie_player video')).toHaveJSProperty('readyState', 4, { timeout: 15000 });
    await pg.locator('#movie_player video').click();
    await pg.evaluate(() => document.querySelector('video')!.play());
    const cdp = await ctx.newCDPSession(pg);
    await startFromPanel(ctx, sw, pg);
    await expect.poll(() => rootObject(cdp), { timeout: 30000 }).not.toBeNull();
    await startFrames(cdp);
    const frames = () => pg.evaluate(() => (window as any).__f241 as Frame[]);
    await expect.poll(async () => (await frames()).some((x) => x.rate === 8), { timeout: 30000 }).toBe(true);
    // 预读完、字幕同步播约 15 秒（有文字的帧）
    await expect.poll(async () => (await frames()).filter((x) => x.rate === 1 && x.status !== '正在准备字幕…' && x.all !== '').length, { timeout: 90000, intervals: [1000] }).toBeGreaterThan(800);
    const f = await takeFrames(pg, 'prefetch');
    await pg.screenshot({ path: path.join(EVIDENCE, '13-after-prefetch.png') });
    const pre = f.filter((x) => x.rate === 8);
    expect(pre.length).toBeGreaterThan(0);
    expect(pre.every((x) => x.all === ''), '预读期间有字幕').toBe(true);
    expect(f.filter((x) => x.shown).every((x) => near(x.h, DEFAULT_BI))).toBe(true);
    // 同步后：识别出的句子（测试库）之间 ≤ 1.5 秒的空隙里，文字一直在（再留上一句）
    const cues = translatedCues(email);
    const synced = f.filter((x) => x.rate === 1 && x.status !== '正在准备字幕…');
    let gaps = 0;
    for (let i = 0; i + 1 < cues.length; i++) {
      const [a, b] = [cues[i][1], cues[i + 1][0]];
      if (b - a <= 60 || b - a > 1500) continue;
      const g = synced.filter((x) => x.t >= a + 30 && x.t < b - 30);
      if (!g.length) continue;
      gaps++;
      expect(g.every((x) => x.all !== ''), `${a}–${b} 空着`).toBe(true);
    }
    expect(gaps).toBeGreaterThan(2);
    fs.writeFileSync(path.join(EVIDENCE, 'prefetch-summary.txt'), `帧数 ${f.length}；8 倍速预读 ${pre.length} 帧（都没有字幕）；同步后短空隙 ${gaps} 处文字都在；出现过的高度 ${[...new Set(f.filter((x) => x.shown).map((x) => x.h))].join('、')}\n`);
  } finally {
    await ctx.close();
  }
});

test('片头广告、开始时视频已在播放、关页面再开：浮窗高度不变，再留上一句照规则（切到别的标签页这台机器做不出后台，改由单元测试和用户验收，Plan 第十二节测试做法调整 3）', async () => {
  test.setTimeout(240_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  /** 已显示过上一句的短空隙：文字一直是它；返回查了几处 */
  const heldGaps = (f: Frame[]) => {
    let n = 0;
    for (const [a, b] of [[5000, 5200], [7200, 8200], [10200, 10500], [17000, 17200], [19200, 20200]]) {
      const was = f.filter((x) => x.t >= a - 400 && x.t < a - 50).at(-1)?.all ?? '';
      const g = f.filter((x) => x.t >= a + 50 && x.t < b - 50);
      if (!was || !g.length) continue;
      n++;
      expect(g.every((x) => x.all === was), `${a}–${b}：应一直是“${was}”`).toBe(true);
    }
    return n;
  };
  try {
    const { email, sw } = await setup(ctx);
    let pg = await ctx.newPage();
    await pg.goto(`https://www.youtube.com/watch?v=${AD_VID}`);
    await expect(pg.locator('#movie_player video')).toHaveJSProperty('readyState', 4, { timeout: 15000 });
    await pg.locator('#movie_player video').click();
    await pg.evaluate(() => document.querySelector('video')!.play()); // 开始翻译时视频已在播放，还在片头广告里
    expect(await pg.evaluate(() => document.getElementById('movie_player')!.classList.contains('ad-showing'))).toBe(true);
    let cdp = await ctx.newCDPSession(pg);
    await startFromPanel(ctx, sw, pg);
    // 读字幕要等广告播完（原有规则），浮窗在广告之后出来；之后高度不变、短空隙照规则
    await expect.poll(() => rootObject(cdp), { timeout: 30000 }).not.toBeNull();
    await startFrames(cdp);
    await expect.poll(() => jobStatus(email), { timeout: 90000 }).toBe('completed');
    await pg.waitForFunction(() => document.querySelector('video')!.currentTime >= 21, null, { timeout: 60000 });
    let f = await takeFrames(pg, 'ad-start');
    expect(f.filter((x) => x.shown).every((x) => near(x.h, DEFAULT_BI))).toBe(true);
    const gaps1 = heldGaps(f);
    expect(gaps1).toBeGreaterThanOrEqual(2);
    const first = f.find((x) => x.shown);
    // 暂停在短空隙里：照样再留上一句、高度不变
    await pg.evaluate(() => document.querySelector('video')!.pause());
    await setTime(pg, 7.6);
    let s = await waitOverlay(cdp, (x) => x.all === tr('Short line two.'));
    await setTime(pg, 19.6);
    s = await waitOverlay(cdp, (x) => x.all === tr('Short line six.'));
    expect(near(s.rect.height, DEFAULT_BI)).toBe(true);
    // 关页面再开（已有字幕）：片头广告期间浮窗已显示——沿用拉过的高度，高度不变，短空隙照样再留上一句
    await dragHandle(pg, cdp, 30);
    s = await waitOverlay(cdp, (x) => near(x.rect.height, DEFAULT_BI + 30, 1.5));
    const kept = s.rect.height;
    await pg.close();
    pg = await ctx.newPage();
    await pg.goto(`https://www.youtube.com/watch?v=${AD_VID}`);
    await expect(pg.locator('#movie_player video')).toHaveJSProperty('readyState', 4, { timeout: 15000 });
    cdp = await ctx.newCDPSession(pg);
    s = await waitOverlay(cdp, (x) => x.visible, 30000);
    expect(near(s.rect.height, kept, 1)).toBe(true);
    await setTime(pg, 4); // 广告还剩约 5 秒：从第 4 秒播，5.0–5.2、7.2–8.2 两处空隙落在广告期间
    await startFrames(cdp);
    await pg.locator('#movie_player video').click();
    await pg.evaluate(() => document.querySelector('video')!.play());
    await pg.waitForFunction(() => !document.getElementById('movie_player')!.classList.contains('ad-showing') && document.querySelector('video')!.currentTime >= 9, null, { timeout: 60000 });
    f = await takeFrames(pg, 'ad-reopen');
    const adFrames = f.filter((x) => x.ad && x.shown);
    expect(adFrames.length, '片头广告期间要录到浮窗显示的帧').toBeGreaterThan(60);
    expect(f.filter((x) => x.shown).every((x) => near(x.h, kept, 1))).toBe(true);
    const gaps2 = heldGaps(adFrames);
    expect(gaps2).toBeGreaterThanOrEqual(1);
    await pg.evaluate(() => document.querySelector('video')!.pause());
    await setTime(pg, 7.6);
    s = await waitOverlay(cdp, (x) => x.all === tr('Short line two.'));
    expect(near(s.rect.height, kept, 1)).toBe(true);
    await pg.screenshot({ path: path.join(EVIDENCE, '14-reopened-held.png') });
    fs.writeFileSync(path.join(EVIDENCE, 'ad-summary.txt'), `广告中点开始：浮窗第一次显示在视频 ${first?.t} 毫秒（读字幕等广告播完），之后 ${gaps1} 处短空隙都再留上一句；关页面再开：片头广告期间浮窗显示 ${adFrames.length} 帧（视频 ${adFrames[0]?.t}–${adFrames.at(-1)?.t} 毫秒），高度一直是 ${kept}，广告期间短空隙 ${gaps2} 处都再留上一句\n`);
  } finally {
    await ctx.close();
  }
});

test('开头等字幕停住时不再留上一句（只写“正在准备字幕…”）；登录失效时不再留上一句、正在播放的那一行照常；高度都不变', async () => {
  test.setTimeout(300_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  let email = '';
  try {
    const u = await setup(ctx, { translation: 'very-slow-model' });
    email = u.email;
    let pg = await ctx.newPage();
    await pg.goto(`https://www.youtube.com/watch?v=${SLOW_VID}`);
    await expect(pg.locator('#movie_player video')).toHaveJSProperty('readyState', 4, { timeout: 15000 });
    await pg.locator('#movie_player video').click();
    await pg.evaluate(() => document.querySelector('video')!.play());
    let cdp = await ctx.newCDPSession(pg);
    await startFromPanel(ctx, u.sw, pg);
    // 第一批（8 句）约 20 秒后才有译文（测试库）；之后每批 20 秒，任务一直在进行
    await expect.poll(() => translatedCues(email).length, { timeout: 90000, intervals: [1000] }).toBeGreaterThanOrEqual(8);
    const done = translatedCues(email);
    const frontier = done.at(-1)![1];
    const held = SLOW_CUES.find((c) => c.end === frontier)!;
    expect(SLOW_CUES.some((c) => c.start === frontier + 1000)).toBe(true); // 下一句 1 秒后开始，还没有译文
    // 刷新页面接着看（新的浮窗，开头阶段重新开始）：先暂停在刚翻译完的那一句结束后 0.3 秒 → 再留它
    await pg.reload();
    await expect(pg.locator('#movie_player video')).toHaveJSProperty('readyState', 4, { timeout: 15000 });
    cdp = await ctx.newCDPSession(pg);
    await waitOverlay(cdp, (x) => x.visible, 30000);
    await pg.evaluate(() => document.querySelector('video')!.pause());
    await setTime(pg, frontier / 1000 + 0.3);
    let s = await waitOverlay(cdp, (x) => x.all === tr(held.text));
    expect(near(s.rect.height, DEFAULT_BI)).toBe(true);
    // 按播放：下一句还没译文 → 停住等字幕，“正在准备字幕…”，这时不再留上一句
    expect(translatedCues(email).length).toBe(done.length);
    await pg.evaluate(() => document.querySelector('video')!.play());
    s = await waitOverlay(cdp, (x) => x.status === '正在准备字幕…', 10000);
    const t = await pg.evaluate(() => ({ t: document.querySelector('video')!.currentTime * 1000, paused: document.querySelector('video')!.paused }));
    await pg.screenshot({ path: path.join(EVIDENCE, '15-preparing-no-held.png') });
    expect(t.t).toBeLessThan(frontier + 1000); // 还在空隙里（本来会再留上一句）
    expect(s.all).toBe('');
    expect(near(s.rect.height, DEFAULT_BI)).toBe(true);
    // 回到前面已翻译的部分（放开、继续播放），再暂停在第 3 句结束后 0.5 秒 → 再留第 3 句
    const c3 = SLOW_CUES[3];
    await setTime(pg, c3.end / 1000 + 0.5);
    await waitOverlay(cdp, (x) => x.status !== '正在准备字幕…', 20000);
    await pg.evaluate(() => document.querySelector('video')!.pause());
    await setTime(pg, c3.end / 1000 + 0.5);
    s = await waitOverlay(cdp, (x) => x.all === tr(c3.text));
    // 登录失效（任务还在进行、连着推送时发现）：状态行写“登录已失效”，空隙里不再留上一句，高度不变
    expect(jobStatus(email)).toBe('running');
    sql(`update sessions set revoked_at = now() where user_id = (select id from users where email = '${email}')`);
    s = await waitOverlay(cdp, (x) => x.status.startsWith('登录已失效'), 60000);
    await pg.screenshot({ path: path.join(EVIDENCE, '16-auth-lost-no-held.png') });
    expect(s.all).toBe('');
    expect(near(s.rect.height, DEFAULT_BI)).toBe(true);
    // 正在播放的那一行照常显示
    await setTime(pg, (c3.start + 500) / 1000);
    s = await waitOverlay(cdp, (x) => x.all === tr(c3.text));
    expect(s.status.startsWith('登录已失效')).toBe(true);
    expect(near(s.rect.height, DEFAULT_BI)).toBe(true);
  } finally {
    // 仅测试库：结束这个很慢的任务，不让它占着处理程序
    if (email) sql(`update jobs set status = 'failed', finished_at = now(), lease_owner = null where owner_id = (select id from users where email = '${email}') and status not in ('completed','failed','cancelled')`);
    await ctx.close();
  }
});
