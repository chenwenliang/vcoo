// ISS-182 复现（真实网站 + 真实模型，会产生少量费用；用户 2026-11-05 同意，约 0.01 美元）。经 guard.mjs 打开页面并识别平台限制；只打开一次视频。
// 没有字幕的 X 视频（录视频声音）：跳到离结尾约 20 秒处播放，点“开始翻译”，之后每 0.25 秒记一次视频位置、是否暂停 / 播完、倍速、
// 浮窗状态与底注、任务状态，直到视频播完后再过 15 秒（最多 120 秒）；用来看“预读快放到片尾 → 回到原处后没有接着播、显示再次观看”是否复现、何时发生。
// 不判断通过 / 失败（只是诊断记录），结果记“需人工验证”并附时间线。
// 用法：VCO_OUT=<结果目录> node tests/real/iss182_repro.mjs <X 帖子地址>（可设 VCO_TARGET，默认 zh-Hans）
// VCO_FROM_START=1：从 0:00 开始看（让最后一次预读把整段处理完、任务在看的过程中完成，ISS-182 用户那次的情况），最多记 240 秒，任务结束或播完后再记 15 秒。
// 视频事件（play / pause / seeking / seeked / ended / ratechange）在页面上只读记下时刻与位置，写进结果的 events。
// ISS-182 修复后的复验（PLAN-024-v1 修订 2，审查低-5、中-2）：按事件判定（视频正常播到结尾出现播完 / 再次观看是正常的，不能当作复现）——
//   ① 8 倍速预读期间没有 ended；② 插件让视频接着播（play）后 100 毫秒内没有被暂停；③ 记下每次预读最远读到的位置与片尾前 1 秒之差（超出量，供中-2 判断）。
// VCO_DRYRUN=1：在独立测试服务（模拟模型）与本机 X 测试页上试跑脚本（只验证脚本步骤，X 测试页只有平台自动字幕、没有“再次观看”）
import { chromium } from '@playwright/test';
import { AccessGuard, classify, GuardStop, launchArgs, PlatformLimited, STATUS } from './guard.mjs';
import { routeDryX } from './dryrun.mjs';
import * as H from './helpers.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { DRY, ENV, ROOT, T, sql, sleep, waitFor, overlay, VIDEO, play, seek, duration } = H;
if (!process.env.VCO_OUT) { console.error('请设置 VCO_OUT（结果目录）'); process.exit(2); }
const OUT = path.resolve(ROOT, process.env.VCO_OUT);
fs.mkdirSync(OUT, { recursive: true });
const PROFILE = process.env.VCO_TEST_PROFILE ?? path.join(os.homedir(), '.vco-test-profile/m2');
const EMAIL = process.env.VCO_TEST_EMAIL ?? 'f07-real@example.com';
const TARGET = process.env.VCO_TARGET ?? 'zh-Hans';
const URL_ = process.argv[2];
if (!URL_) { console.error('用法：node tests/real/iss182_repro.mjs <X 帖子地址>'); process.exit(2); }
const SITE = 'x';
const FROM_START = process.env.VCO_FROM_START === '1';
const owner = H.uid(EMAIL);
const newestJob = () => sql(`select id from jobs where owner_id=${owner} order by created_at desc limit 1`);
// 找视频与 helpers.mjs onVideo 相同：找不到 X 播放器里的视频时用页面上的视频元素（第一次运行只用前者，时间线里视频状态全是空的）
const videoState = (page) => page.evaluate((sel) => { const v = document.querySelector(sel) ?? document.querySelector('video'); return v ? { t: Math.round(v.currentTime * 1000), paused: v.paused, ended: v.ended, rate: v.playbackRate } : null; }, VIDEO[SITE]);
/** 页面上有没有“再次观看”按钮（X 播完后显示；只看没有子元素的文字） */
const replayShown = (page) => page.evaluate(() => [...document.querySelectorAll('div,span,button')].some((e) => e.childElementCount === 0 && /^(再次观看|Replay|Watch again)$/.test((e.textContent ?? '').trim()))).catch(() => null);

