/**
 * PLAN-051-v1（ISS-258）面板“这个视频已有你的字幕，但设置和现在选的不同”：浏览器联调，页面 / 接口 / 数据库三方核对（模拟环境）。
 * - 独立测试服务 + 已加载的测试用插件；翻译用开发用模拟服务（fast-model）。结果属“模拟”，不是真实模型或真实网站证据。
 * - 视频页为本机测试页（同 iss238_240）：https://www.youtube.com/watch?v=… 指向带真实 <video> 与模拟英语人工字幕的页面；每个用例一个新视频。
 * - 每个用例先用插件真做一份字幕（模拟模型），其他设置的几份从它复制（数据库直接写，同后端测试 test_iss258 的做法；领域指纹用后端自己的函数算）。
 * - 接口：截住插件后台的网络请求函数，记下查找已保存字幕、开始任务两种请求的内容与回答；流程结束恢复。
 */
import { chromium, expect, test, type BrowserContext, type Page, type Worker } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { passwordLogin } from './helpers/auth';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EXT_DIR = path.join(ROOT, 'apps/extension/dist-e2e');
const EVIDENCE = path.resolve(ROOT, process.env.VCO_EVIDENCE_DIR ?? '.dev-logs/e2e/evidence', 'iss258');
const BASE = 'http://127.0.0.1:8810';
fs.mkdirSync(EVIDENCE, { recursive: true });
const uniq = () => `iss258-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
const sql = (q: string) => execFileSync('psql', [DB, '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' }).trim();
const save = (name: string, data: unknown) => fs.writeFileSync(path.join(EVIDENCE, name), JSON.stringify(data, null, 2));
let n = 0;
const rid = (p: string) => `${p}_i258${Date.now().toString(36)}${(n++).toString(36)}`;
/** 11 位视频编号（与 YouTube 相同格式），每个用例一个新视频：别的用例共享的字幕不会混进来 */
const ytId = () => `I258${Math.random().toString(36).slice(2, 9).padEnd(7, 'x')}`;
/** 领域指纹：用后端自己的函数算（不在测试里另写一遍规则） */
const fingerprint = (domain: string, custom: string | null) =>
  execFileSync(path.join(ROOT, 'services/backend/.venv/bin/python'), ['-c', 'import sys; from vco.domain.catalog import domain_fingerprint as f; print(f(sys.argv[1], sys.argv[2] or None))', domain, custom ?? ''], { cwd: path.join(ROOT, 'services/backend'), encoding: 'utf8' }).trim();

/** 测试库里之前留下的进行中任务会让新任务迟迟开始（同 iss238_240）：开始前、本文件结束后把它们标为已停止，等手上的调用做完 */
async function quietWorker(): Promise<void> {
  sql(`update jobs set status = 'cancelled', finished_at = now(), updated_at = now(), run_after = now(), capture = coalesce(capture, '{}'::jsonb) || '{"drain": false}' where status in ('created', 'probing', 'running', 'awaiting_capture', 'waiting_input', 'blocked_configuration')`);
  await expect.poll(() => sql('select count(*) from jobs where lease_owner is not null and lease_expires_at > now()'), { timeout: 30000, intervals: [500] }).toBe('0');
}

const videoUrl = 'https://www.youtube.com/vco-test/v.webm';
let videoData: Buffer;
test.beforeAll(async () => {
  const file = path.join(os.tmpdir(), 'vco-f081-test-620.webm'); // 与 f08_1、iss238_240 共用同一个本机测试视频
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
/** 只有英语人工字幕：每 2 秒一行，共 12 行（第 i 行 2i 秒开始，同 f09_1） */
const captions = (n = 12) => JSON.stringify({ events: Array.from({ length: n }, (_, i) => ({ tStartMs: i * 2000, dDurationMs: 1900, segs: [{ utf8: `Line number ${i}.` }] })) });
/** 页面报的视频时长（秒）：默认 620；第 4 个流程改成超过 2 小时上限 */
const lengths = new Map<string, number>();
const fakeYoutube = (vid: string, seconds = 620) => `<!doctype html><html><head><meta charset="utf-8"><title>ISS-258 test - YouTube</title>
<style>body{margin:0;font-family:sans-serif}#movie_player{width:800px;height:450px;margin:60px 0 0 40px;background:#000}#movie_player video{width:100%;height:100%}.below{margin:16px 40px;height:800px}</style></head>
<body><div id="movie_player"><video class="html5-main-video" src="${videoUrl}" muted playsinline preload="auto"></video></div><div class="below"><h1>ISS-258 test</h1></div>
<script>
const pr = { videoDetails: { videoId: '${vid}', title: 'ISS-258 test', author: 'VCO test', lengthSeconds: '${seconds}', isLive: false }, playabilityStatus: { status: 'OK' },
  captions: { playerCaptionsTracklistRenderer: { captionTracks: [{ languageCode: 'en', name: { simpleText: 'English' }, baseUrl: 'https://www.youtube.com/api/timedtext?v=${vid}&lang=en', kind: '' }], audioTracks: [{ defaultCaptionTrackIndex: 0 }] } } };
