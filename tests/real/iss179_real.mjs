// ISS-179 真实检查（PLAN-023-v3 第六节第 4 条；真实网站 + 真实模型，会产生少量费用）。经 guard.mjs 打开页面并识别平台限制；只打开一次视频。
// 在同一次打开里依次做：
//   ① 字幕缓冲开：从 0:00 播放中点“开始翻译” → 记停住时位置、“正在准备字幕…”、第一句译文到达用时（jobs.first_cue_ms，与改前 10.6–13.5 秒对照）、自动继续；
//   ② 开始阶段结束后拖到还没翻译的地方 → 不再停（只管开头）、记那里第一句译文多久到；停止任务；
//   ③ 字幕缓冲关：拖到还没翻译的地方，“用这份，补上缺的部分”接着生成 → 视频不停；停止任务；恢复开关；
//   ④ 费用：本次 ① 任务每次翻译调用的用量，与这个视频改前的任务（同一账户）对照。
// 用法：VCO_OUT=<结果目录> node tests/real/iss179_real.mjs <YouTube 地址>（可设 VCO_TARGET，默认 ja：账户已有这个视频的英文完整字幕）
// 结果：<OUT>/iss179-<时刻>.json（每项四种结果之一，供报告证据区块）。
// VCO_DRYRUN=1：在独立测试服务（模拟模型）与本机 YouTube 测试页上试跑脚本（见 helpers.mjs、dryrun.mjs），结果标“模拟·脚本试跑”。
import { chromium } from '@playwright/test';
import { AccessGuard, GuardStop, launchArgs, PlatformLimited, STATUS } from './guard.mjs';
import { routeDryYoutube } from './dryrun.mjs';
import * as H from './helpers.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { DRY, ENV, ROOT, T, sql, sleep, waitFor, overlay, VIDEO, videoTime, play, seek, duration } = H;
if (!process.env.VCO_OUT) { console.error('请设置 VCO_OUT（结果目录）'); process.exit(2); }
const OUT = path.resolve(ROOT, process.env.VCO_OUT);
fs.mkdirSync(OUT, { recursive: true });
const PROFILE = process.env.VCO_TEST_PROFILE ?? path.join(os.homedir(), '.vco-test-profile/m2');
const EMAIL = process.env.VCO_TEST_EMAIL ?? 'f07-real@example.com';
const TARGET = process.env.VCO_TARGET ?? 'ja';
const URL_ = process.argv[2];
if (!URL_) { console.error('用法：node tests/real/iss179_real.mjs <YouTube 地址>'); process.exit(2); }
const SITE = 'youtube';
const owner = H.uid(EMAIL);
const PREPARING = T('overlay.preparing');
const SLOW = T('overlay.slowResume');

const newestJob = () => sql(`select id from jobs where owner_id=${owner} order by created_at desc limit 1`);
const newJobAfter = (prev) => waitFor(async () => { const s = newestJob(); return s && s !== prev ? s : ''; }, (s) => !!s, 20000);
const paused = (page) => page.evaluate((sel) => document.querySelector(sel)?.paused ?? null, VIDEO[SITE]);
/** 这个任务的字幕版本里，视频时间 ms 附近（往后 10 秒内开始）已有译文的第一句 */
const doneNear = (jobId, ms) => sql(`select min(t.start_ms) from translated_cues t join jobs j on j.version_id=t.version_id where j.id='${jobId}' and t.finalized and t.target_text <> '' and t.end_ms > ${ms} and t.start_ms < ${ms + 10_000}`);
/** 这份字幕版本还没有译文、离 from 最近的原文行开始时间（找“还没翻译的地方”） */
function untranslatedAfter(jobId, from) {
  return Number(sql(`select min(c.start_ms) from source_cues c join subtitle_versions v on v.source_track_id=c.track_id join jobs j on j.version_id=v.id
    where j.id='${jobId}' and c.start_ms >= ${from} and not exists (select 1 from translated_cues t where t.version_id=v.id and t.cue_id=c.cue_id and t.finalized)`) || 0);
}

