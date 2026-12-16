/**
 * F10.6 资料库按视频合并（PLAN-005-v2-F10.6；原型 PROTO-001-v10）：一个视频一张卡、一行分块进度、详情语言页签、条件相同只显示一份。
 * 测试服务（scripts/e2e.sh：API 8800、网站 8810、数据库 vco_e2e，模拟模型）；字幕数据直接写入测试数据库。
 */
import { chromium, expect, test, type Browser, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { passwordLogin } from './helpers/auth';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EVIDENCE = path.resolve(ROOT, process.env.VCO_EVIDENCE_DIR ?? '.dev-logs/e2e/evidence', 'f10_6');
const BASE = 'http://127.0.0.1:8810';
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
// 四色 + 用户批准的例外：覆盖条浅灰 #D9D9D9、占位行浅灰底 #F2F2F2
const PALETTE = new Set(['rgb(255, 255, 255)', 'rgb(20, 20, 20)', 'rgb(112, 112, 112)', 'rgb(255, 212, 0)', 'rgba(0, 0, 0, 0)']);
fs.mkdirSync(EVIDENCE, { recursive: true });
const sql = (q: string) => execFileSync('psql', [DB, '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' }).trim();
const uniq = () => `f106-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
let n = 0;
const id = (p: string) => `${p}_f106${Date.now().toString(36)}${(n++).toString(36)}`;

async function login(page: Page, email: string) {
  sql('delete from rate_limits'); // 仅测试库：清掉按来源的次数计数，避免影响后面的测试（与 f10_1 相同）
  await page.goto(`${BASE}/login?next=/library`);
  await passwordLogin(page, email);
  await page.waitForURL((u) => u.pathname === '/library');
  return page.evaluate(async () => (await (await fetch('/api/v1/me', { credentials: 'include' })).json()).id as string);
}

interface Seed {
  title: string;
  video?: string; // 放进已有的视频（同一视频多份）
  target?: string;
  source?: string;
  status?: 'complete' | 'partial';
  duration?: number;
  segs?: [number, number, string][];
  cues?: [number, string, string][];
  jobStatus?: string;
  age?: number;
}

/** 写入一份字幕与资料库条目；返回 [条目编号, 视频编号] */
function seed(owner: string, s: Seed): [string, string] {
  const vid = s.video ?? id('vid'), ver = id('sub'), tr = id('trk'), job = id('job'), item = id('lib');
  const dur = s.duration ?? 177_000;
  const q: string[] = [];
  if (!s.video) q.push(`insert into videos (id, platform, platform_video_id, canonical_url, duration_ms) values ('${vid}', 'youtube', '${vid.slice(-11)}', 'https://www.youtube.com/watch?v=${vid.slice(-11)}', ${dur})`);
  q.push(
    `insert into source_tracks (id, owner_id, video_id, source_type, language) values ('${tr}', '${owner}', '${vid}', 'asr', 'en')`,
    `insert into subtitle_versions (id, owner_id, video_id, source_track_id, source_language, target_language, domain_id, domain_hash, status) values ('${ver}', '${owner}', '${vid}', '${tr}', '${s.source ?? 'en'}', '${s.target ?? 'zh-Hans'}', 'general', 'h', '${s.status ?? 'partial'}')`,
    `insert into jobs (id, owner_id, video_id, version_id, mode, source_policy, status, config_snapshot, idempotency_key, request_hash) values ('${job}', '${owner}', '${vid}', '${ver}', 'generate', 'audio', '${s.jobStatus ?? 'partial'}', '{}', '${job}', 'x')`,
  );
  (s.segs ?? []).forEach(([a, b, st], i) => q.push(`insert into asr_segments (job_id, epoch, start_frame, end_frame, media_start_ms, media_end_ms, status, version_id) values ('${job}', 0, ${i * 1000}, ${i * 1000 + 999}, ${a}, ${b}, '${st}', '${ver}')`));
  (s.cues ?? []).forEach(([a, src, tgt], i) => {
    q.push(`insert into source_cues (track_id, cue_id, start_ms, end_ms, text) values ('${tr}', 'c${i}', ${a}, ${a + 2000}, '${src}')`);
    q.push(`insert into translated_cues (version_id, cue_id, revision, start_ms, end_ms, source_text, target_text, finalized) values ('${ver}', 'c${i}', 1, ${a}, ${a + 2000}, '${src}', '${tgt}', true)`);
  });
  q.push(`insert into library_items (id, owner_id, video_id, subtitle_version_id, title, author, duration_ms, created_at) values ('${item}', '${owner}', '${vid}', '${ver}', '${s.title}', 'OpenAI', ${dur}, now() - interval '${100 - (s.age ?? 0)} minutes')`);
  sql(`begin; ${q.join('; ')}; commit;`);
  return [item, vid];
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
  return ctx.newPage();
}
const card = (p: Page, t: string) => p.locator('.card', { has: p.locator('h3', { hasText: t }) });

/** 用户截图里的三种情况 + 5 种目标语言 */
function seedAll(me: string) {
  const [zh, hide] = seed(me, { title: 'Multi-Agent Hide and Seek', segs: [[0, 134_000, 'done'], [157_000, 177_000, 'done']], cues: [[1_000, 'On Earth', '在地球上']], age: 1 });
  const [ko] = seed(me, { title: 'Multi-Agent Hide and Seek', video: hide, target: 'ko', segs: [[9_000, 41_000, 'done']], cues: [[9_000, 'Simple rules', '단순한 규칙']], age: 2 });
  const [ja] = seed(me, { title: 'Multi-Agent Hide and Seek', video: hide, target: 'ja', segs: [[13_000, 43_000, 'done']], cues: [[13_000, 'virtual world', '新しい仮想世界で']], age: 3 });
  const [rja, resto] = seed(me, { title: 'Real Japanese for Restaurants', source: 'ja', status: 'complete', duration: 855_000, segs: [[0, 855_000, 'done']], cues: [[0, 'お店で', '不知道在日本店里如何自然地点餐']], jobStatus: 'completed', age: 4 });
  const [ren] = seed(me, { title: 'Real Japanese for Restaurants', video: resto, source: 'en', duration: 855_000, segs: [[0, 400_000, 'done']], cues: [[11_000, 'This lesson', '这节课就是为像你这样的人准备的']], age: 5 });
  const [ma, movie] = seed(me, { title: 'Movie Theater in Japan', source: 'und', duration: 1_035_000, segs: [], jobStatus: 'failed', age: 6 });
  const [mb] = seed(me, { title: 'Movie Theater in Japan', video: movie, source: 'und', duration: 1_035_000, segs: [], jobStatus: 'failed', age: 7 });
  const [f0, five] = seed(me, { title: 'Five languages', status: 'complete', segs: [[0, 177_000, 'done']], jobStatus: 'completed', age: 8 });
  for (const [k, tg] of ['ja', 'ko', 'es', 'fr'].entries()) seed(me, { title: 'Five languages', video: five, target: tg, segs: [[0, 120_000 - k * 20_000, 'done']], age: 9 + k });
  return { zh, ko, ja, rja, ren, ma, mb, f0 };
}

test('一个视频一张卡：语言摘要、一行分块进度、“…还有 X 种”、重复只显示一份、按视频计数', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const ids = seedAll(me);
  await p.reload();
  await expect(p.locator('.card')).toHaveCount(4);
  await expect(p.locator('[data-tab="all"]')).toHaveText(/全部\s*4/);
  await expect(p.locator('.pagination')).toContainText('显示 4 项，共 4 项');
  const hide = card(p, 'Multi-Agent Hide and Seek');
  await expect(hide.locator('[data-langs]')).toHaveText('英语 → 简体中文、韩语、日语');
  await expect(hide.locator('.cov-chip .cov-label')).toHaveText(['简体中文 87%', '韩语 18%', '日语 17%']);
  await expect(hide.locator('.cov-chip .cov-bar')).toHaveCount(3);
  const oneLine = (sel: string) => p.evaluate((q) => { const r = [...document.querySelectorAll(q)].map((e) => e.getBoundingClientRect()); return r.length > 0 && Math.max(...r.map((x) => x.top)) < Math.min(...r.map((x) => x.bottom)); }, sel);
  expect(await oneLine(`[data-item="${ids.zh}"] .cov-chip`)).toBe(true);
  const resto = card(p, 'Real Japanese for Restaurants');
  await expect(resto.locator('[data-langs]')).toHaveText('日语 / 英语 → 简体中文');
  await expect(resto.locator('.cov-chip .cov-label')).toHaveText(['简体中文 · 从日语 完整', '简体中文 · 从英语 47%']);
  const movie = card(p, 'Movie Theater in Japan');
  await expect(movie).toHaveCount(1);
  await expect(movie.locator('.cov-chip')).toHaveCount(0);
  await expect(movie.locator('.cov-label')).toHaveText('已有 0%（00:00 / 17:15）');
  const five = card(p, 'Five languages');
  await expect(five.locator('[data-langs]')).toHaveText('英语 → 简体中文、日语、韩语 等 5 种');
  await expect(five.locator('.cov-chip')).toHaveCount(3);
  await expect(five.locator('[data-cov-more]')).toHaveText('…还有 2 种');
  expect(await oneLine(`[data-item="${ids.f0}"] .cov-chip, [data-item="${ids.f0}"] [data-cov-more]`)).toBe(true);
  await p.screenshot({ path: path.join(EVIDENCE, '01-grouped.png'), fullPage: true });
  // 390 宽：仍为一行、无横向滚动
  await p.setViewportSize({ width: 390, height: 844 });
  expect(await oneLine(`[data-item="${ids.zh}"] .cov-chip`)).toBe(true);
  expect(await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
  await hide.scrollIntoViewIfNeeded();
  await p.screenshot({ path: path.join(EVIDENCE, '02-narrow.png') });
});

test('筛选目标语言：有这种语言的视频都显示，这种语言排第一块；搜索命中句属于那一份', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const ids = seedAll(me);
  await p.reload();
  await p.selectOption('#f-tgt', 'ja');
  await expect(p.locator('.card')).toHaveCount(2);
  for (const c of await p.locator('.card').all()) await expect(c.locator('.cov-chip').first().locator('.cov-label')).toHaveText(/^日语 /);
  await p.selectOption('#f-tgt', '');
  // 完整度：有一份完整就算“完整”（日语 → 简体中文、5 种语言那个），有一份部分就算“部分”（独立审查低 8）
  await p.selectOption('#f-comp', 'complete');
  await expect(p.locator('.card h3')).toHaveText(['Five languages', 'Real Japanese for Restaurants']);
  await p.selectOption('#f-comp', 'partial');
  await expect(p.locator('.card')).toHaveCount(4);
  await p.selectOption('#f-comp', '');
  await p.selectOption('#f-platform', 'x');
  await expect(p.locator('[data-empty="filter"]')).toBeVisible();
  await p.selectOption('#f-platform', '');
  await p.fill('#q', '仮想世界');
  await expect(p.locator('.card')).toHaveCount(1);
  await expect(p.locator('.card-hit')).toHaveAttribute('data-hit', ids.ja);
  await p.click('.card-hit');
  await expect(p).toHaveURL(new RegExp(`/library/${ids.ja}\\?cue=c0$`));
  await expect(p.locator('.lang-tabs .tab.active')).toHaveAttribute('data-lang-tab', ids.ja);
  await expect(p.locator('.cue.hit')).toContainText('新しい仮想世界で');
});

test('详情语言页签：默认最完整的、切换、后退、原文不同、只有一份不显示', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const ids = seedAll(me);
  await p.reload();
  await card(p, 'Multi-Agent Hide and Seek').locator('.card-open').click();
  await expect(p).toHaveURL(new RegExp(`/library/${ids.zh}$`));
  const tabs = p.locator('.lang-tabs .tab');
  await expect(tabs).toHaveCount(3);
  expect((await tabs.allInnerTexts()).map((x) => x.replace(/\s+/g, ''))).toEqual(['简体中文87%', '韩语18%', '日语17%']);
  await expect(p.locator('.lang-tabs .tab.active')).toHaveAttribute('data-lang-tab', ids.zh);
  await p.screenshot({ path: path.join(EVIDENCE, '03-tabs.png') });
  await p.click(`[data-lang-tab="${ids.ko}"]`);
  await expect(p).toHaveURL(new RegExp(`/library/${ids.ko}$`));
  await expect(p.locator('.cov.big .cov-label')).toHaveText('已有 18%（00:32 / 02:57）');
  await expect(p.locator('#timeline')).toContainText('단순한 규칙');
  await p.goBack();
  await expect(p).toHaveURL(new RegExp(`/library/${ids.zh}$`));
  await expect(p.locator('#timeline')).toContainText('在地球上');
  await p.goto(`${BASE}/library/${ids.rja}`);
  await expect(tabs).toHaveCount(2);
  expect((await tabs.allInnerTexts()).map((x) => x.replace(/\s+/g, ''))).toEqual(['简体中文·从日语完整', '简体中文·从英语47%']);
  await p.goto(`${BASE}/library/${ids.ma}`); // 被隐藏的重复那份：自己的仍可读，只剩一份时不显示页签
  await expect(p.locator('.detail-title')).toHaveText('Movie Theater in Japan');
  await expect(p.locator('.lang-tabs')).toHaveCount(0);
  for (const lang of ['en', 'ja'] as const) {
    await p.goto(`${BASE}/library/${ids.zh}`);
    await p.selectOption('#app-lang', lang);
    await expect(p.locator('html')).toHaveAttribute('lang', lang);
    for (const url of [`/library/${ids.zh}`, '/library']) {
      await p.goto(BASE + url);
      await expect(p.locator('#main')).toBeVisible();
      await p.waitForTimeout(300);
      const text = await p.evaluate(() => {
        const c = document.body.cloneNode(true) as HTMLElement;
        c.querySelectorAll('[translate=no], select#app-lang, option').forEach((x) => x.remove());
        return c.innerText;
      });
      expect(text).not.toMatch(/\b(lib|cov|det|rev|grp)\.[a-zA-Z]/);
      if (lang === 'en') expect(text.replace(/中文|日本語/g, '')).not.toMatch(/[一-鿿]/);
    }
    await p.screenshot({ path: path.join(EVIDENCE, `04-${lang}.png`) });
  }
});

test('ISS-074：页面刚打开、账户信息还没取回时切换界面语言，取回后不被改回，并存进账户', async () => {
  const p = await newPage();
  await login(p, uniq());
  await p.goto(`${BASE}/library`);
  await expect(p.locator('html')).toHaveAttribute('lang', 'zh-CN');
  // 账户信息（/me）晚 2 秒才到：这期间选英文
  let delayed = 0;
  await p.route(/\/api\/v1\/me$/, async (r) => {
    delayed++;
    await new Promise((res) => setTimeout(res, 2000));
    await r.continue().catch(() => undefined);
  });
  await p.reload();
  await p.selectOption('#app-lang', 'en');
  await expect(p.locator('html')).toHaveAttribute('lang', 'en');
  await p.waitForTimeout(3000); // 账户信息已取回
  expect(delayed).toBeGreaterThan(0);
  await expect(p.locator('html')).toHaveAttribute('lang', 'en');
  await p.unroute(/\/api\/v1\/me$/);
  // 存进了账户：清掉本机记住的语言后重新打开，仍是英文
  await p.evaluate(() => localStorage.clear());
  await p.reload();
  await expect(p.locator('#main')).toBeVisible();
  await expect(p.locator('html')).toHaveAttribute('lang', 'en');
});
