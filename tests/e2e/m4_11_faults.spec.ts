/**
 * M4.11 故障注入（PLAN-006-v2-M4.11 T3）：整套测试服务真跑起来，录音任务进行中真的制造故障，检查整体表现。
 * ① 插件连不上服务约 25 秒后恢复（测试 API 真的停掉）；② 后端服务（API）重启；③ 处理程序被强行结束（kill -9）后重新启动；
 * ④ 翻译模型一直返回“请求太多（429）”。
 * 每种都查：字幕不重复（同一时间不出两句）、不漏（故障期间保存的句子恢复后浮窗能显示）、声音序号连续（A10）；
 * 已做完的识别不重做（A15，成功识别次数 = 已识别段数）；限流有限次重试后停下、标“需要处理”、不再请求（A20）；面板与浮窗提示与实际一致。
 * 前提：字幕缓冲关闭（边看边出，setup 里设置）——提前拿声音（来源 A / B）这条路上的断网与服务重启没有在这里测（独立审查中 4）。
 * 环境：独立测试服务（scripts/e2e-stack.sh：数据库 vco_e2e、API 8800、网站 8810、插件 dist-e2e）+ 模拟模型。结果属“模拟”，不是真实证据。
 * 本文件会停掉 / 重启测试 API 与测试处理程序（stop-api / start-api / restart-api / crash-worker / start-worker），不影响开发服务。
 */
import { chromium, expect, test, type BrowserContext, type CDPSession, type Page, type Worker } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { passwordLogin } from './helpers/auth';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EXT_DIR = path.join(ROOT, 'apps/extension/dist-e2e');
const EVIDENCE = path.resolve(ROOT, `${process.env.VCO_EVIDENCE_DIR ?? '.dev-logs/e2e/evidence'}/m4_11`);
const BASE = 'http://127.0.0.1:8810';
const API = 'http://127.0.0.1:8800/api/v1/health';
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
const VID = 'VcoFaultVd1';

