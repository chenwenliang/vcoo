// F11.2 X 补测（2026-10-16 用户提供两个全新 X 视频，手动运行；会真实调用识别 / 翻译，产生少量费用）：
//   node tests/real/f11_2_x_fresh.mjs <X 地址> [<X 地址>]
// 每个视频只打开一次，在同一个页面里：
//   ① 测试账户 f07-real（用户选“f07-real，直接用新密钥”）在面板“开始翻译”，播放到任务结束；
//   ② 把这份字幕设为已共享 → 复制的浏览器资料里换成新的拿的人登录（插件跟随网站登录，X 页面不关）；
//   ③ 拿的人面板找到别人共享的字幕 → 加载（任务数、模型调用不变，多一条授权）→ 跳到第一句有译文的地方，浮窗显示“共享字幕”和译文。
// 插件靠视频开始加载认出 X 视频，所以打开面板前先播放（f11_2_smoke 第 3 次补测 X 没播放，面板“暂时无法识别此页面”）。
// 共享状态结束后恢复原样；f07-real 新生成的字幕留在它的资料库。被平台限制时停止，记为“受平台限制·未测”，不重试。
import { chromium } from '@playwright/test';
import { AccessGuard, launchArgs, PlatformLimited, STATUS, statusOf } from './guard.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EXT_DIR = path.join(ROOT, 'apps/extension/dist');
const OUT = path.join(ROOT, process.env.VCO_OUT ?? 'docs/m3/F11.2/evidence-real-x-fresh/real');
const PROFILE = process.env.VCO_TEST_PROFILE ?? path.join(os.homedir(), '.vco-test-profile/m2');
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco';
const SITE = 'http://127.0.0.1:8710';
const API = 'http://127.0.0.1:8700/api/v1';
const OWNER = 'f07-real@example.com';
const MAX_GEN_MS = Number(process.env.VCO_MAX_GEN_MS ?? 15 * 60_000); // 生成最长等待（视频本身时长 + 余量，取较小者）
const VIDEO = '[data-testid="videoPlayer"] video';
let RECIPIENT = '';
const URLS = process.argv.slice(2);
fs.mkdirSync(OUT, { recursive: true });
const sql = (q) => execFileSync('psql', [DB, '-At', '-F', '\t', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uid = (email) => `(select id from users where email='${email}')`;
const work = (email) => sql(`select (select count(*) from jobs where owner_id=${uid(email)}) || '/' || (select count(*) from usage_records where owner_id=${uid(email)})`);
const grants = () => Number(sql(`select count(*) from share_grants where recipient_user_id=${uid(RECIPIENT)}`) || 0);
const play = (page) => page.evaluate((sel) => (document.querySelector(sel) ?? document.querySelector('video'))?.play().then(() => true, () => false), VIDEO);
async function waitFor(fn, pred, ms) { const t0 = Date.now(); let v = await fn(); while (!pred(v) && Date.now() - t0 < ms) { await sleep(500); v = await fn(); } return { ok: pred(v), value: v }; }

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
    return { present: true, visible: !box.hidden, status: q('.drag-handle .status').textContent, sim: q('.drag-handle .sim').hidden ? '' : q('.drag-handle .sim').textContent, target: tgt.textContent, marked: !!tgt.querySelector('mark:not([hidden])') };
  }` });
  return result.value;
}

async function openPanel(ctx, sw, page) {
  const popupP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('popup.html'), timeout: 10000 });
  await page.bringToFront();
  await sw.evaluate(() => chrome.windows.create({ url: chrome.runtime.getURL('popup.html'), type: 'popup', width: 380, height: 760, focused: false }));
  const popup = await popupP;
  await popup.waitForLoadState();
  return popup;
}

/** 插件面板（不开真实网站）显示的账户 */
async function panelShows(ctx, sw, email) {
  const p = await ctx.newPage();
  await p.goto(`chrome-extension://${new URL(sw.url()).host}/popup.html`);
  const ok = await p.getByText(email).waitFor({ timeout: 15000 }).then(() => true, () => false);
  await p.close();
  return ok;
}

