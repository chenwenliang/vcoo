// F09.3 真实网站冒烟（交付前一次，手动运行；真实识别与翻译，会产生少量费用）。经 guard.mjs 打开页面并识别平台限制。
//   node tests/real/f09_3_smoke.mjs --yt <地址> --x <地址>
// 每个视频只打开一次（同一视频每天最多打开 1 次）：
// ① 面板已能找到这个视频的部分字幕（以前测试留下的）→ 直接“加载并接着生成”；否则先“开始翻译”看约 25 秒、停止（部分字幕），
//    清掉插件的浏览器会话记录（相当于关闭浏览器后再打开），再打开面板 → “找到你保存的部分字幕” → “加载并接着生成”。
// ② 接着做：先拖到已有字幕的地方（立即显示译文、约 12 秒不新增识别），再拖到还没有字幕的地方（新字幕生成、写进同一份），停止。
// ③ 后台核对：接着做的任务为“补齐”、同一份字幕；这次送识别的段不在原来已识别的时间里；没有重复的句子。
// AutomationControlled 只用于 YouTube 冒烟（用户 2026-10-10 选 C）；X 不用。
// 被平台限制时停止本轮，记为“受平台限制·未测”，不重试。结果写入 docs/m2/F09.3/evidence/real/smoke.json。
import { chromium } from '@playwright/test';
import { AccessGuard, GuardStop, launchArgs, PlatformLimited, STATUS, statusOf } from './guard.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EXT_DIR = path.join(ROOT, 'apps/extension/dist');
const OUT = path.join(ROOT, process.env.VCO_OUT ?? 'docs/m2/F09.3/evidence/real');
const PROFILE = process.env.VCO_TEST_PROFILE ?? path.join(os.homedir(), '.vco-test-profile/m2');
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco';
const EMAIL = 'f07-real@example.com';
fs.mkdirSync(OUT, { recursive: true });
const sql = (q) => execFileSync('psql', [DB, '-At', '-F', '\t', '-c', q], { encoding: 'utf8' }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const owner = `(select id from users where email='${EMAIL}')`;

const args = process.argv.slice(2);
const urls = { youtube: [], x: [] };
const targets = new Map(); // 网址 → 目标语言（测试账户在这个视频上已有简体中文的完整字幕时换一种语言，才会从“开始翻译”测起）
for (let i = 0; i < args.length; i += 2) {
  const m = /^--(yt|x)(?:-([a-z]{2}))?$/.exec(args[i]);
  if (!m) continue;
  urls[m[1] === 'yt' ? 'youtube' : 'x'].push(args[i + 1]);
  if (m[2]) targets.set(args[i + 1], m[2]);
}

async function overlay(cdp) {
  const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const find = (n) => {
    if (n.shadowRoots?.[0] && JSON.stringify(n.shadowRoots[0]).includes('"drag-handle"')) return n;
    for (const c of [...(n.children ?? []), ...(n.shadowRoots ?? [])]) { const f = find(c); if (f) return f; }
    return null;
  };
  const host = find(root);
  if (!host?.shadowRoots?.[0]) return { present: false };
  const id = (await cdp.send('DOM.resolveNode', { backendNodeId: host.shadowRoots[0].backendNodeId })).object.objectId;
  const { result } = await cdp.send('Runtime.callFunctionOn', { objectId: id, returnByValue: true, functionDeclaration: `function () {
    const q = (s) => this.querySelector(s); const box = q('.overlay'); const tgt = q('.target');
    const c = tgt.querySelector('.seg.cur');
    return { present: true, visible: !box.hidden, status: q('.drag-handle .status').textContent, sim: q('.drag-handle .sim').hidden ? '' : q('.drag-handle .sim').textContent, target: c ? c.textContent : tgt.textContent };
  }` });
  return result.value;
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

const VIDEO = { youtube: '#movie_player video', x: '[data-testid="videoPlayer"] video' };
const play = (page, site) => page.evaluate((sel) => (document.querySelector(sel) ?? document.querySelector('video'))?.play().then(() => true, () => false), VIDEO[site]);
const seek = (page, site, ms) => page.evaluate(([sel, t]) => { const v = document.querySelector(sel) ?? document.querySelector('video'); if (v) v.currentTime = t / 1000; }, [VIDEO[site], ms]);
const pause = (page, site) => page.evaluate((sel) => (document.querySelector(sel) ?? document.querySelector('video'))?.pause(), VIDEO[site]);
const duration = (page, site) => page.evaluate((sel) => Math.round(((document.querySelector(sel) ?? document.querySelector('video'))?.duration ?? 0) * 1000), VIDEO[site]);
const usage = (jobId) => Number(sql(`select count(*) from usage_records where job_id='${jobId}' and operation in ('asr','translate')`));
let TARGET = 'zh-Hans';
/** 浮窗显示的是译文：简体中文看中文字；韩文看韩文字；其他语言只要求不是模拟、有文字 */
const zh = (o) => o.visible && o.sim === '' && (TARGET === 'zh-Hans' ? /[一-鿿]/.test(o.target ?? '') : TARGET === 'ko' ? /[가-힣]/.test(o.target ?? '') : !!(o.target ?? '').trim());
const newestJob = () => sql(`select id from jobs where owner_id=${owner} order by created_at desc limit 1`);
/** 点按钮之后新建的任务（与点之前最新的那个不同） */
const newJobAfter = (prev) => waitFor(async () => { const s = newestJob(); return s && s !== prev ? s : ''; }, (s) => !!s, 20000);
const live = (jobId) => /^(created|probing|awaiting_capture|running|waiting_input|blocked_configuration)$/.test(sql(`select status from jobs where id='${jobId}'`));

/** 这份字幕已识别（或确认静音）的视频时间（合并后的区间，毫秒） */
function doneRanges(versionId) {
  const rows = sql(`select media_start_ms, media_end_ms from asr_segments where version_id='${versionId}' and status in ('done','silent') and media_start_ms is not null order by 1`).split('\n').filter(Boolean).map((l) => l.split('\t').map(Number));
  const out = [];
  for (const [a, b] of rows) {
    if (out.length && a <= out[out.length - 1][1] + 1500) out[out.length - 1][1] = Math.max(out[out.length - 1][1], b);
    else out.push([a, b]);
  }
  return out;
}

async function stopJob(popup, jobId) {
  await popup.reload();
  await popup.getByRole('button', { name: '停止任务' }).click({ timeout: 15000 });
  await popup.getByRole('button', { name: '停止并保留字幕' }).click();
  return waitFor(async () => sql(`select status from jobs where id='${jobId}'`), (s) => s === 'cancelled', 15000);
}

async function run(site, url, guard) {
  const rec = { site, url, at: new Date().toISOString(), environment: '真实网站 + 真实服务（测试账户 f07-real：识别与翻译按其配置；F09.3 插件）', checks: {} };
  const ok = (k, v, note) => (rec.checks[k] = { ok: !!v, ...(note === undefined ? {} : { note }) });
  fs.rmSync(path.join(PROFILE, 'Default', 'Service Worker'), { recursive: true, force: true });
  const ctx = await chromium.launchPersistentContext(PROFILE, { channel: 'chromium', headless: false, locale: 'zh-CN', viewport: { width: 1280, height: 860 }, args: launchArgs(EXT_DIR, site === 'youtube' ? { smoke: 'youtube' } : {}) });
  const jobs = [];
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
    if (site === 'youtube') {
      const ad = await waitFor(() => page.evaluate(() => !!document.querySelector('#movie_player.ad-showing')), (x) => !x, 150_000);
      if (!ad.ok) throw new Error('片头广告 150 秒内没有结束');
      await play(page, site);
      await sleep(1500);
    }
    const cdp = await ctx.newCDPSession(page);
    let popup = await openPanel(ctx, sw, page);
    ok('realModeNoBanner', (await popup.locator('.sim-banner').count()) === 0);
    TARGET = targets.get(url) ?? 'zh-Hans';
    rec.target_language = TARGET;
    if (TARGET !== 'zh-Hans') await popup.selectOption('#target-language', TARGET);
    let cont = popup.getByRole('button', { name: '加载并接着生成' });
    const start = popup.getByRole('button', { name: '开始翻译' });
    const first = await waitFor(async () => ((await cont.count()) ? 'continue' : (await start.isEnabled().catch(() => false)) ? 'start' : ''), (x) => !!x, 30000);
    if (!first.ok) {
      const panel = (await popup.locator('.ext-body').innerText().catch(() => '')).replace(/\n+/g, ' | ');
      if (/没能识别|没有找到视频|unrecognized/.test(panel)) rec.platformLimited = `面板没有认出视频：${panel.slice(0, 120)}`;
      throw new Error(`面板既没有“加载并接着生成”也没有可用的“开始翻译”：${panel.slice(0, 200)}`);
    }
    rec.had_saved_partial = first.value === 'continue';
    if (first.value === 'start') {
      // 第一次：看约 25 秒后停止 → 部分字幕
      const prev = newestJob();
      await start.click();
      const j1 = (await newJobAfter(prev)).value;
      if (!j1) throw new Error('点“开始翻译”后没有建任务');
      jobs.push(j1);
      rec.first_job = j1;
      rec.path = sql(`select config_snapshot->>'source_path' from jobs where id='${j1}'`);
      await page.bringToFront();
      const got = await waitFor(() => overlay(cdp), zh, 60000);
      const saved = Number(sql(`select count(*) from translated_cues t join jobs j on j.version_id=t.version_id where j.id='${j1}' and t.finalized and t.target_text <> ''`));
      ok('firstRunSubtitle', got.ok || saved > 0, got.ok ? got.value?.target?.slice(0, 60) : `浮窗取样没看到译文，后台已有 ${saved} 句译文`);
      await sleep(site === 'x' ? 2000 : 15000); // X 视频多较短：出字幕后很快停止，留下没做的部分给接着做
      if (!live(j1)) throw new Error(`第一次的任务已结束（${sql(`select status from jobs where id='${j1}'`)}），视频可能太短、整段已做完，无法测接着做`);
      const st = await stopJob(popup, j1);
      ok('firstRunStopped', st.ok, st.value);
      await waitFor(async () => sql(`select v.status from jobs j join subtitle_versions v on v.id=j.version_id where j.id='${j1}'`), (s) => s === 'partial', 60000);
      await popup.close();
      // 相当于关闭浏览器后再打开
      await sw.evaluate(() => chrome.storage.session.remove(['jobs', 'saved', 'captures']));
      popup = await openPanel(ctx, sw, page);
      if (TARGET !== 'zh-Hans') await popup.selectOption('#target-language', TARGET);
      cont = popup.getByRole('button', { name: '加载并接着生成' });
    }
    const found = await popup.getByText(/找到你保存的部分字幕/).waitFor({ timeout: 30000 }).then(() => true, () => false);
    ok('foundPartialWithContinue', found && (await cont.count()) === 1 && (await popup.getByRole('button', { name: '只加载' }).count()) === 1);
    await popup.screenshot({ path: path.join(OUT, `${site}-found-partial.png`), fullPage: true });
    // 接着做之前：这份字幕已识别的时间
    const before = rec.first_job ? sql(`select version_id from jobs where id='${rec.first_job}'`) : '';
    // 人工字幕路径：接着做之前已翻译的句子（核对接着做时不再改写）
    const translatedBefore = before ? sql(`select cue_id || '@' || updated_at from translated_cues where version_id='${before}' and finalized order by cue_id`) : '';
    // 像用户一样先回到开头再接着做：短视频在第一次停止后可能已播到结尾，播完会结束采集（第 3 轮 X 冒烟发现，脚本问题）
    await pause(page, site);
    await seek(page, site, 0);
    const prev2 = newestJob();
    await cont.click();
    const j2 = (await newJobAfter(prev2)).value;
    if (!j2) throw new Error('点“加载并接着生成”后没有建任务');
    jobs.push(j2);
    rec.continue_job = j2;
    const [mode, ver] = sql(`select mode, version_id from jobs where id='${j2}'`).split('\t');
    rec.version_id = ver;
    ok('continueSameVersion', mode === 'fill_gaps' && (!before || before === ver), `${mode} ${ver}${before ? `（第一次 ${before}）` : '（以前测试留下的部分字幕）'}`);
    const covered = doneRanges(ver);
    rec.covered_before = covered;
    await page.bringToFront();
    // 已有字幕的地方：立即显示译文，约 12 秒不新增识别
    if (covered.length) {
      const [a, b] = covered.find(([x, y]) => y - x >= 15000) ?? covered[0];
      await seek(page, site, a + 1000);
      await play(page, site);
      const shown = await waitFor(() => overlay(cdp), zh, 8000);
      ok('existingShownAtOnce', shown.ok, shown.value?.target?.slice(0, 60));
      const asr0 = Number(sql(`select count(*) from usage_records where job_id='${j2}' and operation='asr'`));
      await sleep(Math.min(12000, Math.max(3000, b - a - 2000)));
      await pause(page, site);
      const asr1 = Number(sql(`select count(*) from usage_records where job_id='${j2}' and operation='asr'`));
      // 提前拿到的声音可能来自后面没字幕的部分（在已有部分之后 30 秒内），所以按段的时间核对，见 noReRecognition
      rec.asr_calls_while_on_existing = asr1 - asr0;
    }
    // 还没有字幕的地方：拖过去，新字幕生成
    const dur = await duration(page, site);
    let gap = 5000;
    for (const [a, b] of covered) { if (gap >= a - 3000 && gap <= b) gap = b + 3000; }
    rec.gap_target_ms = gap;
    if (rec.path === 'human_caption') {
      rec.checks.gapFilled = { ok: true, note: '不适用：人工字幕路径翻译整条字幕' };
    } else if (gap < dur - 8000) {
      await seek(page, site, gap);
      await play(page, site);
      const t1 = Date.now();
      // 只数原来没有字幕的时间里新出的译文（第 3 轮发现：原来的写法把已有字幕也数进去了）
      const fresh = () => sql(`select start_ms from translated_cues where version_id='${ver}' and finalized and target_text <> '' and start_ms >= ${gap - 2000} and start_ms <= ${gap + 60000}`).split('\n').filter(Boolean).map(Number).filter((t) => !covered.some(([a, b]) => t >= a - 1500 && t <= b)).length;
      const nw = await waitFor(async () => fresh(), (n) => n > 0, 60000);
      ok('gapFilled', nw.ok, nw.ok ? `拖到 ${gap} 毫秒后 ${((Date.now() - t1) / 1000).toFixed(1)} 秒出现新字幕` : '60 秒内没有新字幕');
      await page.screenshot({ path: path.join(OUT, `${site}-continue.png`) });
      await sleep(15000);
    } else {
      rec.checks.gapFilled = { ok: true, note: `不适用：视频 ${dur} 毫秒，已有字幕到 ${gap - 3000} 毫秒` };
    }
    if (rec.path === 'human_caption') {
      // 人工字幕：等接着做的任务把剩下的翻完
      const done = await waitFor(async () => sql(`select status from jobs where id='${j2}'`), (s) => !live(j2), 300000);
      ok('humanContinueCompleted', done.value === 'completed' && sql(`select status from subtitle_versions where id='${ver}'`) === 'complete', `接着做任务 ${done.value}，字幕 ${sql(`select status from subtitle_versions where id='${ver}'`)}`);
      const after = sql(`select cue_id || '@' || updated_at from translated_cues where version_id='${ver}' and finalized and cue_id in (${translatedBefore.split('\n').filter(Boolean).map((x) => `'${x.split('@')[0]}'`).join(',') || "''"}) order by cue_id`);
      ok('humanOldNotRetranslated', !!translatedBefore && after === translatedBefore, `接着做前已翻译 ${translatedBefore.split('\n').filter(Boolean).length} 句，接着做时都没有被重新翻译`);
    }
    if (live(j2)) {
      const st = await stopJob(popup, j2);
      ok('continueStopped', st.ok, st.value);
    }
    await waitFor(async () => Number(sql(`select count(*) from work_items where job_id='${j2}' and status in ('queued','leased')`)), (n) => n === 0, 60000);
    // 这次送识别的段不在原来已识别的时间里（允许交界处 1.5 秒）
    const sent = sql(`select media_start_ms, media_end_ms from asr_segments where job_id='${j2}' and attempts >= 1 and media_start_ms is not null`).split('\n').filter(Boolean).map((l) => l.split('\t').map(Number));
    const inside = sent.filter(([a, b]) => covered.some(([x, y]) => a >= x - 1500 && b <= y + 1500));
    rec.sent_segments = sent.length;
    ok('noReRecognition', inside.length === 0, `这次送识别 ${sent.length} 段，完全落在原来已识别时间里的 ${inside.length} 段 ${JSON.stringify(inside)}`);
    const dup = Number(sql(`select count(*) from source_cues a join source_cues b on a.track_id=b.track_id and a.cue_id < b.cue_id and a.start_ms < b.end_ms and b.start_ms < a.end_ms and least(a.end_ms,b.end_ms)-greatest(a.start_ms,b.start_ms) >= 0.5*least(a.end_ms-a.start_ms,b.end_ms-b.start_ms) where a.track_id=(select source_track_id from subtitle_versions where id='${ver}')`));
    ok('noDuplicateCues', dup === 0, `重复 ${dup} 对`);
    rec.version_status = sql(`select status from subtitle_versions where id='${ver}'`);
    await popup.close().catch(() => undefined);
  } catch (err) {
    rec.error = String(err).slice(0, 300);
    if (err instanceof PlatformLimited) rec.platformLimited = err.signal;
    if (err instanceof GuardStop) rec.guardStop = err.message;
  }
  await ctx.close();
  for (const j of jobs) {
    if (live(j)) {
      execFileSync(path.join(ROOT, 'services/backend/.venv/bin/python'), ['-c', `from vco.db import session_scope\nfrom vco.app.jobs import cancel_job\nfrom sqlalchemy import text\nwith session_scope() as db:\n    cancel_job(db, db.execute(text("select id from users where email='${EMAIL}'")).scalar(), '${j}')`], { cwd: path.join(ROOT, 'services/backend') });
      rec.cancelled_by_script = true;
    }
  }
  if (jobs.length) rec.calls = sql(`select job_id, operation, count(*), coalesce(sum(audio_ms),0), coalesce(sum(tokens_in),0), coalesce(sum(tokens_out),0) from usage_records where job_id in (${jobs.map((j) => `'${j}'`).join(',')}) group by 1, 2`);
  rec.result = rec.platformLimited ? STATUS.LIMITED : rec.guardStop ? STATUS.MANUAL : rec.error ? statusOf(new Error(rec.error)) : Object.values(rec.checks).every((c) => c.ok) ? STATUS.PASS : STATUS.FAIL;
  return rec;
}

const health = JSON.parse(execFileSync('curl', ['-sf', 'http://127.0.0.1:8700/api/v1/health'], { encoding: 'utf8' }));
const out = { at: new Date().toISOString(), simulated: health.simulated, runs: [] };
if (health.simulated !== false) out.error = '本机服务不是真实模型连接';
else {
  const guard = new AccessGuard({ script: 'f09_3_smoke' });
  for (const site of ['youtube', 'x']) for (const u of urls[site]) {
    const r = await run(site, u, guard);
    out.runs.push(r);
    if (r.platformLimited) break;
  }
}
out.results = out.error
  ? [{ name: '真实网站冒烟', result: STATUS.MANUAL, note: out.error }]
  : out.runs.map((r) => ({ name: `${r.site === 'youtube' ? 'YouTube' : 'X'} · 部分字幕接着做 · ${r.url}`, result: r.result, checks: r.checks, note: r.platformLimited ?? r.guardStop ?? r.error ?? `${r.had_saved_partial ? '以前留下的部分字幕' : '先看约 25 秒停止'} → 接着做；这次送识别 ${r.sent_segments} 段；字幕 ${r.version_status}` }));
fs.writeFileSync(path.join(OUT, 'smoke.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out.results, null, 1));
