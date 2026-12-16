// 真实网站闭环冒烟（M2.9 起；M4.3 回归沿用，PLAN-006-v2-M4.3；真实识别与翻译，会产生少量费用）。经 guard.mjs 打开页面并识别平台限制。
// 每个格子（cell）走“开始 → 显示 → 保存 → 再次打开”，分两次打开同一视频（当天第 2 次打开须经用户同意）：
//   第 1 次（--phase 1）：面板认出来源 → 开始翻译 →
//     人工字幕：浮窗出译文、往后 / 往回拖立即显示、任务完成、只调用翻译（A02）；
//     录音：正在准备字幕 → 字幕同步中（字幕缓冲生效、没有退回边看边出）、开始说话时已是译文（G1）、拖到没处理过的地方多久出字幕（G2）、
//       回退不再调用、停止 → 部分字幕。
//   第 2 次（--phase 2）：完整字幕 → “加载已保存字幕”，不建任务、不调用模型（A06、A22）；
//     部分字幕 → “用这份，补上缺的部分”：同一份字幕、已有部分立即显示、不重新识别已识别的时间、没字幕的地方新出字幕（F09.3），
//       再接着播到整段处理完，核对“整段算处理完”（首尾 3 秒、中间 3 秒，M4.2 用户决定；VCO_TO_END=0 时不做）。
//   探测格子 *-probe：只看面板认出的来源；认出人工字幕时按人工字幕格子继续，认出 X 平台自动字幕时按 *-xauto 格子继续（M4.11 用户决定：
//     X 有字幕视频不知道是作者字幕还是自动字幕，按实际认出的走，不多用一次打开）；认出录音时不开始翻译。
//   X 平台自动字幕格子 *-xauto：视频只有 X 自动生成的字幕，面板应认作“X 平台自动字幕 → 翻译”（ISS-085，原 *-autocap 按 ISS-082 预期为录音，已取代），
//     并用播放清单证明视频只有自动字幕；之后与人工字幕格子相同：只调用翻译、浮窗出译文、拖动立即显示、任务完成；第 2 次打开加载已保存字幕。
// 用法：node tests/real/m2_9_smoke.mjs --phase 1 --cell yt-human <地址> --cell yt-audio <地址> …（可加 --target <格子> <语言>）
// 结果：<OUT>/m2_9-<时刻>.json（每格四种结果之一，供报告证据区块）；第 1 次的字幕编号等存 <OUT>/state/state.json，全部原始记录追加到 <OUT>/state/runs.json。
// 每次运行受 guard 上限（YouTube ≤ 3、X ≤ 2），所以分几次运行。
// AutomationControlled 只用于 YouTube 冒烟（用户 2026-10-10 选 C）；X 不用。被平台限制时停止本轮，记“受平台限制·未测”，不重试。
// VCO_DRYRUN=1：在独立测试服务（模拟模型）与本机 YouTube 测试页上试跑脚本（见 helpers.mjs、dryrun.mjs），结果标“模拟·脚本试跑”。
import { chromium } from '@playwright/test';
import { AccessGuard, classify, GuardStop, launchArgs, PlatformLimited, STATUS } from './guard.mjs';
import { firstAppearance } from './s2b_overlay_metric.mjs';
import { routeDryX, routeDryYoutube } from './dryrun.mjs';
import * as H from './helpers.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { DRY, ENV, ROOT, T, Tprefix, sql, sleep, waitFor, overlay, VIDEO, videoTime, play, seek, pause, duration } = H;

/** 第 1 次打开选目标语言。面板先显示“已保存的字幕”（自己存过、或已加载别人共享 / 平台公共的另一种语言）时没有目标语言框，
 *  先点“换个语言或重新生成”再选（M4.6 T4：AndrewDai、kihxymNve0c 已有中文字幕时脚本找不到选择框） */
async function chooseTarget(popup, target, rec) {
  const select = popup.locator('#target-language');
  const change = popup.getByRole('button', { name: T('popup.saved.change') });
  const which = (await waitFor(async () => ((await select.count()) ? 'select' : (await change.count()) ? 'change' : ''), (x) => !!x, 30000)).value;
  rec.targetStep = which || 'none';
  if (!which) {
    // 两样都没等到：记下面板当时显示什么再报错（M4.6 T4 第 2 次运行没截图、查不出原因）
    await popup.screenshot({ path: path.join(OUT, `${rec.cell}-p1-no-target.png`), fullPage: true }).catch(() => undefined);
    rec.no_target_panel = (await H.panelText(popup).catch(() => '')).slice(0, 600);
  }
  if (which === 'change') {
    rec.savedShownFirst = true;
    await change.click();
  }
  await popup.selectOption('#target-language', target);
}
// 结果目录必须指定（M4.3 格子 1 漏设、覆盖了 M2.9 的截图；独立审查低 6）
if (!process.env.VCO_OUT) { console.error('请设置 VCO_OUT（结果目录），例如 VCO_OUT=docs/m4/M4.3/evidence/real'); process.exit(2); }
const OUT = path.resolve(ROOT, process.env.VCO_OUT);
const PROFILE = process.env.VCO_TEST_PROFILE ?? path.join(os.homedir(), '.vco-test-profile/m2');
const EMAIL = process.env.VCO_TEST_EMAIL ?? 'f07-real@example.com';
// 整段算处理完的容差（2026-10-17 用户决定：开头和结尾各 3 秒以内、中间 3 秒以内的空隙都算处理完）；测试按这个决定独立再算一遍
const WHOLE_EDGE_MS = 3000;
const WHOLE_GAP_MS = 3000;
const TO_END = process.env.VCO_TO_END !== '0';
const MAX_TO_END_MS = Number(process.env.VCO_MAX_TO_END_MS ?? 10 * 60_000); // 接着播到整段处理完最多等多久
const STATE_DIR = path.join(OUT, 'state');
fs.mkdirSync(STATE_DIR, { recursive: true });
const STATE = path.join(STATE_DIR, 'state.json');
const owner = H.uid(EMAIL);

