/**
 * F10.8 字幕详情按句显示 + 修改译文（PLAN-005-v4-F10.8-v2；原型 PROTO-001-v13）。
 * 测试服务（scripts/e2e.sh：API 8800、网站 8810、数据库 vco_e2e，模拟模型）；字幕数据直接写入测试数据库（按用户截图的真实断句）。
 * 不打开 YouTube / X：回原站的新标签被拦下，只核对地址。
 */
import { chromium, expect, test, type Browser, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { passwordLogin } from './helpers/auth';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EVIDENCE = path.resolve(ROOT, process.env.VCO_EVIDENCE_DIR ?? '.dev-logs/e2e/evidence', 'f10_8');
const BASE = 'http://127.0.0.1:8810';
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
fs.mkdirSync(EVIDENCE, { recursive: true });
const sql = (q: string) => execFileSync('psql', [DB, '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' }).trim();
const esc = (x: string) => x.replace(/'/g, "''");
const uniq = () => `f108-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
let n = 0;
const id = (p: string) => `${p}_f108${Date.now().toString(36)}${(n++).toString(36)}`;

async function login(page: Page, email: string) {
  sql('delete from rate_limits'); // 仅测试库（与 f10_1 / f10_2 相同）
  await page.goto(`${BASE}/login?next=/library`);
  await passwordLogin(page, email);
  await page.waitForURL((u) => u.pathname === '/library');
  return page.evaluate(async () => (await (await fetch('/api/v1/me', { credentials: 'include' })).json()).id as string);
}

// 按用户 2026-10-15 截图（Inside Blackstone）：[行编号, 开始, 结束, 原文, 译文（null = 没成功）, 属于哪一句]
type L = [string, number, number, string, string | null, string];
const BX: L[] = [
  ['c0', 0, 2_800, "Usually I don't do this, okay? But...", '我通常不这么做，好吗？但是……', 'c0'],
  ['c1', 6_200, 7_000, 'Yeah,', '是的，', 'c1'],
  ['c2', 7_000, 10_000, 'so this is my respect to you and Steve.', '所以这是我对你和 Steve 的敬意。', 'c1'],
  ['c3', 22_000, 23_000, 'Hello and', '大家好，', 'c3'],
  ['c4', 23_000, 26_000, "welcome to this week's episode of Inside Blackstone.", '欢迎收看本周的《Inside Blackstone》。', 'c3'],
  ['c5', 41_000, 46_000, 'And next, the main event, my late-night conversation with legendary investor', '接下来是重头戏，我与传奇投资人', 'c5'],
  ['c6', 46_000, 51_000, 'Masayoshi Son, Founder, Chairman, & CEO of SoftBank.', 'SoftBank 创始人、董事长兼首席执行官 Masayoshi Son 的深夜对谈。', 'c5'],
  ['c7', 55_000, 57_000, 'We discuss what he sees on the horizon', '我们会讨论他看到的未来趋势，', 'c7'],
  ['c8', 57_000, 61_000, 'and opportunities he believes the world is still underestimating.', '以及他认为世界仍然低估的机会。', 'c7'],
  ['f0', 77_000, 80_000, "So let's start with the big picture —", null, ''],
  ['f1', 80_000, 83_000, 'where are we in the AI cycle right now?', null, ''],
  ['c9', 84_000, 87_000, 'I think we are at the very beginning.', '我认为我们才刚刚开始，非常非常早。', 'c9'],
  ['c10', 87_000, 89_000, 'Very, very beginning.', '', 'c9'], // 意思已并入同一句（ISS-070）
];

/** 写入一份人工字幕（几行一句）；返回 [条目编号, 字幕编号] */
function seed(owner: string, title = 'Inside Blackstone', grantFrom?: string): [string, string] {
  const vid = id('vid'), ver = id('sub'), tr = id('trk'), job = id('job'), item = id('lib');
  const pv = vid.slice(-11);
  const q: string[] = [
    `insert into videos (id, platform, platform_video_id, canonical_url, duration_ms) values ('${vid}', 'youtube', '${pv}', 'https://www.youtube.com/watch?v=${pv}', 100000)`,
    `insert into source_tracks (id, owner_id, video_id, source_type, language) values ('${tr}', '${owner}', '${vid}', 'human_caption', 'en')`,
    `insert into subtitle_versions (id, owner_id, video_id, source_track_id, source_language, target_language, domain_id, domain_hash, status) values ('${ver}', '${grantFrom ?? owner}', '${vid}', '${tr}', 'en', 'zh-Hans', 'finance', 'h', 'partial')`,
    `insert into jobs (id, owner_id, video_id, version_id, mode, source_policy, status, config_snapshot, idempotency_key, request_hash) values ('${job}', '${grantFrom ?? owner}', '${vid}', '${ver}', 'generate', 'human_caption', 'partial', '{}', '${job}', 'x')`,
  ];
  for (const [cid, a, b, src, tgt, sid] of BX) {
    q.push(`insert into source_cues (track_id, cue_id, start_ms, end_ms, text) values ('${tr}', '${cid}', ${a}, ${b}, '${esc(src)}')`);
    if (tgt !== null) q.push(`insert into translated_cues (version_id, cue_id, revision, start_ms, end_ms, source_text, target_text, finalized, sentence_id) values ('${ver}', '${cid}', 1, ${a}, ${b}, '${esc(src)}', '${esc(tgt)}', true, '${sid}')`);
  }
  let grant = 'null';
  if (grantFrom) {
    grant = `'${id('grt')}'`;
    q.push(`insert into share_grants (id, owner_user_id, recipient_user_id, version_id) values (${grant}, '${grantFrom}', '${owner}', '${ver}')`);
  }
  q.push(`insert into library_items (id, owner_id, video_id, subtitle_version_id, share_grant_id, title, author, duration_ms) values ('${item}', '${owner}', '${vid}', '${ver}', ${grant}, '${title}', 'Blackstone', 100000)`);
  sql(`begin; ${q.join('; ')}; commit;`);
  return [item, ver];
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
  await ctx.route(/^https:\/\/(www\.youtube\.com|x\.com)\//, (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<title>blank</title>' }));
  return ctx.newPage();
}

const exportText = (p: Page, item: string, fmt: 'srt' | 'txt') => p.evaluate(async ([i, f]) => (await (await fetch(`/api/v1/library/${i}/export?format=${f}&lang=zh`, { credentials: 'include' })).json()).content as string, [item, fmt] as const);

test('按句显示：几行一句、整句拼法、没成功的几行合成一句、并入同一句的行不算没成功', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [item] = seed(me);
  await p.goto(`${BASE}/library/${item}`);
  await expect(p.locator('#cue-c3 .time')).toHaveText('00:22');
  await expect(p.locator('#cue-c3 .source')).toHaveText("Hello and welcome to this week's episode of Inside Blackstone.");
  await expect(p.locator('#cue-c3 .tgt-text')).toHaveText('大家好，欢迎收看本周的《Inside Blackstone》。');
  await expect(p.locator('#cue-c1 .source')).toHaveText('Yeah, so this is my respect to you and Steve.');
  await expect(p.locator('#cue-c5 .tgt-text')).toHaveText('接下来是重头戏，我与传奇投资人 SoftBank 创始人、董事长兼首席执行官 Masayoshi Son 的深夜对谈。');
  await expect(p.locator('#cue-f0')).toHaveAttribute('data-row', 'failed');
  await expect(p.locator('#cue-f0 .failed-src')).toHaveText("So let's start with the big picture — where are we in the AI cycle right now?");
  await expect(p.locator('#cue-c9')).toHaveAttribute('data-row', 'cue');
  await expect(p.locator('#cue-c9 .source')).toHaveText('I think we are at the very beginning. Very, very beginning.');
  await expect(p.locator('.cue[data-row="cue"], .cue[data-row="failed"]')).toHaveCount(7); // 13 行 = 7 句
  await expect(p.locator('.cue[data-row="failed"]')).toHaveCount(1);
  await expect(p.locator('[data-notice="failed"]')).toContainText('2 句'); // 没成功的 2 行（并入同一句的那行不算，ISS-070）
  await p.screenshot({ path: path.join(EVIDENCE, '01-detail-sentences.png'), fullPage: true });
});

test('按整句修改：输入框是整句；保存后显示你写的原句；导出 TXT 按句、SRT 按原始行；恢复原译文', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [item, ver] = seed(me);
  await p.goto(`${BASE}/library/${item}`);
  await p.hover('#cue-c5');
  await p.click('#cue-c5 [data-edit-btn]');
  await expect(p.locator('[data-editor="c5"] .source')).toHaveText('And next, the main event, my late-night conversation with legendary investor Masayoshi Son, Founder, Chairman, & CEO of SoftBank.');
  await expect(p.locator('#edit-text')).toHaveValue('接下来是重头戏，我与传奇投资人 SoftBank 创始人、董事长兼首席执行官 Masayoshi Son 的深夜对谈。');
  await expect(p.locator('#edit-text')).toBeFocused();
  await expect(p.locator('[data-edit-note]')).toBeVisible(); // 第一次说明
  await p.screenshot({ path: path.join(EVIDENCE, '02-editor.png') });
  const whole = '接下来是重头戏：我和传奇投资人、软银创始人孙正义的深夜对谈。';
  await p.fill('#edit-text', whole);
  await expect(p.locator('#edit-count')).toHaveText(`${[...whole].length} / 500`);
  await p.keyboard.press('Control+Enter');
  await expect(p.locator('#toast')).toHaveText('已保存修改');
  await expect(p.locator('#cue-c5 .tgt-text')).toHaveText(whole);
  await expect(p.locator('#cue-c5 [data-edited]')).toHaveText('已修改');
  await expect(p.locator('#cue-c5 [data-edit-btn]')).toBeFocused();
  expect(sql(`select string_agg(target_text, '|' order by start_ms) from translated_cues where version_id='${ver}' and cue_id in ('c5','c6')`)).toBe('接下来是重头戏：我和传奇投资人、|软银创始人孙正义的深夜对谈。');
  const txt = await exportText(p, item, 'txt');
  expect(txt).toContain(`[00:00:41.000 --> 00:00:51.000]\n原文：And next, the main event, my late-night conversation with legendary investor Masayoshi Son, Founder, Chairman, & CEO of SoftBank.\n译文：${whole}`);
  const srt = await exportText(p, item, 'srt');
  expect(srt).toContain('00:00:41,000 --> 00:00:46,000\nAnd next, the main event, my late-night conversation with legendary investor\n接下来是重头戏：我和传奇投资人、');
  expect(srt).toContain('00:00:46,000 --> 00:00:51,000\nMasayoshi Son, Founder, Chairman, & CEO of SoftBank.\n软银创始人孙正义的深夜对谈。');
  // 刷新后仍是改后的；第一次说明不再出现
  await p.reload();
  await expect(p.locator('#cue-c5 .tgt-text')).toHaveText(whole);
  await p.click('#cue-c1 [data-edit-btn]');
  await expect(p.locator('[data-edit-note]')).toHaveCount(0);
  await p.click('[data-edit-cancel]');
  // 恢复：确认框显示模型原来的整句
  await p.click('#cue-c5 [data-edit-restore]');
  await expect(p.locator('[data-restore-orig]')).toHaveText('接下来是重头戏，我与传奇投资人 SoftBank 创始人、董事长兼首席执行官 Masayoshi Son 的深夜对谈。');
  await p.screenshot({ path: path.join(EVIDENCE, '03-restore.png') });
  await p.click('[data-restore-yes]');
  await expect(p.locator('#toast')).toHaveText('已恢复原译文');
  await expect(p.locator('#cue-c5 [data-edited]')).toHaveCount(0);
  await expect(p.locator('#cue-c5 .tgt-text')).toHaveText('接下来是重头戏，我与传奇投资人 SoftBank 创始人、董事长兼首席执行官 Masayoshi Son 的深夜对谈。');
});

test('补写没成功的句子：变“完整”，不再有在原站接着生成；恢复后又是部分、又显示没成功', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [item] = seed(me);
  await p.goto(`${BASE}/library/${item}`);
  await expect(p.locator('.row .badge').first()).toHaveText('部分字幕');
  await expect(p.locator('#cue-f0 [data-edit-btn]')).toHaveText('补写译文');
  await p.click('#cue-f0 [data-edit-btn]');
  await expect(p.locator('#edit-text')).toHaveValue('');
  await p.fill('#edit-text', '那我们先从大局说起——现在 AI 周期走到哪一步了？');
  await p.click('[data-edit-save]');
  await expect(p.locator('#cue-f0')).toHaveAttribute('data-row', 'cue');
  await expect(p.locator('.row .badge').first()).toHaveText('完整');
  await expect(p.locator('[data-continue]')).toHaveCount(0);
  const srt = await exportText(p, item, 'srt');
  expect(srt).toContain("So let's start with the big picture —\n那我们先从大局说起——\n");
  await p.click('#cue-f0 [data-edit-restore]');
  await expect(p.locator('dialog[open] h2')).toHaveText('恢复原译文？');
  await expect(p.locator('dialog[open]')).toContainText('又会显示为“翻译没成功”');
  await p.click('[data-restore-yes]');
  await expect(p.locator('#cue-f0')).toHaveAttribute('data-row', 'failed');
  await expect(p.locator('.row .badge').first()).toHaveText('部分字幕');
});

test('输入检查与保存失败：空、超过 500 字、Esc 取消、保存失败保留内容', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [item] = seed(me);
  await p.goto(`${BASE}/library/${item}`);
  await p.click('#cue-c0 [data-edit-btn]');
  await p.fill('#edit-text', '   ');
  await p.click('[data-edit-save]');
  await expect(p.locator('.cue-editor .error-text')).toHaveText('译文不能为空；想改回原来的，请用“恢复原译文”。');
  await p.fill('#edit-text', '长'.repeat(501));
  await p.click('[data-edit-save]');
  await expect(p.locator('.cue-editor .error-text')).toHaveText('最多 500 字（现在 501 字）。');
  await p.keyboard.press('Escape');
  await expect(p.locator('#edit-text')).toHaveCount(0);
  await expect(p.locator('#cue-c0 [data-edit-btn]')).toBeFocused();
  // 保存失败（网络断开）：输入框保留内容
  await p.click('#cue-c0 [data-edit-btn]');
  await p.fill('#edit-text', '我通常不会这样做。');
  await p.route('**/api/v1/library/*/sentences/*', (r) => r.abort());
  await p.click('[data-edit-save]');
  await expect(p.locator('.cue-editor .error-text')).toHaveText('保存失败，请重试。');
  await expect(p.locator('#edit-text')).toHaveValue('我通常不会这样做。');
  await p.unroute('**/api/v1/library/*/sentences/*');
  await p.click('[data-edit-save]');
  await expect(p.locator('#cue-c0 .tgt-text')).toHaveText('我通常不会这样做。');
});

test('没保存就离开先问：点另一句、页面里的链接；继续修改保留内容，放弃才离开', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [item] = seed(me);
  await p.goto(`${BASE}/library/${item}`);
  await p.click('#cue-c1 [data-edit-btn]');
  await p.fill('#edit-text', '是的。');
  await p.click('#cue-c3 [data-edit-btn]');
  await expect(p.locator('dialog[open]')).toContainText('你在 00:06 这一句写的修改还没保存。');
  await p.click('[data-discard-keep]');
  await expect(p.locator('#edit-text')).toHaveValue('是的。');
  await p.click('.breadcrumb a');
  await expect(p.locator('dialog[open]')).toContainText('放弃这句的修改？');
  await expect(p).toHaveURL(new RegExp(`/library/${item}$`));
  await p.click('[data-discard-yes]');
  await expect(p).toHaveURL(/\/library$/);
  // 没有改动时不问
  await p.goto(`${BASE}/library/${item}`);
  await p.click('#cue-c1 [data-edit-btn]');
  await p.click('#cue-c3 [data-edit-btn]');
  await expect(p.locator('dialog[open]')).toHaveCount(0);
  await expect(p.locator('[data-editor="c3"]')).toBeVisible();
});

test('搜索命中句子后半段的词：卡片显示整句，点进去定位并高亮那一整句', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [item] = seed(me, 'Inside Blackstone search');
  await p.goto(`${BASE}/library`);
  await p.fill('#q', 'underestimating');
  await expect(p.locator('.card-hit')).toContainText('We discuss what he sees on the horizon and opportunities he believes the world is still underestimating.');
  await p.click('.card-hit');
  await expect(p).toHaveURL(new RegExp(`/library/${item}\\?cue=c7$`));
  await expect(p.locator('#cue-c7')).toHaveClass(/hit/);
  await expect(p.locator('#cue-c7')).toBeInViewport();
});

test('来自共享的字幕没有修改按钮，接口也拒绝；英文、日文界面；手机宽 390 不横向滚动', async () => {
  const p = await newPage();
  const owner = await login(p, uniq());
  const p2 = await newPage();
  const me = await login(p2, uniq());
  const [shared] = seed(me, 'Shared Blackstone', owner);
  await p2.goto(`${BASE}/library/${shared}`);
  await expect(p2.locator('#cue-c3 .source')).toHaveText("Hello and welcome to this week's episode of Inside Blackstone.");
  await expect(p2.locator('[data-edit-btn]')).toHaveCount(0);
  const st = await p2.evaluate(async (i) => {
    const csrf = document.cookie.match(/vco_csrf=([^;]+)/)?.[1] ?? '';
    return (await fetch(`/api/v1/library/${i}/sentences/c3`, { method: 'PUT', credentials: 'include', headers: { 'content-type': 'application/json', 'x-vco-csrf': decodeURIComponent(csrf) }, body: JSON.stringify({ target_text: 'x' }) })).status;
  }, shared);
  expect(st).toBe(404);
  for (const [loc, word] of [['en-US', 'Edit translation'], ['ja-JP', '訳文を修正']] as const) {
    const q = await newPage(loc);
    const u = await login(q, uniq());
    const [it] = seed(u);
    await q.goto(`${BASE}/library/${it}`);
    await expect(q.locator('#cue-c3 [data-edit-btn]')).toHaveText(word);
    await expect(q.locator('#cue-c3 .source')).toHaveText("Hello and welcome to this week's episode of Inside Blackstone.");
  }
  const m = await newPage('zh-CN', 390);
  const u = await login(m, uniq());
  const [it] = seed(u);
  await m.goto(`${BASE}/library/${it}`);
  await expect(m.locator('#cue-c5 [data-edit-btn]')).toBeVisible(); // 手机上一直显示
  await m.click('#cue-c5 [data-edit-btn]');
  expect(await m.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  await m.screenshot({ path: path.join(EVIDENCE, '04-narrow-editor.png'), fullPage: true });
  // ISS-073：很长且没有空格的译文
  await m.fill('#edit-text', 'A'.repeat(90));
  await m.click('[data-edit-save]');
  await expect(m.locator('#cue-c5 [data-edited]')).toBeVisible();
  expect(await m.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
});
