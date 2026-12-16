/**
 * S2b 提前拿声音与字幕缓冲：浏览器联调（模拟环境）。
 * - 独立测试服务（scripts/e2e-stack.sh）+ 已加载的插件；识别与翻译为开发用模拟服务。结果属“模拟”，不是真实模型证据。
 * - 来源 A 测试页：把 https://www.youtube.com/watch?v=… 指向本机的“分段加载播放器”：与 YouTube 一样声音、画面各一个 SourceBuffer，
 *   每 5 秒一段、只提前缓冲约 30 秒、拖动后清空并从新位置加载（素材由 ffmpeg 从本机朗读生成：每 3 秒说一句约 2.4 秒的话）。
 * - 浮窗在 closed shadow root 中；测试通过开发者协议（CDP，pierce）读取，只用于测试。
 */
import { chromium, expect, test, type BrowserContext, type CDPSession, type Page, type Worker } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { passwordLogin } from './helpers/auth';
import { pageChannel } from '../../apps/extension/scripts/page-channel.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
// 这一版插件的通道名字（C5：按代码内容算出，测试插件 dist-e2e 用同一份代码构建）：只给“专门分析过插件文件”的恶意网页用
const CH = pageChannel(path.join(ROOT, 'apps/extension'));
const EXT_DIR = path.join(ROOT, 'apps/extension/dist-e2e');
const EVIDENCE = path.resolve(ROOT, `${process.env.VCO_EVIDENCE_DIR ?? '.dev-logs/e2e/evidence'}/s2b`);
const BASE = 'http://127.0.0.1:8810';
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
const MSE_VID = 'VcoMseVid01';
const PLAIN_VID = 'VcoPlainV01';
/** 网页自己把倍速改回 1（模拟不让快速播放的页面）：预读会失败 */
const NORATE_VID = 'VcoNoRate01';
/** 页面打开后前 12 秒带广告标记的分段加载页 */
const AD_VID = 'VcoMseAd001';
/** 12 秒的短视频（X 上常见）：预读一次读完（ISS-182 起读到片尾前 1 秒，不再快放到片尾） */
const SHORT_VID = 'VcoShort001';
/** 网页偷听通道名并伪造声音帧的分段加载页（ISS-054） */
const EVIL_VID = 'VcoMseEvil1';
/** 70–80 秒的声音用插件看不到的方式交给浏览器（模拟 YouTube 播放器以前下载过、不再交出来的部分；放在开头预读最多补到的 60 秒之后，ISS-058） */
const HIDE_VID = 'VcoMseHide1';
/** 像真实 YouTube 一样成批下载：缓冲不足 25 秒才下载、一次补到 40 秒（测试可让它再多下载到 70 秒）；拖到已缓冲范围内不清空（真实冒烟第 8 轮） */
const BURST_VID = 'VcoMseBurst';
/** 只有声音、没有画面的视频（取不到画面：深色盖板） */
const AUDIO_VID = 'VcoAudioOn1';
/** 3 分钟的普通视频：开头预读最多补 60 秒（ISS-058），拖到 2 分钟处才是没处理过的地方 */
const LONG_VID = 'VcoLongPln1';
const SEG = 5;
const DUR = 120;

fs.mkdirSync(EVIDENCE, { recursive: true });
const sql = (q: string) => execFileSync('psql', [DB, '-At', '-c', q], { encoding: 'utf8' }).trim();
const uniq = () => `s2b-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;

// ---------------- 测试素材 ----------------

const MEDIA = path.join(os.tmpdir(), 'vco-s2b-media');
let plainVideo: Buffer;
let shortVideo: Buffer;
let audioOnly: Buffer;
let longVideo: Buffer;

function voiceUnit(): string {
  const unit = path.join(os.tmpdir(), 'vco-f073-voice-unit3.wav');
  if (!fs.existsSync(unit)) {
    const raw = path.join(os.tmpdir(), 'vco-f073-voice-raw.wav');
    execFileSync('say', ['-r', '215', '-o', raw, '--data-format=LEI16@48000', 'Hello there, this is a short test sentence.']);
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', raw, '-af', 'apad=whole_dur=3,atrim=0:3', unit]);
  }
  return unit;
}

test.beforeAll(() => {
  const ff = (args: string[]) => execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...args]);
  fs.mkdirSync(MEDIA, { recursive: true });
  const full = path.join(MEDIA, 'full.wav');
  if (!fs.existsSync(full)) ff(['-stream_loop', String(DUR / 3), '-i', voiceUnit(), '-t', String(DUR), full]);
  for (let k = 0; k < DUR / SEG; k++) {
    const a = path.join(MEDIA, `a-${k}.webm`);
    if (!fs.existsSync(a)) ff(['-ss', String(k * SEG), '-t', String(SEG), '-i', full, '-c:a', 'libopus', '-b:a', '32k', '-output_ts_offset', String(k * SEG), '-f', 'webm', a]);
    const v = path.join(MEDIA, `v-${k}.webm`);
    if (!fs.existsSync(v)) ff(['-f', 'lavfi', '-i', `color=c=gray:s=320x180:r=10:d=${SEG}`, '-c:v', 'libvpx', '-b:v', '40k', '-output_ts_offset', String(k * SEG), '-f', 'webm', v]);
  }
  const plain = path.join(MEDIA, 'plain.webm');
  if (!fs.existsSync(plain)) ff(['-f', 'lavfi', '-i', 'color=c=gray:s=320x180:r=10:d=60', '-stream_loop', '19', '-i', voiceUnit(), '-c:v', 'libvpx', '-b:v', '40k', '-c:a', 'libopus', '-b:a', '32k', '-shortest', plain]);
  plainVideo = fs.readFileSync(plain);
  const short = path.join(MEDIA, 'short.webm');
  if (!fs.existsSync(short)) ff(['-f', 'lavfi', '-i', 'color=c=gray:s=320x180:r=10:d=12', '-stream_loop', '3', '-i', voiceUnit(), '-c:v', 'libvpx', '-b:v', '40k', '-c:a', 'libopus', '-b:a', '32k', '-shortest', short]);
  shortVideo = fs.readFileSync(short);
  const ao = path.join(MEDIA, 'audio-only.webm');
  if (!fs.existsSync(ao)) ff(['-stream_loop', '19', '-i', voiceUnit(), '-t', '60', '-c:a', 'libopus', '-b:a', '32k', ao]);
  audioOnly = fs.readFileSync(ao);
  const long = path.join(MEDIA, 'long.webm');
  if (!fs.existsSync(long)) ff(['-f', 'lavfi', '-i', 'color=c=gray:s=320x180:r=10:d=180', '-stream_loop', '59', '-i', voiceUnit(), '-c:v', 'libvpx', '-b:v', '40k', '-c:a', 'libopus', '-b:a', '32k', '-shortest', long]);
  longVideo = fs.readFileSync(long);
});

/** 分段加载的模拟播放器（与 YouTube 一样声音、画面各一个 SourceBuffer） */
function msePage(id: string, ad = false, evil = false, hide = false, burst = false): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>MSE test - YouTube</title>
<style>body{margin:0;font-family:sans-serif}#movie_player{width:800px;height:450px;margin:60px 0 0 40px;background:#000}#movie_player video{width:100%;height:100%}</style></head>
<body><div id="movie_player"><video class="html5-main-video" muted playsinline></video></div>
<script>
const pr = { videoDetails: { videoId: '${id}', title: 'MSE test', author: 'VCO test', lengthSeconds: '${DUR}', isLive: false }, playabilityStatus: { status: 'OK' }, captions: { playerCaptionsTracklistRenderer: { captionTracks: [] } } };
document.getElementById('movie_player').getPlayerResponse = () => pr;
const SEG = ${SEG}, DUR = ${DUR}, N = DUR / SEG, AHEAD = 30;
const v = document.querySelector('video');
const ms = new MediaSource();
v.src = URL.createObjectURL(ms);
const st = { next: [0, 0], busy: [false, false], gen: 0, sbs: [] };
window.__player = st;
const get = async (k, n) => new Uint8Array(await (await fetch('/vco-test/seg/' + k + '-' + n + '.webm')).arrayBuffer());
const append = (sb, d) => new Promise((res, rej) => { sb.addEventListener('updateend', res, { once: true }); sb.addEventListener('error', rej, { once: true }); sb.appendBuffer(d); });
const rawAppendBuffer = SourceBuffer.prototype.appendBuffer; // 页面打开时记住的原版（插件点开始后才挂接，经它交的数据插件看不到）
const appendHidden = (sb, d) => new Promise((res, rej) => { sb.addEventListener('updateend', res, { once: true }); sb.addEventListener('error', rej, { once: true }); rawAppendBuffer.call(sb, d); });
const HIDE = ${hide};
const BURST = ${burst};
const fill = { low: 25, high: 40, on: true };
st.grow = () => { fill.high = 70; fill.on = true; };
const want = (sb) => { if (!BURST) return ahead(sb) < AHEAD; const a = ahead(sb); if (a < fill.low) fill.on = true; return fill.on && a < fill.high; };
const ahead = (sb) => { const t = v.currentTime, b = sb.buffered; for (let i = 0; i < b.length; i++) if (b.start(i) <= t + 0.3 && b.end(i) > t) return b.end(i) - t; return 0; };
async function pump(i) {
  if (st.busy[i]) return; st.busy[i] = true; const gen = st.gen;
  try { const sb = st.sbs[i]; while (gen === st.gen && st.next[i] < N && want(sb)) { const n = st.next[i]; const d = await get(i ? 'a' : 'v', n); if (gen !== st.gen) break; await (HIDE && i === 1 && n >= 14 && n <= 15 ? appendHidden(sb, d) : append(sb, d)); st.next[i] = n + 1; } }
  finally { st.busy[i] = false; if (BURST && st.sbs.every((sb) => ahead(sb) >= fill.high - 5)) fill.on = false; }
}
ms.addEventListener('sourceopen', () => {
  ms.duration = DUR;
  st.sbs.push(ms.addSourceBuffer('video/webm; codecs="vp8"'), ms.addSourceBuffer('audio/webm; codecs="opus"'));
  setInterval(() => { pump(0); pump(1); }, 250);
});
${evil ? `// 恶意网页：先用 C5 之前的固定名字旁听 / 试探 ping（C5 起一无所获）；再假设它逐字分析过插件文件、找到了这一版的通道名字（C5 报告写明的局限），
// 偷到来源 A 的通道名后伪造远离缓冲范围（500 秒处）的声音帧——这些帧仍应被拒收
window.__evil = { pong: false, sent: 0, oldHeard: 0 };
for (const n of ['vco-page-req', 'vco-page-res']) document.addEventListener(n, () => { window.__evil.oldHeard++; });
setTimeout(() => document.dispatchEvent(new CustomEvent('vco-page-req', { detail: JSON.stringify({ id: 'evil-ping-old', ping: true }) })), 3000);
document.addEventListener('${CH.res}', (e) => { try { if (JSON.parse(e.detail).data?.pong) window.__evil.pong = true; } catch {} });
document.addEventListener('${CH.req}', (e) => { try { const r = JSON.parse(e.detail); if (r.tap?.on && r.tap.channel) {
  const ch = r.tap.channel; const fake = btoa(String.fromCharCode(...new Uint8Array(40).fill(248)));
  setInterval(() => { document.dispatchEvent(new CustomEvent(ch, { detail: JSON.stringify({ sb: 1, ad: false, cfg: { codec: 'opus', sampleRate: 48000, numberOfChannels: 2, description: null }, frames: Array.from({ length: 50 }, (_, i) => [500 + i * 0.02, 0.02, fake]) }) })); window.__evil.sent += 50; }, 500);
} } catch {} });
setTimeout(() => document.dispatchEvent(new CustomEvent('${CH.req}', { detail: JSON.stringify({ id: 'evil-ping', ping: true }) })), 3000);` : ''}
${ad ? "document.getElementById('movie_player').classList.add('ad-showing'); setTimeout(() => document.getElementById('movie_player').classList.remove('ad-showing'), 12000);" : ''}
v.addEventListener('seeking', async () => {
  if (BURST && st.sbs.every((sb) => ahead(sb) > 0)) return; // 拖到已缓冲范围内：不重新下载（真实播放器的做法）
  const n = Math.floor(v.currentTime / SEG); st.gen += 1;
  for (const [i, sb] of st.sbs.entries()) {
    while (st.busy[i]) await new Promise((r) => setTimeout(r, 20));
    if (sb.updating) sb.abort();
    if (sb.buffered.length) await new Promise((r) => { sb.addEventListener('updateend', r, { once: true }); sb.remove(0, DUR); });
    st.next[i] = n;
  }
});
</script></body></html>`;
}

