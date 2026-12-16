// F04.12 交付前真实检查（PLAN-009-v1-F04.12 F04.12-4 ②、Q1）：本机开发服务（真实模式）+ 测试浏览器资料（~/.vco-test-profile/m2 的副本）
// + 测试账户 f07-real：先在本机网站用密码登录、确认插件已登录（helpers.loginAs：网站登录、插件跟着登录；从面板登录由 f04_9 真实脚本覆盖），
// 再在 YouTube、X 各打开用户给的视频 1 次、打开插件面板，只看面板显示已登录、认出视频；
// **不点“开始翻译”、不加载字幕、不调用模型（费用 0）**。结束时（含出错、受限）在面板里退出登录。
// 打开平台页面一律经 guard.open（访问上限、平台限制）；登录不成功就不打开视频（免得浪费当天唯一的一次打开）。
//   set -a; . ~/.config/vco-m0/test-account.env; set +a; node tests/real/f04_12_panel_sites.mjs <结果文件.json> <YouTube 地址> <X 地址>
// VCO_DRYRUN=1：在独立测试服务与本机 YouTube / X 测试页上试跑（dryrun.mjs，模拟，不连真实网站；同 m4_3_dryrun.sh 的准备）。
import { chromium } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AccessGuard, GuardStop, PlatformLimited, STATUS, classify, launchArgs } from './guard.mjs';
import { routeDryX, routeDryYoutube } from './dryrun.mjs';
import * as H from './helpers.mjs';

const [OUT, ...URLS] = process.argv.slice(2);
const EMAIL = process.env.VCO_TEST_EMAIL ?? 'f07-real@example.com';
const PROFILE = process.env.VCO_TEST_PROFILE ?? path.join(os.homedir(), '.vco-test-profile/m2');
const SITE_NAME = { youtube: 'YouTube', x: 'X' };
// 每个网站一条（report-evidence.mjs 按 results 逐条列出）
const out = { at: new Date().toISOString(), env: H.DRY ? `${H.ENV.name}（测试服务 + 模拟模型 + 本机测试页）` : H.ENV.name, results: [] };
const guard = new AccessGuard({ script: 'f04_12_panel_sites.mjs' });
const shot = (p, name) => p.screenshot({ path: OUT.replace(/\.json$/, `-${name}.png`) }).catch(() => undefined);

/** 测试浏览器里的插件用测试账户登录（loginAs 不等校验码稳定，ISS-119：失败时再试一次）；只开本机网站和插件面板 */
async function login(ctx, sw, rec) {
  for (let i = 0; i < 2; i++) {
    try {
      await H.loginAs(ctx, sw, EMAIL);
      return true;
    } catch (e) {
      rec.loginRetries = (rec.loginRetries ?? 0) + 1;
      rec.loginError = String(e?.message ?? e).slice(0, 200);
      await H.sleep(1000);
    }
  }
  return false;
}

/** 面板现在显示的是哪一种（按 popup-video.tsx 的实际界面） */
async function panelState(popup) {
  const account = ((await popup.locator('.ext-account').textContent().catch(() => '')) ?? '').trim();
  const body = await H.panelText(popup);
  const card = ((await popup.locator('.ext-target').first().innerText().catch(() => '')) ?? '').replace(/\s+/g, ' ');
  let kind = 'other';
  if (card) kind = 'card'; // 视频卡片：标题 + “YouTube / X · 当前标签页 · 时间”（Target 组件）
  else if (body.includes(H.T('popup.xFeed'))) kind = 'xFeed'; // 被认成 X 信息流
  else if (body.includes(H.T('popup.detecting'))) kind = 'detecting';
  else if (body.includes(H.T('popup.unrecognized'))) kind = 'unrecognized';
  else if (body.includes(H.T('popup.noVideo'))) kind = 'noVideo';
  else if (body.includes(H.T('popup.serverError'))) kind = 'serverError';
  return { account, body, card, kind };
}
const KIND_TEXT = { xFeed: '面板把页面认成 X 信息流', detecting: '面板 30 秒内一直显示“正在识别当前视频…”', unrecognized: '面板显示“暂时无法识别此页面”', noVideo: '面板显示“打开一个 YouTube 或 X 视频后再点 VCO”', serverError: '面板显示“无法连接 VCO 服务”', other: '面板没有显示视频卡片' };

