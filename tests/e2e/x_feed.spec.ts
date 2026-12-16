/**
 * PLAN-006-v2-ISS-088-089-v2（PROTO-001-v15）：X 只在帖子页翻译、认对视频、开始时不悄悄换视频——在模拟的 X 首页与帖子页上走插件真实代码。
 * 浏览器联调，模拟环境（独立测试服务 scripts/e2e-stack.sh、模拟模型），不是真实 X 证据。
 * - 模拟的 X 页面（https://x.com/**、video.twimg.com、pbs.twimg.com 指向本机内容）照 x_caption.spec.ts 的做法：帖子里的视频（封面地址带视频编号）、
 *   页面加载时请求一次帖子数据（GraphQL 形状同 detect.test.ts）、XMLHttpRequest 下载主播放清单；每个视频都只有 X 平台自动字幕（字幕翻译路径，只要翻译服务）。
 * - X 是单页应用：从帖子页回到首页、在帖子页里点开另一条帖子时地址变、页面内容换掉但不重新加载——测试用 history.pushState + 换掉页面内容模拟。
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
const EVIDENCE = path.resolve(ROOT, process.env.VCO_EVIDENCE_DIR ?? '.dev-logs/e2e/evidence', 'x_feed');
const BASE = 'http://127.0.0.1:8810';
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
const SECONDS = 60;

fs.mkdirSync(EVIDENCE, { recursive: true });
const sql = (q: string) => execFileSync('psql', [DB, '-At', '-c', q], { encoding: 'utf8' }).trim();
const uniq = () => `xfeed-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;

let videoData: Buffer;
let soundData: Buffer; // r1 T-g：录视频声音路径要有声音
test.beforeAll(() => {
  const file = path.join(os.tmpdir(), `vco-xfeed-silent-${SECONDS}.webm`);
  if (!fs.existsSync(file)) execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=gray:s=320x180:r=10:d=${SECONDS}`, '-c:v', 'libvpx', '-b:v', '40k', file]);
  videoData = fs.readFileSync(file);
  const sound = path.join(os.tmpdir(), `vco-xfeed-sine-${SECONDS}.webm`);
  if (!fs.existsSync(sound)) execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=gray:s=320x180:r=10:d=${SECONDS}`, '-f', 'lavfi', '-i', `sine=frequency=440:duration=${SECONDS}`, '-c:v', 'libvpx', '-b:v', '40k', '-c:a', 'libopus', '-shortest', sound]);
  soundData = fs.readFileSync(sound);
});

// ---------------- 模拟的 X 首页与帖子页 ----------------

interface XPost { post: string; media: string; author: string; text: string }
// 每次运行用自己的帖子与视频编号（同一测试库里互不影响）
const RUN = String(Date.now() % 100000).padStart(5, '0');
const mk = (n: number, author: string, text: string): XPost => ({ post: `2111170${RUN}${String(n).padStart(6, '0')}`, media: `2111171${RUN}${String(n).padStart(6, '0')}`, author, text });
const A = mk(1, 'Brand Studio', 'Our robot campaign shows how a product launch turns into action.');
const C = mk(3, 'Daily Brief', 'Ferries cancelled tomorrow as the storm moves north.');
const D = mk(4, 'Weather Now', 'Wind gusts up to 120 km/h expected tonight.');
const POSTS = [A, C, D];
// r1：不在帖子数据（GraphQL）里的帖子，像没登录时：P 封面不带编号、视频地址是 blob（插件只能在播放时从分段请求认出编号）；Q 没有任何字幕（录视频声音）
const P = mk(6, 'Bridge Desk', 'Bridge reopens Monday after repairs.');
const Q = mk(7, 'Harbor Radio', 'Harbor tour with the night shift.');
const EXTRA = [P, Q];

const CORS = { 'access-control-allow-origin': '*' };
function videoResponse(range: string | undefined, data = videoData) {
  const m = /bytes=(\d+)-(\d*)/.exec(range ?? '');
  const total = data.length;
  if (!m) return { status: 200, headers: { ...CORS, 'content-type': 'video/webm', 'accept-ranges': 'bytes', 'content-length': String(total) }, body: data };
  const start = Number(m[1]);
  const end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
  return { status: 206, headers: { ...CORS, 'content-type': 'video/webm', 'accept-ranges': 'bytes', 'content-range': `bytes ${start}-${end}/${total}`, 'content-length': String(end - start + 1) }, body: data.subarray(start, end + 1) };
}
const master = (p: XPost) => ['#EXTM3U', `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="en (auto-generated)",DEFAULT=NO,FORCED=NO,URI="/amplify_video/${p.media}/pl/subs/en-auto.m3u8",LANGUAGE="en",AUTOSELECT=YES,CHARACTERISTICS="twitter.show-text-when-muted,twitter.auto-generated"`, `#EXT-X-STREAM-INF:BANDWIDTH=256000,RESOLUTION=320x180,SUBTITLES="subs"`, `/amplify_video/${p.media}/pl/avc1/320x180/a.m3u8`, ''].join('\n');
const subsPlaylist = (p: XPost) => `#EXTM3U\n#EXT-X-TARGETDURATION:${SECONDS}\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:${SECONDS}.000,\n/amplify_video/${p.media}/pl/subs/en-auto-0.vtt\n#EXT-X-ENDLIST\n`;
function vtt(p: XPost): string {
  const ts = (s: number) => `00:${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}.000`;
  const cues = [];
  for (let i = 0; i * 3 + 3 <= SECONDS; i++) cues.push(`${ts(i * 3)} --> ${ts(i * 3 + 2)}\n${p.author} line ${i}.`);
  return `WEBVTT\n\n${cues.join('\n\n')}\n`;
}
const thumb = (p: XPost) => `https://pbs.twimg.com/amplify_video_thumb/${p.media}/img/p.jpg`;
const tweet = (p: XPost) => ({ rest_id: p.post, core: { user_results: { result: { core: { name: p.author } } } }, legacy: { full_text: p.text, entities: { urls: [] }, extended_entities: { media: [{ id_str: p.media, type: 'video', media_url_https: thumb(p), video_info: { duration_millis: SECONDS * 1000 } }] } } });
const graphql = () => JSON.stringify({ data: { timeline: POSTS.map((p) => ({ tweetResult: { result: tweet(p) } })) } });
/** 一条帖子（playing：静音自动播放，像 X 首页上的视频） */
const article = (p: XPost, playing = false) => `<article><a href="/u/status/${p.post}"><time>17 Oct</time></a><div data-testid="User-Name"><span>${p.author}</span></div>
<div data-testid="tweetText">${p.text}</div>
<div data-testid="videoPlayer"><video poster="${thumb(p)}" src="https://video.twimg.com/amplify_video/${p.media}/vid/avc1/320x180/v.webm" muted playsinline preload="auto"${playing ? ' autoplay loop' : ''}></video></div></article>`;
const textOnly = `<article><a href="/u/status/2111179999999999999"><time>17 Oct</time></a><div data-testid="tweetText">Road works on Main St. end this Friday.</div></article>`;
const feedMain = () => article(A, true) + textOnly + article(C);
const html = (main: string, extra: XPost[] = []) => `<!doctype html><html><head><meta charset="utf-8"><title>X</title>
<style>body{margin:0;font-family:sans-serif}article{width:600px;margin:24px 40px}[data-testid="videoPlayer"] video{width:400px;height:225px;background:#000}</style></head>
<body><main>${main}</main>
<script>
fetch('/i/api/graphql/vcoTest/HomeTimeline?variables=1').then((r) => r.text());
for (const m of ${JSON.stringify([...POSTS, ...extra].map((p) => p.media))}) { const x = new XMLHttpRequest(); x.open('GET', 'https://video.twimg.com/amplify_video/' + m + '/pl/master.m3u8'); x.send(); }
</script></body></html>`;

