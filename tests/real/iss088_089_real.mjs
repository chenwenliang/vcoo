// ISS-088 / ISS-089 真实验证（PLAN-006-v2-ISS-088-089-v2 T4，Q6）：每次运行只打开 1 个 X 页面，经 guard.mjs 访问规则。
//   node tests/real/iss088_089_real.mjs feed     X 首页：只打开面板看提示与帖子列表，不开始（不花钱）
//   node tests/real/iss088_089_real.mjs profile  NASA 个人主页（不登录也能看的信息流），检查同 feed
//   node tests/real/iss088_089_real.mjs nasa     NASA 2105662944889675873：面板认出的应是这条帖子自己的 1 分 54 秒视频，不是“超过 2 小时上限”
//   node tests/real/iss088_089_real.mjs meloni   Meloni 2111147080743858176：已有部分字幕，点“用这份，补上缺的部分”应能建任务（真实识别与翻译，约 0.05 美元）
// 结果写到 docs/m4/ISS-088-089/evidence-real/iss088_089-<模式>-<时刻>.json 与截图；结果标明“真实”。
import { chromium } from '@playwright/test';
import { AccessGuard, GuardStop, launchArgs, PlatformLimited, STATUS } from './guard.mjs';
import * as H from './helpers.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { ENV, ROOT, T, Tprefix, sql, sleep, waitFor, VIDEO, play } = H;
const MODE = process.argv[2];
const FEEDLIKE = MODE === 'feed' || MODE === 'profile';
const TARGETS = {
  feed: 'https://x.com/home',
  profile: 'https://x.com/NASA', // X 首页登录被限制时用户决定改测个人主页（也是信息流，2026-10-18）
  nasa: 'https://x.com/NASA/status/2105662944889675873',
  meloni: 'https://x.com/GiorgiaMeloni/status/2111147080743858176',
};
if (!TARGETS[MODE]) {
  console.error('用法：node tests/real/iss088_089_real.mjs feed|profile|nasa|meloni');
  process.exit(2);
}
const PROFILE = process.env.VCO_TEST_PROFILE ?? path.join(os.homedir(), '.vco-test-profile/m2');
const EMAIL = process.env.VCO_TEST_EMAIL ?? 'f07-real@example.com';
const OUT = path.join(ROOT, 'docs/m4/ISS-088-089/evidence-real');
fs.mkdirSync(OUT, { recursive: true });
const owner = H.uid(EMAIL);
const LIVE = /^(created|probing|awaiting_capture|running|waiting_input|blocked_configuration)$/;
const newestJob = () => sql(`select id from jobs where owner_id=${owner} order by created_at desc limit 1`);
const usageSince = (iso) => Number(sql(`select count(*) from usage_records where owner_id=${owner} and created_at > '${iso}'`));

const rec = { mode: MODE, url: TARGETS[MODE], at: new Date().toISOString(), environment: '真实', checks: {} };
const ok = (k, v, note) => (rec.checks[k] = { ok: !!v, note });

const problem = H.envProblem();
if (problem) {
  console.error(`${problem}，不运行`);
  process.exit(1);
}

