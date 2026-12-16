// M4.3 真实冒烟开跑前检查（PLAN-006-v2-M4.3 T0；M4.3 核查 S8、S9、S13）：不打开 YouTube / X、不调用模型。
//   node tests/real/m4_3_preflight.mjs [--out <文件>] [--login] <视频地址> …
//   --login：测试浏览器里的插件没登录测试账户时，用开发收件箱验证码让它登录（会在开发服务新建一个登录；f07-real 每小时验证码有次数限制）
// 检查：① 开发服务为真实模型；② 只有一个 API（8700）与一个处理程序在运行（不算浏览器测试服务 .dev-logs/e2e 的）；没有其他测试在运行；
//       ③ 插件构建（apps/extension/dist）与当前源码一致：按当前源码另构建一份到 apps/extension/dist-preflight（查完删除），比对构建编号（按全部文件内容算，scripts/build-id.mjs）；④ 测试浏览器里的插件登录的是测试账户（只打开插件面板）；
//       ⑤ 每个视频：今天打开过几次；数据库里这个视频已有哪些字幕——测试账户自己存过、或已有共享 / 平台公共字幕时，面板不会给“开始翻译”，不适合做生成类格子。
// 结果写到 --out（默认 docs/m4/M4.3/evidence/preflight.json，不在 real/ 下，不进报告证据区块的真实结果）。
import { chromium } from '@playwright/test';
import { classify, launchArgs } from './guard.mjs';
import * as H from './helpers.mjs';
import { check as testsRunning } from '../../scripts/tests-busy.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { ENV, ROOT, sql } = H;
const args = process.argv.slice(2);
let OUTFILE = path.join(ROOT, 'docs/m4/M4.3/evidence/preflight.json');
let LOGIN = false;
const urls = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--out') OUTFILE = path.resolve(args[++i]);
  else if (args[i] === '--login') LOGIN = true;
  else urls.push(args[i]);
}
const PROFILE = process.env.VCO_TEST_PROFILE ?? path.join(os.homedir(), '.vco-test-profile/m2');
const EMAIL = process.env.VCO_TEST_EMAIL ?? 'f07-real@example.com';
const LOG = process.env.VCO_ACCESS_LOG ?? path.join(os.homedir(), '.vco-test-samples', 'access-log.json');
const sh = (cmd, a) => { try { return execFileSync(cmd, a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; } };
const out = { at: new Date().toISOString(), environment: ENV.name, checks: {}, videos: [] };
const ok = (k, v, note) => (out.checks[k] = { ok: !!v, note });

// ① 服务
const problem = H.envProblem();
ok('serviceReal', !problem, problem ?? `${ENV.api} simulated:false`);

// ② 进程
const e2ePids = new Set(['api', 'worker', 'web'].map((n) => sh('cat', [path.join(ROOT, '.dev-logs/e2e', `${n}.pid`)])).filter(Boolean));
const procs = sh('ps', ['-axo', 'pid=,ppid=,command=']).split('\n').map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean).map(([, pid, ppid, cmd]) => ({ pid, ppid, cmd }));
const notE2e = (p) => !e2ePids.has(p.pid) && !e2ePids.has(p.ppid);
const workers = procs.filter((p) => /-m vco\.worker\.main/.test(p.cmd) && notE2e(p));
const apis = procs.filter((p) => /uvicorn vco\.api\.main:app .*--port 8700/.test(p.cmd));
ok('oneWorker', workers.length === 1, `处理程序 ${workers.length} 个：${workers.map((p) => p.pid).join(', ')}`);
ok('oneApi', apis.length === 1, `API（8700）${apis.length} 个：${apis.map((p) => p.pid).join(', ')}`);
// 有没有测试在运行：统一用 scripts/tests-busy.mjs（ISS-159）；读不到进程表按“无法确认”不通过
let tests;
try {
  tests = testsRunning();
} catch (e) {
  tests = null;
  ok('noTestsRunning', false, `无法确认是否有测试在运行：${e.message}`);
}
if (tests) ok('noTestsRunning', tests.length === 0, tests.length ? tests.map((p) => p.command.slice(0, 80)).join(' ; ') : '没有其他测试在运行');

// ③ 插件构建：按当前源码另构建一份，构建编号（按全部文件内容算）相同才算最新。只看修改时间不可靠（只改注释也会变新，2026-10-17 试跑发现）
const idOf = (dir) => fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8').match(/"version_name":\s*"[^"]*\(([0-9a-f]{8})\)"/)?.[1] ?? null;
const distId = fs.existsSync(path.join(ENV.ext, 'manifest.json')) ? idOf(ENV.ext) : null;
const fresh = path.join(ROOT, 'apps/extension/dist-preflight');
let freshId = null;
let buildErr = '';
try {
  execFileSync('npm', ['run', '-w', '@vco/extension', 'build'], { cwd: ROOT, env: { ...process.env, VCO_EXT_OUT: 'dist-preflight' }, stdio: ['ignore', 'pipe', 'pipe'] });
  freshId = idOf(fresh);
} catch (e) {
  buildErr = String(e.stderr ?? e).slice(0, 200);
} finally {
  fs.rmSync(fresh, { recursive: true, force: true });
}
ok('extensionBuildCurrent', !!distId && distId === freshId, `现有插件构建 ${distId ?? '没有'}；按当前源码构建 ${freshId ?? `失败 ${buildErr}`}${distId && freshId && distId !== freshId ? '（不一致：先重新构建插件，并请你在 chrome://extensions 重新加载 VCO）' : ''}`);