const masterNoSubs = (p: XPost) => ['#EXTM3U', `#EXT-X-STREAM-INF:BANDWIDTH=256000,RESOLUTION=320x180`, `/amplify_video/${p.media}/pl/avc1/320x180/a.m3u8`, ''].join('\n');
/** r1 T-a：像真实 X 那样视频地址是 blob、封面不带视频编号；帖子数据里没有这条（没登录时）。播放时下载分段的请求带编号 */
const blobPage = (p: XPost) => html(`<article><a href="/u/status/${p.post}"><time>17 Oct</time></a><div data-testid="User-Name"><span>${p.author}</span></div>
<div data-testid="tweetText">${p.text}</div>
<div data-testid="videoPlayer"><video poster="https://pbs.twimg.com/media/vcoTestNoId.jpg" muted playsinline></video></div></article>
<script>
const x = new XMLHttpRequest(); x.open('GET', 'https://video.twimg.com/amplify_video/${p.media}/pl/master.m3u8'); x.send();
fetch('https://video.twimg.com/amplify_video/${p.media}/vid/avc1/320x180/v.webm').then((r) => r.blob()).then((b) => { document.querySelector('video').src = URL.createObjectURL(b); });
</script>`);

async function routeX(ctx: BrowserContext): Promise<void> {
  await ctx.route('https://x.com/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/home') return route.fulfill({ status: 200, contentType: 'text/html', body: html(feedMain()) });
    const id = u.pathname.match(/\/status\/(\d+)$/)?.[1];
    const p = POSTS.find((x) => x.post === id);
    if (p) return route.fulfill({ status: 200, contentType: 'text/html', body: html(article(p)) });
    if (id === P.post) return route.fulfill({ status: 200, contentType: 'text/html', body: blobPage(P) });
    if (id === Q.post) return route.fulfill({ status: 200, contentType: 'text/html', body: blobPage(Q) }); // blob 视频：同源，录得到声音（真实 X 也是 blob）
    if (u.pathname.startsWith('/i/api/graphql/')) return route.fulfill({ status: 200, contentType: 'application/json', body: graphql() });
    return route.fulfill({ status: 404, body: '' });
  });
  await ctx.route('https://video.twimg.com/**', async (route) => {
    const u = new URL(route.request().url());
    for (const p of [...POSTS, ...EXTRA]) {
      const base = `/amplify_video/${p.media}`;
      if (u.pathname === `${base}/pl/master.m3u8`) return route.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'application/x-mpegURL' }, body: p === Q ? masterNoSubs(p) : master(p) });
      if (u.pathname === `${base}/pl/subs/en-auto.m3u8`) return route.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'application/x-mpegURL' }, body: subsPlaylist(p) });
      if (u.pathname === `${base}/pl/subs/en-auto-0.vtt`) return route.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'text/vtt' }, body: vtt(p) });
      if (u.pathname === `${base}/vid/avc1/320x180/v.webm`) return route.fulfill(videoResponse(route.request().headers()['range'], p === Q ? soundData : videoData));
    }
    return route.fulfill({ status: 404, headers: CORS, body: '' });
  });
  await ctx.route('https://pbs.twimg.com/**', (route) => route.fulfill({ status: 404, body: '' }));
}

