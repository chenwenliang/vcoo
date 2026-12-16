/**
 * F10.1 资料库列表与上次看到（PLAN-005-v2-F10.1；原型 PROTO-001-v8 资料库页）。
 * 测试服务（scripts/e2e.sh：API 8800、网站 8810、数据库 vco_e2e，模拟模型）；字幕数据直接写入测试数据库。
 */
import { chromium, expect, test, type Browser, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { passwordLogin } from './helpers/auth';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EVIDENCE = path.resolve(ROOT, process.env.VCO_EVIDENCE_DIR ?? '.dev-logs/e2e/evidence', 'f10_1');
const BASE = 'http://127.0.0.1:8810';
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
const PALETTE = new Set(['rgb(255, 255, 255)', 'rgb(20, 20, 20)', 'rgb(112, 112, 112)', 'rgb(255, 212, 0)', 'rgba(0, 0, 0, 0)']);
fs.mkdirSync(EVIDENCE, { recursive: true });
const sql = (q: string) => execFileSync('psql', [DB, '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' }).trim();
const uniq = () => `f101-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
let n = 0;
const id = (p: string) => `${p}_f101${Date.now().toString(36)}${(n++).toString(36)}`;

async function login(page: Page, email: string) {
  sql('delete from rate_limits'); // 仅测试库：本文件登录次数多，清掉按来源的次数计数，避免影响后面的测试（与 f09_1 相同）
  await page.goto(`${BASE}/login?next=/library`);
  await passwordLogin(page, email);
  await page.waitForURL((u) => u.pathname === '/library');
  const me = await page.evaluate(async () => (await (await fetch('/api/v1/me', { credentials: 'include' })).json()).id as string);
  expect(me).toMatch(/^usr_/);
  return me;
}

interface Seed {
  title: string;
  platform?: 'youtube' | 'x';
  status?: 'complete' | 'partial' | 'in_progress';
  duration?: number | null;
  kind?: 'asr' | 'human_caption';
  segs?: [number, number, string][];
  cues?: [number, string, string][];
  untranslated?: number;
  target?: string;
  age?: number;
  jobStatus?: string;
  grantFrom?: string;
}

/** 写入一份字幕与资料库条目；返回 [条目编号, 字幕编号, 视频网址] */
function seed(owner: string, s: Seed): [string, string, string] {
  const vid = id('vid'), ver = id('sub'), tr = id('trk'), job = id('job'), item = id('lib');
  const pv = vid.slice(-11);
  const url = s.platform === 'x' ? `https://x.com/user/status/${pv}` : `https://www.youtube.com/watch?v=${pv}`;
  const dur = s.duration === undefined ? 600_000 : s.duration;
  const q: string[] = [
    `insert into videos (id, platform, platform_video_id, canonical_url, duration_ms) values ('${vid}', '${s.platform ?? 'youtube'}', '${pv}', '${url}', ${dur ?? 'null'})`,
    `insert into source_tracks (id, owner_id, video_id, source_type, language) values ('${tr}', '${owner}', '${vid}', '${s.kind ?? 'asr'}', 'en')`,
    `insert into subtitle_versions (id, owner_id, video_id, source_track_id, source_language, target_language, domain_id, domain_hash, status) values ('${ver}', '${owner}', '${vid}', '${tr}', 'en', '${s.target ?? 'zh-Hans'}', 'computing', 'h', '${s.status ?? 'partial'}')`,
    `insert into jobs (id, owner_id, video_id, version_id, mode, source_policy, status, config_snapshot, idempotency_key, request_hash) values ('${job}', '${owner}', '${vid}', '${ver}', 'generate', 'audio', '${s.jobStatus ?? 'partial'}', '{}', '${job}', 'x')`,
  ];
  (s.segs ?? []).forEach(([a, b, st], i) => q.push(`insert into asr_segments (job_id, epoch, start_frame, end_frame, media_start_ms, media_end_ms, status, version_id) values ('${job}', 0, ${i * 1000}, ${i * 1000 + 999}, ${a}, ${b}, '${st}', '${ver}')`));
  (s.cues ?? []).forEach(([a, src, tgt], i) => {
    q.push(`insert into source_cues (track_id, cue_id, start_ms, end_ms, text) values ('${tr}', 'c${i}', ${a}, ${a + 2000}, '${src}')`);
    q.push(`insert into translated_cues (version_id, cue_id, revision, start_ms, end_ms, source_text, target_text, finalized) values ('${ver}', 'c${i}', 1, ${a}, ${a + 2000}, '${src}', '${tgt}', true)`);
  });
  for (let j = 0; j < (s.untranslated ?? 0); j++) q.push(`insert into source_cues (track_id, cue_id, start_ms, end_ms, text) values ('${tr}', 'u${j}', ${400_000 + j * 3000}, ${402_000 + j * 3000}, 'untranslated ${j}')`);
  let grant = 'null';
  if (s.grantFrom) {
    const g = id('grt');
    q.push(`insert into share_grants (id, owner_user_id, recipient_user_id, version_id) values ('${g}', '${s.grantFrom}', '${owner}', '${ver}')`);
    grant = `'${g}'`;
  }
  q.push(`insert into library_items (id, owner_id, video_id, subtitle_version_id, share_grant_id, title, author, duration_ms, created_at) values ('${item}', '${owner}', '${vid}', '${ver}', ${grant}, '${s.title}', 'Author', ${dur ?? 'null'}, now() - interval '${100 - (s.age ?? 0)} minutes')`);
  sql(`begin; ${q.join('; ')}; commit;`);
  return [item, ver, url];
}

