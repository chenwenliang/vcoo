// F07.1 真实站点识别测试（手动运行，依赖外网与本机服务 scripts/dev.sh）。
// 用测试专用浏览器资料（默认 ~/.vco-test-profile/m2，可由用户在其中登录 X，P4），加载 apps/extension/dist，
// 在真实 YouTube / X 页面上打开工具栏面板，记录识别结果与截图到 docs/m2/F07.1/real/。
// 不调用模型、不产生费用。用法：node tests/real/f07_1.mjs [样本名…]
import { chromium } from '@playwright/test';
import { AccessGuard, GuardStop, launchArgs, PlatformLimited, STATUS, statusOf } from './guard.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EXT_DIR = path.join(ROOT, 'apps/extension/dist');
const EXT_ID = fs.readFileSync(path.join(ROOT, 'apps/extension/dev-extension-id.txt'), 'utf8').trim();
// 回归运行可用 VCO_REAL_OUT 指向其他目录，避免覆盖 F07.1 已验收的证据
const OUT = process.env.VCO_REAL_OUT ? path.resolve(ROOT, process.env.VCO_REAL_OUT) : path.join(ROOT, 'docs/m2/F07.1/real');
const PROFILE = process.env.VCO_TEST_PROFILE ?? path.join(os.homedir(), '.vco-test-profile/m2');
const BASE = 'http://127.0.0.1:8710';
const LOCALE = process.env.VCO_LOCALE ?? 'zh-CN';

// 样本：expect 为预期面板状态（人工判读依据），不强行断言平台内容（平台会变）
const SAMPLES = [
  { name: 'yt-manual', url: 'https://www.youtube.com/watch?v=RcGyVTAoXEU', expect: '人工字幕（TED，多语言）' },
  { name: 'yt-auto-only', url: 'https://www.youtube.com/watch?v=jTW777ENc3c', expect: '只有自动字幕 → 录视频声音' },
  { name: 'yt-no-caption', url: 'https://www.youtube.com/watch?v=ho1dnlME6DY', expect: '无字幕 → 录视频声音' },
  { name: 'yt-shorts', url: 'https://www.youtube.com/shorts/gduYQKmz05M', expect: 'Shorts 识别' },
  { name: 'yt-live', url: 'https://www.youtube.com/watch?v=jfKfPfyJRdk', expect: '24 小时直播 → 不可开始（直播或受限）' },
  { name: 'yt-live-search', url: 'https://www.youtube.com/results?search_query=news+live&sp=EgJAAQ%253D%253D', pickFirst: true, expect: '搜索“正在直播”取第一个 → 直播不可开始' },
  { name: 'yt-spa', url: 'https://www.youtube.com/watch?v=RcGyVTAoXEU', spa: true, expect: '页内点推荐视频后识别为新视频' },
  { name: 'yt-home', url: 'https://www.youtube.com/', expect: '不是视频页' },
  { name: 'x-detail', url: 'https://x.com/NASA/status/2107850292305818006', expect: 'X 帖子视频（视频编号 ≠ 帖子编号）' },
  { name: 'x-detail-nhk', url: 'https://x.com/NHKWORLD_News/status/2107795626633425244', expect: 'X 帖子视频' },
  { name: 'x-multi', url: 'https://x.com/TBLightning/status/1784374248020001256', expect: '一帖三个视频，可选择（用户提供样本）' },
  { name: 'x-youtube-link', url: 'https://x.com/tenken_official/status/2108029631291076880', expect: '帖子里只有 YouTube 链接 → 在 YouTube 打开（用户提供样本）' },
  { name: 'other-site', url: 'https://example.com/', expect: '不是视频页' },
];
// 额外样本可经环境变量加入（如年龄受限、超过 2 小时、X 一帖多视频、YouTube 链接帖）：VCO_EXTRA='name|url|expect;…'
for (const s of (process.env.VCO_EXTRA ?? '').split(';').filter(Boolean)) {
  const [name, url, expect] = s.split('|');
  SAMPLES.push({ name, url, expect });
}