/** X 单页应用式的换页：地址变、页面内容换掉，不重新加载 */
const spaGo = (pg: Page, url: string, main: string) => pg.evaluate(([u, m]) => { history.pushState({}, '', u); document.querySelector('main')!.innerHTML = m; }, [url, main] as const);

// ---------------- 账户、插件、浮窗（做法同 x_caption.spec.ts） ----------------

async function withExtension(): Promise<BrowserContext> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-e2e-xfeed-'));
  return chromium.launchPersistentContext(dir, { channel: 'chromium', locale: 'zh-CN', viewport: { width: 1280, height: 900 }, args: [`--disable-extensions-except=${EXT_DIR}`, `--load-extension=${EXT_DIR}`, '--autoplay-policy=no-user-gesture-required'] });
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

async function setup(ctx: BrowserContext, { asr = false, model = 'fast-model' } = {}): Promise<{ email: string; sw: Worker }> {
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  const site = await ctx.newPage();
  const email = uniq();
  sql('delete from rate_limits'); // 仅测试库
  await site.goto(`${BASE}/login?next=/install`);
  await passwordLogin(site, email);
  await expect(site).toHaveURL(/\/install/);
  await expect.poll(() => sw.evaluate(async () => !!(await chrome.storage.local.get('refresh')).refresh), { timeout: 15000 }).toBe(true);
  const saved = await api(site, 'POST', '/model-profiles', { purpose: 'translation', protocol: 'openai_compatible', endpoint: 'https://api.example.com/v1', model, api_key: 'sk-xfeed-test-0001' });
  expect(saved.status).toBe(200);
  expect((await api(site, 'POST', `/model-profiles/${saved.body.id}/test`)).status).toBe(200);
  if (asr) {
    // r1 T-g：录视频声音路径还要语音识别服务（模拟）；关掉字幕缓冲，视频照常往下播
    const a = await api(site, 'POST', '/model-profiles', { purpose: 'asr', protocol: 'openai_compatible', endpoint: 'https://api.example.com/v1', model: 'whisper-1', api_key: 'sk-xfeed-asr-0001' });
    expect((await api(site, 'POST', `/model-profiles/${a.body.id}/test`)).status).toBe(200);
    await api(site, 'PATCH', '/me/preferences', { subtitle_buffering: false });
  }
  await site.close();
  return { email, sw };
}