const args = process.argv.slice(2);
let PHASE = 1;
const cells = []; // { name, url }
const targetOf = new Map();
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--phase') PHASE = Number(args[++i]);
  else if (args[i] === '--cell') cells.push({ name: args[++i], url: args[++i] });
  else if (args[i] === '--target') targetOf.set(args[++i], args[++i]);
}
const state = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : {};
const kindOf = (name) => (name.endsWith('-human') ? 'human' : name.endsWith('-audio') ? 'audio' : name.endsWith('-xauto') ? 'xauto' : name.endsWith('-probe') ? 'probe' : '');

const usage = (jobId, op = null) => Number(sql(`select count(*) from usage_records where job_id='${jobId}' and operation ${op ? `= '${op}'` : "in ('asr','translate')"}`));
const ownerUsageSince = (iso) => Number(sql(`select count(*) from usage_records where owner_id=${owner} and created_at > '${iso}'`));
const ownerJobs = () => Number(sql(`select count(*) from jobs where owner_id=${owner}`));
const newestJob = () => sql(`select id from jobs where owner_id=${owner} order by created_at desc limit 1`);
const newJobAfter = (prev) => waitFor(async () => { const s = newestJob(); return s && s !== prev ? s : ''; }, (s) => !!s, 20000);
const LIVE = /^(created|probing|awaiting_capture|running|waiting_input|blocked_configuration)$/;
const live = (jobId) => LIVE.test(sql(`select status from jobs where id='${jobId}'`));
const queuedWork = (jobId) => Number(sql(`select count(*) from work_items where job_id='${jobId}' and status in ('queued','leased')`));

let TARGET = 'zh-Hans';
const isTarget = (o) => H.isTarget(o, TARGET);

async function sample(page, site, cdp, ms) {
  const out = [];
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const o = await overlay(cdp);
    out.push({ t: o.t ?? (await videoTime(page, site)), rate: o.rate ?? 1, now: o.now ?? Date.now(), ad: !!o.ad, source: o.source ?? null, zh: isTarget(o), target: o.original || o.gap ? '' : (o.target ?? ''), status: o.status ?? '', footer: o.footer ?? '' });
    await sleep(250);
  }
  return out;
}
function readyRatio(jobId, samples) {
  const cues = sql(`select t.start_ms, t.target_text from translated_cues t join jobs j on j.version_id=t.version_id where j.id='${jobId}' and t.finalized and t.target_text <> '' order by t.start_ms`).split('\n').filter(Boolean).map((l) => { const [s, tt] = l.split('\t'); return { start: Number(s), target: tt }; });
  const d = firstAppearance(cues, samples);
  const ok = d.filter((x) => x.ready).length;
  return { checked: d.length, ready: ok, ratio: d.length ? +(ok / d.length).toFixed(3) : null, notReady: d.filter((x) => !x.ready).slice(0, 8) };
}
/** 这份字幕已识别过（识别完 / 确认静音）的视频时间；“已覆盖”不算——它可能只是被一段当时还在排队的声音盖住（worker/audio.py _done_media） */
const doneSegs = (versionId) => sql(`select media_start_ms, media_end_ms from asr_segments where version_id='${versionId}' and status in ('done','silent') and media_start_ms is not null order by 1`).split('\n').filter(Boolean).map((l) => l.split('\t').map(Number));
const doneRanges = (versionId) => H.mergeRanges(doneSegs(versionId), 1500);
async function stopJob(popup, jobId, page) {
  // 面板按“当前窗口的当前标签页”找视频（sw.ts tabOf）：先把视频页放到前面再重新打开面板，与 H.openPanel 相同；
  // 否则面板窗口自己成了当前窗口，面板显示“打开一个 YouTube 或 X 视频后再点 VCO”，找不到“停止任务”（2026-11-04 D 试跑复现）
  await page.bringToFront();
  await popup.reload();
  await popup.getByRole('button', { name: T('popup.stopTask'), exact: true }).click({ timeout: 15000 });
  await popup.getByRole('button', { name: T('popup.stopConfirm'), exact: true }).click();
  return waitFor(async () => sql(`select status from jobs where id='${jobId}'`), (s) => s === 'cancelled', 15000);
}

/** X 主播放清单里一行字幕轨道的记录：语言、名称、是否带 X 自动生成标记（测试按页面原文记，用来证明所选视频的字幕类型） */
function xTrackRecord(line) {
  const name = line.match(/NAME="([^"]*)"/)?.[1] ?? '';
  const characteristics = line.match(/CHARACTERISTICS="([^"]*)"/)?.[1] ?? '';
  return { lang: line.match(/LANGUAGE="([^"]+)"/)?.[1] ?? '?', name, characteristics, auto: /auto-generated/i.test(name) || /auto-generated/.test(characteristics) };
}
const xTracks = (rec) => (rec.playlists ?? []).flatMap((p) => p.subtitles ?? []);

