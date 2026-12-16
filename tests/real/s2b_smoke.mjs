// S2b 真实网站冒烟（交付前一次，手动运行；真实识别与翻译，会产生少量费用）。经 guard.mjs 打开页面并识别平台限制。
// 视频由用户提供（没有人工 / 创作者字幕的公开录播视频，2026-10-12 用户选“我来给视频地址”）：
//   node tests/real/s2b_smoke.mjs --yt <地址1> --yt <地址2> --x <地址>
// AutomationControlled 只用于 YouTube 冒烟（用户 2026-10-10 选 C）；X 不用。
// YouTube（来源 A + 开头一次预读，ISS-052）：网页视角检查（点开始前）→ 开始翻译 → 浮窗出现“正在准备字幕…”→ 字幕同步中、真实译文 →
//   统计开始说话时已是译文（按每句开始后 0.8 秒内浮窗是否已是这句的译文）→ 来源 a / b / c 的声音包 → 拖到 2 分钟后（没处理过）多久出字幕 →
//   回退到看过的地方不再调用 → 停止 → 网页视角检查（功能恢复原版）。
// X（来源 B）：面板认出视频（去掉 XHR 改写后核对，Q1）→ 开始翻译 → 预读（正在准备字幕…）→ 字幕同步中、真实译文 → 来源 b 的声音包 → 停止。
// 被平台限制时停止本轮，记为“受平台限制·未测”，不重试。结果写入 docs/m2/S2b/evidence/real/smoke.json。
import { chromium } from '@playwright/test';
import { AccessGuard, GuardStop, launchArgs, PlatformLimited, STATUS, statusOf } from './guard.mjs';
import { firstAppearance } from './s2b_overlay_metric.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EXT_DIR = path.join(ROOT, 'apps/extension/dist');
const OUT = path.join(ROOT, process.env.VCO_OUT ?? 'docs/m2/S2b/evidence/real');
const PROFILE = process.env.VCO_TEST_PROFILE ?? path.join(os.homedir(), '.vco-test-profile/m2');
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco';
const EMAIL = 'f07-real@example.com';
fs.mkdirSync(OUT, { recursive: true });
const sql = (q) => execFileSync('psql', [DB, '-At', '-F', '\t', '-c', q], { encoding: 'utf8' }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const owner = `(select id from users where email='${EMAIL}')`;

const args = process.argv.slice(2);
const urls = { youtube: [], x: [] };
const targets = new Map(); // 网址 → 目标语言（不填为面板默认的简体中文）
for (let i = 0; i < args.length; i += 2) {
  if (args[i] === '--yt' || args[i] === '--yt-en') urls.youtube.push(args[i + 1]);
  else if (args[i] === '--x' || args[i] === '--x-en') urls.x.push(args[i + 1]);
  if (args[i].endsWith('-en')) targets.set(args[i + 1], 'en'); // 中文视频：翻成英文（用户 2026-10-12）
}

// 浮窗取样（独立审查重要 3 后改进）：第一次找到浮窗外壳后记住，之后直接读，不再每次读整个页面；浮窗内容与播放时间在同一次读取里拿到
const hostCache = new WeakMap();
async function findHost(cdp) {
  const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const find = (n) => {
    if (n.shadowRoots?.[0] && JSON.stringify(n.shadowRoots[0]).includes('"drag-handle"')) return n;
    for (const c of [...(n.children ?? []), ...(n.shadowRoots ?? [])]) { const f = find(c); if (f) return f; }
    return null;
  };
  const host = find(root);
  if (!host?.shadowRoots?.[0]) return null;
  return (await cdp.send('DOM.resolveNode', { backendNodeId: host.shadowRoots[0].backendNodeId })).object.objectId;
}
async function overlay(cdp) {
  for (let attempt = 0; attempt < 2; attempt++) {
    let id = hostCache.get(cdp);
    if (!id) {
      id = await findHost(cdp);
      if (!id) return { present: false };
      hostCache.set(cdp, id);
    }
    try {
      const { result } = await cdp.send('Runtime.callFunctionOn', { objectId: id, returnByValue: true, functionDeclaration: `function () {
        if (!this.host || !this.host.isConnected) return null;
        const q = (s) => this.querySelector(s); const box = q('.overlay'); const tgt = q('.target');
        const cur = (el) => { const c = el.querySelector('.seg.cur'); return c ? c.textContent : el.textContent; };
        const v = document.querySelector('#movie_player video') ?? document.querySelector('[data-testid="videoPlayer"] video') ?? document.querySelector('video');
        const src = q('.source'); const cv = q('.cover');
        let lit = 0; if (cv && !cv.hidden) try { const c = cv.querySelector('canvas'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; for (let i = 0; i < d.length; i += 4000) if (d[i] + d[i + 1] + d[i + 2] > 30) lit++; } catch { lit = -1; }
        return { cover: !!cv && !cv.hidden, coverDark: !!cv && cv.classList.contains('dark'), coverLit: lit, coverText: cv ? cv.textContent : '', present: true, visible: !box.hidden, status: q('.drag-handle .status').textContent, sim: q('.drag-handle .sim').hidden ? '' : q('.drag-handle .sim').textContent,
          target: cur(tgt), source: src.hidden ? null : cur(src), marked: !!tgt.querySelector('mark:not([hidden])'), footer: q('.overlay-footer').textContent, t: v ? Math.round(v.currentTime * 1000) : -1, rate: v ? v.playbackRate : 1, now: Date.now(), ad: !!document.querySelector('#movie_player.ad-showing') };
      }` });
      if (result.value) return result.value;
    } catch {
      /* 浮窗外壳已换：重新找 */
    }
    hostCache.delete(cdp);
  }
  return { present: false };
}
async function waitFor(fn, pred, ms) { const t0 = Date.now(); let v = await fn(); while (!pred(v) && Date.now() - t0 < ms) { await sleep(400); v = await fn(); } return { ok: pred(v), value: v }; }

async function openPanel(ctx, sw, page) {
  const popupP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('popup.html'), timeout: 10000 });
  await page.bringToFront();
  await sw.evaluate(() => chrome.windows.create({ url: chrome.runtime.getURL('popup.html'), type: 'popup', width: 380, height: 900, focused: false }));
  const popup = await popupP;
  await popup.waitForLoadState();
  return popup;
}