const p = document.getElementById('movie_player'); let cc = null;
p.getPlayerResponse = () => pr;
p.getOption = (m, k) => (k === 'track' ? cc : k === 'tracklist' ? [{ languageCode: 'en', kind: '' }] : null);
p.setOption = (m, k, v) => { if (k !== 'track') return; cc = v && v.languageCode ? v : null; if (cc) fetch('/api/timedtext?v=${vid}&lang=' + cc.languageCode + '&pot=test&fmt=json3'); };
p.loadModule = () => {}; p.unloadModule = () => { cc = null; };
fetch('/api/timedtext?v=${vid}&lang=en&pot=test&fmt=json3');
</script></body></html>`;
async function routeYoutube(ctx: BrowserContext) {
  await ctx.route('https://www.youtube.com/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/watch') return route.fulfill({ status: 200, contentType: 'text/html', body: fakeYoutube(u.searchParams.get('v') ?? '', lengths.get(u.searchParams.get('v') ?? '')) });
    if (u.pathname === '/api/timedtext') return route.fulfill({ status: 200, contentType: 'application/json', body: captions() });
    if (u.pathname === '/vco-test/v.webm') return route.fulfill(videoResponse(route.request().headers()['range']));
    return route.fulfill({ status: 404, body: '' });
  });
}
async function withExtension(): Promise<BrowserContext> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-e2e-iss258-'));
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
async function setup(ctx: BrowserContext): Promise<{ sw: Worker; email: string; uid: string }> {
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  const site = await ctx.newPage();
  const email = uniq();
  await site.goto(`${BASE}/login?next=/install`);
  await passwordLogin(site, email);
  await expect(site).toHaveURL(/\/install/);
  await expect.poll(() => sw.evaluate(async () => !!(await chrome.storage.local.get('refresh')).refresh), { timeout: 15000 }).toBe(true);
  const saved = await api(site, 'POST', '/model-profiles', { purpose: 'translation', protocol: 'openai_compatible', endpoint: 'https://api.example.com/v1', model: 'fast-model', api_key: 'sk-iss258-test-0001' });
  expect(saved.status).toBe(200);
  expect((await api(site, 'POST', `/model-profiles/${saved.body.id}/test`)).status).toBe(200);
  return { sw, email, uid: sql(`select id from users where email = '${email}'`) };
}
async function openVideo(ctx: BrowserContext, vid: string): Promise<Page> {
  const page = await ctx.newPage();
  await page.goto(`https://www.youtube.com/watch?v=${vid}`);
  await page.locator('#movie_player video').evaluate((v: HTMLVideoElement) => v.play());
  await expect.poll(() => page.locator('#movie_player video').evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: 10000 }).toBeGreaterThan(0.3);
  await page.bringToFront();
  return page;
}
async function openPanel(ctx: BrowserContext, sw: Worker): Promise<Page> {
  const popupP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('popup.html'), timeout: 10000 });
  await sw.evaluate(() => chrome.windows.create({ url: chrome.runtime.getURL('popup.html'), type: 'popup', width: 380, height: 760, focused: false }));
  const popup = await popupP;
  await popup.waitForLoadState();
  await expect(popup.locator('#source-language')).toBeVisible({ timeout: 20000 });
  return popup;
}
/** 再次打开（相当于关闭浏览器后）：清掉插件的会话记录，重新打开面板 */
async function reopen(ctx: BrowserContext, sw: Worker, popup: Page): Promise<Page> {
  await popup.close();
  await sw.evaluate(() => chrome.storage.session.remove(['jobs', 'saved', 'overlayHidden']));
  await sw.evaluate(() => ((globalThis as any).__calls = []));
  return openPanel(ctx, sw);
}
interface Call {
  t: number;
  kind: 'match' | 'start';
  body: any;
  status: number;
  answer: any;
}
/** 截住插件后台的请求：记下查找已保存字幕、开始任务的请求内容与回答（照常发出）；__matchDelay 毫秒：让查找慢一点，看“查找中”的样子 */
async function recordCalls(sw: Worker): Promise<void> {
  await sw.evaluate(() => {
    const g = globalThis as any;
    g.__realFetch ??= g.fetch;
    g.__calls = [];
    g.fetch = async (u: any, o: any) => {
      const url = String(u);
      const kind = url.endsWith('/api/v1/subtitle-matches') ? 'match' : url.endsWith('/api/v1/jobs') && o?.method === 'POST' ? 'start' : null;
      if (kind === 'match' && g.__matchDelay) await new Promise((r) => setTimeout(r, g.__matchDelay));
      const r = await g.__realFetch(u, o);
      if (kind) g.__calls.push({ t: Date.now(), kind, body: JSON.parse(o.body), status: r.status, answer: await r.clone().json().catch(() => null) });
      return r;
    };
  });
}
const calls = (sw: Worker): Promise<Call[]> => sw.evaluate(() => (globalThis as any).__calls ?? []);
const lookups = async (sw: Worker) => (await calls(sw)).filter((c) => c.kind === 'match');
const starts = async (sw: Worker) => (await calls(sw)).filter((c) => c.kind === 'start');
async function restoreFetch(sw: Worker): Promise<void> {
  await sw.evaluate(() => {
    const g = globalThis as any;
    if (g.__realFetch) g.fetch = g.__realFetch; // 恢复插件后台的网络请求函数
  });
}
/** 等这样的一次查找回来（请求按面板上的选择），返回它；after：只看第几次查找以后的 */
async function lookedUp(sw: Worker, want: { source?: string; target?: string; domain?: string; custom?: string | null }, after = 0): Promise<Call> {
  const ok = (c: Call) => (want.source === undefined || c.body.source_language === want.source) && (want.target === undefined || c.body.target_language === want.target) && (want.domain === undefined || c.body.domain.id === want.domain) && (want.custom === undefined || c.body.domain.custom_text === want.custom);
  const got = async () => (await lookups(sw)).slice(after).filter((c) => ok(c) && c.status === 200);
  await expect.poll(async () => (await got()).length, { timeout: 20000 }).toBeGreaterThan(0);
  return (await got()).at(-1)!;
}
const versions = (uid: string) => sql(`select coalesce(string_agg(id || ':' || target_language || ':' || domain_id || ':' || status, ',' order by id), '') from subtitle_versions where owner_id = '${uid}'`);
const jobRows = (uid: string) => sql(`select coalesce(string_agg(id || ':' || mode || ':' || status || ':' || coalesce(version_id, ''), ',' order by created_at), '') from jobs where owner_id = '${uid}'`);
const prefs = (uid: string) => sql(`select preferences::text from users where id = '${uid}'`);
const latestVersion = (uid: string) => sql(`select id from subtitle_versions where owner_id = '${uid}' order by created_at desc limit 1`);

/** 用插件真做一份字幕（模拟模型）：选好目标语言、领域，点开始，等任务做完；返回这份字幕 */
async function translate(popup: Page, sw: Worker, uid: string, target: string, domain: string): Promise<string> {
  if (target !== 'zh-Hans') await popup.locator('#target-language').selectOption(target);
  if (domain !== 'general') await popup.locator('#domain').selectOption(domain);
  await lookedUp(sw, { target, domain });
  const start = popup.getByRole('button', { name: '开始翻译' });
  await expect(start).toBeEnabled({ timeout: 20000 });
  await start.click();
  await expect.poll(async () => (await starts(sw)).length, { timeout: 20000 }).toBe(1);
  await expect.poll(() => sql(`select string_agg(status, ',') from jobs where owner_id = '${uid}'`), { timeout: 60000, intervals: [500] }).toBe('completed');
  return latestVersion(uid);
}

