// PLAN-039-v1（ISS-241）交付前真实网站冒烟（Plan 第十节“真实网站冒烟”）：本机开发服务（真实模式）+ 测试浏览器资料里的测试账户 f07-real，
// 经 guard.mjs 打开 YouTube 2 个、X 1 个页面，都**加载已保存的完整字幕**：不调用模型、不建任务、不花钱。
// - YouTube A：播 40 秒逐帧记录浮窗（显示没有、高度、文字），对照这份字幕的时间看两句之间：空着不超过 1.5 秒时文字不空；截图；拉手往下拉 40。
// - YouTube B（同网站另一个视频）：看浮窗高度是不是 A 上拉的那个。Plan 写的是“刷新看是否记住”，但访问规则同一视频每天只开 1 次，
//   所以换成打开另一个视频——同样是新页面重新读本机存的高度。
// - X：专注模式（X 默认开）播 30 秒逐帧记录；拉手往下拉 30，松开后浮窗完整露出。
// 发现浮窗真被隐藏（不是缩高）时停下报告（Plan 第二节）。跑完恢复本机存的高度。
// 不用 AutomationControlled（测试规范第 8 节第 6 条）。被平台限制时停止，不重试。
//   set -a; . ~/.config/vco-m0/test-account.env; set +a; node tests/real/iss241_real.mjs <结果文件.json>
//   只补测 YouTube A（换一个视频）：VCO_ONLY=youtube-a VCO_YT_A=<网址> VCO_YT_A_FROM=<毫秒> node tests/real/iss241_real.mjs <结果文件.json>
//   只补测 YouTube A、B（X 已通过）：VCO_ONLY=youtube VCO_YT_A=<网址> VCO_YT_B=<网址> node tests/real/iss241_real.mjs <结果文件.json>
import { chromium } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AccessGuard, GuardStop, launchArgs, PlatformLimited, STATUS } from './guard.mjs';
import * as H from './helpers.mjs';

const OUT = process.argv[2];
const EMAIL = 'f07-real@example.com';
const PROFILE = process.env.VCO_TEST_PROFILE ?? path.join(os.homedir(), '.vco-test-profile/m2');
const YT_A = process.env.VCO_YT_A ?? 'https://www.youtube.com/watch?v=RcGyVTAoXEU';
const YT_B = process.env.VCO_YT_B ?? 'https://www.youtube.com/watch?v=LKiBlGDfRU8';
const X_URL = process.env.VCO_X_URL ?? 'https://x.com/i/status/2111631291825246224';
const YT_A_FROM = Number(process.env.VCO_YT_A_FROM ?? 60_000); // 从第几毫秒开始记录
const ONLY = process.env.VCO_ONLY ?? ''; // youtube-a：只补测 YouTube A（如第一次被广告占了记录时间）；youtube：只补测 YouTube A、B（X 已通过）
const HOLD_GAP_MS = 1500;
if (!OUT) throw new Error('用法：node tests/real/iss241_real.mjs <结果文件.json>');
fs.mkdirSync(path.dirname(OUT), { recursive: true });
const shot = (name) => OUT.replace(/\.json$/, `-${name}.png`);
const rec = { name: 'PLAN-039-v1 ISS-241：真实 YouTube / X 已保存字幕，浮窗高度固定、短空隙不空、拉手', env: H.ENV.name, at: new Date().toISOString(), runs: [] };
const owner = H.uid(EMAIL);
const counts = () => H.sql(`select (select count(*) from jobs where owner_id = ${owner}) || '/' || (select count(*) from usage_records where owner_id = ${owner})`);