/** 打开页面、等片头广告、开始播放；返回 { ctx, sw, page, cdp } */
async function openVideo(site, url, guard, rec) {
  fs.rmSync(path.join(PROFILE, 'Default', 'Service Worker'), { recursive: true, force: true });
  const ctx = await chromium.launchPersistentContext(PROFILE, { channel: 'chromium', headless: false, locale: 'zh-CN', viewport: { width: 1280, height: 860 }, args: launchArgs(ENV.ext, site === 'youtube' && !DRY ? { smoke: 'youtube' } : {}) });
  try {
    if (DRY) { await routeDryYoutube(ctx); await routeDryX(ctx); }
    const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
    await sw.evaluate(() => chrome.storage.session.remove(['jobs', 'saved', 'captures']));
    const page = await ctx.newPage();
    // X：用浏览器调试通道（网页看不到）记下播放清单的下载方式与主清单里的字幕轨道（ISS-059；ISS-082 起记人工 / 自动标记）
    if (site === 'x') {
      rec.playlists = [];
      const net = await ctx.newCDPSession(page);
      await net.send('Network.enable');
      const reqs = new Map();
      net.on('Network.requestWillBeSent', (e) => { if (/\.m3u8(\?|$)/.test(e.request.url)) reqs.set(e.requestId, { url: e.request.url.replace(/\?.*$/, ''), type: e.type }); });
      net.on('Network.loadingFinished', async (e) => {
        const r = reqs.get(e.requestId);
        if (!r) return;
        try {
          const { body, base64Encoded } = await net.send('Network.getResponseBody', { requestId: e.requestId });
          const text = base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body;
          r.master = text.includes('#EXT-X-STREAM-INF');
          r.subtitles = text.split('\n').filter((l) => l.startsWith('#EXT-X-MEDIA:') && l.includes('TYPE=SUBTITLES')).map(xTrackRecord);
        } catch (err) {
          r.body_error = String(err).slice(0, 80);
        }
        rec.playlists.push(r);
      });
    }
    await guard.open(page, url);
    await sleep(7000);
    await guard.check(page, site);
    await page.locator(VIDEO[site]).first().click({ timeout: 15000 }).catch(() => undefined);
    await sleep(800);
    await play(page, site);
    await sleep(2000);
    if (site === 'youtube') {
      const adT0 = Date.now();
      const ad = await waitFor(() => page.evaluate(() => !!document.querySelector('#movie_player.ad-showing')), (x) => !x, 150_000);
      rec.preroll_ad_wait_s = +((Date.now() - adT0) / 1000).toFixed(1);
      if (!ad.ok) throw new Error('片头广告 150 秒内没有结束');
      await play(page, site);
      await sleep(1500);
    }
    rec.title = (await page.title()).slice(0, 120);
    return { ctx, sw, page, cdp: await ctx.newCDPSession(page) };
  } catch (e) {
    await ctx.close();
    throw e;
  }
}