// 默认只跑在访问上限内的样本（YouTube 3、X 2）；其余样本由本机样本测试覆盖，需要时点名运行（仍受上限约束）
const DEFAULT = ['yt-manual', 'yt-auto-only', 'yt-shorts', 'x-detail', 'x-multi', 'other-site'];
const only = process.argv.slice(2).length ? process.argv.slice(2) : DEFAULT;
// 访问规则（ISS-032）：经 guard.mjs 打开页面（上限、间隔、同一视频每天 1 次、平台限制即停）；结果为四种状态之一。
const guard = new AccessGuard({ script: 'f07_1' });
fs.mkdirSync(OUT, { recursive: true });

async function ensureLogin(ctx) {
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  const logged = await sw.evaluate(async () => !!(await chrome.storage.local.get('refresh')).refresh);
  if (logged) return;
  // 用开发期本机收件箱登录测试账户，再由网站让插件跟随登录（M1 ISS-011 流程）
  const email = 'f07-real@example.com';
  const page = await ctx.newPage();
  await page.goto(`${BASE}/login`);
  await page.fill('#email', email);
  await page.click('#login-form button[type=submit]');
  await page.waitForSelector('#otp');
  const r = await page.request.get(`${BASE}/api/v1/dev/outbox?email=${encodeURIComponent(email)}`);
  const code = (await r.json()).items[0].body.match(/(?<!\d)(\d{6})(?!\d)/)[1];
  await page.fill('#otp', code);
  await page.click('#login-form button[type=submit]');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'));
  await page.goto(`${BASE}/install`);
  for (let i = 0; i < 30 && !(await sw.evaluate(async () => !!(await chrome.storage.local.get('refresh')).refresh)); i++) await page.waitForTimeout(500);
  await page.close();
}

/**
 * 打开面板：自动化浏览器中 chrome.action.openPopup 打开的工具栏面板无法被测试工具接管，
 * 因此把同一个 popup.html 放在一个不抢焦点的小窗口中打开——面板询问的“当前窗口”仍是视频所在窗口，
 * 与用户点击工具栏图标时的识别路径相同。
 */
async function openPanel(ctx, page) {
  await page.bringToFront();
  const sw = ctx.serviceWorkers()[0];
  const popupP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('popup.html'), timeout: 10000 });
  await sw.evaluate(() => chrome.windows.create({ url: chrome.runtime.getURL('popup.html'), type: 'popup', width: 380, height: 760, focused: false }));
  const popup = await popupP;
  await popup.waitForLoadState();
  // 等到识别结束（不再显示“正在识别”）
  await popup.waitForFunction(() => !/正在识别|Detecting|確認しています/.test(document.body.innerText) && document.querySelector('.ext-body'), null, { timeout: 15000 }).catch(() => undefined);
  return popup;
}