// ---------- 浮窗（closed shadow root，开发者协议读取，只用于测试） ----------
async function rootId(cdp) {
  const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const find = (n) => {
    if (n.shadowRoots?.[0] && JSON.stringify(n.shadowRoots[0]).includes('"drag-handle"')) return n;
    for (const c of [...(n.children ?? []), ...(n.shadowRoots ?? [])]) {
      const f = find(c);
      if (f) return f;
    }
    return null;
  };
  const host = find(root);
  if (!host?.shadowRoots?.[0]) return null;
  return (await cdp.send('DOM.resolveNode', { backendNodeId: host.shadowRoots[0].backendNodeId })).object.objectId ?? null;
}
async function inOverlay(cdp, body) {
  const id = await rootId(cdp);
  if (!id) return null;
  const { result } = await cdp.send('Runtime.callFunctionOn', { objectId: id, returnByValue: true, functionDeclaration: `function () { ${body} }` });
  return result.value;
}
const box = (cdp) =>
  inOverlay(
    cdp,
    `const b = this.querySelector('.overlay'); const r = b.getBoundingClientRect(); const h = this.querySelector('.resize'); const hr = h ? h.getBoundingClientRect() : null;
     return { visible: !b.hidden, x: r.x, y: r.y, width: r.width, height: r.height, handle: hr && { x: hr.x + hr.width / 2, y: hr.y + hr.height / 2 }, handleTop: !!h && h.classList.contains('top'),
       status: this.querySelector('.drag-handle .status').textContent, target: this.querySelector('.target').textContent, vh: innerHeight };`,
  );
async function startFrames(cdp, site) {
  await inOverlay(
    cdp,
    `const sr = this; window.__f241 = []; const v = document.querySelector(${JSON.stringify(H.VIDEO[site])}) ?? document.querySelector('video');
     const tick = () => { const b = sr.querySelector('.overlay'); const r = b.getBoundingClientRect();
       window.__f241.push({ t: Math.round(v.currentTime * 1000), shown: !b.hidden, h: Math.round(r.height * 10) / 10, all: sr.querySelector('.target').textContent, paused: v.paused,
         ad: !!document.querySelector('#movie_player.ad-showing') });
       if (window.__f241.length < 20000) requestAnimationFrame(tick); };
     requestAnimationFrame(tick);`,
  );
}
const takeFrames = (page) => page.evaluate(() => window.__f241.splice(0));

/** 逐帧记录的结论：被隐藏的帧、出现过的高度、两句之间空着不超过 1.5 秒时文字空了的帧 */
function judge(frames, cues) {
  const f = frames.filter((x) => !x.ad && !x.paused);
  const hidden = f.filter((x) => !x.shown).length;
  const heights = {};
  for (const x of f) heights[x.h] = (heights[x.h] ?? 0) + 1;
  const main = Number(Object.entries(heights).sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0);
  // 两句之间的空隙（只看这一段播过的时间）；边上各留 100 毫秒（取样与对时的误差）
  const gaps = [];
  for (let i = 0; i + 1 < cues.length; i++) {
    const a = cues[i].end;
    const b = Math.max(a, ...cues.slice(0, i + 1).map((c) => c.end));
    const next = cues[i + 1].start;
    if (next > b) gaps.push({ from: b, to: next });
  }
  const emptyInShort = [];
  for (const g of gaps.filter((g) => g.to - g.from <= HOLD_GAP_MS)) {
    const bad = f.filter((x) => x.t > g.from + 100 && x.t < g.to - 100 && x.all === '');
    if (bad.length) emptyInShort.push({ gap: g, frames: bad.length });
  }
  const changes = f.filter((x, i) => i && x.h !== f[i - 1].h).length;
  const smaller = f.filter((x) => x.h < main - 0.5).length; // 比平常还矮的帧（换句时缩高）
  const shortGaps = gaps.filter((g) => g.to - g.from <= HOLD_GAP_MS && f.some((x) => x.t > g.from && x.t < g.to)).length;
  return { frames: f.length, hidden, heights, main, changes, smaller, shortGaps, emptyInShort };
}
const cuesOf = (ver, fromMs, toMs) =>
  H.sql(`select start_ms, end_ms from translated_cues where version_id = '${ver}' and end_ms > ${fromMs} and start_ms < ${toMs} order by start_ms`)
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [s, e] = l.split('\t').map(Number);
      return { start: s, end: e };
    });

async function drag(page, cdp, dy) {
  const b = await box(cdp);
  await page.mouse.move(b.handle.x, b.handle.y);
  await page.mouse.down();
  for (let i = 1; i <= 5; i++) await page.mouse.move(b.handle.x, b.handle.y + (dy * i) / 5);
  await page.mouse.up();
  await H.sleep(600);
  return { before: b, after: await box(cdp) };
}

