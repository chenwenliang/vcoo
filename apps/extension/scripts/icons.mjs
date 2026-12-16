// 用本机 Chrome 把 VCO 标志（字幕黄底 + 黑色线条，与网站 logo-mark 相同）渲染为插件图标。
import { chromium } from '@playwright/test';
const out = new URL('../public/icons/', import.meta.url).pathname;
const svg = (n) => `<svg xmlns="http://www.w3.org/2000/svg" width="${n}" height="${n}" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="#FFD400"/><path d="M3 12h4l3-8 4 16 3-8h4" fill="none" stroke="#141414" stroke-width="${n <= 16 ? 2.4 : 2}" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const browser = await chromium.launch({ channel: 'chrome' });
const page = await browser.newPage();
for (const n of [16, 32, 48, 128]) {
  await page.setViewportSize({ width: n, height: n });
  await page.setContent(`<html><body style="margin:0;background:transparent">${svg(n)}</body></html>`);
  await page.locator('svg').screenshot({ path: `${out}${n}.png`, omitBackground: true });
}
await browser.close();
console.log('icons ok');
