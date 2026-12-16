/**
 * PLAN-030-v1（ISS-206 / ISS-208）有字幕视频的面板提示：浏览器联调，页面 / 接口 / 数据库三方核对（模拟环境）。
 * - 独立测试服务 + 已加载的测试用插件；模型为开发用模拟服务（very-slow 每次翻译 20 秒、rate-limit 一直回答 429 要求等 1 秒）。结果属“模拟”，不是真实模型证据。
 * - 视频页为本机测试页（与 iss179 相同的做法）：把 https://www.youtube.com/watch?v=… 指向带真实 <video> 与模拟字幕的页面。
 * - 每个流程用自己新注册的账户；模型配置只改这个账户的；截住插件请求的流程跑完恢复插件后台的网络请求函数。
 */
import { chromium, expect, test, type BrowserContext, type Page, type Worker } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { passwordLogin } from './helpers/auth';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EXT_DIR = path.join(ROOT, 'apps/extension/dist-e2e');
const EVIDENCE = path.resolve(ROOT, process.env.VCO_EVIDENCE_DIR ?? '.dev-logs/e2e/evidence', 'iss206_208');
const BASE = 'http://127.0.0.1:8810';
const VID = 'VcoIss206V1';
fs.mkdirSync(EVIDENCE, { recursive: true });
const uniq = () => `iss206-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
const sql = (q: string) => execFileSync('psql', [DB, '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' }).trim();
const NOTICE = '服务商暂时限制了请求次数，稍后自动继续';

/** 测试库里之前留下的进行中任务会让新任务迟迟开始（同 iss179）：开始前、本文件结束后把它们标为已停止，等手上的调用做完 */
async function quietWorker(): Promise<void> {
  sql(`update jobs set status = 'cancelled', finished_at = now(), updated_at = now(), run_after = now(), capture = coalesce(capture, '{}'::jsonb) || '{"drain": false}' where status in ('created', 'probing', 'running', 'awaiting_capture', 'waiting_input', 'blocked_configuration')`);
  await expect.poll(() => sql('select count(*) from jobs where lease_owner is not null and lease_expires_at > now()'), { timeout: 30000, intervals: [500] }).toBe('0');
}

const videoUrl = 'https://www.youtube.com/vco-test/v.webm';
let videoData: Buffer;
test.beforeAll(async () => {
  const file = path.join(os.tmpdir(), 'vco-f081-test-620.webm'); // 与 f08_1、iss179 共用同一个本机测试视频
  if (!fs.existsSync(file)) execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=gray:s=320x180:r=10:d=620', '-c:v', 'libvpx', '-b:v', '40k', file]);
  videoData = fs.readFileSync(file);
  await quietWorker();
});
test.afterAll(quietWorker);
function videoResponse(range: string | undefined) {
  const m = /bytes=(\d+)-(\d*)/.exec(range ?? '');
  const total = videoData.length;
  if (!m) return { status: 200, headers: { 'content-type': 'video/webm', 'accept-ranges': 'bytes', 'content-length': String(total) }, body: videoData };
  const start = Number(m[1]);
  const end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
  return { status: 206, headers: { 'content-type': 'video/webm', 'accept-ranges': 'bytes', 'content-range': `bytes ${start}-${end}/${total}`, 'content-length': String(end - start + 1) }, body: videoData.subarray(start, end + 1) };
}
/** 人工字幕：从 1 秒起每 2 秒一行 */
const captions = (n = 60) => JSON.stringify({ events: Array.from({ length: n }, (_, i) => ({ tStartMs: 1000 + i * 2000, dDurationMs: 1900, segs: [{ utf8: `Line number ${i}.` }] })) });
const fakeYoutube = () => `<!doctype html><html><head><meta charset="utf-8"><title>ISS-206 test - YouTube</title>
<style>body{margin:0;font-family:sans-serif}#movie_player{width:800px;height:450px;margin:60px 0 0 40px;background:#000}#movie_player video{width:100%;height:100%}.below{margin:16px 40px;height:800px}</style></head>
<body><div id="movie_player"><video class="html5-main-video" src="${videoUrl}" muted playsinline preload="auto"></video></div><div class="below"><h1>ISS-206 test</h1></div>
<script>
const pr = { videoDetails: { videoId: '${VID}', title: 'ISS-206 test', author: 'VCO test', lengthSeconds: '620', isLive: false }, playabilityStatus: { status: 'OK' },
  captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ languageCode: 'en', name: { simpleText: 'English' }, baseUrl: 'https://www.youtube.com/api/timedtext?v=${VID}&lang=en', kind: '' }], audioTracks: [{ defaultCaptionTrackIndex: 0 }] } } };