class SkipSeek extends Error {}
const VIDEO = { youtube: '#movie_player video', x: '[data-testid="videoPlayer"] video' };
const videoTime = (page, site) => page.evaluate((sel) => { const v = document.querySelector(sel) ?? document.querySelector('video'); return v ? Math.round(v.currentTime * 1000) : -1; }, VIDEO[site]);
const play = (page, site) => page.evaluate((sel) => (document.querySelector(sel) ?? document.querySelector('video'))?.play().then(() => true, () => false), VIDEO[site]);
const seek = (page, site, ms) => page.evaluate(([sel, t]) => { const v = document.querySelector(sel) ?? document.querySelector('video'); if (v) v.currentTime = t / 1000; }, [VIDEO[site], ms]);
const pause = (page, site) => page.evaluate((sel) => (document.querySelector(sel) ?? document.querySelector('video'))?.pause(), VIDEO[site]);
const eye = (page) => page.evaluate(() => {
  const native = (f) => /\[native code\]/.test(Function.prototype.toString.call(f));
  return { globals: Object.getOwnPropertyNames(window).filter((k) => /vco/i.test(k)), fetchNative: native(window.fetch), xhrOpenNative: native(XMLHttpRequest.prototype.open), appendNative: native(SourceBuffer.prototype.appendBuffer), addSbNative: native(MediaSource.prototype.addSourceBuffer), extUrls: performance.getEntriesByType('resource').map((e) => e.name).filter((n) => n.startsWith('chrome-extension://')).length };
});
const usage = (jobId) => Number(sql(`select count(*) from usage_records where job_id='${jobId}' and operation in ('asr','translate')`));
const active = (jobId) => Number(sql(`select (select count(*) from work_items where job_id='${jobId}' and status in ('queued','leased')) + (select count(*) from job_chunks where job_id='${jobId}' and stage='received')`));
const bySource = (jobId) => Object.fromEntries(sql(`select coalesce(source,'c'), count(*) from job_chunks where job_id='${jobId}' group by 1`).split('\n').filter(Boolean).map((l) => { const [s, n] = l.split('\t'); return [s, Number(n)]; }));
let TARGET = 'zh-Hans';
/** 浮窗显示的是译文（目标语言为英文时看英文字母，否则看中文字） */
const zh = (o) => o.visible && o.sim === '' && (TARGET === 'en' ? /[A-Za-z]{2,}/.test(o.target ?? '') && !/[一-鿿]/.test(o.target ?? '') : /[一-鿿]/.test(o.target ?? ''));