async function openPanel(ctx: BrowserContext, sw: Worker): Promise<Page> {
  const popupP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('popup.html'), timeout: 10000 });
  await sw.evaluate(() => chrome.windows.create({ url: chrome.runtime.getURL('popup.html'), type: 'popup', width: 380, height: 760, focused: false }));
  const popup = await popupP;
  await popup.waitForLoadState();
  return popup;
}

interface OverlayState { present: boolean; visible: boolean; status: string; target: string }
async function overlay(cdp: CDPSession): Promise<OverlayState> {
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
  if (!host?.shadowRoots?.[0]) return { present: false, visible: false, status: '', target: '' };
  const { object } = await cdp.send('DOM.resolveNode', { backendNodeId: host.shadowRoots[0].backendNodeId });
  const { result } = await cdp.send('Runtime.callFunctionOn', { objectId: object.objectId!, returnByValue: true, functionDeclaration: `function () { const q = (s) => this.querySelector(s); return { present: true, visible: !q('.overlay').hidden, status: q('.drag-handle .status').textContent, target: q('.target').textContent }; }` });
  return result.value as OverlayState;
}
async function waitOverlay(cdp: CDPSession, pred: (s: OverlayState) => boolean, timeout = 20000): Promise<OverlayState> {
  const t0 = Date.now();
  let s = await overlay(cdp);
  while (!pred(s)) {
    if (Date.now() - t0 > timeout) throw new Error(`overlay state not reached: ${JSON.stringify(s)}`);
    await new Promise((r) => setTimeout(r, 200));
    s = await overlay(cdp);
  }
  return s;
}
const uid = (email: string) => sql(`select id from users where email = '${email}'`);
const jobCount = (email: string) => sql(`select count(*) from jobs where owner_id = '${uid(email)}'`);

// ---------------- 场景 ----------------

test('X 信息流：面板不开始翻译，列出屏幕上带视频的帖子（从上到下，纯文字帖不列）；点“打开帖子”在本页打开帖子页，面板认出这条帖子的视频', async () => {
  test.setTimeout(120_000);
  const ctx = await withExtension();
  await routeX(ctx);
  try {
    const { email, sw } = await setup(ctx);
    const pg = await ctx.newPage();
    await pg.goto('https://x.com/home');
    await expect(pg.locator('video').first()).toHaveJSProperty('readyState', 4, { timeout: 15000 });
    const popup = await openPanel(ctx, sw);
    await expect(popup.locator('.ext-body')).toContainText('在 X 上，VCO 只在单条帖子的页面翻译。请选择要打开的帖子：', { timeout: 20000 });
    await expect(popup.locator('.post-btn')).toHaveCount(2);
    expect(await popup.locator('.post-btn').evaluateAll((b) => b.map((x) => (x as HTMLElement).dataset.post))).toEqual([A.post, C.post]);
    await expect(popup.locator('.post-btn').nth(1)).toContainText(C.author);
    await expect(popup.locator('.post-btn').nth(1)).toContainText('Ferries cancelled');
    await expect(popup.locator('.ext-body')).toContainText('这里列出屏幕上能看到的、带视频的帖子（最多 3 条）。没有你要的？把它滚到屏幕上，再点 VCO。');
    await expect(popup.getByRole('button', { name: '开始翻译', exact: true })).toHaveCount(0);
    await popup.screenshot({ path: path.join(EVIDENCE, '01-feed-panel.png') });
    const jobs0 = jobCount(email);
    await Promise.all([popup.waitForEvent('close'), popup.locator(`.post-btn[data-post="${C.post}"]`).click()]);
    await expect(pg).toHaveURL(`https://x.com/i/status/${C.post}`, { timeout: 15000 }); // 本页打开（Q4）
    expect(ctx.pages().filter((p) => p.url().startsWith('https://x.com/')).length).toBe(1);
    await expect(pg.locator('video')).toHaveJSProperty('readyState', 4, { timeout: 15000 });
    const again = await openPanel(ctx, sw);
    await expect(again.locator('.ext-target b')).toHaveText(C.text, { timeout: 20000 });
    await expect(again.getByRole('button', { name: '开始翻译', exact: true })).toBeEnabled({ timeout: 20000 });
    await again.screenshot({ path: path.join(EVIDENCE, '02-post-panel.png') });
    expect(jobCount(email)).toBe(jobs0); // 信息流里没有建任务
  } finally {
    await ctx.close();
  }
});

