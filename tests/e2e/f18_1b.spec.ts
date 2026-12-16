/**
 * F18.1b 开始记录看板数据：浏览器联调（模拟环境，独立测试服务 scripts/e2e-stack.sh；结果属“模拟”，不是真实网站证据）。
 * - 安装页点“下载插件”：照常下载到安装包，后端多一条下载（带第一次来时的来源域名与推广参数）。
 * - 插件第一次运行报“已安装”，登录后关联账户。
 * - 看字幕：播放中计时，暂停、隐藏字幕不计，2 倍速按真实时间；看完（不关页面）立刻报，后端记的秒数与实际看的时间相差不超过 3 秒；开始生成与加载算进每天使用。
 * - 同一页面换视频立刻报：controller.ts bind() 换视频时与看完同走 flushWatch；本文件只验证“看完”这一条路径。
 * 视频页为本机测试页（https://www.youtube.com/watch?v=… 指向带真实 <video> 的模拟页面），写法同 f09_1.spec.ts。
 */
import { chromium, expect, test, type BrowserContext, type Page, type Worker } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { passwordLogin } from './helpers/auth';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EXT_DIR = path.join(ROOT, 'apps/extension/dist-e2e');
const BASE = 'http://127.0.0.1:8810';
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
const VID = 'VcoStatsVd1';

const sql = (q: string) => execFileSync('psql', [DB, '-At', '-c', q], { encoding: 'utf8' }).trim();
const uniq = () => `f181b-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
const userId = (email: string) => sql(`select id from users where email = '${email}'`);

// ---------------- 测试视频与页面（同 f09_1） ----------------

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
const captions = (n: number) => JSON.stringify({ events: Array.from({ length: n }, (_, i) => ({ tStartMs: i * 2000, dDurationMs: 1900, segs: [{ utf8: `Line number ${i}.` }] })) });

function fakeYoutube(id: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${id} - YouTube</title>
<style>body{margin:0;font-family:sans-serif}#movie_player{width:800px;height:450px;margin:60px 0 0 40px;background:#000}#movie_player video{width:100%;height:100%}</style></head>
<body><div id="movie_player"><video class="html5-main-video" src="https://www.youtube.com/vco-test/v.webm" muted playsinline preload="auto"></video></div>
<script>
const pr = { videoDetails: { videoId: '${id}', title: 'VCO stats test ${id}', author: 'VCO test', lengthSeconds: '620', isLive: false }, playabilityStatus: { status: 'OK' },
  captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ languageCode: 'en', name: { simpleText: 'English' }, baseUrl: 'https://www.youtube.com/api/timedtext?v=${id}&lang=en', kind: '' }], audioTracks: [{ defaultCaptionTrackIndex: 0 }] } } };
document.getElementById('movie_player').getPlayerResponse = () => pr;
{ const p = document.getElementById('movie_player'); let cc = null;
  p.getOption = (m, k) => (k === 'track' ? cc : k === 'tracklist' ? [{ languageCode: 'en', kind: '' }] : null);
  p.setOption = (m, k, v) => { if (k !== 'track') return; cc = v && v.languageCode ? v : null; if (cc) fetch('/api/timedtext?v=' + p.getPlayerResponse().videoDetails.videoId + '&lang=' + cc.languageCode + '&pot=test&fmt=json3'); };
  p.loadModule = () => {}; p.unloadModule = () => { cc = null; }; }
fetch('/api/timedtext?v=${id}&lang=en&pot=test&fmt=json3');
</script></body></html>`;
}

async function routeYoutube(ctx: BrowserContext) {
  await ctx.route('https://www.youtube.com/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/watch') return route.fulfill({ status: 200, contentType: 'text/html', body: fakeYoutube(u.searchParams.get('v') ?? VID) });
    if (u.pathname === '/api/timedtext') return route.fulfill({ status: 200, contentType: 'application/json', body: captions(300) });
    if (u.pathname === '/vco-test/v.webm') return route.fulfill(videoResponse(route.request().headers()['range']));
    return route.fulfill({ status: 404, body: '' });
  });
}

async function withExtension(): Promise<BrowserContext> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-e2e-f181b-'));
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

const sw = async (ctx: BrowserContext): Promise<Worker> => ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
const video = (page: Page) => page.locator('#movie_player video');

// ---------------- 测试 ----------------

