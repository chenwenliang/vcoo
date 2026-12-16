/**
 * F10.7 资料库里的任务入口（PLAN-005-v4-F10.7；原型 PROTO-001-v11）：去掉任务进度入口、需要处理（前往配置 / 恢复，ISS-068）、
 * 正在生成提示、在原站接着生成（说明框、跳到第一段缺口、被拦截时手动打开）、占位行提示、三语与手机宽。
 * 测试服务（scripts/e2e.sh：API 8800、网站 8810、数据库 vco_e2e、处理程序，模拟模型）；字幕与任务直接写入测试数据库。
 */
import { chromium, expect, test, type Browser, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { passwordLogin } from './helpers/auth';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EVIDENCE = path.resolve(ROOT, process.env.VCO_EVIDENCE_DIR ?? '.dev-logs/e2e/evidence', 'f10_7');
const BASE = 'http://127.0.0.1:8810';
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
// 四色 + 用户批准的例外：覆盖条浅灰 #D9D9D9、占位行浅灰底 #F2F2F2
const PALETTE = new Set(['rgb(255, 255, 255)', 'rgb(20, 20, 20)', 'rgb(112, 112, 112)', 'rgb(255, 212, 0)', 'rgba(0, 0, 0, 0)', 'rgb(217, 217, 217)', 'rgb(242, 242, 242)']);
fs.mkdirSync(EVIDENCE, { recursive: true });
const sql = (q: string) => execFileSync('psql', [DB, '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' }).trim();
const uniq = () => `f107-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
let n = 0;
const id = (p: string) => `${p}_f107${Date.now().toString(36)}${(n++).toString(36)}`;

async function login(page: Page, email: string) {
  sql('delete from rate_limits'); // 仅测试库：清掉按来源的次数计数，避免影响后面的测试（与 f10_1 相同）
  await page.goto(`${BASE}/login?next=/library`);
  await passwordLogin(page, email);
  await page.waitForURL((u) => u.pathname === '/library');
  return page.evaluate(async () => (await (await fetch('/api/v1/me', { credentials: 'include' })).json()).id as string);
}

interface Seed {
  title: string;
  status?: 'complete' | 'partial';
  duration?: number | null;
  kind?: 'asr' | 'human_caption';
  segs?: [number, number, string][];
  cues?: [number, string, string][];
  untranslated?: [number, string][];
  jobStatus?: string;
  later?: boolean; // 处理程序暂不接手（run_after 在一小时后），保持“正在生成”
  jobError?: string;
  purpose?: 'asr' | 'translation';
  sourcePath?: 'audio' | 'human_caption';
  target?: string;
  video?: [string, string];
}

/** 写入一份字幕、任务与资料库条目；返回 [条目编号, 字幕编号, 视频网址, 视频编号, 任务编号] */
function seed(owner: string, s: Seed): [string, string, string, string, string] {
  const vid = s.video?.[0] ?? id('vid'), ver = id('sub'), tr = id('trk'), job = id('job'), item = id('lib');
  const pv = vid.slice(-11);
  const url = s.video?.[1] ?? `https://www.youtube.com/watch?v=${pv}`;
  const dur = s.duration === undefined ? 600_000 : s.duration;
  const q: string[] = [];
  if (!s.video) q.push(`insert into videos (id, platform, platform_video_id, canonical_url, duration_ms) values ('${vid}', 'youtube', '${pv}', '${url}', ${dur ?? 'null'})`);
  const snap = s.sourcePath ? `{"source_path": "${s.sourcePath}"}` : '{}';
  q.push(
    `insert into source_tracks (id, owner_id, video_id, source_type, language) values ('${tr}', '${owner}', '${vid}', '${s.kind ?? 'asr'}', 'en')`,
    `insert into subtitle_versions (id, owner_id, video_id, source_track_id, source_language, target_language, domain_id, domain_hash, status, generation_metadata) values ('${ver}', '${owner}', '${vid}', '${tr}', 'en', '${s.target ?? 'zh-Hans'}', 'computing', 'h', '${s.status ?? 'partial'}', '{}')`,
    `insert into jobs (id, owner_id, video_id, version_id, mode, source_policy, status, error_code, error_purpose, config_snapshot, idempotency_key, request_hash, run_after) values ('${job}', '${owner}', '${vid}', '${ver}', 'generate', 'audio', '${s.jobStatus ?? 'partial'}', ${s.jobError ? `'${s.jobError}'` : 'null'}, ${s.purpose ? `'${s.purpose}'` : 'null'}, '${snap}', '${job}', 'x', now() + interval '${s.later ? 60 : 0} minutes')`,
  );
  (s.segs ?? []).forEach(([a, b, st], i) => q.push(`insert into asr_segments (job_id, epoch, start_frame, end_frame, media_start_ms, media_end_ms, status, version_id) values ('${job}', 0, ${i * 1000}, ${i * 1000 + 999}, ${a}, ${b}, '${st}', '${ver}')`));
  (s.cues ?? []).forEach(([a, src, tgt], i) => {
    q.push(`insert into source_cues (track_id, cue_id, start_ms, end_ms, text) values ('${tr}', 'c${i}', ${a}, ${a + 2000}, '${src}')`);
    q.push(`insert into translated_cues (version_id, cue_id, revision, start_ms, end_ms, source_text, target_text, finalized) values ('${ver}', 'c${i}', 1, ${a}, ${a + 2000}, '${src}', '${tgt}', true)`);
  });
  (s.untranslated ?? []).forEach(([a, src], j) => q.push(`insert into source_cues (track_id, cue_id, start_ms, end_ms, text) values ('${tr}', 'u${j}', ${a}, ${a + 2000}, '${src}')`));
  q.push(`insert into library_items (id, owner_id, video_id, subtitle_version_id, title, author, duration_ms, created_at) values ('${item}', '${owner}', '${vid}', '${ver}', '${s.title}', 'Author', ${dur ?? 'null'}, now() - interval '${100 - n} minutes')`);
  sql(`begin; ${q.join('; ')}; commit;`);
  return [item, ver, url, vid, job];
}