/** 第 1 次：面板认来源 → 开始翻译 → 按来源检查 */
async function phase1(cell, site, guard) {
  const rec = { cell: cell.name, phase: 1, site, url: cell.url, at: new Date().toISOString(), environment: DRY ? `${ENV.name}（测试服务 + 模拟模型 + 本机 YouTube 测试页）` : `真实网站 + 真实服务（测试账户 ${EMAIL}）`, checks: {} };
  const ok = (k, v, note) => (rec.checks[k] = { ok: !!v, ...(note === undefined ? {} : { note }) });
  const expect = kindOf(cell.name);
  let jobId = '';
  let ctx;
  try {
    if (!expect) throw new Error(`格子名称须以 -human / -audio / -xauto / -probe 结尾：${cell.name}`);
    const o = await openVideo(site, cell.url, guard, rec);
    ctx = o.ctx;
    const { sw, page, cdp } = o;
    // 目标语言：视频说中文 / 日文时译成英文，否则译成简体中文。先看 X 字幕清单里的语言；没有时看标题——
    // 中文界面下 X 的网页标题是“X 上的 作者：“帖子正文””，要去掉这层包装（2026-10-17 AndrewDai 真实验证时误判成英文 → 英译英）
    const capLangs = xTracks(rec).map((t) => t.lang.toLowerCase());
    const titleText = site === 'x' ? rec.title.replace(/^X 上的[^：:]*[：:]\s*/, '').replace(/^.* on X: /, '') : rec.title;
    const cjk = capLangs.length ? capLangs.some((l) => /^(zh|ja)/.test(l)) : /[一-鿿぀-ヿ]/.test(titleText);
    TARGET = targetOf.get(cell.name) ?? (cjk ? 'en' : 'zh-Hans');
    rec.target_language = TARGET;
    const popup = await H.openPanel(ctx, sw, page);
    const popupLogs = [];
    popup.on('console', (m) => popupLogs.push(`${m.type()} ${m.text()}`.slice(0, 300)));
    ok('realModeNoBanner', DRY || (await popup.locator('.sim-banner').count()) === 0, DRY ? '试跑：模拟模式，不检查' : undefined);
    if (TARGET !== 'zh-Hans') await chooseTarget(popup, TARGET, rec);
    const HUMAN = T('popup.pathHuman');
    const XAUTO = T('popup.pathXAuto');
    const AUDIO = T('popup.pathAudio');
    const step = await waitFor(async () => (await popup.locator('.source-step').allInnerTexts().catch(() => [])).join(' | '), (s) => s.includes(HUMAN) || s.includes(XAUTO) || s.includes(AUDIO), 30000);
    const panel = await H.panelText(popup);
    rec.panel = panel.slice(0, 400);
    await popup.screenshot({ path: path.join(OUT, `${cell.name}-p1-panel.png`), fullPage: true });
    const kind = step.value.includes(HUMAN) ? 'human' : step.value.includes(XAUTO) ? 'xauto' : step.value.includes(AUDIO) ? 'audio' : '';
    rec.detected = kind || 'none';
    if (!kind) {
      if (panel.includes(T('popup.unrecognized')) || panel.includes(T('popup.noVideo'))) rec.noVideo = `面板没有认出视频：${panel.slice(0, 120)}`;
      // 只在“没有找到任何保存 / 共享字幕”时才显示来源一行（popup-video.tsx Ready）：视频已有字幕时不是产品失败，是选的视频不合适
      if (panel.includes(Tprefix('popup.saved.foundComplete')) || panel.includes(Tprefix('popup.saved.foundPartial')) || panel.includes(Tprefix('popup.shared.foundPartial')) || panel.includes(Tprefix('popup.shared.foundComplete'))) throw new Error(`这个视频已有保存或共享的字幕，面板不显示来源（选的视频不合适，开跑前检查应已发现）：${panel.slice(0, 160)}`);
      throw new H.ProductError(`面板没有给出来源：${panel.slice(0, 200)}`);
    }
    if (site === 'x') {
      const tracks = xTracks(rec);
      rec.x_tracks = tracks;
      if (expect === 'human') ok('creatorTrackInPlaylist', tracks.some((t) => !t.auto), `播放清单里的字幕轨道：${JSON.stringify(tracks)}（证明所选视频有创作者上传的字幕）`);
      if (expect === 'probe' && kind === 'human') ok('creatorTrackInPlaylist', tracks.some((t) => !t.auto), `播放清单里的字幕轨道：${JSON.stringify(tracks)}（证明所选视频有创作者上传的字幕）`);
      if (expect === 'probe' && kind === 'xauto') ok('onlyAutoTracksInPlaylist', tracks.length > 0 && tracks.every((t) => t.auto), `播放清单里的字幕轨道：${JSON.stringify(tracks)}（证明所选视频只有 X 自动生成的字幕）`);
      if (expect === 'xauto') ok('onlyAutoTracksInPlaylist', tracks.length > 0 && tracks.every((t) => t.auto), `播放清单里的字幕轨道：${JSON.stringify(tracks)}（证明所选视频只有 X 自动生成的字幕）`);
    }
    const want = expect === 'probe' ? kind : expect;
    const KIND_NAME = { human: '人工字幕', xauto: 'X 平台自动字幕', audio: '录视频声音' };
    ok('detectedSource', kind === want, `认出 ${KIND_NAME[kind]}；预期 ${KIND_NAME[want]}`);
    if (expect === 'probe' && kind !== 'human' && kind !== 'xauto') {
      rec.note = '探测：没有认出创作者字幕或 X 平台自动字幕，不开始翻译';
      await popup.close().catch(() => undefined);
      return rec;
    }
    if (kind !== want) throw new H.ProductError('来源与预期不同，不继续');
    const startBtn = popup.getByRole('button', { name: T('popup.start'), exact: true });
    if (!(await startBtn.isEnabled().catch(() => false))) throw new H.ProductError(`“${T('popup.start')}”不可用：${panel.slice(0, 200)}`);
    const prev = newestJob();
    await startBtn.click();
    jobId = (await newJobAfter(prev)).value;
    if (!jobId) {
      await noJobDiag(popup, popupLogs, cell, 1, rec);
      throw new H.ProductError(`点“${T('popup.start')}”后没有建任务`);
    }
    rec.job_id = jobId;
    await page.bringToFront();
    const dur = await duration(page, site);
    rec.duration_ms = dur;
    if (kind === 'human' || kind === 'xauto') {
      // 字幕翻译路径（人工字幕 / X 平台自动字幕 ISS-085）：任务记下的来源与面板一致
      const path0 = sql(`select config_snapshot->>'source_path' from jobs where id='${jobId}'`);
      ok('jobSourcePath', path0 === (kind === 'xauto' ? 'platform_auto' : 'human_caption'), `任务来源 ${path0}`);
      const got = await waitFor(() => overlay(cdp), isTarget, 90000);
      ok('subtitleShown', got.ok, got.value?.target?.slice(0, 60));
      await page.screenshot({ path: path.join(OUT, `${cell.name}-p1-sync.png`) });
      await sleep(15000);
      // 往后拖、往回拖：已翻译的字幕立即显示（人工字幕整条翻译，等任务完成后再拖）
      const done = await waitFor(async () => sql(`select status from jobs where id='${jobId}'`), (s) => !LIVE.test(s), 300000);
      rec.job_status = done.value;
      const ver = sql(`select version_id from jobs where id='${jobId}'`);
      rec.version_id = ver;
      rec.version_status = sql(`select status from subtitle_versions where id='${ver}'`);
      ok('humanCompleted', done.value === 'completed' && rec.version_status === 'complete', `任务 ${done.value}，字幕 ${rec.version_status}`);
      for (const [k, ms] of [['seekForwardShown', Math.min(dur - 15000, 90_000)], ['seekBackShown', 8000]]) {
        if (!(ms > 3000)) { ok(k, true, `不适用：视频 ${dur} 毫秒`); continue; }
        await seek(page, site, ms);
        await play(page, site);
        const first = sql(`select count(*) from translated_cues where version_id='${ver}' and finalized and target_text <> '' and start_ms <= ${ms + 6000} and end_ms >= ${ms}`);
        const shown = await waitFor(() => overlay(cdp), isTarget, 6000);
        ok(k, shown.ok || first === '0', shown.ok ? `拖到 ${ms} 毫秒：${shown.value.target.slice(0, 40)}` : `拖到 ${ms} 毫秒后 6 秒内这里没有字幕（该处 ${first} 句）`);
      }
      const asr = usage(jobId, 'asr');
      const tr = usage(jobId, 'translate');
      ok('humanOnlyTranslate', asr === 0 && tr > 0, `识别 ${asr} 次、翻译 ${tr} 次（A02：人工字幕 / X 平台自动字幕只调用翻译）`);
      if (kind === 'xauto') rec.track = sql(`select t.source_type || '|' || (t.origin_evidence->>'kind') || '|' || (t.origin_evidence->>'label') from subtitle_versions v join source_tracks t on t.id=v.source_track_id where v.id='${ver}'`);
    } else {
      const s1 = await sample(page, site, cdp, 50_000);
      rec.start_statuses = [...new Set(s1.map((x) => x.status))];
      const firstZh = s1.findIndex((x) => x.zh);
      rec.first_subtitle_s = firstZh >= 0 ? +((s1[firstZh].now - s1[0].now) / 1000).toFixed(1) : null;
      ok('preparingShown', rec.start_statuses.includes(T('overlay.preparing')), rec.start_statuses.join(' / '));
      ok('realSubtitle', firstZh >= 0, s1.find((x) => x.zh)?.target?.slice(0, 60));
      await page.screenshot({ path: path.join(OUT, `${cell.name}-p1-sync.png`) });
      const s2 = [...s1, ...(await sample(page, site, cdp, 40_000))];
      rec.ready_browser_sampling = readyRatio(jobId, s2);
      // 字幕缓冲（S2b）：浮窗底部出现过“字幕同步中”、没有退回“边看边出”；任务里记下的预读失败原因（ISS-053）
      rec.footers = [...new Set(s2.map((x) => x.footer))];
      rec.prefetch_failures = JSON.parse(sql(`select coalesce(capture->'prefetch_failures', '[]'::jsonb) from jobs where id='${jobId}'`) || '[]');
      ok('syncShown', rec.footers.includes(T('overlay.sync')), rec.footers.join(' / '));
      // 退回边看边出只看明确的提示（overlay.fallback）；“边看边出 · 字幕会稍晚”在缓冲刚开始、还没准备好时也会短暂出现（controller.ts：live.ahead 未成立），不算退回；
      // 预读失败一次后重试成功属设计内行为，失败原因只记录
      ok('noFallback', !rec.footers.includes(T('overlay.fallback')), `浮窗底部 ${rec.footers.join(' / ')}；任务记下的预读失败 ${rec.prefetch_failures.length} 次 ${JSON.stringify(rec.prefetch_failures).slice(0, 200)}`);
      // 拖到没处理过的地方（G2 后半；视频够长时）
      const nowMs = await videoTime(page, site);
      const target = Math.min(nowMs + 120_000, dur - 20_000);
      if (target > nowMs + 30_000) {
        rec.seek_target_ms = target;
        await seek(page, site, target);
        await play(page, site);
        const t1 = Date.now();
        const nw = await waitFor(async () => Number(sql(`select count(*) from translated_cues t join jobs j on j.version_id=t.version_id where j.id='${jobId}' and t.finalized and t.target_text <> '' and t.start_ms >= ${target - 2000}`)), (n) => n > 0, 45000);
        rec.seek_new_position_first_subtitle_s = nw.ok ? +((Date.now() - t1) / 1000).toFixed(1) : null;
        // 拖到的地方没人说话（之后处理的段全部判为无声）时没有译文可出，记“不适用”（M4.3 格子 2 真实运行发现，用户 2026-10-17 同意改脚本）
        const after = sql(`select status, count(*) from asr_segments where job_id='${jobId}' and media_start_ms >= ${target - 2000} group by status`);
        rec.seek_segments_after = after;
        // 之后的段全部无声、无声至少 30 秒、任务仍在进行，才算“这里没人说话”（M4.3 独立审查低 3：防止录音停住只留一两段无声时被盖住）
        const silentMs = Number(sql(`select coalesce(sum(media_end_ms - media_start_ms), 0) from asr_segments where job_id='${jobId}' and media_start_ms >= ${target - 2000} and status = 'silent'`));
        rec.seek_silent_ms = silentMs;
        const allSilent = !nw.ok && /^silent\t\d+$/.test(after) && silentMs >= 30_000 && live(jobId);
        if (allSilent) rec.checks.seekNewPosition = { ok: true, note: `不适用：拖到 ${target} 毫秒之后处理的段全部判为无声（${after.replace('\t', ' ')} 段），这里没人说话` };
        else ok('seekNewPosition', nw.ok, nw.ok ? `拖动后 ${rec.seek_new_position_first_subtitle_s} 秒出现新位置的译文` : `拖动后 45 秒内没有出现新位置的译文（之后的段：${after.replace(/\n/g, '，').replace(/\t/g, ' ')}）`);
        await sample(page, site, cdp, 12_000);
        await page.screenshot({ path: path.join(OUT, `${cell.name}-p1-after-seek.png`) });
      } else {
        rec.checks.seekNewPosition = { ok: true, note: `不适用：视频 ${dur} 毫秒，当前 ${nowMs} 毫秒，往后没有足够的未处理部分` };
      }
      // 回退到看过的地方：先暂停等手上的处理做完，再重看约 10 秒，不应有新的调用
      if (live(jobId)) {
        await pause(page, site);
        await waitFor(async () => queuedWork(jobId), (n) => n === 0, 60000);
        // 等暂停前已录的声音全部切完、识别、翻译完：连续 8 秒没有新段、没有新调用、没有排队（M4.3 独立审查低 2：原来只等排队为 0，暂停前最后一句可能还没切出）
        const snap = () => `${usage(jobId)}/${sql(`select count(*) from asr_segments where job_id='${jobId}'`)}/${queuedWork(jobId)}`;
        let last = snap();
        let since = Date.now();
        const settleT0 = Date.now();
        while (Date.now() - since < 8000 && Date.now() - settleT0 < 90_000) {
          await sleep(2000);
          const cur = snap();
          if (cur !== last || !cur.endsWith('/0')) { last = cur; since = Date.now(); }
        }
        const before = usage(jobId);
        // 回退点选在一句已定稿译文开头前 0.5 秒，且这一点已处理过（原来固定 15 秒，可能落在没人说话的地方，M4.3 格子 2 真实运行发现；
        // 只看译文开头会落到视频开头还没处理过的地方，那里补识别是正确行为，本机试跑发现；
        // 往前要有 5 秒已处理：X 拖动时播放器从稍早处给声音，离已处理部分开头太近会切进开头前的小空档，OpenAIDevs 真实运行发现）
        const limit = (await videoTime(page, site)) - 20_000;
        // 按合并后的已处理范围（done / silent，与 doneSegs 口径一致）判断，不要求单独一段就有 5 秒（第二轮独立审查低 1）
        const ver0 = sql(`select version_id from jobs where id='${jobId}'`);
        const ranges = doneRanges(ver0);
        const starts = sql(`select t.start_ms from translated_cues t join jobs j on j.version_id=t.version_id where j.id='${jobId}' and t.finalized and t.target_text <> '' and t.start_ms >= 5500 and t.start_ms <= ${Math.max(5500, limit)} order by t.start_ms`).split('\n').filter(Boolean).map(Number);
        const cueStart = starts.find((t) => ranges.some(([a, b]) => a <= t - 5000 && b >= t)) ?? -1;
        const back = cueStart >= 0 ? cueStart - 500 : Math.min(15_000, Math.max(2000, limit));
        rec.rewind_cue_start_ms = cueStart >= 0 ? cueStart : null;
        if (cueStart < 0) rec.rewind_fallback = '没有往前 5 秒已处理的句子，回退到固定位置';
        await seek(page, site, back);
        await play(page, site);
        const shown = await waitFor(() => overlay(cdp), isTarget, 8000);
        await sleep(10_000);
        await pause(page, site);
        await sleep(4000);
        const after = usage(jobId);
        ok('rewindShowsAtOnce', shown.ok, `回退到 ${back} 毫秒`);
        ok('rewindNoNewCalls', after === before, `回退重看前后调用次数 ${before} → ${after}`);
      }
      rec.status_before_stop = sql(`select status || ' ' || coalesce(capture->>'reason','-') from jobs where id='${jobId}'`);
      if (live(jobId)) {
        const st = await stopJob(popup, jobId, page);
        ok('stopped', st.ok, st.value);
      }
      const ver = sql(`select version_id from jobs where id='${jobId}'`);
      rec.version_id = ver;
      const vs = await waitFor(async () => sql(`select status from subtitle_versions where id='${ver}'`), (s) => s === 'partial' || s === 'complete', 90000);
      rec.version_status = vs.value;
      ok('savedAfterStop', vs.ok, `字幕 ${vs.value}`);
    }
    await popup.close().catch(() => undefined);
  } catch (err) {
    H.recordError(rec, err, { PlatformLimited, GuardStop });
  }
  if (ctx) await ctx.close();
  if (jobId && live(jobId)) {
    H.cancelJob(EMAIL, jobId);
    rec.cancelled_by_script = true;
  }
  if (jobId) {
    if (rec.detected === 'audio') {
      try {
        // 按后台记录重算（口径限制见 docs/m4/M4.3/script-check.md：播放位置只在处理程序发进度事件时记下，每段连续播放开头还没准备好的几句不计入）
        rec.ready = JSON.parse(execFileSync('python3', [path.join(ROOT, 'tests/real/s2b_smoke_ready.py'), sql(`select v.platform_video_id from jobs j join videos v on v.id=j.video_id where j.id='${jobId}'`)], { encoding: 'utf8', env: { ...process.env, VCO_DB: H.DB } }).trim());
        rec.checks.readyAtSpeech = H.readyAtSpeechCheck(rec.ready, rec.ready_browser_sampling);
      } catch (e) {
        rec.checks.readyAtSpeech = { ok: false, note: String(e).slice(0, 120) };
      }
      rec.segments = sql(`select status, count(*) from asr_segments where job_id='${jobId}' group by status`);
    }
    rec.calls = sql(`select operation, count(*), coalesce(sum(audio_ms),0), coalesce(sum(tokens_in),0), coalesce(sum(tokens_out),0) from usage_records where job_id='${jobId}' group by operation`);
  }
  return rec;
}