interface Copy {
  target?: string;
  domain?: string;
  custom?: string;
  status?: 'complete' | 'partial';
  source?: string;
  hours: number;
  owner?: string;
  shared?: boolean;
}
/** 从真做的那一份复制一份别的设置（同后端测试 _clone）：部分字幕删掉第 4、5 行译文 */
function copy(src: string, c: Copy): string {
  const ver = rid('sub');
  const domain = c.domain ?? 'general';
  const dh = fingerprint(domain, c.custom ?? null);
  const meta = [`generation_metadata`, c.custom ? ` || jsonb_build_object('domain_custom_text', '${c.custom}')` : '', c.shared ? ` - 'simulated'` : ''].join('');
  sql(`begin;
    insert into subtitle_versions (id, owner_id, video_id, source_track_id, source_language, target_language, domain_id, domain_hash, status, generation_metadata, sharing_enabled, shared_at, created_at)
      select '${ver}', ${c.owner ? `'${c.owner}'` : 'owner_id'}, video_id, source_track_id, ${c.source ? `'${c.source}'` : 'source_language'}, ${c.target ? `'${c.target}'` : 'target_language'}, '${domain}', '${dh}', '${c.status ?? 'complete'}', ${meta}, ${c.shared ? 'true' : 'false'}, ${c.shared ? 'now()' : 'null'}, now() - interval '${c.hours} hours' from subtitle_versions where id = '${src}';
    insert into translated_cues (version_id, cue_id, revision, epoch, start_ms, end_ms, source_text, target_text, finalized, updated_at, sentence_id)
      select '${ver}', cue_id, revision, epoch, start_ms, end_ms, source_text, target_text, finalized, updated_at, sentence_id from translated_cues where version_id = '${src}'${c.status === 'partial' ? ' and start_ms not in (8000, 10000)' : ''};
    commit;`);
  return ver;
}

