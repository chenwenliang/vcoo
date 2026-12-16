// F11.2 真实网站冒烟（交付前一次，手动运行；不调用模型、无费用；PLAN-005-v4-F11.2 Q5）。经 guard.mjs 打开页面并识别平台限制。
// - 共享者：测试账户 f07-real（已有真实生成的完整字幕）。冒烟前在开发数据库里把那一份设为“已共享”，结束后恢复原状态。
// - 拿的人：第二个测试账户 f11-recipient@example.com（开发环境，用开发收件箱登录）。为了不改动测试浏览器资料里的 f07-real 登录，
//   每次把测试浏览器资料复制到临时目录，在副本里退出网站登录、再以拿的人登录（插件跟随网站登录）；结束后删除副本。
// - YouTube 1 个、X 1 个：面板找到“别人共享的完整字幕”→ 加载（拿的人任务数、模型调用不变，多一条授权）→ 浮窗“共享字幕”。
// AutomationControlled 只用于 YouTube 这一段（用户 2026-10-10 选 C）。被平台限制时停止，记为“受平台限制·未测”，不重试。
import { chromium } from '@playwright/test';
import { AccessGuard, launchArgs, PlatformLimited, STATUS, statusOf } from './guard.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EXT_DIR = path.join(ROOT, 'apps/extension/dist');
const OUT = path.join(ROOT, process.env.VCO_OUT ?? 'docs/m3/F11.2/evidence/real');
const PROFILE = process.env.VCO_TEST_PROFILE ?? path.join(os.homedir(), '.vco-test-profile/m2');
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco';
const SITE = 'http://127.0.0.1:8710';
const API = 'http://127.0.0.1:8700/api/v1';
const OWNER = 'f07-real@example.com';
// 每段一个新的拿的人（开发环境测试邮箱）：同一邮箱每小时最多 5 次验证码（产品规则），多次运行会碰到（2026-10-16 第三次运行）
let RECIPIENT = 'f11-recipient@example.com';
const newRecipient = () => (RECIPIENT = `f11-recipient+${Date.now().toString(36)}@example.com`);
const SAMPLES = [
  { site: 'youtube', url: process.env.VCO_YT_URL ?? 'https://www.youtube.com/watch?v=WNuYUUwbFc0', pv: process.env.VCO_YT_ID ?? 'WNuYUUwbFc0' },
  { site: 'x', url: process.env.VCO_X_URL ?? 'https://x.com/NASA/status/2107850292305818006', pv: process.env.VCO_X_ID ?? '2107850214744698880' },
];
const ONLY = process.env.VCO_ONLY ?? '';
fs.mkdirSync(OUT, { recursive: true });
const sql = (q) => execFileSync('psql', [DB, '-At', '-F', '\t', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uid = (email) => `(select id from users where email='${email}')`;
const work = (email) => sql(`select (select count(*) from jobs where owner_id=${uid(email)}) || '/' || (select count(*) from usage_records where owner_id=${uid(email)})`);
const grants = () => Number(sql(`select count(*) from share_grants where recipient_user_id=${uid(RECIPIENT)}`) || 0);

/** 共享者在这个视频上显示的那份（同 zh-Hans、通用；完整、非模拟、最新） */
function ownerVersion(pv) {
  return sql(`select v.id from subtitle_versions v join videos d on d.id=v.video_id where v.owner_id=${uid(OWNER)} and d.platform_video_id='${pv}' and v.target_language='zh-Hans' and v.domain_id='general' and v.status='complete' and coalesce(v.generation_metadata->>'simulated','')<>'true' order by v.created_at desc limit 1`);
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

/** 测试浏览器资料的副本（不带插件后台缓存），在副本里以拿的人登录 */
function copyProfile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-e2e-f112real-'));
  fs.cpSync(PROFILE, dir, { recursive: true, filter: (src) => !src.includes(`${path.sep}Service Worker`) && !/Singleton/.test(path.basename(src)) });
  return dir;
}

async function loginRecipient(ctx, sw) {
  newRecipient();
  const site = await ctx.newPage();
  await site.goto(`${SITE}/`);
  await site.evaluate(async () => {
    const csrf = decodeURIComponent(document.cookie.split('; ').find((c) => c.startsWith('vco_csrf='))?.slice(9) ?? '');
    await fetch('/api/v1/auth/logout', { method: 'POST', headers: { 'x-vco-csrf': csrf } }).catch(() => undefined);
  });
  // 副本里的插件仍登录着共享者：直接清掉插件本地登录（与插件“登录失效”时清的相同），网站重新登录后插件才会跟随（2026-10-16 第一次运行时漏了这一步）
  await sw.evaluate(async () => {
    await chrome.storage.session.remove(['access', 'captures', 'saved', 'jobs']);
    await chrome.storage.local.remove(['refresh', 'user', 'pending', 'loginNotice']);
  });
  await site.goto(`${SITE}/login?next=/install`);
  await site.fill('#email', RECIPIENT);
  await site.click('#login-form button[type=submit]');
  await site.locator('#otp').waitFor({ timeout: 15000 });
  const r = await (await fetch(`${API}/dev/outbox?email=${encodeURIComponent(RECIPIENT)}`)).json();
  await site.fill('#otp', r.items[0].body.match(/(?<!\d)(\d{6})(?!\d)/)[1]);
  await site.click('#login-form button[type=submit]');
  await site.waitForURL(/\/install/, { timeout: 15000 });
  // 网站在页面打开时让插件跟随登录；没跟上时重新打开一次网站页面再等（2026-10-16 第二次运行 X 段在这里没跟上）
  let ok = { ok: false };
  for (let i = 0; i < 3 && !ok.ok; i++) {
    if (i > 0) await site.goto(`${SITE}/install`);
    ok = await waitFor(() => sw.evaluate(async () => !!(await chrome.storage.local.get('refresh')).refresh), (v) => v, 15000);
  }
  if (!ok.ok) throw new Error('插件没有跟随网站登录为拿的人');
  await site.close();
  // 打开真实网站前先核对：插件面板登录的是拿的人（不对就停下，不打开 YouTube / X）
  const panel = await ctx.newPage();
  await panel.goto(`chrome-extension://${new URL(sw.url()).host}/popup.html`);
  const who = await panel.getByText(RECIPIENT).waitFor({ timeout: 15000 }).then(() => true, () => false);
  await panel.close();
  if (!who) throw new Error('插件面板登录的不是拿的人，没有打开真实网站');
}

/** 只核对复制资料与登录（不打开真实网站） */
async function dryRun() {
  const dir = copyProfile();
  const ctx = await chromium.launchPersistentContext(dir, { channel: 'chromium', headless: false, locale: 'zh-CN', viewport: { width: 1280, height: 860 }, args: launchArgs(EXT_DIR) });
  try {
    const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
    await loginRecipient(ctx, sw);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e) };
  } finally {
    await ctx.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function run(sample, guard) {
  const { site, url, pv } = sample;
  const rec = { site, url, at: new Date().toISOString(), environment: '真实网站 + 真实服务（不调用模型）', checks: {} };
  const ok = (k, v, note) => (rec.checks[k] = { ok: !!v, ...(note === undefined ? {} : { note }) });
  const ver = ownerVersion(pv);
  if (!ver) return { ...rec, result: STATUS.MANUAL, note: '共享者在这个视频上没有可用的完整字幕' };
  const was = sql(`select sharing_enabled || '|' || coalesce(shared_at::text, '') from subtitle_versions where id='${ver}'`);
  sql(`update subtitle_versions set sharing_enabled=true, shared_at=coalesce(shared_at, now()) where id='${ver}'`);
  rec.ownerVersion = ver;
  const dir = copyProfile();
  const ctx = await chromium.launchPersistentContext(dir, { channel: 'chromium', headless: false, locale: 'zh-CN', viewport: { width: 1280, height: 860 }, args: launchArgs(EXT_DIR, { smoke: site === 'youtube' ? 'youtube' : null }) });
  try {
    const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
    await loginRecipient(ctx, sw);
    await sw.evaluate(() => chrome.storage.session.remove(['jobs', 'saved']));
    const page = await ctx.newPage();
    await guard.open(page, url);
    await sleep(7000);
    await guard.check(page, site);
    const cdp = await ctx.newCDPSession(page);
    const before = work(RECIPIENT);
    const g0 = grants();
    const popup = await openPanel(ctx, sw, page);
    ok('realModeNoBanner', (await popup.locator('.sim-banner').count()) === 0, '真实连接时面板没有“模拟模式”提示条');
    ok('recipientLoggedIn', await popup.getByText(RECIPIENT).waitFor({ timeout: 15000 }).then(() => true, () => false), '面板登录的是拿的人'); // 等面板显示出账户再读（第二次运行时读得太早）
    const found = await popup.getByText(/找到别人共享的完整字幕/).waitFor({ timeout: 30000 }).then(() => true, () => false);
    const panel = (await popup.locator('.ext-body').innerText().catch(() => '')).replace(/\n+/g, ' | ');
    ok('foundShared', found, panel.slice(0, 200));
    ok('noOwnerInfo', !panel.includes(OWNER), '面板没有共享者账户');
    await popup.screenshot({ path: path.join(OUT, `${site}-found.png`) });
    if (!found) {
      if (/没能识别|没有找到视频|unrecognized/.test(panel)) rec.platformLimited = `面板没有认出视频：${panel.slice(0, 120)}`;
      throw new Error('面板没有找到共享字幕');
    }
    await popup.getByRole('button', { name: '加载共享字幕' }).click();
    ok('loaded', await popup.getByText('字幕已加载').waitFor({ timeout: 20000 }).then(() => true, () => false));
    ok('sharedBadge', (await popup.locator('#loaded-status .badge').first().innerText().catch(() => '')) === '共享字幕');
    ok('zeroRequests', await popup.getByText('模型请求 0 · 未创建翻译任务').isVisible());
    await popup.screenshot({ path: path.join(OUT, `${site}-loaded.png`) });
    // 跳到第一句有译文的地方，确认浮窗真的显示共享字幕的内容（独立审查中 2：X 原来停在 00:00，只看到状态行）
    const firstMs = Number(sql(`select min(start_ms) from translated_cues where version_id='${ver}' and finalized and target_text<>''`) || 0);
    await page.evaluate((s) => { const v = document.querySelector('video'); if (v) { v.currentTime = s; v.pause(); } }, firstMs / 1000 + 0.3);
    const shown = await waitFor(() => overlay(cdp), (o) => o.visible && o.status === '共享字幕' && o.marked && !!o.target, 20000);
    ok('overlayShared', shown.ok, JSON.stringify(shown.value).slice(0, 200));
    ok('notSimulated', shown.value.sim === '', '浮窗没有“模拟”标识');
    await page.screenshot({ path: path.join(OUT, `${site}-overlay.png`) });
    ok('noJobNoModel', work(RECIPIENT) === before, `拿的人任务数 / 模型调用记录：${before} → ${work(RECIPIENT)}`);
    ok('grant', grants() >= g0 && Number(sql(`select count(*) from share_grants where recipient_user_id=${uid(RECIPIENT)} and version_id='${ver}'`)) === 1, `授权 ${g0} → ${grants()}`);
    await popup.close().catch(() => undefined);
    rec.result = Object.values(rec.checks).every((c) => c.ok) ? STATUS.PASS : STATUS.FAIL;
  } catch (err) {
    rec.error = String(err).slice(0, 300);
    if (err instanceof PlatformLimited) rec.platformLimited = err.signal;
    rec.result = rec.platformLimited ? STATUS.LIMITED : statusOf(err);
  }
  await ctx.close();
  fs.rmSync(dir, { recursive: true, force: true });
  // 共享者那一份恢复原来的共享状态（拿的人的授权保留：已拿到的照常，F11.1）
  const [en, at] = was.split('|');
  sql(`update subtitle_versions set sharing_enabled=${en === 't'}, shared_at=${at ? `'${at}'` : 'null'} where id='${ver}'`);
  return rec;
}

if (process.env.VCO_DRY === '1') {
  console.log(JSON.stringify(await dryRun()));
  process.exit(0);
}
const health = JSON.parse(execFileSync('curl', ['-sf', `${API}/health`], { encoding: 'utf8' }));
const out = { at: new Date().toISOString(), simulated: health.simulated, runs: [] };
if (health.simulated !== false) {
  out.error = '本机服务不是真实模型连接';
} else {
  const guard = new AccessGuard({ script: 'f11_2_smoke' });
  for (const s of SAMPLES) {
    if (ONLY && s.site !== ONLY) continue;
    if (out.runs.some((r) => r.result === STATUS.LIMITED)) {
      out.runs.push({ site: s.site, url: s.url, result: STATUS.MANUAL, note: '本轮已受平台限制，按规则停止，没有打开' });
      continue;
    }
    out.runs.push(await run(s, guard));
  }
}
// 报告用（scripts/report-evidence.mjs 读 results）
out.results = out.error
  ? [{ name: '真实网站冒烟', result: STATUS.MANUAL, note: out.error }]
  : out.runs.map((r) => ({ name: `${r.site === 'youtube' ? 'YouTube' : 'X'} · 加载别人共享的字幕`, result: r.result, checks: r.checks, note: r.result === STATUS.PASS ? undefined : r.platformLimited ?? r.error ?? r.note }));
fs.writeFileSync(path.join(OUT, `smoke-${Date.now()}.json`), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 1));
