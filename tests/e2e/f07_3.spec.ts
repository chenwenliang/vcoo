/**
 * F07.3 录视频声音与边看边出：浏览器联调（模拟环境）。
 * - 独立测试服务（scripts/e2e-stack.sh）+ 已加载的插件；识别与翻译为开发用模拟服务（按声音长度每 2 秒一句“Simulated speech n …”，译文加“〔译〕”）。
 *   结果属“模拟”，不是真实模型证据。
 * - 视频页为本机测试页：把 https://www.youtube.com/watch?v=… 指向带真实 <video>（有声音：每 3 秒说一句约 2.4 秒的话再停一下，循环）的页面，没有人工字幕。
 *   S2a 起后台用语音检测切段，嘟嘟声不算人声：测试视频的声音改用本机朗读（macOS say）生成的英语句子。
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
const EVIDENCE = path.resolve(ROOT, process.env.VCO_F073_EVIDENCE ?? `${process.env.VCO_EVIDENCE_DIR ?? '.dev-logs/e2e/evidence'}/f07_3`);
const BASE = 'http://127.0.0.1:8810';
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
const VID = 'VcoAudioVid';
const MUTE_VID = 'VcoNoAudioV';
const AD_VID = 'VcoAdSwapVd';
const VID2 = 'VcoAudioVi2';
const LOOP_VID = 'VcoLoopVid1';
const FILL_VID = 'VcoFillVd01'; // F09.3：30 秒有声音的视频（不循环）

fs.mkdirSync(EVIDENCE, { recursive: true });
const sql = (q: string) => execFileSync('psql', [DB, '-At', '-c', q], { encoding: 'utf8' }).trim();
const uniq = () => `f073-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;

// ---------------- 测试视频 ----------------

let withAudio: Buffer;
let shortAudio: Buffer;
let fillAudio: Buffer;
let noAudio: Buffer;

// 一句约 2.4 秒的英语朗读（macOS say），补静音到 3 秒；循环成测试视频的声音
function voiceUnit(): string {
  const unit = path.join(os.tmpdir(), 'vco-f073-voice-unit3.wav');
  if (!fs.existsSync(unit)) {
    const raw = path.join(os.tmpdir(), 'vco-f073-voice-raw.wav');
    execFileSync('say', ['-r', '215', '-o', raw, '--data-format=LEI16@48000', 'Hello there, this is a short test sentence.']);
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', raw, '-af', 'apad=whole_dur=3,atrim=0:3', unit]);
  }
  return unit;
}

function voiceVideo(file: string, seconds: number) {
  if (fs.existsSync(file)) return;
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=gray:s=320x180:r=10:d=${seconds}`, '-stream_loop', String(seconds / 3 - 1), '-i', voiceUnit(), '-c:v', 'libvpx', '-b:v', '40k', '-c:a', 'libopus', '-b:a', '32k', '-shortest', file]);
}

test.beforeAll(() => {
  const a = path.join(os.tmpdir(), 'vco-f073-voice-300.webm');
  voiceVideo(a, 300); // 有声音的视频：每 3 秒一句，循环 300 秒
  const n = path.join(os.tmpdir(), 'vco-f073-silent-video-60.webm');
  if (!fs.existsSync(n)) execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=gray:s=320x180:r=10:d=60', '-c:v', 'libvpx', '-b:v', '40k', n]);
  const sh = path.join(os.tmpdir(), 'vco-f073-voice-12.webm');
  voiceVideo(sh, 12);
  shortAudio = fs.readFileSync(sh);
  const fill = path.join(os.tmpdir(), 'vco-f073-voice-30.webm');
  voiceVideo(fill, 30);
  fillAudio = fs.readFileSync(fill);
  withAudio = fs.readFileSync(a);
  noAudio = fs.readFileSync(n);
});

function videoResponse(data: Buffer, range: string | undefined) {
  const m = /bytes=(\d+)-(\d*)/.exec(range ?? '');
  const total = data.length;
  if (!m) return { status: 200, headers: { 'content-type': 'video/webm', 'accept-ranges': 'bytes', 'content-length': String(total) }, body: data };
  const start = Number(m[1]);
  const end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
  return { status: 206, headers: { 'content-type': 'video/webm', 'accept-ranges': 'bytes', 'content-range': `bytes ${start}-${end}/${total}`, 'content-length': String(end - start + 1) }, body: data.subarray(start, end + 1) };
}

/** 没有人工字幕的 YouTube 测试页；adSwap：先播 6 秒“片头广告”（播放器带 ad-showing），再给同一个视频元素换上正片来源（与 YouTube 相同） */
function fakeYoutube(id: string, title: string, src: string, seconds: number, adSwap = false, loop = false): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title} - YouTube</title>
<style>body{margin:0;font-family:sans-serif}#movie_player{width:800px;height:450px;margin:60px 0 0 40px;background:#000}#movie_player video{width:100%;height:100%}.below{margin:16px 40px;height:1400px}</style></head>
<body><div id="movie_player"><video class="html5-main-video" src="${src}" muted playsinline preload="auto"${loop ? ' loop' : ''}></video></div>
<div class="below"><h1 id="title">${title}</h1></div>
<script>
const pr = { videoDetails: { videoId: '${id}', title: '${title}', author: 'VCO test', lengthSeconds: '${seconds}', isLive: false }, playabilityStatus: { status: 'OK' }, captions: { playerCaptionsTracklistRenderer: { captionTracks: [] } } };
document.getElementById('movie_player').getPlayerResponse = () => pr;
// 与真实播放器一样：插件让播放器打开某种语言的字幕时，播放器自己请求一次（插件只在取字幕期间旁听，S2b）
{ const p = document.getElementById('movie_player'); let cc = null;
  p.getOption = (m, k) => (k === 'track' ? cc : k === 'tracklist' ? [{ languageCode: 'en', kind: '' }] : null);
  p.setOption = (m, k, v) => { if (k !== 'track') return; cc = v && v.languageCode ? v : null; if (cc) fetch('/api/timedtext?v=' + p.getPlayerResponse().videoDetails.videoId + '&lang=' + cc.languageCode + '&pot=test&fmt=json3'); };
  p.loadModule = () => {}; p.unloadModule = () => { cc = null; }; }
