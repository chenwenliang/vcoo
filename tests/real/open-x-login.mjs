// 打开测试专用浏览器资料中的 X 登录页，由用户本人登录（P4：执行者不接触密码）。登录成功或 15 分钟后自动关闭。
import { chromium } from '@playwright/test';
import os from 'node:os';
import path from 'node:path';
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EXT_DIR = path.join(ROOT, 'apps/extension/dist');
const PROFILE = process.env.VCO_TEST_PROFILE ?? path.join(os.homedir(), '.vco-test-profile/m2');
const ctx = await chromium.launchPersistentContext(PROFILE, { channel: 'chromium', headless: false, viewport: null, args: [`--disable-extensions-except=${EXT_DIR}`, `--load-extension=${EXT_DIR}`] });
const page = await ctx.newPage();
await page.goto('https://x.com/i/flow/login');
for (let i = 0; i < 180; i++) {
  const c = await ctx.cookies('https://x.com');
  if (c.some((x) => x.name === 'auth_token')) {
    console.log('X 已登录');
    await page.waitForTimeout(3000);
    break;
  }
  await page.waitForTimeout(5000);
}
await ctx.close();