let browser: Browser;
test.beforeAll(async () => {
  browser = await chromium.launch({ channel: 'chromium' });
});
test.afterAll(async () => {
  await browser.close();
  sql('delete from rate_limits');
});

async function newPage(locale = 'zh-CN', width = 1440) {
  const ctx = await browser.newContext({ locale, viewport: { width, height: 900 } });
  // 回原站：不真的打开 YouTube / X
  await ctx.route(/^https:\/\/(www\.youtube\.com|x\.com)\//, (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<title>blank</title>' }));
  return ctx.newPage();
}

/** 这些元素用到的文字色与背景色 */
async function colorsOf(p: Page, selector: string): Promise<string[]> {
  return p.evaluate((sel) => {
    const out = new Set<string>();
    for (const el of Array.from(document.querySelectorAll(sel))) {
      const s = getComputedStyle(el);
      out.add(s.color);
      out.add(s.backgroundColor);
    }
    return [...out];
  }, selector);
}

const card = (p: Page, title: string) => p.locator('article.card').filter({ has: p.locator('h3', { hasText: title }) });

/** 人工字幕：2 句有译文，1 句没译文（任务卡住时它只是还没翻译到） */
const HUMAN_BLOCKED: Seed = {
  title: 'Blocked talk',
  kind: 'human_caption',
  duration: 60_000,
  cues: [[0, 'Hello', '你好'], [5_000, 'World', '世界']],
  untranslated: [[12_000, 'Not yet']],
  jobStatus: 'blocked_configuration',
  jobError: 'model.quota_exceeded',
  purpose: 'translation',
  sourcePath: 'human_caption',
};
/** 录音字幕：0–150 秒有字幕，150–300 没处理，300–500 有字幕 */
const AUDIO_PARTIAL: Seed = {
  title: 'Partial lecture',
  duration: 500_000,
  segs: [[0, 150_000, 'done'], [300_000, 500_000, 'done']],
  cues: [[2_000, 'Welcome', '欢迎'], [310_000, 'Near the end', '快结束了']],
};

test('去掉任务进度：左侧没有入口，旧地址 /tasks 转到资料库', async () => {
  const p = await newPage();
  await login(p, uniq());
  await expect(p.locator('.sidebar')).not.toContainText('任务进度');
  await expect(p.locator('.sidebar nav a')).toHaveText([/字幕资料库/, /偏好与设置/]);
  await p.goto(`${BASE}/tasks`);
  await p.waitForURL((u) => u.pathname === '/library');
});

test('需要处理（一种语言）：卡片写“需要处理”与原因，不写“正在翻译”；前往配置去设置页；详情同样提示', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [item] = seed(me, HUMAN_BLOCKED);
  await p.reload();
  const c = card(p, 'Blocked talk');
  await expect(c.locator('.cov .badge')).toHaveText('需要处理');
  await expect(c).not.toContainText('正在翻译');
  await expect(c.locator('.job-notice > span').first()).toHaveText('翻译服务余额不足。');
  await expect(c.locator('[data-configure]')).toHaveText('前往配置');
  await expect(c.locator('[data-resume]')).toHaveText('恢复');
  await expect(c.locator('[data-menu]')).toBeVisible();
  await c.locator('[data-menu]').click();
  await expect(c.locator('[data-menu-continue]')).toHaveCount(0); // 有需要处理的任务：不能接着生成
  await p.keyboard.press('Escape');
  await p.screenshot({ path: path.join(EVIDENCE, '01-card-blocked.png') });
  await p.goto(`${BASE}/library/${item}`);
  await expect(p.locator('.job-notice > span').first()).toHaveText('翻译服务余额不足。');
  await expect(p.locator('.cov.big .cov-label')).toHaveText('需要处理');
  await expect(p.locator('[data-row=failed]')).toHaveCount(0); // 没译文的句子不显示成“翻译没成功”
  await expect(p.locator('[data-continue]')).toHaveCount(0);
  await p.screenshot({ path: path.join(EVIDENCE, '02-detail-blocked.png') });
  await p.click('[data-configure]');
  await p.waitForURL((u) => u.pathname.startsWith('/settings'));
});