// ④ 测试浏览器里的插件登录（只打开插件面板，不打开平台网站）
if (fs.existsSync(path.join(PROFILE, 'SingletonLock'))) {
  ok('profileLogin', false, `测试浏览器资料正被其他浏览器使用：${PROFILE}`);
} else {
  let ctx;
  try {
    fs.rmSync(path.join(PROFILE, 'Default', 'Service Worker'), { recursive: true, force: true });
    ctx = await chromium.launchPersistentContext(PROFILE, { channel: 'chromium', headless: false, locale: 'zh-CN', args: launchArgs(ENV.ext, {}) });
    const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
    let shown = await H.panelShows(ctx, sw, EMAIL);
    if (!shown && LOGIN) {
      await H.loginAs(ctx, sw, EMAIL);
      shown = await H.panelShows(ctx, sw, EMAIL);
      out.loggedIn = shown;
    }
    let seen = '';
    if (!shown) {
      // 记下面板实际显示的内容与插件里存的账户（不读登录凭据本身）
      const p = await ctx.newPage();
      await p.goto(`chrome-extension://${new URL(sw.url()).host}/popup.html`);
      await p.waitForTimeout(4000);
      const text = (await p.locator('body').innerText().catch(() => '')).replace(/\n+/g, ' | ').slice(0, 200);
      const user = await sw.evaluate(async () => (await chrome.storage.local.get('user')).user?.email ?? null);
      await p.close();
      seen = `；面板显示：${text}；插件记录的账户：${user ?? '没有'}`;
    }
    ok('profileLogin', shown, `插件面板${shown ? '显示' : '没有显示'} ${EMAIL}${seen}`);
  } catch (e) {
    ok('profileLogin', false, String(e).slice(0, 200));
  }
  if (ctx) await ctx.close();
}

// ⑤ 视频
let log = { opens: [] };
try { log = JSON.parse(fs.readFileSync(LOG, 'utf8')); } catch { /* 没有访问记录 */ }
const today = new Date().toLocaleDateString('sv');
for (const url of urls) {
  const c = classify(url);
  const v = { url, site: c?.site ?? null, video: c?.video ?? null, problems: [] };
  if (!c) { v.problems.push('不是 YouTube / X 视频地址'); out.videos.push(v); continue; }
  v.opened_today = log.opens.filter((o) => o.video === c.video && new Date(o.at).toLocaleDateString('sv') === today).length;
  if (v.opened_today > 0) v.problems.push(`今天已打开过 ${v.opened_today} 次`);
  const id = c.video.split(':')[1];
  const where = c.site === 'youtube' ? `v.platform='youtube' and v.platform_video_id='${id}'` : `v.platform='x' and v.canonical_url like '%/status/${id}'`;
  v.db_videos = sql(`select v.id || ' ' || coalesce(v.duration_ms::text, '-') from videos v where ${where}`).split('\n').filter(Boolean);
  const rows = sql(`select coalesce(u.email, s.owner_id), s.status, s.sharing_enabled, s.target_language from subtitle_versions s join videos v on v.id=s.video_id left join users u on u.id=s.owner_id where ${where}`).split('\n').filter(Boolean).map((l) => { const [ownerEmail, status, shared, target] = l.split('\t'); return { owner: ownerEmail, status, shared: shared === 't', target }; });
  v.versions = rows;
  if (rows.some((r) => r.owner === EMAIL)) v.problems.push(`测试账户 ${EMAIL} 已存过这个视频的字幕（再次打开会直接给“已保存字幕”）`);
  if (rows.some((r) => r.owner === 'usr_platform')) v.problems.push('已有平台公共字幕（面板会先给共享字幕）');
  if (rows.some((r) => r.shared)) v.problems.push('已有别人共享的字幕（面板会先给共享字幕）');
  v.ok = v.problems.length === 0;
  out.videos.push(v);
}
ok('videosFresh', out.videos.every((v) => v.ok), out.videos.map((v) => `${v.video}：${v.ok ? '可用' : v.problems.join('；')}`).join(' | ') || '没有给视频');

out.ready = Object.values(out.checks).every((x) => x.ok);
fs.mkdirSync(path.dirname(OUTFILE), { recursive: true });
fs.writeFileSync(OUTFILE, JSON.stringify(out, null, 2));
for (const [k, x] of Object.entries(out.checks)) console.log(`${x.ok ? '通过' : '不通过'}  ${k}  ${x.note}`);
console.log(out.ready ? '开跑前检查全部通过' : '开跑前检查有未通过的项，先处理再开跑');
process.exit(out.ready ? 0 : 1);