test('ISS-088：面板显示的视频已不在页面上（页面换成另一条帖子）再点开始 → 不建任务、不花钱，面板换成当前视频并提示；再点开始在当前视频上开始', async () => {
  test.setTimeout(120_000);
  const ctx = await withExtension();
  await routeX(ctx);
  try {
    const { email, sw } = await setup(ctx);
    const pg = await ctx.newPage();
    await pg.goto(`https://x.com/u/status/${C.post}`);
    await expect(pg.locator('video')).toHaveJSProperty('readyState', 4, { timeout: 15000 });
    const popup = await openPanel(ctx, sw);
    await expect(popup.locator('.ext-target b')).toHaveText(C.text, { timeout: 20000 });
    await expect(popup.getByRole('button', { name: '开始翻译', exact: true })).toBeEnabled({ timeout: 20000 });
    // 面板开着时，页面里点开另一条帖子（单页应用：地址与内容换掉）
    await spaGo(pg, `/u/status/${D.post}`, article(D));
    await expect(pg.locator('video')).toHaveJSProperty('readyState', 4, { timeout: 15000 });
    const jobs0 = jobCount(email);
    await popup.getByRole('button', { name: '开始翻译', exact: true }).click();
    await expect(popup.locator('.ext-body')).toContainText('页面上的视频变了，已换成当前视频，请确认后再开始。', { timeout: 20000 });
    await expect(popup.locator('.ext-target b')).toHaveText(D.text, { timeout: 20000 });
    expect(jobCount(email)).toBe(jobs0); // 不建任务
    await popup.screenshot({ path: path.join(EVIDENCE, '03-moved.png') });
    await popup.getByRole('button', { name: '开始翻译', exact: true }).click();
    await expect.poll(() => jobCount(email), { timeout: 15000 }).toBe(String(Number(jobs0) + 1));
    expect(sql(`select v.platform_video_id from jobs j join videos v on v.id = j.video_id where j.owner_id = '${uid(email)}' order by j.created_at desc limit 1`)).toBe(D.media); // 在当前视频上
    await expect(popup.locator('.ext-body')).not.toContainText('页面上的视频变了');
  } finally {
    await ctx.close();
  }
});

test('ISS-089：帖子页上方父帖的视频在自动播放，面板认的是这条帖子自己的视频', async () => {
  test.setTimeout(90_000);
  const ctx = await withExtension();
  await routeX(ctx);
  try {
    const { sw } = await setup(ctx);
    const pg = await ctx.newPage();
    await pg.goto(`https://x.com/u/status/${C.post}`);
    await spaGo(pg, `/u/status/${C.post}`, article(A, true) + article(C)); // 上方父帖（A，在播放）+ 这条帖子（C，暂停）
    await expect(pg.locator('video').first()).toHaveJSProperty('paused', false, { timeout: 15000 });
    const popup = await openPanel(ctx, sw);
    await expect(popup.locator('.ext-target b')).toHaveText(C.text, { timeout: 20000 });
    await popup.screenshot({ path: path.join(EVIDENCE, '04-parent-playing.png') });
  } finally {
    await ctx.close();
  }
});

test('Q5：在帖子页开始的翻译，回到信息流时不显示浮窗；回到帖子页再显示', async () => {
  test.setTimeout(120_000);
  const ctx = await withExtension();
  await routeX(ctx);
  try {
    const { email, sw } = await setup(ctx);
    const pg = await ctx.newPage();
    await pg.goto(`https://x.com/u/status/${C.post}`);
    await expect(pg.locator('video')).toHaveJSProperty('readyState', 4, { timeout: 15000 });
    const popup = await openPanel(ctx, sw);
    await popup.getByRole('button', { name: '开始翻译', exact: true }).click({ timeout: 20000 });
    await expect.poll(() => jobCount(email), { timeout: 15000 }).toBe('1');
    await popup.close();
    await pg.bringToFront();
    const cdp = await ctx.newCDPSession(pg);
    await waitOverlay(cdp, (s) => s.visible);
    // 回到信息流（单页应用），同一个视频也在信息流里
    await spaGo(pg, '/home', article(C, true) + textOnly);
    await waitOverlay(cdp, (s) => !s.present || !s.visible, 10000);
    await pg.screenshot({ path: path.join(EVIDENCE, '05-feed-no-overlay.png') });
    // 回到帖子页
    await spaGo(pg, `/u/status/${C.post}`, article(C));
    await waitOverlay(cdp, (s) => s.visible, 15000);
  } finally {
    await ctx.close();
  }
});