function plainPage(id: string, noRate = false, src = '/vco-test/plain.webm', seconds = 60): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Plain test - YouTube</title>
<style>body{margin:0}#movie_player{width:800px;height:450px;margin:60px 0 0 40px;background:#000}#movie_player video{width:100%;height:100%}</style></head>
<body><div id="movie_player"><video class="html5-main-video" src="${src}" muted playsinline preload="auto"></video></div>
<script>
const pr = { videoDetails: { videoId: '${id}', title: 'Plain test', author: 'VCO test', lengthSeconds: '${seconds}', isLive: false }, playabilityStatus: { status: 'OK' }, captions: { playerCaptionsTracklistRenderer: { captionTracks: [] } } };
document.getElementById('movie_player').getPlayerResponse = () => pr;
${noRate ? "{ const v = document.querySelector('video'); v.addEventListener('ratechange', () => { if (v.playbackRate > 4) v.playbackRate = 1; }); }" : ''}
</script></body></html>`;
}

function rangeResponse(data: Buffer, range: string | undefined) {
  const m = /bytes=(\d+)-(\d*)/.exec(range ?? '');
  const total = data.length;
  if (!m) return { status: 200, headers: { 'content-type': 'video/webm', 'accept-ranges': 'bytes', 'content-length': String(total) }, body: data };
  const start = Number(m[1]);
  const end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
  return { status: 206, headers: { 'content-type': 'video/webm', 'accept-ranges': 'bytes', 'content-range': `bytes ${start}-${end}/${total}`, 'content-length': String(end - start + 1) }, body: data.subarray(start, end + 1) };
}

async function routeYoutube(ctx: BrowserContext) {
  await ctx.route('https://www.youtube.com/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/watch') {
      const v = u.searchParams.get('v') ?? MSE_VID;
      if (v === AUDIO_VID) return route.fulfill({ status: 200, contentType: 'text/html', body: plainPage(v, false, '/vco-test/audio-only.webm', 60) });
      if (v === LONG_VID) return route.fulfill({ status: 200, contentType: 'text/html', body: plainPage(v, false, '/vco-test/long.webm', 180) });
      if (v === SHORT_VID) return route.fulfill({ status: 200, contentType: 'text/html', body: plainPage(v, false, '/vco-test/short.webm', 12) });
      return route.fulfill({ status: 200, contentType: 'text/html', body: v === PLAIN_VID || v === NORATE_VID ? plainPage(v, v === NORATE_VID) : msePage(v, v === AD_VID, v === EVIL_VID, v === HIDE_VID, v === BURST_VID) });
    }
    const seg = /^\/vco-test\/seg\/([av])-(\d+)\.webm$/.exec(u.pathname);
    if (seg) return route.fulfill({ status: 200, contentType: 'video/webm', body: fs.readFileSync(path.join(MEDIA, `${seg[1]}-${seg[2]}.webm`)) });
    if (u.pathname === '/vco-test/plain.webm') return route.fulfill(rangeResponse(plainVideo, route.request().headers()['range']));
    if (u.pathname === '/vco-test/audio-only.webm') return route.fulfill(rangeResponse(audioOnly, route.request().headers()['range']));
    if (u.pathname === '/vco-test/long.webm') return route.fulfill(rangeResponse(longVideo, route.request().headers()['range']));
    if (u.pathname === '/vco-test/short.webm') return route.fulfill(rangeResponse(shortVideo, route.request().headers()['range']));
    return route.fulfill({ status: 404, body: '' });
  });
}

// ---------------- 账户与插件 ----------------

async function withExtension(locale = 'zh-CN'): Promise<BrowserContext> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-s2b-'));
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
  const saved = await api(site, 'POST', '/model-profiles', { purpose, protocol: 'openai_compatible', endpoint: 'https://api.example.com/v1', model, api_key: `sk-s2b-${purpose}-0001` });
  expect(saved.status).toBe(200);
  expect((await api(site, 'POST', `/model-profiles/${saved.body.id}/test`)).status).toBe(200);
}

async function setup(ctx: BrowserContext, { buffering = true, translation = 'test-model' } = {}): Promise<{ site: Page; email: string; sw: Worker }> {
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  const site = await ctx.newPage();
  const email = uniq();
  sql('delete from rate_limits'); // 仅测试库
  // 仅测试库：结束前面测试留下的录音任务（测试服务只有一个处理程序）
  sql(`update jobs set status = 'failed', finished_at = now(), lease_owner = null, capture = capture || '{"drain": false}'::jsonb where config_snapshot->>'source_path' = 'audio' and (status in ('created','probing','awaiting_capture','running','blocked_configuration') or (status = 'cancelled' and (capture->>'drain')::boolean))`);
  await site.goto(`${BASE}/login?next=/install`);
  await passwordLogin(site, email);
  await expect(site).toHaveURL(/\/install/);
  await expect.poll(async () => (await api(site, 'GET', '/me')).status, { timeout: 15000 }).toBe(200);
  await addProfile(site, 'translation', translation);
  await addProfile(site, 'asr', 'whisper-1');
  if (!buffering) await api(site, 'PATCH', '/me/preferences', { subtitle_buffering: false });
  return { site, email, sw };
}

async function openPanel(ctx: BrowserContext, sw: Worker): Promise<Page> {
  const popupP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('popup.html'), timeout: 10000 });
  await sw.evaluate(() => chrome.windows.create({ url: chrome.runtime.getURL('popup.html'), type: 'popup', width: 380, height: 900, focused: false }));
  const popup = await popupP;
  await popup.waitForLoadState();
  return popup;
}

async function openVideo(ctx: BrowserContext, id: string): Promise<{ page: Page; cdp: CDPSession }> {
  const page = await ctx.newPage();
  await page.goto(`https://www.youtube.com/watch?v=${id}`);
  await expect(page.locator('#movie_player video')).toHaveJSProperty('readyState', 4, { timeout: 20000 });
  await page.locator('#movie_player video').click();
  return { page, cdp: await ctx.newCDPSession(page) };
}

// ---------------- 浮窗 ----------------

interface OverlayState {
  present: boolean;
  visible: boolean;
  status: string;
  target: string;
  footer: string;
}

async function overlay(cdp: CDPSession): Promise<OverlayState> {
  const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const find = (n: any): any => {
    if (n.shadowRoots?.[0] && JSON.stringify(n.shadowRoots[0]).includes('"drag-handle"')) return n; // 浮窗外壳：封闭的内部有拖动把手
    for (const c of [...(n.children ?? []), ...(n.shadowRoots ?? [])]) {
      const f = find(c);
      if (f) return f;
    }
    return null;
  };
  const host = find(root);
  if (!host?.shadowRoots?.[0]) return { present: false, visible: false, status: '', target: '', footer: '' };
  const { object } = await cdp.send('DOM.resolveNode', { backendNodeId: host.shadowRoots[0].backendNodeId });
  const { result } = await cdp.send('Runtime.callFunctionOn', {
    objectId: object.objectId!,
    returnByValue: true,
    functionDeclaration: `function () {
      const q = (s) => this.querySelector(s); const tgt = q('.target'); const c = tgt.querySelector('.seg.cur');
      return { present: true, visible: !q('.overlay').hidden, status: q('.drag-handle .status').textContent, target: c ? c.textContent : tgt.textContent, footer: q('.overlay-footer').textContent };
    }`,
  });
  return result.value as OverlayState;
}

async function waitOverlay(cdp: CDPSession, pred: (s: OverlayState) => boolean, timeout = 30000): Promise<OverlayState> {
  const t0 = Date.now();
  let s = await overlay(cdp);
  while (!pred(s)) {
    if (Date.now() - t0 > timeout) throw new Error(`overlay state not reached: ${JSON.stringify(s)}`);
    await new Promise((r) => setTimeout(r, 200));
    s = await overlay(cdp);
  }
  return s;
}

/** 网页能看到的 VCO 痕迹（在网页自己的环境里查） */
async function pageEye(page: Page) {
  return page.evaluate(() => {
    const native = (f: unknown) => /\[native code\]/.test(Function.prototype.toString.call(f));
    return {
      globals: Object.getOwnPropertyNames(window).filter((k) => /vco/i.test(k)),
      fetchNative: native(window.fetch),
      xhrOpenNative: native(XMLHttpRequest.prototype.open),
      appendNative: native(SourceBuffer.prototype.appendBuffer),
      addSbNative: native(MediaSource.prototype.addSourceBuffer),
    };
  });
}

const jobOf = (email: string) => sql(`select j.id from jobs j join users u on u.id = j.owner_id where u.email = '${email}' order by j.created_at desc limit 1`);
const chunks = (jobId: string, source: string) => Number(sql(`select count(*) from job_chunks where job_id = '${jobId}' and coalesce(source, 'c') = '${source}'`));
// ISS-181 S3：插件切好一段才传（一段 2–10 秒），不再每秒一包。按“声音秒数”与“之后新来的段”判断，不按包数
const secs = (jobId: string, source: string) => Number(sql(`select coalesce(sum(sample_end - sample_start), 0) / 16000.0 from job_chunks where job_id = '${jobId}' and coalesce(source, 'c') = '${source}'`));
const lastId = (jobId: string) => Number(sql(`select coalesce(max(id), 0) from job_chunks where job_id = '${jobId}'`));
const newSince = (jobId: string, source: string, id: number) => Number(sql(`select count(*) from job_chunks where job_id = '${jobId}' and coalesce(source, 'c') = '${source}' and id > ${id}`));
/** 之后新来的段里，不是“紧接着之前那段的尾巴”的（切段器手上已拿到的声音在播放接近时切下送出，不算新拿的声音） */
const notTail = (jobId: string, id: number, sources: string[]) =>
  Number(sql(`select count(*) from job_chunks n where n.job_id = '${jobId}' and n.id > ${id} and coalesce(n.source, 'c') in (${sources.map((x) => `'${x}'`).join(', ')}) and not exists (select 1 from job_chunks o where o.job_id = n.job_id and o.epoch = n.epoch and o.id <= ${id} and o.sample_end = n.sample_start)`));