function otherUser(): string {
  const u = id('usr');
  sql(`insert into users (id, email) values ('${u}', '${u}@example.com')`);
  return u;
}

let browser: Browser;
test.beforeAll(async () => {
  browser = await chromium.launch({ channel: 'chromium' });
});
test.afterAll(async () => {
  await browser.close();
  sql('delete from rate_limits'); // 同上：不让本文件的登录次数影响后面的测试
});

async function newPage(locale = 'zh-CN', width = 1440) {
  const ctx = await browser.newContext({ locale, viewport: { width, height: 900 } });
  return ctx.newPage();
}
const card = (p: Page, t: string) => p.locator('.card', { has: p.locator('h3', { hasText: t }) });
const tabText = async (p: Page, tab: string) => (await p.locator(`[data-tab="${tab}"]`).innerText()).replace(/\s/g, '');

/** 演示数据：与原型 v8 的各种形态对应 */
function seedAll(me: string) {
  const other = otherUser();
  seed(me, { title: 'NASA complete', platform: 'x', status: 'complete', duration: 89_000, segs: [[0, 89_000, 'done']], cues: [[4000, 'View from lunar orbit', '月球轨道的景象']], age: 1, jobStatus: 'completed' });
  seed(me, { title: 'Cache partial', duration: 750_000, segs: [[0, 300_000, 'done'], [300_000, 465_000, 'silent']], cues: [[0, 'Every time your CPU needs data', 'CPU 每次需要数据时']], age: 2 });
  seed(me, { title: 'Launch unknown length', platform: 'x', duration: null, segs: [[0, 130_000, 'done']], cues: [[0, 'Two hours from launch', '离发射还有两小时']], age: 3 });
  seed(me, { title: 'TED failed lines', kind: 'human_caption', target: 'ja', duration: 844_000, cues: [[0, 'The panic monster wakes up', 'パニックモンスター']], untranslated: 3, age: 4 });
  seed(me, { title: 'Lecture stopped', kind: 'human_caption', duration: 1_000_000, cues: [[0, 'Welcome', '欢迎']], untranslated: 120, jobStatus: 'cancelled', age: 5 });
  seed(me, { title: 'Concert no subtitles', platform: 'x', duration: 245_000, segs: [], age: 6, jobStatus: 'failed' });
  const [, ver] = seed(me, { title: 'Shared lecture', duration: 2_712_000, segs: [[0, 510_000, 'done'], [730_000, 1_680_000, 'done']], cues: [[0, 'Welcome to the first lecture', '欢迎来到第一讲']], age: 7 });
  sql(`update subtitle_versions set sharing_enabled = true where id = '${ver}'`);
  seed(me, { title: 'From someone else', duration: 750_000, segs: [[0, 465_000, 'done']], cues: [[0, 'Cache lines', '缓存行']], age: 8, grantFrom: other });
  seed(other, { title: 'Not mine at all', status: 'complete', segs: [[0, 600_000, 'done']], cues: [[0, 'panic monster secret', '秘密']], jobStatus: 'completed' });
  return ver;
}

test('空资料库：说明，不显示上次看到与分类', async () => {
  const p = await newPage();
  await login(p, uniq());
  await expect(p.locator('[data-empty="never"]')).toBeVisible();
  await expect(p.locator('[data-resume]')).toHaveCount(0);
  await expect(p.locator('.tabs')).toHaveCount(0);
  await p.screenshot({ path: path.join(EVIDENCE, '01-empty.png') });
});