// ---------------- PLAN-006-v2-ISS-088-089-r1（PROTO-001-v16）补的测试 ----------------

/** 像 X 播放时那样请求一次分段（地址带视频编号），插件据此认出在播放的视频 */
const segmentRequest = (pg: Page, p: XPost) => pg.evaluate((m) => fetch(`https://video.twimg.com/amplify_video/${m}/vid/avc1/320x180/v.webm`).then((r) => r.arrayBuffer()).then(() => true), p.media);

test('r1 T-a：视频暂停、插件一时认不出（封面不带编号、没登录取不到帖子数据）时点开始 → 不建任务、不说“视频变了”，提示先播放几秒；播放后再点开始照常开始', async () => {
  test.setTimeout(120_000);
  const ctx = await withExtension();
  await routeX(ctx);
  try {
    const { email, sw } = await setup(ctx);
    const pg = await ctx.newPage();
    await pg.goto(`https://x.com/u/status/${P.post}`);
    await expect(pg.locator('video')).toHaveJSProperty('readyState', 4, { timeout: 15000 });
    await pg.evaluate(() => document.querySelector('video')!.play());
    await segmentRequest(pg, P);
    const popup = await openPanel(ctx, sw);
    await expect(popup.locator('.ext-target b')).toHaveText(P.text, { timeout: 20000 });
    await expect(popup.getByRole('button', { name: '开始翻译', exact: true })).toBeEnabled({ timeout: 20000 });
    // 暂停：插件取不到这个视频的编号（识别为“正在加载”）
    await pg.evaluate(() => document.querySelector('video')!.pause());
    const jobs0 = jobCount(email);
    await popup.getByRole('button', { name: '开始翻译', exact: true }).click();
    await expect(popup.locator('.ext-body')).toContainText('暂时认不出这个视频。请先播放几秒，再点开始。', { timeout: 20000 });
    await expect(popup.locator('.ext-body')).not.toContainText('页面上的视频变了');
    await expect(popup.locator('.ext-target b')).toHaveText(P.text); // 面板保留
    expect(jobCount(email)).toBe(jobs0); // 不建任务、不花钱
    await popup.screenshot({ path: path.join(EVIDENCE, 'r1-01-not-ready.png') });
    // 改选择（这里改内容领域）时提示消失（与 PROTO-001-v16 一致；审查低 2，用户 2026-10-18 决定）
    await popup.locator('#domain').selectOption('news');
    await expect(popup.locator('.ext-body')).not.toContainText('暂时认不出这个视频');
    // 播放几秒后再点开始
    await pg.evaluate(() => document.querySelector('video')!.play());
    await segmentRequest(pg, P);
    await pg.waitForTimeout(1500);
    await popup.getByRole('button', { name: '开始翻译', exact: true }).click();
    await expect.poll(() => jobCount(email), { timeout: 15000 }).toBe(String(Number(jobs0) + 1));
    expect(sql(`select v.platform_video_id from jobs j join videos v on v.id = j.video_id where j.owner_id = '${uid(email)}' order by j.created_at desc limit 1`)).toBe(P.media);
    await expect(popup.locator('.ext-body')).not.toContainText('暂时认不出这个视频');
  } finally {
    await ctx.close();
  }
});

