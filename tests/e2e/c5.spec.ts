/**
 * C5 插件后台的可靠性（PLAN-015-v1-C5）：真实 Chromium 浏览器测试。
 * - 插件、浏览器存储、插件后台被停掉都是真实浏览器行为；服务器是独立测试服务（scripts/e2e-stack.sh），识别与翻译为模拟服务
 *   （按声音长度每 2 秒一句“Simulated speech n …”，译文加“〔译〕”）——字幕内容属“模拟”。
 * - T1（R-P2-23）：登录凭据只给插件自己读——从内容脚本所在的环境读 storage.local / storage.session 读不到，插件自己的页面能读。
 * - T2（R-P2-30）：录音进行中插件后台被浏览器停掉（两包之间、一包正在上传时），录音不停、声音段号连续不缺不重复、浮窗接上、播放位置照常报。
 * 视频页为本机测试页（与 f07_3 相同的做法）：把 https://www.youtube.com/watch?v=… 指向带真实 <video>（有人声）的页面，没有人工字幕。
 * 插件目录默认 apps/extension/dist-e2e；VCO_C5_EXT_DIR 可指向改前代码构建的插件（只用于记录改前结果）。
 */
import { chromium, expect, test, type BrowserContext, type CDPSession, type Page, type Worker } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { passwordLogin } from './helpers/auth';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EXT_DIR = process.env.VCO_C5_EXT_DIR ?? path.join(ROOT, 'apps/extension/dist-e2e');
const EVIDENCE = path.resolve(ROOT, `${process.env.VCO_EVIDENCE_DIR ?? '.dev-logs/e2e/evidence'}/c5`);
const BASE = 'http://127.0.0.1:8810';
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
const VID = 'VcoC5Audio1';

fs.mkdirSync(EVIDENCE, { recursive: true });
const sql = (q: string) => execFileSync('psql', [DB, '-At', '-c', q], { encoding: 'utf8' }).trim();
const uniq = () => `c5-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;

// ---------------- 测试视频（与 f07_3 同一段朗读声音） ----------------

let speech: Buffer;

test.beforeAll(() => {
  const file = path.join(os.tmpdir(), 'vco-f073-voice-300.webm');
  if (!fs.existsSync(file)) {
    const unit = path.join(os.tmpdir(), 'vco-c5-voice-unit3.wav');
    const raw = path.join(os.tmpdir(), 'vco-c5-voice-raw.wav');
    execFileSync('say', ['-r', '215', '-o', raw, '--data-format=LEI16@48000', 'Hello there, this is a short test sentence.']);
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', raw, '-af', 'apad=whole_dur=3,atrim=0:3', unit]);
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=gray:s=320x180:r=10:d=300', '-stream_loop', '99', '-i', unit, '-c:v', 'libvpx', '-b:v', '40k', '-c:a', 'libopus', '-b:a', '32k', '-shortest', file]);
  }
  speech = fs.readFileSync(file);
});

function videoResponse(data: Buffer, range: string | undefined) {
  const m = /bytes=(\d+)-(\d*)/.exec(range ?? '');
  const total = data.length;
  if (!m) return { status: 200, headers: { 'content-type': 'video/webm', 'accept-ranges': 'bytes', 'content-length': String(total) }, body: data };
  const start = Number(m[1]);
  const end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
  return { status: 206, headers: { 'content-type': 'video/webm', 'accept-ranges': 'bytes', 'content-range': `bytes ${start}-${end}/${total}`, 'content-length': String(end - start + 1) }, body: data.subarray(start, end + 1) };
}

function fakeYoutube(id: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>C5 audio test - YouTube</title>
<style>body{margin:0;font-family:sans-serif}#movie_player{width:800px;height:450px;margin:60px 0 0 40px;background:#000}#movie_player video{width:100%;height:100%}</style></head>
<body><div id="movie_player"><video class="html5-main-video" src="/vco-test/speech.webm" muted playsinline preload="auto"></video></div>
<script>
const pr = { videoDetails: { videoId: '${id}', title: 'C5 audio test', author: 'VCO test', lengthSeconds: '300', isLive: false }, playabilityStatus: { status: 'OK' }, captions: { playerCaptionsTracklistRenderer: { captionTracks: [] } } };
document.getElementById('movie_player').getPlayerResponse = () => pr;
</script></body></html>`;
}

