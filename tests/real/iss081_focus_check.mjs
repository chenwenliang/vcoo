// ISS-081 排查（2026-10-16 用户“请排查一次”；不访问平台网站、不调用模型）：
// 测试脚本把面板开成单独的小窗口（chrome.windows.create，focused:false）。插件后台取“当前窗口里正在显示的标签页”
// （tabs.query({active, currentWindow})）。这里反复开面板小窗口，记录插件后台此时取到的是哪个页面：
// 取到面板自己（popup.html）就会显示“打开一个 YouTube 或 X 视频后再点 VCO”。
import { chromium } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EXT_DIR = path.join(ROOT, 'apps/extension/dist');
const N = Number(process.argv[2] ?? 20);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-e2e-iss081-'));
const ctx = await chromium.launchPersistentContext(dir, { channel: 'chromium', headless: false, args: [`--disable-extensions-except=${EXT_DIR}`, `--load-extension=${EXT_DIR}`] });
const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
const page = await ctx.newPage();
await page.goto('http://127.0.0.1:8710/'); // 本机网站，代表“看视频的页面”
const out = { runs: [] };
for (let i = 0; i < N; i++) {
  // 与 m3_9_smoke 相同的开面板方式；中间穿插“新开再关一个页面”（换人登录时会这样）
  if (i % 2 === 1) { const t = await ctx.newPage(); await t.goto('about:blank'); await t.close(); }
  const popupP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('popup.html'), timeout: 10000 });
  await page.bringToFront();
  await sw.evaluate(() => chrome.windows.create({ url: chrome.runtime.getURL('popup.html'), type: 'popup', width: 380, height: 760, focused: false }));
  const popup = await popupP;
  await popup.waitForLoadState();
  await new Promise((r) => setTimeout(r, 800));
  const seen = await sw.evaluate(async () => {
    const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
    const popups = (await chrome.windows.getAll({ windowTypes: ['popup'] })).map((w) => w.id);
    const w = t ? await chrome.windows.get(t.windowId) : null;
    return { tabWindowType: w?.type ?? null, inPopupWindow: !!t && popups.includes(t.windowId) };
  });
  // 本机网站对插件不开放网址读取，所以按“取到的标签页在哪种窗口”判断：在面板小窗口里 = 取错
  out.runs.push({ i, ...seen, wrong: seen.inPopupWindow || seen.tabWindowType === null });
  await popup.close();
}
out.wrong = out.runs.filter((r) => r.wrong).length;
await ctx.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log(JSON.stringify(out, null, 1));