fs.mkdirSync(EVIDENCE, { recursive: true });
const sql = (q: string) => execFileSync('psql', [DB, '-At', '-c', q], { encoding: 'utf8' }).trim();
const uniq = () => `e2e-m411-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
// 输出不接管道（stdio ignore）：start-worker 在后台留下的子进程会一直占着管道，接管道时这里会一直等（第 1 次试跑卡住）
const stack = (cmd: string) => execFileSync('sh', [path.join(ROOT, 'scripts/e2e-stack.sh'), cmd], { stdio: 'ignore' });
const apiUp = () => fetch(API).then((r) => r.ok, () => false);

// 无论测试怎样结束，都把测试 API 与处理程序恢复运行（后面的测试还要用）
test.afterEach(async () => {
  if (!(await apiUp())) stack('start-api');
  if (!fs.existsSync(path.join(ROOT, '.dev-logs/e2e/worker.pid'))) stack('start-worker');
});

// ---------------- 测试视频（与 f07_3 相同做法：本机朗读的英语句子，每 3 秒一句，循环 300 秒） ----------------

let speech: Buffer;

test.beforeAll(() => {
  const unit = path.join(os.tmpdir(), 'vco-f073-voice-unit3.wav');
  if (!fs.existsSync(unit)) {
    const raw = path.join(os.tmpdir(), 'vco-f073-voice-raw.wav');
    execFileSync('say', ['-r', '215', '-o', raw, '--data-format=LEI16@48000', 'Hello there, this is a short test sentence.']);
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', raw, '-af', 'apad=whole_dur=3,atrim=0:3', unit]);
  }
  const file = path.join(os.tmpdir(), 'vco-f073-voice-300.webm');
  if (!fs.existsSync(file)) execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=gray:s=320x180:r=10:d=300', '-stream_loop', '99', '-i', unit, '-c:v', 'libvpx', '-b:v', '40k', '-c:a', 'libopus', '-b:a', '32k', '-shortest', file]);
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

/** 没有人工字幕的 YouTube 测试页（同 f07_3） */
function fakeYoutube(id: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>VCO fault test - YouTube</title>
<style>body{margin:0;font-family:sans-serif}#movie_player{width:800px;height:450px;margin:60px 0 0 40px;background:#000}#movie_player video{width:100%;height:100%}</style></head>
<body><div id="movie_player"><video class="html5-main-video" src="/vco-test/speech.webm" muted playsinline preload="auto"></video></div>
<script>
const pr = { videoDetails: { videoId: '${id}', title: 'VCO fault test', author: 'VCO test', lengthSeconds: '300', isLive: false }, playabilityStatus: { status: 'OK' }, captions: { playerCaptionsTracklistRenderer: { captionTracks: [] } } };
document.getElementById('movie_player').getPlayerResponse = () => pr;
{ const p = document.getElementById('movie_player'); let cc = null;
  p.getOption = (m, k) => (k === 'track' ? cc : k === 'tracklist' ? [{ languageCode: 'en', kind: '' }] : null);
  p.setOption = (m, k, v) => { if (k !== 'track') return; cc = v && v.languageCode ? v : null; if (cc) fetch('/api/timedtext?v=' + p.getPlayerResponse().videoDetails.videoId + '&lang=' + cc.languageCode + '&pot=test&fmt=json3'); };
  p.loadModule = () => {}; p.unloadModule = () => { cc = null; }; }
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

// ---------------- 账户与插件（同 f07_3） ----------------

async function withExtension(): Promise<BrowserContext> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-e2e-m411-'));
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
  const saved = await api(site, 'POST', '/model-profiles', { purpose, protocol: 'openai_compatible', endpoint: 'https://api.example.com/v1', model, api_key: `sk-m411-${purpose}-0001` });
  expect(saved.status).toBe(200);
  expect((await api(site, 'POST', `/model-profiles/${saved.body.id}/test`)).status).toBe(200);
}

/** 网站登录（插件自动跟随）+ 配置翻译与识别服务（模拟）；关掉字幕缓冲，走“边看边出”（同 f07_3） */
async function setup(ctx: BrowserContext): Promise<{ site: Page; email: string; sw: Worker }> {
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  const site = await ctx.newPage();
  const email = uniq();
  sql('delete from rate_limits');
  // 仅测试库：结束前面测试留下的录音任务（测试服务只有一个处理程序，不让它们占着），同 f07_3
  sql(`update jobs set status = 'failed', finished_at = now(), lease_owner = null, capture = capture || '{"drain": false}'::jsonb where config_snapshot->>'source_path' = 'audio' and (status in ('created','probing','awaiting_capture','running','blocked_configuration') or (status = 'cancelled' and (capture->>'drain')::boolean))`);
  await site.goto(`${BASE}/login?next=/install`);
  await passwordLogin(site, email);
  await expect(site).toHaveURL(/\/install/);
  await expect.poll(async () => (await api(site, 'GET', '/me')).status, { timeout: 15000 }).toBe(200);
  await api(site, 'PATCH', '/me/preferences', { subtitle_buffering: false });
  await addProfile(site, 'translation', 'test-model');
  await addProfile(site, 'asr', 'whisper-1');
  return { site, email, sw };
}

async function openPanel(ctx: BrowserContext, sw: Worker): Promise<Page> {
  const popupP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('popup.html'), timeout: 10000 });
  await sw.evaluate(() => chrome.windows.create({ url: chrome.runtime.getURL('popup.html'), type: 'popup', width: 380, height: 900, focused: false }));
  const popup = await popupP;
  await popup.waitForLoadState();
  return popup;
}

/** 打开视频页、点一下视频并播放，从面板开始翻译，等浮窗出第一句译文 */
async function startJob(ctx: BrowserContext, sw: Worker, email: string): Promise<{ page: Page; cdp: CDPSession; popup: Page; job: string }> {
  const page = await ctx.newPage();
  await page.goto(`https://www.youtube.com/watch?v=${VID}`);
  await expect(page.locator('#movie_player video')).toHaveJSProperty('readyState', 4, { timeout: 15000 });
  await page.locator('#movie_player video').click();
  await page.evaluate(() => document.querySelector('video')!.play());
  const cdp = await ctx.newCDPSession(page);
  const popup = await openPanel(ctx, sw);
  await popup.getByRole('button', { name: '开始翻译' }).click({ timeout: 20000 });
  await waitOverlay(cdp, (x) => x.marked && x.target.startsWith('〔译〕Simulated speech'), 40000);
  return { page, cdp, popup, job: jobOf(email).id };
}