test('安装页下载：照常下载到安装包，后端记一条下载（来源域名与推广参数取第一次来时的）', async () => {
  sql('delete from rate_limits');
  // 不带插件的浏览器：带插件时插件首次安装会自己先打开安装页，先记下“直接打开”（只认第一次），与本测试的来源竞争（审查高-1）
  const browser = await chromium.launch({ channel: 'chromium' });
  const ctx = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 860 }, acceptDownloads: true });
  const page = await ctx.newPage();
  const before = Number(sql('select count(*) from extension_downloads'));
  const tag = `e2e-${Date.now()}`;
  // 第一次从别的网站带推广参数进来（只认第一次）；之后直接打开安装页
  await page.goto(`${BASE}/?utm_source=${tag}&utm_medium=post`, { referer: 'https://www.news.example.org/article' });
  await page.goto(`${BASE}/install?utm_source=later`);
  await page.getByRole('tab', { name: /^直接下载安装/ }).click();
  const link = page.locator('.tutorial a.btn.primary[download]');
  await expect(link).toHaveAttribute('href', `/api/v1/extension/download?ref=news.example.org&utm_source=${tag}&utm_medium=post`);
  const [dl] = await Promise.all([page.waitForEvent('download'), link.click()]);
  const latest = await (await fetch(`${BASE}/api/v1/extension/latest`)).json();
  expect(dl.suggestedFilename()).toBe(`vco-extension-${latest.version}.zip`);
  const file = await dl.path();
  expect(fs.statSync(file).size).toBe(latest.size_bytes);
  await expect.poll(() => Number(sql('select count(*) from extension_downloads'))).toBe(before + 1);
  expect(sql(`select version || '|' || coalesce(ref_domain, '') || '|' || (utm->>'utm_source') || '|' || (utm->>'utm_medium') from extension_downloads order by id desc limit 1`)).toBe(`${latest.version}|news.example.org|${tag}|post`);
  await browser.close();
});

