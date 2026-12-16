/**
 * F11.1 共享与撤销（PLAN-005-v4-F11.1；原型 v8 共享 / 管理 / 撤销对话框，v13 卡片菜单与详情按钮，文字按 Plan 第六节）。
 * 测试服务（scripts/e2e.sh：API 8800、网站 8810、数据库 vco_e2e，模拟模型）；字幕数据直接写入测试数据库。
 * 模拟生成的（generation_metadata.simulated）任何模式下都不能共享（Q3），这里写入带标记的一份核对。
 */
import { chromium, expect, test, type Browser, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { passwordLogin } from './helpers/auth';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EVIDENCE = path.resolve(ROOT, process.env.VCO_EVIDENCE_DIR ?? '.dev-logs/e2e/evidence', 'f11_1');
const BASE = 'http://127.0.0.1:8810';
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
// 四色 + 用户批准的例外：覆盖条浅灰 #D9D9D9、占位行浅灰底 #F2F2F2
const PALETTE = new Set(['rgb(255, 255, 255)', 'rgb(20, 20, 20)', 'rgb(112, 112, 112)', 'rgb(255, 212, 0)', 'rgba(0, 0, 0, 0)']);
fs.mkdirSync(EVIDENCE, { recursive: true });
const sql = (q: string) => execFileSync('psql', [DB, '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' }).trim();
const uniq = () => `f111-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
let n = 0;
const id = (p: string) => `${p}_f111${Date.now().toString(36)}${(n++).toString(36)}`;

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

const C2: [number, string, string][] = [[0, 'Hello', '你好'], [30_000, 'Bye', '再见']];
const FULL: Seed = { title: 'Full talk', status: 'complete', duration: 60_000, segs: [[0, 60_000, 'done']], cues: C2, jobStatus: 'completed' };
/** 部分字幕，已有 2 分 10 秒（不到一半） */
const PART: Seed = { title: 'Long lecture', duration: 600_000, segs: [[0, 130_000, 'done']], cues: C2 };
/** 部分字幕，只有 1 分钟（不到 2 分钟，也不到一半） */
const SHORT: Seed = { title: 'Barely started', duration: 600_000, segs: [[0, 60_000, 'done']], cues: C2 };
const shared = (ver: string) => sql(`select sharing_enabled from subtitle_versions where id = '${ver}'`);

test('详情开启完整字幕的共享：概览、说明、确认后显示“已共享（今天 起）”，“我共享的”数量 +1', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [item, ver] = seed(me, FULL);
  await p.goto(`${BASE}/library/${item}`);
  await expect(p.locator('[data-sharing]')).toHaveText('仅自己可见');
  await expect(p.locator('[data-share-btn]')).toHaveText('共享');
  await p.click('[data-share-btn]');
  const dlg = p.locator('dialog[open]');
  await expect(dlg.locator('#modal-title')).toHaveText('共享这份字幕');
  await expect(dlg.locator('[data-share-overview]')).toContainText('Full talk');
  await expect(dlg.locator('[data-share-overview] p')).toHaveText('2 句 · 英语 → 简体中文 · 计算机');
  await expect(dlg.locator('[data-share-overview] .badge')).toHaveText('完整');
  await expect(dlg).toContainText('这一份字幕的原文、译文（含你改过的）、时间和视频基本信息。之后你改的译文，对方也会看到。');
  await expect(dlg).not.toContainText('这是部分字幕'); // 完整字幕不写
  await expect(dlg).not.toContainText('已有的句子不会改');
  await p.screenshot({ path: path.join(EVIDENCE, '01-share-on.png') });
  await dlg.locator('[data-share-yes]').click();
  await expect(p.locator('#toast')).toHaveText('已开启共享');
  await expect(dlg).toHaveCount(0);
  const d = new Date();
  await expect(p.locator('[data-sharing]')).toHaveText(`已共享（${d.getMonth() + 1} 月 ${d.getDate()} 日 起）`);
  await expect(p.locator('[data-share-btn]')).toHaveText('管理共享');
  await expect(p.locator('[data-share-btn]')).toBeFocused();
  expect(shared(ver)).toBe('t');
  await p.goto(`${BASE}/library`);
  await expect(p.locator('[data-tab="shared_by_me"] span')).toHaveText('1');
  await expect(p.locator(`.card[data-item="${item}"]`)).toContainText('已共享');
});

test('管理共享 → 撤销（再确认一次，可返回）→ 仅自己可见；撤销后可再开启', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [item, ver] = seed(me, PART);
  sql(`update subtitle_versions set sharing_enabled = true, shared_at = now() where id = '${ver}'`);
  await p.goto(`${BASE}/library/${item}`);
  await p.click('[data-share-btn]');
  const dlg = p.locator('dialog[open]');
  await expect(dlg.locator('#modal-title')).toHaveText('管理共享');
  await expect(dlg.locator('[data-share-state]')).toContainText('已共享（');
  await expect(dlg).toContainText('这是部分字幕。你之后接着生成的部分，对方也能看到。');
  await expect(dlg.locator('[data-share-overview] .cov-label')).toBeVisible(); // 部分字幕：已有多少 + 覆盖条
  await p.screenshot({ path: path.join(EVIDENCE, '02-manage.png') });
  await dlg.locator('[data-revoke]').click();
  await expect(dlg.locator('#modal-title')).toHaveText('撤销共享？');
  await expect(dlg).toContainText('撤销后，新的人不会再看到这份字幕的推荐。');
  await expect(dlg).toContainText('已经拿到的人仍可查看和导出；复制走的那一份不受影响。');
  await p.screenshot({ path: path.join(EVIDENCE, '03-revoke.png') });
  await dlg.getByRole('button', { name: '返回' }).click();
  await expect(dlg.locator('#modal-title')).toHaveText('管理共享');
  await dlg.locator('[data-revoke]').click();
  await dlg.locator('[data-revoke-yes]').click();
  await expect(p.locator('#toast')).toHaveText('已撤销共享');
  await expect(p.locator('[data-sharing]')).toHaveText('仅自己可见');
  expect(shared(ver)).toBe('f');
  await p.click('[data-share-btn]');
  await expect(p.locator('dialog[open] #modal-title')).toHaveText('共享这份字幕');
  await p.locator('dialog[open] [data-share-yes]').click();
  await expect(p.locator('#toast')).toHaveText('已开启共享');
  expect(shared(ver)).toBe('t');
});

test('卡片菜单：部分字幕已有 2 分钟可共享；不够时灰着并说明；Esc 关闭对话框回到“…”', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [ok, okVer] = seed(me, PART);
  const [low] = seed(me, { ...SHORT, age: 5 });
  await p.goto(`${BASE}/library`);
  const lowCard = p.locator(`.card[data-item="${low}"]`);
  await lowCard.locator('[data-menu]').click();
  await expect(lowCard.locator('[data-menu-share]')).toBeDisabled();
  await expect(lowCard.locator('[data-menu-share-note]')).toHaveText('字幕还太少，暂时不能共享（需满 2 分钟或 50%）。');
  await p.screenshot({ path: path.join(EVIDENCE, '04-below.png') });
  await p.keyboard.press('Escape');
  const card = p.locator(`.card[data-item="${ok}"]`);
  await card.locator('[data-menu]').click();
  await expect(card.locator('[data-menu-share]')).toHaveText('共享');
  await expect(card.locator('[data-menu-share-note]')).toHaveCount(0);
  await card.locator('[data-menu-share]').click();
  const dlg = p.locator('dialog[open]');
  await expect(dlg.locator('[data-share-overview] p')).toHaveText('2 句 · 英语 → 简体中文 · 计算机'); // 卡片打开时读一次句数
  await p.keyboard.press('Escape');
  await expect(dlg).toHaveCount(0);
  await expect(card.locator('[data-menu]')).toBeFocused();
  await card.locator('[data-menu]').click();
  await card.locator('[data-menu-share]').click();
  await p.locator('dialog[open] [data-share-yes]').click();
  await expect(p.locator('#toast')).toHaveText('已开启共享');
  await expect(card).toContainText('已共享');
  await expect(p.locator('[data-tab="shared_by_me"] span')).toHaveText('1');
  expect(shared(okVer)).toBe('t');
});

test('详情：门槛不够时按钮灰着并说明；来自共享的一项没有共享按钮和“共享”一行', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [low] = seed(me, SHORT);
  await p.goto(`${BASE}/library/${low}`);
  await expect(p.locator('[data-share-btn]')).toBeDisabled();
  await expect(p.locator('[data-share-note]')).toHaveText('字幕还太少，暂时不能共享（需满 2 分钟或 50%）。');
  await p.screenshot({ path: path.join(EVIDENCE, '05-detail-below.png') });
  const other = id('usr');
  sql(`insert into users (id, email) values ('${other}', '${other}@example.com')`);
  const [, ver, , vid] = seed(other, { ...FULL, title: 'From someone' });
  const g = id('grt'), item = id('lib');
  sql(`begin; update subtitle_versions set sharing_enabled = true where id = '${ver}'; insert into share_grants (id, owner_user_id, recipient_user_id, version_id) values ('${g}', '${other}', '${me}', '${ver}'); insert into library_items (id, owner_id, video_id, subtitle_version_id, share_grant_id, title, author) values ('${item}', '${me}', '${vid}', '${ver}', '${g}', 'From someone', 'Author'); delete from library_items where owner_id = '${other}'; commit;`);
  await p.goto(`${BASE}/library/${item}`);
  await expect(p.locator('[data-delete-btn]')).toHaveText('从资料库移除');
  await expect(p.locator('[data-share-btn]')).toHaveCount(0);
  await expect(p.locator('[data-sharing]')).toHaveCount(0);
  await p.goto(`${BASE}/library`);
  const card = p.locator(`.card[data-item="${item}"]`);
  await card.locator('[data-menu]').click();
  await expect(card.locator('[data-menu-share]')).toHaveCount(0);
});

test('开启失败：对话框内提示并可重试；状态不变', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [item, ver] = seed(me, FULL);
  await p.goto(`${BASE}/library/${item}`);
  let calls = 0;
  await p.route(`**/api/v1/library/${item}/sharing`, (r) => (calls++ === 0 ? r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":{"code":"internal","message":"x"}}' }) : r.fallback()));
  await p.click('[data-share-btn]');
  const dlg = p.locator('dialog[open]');
  await dlg.locator('[data-share-yes]').click();
  await expect(dlg.locator('[data-share-error]')).toHaveText('没有成功，请重试。');
  await expect(dlg.locator('[data-share-yes]')).toHaveText('重试');
  expect(shared(ver)).toBe('f');
  await p.screenshot({ path: path.join(EVIDENCE, '06-fail.png') });
  await dlg.locator('[data-share-yes]').click();
  await expect(p.locator('#toast')).toHaveText('已开启共享');
  expect(shared(ver)).toBe('t');
});

test('共享时这一份刚被别处删除：提示后回资料库', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [item] = seed(me, FULL);
  await p.goto(`${BASE}/library/${item}`);
  await p.click('[data-share-btn]');
  sql(`delete from library_items where id = '${item}'`);
  await p.locator('dialog[open] [data-share-yes]').click();
  await expect(p.locator('#toast')).toHaveText('这份字幕已不存在。');
  await p.waitForURL((u) => u.pathname === '/library');
});

test('模拟生成的：按钮灰着并写明原因', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [item, ver] = seed(me, { ...FULL, meta: '{"simulated": true}' });
  await p.goto(`${BASE}/library/${item}`);
  await expect(p.locator('[data-share-btn]')).toBeDisabled();
  await expect(p.locator('[data-share-note]')).toHaveText('模拟生成的字幕不能共享。');
  await p.screenshot({ path: path.join(EVIDENCE, '08-simulated.png') });
  expect(shared(ver)).toBe('f');
});

test('后台拒绝（打开对话框后门槛变化）：写明原因，不给“重试”', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [item, ver] = seed(me, FULL);
  await p.goto(`${BASE}/library/${item}`);
  await p.route(`**/api/v1/library/${item}/sharing`, (r) => r.fulfill({ status: 409, contentType: 'application/json', body: '{"code":"library.not_shareable","message":"x","retryable":false,"request_id":"t","details":{"reason":"below_threshold"}}' }));
  await p.click('[data-share-btn]');
  const dlg = p.locator('dialog[open]');
  await dlg.locator('[data-share-yes]').click();
  await expect(dlg.locator('[data-share-error]')).toHaveText('字幕还太少，暂时不能共享（需满 2 分钟或 50%）。');
  await expect(dlg.locator('[data-share-yes]')).toBeDisabled();
  await expect(dlg.locator('[data-share-yes]')).toHaveText('确认开启共享');
  expect(shared(ver)).toBe('f');
});

test('只用键盘：Tab 到“共享”→ Enter 打开 → Tab 到确认 → Enter 开启', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [item, ver] = seed(me, FULL);
  await p.goto(`${BASE}/library/${item}`);
  await p.locator('[data-share-btn]').focus();
  await p.keyboard.press('Enter');
  const dlg = p.locator('dialog[open]');
  await expect(dlg.locator('#modal-title')).toHaveText('共享这份字幕');
  for (let i = 0; i < 6 && !(await dlg.locator('[data-share-yes]').evaluate((e) => e === document.activeElement)); i++) await p.keyboard.press('Tab');
  await expect(dlg.locator('[data-share-yes]')).toBeFocused();
  await p.keyboard.press('Enter');
  await expect(p.locator('#toast')).toHaveText('已开启共享');
  expect(shared(ver)).toBe('t');
});

test('登录过期：转到登录页', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [item, ver] = seed(me, FULL);
  await p.goto(`${BASE}/library/${item}`);
  await p.click('[data-share-btn]');
  sql(`update sessions set revoked_at = now() where user_id = '${me}'`);
  await p.locator('dialog[open] [data-share-yes]').click();
  await p.waitForURL((u) => u.pathname === '/login');
  expect(shared(ver)).toBe('f');
});

test('按组共享：同条件更完整的 B 出现后，B 自动“已共享”（开启日期沿用、显示最近更新），拿到的人跟着换成 B', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [a, av, url, vid] = seed(me, PART);
  sql(`update subtitle_versions set sharing_enabled = true, shared_at = now() - interval '2 days' where id = '${av}'`);
  const other = id('usr');
  sql(`insert into users (id, email) values ('${other}', '${other}@example.com')`);
  const g = id('grt'), theirs = id('lib');
  sql(`begin; insert into share_grants (id, owner_user_id, recipient_user_id, version_id) values ('${g}', '${me}', '${other}', '${av}'); insert into library_items (id, owner_id, video_id, subtitle_version_id, share_grant_id, title, author) values ('${theirs}', '${other}', '${vid}', '${av}', '${g}', 'Long lecture', 'Author'); commit;`);
  const [b, bv] = seed(me, { ...PART, status: 'complete', jobStatus: 'completed', segs: [[0, 600_000, 'done']], video: [vid, url], age: 5 });
  await p.goto(`${BASE}/library`);
  await expect(p.locator('[data-tab="shared_by_me"] span')).toHaveText('1');
  await p.goto(`${BASE}/library/${b}`);
  const since = new Date(Date.now() - 2 * 86400_000), now = new Date();
  await expect(p.locator('[data-sharing]')).toHaveText(`已共享（${since.getMonth() + 1} 月 ${since.getDate()} 日 起 · 最近更新 ${now.getMonth() + 1} 月 ${now.getDate()} 日）`);
  await p.screenshot({ path: path.join(EVIDENCE, '09-group-switch.png') });
  await p.click('[data-share-btn]');
  await expect(p.locator('dialog[open] [data-share-state]')).toContainText('最近更新');
  expect(sql(`select sharing_enabled from subtitle_versions where id = '${av}'`)).toBe('f');
  expect(sql(`select subtitle_version_id from library_items where id = '${theirs}'`)).toBe(bv);
  expect(a).not.toBe(b);
});

test('来自共享的一项：详情显示“最近更新”；时长不知道时门槛说明只写 2 分钟', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const other = id('usr');
  sql(`insert into users (id, email) values ('${other}', '${other}@example.com')`);
  const [, ver, , vid] = seed(other, { ...FULL, title: 'From someone' });
  const g = id('grt'), item = id('lib');
  sql(`begin; update subtitle_versions set sharing_enabled = true, shared_at = now() where id = '${ver}'; insert into share_grants (id, owner_user_id, recipient_user_id, version_id) values ('${g}', '${other}', '${me}', '${ver}'); insert into library_items (id, owner_id, video_id, subtitle_version_id, share_grant_id, title, author) values ('${item}', '${me}', '${vid}', '${ver}', '${g}', 'From someone', 'Author'); delete from library_items where owner_id = '${other}'; commit;`);
  await p.goto(`${BASE}/library/${item}`);
  const now = new Date();
  await expect(p.locator('[data-shared-updated]')).toHaveText(`${now.getMonth() + 1} 月 ${now.getDate()} 日`);
  const [low] = seed(me, { ...SHORT, duration: null });
  await p.goto(`${BASE}/library/${low}`);
  await expect(p.locator('[data-share-note]')).toHaveText('字幕还太少，暂时不能共享（需满 2 分钟）。');
});

for (const [locale, title, confirm, what] of [
  ['zh-CN', '共享这份字幕', '确认开启共享', '含你改过的'],
  ['en-US', 'Share these subtitles', 'Turn on sharing', 'including your edits'],
  ['ja-JP', 'この字幕を共有', '共有をオンにする', 'あなたの修正を含む'],
] as const) {
  test(`三语与 390 宽：${locale}`, async () => {
    const p = await newPage(locale, 390);
    const me = await login(p, uniq());
    const [item] = seed(me, PART);
    await p.goto(`${BASE}/library/${item}`);
    await p.click('[data-share-btn]');
    const dlg = p.locator('dialog[open]');
    await expect(dlg.locator('#modal-title')).toHaveText(title);
    await expect(dlg.locator('[data-share-yes]')).toHaveText(confirm);
    await expect(dlg).toContainText(what);
    expect(await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
    for (const el of await dlg.locator('*').all()) {
      const c = await el.evaluate((e) => getComputedStyle(e).color);
      expect(PALETTE.has(c), c).toBe(true);
    }
    await p.screenshot({ path: path.join(EVIDENCE, `07-${locale}-390.png`) });
    await dlg.locator('[data-share-yes]').click();
    await expect(dlg).toHaveCount(0);
    await p.click('[data-share-btn]');
    await expect(dlg.locator('[data-revoke]')).toBeVisible();
  });
}