/** 打开页面、面板找到已保存的完整字幕并加载、浮窗显示“已保存字幕” */
async function openSaved(ctx, sw, guard, page, site, url, run) {
  await guard.open(page, url);
  await H.sleep(7000);
  await guard.check(page, site);
  await page.locator(H.VIDEO[site]).first().click({ timeout: 15000 }).catch(() => undefined);
  await H.sleep(800);
  await H.pause(page, site);
  const popup = await H.openPanel(ctx, sw, page);
  const found = await popup.getByText(H.Tprefix('popup.saved.foundComplete')).first().waitFor({ timeout: 30000 }).then(() => true, () => false);
  run.panel = (await H.panelText(popup)).slice(0, 300);
  if (!found) {
    await popup.screenshot({ path: shot(`${run.key}-panel`) });
    throw new Error(`面板没有找到已保存的完整字幕：${run.panel.slice(0, 160)}`);
  }
  await popup.getByRole('button', { name: H.T('popup.saved.load') }).click();
  run.check('面板：加载已保存字幕，模型请求 0、没建任务', await popup.getByText(H.T('popup.saved.zero')).waitFor({ timeout: 20000 }).then(() => true, () => false));
  await popup.close().catch(() => undefined);
  await page.bringToFront();
  const cdp = await ctx.newCDPSession(page);
  const shown = await H.waitFor(() => box(cdp), (b) => b?.visible && b.status === H.T('overlay.status.completed'), 20000);
  run.check('浮窗显示“已保存字幕”', shown.ok, { status: shown.value?.status });
  const ver = H.sql(`select sv.id from subtitle_versions sv join videos v on v.id = sv.video_id where sv.owner_id = ${owner} and sv.status = 'complete' and v.canonical_url = '${url}' order by sv.created_at desc limit 1`);
  return { cdp, ver };
}

/** 播 ms 毫秒，逐帧记录，对照字幕时间下结论 */
const adShowing = (page) => page.evaluate(() => !!document.querySelector('#movie_player.ad-showing')).catch(() => false);
async function playAndRecord(page, cdp, site, ver, fromMs, ms, run) {
  // YouTube 广告：等它播完再记录（第一次真实检查时 40 秒里 1770 帧是广告，正片不够判断）
  if (site === 'youtube' && (await adShowing(page))) {
    await H.play(page, site);
    const gone = await H.waitFor(() => adShowing(page), (ad) => !ad, 120_000, 1000);
    run.adWaited = true;
    if (!gone.ok) throw new Error('广告 2 分钟还没播完，没有记录');
    await H.pause(page, site);
  }
  await H.seek(page, site, fromMs);
  await H.sleep(1500);
  await startFrames(cdp, site);
  await H.play(page, site);
  await H.sleep(ms / 2);
  await page.screenshot({ path: shot(`${run.key}-playing`) });
  await H.sleep(ms / 2);
  await H.pause(page, site);
  const frames = await takeFrames(page);
  fs.writeFileSync(OUT.replace(/\.json$/, `-${run.key}-frames.json`), JSON.stringify(frames));
  const played = frames.filter((x) => !x.paused && !x.ad).map((x) => x.t);
  if (played.length < 1500) throw new Error(`正片只录到 ${played.length} 帧（广告 ${frames.filter((x) => x.ad).length} 帧），不够判断；浮窗隐藏 ${frames.filter((x) => !x.shown).length} 帧、出现过的高度 ${[...new Set(frames.map((x) => x.h))].join('、')}`);
  const j = judge(frames, cuesOf(ver, Math.min(...played), Math.max(...played)));
  run.frames = j;
  if (j.hidden) throw new H.ProductError(`浮窗真被隐藏了 ${j.hidden} 帧（Plan：发现时停下告诉你）`);
  run.check(`逐帧记录 ${j.frames} 帧：浮窗一直显示`, j.frames > 300 && j.hidden === 0, { frames: j.frames });
  run.check(`换句不缩高：没有比平常（${j.main} 像素）矮的帧；出现过的高度 ${Object.keys(j.heights).join('、')}`, j.smaller === 0, { heights: j.heights, changes: j.changes });
  run.check(`两句之间空着不超过 1.5 秒的地方（${j.shortGaps} 处）文字不空`, j.shortGaps > 0 && j.emptyInShort.length === 0, { emptyInShort: j.emptyInShort });
  return j;
}