const p = document.getElementById('movie_player'); let cc = null;
p.getPlayerResponse = () => pr;
p.getOption = (m, k) => (k === 'track' ? cc : k === 'tracklist' ? [{ languageCode: 'en', kind: '' }] : null);
p.setOption = (m, k, v) => { if (k !== 'track') return; cc = v && v.languageCode ? v : null; if (cc) fetch('/api/timedtext?v=${VID}&lang=' + cc.languageCode + '&pot=test&fmt=json3'); };
p.loadModule = () => {}; p.unloadModule = () => { cc = null; };
fetch('/api/timedtext?v=${VID}&lang=en&pot=test&fmt=json3');
</script></body></html>`;
async function routeYoutube(ctx: BrowserContext) {
  await ctx.route('https://www.youtube.com/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/watch') return route.fulfill({ status: 200, contentType: 'text/html', body: fakeYoutube() });
    if (u.pathname === '/api/timedtext') return route.fulfill({ status: 200, contentType: 'application/json', body: captions() });
    if (u.pathname === '/vco-test/v.webm') return route.fulfill(videoResponse(route.request().headers()['range']));
    return route.fulfill({ status: 404, body: '' });
  });
}
async function withExtension(): Promise<BrowserContext> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-e2e-iss206-'));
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
interface Setup {
  site: Page;
  sw: Worker;
  email: string;
  profileId: string;
}
async function setup(ctx: BrowserContext, model: string): Promise<Setup> {
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  const site = await ctx.newPage();
  const email = uniq();
  await site.goto(`${BASE}/login?next=/install`);
  await passwordLogin(site, email);
  await expect(site).toHaveURL(/\/install/);
  const saved = await api(site, 'POST', '/model-profiles', { purpose: 'translation', protocol: 'openai_compatible', endpoint: 'https://api.example.com/v1', model, api_key: 'sk-iss206-test-0001' });
  expect(saved.status).toBe(200);
  expect((await api(site, 'POST', `/model-profiles/${saved.body.id}/test`)).status).toBe(200);
  return { site, sw, email, profileId: saved.body.id };
}
const jobOf = (email: string) => {
  const [id, status, error] = sql(`select j.id, j.status, coalesce(j.error_code, '') from jobs j join users u on u.id = j.owner_id where u.email = '${email}' order by j.created_at desc limit 1`).split('|');
  return { id, status, error };
};
async function openVideoAndPanel(ctx: BrowserContext, sw: Worker): Promise<{ page: Page; popup: Page }> {
  const page = await ctx.newPage();
  await page.goto(`https://www.youtube.com/watch?v=${VID}`);
  await page.locator('#movie_player video').evaluate((v: HTMLVideoElement) => v.play());
  await expect.poll(() => page.locator('#movie_player video').evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: 10000 }).toBeGreaterThan(0.3);
  await page.bringToFront();
  const popupP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('popup.html'), timeout: 10000 });
  await sw.evaluate(() => chrome.windows.create({ url: chrome.runtime.getURL('popup.html'), type: 'popup', width: 380, height: 760, focused: false }));
  const popup = await popupP;
  await popup.waitForLoadState();
  await expect(popup.getByRole('button', { name: '开始翻译' })).toBeEnabled({ timeout: 20000 });
  return { page, popup };
}
const save = (name: string, data: unknown) => fs.writeFileSync(path.join(EVIDENCE, name), JSON.stringify(data, null, 2));