${adSwap ? `const mp = document.getElementById('movie_player'); mp.classList.add('ad-showing');
document.querySelector('video').addEventListener('playing', () => setTimeout(() => { const v = document.querySelector('video'); mp.classList.remove('ad-showing'); v.src = '${src}?main'; v.play(); }, 6000), { once: true });` : ''}
</script></body></html>`;
}

async function routeYoutube(ctx: BrowserContext) {
  await ctx.route('https://www.youtube.com/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/watch') {
      const v = u.searchParams.get('v') ?? VID;
      if (v === LOOP_VID) return route.fulfill({ status: 200, contentType: 'text/html', body: fakeYoutube(v, 'Short looping video', '/vco-test/short.webm', 12, false, true) });
      if (v === FILL_VID) return route.fulfill({ status: 200, contentType: 'text/html', body: fakeYoutube(v, 'Thirty second video', '/vco-test/fill.webm', 30) });
      return route.fulfill({ status: 200, contentType: 'text/html', body: v === MUTE_VID ? fakeYoutube(v, 'No audio track', '/vco-test/silent.webm', 60) : fakeYoutube(v, 'VCO audio test', '/vco-test/speech.webm', 300, v === AD_VID) });
    }
    if (u.pathname === '/vco-test/speech.webm') return route.fulfill(videoResponse(withAudio, route.request().headers()['range']));
    if (u.pathname === '/vco-test/silent.webm') return route.fulfill(videoResponse(noAudio, route.request().headers()['range']));
    if (u.pathname === '/vco-test/short.webm') return route.fulfill(videoResponse(shortAudio, route.request().headers()['range']));
    if (u.pathname === '/vco-test/fill.webm') return route.fulfill(videoResponse(fillAudio, route.request().headers()['range']));
    return route.fulfill({ status: 404, body: '' });
  });
}

// ---------------- 账户与插件 ----------------

async function withExtension(locale = 'zh-CN'): Promise<BrowserContext> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-f073-'));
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

async function addProfile(site: Page, purpose: 'translation' | 'asr', model: string) {
  const saved = await api(site, 'POST', '/model-profiles', { purpose, protocol: 'openai_compatible', endpoint: 'https://api.example.com/v1', model, api_key: `sk-f073-${purpose}-0001` });
  expect(saved.status).toBe(200);
  const tested = await api(site, 'POST', `/model-profiles/${saved.body.id}/test`);
  expect(tested.status).toBe(200);
}

/** 网站登录（插件自动跟随）+ 配置翻译与识别服务（模拟） */
async function setup(ctx: BrowserContext, { asr = 'whisper-1', translation = 'test-model', lang = 'zh', buffering = false } = {}): Promise<{ site: Page; email: string; sw: Worker }> {
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  const site = await ctx.newPage();
  const email = uniq();
  sql('delete from rate_limits'); // 仅测试库：本文件登录次数多，清掉按来源的次数计数，避免影响后面的测试（与 f09_1 相同）
  // 仅测试库：结束前面测试留下的录音任务（关浏览器不会结束任务，它们还有声音在排队），测试服务只有一个处理程序，不让它们占着
  sql(`update jobs set status = 'failed', finished_at = now(), lease_owner = null, capture = capture || '{"drain": false}'::jsonb where config_snapshot->>'source_path' = 'audio' and (status in ('created','probing','awaiting_capture','running','blocked_configuration') or (status = 'cancelled' and (capture->>'drain')::boolean))`);
  await site.goto(`${BASE}/login?next=/install`);
  await passwordLogin(site, email);
  await expect(site).toHaveURL(/\/install/);
  await expect.poll(async () => (await api(site, 'GET', '/me')).status, { timeout: 15000 }).toBe(200);
  if (lang !== 'zh') await api(site, 'PATCH', '/me/preferences', { ui_language: lang });
  // 本文件测“边看边出”（来源 C）：关掉字幕缓冲（S2b），即“开关关闭”这条路径；字幕缓冲与提前拿声音见 s2b.spec.ts
  if (!buffering) await api(site, 'PATCH', '/me/preferences', { subtitle_buffering: false });
  await addProfile(site, 'translation', translation);
  if (asr) await addProfile(site, 'asr', asr);
  return { site, email, sw };
}

async function openPanel(ctx: BrowserContext, sw: Worker): Promise<Page> {
  const popupP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('popup.html'), timeout: 10000 });
  await sw.evaluate(() => chrome.windows.create({ url: chrome.runtime.getURL('popup.html'), type: 'popup', width: 380, height: 900, focused: false }));
  const popup = await popupP;
  await popup.waitForLoadState();
  return popup;
}

/** 打开视频页并像用户一样点一下视频、开始播放 */
async function openVideo(ctx: BrowserContext, id = VID): Promise<{ page: Page; cdp: CDPSession }> {
  const page = await ctx.newPage();
  await page.goto(`https://www.youtube.com/watch?v=${id}`);
  await expect(page.locator('#movie_player video')).toHaveJSProperty('readyState', 4, { timeout: 15000 });
  await page.locator('#movie_player video').click();
  await page.evaluate(() => document.querySelector('video')!.play());
  return { page, cdp: await ctx.newCDPSession(page) };
}

// ---------------- 浮窗（closed shadow root） ----------------

interface OverlayState {
  present: boolean;
  visible: boolean;
  status: string;
  sim: string;
  source: string | null;
  target: string;
  marked: boolean;
  footer: string;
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
  if (!id) return { present: false, visible: false, status: '', sim: '', source: null, target: '', marked: false, footer: '' };
  const { result } = await cdp.send('Runtime.callFunctionOn', {
    objectId: id,
    returnByValue: true,
    functionDeclaration: `function () {
      const q = (s) => this.querySelector(s);
      const box = q('.overlay'); const src = q('.source'); const tgt = q('.target');
      const cur = (el) => { const c = el.querySelector('.seg.cur'); return c ? c.textContent : el.textContent; };
      return { present: true, visible: !box.hidden, status: q('.drag-handle .status').textContent, sim: q('.drag-handle .sim').hidden ? '' : q('.drag-handle .sim').textContent,
        source: src.hidden ? null : cur(src), target: cur(tgt), marked: !!tgt.querySelector('mark:not([hidden])'), footer: q('.overlay-footer').textContent };
    }`,
  });
  return result.value as OverlayState;
}

async function waitOverlay(cdp: CDPSession, pred: (s: OverlayState) => boolean, timeout = 20000): Promise<OverlayState> {
  const t0 = Date.now();
  let s = await overlay(cdp);
  // 沿途出现过的状态（M2.9 查 ISS-056：失败时看清等待期间浮窗实际显示了什么）
  const seen: string[] = [];
  let last = '';
  const note = (x: OverlayState) => {
    const k = x.present ? `${x.visible ? '' : '[隐藏]'}${x.status}｜${x.footer}` : '无浮窗';
    if (k !== last) seen.push(`${((Date.now() - t0) / 1000).toFixed(1)}s ${(last = k)}`);
  };
  note(s);
  while (!pred(s)) {
    if (Date.now() - t0 > timeout) throw new Error(`overlay state not reached: ${JSON.stringify(s)}；沿途：${seen.join(' → ')}`);
    await new Promise((r) => setTimeout(r, 200));
    s = await overlay(cdp);
    note(s);
  }
  return s;
}

const jobOf = (email: string) => {
  const [id, status, error] = sql(`select j.id || '|' || j.status || '|' || coalesce(j.error_code,'') from jobs j join users u on u.id = j.owner_id where u.email = '${email}' order by j.created_at desc limit 1`).split('|');
  return { id, status, error };
};
const chunkCount = (jobId: string) => Number(sql(`select count(*) from job_chunks where job_id = '${jobId}'`));
const setTime = (page: Page, s: number) => page.evaluate((t) => new Promise<void>((r) => { const v = document.querySelector('video')!; v.addEventListener('seeked', () => r(), { once: true }); v.currentTime = t; }), s);

// ---------------- 测试 ----------------