let ctx;
let heightsBefore = null;
let sw;
try {
  const h = H.health();
  if (!(h.status === 'ok' && h.simulated === false)) throw new Error(`开发服务不是真实模式或不正常：${JSON.stringify(h)}`);
  rec.health = h;
  if (fs.existsSync(path.join(PROFILE, 'SingletonLock'))) throw new Error(`测试浏览器资料正被其他浏览器使用：${PROFILE}`);
  fs.rmSync(path.join(PROFILE, 'Default', 'Service Worker'), { recursive: true, force: true });
  ctx = await chromium.launchPersistentContext(PROFILE, { channel: 'chromium', headless: false, locale: 'zh-CN', viewport: { width: 1280, height: 860 }, args: launchArgs(H.ENV.ext) });
  sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  if (!(await H.panelShows(ctx, sw, EMAIL))) await H.loginAs(ctx, sw, EMAIL);
  if (!(await H.panelShows(ctx, sw, EMAIL))) throw new Error(`插件面板没有登录 ${EMAIL}`);
  await sw.evaluate(() => chrome.storage.session.remove(['jobs', 'saved', 'captures']));
  heightsBefore = await sw.evaluate(async () => (await chrome.storage.local.get('overlayHeight')).overlayHeight ?? null);
  await sw.evaluate(() => chrome.storage.local.remove('overlayHeight')); // 从默认高度开始
  const countsBefore = counts();
  const guard = new AccessGuard({ script: 'iss241_real' });
  const page = await ctx.newPage();
  const mkRun = (key, site, url) => {
    const run = { key, site, url, checks: [] };
    run.check = (name, ok, extra = {}) => run.checks.push({ name, ok: !!ok, ...extra });
    rec.runs.push(run);
    return run;
  };

  // ---- YouTube A：逐帧记录、拉高 40 ----
  const a = mkRun('youtube-a', 'youtube', YT_A);
  try {
    const { cdp, ver } = await openSaved(ctx, sw, guard, page, 'youtube', YT_A, a);
    const j = await playAndRecord(page, cdp, 'youtube', ver, YT_A_FROM, 40_000, a);
    const d = await drag(page, cdp, 40);
    a.drag = d;
    const fixedTop = !d.before.handleTop;
    a.check(`拉手往下拉 40：变高 40（${d.before.height.toFixed(1)} → ${d.after.height.toFixed(1)}），${fixedTop ? '上边' : '底边'}不动`, Math.abs(d.after.height - d.before.height - (fixedTop ? 40 : -40)) <= 1.5 && (fixedTop ? Math.abs(d.after.y - d.before.y) <= 0.6 : Math.abs(d.after.y + d.after.height - d.before.y - d.before.height) <= 0.6));
    const st = await sw.evaluate(async () => (await chrome.storage.local.get('overlayHeight')).overlayHeight ?? null);
    a.stored = st;
    a.check('本机存了 YouTube 双语的高度（就是看到的高度）', st?.youtube?.bi && Math.abs(st.youtube.bi.px - d.after.height) <= 0.15, { stored: st });
    a.dragged = d.after.height;
    a.mainHeight = j.main;
    await page.screenshot({ path: shot('youtube-a-dragged') });
  } catch (err) {
    H.recordError(a, err, { PlatformLimited, GuardStop });
  }
  a.result = H.resultOf({ ...a, checks: Object.fromEntries(a.checks.map((c, i) => [i, c])) }, STATUS);

  // ---- YouTube B：新页面读本机存的高度（代替刷新） ----
  const b = mkRun('youtube-b', 'youtube', YT_B);
  if (ONLY === 'youtube-a') {
    b.result = STATUS.MANUAL;
    b.note = '本次只补测 YouTube A，没有打开';
  } else if (a.platformLimited || a.dragged === undefined) {
    b.result = STATUS.MANUAL;
    b.note = 'YouTube A 没有完成，没有打开 B';
  } else {
    try {
      const { cdp } = await openSaved(ctx, sw, guard, page, 'youtube', YT_B, b);
      await H.seek(page, 'youtube', 60_000);
      await H.sleep(1500);
      const o = await box(cdp);
      b.check(`新页面浮窗高度是 A 上拉的那个（${a.dragged.toFixed(1)}）：${o.height.toFixed(1)}`, Math.abs(o.height - a.dragged) <= 1.5, { height: o.height });
      await page.screenshot({ path: shot('youtube-b-remembered') });
    } catch (err) {
      H.recordError(b, err, { PlatformLimited, GuardStop });
    }
    b.result = H.resultOf({ ...b, checks: Object.fromEntries(b.checks.map((c, i) => [i, c])) }, STATUS);
  }

  // ---- X：专注模式逐帧记录、拉高 30、松开后完整露出 ----
  const x = mkRun('x', 'x', X_URL);
  if (ONLY === 'youtube-a' || ONLY === 'youtube') {
    x.result = STATUS.MANUAL;
    x.note = `本次只补测 YouTube ${ONLY === 'youtube' ? 'A、B' : 'A'}，没有打开`;
  } else if ([a, b].some((r) => r.platformLimited)) {
    x.result = STATUS.MANUAL;
    x.note = '本轮 YouTube 受平台限制，按规则停止，没有打开 X';
  } else {
    try {
      const { cdp, ver } = await openSaved(ctx, sw, guard, page, 'x', X_URL, x);
      x.focus = (await inOverlay(cdp, `return !!this.querySelector('.focus-btn') && this.querySelector('.focus-btn').textContent;`)) ?? '';
      await playAndRecord(page, cdp, 'x', ver, 2_000, 30_000, x);
      const d = await drag(page, cdp, 30);
      x.drag = d;
      await H.sleep(800);
      const o = await box(cdp);
      x.check(`拉手往下拉 30：变高 30（${d.before.height.toFixed(1)} → ${o.height.toFixed(1)}）`, Math.abs(o.height - d.before.height - 30) <= 1.5);
      x.check(`松开后浮窗完整露出（底边 ${(o.y + o.height).toFixed(1)}，窗口高 ${o.vh}）`, o.y >= 0 && o.y + o.height <= o.vh - 8 + 1);
      await page.screenshot({ path: shot('x-dragged') });
    } catch (err) {
      H.recordError(x, err, { PlatformLimited, GuardStop });
    }
    x.result = H.resultOf({ ...x, checks: Object.fromEntries(x.checks.map((c, i) => [i, c])) }, STATUS);
  }

  rec.noCost = { before: countsBefore, after: counts() };
  rec.checks = { noJobNoModel: { ok: countsBefore === counts(), note: `任务数 / 模型调用记录：${countsBefore} → ${counts()}` } };
  const judged = ONLY === 'youtube-a' ? rec.runs.filter((r) => r.key === 'youtube-a') : ONLY === 'youtube' ? rec.runs.filter((r) => r.site === 'youtube') : rec.runs;
  rec.result = judged.every((r) => r.result === STATUS.PASS) && rec.checks.noJobNoModel.ok ? STATUS.PASS : judged.some((r) => r.result === STATUS.FAIL) || !rec.checks.noJobNoModel.ok ? STATUS.FAIL : judged.some((r) => r.result === STATUS.LIMITED) ? STATUS.LIMITED : STATUS.MANUAL;
} catch (err) {
  rec.error = String(err?.message ?? err).slice(0, 400);
  rec.result = err instanceof PlatformLimited ? STATUS.LIMITED : err instanceof H.ProductError ? STATUS.FAIL : STATUS.MANUAL;
} finally {
  // 恢复本机存的高度
  if (sw) await sw.evaluate((v) => (v ? chrome.storage.local.set({ overlayHeight: v }) : chrome.storage.local.remove('overlayHeight')), heightsBefore).catch(() => undefined);
  await ctx?.close().catch(() => undefined);
  // 报告用（scripts/report-evidence.mjs 读 results）
  rec.results = rec.runs.length
    ? rec.runs.map((r) => ({ name: `${r.key === 'x' ? 'X' : r.key === 'youtube-a' ? 'YouTube A' : 'YouTube B'} · 浮窗高度（已保存字幕）`, result: r.result, checks: r.checks, note: H.noteOf(r) }))
    : [{ name: '真实网站冒烟', result: rec.result, note: rec.error }];
  fs.writeFileSync(OUT, JSON.stringify(rec, null, 2));
  console.log(`${rec.result}${rec.error ? `：${rec.error}` : ''}`);
  for (const r of rec.runs) console.log(`  ${r.key}：${r.result}${H.noteOf(r) ? ` · ${H.noteOf(r)}` : ''}`);
}