// ---------------- 浮窗（closed shadow root，经开发者协议读取，同 f07_3） ----------------

interface OverlayState { present: boolean; visible: boolean; status: string; target: string; marked: boolean; footer: string }

async function overlay(cdp: CDPSession): Promise<OverlayState> {
  const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const find = (n: any): any => {
    if (n.shadowRoots?.[0] && JSON.stringify(n.shadowRoots[0]).includes('"drag-handle"')) return n;
    for (const c of [...(n.children ?? []), ...(n.shadowRoots ?? []), ...(n.contentDocument ? [n.contentDocument] : [])]) {
      const f = find(c);
      if (f) return f;
    }
    return null;
  };
  const host = find(root);
  if (!host?.shadowRoots?.[0]) return { present: false, visible: false, status: '', target: '', marked: false, footer: '' };
  const { object } = await cdp.send('DOM.resolveNode', { backendNodeId: host.shadowRoots[0].backendNodeId });
  const { result } = await cdp.send('Runtime.callFunctionOn', {
    objectId: object.objectId!,
    returnByValue: true,
    functionDeclaration: `function () {
      const q = (s) => this.querySelector(s); const tgt = q('.target');
      const cur = (el) => { const c = el.querySelector('.seg.cur'); return c ? c.textContent : el.textContent; };
      return { present: true, visible: !q('.overlay').hidden, status: q('.drag-handle .status').textContent, target: cur(tgt), marked: !!tgt.querySelector('mark:not([hidden])'), footer: q('.overlay-footer').textContent };
    }`,
  });
  return result.value as OverlayState;
}

