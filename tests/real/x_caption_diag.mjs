// ISS-059 排查（M2.9，用户 2026-10-13 同意今天再打开 X NASA 最多 2 次）：X 创作者字幕为什么认不出来。
// 打开一次帖子页（经 guard），用浏览器调试通道（CDP Network，网页看不到）记录：播放清单（.m3u8）是用哪种方式下载的（Fetch / XHR / 其他）、
// 主播放清单里有没有字幕轨道（TYPE=SUBTITLES）、字幕地址；同时看插件面板认出的来源。不点“开始翻译”，不调用模型。
//   node tests/real/x_caption_diag.mjs <帖子地址>
// 结果写 docs/m2/M2.9/evidence/real/x-caption-diag.json。不用 AutomationControlled（X）。
import { chromium } from '@playwright/test';
import { AccessGuard, classify, launchArgs, PlatformLimited } from './guard.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EXT_DIR = path.join(ROOT, 'apps/extension/dist');
const OUT = path.join(ROOT, 'docs/m2/M2.9/evidence/real');
const PROFILE = path.join(os.homedir(), '.vco-test-profile/m2');
const url = process.argv[2];
const video = classify(url)?.video;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rec = { url, at: new Date().toISOString(), playlists: [], other_media: 0 };

fs.rmSync(path.join(PROFILE, 'Default', 'Service Worker'), { recursive: true, force: true });
const ctx = await chromium.launchPersistentContext(PROFILE, { channel: 'chromium', headless: false, locale: 'zh-CN', viewport: { width: 1280, height: 860 }, args: launchArgs(EXT_DIR) });
try {
  const guard = new AccessGuard({ script: 'x_caption_diag', allowToday: { [video]: 3 } });
  const page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Network.enable');
  const reqs = new Map();
  cdp.on('Network.requestWillBeSent', (e) => { if (/\.m3u8(\?|$)/.test(e.request.url)) reqs.set(e.requestId, { url: e.request.url.replace(/\?.*$/, ''), type: e.type, initiator: e.initiator?.type }); });
  cdp.on('Network.loadingFinished', async (e) => {
    const r = reqs.get(e.requestId);
    if (!r) return;
    try {
      const { body } = await cdp.send('Network.getResponseBody', { requestId: e.requestId });
      r.master = body.includes('#EXT-X-STREAM-INF');
      r.subtitles = body.split('\n').filter((l) => l.startsWith('#EXT-X-MEDIA:') && l.includes('TYPE=SUBTITLES')).map((l) => l.replace(/URI="[^"]*"/, 'URI=…'));
    } catch (err) {
      r.body_error = String(err).slice(0, 80);
    }
    rec.playlists.push(r);
  });
  await guard.open(page, url);
  await sleep(7000);
  await guard.check(page, 'x');
  await page.locator('[data-testid="videoPlayer"] video').first().click({ timeout: 15000 }).catch(() => undefined);
  await page.evaluate(() => document.querySelector('[data-testid="videoPlayer"] video')?.play().catch(() => undefined));
  await sleep(8000);
  rec.page = await page.evaluate(() => {
    const native = (f) => /\[native code\]/.test(Function.prototype.toString.call(f));
    return { fetchNative: native(window.fetch), xhrOpenNative: native(XMLHttpRequest.prototype.open), textTracks: [...(document.querySelector('[data-testid="videoPlayer"] video')?.textTracks ?? [])].map((t) => `${t.kind}:${t.language}:${t.label}`) };
  });
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  const popupP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('popup.html'), timeout: 10000 });
  await page.bringToFront();
  await sw.evaluate(() => chrome.windows.create({ url: chrome.runtime.getURL('popup.html'), type: 'popup', width: 380, height: 900, focused: false }));
  const popup = await popupP;
  await popup.waitForLoadState();
  await popup.selectOption('#target-language', 'ko');
  await sleep(8000);
  rec.panel_source = (await popup.locator('.source-step').allInnerTexts().catch(() => [])).join(' | ');
  await popup.screenshot({ path: path.join(OUT, 'x-caption-diag-panel.png'), fullPage: true });
} catch (err) {
  rec.error = String(err).slice(0, 300);
  if (err instanceof PlatformLimited) rec.platformLimited = err.signal;
}
await ctx.close();
fs.writeFileSync(path.join(OUT, 'x-caption-diag.json'), JSON.stringify(rec, null, 2));
console.log(JSON.stringify(rec, null, 1));