const guard = new AccessGuard({ script: `iss088_089_${MODE}` });
const since = sql('select now()');
const jobs0 = sql(`select count(*) from jobs where owner_id=${owner}`);
let ctx;
let jobId = null;
try {
  fs.rmSync(path.join(PROFILE, 'Default', 'Service Worker'), { recursive: true, force: true });
  ctx = await chromium.launchPersistentContext(PROFILE, { channel: 'chromium', headless: false, locale: 'zh-CN', viewport: { width: 1280, height: 860 }, args: launchArgs(ENV.ext, {}) });
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  await sw.evaluate(() => chrome.storage.session.remove(['jobs', 'saved', 'captures']));
  const page = await ctx.newPage();
  await guard.open(page, TARGETS[MODE]);
  await sleep(8000);
  await guard.check(page, 'x');
  // X 首页没登录时弹出登录框（地址不变，guard 的登录墙识别看不到）：记平台限制，不当产品结论（2026-10-18 第 1 次运行发现）
  if (await page.locator('input[autocomplete="username"]').count()) throw new PlatformLimited('x', `页面弹出 X 登录框（${page.url()}）`);
  if (!FEEDLIKE) {
    await page.locator(VIDEO.x).first().click({ timeout: 15000 }).catch(() => undefined);
    await sleep(800);
    await play(page, 'x');
    await sleep(3000);
  }
  await page.screenshot({ path: path.join(OUT, `${MODE}-page.png`) });

  // 内容脚本的识别结果（只读，和面板拿到的是同一个）
  const tabUrl = page.url();
  rec.detect = await sw.evaluate(async (u) => {
    const [tab] = await chrome.tabs.query({ url: u.replace(/[?#].*$/, '') + '*' });
    return tab ? chrome.tabs.sendMessage(tab.id, { type: 'vco.detect' }) : { error: 'no tab' };
  }, tabUrl);

  const popup = await H.openPanel(ctx, sw, page);
  await sleep(6000);
  const panel = await H.panelText(popup);
  rec.panel = panel.slice(0, 1200);
  await popup.screenshot({ path: path.join(OUT, `${MODE}-panel.png`), fullPage: true });

  if (FEEDLIKE) {
    // 页面上每条带视频的帖子：有没有帖子地址、是不是广告（只读页面）
    // 和产品一样按帖子里的 video 元素找（不登录时 X 页面没有 data-testid 标记，2026-10-18 个人主页运行发现）
    rec.page_posts = await page.evaluate(() => [...document.querySelectorAll('article')].filter((a) => a.querySelector('video')).map((a) => {
      const r = a.getBoundingClientRect();
      const link = [...a.querySelectorAll('a[href*="/status/"]')].map((x) => x.getAttribute('href').match(/\/status\/(\d+)/)?.[1]).find(Boolean) ?? null;
      const ad = [...a.querySelectorAll('span')].some((s) => /^(Ad|Promoted|广告|推广|プロモーション|広告)$/.test(s.textContent.trim()));
      return { postId: link, ad, onScreen: r.bottom > 0 && r.top < innerHeight, author: a.querySelector('[data-testid="User-Name"]')?.textContent?.slice(0, 60) ?? '' };
    }));
    const posts = rec.detect?.status === 'x_feed' ? rec.detect.posts : null;
    ok('feedDetect', !!posts, `识别结果 ${rec.detect?.status}`);
    ok('feedHint', panel.includes(Tprefix('popup.xFeed')), panel.slice(0, 160));
    ok('noStart', (await popup.getByRole('button', { name: T('popup.start'), exact: true }).count()) === 0, '面板上没有“开始翻译”');
    const btns = await popup.getByRole('button', { name: T('popup.xFeedOpen') }).count();
    ok('postsListed', posts && posts.length <= 3 && btns === posts.length, `识别 ${posts?.length ?? '-'} 条，面板按钮 ${btns} 个`);
    const visible = rec.page_posts.filter((p) => p.onScreen);
    ok('postsMatchScreen', posts && posts.every((p) => visible.some((v) => v.postId === p.postId)), `屏幕上带视频的帖子 ${JSON.stringify(visible)}；列出 ${JSON.stringify(posts?.map((p) => p.postId))}`);
    rec.ad_note = visible.some((v) => v.ad) ? `屏幕上有广告帖：${JSON.stringify(visible.filter((v) => v.ad))}` : '屏幕上没有带“广告”标记的带视频帖子';
    ok('noJobNoCalls', sql(`select count(*) from jobs where owner_id=${owner}`) === jobs0 && usageSince(since) === 0, '没有建任务、没有调用模型');
  } else if (MODE === 'nasa') {
    const d = rec.detect;
    const sel = d?.status === 'ok' ? d.candidates[d.selected] : null;
    rec.selected = sel && { postId: sel.postId, videoId: sel.videoId, durationMs: sel.durationMs, isLive: sel.isLive, author: sel.author };
    ok('mainPostVideo', sel?.postId === '2105662944889675873', `选中 ${JSON.stringify(rec.selected)}；候选 ${d?.candidates?.length ?? '-'} 个`);
    ok('duration154', sel && sel.durationMs !== null && Math.abs(sel.durationMs - 114_000) <= 2000, `时长 ${sel?.durationMs} 毫秒（应约 114000）`);
    ok('notOverLimit', !panel.includes(T('popup.unavailable.too_long', { h: 2 }).slice(0, 6)) && !/超过\s*\d+\s*小时/.test(panel), panel.slice(0, 160));
    ok('noJobNoCalls', sql(`select count(*) from jobs where owner_id=${owner}`) === jobs0 && usageSince(since) === 0, '没有建任务、没有调用模型（只打开面板）');
  } else {
    const st = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs/m4/M4.3/evidence/real/state/state.json'), 'utf8'))['xm-audio'];
    const d = rec.detect;
    const sel = d?.status === 'ok' ? d.candidates[d.selected] : null;
    rec.selected = sel && { postId: sel.postId, videoId: sel.videoId, durationMs: sel.durationMs };
    ok('mainPostVideo', sel?.postId === '2111147080743858176', `选中 ${JSON.stringify(rec.selected)}；候选 ${d?.candidates?.length ?? '-'} 个`);
    const found = panel.includes(Tprefix('popup.saved.foundPartial'));
    const cont = popup.getByRole('button', { name: T('popup.saved.continue'), exact: true });
    ok('foundPartialWithContinue', found && (await cont.count()) === 1, panel.slice(0, 200));
    const prev = newestJob();
    await cont.click();
    jobId = (await waitFor(async () => { const s = newestJob(); return s && s !== prev ? s : ''; }, (s) => !!s, 20000)).value || null;
    await sleep(1500);
    rec.panel_after = (await H.panelText(popup)).slice(0, 400);
    await popup.screenshot({ path: path.join(OUT, `${MODE}-panel-after.png`), fullPage: true });
    ok('jobCreated', !!jobId, jobId ? `任务 ${jobId}` : `没有建任务；面板：${rec.panel_after}`);
    if (jobId) {
      const [mode, ver] = sql(`select mode, version_id from jobs where id='${jobId}'`).split('\t');
      ok('continueSameVersion', mode === 'fill_gaps' && ver === st.version_id, `${mode} ${ver}（之前 ${st.version_id}）`);
      await page.bringToFront();
      await play(page, 'x');
      const work = await waitFor(async () => Number(sql(`select count(*) from asr_segments where job_id='${jobId}'`)), (n) => n > 0, 60000);
      ok('processing', work.ok, `60 秒内切出 ${work.value ?? 0} 段（含已覆盖、不一定送识别）`);
      await sleep(15000);
      await page.screenshot({ path: path.join(OUT, `${MODE}-continue.png`) });
      rec.status_before_stop = sql(`select status from jobs where id='${jobId}'`);
      ok('notFailed', LIVE.test(rec.status_before_stop) || rec.status_before_stop === 'completed', rec.status_before_stop);
    }
  }
  await popup.close().catch(() => undefined);
} catch (err) {
  H.recordError(rec, err, { PlatformLimited, GuardStop });
}
if (ctx) await ctx.close();
if (jobId && LIVE.test(sql(`select status from jobs where id='${jobId}'`))) {
  H.cancelJob(EMAIL, jobId);
  rec.cancelled_by_script = true;
}
if (jobId) rec.calls = sql(`select operation, count(*), coalesce(sum(audio_ms),0), coalesce(sum(tokens_in),0), coalesce(sum(tokens_out),0) from usage_records where job_id='${jobId}' group by operation`);
rec.result = H.resultOf(rec, STATUS);
const file = path.join(OUT, `iss088_089-${MODE}-${Date.now()}.json`);
fs.writeFileSync(file, JSON.stringify(rec, null, 2));
console.log(`${rec.result}（真实）${H.noteOf(rec) ?? ''}`);
for (const [k, v] of Object.entries(rec.checks)) console.log(`  ${v.ok ? '通过' : '失败'}  ${k}  ${v.note}`);
console.log(file);