const maxChunkMs = (jobId: string, source: string) => Number(sql(`select coalesce(max((a->>'m')::bigint), 0) from job_chunks c, jsonb_array_elements(c.media_intervals) a where c.job_id = '${jobId}' and coalesce(c.source, 'c') = '${source}'`));

// ---------------- 测试 ----------------

test('字幕缓冲关闭 · 来源 A：点开始后才挂接 → 开头已缓冲的部分由边看边录补上（ISS-052）→ 之后拿到播放器新下载的声音（远超播放位置）→ 拖动后从新位置接着拿、不再边看边录、字幕对准说话 → 停止后恢复原版', async () => {
  test.setTimeout(180_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx, { buffering: false });
  const { page, cdp } = await openVideo(ctx, MSE_VID);
  const before = await pageEye(page);
  console.log('page eye before start:', JSON.stringify(before));
  expect(before).toEqual({ globals: [], fetchNative: true, xhrOpenNative: true, appendNative: true, addSbNative: true }); // 点开始前不改网页任何功能
  await page.evaluate(() => document.querySelector('video')!.play());
  const popup = await openPanel(ctx, sw);
  await expect(popup.getByRole('button', { name: '开始翻译' })).toBeEnabled({ timeout: 20000 });
  await popup.getByRole('button', { name: '开始翻译' }).click();
  await expect.poll(() => jobOf(email), { timeout: 15000 }).not.toBe('');
  const job = jobOf(email);
  const during = await pageEye(page);
  console.log('page eye while running:', JSON.stringify(during));
  expect(during).toMatchObject({ globals: [], fetchNative: true, xhrOpenNative: true, appendNative: false });
  // 开头：播放器点开始前已缓冲约 30 秒，这段拿不到，边看边录补上；之后播放器新下载的部分来源 A 拿到（远超播放位置）
  await waitOverlay(cdp, (x) => x.target.startsWith('〔译〕'), 40000);
  await page.screenshot({ path: `${EVIDENCE}/a-01-start-filled-by-live.png` });
  expect(chunks(job, 'c')).toBeGreaterThan(0);
  await expect.poll(() => chunks(job, 'a'), { timeout: 20000 }).toBeGreaterThan(3);
  const pos = await page.evaluate(() => document.querySelector('video')!.currentTime * 1000);
  expect(maxChunkMs(job, 'a')).toBeGreaterThan(pos + 15_000);
  // 拖到 60 秒：播放器从新位置下载，来源 A 立即有当前位置往后的声音，边看边录停下
  await page.evaluate(() => { document.querySelector('video')!.currentTime = 60; });
  await expect.poll(() => maxChunkMs(job, 'a'), { timeout: 20000 }).toBeGreaterThan(80_000);
  await page.waitForTimeout(3000);
  const c1 = chunks(job, 'c');
  await page.waitForTimeout(5000);
  expect(chunks(job, 'c')).toBeLessThanOrEqual(c1 + 1); // 来源 A 有声音时不重复边看边录
  await waitOverlay(cdp, (x) => x.target.startsWith('〔译〕') && x.footer !== '', 40000);
  await expect.poll(() => Number(sql(`select count(*) from translated_cues t join jobs j on j.version_id = t.version_id where j.id = '${job}' and start_ms between 59000 and 75000`)), { timeout: 30000 }).toBeGreaterThan(0);
  // 字幕按视频时间对准：来源 A 的时间戳即视频时间，每句从 3 秒整数倍处开始说
  const starts = sql(`select start_ms from translated_cues t join jobs j on j.version_id = t.version_id where j.id = '${job}' and start_ms between 60000 and 75000 order by start_ms`).split('\n').filter(Boolean).map(Number);
  console.log('cue starts after seek (ms):', JSON.stringify(starts));
  expect(starts.length).toBeGreaterThan(0);
  expect(starts[0]).toBeGreaterThanOrEqual(59_700); // 拖动后第一句从 60 秒处开始说（模拟识别服务之后每 2 秒切一句，不按说话切）
  expect(starts[0]).toBeLessThan(60_400);
  await page.screenshot({ path: `${EVIDENCE}/a-02-after-seek.png` });
  // 停止：页面脚本恢复原版
  await popup.bringToFront();
  await popup.getByRole('button', { name: '停止任务' }).click();
  await popup.getByRole('button', { name: '停止并保留字幕' }).click();
  await expect.poll(async () => (await pageEye(page)).appendNative, { timeout: 15000 }).toBe(true);
  const after = await pageEye(page);
  console.log('page eye after stop:', JSON.stringify(after));
  expect(after).toEqual({ globals: [], fetchNative: true, xhrOpenNative: true, appendNative: true, addSbNative: true });
  await ctx.close();
});

test('字幕缓冲关闭 · 来源 A 拿不到（普通视频地址，不是分段加载）：播放 10 秒仍拿不到就只用边看边出，开头的声音不丢，网页恢复原版', async () => {
  test.setTimeout(120_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx, { buffering: false });
  const { page, cdp } = await openVideo(ctx, PLAIN_VID);
  await page.evaluate(() => document.querySelector('video')!.play());
  const popup = await openPanel(ctx, sw);
  await expect(popup.getByRole('button', { name: '开始翻译' })).toBeEnabled({ timeout: 20000 });
  await popup.getByRole('button', { name: '开始翻译' }).click();
  const job0 = await expect.poll(() => jobOf(email), { timeout: 15000 }).not.toBe('');
  void job0;
  const job = jobOf(email);
  try {
    await waitOverlay(cdp, (x) => x.target.startsWith('〔译〕'), 40000);
  } finally {
    console.log('chunks c/a:', chunks(job, 'c'), chunks(job, 'a'), 'status:', sql(`select status || ' ' || coalesce(error_code,'') from jobs where id = '${job}'`), 'cues:', sql(`select count(*) from translated_cues t join jobs j on j.version_id = t.version_id where j.id = '${job}'`), 'segs:', sql(`select string_agg(status, ',') from asr_segments where job_id = '${job}'`));
  }
  expect(chunks(job, 'a')).toBe(0);
  expect(chunks(job, 'b')).toBe(0); // 开关关闭：不预读
  // 边看边录（来源 c）至少传了一整段（S3 按段上传：每段至少 2 秒，切点按 32 毫秒一格，第一段可能是 1.984 秒；原写“> 2 秒”在整套里一次 1.984 失败）。
  // “开头的声音没丢”由下面第一句字幕的视频时间判断（帧号从录音开始数，不是视频时间）
  expect(secs(job, 'c')).toBeGreaterThan(1.9);
  const first = Number(sql(`select min(start_ms) from translated_cues t join jobs j on j.version_id = t.version_id where j.id = '${job}'`));
  expect(first).toBeLessThan(3000 + 600); // 开头几秒是边看边录录到的，没有丢
  await expect.poll(() => page.evaluate(() => /\[native code\]/.test(Function.prototype.toString.call(SourceBuffer.prototype.appendBuffer))), { timeout: 20000 }).toBe(true); // 退回后已恢复原版
  await ctx.close();
});

// ---------------- 字幕缓冲（默认开） ----------------

/** 视频此刻的播放状态（检查预读后是否恢复原状） */
const videoState = (page: Page) => page.evaluate(() => { const v = document.querySelector('video')!; return { t: v.currentTime, paused: v.paused, muted: v.muted, volume: v.volume, rate: v.playbackRate, pitch: v.preservesPitch }; });

/** 一段时间内浮窗出现过的状态行与底注 */
async function watchOverlay(cdp: CDPSession, ms: number): Promise<{ statuses: Set<string>; footers: Set<string> }> {
  const statuses = new Set<string>();
  const footers = new Set<string>();
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const s = await overlay(cdp);
    statuses.add(s.status);
    footers.add(s.footer.replace(/\d\d:\d\d.*$/, ''));
    await new Promise((r) => setTimeout(r, 150));
  }
  return { statuses, footers };
}