async function checkSite(url) {
  const c = classify(url);
  const rec = { name: `${H.DRY ? '试跑 · ' : ''}${c ? SITE_NAME[c.site] : url}：登录后打开面板（不生成字幕）`, url };
  out.results.push(rec);
  if (!c) {
    rec.result = STATUS.MANUAL;
    rec.note = '不是 YouTube / X 视频地址';
    return;
  }
  const dir = H.copyProfile(PROFILE, 'vco-f0412-');
  const ctx = await chromium.launchPersistentContext(dir, { channel: 'chromium', headless: false, locale: 'zh-CN', viewport: { width: 1280, height: 860 }, args: launchArgs(H.ENV.ext, c.site === 'youtube' && !H.DRY ? { smoke: 'youtube' } : {}) });
  if (H.DRY) {
    await routeDryYoutube(ctx);
    await routeDryX(ctx);
  }
  let sw;
  let loggedIn = false;
  try {
    sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
    // 1. 先登录（不打开平台网站）
    loggedIn = await login(ctx, sw, rec);
    if (!loggedIn) {
      rec.result = STATUS.MANUAL;
      rec.note = `登录测试账户没有成功（测试步骤问题，不是产品结论；没有打开视频）：${rec.loginError}`;
      return;
    }
    // 2. 打开视频（经 guard），等页面稳定后再查一次平台限制
    const page = await ctx.newPage();
    await guard.open(page, url);
    await H.sleep(8000);
    await guard.check(page, c.site);
    await shot(page, `${c.site}-page`);
    // 3. 打开面板：已登录、显示这个视频的卡片（平台名 + 当前标签页）；不点任何按钮
    const popup = await H.openPanel(ctx, sw, page);
    const seen = await H.waitFor(() => panelState(popup), (v) => v.kind !== 'detecting' && v.kind !== 'other', 30000);
    const v = seen.value;
    rec.panelAccount = v.account;
    rec.panelCard = v.card.slice(0, 200);
    rec.panelText = v.body.slice(0, 400);
    rec.panelKind = v.kind;
    await shot(popup, `${c.site}-panel`);
    const accountOk = v.account.includes(EMAIL);
    const cardOk = v.kind === 'card' && v.card.includes(SITE_NAME[c.site]) && v.card.includes(H.T('popup.currentTab'));
    rec.result = accountOk && cardOk ? STATUS.PASS : STATUS.FAIL;
    if (rec.result !== STATUS.PASS) rec.note = [accountOk ? '' : `面板账户是「${v.account}」，不是 ${EMAIL}`, cardOk ? '' : v.kind === 'card' ? `视频卡片文字「${rec.panelCard}」没有平台名或“当前标签页”` : KIND_TEXT[v.kind]].filter(Boolean).join('；');
    await popup.close();
  } catch (e) {
    if (e instanceof PlatformLimited) {
      rec.result = STATUS.LIMITED;
      rec.platformLimited = e.message;
    } else if (e instanceof GuardStop) {
      rec.result = STATUS.MANUAL;
      rec.note = `超出访问上限，没有打开：${e.message}`;
    } else {
      rec.result = STATUS.FAIL;
      rec.error = String(e?.message ?? e).slice(0, 400);
    }
  } finally {
    // 4. 收尾：登录过就在面板里退出（网站一起退出），记下是否成功
    if (loggedIn && sw) {
      try {
        const p = await ctx.newPage();
        await p.goto(`chrome-extension://${new URL(sw.url()).host}/popup.html`);
        await p.getByRole('button', { name: H.T('popup.logout') }).click({ timeout: 10000 });
        await p.locator('.ext-account').filter({ hasText: H.T('popup.notLoggedIn') }).waitFor({ timeout: 10000 });
        rec.loggedOutAtEnd = true;
        await p.close();
      } catch (e) {
        rec.loggedOutAtEnd = false;
        rec.logoutError = String(e?.message ?? e).slice(0, 200);
      }
    }
    await ctx.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const problem = H.envProblem();
if (problem || !H.TEST_PASSWORD) {
  out.results.push({ name: 'YouTube / X：登录后打开面板（不生成字幕）', result: STATUS.MANUAL, note: problem || '没有设置 VCO_REAL_TEST_PASSWORD' });
} else {
  for (const url of URLS) {
    if (guard.stopped) {
      // 前一个网站受平台限制：本轮停止，这一个不打开
      const c = classify(url);
      out.results.push({ name: `${H.DRY ? '试跑 · ' : ''}${c ? SITE_NAME[c.site] : url}：登录后打开面板（不生成字幕）`, url, result: STATUS.LIMITED, platformLimited: `前一个网站受平台限制（${guard.stopped}），本轮停止，没有打开` });
      continue;
    }
    await checkSite(url);
  }
}
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');
console.log(JSON.stringify(out.results.map((r) => [r.name, r.result, r.platformLimited ?? r.error ?? r.note ?? ''])));