test('列表：分类数量、完整度与覆盖条、第一句、加载更多、别人的不出现', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  seedAll(me);
  await p.reload();
  await expect(p.locator('.card')).toHaveCount(6);
  expect(await tabText(p, 'all')).toBe('全部8');
  await expect(p.locator('[data-tab="partial"]')).toHaveCount(0); // 用户 2026-10-14 验收时要求去掉（完整度用筛选区分）
  expect(await tabText(p, 'shared_by_me')).toBe('我共享的1');
  expect(await tabText(p, 'shared_with_me')).toBe('来自共享1');
  await expect(p.locator('.pagination')).toContainText('显示 6 项，共 8 项');
  await expect(p.locator('[data-more]')).toHaveText('加载更多（还有 2 项）');
  await p.screenshot({ path: path.join(EVIDENCE, '02-library.png'), fullPage: true });
  await p.click('[data-more]');
  await expect(p.locator('.card')).toHaveCount(8);
  await expect(p.locator('[data-more]')).toHaveCount(0);
  await expect(card(p, 'Not mine at all')).toHaveCount(0);
  await expect(card(p, 'NASA complete').locator('.cov')).toHaveText('完整');
  await expect(card(p, 'Cache partial').locator('.cov-label')).toHaveText('已有 62%（07:45 / 12:30）');
  await expect(card(p, 'Cache partial').locator('.cov-bar i')).toHaveCount(1);
  const w = await card(p, 'Cache partial').locator('.cov-bar i').evaluate((e) => (e as HTMLElement).style.width);
  expect(parseFloat(w)).toBeCloseTo(62, 0);
  await expect(card(p, 'Shared lecture').locator('.cov-bar i')).toHaveCount(2);
  await expect(card(p, 'Launch unknown length').locator('.cov-label')).toHaveText('已有 02:10');
  await expect(card(p, 'Launch unknown length').locator('.cov-bar')).toHaveCount(0);
  await expect(card(p, 'TED failed lines').locator('.cov-label')).toHaveText('3 句翻译没成功');
  await expect(card(p, 'Lecture stopped').locator('.cov-label')).toHaveText('120 句还没翻译（中途停止过）');
  await expect(card(p, 'Concert no subtitles').locator('.card-cue')).toHaveText('还没有字幕');
  await expect(card(p, 'Cache partial').locator('.card-cue')).toContainText('CPU 每次需要数据时');
  await expect(card(p, 'From someone else').locator('.card-footer')).toContainText('来自共享');
  await expect(card(p, 'Shared lecture').locator('.card-footer')).toContainText('已共享');
  await expect(card(p, 'Cache partial').locator('.card-footer')).toContainText('仅自己可见');
  // 来源语言：自动识别（und）时显示认出的语言，认不出写 auto（用户 2026-10-14 验收时要求）
  await expect(card(p, 'Cache partial').locator('.card-meta')).toContainText('英语');
  // 覆盖条浅灰：用户批准的四色例外，只用于覆盖条
  const bg = await card(p, 'Cache partial').locator('.cov-bar').evaluate((e) => getComputedStyle(e).backgroundColor);
  expect(bg).toBe('rgb(217, 217, 217)');
});

test('搜索：标题与字幕正文、命中句、点开详情定位、无结果清除', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  seedAll(me);
  await p.reload();
  await p.fill('#q', 'panic monster');
  await expect(p.locator('.card')).toHaveCount(1);
  await expect(p.locator('.card-hit mark')).toHaveText(/^panic monster$/i);
  await expect(card(p, 'Not mine at all')).toHaveCount(0); // 别人的正文不会被搜到
  await p.screenshot({ path: path.join(EVIDENCE, '03-search-hit.png') });
  await p.click('.card-hit');
  await expect(p).toHaveURL(/\/library\/lib_[^?]+\?cue=c0$/); // F10.2：链接改为资料库条目编号，打开字幕详情
  await expect(p.locator('.cue.hit')).toContainText('The panic monster wakes up');
  await p.click('.breadcrumb a');
  await expect(p).toHaveURL(/\/library$/);
  await p.fill('#q', 'cache');
  await expect(p.locator('.card')).toHaveCount(2); // 标题命中 1 项、正文命中 1 项（Cache lines）
  await expect(card(p, 'From someone else').locator('.card-hit')).toHaveCount(1);
  await p.fill('#q', 'zzzz-nothing');
  await expect(p.locator('[data-empty="filter"]')).toBeVisible();
  await p.click('[data-empty="filter"] button');
  await expect(p.locator('#q')).toHaveValue('');
  await expect(p.locator('.card')).toHaveCount(6);
});

