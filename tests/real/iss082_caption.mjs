// ISS-082 排查（用户 2026-10-16 22 时“同意”，10-17 执行）：X thepage_jp 的日语字幕是作者上传的还是 X 自动生成的，
// 以及测试浏览器能不能认出。打开一次帖子页（经 guard），用浏览器调试通道（CDP Network，网页看不到）记录：
//   - 播放清单里每条字幕轨道（#EXT-X-MEDIA TYPE=SUBTITLES）的全部属性（NAME、LANGUAGE、AUTOSELECT、DEFAULT、CHARACTERISTICS 等）；
//   - 字幕分段播放清单与第一段字幕文件的开头几行（看是否带“え”等口头语、是否有自动生成标记）；
//   - 插件面板认出的来源（人工字幕 / 视频声音）。
// 不点“开始翻译”，不调用模型。不用 AutomationControlled（X）。
//   node tests/real/iss082_caption.mjs [帖子地址]
// 结果写 docs/m3/M3.9/evidence/iss082/。
import { chromium } from '@playwright/test';
import { AccessGuard, launchArgs, PlatformLimited } from './guard.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EXT_DIR = path.join(ROOT, 'apps/extension/dist');
const OUT = path.join(ROOT, 'docs/m3/M3.9/evidence/iss082');
const PROFILE = process.env.VCO_TEST_PROFILE ?? path.join(os.homedir(), '.vco-test-profile/m2');
const url = process.argv[2] ?? 'https://x.com/thepage_jp/status/2110969658270716304';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
fs.mkdirSync(OUT, { recursive: true });
const rec = { url, at: new Date().toISOString(), environment: '真实 X（只读，不调用模型）', playlists: [], subtitleTracks: [], subtitleSamples: [] };

// 复制测试浏览器资料再打开（不改动原资料里的登录）
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-e2e-iss082-'));
fs.cpSync(PROFILE, dir, { recursive: true, filter: (src) => !src.includes(`${path.sep}Service Worker`) && !/Singleton/.test(path.basename(src)) });
const ctx = await chromium.launchPersistentContext(dir, { channel: 'chromium', headless: false, locale: 'zh-CN', viewport: { width: 1280, height: 860 }, args: launchArgs(EXT_DIR) });
const attrs = (line) => Object.fromEntries([...line.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)].map(([, k, v]) => [k, k === 'URI' ? '…' : v.replace(/^"|"$/g, '')]));
try {
  const guard = new AccessGuard({ script: 'iss082_caption' });
  const page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Network.enable');
  const reqs = new Map();
  cdp.on('Network.requestWillBeSent', (e) => {
    const u = e.request.url;
    if (/\.m3u8(\?|$)|\.vtt(\?|$)|subtitle/i.test(u)) reqs.set(e.requestId, { url: u.replace(/\?.*$/, ''), type: e.type });
  });
  cdp.on('Network.loadingFinished', async (e) => {
    const r = reqs.get(e.requestId);
    if (!r) return;
    try {
      const { body, base64Encoded } = await cdp.send('Network.getResponseBody', { requestId: e.requestId });
      const text = base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body;
      if (text.includes('#EXT-X-STREAM-INF')) {
        r.master = true;
        for (const l of text.split('\n').filter((x) => x.startsWith('#EXT-X-MEDIA:') && x.includes('TYPE=SUBTITLES'))) rec.subtitleTracks.push({ from: r.url, ...attrs(l.slice('#EXT-X-MEDIA:'.length)) });
      } else if (/WEBVTT/.test(text)) {
        rec.subtitleSamples.push({ url: r.url, head: text.split('\n').slice(0, 30).join('\n') });
      } else if (/\.m3u8/.test(r.url) && /subtitle|vtt/i.test(text)) {
        r.subtitlePlaylistHead = text.split('\n').slice(0, 12).join('\n').replace(/https?:\/\/\S+/g, '…');
      }
    } catch (err) {
      r.bodyError = String(err).slice(0, 80);
    }
    rec.playlists.push(r);
  });
  await guard.open(page, url);
  await sleep(7000);
  await guard.check(page, 'x');
  await page.locator('[data-testid="videoPlayer"] video').first().click({ timeout: 15000 }).catch(() => undefined);
  await page.evaluate(() => document.querySelector('[data-testid="videoPlayer"] video')?.play().catch(() => undefined));
  await sleep(8000);
  // 打开播放器自己的字幕（CC 按钮），让播放器下载字幕文件
  const cc = page.locator('[data-testid="videoPlayer"] button[aria-label*="字幕"], [data-testid="videoPlayer"] button[aria-label*="aption"]').first();
  rec.ccButton = await cc.isVisible().catch(() => false);
  if (rec.ccButton) { await cc.click().catch(() => undefined); await sleep(6000); }
  rec.page = await page.evaluate(() => ({ textTracks: [...(document.querySelector('[data-testid="videoPlayer"] video')?.textTracks ?? [])].map((t) => `${t.kind}:${t.language}:${t.label}`) }));
  await page.screenshot({ path: path.join(OUT, 'page.png') });
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  const popupP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('popup.html'), timeout: 10000 });
  await page.bringToFront();
  await sw.evaluate(() => chrome.windows.create({ url: chrome.runtime.getURL('popup.html'), type: 'popup', width: 380, height: 900, focused: false }));
  const popup = await popupP;
  await popup.waitForLoadState();
  await sleep(8000);
  rec.panel = (await popup.locator('.ext-body').innerText().catch(() => '')).replace(/\n+/g, ' | ').slice(0, 400);
  await popup.screenshot({ path: path.join(OUT, 'panel.png'), fullPage: true });
} catch (err) {
  rec.error = String(err).slice(0, 300);
  if (err instanceof PlatformLimited) rec.platformLimited = err.signal;
}
await ctx.close();
fs.rmSync(dir, { recursive: true, force: true });
fs.writeFileSync(path.join(OUT, `iss082-${Date.now()}.json`), JSON.stringify(rec, null, 2));
console.log(JSON.stringify(rec, null, 1));
