// F09.1 真实网站冒烟（交付前一次，手动运行；不调用模型、无费用）。经 guard.mjs 打开页面并识别平台限制。
// - YouTube 1 个（测试账户已有完整字幕的视频）：面板找到 → 加载（任务数、模型调用不变）→ 浮窗“已保存字幕”；
//   在同一页面改为回看链接（#vco=…&vco_t=…，不另开页面）→ 跳转并去掉参数。
// - X 1 个（NASA，测试账户已有完整字幕）：面板找到 → 加载 → 浮窗显示。
// AutomationControlled 只用于 YouTube 这一段（用户 2026-10-10 选 C）；X 另开一次浏览器，不用。
// 被平台限制时停止，记为“受平台限制·未测”，不重试。结果写入 docs/m2/F09.1/real/。
import { chromium } from '@playwright/test';
import { AccessGuard, launchArgs, PlatformLimited, STATUS, statusOf } from './guard.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EXT_DIR = path.join(ROOT, 'apps/extension/dist');
const OUT = path.join(ROOT, process.env.VCO_OUT ?? 'docs/m2/F09.1/real');
const PROFILE = process.env.VCO_TEST_PROFILE ?? path.join(os.homedir(), '.vco-test-profile/m2');
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco';
const EMAIL = 'f07-real@example.com';
// TED（RcGyVTAoXEU）今天已打开过（同一视频每天最多 1 次），改用测试账户另一个有完整字幕的 YouTube 视频
const YT_URL = process.env.VCO_YT_URL ?? 'https://www.youtube.com/watch?v=WNuYUUwbFc0';
const X_URL = process.env.VCO_X_URL ?? 'https://x.com/NASA/status/2107850292305818006';
const ONLY = process.env.VCO_ONLY ?? ''; // youtube / x：只跑一段
fs.mkdirSync(OUT, { recursive: true });
const sql = (q) => execFileSync('psql', [DB, '-At', '-F', '\t', '-c', q], { encoding: 'utf8' }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const owner = `(select id from users where email='${EMAIL}')`;
const counts = () => sql(`select (select count(*) from jobs where owner_id=${owner}) || '/' || (select count(*) from usage_records where owner_id=${owner})`);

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
    const q = (s) => this.querySelector(s); const box = q('.overlay'); const tgt = q('.target');
    return { present: true, visible: !box.hidden, status: q('.drag-handle .status').textContent, sim: q('.drag-handle .sim').hidden ? '' : q('.drag-handle .sim').textContent, target: tgt.textContent, marked: !!tgt.querySelector('mark:not([hidden])') };
  }` });
  return result.value;
}
async function waitFor(fn, pred, ms) { const t0 = Date.now(); let v = await fn(); while (!pred(v) && Date.now() - t0 < ms) { await sleep(500); v = await fn(); } return { ok: pred(v), value: v }; }

async function openPanel(ctx, sw, page) {
  const popupP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('popup.html'), timeout: 10000 });
  await page.bringToFront();
  await sw.evaluate(() => chrome.windows.create({ url: chrome.runtime.getURL('popup.html'), type: 'popup', width: 380, height: 760, focused: false }));
  const popup = await popupP;
  await popup.waitForLoadState();
  return popup;
}

/** 一段：打开视频页 → 面板找到 → 加载 → 浮窗；extra 为该网站另外的检查 */
async function run(site, url, guard, extra) {
  const rec = { site, url, at: new Date().toISOString(), environment: '真实网站 + 真实服务（不调用模型）', checks: {} };
  const ok = (k, v, note) => (rec.checks[k] = { ok: !!v, ...(note === undefined ? {} : { note }) });
  fs.rmSync(path.join(PROFILE, 'Default', 'Service Worker'), { recursive: true, force: true });
  const ctx = await chromium.launchPersistentContext(PROFILE, { channel: 'chromium', headless: false, locale: 'zh-CN', viewport: { width: 1280, height: 860 }, args: launchArgs(EXT_DIR, { smoke: site === 'youtube' ? 'youtube' : null }) });
  try {
    const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
    await sw.evaluate(() => chrome.storage.session.remove(['jobs', 'saved'])); // 相当于关闭浏览器后再次打开
    const page = await ctx.newPage();
    await guard.open(page, url);
    await sleep(7000);
    await guard.check(page, site);
    const cdp = await ctx.newCDPSession(page);
    const before = counts();
    const popup = await openPanel(ctx, sw, page);
    ok('realModeNoBanner', (await popup.locator('.sim-banner').count()) === 0, '真实连接时面板没有“模拟模式”提示条');
    const found = await popup.getByText(/找到你保存的完整字幕/).waitFor({ timeout: 30000 }).then(() => true, () => false);
    const panel = (await popup.locator('.ext-body').innerText().catch(() => '')).replace(/\n+/g, ' | ');
    ok('foundComplete', found, panel.slice(0, 200));
    await popup.screenshot({ path: path.join(OUT, `${site}-found.png`) });
    if (!found) {
      if (/没能识别|没有找到视频|unrecognized/.test(panel)) rec.platformLimited = `面板没有认出视频：${panel.slice(0, 120)}`;
      throw new Error('面板没有找到已保存字幕');
    }
    await popup.getByRole('button', { name: '加载已保存字幕' }).click();
    ok('loaded', await popup.getByText('字幕已加载').waitFor({ timeout: 20000 }).then(() => true, () => false));
    ok('zeroRequests', await popup.getByText('模型请求 0 · 未创建翻译任务').isVisible());
    await popup.screenshot({ path: path.join(OUT, `${site}-loaded.png`) });
    const shown = await waitFor(() => overlay(cdp), (o) => o.visible && o.status === '已保存字幕', 20000);
    ok('overlaySaved', shown.ok, JSON.stringify(shown.value).slice(0, 200));
    ok('notSimulated', shown.value.sim === '', '浮窗没有“模拟”标识');
    await page.screenshot({ path: path.join(OUT, `${site}-overlay.png`) });
    ok('noJobNoModel', counts() === before, `任务数 / 模型调用记录：${before} → ${counts()}`);
    await popup.close().catch(() => undefined);
    if (extra) await extra({ ctx, sw, page, cdp, ok });
    rec.result = Object.values(rec.checks).every((c) => c.ok) ? STATUS.PASS : STATUS.FAIL;
  } catch (err) {
    rec.error = String(err).slice(0, 300);
    if (err instanceof PlatformLimited) rec.platformLimited = err.signal;
    rec.result = rec.platformLimited ? STATUS.LIMITED : statusOf(err);
  }
  await ctx.close();
  return rec;
}

const health = JSON.parse(execFileSync('curl', ['-sf', 'http://127.0.0.1:8700/api/v1/health'], { encoding: 'utf8' }));
const out = { at: new Date().toISOString(), simulated: health.simulated, runs: [] };
if (health.simulated !== false) {
  out.error = '本机服务不是真实模型连接';
} else {
  const guard = new AccessGuard({ script: 'f09_1_smoke' });
  if (ONLY !== 'x')
    out.runs.push(
      await run('youtube', YT_URL, guard, async ({ page, cdp, ok }) => {
        // 回看链接：同一页面改地址（不另开页面）→ 跳到 01:00 并去掉参数
        const vid = YT_URL.match(/v=([\w-]{11})/)[1];
        const ver = sql(`select v.id from subtitle_versions v join videos d on d.id=v.video_id where v.owner_id=${owner} and d.platform='youtube' and d.platform_video_id='${vid}' and v.status='complete' order by v.created_at desc limit 1`);
        await page.evaluate((h) => { location.hash = h; }, `#vco=${ver}&vco_t=60`);
        const landed = await waitFor(() => page.evaluate(() => Math.round(document.querySelector('#movie_player video')?.currentTime ?? -1)), (t) => t >= 59 && t <= 70, 15000);
        const stripped = await waitFor(() => page.url(), (u) => !u.includes('#vco='), 15000);
        ok('replaySeek', landed.ok, `播放器时间 ${landed.value} 秒`);
        ok('replayStripped', stripped.ok, stripped.value);
        const o = await overlay(cdp);
        ok('replayOverlay', o.visible && o.status === '已保存字幕', JSON.stringify(o).slice(0, 160));
        await page.screenshot({ path: path.join(OUT, 'youtube-replay.png') });
      }),
    );
  const yt = out.runs.find((r) => r.site === 'youtube');
  if (ONLY !== 'youtube') {
    if (yt?.result === STATUS.LIMITED) out.runs.push({ site: 'x', url: X_URL, result: STATUS.MANUAL, note: '本轮 YouTube 受平台限制，按规则停止，没有打开 X' });
    else out.runs.push(await run('x', X_URL, guard));
  }
}
// 报告用（scripts/report-evidence.mjs 读 results）：每段按“加载”与“回看链接”分开给出四种结果之一
const LOAD = ['realModeNoBanner', 'foundComplete', 'loaded', 'zeroRequests', 'overlaySaved', 'notSimulated', 'noJobNoModel'];
out.results = out.error
  ? [{ name: '真实网站冒烟', result: STATUS.MANUAL, note: out.error }]
  : out.runs.flatMap((r) => {
      const site = r.site === 'youtube' ? 'YouTube' : 'X';
      if (!r.checks) return [{ name: `${site} · 加载已保存字幕`, result: r.result, note: r.note ?? r.error }];
      const load = Object.fromEntries(LOAD.filter((k) => r.checks[k]).map((k) => [k, r.checks[k]]));
      const loadOk = Object.keys(load).length === LOAD.length && Object.values(load).every((c) => c.ok);
      const rows = [{ name: `${site} · 加载已保存字幕`, result: r.result === STATUS.LIMITED && !loadOk ? STATUS.LIMITED : loadOk ? STATUS.PASS : STATUS.FAIL, checks: load, note: loadOk ? undefined : r.platformLimited ?? r.error }];
      if (r.site === 'youtube') {
        const rp = Object.fromEntries(Object.entries(r.checks).filter(([k]) => k.startsWith('replay')));
        const rpOk = Object.keys(rp).length === 3 && Object.values(rp).every((c) => c.ok);
        rows.push({ name: `${site} · 回看链接跳转（同一页面改地址）`, result: rpOk ? STATUS.PASS : r.result === STATUS.LIMITED ? STATUS.LIMITED : STATUS.FAIL, checks: rp, note: rpOk ? undefined : r.platformLimited ?? r.error });
      }
      return rows;
    });
fs.writeFileSync(path.join(OUT, `smoke-${Date.now()}.json`), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 1));