const ctx = await chromium.launchPersistentContext(PROFILE, {
  channel: 'chromium',
  headless: false,
  locale: LOCALE,
  viewport: { width: 1280, height: 860 },
  args: launchArgs(EXT_DIR),
});
await ensureLogin(ctx);
// 面板界面语言：经面板自己的语言切换设置（登录后随账户保存）
if (process.env.VCO_UI_LANG) {
  const p = await ctx.newPage();
  await p.goto(`chrome-extension://${EXT_ID}/popup.html`);
  await p.selectOption('#ext-lang', process.env.VCO_UI_LANG);
  await p.waitForTimeout(1000);
  await p.close();
}
const results = [];
for (const s of SAMPLES) {
  if (only.length && !only.includes(s.name)) continue;
  const page = await ctx.newPage();
  const rec = { name: s.name, url: s.url, expect: s.expect };
  try {
    await guard.open(page, s.url);
    await page.waitForTimeout(6000);
    if (s.pickLong) {
      // 只点时长标记为 3 小时以上的搜索结果（跳过广告与短视频）
      rec.clicked = await page.evaluate(() => {
        for (const r of document.querySelectorAll('ytd-video-renderer')) {
          const d = r.querySelector('ytd-thumbnail-overlay-time-status-renderer, badge-shape')?.textContent?.trim() ?? '';
          const m = d.match(/^(\d+):\d{2}:\d{2}$/);
          const a = r.querySelector('a#thumbnail[href*="/watch?v="]');
          if (m && Number(m[1]) >= 3 && a) {
            a.click();
            return `${a.getAttribute('href')} (${d})`;
          }
        }
        return null;
      });
      await page.waitForTimeout(7000);
      rec.urlAfter = page.url();
    }
    if (s.spa || s.pickFirst) {
      // 页内点击推荐视频 / 搜索结果（单页应用跳转，不重新加载页面），等新视频开始
      const scope = s.spa ? '#secondary' : 'ytd-search';
      const href = await page.evaluate((scope) => {
        const cur = new URL(location.href).searchParams.get('v');
        const a = [...document.querySelectorAll(`${scope} a[href*="/watch?v="]`)].find((x) => x.getBoundingClientRect().width > 0 && new URL(x.href).searchParams.get('v') !== cur);
        if (!a) return null;
        a.click();
        return a.getAttribute('href');
      }, scope);
      rec.clicked = href;
      await page.waitForTimeout(7000);
      rec.urlAfter = page.url();
    }
    if (s.url.includes('x.com')) {
      // X：滚到视频处并播放，让播放器加载（字幕清单在加载后才知道）
      const v = page.locator('article video').first();
      if (await v.count()) {
        await v.scrollIntoViewIfNeeded().catch(() => undefined);
        await v.evaluate((el) => el.play().catch(() => undefined)).catch(() => undefined);
        await page.waitForTimeout(4000);
      }
    }
    const popup = await openPanel(ctx, page);
    rec.panel = (await popup.locator('.ext-body').innerText()).replace(/\n+/g, ' | ');
    if (await popup.locator('#ext-target').count()) {
      // 一帖多视频：切换到第 2 个视频，确认面板改为该视频
      const second = await popup.locator('#ext-target option').nth(1).getAttribute('value');
      await popup.selectOption('#ext-target', second);
      await popup.waitForFunction((v) => document.querySelector('#ext-target')?.value === v, second, { timeout: 15000 });
      rec.switchedTo = second;
      await popup.screenshot({ path: path.join(OUT, `${s.name}-panel-switched.png`) });
    }
    rec.selects = await popup.locator('select').evaluateAll((els) => els.map((e) => ({ id: e.id, value: e.value, options: e.options.length })));
    rec.startDisabled = await popup.getByRole('button', { name: /开始翻译|Start translating|翻訳を開始/ }).isDisabled().catch(() => null);
    const tag = process.env.VCO_UI_LANG ? `-${process.env.VCO_UI_LANG}` : '';
    await popup.screenshot({ path: path.join(OUT, `${s.name}-panel${tag}.png`) });
    await page.screenshot({ path: path.join(OUT, `${s.name}-page.png`) });
    await popup.close().catch(() => undefined);
    rec.status = STATUS.MANUAL; // 面板结果由人工对照 expect 判读
  } catch (e) {
    rec.error = String(e).slice(0, 300);
    rec.status = statusOf(e);
  }
  results.push(rec);
  console.log(JSON.stringify(rec));
  await page.close();
  if (rec.status === STATUS.LIMITED || rec.status === STATUS.MANUAL && rec.error) break; // 平台限制或超出上限：停止本轮，不重试
}
const file = path.join(OUT, `results-${process.env.VCO_UI_LANG ?? 'zh'}.json`);
fs.writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), chrome: ctx.browser()?.version() ?? null, locale: LOCALE, results }, null, 2));
console.log('saved', file);
await ctx.close();
