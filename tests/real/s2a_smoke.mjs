// S2a 真实网站冒烟（交付前一次，手动运行；真实识别与翻译，会产生少量费用）。经 guard.mjs 打开页面并识别平台限制。
// 只开 YouTube 1 个没有人工字幕的公开视频（默认 gVOW1Zw6_bY，用户 F07.3 手动测试用过）；X 今天的候选视频都已打开过（同一视频每天 1 次），
// 列入人工验证清单。AutomationControlled 只用于 YouTube 冒烟（用户 2026-10-10 选 C）。
// 流程：开始翻译 → 首句真实译文 → 看约 25 秒 → 拖到 2 分钟后（没处理过）记下多久出字幕 → 看约 15 秒 → 等手上的处理做完 →
// 回退到 10 秒处（看过）重看约 12 秒，核对没有新的识别 / 翻译调用 → 停止任务，已收到的声音处理完。
// 后台核对：同一任务的工作项（并行引擎在运行）、识别段“已覆盖”、调用次数。被平台限制时停止，记为“受平台限制·未测”，不重试。
// 结果写入 docs/m2/S2a/evidence/real/。
import { chromium } from '@playwright/test';
import { AccessGuard, launchArgs, PlatformLimited, STATUS, statusOf } from './guard.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EXT_DIR = path.join(ROOT, 'apps/extension/dist');
const OUT = path.join(ROOT, process.env.VCO_OUT ?? 'docs/m2/S2a/evidence/real');
const PROFILE = process.env.VCO_TEST_PROFILE ?? path.join(os.homedir(), '.vco-test-profile/m2');
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco';
const EMAIL = 'f07-real@example.com';
const YT_URL = process.env.VCO_YT_URL ?? 'https://www.youtube.com/watch?v=gVOW1Zw6_bY';
fs.mkdirSync(OUT, { recursive: true });
const sql = (q) => execFileSync('psql', [DB, '-At', '-F', '\t', '-c', q], { encoding: 'utf8' }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const owner = `(select id from users where email='${EMAIL}')`;

async function overlay(cdp) {
  const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const find = (n) => {
    if (n.shadowRoots?.[0] && JSON.stringify(n.shadowRoots[0]).includes('"drag-handle"')) return n; // 浮窗外壳：封闭的内部有拖动把手（外壳不带固定属性，S2b）
    for (const c of [...(n.children ?? []), ...(n.shadowRoots ?? [])]) { const f = find(c); if (f) return f; }
    return null;
  };
  const host = find(root);
  if (!host?.shadowRoots?.[0]) return { present: false };
  const id = (await cdp.send('DOM.resolveNode', { backendNodeId: host.shadowRoots[0].backendNodeId })).object.objectId;
  const { result } = await cdp.send('Runtime.callFunctionOn', { objectId: id, returnByValue: true, functionDeclaration: `function () {
    const q = (s) => this.querySelector(s); const box = q('.overlay'); const tgt = q('.target'); const src = q('.source');
    const cur = (el) => { const c = el.querySelector('.seg.cur'); return c ? c.textContent : el.textContent; };
    return { present: true, visible: !box.hidden, status: q('.drag-handle .status').textContent, sim: q('.drag-handle .sim').hidden ? '' : q('.drag-handle .sim').textContent,
      target: cur(tgt), source: src.hidden ? null : cur(src), marked: !!tgt.querySelector('mark:not([hidden])'), footer: q('.overlay-footer').textContent };
  }` });
  return result.value;
}
async function waitFor(fn, pred, ms) { const t0 = Date.now(); let v = await fn(); while (!pred(v) && Date.now() - t0 < ms) { await sleep(500); v = await fn(); } return { ok: pred(v), value: v }; }

async function openPanel(ctx, sw, page) {
  const popupP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('popup.html'), timeout: 10000 });
  await page.bringToFront();
  await sw.evaluate(() => chrome.windows.create({ url: chrome.runtime.getURL('popup.html'), type: 'popup', width: 380, height: 900, focused: false }));
  const popup = await popupP;
  await popup.waitForLoadState();
  return popup;
}

const videoTime = (page) => page.evaluate(() => { const v = [...document.querySelectorAll('video')].find((x) => !x.paused) ?? document.querySelector('video'); return v ? Math.round(v.currentTime * 1000) : -1; });
const playAll = (page) => page.evaluate(() => { const v = [...document.querySelectorAll('#movie_player video, [data-testid="videoPlayer"] video, video')][0]; return v?.play().then(() => true, () => false); });