async function stopJob(page, sw, ctx, jobId) {
  if (!/^(created|probing|running|waiting_input|blocked_configuration)$/.test(sql(`select status from jobs where id='${jobId}'`))) return; // 已经结束（翻完了）：不用停
  await page.bringToFront();
  const popup = await H.openPanel(ctx, sw, page);
  await popup.getByRole('button', { name: T('popup.stopTask'), exact: true }).click({ timeout: 15000 });
  await popup.getByRole('button', { name: T('popup.stopConfirm'), exact: true }).click();
  await waitFor(async () => sql(`select status from jobs where id='${jobId}'`), (s) => s === 'cancelled', 15000);
  await popup.close().catch(() => undefined);
}

/** 打开面板，选目标语言（面板先显示已保存字幕时先点“换个语言或重新生成”），点 primary（开始翻译 / 补上缺的部分） */
async function startFromPanel(ctx, sw, page, rec, key) {
  const popup = await H.openPanel(ctx, sw, page);
  const select = popup.locator('#target-language');
  const change = popup.getByRole('button', { name: T('popup.saved.change') });
  const cont = popup.getByRole('button', { name: T('popup.saved.continue') });
  const start = popup.getByRole('button', { name: T('popup.start'), exact: true });
  const which = (await waitFor(async () => ((await cont.count()) ? 'continue' : (await select.count()) ? 'select' : (await change.count()) ? 'change' : ''), (x) => !!x, 30000)).value;
  rec[`${key}_panel_first`] = which || 'none';
  if (which === 'change') await change.click();
  if (which !== 'continue') {
    await popup.selectOption('#target-language', TARGET);
    await waitFor(async () => ((await cont.count()) ? 'continue' : (await start.isEnabled().catch(() => false)) ? 'start' : ''), (x) => !!x, 30000);
  }
  rec[`${key}_panel`] = (await H.panelText(popup)).slice(0, 300);
  await popup.screenshot({ path: path.join(OUT, `iss179-${key}-panel.png`), fullPage: true });
  const btn = (await cont.count()) ? cont : start;
  rec[`${key}_button`] = await btn.innerText();
  const prev = newestJob();
  await btn.click();
  const t0 = Date.now();
  const job = await newJobAfter(prev);
  if (!job.ok) throw new H.ProductError(`${key}：点了“${rec[`${key}_button`]}”后 20 秒没有新任务`);
  await popup.close().catch(() => undefined);
  return { jobId: job.value, t0 };
}

