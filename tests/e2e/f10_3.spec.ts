/**
 * F10.3 导出 TXT / 双语 SRT（PLAN-005-v2-F10.3；原型 PROTO-001-v8 导出对话框、v10 卡片“…”菜单）。
 * 测试服务（scripts/e2e.sh：API 8800、网站 8810、数据库 vco_e2e，模拟模型）；字幕数据直接写入测试数据库。
 * 下载的文件读回来逐字比对（含开头的 UTF-8 标记）。
 */
import { chromium, expect, test, type Browser, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { passwordLogin } from './helpers/auth';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EVIDENCE = path.resolve(ROOT, process.env.VCO_EVIDENCE_DIR ?? '.dev-logs/e2e/evidence', 'f10_3');
const BASE = 'http://127.0.0.1:8810';
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
// 四色 + 用户批准的例外：覆盖条浅灰 #D9D9D9、占位行浅灰底 #F2F2F2
const PALETTE = new Set(['rgb(255, 255, 255)', 'rgb(20, 20, 20)', 'rgb(112, 112, 112)', 'rgb(255, 212, 0)', 'rgba(0, 0, 0, 0)']);
fs.mkdirSync(EVIDENCE, { recursive: true });
const sql = (q: string) => execFileSync('psql', [DB, '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' }).trim();
const uniq = () => `f103-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
let n = 0;
const id = (p: string) => `${p}_f103${Date.now().toString(36)}${(n++).toString(36)}`;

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

async function download(p: Page): Promise<[string, string]> {
  const [dl] = await Promise.all([p.waitForEvent('download'), p.click('dialog[open] [data-exp-download]')]);
  return [dl.suggestedFilename(), fs.readFileSync((await dl.path())!, 'utf8')];
}

test('完整字幕：详情导出 SRT / TXT，没有提示与勾选，文件逐字核对', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [item, , url, vid] = seed(me, COMPLETE);
  const pv = vid.slice(-11);
  await p.goto(`${BASE}/library/${item}`);
  await p.click('[data-export-btn]');
  const dlg = p.locator('dialog[open]');
  await expect(dlg.locator('#modal-title')).toHaveText('导出双语字幕');
  await expect(dlg.locator('[data-exp-which]')).toHaveText('简体中文 · 完整');
  await expect(dlg.locator('[data-exp-partial]')).toHaveCount(0);
  await expect(dlg.locator('#exp-consent')).toHaveCount(0);
  await expect(dlg.locator('#exp-name')).toHaveText(`Full-talk.${pv}.zh-Hans.srt`);
  await expect(dlg.locator('#exp-preview')).toContainText('00:00:00,000 --> 00:00:02,000');
  await p.screenshot({ path: path.join(EVIDENCE, '01-complete-srt.png') });
  const [name, body] = await download(p);
  expect(name).toBe(`Full-talk.${pv}.zh-Hans.srt`);
  expect(body).toBe('﻿1\n00:00:00,000 --> 00:00:02,000\nHello\n你好\n\n2\n00:00:30,000 --> 00:00:32,000\nBye\n再见\n');
  await expect(dlg).toHaveCount(0);
  await expect(p.locator('#toast')).toHaveText(`已下载 Full-talk.${pv}.zh-Hans.srt`);
  await p.click('[data-export-btn]');
  await p.locator('dialog[open] #exp-fmt').selectOption('txt');
  await expect(p.locator('dialog[open] #exp-name')).toHaveText(`Full-talk.${pv}.zh-Hans.txt`);
  await expect(p.locator('dialog[open] small')).toContainText('缺的地方写“这部分还没有字幕”');
  const [, txt] = await download(p);
  expect(txt).toBe(`﻿标题：Full talk\n链接：${url}\n语言：en → zh-Hans\n领域：计算机\n状态：完整\n\n[00:00:00.000 --> 00:00:02.000]\n原文：Hello\n译文：你好\n\n[00:00:30.000 --> 00:00:32.000]\n原文：Bye\n译文：再见\n`);
});

test('部分字幕：列出缺口，勾选后才能下载，切换格式保留勾选，文件名带 partial，TXT 写占位', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [item, , , vid] = seed(me, PARTIAL);
  const pv = vid.slice(-11);
  await p.goto(`${BASE}/library/${item}`);
  await p.click('[data-export-btn]');
  const dlg = p.locator('dialog[open]');
  await expect(dlg.locator('[data-exp-partial]')).toHaveText('这是部分字幕，缺：02:30–05:00、06:40–08:20。SRT 只导出有字幕的句子；TXT 会在缺的地方写明。');
  await expect(dlg.locator('[data-exp-which]')).toHaveText('简体中文 · 已有 50%（04:10 / 08:20）');
  await expect(dlg.locator('#exp-name')).toHaveText(`Partial-lecture.${pv}.zh-Hans.partial.srt`);
  await expect(dlg.locator('[data-exp-download]')).toBeDisabled();
  await dlg.locator('#exp-consent').check();
  await expect(dlg.locator('[data-exp-download]')).toBeEnabled();
  await dlg.locator('#exp-fmt').selectOption('txt');
  await expect(dlg.locator('#exp-consent')).toBeChecked();
  await expect(dlg.locator('#exp-preview')).toContainText('这部分还没有字幕');
  await expect(dlg.locator('#exp-preview')).toContainText('状态：部分完成 · 缺：00:02:30.000–00:05:00.000、00:06:40.000–00:08:20.000');
  await p.screenshot({ path: path.join(EVIDENCE, '02-partial-txt.png') });
  const [name, txt] = await download(p);
  expect(name).toBe(`Partial-lecture.${pv}.zh-Hans.partial.txt`);
  expect(txt).toContain('[00:02:30.000 --> 00:05:00.000]\n这部分还没有字幕\n\n[00:05:10.000 --> 00:05:12.000]\n原文：Near the end');
  expect(txt).not.toContain('00:01:00.000'); // 没人说话的 40 秒不写
  // 关掉再打开：勾选重新来
  await p.click('[data-export-btn]');
  await expect(p.locator('dialog[open] #exp-consent')).not.toBeChecked();
  await expect(p.locator('dialog[open] [data-exp-download]')).toBeDisabled();
});

test('翻译没成功：提示 N 句、SRT 只放原文', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [item] = seed(me, { title: 'Human', kind: 'human_caption', duration: 600_000, cues: [[0, 'Hi', '嗨']], untranslated: [[5_000, 'Lost line']] });
  await p.goto(`${BASE}/library/${item}`);
  await p.click('[data-export-btn]');
  await expect(p.locator('dialog[open] [data-exp-partial]')).toHaveText('这是部分字幕：1 句翻译没成功，导出时只有原文。');
  await p.locator('dialog[open] #exp-consent').check();
  const [, srt] = await download(p);
  expect(srt).toBe('﻿1\n00:00:00,000 --> 00:00:02,000\nHi\n嗨\n\n2\n00:00:05,000 --> 00:00:07,000\nLost line\n');
});

test('卡片“…”菜单：导出（F10.5 起另有删除）；导出主要那一份并写明语言；Esc 关闭回到按钮；一句都没有时不可用', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [zh, , url, vid] = seed(me, { ...COMPLETE, title: 'Two langs' });
  seed(me, { ...PARTIAL, title: 'Two langs', target: 'ja', duration: 60_000, video: [vid, url], age: 5 });
  seed(me, { title: 'Empty one', segs: [], jobStatus: 'failed', age: 10 });
  await p.goto(`${BASE}/library`);
  const card = p.locator(`.card[data-item="${zh}"]`);
  await card.locator('[data-menu]').click();
  await expect(card.locator('.menu [role=menuitem]')).toHaveText(['导出', '共享', '删除']); // F10.5 起多一项“删除”，F11.1 起多一项“共享”
  await expect(card.locator('[data-menu-export]')).toHaveText('导出');
  await p.screenshot({ path: path.join(EVIDENCE, '03-card-menu.png') });
  await expect(card.locator('[data-menu-export]')).toBeFocused(); // 打开时焦点进菜单（独立审查低 11）
  await p.keyboard.press('Escape');
  await expect(card.locator('.menu')).toHaveCount(0);
  await expect(card.locator('[data-menu]')).toBeFocused();
  await card.locator('[data-menu]').click();
  await p.keyboard.press('Tab');
  await p.keyboard.press('Tab');
  await p.keyboard.press('Tab'); // F10.5 起菜单多一项“删除”，多按一次才离开菜单
  await p.keyboard.press('Tab'); // F11.1 起多一项“共享”
  await expect(card.locator('.menu')).toHaveCount(0); // 焦点离开就关闭
  expect(await p.locator('#exp-fmt').count()).toBe(0); // 没打开时网页里没有导出对话框（独立审查低 10）
  await card.locator('[data-menu]').click();
  await card.locator('[data-menu-export]').click();
  await expect(p.locator('dialog[open] [data-exp-which]')).toHaveText('简体中文 · 完整');
  const [name] = await download(p);
  expect(name).toContain('.zh-Hans.srt');
  const empty = p.locator('.card', { hasText: 'Empty one' });
  await empty.locator('[data-menu]').click();
  await expect(empty.locator('[data-menu-export]')).toBeDisabled();
  await p.mouse.click(5, 5);
  await expect(empty.locator('.menu')).toHaveCount(0);
});

test('详情切到另一种语言的页签：导出那一份', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [zh, , url, vid] = seed(me, { ...COMPLETE, title: 'Tabs' });
  const [ja] = seed(me, { ...COMPLETE, title: 'Tabs', target: 'ja', video: [vid, url], age: 5, cues: [[0, 'Hello', 'こんにちは']] });
  await p.goto(`${BASE}/library/${zh}`);
  await p.click(`[data-lang-tab="${ja}"]`);
  await expect(p).toHaveURL(new RegExp(`/library/${ja}$`));
  await p.click('[data-export-btn]');
  await expect(p.locator('dialog[open] [data-exp-which]')).toHaveText('日语 · 完整');
  const [name, body] = await download(p);
  expect(name).toBe(`Tabs.${vid.slice(-11)}.ja.srt`);
  expect(body).toContain('Hello\nこんにちは');
});

test('一句都没有：详情导出不可用；下载失败可重试；登录失效回登录', async () => {
  const p = await newPage();
  const email = uniq();
  const me = await login(p, email);
  const [empty] = seed(me, { title: 'Nothing', segs: [], jobStatus: 'failed' });
  await p.goto(`${BASE}/library/${empty}`);
  await expect(p.locator('[data-export-btn]')).toBeDisabled();
  const [item] = seed(me, COMPLETE);
  await p.route('**/api/v1/library/*/export*', (r) => r.abort());
  await p.goto(`${BASE}/library/${item}`);
  await p.click('[data-export-btn]');
  await expect(p.locator('dialog[open] #exp-error')).toHaveText('下载失败，请重试。');
  await expect(p.locator('dialog[open] [data-exp-download]')).toHaveCount(0);
  await p.screenshot({ path: path.join(EVIDENCE, '04-fail.png') });
  await p.unroute('**/api/v1/library/*/export*');
  await p.click('dialog[open] [data-exp-retry]');
  await expect(p.locator('dialog[open] #exp-error')).toHaveText('');
  const [name] = await download(p);
  expect(name).toMatch(/^Full-talk\..+\.zh-Hans\.srt$/);
  // 任务刚开始、还没有定稿的句子（接口说没有可导出的内容）：说明原因，不给重试
  await p.route('**/api/v1/library/*/export*', (r) => r.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ code: 'library.nothing_to_export', message: '', retryable: false, request_id: 'x', details: {} }) }));
  await p.click('[data-export-btn]');
  await expect(p.locator('dialog[open] #exp-error')).toHaveText('这份字幕还没有可导出的内容。');
  await expect(p.locator('dialog[open] [data-exp-retry]')).toHaveCount(0);
  await p.keyboard.press('Escape');
  await p.unroute('**/api/v1/library/*/export*');
  // 停在页面上时登录过期：真正清掉登录（只拦接口时，登录页发现仍已登录会立刻跳回来，测试不稳）
  await p.context().clearCookies();
  await p.click('[data-export-btn]');
  await expect(p).toHaveURL(new RegExp(`/login\\?next=%2Flibrary%2F${item}`));
});

test('英文 / 日文界面：对话框与文件说明文字随语言；手机宽不横向滚动', async () => {
  for (const [locale, title, status, gap] of [
    ['en-US', 'Export bilingual subtitles', 'Status: Partial · missing: 00:02:30.000–00:05:00.000, 00:06:40.000–00:08:20.000', 'No subtitles here yet'],
    ['ja-JP', '二言語字幕をエクスポート', '状態：一部のみ · 未作成：00:02:30.000–00:05:00.000、00:06:40.000–00:08:20.000', 'この部分はまだ字幕がありません'],
  ] as const) {
    const p = await newPage(locale, 390);
    const me = await login(p, uniq());
    const [item] = seed(me, PARTIAL);
    await p.goto(`${BASE}/library/${item}`);
    await p.click('[data-export-btn]');
    await expect(p.locator('dialog[open] #modal-title')).toHaveText(title);
    await p.locator('dialog[open] #exp-fmt').selectOption('txt');
    await expect(p.locator('dialog[open] #exp-preview')).toContainText(status);
    expect(await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
    const d = await p.locator('dialog[open]').boundingBox();
    expect(d!.x).toBeGreaterThanOrEqual(0);
    expect(d!.x + d!.width).toBeLessThanOrEqual(390);
    await p.screenshot({ path: path.join(EVIDENCE, `05-${locale}-mobile.png`) });
    await p.locator('dialog[open] #exp-consent').check();
    const [, txt] = await download(p);
    expect(txt).toContain(status);
    expect(txt).toContain(gap);
    await p.context().close();
  }
});

test('预览就是下载文件的开头；快速切换格式时只显示最后一次的结果', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const cues: [number, string, string][] = Array.from({ length: 30 }, (_, i) => [i * 3000, `line ${i}`, `第 ${i} 句`]);
  const [item] = seed(me, { title: 'Long one', kind: 'human_caption', status: 'complete', duration: 120_000, cues, jobStatus: 'completed' });
  await p.goto(`${BASE}/library/${item}`);
  // 让 TXT 的那次请求慢一些：先选 TXT 再马上切回 SRT，慢的 TXT 结果不能覆盖 SRT
  await p.route('**/api/v1/library/*/export?format=txt*', async (r) => {
    await new Promise((ok) => setTimeout(ok, 1500));
    await r.continue();
  });
  await p.click('[data-export-btn]');
  const dlg = p.locator('dialog[open]');
  await expect(dlg.locator('#exp-preview')).toContainText('-->');
  await dlg.locator('#exp-fmt').selectOption('txt');
  await dlg.locator('#exp-fmt').selectOption('srt');
  await expect(dlg.locator('#exp-name')).toHaveText(/\.srt$/);
  await p.waitForTimeout(2000);
  await expect(dlg.locator('#exp-name')).toHaveText(/\.srt$/);
  const shown = (await dlg.locator('#exp-preview').textContent())!;
  expect(shown.endsWith('\n…')).toBe(true);
  const [, body] = await download(p);
  expect(body.startsWith('\ufeff' + shown.slice(0, -2))).toBe(true);
  expect(shown.split('\n')).toHaveLength(15);
});
