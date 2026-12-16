// PLAN-038-v1 C 部分（ISS-240）交付前真实检查（Plan 第七节“真实检查”）：本机开发服务（真实模式）+ 测试浏览器资料里的测试账户 f07-real，
// 经 guard.mjs 打开 YouTube 1 个有英语人工字幕（没有日语）的视频，面板原文语言选日语：看来源一行“字幕里没有所选的源语言”、
// 黄色提醒列出能用的语言、开始按钮不能点；再改回“自动识别”看提示消失。**不点开始**：不建任务、不花钱。
// 不用 AutomationControlled（测试规范第 8 节第 6 条：只给指定的几个冒烟脚本）。被平台限制时停止，不重试。
//   set -a; . ~/.config/vco-m0/test-account.env; set +a; node tests/real/iss240_real.mjs <结果文件.json> [视频网址]
import { chromium } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AccessGuard, GuardStop, launchArgs, PlatformLimited, STATUS } from './guard.mjs';
import * as H from './helpers.mjs';

const OUT = process.argv[2];
const URL_ = process.argv[3] ?? 'https://www.youtube.com/watch?v=6YnLB0XbTnI';
const EMAIL = 'f07-real@example.com';
const PROFILE = process.env.VCO_TEST_PROFILE ?? path.join(os.homedir(), '.vco-test-profile/m2');
if (!OUT) throw new Error('用法：node tests/real/iss240_real.mjs <结果文件.json> [视频网址]');
fs.mkdirSync(path.dirname(OUT), { recursive: true });
const shot = (name) => OUT.replace(/\.json$/, `-${name}.png`);
const rec = { name: 'PLAN-038-v1 ISS-240：真实 YouTube 有字幕、原文语言选日语时面板提示（不点开始）', env: H.ENV.name, at: new Date().toISOString(), url: URL_, steps: [] };
const step = (name, ok, extra = {}) => {
  rec.steps.push({ name, ok: !!ok, ...extra });
  if (!ok) throw new H.ProductError(`步骤失败：${name}`);
};
const jobCount = () => Number(H.sql(`select count(*) from jobs where owner_id = ${H.uid(EMAIL)}`));

let ctx;
try {
  const h = H.health();
  step('开始前：开发服务健康检查正常、真实模式', h.status === 'ok' && h.simulated === false && h.worker === 'ok', { health: h });
  if (fs.existsSync(path.join(PROFILE, 'SingletonLock'))) throw new Error(`测试浏览器资料正被其他浏览器使用：${PROFILE}`);
  fs.rmSync(path.join(PROFILE, 'Default', 'Service Worker'), { recursive: true, force: true });
  ctx = await chromium.launchPersistentContext(PROFILE, { channel: 'chromium', headless: false, locale: 'zh-CN', viewport: { width: 1280, height: 860 }, args: launchArgs(H.ENV.ext) });
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  if (!(await H.panelShows(ctx, sw, EMAIL))) await H.loginAs(ctx, sw, EMAIL);
  step(`插件面板已登录 ${EMAIL}`, await H.panelShows(ctx, sw, EMAIL));
  await sw.evaluate(() => chrome.storage.session.remove(['jobs', 'saved', 'captures']));
  const jobsBefore = jobCount();

  const guard = new AccessGuard({ script: 'iss240_real' });
  const page = await ctx.newPage();
  await guard.open(page, URL_);
  await H.sleep(7000);
  await guard.check(page, 'youtube');
  await page.locator(H.VIDEO.youtube).first().click({ timeout: 15000 }).catch(() => undefined);
  await H.sleep(800);
  await H.play(page, 'youtube');
  const popup = await H.openPanel(ctx, sw, page);
  await popup.locator('#source-language').waitFor({ timeout: 30000 });
  step('真实连接时面板没有“模拟模式”提示条', (await popup.locator('.sim-banner').count()) === 0);

  // 原文语言选日语：应出现新提示、开始按钮不能点
  await popup.locator('#source-language').selectOption('ja');
  const NOLANG = H.T('popup.pathNoLang');
  const seen = await H.waitFor(async () => (await popup.locator('.source-step').allInnerTexts().catch(() => [])).join(' | '), (s) => s.includes(NOLANG) || s.includes(H.T('popup.pathHuman')) || s.includes(H.T('popup.pathAudio')), 30000);
  rec.panel_ja = (await H.panelText(popup)).slice(0, 600);
  await popup.screenshot({ path: shot('ja'), fullPage: true });
  if (!seen.value.includes(NOLANG)) {
    // 视频其实有日语人工字幕，或没有人工字幕（录声音）：这个视频不适合本检查，不是产品失败
    throw new Error(`这个视频不适合本检查：选日语后来源一行是“${seen.value || '（没有）'}”`);
  }
  const note = (await popup.locator('.notice[role=status]').filter({ hasText: H.Tprefix('popup.noLangNote') }).innerText().catch(() => '')).trim();
  rec.note_ja = note;
  const listed = note.match(/：(.+?)(?: 等 \d+ 种)?。把源语言/)?.[1] ?? '';
  rec.listed_languages = listed;
  step('选日语：来源一行“字幕里没有所选的源语言”，黄色提醒说明字幕里没有所选源语言、列出能用的语言', note.startsWith(H.Tprefix('popup.noLangNote')) && listed.length > 0 && !listed.includes('日语'), { note });
  step('选日语：不再显示录声音的说明', !rec.panel_ja.includes(H.T('popup.audioNote')) && !rec.panel_ja.includes(H.T('popup.pathAudio')));
  step('选日语：开始按钮不能点', await popup.getByRole('button', { name: H.T('popup.start') }).isDisabled());

  // 改回“自动识别”：新提示消失（显示人工字幕，或已有保存的字幕时显示找到的那份）
  await popup.locator('#source-language').selectOption('auto');
  const back = await H.waitFor(async () => H.panelText(popup), (s) => !s.includes(NOLANG) && (s.includes(H.T('popup.pathHuman')) || s.includes(H.Tprefix('popup.saved.foundComplete')) || s.includes(H.Tprefix('popup.saved.foundPartial')) || s.includes(H.Tprefix('popup.shared.foundComplete')) || s.includes(H.Tprefix('popup.shared.foundPartial'))), 30000);
  rec.panel_auto = back.value.slice(0, 600);
  await popup.screenshot({ path: shot('auto'), fullPage: true });
  step('改回“自动识别”：新提示消失，照常（人工字幕 → 翻译，或找到已保存的字幕）', back.ok);
  rec.human_languages = rec.panel_auto.match(/人工字幕语言：([^|]+)/)?.[1]?.trim() ?? null;

  step('没有点开始：测试账户没有新任务、没有费用', jobCount() === jobsBefore, { jobsBefore, jobsAfter: jobCount() });
  const h2 = H.health();
  step('结束时：开发服务健康检查正常、真实模式', h2.status === 'ok' && h2.simulated === false, { health: h2 });
  rec.result = STATUS.PASS;
} catch (err) {
  if (err instanceof PlatformLimited) rec.result = STATUS.LIMITED;
  else if (err instanceof GuardStop) rec.result = STATUS.MANUAL;
  else if (err instanceof H.ProductError) rec.result = STATUS.FAIL;
  else { rec.result = STATUS.MANUAL; rec.scriptError = true; }
  rec.error = String(err?.message ?? err).slice(0, 400);
} finally {
  await ctx?.close().catch(() => undefined);
  fs.writeFileSync(OUT, JSON.stringify(rec, null, 2));
  console.log(`${rec.result}${rec.error ? `：${rec.error}` : ''}`);
}