test('需要处理（几种语言、在“还有 N 种”里）：那一块写“需要处理”，提示单独写语言；语音识别服务按“语音识别服务…”写', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [, , url, vid] = seed(me, { ...AUDIO_PARTIAL, title: 'Many langs' });
  for (const tg of ['ja', 'ko']) seed(me, { ...AUDIO_PARTIAL, title: 'Many langs', target: tg, video: [vid, url] });
  seed(me, { ...AUDIO_PARTIAL, title: 'Many langs', target: 'es', segs: [[0, 10_000, 'done']], jobStatus: 'blocked_configuration', jobError: 'model.quota_exceeded', purpose: 'asr', sourcePath: 'audio', video: [vid, url] });
  await p.reload();
  const c = card(p, 'Many langs');
  await expect(c.locator('[data-cov-more]')).toHaveText('…还有 1 种');
  await expect(c.locator('.job-notice > span').first()).toHaveText('西班牙语：语音识别服务余额不足。');
  await p.screenshot({ path: path.join(EVIDENCE, '03-card-blocked-many.png') });
});

test('需要处理（几种语言、露在外面的一块）：那一块写黄色“需要处理”', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [, , url, vid] = seed(me, { ...AUDIO_PARTIAL, title: 'Two langs' });
  seed(me, { ...AUDIO_PARTIAL, title: 'Two langs', target: 'es', jobStatus: 'blocked_configuration', jobError: 'model.quota_exceeded', purpose: 'translation', sourcePath: 'audio', video: [vid, url] });
  await p.reload();
  const c = card(p, 'Two langs');
  await expect(c.locator('.chip-badge')).toHaveText('需要处理');
  await expect(c.locator('.job-notice > span').first()).toHaveText('西班牙语：翻译服务余额不足。');
});

test('详情里点恢复：配置还没改好 → 又回到需要处理，焦点回到“恢复”', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [item] = seed(me, HUMAN_BLOCKED);
  await p.goto(`${BASE}/library/${item}`);
  await p.click('[data-resume]');
  await expect(p.locator('#toast')).toHaveText('已恢复，正在继续处理');
  await expect(p.locator('#toast')).toHaveText('还是没法继续：还没有配置翻译服务。请检查设置后再恢复。', { timeout: 15_000 });
  await expect(p.locator('.job-notice')).toBeVisible();
  await expect(p.locator('[data-resume]')).toBeFocused();
});