/** 一段时间内浮窗的取样：视频时间、是否已是译文、状态行、底注、预读盖板（PLAN-004-v3-S2b-cover；第一次看到盖板时截图） */
const coverShot = new Set(); // 每个网站第一次看到盖板时各截一张
async function sample(page, site, cdp, ms) {
  const out = [];
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const o = await overlay(cdp);
    out.push({ t: o.t ?? (await videoTime(page, site)), rate: o.rate ?? 1, now: o.now ?? Date.now(), ad: !!o.ad, source: o.source ?? null, zh: zh(o), target: o.target ?? '', status: o.status ?? '', footer: (o.footer ?? '').replace(/\d\d:\d\d.*$/, ''), cover: !!o.cover, coverDark: !!o.coverDark, coverLit: o.coverLit ?? 0, coverText: o.coverText ?? '' });
    if (o.cover && !coverShot.has(site)) {
      coverShot.add(site);
      await page.screenshot({ path: path.join(OUT, `${site}-cover.png`) }).catch(() => undefined);
    }
    await sleep(250);
  }
  return out;
}

/** 盖板统计：出现次数（= 预读次数）、快放（倍速 > 1）的取样里有几次没被盖住、画面 / 深色、文字 */
function coverStats(samples) {
  let shows = 0;
  for (let i = 0; i < samples.length; i++) if (samples[i].cover && !(i > 0 && samples[i - 1].cover)) shows++;
  const fast = samples.filter((x) => x.rate > 1);
  const on = samples.filter((x) => x.cover);
  return { shows, fastSamples: fast.length, fastUncovered: fast.filter((x) => !x.cover).length, coverSamples: on.length, picture: on.filter((x) => !x.coverDark && x.coverLit > 0).length, dark: on.filter((x) => x.coverDark).length, texts: [...new Set(on.map((x) => x.coverText))] };
}

/** 开始说话时已是译文（按浮窗实际显示，Plan S2b-1 口径；方法见 s2b_overlay_metric.mjs） */
function readyRatio(jobId, samples) {
  const cues = sql(`select t.start_ms, t.target_text from translated_cues t join jobs j on j.version_id=t.version_id where j.id='${jobId}' and t.finalized and t.target_text <> '' order by t.start_ms`).split('\n').filter(Boolean).map((l) => { const [s, tt] = l.split('\t'); return { start: Number(s), target: tt }; });
  const d = firstAppearance(cues, samples);
  const ok = d.filter((x) => x.ready).length;
  return { checked: d.length, ready: ok, ratio: d.length ? +(ok / d.length).toFixed(3) : null, notReady: d.filter((x) => !x.ready).slice(0, 8) };
}