async function main() {
  const rec = { name: 'ISS-182 复现：X 录音视频预读到片尾（真实，诊断）', url: URL_, at: new Date().toISOString(), environment: DRY ? `${ENV.name}（测试服务 + 模拟模型 + 本机 X 测试页）` : `真实网站 + 真实服务（测试账户 ${EMAIL}）`, target: TARGET, checks: {} };
  // VCO_SECOND_OPEN=1：用户同意今天再打开一次这个视频（访问规则的一次性例外）
  const guard = new AccessGuard({ script: 'iss182_repro.mjs', secondOpen: process.env.VCO_SECOND_OPEN === '1' ? [classify(URL_)?.video].filter(Boolean) : [] });
  let ctx;
  try {
    rec.health = H.health();
    if (!DRY && rec.health.simulated) throw new Error('开发服务不是真实模式（simulated=true）');
    fs.rmSync(path.join(PROFILE, 'Default', 'Service Worker'), { recursive: true, force: true });
    ctx = await chromium.launchPersistentContext(PROFILE, { channel: 'chromium', headless: false, locale: 'zh-CN', viewport: { width: 1280, height: 860 }, args: launchArgs(ENV.ext, {}) });
    if (DRY) await routeDryX(ctx);
    const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
    await sw.evaluate(() => chrome.storage.session.remove(['jobs', 'saved', 'captures']));
    const page = await ctx.newPage();
    await guard.open(page, URL_);
    await sleep(7000);
    await guard.check(page, SITE);
    await page.locator(VIDEO[SITE]).first().click({ timeout: 15000 }).catch(() => undefined);
    await sleep(800);
    await play(page, SITE);
    await sleep(2000);
    const dur = await duration(page, SITE);
    rec.duration_ms = dur;
    const from = FROM_START ? 0 : Math.max(0, dur - 20_000);
    await seek(page, SITE, from);
    await play(page, SITE);
    await sleep(1000);
    rec.start_video = await videoState(page);
    const cdp = await ctx.newCDPSession(page);
    // 只读记下视频事件（测试浏览器里、本次页面上）：任务完成那一刻插件有没有让视频接着播、播了是不是又被暂停
    await page.evaluate((sel) => {
      const v = document.querySelector(sel) ?? document.querySelector('video');
      const log = [];
      window.__iss182 = log;
      for (const ev of ['play', 'playing', 'pause', 'seeking', 'seeked', 'ended', 'ratechange', 'waiting'])
        v?.addEventListener(ev, () => log.push({ ev, at: Date.now(), t: Math.round(v.currentTime * 1000), rate: v.playbackRate, paused: v.paused }));
      // 快进（倍速 > 1）时实际读到的最远位置：逐帧记（事件是异步派发的，派发时插件已改回倍速、跳回原处，事件里的位置不可用）
      const w = window;
      w.__iss182max = 0;
      const frame = () => {
        if (v && v.playbackRate > 1) w.__iss182max = Math.max(w.__iss182max, v.currentTime * 1000);
        requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    }, VIDEO[SITE]);
    const consoleLines = [];
    page.on('console', (m) => consoleLines.length < 300 && consoleLines.push(`${new Date().toISOString()} ${m.type()} ${m.text()}`.slice(0, 300)));

    const popup = await H.openPanel(ctx, sw, page);
    const select = popup.locator('#target-language');
    const change = popup.getByRole('button', { name: T('popup.saved.change') });
    const which = (await waitFor(async () => ((await select.count()) ? 'select' : (await change.count()) ? 'change' : ''), (x) => !!x, 30000)).value;
    rec.panel_first = which || 'none';
    if (which === 'change') await change.click();
    await popup.selectOption('#target-language', TARGET);
    // 选好语言后：没有保存过 → “开始翻译”；保存过部分字幕 → “用这份，补上缺的部分”（第二次运行卡在这里：只找了“开始翻译”）
    const start = popup.getByRole('button', { name: T('popup.start'), exact: true });
    const cont = popup.getByRole('button', { name: T('popup.saved.continue') });
    const btnKind = (await waitFor(async () => ((await cont.count()) ? 'continue' : (await start.isEnabled().catch(() => false)) ? 'start' : ''), (x) => !!x, 30000)).value;
    if (!btnKind) throw new Error('面板上没有“开始翻译”也没有“用这份，补上缺的部分”');
    rec.panel = (await H.panelText(popup)).slice(0, 300);
    rec.button = btnKind;
    const prev = newestJob();
    await (btnKind === 'continue' ? cont : start).click();
    const t0 = Date.now();
    const job = await waitFor(async () => { const s = newestJob(); return s && s !== prev ? s : ''; }, (s) => !!s, 20000);
    if (!job.ok) throw new Error('点“开始翻译”后 20 秒没有新任务');
    rec.job = job.value;
    rec.source_path = sql(`select config_snapshot->>'source_path' from jobs where id='${job.value}'`);
    await page.bringToFront();

    const tl = [];
    let endedAt = null;
    let doneAt = null;
    while (Date.now() - t0 < (FROM_START ? 240_000 : 120_000)) {
      const v = await videoState(page);
      const o = await overlay(cdp);
      const st = sql(`select status from jobs where id='${job.value}'`);
      const replay = await replayShown(page);
      const s = { dt: Date.now() - t0, ...v, ot: o.t ?? null, job: st, status: o.status ?? '', footer: o.footer ?? '', replay };
      tl.push(s);
      if (endedAt === null && (v?.ended || replay)) endedAt = s.dt;
      if (doneAt === null && !/^(created|probing|running|awaiting_capture|waiting_input)$/.test(st)) doneAt = s.dt;
      if (endedAt !== null && s.dt - endedAt > 15_000) break;
      if (FROM_START && doneAt !== null && s.dt - doneAt > 15_000) break;
      await sleep(250);
    }
    rec.timeline = tl;
    rec.job_done_at_ms = doneAt;
    rec.events = ((await page.evaluate(() => window.__iss182).catch(() => null)) ?? []).map((e) => ({ ...e, dt: e.at - t0 }));
    rec.console = consoleLines.filter((l) => /vco|VCO|error/i.test(l)).slice(0, 80);
    rec.ended_or_replay_at_ms = endedAt;
    rec.last = tl[tl.length - 1];
    rec.job_final = sql(`select status || ' ' || coalesce(capture->>'reason','') from jobs where id='${job.value}'`);
    await page.screenshot({ path: path.join(OUT, 'iss182-last.png') });
    if (/^(created|probing|running|awaiting_capture|waiting_input)$/.test(sql(`select status from jobs where id='${job.value}'`))) H.cancelJob(EMAIL, job.value);
    // 按事件判定（修复后复验）
    const ev = rec.events;
    const endedInPrefetch = ev.filter((e) => e.ev === 'ended' && e.rate > 1);
    // 只看 1 倍速的播放（预读开始时插件自己 8 倍速播放后的暂停不算）；视频真的播完时的暂停不算（复核低-4）
    const quickPause = ev.filter((e, i) => e.ev === 'play' && e.rate === 1 && ev.slice(i + 1).some((n) => n.ev === 'pause' && n.at - e.at <= 100 && !(rec.duration_ms && n.t >= rec.duration_ms - 300)));
    rec.prefetch_max_t_ms = Math.round((await page.evaluate(() => window.__iss182max).catch(() => 0)) || 0) || null;
    // 只有预读真的读到片尾附近（离片尾 5 秒以内）才算超出量；否则没测到片尾，记“未测”
    rec.overshoot_ms = rec.prefetch_max_t_ms && rec.duration_ms && rec.prefetch_max_t_ms >= rec.duration_ms - 5000 ? rec.prefetch_max_t_ms - (rec.duration_ms - 1000) : null;
    rec.checks.noEndedDuringPrefetch = { ok: endedInPrefetch.length === 0, note: `8 倍速期间 ended ${endedInPrefetch.length} 次` };
    rec.checks.noQuickPauseAfterPlay = { ok: quickPause.length === 0, note: `接着播后 100 毫秒内被暂停 ${quickPause.length} 次` };
    // 取不到超出量（没读到视频长度或没有预读）：不判通过，记“未测”（复核低-4）
    if (rec.overshoot_ms === null) {
      rec.overshoot_note = `未测：预读没有读到片尾附近（最远 ${rec.prefetch_max_t_ms ?? '—'} 毫秒，视频 ${rec.duration_ms ?? '—'} 毫秒）`;
      rec.checks.reachedTail = { ok: false, note: rec.overshoot_note }; // 没测到片尾：这次不能证明修好了
    }
    else rec.checks.overshootSmall = { ok: rec.overshoot_ms <= 600, note: `预读最远 ${rec.prefetch_max_t_ms ?? '—'} 毫秒，超出片尾前 1 秒 ${rec.overshoot_ms ?? '—'} 毫秒（中-2：超过约 600 毫秒再问用户）` };
    rec.note = `来源 ${rec.source_path}；任务结束于点开始后 ${doneAt ?? '—'} 毫秒；${endedAt === null ? `${FROM_START ? 240 : 120} 秒内没有出现播完 / 再次观看` : `点开始后 ${endedAt} 毫秒出现播完 / 再次观看`}；最后：位置 ${rec.last?.t} 毫秒、${rec.last?.paused ? '暂停' : '播放'}、ended=${rec.last?.ended}、任务 ${rec.job_final}`;
  } catch (err) {
    H.recordError(rec, err, { PlatformLimited, GuardStop });
  } finally {
    await ctx?.close().catch(() => undefined);
  }
  // 有按事件的判定（从 0:00 开始的复验）时按它给结果；否则只是诊断记录，结论由人看时间线
  rec.result = rec.error || Object.keys(rec.checks).length ? H.resultOf(rec, STATUS) : STATUS.MANUAL;
  if (rec.error) rec.note = H.noteOf(rec);
  const file = path.join(OUT, `iss182-${Date.now()}.json`);
  fs.writeFileSync(file, JSON.stringify(rec, null, 2));
  console.log(rec.result, rec.note ?? '', file);
}
await main();