test('恢复：配置还没改好 → 几秒内又回到“需要处理”，提示“还是没法继续”，焦点回到“恢复”', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  seed(me, HUMAN_BLOCKED); // 这个账户没有配置翻译服务：处理程序检查后又回到需要处理（真实的后台流程，模拟模型）
  await p.reload();
  const c = card(p, 'Blocked talk');
  await c.locator('[data-resume]').click();
  await expect(p.locator('#toast')).toHaveText('已恢复，正在继续处理');
  // 处理程序很快又把任务改回需要处理：提示条可能一闪而过，不检查这个中间状态（独立审查中 2）
  await expect(p.locator('#toast')).toHaveText('还是没法继续：还没有配置翻译服务。请检查设置后再恢复。', { timeout: 15_000 });
  await expect(c.locator('.job-notice')).toBeVisible();
  await expect(c.locator('[data-resume]')).toBeEnabled(); // 可以再点
  await expect(c.locator('[data-resume]')).toBeFocused();
});

test('恢复成功：提示条消失、提示“已恢复”；录音视频多说明一句（Q1）', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [, , , , job] = seed(me, { ...AUDIO_PARTIAL, title: 'Audio blocked', jobStatus: 'blocked_configuration', jobError: 'model.auth_failed', purpose: 'asr', sourcePath: 'audio' });
  // 恢复：不依赖处理程序能否真的继续——把任务直接改成进行中、处理程序一小时内不接手
  await p.route(new RegExp(`/api/v1/jobs/${job}/resume$`), (r) => {
    sql(`update jobs set status = 'running', error_code = null, error_purpose = null, run_after = now() + interval '1 hour' where id = '${job}'`);
    return r.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await p.reload();
  const c = card(p, 'Audio blocked');
  await expect(c.locator('.cov .badge')).toHaveText('需要处理');
  await c.locator('[data-resume]').click();
  await expect(p.locator('#toast')).toHaveText('已恢复。已收到的声音会接着处理；没看过的部分，需要回原视频开着播放才会继续。');
  await expect(c.locator('.job-notice')).toHaveCount(0);
  await expect(c).not.toContainText('需要处理'); // 立刻按进行中显示（独立审查中 3）
  expect(await p.evaluate(() => document.activeElement?.id)).toBe('main');
  await p.waitForTimeout(3_000);
  await expect(c.locator('.job-notice')).toHaveCount(0);
});

test('恢复请求失败：提示下面写“还不能恢复…”，可再点', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [, , , , job] = seed(me, HUMAN_BLOCKED);
  let fail = true;
  await p.route(new RegExp(`/api/v1/jobs/${job}/resume$`), (r) => (fail ? r.abort() : r.continue()));
  await p.reload();
  const c = card(p, 'Blocked talk');
  await c.locator('[data-resume]').click();
  await expect(c.locator('[data-resume-error]')).toHaveText('还不能恢复：请先在设置中完成配置并测试连接。');
  await expect(c.locator('[data-resume]')).toBeEnabled();
  fail = false;
  await c.locator('[data-resume]').click();
  await expect(p.locator('#toast')).toHaveText('已恢复，正在继续处理');
});

test('已被面板停掉的任务再点恢复：写“还不能恢复”，刷新后不再显示', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [, , , , job] = seed(me, HUMAN_BLOCKED);
  await p.reload();
  await expect(card(p, 'Blocked talk').locator('[data-resume]')).toBeVisible();
  sql(`update jobs set status = 'cancelled' where id = '${job}'`);
  const c = card(p, 'Blocked talk');
  await c.locator('[data-resume]').click();
  await expect(c.locator('[data-resume-error]')).toBeVisible();
  await p.reload();
  await expect(card(p, 'Blocked talk').locator('.job-notice')).toHaveCount(0);
});

