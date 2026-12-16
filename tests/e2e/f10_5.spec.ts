/**
 * F10.5 删除字幕 → 匿名转为平台公共字幕（PLAN-005-v4-F10.5-v2；原型 v8 删除对话框、v13 卡片菜单与详情按钮，文字按 Plan 第六节）。
 * 测试服务（scripts/e2e.sh：API 8800、网站 8810、数据库 vco_e2e，模拟模型）；字幕数据直接写入测试数据库。
 */
import { chromium, expect, test, type Browser, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { passwordLogin } from './helpers/auth';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EVIDENCE = path.resolve(ROOT, process.env.VCO_EVIDENCE_DIR ?? '.dev-logs/e2e/evidence', 'f10_5');
const BASE = 'http://127.0.0.1:8810';
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
// 四色 + 用户批准的例外：覆盖条浅灰 #D9D9D9、占位行浅灰底 #F2F2F2
const PALETTE = new Set(['rgb(255, 255, 255)', 'rgb(20, 20, 20)', 'rgb(112, 112, 112)', 'rgb(255, 212, 0)', 'rgba(0, 0, 0, 0)']);
fs.mkdirSync(EVIDENCE, { recursive: true });
const sql = (q: string) => execFileSync('psql', [DB, '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' }).trim();
const uniq = () => `f105-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
let n = 0;
const id = (p: string) => `${p}_f105${Date.now().toString(36)}${(n++).toString(36)}`;

async function login(page: Page, email: string) {
  sql('delete from rate_limits'); // 仅测试库：清掉按来源的次数计数，避免影响后面的测试（与 f10_1 相同）
  await page.goto(`${BASE}/login?next=/library`);
  await passwordLogin(page, email);
  await page.waitForURL((u) => u.pathname === '/library');
  return page.evaluate(async () => (await (await fetch('/api/v1/me', { credentials: 'include' })).json()).id as string);
}

interface Seed {
  title: string;
  platform?: 'youtube' | 'x';
  status?: 'complete' | 'partial' | 'in_progress';
  duration?: number | null;
  kind?: 'asr' | 'human_caption';
  segs?: [number, number, string][];
  cues?: [number, string, string][];
  untranslated?: [number, string][];
  sourceLanguage?: string;
  meta?: string;
  jobStatus?: string;
  age?: number;
  target?: string;
  video?: [string, string]; // 放进已有的视频：[视频编号, 网址]
}

/** 写入一份字幕与资料库条目；返回 [条目编号, 字幕编号, 视频网址, 视频编号] */
function seed(owner: string, s: Seed): [string, string, string, string] {
  const vid = s.video?.[0] ?? id('vid'), ver = id('sub'), tr = id('trk'), job = id('job'), item = id('lib');
  const pv = vid.slice(-11);
  const url = s.video?.[1] ?? (s.platform === 'x' ? `https://x.com/user/status/${pv}` : `https://www.youtube.com/watch?v=${pv}`);
  const dur = s.duration === undefined ? 600_000 : s.duration;
  const q: string[] = [];
  if (!s.video) q.push(
    `insert into videos (id, platform, platform_video_id, canonical_url, duration_ms) values ('${vid}', '${s.platform ?? 'youtube'}', '${pv}', '${url}', ${dur ?? 'null'})`);
  q.push(
    `insert into source_tracks (id, owner_id, video_id, source_type, language) values ('${tr}', '${owner}', '${vid}', '${s.kind ?? 'asr'}', 'en')`,
    `insert into subtitle_versions (id, owner_id, video_id, source_track_id, source_language, target_language, domain_id, domain_hash, status, generation_metadata) values ('${ver}', '${owner}', '${vid}', '${tr}', '${s.sourceLanguage ?? 'en'}', '${s.target ?? 'zh-Hans'}', 'computing', 'h', '${s.status ?? 'partial'}', '${s.meta ?? '{}'}')`,
    `insert into jobs (id, owner_id, video_id, version_id, mode, source_policy, status, config_snapshot, idempotency_key, request_hash) values ('${job}', '${owner}', '${vid}', '${ver}', 'generate', 'audio', '${s.jobStatus ?? 'partial'}', '{}', '${job}', 'x')`,
  );
  (s.segs ?? []).forEach(([a, b, st], i) => q.push(`insert into asr_segments (job_id, epoch, start_frame, end_frame, media_start_ms, media_end_ms, status, version_id) values ('${job}', 0, ${i * 1000}, ${i * 1000 + 999}, ${a}, ${b}, '${st}', '${ver}')`));
  (s.cues ?? []).forEach(([a, src, tgt], i) => {
    q.push(`insert into source_cues (track_id, cue_id, start_ms, end_ms, text) values ('${tr}', 'c${i}', ${a}, ${a + 2000}, '${src}')`);
    q.push(`insert into translated_cues (version_id, cue_id, revision, start_ms, end_ms, source_text, target_text, finalized) values ('${ver}', 'c${i}', 1, ${a}, ${a + 2000}, '${src}', '${tgt}', true)`);
  });
  (s.untranslated ?? []).forEach(([a, src], j) => q.push(`insert into source_cues (track_id, cue_id, start_ms, end_ms, text) values ('${tr}', 'u${j}', ${a}, ${a + 2000}, '${src}')`));
  q.push(`insert into library_items (id, owner_id, video_id, subtitle_version_id, title, author, duration_ms, created_at) values ('${item}', '${owner}', '${vid}', '${ver}', '${s.title}', 'Author', ${dur ?? 'null'}, now() - interval '${100 - (s.age ?? 0)} minutes')`);
  sql(`begin; ${q.join('; ')}; commit;`);
  return [item, ver, url, vid];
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
  const ctx = await browser.newContext({ locale, viewport: { width, height: 900 }, acceptDownloads: true });
  // 回原站：不真的打开 YouTube / X
  await ctx.route(/^https:\/\/(www\.youtube\.com|x\.com)\//, (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<title>blank</title>' }));
  return ctx.newPage();
}

/** 录音字幕：0–60 有字幕，60–100 没人说话，100–150 有字幕，150–300 没处理，300–400 有字幕，400–500 没处理 */
const PARTIAL: Seed = {
  title: 'Partial lecture',
  duration: 500_000,
  segs: [[0, 60_000, 'done'], [60_000, 100_000, 'silent'], [100_000, 150_000, 'done'], [150_000, 300_000, 'failed'], [300_000, 400_000, 'done']],
  cues: [[2_000, 'Welcome to the lecture', '欢迎来到这一讲'], [110_000, 'The middle part', '中间部分'], [310_000, 'Near the end', '快结束了']],
};
const COMPLETE: Seed = { title: 'Full talk', status: 'complete', duration: 60_000, segs: [[0, 60_000, 'done']], cues: [[0, 'Hello', '你好'], [30_000, 'Bye', '再见']], jobStatus: 'completed' };


const C2: [number, string, string][] = [[0, 'Hello', '你好'], [30_000, 'Bye', '再见']];
const FULL: Seed = { title: 'Full talk', status: 'complete', duration: 60_000, segs: [[0, 60_000, 'done']], cues: C2, jobStatus: 'completed' };
const owner = (ver: string) => sql(`select owner_id from subtitle_versions where id = '${ver}'`);

/** 别人（另一个账户）的字幕，以“只加载”的方式放进 me 的资料库；返回 [我的条目, 那份字幕] */
function sharedToMe(me: string, title: string): [string, string] {
  const other = id('usr');
  sql(`insert into users (id, email) values ('${other}', '${other}@example.com')`);
  const [, ver, , vid] = seed(other, { ...FULL, title });
  const g = id('grt'), item = id('lib');
  sql(`begin; update subtitle_versions set sharing_enabled = true where id = '${ver}'; insert into share_grants (id, owner_user_id, recipient_user_id, version_id) values ('${g}', '${other}', '${me}', '${ver}'); insert into library_items (id, owner_id, video_id, subtitle_version_id, share_grant_id, title, author) values ('${item}', '${me}', '${vid}', '${ver}', '${g}', '${title}', 'Author'); delete from library_items where owner_id = '${other}'; commit;`);
  return [item, ver];
}

test('详情删除：确认框写明匿名留给平台；删除后回到资料库，字幕转为平台公共字幕', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [item, ver] = seed(me, FULL);
  await p.goto(`${BASE}/library/${item}`);
  await expect(p.locator('[data-delete-btn]')).toHaveText('删除');
  await p.click('[data-delete-btn]');
  const dlg = p.locator('dialog[open]');
  await expect(dlg.locator('#modal-title')).toHaveText('删除这份字幕？');
  await expect(dlg.locator('[data-delete] p').first()).toHaveText('Full talk · 简体中文');
  await expect(dlg.locator('[data-del-body]')).toHaveText('删除后，这份字幕从你的资料库和账户中移除，不能恢复。字幕内容会匿名留在平台，供其他用户免费使用（不含你的任何账户信息）。已导出的文件不受影响。');
  await expect(dlg.locator('[data-del-running]')).toHaveCount(0);
  await expect(dlg.locator('[data-del-list]')).toHaveCount(0);
  await p.screenshot({ path: path.join(EVIDENCE, '01-detail-delete.png') });
  await dlg.locator('[data-del-yes]').click();
  await expect(p.locator('#toast')).toHaveText('已删除');
  await p.waitForURL((u) => u.pathname === '/library');
  await expect(p.locator('.card')).toHaveCount(0);
  expect(owner(ver)).toBe('usr_platform');
  expect(sql(`select count(*) from library_items where subtitle_version_id = '${ver}'`)).toBe('0');
});

