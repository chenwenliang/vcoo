// 注意（2026-10-17 ISS-085）：“只有 X 自动生成字幕 → 视频声音”是 ISS-082 时的规则，已被 ISS-085 改为“X 平台自动字幕 → 翻译”；
// 本脚本只作 ISS-082 的历史记录，不再用来判断现在的行为（现在用 m2_9_smoke.mjs 的 *-xauto 格子）。
// ISS-082 修复后真实验证（PLAN-006-v2-ISS-082 T3，用户 2026-10-17 确认 Q2：thepage_jp 与 NASA 各打开 1 次，只看面板，不调用模型）。
// 测试浏览器资料复制一份 → 新建测试账户登录 VCO（开发收件箱验证码，m3_9_smoke 的做法）→ 依次打开两条 X 帖子（经 guard），
// 播放后打开插件面板，记录面板显示的字幕来源与播放清单里的字幕轨道（含人工 / 自动标记）。不点“开始翻译”。
// 同时记录插件后台发给本机 API 的“认出视频”请求里的字幕轨道（caption_tracks），确认面板显示“视频声音”是因为认出了自动字幕、而不是字幕清单没加载。
//   node tests/real/iss082_verify.mjs [名称…]   （名称：thepage_jp / nasa，不写为两个都跑）
// 结果写 docs/m4/ISS-082/evidence/real/。不用 AutomationControlled（X）。
import { chromium } from '@playwright/test';
import { AccessGuard, classify, launchArgs, PlatformLimited } from './guard.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EXT_DIR = path.join(ROOT, 'apps/extension/dist');
const OUT = path.resolve(ROOT, process.env.VCO_OUT ?? 'docs/m4/ISS-082/evidence/real'); // 之后重查写到别处，不覆盖已验收的证据
const PROFILE = process.env.VCO_TEST_PROFILE ?? path.join(os.homedir(), '.vco-test-profile/m2');
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco';
const SITE = 'http://127.0.0.1:8710';
const API = 'http://127.0.0.1:8700/api/v1';
const RUNS = [
  { name: 'thepage_jp', url: 'https://x.com/thepage_jp/status/2110969658270716304', expect: '只有 X 自动生成字幕 → 视频声音', opensToday: Number(process.env.VCO_OPENS_TODAY ?? 2) }, // 00:04 排查已开过 1 次；之后再开须用户同意
  { name: 'nasa', url: 'https://x.com/NASA/status/2107850292305818006', expect: '创作者字幕 → 人工字幕', opensToday: Number(process.env.VCO_NASA_OPENS_TODAY ?? 1) }, // 用户 2026-10-17 12:5x 要求重查 NASA 字幕轨道标记：当天第 2 次
].filter((r) => process.argv.length <= 2 || process.argv.slice(2).includes(r.name));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sql = (q) => execFileSync('psql', [DB, '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' }).trim();
const attrs = (line) => Object.fromEntries([...line.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)].filter(([, k]) => k !== 'URI').map(([, k, v]) => [k, v.replace(/^"|"$/g, '')]));
fs.mkdirSync(OUT, { recursive: true });

async function login(ctx, sw, email) {
  const site = await ctx.newPage();
  await ctx.clearCookies({ domain: '127.0.0.1' });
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
  for (let i = 0; i < 30 && !(await sw.evaluate(async () => !!(await chrome.storage.local.get('refresh')).refresh)); i++) await sleep(500);
  await site.close();
}

const email = `iss082+${Date.now().toString(36)}@example.com`;
const results = { at: new Date().toISOString(), environment: '真实 X（只读，不调用模型）+ 本机开发服务', account: email, runs: [] };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-e2e-iss082v-'));
fs.cpSync(PROFILE, dir, { recursive: true, filter: (src) => !src.includes(`${path.sep}Service Worker`) && !/Singleton/.test(path.basename(src)) });
const ctx = await chromium.launchPersistentContext(dir, { channel: 'chromium', headless: false, locale: 'zh-CN', viewport: { width: 1280, height: 860 }, args: launchArgs(EXT_DIR) });
try {
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  await login(ctx, sw, email);
  // 只在测试浏览器里旁听插件后台发出的“认出视频”请求（不改请求）
  await sw.evaluate(() => {
    const orig = self.fetch;
    self.__resolved = [];
    self.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.includes('/videos/resolve') && init?.body) try { self.__resolved.push(JSON.parse(init.body)); } catch { /* 非 JSON */ }
      return orig(input, init);
    };
  });
  const guard = new AccessGuard({ script: 'iss082_verify', allowToday: Object.fromEntries(RUNS.map((r) => [classify(r.url).video, r.opensToday])) });
  for (const run of RUNS) {
    const rec = { name: run.name, url: run.url, expect: run.expect, subtitleTracks: [] };
    results.runs.push(rec);
    try {
      const page = await ctx.newPage();
      page.on('response', async (r) => {
        if (!/\.m3u8(\?|$)/.test(r.url())) return;
        const body = await r.text().catch(() => '');
        if (body.includes('#EXT-X-STREAM-INF')) for (const l of body.split('\n').filter((x) => x.startsWith('#EXT-X-MEDIA:') && x.includes('TYPE=SUBTITLES'))) rec.subtitleTracks.push(attrs(l.slice('#EXT-X-MEDIA:'.length)));
      });
      await guard.open(page, run.url);
      await sleep(7000);
      await guard.check(page, 'x');
      await page.locator('[data-testid="videoPlayer"] video').first().click({ timeout: 15000 }).catch(() => undefined);
      await page.evaluate(() => document.querySelector('[data-testid="videoPlayer"] video')?.play().catch(() => undefined));
      await sleep(8000);
      const popupP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('popup.html'), timeout: 10000 });
      await page.bringToFront();
      await sw.evaluate(() => chrome.windows.create({ url: chrome.runtime.getURL('popup.html'), type: 'popup', width: 380, height: 900, focused: false }));
      const popup = await popupP;
      await popup.waitForLoadState();
      await sleep(8000);
      rec.panelSource = (await popup.locator('.source-step').allInnerTexts().catch(() => [])).join(' | ');
      rec.panel = (await popup.locator('.ext-body').innerText().catch(() => '')).replace(/\n+/g, ' | ').slice(0, 500);
      rec.resolveProbes = (await sw.evaluate(() => self.__resolved.splice(0))).map((b) => ({ video: b.platform_video_id, probe: b.probe }));
      await popup.screenshot({ path: path.join(OUT, `${run.name}-panel.png`), fullPage: true });
      await page.screenshot({ path: path.join(OUT, `${run.name}-page.png`) });
      await popup.close();
      await page.close();
    } catch (err) {
      rec.error = String(err).slice(0, 300);
      if (err instanceof PlatformLimited) { rec.platformLimited = err.signal; break; }
    }
  }
  results.jobsStarted = Number(sql(`select count(*) from jobs where owner_id=(select id from users where email='${email}')`) || 0);
  results.usageRecords = Number(sql(`select count(*) from usage_records where owner_id=(select id from users where email='${email}')`) || 0);
} catch (err) {
  results.error = String(err).slice(0, 300);
}
await ctx.close();
fs.rmSync(dir, { recursive: true, force: true });
fs.writeFileSync(path.join(OUT, `iss082-verify-${Date.now()}.json`), JSON.stringify(results, null, 2));
console.log(JSON.stringify(results, null, 1));