async function routeYoutube(ctx: BrowserContext) {
  await ctx.route('https://www.youtube.com/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/watch') return route.fulfill({ status: 200, contentType: 'text/html', body: fakeYoutube(u.searchParams.get('v') ?? VID) });
    if (u.pathname === '/vco-test/speech.webm') return route.fulfill(videoResponse(speech, route.request().headers()['range']));
    return route.fulfill({ status: 404, body: '' });
  });
}

// ---------------- 账户与插件 ----------------

async function withExtension(): Promise<BrowserContext> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-e2e-c5-'));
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

async function addProfile(site: Page, purpose: 'translation' | 'asr', model: string) {
  const saved = await api(site, 'POST', '/model-profiles', { purpose, protocol: 'openai_compatible', endpoint: 'https://api.example.com/v1', model, api_key: `sk-c5-${purpose}-0001` });
  expect(saved.status).toBe(200);
  expect((await api(site, 'POST', `/model-profiles/${saved.body.id}/test`)).status).toBe(200);
}

/** 插件后台（每次被停掉后重新叫起来是新的一个） */
async function worker(ctx: BrowserContext): Promise<Worker> {
  return ctx.serviceWorkers().find((w) => w.url().startsWith('chrome-extension://')) ?? (await ctx.waitForEvent('serviceworker'));
}

/** 网站登录（插件自动跟随）+ 配置翻译与识别服务（模拟）；边看边录（不开字幕缓冲） */
async function setup(ctx: BrowserContext): Promise<{ site: Page; email: string }> {
  const sw = await worker(ctx);
  const site = await ctx.newPage();
  const email = uniq();
  sql('delete from rate_limits'); // 仅测试库（与 f07_3 相同）
  // 仅测试库：结束前面测试留下的录音任务，测试服务只有一个处理程序（与 f07_3 相同）
  sql(`update jobs set status = 'failed', finished_at = now(), lease_owner = null, capture = capture || '{"drain": false}'::jsonb where config_snapshot->>'source_path' = 'audio' and (status in ('created','probing','awaiting_capture','running','blocked_configuration') or (status = 'cancelled' and (capture->>'drain')::boolean))`);
  await site.goto(`${BASE}/login?next=/install`);
  await passwordLogin(site, email);
  await expect(site).toHaveURL(/\/install/);
  await expect.poll(async () => (await api(site, 'GET', '/me')).status, { timeout: 15000 }).toBe(200);
  await api(site, 'PATCH', '/me/preferences', { subtitle_buffering: false });
  await addProfile(site, 'translation', 'test-model');
  await addProfile(site, 'asr', 'whisper-1');
  await expect.poll(() => sw.evaluate(async () => !!(await chrome.storage.local.get('refresh')).refresh), { timeout: 15000 }).toBe(true); // 插件已跟随登录
  return { site, email };
}

async function openPanel(ctx: BrowserContext): Promise<Page> {
  const popupP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('popup.html'), timeout: 10000 });
  await (await worker(ctx)).evaluate(() => chrome.windows.create({ url: chrome.runtime.getURL('popup.html'), type: 'popup', width: 380, height: 900, focused: false }));
  const popup = await popupP;
  await popup.waitForLoadState();
  return popup;
}

async function openVideo(ctx: BrowserContext): Promise<{ page: Page; cdp: CDPSession }> {
  const page = await ctx.newPage();
  await page.goto(`https://www.youtube.com/watch?v=${VID}`);
  await expect(page.locator('#movie_player video')).toHaveJSProperty('readyState', 4, { timeout: 15000 });
  await page.locator('#movie_player video').click();
  await page.evaluate(() => document.querySelector('video')!.play());
  return { page, cdp: await ctx.newCDPSession(page) };
}