/** 接着播到整段处理完：每次跳到第一个超过容差的缺口前 2 秒播放，直到任务结束或超时 */
async function playToEnd(page, site, jobId, ver, dur, rec) {
  const t0 = Date.now();
  let jumps = 0;
  while (Date.now() - t0 < MAX_TO_END_MS && live(jobId)) {
    const { holes } = H.wholeCheck(doneSegs(ver), dur, WHOLE_EDGE_MS, WHOLE_GAP_MS);
    const cur = await videoTime(page, site);
    const hole = holes.find((h) => typeof h[0] === 'number');
    if (hole && (cur < hole[0] - 5000 || cur > hole[1])) {
      await seek(page, site, Math.max(0, hole[0] - 2000));
      jumps += 1;
    }
    await play(page, site);
    await sleep(5000);
  }
  rec.to_end = { seconds: Math.round((Date.now() - t0) / 1000), jumps, timedOut: live(jobId) };
}

/** 点了开始类按钮却没建任务时留下面板截图、面板文字与面板控制台记录（M4.3 格子 6 第 2 次没建任务、原因不明，用户 2026-10-17 同意加记录） */
async function noJobDiag(popup, logs, cell, phase, rec) {
  await sleep(3000);
  await popup.screenshot({ path: path.join(OUT, `${cell.name}-p${phase}-no-job.png`), fullPage: true }).catch(() => undefined);
  rec.no_job_panel = (await H.panelText(popup).catch(() => '')).slice(0, 600);
  rec.no_job_console = logs.slice(-20);
}