test('卡片删除：一个视频几种语言，确认框列出语言，删除后卡片消失、数量更新；Esc 取消回到“…”', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [, vzh, url, vid] = seed(me, { ...FULL, title: 'Two langs' });
  const [, vja] = seed(me, { ...FULL, title: 'Two langs', target: 'ja', video: [vid, url], age: 5 });
  seed(me, { ...FULL, title: 'Keep me', age: 10 });
  await p.goto(`${BASE}/library`);
  const card = p.locator('.card', { hasText: 'Two langs' }); // 一张卡两种语言（卡片编号取排在前面的那一份）
  await card.locator('[data-menu]').click();
  await expect(card.locator('[data-menu-delete]')).toHaveText('删除');
  await card.locator('[data-menu-delete]').click();
  const dlg = p.locator('dialog[open]');
  await expect(dlg.locator('#modal-title')).toHaveText('删除这个视频的全部字幕？');
  await expect(dlg.locator('[data-del-list] li')).toHaveText(['将删除：日语、简体中文']); // 与卡片上的顺序相同
  await p.screenshot({ path: path.join(EVIDENCE, '02-card-delete.png') });
  await p.keyboard.press('Escape');
  await expect(dlg).toHaveCount(0);
  await expect(card.locator('[data-menu]')).toBeFocused();
  await card.locator('[data-menu]').click();
  await card.locator('[data-menu-delete]').click();
  await p.locator('dialog[open] [data-del-yes]').click();
  await expect(p.locator('#toast')).toHaveText('已删除');
  await expect(card).toHaveCount(0);
  await expect(p.locator('.card')).toHaveCount(1);
  await expect(p.locator('[data-tab="all"] span')).toHaveText('1');
  expect(owner(vzh)).toBe('usr_platform');
  expect(owner(vja)).toBe('usr_platform');
});