test('插件第一次运行报“已安装”，登录后关联账户；看字幕计时（暂停、隐藏字幕不计，倍速按真实时间），看完立刻报；生成与加载算进每天使用', async () => {
  test.setTimeout(180_000);
  sql('delete from rate_limits');
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const worker = await sw(ctx);
  // 已安装：本机生成的随机编号报到后端
  await expect.poll(() => worker.evaluate(async () => ((await chrome.storage.local.get('install')).install as any)?.reported === true), { timeout: 15000 }).toBe(true);
  const iid = await worker.evaluate(async () => ((await chrome.storage.local.get('install')).install as any).id as string);
  expect(sql(`select kind || '|' || coalesce(version, '') || '|' || coalesce(browser_language, '') || '|' || coalesce(user_id, '') from extension_installs where install_id = '${iid}'`)).toMatch(/^install\|\d+\.\d+\.\d+\|zh-CN\|$/);

  // 网站登录（插件自动跟随）→ 安装编号关联到账户
  const site = await ctx.newPage();
  const email = uniq();
  await site.goto(`${BASE}/login?next=/install`);
  await passwordLogin(site, email);
  await expect.poll(() => worker.evaluate(async () => !!(await chrome.storage.local.get('refresh')).refresh), { timeout: 15000 }).toBe(true);
  const uid = userId(email);
  await expect.poll(() => sql(`select coalesce(user_id, '') from extension_installs where install_id = '${iid}'`), { timeout: 15000 }).toBe(uid);
  const saved = await api(site, 'POST', '/model-profiles', { purpose: 'translation', protocol: 'openai_compatible', endpoint: 'https://api.example.com/v1', model: 'fast-model', api_key: 'sk-f181b-test-0001' });
  expect((await api(site, 'POST', `/model-profiles/${saved.body.id}/test`)).status).toBe(200);

  // 开始翻译（面板）→ 等字幕出来
  const page = await ctx.newPage();
  await page.goto(`https://www.youtube.com/watch?v=${VID}`);
  await expect(video(page)).toHaveJSProperty('readyState', 4, { timeout: 15000 });
  const popupP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('popup.html'), timeout: 10000 });
  await worker.evaluate(() => chrome.windows.create({ url: chrome.runtime.getURL('popup.html'), type: 'popup', width: 380, height: 760, focused: false }));
  const popup = await popupP;
  const start = popup.getByRole('button', { name: '开始翻译' });
  await expect(start).toBeEnabled({ timeout: 20000 });
  await start.click();
  await expect.poll(() => sql(`select status from jobs where owner_id = '${uid}'`), { timeout: 30000 }).toBe('completed');
  await popup.close();
  expect(sql(`select generations from daily_usage where user_id = '${uid}'`)).toBe('1');
  expect(sql(`select (first_cue_ms is not null)::text from jobs where owner_id = '${uid}'`)).toBe('true');
  expect(sql(`select (first_generation_at is not null)::text from users where id = '${uid}'`)).toBe('true');

  // 看（按真实时间计）：1 倍速 10 秒 + 2 倍速 10 秒 → 暂停 8 秒 → 面板“隐藏字幕”后播放 10 秒 → 显示字幕 →
  // 拖到片尾（字幕到 600 秒为止，视频 620 秒，588 秒起播到结束约 32 秒）：看完不关页面也立刻报
  const v = (f: string) => page.evaluate(f);
  const panelToggle = async (name: string) => {
    const pp = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('popup.html'), timeout: 10000 });
    await worker.evaluate(() => chrome.windows.create({ url: chrome.runtime.getURL('popup.html'), type: 'popup', width: 380, height: 760, focused: false }));
    const p = await pp;
    await p.getByRole('button', { name }).click();
    await p.close();
    await page.bringToFront();
  };
  /** 插件后台已收到、还没报出去的毫秒数（正在累计的 + 待报的） */
  const pendingMs = () =>
    worker.evaluate(async () => {
      const w = (await chrome.storage.local.get('watch')).watch as any;
      const cur = Object.values(w?.current?.items ?? {}).reduce((a: number, x: any) => a + x, 0) as number;
      const q = (w?.queue ?? []).reduce((a: number, b: any) => a + (Object.values(b.items) as number[]).reduce((x, y) => x + y * 1000, 0), 0) as number;
      return cur + q;
    });
  const phases: Record<string, number> = {};
  await page.bringToFront();
  await v("(() => { const x = document.querySelector('video'); x.currentTime = 1; return x.play(); })()");
  await page.waitForTimeout(10_000);
  await v("document.querySelector('video').playbackRate = 2");
  await page.waitForTimeout(10_000);
  await v("(() => { const x = document.querySelector('video'); x.playbackRate = 1; x.pause(); })()");
  await page.waitForTimeout(8_000); // 暂停期间浮窗每 5 秒把攒下的交给插件后台
  phases.played = await pendingMs();
  await panelToggle('隐藏字幕');
  await v("document.querySelector('video').play()");
  await page.waitForTimeout(10_000);
  await v("document.querySelector('video').pause()");
  await page.waitForTimeout(6_000);
  phases.afterHidden = await pendingMs();
  await panelToggle('显示字幕');
  expect(sql(`select count(*) from daily_watch where user_id = '${uid}'`)).toBe('0'); // 还没到 5 分钟、没看完、没关页面：只在本机累计
  await v("new Promise((r) => { const x = document.querySelector('video'); x.addEventListener('seeked', r, { once: true }); x.currentTime = 588; })");
  await v("document.querySelector('video').play()");
  await expect.poll(() => page.evaluate(() => document.querySelector('video')!.ended), { timeout: 60_000 }).toBe(true);
  // 看完：不关页面，后端就收到（20 秒 + 片尾 32 秒：口径 A，字幕准备好后句子之间的停顿、最后一句之后都算）
  await expect.poll(() => Number(sql(`select coalesce(sum(seconds), 0) from daily_watch where user_id = '${uid}'`) || 0), { timeout: 15000 }).toBeGreaterThan(0);
  const watched = Number(sql(`select sum(seconds) from daily_watch where user_id = '${uid}'`));
  test.info().annotations.push({ type: '各段（毫秒）', description: JSON.stringify({ ...phases, recordedS: watched }) });
  expect(Math.abs(phases.played - 20_000), `播放 20 秒段记下 ${phases.played} 毫秒`).toBeLessThanOrEqual(2_000);
  expect(phases.afterHidden - phases.played, '隐藏字幕期间不计').toBeLessThanOrEqual(1_000);
  expect(Math.abs(watched - 52), `记下 ${watched} 秒，应约 52 秒（暂停、隐藏字幕期间不计，2 倍速按真实时间）`).toBeLessThanOrEqual(3);
  expect(sql(`select count(distinct video_id) from daily_watch where user_id = '${uid}'`)).toBe('1');
  await page.close();
  await expect.poll(() => worker.evaluate(async () => (((await chrome.storage.local.get('watch')).watch as any)?.queue ?? []).length)).toBe(0);
  expect(Number(sql(`select sum(seconds) from daily_watch where user_id = '${uid}'`))).toBeLessThanOrEqual(watched + 1); // 关页面不重复报

  // 加载已保存字幕：算一次“加载自己的”
  const ver = sql(`select id from subtitle_versions where owner_id = '${uid}'`);
  const r = await worker.evaluate(async (v) => {
    const s = await chrome.storage.local.get(null);
    const a = (await chrome.storage.session.get('access')).access as { token: string };
    const res = await fetch(`${(s as any).server ?? 'http://127.0.0.1:8810'}/api/v1/subtitle-versions/${v}/cues`, { headers: { authorization: `Bearer ${a.token}` } });
    return res.status;
  }, ver);
  expect(r).toBe(200);
  expect(sql(`select loads_own from daily_usage where user_id = '${uid}'`)).toBe('1');
  await ctx.close();
});