test('r1 T-b：“打开帖子”收到不合法的帖子编号 → 不打开任何地址', async () => {
  test.setTimeout(90_000);
  const ctx = await withExtension();
  await routeX(ctx);
  try {
    const { sw } = await setup(ctx);
    const pg = await ctx.newPage();
    await pg.goto('https://x.com/home');
    await expect(pg.locator('video').first()).toHaveJSProperty('readyState', 4, { timeout: 15000 });
    const popup = await openPanel(ctx, sw);
    await expect(popup.locator('.post-btn').first()).toBeVisible({ timeout: 20000 });
    const pages0 = ctx.pages().length;
    for (const bad of ['abc', '1'.repeat(26), 'https://evil.example/x', `${C.post}/../../evil`, ` ${C.post}`, 123, null]) {
      expect(await popup.evaluate((id) => chrome.runtime.sendMessage({ type: 'openPost', postId: id }), bad as never)).toEqual({ ok: false });
    }
    await pg.waitForTimeout(800);
    expect(pg.url()).toBe('https://x.com/home');
    expect(ctx.pages().length).toBe(pages0);
  } finally {
    await ctx.close();
  }
});

test('r1 T-g：信息流说明——字幕翻译的任务没结束时回到信息流：面板说“翻译没有停止；回到那条帖子会接着显示字幕”', async () => {
  test.setTimeout(120_000);
  const ctx = await withExtension();
  await routeX(ctx);
  try {
    const { email, sw } = await setup(ctx, { model: 'slow-model' });
    const pg = await ctx.newPage();
    await pg.goto(`https://x.com/u/status/${C.post}`);
    await expect(pg.locator('video')).toHaveJSProperty('readyState', 4, { timeout: 15000 });
    const popup = await openPanel(ctx, sw);
    await popup.getByRole('button', { name: '开始翻译', exact: true }).click({ timeout: 20000 });
    await expect.poll(() => jobCount(email), { timeout: 15000 }).toBe('1');
    await popup.close();
    // 任务还没结束时回到信息流（模拟翻译用 slow 模型：每次翻译等 3 秒，fake_provider.py）
    expect(sql(`select status from jobs where owner_id = '${uid(email)}'`)).not.toBe('completed');
    await spaGo(pg, '/home', feedMain());
    const feed = await openPanel(ctx, sw);
    await expect(feed.locator('.ext-body')).toContainText('你在帖子页开始的翻译没有停止；回到那条帖子会接着显示字幕。', { timeout: 20000 });
    await expect(feed.locator('.ext-body')).not.toContainText('已停止录音');
    await feed.screenshot({ path: path.join(EVIDENCE, 'r1-02-feed-note-caption.png') });
  } finally {
    await ctx.close();
  }
});

test('r1 T-g：信息流说明——录视频声音的任务离开帖子页停止录音：面板说“已停止录音……回到那条帖子可以补上缺的部分”', async () => {
  test.setTimeout(150_000);
  const ctx = await withExtension();
  await routeX(ctx);
  try {
    const { email, sw } = await setup(ctx, { asr: true });
    const pg = await ctx.newPage();
    await pg.goto(`https://x.com/u/status/${Q.post}`);
    await expect(pg.locator('video')).toHaveJSProperty('readyState', 4, { timeout: 15000 });
    await pg.evaluate(() => { const v = document.querySelector('video')!; v.muted = false; return v.play(); }); // 录视频声音：视频在播放、有声音
    await segmentRequest(pg, Q);
    const popup = await openPanel(ctx, sw);
    await expect(popup.locator('.ext-body')).toContainText('视频声音', { timeout: 20000 });
    await popup.getByRole('button', { name: '开始翻译', exact: true }).click({ timeout: 20000 });
    await expect.poll(() => jobCount(email), { timeout: 15000 }).toBe('1');
    await popup.close();
    await pg.bringToFront();
    await expect.poll(() => sw.evaluate(async () => Object.keys(((await chrome.storage.session.get('captures')).captures as Record<string, string>) ?? {}).length), { timeout: 20000 }).toBeGreaterThan(0);
    await pg.waitForTimeout(3000);
    await spaGo(pg, '/home', feedMain());
    await expect.poll(() => sw.evaluate(async () => Object.keys(((await chrome.storage.session.get('leftAudio')).leftAudio as Record<string, string>) ?? {}).length), { timeout: 20000 }).toBe(1);
    const feed = await openPanel(ctx, sw);
    await expect(feed.locator('.ext-body')).toContainText('你在帖子页开始的翻译已停止录音（离开帖子页时停止），已录到的部分会保存；回到那条帖子可以补上缺的部分。', { timeout: 20000 });
    await feed.screenshot({ path: path.join(EVIDENCE, 'r1-03-feed-note-audio.png') });
  } finally {
    await ctx.close();
  }
});