test('字幕缓冲（来源 B，普通视频页）：点开始 → 正在准备字幕（静音快速预读）→ 回到原处、恢复原状 → 准备好自动继续 → 字幕同步中；不边看边录', async () => {
  test.setTimeout(180_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  const { page, cdp } = await openVideo(ctx, PLAIN_VID);
  // 你原来的设置：有声音、音量 0.6、正常倍速、保持音调；在第 5 秒播放
  await page.evaluate(async () => { const v = document.querySelector('video')!; v.muted = false; v.volume = 0.6; v.currentTime = 5; await v.play(); });
  const popup = await openPanel(ctx, sw);
  await expect(popup.getByRole('button', { name: '开始翻译' })).toBeEnabled({ timeout: 20000 });
  await popup.getByRole('button', { name: '开始翻译' }).click();
  const seen = await watchOverlay(cdp, 12_000);
  console.log('overlay statuses:', JSON.stringify([...seen.statuses]), 'footers:', JSON.stringify([...seen.footers]));
  expect(seen.statuses.has('正在准备字幕…')).toBe(true);
  await expect.poll(() => jobOf(email), { timeout: 15000 }).not.toBe('');
  const job = jobOf(email);
  await expect.poll(() => secs(job, 'b'), { timeout: 20000 }).toBeGreaterThanOrEqual(10); // S3：按声音秒数（12 秒的短视频读到片尾前 1 秒）
  // 准备好后自动继续播放，从原处（约 5 秒）往后
  await expect.poll(async () => (await videoState(page)).paused, { timeout: 30000 }).toBe(false);
  const st = await videoState(page);
  console.log('video after prefetch:', JSON.stringify(st));
  expect(st).toMatchObject({ muted: false, volume: 0.6, rate: 1, pitch: true });
  expect(st.t).toBeGreaterThan(4.5);
  expect(st.t).toBeLessThan(20);
  const s = await waitOverlay(cdp, (x) => x.target.startsWith('〔译〕'), 30000);
  expect(s.footer).toContain('字幕同步中');
  await page.screenshot({ path: `${EVIDENCE}/b-01-sync.png` });
  expect(chunks(job, 'c')).toBe(0); // 用预读的声音时不边看边录
  // 预读的声音按视频时间对准：每 3 秒开始说一句（约 2.4 秒），识别段从说话处开始（保留 0.1 秒），模拟识别每 2 秒切一行；
  // 窗口从 4 秒开始（多取 1 秒）时第一句是半句，从 4 秒开始
  await expect.poll(() => Number(sql(`select count(*) from translated_cues t join jobs j on j.version_id = t.version_id where j.id = '${job}' and start_ms > 5500`)), { timeout: 30000 }).toBeGreaterThan(2);
  const starts = sql(`select start_ms from translated_cues t join jobs j on j.version_id = t.version_id where j.id = '${job}' and start_ms between 5500 and 34000 order by start_ms`).split('\n').filter(Boolean).map(Number);
  // 离最近的“说话开始处（每 3 秒）”或“其后 2 秒的切行处”有多远
  const off = starts.map((st) => { const r = (((st + 100) % 3000) + 3000) % 3000; return [r, r - 3000, r - 2000, r + 1000].reduce((a, b) => (Math.abs(b) < Math.abs(a) ? b : a)); });
  console.log('cue starts (ms):', JSON.stringify(starts), 'offset from speech (ms):', JSON.stringify(off));
  // 本机声音输出延迟（ISS-062：预读声音的时间按它修正；扬声器与蓝牙耳机各跑一次校准）
  const outLat = await page.evaluate(async () => { const c = new AudioContext(); const g = c.createGain(); g.gain.value = 0; const o = c.createConstantSource(); o.connect(g).connect(c.destination); o.start(); const t0 = Date.now(); while (!(c.outputLatency > 0) && Date.now() - t0 < 1500) await new Promise((r) => setTimeout(r, 50)); const v = c.outputLatency; await c.close(); return Math.round(v * 1000); });
  console.log('output latency (ms):', outLat);
  // 预读录音延迟已按声音逐段比对校准（tests/real/b_align，2026-10-12）：多数句在 0.2 秒以内
  // 模拟识别偶尔把两句并成一段再每 2 秒切行，切行处不在说话处：按多数判断（≥ 80% 在 0.5 秒以内、中位数在 0.5 秒以内）
  const abs = off.map(Math.abs).sort((a, b) => a - b);
  expect(abs.filter((x) => x < 200).length / abs.length).toBeGreaterThanOrEqual(0.8);
  expect(abs[abs.length >> 1]).toBeLessThan(200);
  // 面板说明
  await expect(popup.locator('.ext-status')).toContainText('正在生成字幕，字幕会和说话同步显示', { timeout: 15000 });
  await popup.screenshot({ path: `${EVIDENCE}/b-02-panel.png`, fullPage: true });
  await ctx.close();
});

test('字幕缓冲：自动暂停中你自己按播放，以你为准（30 秒内不再自动暂停）；你自己暂停的不会被自动继续', async () => {
  test.setTimeout(150_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { sw } = await setup(ctx);
  const { page, cdp } = await openVideo(ctx, PLAIN_VID);
  await page.evaluate(() => document.querySelector('video')!.play());
  const popup = await openPanel(ctx, sw);
  await expect(popup.getByRole('button', { name: '开始翻译' })).toBeEnabled({ timeout: 20000 });
  await popup.getByRole('button', { name: '开始翻译' }).click();
  // 等预读结束、停在原处等字幕
  await waitOverlay(cdp, (x) => x.status === '正在准备字幕…', 20000);
  await expect.poll(async () => (await videoState(page)).rate, { timeout: 20000 }).toBe(1);
  await page.locator('#movie_player video').click(); // 你点了一下（页面上的点击）
  await page.evaluate(() => document.querySelector('video')!.play());
  await page.waitForTimeout(6000);
  expect((await videoState(page)).paused).toBe(false); // 没有被再次自动暂停
  // 你自己暂停：之后字幕准备好也不替你继续
  await page.evaluate(() => document.querySelector('video')!.pause());
  await page.waitForTimeout(8000);
  expect((await videoState(page)).paused).toBe(true);
  await ctx.close();
});

test('自动暂停等字幕时照常报告播放位置并说明“正在等字幕”，继续播放后不再带这个说明（ISS-063）', async () => {
  test.setTimeout(150_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx, { translation: 'slow-model' }); // 每次翻译等 3 秒：开头要等字幕
  const { page } = await openVideo(ctx, PLAIN_VID);
  await page.evaluate(() => document.querySelector('video')!.play());
  const popup = await openPanel(ctx, sw);
  await expect(popup.getByRole('button', { name: '开始翻译' })).toBeEnabled({ timeout: 20000 });
  await popup.getByRole('button', { name: '开始翻译' }).click();
  await page.bringToFront();
  await expect.poll(() => jobOf(email), { timeout: 15000 }).not.toBe('');
  const job = jobOf(email);
  const waiting = () => sql(`select coalesce(capture->>'waiting', '') from jobs where id = '${job}'`);
  // 预读结束、停在原处等字幕期间：后台收到“正在等字幕”的位置报告
  await expect.poll(waiting, { timeout: 40000, intervals: [200] }).toBe('true');
  expect((await videoState(page)).paused).toBe(true);
  // 字幕准备好、自动继续播放后：报告不再带“等字幕”
  await expect.poll(async () => (await videoState(page)).paused, { timeout: 40000 }).toBe(false);
  await expect.poll(waiting, { timeout: 10000 }).toBe('false');
  await ctx.close();
});

test('字幕缓冲 · 分段加载页：开头已缓冲的部分用一次预读补上（ISS-052）→ 之后用播放器已下载的声音、不再预读 → 停止后网页恢复原版', async () => {
  test.setTimeout(180_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  const { page, cdp } = await openVideo(ctx, MSE_VID);
  await page.evaluate(() => document.querySelector('video')!.play());
  const popup = await openPanel(ctx, sw);
  await expect(popup.getByRole('button', { name: '开始翻译' })).toBeEnabled({ timeout: 20000 });
  await popup.getByRole('button', { name: '开始翻译' }).click();
  await expect.poll(() => jobOf(email), { timeout: 15000 }).not.toBe('');
  const job = jobOf(email);
  await expect.poll(() => secs(job, 'b'), { timeout: 20000 }).toBeGreaterThanOrEqual(10); // S3：按声音秒数（12 秒的短视频读到片尾前 1 秒） // 开头缺口：预读
  await expect.poll(() => chunks(job, 'a'), { timeout: 30000 }).toBeGreaterThan(3); // 之后：来源 A
  const s = await waitOverlay(cdp, (x) => x.target.startsWith('〔译〕'), 40000);
  expect(s.footer).toContain('字幕同步中');
  // 等开头那一次预读的声音传完再数（ISS-058 后开头预读补到已缓冲的末尾，传得更久；原来在传送途中就数，会把同一次预读算成又预读）
  await expect.poll(async () => { const n = chunks(job, 'b'); await page.waitForTimeout(1500); return chunks(job, 'b') === n; }, { timeout: 20000 }).toBe(true);
  const id1 = lastId(job);
  await page.waitForTimeout(10_000);
  expect(newSince(job, 'b', id1)).toBeLessThanOrEqual(1); // 来源 A 覆盖后不再预读（S3：最多是切段器手上的尾巴切下送出）
  expect(notTail(job, id1, ['b'])).toBe(0);
  expect(chunks(job, 'c')).toBe(0);
  await page.screenshot({ path: `${EVIDENCE}/ab-01-sync.png` });
  await popup.bringToFront();
  await popup.getByRole('button', { name: '停止任务' }).click();
  await popup.getByRole('button', { name: '停止并保留字幕' }).click();
  await expect.poll(async () => (await pageEye(page)).appendNative, { timeout: 15000 }).toBe(true);
  expect(await pageEye(page)).toEqual({ globals: [], fetchNative: true, xhrOpenNative: true, appendNative: true, addSbNative: true });
  await ctx.close();
});

// ---------------- T1 补充 ----------------

test('网站设置“字幕缓冲”开关：默认开，关掉保存后生效（三语文字见 i18n 测试）', async () => {
  test.setTimeout(60_000);
  const ctx = await withExtension();
  const { site } = await setup(ctx);
  await site.goto(`${BASE}/settings/preferences`);
  await expect(site.getByText('字幕缓冲', { exact: true })).toBeVisible({ timeout: 15000 });
  await expect(site.getByText('字幕还没准备好时，视频会短暂停住几秒等字幕')).toBeVisible();
  await expect(site.locator('#subtitle-buffering')).toBeChecked();
  await site.screenshot({ path: `${EVIDENCE}/t1-settings-on.png`, fullPage: true });
  await site.uncheck('#subtitle-buffering');
  await site.getByRole('button', { name: '保存偏好' }).click();
  await expect(site.locator('#toast')).toHaveText('偏好已保存。');
  await site.reload();
  await expect(site.locator('#subtitle-buffering')).not.toBeChecked();
  expect((await api(site, 'GET', '/me/preferences')).body.subtitle_buffering).toBe(false);
  await ctx.close();
});

test('预读被网页打断（网页把倍速改回 1，YouTube 普通视频页）：YouTube 只预读一次，这一次失败即改边看边出，浮窗说明一次；视频恢复原状、继续播放（用户 2026-10-12 选“仍只快进一次 + 提示”）', async () => {
  test.setTimeout(150_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  const { page, cdp } = await openVideo(ctx, NORATE_VID);
  await page.evaluate(async () => { const v = document.querySelector('video')!; v.muted = false; v.volume = 0.6; await v.play(); });
  const popup = await openPanel(ctx, sw);
  await expect(popup.getByRole('button', { name: '开始翻译' })).toBeEnabled({ timeout: 20000 });
  await popup.getByRole('button', { name: '开始翻译' }).click();
  const s = await waitOverlay(cdp, (x) => x.footer.includes('暂时无法提前准备字幕，已改为边看边出'), 40000);
  await page.screenshot({ path: `${EVIDENCE}/t1-b-fallback.png` });
  expect(s.visible).toBe(true);
  expect((await coverState(cdp))!.shown).toBe(false); // 预读失败：盖板消失
  const job = jobOf(email);
  await expect.poll(() => chunks(job, 'c'), { timeout: 20000 }).toBeGreaterThan(1);
  expect(chunks(job, 'b')).toBe(0);
  await expect.poll(async () => (await videoState(page)).paused, { timeout: 10000 }).toBe(false);
  expect(await videoState(page)).toMatchObject({ muted: false, volume: 0.6, rate: 1, pitch: true });
  await waitOverlay(cdp, (x) => x.footer.includes('边看边出 · 字幕会稍晚') || x.footer.includes('延迟字幕'), 30000);
  await ctx.close();
});

test('来源 A 遇到广告：广告期间播放器送来的数据不处理，广告结束后照常（字幕缓冲关闭）', async () => {
  test.setTimeout(120_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx, { buffering: false });
  const { page } = await openVideo(ctx, AD_VID);
  await page.evaluate(() => document.querySelector('video')!.play());
  const popup = await openPanel(ctx, sw);
  await expect(popup.getByRole('button', { name: '开始翻译' })).toBeEnabled({ timeout: 20000 });
  await popup.getByRole('button', { name: '开始翻译' }).click();
  await expect.poll(() => jobOf(email), { timeout: 15000 }).not.toBe('');
  const job = jobOf(email);
  const adOn = () => page.evaluate(() => document.getElementById('movie_player')!.classList.contains('ad-showing'));
  while (await adOn()) {
    expect(chunks(job, 'a')).toBe(0); // 广告标记期间：不处理
    await page.waitForTimeout(500);
  }
  await expect.poll(() => chunks(job, 'a'), { timeout: 30000 }).toBeGreaterThan(0); // 广告结束后照常
  await ctx.close();
});

test('插件重新加载后的补注入：用已有的识别请求确认页面脚本已在（不靠网页上的全局标记、不设可被探测的 ping），页面上没有 VCO 全局变量', async () => {
  test.setTimeout(60_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { sw } = await setup(ctx);
  const { page } = await openVideo(ctx, PLAIN_VID);
  const r = await sw.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ url: 'https://www.youtube.com/watch*' });
    return chrome.tabs.sendMessage(tab.id!, { type: 'vco.main.check' });
  });
  expect(r).toEqual({ ok: true });
  expect((await pageEye(page)).globals).toEqual([]);
  await ctx.close();
});

test('S2b-1 指标（模拟）：分段加载页、字幕缓冲开——开始说话时字幕已是译文的比例 ≥ 90%（每 3 秒一句，统计 40 秒）', async () => {
  test.setTimeout(240_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { sw } = await setup(ctx);
  const { page, cdp } = await openVideo(ctx, MSE_VID);
  await page.evaluate(() => document.querySelector('video')!.play());
  const popup = await openPanel(ctx, sw);
  await expect(popup.getByRole('button', { name: '开始翻译' })).toBeEnabled({ timeout: 20000 });
  const t0 = Date.now();
  await popup.getByRole('button', { name: '开始翻译' }).click();
  // 开头准备：等到浮窗第一次显示“字幕同步中”且视频在播放
  await waitOverlay(cdp, (x) => x.footer.includes('字幕同步中') && x.status !== '正在准备字幕…', 60000);
  console.log('start wait (s, simulated):', ((Date.now() - t0) / 1000).toFixed(1));
  const firstAt = await page.evaluate(() => document.querySelector('video')!.currentTime);
  // 每句说话开始后 0.2–0.8 秒内第一次取样：是不是译文
  const result = new Map<number, boolean>();
  const tEnd = Date.now() + 45_000;
  while (Date.now() < tEnd) {
    const ct = await page.evaluate(() => document.querySelector('video')!.currentTime);
    const k = Math.floor(ct / 3);
    const into = ct - k * 3;
    if (k * 3 > firstAt + 1 && into >= 0.2 && into <= 0.8 && !result.has(k)) result.set(k, (await overlay(cdp)).target.startsWith('〔译〕'));
    if (result.size >= 12) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const ok = [...result.values()].filter(Boolean).length;
  console.log('sentences checked:', result.size, 'translated at speech start:', ok, JSON.stringify([...result.entries()]));
  expect(result.size).toBeGreaterThanOrEqual(8);
  expect(ok / result.size).toBeGreaterThanOrEqual(0.9);
  await ctx.close();
});

test('短视频（12 秒）：预读一次读完（ISS-182 起读到片尾前 1 秒），不算“播完”，录音与任务继续；字幕同步', async () => {
  test.setTimeout(120_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  const { page, cdp } = await openVideo(ctx, SHORT_VID);
  await page.evaluate(() => document.querySelector('video')!.play());
  const popup = await openPanel(ctx, sw);
  await expect(popup.getByRole('button', { name: '开始翻译' })).toBeEnabled({ timeout: 20000 });
  await popup.getByRole('button', { name: '开始翻译' }).click();
  await expect.poll(() => jobOf(email), { timeout: 15000 }).not.toBe('');
  const job = jobOf(email);
  await expect.poll(() => secs(job, 'b'), { timeout: 20000 }).toBeGreaterThanOrEqual(10); // S3：按声音秒数（12 秒的短视频读到片尾前 1 秒）
  await page.waitForTimeout(3000);
  expect(sql(`select status || ' ' || coalesce(capture->>'reason', '-') from jobs where id = '${job}'`)).toMatch(/^(running|completed) /); // 没有因预读到片尾而结束录音
  expect(sql(`select coalesce(capture->>'reason', '-') from jobs where id = '${job}'`)).not.toBe('ended');
  await waitOverlay(cdp, (x) => x.target.startsWith('〔译〕'), 30000);
  // 整段都已处理完时按原有规则自动完成（循环播放的短视频，F07.3），结束原因是“整段已覆盖”而不是“播完”
  await expect.poll(() => sql(`select status || ' ' || coalesce(capture->>'reason', '-') from jobs where id = '${job}'`), { timeout: 60000 }).toMatch(/^(running -|completed covered)$/);
  await ctx.close();
});

test('ISS-182：预读读到片尾前 1 秒就停，视频不进入“播完”（真实 X 会把之后的接着播立即暂停；本机 YouTube 测试页不模拟这一点，只验证不再播完，模拟）；预读后照常接着播', async () => {
  test.setTimeout(120_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  const { page } = await openVideo(ctx, SHORT_VID);
  // 只读记下视频事件（播完 ended、预读最远读到哪里）
  await page.evaluate(() => {
    const v = document.querySelector('video')!;
    const w = window as unknown as { __ev: { ended: number; maxT: number } };
    w.__ev = { ended: 0, maxT: 0 };
    v.addEventListener('ended', () => w.__ev.ended++);
    v.addEventListener('timeupdate', () => (w.__ev.maxT = Math.max(w.__ev.maxT, v.currentTime)));
    void v.play();
  });
  const popup = await openPanel(ctx, sw);
  await expect(popup.getByRole('button', { name: '开始翻译' })).toBeEnabled({ timeout: 20000 });
  await popup.getByRole('button', { name: '开始翻译' }).click();
  await expect.poll(() => jobOf(email), { timeout: 15000 }).not.toBe('');
  const job = jobOf(email);
  await expect.poll(() => secs(job, 'b'), { timeout: 20000 }).toBeGreaterThanOrEqual(10); // S3：按声音秒数（12 秒的短视频读到片尾前 1 秒） // 一次读完（短视频）
  await page.bringToFront();
  const ev = () => page.evaluate(() => (window as unknown as { __ev: { ended: number; maxT: number } }).__ev);
  const dur = await page.evaluate(() => document.querySelector('video')!.duration);
  await expect.poll(async () => (await videoState(page)).paused, { timeout: 30000 }).toBe(false); // 准备好后接着播
  const e = await ev();
  expect(e.ended).toBe(0); // 改前：预读快放到片尾，出现 ended
  expect(e.maxT).toBeLessThan(dur - 0.3);
  const t0 = (await videoState(page)).t;
  await page.waitForTimeout(1500);
  expect((await videoState(page)).t).toBeGreaterThan(t0 + 0.5); // 确实在往前播
  await ctx.close();
});

test('ISS-182 审查中-1：在片尾前约 4 秒处开始，预读（读到片尾前 1 秒）后准备好就继续，不等满 15 秒（本机测试页，模拟）', async () => {
  test.setTimeout(120_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  const { page } = await openVideo(ctx, SHORT_VID);
  await page.evaluate(() => { const v = document.querySelector('video')!; v.pause(); v.currentTime = v.duration - 4; });
  const popup = await openPanel(ctx, sw);
  await expect(popup.getByRole('button', { name: '开始翻译' })).toBeEnabled({ timeout: 20000 });
  await page.evaluate(() => document.querySelector('video')!.play()); // 面板准备好后才播放，免得开始前就播完（复核低-3）
  await popup.getByRole('button', { name: '开始翻译' }).click();
  await expect.poll(() => jobOf(email), { timeout: 15000 }).not.toBe('');
  const job = jobOf(email);
  await expect.poll(() => chunks(job, 'b'), { timeout: 20000 }).toBeGreaterThan(0); // 预读读完、已上传
  await page.bringToFront();
  const t0 = Date.now();
  await expect.poll(async () => (await videoState(page)).paused, { timeout: 12000, intervals: [250] }).toBe(false); // 改前：要等满 15 秒
  expect(Date.now() - t0).toBeLessThan(12000);
  await ctx.close();
});

test('播放中每 2 秒报告播放位置：后台记下的位置与视频实际位置相差不超过 3 秒', async () => {
  test.setTimeout(120_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  const { page } = await openVideo(ctx, MSE_VID);
  await page.evaluate(() => document.querySelector('video')!.play());
  const popup = await openPanel(ctx, sw);
  await expect(popup.getByRole('button', { name: '开始翻译' })).toBeEnabled({ timeout: 20000 });
  await popup.getByRole('button', { name: '开始翻译' }).click();
  await expect.poll(() => jobOf(email), { timeout: 15000 }).not.toBe('');
  const job = jobOf(email);
  await expect.poll(async () => page.evaluate(() => !document.querySelector('video')!.paused && document.querySelector('video')!.currentTime > 12), { timeout: 60000 }).toBe(true);
  for (let i = 0; i < 3; i++) {
    await page.waitForTimeout(3000);
    const v = await page.evaluate(() => document.querySelector('video')!.currentTime * 1000);
    const srv = Number(sql(`select (playback->>'position_ms')::int from jobs where id = '${job}'`));
    expect(Math.abs(v - srv)).toBeLessThan(3000);
  }
  await ctx.close();
});

// ---------------- 独立审查后补充 ----------------

/** 等到预读进行中（视频在 8 倍速播放） */
const waitPrefetching = (page: Page) => expect.poll(() => page.evaluate(() => document.querySelector('video')!.playbackRate), { timeout: 20000, intervals: [50] }).toBe(8);

test('预读进行中你点了一下：立即中止、恢复原状、不替你继续播放；30 秒内不再预读，这段由边看边录补上', async () => {
  test.setTimeout(150_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  const { page } = await openVideo(ctx, PLAIN_VID);
  await page.evaluate(async () => { const v = document.querySelector('video')!; v.muted = false; v.volume = 0.6; v.currentTime = 5; await v.play(); });
  const popup = await openPanel(ctx, sw);
  await expect(popup.getByRole('button', { name: '开始翻译' })).toBeEnabled({ timeout: 20000 });
  await popup.getByRole('button', { name: '开始翻译' }).click();
  await page.bringToFront();
  await waitPrefetching(page);
  await page.mouse.click(10, 10); // 你在页面上点了一下
  await expect.poll(async () => (await videoState(page)).rate, { timeout: 10000 }).toBe(1);
  const st = await videoState(page);
  expect(st).toMatchObject({ muted: false, volume: 0.6, pitch: true });
  expect(st.t).toBeGreaterThan(4.5);
  expect(st.t).toBeLessThan(6);
  await page.waitForTimeout(3000);
  expect((await videoState(page)).paused).toBe(true); // 不替你继续播放
  const job = jobOf(email);
  const id2 = lastId(job);
  await page.evaluate(() => document.querySelector('video')!.play()); // 你自己继续看
  await page.waitForTimeout(12_000);
  expect(newSince(job, 'b', id2)).toBeLessThanOrEqual(1); // 30 秒内不再预读（S3：最多是切段器手上的尾巴切下送出）
  expect(notTail(job, id2, ['b'])).toBe(0);
  expect((await videoState(page)).rate).toBe(1);
  expect(secs(job, 'c')).toBeGreaterThan(2); // 这段由边看边录补上（S3：按声音秒数）
  await ctx.close();
});

test('预读进行中停止任务：视频回到原处并恢复原来的播放状态', async () => {
  test.setTimeout(120_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { sw } = await setup(ctx);
  const { page, cdp } = await openVideo(ctx, PLAIN_VID);
  await page.evaluate(async () => { const v = document.querySelector('video')!; v.currentTime = 5; await v.play(); });
  const popup = await openPanel(ctx, sw);
  await expect(popup.getByRole('button', { name: '开始翻译' })).toBeEnabled({ timeout: 20000 });
  await popup.getByRole('button', { name: '开始翻译' }).click();
  await waitPrefetching(page);
  expect((await coverState(cdp))!.shown).toBe(true);
  await popup.getByRole('button', { name: '停止任务' }).click();
  await popup.getByRole('button', { name: '停止并保留字幕' }).click();
  await expect.poll(async () => (await videoState(page)).rate, { timeout: 15000 }).toBe(1); // 预读中止、恢复原状
  await expect.poll(async () => (await videoState(page)).paused, { timeout: 15000 }).toBe(false);
  await page.waitForTimeout(2000);
  const st = await videoState(page);
  expect(st).toMatchObject({ rate: 1, paused: false });
  expect(st.t).toBeLessThan(20); // 回到原处附近继续播放，没有停在预读窗口里
  expect((await coverState(cdp))!.shown).toBe(false); // 盖板随预读中止消失
  await ctx.close();
});

test('字幕缓冲开 · 拖到没处理过的地方：正在准备字幕（预读新位置）→ 准备好自动继续 → 新位置的字幕', async () => {
  test.setTimeout(150_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  const { page, cdp } = await openVideo(ctx, PLAIN_VID);
  await page.evaluate(() => document.querySelector('video')!.play());
  const popup = await openPanel(ctx, sw);
  await expect(popup.getByRole('button', { name: '开始翻译' })).toBeEnabled({ timeout: 20000 });
  await popup.getByRole('button', { name: '开始翻译' }).click();
  await page.bringToFront();
  await waitOverlay(cdp, (x) => x.target.startsWith('〔译〕'), 40000);
  const job = jobOf(email);
  await page.evaluate(() => { document.querySelector('video')!.currentTime = 45; });
  const seen = await watchOverlay(cdp, 8000);
  expect(seen.statuses.has('正在准备字幕…')).toBe(true);
  await expect.poll(() => Number(sql(`select coalesce(max((a->>'m')::int),0) from job_chunks c, jsonb_array_elements(c.media_intervals) a where c.job_id='${job}' and c.source='b'`)), { timeout: 20000 }).toBeGreaterThan(44_000);
  await expect.poll(async () => (await videoState(page)).paused, { timeout: 30000 }).toBe(false);
  await expect.poll(() => Number(sql(`select count(*) from translated_cues t join jobs j on j.version_id=t.version_id where j.id='${job}' and start_ms >= 44000`)), { timeout: 30000 }).toBeGreaterThan(0);
  await ctx.close();
});

// ---------------- 用户就审查待定项选择后补充（平台限制、ISS-054、ISS-053） ----------------

test('平台限制信号：页面出现播放错误层时停止提前拿声音与预读、恢复网页原版、改边看边出并提示一次，不再重试', async () => {
  test.setTimeout(150_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  const { page, cdp } = await openVideo(ctx, MSE_VID);
  await page.evaluate(() => document.querySelector('video')!.play());
  const popup = await openPanel(ctx, sw);
  await expect(popup.getByRole('button', { name: '开始翻译' })).toBeEnabled({ timeout: 20000 });
  await popup.getByRole('button', { name: '开始翻译' }).click();
  await page.bringToFront();
  await expect.poll(() => jobOf(email), { timeout: 15000 }).not.toBe('');
  const job = jobOf(email);
  await expect.poll(() => chunks(job, 'a'), { timeout: 30000 }).toBeGreaterThan(0);
  expect((await pageEye(page)).appendNative).toBe(false);
  // 平台显示播放错误（模拟信号：YouTube 的错误层）
  await page.evaluate(() => { const d = document.createElement('div'); d.className = 'ytp-error'; d.textContent = 'An error occurred'; d.style.cssText = 'position:absolute;inset:0;background:#000;color:#fff'; document.getElementById('movie_player')!.appendChild(d); });
  await waitOverlay(cdp, (x) => x.footer.includes('暂时无法提前准备字幕，已改为边看边出'), 15000);
  await expect.poll(async () => (await pageEye(page)).appendNative, { timeout: 10000 }).toBe(true); // 网页功能恢复原版
  // 退回前已排在上传队列里的声音会陆续送达：等数量稳定再计数
  let a1 = -1;
  await expect.poll(async () => { const n = chunks(job, 'a'); const same = n === a1; a1 = n; return same; }, { timeout: 30000, intervals: [2000] }).toBe(true);
  const id1 = lastId(job);
  await page.evaluate(() => document.querySelector('video')!.play());
  await page.waitForTimeout(8000);
  // 不再提前拿声音、不再预读；S3：切段器手上已拿到的尾巴（最多一段、紧接着之前的段）播放接近时照常切下送出
  expect(newSince(job, 'a', id1)).toBeLessThanOrEqual(1);
  expect(newSince(job, 'b', id1)).toBe(0);
  expect(notTail(job, id1, ['a', 'b'])).toBe(0);
  await ctx.close();
});

test('ISS-054：网页发 ping 得不到回应；偷到通道名伪造的声音帧（离播放位置太远）被拒收，不上传、不花钱；C5：用旧的固定名字什么也听不到', async () => {
  test.setTimeout(120_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx, { buffering: false });
  const { page } = await openVideo(ctx, EVIL_VID);
  await page.evaluate(() => document.querySelector('video')!.play());
  const popup = await openPanel(ctx, sw);
  await expect(popup.getByRole('button', { name: '开始翻译' })).toBeEnabled({ timeout: 20000 });
  await popup.getByRole('button', { name: '开始翻译' }).click();
  await expect.poll(() => jobOf(email), { timeout: 15000 }).not.toBe('');
  const job = jobOf(email);
  await expect.poll(() => page.evaluate(() => (window as any).__evil.sent), { timeout: 20000 }).toBeGreaterThan(200); // 知道这一版名字的网页确实偷到了通道名并在伪造
  await page.waitForTimeout(5000);
  expect(await page.evaluate(() => (window as any).__evil.pong)).toBe(false);
  expect(await page.evaluate(() => (window as any).__evil.oldHeard)).toBe(1); // C5：旧的固定名字上只有网页自己发的那一次试探，插件的请求与回应都不在那里
  expect(maxChunkMs(job, 'a')).toBeLessThan(400_000); // 伪造的 500 秒处声音没有上传
  await expect.poll(() => chunks(job, 'a'), { timeout: 30000 }).toBeGreaterThan(0); // 播放器自己的声音照常
  await ctx.close();
});

test('ISS-053：预读失败的原因随播放位置报告存入任务记录（网页把倍速改回 → page_interrupted）', async () => {
  test.setTimeout(120_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  const { page } = await openVideo(ctx, NORATE_VID);
  await page.evaluate(() => document.querySelector('video')!.play());
  const popup = await openPanel(ctx, sw);
  await expect(popup.getByRole('button', { name: '开始翻译' })).toBeEnabled({ timeout: 20000 });
  await popup.getByRole('button', { name: '开始翻译' }).click();
  await page.bringToFront();
  await expect.poll(() => jobOf(email), { timeout: 15000 }).not.toBe('');
  const job = jobOf(email);
  await expect.poll(() => sql(`select coalesce(capture->'prefetch_failures'->0->>'reason', '') from jobs where id = '${job}'`), { timeout: 40000 }).toBe('page_interrupted');
  await ctx.close();
});

// ---------------- 第二次审查后（用户选择：预读中拖动留在拖到的位置、你暂停时不预读） ----------------

test('预读进行中你点击后跳转（盖板盖住进度条，鼠标拖动实际为“点一下中止 + 再拖”；键盘跳转同此）：立即停止预读、留在你跳到的位置、恢复倍速并继续播放、盖板消失', async () => {
  test.setTimeout(120_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { sw } = await setup(ctx);
  const { page, cdp } = await openVideo(ctx, PLAIN_VID);
  await page.evaluate(async () => { const v = document.querySelector('video')!; v.currentTime = 5; await v.play(); });
  const popup = await openPanel(ctx, sw);
  await expect(popup.getByRole('button', { name: '开始翻译' })).toBeEnabled({ timeout: 20000 });
  await popup.getByRole('button', { name: '开始翻译' }).click();
  await page.bringToFront();
  await waitPrefetching(page);
  // 你点一下并跳到 40 秒（点击 + 随后的跳转）
  await page.mouse.click(400, 300);
  await page.evaluate(() => { document.querySelector('video')!.currentTime = 40; });
  await expect.poll(async () => (await videoState(page)).rate, { timeout: 10000 }).toBe(1);
  await page.waitForTimeout(1500);
  const st = await videoState(page);
  expect(st.t).toBeGreaterThan(39); // 留在你拖到的位置，没有被改回 5 秒
  expect(st.pitch).toBe(true);
  expect((await coverState(cdp))!.shown).toBe(false);
  await ctx.close();
});

test('你自己暂停着时不预读（画面不动）；你按播放后才预读', async () => {
  test.setTimeout(120_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  const { page } = await openVideo(ctx, PLAIN_VID);
  await page.evaluate(() => { const v = document.querySelector('video')!; v.pause(); v.currentTime = 5; });
  const popup = await openPanel(ctx, sw);
  await expect(popup.getByRole('button', { name: '开始翻译' })).toBeEnabled({ timeout: 20000 });
  await popup.getByRole('button', { name: '开始翻译' }).click();
  await page.bringToFront();
  await expect.poll(() => jobOf(email), { timeout: 15000 }).not.toBe('');
  const job = jobOf(email);
  const rates: number[] = [];
  for (let i = 0; i < 16; i++) { rates.push(await page.evaluate(() => document.querySelector('video')!.playbackRate)); await page.waitForTimeout(500); }
  expect(Math.max(...rates)).toBe(1); // 暂停时没有快进
  expect(chunks(job, 'b')).toBe(0);
  expect((await videoState(page)).paused).toBe(true);
  await page.evaluate(() => document.querySelector('video')!.play());
  await expect.poll(() => chunks(job, 'b'), { timeout: 20000 }).toBeGreaterThan(3); // 按播放后才预读
  await ctx.close();
});

// ---------------- 验收试用后（用户选：YouTube 只在开头和你拖动后快进一次） ----------------

test('YouTube 正常播放中遇到来源 A 拿不到声音的地方（播放器以前下载过、不再交出来）：不再快进，改边看边出补上；之后自动恢复同步', async () => {
  test.setTimeout(180_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  const { page } = await openVideo(ctx, HIDE_VID);
  await page.evaluate(() => document.querySelector('video')!.play());
  const popup = await openPanel(ctx, sw);
  await expect(popup.getByRole('button', { name: '开始翻译' })).toBeEnabled({ timeout: 20000 });
  await popup.getByRole('button', { name: '开始翻译' }).click();
  await page.bringToFront();
  await expect.poll(() => jobOf(email), { timeout: 15000 }).not.toBe('');
  const job = jobOf(email);
  // 开头：允许预读一次（ISS-052）
  await expect.poll(() => chunks(job, 'b'), { timeout: 30000 }).toBeGreaterThan(0);
  await expect.poll(async () => page.evaluate(() => document.querySelector('video')!.currentTime), { timeout: 60000 }).toBeGreaterThan(33);
  const id0 = lastId(job);
  // 播过 70–80 秒（来源 A 拿不到；放在开头预读最多补到的 60 秒之后，ISS-058）：全程不快进
  let maxRate = 1;
  while ((await page.evaluate(() => document.querySelector('video')!.currentTime)) < 85) {
    maxRate = Math.max(maxRate, await page.evaluate(() => document.querySelector('video')!.playbackRate));
    await page.waitForTimeout(250);
  }
  expect(maxRate).toBe(1);
  // 不再预读；S3：切段器手上已拿到的尾巴（最多一段、紧接着之前的段）播放接近时照常切下送出
  expect(newSince(job, 'b', id0)).toBeLessThanOrEqual(1);
  expect(notTail(job, id0, ['b'])).toBe(0);
  // 这段由边看边录补上
  expect(Number(sql(`select count(*) from job_chunks c, jsonb_array_elements(c.media_intervals) a where c.job_id='${job}' and coalesce(c.source,'c')='c' and (a->>'m')::int between 69000 and 81000`))).toBeGreaterThan(0);
  await ctx.close();
});

test('YouTube 来源 A 一帧声音都不给（普通视频页）：开头预读用完前像 X 一样接着预读下一段，不退回边看边录（ISS-106 审查高 1，用户 2026-10-19 选“来源 A 没声音时像 X 一样继续预读”）', async () => {
  test.setTimeout(240_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { email, page } = await startOn(ctx, LONG_VID, async (p) => { await p.evaluate(async () => { await document.querySelector('video')!.play(); }); });
  await expect.poll(() => jobOf(email), { timeout: 15000 }).not.toBe('');
  const job = jobOf(email);
  // 开头预读（最多 60 秒，ISS-058）；普通视频页来源 A 拿不到帧，播放 10 秒后判定不可用
  await expect.poll(() => chunks(job, 'b'), { timeout: 40000 }).toBeGreaterThan(0);
  // 快到开头预读的末尾（约 60 秒）时接着预读下一段（预读期间视频在 8 倍速快放，位置不是真实播放位置：先等预读的声音到，再等正常速度播过 75 秒）
  await expect.poll(() => maxChunkMs(job, 'b'), { timeout: 150_000, intervals: [1000] }).toBeGreaterThan(80_000);
  await expect.poll(async () => page.evaluate(() => { const v = document.querySelector('video')!; return v.playbackRate === 1 && !v.paused ? v.currentTime : 0; }), { timeout: 90_000, intervals: [1000] }).toBeGreaterThan(75);
  const bMax = maxChunkMs(job, 'b');
  const liveMid = Number(sql(`select count(*) from job_chunks c, jsonb_array_elements(c.media_intervals) a where c.job_id='${job}' and coalesce(c.source,'c')='c' and (a->>'m')::int between 62000 and 75000`));
  console.log('ISS106', { bMax, liveMid, a: chunks(job, 'a') });
  expect(chunks(job, 'a')).toBe(0);
  expect(bMax).toBeGreaterThan(80_000); // 接着预读过开头那 60 秒
  expect(liveMid).toBe(0); // 62–75 秒没有靠边看边录
  await ctx.close();
});

test('YouTube 播放器成批下载（开头多下载一段后很久不再下载）：来源 A 不被误判失效，只在开头预读一次，之后不再快进、继续拿到播放器新下载的声音（真实冒烟第 8 轮）', async () => {
  test.setTimeout(200_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  const { page } = await openVideo(ctx, BURST_VID);
  await page.evaluate(() => document.querySelector('video')!.play());
  const popup = await openPanel(ctx, sw);
  await expect(popup.getByRole('button', { name: '开始翻译' })).toBeEnabled({ timeout: 20000 });
  await popup.getByRole('button', { name: '开始翻译' }).click();
  await page.bringToFront();
  await expect.poll(() => jobOf(email), { timeout: 15000 }).not.toBe('');
  const job = jobOf(email);
  // 开头：预读一次补上已缓冲的部分（ISS-052）；同时播放器多下载一段（40–70 秒），之后要到缓冲不足 40 秒才再下载
  await expect.poll(() => chunks(job, 'b'), { timeout: 30000 }).toBeGreaterThan(0);
  await page.evaluate(() => (window as any).__player.grow());
  await expect.poll(async () => page.evaluate(() => { const v = document.querySelector('video')!; return v.playbackRate === 1 && !v.paused; }), { timeout: 60000 }).toBe(true);
  // 等开头那一次预读的声音传完再数（ISS-058 后开头预读补到已缓冲的末尾、传得更久；M2.9 全部测试中曾在传送途中就数，32 → 41）
  await expect.poll(async () => { const n = chunks(job, 'b'); await page.waitForTimeout(1500); return chunks(job, 'b') === n; }, { timeout: 20000 }).toBe(true);
  const id0 = lastId(job);
  // 之后约 45 秒（来源 A 有 20 多秒没有新数据）：不再快进、不再预读
  let maxRate = 1;
  const t0 = Date.now();
  while (Date.now() - t0 < 45_000) {
    maxRate = Math.max(maxRate, await page.evaluate(() => document.querySelector('video')!.playbackRate));
    await page.waitForTimeout(250);
  }
  expect(maxRate).toBe(1);
  // 不再预读；S3：切段器手上已拿到的尾巴（最多一段、紧接着之前的段）播放接近时照常切下送出
  expect(newSince(job, 'b', id0)).toBeLessThanOrEqual(1);
  expect(notTail(job, id0, ['b'])).toBe(0);
  // 来源 A 没有被判失效：播放器之后新下载的声音（70 秒以后）照样拿到
  await expect.poll(() => Number(sql(`select count(*) from job_chunks c, jsonb_array_elements(c.media_intervals) a where c.job_id='${job}' and c.source='a' and (a->>'m')::int >= 70000`)), { timeout: 40000 }).toBeGreaterThan(0);
  await ctx.close();
});

test('YouTube 开头播放器已缓冲超过 30 秒：开头那一次预读补到来源 A 开始有声音的地方，中间不留空档（ISS-058）', async () => {
  test.setTimeout(150_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  const { page } = await openVideo(ctx, BURST_VID); // 成批下载：一次补到 40 秒
  await page.evaluate(() => document.querySelector('video')!.play());
  await expect.poll(() => page.evaluate(() => { const v = document.querySelector('video')!; const b = v.buffered; return b.length ? b.end(b.length - 1) - v.currentTime : 0; }), { timeout: 30000 }).toBeGreaterThan(34); // 点开始前已缓冲超过 30 秒
  const popup = await openPanel(ctx, sw);
  await expect(popup.getByRole('button', { name: '开始翻译' })).toBeEnabled({ timeout: 20000 });
  await popup.getByRole('button', { name: '开始翻译' }).click();
  await page.bringToFront();
  await expect.poll(() => jobOf(email), { timeout: 15000 }).not.toBe('');
  const job = jobOf(email);
  await expect.poll(() => chunks(job, 'a'), { timeout: 60000 }).toBeGreaterThan(3);
  // 等开头预读的声音传完
  await expect.poll(async () => { const n = chunks(job, 'b'); await page.waitForTimeout(1500); return n > 0 && chunks(job, 'b') === n; }, { timeout: 40000 }).toBe(true);
  const ms = (src: string, agg: string) => Number(sql(`select coalesce(${agg}((a->>'m')::int), -1) from job_chunks c, jsonb_array_elements(c.media_intervals) a where c.job_id='${job}' and coalesce(c.source,'c')='${src}'`));
  const bFrom = ms('b', 'min');
  const bTo = ms('b', 'max') + 1000; // 每包 1 秒
  const aFrom = ms('a', 'min');
  console.log('ISS058', { bFrom, bTo, aFrom });
  expect(bTo - bFrom).toBeGreaterThan(31_000); // 不再只补 30 秒
  expect(bTo).toBeGreaterThanOrEqual(aFrom - 1500); // 一直补到来源 A 开始有声音的地方
  expect(Number(sql(`select count(*) from job_chunks c, jsonb_array_elements(c.media_intervals) a where c.job_id='${job}' and coalesce(c.source,'c')='c' and (a->>'m')::int < ${aFrom}`))).toBe(0); // 中间没有靠边看边录补的空档
  await ctx.close();
});

// ---------------- PLAN-004-v3-S2b-cover：预读时用定格画面盖住播放器 ----------------

/** 盖板状态（浮窗封闭外壳内，经开发者协议读取，只用于测试） */
async function coverState(cdp: CDPSession) {
  const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const find = (n: any): any => {
    if (n.shadowRoots?.[0] && JSON.stringify(n.shadowRoots[0]).includes('"drag-handle"')) return n;
    for (const c of [...(n.children ?? []), ...(n.shadowRoots ?? [])]) { const f = find(c); if (f) return f; }
    return null;
  };
  const host = find(root);
  if (!host?.shadowRoots?.[0]) return null;
  const { object } = await cdp.send('DOM.resolveNode', { backendNodeId: host.shadowRoots[0].backendNodeId });
  const { result } = await cdp.send('Runtime.callFunctionOn', {
    objectId: object.objectId!,
    returnByValue: true,
    functionDeclaration: `function () {
      const c = this.querySelector('.cover'); const cv = c.querySelector('canvas'); const r = c.getBoundingClientRect();
      let lit = 0; try { const d = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data; for (let i = 0; i < d.length; i += 400) if (d[i] + d[i + 1] + d[i + 2] > 30) lit++; } catch { lit = -1; }
      return { shown: !c.hidden, dark: c.classList.contains('dark'), canvas: !cv.hidden, text: c.textContent, rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }, lit, hostAttrs: this.host.attributes.length };
    }`,
  });
  return result.value as { shown: boolean; dark: boolean; canvas: boolean; text: string; rect: { x: number; y: number; w: number; h: number }; lit: number; hostAttrs: number };
}

async function startOn(ctx: BrowserContext, id: string, setupFn: (p: Page) => Promise<void>) {
  const { email, sw } = await setup(ctx);
  const { page, cdp } = await openVideo(ctx, id);
  await setupFn(page);
  const popup = await openPanel(ctx, sw);
  await expect(popup.getByRole('button', { name: '开始翻译' })).toBeEnabled({ timeout: 20000 });
  await popup.getByRole('button', { name: '开始翻译' }).click();
  await page.bringToFront();
  return { email, page, cdp, popup };
}

test('预读时定格画面盖住播放器：显示此刻画面与“正在准备字幕…”，底下在快放；预读结束盖板消失；网页上无新增标记', async () => {
  test.setTimeout(120_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { page, cdp } = await startOn(ctx, PLAIN_VID, async (p) => { await p.evaluate(async () => { const v = document.querySelector('video')!; v.currentTime = 5; await v.play(); }); });
  await waitPrefetching(page);
  const c = await coverState(cdp);
  console.log('cover during prefetch:', JSON.stringify(c));
  expect(c).toMatchObject({ shown: true, dark: false, canvas: true, text: '正在准备字幕…', hostAttrs: 0 });
  expect(c!.lit).not.toBe(0); // 画上了画面（测试视频为灰色画面）
  const pl = (await page.locator('#movie_player').boundingBox())!;
  expect(Math.abs(c!.rect.x - pl.x)).toBeLessThanOrEqual(2);
  expect(Math.abs(c!.rect.w - pl.width)).toBeLessThanOrEqual(2);
  await page.screenshot({ path: `${EVIDENCE}/cover-01-during-prefetch.png` });
  expect(await page.evaluate(() => document.querySelector('video')!.playbackRate)).toBe(8); // 底下确实在快放
  await expect.poll(async () => (await page.evaluate(() => document.querySelector('video')!.playbackRate)), { timeout: 20000 }).toBe(1);
  // 盖板在跳回原处完成后才撤下（prefetch.ts：先改回倍速、再跳回、跳转完成后撤盖板），倍速变回 1 时可能还在跳转中：
  // 等它撤下并记下用了多久（ISS-182 起 60 秒视频不再快放到片尾，跳回耗时变化，原来“倍速变回 1 的同一刻盖板已撤”的写法会偶发失败）
  const hideT0 = Date.now();
  await expect.poll(async () => (await coverState(cdp))!.shown, { timeout: 5000, intervals: [100] }).toBe(false);
  console.log('cover hidden after rate=1 (ms):', Date.now() - hideT0);
  expect((await pageEye(page)).globals).toEqual([]);
  await ctx.close();
});

test('点一下盖板：立即中止预读、盖板消失、回到原处（以你为准）', async () => {
  test.setTimeout(120_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { page, cdp } = await startOn(ctx, PLAIN_VID, async (p) => { await p.evaluate(async () => { const v = document.querySelector('video')!; v.currentTime = 5; await v.play(); }); });
  await waitPrefetching(page);
  const pl = (await page.locator('#movie_player').boundingBox())!;
  await page.mouse.click(pl.x + pl.width / 2, pl.y + pl.height / 2);
  await expect.poll(async () => (await coverState(cdp))!.shown, { timeout: 10000 }).toBe(false);
  const st = await videoState(page);
  expect(st.rate).toBe(1);
  expect(st.t).toBeGreaterThan(4.5);
  expect(st.t).toBeLessThan(6);
  await ctx.close();
});

test('取不到画面（只有声音的视频）：半透明深色盖板 + 文字', async () => {
  test.setTimeout(120_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { page, cdp } = await startOn(ctx, AUDIO_VID, async (p) => { await p.evaluate(async () => { await document.querySelector('video')!.play(); }); });
  await waitPrefetching(page);
  const c = await coverState(cdp);
  expect(c).toMatchObject({ shown: true, dark: true, canvas: false, text: '正在准备字幕…' });
  await page.screenshot({ path: `${EVIDENCE}/cover-02-dark.png` });
  await ctx.close();
});

test('全屏时盖板盖住整个屏幕', async () => {
  test.setTimeout(120_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { page, cdp } = await startOn(ctx, PLAIN_VID, async (p) => {
    await p.evaluate(async () => { const v = document.querySelector('video')!; v.currentTime = 5; await v.play(); });
    await p.locator('#movie_player').click();
    await p.evaluate(() => document.getElementById('movie_player')!.requestFullscreen());
  });
  await waitPrefetching(page);
  const c = await coverState(cdp);
  const vp = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
  expect(c!.shown).toBe(true);
  expect(Math.abs(c!.rect.w - vp.w)).toBeLessThanOrEqual(2);
  expect(Math.abs(c!.rect.h - vp.h)).toBeLessThanOrEqual(2);
  await page.screenshot({ path: `${EVIDENCE}/cover-03-fullscreen.png` });
  await ctx.close();
});

test('按键中止预读：盖板立即消失、回到原处、不替你继续播放', async () => {
  test.setTimeout(120_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { page, cdp } = await startOn(ctx, PLAIN_VID, async (p) => { await p.evaluate(async () => { const v = document.querySelector('video')!; v.currentTime = 5; await v.play(); }); });
  await waitPrefetching(page);
  expect((await coverState(cdp))!.shown).toBe(true);
  await page.keyboard.press('Shift');
  await expect.poll(async () => (await coverState(cdp))!.shown, { timeout: 5000 }).toBe(false);
  const st = await videoState(page);
  expect(st.rate).toBe(1);
  expect(st.t).toBeGreaterThan(4.5);
  expect(st.t).toBeLessThan(6);
  await page.waitForTimeout(1500);
  expect((await videoState(page)).paused).toBe(true);
  await ctx.close();
});

test('浮窗被你隐藏时预读：盖板仍盖住播放器；预读中进入全屏，盖板随之盖住整个屏幕（盖板独立审查一般 2）', async () => {
  test.setTimeout(150_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { page, cdp } = await startOn(ctx, LONG_VID, async (p) => { await p.evaluate(async () => { await document.querySelector('video')!.play(); }); });
  await waitOverlay(cdp, (x) => x.target.startsWith('〔译〕'), 40000);
  // 点浮窗的“关闭”（= 隐藏，任务继续）
  const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const find = (n: any): any => { if (n.shadowRoots?.[0] && JSON.stringify(n.shadowRoots[0]).includes('"drag-handle"')) return n; for (const c of [...(n.children ?? []), ...(n.shadowRoots ?? [])]) { const f = find(c); if (f) return f; } return null; };
  const { object } = await cdp.send('DOM.resolveNode', { backendNodeId: find(root).shadowRoots[0].backendNodeId });
  const btn = (await cdp.send('Runtime.callFunctionOn', { objectId: object.objectId!, returnByValue: true, functionDeclaration: `function () { const b = this.querySelector('.overlay-head .row button:last-child').getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; }` })).result.value;
  await page.mouse.click(btn.x, btn.y);
  await expect.poll(async () => (await cdp.send('Runtime.callFunctionOn', { objectId: object.objectId!, returnByValue: true, functionDeclaration: 'function () { return this.querySelector(".overlay").hidden; }' })).result.value, { timeout: 5000 }).toBe(true);
  await page.waitForTimeout(1500);
  // 拖到没处理过的地方（开头预读最多补 60 秒，ISS-058：拖到 2 分钟处）：允许预读一次
  await page.evaluate(() => { document.querySelector('video')!.currentTime = 120; });
  await waitPrefetching(page);
  const c1 = await coverState(cdp);
  const pl = (await page.locator('#movie_player').boundingBox())!;
  expect(c1!.shown).toBe(true);
  expect(Math.abs(c1!.rect.w - pl.width)).toBeLessThanOrEqual(2);
  // 预读中进入全屏（不经点击 / 按键，以免算作你中止）
  await cdp.send('Runtime.evaluate', { expression: "document.getElementById('movie_player').requestFullscreen()", userGesture: true, awaitPromise: true });
  const vp = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
  await expect.poll(async () => { const c = await coverState(cdp); return c!.shown && Math.abs(c!.rect.w - vp.w) <= 2 && Math.abs(c!.rect.h - vp.h) <= 2; }, { timeout: 3000, intervals: [100] }).toBe(true);
  await page.screenshot({ path: `${EVIDENCE}/cover-04-hidden-overlay-fullscreen.png` });
  await expect.poll(async () => (await coverState(cdp))!.shown, { timeout: 20000 }).toBe(false);
  await ctx.close();
});

test('预读中换了视频（同一个视频元素换片）：盖板立即消失，不跳回旧位置、不替新视频播放（盖板独立审查一般 4）', async () => {
  test.setTimeout(120_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { page, cdp } = await startOn(ctx, PLAIN_VID, async (p) => { await p.evaluate(async () => { const v = document.querySelector('video')!; v.currentTime = 20; await v.play(); }); });
  await waitPrefetching(page);
  expect((await coverState(cdp))!.shown).toBe(true);
  await page.evaluate(() => { const v = document.querySelector('video')!; v.src = '/vco-test/short.webm'; });
  await expect.poll(async () => (await coverState(cdp))!.shown, { timeout: 2000, intervals: [100] }).toBe(false);
  await page.waitForTimeout(2500);
  const st = await videoState(page);
  expect(st.t).toBeLessThan(12); // 新视频（12 秒）没有被设到旧视频的 20 秒处
  expect(st.rate).toBe(1);
  await ctx.close();
});

test('接着生成时正在准备字幕：浮窗不显示已有的字幕（不随快速预读闪过），只写“正在准备字幕…”；回到原处后照常显示（ISS-069，用户 2026-10-15 选 A）', async () => {
  test.setTimeout(240_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  let { page, cdp } = await openVideo(ctx, PLAIN_VID);
  await page.evaluate(async () => { const v = document.querySelector('video')!; v.currentTime = 0; await v.play(); });
  let popup = await openPanel(ctx, sw);
  await expect(popup.getByRole('button', { name: '开始翻译' })).toBeEnabled({ timeout: 20000 });
  await popup.getByRole('button', { name: '开始翻译' }).click();
  await expect.poll(() => jobOf(email), { timeout: 15000 }).not.toBe('');
  const first = jobOf(email);
  const ver = sql(`select version_id from jobs where id = '${first}'`);
  // 先生成完，再去掉 30 秒以后的部分：成为部分字幕（前 30 秒已有字幕）
  await expect.poll(() => sql(`select status from jobs where id = '${first}'`), { timeout: 120000 }).toMatch(/completed|partial/);
  await popup.close();
  sql(`delete from translated_cues where version_id = '${ver}' and start_ms >= 30000; delete from asr_segments where (version_id = '${ver}' or job_id = '${first}') and media_start_ms >= 30000; update asr_segments set media_end_ms = 30000 where (version_id = '${ver}' or job_id = '${first}') and media_end_ms > 30000; update subtitle_versions set status = 'partial' where id = '${ver}'`);
  expect(Number(sql(`select count(*) from translated_cues where version_id = '${ver}' and finalized and start_ms between 3000 and 30000`))).toBeGreaterThan(3);
  // 再次打开、从 3 秒开始播放 →“加载并接着生成”：开始时会静音快速预读一段（这一段已有字幕）
  await sw.evaluate(() => chrome.storage.session.remove(['jobs', 'saved', 'overlayHidden']));
  await page.reload();
  await expect(page.locator('#movie_player video')).toHaveJSProperty('readyState', 4, { timeout: 15000 });
  await page.evaluate(async () => { const v = document.querySelector('video')!; v.currentTime = 3; await v.play(); });
  popup = await openPanel(ctx, sw);
  await popup.getByRole('button', { name: '用这份，补上缺的部分' }).click({ timeout: 20000 });
  const preparingTargets: string[] = [];
  const t0 = Date.now();
  while (Date.now() - t0 < 15_000) {
    const s = await overlay(cdp);
    if (s.status === '正在准备字幕…') preparingTargets.push(s.target);
    await new Promise((r) => setTimeout(r, 100));
  }
  console.log('preparing samples:', preparingTargets.length, JSON.stringify([...new Set(preparingTargets)].slice(0, 5)));
  expect(preparingTargets.length).toBeGreaterThan(3);
  expect(preparingTargets.filter((x) => x.trim() !== '')).toEqual([]);
  // 准备好、回到原处继续播放后照常显示译文
  await waitOverlay(cdp, (x) => x.status !== '正在准备字幕…' && x.target.startsWith('〔译〕'), 40000);
  await page.screenshot({ path: `${EVIDENCE}/iss069-after-prepare.png` });
  await ctx.close();
});
