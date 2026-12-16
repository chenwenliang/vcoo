// F07.3 真实网站冒烟（交付前一次，手动运行；真实识别与翻译，会产生少量费用）。经 guard.mjs 打开页面并识别平台限制。
// - YouTube 1 个没有人工字幕的公开视频（M0 探测：How Cache Works Inside a CPU，zF4VMombo7U）、
//   X 1 个没有创作者字幕的公开帖子视频（M0 探测：NHK WORLD News 60 秒，2107785134078668817）。
// - 各边看边出约 1 分钟：面板“开始方式”→ 开始翻译 → 浮窗出真实译文（记录首句出现时间与每句落后多少）→ 一次暂停 → 一次拖动 → 停止任务。
// - 后台核对：分片、识别段、字幕时间、停止后已收到的声音处理完、临时声音删除、模型调用次数与声音时长。
// AutomationControlled 只用于 YouTube 这一段（用户 2026-10-10 选 C）；X 另开一次浏览器，不用。
// 被平台限制时停止，记为“受平台限制·未测”，不重试。结果写入 docs/m2/F07.3/real/。
import { chromium } from '@playwright/test';
import { AccessGuard, launchArgs, PlatformLimited, STATUS, statusOf } from './guard.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EXT_DIR = path.join(ROOT, 'apps/extension/dist');
const OUT = path.join(ROOT, process.env.VCO_OUT ?? 'docs/m2/F07.3/real');
const PROFILE = process.env.VCO_TEST_PROFILE ?? path.join(os.homedir(), '.vco-test-profile/m2');
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco';
const EMAIL = 'f07-real@example.com';
const YT_URL = process.env.VCO_YT_URL ?? 'https://www.youtube.com/watch?v=zF4VMombo7U';
const X_URL = process.env.VCO_X_URL ?? 'https://x.com/NHKWORLD_News/status/2107785134078668817';
const ONLY = process.env.VCO_ONLY ?? '';
const WATCH_S = 60;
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