async function waitOverlay(cdp: CDPSession, pred: (s: OverlayState) => boolean, timeout = 20000): Promise<OverlayState> {
  const t0 = Date.now();
  const seen: string[] = [];
  let last = '';
  for (;;) {
    const s = await overlay(cdp);
    const k = s.present ? `${s.visible ? '' : '[隐藏]'}${s.status}｜${s.footer}｜${s.target}` : '无浮窗';
    if (k !== last) seen.push(`${((Date.now() - t0) / 1000).toFixed(1)}s ${(last = k)}`);
    if (pred(s)) return s;
    if (Date.now() - t0 > timeout) throw new Error(`overlay state not reached: ${JSON.stringify(s)}；沿途：${seen.join(' → ')}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

// ---------------- 数据检查 ----------------

const jobOf = (email: string) => {
  const [id, status, error] = sql(`select j.id || '|' || j.status || '|' || coalesce(j.error_code,'') from jobs j join users u on u.id = j.owner_id where u.email = '${email}' order by j.created_at desc limit 1`).split('|');
  return { id, status, error };
};
const versionOf = (job: string) => sql(`select version_id from jobs where id = '${job}'`);
const setTime = (page: Page, s: number) => page.evaluate((t) => new Promise<void>((r) => { const v = document.querySelector('video')!; v.addEventListener('seeked', () => r(), { once: true }); v.currentTime = t; }), s);

/** 不重复：同一份字幕里没有两句有译文的字幕时间重叠超过 100 毫秒（同一段被识别两次会重叠整句，约 1–2 秒）。
 *  相邻两段交界处帧号换算成视频时间时会差 1 毫秒（如 3488 结束、3487 开始，第 3 次试跑 ② 看到），不算重复。
 *  代价：小于 100 毫秒的局部重叠查不出来（独立审查低 3）；本文件只在故障前后检查，不往回拖 */
function overlappingCues(job: string): number {
  const v = versionOf(job);
  return Number(sql(`select count(*) from translated_cues a join translated_cues b on a.version_id = b.version_id and a.id < b.id and least(a.end_ms, b.end_ms) - greatest(a.start_ms, b.start_ms) > 100 where a.version_id = '${v}' and a.target_text <> '' and b.target_text <> ''`));
}

/** 已做完的不重做：成功的识别调用次数 = 已识别的段数（一段只成功识别一次） */
function asrOkVsDone(job: string): [number, number] {
  // 一条查询同时数两样（同一时刻）：分两次查时中间正好又做完一段，会误报不相等（第 5 次试跑 ② 5 ≠ 6，事后为 6 = 6）
  const [ok, done] = sql(`select (select count(*) from usage_records where job_id = '${job}' and operation = 'asr' and outcome = 'ok') || '|' || (select count(*) from asr_segments where job_id = '${job}' and status = 'done')`).split('|').map(Number);
  return [ok, done];
}

/** 声音不漏：上传的声音序号 0..max 连续，没有缺口记录 */
function chunkHoles(job: string): number {
  return Number(sql(`select coalesce(max(seq) + 1 - count(*), 0) from job_chunks where job_id = '${job}'`));
}

/** 某时刻之后新保存的一句译文的开始时间（证明故障期间 / 之后生成的句子也能到浮窗） */
async function cueSavedAfter(job: string, since: string): Promise<number> {
  const v = versionOf(job);
  await expect.poll(() => sql(`select count(*) from translated_cues where version_id = '${v}' and target_text <> '' and updated_at > '${since}'`), { timeout: 60000 }).not.toBe('0');
  return Number(sql(`select start_ms from translated_cues where version_id = '${v}' and target_text <> '' and updated_at > '${since}' order by updated_at, start_ms limit 1`));
}

/** 跳到这句字幕的时间，浮窗应立即显示它（已经收到，不是“还在翻译”）。放在数据检查之后：边看边录往回拖时整句重新识别是既定做法（ISS-046 / ISS-080 用户决定），
 *  往回拖后会多出与已有字幕重叠的句子，不是故障造成的（第 2 次试跑 ② 发现） */
async function showsCueAt(page: Page, cdp: CDPSession, job: string, startMs: number) {
  const text = sql(`select target_text from translated_cues where version_id = '${versionOf(job)}' and start_ms = ${startMs} and target_text <> '' limit 1`);
  await setTime(page, startMs / 1000 + 0.3);
  await waitOverlay(cdp, (x) => x.marked && x.target === text, 10000);
}

function commonChecks(job: string) {
  expect(overlappingCues(job), '同一时间不出两句字幕').toBe(0);
  const [ok, done] = asrOkVsDone(job);
  expect(ok, `成功识别次数 ${ok} = 已识别段数 ${done}`).toBe(done);
  expect(chunkHoles(job), '声音序号连续').toBe(0);
}

// ---------------- 测试 ----------------

test('① 插件连不上服务约 25 秒：浮窗提示连接中断；恢复后补传声音不缺、推送续上、故障期间的句子能显示，不重复', async () => {
  test.setTimeout(240_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  const { page, cdp, popup, job } = await startJob(ctx, sw, email);
  stack('stop-api');
  const down = sql('select now()');
  await waitOverlay(cdp, (x) => x.footer.includes('连接中断，正在恢复…'), 20000);
  await page.screenshot({ path: `${EVIDENCE}/01-api-down-overlay.png` });
  await page.waitForTimeout(25_000 - 3000);
  stack('start-api');
  // 恢复：底注回到边看边出，没有超过 30 秒的缺口，声音序号连续
  await waitOverlay(cdp, (x) => x.footer.includes('边看边出 · 字幕会稍晚') || x.footer.includes('延迟字幕'), 30000);
  expect(sql(`select coalesce(capture->>'gap_ms','0') from jobs where id = '${job}'`)).toBe('0');
  // 故障开始之后生成的句子经推送到达浮窗（不漏）
  const at = await cueSavedAfter(job, down);
  await page.waitForTimeout(8000); // 再收一会儿，让补传的声音处理完
  await popup.reload();
  await expect(popup.locator('.ext-status')).toContainText('正在边看边出生成字幕', { timeout: 15000 });
  await popup.screenshot({ path: `${EVIDENCE}/03-api-back-panel.png`, fullPage: true });
  expect(jobOf(email).status).toBe('running');
  commonChecks(job);
  await showsCueAt(page, cdp, job, at);
  await page.screenshot({ path: `${EVIDENCE}/02-api-back-overlay.png` });
  await ctx.close();
});

test('② 后端服务（API）重启：推送自动重连，字幕继续，不重复、不漏', async () => {
  test.setTimeout(240_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  const { page, cdp, popup, job } = await startJob(ctx, sw, email);
  const before = sql('select now()');
  stack('restart-api');
  const at = await cueSavedAfter(job, before);
  await page.waitForTimeout(8000);
  await popup.reload();
  await expect(popup.locator('.ext-status')).toContainText('正在边看边出生成字幕', { timeout: 15000 });
  expect(jobOf(email).status).toBe('running');
  expect(sql(`select coalesce(capture->>'gap_ms','0') from jobs where id = '${job}'`)).toBe('0');
  commonChecks(job);
  await showsCueAt(page, cdp, job, at);
  await page.screenshot({ path: `${EVIDENCE}/04-api-restarted-overlay.png` });
  await ctx.close();
});

test('③ 处理程序崩溃（kill -9）后重新启动：约 30 秒内接手，已识别的段不重做，字幕继续，不重复', async () => {
  test.setTimeout(240_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  // 仅测试库：识别改为模拟“慢”（模型名含 slow → 每次 3 秒），保证崩溃那一刻手上有正在做的识别
  sql(`update model_profiles set model = 'whisper-1-slow' where purpose = 'asr' and owner_id = (select id from users where email = '${email}')`);
  const { page, cdp, popup, job } = await startJob(ctx, sw, email);
  await expect.poll(() => sql(`select count(*) from work_items where job_id = '${job}' and kind = 'asr' and status = 'leased'`), { timeout: 30000, intervals: [100] }).not.toBe('0');
  const inFlight = sql(`select string_agg(segment_id::text, ',') from work_items where job_id = '${job}' and kind = 'asr' and status = 'leased'`);
  const [, doneBefore] = asrOkVsDone(job);
  stack('crash-worker');
  console.log(`crashed with ASR in flight for segments ${inFlight}`);
  const crashed = sql('select now()');
  const t0 = Date.now();
  await page.waitForTimeout(3000);
  // 处理程序停着时：任务仍是进行中（不是失败），面板照常
  expect(jobOf(email).status).toBe('running');
  stack('start-worker');
  // 新处理程序接手后，出现崩溃之后才保存的新句子
  const at = await cueSavedAfter(job, crashed);
  const takeover = (Date.now() - t0) / 1000;
  console.log(`worker crash → new subtitles after ~${takeover.toFixed(1)} s (simulated)`);
  expect(takeover).toBeLessThan(75);
  // 崩溃时正在识别的段：约 30 秒后收回，按现有设计记为“结果未知”（unknown，可能已被服务收费，不再重做、留作缺口，不重复花钱）
  // 只接受 unknown：若变成 done 说明被新处理程序重做了（会再花一次钱），独立审查低 1
  await expect.poll(() => sql(`select string_agg(distinct status, ',') from asr_segments where id in (${inFlight})`), { timeout: 60000 }).toBe('unknown');
  console.log(`in-flight segments after takeover: ${sql(`select string_agg(id || ':' || status, ',') from asr_segments where id in (${inFlight})`)}`);
  await page.waitForTimeout(8000);
  await popup.reload();
  await expect(popup.locator('.ext-status')).toContainText('正在边看边出生成字幕', { timeout: 15000 });
  await popup.screenshot({ path: `${EVIDENCE}/06-worker-restarted-panel.png`, fullPage: true });
  expect(jobOf(email).status).toBe('running');
  // 崩溃前已识别的段没有被重做：已识别段数只增不减，且成功识别次数仍等于已识别段数
  expect(asrOkVsDone(job)[1]).toBeGreaterThanOrEqual(doneBefore);
  // 崩溃时手上的工作已被收回（没有还挂在已结束处理程序名下的工作）
  await expect.poll(() => sql(`select count(*) from work_items w where w.job_id = '${job}' and w.status = 'leased' and exists (select 1 from worker_heartbeats h where h.seen_at < now() - interval '30 seconds' and (w.lease_owner = h.worker_id or left(w.lease_owner, length(h.worker_id) + 1) = h.worker_id || ':'))`), { timeout: 40000 }).toBe('0');
  commonChecks(job);
  await showsCueAt(page, cdp, job, at);
  await page.screenshot({ path: `${EVIDENCE}/05-worker-restarted-overlay.png` });
  await ctx.close();
});

test('④ 翻译模型一直 429：有限次等待重试后停下、面板“需要处理”、不再请求；改好后恢复继续', async () => {
  test.setTimeout(240_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { email, sw } = await setup(ctx);
  // 仅测试库：配置测试通过后，翻译服务改为模拟“一直请求太多”（模型名含 rate-limit → 429、Retry-After 1 秒）
  sql(`update model_profiles set model = 'test-model-rate-limit' where purpose = 'translation' and owner_id = (select id from users where email = '${email}')`);
  const page = await ctx.newPage();
  await page.goto(`https://www.youtube.com/watch?v=${VID}`);
  await expect(page.locator('#movie_player video')).toHaveJSProperty('readyState', 4, { timeout: 15000 });
  await page.locator('#movie_player video').click();
  await page.evaluate(() => document.querySelector('video')!.play());
  const popup = await openPanel(ctx, sw);
  await popup.getByRole('button', { name: '开始翻译' }).click({ timeout: 20000 });
  await expect.poll(() => jobOf(email).status, { timeout: 90000, intervals: [1000] }).toBe('blocked_configuration');
  const job = jobOf(email);
  expect(job.error).toBe('model.rate_limited');
  // 停下之前给过“限流、稍后自动继续”的提醒（有限次等待重试）
  expect(Number(sql(`select count(*) from job_events where job_id = '${job.id}' and payload->>'code' = 'model.rate_limited'`))).toBeGreaterThan(0);
  await popup.reload();
  await expect(popup.locator('.ext-status')).toContainText('需要处理', { timeout: 15000 });
  await expect(popup.getByText('翻译服务一直在限制请求次数。', { exact: false })).toBeVisible({ timeout: 15000 });
  await popup.screenshot({ path: `${EVIDENCE}/07-rate-limited-blocked.png`, fullPage: true });
  // 有限次：翻译请求次数有上限；停下后 15 秒内不再请求
  const calls = () => Number(sql(`select count(*) from usage_records where job_id = '${job.id}' and operation = 'translate'`));
  const n1 = calls();
  console.log(`translate requests before blocking: ${n1} (simulated)`);
  // 连续限流上限 8 次（worker/human.py MAX_RATE_LIMITED），第 9 次超过即停：正好 9 次请求（独立审查低 2）
  expect(n1).toBe(9);
  await page.waitForTimeout(15000);
  expect(calls()).toBe(n1);
  // 不由产品付费兜底：所有调用都用这个用户自己的配置
  expect(sql(`select count(*) from usage_records r where r.job_id = '${job.id}' and (r.profile_id is null or r.profile_id not in (select id from model_profiles where owner_id = (select id from users where email = '${email}')))`)).toBe('0');
  // 改好后“配置完成，恢复任务”：继续出译文
  sql(`update model_profiles set model = 'test-model' where purpose = 'translation' and owner_id = (select id from users where email = '${email}')`);
  await popup.getByRole('button', { name: '配置完成，恢复任务' }).click();
  await expect.poll(() => jobOf(email).status, { timeout: 20000 }).toBe('running');
  const cdp = await ctx.newCDPSession(page);
  await page.evaluate(() => document.querySelector('video')!.play());
  await waitOverlay(cdp, (x) => x.marked && x.target.startsWith('〔译〕Simulated speech'), 60000);
  await page.screenshot({ path: `${EVIDENCE}/08-rate-limited-resumed.png` });
  expect(overlappingCues(job.id)).toBe(0);
  await ctx.close();
});