async function run(site, url, guard) {
  const rec = { site, url, at: new Date().toISOString(), environment: '真实网站 + 真实服务（测试账户 f07-real：识别与翻译按其配置；S2b 插件）', checks: {} };
  const ok = (k, v, note) => (rec.checks[k] = { ok: !!v, ...(note === undefined ? {} : { note }) });
  fs.rmSync(path.join(PROFILE, 'Default', 'Service Worker'), { recursive: true, force: true });
  const ctx = await chromium.launchPersistentContext(PROFILE, { channel: 'chromium', headless: false, locale: 'zh-CN', viewport: { width: 1280, height: 860 }, args: launchArgs(EXT_DIR, site === 'youtube' ? { smoke: 'youtube' } : {}) });
  let jobId = '';
  try {
    const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
    await sw.evaluate(() => chrome.storage.session.remove(['jobs', 'saved', 'captures']));
    const page = await ctx.newPage();
    await guard.open(page, url);
    await sleep(7000);
    await guard.check(page, site);
    await page.locator(VIDEO[site]).first().click({ timeout: 15000 }).catch(() => undefined);
    await sleep(800);
    await play(page, site);
    await sleep(2000);
    // 片头广告：等广告播完再开始（第 7 轮 YouTube 整段测试窗口都是 81 秒的片头广告，插件按设计广告期间不录音，测不到任何东西）
    if (site === 'youtube') {
      const adT0 = Date.now();
      const ad = await waitFor(() => page.evaluate(() => !!document.querySelector('#movie_player.ad-showing')), (x) => !x, 150_000);
      rec.preroll_ad_wait_s = +((Date.now() - adT0) / 1000).toFixed(1);
      if (!ad.ok) throw new Error('片头广告 150 秒内没有结束');
      await play(page, site);
      await sleep(1500);
    }
    rec.video_before = await page.evaluate((sel) => { const v = document.querySelector(sel) ?? document.querySelector('video'); return v && { muted: v.muted, volume: v.volume }; }, VIDEO[site]);
    rec.eye_before = await eye(page);
    ok('eyeBefore', rec.eye_before.globals.length === 0 && rec.eye_before.xhrOpenNative && rec.eye_before.appendNative && rec.eye_before.addSbNative && rec.eye_before.extUrls === 0 && (site === 'x' || rec.eye_before.fetchNative), JSON.stringify(rec.eye_before));
    const cdp = await ctx.newCDPSession(page);
    const popup = await openPanel(ctx, sw, page);
    ok('realModeNoBanner', (await popup.locator('.sim-banner').count()) === 0);
    const pathOk = await popup.locator('.source-step').filter({ hasText: '视频声音 → 识别 → 翻译' }).waitFor({ timeout: 30000 }).then(() => true, () => false);
    const panel = (await popup.locator('.ext-body').innerText().catch(() => '')).replace(/\n+/g, ' | ');
    ok('recognizedAudioPath', pathOk, panel.slice(0, 240));
    if (!pathOk) {
      if (/没能识别|没有找到视频|unrecognized/.test(panel)) rec.platformLimited = `面板没有认出视频：${panel.slice(0, 120)}`;
      throw new Error('面板没有给出录视频声音的方式（可能有人工字幕或没认出视频）');
    }
    ok('noStartModes', (await popup.locator('.start-mode').count()) === 0);
    TARGET = targets.get(url) ?? 'zh-Hans';
    rec.target_language = TARGET;
    if (TARGET !== 'zh-Hans') await popup.selectOption('#target-language', TARGET);
    const t0 = Date.now();
    await popup.getByRole('button', { name: '开始翻译' }).click();
    jobId = (await waitFor(async () => sql(`select id from jobs where owner_id=${owner} and created_at > now() - interval '1 minute' order by created_at desc limit 1`), (s) => !!s, 15000)).value;
    rec.job_id = jobId;
    // 真实使用时面板点完就收起、视频页在前面；测试的面板是单独的窗口，会挡住视频页（浏览器会认为页面不可见，预读按设计只在可见时进行）
    await page.bringToFront();
    rec.visibility_after_start = await page.evaluate(() => document.visibilityState);
    // 开头：正在准备字幕 → 字幕同步中、真实译文
    const s1 = await sample(page, site, cdp, 50_000);
    rec.start_statuses = [...new Set(s1.map((x) => x.status))];
    rec.start_footers = [...new Set(s1.map((x) => x.footer))];
    const firstZh = s1.findIndex((x) => x.zh);
    rec.first_subtitle_s = firstZh >= 0 ? +(firstZh * 0.25 + 0).toFixed(1) : null;
    ok('preparingShown', rec.start_statuses.includes('正在准备字幕…'), rec.start_statuses.join(' / '));
    ok('syncFooter', rec.start_footers.includes('字幕同步中'), rec.start_footers.join(' / '));
    ok('realSubtitle', firstZh >= 0, s1.find((x) => x.zh)?.target?.slice(0, 60));
    await page.screenshot({ path: path.join(OUT, `${site}-sync.png`) });
    rec.eye_running = await eye(page);
    const s2 = [...s1, ...(await sample(page, site, cdp, 40_000))];
    rec.ready_browser_sampling = readyRatio(jobId, s2);
    rec.cover_start = coverStats(s2);
    ok('coverDuringPrefetch', rec.cover_start.shows >= 1 && rec.cover_start.fastUncovered <= 1 && rec.cover_start.texts.every((t) => t === '正在准备字幕…' || t === 'Preparing subtitles…'), `${JSON.stringify(rec.cover_start)}（快放取样里没被盖住的允许 1 次：盖上 / 揭开那一刻的取样）`);
    if (site === 'youtube') ok('youtubeOnePrefetchAtStart', rec.cover_start.shows === 1, `开始后 90 秒内预读 ${rec.cover_start.shows} 次`); // 按浮窗实际显示（Plan S2b-1 口径）：第 4 轮起浮窗内容与播放时间在同一次读取里拿到
    rec.sample_interval_ms = s2.length > 1 ? Math.round(90_000 / s2.length) : null;
    rec.sources = bySource(jobId);
    ok('aheadSources', site === 'youtube' ? (rec.sources.a ?? 0) > 0 && (rec.sources.b ?? 0) > 0 : (rec.sources.b ?? 0) > 0, JSON.stringify(rec.sources));
    if (site === 'youtube') try {
      // 拖到没处理过的地方（2 分钟后；视频不够长时拖到片尾前 20 秒以内，仍要在已处理部分之后 30 秒以上，否则这项不适用）
      const nowMs = await videoTime(page, site);
      const durMs = await page.evaluate((sel) => Math.round(((document.querySelector(sel) ?? document.querySelector('video'))?.duration ?? 0) * 1000), VIDEO[site]);
      const target = Math.min(nowMs + 120_000, durMs - 20_000);
      rec.seek_target_ms = target;
      if (!(target > nowMs + 30_000)) {
        rec.checks.seekNewPosition = { ok: true, note: `不适用：视频 ${durMs} 毫秒，当前 ${nowMs} 毫秒，往后没有足够的未处理部分` };
        throw new SkipSeek();
      }
      await seek(page, site, target);
      await play(page, site);
      const t1 = Date.now();
      const nw = await waitFor(async () => Number(sql(`select count(*) from translated_cues t join jobs j on j.version_id=t.version_id where j.id='${jobId}' and t.finalized and t.target_text <> '' and t.start_ms >= ${target - 2000}`)), (n) => n > 0, 45000);
      rec.seek_new_position_first_subtitle_s = nw.ok ? +((Date.now() - t1) / 1000).toFixed(1) : null;
      ok('seekNewPosition', nw.ok, `拖动后 ${rec.seek_new_position_first_subtitle_s ?? '45 秒内没有'} 秒出现新位置的译文`);
      const s3 = await sample(page, site, cdp, 15_000);
      await page.screenshot({ path: path.join(OUT, `${site}-after-seek.png`) });
      rec.cover_after_seek = coverStats(s3);
      // 回退到看过的地方：先暂停等手上的处理做完，再重看约 12 秒，不应有新的调用
      await pause(page, site);
      await waitFor(async () => Number(sql(`select count(*) from work_items where job_id='${jobId}' and status in ('queued','leased')`)), (n) => n === 0, 60000);
      await sleep(4000);
      const before = usage(jobId);
      await seek(page, site, 20_000);
      await play(page, site);
      const back = await waitFor(() => overlay(cdp), zh, 8000);
      await sleep(12_000);
      await pause(page, site);
      await sleep(4000);
      const after = usage(jobId);
      ok('rewindShowsAtOnce', back.ok);
      ok('rewindNoNewCalls', after === before, `回退重看前后调用次数 ${before} → ${after}`);
    } catch (e) {
      if (!(e instanceof SkipSeek)) throw e;
    }
    // 停止任务（整段处理完已自动完成的短视频不需要停止）
    rec.status_before_stop = sql(`select status || ' ' || coalesce(capture->>'reason','-') from jobs where id='${jobId}'`);
    const reached = Number(sql(`select coalesce(max((a->>'m')::int),0) from job_chunks c, jsonb_array_elements(c.media_intervals) a where c.job_id='${jobId}'`));
    const dur = Number(sql(`select coalesce(v.duration_ms,0) from jobs j join videos v on v.id=j.video_id where j.id='${jobId}'`));
    const playedToEnd = dur > 0 && reached >= dur - 1500;
    ok('notEndedEarly', !/^failed/.test(rec.status_before_stop) && (!/ ended$/.test(rec.status_before_stop) || playedToEnd), `${rec.status_before_stop}；录到 ${reached} / 视频 ${dur} 毫秒`);
    if (/^(created|probing|awaiting_capture|running|waiting_input|blocked_configuration) /.test(rec.status_before_stop)) { // 第 7 轮：停在“等待声音”的任务没停，占着名额，下一个网站开始不了
      await popup.reload();
      await popup.getByRole('button', { name: '停止任务' }).click({ timeout: 15000 });
      await popup.getByRole('button', { name: '停止并保留字幕' }).click();
      const stopped = await waitFor(async () => sql(`select status from jobs where id='${jobId}'`), (s) => s === 'cancelled', 15000);
      ok('stopped', stopped.ok, stopped.value);
    }
    await sleep(3000);
    rec.eye_after = await eye(page);
    ok('eyeAfter', rec.eye_after.globals.length === 0 && rec.eye_after.xhrOpenNative && rec.eye_after.appendNative && rec.eye_after.addSbNative && (site === 'x' || rec.eye_after.fetchNative), JSON.stringify(rec.eye_after));
    rec.video_after = await page.evaluate((sel) => { const v = document.querySelector(sel) ?? document.querySelector('video'); return v && { muted: v.muted, rate: v.playbackRate, pitch: v.preservesPitch }; }, VIDEO[site]);
    ok('videoRestored', rec.video_after && rec.video_after.rate === 1 && rec.video_after.pitch === true && rec.video_after.muted === rec.video_before?.muted, `开始前 ${JSON.stringify(rec.video_before)}，结束后 ${JSON.stringify(rec.video_after)}`);
    await popup.close().catch(() => undefined);
  } catch (err) {
    rec.error = String(err).slice(0, 300);
    if (err instanceof PlatformLimited) rec.platformLimited = err.signal;
    if (err instanceof GuardStop) rec.guardStop = err.message;
  }
  await ctx.close();
  // 保险：中途出错时任务可能还占着名额（每个账户同时只能有一个任务），按“停止任务”结束它，免得下一个网站开始不了
  if (jobId && /^(created|probing|awaiting_capture|running|waiting_input|blocked_configuration)$/.test(sql(`select status from jobs where id='${jobId}'`))) {
    execFileSync(path.join(ROOT, 'services/backend/.venv/bin/python'), ['-c', `from vco.db import session_scope\nfrom vco.app.jobs import cancel_job\nfrom sqlalchemy import text\nwith session_scope() as db:\n    cancel_job(db, db.execute(text("select id from users where email='${EMAIL}'")).scalar(), '${jobId}')`], { cwd: path.join(ROOT, 'services/backend') });
    rec.cancelled_by_script = true;
  }
  if (jobId) {
    try {
      rec.ready = JSON.parse(execFileSync('python3', [path.join(ROOT, 'tests/real/s2b_smoke_ready.py'), sql(`select v.platform_video_id from jobs j join videos v on v.id=j.video_id where j.id='${jobId}'`)], { encoding: 'utf8' }).trim());
      rec.checks.readyAtSpeech = { ok: rec.ready.ratio !== null && rec.ready.ratio >= 0.9, note: `${rec.ready.ready}/${rec.ready.checked}（按后台记录：定稿时刻不晚于播放到这句开头）` };
    } catch (e) {
      rec.checks.readyAtSpeech = { ok: false, note: String(e).slice(0, 120) };
    }
    rec.segments = sql(`select status, count(*) from asr_segments where job_id='${jobId}' group by status`);
    rec.calls = sql(`select operation, count(*), coalesce(sum(audio_ms),0), coalesce(sum(tokens_in),0), coalesce(sum(tokens_out),0) from usage_records where job_id='${jobId}' group by operation`);
  }
  rec.result = rec.platformLimited ? STATUS.LIMITED : rec.guardStop ? STATUS.MANUAL : rec.error ? statusOf(new Error(rec.error)) : Object.values(rec.checks).every((c) => c.ok) ? STATUS.PASS : STATUS.FAIL;
  return rec;
}