test('详情只删当前一种语言：回到下一个页签，另一种不受影响', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [zh, vzh, url, vid] = seed(me, { ...FULL, title: 'Two langs' });
  const [ja, vja] = seed(me, { ...FULL, title: 'Two langs', target: 'ja', video: [vid, url], age: 5 });
  await p.goto(`${BASE}/library/${zh}`);
  await p.click('[data-delete-btn]');
  await expect(p.locator('dialog[open] [data-delete] p').first()).toHaveText('Two langs · 简体中文');
  await p.locator('dialog[open] [data-del-yes]').click();
  await p.waitForURL((u) => u.pathname === `/library/${ja}`);
  await expect(p.locator('.lang-tabs')).toHaveCount(0); // 只剩一种
  expect(owner(vzh)).toBe('usr_platform');
  expect(owner(vja)).toBe(me);
});

test('正在生成：提示删除会先停止生成；没有一句译文的真的删除', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [item, ver] = seed(me, { title: 'Running', status: 'in_progress', jobStatus: 'running', segs: [], untranslated: [[1_000, 'Still generating']] });
  const tr = sql(`select source_track_id from subtitle_versions where id = '${ver}'`);
  await p.goto(`${BASE}/library/${item}`);
  await p.click('[data-delete-btn]');
  await expect(p.locator('dialog[open] [data-del-running]')).toHaveText('正在生成，删除会先停止生成。');
  await p.screenshot({ path: path.join(EVIDENCE, '03-running.png') });
  const del = p.waitForResponse((r) => r.request().method() === 'DELETE' && new URL(r.url()).pathname === `/api/v1/library/${item}`);
  await p.locator('dialog[open] [data-del-yes]').click();
  expect((await del).status()).toBe(200); // 网站把“找不到”也当作已删除并跳转，所以另查回答（独立审查低-2）
  await p.waitForURL((u) => u.pathname === '/library');
  const db = {
    subtitle_versions: sql(`select count(*) from subtitle_versions where id = '${ver}'`),
    jobs: sql(`select count(*) from jobs where version_id = '${ver}'`),
    // 原文没有别的字幕在用：一起删掉（ISS-210）
    source_tracks: sql(`select count(*) from source_tracks where id = '${tr}'`),
    source_cues: sql(`select count(*) from source_cues where track_id = '${tr}'`),
  };
  fs.writeFileSync(path.join(EVIDENCE, '03-running-db.json'), JSON.stringify({ track: tr, ...db }, null, 2));
  expect(db).toEqual({ subtitle_versions: '0', jobs: '0', source_tracks: '0', source_cues: '0' });
});

