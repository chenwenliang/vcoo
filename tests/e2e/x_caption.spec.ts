/**
 * ISS-085：X 没有作者上传字幕时用 X 平台自动字幕翻译——在模拟的 X 帖子页上走“认出视频 → 面板来源 → 取字幕 → 上传 → 翻译 → 浮窗”整条链
 * （PLAN-006-v2-ISS-085 第四节，用户 2026-10-17 选 A）。浏览器联调，模拟环境（独立测试服务 scripts/e2e-stack.sh、模拟模型），不是真实 X 证据。
 * - 模拟的 X 帖子页（https://x.com/**、https://video.twimg.com/**、https://pbs.twimg.com/** 指向本机内容）按插件实际读取的东西提供：
 *   帖子里的视频（封面地址带视频编号）、页面加载时请求一次帖子数据（/i/api/graphql/…，格式同 detect.test.ts 的样例）、
 *   用 XMLHttpRequest 下载主播放清单（X 播放器的做法，ISS-059）、字幕清单 → 字幕文件（WebVTT，都在 video.twimg.com）。
 * - 主播放清单的字幕行照真实记录：作者字幕照 NASA（NAME 为上传的字幕文件名、LANGUAGE="EN"、只有 twitter.show-text-when-muted），
 *   自动字幕照 thepage_jp（NAME="… (auto-generated)"、CHARACTERISTICS 含 twitter.auto-generated）（docs/m4/M4.3/script-check.md、ISS-082）。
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
const EVIDENCE = path.resolve(ROOT, process.env.VCO_EVIDENCE_DIR ?? '.dev-logs/e2e/evidence', 'x_caption');
const BASE = 'http://127.0.0.1:8810';
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
const SECONDS = 90;

fs.mkdirSync(EVIDENCE, { recursive: true });
const sql = (q: string) => execFileSync('psql', [DB, '-At', '-c', q], { encoding: 'utf8' }).trim();
const uniq = () => `xcap-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;

// ---------------- 模拟的 X 帖子页 ----------------

let videoData: Buffer;
test.beforeAll(() => {
  const file = path.join(os.tmpdir(), `vco-xcap-silent-${SECONDS}.webm`);
  if (!fs.existsSync(file)) execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=gray:s=320x180:r=10:d=${SECONDS}`, '-c:v', 'libvpx', '-b:v', '40k', file]);
  videoData = fs.readFileSync(file);
});

type Kind = 'auto' | 'creator';
interface XPost { post: string; media: string; tracks: Kind[] }
// 每个测试用自己的帖子与视频编号（同一测试库里互不影响）
const post = (n: number, tracks: Kind[]): XPost => ({ post: `21111500000000${String(n).padStart(5, '0')}`, media: `21111400000000${String(n).padStart(5, '0')}`, tracks });

const CORS = { 'access-control-allow-origin': '*' }; // video.twimg.com 对 x.com 的跨站读取（真实 X 同样允许）
function videoResponse(range: string | undefined) {
  const m = /bytes=(\d+)-(\d*)/.exec(range ?? '');
  const total = videoData.length;
  if (!m) return { status: 200, headers: { ...CORS, 'content-type': 'video/webm', 'accept-ranges': 'bytes', 'content-length': String(total) }, body: videoData };
  const start = Number(m[1]);
  const end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
  return { status: 206, headers: { ...CORS, 'content-type': 'video/webm', 'accept-ranges': 'bytes', 'content-range': `bytes ${start}-${end}/${total}`, 'content-length': String(end - start + 1) }, body: videoData.subarray(start, end + 1) };
}

/** 主播放清单：字幕行照真实记录的写法 */
function master(p: XPost): string {
  const lines = ['#EXTM3U'];
  if (p.tracks.includes('creator')) lines.push(`#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="StormBrief.en_US.srt",DEFAULT=NO,FORCED=NO,URI="/amplify_video/${p.media}/pl/subs/en-creator.m3u8",LANGUAGE="EN",AUTOSELECT=YES,CHARACTERISTICS="twitter.show-text-when-muted"`);
  if (p.tracks.includes('auto')) lines.push(`#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="en (auto-generated)",DEFAULT=NO,FORCED=NO,URI="/amplify_video/${p.media}/pl/subs/en-auto.m3u8",LANGUAGE="en",AUTOSELECT=YES,CHARACTERISTICS="twitter.show-text-when-muted,twitter.auto-generated"`);
  lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=256000,RESOLUTION=320x180,SUBTITLES="subs"`, `/amplify_video/${p.media}/pl/avc1/320x180/a.m3u8`, '');
  return lines.join('\n');
}
const subsPlaylist = (p: XPost, kind: Kind) => `#EXTM3U\n#EXT-X-TARGETDURATION:${SECONDS}\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:${SECONDS}.000,\n/amplify_video/${p.media}/pl/subs/en-${kind}-0.vtt\n#EXT-X-ENDLIST\n`;
/** 字幕文件：每 3 秒一句；自动字幕带口头语，作者字幕不带（用来区分取到的是哪一条）。每行以句号结束：没有句末标点时后台会把几行拼成一句，
 *  模拟翻译只在句首那一行加“〔译〕”，后面的行看不出是不是译文（真实 X 自动字幕常没有标点，句子会更长，质量在 M4.7 量） */
function vtt(kind: Kind): string {
  const ts = (s: number) => `00:${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}.000`;
  const cues = [];
  for (let i = 0; i * 3 + 3 <= SECONDS; i++) cues.push(`${ts(i * 3)} --> ${ts(i * 3 + 2)}\n${kind === 'auto' ? `um so the storm is moving north, part ${i}.` : `Creator line ${i}.`}`);
  return `WEBVTT\n\n${cues.join('\n\n')}\n`;
}
const thumb = (p: XPost) => `https://pbs.twimg.com/amplify_video_thumb/${p.media}/img/p.jpg`;
/** 帖子数据（X 网页请求的 GraphQL 回复的形状，同 detect.test.ts） */
/** 主播放清单地址（真实 X 帖子数据 video_info.variants 里的写法，带 tag 参数；ISS-183 2026-11-05 在真实页面核对） */
const masterUrl = (p: XPost) => `https://video.twimg.com/amplify_video/${p.media}/pl/master.m3u8?tag=29`;
/** 帖子数据；withMaster：视频带主清单地址（ISS-183 用例） */
const graphql = (p: XPost, withMaster = false) => JSON.stringify({ data: { tweetResult: { result: { rest_id: p.post, core: { user_results: { result: { core: { name: 'Storm Brief' } } } }, legacy: { full_text: 'Storm update: what to expect tonight', entities: { urls: [] }, extended_entities: { media: [{ id_str: p.media, type: 'video', media_url_https: thumb(p), video_info: { duration_millis: SECONDS * 1000, ...(withMaster ? { variants: [{ content_type: 'application/x-mpegURL', url: masterUrl(p) }] } : {}) } }] } } } } } });
/** noMaster：播放器还没下载主清单（ISS-183：点面板时视频还没加载、或插件晚于播放器挂上） */
function page(p: XPost, noMaster = false): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Storm Brief on X</title>
<style>body{margin:0;font-family:sans-serif}article{width:600px;margin:40px}[data-testid="videoPlayer"] video{width:560px;height:315px;background:#000}</style></head>
<body><main><article><a href="/StormBrief/status/${p.post}"><time>17 Oct</time></a><div data-testid="User-Name"><span>Storm Brief</span></div>
<div data-testid="tweetText">Storm update: what to expect tonight</div>
<div data-testid="videoPlayer"><video poster="${thumb(p)}" src="https://video.twimg.com/amplify_video/${p.media}/vid/avc1/320x180/v.webm" muted playsinline preload="auto"></video></div></article></main>
<script>
// 与 X 网页一样：请求一次帖子数据；播放器用 XMLHttpRequest 下载主播放清单（插件只读旁听）
fetch('/i/api/graphql/vcoTest/TweetDetail?variables=1').then((r) => r.text());
${noMaster ? '' : `const x = new XMLHttpRequest(); x.open('GET', 'https://video.twimg.com/amplify_video/${p.media}/pl/master.m3u8'); x.send();`}
</script></body></html>`;
}

/**
 * 把 X 地址指向本机内容；返回取过的字幕文件地址（判断取到的是哪一条；ISS-183 用例里主清单记为 master）。
 * ISS-183 选项：noMaster 播放器不下载主清单（见 page()）；withMaster 帖子数据带主清单地址；delayMs 主清单晚这么久才回
 */
async function routeX(ctx: BrowserContext, p: XPost, o: { noMaster?: boolean; withMaster?: boolean; delayMs?: number } = {}): Promise<string[]> {
  const { noMaster = false, withMaster = noMaster, delayMs = 0 } = o;
  const subs: string[] = [];
  await ctx.route('https://x.com/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === `/StormBrief/status/${p.post}`) return route.fulfill({ status: 200, contentType: 'text/html', body: page(p, noMaster) });
    if (u.pathname.startsWith('/i/api/graphql/')) return route.fulfill({ status: 200, contentType: 'application/json', body: graphql(p, withMaster) });
    return route.fulfill({ status: 404, body: '' });
  });
  await ctx.route('https://video.twimg.com/**', async (route) => {
    const u = new URL(route.request().url());
    const base = `/amplify_video/${p.media}`;
    if (u.pathname === `${base}/pl/master.m3u8`) {
      if (withMaster) subs.push('master');
      if (delayMs) await new Promise((res) => setTimeout(res, delayMs));
      return route.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'application/x-mpegURL' }, body: master(p) });
    }
    const m = u.pathname.match(new RegExp(`^${base}/pl/subs/en-(auto|creator)(-0\\.vtt|\\.m3u8)$`));
    if (m) {
      subs.push(u.pathname);
      return route.fulfill({ status: 200, headers: { ...CORS, 'content-type': m[2] === '.m3u8' ? 'application/x-mpegURL' : 'text/vtt' }, body: m[2] === '.m3u8' ? subsPlaylist(p, m[1] as Kind) : vtt(m[1] as Kind) });
    }
    if (u.pathname === `${base}/vid/avc1/320x180/v.webm`) return route.fulfill(videoResponse(route.request().headers()['range']));
    return route.fulfill({ status: 404, headers: CORS, body: '' });
  });
  await ctx.route('https://pbs.twimg.com/**', (route) => route.fulfill({ status: 404, body: '' }));
  return subs;
}

// ---------------- 账户、插件、浮窗（做法同 f09_1.spec.ts） ----------------

async function withExtension(): Promise<BrowserContext> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-e2e-xcap-'));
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

/** 网站登录（插件自动跟随）+ 只有翻译服务（模拟）：X 平台自动字幕与人工字幕一样只要翻译 */
async function setup(ctx: BrowserContext): Promise<{ site: Page; email: string; sw: Worker }> {
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  const site = await ctx.newPage();
  const email = uniq();
  sql('delete from rate_limits'); // 仅测试库
  await site.goto(`${BASE}/login?next=/install`);
  await passwordLogin(site, email);
  await expect(site).toHaveURL(/\/install/);
  await expect.poll(() => sw.evaluate(async () => !!(await chrome.storage.local.get('refresh')).refresh), { timeout: 15000 }).toBe(true);
  const saved = await api(site, 'POST', '/model-profiles', { purpose: 'translation', protocol: 'openai_compatible', endpoint: 'https://api.example.com/v1', model: 'fast-model', api_key: 'sk-xcap-test-0001' });
  expect(saved.status).toBe(200);
  expect((await api(site, 'POST', `/model-profiles/${saved.body.id}/test`)).status).toBe(200);
  return { site, email, sw };
}

async function openPanel(ctx: BrowserContext, sw: Worker): Promise<Page> {
  const popupP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('popup.html'), timeout: 10000 });
  await sw.evaluate(() => chrome.windows.create({ url: chrome.runtime.getURL('popup.html'), type: 'popup', width: 380, height: 760, focused: false }));
  const popup = await popupP;
  await popup.waitForLoadState();
  return popup;
}

async function openPost(ctx: BrowserContext, p: XPost): Promise<{ page: Page; cdp: CDPSession }> {
  const pg = await ctx.newPage();
  await pg.goto(`https://x.com/StormBrief/status/${p.post}`);
  const v = pg.locator('[data-testid="videoPlayer"] video');
  await expect(v).toHaveJSProperty('readyState', 4, { timeout: 15000 });
  await v.click();
  await pg.evaluate(() => document.querySelector('video')!.play());
  return { page: pg, cdp: await ctx.newCDPSession(pg) };
}

interface OverlayState { present: boolean; visible: boolean; status: string; target: string; original: boolean }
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
  if (!host?.shadowRoots?.[0]) return { present: false, visible: false, status: '', target: '', original: false };
  const { object } = await cdp.send('DOM.resolveNode', { backendNodeId: host.shadowRoots[0].backendNodeId });
  const { result } = await cdp.send('Runtime.callFunctionOn', {
    objectId: object.objectId!,
    returnByValue: true,
    functionDeclaration: `function () {
      const q = (s) => this.querySelector(s); const tgt = q('.target'); const c = tgt.querySelector('.seg.cur');
      return { present: true, visible: !q('.overlay').hidden, status: q('.drag-handle .status').textContent, target: c ? c.textContent : tgt.textContent, original: tgt.classList.contains('original') };
    }`,
  });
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
const translated = (s: OverlayState) => s.visible && !s.original && /〔译〕/.test(s.target);
const setTime = (pg: Page, s: number) => pg.evaluate((t) => new Promise<void>((r) => { const v = document.querySelector('video')!; v.addEventListener('seeked', () => r(), { once: true }); v.currentTime = t; }), s);
const uid = (email: string) => sql(`select id from users where email = '${email}'`);
const newestJob = (email: string) => sql(`select id from jobs where owner_id = '${uid(email)}' order by created_at desc limit 1`);

// ---------------- 场景 ----------------

test('ISS-085：X 只有平台自动字幕 → 面板“X 平台自动字幕 → 翻译”、只调用翻译、浮窗出译文、完成后完整；再次打开加载已保存字幕；详情页来源', async () => {
  test.setTimeout(150_000);
  const p = post(1, ['auto']);
  const ctx = await withExtension();
  const subs = await routeX(ctx, p);
  try {
    const { site, email, sw } = await setup(ctx);
    const { page: pg, cdp } = await openPost(ctx, p);
    const popup = await openPanel(ctx, sw);
    await expect(popup.locator('.source-step')).toHaveText(/X 平台自动字幕 → 翻译/, { timeout: 20000 });
    await expect(popup.locator('.ext-body')).toContainText('这个视频没有作者上传的字幕，将用 X 平台自动生成的字幕翻译，可能有口头语或错字。');
    await popup.screenshot({ path: path.join(EVIDENCE, '01-x-auto-panel.png') });
    await popup.getByRole('button', { name: '开始翻译', exact: true }).click();
    await expect.poll(() => newestJob(email), { timeout: 15000 }).not.toBe('');
    const job = newestJob(email);
    expect(sql(`select config_snapshot->>'source_path' from jobs where id = '${job}'`)).toBe('platform_auto');
    expect(subs).toEqual([`/amplify_video/${p.media}/pl/subs/en-auto.m3u8`, `/amplify_video/${p.media}/pl/subs/en-auto-0.vtt`]); // 取的是自动字幕那一条
    await expect(popup.locator('.ext-status .badge')).toHaveText('X 平台自动字幕 → 翻译', { timeout: 15000 });
    await pg.bringToFront();
    const s = await waitOverlay(cdp, translated);
    expect(s.target).toContain('um so the storm'); // 原文来自自动字幕
    await expect.poll(() => sql(`select status from jobs where id = '${job}'`), { timeout: 60000 }).toBe('completed');
    const ver = sql(`select version_id from jobs where id = '${job}'`);
    expect(sql(`select v.status || '|' || t.source_type || '|' || (t.origin_evidence->>'kind') from subtitle_versions v join source_tracks t on t.id = v.source_track_id where v.id = '${ver}'`)).toBe('complete|platform_auto|auto');
    expect(sql(`select string_agg(distinct operation, ',') from usage_records where job_id = '${job}'`)).toBe('translate'); // 不识别声音
    await setTime(pg, 60);
    await waitOverlay(cdp, (o) => translated(o) && /part 20/.test(o.target), 8000); // 拖到 60 秒：立即是那一句的译文
    await pg.screenshot({ path: path.join(EVIDENCE, '02-x-auto-overlay.png') });
    // 再次打开（相当于关闭浏览器后再打开）：找到你保存的完整字幕 → 加载，不建任务
    await sw.evaluate(() => chrome.storage.session.remove(['jobs', 'saved', 'overlayHidden']));
    await popup.close();
    await pg.reload();
    await expect(pg.locator('[data-testid="videoPlayer"] video')).toHaveJSProperty('readyState', 4, { timeout: 15000 });
    const again = await openPanel(ctx, sw);
    await expect(again.locator('.ext-body')).toContainText('找到你保存的完整字幕', { timeout: 20000 });
    const jobs0 = sql(`select count(*) from jobs where owner_id = '${uid(email)}'`);
    await again.getByRole('button', { name: '加载已保存字幕', exact: true }).click();
    await waitOverlay(await ctx.newCDPSession(pg), (o) => o.visible && o.status === '已保存字幕');
    expect(sql(`select count(*) from jobs where owner_id = '${uid(email)}'`)).toBe(jobs0);
    // 网站详情：字幕来源
    const item = sql(`select id from library_items where subtitle_version_id = '${ver}'`);
    await site.goto(`${BASE}/library/${item}`);
    await expect(site.locator('main')).toContainText('X 平台自动字幕翻译', { timeout: 15000 });
    await site.screenshot({ path: path.join(EVIDENCE, '03-x-auto-detail.png'), fullPage: true });
  } finally {
    await ctx.close();
  }
});

test('ISS-085：X 作者字幕与自动字幕都有 → 仍是“人工字幕 → 翻译”，取的是作者那一条', async () => {
  test.setTimeout(120_000);
  const p = post(2, ['auto', 'creator']);
  const ctx = await withExtension();
  const subs = await routeX(ctx, p);
  try {
    const { email, sw } = await setup(ctx);
    const { page: pg, cdp } = await openPost(ctx, p);
    const popup = await openPanel(ctx, sw);
    await expect(popup.locator('.source-step')).toHaveText(/人工字幕 → 翻译/, { timeout: 20000 });
    await expect(popup.locator('.ext-body')).not.toContainText('X 平台自动');
    await popup.screenshot({ path: path.join(EVIDENCE, '04-x-both-panel.png') });
    await popup.getByRole('button', { name: '开始翻译', exact: true }).click();
    await expect.poll(() => newestJob(email), { timeout: 15000 }).not.toBe('');
    const job = newestJob(email);
    expect(sql(`select config_snapshot->>'source_path' from jobs where id = '${job}'`)).toBe('human_caption');
    expect(subs.every((u) => u.includes('en-creator'))).toBe(true); // 没有取自动字幕
    await expect(popup.locator('.ext-status .badge')).toHaveText('人工字幕 → 翻译', { timeout: 15000 });
    await pg.bringToFront();
    const s = await waitOverlay(cdp, translated);
    expect(s.target).toContain('Creator line');
    await expect.poll(() => sql(`select status from jobs where id = '${job}'`), { timeout: 60000 }).toBe('completed');
    expect(sql(`select t.source_type || '|' || (t.origin_evidence->>'label') from jobs j join subtitle_versions v on v.id = j.version_id join source_tracks t on t.id = v.source_track_id where j.id = '${job}'`)).toBe('human_caption|StormBrief.en_US.srt');
  } finally {
    await ctx.close();
  }
});

test('ISS-183：播放器还没下载主清单（面板先开）→ 插件按帖子数据里的清单地址读一次，仍认出“X 平台自动字幕 → 翻译”', async () => {
  test.setTimeout(120_000);
  const p = post(3, ['auto']);
  const ctx = await withExtension();
  const subs = await routeX(ctx, p, { noMaster: true });
  try {
    const { email, sw } = await setup(ctx);
    await openPost(ctx, p);
    const popup = await openPanel(ctx, sw);
    await expect(popup.locator('.source-step')).toHaveText(/X 平台自动字幕 → 翻译/, { timeout: 20000 }); // 改前：录视频声音
    expect(subs.filter((x) => x === 'master').length).toBe(1); // 插件自己读了一次（只读）
    await popup.screenshot({ path: path.join(EVIDENCE, '05-x-auto-no-master-panel.png') });
    await popup.getByRole('button', { name: '开始翻译', exact: true }).click();
    await expect.poll(() => newestJob(email), { timeout: 15000 }).not.toBe('');
    expect(sql(`select config_snapshot->>'source_path' from jobs where id = '${newestJob(email)}'`)).toBe('platform_auto');
  } finally {
    await ctx.close();
  }
});

test('ISS-183 审查低-3：主清单 2 秒后才读回来（超过原来 1.5 秒的识别时限）→ 仍认出“X 平台自动字幕 → 翻译”', async () => {
  test.setTimeout(120_000);
  const p = post(4, ['auto']);
  const ctx = await withExtension();
  const subs = await routeX(ctx, p, { noMaster: true, delayMs: 2000 });
  try {
    const { sw } = await setup(ctx);
    await openPost(ctx, p);
    const popup = await openPanel(ctx, sw);
    await expect(popup.locator('.source-step')).toHaveText(/X 平台自动字幕 → 翻译/, { timeout: 20000 });
    expect(subs.filter((x) => x === 'master').length).toBe(1);
  } finally {
    await ctx.close();
  }
});

test('ISS-183 审查低-3：播放器已经下载过主清单（插件旁听到）、帖子数据也带地址 → 插件不再自己读，主清单只被请求一次', async () => {
  test.setTimeout(120_000);
  const p = post(5, ['auto']);
  const ctx = await withExtension();
  const subs = await routeX(ctx, p, { withMaster: true });
  try {
    const { sw } = await setup(ctx);
    await openPost(ctx, p);
    const popup = await openPanel(ctx, sw);
    await expect(popup.locator('.source-step')).toHaveText(/X 平台自动字幕 → 翻译/, { timeout: 20000 });
    await popup.waitForTimeout(1000);
    expect(subs.filter((x) => x === 'master').length).toBe(1); // 只有播放器自己那一次
  } finally {
    await ctx.close();
  }
});