/** 第 2 次：再次打开同一视频 */
async function phase2(cell, site, guard) {
  const p1 = state[cell.name];
  const rec = { cell: cell.name, phase: 2, site, url: cell.url, at: new Date().toISOString(), environment: DRY ? `${ENV.name}（测试服务 + 模拟模型 + 本机 YouTube 测试页）` : `真实网站 + 真实服务（测试账户 ${EMAIL}）`, checks: {} };
  if (p1?.detected) rec.detected = p1.detected; // 探测格子：结果名称按第 1 次认出的来源写
  const ok = (k, v, note) => (rec.checks[k] = { ok: !!v, ...(note === undefined ? {} : { note }) });
  if (!p1?.version_id) {
    rec.guardStop = '第 1 次没有留下字幕，不做第 2 次';
    return rec;
  }
  rec.version_id = p1.version_id;
  const verStatus = sql(`select status from subtitle_versions where id='${p1.version_id}'`);
  rec.version_status_before = verStatus;
  let ctx;
  let jobId = '';
  try {
    const o = await openVideo(site, cell.url, guard, rec);
    ctx = o.ctx;
    const { sw, page, cdp } = o;
    TARGET = p1.target_language;
    const popup = await H.openPanel(ctx, sw, page);
    const popupLogs = [];
    popup.on('console', (m) => popupLogs.push(`${m.type()} ${m.text()}`.slice(0, 300)));
    if (TARGET !== 'zh-Hans') await popup.selectOption('#target-language', TARGET);
    const since = sql('select now()');
    const jobs0 = ownerJobs();
    if (verStatus === 'complete') {
      const found = await popup.getByText(Tprefix('popup.saved.foundComplete')).waitFor({ timeout: 30000 }).then(() => true, () => false);
      await popup.screenshot({ path: path.join(OUT, `${cell.name}-p2-panel.png`), fullPage: true });
      ok('foundComplete', found, (await H.panelText(popup)).slice(0, 200));
      await popup.getByRole('button', { name: T('popup.saved.load'), exact: true }).click();
      await page.bringToFront();
      await seek(page, site, 10_000);
      await play(page, site);
      const shown = await waitFor(() => overlay(cdp), (x) => x.visible && x.status === T('overlay.status.completed') && isTarget(x), 20000);
      ok('savedOverlay', shown.ok, JSON.stringify(shown.value).slice(0, 160));
      await page.screenshot({ path: path.join(OUT, `${cell.name}-p2-saved.png`) });
      await sleep(20_000);
      ok('noJobNoCalls', ownerJobs() === jobs0 && ownerUsageSince(since) === 0, `任务数 ${jobs0} → ${ownerJobs()}；模型调用 ${ownerUsageSince(since)} 次（A06、A22）`);
    } else {
      const found = await popup.getByText(Tprefix('popup.saved.foundPartial')).waitFor({ timeout: 30000 }).then(() => true, () => false);
      const cont = popup.getByRole('button', { name: T('popup.saved.continue'), exact: true });
      await popup.screenshot({ path: path.join(OUT, `${cell.name}-p2-panel.png`), fullPage: true });
      ok('foundPartialWithContinue', found && (await cont.count()) === 1 && (await popup.getByRole('button', { name: T('popup.saved.loadOnly'), exact: true }).count()) === 1, (await H.panelText(popup)).slice(0, 200));
      const covered = doneRanges(p1.version_id);
      rec.covered_before = covered;
      await pause(page, site);
      await seek(page, site, 0);
      const prev = newestJob();
      await cont.click();
      jobId = (await newJobAfter(prev)).value;
      if (!jobId) {
        await noJobDiag(popup, popupLogs, cell, 2, rec);
        throw new H.ProductError(`点“${T('popup.saved.continue')}”后没有建任务`);
      }
      rec.job_id = jobId;
      const [mode, ver] = sql(`select mode, version_id from jobs where id='${jobId}'`).split('\t');
      ok('continueSameVersion', mode === 'fill_gaps' && ver === p1.version_id, `${mode} ${ver}（第 1 次 ${p1.version_id}）`);
      await page.bringToFront();
      if (covered.length) {
        const [a] = covered.find(([x, y]) => y - x >= 15000) ?? covered[0];
        await seek(page, site, a + 1000);
        await play(page, site);
        const shown = await waitFor(() => overlay(cdp), isTarget, 8000);
        ok('existingShownAtOnce', shown.ok, shown.value?.target?.slice(0, 60));
        await sleep(10_000);
      }
      const dur = await duration(page, site);
      rec.duration_ms = dur;
      let gap = 5000;
      for (const [a, b] of covered) { if (gap >= a - 3000 && gap <= b) gap = b + 3000; }
      rec.gap_target_ms = gap;
      if (gap < dur - 8000) {
        await seek(page, site, gap);
        await play(page, site);
        const t1 = Date.now();
        const fresh = () => sql(`select start_ms from translated_cues where version_id='${ver}' and finalized and target_text <> '' and start_ms >= ${gap - 2000} and start_ms <= ${gap + 60000}`).split('\n').filter(Boolean).map(Number).filter((t) => !covered.some(([a, b]) => t >= a - 1500 && t <= b)).length;
        const nw = await waitFor(async () => fresh(), (n) => n > 0, 60000);
        ok('gapFilled', nw.ok, nw.ok ? `拖到 ${gap} 毫秒后 ${((Date.now() - t1) / 1000).toFixed(1)} 秒出现新字幕` : '60 秒内没有新字幕');
        await page.screenshot({ path: path.join(OUT, `${cell.name}-p2-continue.png`) });
        await sleep(10_000);
      } else {
        rec.checks.gapFilled = { ok: true, note: `不适用：视频 ${dur} 毫秒，已有字幕到 ${gap - 3000} 毫秒` };
      }
      // 往后拖一大段到还没处理过的地方（ISS-060：播放器早已下载好后面的声音时，拖到的地方也要出字幕）。
      // 拖到点选在此刻还没处理过的缺口里（至少 20 秒），只数拖动后新出的、不在此刻已处理范围里的句子（M4.3 独立审查中 1：原来没排除已有的句子）
      const nowMs = await videoTime(page, site);
      const doneNow = doneRanges(ver);
      const holeStart = (from) => {
        let t = from;
        for (const [a, b] of doneNow) if (t >= a - 1500 && t <= b) t = b + 2000;
        const next = doneNow.find(([a]) => a > t);
        return next && next[0] - t < 20_000 ? holeStart(next[1] + 2000) : t;
      };
      // 缺口要在视频末尾 25 秒以前、至少 20 秒长，拖到点不能落在已处理范围里；否则记“不适用”（第二轮独立审查中 1：原来截到末尾前 25 秒时可能落进已处理范围）
      const far = holeStart(nowMs + 70_000);
      const holeEnd = doneNow.find(([a]) => a > far)?.[0] ?? dur;
      const farOk = Number.isFinite(dur) && far <= dur - 25_000 && holeEnd - far >= 20_000 && !doneNow.some(([a, b]) => far >= a - 1500 && far <= b);
      if (live(jobId) && farOk && far > nowMs + 30_000) {
        rec.far_seek_ms = far;
        rec.far_seek_done_before = doneNow;
        await seek(page, site, far);
        await play(page, site);
        const t2 = Date.now();
        const freshFar = () => sql(`select start_ms from translated_cues where version_id='${ver}' and finalized and target_text <> '' and start_ms >= ${far - 2000}`).split('\n').filter(Boolean).map(Number).filter((t) => !doneNow.some(([a, b]) => t >= a - 1500 && t <= b)).length;
        const got = await waitFor(async () => freshFar(), (n) => n > 0, 45000);
        ok('farSeekSubtitles', got.ok, got.ok ? `往后拖到 ${far} 毫秒后 ${((Date.now() - t2) / 1000).toFixed(1)} 秒出现新字幕` : `往后拖到 ${far} 毫秒，45 秒内没有新字幕`);
        await page.screenshot({ path: path.join(OUT, `${cell.name}-p2-far-seek.png`) });
      } else {
        rec.checks.farSeekSubtitles = { ok: true, note: `不适用：视频 ${dur} 毫秒，当前 ${nowMs} 毫秒，往后没有至少 20 秒、在末尾 25 秒以前的未处理缺口（候选 ${far} 毫秒）` };
      }
      if (TO_END && live(jobId)) await playToEnd(page, site, jobId, ver, dur, rec);
      if (live(jobId)) {
        const st = await stopJob(popup, jobId, page);
        ok('continueStopped', st.ok, st.value);
      }
      await waitFor(async () => queuedWork(jobId), (n) => n === 0, 60000);
      await waitFor(async () => sql(`select status from jobs where id='${jobId}'`), (s) => !LIVE.test(s), 120000);
      // 不重复识别：完全落在原来已识别时间里的段数（M2.9 口径，判断用）；另记与原来已识别时间重叠的总秒数（M3.9 口径，跨边界的段见 ISS-080）
      const sent = sql(`select media_start_ms, media_end_ms from asr_segments where job_id='${jobId}' and attempts >= 1 and media_start_ms is not null`).split('\n').filter(Boolean).map((l) => l.split('\t').map(Number));
      const inside = sent.filter(([a, b]) => covered.some(([x, y]) => a >= x - 1500 && b <= y + 1500));
      rec.sent_segments = sent.length;
      rec.re_recognized_ms = H.overlapMs(sent, covered);
      ok('noReRecognition', inside.length === 0, `这次送识别 ${sent.length} 段，完全落在原来已识别时间里的 ${inside.length} 段；与原来已识别时间重叠共 ${(rec.re_recognized_ms / 1000).toFixed(1)} 秒（跨边界的段，ISS-080）`);
      rec.version_status = sql(`select status from subtitle_versions where id='${ver}'`);
      if (TO_END) {
        // 整段算处理完（M4.2 用户决定的容差）：测试按已识别时间独立算一遍，与后台给这份字幕的结果对照
        const videoDur = Number(sql(`select coalesce(v.duration_ms, 0) from subtitle_versions s join videos v on v.id=s.video_id where s.id='${ver}'`) || 0);
        const wc = H.wholeCheck(doneSegs(ver), videoDur || dur, WHOLE_EDGE_MS, WHOLE_GAP_MS);
        const badSegs = Number(sql(`select count(*) from asr_segments where version_id='${ver}' and status not in ('done','silent','covered','pending')`) || 0);
        const failedCues = Number(sql(`select coalesce((generation_metadata->>'failed_cues')::int, 0) from subtitle_versions where id='${ver}'`) || 0);
        rec.whole = { video_duration_ms: videoDur, player_duration_ms: dur, holes: wc.holes, bad_segments: badSegs, failed_cues: failedCues, version_status: rec.version_status };
        const expectComplete = wc.whole && badSegs === 0 && failedCues === 0;
        ok('reachedWhole', !rec.to_end?.timedOut && wc.whole, rec.to_end?.timedOut ? `${MAX_TO_END_MS / 60000} 分钟内没有处理完；剩下的缺口 ${JSON.stringify(wc.holes)}` : `按首尾 ${WHOLE_EDGE_MS / 1000} 秒、中间 ${WHOLE_GAP_MS / 1000} 秒算，缺口 ${JSON.stringify(wc.holes)}`);
        ok('wholeVerdictMatches', (rec.version_status === 'complete') === expectComplete, `后台：字幕 ${rec.version_status}；测试独立计算：${expectComplete ? '应为完整' : '应为部分'}（缺口 ${JSON.stringify(wc.holes)}，识别失败 / 结果不明 ${badSegs} 段，没翻译成功 ${failedCues} 句）`);
      }
    }
    await popup.close().catch(() => undefined);
  } catch (err) {
    H.recordError(rec, err, { PlatformLimited, GuardStop });
  }
  if (ctx) await ctx.close();
  if (jobId && live(jobId)) {
    H.cancelJob(EMAIL, jobId);
    rec.cancelled_by_script = true;
  }
  if (jobId) rec.calls = sql(`select operation, count(*), coalesce(sum(audio_ms),0), coalesce(sum(tokens_in),0), coalesce(sum(tokens_out),0) from usage_records where job_id='${jobId}' group by operation`);
  return rec;
}