test('两种语言共用一份原文：详情里删掉一种（真的删除），另一种照常显示原文，原文留下（ISS-210）', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [zh, vzh, url, vid] = seed(me, { title: 'Shared source', kind: 'human_caption', untranslated: [[0, 'Line one.'], [3_000, 'Line two.']] });
  const [ja, vja] = seed(me, { title: 'Shared source', kind: 'human_caption', target: 'ja', video: [vid, url], age: 5 });
  // 同一份字幕原文先后翻成两种语言时，后一份复用前一份的原文（source_track.upload）
  const tr = sql(`select source_track_id from subtitle_versions where id = '${vzh}'`);
  const own = sql(`select source_track_id from subtitle_versions where id = '${vja}'`);
  sql(`begin; update subtitle_versions set source_track_id = '${tr}' where id = '${vja}'; delete from source_tracks where id = '${own}'; commit;`);
  await p.goto(`${BASE}/library/${zh}`);
  await p.click('[data-delete-btn]');
  await expect(p.locator('dialog[open] [data-delete] p').first()).toHaveText('Shared source · 简体中文');
  const del = p.waitForResponse((r) => r.request().method() === 'DELETE' && new URL(r.url()).pathname === `/api/v1/library/${zh}`);
  await p.locator('dialog[open] [data-del-yes]').click();
  expect((await del).status()).toBe(200);
  await p.waitForURL((u) => u.pathname === `/library/${ja}`);
  // 换页时旧内容先留着、两种语言的原文又一样：先等日文页真的显示出来（独立审查中-2）
  await expect(p.locator('.lang-tabs')).toHaveCount(0);
  await expect(p.locator('p.muted.small', { has: p.locator('[data-src-lang]') })).toContainText('英语 → 日语');
  await expect(p.locator('.failed-src')).toHaveText(['Line one.', 'Line two.']); // 另一种照常显示原文
  await p.screenshot({ path: path.join(EVIDENCE, '03b-shared-source-kept.png') });
  const timeline = await p.evaluate(async (item) => (await (await fetch(`/api/v1/library/${item}/timeline`, { credentials: 'include' })).json()) as { lines: { kind: string; source_text: string }[] }, ja);
  expect(timeline.lines.filter((l) => l.kind !== 'gap').map((l) => l.source_text)).toEqual(['Line one.', 'Line two.']); // 后面没处理的部分是“还没有字幕”
  const db = {
    deleted_version: sql(`select count(*) from subtitle_versions where id = '${vzh}'`),
    kept_version_track: sql(`select source_track_id from subtitle_versions where id = '${vja}'`),
    source_tracks: sql(`select count(*) from source_tracks where id = '${tr}'`),
    source_cues: sql(`select count(*) from source_cues where track_id = '${tr}'`),
  };
  fs.writeFileSync(path.join(EVIDENCE, '03b-db.json'), JSON.stringify({ track: tr, ...db }, null, 2));
  expect(db).toEqual({ deleted_version: '0', kept_version_track: tr, source_tracks: '1', source_cues: '2' });
});