const health = JSON.parse(execFileSync('curl', ['-sf', 'http://127.0.0.1:8700/api/v1/health'], { encoding: 'utf8' }));
const out = { at: new Date().toISOString(), simulated: health.simulated, runs: [] };
if (health.simulated !== false) out.error = '本机服务不是真实模型连接';
else {
  const guard = new AccessGuard({ script: 's2b_smoke' });
  for (const site of ['youtube', 'x']) for (const u of urls[site]) {
    const r = await run(site, u, guard);
    out.runs.push(r);
    if (r.platformLimited) break;
  }
}
out.results = out.error
  ? [{ name: '真实网站冒烟', result: STATUS.MANUAL, note: out.error }]
  : out.runs.map((r) => ({ name: `${r.site === 'youtube' ? 'YouTube · 来源 A + 开头预读' : 'X · 来源 B 字幕缓冲'} · ${r.url}`, result: r.result, checks: r.checks, note: r.platformLimited ?? r.guardStop ?? r.error ?? `开始说话时已是译文：按后台记录 ${r.ready?.ready}/${r.ready?.checked}，按浮窗实际显示（取样约每 ${r.sample_interval_ms} 毫秒）${r.ready_browser_sampling?.ready}/${r.ready_browser_sampling?.checked}；声音来源 ${JSON.stringify(r.sources)}${r.seek_new_position_first_subtitle_s != null ? `；拖动后 ${r.seek_new_position_first_subtitle_s} 秒出新位置字幕` : ''}` }));
fs.writeFileSync(path.join(OUT, 'smoke.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out.results, null, 1));