const problem = H.envProblem();
if (problem) {
  console.error(`${problem}，不运行`);
  process.exit(2);
}
// --allow <视频> <次数>：用户逐次同意的排查例外（ISS-059：X NASA 今天最多再开 2 次 → 今天最多 3 次）
const allowToday = {};
for (let i = 0; i < args.length; i++) if (args[i] === '--allow') allowToday[args[i + 1]] = Number(args[i + 2]);
const guard = new AccessGuard({ script: `m2_9_smoke_p${PHASE}`, secondOpen: PHASE === 2 ? cells.map((c) => classify(c.url)?.video).filter(Boolean) : [], allowToday });
const runsFile = path.join(STATE_DIR, 'runs.json');
const all = fs.existsSync(runsFile) ? JSON.parse(fs.readFileSync(runsFile, 'utf8')) : { runs: [] };
const startedAt = new Date().toISOString();
const results = [];
const NAMES = { human: '有人工字幕', audio: '没有字幕（录视频声音）', xauto: '只有 X 平台自动字幕', probe: '探测有无创作者字幕' };
for (const cell of cells) {
  const site = classify(cell.url)?.site;
  const rec = PHASE === 1 ? await phase1(cell, site, guard) : await phase2(cell, site, guard);
  rec.result = H.resultOf(rec, STATUS);
  all.runs.push(rec);
  if (PHASE === 1 && rec.version_id) state[cell.name] = { url: cell.url, version_id: rec.version_id, target_language: rec.target_language, detected: rec.detected };
  fs.writeFileSync(STATE, JSON.stringify(state, null, 2));
  fs.writeFileSync(runsFile, JSON.stringify(all, null, 2));
  const bad = Object.entries(rec.checks).filter(([, c]) => !c.ok).map(([k, c]) => `${k}：${c.note ?? ''}`);
  results.push({ name: `${ENV.name} · ${PHASE === 1 ? '第 1 次打开（开始翻译）' : '第 2 次打开（再次打开）'} · ${site === 'x' ? 'X' : 'YouTube'} ${NAMES[kindOf(cell.name) === 'probe' && rec.detected && rec.detected !== 'none' ? rec.detected : kindOf(cell.name)] ?? cell.name} · ${cell.url}`, result: rec.result, note: (H.noteOf(rec) ?? bad.join('；')).slice(0, 300) || undefined, checks: rec.checks });
  console.log(JSON.stringify({ cell: rec.cell, phase: rec.phase, result: rec.result, checks: rec.checks, note: H.noteOf(rec) }, null, 1));
  if (rec.platformLimited) break;
}
fs.writeFileSync(path.join(OUT, `m2_9-p${PHASE}-${Date.now()}.json`), JSON.stringify({ at: startedAt, environment: ENV.name, phase: PHASE, results }, null, 2));