test('筛选、分类、列表视图', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  seedAll(me);
  await p.reload();
  await p.selectOption('#f-platform', 'x');
  await expect(p.locator('.card')).toHaveCount(3);
  expect(new Set(await p.locator('.card .platform').allInnerTexts())).toEqual(new Set(['X']));
  await p.selectOption('#f-platform', '');
  await p.selectOption('#f-tgt', 'ja');
  await expect(p.locator('.card')).toHaveCount(1);
  await p.selectOption('#f-tgt', '');
  await p.selectOption('#f-comp', 'complete');
  await expect(p.locator('.card')).toHaveCount(1);
  await p.selectOption('#f-comp', 'partial');
  await expect(p.locator('.card')).toHaveCount(6);
  await p.selectOption('#f-comp', '');
  await p.click('[data-tab="shared_with_me"]');
  await expect(p.locator('.card')).toHaveCount(1);
  await p.click('[data-tab="shared_by_me"]');
  await expect(p.locator('.card')).toHaveCount(1);
  await p.click('[data-tab="all"]');
  await p.click('[data-view="list"]');
  await expect(p.locator('.cards.list-mode')).toHaveCount(1);
  await p.screenshot({ path: path.join(EVIDENCE, '04-list.png') });
});

test('“来自共享”为空时说明', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  seed(me, { title: 'Only mine', status: 'complete', segs: [[0, 600_000, 'done']], jobStatus: 'completed' });
  await p.reload();
  await p.click('[data-tab="shared_with_me"]');
  await expect(p.locator('[data-empty="shared"]')).toBeVisible();
});

test('人工字幕还在翻译：写“正在翻译 · 已翻译 m / n 句”，不写“没成功”', async () => {
  // 独立审查中 2，用户选 A
  const p = await newPage();
  const me = await login(p, uniq());
  seed(me, { title: 'Still translating', kind: 'human_caption', status: 'in_progress', duration: 844_000, cues: [[0, 'Welcome', '欢迎'], [5_000, 'Hello', '你好']], untranslated: 80, jobStatus: 'running' });
  await p.reload();
  await expect(card(p, 'Still translating').locator('.cov-label')).toHaveText('正在翻译 · 已翻译 2 / 82 句');
});

test('来源语言选了自动识别：显示认出的语言，认不出写 auto', async () => {
  // 用户 2026-10-14 验收时要求（原来显示成 root）
  const p = await newPage();
  const me = await login(p, uniq());
  const [, a] = seed(me, { title: 'Auto detected', segs: [[0, 60_000, 'done']], age: 1 });
  const [, b] = seed(me, { title: 'Auto unknown', segs: [[0, 60_000, 'done']], age: 2 });
  sql(`update subtitle_versions set source_language = 'und', generation_metadata = '{"asr_language": "japanese"}' where id = '${a}'`);
  sql(`update subtitle_versions set source_language = 'und' where id = '${b}'`);
  await p.reload();
  await expect(card(p, 'Auto detected').locator('[data-langs]')).toHaveText('日语 → 简体中文'); // F10.6：语言写成一句
  await expect(card(p, 'Auto unknown').locator('[data-langs]')).toHaveText('auto → 简体中文');
  expect((await p.locator('.card-meta').allInnerTexts()).join(' ')).not.toContain('root');
});

test('上次看到与回原站链接（回看链接格式）', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const ver = seedAll(me);
  const vid = sql(`select video_id from subtitle_versions where id = '${ver}'`);
  const item = sql(`select id from library_items where subtitle_version_id = '${ver}'`);
  const url = sql(`select canonical_url from videos where id = '${vid}'`);
  sql(`insert into watch_progress (id, owner_id, video_id, library_item_id, position_ms) values ('${id('wp')}', '${me}', '${vid}', '${item}', 432000)`);
  await p.reload();
  const r = p.locator('[data-resume]');
  await expect(r).toContainText('上次看到');
  await expect(r).toContainText('Shared lecture');
  await expect(r).toContainText('07:12');
  await expect(r.locator('a')).toHaveText('在 YouTube 继续观看');
  expect(await r.locator('a').getAttribute('href')).toBe(`${url}#vco=${ver}&vco_t=432`);
  expect(await r.locator('a').getAttribute('target')).toBe('_blank');
  expect(await card(p, 'Shared lecture').locator('.card-source').getAttribute('href')).toBe(`${url}#vco=${ver}&vco_t=0`);
  await p.screenshot({ path: path.join(EVIDENCE, '05-resume.png') });
  // 上次看到的条目被删：不显示
  sql(`delete from library_items where id = '${item}'`);
  await p.reload();
  await expect(p.locator('.card').first()).toBeVisible();
  await expect(p.locator('[data-resume]')).toHaveCount(0);
});