test('ISS-206 ① 有字幕视频出错后等待再试（模拟）：面板不显示“服务商限流”，接口 rate_limited 为 false', async () => {
  test.setTimeout(120_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { site, sw, email } = await setup(ctx, 'very-slow-model'); // 每次翻译 20 秒：设置时任务一定还在运行
  const { popup } = await openVideoAndPanel(ctx, sw);
  await popup.getByRole('button', { name: '开始翻译' }).click();
  // 等到第一批翻译正在调用（任务运行中、租约在处理程序手上）
  await expect.poll(() => sql(`select status || ':' || (lease_owner is not null)::text from jobs j join users u on u.id = j.owner_id where u.email = '${email}' order by j.created_at desc limit 1`), { timeout: 30000, intervals: [300] }).toBe('running:true');
  const job = jobOf(email);
  // 模拟处理程序“意外出错、等 30 秒再试”的做法（main.py 的 _job_error：下一次处理时间与最早再试时间一起推后）
  sql(`update jobs set run_after = now() + interval '60 seconds', error_retry_at = now() + interval '60 seconds' where id = '${job.id}'`);
  // ② 接口
  const seen: { t: number; status: string; rate_limited: boolean }[] = [];
  for (let i = 0; i < 8; i++) {
    const r = await api(site, 'GET', `/jobs/${job.id}`);
    expect(r.status).toBe(200);
    seen.push({ t: Date.now(), status: r.body.status, rate_limited: r.body.rate_limited });
    // ① 页面：面板每 1 秒重读任务信息，4 秒内都不出现这句（改前马上出现）
    await expect(popup.getByText(NOTICE)).toHaveCount(0);
    await popup.waitForTimeout(500);
  }
  expect(seen.every((x) => x.status === 'running' && x.rate_limited === false)).toBe(true);
  await popup.screenshot({ path: path.join(EVIDENCE, 'iss206-01-error-wait-no-notice.png'), fullPage: true });
  // ③ 数据库：下一次处理时间在将来，但没有记“按服务商要求等到何时”
  const db = sql(`select (run_after > now())::text || '|' || (coalesce(capture, '{}'::jsonb) ? 'wait_until')::text || '|' || status from jobs where id = '${job.id}'`);
  expect(db).toBe('true|false|running');
  save('iss206-01-error-wait.json', { job: job.id, api: seen, db_run_after_future_wait_until_status: db });
  await ctx.close();
});

test('ISS-206 ② 有字幕视频真被服务商限流（模拟 429）：面板照旧显示提示，接口为 true，数据库记了等到何时；8 次后“需要处理”', async () => {
  test.setTimeout(180_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { site, sw, email } = await setup(ctx, 'slow-model');
  // 仅测试库、仅这个账户：配置测试通过后，翻译服务改为模拟“一直请求太多”（模型名含 rate-limit → 429、Retry-After 1 秒；同 M4.11）
  sql(`update model_profiles set model = 'test-model-rate-limit' where purpose = 'translation' and owner_id = (select id from users where email = '${email}')`);
  const { popup } = await openVideoAndPanel(ctx, sw);
  await popup.getByRole('button', { name: '开始翻译' }).click();
  await expect.poll(() => jobOf(email).status, { timeout: 30000 }).toBe('running');
  const job = jobOf(email);
  // ① 页面：限流等待期间面板出现提示
  const pageSeen = expect(popup.getByText(NOTICE)).toBeVisible({ timeout: 60000 });
  // ② 接口：出现过 true
  const seen: { t: number; status: string; rate_limited: boolean }[] = [];
  await expect
    .poll(
      async () => {
        const r = await api(site, 'GET', `/jobs/${job.id}`);
        seen.push({ t: Date.now(), status: r.body?.status, rate_limited: r.body?.rate_limited });
        return r.body?.rate_limited === true;
      },
      { timeout: 60000, intervals: [200] },
    )
    .toBe(true);
  await pageSeen;
  await popup.screenshot({ path: path.join(EVIDENCE, 'iss206-02-rate-limited-notice.png'), fullPage: true });
  await expect.poll(() => jobOf(email).status, { timeout: 90000, intervals: [1000] }).toBe('blocked_configuration');
  // ③ 数据库：记过“按服务商要求等到何时”、有限流提醒事件；最后因一直限流进入“需要处理”
  const db = {
    error: jobOf(email).error,
    wait_until_recorded: sql(`select (coalesce(capture, '{}'::jsonb) ? 'wait_until')::text from jobs where id = '${job.id}'`),
    warnings: Number(sql(`select count(*) from job_events where job_id = '${job.id}' and type = 'job.warning' and payload->>'code' = 'model.rate_limited'`)),
  };
  expect(db).toMatchObject({ error: 'model.rate_limited', wait_until_recorded: 'true' });
  expect(db.warnings).toBeGreaterThan(0);
  save('iss206-02-rate-limited.json', { job: job.id, api_true_seen: seen.filter((x) => x.rate_limited).length, api_samples: seen.length, db });
  await ctx.close();
});

test('ISS-208 ③ 需要配置时上传了不合格的字幕（模拟）：面板显示“这份字幕无法使用（时间或内容异常），已停止。”，任务已停止', async () => {
  test.setTimeout(120_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { site, sw, email, profileId } = await setup(ctx, 'slow-model');
  const { popup } = await openVideoAndPanel(ctx, sw);
  // 插件后台截住上传字幕的请求：先扣住，放行时把平台改成对不上（模拟内容不合格），记下回答；停止任务的请求也记下
  await sw.evaluate(() => {
    const g = globalThis as any;
    g.__realFetch ??= g.fetch;
    g.__calls = [];
    g.__held = new Promise<void>((r) => (g.__release = r));
    g.fetch = async (u: any, o: any) => {
      const url = String(u);
      if (url.includes('/source-track')) {
        g.__calls.push({ t: Date.now(), url, phase: 'held' });
        await g.__held;
        const b = JSON.parse(o.body);
        b.platform = 'x';
        const r = await g.__realFetch(u, { ...o, body: JSON.stringify(b) });
        g.__calls.push({ t: Date.now(), url, status: r.status, body: await r.clone().json().catch(() => null) });
        return r;
      }
      if (/\/jobs\/[^/]+\/cancel/.test(url)) {
        const r = await g.__realFetch(u, o);
        g.__calls.push({ t: Date.now(), url, status: r.status, body: await r.clone().json().catch(() => null) });
        return r;
      }
      return g.__realFetch(u, o);
    };
  });
  try {
    await popup.getByRole('button', { name: '开始翻译' }).click();
    await expect.poll(() => sw.evaluate(() => (globalThis as any).__calls.length), { timeout: 30000 }).toBe(1); // 上传已被扣住
    const job = jobOf(email);
    // 让任务进入“需要配置”：删掉这个账户的翻译密钥
    expect((await api(site, 'DELETE', `/model-profiles/${profileId}/key`)).status).toBeLessThan(300);
    await expect.poll(() => jobOf(email).status, { timeout: 30000, intervals: [300] }).toBe('blocked_configuration');
    await sw.evaluate(() => (globalThis as any).__release());
    // ① 页面
    await expect(popup.getByText('这份字幕无法使用（时间或内容异常），已停止。')).toBeVisible({ timeout: 20000 });
    await expect(popup.getByText('没能开始翻译，请稍后再试。')).toHaveCount(0);
    await popup.screenshot({ path: path.join(EVIDENCE, 'iss208-01-source-rejected.png'), fullPage: true });
    // ② 接口：上传回答 409 job.invalid_transition（需要配置 → 失败 不允许），随后停止回答 200
    await expect.poll(() => sw.evaluate(() => (globalThis as any).__calls.length), { timeout: 20000 }).toBe(3);
    const calls: { url: string; status?: number; body?: any; phase?: string }[] = await sw.evaluate(() => (globalThis as any).__calls);
    const [, upload, cancel] = calls;
    expect(upload.status).toBe(409);
    expect(upload.body).toMatchObject({ code: 'job.invalid_transition', details: { from: 'blocked_configuration', to: 'failed' } });
    expect(cancel.url).toContain(`/jobs/${job.id}/cancel`);
    expect(cancel.status).toBe(200);
    expect(cancel.body.status).toBe('cancelled');
    // ③ 数据库：任务已停止；这份字幕没有原文轨道，也没有新增原文行
    const db = sql(`select j.status || '|' || coalesce(j.error_code, '') || '|' || (v.source_track_id is null)::text from jobs j join subtitle_versions v on v.id = j.version_id where j.id = '${job.id}'`);
    expect(db).toBe('cancelled||true');
    const cues = sql(`select count(*) from source_cues c join source_tracks t on t.id = c.track_id join users u on u.id = t.owner_id where u.email = '${email}'`);
    expect(cues).toBe('0');
    save('iss208-01-source-rejected.json', { job: job.id, calls, db_status_error_no_track: db, source_cues: cues });
  } finally {
    await sw.evaluate(() => {
      const g = globalThis as any;
      g.__release?.();
      if (g.__realFetch) g.fetch = g.__realFetch; // 恢复插件后台的网络请求函数
    });
  }
  await ctx.close();
});