test('来自共享：菜单与按钮写“移除”，只移除自己的这一项，所有者的字幕不动', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [item, ver] = sharedToMe(me, 'Shared one');
  const before = owner(ver);
  await p.goto(`${BASE}/library`);
  const card = p.locator(`.card[data-item="${item}"]`);
  await card.locator('[data-menu]').click();
  await expect(card.locator('[data-menu-delete]')).toHaveText('从资料库移除');
  await p.goto(`${BASE}/library/${item}`);
  await expect(p.locator('[data-delete-btn]')).toHaveText('从资料库移除');
  await p.click('[data-delete-btn]');
  const dlg = p.locator('dialog[open]');
  await expect(dlg.locator('#modal-title')).toHaveText('从资料库移除？');
  await expect(dlg.locator('[data-del-body]')).toHaveText('只从你的资料库移除，不影响所有者。之后在面板里遇到时还可以再加载。');
  await expect(dlg.locator('[data-del-yes]')).toHaveText('确认移除');
  await p.screenshot({ path: path.join(EVIDENCE, '04-remove-shared.png') });
  await dlg.locator('[data-del-yes]').click();
  await expect(p.locator('#toast')).toHaveText('已移除');
  await p.waitForURL((u) => u.pathname === '/library');
  expect(owner(ver)).toBe(before);
  expect(sql(`select count(*) from share_grants where version_id = '${ver}'`)).toBe('0');
});

test('卡片里既有自己的又有来自共享的：分别写“将删除”“将移除”', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [shared, sver] = sharedToMe(me, 'Mixed');
  const vid = sql(`select video_id from library_items where id = '${shared}'`);
  const url = sql(`select canonical_url from videos where id = '${vid}'`);
  const [, mver] = seed(me, { ...FULL, title: 'Mixed', target: 'ja', video: [vid, url] });
  await p.goto(`${BASE}/library`);
  const card = p.locator('.card').first();
  await card.locator('[data-menu]').click();
  await card.locator('[data-menu-delete]').click();
  await expect(p.locator('dialog[open] [data-del-list] li')).toHaveText(['将删除：日语', '将移除：简体中文（来自共享）']);
  await p.locator('dialog[open] [data-del-yes]').click();
  await expect(p.locator('.card')).toHaveCount(0);
  expect(owner(mver)).toBe('usr_platform');
  expect(owner(sver)).not.toBe('usr_platform');
});