test('边看边出主流程：只有开始翻译（S2b 去掉开始方式）→ 录音 → 字幕稍晚 → 暂停 → 拖动 → 2 倍速 → 停止（已收到的声音处理完）→ 再次打开加载', async () => {
  test.setTimeout(240_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  const { page, cdp } = await openVideo(ctx);
  await page.evaluate(() => document.querySelector('video')!.pause());
  const popup = await openPanel(ctx, sw);
  // S2b：不再让你选“开始方式”，只有来源说明与“开始翻译”
  await expect(popup.locator('.source-step')).toContainText('视频声音 → 识别 → 翻译', { timeout: 20000 });
  await expect(popup.locator('input[name=start-mode]')).toHaveCount(0);
  await expect(popup.locator('.start-mode')).toHaveCount(0);
  await expect(popup.getByText('预跑')).toHaveCount(0);
  await popup.screenshot({ path: `${EVIDENCE}/01-start-zh.png`, fullPage: true });
  await popup.getByRole('button', { name: '开始翻译' }).click();
  // 视频还暂停着：浮窗出现，状态“等待播放”
  let s = await waitOverlay(cdp, (x) => x.visible && x.status === '等待播放');
  expect(s.footer).toContain('边看边出 · 字幕会稍晚');
  expect(s.sim).toBe('模拟');
  // 用户 2026-10-11 选 A：视频暂停时面板说明“已暂停”，进度条不显示进行中
  await expect(popup.locator('.ext-status')).toContainText('已暂停 · 继续播放后接着生成字幕', { timeout: 15000 });
  await expect(popup.locator('.ext-status .progress-track.paused')).toHaveCount(1);
  await popup.screenshot({ path: `${EVIDENCE}/02a-panel-paused.png`, fullPage: true });
  const job = jobOf(email);
  expect(chunkCount(job.id)).toBe(0); // 暂停时不录
  // 播放：字幕约晚几秒出现，按视频时间对准
  const t0 = Date.now();
  await page.evaluate(() => document.querySelector('video')!.play());
  s = await waitOverlay(cdp, (x) => x.marked && x.target.startsWith('〔译〕Simulated speech'), 30000);
  const lag = (Date.now() - t0) / 1000;
  expect(s.status).not.toBe('等待播放');
  expect(s.footer).toMatch(/边看边出 · 字幕会稍晚|延迟字幕 · 时间轴保持原始位置/);
  await page.screenshot({ path: `${EVIDENCE}/02-live-subtitle.png` });
  // S2b（D5、N4）：录音不加载任何插件文件，网页的资源记录里看不到 VCO 的编号
  const devId = fs.readFileSync(path.join(ROOT, 'apps/extension/dev-extension-id.txt'), 'utf8').trim();
  const seenUrls = await page.evaluate(() => performance.getEntriesByType('resource').map((e) => e.name).filter((n) => n.startsWith('chrome-extension://')));
  console.log('extension urls visible to page:', JSON.stringify(seenUrls));
  expect(seenUrls.filter((u) => u.includes(devId))).toEqual([]);
  // 网站常用的探测办法：从网页直接请求插件文件。插件不对网页开放任何文件，请求不到
  const probe = await page.evaluate((u) => fetch(u).then((r) => r.status, () => 'blocked'), `chrome-extension://${devId}/worklet.js`);
  expect(probe).toBe('blocked');
  await expect(popup.locator('.ext-status')).toContainText('正在边看边出生成字幕，字幕会比说话稍晚。', { timeout: 15000 });
  await expect(popup.locator('.ext-status .progress-track.paused')).toHaveCount(0);
  await expect(popup.locator('.ext-status')).toContainText(/已收到 \d\d:\d\d 的声音 · 已出 \d+ 句字幕/, { timeout: 15000 });
  await expect(popup.getByText('服务商暂时限制了请求次数，稍后自动继续')).toHaveCount(0); // 录音路径每秒排一次处理，不是限流
  await popup.screenshot({ path: `${EVIDENCE}/03-panel-running.png`, fullPage: true });
  // 字幕时间在视频里：第一句从 0 秒附近开始
  const first = sql(`select start_ms from translated_cues t join jobs j on j.version_id = t.version_id where j.id = '${job.id}' order by start_ms limit 1`);
  expect(Number(first)).toBeLessThan(3000);
  // 暂停：不再录音、状态“等待播放”；面板“已暂停”
  await page.evaluate(() => document.querySelector('video')!.pause());
  await waitOverlay(cdp, (x) => x.status === '等待播放');
  await expect(popup.locator('.ext-status')).toContainText('已暂停 · 继续播放后接着生成字幕', { timeout: 5000 });
  // S3：暂停后插件在没有新声音 2.5 秒时把手上最后一小段（暂停前录的）切下上传；等它传完再看“之后不再上传”
  await page.waitForTimeout(4500);
  const c1 = chunkCount(job.id);
  await page.waitForTimeout(3000);
  expect(chunkCount(job.id)).toBe(c1);
  // 拖动到 1 分钟处继续：换新段
  await setTime(page, 60);
  await page.evaluate(() => document.querySelector('video')!.play());
  await expect.poll(() => Number(sql(`select coalesce(max(epoch), 0) from job_chunks where job_id = '${job.id}'`)), { timeout: 15000 }).toBeGreaterThanOrEqual(1);
  s = await waitOverlay(cdp, (x) => x.marked && x.target.startsWith('〔译〕Simulated speech') && x.status !== '等待播放', 30000);
  await expect.poll(() => Number(sql(`select count(*) from translated_cues t join jobs j on j.version_id = t.version_id where j.id = '${job.id}' and t.start_ms >= 59000`)), { timeout: 30000 }).toBeGreaterThan(0);
  // 2 倍速：时间点记下倍速
  await page.evaluate(() => (document.querySelector('video')!.playbackRate = 2));
  await expect.poll(() => sql(`select count(*) from job_chunks where job_id = '${job.id}' and media_intervals @> '[{"r": 2}]'`), { timeout: 15000 }).not.toBe('0');
  // 停止任务：录音立即停止；已收到的声音处理完，字幕保存为部分
  await popup.reload();
  await popup.getByRole('button', { name: '停止任务' }).click();
  await popup.getByRole('button', { name: '停止并保留字幕' }).click();
  await expect.poll(() => jobOf(email).status, { timeout: 15000 }).toBe('cancelled');
  await page.waitForTimeout(1500);
  const c2 = chunkCount(job.id);
  await page.waitForTimeout(3000);
  expect(chunkCount(job.id)).toBe(c2);
  await expect.poll(() => sql(`select coalesce((capture->>'drain')::text, '') from jobs where id = '${job.id}'`), { timeout: 30000 }).toBe('false');
  expect(sql(`select count(*) from asr_segments where job_id = '${job.id}' and status = 'pending'`)).toBe('0');
  expect(sql(`select v.status from subtitle_versions v join jobs j on j.version_id = v.id where j.id = '${job.id}'`)).toBe('partial');
  console.log(`first subtitle after ~${lag.toFixed(1)} s (simulated models)`);
  // 再次打开（F09.1）：找到保存的（部分）字幕；F09.3 起部分字幕的按钮为“加载并接着生成”与“只加载”
  await popup.close();
  await page.reload();
  await expect(page.locator('#movie_player video')).toHaveJSProperty('readyState', 4, { timeout: 15000 });
  const again = await openPanel(ctx, sw);
  await expect(again.getByRole('button', { name: '用这份，补上缺的部分' })).toBeVisible({ timeout: 20000 });
  await expect(again.getByRole('button', { name: '只看已有的部分' })).toBeVisible();
  await again.screenshot({ path: `${EVIDENCE}/04-reopen-found.png`, fullPage: true });
  await ctx.close();
});

test('录不到声音：说明原因，不建任务、不花钱', async () => {
  test.setTimeout(90_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  await openVideo(ctx, MUTE_VID);
  const popup = await openPanel(ctx, sw);
  await popup.getByRole('button', { name: '开始翻译' }).click({ timeout: 20000 });
  await expect(popup.getByText('这个视频录不到声音（可能受版权保护，或视频本身没有声音），暂不支持生成字幕。')).toBeVisible({ timeout: 15000 });
  await popup.screenshot({ path: `${EVIDENCE}/05-no-audio.png`, fullPage: true });
  expect(jobOf(email).id).toBe('');
  await ctx.close();
});

test('浏览器不能做语音检测或 Opus 压缩（ISS-181 S3-Q4）：提示“不支持”，不试录、不建任务、不花钱', async () => {
  test.setTimeout(90_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  await openVideo(ctx, VID);
  // 模拟这台电脑的浏览器不行：插件隐藏页面对“开始前检查”回答不行（其余消息照常）
  await sw.evaluate(() => {
    const rt = chrome.runtime as any;
    const real = rt.sendMessage.bind(rt);
    rt.sendMessage = (m: any, ...a: any[]) => (m?.type === 'vco.seg.check' ? Promise.resolve({ ok: false, vad: false, opus: true }) : real(m, ...a));
  });
  const popup = await openPanel(ctx, sw);
  await popup.getByRole('button', { name: '开始翻译' }).click({ timeout: 20000 });
  await expect(popup.getByText('当前浏览器版本不支持录视频声音，请把 Chrome 更新到最新版本后再试。')).toBeVisible({ timeout: 15000 });
  await popup.screenshot({ path: `${EVIDENCE}/s3-unsupported.png`, fullPage: true });
  expect(jobOf(email).id).toBe('');
  await ctx.close();
});

test('录音中途插件隐藏页面被浏览器关掉（ISS-181 S3 独立审查 H2）：记缺口、换新段，重建隐藏页面后继续出字幕', async () => {
  test.setTimeout(150_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  const { page, cdp } = await openVideo(ctx);
  const popup = await openPanel(ctx, sw);
  await popup.getByRole('button', { name: '开始翻译' }).click({ timeout: 20000 });
  await waitOverlay(cdp, (x) => x.marked, 30000);
  const job = jobOf(email);
  await expect.poll(() => chunkCount(job.id), { timeout: 30000 }).toBeGreaterThan(0);
  const epochBefore = Number(sql(`select max(epoch) from job_chunks where job_id = '${job.id}'`));
  await sw.evaluate(() => chrome.offscreen.closeDocument());
  // 录音一方 8 秒没收到回声就当隐藏页面没了：手上的声音记缺口、换新段、请插件后台重建隐藏页面
  await expect.poll(() => Number(sql(`select coalesce(capture->>'gap_ms','0') from jobs where id = '${job.id}'`)), { timeout: 40000 }).toBeGreaterThan(0);
  await expect.poll(() => Number(sql(`select count(*) from job_chunks where job_id = '${job.id}' and epoch > ${epochBefore}`)), { timeout: 40000 }).toBeGreaterThan(0);
  expect(await sw.evaluate(() => chrome.offscreen.hasDocument())).toBe(true);
  // 继续出字幕：新段号（关掉之后录的声音）里有译好的句子（句子编号 a<段号>.<帧号>，第一次生成的任务段号起点为 0）——只数新段号，
  // 不把关掉之前已上传的段处理完算进去（复核低 5）
  await expect
    .poll(() => Number(sql(`select count(*) from translated_cues t join jobs j on j.version_id = t.version_id where j.id = '${job.id}' and t.cue_id ~ '^a[0-9]+[.]' and split_part(substr(t.cue_id, 2), '.', 1)::int > ${epochBefore}`)), { timeout: 60000 })
    .toBeGreaterThan(0);
  await page.screenshot({ path: `${EVIDENCE}/s3-offscreen-closed.png` });
  await ctx.close();
});

test('没有配置识别服务：需要处理 → 配置后恢复任务，继续出字幕', async () => {
  test.setTimeout(150_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { site, email, sw } = await setup(ctx, { asr: '' });
  const { cdp } = await openVideo(ctx);
  const popup = await openPanel(ctx, sw);
  await popup.getByRole('button', { name: '开始翻译' }).click({ timeout: 20000 });
  await expect(popup.locator('.ext-status')).toContainText('需要处理', { timeout: 20000 });
  await expect(popup.getByRole('button', { name: '前往配置' })).toBeVisible();
  await expect(popup.getByRole('button', { name: '配置完成，恢复任务' })).toBeVisible();
  await popup.screenshot({ path: `${EVIDENCE}/06-blocked-asr.png`, fullPage: true });
  expect(jobOf(email)).toMatchObject({ status: 'blocked_configuration', error: 'configuration.asr_missing' });
  // 还没配置就点恢复：说明还不能恢复
  await popup.getByRole('button', { name: '配置完成，恢复任务' }).click();
  await expect.poll(() => jobOf(email).status, { timeout: 15000 }).toBe('blocked_configuration');
  await expect(popup.locator('.ext-status')).toContainText('需要处理', { timeout: 15000 });
  await addProfile(site, 'asr', 'whisper-1');
  await popup.getByRole('button', { name: '配置完成，恢复任务' }).click();
  await expect.poll(() => jobOf(email).status, { timeout: 20000 }).toBe('running');
  await waitOverlay(cdp, (x) => x.marked && x.target.startsWith('〔译〕Simulated speech'), 40000);
  await ctx.close();
});

test('识别服务密钥失效：面板写“语音识别服务…”，不写“翻译服务…”（ISS-051）', async () => {
  test.setTimeout(120_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  // 仅测试库：配置测试通过后识别服务改为模拟“密钥无效”（模型名含 fail-auth → 401），模拟任务中途密钥失效
  sql(`update model_profiles set model = 'whisper-1-fail-auth' where purpose = 'asr' and owner_id = (select id from users where email = '${email}')`);
  await openVideo(ctx);
  const popup = await openPanel(ctx, sw);
  await popup.getByRole('button', { name: '开始翻译' }).click({ timeout: 20000 });
  await expect(popup.locator('.ext-status')).toContainText('需要处理', { timeout: 40000 });
  await expect(popup.getByText('语音识别服务密钥无效或没有权限。', { exact: false })).toBeVisible({ timeout: 15000 });
  await expect(popup.getByText('翻译服务密钥无效或没有权限。', { exact: false })).toHaveCount(0);
  await popup.screenshot({ path: `${EVIDENCE}/06b-blocked-asr-auth.png`, fullPage: true });
  expect(jobOf(email)).toMatchObject({ status: 'blocked_configuration', error: 'model.auth_failed' });
  await ctx.close();
});

test('断网：30 秒内恢复补传不丢；超过 30 秒提示缺口并从当前位置继续', async () => {
  test.setTimeout(180_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  const { page, cdp } = await openVideo(ctx);
  const popup = await openPanel(ctx, sw);
  await popup.getByRole('button', { name: '开始翻译' }).click({ timeout: 20000 });
  await waitOverlay(cdp, (x) => x.marked, 30000);
  const job = jobOf(email);
  const offline = (on: boolean) =>
    sw.evaluate((v) => {
      const g = globalThis as any;
      g.__realFetch ??= g.fetch;
      g.fetch = v ? (u: any, o: any) => (String(u).includes('/audio-segments') ? Promise.reject(new TypeError('offline (test)')) : g.__realFetch(u, o)) : g.__realFetch;
    }, on);
  // 断 6 秒：浮窗“连接中断，正在恢复…”；恢复后补传，声音不缺
  await offline(true);
  await waitOverlay(cdp, (x) => x.footer.includes('连接中断，正在恢复…'), 15000);
  await page.screenshot({ path: `${EVIDENCE}/07-net-retrying.png` });
  await page.waitForTimeout(5000);
  await offline(false);
  await waitOverlay(cdp, (x) => x.footer.includes('边看边出 · 字幕会稍晚') || x.footer.includes('延迟字幕'), 20000);
  expect(sql(`select coalesce(capture->>'gap_ms','0') from jobs where id = '${job.id}'`)).toBe('0');
  // 连续的序号没有缺：0..max 都在
  expect(sql(`select (max(seq) + 1 - count(*))::text from job_chunks where job_id = '${job.id}'`)).toBe('0');
  // 断 36 秒：超过 30 秒的声音丢弃（缺口），提示后换新段继续
  const epochBefore = Number(sql(`select max(epoch) from job_chunks where job_id = '${job.id}'`));
  await offline(true);
  await waitOverlay(cdp, (x) => x.footer.includes('连接中断超过 30 秒，这一段字幕会缺失'), 50000);
  await page.screenshot({ path: `${EVIDENCE}/08-net-gap.png` });
  await offline(false);
  await expect.poll(() => Number(sql(`select coalesce(capture->>'gap_ms','0') from jobs where id = '${job.id}'`)), { timeout: 20000 }).toBeGreaterThan(29_000);
  await expect.poll(() => Number(sql(`select max(epoch) from job_chunks where job_id = '${job.id}'`)), { timeout: 20000 }).toBeGreaterThan(epochBefore);
  await ctx.close();
});

test('上传声音被判过快（ISS-200，模拟 429）：按后端给的秒数再试、不是 1 秒；被拒的那段之后收下且只有一行，不记缺口', async () => {
  test.setTimeout(150_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  const { page, cdp } = await openVideo(ctx);
  const popup = await openPanel(ctx, sw);
  await popup.getByRole('button', { name: '开始翻译' }).click({ timeout: 20000 });
  await waitOverlay(cdp, (x) => x.marked, 30000);
  const job = jobOf(email);
  // 插件后台截住接下来 2 次声音上传，回答 429 audio.rate_limited、retry_after_s: 2（模拟：真实后端要 1 分钟内收到 150 秒以上声音才会这样回答）。
  // 用 2 秒而不是 5 秒：证明插件跟着后端给的数走。每次上传记下时刻、段号与回答
  await sw.evaluate(() => {
    const g = globalThis as any;
    g.__realFetch ??= g.fetch;
    g.__uploads = [];
    let reject = 2;
    g.fetch = async (u: any, o: any) => {
      if (!String(u).includes('/audio-segments')) return g.__realFetch(u, o);
      const b = JSON.parse(o.body);
      if (reject > 0) {
        reject--;
        g.__uploads.push({ t: Date.now(), epoch: b.epoch, seq: b.seq, status: 429 });
        return new Response(JSON.stringify({ code: 'audio.rate_limited', message: 'audio.rate_limited', retryable: true, request_id: 'e2e-iss200', details: { retry_after_s: 2 } }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '2' } });
      }
      const r = await g.__realFetch(u, o);
      const body = await r.clone().json().catch(() => null);
      g.__uploads.push({ t: Date.now(), epoch: b.epoch, seq: b.seq, status: r.status, accepted: body?.accepted ?? null, duplicate: body?.duplicate ?? null });
      return r;
    };
  });
  // ① 页面：被拒期间浮窗“连接中断，正在恢复…”（说法这次不改，用户 2026-11-14）
  await waitOverlay(cdp, (x) => x.footer.includes('连接中断，正在恢复…'), 30000);
  await page.screenshot({ path: `${EVIDENCE}/iss200-01-rate-limited.png` });
  await expect.poll(() => sw.evaluate(() => (globalThis as any).__uploads.filter((x: any) => x.status === 200).length), { timeout: 30000 }).toBeGreaterThan(1);
  const uploads: { t: number; epoch: number; seq: number; status: number; accepted?: boolean | null; duplicate?: boolean | null }[] = await sw.evaluate(() => {
    const g = globalThis as any;
    g.fetch = g.__realFetch; // 恢复插件后台的网络请求函数
    return g.__uploads;
  });
  const rows = sql(`select string_agg(concat_ws(':', epoch, seq, sample_start, sample_end, to_char(created_at, 'HH24:MI:SS.MS')), ' ' order by epoch, seq) from job_chunks where job_id = '${job.id}'`);
  fs.mkdirSync(EVIDENCE, { recursive: true });
  fs.writeFileSync(`${EVIDENCE}/iss200-uploads-db.json`, JSON.stringify({ job: job.id, uploads, job_chunks: rows.split(' '), gap_ms: sql(`select coalesce(capture->>'gap_ms','0') from jobs where id = '${job.id}'`) }, null, 2));
  // ② 请求：前两次被拒，第三次是同一段重传并被收下；每次间隔至少 2 秒（改前 1 秒）
  const [a, b, c] = uploads;
  expect([a.status, b.status, c.status]).toEqual([429, 429, 200]);
  expect([b.epoch, b.seq, c.epoch, c.seq]).toEqual([a.epoch, a.seq, a.epoch, a.seq]);
  expect(c).toMatchObject({ accepted: true, duplicate: false });
  expect(b.t - a.t).toBeGreaterThanOrEqual(1900);
  expect(c.t - b.t).toBeGreaterThanOrEqual(1900);
  expect(b.t - a.t).toBeLessThan(3500);
  // ① 页面：恢复后照常出字幕
  await waitOverlay(cdp, (x) => x.footer.includes('边看边出 · 字幕会稍晚') || x.footer.includes('延迟字幕'), 20000);
  await page.screenshot({ path: `${EVIDENCE}/iss200-02-recovered.png` });
  // ③ 数据库：被拒的那一段只有一行；没有记缺口；这一段号里序号连续不缺
  expect(sql(`select count(*) from job_chunks where job_id = '${job.id}' and epoch = ${a.epoch} and seq = ${a.seq}`)).toBe('1');
  expect(sql(`select coalesce(capture->>'gap_ms','0') from jobs where id = '${job.id}'`)).toBe('0');
  expect(sql(`select (max(seq) + 1 - count(*))::text from job_chunks where job_id = '${job.id}' and epoch = ${a.epoch}`)).toBe('0');
  await ctx.close();
});

test('关闭标签页：录音停止，已收到的声音处理完，字幕为部分', async () => {
  test.setTimeout(120_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  const { page, cdp } = await openVideo(ctx);
  const popup = await openPanel(ctx, sw);
  await popup.getByRole('button', { name: '开始翻译' }).click({ timeout: 20000 });
  await waitOverlay(cdp, (x) => x.marked, 30000);
  const job = jobOf(email);
  await page.close();
  await expect.poll(() => sql(`select coalesce(capture->>'reason','') from jobs where id = '${job.id}'`), { timeout: 15000 }).toBe('closed');
  await expect.poll(() => jobOf(email).status, { timeout: 30000 }).toBe('partial');
  await ctx.close();
});

test('片头广告播完换正片（同一视频元素换声音来源）：广告不录，正片继续录音出字幕', async () => {
  test.setTimeout(120_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  const { cdp } = await openVideo(ctx, AD_VID);
  const popup = await openPanel(ctx, sw);
  await popup.getByRole('button', { name: '开始翻译' }).click({ timeout: 20000 });
  // 广告期间：不录音，状态“等待播放”
  await waitOverlay(cdp, (x) => x.visible && x.status === '等待播放', 15000);
  const job = jobOf(email);
  expect(chunkCount(job.id)).toBe(0);
  // 换上正片后：录到声音（不是静音），出字幕
  try {
    await waitOverlay(cdp, (x) => x.marked && x.target.startsWith('〔译〕Simulated speech'), 40000);
  } finally {
    // S3 修订 4 相关整组里一次 40 秒没出字幕、单独跑复现不了（ISS-025）：失败时记下段、识别段与工作项，下次能定位（复核低 2）
    console.log('ad-swap chunks:', sql(`select string_agg(concat_ws(':', coalesce(source,'c'), epoch, seq, sample_start, sample_end, coalesce(format,'-'), stage, coalesce(idle_ms::text,'-')), ' ' order by created_at) from job_chunks where job_id = '${job.id}'`));
    console.log('ad-swap segs:', sql(`select string_agg(concat_ws(':', epoch, start_frame, end_frame, status), ' ' order by created_at) from asr_segments where job_id = '${job.id}'`));
    console.log('ad-swap items:', sql(`select string_agg(concat_ws(':', kind, status), ' ' order by id) from work_items where job_id = '${job.id}'`), 'job:', sql(`select status || ' ' || coalesce(error_code,'') || ' ' || coalesce(capture::text,'') from jobs where id = '${job.id}'`));
  }
  expect(Number(sql(`select count(*) from asr_segments where job_id = '${job.id}' and status = 'done'`))).toBeGreaterThan(0);
  await ctx.close();
});

const captureReason = (jobId: string) => sql(`select coalesce(capture->>'reason','') from jobs where id = '${jobId}'`);

/** 开始边看边出并等到第一句字幕（独立审查 B3 补测用） */
async function startLive(ctx: BrowserContext, sw: Worker, id = VID) {
  const { page, cdp } = await openVideo(ctx, id);
  const popup = await openPanel(ctx, sw);
  await popup.getByRole('button', { name: '开始翻译' }).click({ timeout: 20000 });
  await waitOverlay(cdp, (x) => x.marked, 30000);
  return { page, cdp, popup };
}

test('刷新页面：录音随页面结束，后台收到采集结束，任务结束为部分（独立审查 B2 / B3）', async () => {
  test.setTimeout(120_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  const { page } = await startLive(ctx, sw);
  const job = jobOf(email);
  await page.reload();
  await expect.poll(() => captureReason(job.id), { timeout: 15000 }).toMatch(/^(closed|navigate)$/);
  await expect.poll(() => jobOf(email).status, { timeout: 30000 }).toBe('partial');
  await ctx.close();
});

test('页内换到另一个视频：停止录音并通知后台（navigate）', async () => {
  test.setTimeout(120_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  const { page } = await startLive(ctx, sw);
  const job = jobOf(email);
  await page.evaluate((v) => history.pushState({}, '', `/watch?v=${v}`), VID2);
  await expect.poll(() => captureReason(job.id), { timeout: 15000 }).toBe('navigate');
  await page.waitForTimeout(1500);
  const c = chunkCount(job.id);
  await page.waitForTimeout(3000);
  expect(chunkCount(job.id)).toBe(c);
  await ctx.close();
});

test('退出登录：停止录音并通知后台（logout）', async () => {
  test.setTimeout(120_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  const { popup } = await startLive(ctx, sw);
  const job = jobOf(email);
  await popup.getByRole('button', { name: '退出登录' }).click();
  await expect.poll(() => captureReason(job.id), { timeout: 15000 }).toBe('logout');
  await expect.poll(() => jobOf(email).status, { timeout: 30000 }).toBe('partial');
  await ctx.close();
});

test('停止并切换：另一个视频正在录音时开始新的，旧的停止录音、新的开始录音', async () => {
  test.setTimeout(150_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  const first = await startLive(ctx, sw);
  const oldJob = jobOf(email);
  await first.popup.close();
  const { cdp } = await openVideo(ctx, VID2);
  const popup = await openPanel(ctx, sw);
  await popup.getByRole('button', { name: '开始翻译' }).click({ timeout: 20000 });
  await popup.getByRole('button', { name: '停止并切换' }).click({ timeout: 15000 });
  await expect.poll(() => jobOf(email).id, { timeout: 20000 }).not.toBe(oldJob.id);
  expect(sql(`select status from jobs where id = '${oldJob.id}'`)).toBe('cancelled');
  await first.page.waitForTimeout(2000);
  const c = chunkCount(oldJob.id);
  await first.page.waitForTimeout(3000);
  expect(chunkCount(oldJob.id)).toBe(c); // 旧视频不再上传
  await waitOverlay(cdp, (x) => x.marked && x.target.startsWith('〔译〕Simulated speech'), 40000);
  await ctx.close();
});

test('自动循环的短视频：整段处理完自动完成，面板显示“已完成”，不再录音（用户 2026-10-11 X 复测发现）', async () => {
  test.setTimeout(120_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  const { page } = await openVideo(ctx, LOOP_VID);
  const popup = await openPanel(ctx, sw);
  await popup.getByRole('button', { name: '开始翻译' }).click({ timeout: 20000 });
  await expect.poll(() => jobOf(email).status, { timeout: 60000 }).toBe('completed');
  expect(captureReason(jobOf(email).id)).toBe('covered');
  await expect(popup.locator('.ext-status')).toContainText('已完成', { timeout: 15000 });
  await popup.screenshot({ path: `${EVIDENCE}/12-loop-completed.png`, fullPage: true });
  const job = jobOf(email);
  await page.waitForTimeout(2000);
  const c = chunkCount(job.id);
  await page.waitForTimeout(4000);
  expect(chunkCount(job.id)).toBe(c); // 视频还在循环播放，但不再上传声音
  await ctx.close();
});

test('翻译较慢：迟到的字幕依次补播并标“延迟字幕”', async () => {
  test.setTimeout(120_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  // 只让翻译慢（每次 3 秒）：识别和翻译都慢时处理跟不上播放，落后超过 15 秒的按规则只保存不补播，结果取决于时机（2026-10-11 偶发失败的原因）
  const { sw } = await setup(ctx, { asr: 'whisper-1', translation: 'slow-model' });
  const { page, cdp } = await openVideo(ctx);
  const popup = await openPanel(ctx, sw);
  await popup.getByRole('button', { name: '开始翻译' }).click({ timeout: 20000 });
  const s = await waitOverlay(cdp, (x) => x.marked && x.footer.includes('延迟字幕 · 时间轴保持原始位置'), 60000);
  expect(s.target.startsWith('〔译〕Simulated speech')).toBe(true);
  await page.screenshot({ path: `${EVIDENCE}/09-late-subtitle.png` });
  // ISS-047：同一批到达的几句依次补播——同一段声音的第 1、2 句都要出现过（原来只显示最新一句）
  const seen = new Set<string>();
  const t0 = Date.now();
  let both = false;
  while (!both && Date.now() - t0 < 30_000) {
    const o = await overlay(cdp);
    if (o.marked && o.target) seen.add(o.target);
    both = [...seen].some((x) => { const m = x.match(/Simulated speech 2 of ([\d.]+s)/); return !!m && seen.has(`〔译〕Simulated speech 1 of ${m[1]}.`); });
    await page.waitForTimeout(200);
  }
  expect(both, `浮窗出现过的句子：${[...seen].join(' / ')}`).toBe(true);
  await ctx.close();
});

// ---------------- S2a 流式字幕引擎核心（并行处理） ----------------

const usageCount = (jobId: string) => Number(sql(`select count(*) from usage_records where job_id = '${jobId}' and operation in ('asr','translate')`));
/** 字幕落后多少：当前播放位置 − 已翻译好的最远句子结束时间（毫秒） */
async function lagMs(page: Page, jobId: string): Promise<number> {
  const pos = await page.evaluate(() => Math.round(document.querySelector('video')!.currentTime * 1000));
  const done = Number(sql(`select coalesce(max(t.end_ms), 0) from translated_cues t join jobs j on j.version_id = t.version_id where j.id = '${jobId}' and t.finalized and t.epoch = (select coalesce(max(epoch), 0) from job_chunks where job_id = '${jobId}')`));
  return pos - done;
}

test('S2a：识别与翻译都慢（各 3 秒）时字幕不越积越多（ISS-045）', async () => {
  test.setTimeout(180_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx, { asr: 'whisper-slow', translation: 'slow-model' });
  const { page } = await openVideo(ctx);
  const popup = await openPanel(ctx, sw);
  await popup.getByRole('button', { name: '开始翻译' }).click({ timeout: 20000 });
  await expect.poll(() => jobOf(email).status, { timeout: 20000 }).toBe('running');
  const job = jobOf(email);
  const samples: [number, number][] = [];
  const t0 = Date.now();
  while (Date.now() - t0 < 75_000) {
    await page.waitForTimeout(3000);
    const pos = await page.evaluate(() => document.querySelector('video')!.currentTime);
    samples.push([Math.round(pos), await lagMs(page, job.id)]);
  }
  console.log('lag samples [s, ms]:', JSON.stringify(samples));
  const early = samples.filter(([p]) => p >= 20 && p < 40).map(([, l]) => l);
  const late = samples.filter(([p]) => p >= 55).map(([, l]) => l);
  expect(early.length).toBeGreaterThan(0);
  expect(late.length).toBeGreaterThan(0);
  expect(Math.max(...late)).toBeLessThan(15_000); // 不超过浮窗补播的上限
  expect(Math.max(...late)).toBeLessThanOrEqual(Math.max(...early) + 3_000); // 后段不比前段更落后
  // 同一任务确实有几段同时识别（并行）
  expect(Number(sql(`select count(*) from work_items where job_id = '${job.id}' and kind = 'asr'`))).toBeGreaterThan(3);
  await ctx.close();
});

test('S2a：拖动到没处理过的位置，新位置的字幕很快出现', async () => {
  test.setTimeout(150_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx, { asr: 'whisper-slow', translation: 'test-model' });
  const { page, cdp } = await openVideo(ctx);
  const popup = await openPanel(ctx, sw);
  await popup.getByRole('button', { name: '开始翻译' }).click({ timeout: 20000 });
  await expect.poll(() => jobOf(email).status, { timeout: 20000 }).toBe('running');
  const job = jobOf(email);
  await page.waitForTimeout(20_000);
  await setTime(page, 150);
  const t0 = Date.now();
  await expect.poll(() => Number(sql(`select count(*) from translated_cues t join jobs j on j.version_id = t.version_id where j.id = '${job.id}' and t.start_ms >= 149000 and t.finalized`)), { timeout: 30000 }).toBeGreaterThan(0);
  const wait = (Date.now() - t0) / 1000;
  console.log(`first subtitle at new position after ${wait.toFixed(1)} s (simulated, recognition 3 s per call)`);
  await waitOverlay(cdp, (x) => x.target.startsWith('〔译〕Simulated speech') && x.status !== '等待播放', 30000);
  // 拖走前录下的声音也做完存起来（回退时可用）
  await expect.poll(() => Number(sql(`select count(*) from work_items where job_id = '${job.id}' and epoch = 0 and status in ('queued','leased')`)), { timeout: 60000 }).toBe(0);
  await page.screenshot({ path: `${EVIDENCE}/s2a-seek-new-position.png` });
  await ctx.close();
});

test('S2a：回退到看过的位置，字幕立即显示，不再识别、不再翻译', async () => {
  test.setTimeout(150_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  const { page, cdp } = await openVideo(ctx);
  const popup = await openPanel(ctx, sw);
  await popup.getByRole('button', { name: '开始翻译' }).click({ timeout: 20000 });
  await expect.poll(() => jobOf(email).status, { timeout: 20000 }).toBe('running');
  const job = jobOf(email);
  await page.waitForTimeout(24_000);
  await page.evaluate(() => document.querySelector('video')!.pause());
  // 等已收到的声音都处理完（暂停后约 2.5 秒才确认最后一段说完，再识别、翻译）
  const settled = () => Number(sql(`select (select count(*) from work_items where job_id = '${job.id}' and status in ('queued','leased')) + (select count(*) from job_chunks where job_id = '${job.id}' and stage = 'received')`));
  await expect.poll(settled, { timeout: 30000 }).toBe(0);
  await page.waitForTimeout(6000);
  await expect.poll(settled, { timeout: 30000 }).toBe(0);
  const before = usageCount(job.id);
  expect(before).toBeGreaterThan(0);
  await setTime(page, 3);
  await page.evaluate(() => document.querySelector('video')!.play());
  await waitOverlay(cdp, (x) => x.target.startsWith('〔译〕Simulated speech') && x.status !== '等待播放', 5000); // 立即显示
  await page.waitForTimeout(12_000); // 重看 12 秒
  await page.evaluate(() => document.querySelector('video')!.pause());
  await expect.poll(() => Number(sql(`select count(*) from work_items where job_id = '${job.id}' and status in ('queued','leased')`)), { timeout: 30000 }).toBe(0);
  expect(usageCount(job.id)).toBe(before); // 不再识别、不再翻译、不花钱
  expect(Number(sql(`select count(*) from asr_segments where job_id = '${job.id}' and epoch >= 1 and status = 'covered'`))).toBeGreaterThan(0);
  await ctx.close();
});

for (const [lang, locale, start, running, live, late] of [
  ['en', 'en-US', 'Start translating', "Generating subtitles as you watch; they'll appear slightly after the speech.", 'As you watch · subtitles slightly delayed', 'Late subtitle · timing kept at its original position'],
  ['ja', 'ja-JP', '翻訳を開始', '視聴しながら字幕を生成中です。字幕は音声より少し遅れて表示されます。', '同時生成 · 字幕は少し遅れます', '遅れた字幕 · タイミングは元の位置のまま'],
] as const) {
  test(`界面语言 ${lang}：边看边出（S2b 新文字）`, async () => {
    test.setTimeout(120_000);
    const ctx = await withExtension(locale);
    await routeYoutube(ctx);
    const { sw } = await setup(ctx, { lang });
    const { page, cdp } = await openVideo(ctx);
    const popup = await openPanel(ctx, sw);
    await expect(popup.getByRole('button', { name: start })).toBeEnabled({ timeout: 20000 });
    await expect(popup.locator('.start-mode')).toHaveCount(0);
    await popup.getByRole('button', { name: start }).click();
    await expect(popup.locator('.ext-status')).toContainText(running, { timeout: 15000 });
    await popup.screenshot({ path: `${EVIDENCE}/10-running-${lang}.png`, fullPage: true });
    // 模拟识别的句子很短，到达时多已过了时间：显示“延迟字幕”；视频暂停时底注为“边看边出”
    await waitOverlay(cdp, (x) => x.marked && x.footer.includes(late), 40000);
    await page.evaluate(() => document.querySelector('video')!.pause());
    await page.waitForTimeout(6500);
    await waitOverlay(cdp, (x) => x.footer.includes(live), 10000);
    await page.screenshot({ path: `${EVIDENCE}/11-live-${lang}.png` });
    await ctx.close();
  });
}

test('F09.3 录音视频（Plan 5.1）：看 0–9 秒、拖到 21 秒看到结束、关页 → 部分字幕 → 再次打开“加载并接着生成” → 只补中间 → 完整字幕 → 再次打开直接加载', async () => {
  test.setTimeout(240_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  const playUntil = (page: Page, sec: number) => expect.poll(() => page.evaluate(() => document.querySelector('video')!.currentTime), { timeout: 60000 }).toBeGreaterThanOrEqual(sec);
  // 第一次：从头看到约 9 秒，直接拖到 21 秒，一直看到结束，然后关页
  let { page } = await openVideo(ctx, FILL_VID);
  let popup = await openPanel(ctx, sw);
  await popup.getByRole('button', { name: '开始翻译' }).click({ timeout: 20000 });
  await expect.poll(() => jobOf(email).status, { timeout: 20000 }).toBe('running');
  const first = jobOf(email);
  await page.evaluate(() => { const v = document.querySelector('video')!; v.currentTime = 0; void v.play(); });
  await playUntil(page, 9);
  await setTime(page, 21);
  await expect.poll(() => page.evaluate(() => document.querySelector('video')!.ended), { timeout: 30000 }).toBe(true);
  await popup.close();
  await page.close();
  await expect.poll(() => jobOf(email).status, { timeout: 60000 }).toBe('partial');
  const ver = sql(`select version_id from jobs where id = '${first.id}'`);
  const asrFirst = Number(sql(`select count(*) from usage_records where job_id = '${first.id}' and operation = 'asr'`));
  expect(asrFirst).toBeGreaterThan(0);

  // 过一会儿重新打开浏览器、打开这个视频：找到部分字幕 → 加载并接着生成，从头看到结束
  await sw.evaluate(() => chrome.storage.session.remove(['jobs', 'saved', 'overlayHidden']));
  ({ page } = await openVideo(ctx, FILL_VID));
  await page.evaluate(() => document.querySelector('video')!.pause());
  popup = await openPanel(ctx, sw);
  await expect(popup.getByText(/找到你保存的部分字幕/)).toBeVisible({ timeout: 20000 });
  await expect(popup.getByText(/补上缺的部分：已有字幕直接显示/)).toBeVisible();
  // 0 句没翻译成功：不提“没翻译成功”，说“视频还有部分没有字幕”（用户 2026-10-13）
  await expect(popup.getByText(/找到你保存的部分字幕（.+）：共 \d+ 句，视频还有部分没有字幕。/)).toBeVisible();
  await expect(popup.getByText(/0 句没有翻译/)).toHaveCount(0);
  await popup.screenshot({ path: `${EVIDENCE}/f093-01-audio-found-partial.png`, fullPage: true });
  await popup.getByRole('button', { name: '用这份，补上缺的部分' }).click();
  await expect.poll(() => jobOf(email).id, { timeout: 20000 }).not.toBe(first.id);
  const job = jobOf(email);
  expect(sql(`select mode || '|' || version_id from jobs where id = '${job.id}'`)).toBe(`fill_gaps|${ver}`);
  await page.evaluate(() => { const v = document.querySelector('video')!; v.currentTime = 0; void v.play(); });
  await expect.poll(() => page.evaluate(() => document.querySelector('video')!.ended), { timeout: 60000 }).toBe(true);
  await expect.poll(() => jobOf(email).status, { timeout: 60000 }).toBe('completed');
  await popup.screenshot({ path: `${EVIDENCE}/f093-02-audio-completed.png`, fullPage: true });
  // 已有部分（0–9 秒、21–30 秒）没有再识别：这次送识别的段都在中间
  const sent = sql(`select media_start_ms || '-' || media_end_ms from asr_segments where job_id = '${job.id}' and status = 'done' order by media_start_ms`).split('\n').filter(Boolean).map((r) => r.split('-').map(Number));
  expect(sent.length).toBeGreaterThan(0);
  for (const [a, b] of sent) expect(a >= 7500 && b <= 22500, `${a}-${b}`).toBe(true);
  expect(sql(`select status from subtitle_versions where id = '${ver}'`)).toBe('complete');
  expect(sql(`select count(*) from subtitle_versions v join users u on u.id = v.owner_id where u.email = '${email}'`)).toBe('1');
  await popup.close();

  // 再次打开：找到完整字幕，直接加载
  await sw.evaluate(() => chrome.storage.session.remove(['jobs', 'saved', 'overlayHidden']));
  await page.reload();
  popup = await openPanel(ctx, sw);
  await expect(popup.getByText(/找到你保存的完整字幕/)).toBeVisible({ timeout: 20000 });
  await ctx.close();
});

test('F09.3 选 A（用户 2026-10-13）：看一会儿后关掉视频页（不关浏览器）→ 重新打开，面板为“部分完成”并可直接“接着生成” → 在同一份字幕上接着做', async () => {
  test.setTimeout(180_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  let { page, cdp } = await openVideo(ctx, FILL_VID);
  let popup = await openPanel(ctx, sw);
  await popup.getByRole('button', { name: '开始翻译' }).click({ timeout: 20000 });
  await waitOverlay(cdp, (x) => x.marked, 30000);
  const first = jobOf(email);
  await popup.close();
  await page.close();
  await expect.poll(() => jobOf(email).status, { timeout: 60000 }).toBe('partial');
  const ver = sql(`select version_id from jobs where id = '${first.id}'`);
  // 同一浏览器重新打开：插件还记得刚结束的任务，面板显示“部分完成”
  ({ page, cdp } = await openVideo(ctx, FILL_VID));
  await page.evaluate(() => { const v = document.querySelector('video')!; v.pause(); v.currentTime = 0; });
  popup = await openPanel(ctx, sw);
  const cont = popup.getByRole('button', { name: '补上缺的部分', exact: true });
  await expect(cont).toBeVisible({ timeout: 20000 });
  await expect(popup.getByRole('button', { name: '换语言或领域' })).toBeVisible();
  await expect(popup.getByText('部分完成 · 视频还有部分没有字幕，已保存已有的字幕')).toBeVisible();
  await popup.screenshot({ path: `${EVIDENCE}/f093-03-ended-partial-continue.png`, fullPage: true });
  await cont.click();
  await expect.poll(() => jobOf(email).id, { timeout: 20000 }).not.toBe(first.id);
  const job = jobOf(email);
  expect(sql(`select mode || '|' || version_id from jobs where id = '${job.id}'`)).toBe(`fill_gaps|${ver}`);
  await expect(popup.locator('.ext-status')).toBeVisible({ timeout: 10000 });
  await page.evaluate(() => document.querySelector('video')!.play());
  await expect.poll(() => jobOf(email).status, { timeout: 30000 }).toBe('running');
  expect(sql(`select count(*) from subtitle_versions v join users u on u.id = v.owner_id where u.email = '${email}'`)).toBe('1');
  await ctx.close();
});

// ---------------- F10.7-v2：资料库“在原站接着生成”自动开始（录音视频） ----------------

/** 只用于测试（与 f09_1 相同）：插件自己打开的标签页测试工具拦不到网络请求，先开空白页再由测试导航过去；插件的其余流程不变 */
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

/** 先做出一份部分字幕（看几秒后关页） */
async function partialAudio(ctx: BrowserContext, sw: Worker, email: string): Promise<{ ver: string; item: string; first: string }> {
  const { page, cdp } = await openVideo(ctx, FILL_VID);
  const popup = await openPanel(ctx, sw);
  await popup.getByRole('button', { name: '开始翻译' }).click({ timeout: 20000 });
  await waitOverlay(cdp, (x) => x.marked, 30000);
  const first = jobOf(email).id;
  await popup.close();
  await page.close();
  await expect.poll(() => jobOf(email).status, { timeout: 60000 }).toBe('partial');
  const ver = sql(`select version_id from jobs where id = '${first}'`);
  await sw.evaluate(() => chrome.storage.session.remove(['jobs', 'saved', 'overlayHidden']));
  return { ver, item: sql(`select id from library_items where subtitle_version_id = '${ver}'`), first };
}

async function continueFromSite(ctx: BrowserContext, sw: Worker, site: Page, item: string): Promise<{ tab: Page; cdp: CDPSession }> {
  await site.bringToFront();
  await site.goto(`${BASE}/library/${item}`);
  await site.click('[data-continue]');
  await shimTabOpen(sw);
  const opened = ctx.waitForEvent('page');
  await site.click('dialog[open] [data-cont-go]');
  const tab = await opened;
  await tab.goto(await sw.evaluate(() => (globalThis as any).__vcoNextUrl as string));
  return { tab, cdp: await ctx.newCDPSession(tab) };
}

test('F10.7-v2 录音视频自动开始：没有自动播放 → “正在等视频开始播放…” → 10 秒后提示点一下播放（Q2）→ 点播放就接着生成（不用开面板）', async () => {
  test.setTimeout(240_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { site, email, sw } = await setup(ctx);
  const { ver, item, first } = await partialAudio(ctx, sw, email);
  const { tab, cdp } = await continueFromSite(ctx, sw, site, item);
  await waitOverlay(cdp, (x) => x.footer.includes('正在等视频开始播放'), 20000);
  expect(jobOf(email).id).toBe(first); // 播放前不建任务、不花钱
  const t0 = Date.now();
  await waitOverlay(cdp, (x) => x.footer.includes('请点一下播放，开始补字幕。'), 20000);
  expect(Date.now() - t0).toBeGreaterThan(5000); // 先等，约 10 秒后才提示
  await tab.screenshot({ path: `${EVIDENCE}/f107v2-01-click-play.png` });
  expect(jobOf(email).id).toBe(first);
  await tab.evaluate(() => void document.querySelector('video')!.play());
  await expect.poll(() => jobOf(email).id, { timeout: 20000 }).not.toBe(first);
  expect(sql(`select mode || '|' || version_id from jobs where id = '${jobOf(email).id}'`)).toBe(`fill_gaps|${ver}`);
  await waitOverlay(cdp, (x) => x.footer.includes('正在接着生成'), 20000);
  await tab.screenshot({ path: `${EVIDENCE}/f107v2-02-audio-started.png` });
  await ctx.close();
});

test('F10.7-v2 录音视频自动开始：等播放时在面板点“接着生成” → 结束等待，之后点播放不会再开始一次', async () => {
  test.setTimeout(240_000);
  const ctx = await withExtension('zh-CN');
  await routeYoutube(ctx);
  const { site, email, sw } = await setup(ctx);
  const { item, first } = await partialAudio(ctx, sw, email);
  const { tab, cdp } = await continueFromSite(ctx, sw, site, item);
  await waitOverlay(cdp, (x) => x.footer.includes('正在等视频开始播放'), 20000);
  await tab.bringToFront();
  const popup = await openPanel(ctx, sw);
  await popup.getByRole('button', { name: '补上缺的部分', exact: true }).click({ timeout: 20000 });
  await expect.poll(() => jobOf(email).id, { timeout: 20000 }).not.toBe(first);
  const started = jobOf(email).id;
  await waitOverlay(cdp, (x) => x.footer.includes('正在接着生成'), 20000);
  await popup.close();
  await tab.waitForTimeout(11_000); // 过了 10 秒也不会再提示点播放
  expect((await overlay(cdp)).footer).not.toContain('请点一下播放');
  await tab.evaluate(() => void document.querySelector('video')!.play());
  await tab.waitForTimeout(3000);
  expect(jobOf(email).id).toBe(started);
  expect(Number(sql(`select count(*) from jobs j join users u on u.id = j.owner_id where u.email = '${email}'`))).toBe(2);
  await ctx.close();
});
