// F18.1b 交付前真实检查（PLAN-010-v1-F18.1b 第五节、Q6）：本机开发服务（真实模式）+ 测试浏览器资料副本 + 测试账户 f07-real。
// 1. 加载新构建的开发版插件：核对插件报了“已安装 / 更新”；登录后关联到测试账户。
// 2. 本机网站安装页点一次“下载插件”：照常下载到安装包，后端多一条下载。
// 3. YouTube 打开测试账户已有完整字幕的视频 1 次（经 guard.open），面板“加载已保存字幕”，播放约 3 分钟后关掉视频页：
//    后端记的看字幕秒数与实际播放时间相差不超过 10%；当天“加载自己的”加 1。**不生成、不调用模型（费用 0）**。
// 结束时（含出错、受限）在面板里退出登录。
//   set -a; . ~/.config/vco-m0/test-account.env; set +a; node tests/real/f18_1b_stats.mjs <结果文件.json> [YouTube 地址]
// VCO_DRYRUN=1：在独立测试服务与本机 YouTube 测试页上试跑（模拟，不连真实网站）。
import { chromium } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AccessGuard, GuardStop, PlatformLimited, STATUS, launchArgs } from './guard.mjs';
import { routeDryYoutube } from './dryrun.mjs';
import * as H from './helpers.mjs';

const [OUT, URL_ARG] = process.argv.slice(2);
const YT_URL = URL_ARG ?? 'https://www.youtube.com/watch?v=c_qwv6NKEDg';
const EMAIL = process.env.VCO_TEST_EMAIL ?? 'f07-real@example.com';
const PROFILE = process.env.VCO_TEST_PROFILE ?? path.join(os.homedir(), '.vco-test-profile/m2');
const PLAY_S = Number(process.env.VCO_PLAY_S ?? 180);
const out = { at: new Date().toISOString(), env: H.DRY ? `${H.ENV.name}（测试服务 + 模拟模型 + 本机测试页）` : H.ENV.name, results: [] };
const guard = new AccessGuard({ script: 'f18_1b_stats.mjs' });
const shot = (p, name) => p.screenshot({ path: OUT.replace(/\.json$/, `-${name}.png`) }).catch(() => undefined);
const rec = (name) => {
  const r = { name: `${H.DRY ? '试跑 · ' : ''}${name}` };
  out.results.push(r);
  return r;
};
const n = (q) => Number(H.sql(q) || 0);
const owner = H.uid(EMAIL);