test('登录失效时点恢复：回登录页', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  seed(me, HUMAN_BLOCKED);
  await p.reload();
  await expect(card(p, 'Blocked talk').locator('[data-resume]')).toBeVisible();
  await p.context().clearCookies();
  await card(p, 'Blocked talk').locator('[data-resume]').click();
  await p.waitForURL((u) => u.pathname === '/login');
  expect(new URL(p.url()).searchParams.get('next')).toBe('/library'); // 登录后回到原页
});

test('正在生成：详情写“正在生成；刷新页面可看到新增的句子”，不给接着生成', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [item] = seed(me, { ...AUDIO_PARTIAL, title: 'Running', jobStatus: 'running', sourcePath: 'audio', later: true });
  await p.goto(`${BASE}/library/${item}`);
  await expect(p.locator('[data-notice=running]')).toHaveText('这一种语言正在生成；刷新页面可看到新增的句子。');
  await expect(p.locator('[data-continue]')).toHaveCount(0);
  await expect(p.locator('.job-notice')).toHaveCount(0);
});

/** 页面上模拟一个已装的 VCO 插件（网站 ↔ 插件专用通道）：记下网站发来的请求。continueReply 为 'none' 时不回应（插件太旧，不认识请求） */
async function fakeExtension(p: Page, o: { loggedIn?: boolean; continueReply?: unknown } = {}) {
  await p.addInitScript((opt: { loggedIn?: boolean; continueReply?: unknown }) => {
    const calls: unknown[] = [];
    (window as unknown as { __vcoCalls: unknown[] }).__vcoCalls = calls;
    (window as unknown as { chrome: unknown }).chrome = {
      runtime: {
        lastError: undefined,
        sendMessage(_id: string, msg: { type: string }, cb: (r: unknown) => void) {
          calls.push(msg);
          let r: unknown = { ok: true };
          if (msg.type === 'vco.status') r = { installed: true, version: '0.1.0', build: null, installType: 'development', pinned: true, loggedIn: opt.loggedIn !== false, serverOrigin: location.origin };
          else if (msg.type === 'vco.login.begin') r = {};
          else if (msg.type === 'vco.continue') r = opt.continueReply === 'none' ? undefined : (opt.continueReply ?? { ok: true });
          setTimeout(() => cb(r), 10);
        },
      },
    };
  }, o);
}
const continueCalls = (p: Page) => p.evaluate(() => (window as unknown as { __vcoCalls: { type: string }[] }).__vcoCalls.filter((m) => m.type === 'vco.continue'));

test('在原站接着生成（插件在）：卡片菜单 → 说明（会自动开始、跳到 02:30）→ 打开并开始：请插件打开并自动开始；网站不预先标成“正在生成”', async () => {
  const p = await newPage();
  await fakeExtension(p);
  const me = await login(p, uniq());
  const [item, ver] = seed(me, AUDIO_PARTIAL);
  await p.reload();
  const c = card(p, 'Partial lecture');
  await c.locator('[data-menu]').click();
  await expect(c.locator('.menu [role=menuitem]')).toHaveText(['导出', '在原站接着生成', '共享', '删除']); // F10.5 起多一项“删除”，F11.1 起多一项“共享”
  await c.locator('[data-menu-continue]').click();
  const dlg = p.locator('dialog[open]');
  await expect(dlg.locator('#modal-title')).toHaveText('在原站接着生成');
  await expect(dlg.locator('[data-cont-auto]')).toHaveText('会在新标签打开 YouTube 上的原视频，跳到第一段缺的地方（02:30），并自动开始接着生成，不用再打开 VCO 面板。');
  await expect(dlg).toContainText('已做过的不再花钱');
  await expect(dlg.locator('[data-switch]')).toHaveCount(0);
  await expect(dlg.locator('[data-cont-go]')).toHaveText('打开并开始');
  await p.screenshot({ path: path.join(EVIDENCE, '04-continue-dialog.png') });
  await dlg.locator('[data-cont-go]').click();
  await expect(p.locator('#toast')).toHaveText('已在新标签打开原视频');
  await expect(dlg).toHaveCount(0);
  expect(await continueCalls(p)).toEqual([{ type: 'vco.continue', versionId: ver, ms: 150_000 }]);
  expect(await p.evaluate(() => document.activeElement?.hasAttribute('data-menu'))).toBe(true);
  await p.goto(`${BASE}/library/${item}`);
  await expect(p.locator('[data-notice=running]')).toHaveCount(0); // 以插件真正建立的任务为准
  await expect(p.locator('[data-continue]')).toBeVisible();
  await expect(p.locator('.gap-main .small').first()).toHaveText('点这里回原站从这里看；想补上，请用“在原站接着生成”。');
});