/**
 * 让浏览器停掉插件后台（与空闲约 30 秒后 Chrome 自己停掉它相同：内存里的东西全部丢失，有事再叫起来）。
 * 用浏览器自带的 chrome://serviceworker-internals 页面上这个插件那一项的“Stop”（只用于测试；
 * 开发者协议的 ServiceWorker.stopWorker / stopAllWorkers 对插件后台实测不起作用）。
 */
async function stopWorker(ctx: BrowserContext): Promise<void> {
  const before = await worker(ctx);
  await before.evaluate(() => void ((globalThis as any).__c5mark = true)); // 记在插件后台内存里：停掉后就没了
  const page = await ctx.newPage();
  await page.goto('chrome://serviceworker-internals/');
  const scope = before.url().replace(/sw\.js$/, ''); // chrome-extension://<编号>/（这种地址在 Node 里取不到 origin）
  const item = page.locator('.serviceworker-item').filter({ hasText: scope });
  await item.locator('cr-button[data-command="stop"]').click({ timeout: 10000 });
  // 插件后台确实被停掉了：正在运行的那个（录音的消息会马上把它叫起来）内存里已没有刚才的记号
  const fresh = async () => {
    for (const w of ctx.serviceWorkers().filter((x) => x.url() === before.url())) {
      const mark = await Promise.race([w.evaluate(() => (globalThis as any).__c5mark === true).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 2000))]);
      if (mark === false) return true;
    }
    return false;
  };
  await expect.poll(fresh, { timeout: 20000 }).toBe(true);
  await page.close();
}

// ---------------- 浮窗（closed shadow root，与 f07_3 相同的读法） ----------------

async function overlayTarget(cdp: CDPSession): Promise<string> {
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
  if (!host?.shadowRoots?.[0]) return '';
  const { object } = await cdp.send('DOM.resolveNode', { backendNodeId: host.shadowRoots[0].backendNodeId });
  const { result } = await cdp.send('Runtime.callFunctionOn', {
    objectId: object.objectId!,
    returnByValue: true,
    functionDeclaration: `function () { const t = this.querySelector('.target'); const c = t.querySelector('.seg.cur'); return c ? c.textContent : t.textContent; }`,
  });
  return String(result.value ?? '');
}

const cuesOf = (job: string) => `translated_cues t join jobs j on j.version_id = t.version_id where j.id = '${job}' and t.finalized`;
/** 服务器上这个任务已出的字幕最晚到哪里（毫秒） */
const cueEnd = (job: string) => Number(sql(`select coalesce(max(t.end_ms), 0) from ${cuesOf(job)}`));

/**
 * 浮窗在显示“停掉插件后台之后才出的”字幕：边看边出时字幕本来就比视频晚几秒，所以核对浮窗显示的是一句开始晚于 after、
 * 离视频此刻不超过 15 秒的字幕；模拟识别每段都从“Simulated speech 1”数起、文字会重复，所以另要求停掉之后浮窗的文字至少换过 2 次
 * （浮窗没接上的话会一直停在旧字幕上）
 */
async function showsNewCue(page: Page, cdp: CDPSession, job: string, after: number): Promise<boolean> {
  const t = await page.evaluate(() => Math.round(document.querySelector('video')!.currentTime * 1000));
  const shown = (await overlayTarget(cdp)).trim();
  const texts = sql(`select distinct t.target_text from ${cuesOf(job)} and t.start_ms > ${after} and t.start_ms >= ${t - 15000} and t.start_ms <= ${t}`).split('\n').filter(Boolean);
  if (shown && shown !== seenText.at(-1)) seenText.push(shown);
  seen.push(`t=${t} 字幕到=${cueEnd(job)} 近 15 秒的新字幕=${JSON.stringify(texts)} 浮窗=${JSON.stringify(shown)}`);
  return seenText.length >= 3 && texts.some((x) => !!shown && x.includes(shown));
}
/** 停掉之后浮窗先后显示过的文字（第一项是停掉时正显示的） */
const seenText: string[] = [];
/** 等待期间每次核对看到的（失败时写进证据，看清浮窗实际显示了什么） */
const seen: string[] = [];