function copyProfile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-e2e-f112x-'));
  fs.cpSync(PROFILE, dir, { recursive: true, filter: (src) => !src.includes(`${path.sep}Service Worker`) && !/Singleton/.test(path.basename(src)) });
  return dir;
}

/** 与 f11_2_smoke 相同：网站退出 → 清插件本地登录 → 用开发收件箱验证码登录 email → 插件跟随 */
async function loginAs(ctx, sw, email) {
  const site = await ctx.newPage();
  await site.goto(`${SITE}/`);
  await site.evaluate(async () => {
    const csrf = decodeURIComponent(document.cookie.split('; ').find((c) => c.startsWith('vco_csrf='))?.slice(9) ?? '');
    await fetch('/api/v1/auth/logout', { method: 'POST', headers: { 'x-vco-csrf': csrf } }).catch(() => undefined);
  });
  await sw.evaluate(async () => {
    await chrome.storage.session.remove(['access', 'captures', 'saved', 'jobs']);
    await chrome.storage.local.remove(['refresh', 'user', 'pending', 'loginNotice']);
  });
  await site.goto(`${SITE}/login?next=/install`);
  await site.fill('#email', email);
  await site.click('#login-form button[type=submit]');
  await site.locator('#otp').waitFor({ timeout: 15000 });
  const r = await (await fetch(`${API}/dev/outbox?email=${encodeURIComponent(email)}`)).json();
  await site.fill('#otp', r.items[0].body.match(/(?<!\d)(\d{6})(?!\d)/)[1]);
  await site.click('#login-form button[type=submit]');
  await site.waitForURL(/\/install/, { timeout: 15000 });
  let ok = { ok: false };
  for (let i = 0; i < 3 && !ok.ok; i++) {
    if (i > 0) await site.goto(`${SITE}/install`);
    ok = await waitFor(() => sw.evaluate(async () => !!(await chrome.storage.local.get('refresh')).refresh), (v) => v, 15000);
  }
  await site.close();
  if (!ok.ok || !(await panelShows(ctx, sw, email))) throw new Error(`插件没有换成 ${email} 登录`);
}