async function main() {
  const rec = { name: 'ISS-179 有字幕的视频开头等字幕（真实）', url: URL_, at: new Date().toISOString(), environment: DRY ? `${ENV.name}（测试服务 + 模拟模型 + 本机 YouTube 测试页）` : `真实网站 + 真实服务（测试账户 ${EMAIL}）`, target: TARGET, checks: {} };
  const ok = (k, v, note) => (rec.checks[k] = { ok: !!v, ...(note === undefined ? {} : { note }) });
  const guard = new AccessGuard({ script: 'iss179_real.mjs' });
  let ctx;
  let site;
  try {
    rec.health = H.health();
    if (!DRY && rec.health.simulated) throw new Error('开发服务不是真实模式（simulated=true），不做真实检查');
    fs.rmSync(path.join(PROFILE, 'Default', 'Service Worker'), { recursive: true, force: true });
    ctx = await chromium.launchPersistentContext(PROFILE, { channel: 'chromium', headless: false, locale: 'zh-CN', viewport: { width: 1280, height: 860 }, args: launchArgs(ENV.ext, DRY ? {} : { smoke: 'youtube' }) });
    if (DRY) await routeDryYoutube(ctx);
    const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
    await sw.evaluate(() => chrome.storage.session.remove(['jobs', 'saved', 'captures']));
    site = await H.siteSession(ctx);
    const prefs = await site.call('GET', '/me/preferences');
    rec.buffering_before = prefs.body?.subtitle_buffering ?? null;
    if ((await site.call('PATCH', '/me/preferences', { subtitle_buffering: true })).status !== 200) throw new Error('打开“字幕缓冲”失败');

    const page = await ctx.newPage();
    await guard.open(page, URL_);
    await sleep(7000);
    await guard.check(page, SITE);
    await page.locator(VIDEO[SITE]).first().click({ timeout: 15000 }).catch(() => undefined);
    await sleep(800);
    await play(page, SITE);
    await sleep(2000);
    const adT0 = Date.now();
    const ad = await waitFor(() => page.evaluate(() => !!document.querySelector('#movie_player.ad-showing')), (x) => !x, 150_000);
    rec.preroll_ad_wait_s = +((Date.now() - adT0) / 1000).toFixed(1);
    if (!ad.ok) throw new Error('片头广告 150 秒内没有结束');
    await seek(page, SITE, 0);
    await play(page, SITE);
    await sleep(1500);
    rec.title = (await page.title()).slice(0, 120);
    const cdp = await ctx.newCDPSession(page);
    const dur = await duration(page, SITE);
    rec.duration_ms = dur;

    // ① 字幕缓冲开：开头等字幕
    rec.start_video_ms = await videoTime(page, SITE);
    const one = await startFromPanel(ctx, sw, page, rec, 'start');
    rec.job = one.jobId;
    await page.bringToFront();
    const tl = [];
    let heldAt = null;
    let resumedAt = null;
    let firstTargetAt = null;
    let sawSlow = false;
    while (Date.now() - one.t0 < 40_000) {
      const o = await overlay(cdp);
      const p = await paused(page);
      const s = { dt: Date.now() - one.t0, t: o.t ?? -1, paused: p, status: o.status ?? '', footer: o.footer ?? '', target: o.original || o.gap ? '' : (o.target ?? '') };
      tl.push(s);
      if (heldAt === null && p && s.status === PREPARING) heldAt = s;
      if (heldAt && resumedAt === null && p === false) resumedAt = s;
      if (firstTargetAt === null && s.target && H.isTarget(o, TARGET)) firstTargetAt = s;
      if (s.footer.includes(SLOW)) sawSlow = true;
      if (resumedAt && firstTargetAt && Date.now() - one.t0 > resumedAt.dt + 3000) break;
      await sleep(250);
    }
    rec.timeline_first_40s = tl.filter((_, i) => i % 2 === 0).slice(0, 80);
    rec.held = heldAt;
    rec.resumed = resumedAt;
    rec.first_target_on_overlay = firstTargetAt;
    rec.slow_note_seen = sawSlow;
    rec.first_cue_ms = Number(sql(`select first_cue_ms from jobs where id='${one.jobId}'`) || 0) || null;
    await page.screenshot({ path: path.join(OUT, 'iss179-1-after-start.png') });
    ok('heldAtStart', !!heldAt, heldAt ? `点开始后 ${heldAt.dt} 毫秒停在 ${heldAt.t} 毫秒，“${PREPARING}”` : '没有停住（点开始时第一句可能已有译文或离第一句还远，见时间线）');
    ok('autoResumed', !!resumedAt && !sawSlow, resumedAt ? `点开始后 ${resumedAt.dt} 毫秒自动继续${sawSlow ? '（是等满 15 秒后继续）' : ''}` : '40 秒内没有继续');
    ok('firstCueRecorded', !!rec.first_cue_ms, `建好任务到第一句译文 ${rec.first_cue_ms} 毫秒（改前同类实测 10.6–13.5 秒）`);

    // ② 开始阶段结束后拖到还没翻译的地方：不停、记译文多久到
    await sleep(3000);
    const at = untranslatedAfter(one.jobId, Math.max(60_000, Math.round(dur * 0.5)));
    rec.seek_to_ms = at;
    if (at > 0) {
      await seek(page, SITE, at);
      const ts = Date.now();
      let pausedAfterSeek = false;
      const near = await waitFor(async () => {
        if ((await paused(page)) === true) pausedAfterSeek = true;
        return doneNear(one.jobId, at);
      }, (x) => !!x, 40_000, 250);
      rec.seek_cue_ms = near.ok ? Date.now() - ts : null;
      ok('noHoldAfterPhase', !pausedAfterSeek, pausedAfterSeek ? '开始阶段结束后拖动，视频被停住' : '拖动后视频没有被停住（只管开头）');
      ok('seekCueArrived', near.ok, near.ok ? `拖到 ${at} 毫秒后 ${rec.seek_cue_ms} 毫秒，那里有了译文（先翻 8 句）` : '40 秒内拖到的地方还没有译文');
    } else ok('seekCueArrived', false, '找不到还没翻译的地方');
    await stopJob(page, sw, ctx, one.jobId);

    // ③ 字幕缓冲关：接着生成也不停
    if ((await site.call('PATCH', '/me/preferences', { subtitle_buffering: false })).status !== 200) throw new Error('关闭“字幕缓冲”失败');
    const at2 = untranslatedAfter(one.jobId, Math.round(dur * 0.75));
    rec.off_seek_to_ms = at2;
    await seek(page, SITE, at2 || Math.round(dur * 0.75));
    await play(page, SITE);
    await sleep(1500);
    const two = await startFromPanel(ctx, sw, page, rec, 'off');
    rec.job_off = two.jobId;
    await page.bringToFront();
    let heldOff = false;
    for (let i = 0; i < 32; i++) {
      const o = await overlay(cdp);
      if ((await paused(page)) === true || o.status === PREPARING) heldOff = true;
      await sleep(250);
    }
    ok('bufferingOffNoHold', !heldOff, heldOff ? '字幕缓冲关闭时仍停住或显示“正在准备字幕…”' : '字幕缓冲关闭：8 秒内没有停住');
    await stopJob(page, sw, ctx, two.jobId);

    // ④ 费用：每次翻译调用的用量，与这个视频改前的任务对照
    const calls = (job) => sql(`select tokens_in, tokens_out, coalesce(cost_estimate_usd::text,''), model from usage_records where job_id='${job}' and operation='translate' order by created_at`).split('\n').filter(Boolean).map((l) => { const [a, b, c, m] = l.split('\t'); return { tokens_in: +a, tokens_out: +b, cost_usd: c ? +c : null, model: m }; });
    rec.usage_this = calls(one.jobId);
    rec.usage_off = calls(two.jobId);
    const vid = sql(`select video_id from jobs where id='${one.jobId}'`);
    const before = sql(`select id from jobs where owner_id=${owner} and video_id='${vid}' and created_at < (select created_at from jobs where id='${one.jobId}') and config_snapshot->>'source_path' in ('human_caption','platform_auto') order by created_at limit 1`);
    rec.job_before = before || null;
    rec.usage_before = before ? calls(before) : [];
    rec.first_cue_ms_before = before ? Number(sql(`select first_cue_ms from jobs where id='${before}'`) || 0) || null : null;
    const sum = (xs, k) => xs.reduce((s, x) => s + (x[k] ?? 0), 0);
    rec.usage_summary = { this_calls: rec.usage_this.length, this_in: sum(rec.usage_this, 'tokens_in'), this_out: sum(rec.usage_this, 'tokens_out'), first_call_in: rec.usage_this[0]?.tokens_in ?? null, before_calls: rec.usage_before.length, before_in: sum(rec.usage_before, 'tokens_in'), before_out: sum(rec.usage_before, 'tokens_out'), before_first_call_in: rec.usage_before[0]?.tokens_in ?? null };
    ok('usageRecorded', rec.usage_this.length > 0, `本次翻译调用 ${rec.usage_this.length} 次（停止前）；改前任务 ${rec.usage_before.length} 次（翻完整个视频）`);
    rec.note = `停在 ${heldAt?.t ?? '—'} 毫秒；第一句译文 ${rec.first_cue_ms ?? '—'} 毫秒（改前这个视频 ${rec.first_cue_ms_before ?? '—'} 毫秒）；自动继续 ${resumedAt?.dt ?? '—'} 毫秒；拖动后 ${rec.seek_cue_ms ?? '—'} 毫秒有译文；开关关闭不停：${!heldOff}`;
  } catch (err) {
    H.recordError(rec, err, { PlatformLimited, GuardStop });
  } finally {
    if (site) await site.call('PATCH', '/me/preferences', { subtitle_buffering: rec.buffering_before ?? true }).catch(() => undefined);
    await ctx?.close().catch(() => undefined);
  }
  rec.result = H.resultOf(rec, STATUS);
  if (rec.error) rec.note = H.noteOf(rec);
  const file = path.join(OUT, `iss179-${Date.now()}.json`);
  fs.writeFileSync(file, JSON.stringify(rec, null, 2));
  console.log(rec.result, rec.note ?? '', file);
}
await main();