const jobOf = (email: string) => sql(`select j.id from jobs j join users u on u.id = j.owner_id where u.email = '${email}' order by j.created_at desc limit 1`);
const chunkCount = (job: string) => Number(sql(`select count(*) from job_chunks where job_id = '${job}'`));
const position = (job: string) => sql(`select coalesce(playback->>'position_ms', '') || '|' || coalesce(playback->>'epoch', '') from jobs where id = '${job}'`);

/** 服务器上的声音逐段核对：段号从 0 起连续、不缺不重复；同一段里前后两包的帧首尾相接（不缺、不重叠） */
function checkChunks(job: string): { count: number; problems: string[] } {
  const rows = sql(`select epoch, seq, sample_start, sample_end from job_chunks where job_id = '${job}' order by seq`)
    .split('\n')
    .filter(Boolean)
    .map((l) => l.split('|').map(Number));
  const problems: string[] = [];
  rows.forEach(([, seq], i) => seq !== i && problems.push(`段号不连续：第 ${i} 包是 ${seq}`));
  for (let i = 1; i < rows.length; i++) {
    const [e0, , , end0] = rows[i - 1];
    const [e1, s1, start1] = rows[i];
    if (e0 === e1 && start1 !== end0) problems.push(`第 ${s1} 包帧不相接：${end0} → ${start1}`);
  }
  return { count: rows.length, problems };
}

// ---------------- 测试 ----------------

test('T1 登录凭据只给插件自己读：内容脚本所在的环境读不到刷新令牌与访问令牌，插件自己的页面能读（R-P2-23，真实浏览器）', async () => {
  test.setTimeout(90_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  await setup(ctx);
  // 插件自己的页面：能读
  const own = await ctx.newPage();
  await own.goto((await worker(ctx)).url().replace(/sw\.js$/, 'popup.html'));
  const ownRead = await own.evaluate(async () => ({ refresh: !!(await chrome.storage.local.get('refresh')).refresh, access: !!(await chrome.storage.session.get('access')).access }));
  expect(ownRead).toEqual({ refresh: true, access: true });
  // 内容脚本所在的环境（插件的隔离环境）：用开发者协议在那个环境里执行读取
  const page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);
  const contexts: { id: number; name: string; auxData?: { type?: string } }[] = [];
  cdp.on('Runtime.executionContextCreated', (e) => contexts.push(e.context as never));
  await cdp.send('Runtime.enable');
  await page.goto(`https://www.youtube.com/watch?v=${VID}`);
  await expect.poll(() => contexts.some((c) => c.auxData?.type === 'isolated' && c.name === 'VCO'), { timeout: 15000 }).toBe(true);
  const iso = contexts.filter((c) => c.auxData?.type === 'isolated' && c.name === 'VCO').at(-1)!;
  const read = async (area: 'local' | 'session') => {
    const { result } = await cdp.send('Runtime.evaluate', {
      contextId: iso.id,
      awaitPromise: true,
      returnByValue: true,
      expression: `(async () => { try { const v = await chrome.storage.${area}.get(null); return 'READ:' + Object.keys(v).sort().join(','); } catch (e) { return 'DENIED:' + e.message; } })()`,
    });
    return String(result.value);
  };
  const local = await read('local');
  const session = await read('session');
  console.log('content script reads storage.local →', local, '| storage.session →', session);
  fs.writeFileSync(`${EVIDENCE}/t1-content-script-read.txt`, `extension page: ${JSON.stringify(ownRead)}\ncontent script storage.local: ${local}\ncontent script storage.session: ${session}\n`);
  for (const r of [local, session]) {
    expect(r).not.toMatch(/READ:.*\b(refresh|access)\b/);
  }
  expect(local.startsWith('DENIED:')).toBe(true);
  expect(session.startsWith('DENIED:')).toBe(true);
  await ctx.close();
});