async function run(url, guard, n) {
  const rec = { site: 'x', url, at: new Date().toISOString(), environment: '真实网站 + 真实服务（f07-real 真实识别 / 翻译；拿的人不调用模型）', checks: {} };
  const ok = (k, v, note) => (rec.checks[k] = { ok: !!v, ...(note === undefined ? {} : { note }) });
  const shot = (page, name) => page.screenshot({ path: path.join(OUT, `x${n}-${name}.png`) }).catch(() => undefined);
  const dir = copyProfile();
  const ctx = await chromium.launchPersistentContext(dir, { channel: 'chromium', headless: false, locale: 'zh-CN', viewport: { width: 1280, height: 860 }, args: launchArgs(EXT_DIR, {}) });
  let ver = '';
  let was = '';
  let page = null;
  try {
    const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
    await sw.evaluate(() => chrome.storage.session.remove(['jobs', 'saved', 'captures']));
    // 测试资料里 f07-real 的登录已失效（之前的冒烟在网站上退出过），在副本里重新登录（不改原资料）
    await loginAs(ctx, sw, OWNER);
    // ① f07-real 生成
    page = await ctx.newPage();
    await guard.open(page, url);
    await sleep(7000);
    await guard.check(page, 'x');
    await page.locator(VIDEO).first().click({ timeout: 15000 }).catch(() => undefined);
    await sleep(800);
    await play(page);
    await sleep(3000);
    let popup = await openPanel(ctx, sw, page);
    const start = popup.getByRole('button', { name: '开始翻译' });
    const ready = await start.waitFor({ timeout: 30000 }).then(() => true, () => false);
    const panel = (await popup.locator('.ext-body').innerText().catch(() => '')).replace(/\n+/g, ' | ');
    rec.ownerPanel = panel.slice(0, 240);
    rec.path = /人工字幕 → 翻译/.test(panel) ? '人工字幕 → 翻译' : /视频声音 → 识别 → 翻译/.test(panel) ? '视频声音 → 识别 → 翻译' : '未知';
    await popup.screenshot({ path: path.join(OUT, `x${n}-1-owner-panel.png`) });
    if (!ready) {
      await shot(page, '1-page');
      if (/暂时无法识别|没能识别|没有找到视频/.test(panel)) rec.platformLimited = `面板没有认出视频：${panel.slice(0, 120)}`;
      throw new Error('f07-real 面板没有“开始翻译”');
    }
    await start.click();
    const job = (await waitFor(async () => sql(`select id from jobs where owner_id=${uid(OWNER)} and created_at > now() - interval '1 minute' order by created_at desc limit 1`), (s) => !!s, 15000)).value;
    if (!job) throw new Error('没有创建翻译任务');
    rec.ownerJob = job;
    await popup.close().catch(() => undefined);
    await page.bringToFront();
    await play(page);
    const durMs = await page.evaluate((sel) => Math.round(((document.querySelector(sel) ?? document.querySelector('video'))?.duration || 0) * 1000), VIDEO);
    rec.videoDurationMs = durMs;
    const limit = Math.min(MAX_GEN_MS, (durMs || MAX_GEN_MS) * 2 + 120_000);
    const t0 = Date.now();
    let st = '';
    while (Date.now() - t0 < limit) {
      st = sql(`select status from jobs where id='${job}'`);
      if (['completed', 'partial', 'failed', 'cancelled'].includes(st)) break;
      await play(page).catch(() => undefined); // 生成期间保持播放（X 视频播完会停在结尾或循环）
      await sleep(3000);
    }
    rec.ownerJobStatus = st;
    rec.generateSeconds = Math.round((Date.now() - t0) / 1000);
    ver = sql(`select version_id from jobs where id='${job}'`);
    rec.ownerVersion = ver;
    const cues = Number(sql(`select count(*) from translated_cues where version_id='${ver}' and finalized and target_text<>''`) || 0);
    rec.ownerVersionStatus = sql(`select status from subtitle_versions where id='${ver}'`);
    // 面板认视频前先播放了几秒，开头这一段没处理，任务可能是“部分”（2026-10-16 Reuters 第一次运行），也照常测加载
    ok('ownerGenerated', (st === 'completed' || st === 'partial') && cues > 0, `任务 ${st}，字幕 ${rec.ownerVersionStatus}，译文 ${cues} 句，用时 ${rec.generateSeconds} 秒（${rec.path}）`);
    await shot(page, '2-owner-done');
    if (!cues) throw new Error(`f07-real 没有生成出译文（任务 ${st}）`);
    // ② 设为已共享，换拿的人登录（X 页面不关）
    was = sql(`select sharing_enabled || '|' || coalesce(shared_at::text, '') from subtitle_versions where id='${ver}'`);
    sql(`update subtitle_versions set sharing_enabled=true, shared_at=coalesce(shared_at, now()) where id='${ver}'`);
    await page.evaluate((sel) => (document.querySelector(sel) ?? document.querySelector('video'))?.pause(), VIDEO);
    RECIPIENT = `f11-recipient+${Date.now().toString(36)}@example.com`;
    await loginAs(ctx, sw, RECIPIENT);
    ok('recipientLoggedIn', true, '插件面板登录的是新的拿的人');
    // ③ 拿的人加载
    const before = work(RECIPIENT);
    const g0 = grants();
    popup = await openPanel(ctx, sw, page);
    ok('realModeNoBanner', (await popup.locator('.sim-banner').count()) === 0, '真实连接时面板没有“模拟模式”提示条');
    const found = await popup.getByText(/找到别人共享的/).waitFor({ timeout: 30000 }).then(() => true, () => false);
    const p2 = (await popup.locator('.ext-body').innerText().catch(() => '')).replace(/\n+/g, ' | ');
    ok('foundShared', found, p2.slice(0, 200));
    ok('noOwnerInfo', !p2.includes(OWNER), '面板没有共享者账户');
    await popup.screenshot({ path: path.join(OUT, `x${n}-3-found.png`) });
    if (!found) { await shot(page, '3-page'); throw new Error('拿的人面板没有找到共享字幕'); }
    await popup.locator('#load-shared').click();
    ok('loaded', await popup.getByText('字幕已加载').waitFor({ timeout: 20000 }).then(() => true, () => false));
    ok('sharedBadge', (await popup.locator('#loaded-status .badge').first().innerText().catch(() => '')) === '共享字幕');
    ok('zeroRequests', await popup.getByText('模型请求 0 · 未创建翻译任务').isVisible());
    await popup.screenshot({ path: path.join(OUT, `x${n}-4-loaded.png`) });
    await popup.close().catch(() => undefined);
    const cdp = await ctx.newCDPSession(page);
    const firstMs = Number(sql(`select min(start_ms) from translated_cues where version_id='${ver}' and finalized and target_text<>''`) || 0);
    await page.bringToFront();
    await page.evaluate(([sel, s]) => { const v = document.querySelector(sel) ?? document.querySelector('video'); if (v) { v.currentTime = s; v.pause(); } }, [VIDEO, firstMs / 1000 + 0.3]);
    const shown = await waitFor(() => overlay(cdp), (o) => o.visible && o.status === (rec.ownerVersionStatus === 'complete' ? '共享字幕' : '共享字幕 · 部分') && o.marked && !!o.target, 20000);
    ok('overlayShared', shown.ok, JSON.stringify(shown.value).slice(0, 200));
    ok('notSimulated', shown.value.sim === '', '浮窗没有“模拟”标识');
    await shot(page, '5-overlay');
    ok('noJobNoModel', work(RECIPIENT) === before, `拿的人任务数 / 模型调用记录：${before} → ${work(RECIPIENT)}`);
    ok('grant', Number(sql(`select count(*) from share_grants where recipient_user_id=${uid(RECIPIENT)} and version_id='${ver}'`)) === 1, `授权 ${g0} → ${grants()}`);
    rec.result = Object.values(rec.checks).every((c) => c.ok) ? STATUS.PASS : STATUS.FAIL;
  } catch (err) {
    rec.error = String(err).slice(0, 300);
    if (err instanceof PlatformLimited) rec.platformLimited = err.signal;
    rec.result = rec.platformLimited ? STATUS.LIMITED : statusOf(err);
    if (page) await shot(page, 'error');
  }
  await ctx.close();
  fs.rmSync(dir, { recursive: true, force: true });
  if (ver && was) {
    const [en, at] = was.split('|');
    sql(`update subtitle_versions set sharing_enabled=${en === 't'}, shared_at=${at ? `'${at}'` : 'null'} where id='${ver}'`);
  }
  return rec;
}

const health = JSON.parse(execFileSync('curl', ['-sf', `${API}/health`], { encoding: 'utf8' }));
const out = { at: new Date().toISOString(), simulated: health.simulated, runs: [] };
if (health.simulated !== false) out.error = '本机服务不是真实模型连接';
else if (!URLS.length) out.error = '没有给 X 地址';
else {
  const guard = new AccessGuard({ script: 'f11_2_x_fresh' });
  for (const [i, u] of URLS.entries()) {
    if (out.runs.some((r) => r.result === STATUS.LIMITED)) { out.runs.push({ site: 'x', url: u, result: STATUS.MANUAL, note: '本轮已受平台限制，按规则停止，没有打开' }); continue; }
    out.runs.push(await run(u, guard, i + 1));
  }
}
out.results = out.error
  ? [{ name: 'X 新视频 · 生成后加载别人共享的字幕', result: STATUS.MANUAL, note: out.error }]
  : out.runs.map((r) => ({ name: `X · ${r.path ?? ''} · 加载别人共享的字幕`, result: r.result, checks: r.checks, note: r.result === STATUS.PASS ? undefined : r.platformLimited ?? r.error ?? r.note }));
fs.writeFileSync(path.join(OUT, `x-fresh-${Date.now()}.json`), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 1));