test('Q1：有没结束的任务（需要处理）时先说明会停止它；开始时只请插件停止那一个', async () => {
  const p = await newPage();
  await fakeExtension(p);
  const me = await login(p, uniq());
  const [, , , , blockedJob] = seed(me, HUMAN_BLOCKED);
  const [item, ver] = seed(me, AUDIO_PARTIAL);
  await p.goto(`${BASE}/library/${item}`);
  await p.click('[data-continue]');
  const dlg = p.locator('dialog[open]');
  await expect(dlg.locator('[data-switch]')).toHaveText('《Blocked talk》还有一个没结束的任务（需要处理）。开始后会停止它，已完成的字幕保留。');
  await p.screenshot({ path: path.join(EVIDENCE, '07-continue-switch.png') });
  await dlg.locator('[data-cont-go]').click();
  await expect(dlg).toHaveCount(0);
  expect(await continueCalls(p)).toEqual([{ type: 'vco.continue', versionId: ver, ms: 150_000, stopActive: blockedJob }]);
});

test('没装 / 停用插件：说明框提示，只打开原视频（回看链接跳到 150 秒）；被拦截时“在当前标签打开”', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [item, ver, url] = seed(me, AUDIO_PARTIAL);
  await p.goto(`${BASE}/library/${item}`);
  await p.click('[data-continue]');
  const dlg = p.locator('dialog[open]');
  await expect(dlg.locator('[data-noext]')).toContainText('没有找到 VCO 插件');
  await expect(dlg.locator('[data-cont-go]')).toHaveCount(0);
  await expect(dlg.locator('[data-cont-only]')).toHaveText('只打开 YouTube 原视频');
  await p.screenshot({ path: path.join(EVIDENCE, '05-continue-noext.png') });
  const [tab] = await Promise.all([p.context().waitForEvent('page'), dlg.locator('[data-cont-only]').click()]);
  expect(tab.url()).toBe(`${url}#vco=${ver}&vco_t=150`);
  await expect(dlg).toHaveCount(0);
  await tab.close();
  // 浏览器拦截新标签
  await p.evaluate(() => { window.open = () => null; });
  await p.click('[data-continue]');
  await p.click('dialog[open] [data-cont-only]');
  await expect(dlg.locator('#modal-title')).toHaveText('返回原站视频');
  await expect(dlg.locator('[data-manual-open]')).toHaveAttribute('href', `${url}#vco=${ver}&vco_t=150`);
  await p.keyboard.press('Escape');
  await expect(dlg).toHaveCount(0);
  await expect(p.locator('[data-continue]')).toBeFocused();
});

test('插件太旧（不认识请求）→ 改为没装的说明；插件没登录（跟随登录不成）→ 只打开原视频；插件出错 → “没能打开原视频，请重试”', async () => {
  for (const [opt, expectWhat] of [[{ continueReply: 'none' }, 'noext'], [{ loggedIn: false, continueReply: { ok: false, reason: 'login' } }, 'open'], [{ continueReply: { ok: false, reason: 'error' } }, 'error']] as const) {
    const p = await newPage();
    await fakeExtension(p, opt);
    const me = await login(p, uniq());
    const [item, ver, url] = seed(me, AUDIO_PARTIAL);
    await p.goto(`${BASE}/library/${item}`);
    await p.click('[data-continue]');
    const dlg = p.locator('dialog[open]');
    if (expectWhat === 'open') {
      const [tab] = await Promise.all([p.context().waitForEvent('page'), dlg.locator('[data-cont-go]').click()]);
      expect(tab.url()).toBe(`${url}#vco=${ver}&vco_t=150`);
      expect((await p.evaluate(() => (window as unknown as { __vcoCalls: { type: string }[] }).__vcoCalls.map((m) => m.type))).includes('vco.login.begin')).toBe(true); // 先试过让插件跟随登录
    } else {
      await dlg.locator('[data-cont-go]').click();
      if (expectWhat === 'noext') await expect(dlg.locator('[data-noext]')).toBeVisible();
      else await expect(dlg.locator('[data-cont-error]')).toHaveText('没能打开原视频，请重试。');
    }
    await p.context().close();
  }
});