for (const when of ['两包之间', '一包正在上传时'] as const) {
  test(`T2 录音中插件后台被停掉（${when}）：录音不停，声音段号连续不缺不重复，浮窗接上并显示之后的新字幕，播放位置照常报（R-P2-30，真实浏览器）`, async () => {
    test.setTimeout(240_000);
    const ctx = await withExtension();
    await routeYoutube(ctx);
    const { email } = await setup(ctx);
    const { page, cdp } = await openVideo(ctx);
    const popup = await openPanel(ctx);
    await popup.getByRole('button', { name: '开始翻译' }).click({ timeout: 20000 });
    await expect.poll(() => jobOf(email), { timeout: 15000 }).not.toBe('');
    const job = jobOf(email);
    await popup.close();
    await expect.poll(async () => (await overlayTarget(cdp)).startsWith('〔译〕Simulated speech'), { timeout: 40000 }).toBe(true); // 浮窗已显示字幕
    await expect.poll(() => chunkCount(job), { timeout: 15000 }).toBeGreaterThanOrEqual(5);
    const sw = await worker(ctx);
    if (when === '一包正在上传时') {
      // 插件后台把这一包发往服务器时卡住 3 秒（模拟上传中），在这期间停掉它
      await sw.evaluate(() => {
        const g = globalThis as any;
        const real = g.fetch;
        g.fetch = (u: any, o: any) => (String(u).includes('/audio-segments') ? new Promise((r) => setTimeout(r, 3000)).then(() => real(u, o)) : real(u, o));
      });
      await page.waitForTimeout(1500);
    }
    const cueBefore = cueEnd(job);
    const chunksBefore = chunkCount(job);
    const posBefore = position(job);
    await stopWorker(ctx);
    await page.screenshot({ path: `${EVIDENCE}/t2-${when === '两包之间' ? 'between' : 'uploading'}-after-stop.png` });
    // 录音不停：服务器继续收到声音
    await expect.poll(() => chunkCount(job), { timeout: 30000 }).toBeGreaterThan(chunksBefore + 5);
    // 浮窗接上：停掉之后才出的新字幕照常显示
    seen.length = 0;
    seenText.length = 0;
    seenText.push((await overlayTarget(cdp)).trim());
    await expect
      .poll(() => showsNewCue(page, cdp, job, cueBefore), { timeout: 60000 })
      .toBe(true)
      .catch(async (e) => {
        fs.writeFileSync(`${EVIDENCE}/t2-${when === '两包之间' ? 'between' : 'uploading'}-overlay-wait.txt`, `停掉前字幕到 ${cueBefore} ms\n${seen.join('\n')}\n`);
        await page.screenshot({ path: `${EVIDENCE}/t2-${when === '两包之间' ? 'between' : 'uploading'}-overlay-fail.png` });
        throw e;
      });
    // 播放位置照常报（每 30 秒一次心跳；浮窗每 15 秒也报一次）
    await expect.poll(() => position(job), { timeout: 45000 }).not.toBe(posBefore);
    expect(sql(`select status from jobs where id = '${job}'`)).toBe('running');
    const check = checkChunks(job);
    fs.writeFileSync(`${EVIDENCE}/t2-${when === '两包之间' ? 'between' : 'uploading'}-chunks.txt`, `job ${job}\nchunks before stop: ${chunksBefore}\nchunks now: ${check.count}\nsubtitles before stop ended at ${cueBefore} ms, now at ${cueEnd(job)} ms\nproblems: ${check.problems.join('; ') || 'none'}\n`);
    expect(check.problems).toEqual([]);
    await page.screenshot({ path: `${EVIDENCE}/t2-${when === '两包之间' ? 'between' : 'uploading'}-recovered.png` });
    await ctx.close();
  });
}