test('删除失败：提示并可重试；已被删除（找不到）当作已删除', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [item, ver] = seed(me, FULL);
  await p.goto(`${BASE}/library/${item}`);
  let calls = 0;
  await p.route(`**/api/v1/library/${item}`, (r) => (r.request().method() === 'DELETE' && calls++ === 0 ? r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":{"code":"internal","message":"x"}}' }) : r.fallback()));
  await p.click('[data-delete-btn]');
  const dlg = p.locator('dialog[open]');
  await dlg.locator('[data-del-yes]').click();
  await expect(dlg.locator('[data-del-error]')).toHaveText('删除失败，请重试。');
  await expect(dlg.locator('[data-del-yes]')).toHaveText('重试');
  expect(owner(ver)).toBe(me); // 数据不变
  await p.screenshot({ path: path.join(EVIDENCE, '05-fail-retry.png') });
  await dlg.locator('[data-del-yes]').click();
  await expect(p.locator('#toast')).toHaveText('已删除');
  expect(owner(ver)).toBe('usr_platform');
  // 另一份：网页还开着时已在别处删掉
  const [item2, ver2] = seed(me, { ...FULL, title: 'Gone elsewhere' });
  await p.goto(`${BASE}/library/${item2}`);
  await expect(p.locator('[data-delete-btn]')).toBeVisible();
  await p.request.delete(`${BASE}/api/v1/library/${item2}`, { headers: { 'x-vco-csrf': (await p.context().cookies()).find((c) => c.name === 'vco_csrf')!.value } });
  expect(owner(ver2)).toBe('usr_platform');
  await p.click('[data-delete-btn]');
  await p.locator('dialog[open] [data-del-yes]').click();
  await expect(p.locator('#toast')).toHaveText('已删除');
  await p.waitForURL((u) => u.pathname === '/library');
});

test('登录过期：转到登录页', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [item] = seed(me, FULL);
  await p.goto(`${BASE}/library/${item}`);
  await p.click('[data-delete-btn]');
  sql(`update sessions set revoked_at = now() where user_id = '${me}'`);
  await p.locator('dialog[open] [data-del-yes]').click();
  await p.waitForURL((u) => u.pathname === '/login');
});

for (const [locale, title, confirm, body] of [
  ['en-US', 'Delete these subtitles?', 'Delete', 'The subtitle text stays on the platform anonymously'],
  ['ja-JP', 'この字幕を削除しますか？', '削除する', '字幕の内容は匿名でプラットフォームに残り'],
] as const) {
  test(`三语与 390 宽：${locale}`, async () => {
    const p = await newPage(locale, 390);
    const me = await login(p, uniq());
    const [item] = seed(me, FULL);
    await p.goto(`${BASE}/library/${item}`);
    await p.click('[data-delete-btn]');
    const dlg = p.locator('dialog[open]');
    await expect(dlg.locator('#modal-title')).toHaveText(title);
    await expect(dlg.locator('[data-del-yes]')).toHaveText(confirm);
    await expect(dlg.locator('[data-del-body]')).toContainText(body);
    expect(await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
    for (const el of await dlg.locator('*').all()) {
      const c = await el.evaluate((e) => getComputedStyle(e).color);
      expect(PALETTE.has(c), c).toBe(true);
    }
    await p.screenshot({ path: path.join(EVIDENCE, `06-${locale}-390.png`) });
  });
}

test('删除账户确认框：补一句字幕会匿名留在平台', async () => {
  const p = await newPage();
  await login(p, uniq());
  await p.goto(`${BASE}/settings/account`);
  await p.getByRole('button', { name: '删除账户' }).click();
  await expect(p.locator('dialog[open] [data-delete-public]')).toHaveText('你的字幕会匿名留在平台，供其他用户使用。');
  await p.screenshot({ path: path.join(EVIDENCE, '07-account.png') });
});