test('跳到哪里：时长未知跳到已有部分末尾；只有翻译没成功的跳到第一句没成功的', async () => {
  const p = await newPage();
  await fakeExtension(p);
  const me = await login(p, uniq());
  const [a, va] = seed(me, { ...AUDIO_PARTIAL, title: 'Unknown length', duration: null, segs: [[0, 130_000, 'done']] });
  const [b, vb] = seed(me, { title: 'Some failed', kind: 'human_caption', duration: 60_000, cues: [[0, 'Hello', '你好']], untranslated: [[12_000, 'Failed one']], jobStatus: 'partial' });
  for (const [item, ver, ms] of [[a, va, 130_000], [b, vb, 12_000]] as const) {
    await p.goto(`${BASE}/library/${item}`);
    await p.click('[data-continue]');
    await p.click('dialog[open] [data-cont-go]');
    await expect(p.locator('dialog[open]')).toHaveCount(0);
    expect((await continueCalls(p)).at(-1)).toEqual({ type: 'vco.continue', versionId: ver, ms });
  }
});

test('不能接着生成：完整字幕、人工字幕被作者改过（占位行只写“点这里回原站从这里看。”）', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  seed(me, { title: 'Full talk', status: 'complete', duration: 60_000, segs: [[0, 60_000, 'done']], cues: [[0, 'Hello', '你好']], jobStatus: 'completed' });
  const [changed] = seed(me, { ...AUDIO_PARTIAL, title: 'Author changed', jobStatus: 'failed', jobError: 'source.changed' });
  await p.reload();
  for (const title of ['Full talk', 'Author changed']) {
    await card(p, title).locator('[data-menu]').click();
    await expect(card(p, title).locator('[data-menu-continue]')).toHaveCount(0);
    await p.keyboard.press('Escape');
  }
  await p.goto(`${BASE}/library/${changed}`);
  await expect(p.locator('[data-continue]')).toHaveCount(0);
  await expect(p.locator('.gap-main .small').first()).toHaveText('点这里回原站从这里看。');
});

test('英文 / 日文、手机宽 390：文案正确、不横向滚动、只用四色', async () => {
  for (const [locale, blocked, cont] of [['en-US', 'Action needed', 'Continue on the original site'], ['ja-JP', '対応が必要', '元のサイトで続きを生成']] as const) {
    const p = await newPage(locale, 390);
    const me = await login(p, uniq());
    const [item] = seed(me, HUMAN_BLOCKED);
    const [part] = seed(me, AUDIO_PARTIAL);
    await p.reload();
    await expect(card(p, 'Blocked talk').locator('.cov .badge')).toHaveText(blocked);
    await expect(card(p, 'Blocked talk').locator('[data-resume]')).toBeVisible();
    expect(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    for (const col of await colorsOf(p, '.job-notice, .job-notice *, .cov .badge')) expect(PALETTE.has(col), col).toBe(true);
    await p.goto(`${BASE}/library/${item}`);
    await expect(p.locator('.job-notice [data-configure]')).toBeVisible();
    expect(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    for (const col of await colorsOf(p, '.job-notice, .job-notice *')) expect(PALETTE.has(col), col).toBe(true);
    await p.goto(`${BASE}/library/${part}`);
    await p.click('[data-continue]');
    await expect(p.locator('dialog[open] #modal-title')).toHaveText(cont);
    expect(await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    for (const col of await colorsOf(p, 'dialog[open], dialog[open] *')) expect(PALETTE.has(col), col).toBe(true);
    await p.screenshot({ path: path.join(EVIDENCE, `06-${locale}-390.png`) });
    await p.context().close();
  }
});
