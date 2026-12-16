// F10.2 真实网站冒烟（交付前一次，手动运行；不调用模型、无费用）。经 guard.mjs 计数并识别平台限制。
// 在网站（开发服务 8710，测试账户 f07-real@example.com）打开一份已有完整字幕的“字幕详情”，点一句的时间码：
// 新标签打开原视频的回看链接 → 插件自动加载这份字幕（浮窗“已保存字幕”）、跳到那一句、去掉地址里的参数；任务数与模型调用不变。
// YouTube、X 各 1 次。AutomationControlled 只用于 YouTube 这一段（用户 2026-10-10 选 C）。被平台限制时停止，记“受平台限制·未测”。
// 结果写入 docs/m3/F10.2/evidence/real/。
import { chromium } from '@playwright/test';
import { AccessGuard, launchArgs, PlatformLimited, STATUS, statusOf } from './guard.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EXT_DIR = path.join(ROOT, 'apps/extension/dist');
const OUT = path.join(ROOT, process.env.VCO_OUT ?? 'docs/m3/F10.2/evidence/real');
const PROFILE = process.env.VCO_TEST_PROFILE ?? path.join(os.homedir(), '.vco-test-profile/m2');
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco';
const WEB = 'http://127.0.0.1:8710';
const EMAIL = 'f07-real@example.com';
const ITEMS = {
  youtube: process.env.VCO_YT_ITEM ?? 'lib_ifbr4khk5saq3sbw432ob5j2', // TED RcGyVTAoXEU，完整
  x: process.env.VCO_X_ITEM ?? 'lib_5xki2mjlbxvb7kltt57exz7i', // X NASA 2107850214744698880，完整 46 句（原选的一份标“完整”却没有句子，见报告）
};
const ONLY = process.env.VCO_ONLY ?? '';
fs.mkdirSync(OUT, { recursive: true });
const sql = (q) => execFileSync('psql', [DB, '-At', '-F', '\t', '-c', q], { encoding: 'utf8' }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const owner = `(select id from users where email='${EMAIL}')`;
const counts = () => sql(`select (select count(*) from jobs where owner_id=${owner}) || '/' || (select count(*) from usage_records where owner_id=${owner})`);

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
    const q = (s) => this.querySelector(s); const box = q('.overlay');
    return { present: true, visible: !box.hidden, status: q('.drag-handle .status').textContent, sim: q('.drag-handle .sim').hidden ? '' : q('.drag-handle .sim').textContent, target: q('.target').textContent };
  }` });
  return result.value;
}
async function waitFor(fn, pred, ms) { const t0 = Date.now(); let v = await fn(); while (!pred(v) && Date.now() - t0 < ms) { await sleep(500); v = await fn(); } return { ok: pred(v), value: v }; }

async function run(site, item, guard) {
  const rec = { site, item, at: new Date().toISOString(), environment: '真实网站 + 真实服务（不调用模型）', checks: {} };
  const ok = (k, v, note) => (rec.checks[k] = { ok: !!v, ...(note === undefined ? {} : { note }) });
  fs.rmSync(path.join(PROFILE, 'Default', 'Service Worker'), { recursive: true, force: true });
  const ctx = await chromium.launchPersistentContext(PROFILE, { channel: 'chromium', headless: false, locale: 'zh-CN', viewport: { width: 1280, height: 860 }, args: launchArgs(EXT_DIR, { smoke: site === 'youtube' ? 'youtube' : null }) });
  try {
    const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
    await sw.evaluate(() => chrome.storage.session.remove(['jobs', 'saved']));
    const web = await ctx.newPage();
    await web.goto(`${WEB}/library/${item}`);
    if (new URL(web.url()).pathname === '/login') throw Object.assign(new Error('测试浏览器没有登录网站'), { manual: true });
    await web.locator('#timeline .cue[data-row="cue"]').first().waitFor({ timeout: 20000 });
    ok('detailShown', (await web.locator('#timeline .cue').count()) > 0, await web.locator('.detail-title').innerText());
    await web.screenshot({ path: path.join(OUT, `${site}-detail.png`) });
    // 选第一句开始时间在 20 秒以后的句子
    const rows = web.locator('#timeline .cue[data-row="cue"]');
    let pick = null;
    for (let i = 0; i < (await rows.count()); i++) {
      const tc = await rows.nth(i).locator('.time').innerText();
      const [m, s] = tc.split(':').map(Number);
      if (m * 60 + s >= 20) { pick = { i, sec: m * 60 + s }; break; }
    }
    if (!pick) pick = { i: 0, sec: 0 };
    const href = await web.evaluate((i) => {
      const b = document.querySelectorAll('#timeline .cue[data-row="cue"] .time')[i];
      let got = null;
      const orig = window.open;
      window.open = (u) => { got = String(u); return null; };
      b.click();
      window.open = orig;
      return got;
    }, pick.i);
    await web.keyboard.press('Escape'); // 关掉上面为读取地址而出现的“返回原站视频”对话框
    ok('replayLink', /#vco=sub_[\w]+&vco_t=\d+$/.test(href ?? ''), href);
    const before = counts();
    await guard.before(href); // 计数与间隔；随后由网站页面真实点击打开
    const [tab] = await Promise.all([ctx.waitForEvent('page'), rows.nth(pick.i).locator('.time').click()]);
    await tab.waitForLoadState('domcontentloaded');
    await sleep(6000);
    await guard.check(tab, site);
    const cdp = await ctx.newCDPSession(tab);
    const shown = await waitFor(() => overlay(cdp), (o) => o.visible && o.status === '已保存字幕', 30000);
    ok('overlaySaved', shown.ok, JSON.stringify(shown.value).slice(0, 200));
    ok('notSimulated', shown.value.sim === '', '浮窗没有“模拟”标识');
    const sel = site === 'youtube' ? '#movie_player video' : 'video';
    const landed = await waitFor(() => tab.evaluate((s) => Math.round(document.querySelector(s)?.currentTime ?? -1), sel), (t) => t >= pick.sec - 1 && t <= pick.sec + 12, 20000);
    ok('seek', landed.ok, `目标 ${pick.sec} 秒，播放器 ${landed.value} 秒`);
    const stripped = await waitFor(() => tab.url(), (u) => !u.includes('#vco='), 15000);
    ok('stripped', stripped.ok, stripped.value);
    await tab.bringToFront();
    await tab.screenshot({ path: path.join(OUT, `${site}-replay.png`), timeout: 10000 }).catch((e) => (rec.screenshotError = String(e).slice(0, 120))); // 截图失败不算产品问题（2026-10-14 YouTube 后台标签截图超时）
    ok('noJobNoModel', counts() === before, `任务数 / 模型调用记录：${before} → ${counts()}`);
    rec.result = Object.values(rec.checks).every((c) => c.ok) ? STATUS.PASS : STATUS.FAIL;
  } catch (err) {
    rec.error = String(err).slice(0, 300);
    if (err instanceof PlatformLimited) rec.platformLimited = err.signal;
    rec.result = err.manual ? STATUS.MANUAL : rec.platformLimited ? STATUS.LIMITED : statusOf(err);
  }
  await ctx.close();
  return rec;
}

const health = JSON.parse(execFileSync('curl', ['-sf', 'http://127.0.0.1:8700/api/v1/health'], { encoding: 'utf8' }));
const out = { at: new Date().toISOString(), simulated: health.simulated, runs: [] };
if (health.simulated !== false) out.error = '本机服务不是真实模型连接';
else {
  const guard = new AccessGuard({ script: 'f10_2_smoke' });
  if (ONLY !== 'x') out.runs.push(await run('youtube', ITEMS.youtube, guard));
  const yt = out.runs.find((r) => r.site === 'youtube');
  if (ONLY !== 'youtube') {
    if (yt?.result === STATUS.LIMITED) out.runs.push({ site: 'x', item: ITEMS.x, result: STATUS.MANUAL, note: '本轮 YouTube 受平台限制，按规则停止，没有打开 X' });
    else out.runs.push(await run('x', ITEMS.x, guard));
  }
}
out.results = out.error
  ? [{ name: '真实网站冒烟', result: STATUS.MANUAL, note: out.error }]
  : out.runs.map((r) => ({ name: `${r.site === 'youtube' ? 'YouTube' : 'X'} · 从字幕详情回原站（自动加载、跳到那一句）`, result: r.result, checks: r.checks, note: r.result === STATUS.PASS ? undefined : (r.platformLimited ?? r.error ?? r.note) }));
fs.writeFileSync(path.join(OUT, `smoke-${Date.now()}.json`), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 1));