async function run() {
  const rInstall = rec('插件报“已安装 / 更新”，登录后关联账户');
  const rDownload = rec('安装页下载：照常下载，后端记一条下载');
  const rWatch = rec(`YouTube 加载已保存字幕看约 ${Math.round(PLAY_S / 60)} 分钟：记下的秒数与实际播放相差不超过 10%（不生成，费用 0）`);
  const dir = H.copyProfile(PROFILE, 'vco-f181b-');
  const ctx = await chromium.launchPersistentContext(dir, { channel: 'chromium', headless: false, locale: 'zh-CN', viewport: { width: 1280, height: 860 }, args: launchArgs(H.ENV.ext, H.DRY ? {} : { smoke: 'youtube' }) });
  if (H.DRY) await routeDryYoutube(ctx);
  let sw;
  let loggedIn = false;
  try {
    sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
    // 1. 已安装 / 更新
    const reported = await H.waitFor(() => sw.evaluate(async () => (await chrome.storage.local.get('install')).install ?? null), (v) => v?.reported === true, 20000);
    const inst = reported.value;
    rInstall.local = inst;
    if (!reported.ok) {
      rInstall.result = STATUS.FAIL;
      rInstall.note = `插件本机没有“已报告”的安装记录：${JSON.stringify(inst)}`;
    } else {
      rInstall.row = H.sql(`select kind || ' | ' || coalesce(version, '') || ' | ' || coalesce(browser_language, '') || ' | ' || coalesce(country, '未知') || ' | ' || coalesce(user_id, '未关联') from extension_installs where install_id = '${inst.id}'`);
    }
    try {
      await H.loginAs(ctx, sw, EMAIL);
      loggedIn = true;
    } catch (e) {
      await H.sleep(1000);
      await H.loginAs(ctx, sw, EMAIL);
      loggedIn = true;
    }
    if (reported.ok) {
      const linked = await H.waitFor(() => H.sql(`select coalesce(user_id, '') from extension_installs where install_id = '${inst.id}'`), (v) => v === H.sql(`select id from users where email='${EMAIL}'`), 20000);
      rInstall.linkedUser = linked.value;
      rInstall.result = linked.ok ? STATUS.PASS : STATUS.FAIL;
      if (!linked.ok) rInstall.note = '登录后安装编号没有关联到测试账户（若这个编号此前已关联过别的账户，按规则不改，属预期，需人工确认）';
    }

    // 2. 下载
    const before = n('select count(*) from extension_downloads');
    const site = await ctx.newPage();
    await site.goto(`${H.ENV.site}/install`);
    await site.getByRole('tab', { name: new RegExp(`^${H.T('install.method.download')}`) }).click();
    const link = site.locator('.tutorial a.btn.primary[download]');
    rDownload.href = await link.getAttribute('href');
    const [dl] = await Promise.all([site.waitForEvent('download', { timeout: 20000 }), link.click()]);
    rDownload.file = dl.suggestedFilename();
    rDownload.bytes = fs.statSync(await dl.path()).size;
    const after = await H.waitFor(() => n('select count(*) from extension_downloads'), (v) => v === before + 1, 10000);
    rDownload.row = H.sql(`select coalesce(version, '') || ' | ' || coalesce(country, '未知') || ' | ' || coalesce(ref_domain, '') || ' | ' || utm::text from extension_downloads order by id desc limit 1`);
    rDownload.result = after.ok && rDownload.file.endsWith('.zip') && rDownload.bytes > 0 ? STATUS.PASS : STATUS.FAIL;
    if (rDownload.result !== STATUS.PASS) rDownload.note = `下载记录 ${before} → ${after.value}，文件 ${rDownload.file} ${rDownload.bytes} 字节`;
    await site.close();

    // 3. 看字幕
    const vid = YT_URL.match(/v=([\w-]{11})/)?.[1];
    const videoId = H.sql(`select id from videos where platform='youtube' and platform_video_id='${vid}'`);
    const watched0 = n(`select coalesce(sum(seconds), 0) from daily_watch where user_id=${owner} and video_id='${videoId}'`);
    const loads0 = n(`select coalesce(sum(loads_own), 0) from daily_usage where user_id=${owner}`);
    const jobs0 = n(`select count(*) from jobs where owner_id=${owner}`);
    const usage0 = n(`select count(*) from usage_records where owner_id=${owner}`);
    await sw.evaluate(() => chrome.storage.session.remove(['jobs', 'saved']));
    const page = await ctx.newPage();
    await guard.open(page, YT_URL);
    await H.sleep(7000);
    await guard.check(page, 'youtube');
    const popup = await H.openPanel(ctx, sw, page);
    const found = await popup.getByText(H.Tprefix('popup.saved.foundComplete')).waitFor({ timeout: 30000 }).then(() => true, () => false);
    if (!found) {
      rWatch.result = STATUS.FAIL;
      rWatch.note = `面板没有找到已保存的完整字幕：${(await H.panelText(popup)).slice(0, 200)}`;
      await shot(popup, 'panel');
      return;
    }
    await popup.getByRole('button', { name: H.T('popup.saved.load') }).click();
    await popup.getByText(H.T('popup.saved.loadedTitle')).waitFor({ timeout: 20000 });
    await popup.close();
    await page.bringToFront();
    await H.seek(page, 'youtube', 5000);
    const t0 = Date.now();
    await H.play(page, 'youtube');
    await H.sleep(PLAY_S * 1000);
    const playedMs = await H.videoTime(page, 'youtube');
    await shot(page, 'watching');
    const wall = (Date.now() - t0) / 1000;
    await page.close(); // 关页面：立刻报
    const got = await H.waitFor(() => n(`select coalesce(sum(seconds), 0) from daily_watch where user_id=${owner} and video_id='${videoId}'`) - watched0, (v) => v > 0, 20000);
    rWatch.recordedS = got.value;
    rWatch.wallS = Math.round(wall);
    rWatch.videoMovedS = Math.round((playedMs - 5000) / 1000);
    rWatch.loadsOwn = `${loads0} → ${n(`select coalesce(sum(loads_own), 0) from daily_usage where user_id=${owner}`)}`;
    rWatch.jobsUsage = `任务 ${jobs0} → ${n(`select count(*) from jobs where owner_id=${owner}`)}，模型调用记录 ${usage0} → ${n(`select count(*) from usage_records where owner_id=${owner}`)}`;
    // 实际播放时间以视频走过的秒数为准（1 倍速；广告、缓冲期间视频不走，也不该计）
    const ok = got.ok && Math.abs(got.value - rWatch.videoMovedS) <= rWatch.videoMovedS * 0.1;
    const noCost = rWatch.jobsUsage === `任务 ${jobs0} → ${jobs0}，模型调用记录 ${usage0} → ${usage0}`;
    rWatch.result = ok && noCost && rWatch.loadsOwn !== `${loads0} → ${loads0}` ? STATUS.PASS : STATUS.FAIL;
    if (rWatch.result !== STATUS.PASS) rWatch.note = `记下 ${got.value} 秒，视频走了 ${rWatch.videoMovedS} 秒（真实时间 ${rWatch.wallS} 秒）；加载自己的 ${rWatch.loadsOwn}；${rWatch.jobsUsage}`;
  } catch (e) {
    const r = out.results.find((x) => !x.result) ?? rWatch;
    if (e instanceof PlatformLimited) {
      r.result = STATUS.LIMITED;
      r.platformLimited = e.message;
    } else if (e instanceof GuardStop) {
      r.result = STATUS.MANUAL;
      r.note = `超出访问上限，没有打开：${e.message}`;
    } else {
      r.result = STATUS.FAIL;
      r.error = String(e?.message ?? e).slice(0, 400);
    }
  } finally {
    for (const r of out.results) if (!r.result) Object.assign(r, { result: STATUS.MANUAL, note: '前面的步骤出错，没有做到这一步' });
    if (loggedIn && sw) {
      try {
        const p = await ctx.newPage();
        await p.goto(`chrome-extension://${new URL(sw.url()).host}/popup.html`);
        await p.getByRole('button', { name: H.T('popup.logout') }).click({ timeout: 10000 });
        await p.locator('.ext-account').filter({ hasText: H.T('popup.notLoggedIn') }).waitFor({ timeout: 10000 });
        out.loggedOutAtEnd = true;
      } catch (e) {
        out.loggedOutAtEnd = false;
        out.logoutError = String(e?.message ?? e).slice(0, 200);
      }
    }
    await ctx.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const problem = H.envProblem();
if (problem || !H.TEST_PASSWORD) out.results.push({ name: 'F18.1b 真实检查', result: STATUS.MANUAL, note: problem || '没有设置 VCO_REAL_TEST_PASSWORD' });
else await run();
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');
console.log(JSON.stringify(out.results.map((r) => [r.name, r.result, r.platformLimited ?? r.error ?? r.note ?? ''])));