test('读取失败可重试；登录失效回到登录后再回来', async () => {
  const p = await newPage();
  const email = uniq();
  const me = await login(p, email);
  seedAll(me);
  await p.route('**/api/v1/library?*', (r) => r.abort());
  await p.reload();
  await expect(p.locator('[data-empty="load-fail"]')).toContainText('暂时无法读取资料库');
  await p.unroute('**/api/v1/library?*');
  await p.click('[data-empty="load-fail"] button');
  await expect(p.locator('.card')).toHaveCount(6);
  await p.context().clearCookies();
  await p.reload();
  await expect(p).toHaveURL(/\/login\?next=%2Flibrary/);
  await passwordLogin(p, email);
  await expect(p).toHaveURL(/\/library$/);
  await expect(p.locator('.card')).toHaveCount(6);
});

test('“前往 YouTube / X”对话框', async () => {
  const p = await newPage();
  await login(p, uniq());
  await p.click('.page-head .btn.primary');
  await expect(p.locator('dialog .site-choice')).toHaveCount(2);
  expect(await p.locator('dialog .site-choice').first().getAttribute('href')).toBe('https://www.youtube.com/');
  await p.keyboard.press('Escape');
  await expect(p.locator('dialog[open]')).toHaveCount(0);
});

test('四色（覆盖条浅灰除外）、宽屏居中（含设置页）、手机宽、三语', async () => {
  const p = await newPage('zh-CN', 2000);
  const me = await login(p, uniq());
  seedAll(me);
  await p.reload();
  await expect(p.locator('.card')).toHaveCount(6);
  const bad = await p.evaluate((allowed) => {
    const ok = new Set(allowed as string[]);
    const out: string[] = [];
    for (const el of Array.from(document.querySelectorAll('body *'))) {
      if (el.closest('img,.thumb,[data-content-color]')) continue;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      for (const prop of ['color', 'background-color', 'border-top-color'] as const) {
        const v = cs.getPropertyValue(prop);
        if (prop === 'border-top-color' && cs.borderTopStyle === 'none') continue;
        if (prop === 'background-color' && el.classList.contains('cov-bar') && v === 'rgb(217, 217, 217)') continue;
        if (!ok.has(v)) out.push(`${el.tagName}.${(el as HTMLElement).className} ${prop}=${v}`);
      }
      if (cs.boxShadow !== 'none') out.push(`${el.tagName} box-shadow`);
    }
    return out.slice(0, 10);
  }, [...PALETTE]);
  expect(bad).toEqual([]);
  for (const url of ['/library', '/settings/translation']) {
    await p.goto(BASE + url);
    await expect(p.locator('#main')).toBeVisible();
    const [l, r] = await p.evaluate(() => {
      const m = document.getElementById('main')!.getBoundingClientRect();
      const s = document.querySelector('.shell')!.getBoundingClientRect();
      return [m.left - s.left, s.right - m.right];
    });
    expect(l).toBeGreaterThan(100);
    expect(Math.abs(l - r)).toBeLessThanOrEqual(2);
  }
  await p.goto(BASE + '/library');
  await p.screenshot({ path: path.join(EVIDENCE, '06-wide.png') });
  await p.setViewportSize({ width: 390, height: 844 });
  await expect(p.locator('.card').first()).toBeVisible();
  expect(await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
  await p.screenshot({ path: path.join(EVIDENCE, '07-narrow.png'), fullPage: true });
  for (const [lang, file] of [['en', '08-en.png'], ['ja', '09-ja.png']] as const) {
    await p.setViewportSize({ width: 1440, height: 900 });
    await p.selectOption('#app-lang', lang);
    await expect(p.locator('html')).toHaveAttribute('lang', lang);
    await p.fill('#q', 'panic');
    await expect(p.locator('.card')).toHaveCount(1);
    await p.fill('#q', '');
    await expect(p.locator('.card')).toHaveCount(6);
    const text = await p.evaluate(() => {
      const c = document.body.cloneNode(true) as HTMLElement;
      c.querySelectorAll('[translate=no], select#app-lang, option').forEach((x) => x.remove());
      return c.innerText;
    });
    expect(text).not.toMatch(/\b(lib|cov|det)\.[a-zA-Z]/);
    if (lang === 'en') expect(text.replace(/中文|日本語/g, '')).not.toMatch(/[一-鿿]/);
    await p.screenshot({ path: path.join(EVIDENCE, file) });
  }
  await p.selectOption('#app-lang', 'zh');
});