const usage = (jobId) => Number(sql(`select count(*) from usage_records where job_id='${jobId}' and operation in ('asr','translate')`));
const active = (jobId) => Number(sql(`select (select count(*) from work_items where job_id='${jobId}' and status in ('queued','leased')) + (select count(*) from job_chunks where job_id='${jobId}' and stage='received')`));
const zh = (o) => o.visible && o.sim === '' && /[一-鿿]/.test(o.target ?? '');

async function run(site, url, guard) {
  const rec = { site, url, at: new Date().toISOString(), environment: '真实网站 + 真实服务（测试账户：whisper-1 识别 + gpt-5.4-mini 翻译；S2a 并行引擎）', checks: {} };
  const ok = (k, v, note) => (rec.checks[k] = { ok: !!v, ...(note === undefined ? {} : { note }) });
  fs.rmSync(path.join(PROFILE, 'Default', 'Service Worker'), { recursive: true, force: true });
  const ctx = await chromium.launchPersistentContext(PROFILE, { channel: 'chromium', headless: false, locale: 'zh-CN', viewport: { width: 1280, height: 860 }, args: launchArgs(EXT_DIR, { smoke: 'youtube' }) });
  let jobId = '';
  try {
    const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
    await sw.evaluate(() => chrome.storage.session.remove(['jobs', 'saved', 'captures']));
    const page = await ctx.newPage();
    await guard.open(page, url);
    await sleep(7000);
    await guard.check(page, site);
    await page.locator('#movie_player video').first().click({ timeout: 15000 }).catch(() => undefined);
    await sleep(800);
    await playAll(page);
    const cdp = await ctx.newCDPSession(page);
    const popup = await openPanel(ctx, sw, page);
    ok('realModeNoBanner', (await popup.locator('.sim-banner').count()) === 0, '真实连接时面板没有“模拟模式”提示条');
    const pathOk = await popup.locator('.source-step').filter({ hasText: '视频声音 → 识别 → 翻译' }).waitFor({ timeout: 30000 }).then(() => true, () => false);
    const panel = (await popup.locator('.ext-body').innerText().catch(() => '')).replace(/\n+/g, ' | ');
    ok('audioPath', pathOk, panel.slice(0, 240));
    if (!pathOk) {
      if (/没能识别|没有找到视频|unrecognized/.test(panel)) rec.platformLimited = `面板没有认出视频：${panel.slice(0, 120)}`;
      throw new Error('面板没有给出录视频声音的方式');
    }
    // 从头开始看
    await page.evaluate(() => { const v = document.querySelector('#movie_player video'); if (v) v.currentTime = 0; });
    await playAll(page);
    const t0 = Date.now();
    await popup.getByRole('button', { name: '开始翻译' }).click();
    const noAudio = await popup.getByText('这个视频录不到声音').waitFor({ timeout: 6000 }).then(() => true, () => false);
    if (noAudio) throw new Error('面板说明录不到这个视频的声音');
    jobId = sql(`select id from jobs where owner_id=${owner} order by created_at desc limit 1`);
    rec.job_id = jobId;
    const first = await waitFor(() => overlay(cdp), zh, 45000);
    rec.first_subtitle_s = first.ok ? +((Date.now() - t0) / 1000).toFixed(1) : null;
    ok('firstSubtitle', first.ok, JSON.stringify(first.value).slice(0, 200));
    await page.screenshot({ path: path.join(OUT, `${site}-live.png`) });
    await sleep(25_000);
    // 拖到 2 分钟后（没处理过）：多久出新位置的字幕
    const target = (await videoTime(page)) + 120_000;
    await page.evaluate((ms) => { const v = document.querySelector('#movie_player video'); if (v) v.currentTime = ms / 1000; }, target);
    await playAll(page);
    const t1 = Date.now();
    const newPos = await waitFor(async () => Number(sql(`select count(*) from translated_cues t join jobs j on j.version_id=t.version_id where j.id='${jobId}' and t.finalized and t.target_text <> '' and t.start_ms >= ${target - 2000}`)), (n) => n > 0, 45000);
    rec.seek_new_position_first_subtitle_s = newPos.ok ? +((Date.now() - t1) / 1000).toFixed(1) : null;
    ok('seekNewPosition', newPos.ok, `拖动后 ${rec.seek_new_position_first_subtitle_s ?? '45 秒内没有'} 秒出现新位置的译文`);
    await page.screenshot({ path: path.join(OUT, `${site}-after-seek.png`) });
    await sleep(15_000);
    // 回退到 10 秒处（看过）：先暂停等手上的处理做完，再重看约 12 秒，不应有新的调用
    await page.evaluate(() => document.querySelector('#movie_player video')?.pause());
    const idle = await waitFor(async () => active(jobId), (n) => n === 0, 60000);
    await sleep(4000);
    const before = usage(jobId);
    await page.evaluate(() => { const v = document.querySelector('#movie_player video'); if (v) v.currentTime = 10; });
    await playAll(page);
    const back = await waitFor(() => overlay(cdp), zh, 8000);
    await sleep(12_000);
    await page.evaluate(() => document.querySelector('#movie_player video')?.pause());
    await waitFor(async () => active(jobId), (n) => n === 0, 60000);
    await sleep(4000);
    const after = usage(jobId);
    const covered = Number(sql(`select count(*) from asr_segments where job_id='${jobId}' and status='covered'`));
    ok('rewindShowsAtOnce', back.ok, JSON.stringify(back.value).slice(0, 160));
    ok('rewindNoNewCalls', idle.ok && after === before && covered > 0, `回退重看前后调用次数 ${before} → ${after}，已覆盖的识别段 ${covered}`);
    await page.screenshot({ path: path.join(OUT, `${site}-after-rewind.png`) });
    rec.work_items = sql(`select kind, status, count(*) from work_items where job_id='${jobId}' group by kind, status order by 1, 2`);
    ok('parallelEngine', Number(sql(`select count(*) from work_items where job_id='${jobId}'`)) > 0, rec.work_items.replace(/\n/g, '; '));
    // 停止任务
    await popup.reload();
    await popup.getByRole('button', { name: '停止任务' }).click({ timeout: 15000 });
    await popup.getByRole('button', { name: '停止并保留字幕' }).click();
    const stopped = await waitFor(async () => sql(`select status from jobs where id='${jobId}'`), (s) => s === 'cancelled', 15000);
    ok('stopped', stopped.ok, stopped.value);
    const drained = await waitFor(async () => sql(`select coalesce(capture->>'drain','') from jobs where id='${jobId}'`), (s) => s === 'false', 60000);
    ok('drained', drained.ok, `drain=${drained.value}`);
    await popup.close().catch(() => undefined);
  } catch (err) {
    rec.error = String(err).slice(0, 300);
    if (err instanceof PlatformLimited) rec.platformLimited = err.signal;
  }
  await ctx.close();
  if (jobId) {
    rec.segments = sql(`select status, count(*) from asr_segments where job_id='${jobId}' group by status`);
    rec.calls = sql(`select operation, count(*), coalesce(sum(audio_ms),0), coalesce(sum(tokens_in),0) from usage_records where job_id='${jobId}' group by operation`);
    rec.temp_audio_left = fs.existsSync(path.join(ROOT, 'services/backend/var/audio', jobId));
    if (rec.checks.drained?.ok) rec.checks.tempAudioDeleted = { ok: !rec.temp_audio_left };
  }
  rec.result = rec.platformLimited ? STATUS.LIMITED : rec.error ? statusOf(new Error(rec.error)) : Object.values(rec.checks).every((c) => c.ok) ? STATUS.PASS : STATUS.FAIL;
  return rec;
}

const health = JSON.parse(execFileSync('curl', ['-sf', 'http://127.0.0.1:8700/api/v1/health'], { encoding: 'utf8' }));
const out = { at: new Date().toISOString(), simulated: health.simulated, runs: [] };
if (health.simulated !== false) out.error = '本机服务不是真实模型连接';
else out.runs.push(await run('youtube', YT_URL, new AccessGuard({ script: 's2a_smoke' })));
out.results = out.error
  ? [{ name: '真实网站冒烟', result: STATUS.MANUAL, note: out.error }]
  : [
      ...out.runs.map((r) => ({ name: 'YouTube · 边看边出、拖到没处理的位置、回退到看过的位置、停止', result: r.result, checks: r.checks, note: r.platformLimited ?? r.error ?? `首句 ${r.first_subtitle_s} 秒；拖动后 ${r.seek_new_position_first_subtitle_s} 秒出新位置字幕` })),
      { name: 'X · 边看边出', result: STATUS.MANUAL, note: '今天可用的 X 候选视频都已打开过（同一视频每天最多 1 次，技术规范第 5 节），列入人工验证清单' },
    ];
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, 'smoke.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out.results, null, 1));