async function run(site, url, guard) {
  const rec = { site, url, at: new Date().toISOString(), environment: '真实网站 + 真实服务（whisper-1 识别 + gpt-5.4-mini 翻译）', checks: {}, timeline: [] };
  const ok = (k, v, note) => (rec.checks[k] = { ok: !!v, ...(note === undefined ? {} : { note }) });
  fs.rmSync(path.join(PROFILE, 'Default', 'Service Worker'), { recursive: true, force: true });
  const ctx = await chromium.launchPersistentContext(PROFILE, { channel: 'chromium', headless: false, locale: 'zh-CN', viewport: { width: 1280, height: 860 }, args: launchArgs(EXT_DIR, { smoke: site === 'youtube' ? 'youtube' : null }) });
  let jobId = '';
  try {
    const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
    await sw.evaluate(() => chrome.storage.session.remove(['jobs', 'saved', 'captures']));
    const page = await ctx.newPage();
    await guard.open(page, url);
    await sleep(7000);
    await guard.check(page, site);
    // 像用户一样点一下视频（页面有过用户操作，录音环境才能启动），确保在播放
    const vid = page.locator(site === 'youtube' ? '#movie_player video' : '[data-testid="videoPlayer"] video').first();
    await vid.click({ timeout: 15000 }).catch(() => undefined);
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
    ok('startModes', (await popup.locator('input[name=start-mode]').count()) === 4 && (await popup.locator('input[name=start-mode][value=live]').isChecked()));
    await popup.screenshot({ path: path.join(OUT, `${site}-start.png`), fullPage: true });
    await playAll(page);
    const t0 = Date.now();
    await popup.getByRole('button', { name: '开始翻译' }).click();
    const noAudio = await popup.getByText('这个视频录不到声音').waitFor({ timeout: 6000 }).then(() => true, () => false);
    if (noAudio) throw new Error('面板说明录不到这个视频的声音');
    jobId = sql(`select id from jobs where owner_id=${owner} order by created_at desc limit 1`);
    rec.job_id = jobId;
    // 首句真实译文
    const first = await waitFor(() => overlay(cdp), (o) => o.visible && o.marked && o.sim === '' && /[\u4e00-\u9fff]/.test(o.target ?? ''), 45000);
    rec.first_subtitle_s = first.ok ? +((Date.now() - t0) / 1000).toFixed(1) : null;
    ok('firstSubtitle', first.ok, JSON.stringify(first.value).slice(0, 220));
    ok('notSimulated', first.value.sim === '', '浮窗没有“模拟”标识');
    await page.screenshot({ path: path.join(OUT, `${site}-live.png`) });
    // 观看约 1 分钟：每秒记一次浮窗（新出现的句子记下当时的视频时间，用来估算落后多少）；中间暂停一次、拖动一次
    const seen = new Map();
    let paused = false;
    let sought = false;
    for (let i = 0; i < WATCH_S; i++) {
      const o = await overlay(cdp);
      const vt = await videoTime(page);
      rec.timeline.push({ s: i, vt, status: o.status, footer: (o.footer ?? '').replace(/\d\d:\d\d.*$/, ''), target: (o.target ?? '').slice(0, 40) });
      if (o.marked && o.target && !seen.has(o.target)) seen.set(o.target, vt);
      if (i === 20) {
        await page.evaluate(() => document.querySelector('video')?.pause());
        await sleep(1500);
        const p = await overlay(cdp);
        paused = p.status === '等待播放';
        const c1 = sql(`select count(*) from job_chunks where job_id='${jobId}'`);
        await sleep(3000);
        const c2 = sql(`select count(*) from job_chunks where job_id='${jobId}'`);
        ok('pauseStopsRecording', paused && c1 === c2, `状态“${p.status}”，暂停期间分片 ${c1} → ${c2}`);
        await playAll(page);
      }
      if (i === 32) {
        // 拖动：YouTube 往后 2 分钟；X（60 秒视频）拖回 5 秒处（已识别过的部分不重复识别）
        await page.evaluate((s) => { const v = document.querySelector('video'); if (v) v.currentTime = s === 'youtube' ? v.currentTime + 120 : 5; }, site);
        sought = true;
        await sleep(1000);
        await playAll(page);
      }
      await sleep(1000);
    }
    rec.subtitles_seen = seen.size;
    ok('subtitlesKeepComing', seen.size >= 3, `浮窗共出现 ${seen.size} 句不同的译文`);
    const epochs = Number(sql(`select coalesce(max(epoch),0) from job_chunks where job_id='${jobId}'`));
    ok('seekNewEpoch', sought && epochs >= 1, `段号最大 ${epochs}`);
    const lateShare = rec.timeline.filter((x) => x.footer.includes('延迟字幕')).length;
    rec.footer_late_seconds = lateShare;
    await page.screenshot({ path: path.join(OUT, `${site}-after-seek.png`) });
    // 停止任务：录音立即停止；已收到的声音处理完
    await popup.reload();
    await popup.getByRole('button', { name: '停止任务' }).click({ timeout: 15000 });
    await popup.getByRole('button', { name: '停止并保留字幕' }).click();
    const stopped = await waitFor(async () => sql(`select status from jobs where id='${jobId}'`), (s) => s === 'cancelled', 15000);
    ok('stopped', stopped.ok, stopped.value);
    await sleep(2000);
    const c3 = sql(`select count(*) from job_chunks where job_id='${jobId}'`);
    await sleep(3000);
    ok('noUploadAfterStop', sql(`select count(*) from job_chunks where job_id='${jobId}'`) === c3);
    const drained = await waitFor(async () => sql(`select coalesce(capture->>'drain','') from jobs where id='${jobId}'`), (s) => s === 'false', 60000);
    ok('drained', drained.ok, `drain=${drained.value}`);
    await popup.screenshot({ path: path.join(OUT, `${site}-stopped.png`), fullPage: true });
    await popup.close().catch(() => undefined);
  } catch (err) {
    rec.error = String(err).slice(0, 300);
    if (err instanceof PlatformLimited) rec.platformLimited = err.signal;
  }
  await ctx.close();
  if (jobId) {
    const [segs, cues, asr, tr, ver] = [
      sql(`select status, count(*) from asr_segments where job_id='${jobId}' group by status`),
      sql(`select count(*), min(start_ms), max(end_ms) from translated_cues t join jobs j on j.version_id=t.version_id where j.id='${jobId}'`),
      sql(`select count(*), coalesce(sum(audio_ms),0) from usage_records where job_id='${jobId}' and operation='asr'`),
      sql(`select count(*), coalesce(sum(tokens_in),0), coalesce(sum(tokens_out),0) from usage_records where job_id='${jobId}' and operation='translate'`),
      sql(`select v.status, v.generation_metadata::text from subtitle_versions v join jobs j on j.version_id=v.id where j.id='${jobId}'`),
    ];
    Object.assign(rec, { segments: segs, cues, asr_calls_audio_ms: asr, translate_calls_tokens: tr, version: ver.slice(0, 400), temp_audio_left: fs.existsSync(path.join(ROOT, 'services/backend/var/audio', jobId)) });
    if (rec.checks.drained?.ok) rec.checks.tempAudioDeleted = { ok: !rec.temp_audio_left };
  }
  rec.result = rec.platformLimited ? STATUS.LIMITED : rec.error ? statusOf(new Error(rec.error)) : Object.values(rec.checks).every((c) => c.ok) ? STATUS.PASS : STATUS.FAIL;
  return rec;
}

const health = JSON.parse(execFileSync('curl', ['-sf', 'http://127.0.0.1:8700/api/v1/health'], { encoding: 'utf8' }));
const out = { at: new Date().toISOString(), simulated: health.simulated, runs: [] };
if (health.simulated !== false) {
  out.error = '本机服务不是真实模型连接';
} else {
  const guard = new AccessGuard({ script: 'f07_3_smoke' });
  if (ONLY !== 'x') out.runs.push(await run('youtube', YT_URL, guard));
  const yt = out.runs.find((r) => r.site === 'youtube');
  if (ONLY !== 'youtube') {
    if (yt?.result === STATUS.LIMITED) out.runs.push({ site: 'x', url: X_URL, result: STATUS.MANUAL, note: '本轮 YouTube 受平台限制，按规则停止，没有打开 X' });
    else out.runs.push(await run('x', X_URL, guard));
  }
}
out.results = out.error
  ? [{ name: '真实网站冒烟', result: STATUS.MANUAL, note: out.error }]
  : out.runs.map((r) => ({ name: `${r.site === 'youtube' ? 'YouTube' : 'X'} · 边看边出约 1 分钟（暂停、拖动、停止）`, result: r.result, checks: r.checks, note: r.platformLimited ?? r.error ?? r.note }));
fs.writeFileSync(path.join(OUT, `smoke-${Date.now()}.json`), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out.results, null, 1));