/** 列表里那一行点“改用这个设置”：情况 B 先点“查看”，不在前 3 行时点“显示全部” */
async function useRow(popup: Page, ver: string): Promise<void> {
  const toggle = popup.locator('#o-toggle');
  if ((await toggle.count()) && (await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();
  const row = popup.locator(`[data-o-use="${ver}"]`);
  if (!(await row.count()) && (await popup.locator('#o-more').count())) await popup.locator('#o-more').click();
  await row.click();
}
/** 查完后焦点落到结果提示上 */
const focused = (popup: Page) => popup.evaluate(() => document.activeElement?.id ?? '');
/** 列表：每组的语言名、每行（字幕编号、领域、状态、源语言）、主按钮那一行 */
const listed = (popup: Page) =>
  popup.evaluate(() => ({
    groups: [...document.querySelectorAll('.o-group')].map((g) => g.getAttribute('aria-label')),
    rows: [...document.querySelectorAll('.o-row')].map((r) => ({ id: r.getAttribute('data-row'), dom: r.querySelector('.o-dom')?.textContent, state: r.querySelector('.o-state')?.textContent, src: r.querySelector('.o-src')?.textContent ?? null, primary: r.querySelector('button')!.classList.contains('primary'), label: r.querySelector('button')!.getAttribute('aria-label') })),
  }));

test('这次的实例：只有“简体中文 · 计算机 · 部分字幕”，面板默认“通用” → 一行醒目的“改用这个设置” → 改用后找到、补上缺的部分；一份都没有时和现在一样', async () => {
  test.setTimeout(240_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { sw, uid } = await setup(ctx);
  const vid = ytId();
  try {
    await recordCalls(sw);
    await openVideo(ctx, vid);
    let popup = await openPanel(ctx, sw);
    // 情况 D：一份都没有，和现在一样（没有新的一块，“开始翻译”是主按钮，没有开始提示）
    const none = await lookedUp(sw, { target: 'zh-Hans', domain: 'general' });
    expect(none.answer).toMatchObject({ match: null, shared: null, active_job: null, others: [], others_total: 0 });
    await expect(popup.getByRole('button', { name: '开始翻译' })).toBeEnabled({ timeout: 20000 });
    await expect(popup.getByRole('button', { name: '开始翻译' })).toHaveClass(/primary/);
    await expect(popup.locator('#o-box, #o-line, #o-start-note')).toHaveCount(0);
    await popup.screenshot({ path: path.join(EVIDENCE, 'a1-01-none.png'), fullPage: true });

    // 真做一份“简体中文 · 计算机”，再做成部分字幕（第 4、5 行没有译文）
    const ver = await translate(popup, sw, uid, 'zh-Hans', 'computing');
    sql(`delete from translated_cues where version_id = '${ver}' and start_ms in (8000, 10000); update subtitle_versions set status = 'partial' where id = '${ver}'`);
    const prefsBefore = prefs(uid);

    // 再次打开：面板默认“通用” → 情况 A：一行，醒目，主按钮；“开始翻译”降为次按钮；开始提示
    popup = await reopen(ctx, sw, popup);
    const a = await lookedUp(sw, { target: 'zh-Hans', domain: 'general' });
    expect(a.body).toMatchObject({ source_language: 'auto', target_language: 'zh-Hans', domain: { id: 'general', custom_text: null } });
    expect(a.answer.match).toBeNull();
    expect(a.answer.shared).toBeNull();
    expect(a.answer.others_total).toBe(1);
    expect(a.answer.others).toEqual([expect.objectContaining({ id: ver, target_language: 'zh-Hans', domain: { id: 'computing', custom_text: null }, switch_source: 'auto', status: 'partial' })]);
    await expect(popup.locator('#o-box')).toHaveClass(/o-strong/);
    await expect(popup.locator('#o-title')).toHaveText('这个视频已有你的字幕，但设置和现在选的不同：');
    expect(await listed(popup)).toEqual({ groups: ['简体中文'], rows: [{ id: ver, dom: '计算机', state: '部分字幕', src: null, primary: true, label: '改用这个设置：简体中文 · 计算机 · 部分字幕' }] });
    await expect(popup.getByRole('button', { name: '开始翻译' })).toBeEnabled();
    await expect(popup.getByRole('button', { name: '开始翻译' })).not.toHaveClass(/primary/);
    await expect(popup.locator('#o-start-note')).toHaveText('按现在的设置开始，会另做一份新字幕，从头翻译。');
    await expect(popup.locator('#o-more, #o-line')).toHaveCount(0); // 只有 1 行：没有“显示全部”
    await popup.screenshot({ path: path.join(EVIDENCE, 'a1-02-case-a-primary.png'), fullPage: true });
    expect(await starts(sw)).toHaveLength(0);
    save('a1-02-case-a.json', { lookup: { body: a.body, answer: a.answer }, versions: versions(uid), jobs: jobRows(uid) });

    // 改用 → 领域换成“计算机”，再查一次 → 找到你保存的部分字幕 + “用这份，补上缺的部分”；焦点在结果提示；只看时没有开始任务；默认值没变
    await popup.getByRole('button', { name: '改用这个设置：简体中文 · 计算机 · 部分字幕' }).click();
    await expect(popup.locator('#domain')).toHaveValue('computing');
    const b = await lookedUp(sw, { target: 'zh-Hans', domain: 'computing' });
    expect(b.body).toMatchObject({ source_language: 'auto', domain: { id: 'computing', custom_text: null } });
    expect(b.answer.match.id).toBe(ver);
    expect(b.answer.others).toEqual([]);
    await expect(popup.locator('#o-result')).toContainText('找到你保存的部分字幕');
    await expect(popup.getByRole('button', { name: '用这份，补上缺的部分' })).toBeVisible();
    await expect.poll(() => focused(popup)).toBe('o-result');
    await expect(popup.locator('#o-box, #o-line')).toHaveCount(0);
    expect(await starts(sw)).toHaveLength(0);
    expect(prefs(uid)).toBe(prefsBefore);
    await popup.screenshot({ path: path.join(EVIDENCE, 'a1-03-switched-found.png'), fullPage: true });
    const jobsBefore = jobRows(uid);
    expect(jobsBefore.split(',')).toHaveLength(1);

    // 补上缺的部分：写进原来那一份，不另做一份
    await popup.getByRole('button', { name: '用这份，补上缺的部分' }).click();
    await expect.poll(async () => (await starts(sw)).length, { timeout: 20000 }).toBe(1);
    const st = (await starts(sw))[0];
    expect(st.body).toMatchObject({ target_language: 'zh-Hans', domain: { id: 'computing' }, continue_version_id: ver });
    expect(st.status).toBe(201);
    await expect(popup.getByText('已完成 · 字幕已保存')).toBeVisible({ timeout: 60000 });
    expect(sql(`select mode || '|' || version_id || '|' || status from jobs where owner_id = '${uid}' order by created_at desc limit 1`)).toBe(`fill_gaps|${ver}|completed`);
    expect(sql(`select status from subtitle_versions where id = '${ver}'`)).toBe('complete');
    expect(sql(`select count(*) from subtitle_versions where owner_id = '${uid}'`)).toBe('1');
    save('a1-04-switched-continue.json', { switched: { body: b.body, match: b.answer.match.id }, start: { body: st.body, status: st.status }, versions: versions(uid), jobs: jobRows(uid), prefsUnchanged: prefs(uid) === prefsBefore });
  } finally {
    await restoreFetch(sw);
  }
  await ctx.close();
});

test('一个视频多种设置：情况 B 最下面一行、点开按目标语言分组、同设置多份只列一行、先 3 行、只差源语言、自定义领域、yue 两个方向、改用后加载', async () => {
  test.setTimeout(240_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { sw, uid } = await setup(ctx);
  const vid = ytId();
  try {
    await recordCalls(sw);
    await openVideo(ctx, vid);
    let popup = await openPanel(ctx, sw);
    const v0 = await translate(popup, sw, uid, 'zh-Hans', 'general'); // 现在的设置：简体中文 · 通用
    const s1 = copy(v0, { domain: 'computing', status: 'partial', hours: 0.5 }); // 同一种设置两份：较新的是部分
    const s2 = copy(v0, { domain: 'computing', hours: 1 }); //                        较旧的是完整 → 列这一份
    const s3 = copy(v0, { domain: 'custom', custom: '数据库内核讲座', hours: 2 });
    const s6 = copy(v0, { source: 'ja', hours: 4 }); // 同设置、只差源语言（日语）
    const s4 = copy(v0, { target: 'ja', hours: 5 });
    const s5 = copy(v0, { target: 'yue', status: 'partial', hours: 6 }); // 目标语言不在下拉列表里
    const allVersions = versions(uid);
    const prefsBefore = prefs(uid);

    // 情况 B：找到现在设置的那一份；最下面一行“这个视频还有 5 种其他设置的字幕 [查看]”，收起
    popup = await reopen(ctx, sw, popup);
    const b = await lookedUp(sw, { target: 'zh-Hans', domain: 'general', source: 'auto' });
    expect(b.answer.match.id).toBe(v0);
    expect(b.answer.others_total).toBe(5);
    // 后端排好的顺序：现在的目标语言一组在前（完整在前，再按新旧），其他目标语言按代码
    expect(b.answer.others.map((o: any) => o.id)).toEqual([s2, s3, s6, s4, s5]);
    expect(b.answer.others.find((o: any) => o.id === s6)).toMatchObject({ switch_source: 'ja', source_language: 'ja' });
    expect(b.answer.others.find((o: any) => o.id === s3)).toMatchObject({ domain: { id: 'custom', custom_text: '数据库内核讲座' }, switch_source: 'auto' });
    expect(b.answer.others.map((o: any) => o.id)).not.toContain(s1);
    await expect(popup.locator('#o-result')).toContainText('找到你保存的完整字幕');
    await expect(popup.locator('#o-line')).toContainText('这个视频还有 5 种其他设置的字幕');
    await expect(popup.locator('#o-toggle')).toHaveAttribute('aria-expanded', 'false');
    await expect(popup.locator('#o-list')).toHaveCount(0);
    await expect(popup.locator('#alt-line')).toHaveCount(0);
    await popup.screenshot({ path: path.join(EVIDENCE, 'a2-01-case-b-line.png'), fullPage: true });

    // 点“查看”：先 3 行（都在简体中文一组）、“显示全部（共 5 种设置）”
    await popup.locator('#o-toggle').click();
    await expect(popup.locator('#o-toggle')).toHaveAttribute('aria-expanded', 'true');
    await expect(popup.locator('#o-toggle')).toHaveText('收起');
    let l = await listed(popup);
    expect(l.groups).toEqual(['简体中文']);
    expect(l.rows.map((r) => r.id)).toEqual([s2, s3, s6]);
    expect(l.rows.every((r) => !r.primary)).toBe(true); // 情况 B 没有主按钮那一行
    expect(l.rows[0]).toMatchObject({ dom: '计算机', state: '完整字幕', src: null, label: '改用这个设置：简体中文 · 计算机 · 完整字幕' });
    expect(l.rows[1]).toMatchObject({ dom: '数据库内核讲座', state: '完整字幕', src: null });
    expect(l.rows[2]).toMatchObject({ dom: '通用', state: '完整字幕', src: '源语言：日语', label: '改用这个设置：简体中文 · 通用 · 源语言：日语 · 完整字幕' });
    await expect(popup.locator(`[data-row="${s3}"] .o-dom`)).toHaveAttribute('title', '数据库内核讲座');
    await expect(popup.locator('#o-more')).toHaveText('显示全部（共 5 种设置）');
    await expect(popup.locator('#o-more')).toHaveAttribute('aria-expanded', 'false');
    await popup.screenshot({ path: path.join(EVIDENCE, 'a2-02-case-b-open.png'), fullPage: true });
    // 显示全部：其他目标语言几组按界面语言（中文）的名称排
    await popup.locator('#o-more').click();
    await expect(popup.locator('#o-more')).toHaveText('收起');
    l = await listed(popup);
    const names = ['ja', 'yue'].map((c) => ({ c, n: new Intl.DisplayNames(['zh-CN'], { type: 'language' }).of(c)! })).sort((x, y) => x.n.localeCompare(y.n, 'zh-CN'));
    expect(l.groups).toEqual(['简体中文', ...names.map((x) => x.n)]);
    expect(l.rows.map((r) => r.id)).toEqual([s2, s3, s6, ...names.map((x) => (x.c === 'ja' ? s4 : s5))]);
    expect(l.rows.find((r) => r.id === s5)).toMatchObject({ dom: '通用', state: '部分字幕', src: null });
    await popup.screenshot({ path: path.join(EVIDENCE, 'a2-03-show-all.png'), fullPage: true });
    await popup.locator('#o-more').click();
    expect((await listed(popup)).rows).toHaveLength(3);
    expect(await starts(sw)).toHaveLength(0);
    save('a2-01-case-b.json', { lookup: { body: b.body, answer: b.answer }, shown: l, versions: allVersions, jobs: jobRows(uid) });

    // 只差源语言：改用“源语言：日语”那一行 → 源语言换成日语，选中的就是那一份
    await useRow(popup, s6);
    await expect(popup.locator('#source-language')).toHaveValue('ja');
    const c1 = await lookedUp(sw, { source: 'ja', target: 'zh-Hans', domain: 'general' });
    expect(c1.answer.match.id).toBe(s6);
    await expect(popup.locator('#o-result')).toContainText('找到你保存的完整字幕');
    await expect.poll(() => focused(popup)).toBe('o-result');
    await expect(popup.locator('#o-toggle')).toHaveAttribute('aria-expanded', 'false'); // 改用后收起
    await popup.screenshot({ path: path.join(EVIDENCE, 'a2-04-switched-source.png'), fullPage: true });

    // 自定义领域：改用后领域是“自定义”、描述已填好，选中的是那一份
    await useRow(popup, s3);
    await expect(popup.locator('#domain')).toHaveValue('custom');
    await expect(popup.locator('#custom-domain')).toHaveValue('数据库内核讲座');
    await expect(popup.locator('#source-language')).toHaveValue('auto');
    const c2 = await lookedUp(sw, { source: 'auto', target: 'zh-Hans', domain: 'custom', custom: '数据库内核讲座' });
    expect(c2.answer.match.id).toBe(s3);
    await expect(popup.locator('#o-result')).toContainText('数据库内核讲座');
    await expect.poll(() => focused(popup)).toBe('o-result');
    await popup.screenshot({ path: path.join(EVIDENCE, 'a2-05-switched-custom.png'), fullPage: true });

    // 目标语言不在下拉列表里（yue）：改用后“其他语言…”+ yue
    await useRow(popup, s5);
    await expect(popup.locator('#target-language')).toHaveValue('__other');
    await expect(popup.locator('#target-language-custom')).toHaveValue('yue');
    await expect(popup.locator('#domain')).toHaveValue('general');
    const c3 = await lookedUp(sw, { source: 'auto', target: 'yue', domain: 'general' });
    expect(c3.answer.match.id).toBe(s5);
    await expect(popup.locator('#o-result')).toContainText('找到你保存的部分字幕');
    await popup.screenshot({ path: path.join(EVIDENCE, 'a2-06-switched-yue.png'), fullPage: true });

    // 反方向：源语言手输 yue（没有这种源语言的字幕）→ 情况 A，yue 一组那一行写源语言、是主按钮 → 改用后源语言回到“自动识别”
    await popup.locator('#source-language').selectOption({ label: '其他语言…' });
    await popup.locator('#source-language-custom').fill('yue');
    const c4 = await lookedUp(sw, { source: 'yue', target: 'yue', domain: 'general' });
    expect(c4.answer.match).toBeNull();
    expect(c4.answer.others[0]).toMatchObject({ id: s5, switch_source: 'auto' });
    await expect(popup.locator('#o-box')).toHaveClass(/o-strong/);
    l = await listed(popup);
    expect(l.rows[0]).toMatchObject({ id: s5, primary: true });
    expect(l.rows[0].src).toMatch(/^源语言：/);
    await popup.screenshot({ path: path.join(EVIDENCE, 'a2-07-typed-source-yue.png'), fullPage: true });
    await useRow(popup, s5);
    await expect(popup.locator('#source-language')).toHaveValue('auto');
    await expect(popup.locator('#source-language-custom')).toHaveCount(0);
    await expect(popup.locator('#target-language-custom')).toHaveValue('yue');
    const c5 = await lookedUp(sw, { source: 'auto', target: 'yue', domain: 'general' });
    expect(c5.answer.match.id).toBe(s5);
    await expect.poll(() => focused(popup)).toBe('o-result');
    await popup.screenshot({ path: path.join(EVIDENCE, 'a2-08-source-back-auto.png'), fullPage: true });

    // 目标语言从 yue 改用回列表里的语言：下拉回到“简体中文”；改用后加载（只看，不开始任务）
    await useRow(popup, s2);
    await expect(popup.locator('#target-language')).toHaveValue('zh-Hans');
    await expect(popup.locator('#target-language-custom')).toHaveCount(0);
    await expect(popup.locator('#domain')).toHaveValue('computing');
    const c6 = await lookedUp(sw, { source: 'auto', target: 'zh-Hans', domain: 'computing' });
    expect(c6.answer.match.id).toBe(s2); // 同设置两份：选中的就是列出的那一份（完整的）
    await popup.getByRole('button', { name: '加载已保存字幕' }).click();
    await expect(popup.locator('#loaded-status')).toBeVisible({ timeout: 20000 });
    await popup.screenshot({ path: path.join(EVIDENCE, 'a2-09-switched-load.png'), fullPage: true });

    // 只看：没有开始任务；数据库字幕、任务不变；默认值没变
    expect(await starts(sw)).toHaveLength(0);
    expect(versions(uid)).toBe(allVersions);
    expect(jobRows(uid).split(',')).toHaveLength(1);
    expect(prefs(uid)).toBe(prefsBefore);
    save('a2-02-switches.json', {
      switches: [c1, c2, c3, c4, c5, c6].map((c) => ({ body: c.body, match: c.answer.match?.id ?? null, others: c.answer.others.map((o: any) => `${o.id}:${o.target_language}:${o.domain.id}:${o.switch_source}`), total: c.answer.others_total })),
      versions: versions(uid),
      jobs: jobRows(uid),
      prefsUnchanged: prefs(uid) === prefsBefore,
    });
  } finally {
    await restoreFetch(sw);
  }
  await ctx.close();
});

test('情况 C：现在的设置只有别人共享的 → 你自己其他设置的字幕在下面展开；只有别的目标语言时“开始翻译”仍是主按钮', async () => {
  test.setTimeout(240_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { sw, uid } = await setup(ctx);
  const vid = ytId();
  try {
    await recordCalls(sw);
    await openVideo(ctx, vid);
    let popup = await openPanel(ctx, sw);
    const mine = await translate(popup, sw, uid, 'ja', 'general'); // 你自己的：日语 · 通用
    // 另一个人共享的：简体中文 · 通用（非模拟、开了共享、在他的资料库里）
    const other = rid('usr');
    sql(`insert into users (id, email, preferences) values ('${other}', '${other}@example.com', '{}')`);
    const shared = copy(mine, { target: 'zh-Hans', owner: other, shared: true, hours: 1 });
    sql(`insert into library_items (id, owner_id, video_id, subtitle_version_id, title, author, duration_ms) select '${rid('lib')}', '${other}', video_id, id, 'Owner title', 'Author', 620000 from subtitle_versions where id = '${shared}'`);
    const prefsBefore = prefs(uid);

    popup = await reopen(ctx, sw, popup);
    await expect(popup.locator('#target-language')).toHaveValue('zh-Hans');
    const c = await lookedUp(sw, { target: 'zh-Hans', domain: 'general' });
    expect(c.answer.match).toBeNull();
    expect(c.answer.shared.id).toBe(shared);
    expect(c.answer.others_total).toBe(1);
    expect(c.answer.others).toEqual([expect.objectContaining({ id: mine, target_language: 'ja', domain: { id: 'general', custom_text: null }, switch_source: 'auto', status: 'complete' })]);
    await expect(popup.locator('#o-result')).toContainText('找到别人共享的完整字幕');
    await expect(popup.locator('#o-box')).toBeVisible();
    await expect(popup.locator('#o-box')).not.toHaveClass(/o-strong/);
    await expect(popup.locator('#o-line')).toHaveCount(0);
    expect(await listed(popup)).toEqual({ groups: ['日语'], rows: [{ id: mine, dom: '通用', state: '完整字幕', src: null, primary: false, label: '改用这个设置：日语 · 通用 · 完整字幕' }] });
    await expect(popup.getByRole('button', { name: '加载共享字幕' })).toHaveClass(/primary/); // 主按钮仍是共享那一块的
    await popup.screenshot({ path: path.join(EVIDENCE, 'a3-01-case-c.png'), fullPage: true });
    save('a3-01-case-c.json', { lookup: { body: c.body, answer: c.answer }, versions: versions(uid), jobs: jobRows(uid) });

    // 换成“计算机”：没有自己的、也没有共享的；只有别的目标语言的那一行 → 列表只作提示，“开始翻译”仍是主按钮
    await popup.locator('#domain').selectOption('computing');
    const a = await lookedUp(sw, { target: 'zh-Hans', domain: 'computing' });
    expect(a.answer.match).toBeNull();
    expect(a.answer.shared).toBeNull();
    expect(a.answer.others.map((o: any) => o.id)).toEqual([mine]);
    await expect(popup.locator('#o-box')).not.toHaveClass(/o-strong/);
    expect((await listed(popup)).rows).toEqual([expect.objectContaining({ id: mine, primary: false })]);
    await expect(popup.getByRole('button', { name: '开始翻译' })).toBeEnabled({ timeout: 20000 });
    await expect(popup.getByRole('button', { name: '开始翻译' })).toHaveClass(/primary/);
    await expect(popup.locator('#o-start-note')).toBeVisible();
    await popup.screenshot({ path: path.join(EVIDENCE, 'a3-02-case-a-other-target.png'), fullPage: true });

    // 改用日语那一行 → 找到你保存的完整字幕
    await useRow(popup, mine);
    await expect(popup.locator('#target-language')).toHaveValue('ja');
    await expect(popup.locator('#domain')).toHaveValue('general');
    const s = await lookedUp(sw, { target: 'ja', domain: 'general' });
    expect(s.answer.match.id).toBe(mine);
    await expect(popup.locator('#o-result')).toContainText('找到你保存的完整字幕');
    await expect.poll(() => focused(popup)).toBe('o-result');
    await popup.screenshot({ path: path.join(EVIDENCE, 'a3-03-switched.png'), fullPage: true });
    expect(await starts(sw)).toHaveLength(0);
    expect(jobRows(uid).split(',')).toHaveLength(1);
    expect(sql(`select count(*) from subtitle_versions where owner_id = '${uid}'`)).toBe('1');
    expect(prefs(uid)).toBe(prefsBefore);
    save('a3-02-switch.json', { caseA: { body: a.body, others: a.answer.others.map((o: any) => o.id) }, switched: { body: s.body, match: s.answer.match.id }, versions: versions(uid), jobs: jobRows(uid), prefsUnchanged: prefs(uid) === prefsBefore });
  } finally {
    await restoreFetch(sw);
  }
  await ctx.close();
});

test('列表的其他情形：和“另有更完整的共享字幕”一行的上下顺序、没填完不显示、查找中保留变灰、没有所选源语言、加载后“换语言或领域”能切回、视频超过时长上限时照常切换加载（独立审查中-1）', async () => {
  test.setTimeout(240_000);
  const ctx = await withExtension();
  await routeYoutube(ctx);
  const { sw, uid } = await setup(ctx);
  const vid = ytId();
  try {
    await recordCalls(sw);
    let page = await openVideo(ctx, vid);
    let popup = await openPanel(ctx, sw);
    const v0 = await translate(popup, sw, uid, 'ja', 'general'); // 你自己的：日语 · 通用（完整）
    const p1 = copy(v0, { target: 'zh-Hans', status: 'partial', hours: 1 }); // 现在的设置（简体中文 · 通用）：你自己的是部分
    const c1 = copy(v0, { target: 'zh-Hans', domain: 'computing', hours: 2 }); // 简体中文 · 计算机（完整）
    // 另一个人共享的简体中文 · 通用（完整，比你的部分字幕完整）
    const other = rid('usr');
    sql(`insert into users (id, email, preferences) values ('${other}', '${other}@example.com', '{}')`);
    const shared = copy(v0, { target: 'zh-Hans', owner: other, shared: true, hours: 3 });
    sql(`insert into library_items (id, owner_id, video_id, subtitle_version_id, title, author, duration_ms) select '${rid('lib')}', '${other}', video_id, id, 'Owner title', 'Author', 620000 from subtitle_versions where id = '${shared}'`);
    const allVersions = versions(uid);
    const prefsBefore = prefs(uid);

    // ① 情况 B，同时另有更完整的共享字幕：“改用这份”那一行在上，“这个视频还有 2 种其他设置的字幕”在最下面
    popup = await reopen(ctx, sw, popup);
    const b = await lookedUp(sw, { source: 'auto', target: 'zh-Hans', domain: 'general' });
    expect(b.answer.match.id).toBe(p1);
    expect(b.answer.shared.id).toBe(shared);
    expect(b.answer.others.map((o: any) => o.id)).toEqual([c1, v0]);
    await expect(popup.locator('#alt-line')).toBeVisible();
    await expect(popup.locator('#o-line')).toContainText('这个视频还有 2 种其他设置的字幕');
    expect(await popup.evaluate(() => !!(document.getElementById('alt-line')!.compareDocumentPosition(document.getElementById('o-line')!) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
    await popup.screenshot({ path: path.join(EVIDENCE, 'a4-01-case-b-with-alt.png'), fullPage: true });
    // 点“改用这份”看共享的：不列，只有“返回”（原型 README 第五节 4）；返回后那一行回来
    await popup.locator('#use-alt').click();
    await expect(popup.locator('#o-result')).toContainText('找到别人共享的完整字幕');
    await expect(popup.locator('#shared-back')).toBeVisible();
    await expect(popup.locator('#o-box, #o-line')).toHaveCount(0);
    await popup.locator('#shared-back').click();
    await expect(popup.locator('#o-line')).toBeVisible();

    // ② 没填完：自定义领域没写描述、目标语言选了“其他语言…”还没填 → 不查找、不显示列表（同现在）
    let k = (await lookups(sw)).length;
    await popup.locator('#domain').selectOption('custom');
    await expect(popup.locator('#custom-domain')).toHaveValue('');
    await expect(popup.locator('#o-box, #o-line, #alt-line')).toHaveCount(0);
    await popup.waitForTimeout(1500); // 自定义描述停顿 0.6 秒才查：多等一会儿，确认没有查找
    expect((await lookups(sw)).length).toBe(k);
    await popup.screenshot({ path: path.join(EVIDENCE, 'a4-02-custom-empty.png'), fullPage: true });
    await popup.locator('#domain').selectOption('general');
    await lookedUp(sw, { target: 'zh-Hans', domain: 'general' }, k);
    await expect(popup.locator('#o-line')).toBeVisible();
    k = (await lookups(sw)).length;
    await popup.locator('#target-language').selectOption({ label: '其他语言…' });
    await expect(popup.locator('#target-language-custom')).toHaveValue('');
    await expect(popup.locator('#o-box, #o-line, #alt-line')).toHaveCount(0);
    await popup.waitForTimeout(1000);
    expect((await lookups(sw)).length).toBe(k);
    await popup.locator('#target-language').selectOption('zh-Hans');
    await lookedUp(sw, { target: 'zh-Hans', domain: 'general' }, k);
    await expect(popup.locator('#o-line')).toBeVisible();

    // ③ 情况 A：换成“金融”（没有这种设置的）→ 列表醒目，同目标语言的第一行是主按钮
    await popup.locator('#domain').selectOption('finance');
    const a = await lookedUp(sw, { target: 'zh-Hans', domain: 'finance' });
    expect(a.answer.match).toBeNull();
    expect(a.answer.shared).toBeNull();
    expect(a.answer.others.map((o: any) => o.id)).toEqual([c1, p1, v0]); // 现在的目标语言一组在前（完整在前），再日语
    await expect(popup.locator('#o-box')).toHaveClass(/o-strong/);
    expect((await listed(popup)).rows.map((r) => [r.id, r.primary])).toEqual([[c1, true], [p1, false], [v0, false]]);

    // ④ 查找中（让查找慢 3 秒）：列表保留上次的结果、变灰、按钮暂不可点；查完恢复
    await sw.evaluate(() => ((globalThis as any).__matchDelay = 3000));
    k = (await lookups(sw)).length;
    await popup.locator('#domain').selectOption('gaming');
    await expect(popup.locator('#o-box')).toHaveClass(/o-busy/);
    await expect(popup.locator('#o-box')).toHaveAttribute('aria-busy', 'true');
    await expect(popup.locator('#o-box')).not.toHaveClass(/o-strong/);
    await expect(popup.getByText('正在查找已保存字幕…')).toBeVisible();
    expect((await listed(popup)).rows.map((r) => r.id)).toEqual([c1, p1, v0]);
    for (const id of [c1, p1, v0]) await expect(popup.locator(`[data-o-use="${id}"]`)).toBeDisabled();
    await expect(popup.getByRole('button', { name: '开始翻译' })).toBeDisabled();
    await popup.screenshot({ path: path.join(EVIDENCE, 'a4-03-pending.png'), fullPage: true });
    await lookedUp(sw, { target: 'zh-Hans', domain: 'gaming' }, k);
    await sw.evaluate(() => ((globalThis as any).__matchDelay = 0));
    await expect(popup.locator('#o-box')).not.toHaveClass(/o-busy/);
    await expect(popup.locator('#o-box')).toHaveClass(/o-strong/);
    for (const id of [c1, p1, v0]) await expect(popup.locator(`[data-o-use="${id}"]`)).toBeEnabled();

    // ⑤ 没有所选源语言（字幕只有英语，选了日语）：列表照常，开始不了（不提醒）；改用后照常查找、加载
    await popup.locator('#source-language').selectOption('ja');
    const nl = await lookedUp(sw, { source: 'ja', target: 'zh-Hans', domain: 'gaming' });
    expect(nl.answer.match).toBeNull();
    expect(nl.answer.others.map((o: any) => o.id)).toEqual([c1, p1, v0]);
    await expect(popup.locator('#o-none-step')).toContainText('字幕里没有所选的源语言');
    await expect(popup.locator('#o-box')).toHaveClass(/o-strong/);
    await expect(popup.getByRole('button', { name: '开始翻译' })).toBeDisabled();
    await expect(popup.locator('#o-start-note')).toHaveCount(0);
    await popup.screenshot({ path: path.join(EVIDENCE, 'a4-04-no-source-lang.png'), fullPage: true });
    await useRow(popup, v0);
    await expect(popup.locator('#source-language')).toHaveValue(nl.answer.others[2].switch_source);
    await expect(popup.locator('#target-language')).toHaveValue('ja');
    await expect(popup.locator('#domain')).toHaveValue('general');
    const s1 = await lookedUp(sw, { target: 'ja', domain: 'general' });
    expect(s1.answer.match.id).toBe(v0);
    await expect.poll(() => focused(popup)).toBe('o-result');
    await popup.getByRole('button', { name: '加载已保存字幕' }).click();
    await expect(popup.locator('#loaded-status')).toBeVisible({ timeout: 20000 });

    // ⑥ 字幕已加载 → “换语言或领域”：回到默认设置（简体中文 · 通用），列表里有刚加载的那一份，能切回、再加载
    k = (await lookups(sw)).length;
    await popup.getByRole('button', { name: '换语言或领域' }).click();
    const back = await lookedUp(sw, { source: 'auto', target: 'zh-Hans', domain: 'general' }, k);
    expect(back.answer.match.id).toBe(p1);
    expect(back.answer.others.map((o: any) => o.id)).toEqual([c1, v0]);
    await expect(popup.locator('#o-line')).toContainText('这个视频还有 2 种其他设置的字幕');
    await expect(popup.getByRole('button', { name: '返回', exact: true })).toBeVisible();
    await popup.locator('#o-toggle').click();
    await expect(popup.locator(`[data-o-use="${v0}"]`)).toHaveAttribute('aria-label', '改用这个设置：日语 · 通用 · 完整字幕');
    await popup.screenshot({ path: path.join(EVIDENCE, 'a4-05-change-after-loaded.png'), fullPage: true });
    await useRow(popup, v0);
    const s2 = await lookedUp(sw, { source: 'auto', target: 'ja', domain: 'general' }, k);
    expect(s2.answer.match.id).toBe(v0);
    await expect(popup.locator('#o-result')).toContainText('找到你保存的完整字幕');
    await popup.getByRole('button', { name: '加载已保存字幕' }).click();
    await expect(popup.locator('#loaded-status')).toBeVisible({ timeout: 20000 });

    // ⑦ 视频超过时长上限（页面报 2.5 小时）：开始不了；列表照常，能切换、加载
    await popup.close();
    await page.close();
    await sw.evaluate(() => chrome.storage.session.remove(['jobs', 'saved', 'overlayHidden']));
    lengths.set(vid, 9000);
    page = await openVideo(ctx, vid);
    k = (await lookups(sw)).length;
    popup = await openPanel(ctx, sw);
    const u = await lookedUp(sw, { source: 'auto', target: 'zh-Hans', domain: 'general' }, k);
    expect(u.answer.match.id).toBe(p1);
    await expect(popup.getByText('这个视频超过 2 小时上限，暂不支持。')).toBeVisible();
    await expect(popup.locator('#o-line')).toContainText('这个视频还有 2 种其他设置的字幕');
    await popup.locator('#domain').selectOption('finance');
    const ua = await lookedUp(sw, { target: 'zh-Hans', domain: 'finance' }, k);
    expect(ua.answer.others.map((o: any) => o.id)).toEqual([c1, p1, v0]);
    await expect(popup.locator('#o-box')).toHaveClass(/o-strong/);
    await expect(popup.getByText('这个视频超过 2 小时上限，暂不支持。')).toBeVisible();
    await expect(popup.getByRole('button', { name: '开始翻译' })).toBeDisabled();
    await expect(popup.locator('#o-start-note')).toHaveCount(0);
    await popup.screenshot({ path: path.join(EVIDENCE, 'a4-06-too-long-case-a.png'), fullPage: true });
    await useRow(popup, c1);
    await expect(popup.locator('#domain')).toHaveValue('computing');
    const uc = await lookedUp(sw, { target: 'zh-Hans', domain: 'computing' }, k);
    expect(uc.answer.match.id).toBe(c1);
    await expect(popup.locator('#o-result')).toContainText('找到你保存的完整字幕');
    await expect.poll(() => focused(popup)).toBe('o-result');
    await popup.getByRole('button', { name: '加载已保存字幕' }).click();
    await expect(popup.locator('#loaded-status')).toBeVisible({ timeout: 20000 });
    await popup.screenshot({ path: path.join(EVIDENCE, 'a4-07-too-long-loaded.png'), fullPage: true });

    // 只看：没有开始任务；字幕、任务不变；默认值没变
    expect(await starts(sw)).toHaveLength(0);
    expect(versions(uid)).toBe(allVersions);
    expect(jobRows(uid).split(',')).toHaveLength(1);
    expect(prefs(uid)).toBe(prefsBefore);
    save('a4-01-other-cases.json', {
      caseB: { body: b.body, match: b.answer.match.id, shared: b.answer.shared.id, others: b.answer.others.map((o: any) => o.id) },
      caseA: { body: a.body, others: a.answer.others.map((o: any) => `${o.id}:${o.target_language}:${o.domain.id}:${o.switch_source}:${o.status}`) },
      noSourceLang: { body: nl.body, switched: { body: s1.body, match: s1.answer.match.id } },
      afterLoaded: { body: back.body, switched: { body: s2.body, match: s2.answer.match.id } },
      tooLong: { body: ua.body, switched: { body: uc.body, match: uc.answer.match.id } },
      versions: versions(uid),
      jobs: jobRows(uid),
      prefsUnchanged: prefs(uid) === prefsBefore,
    });
  } finally {
    await restoreFetch(sw);
  }
  await ctx.close();
});
