/**
 * F10.2 字幕详情与回原站、修订来源语言（PLAN-005-v2-F10.2；原型 PROTO-001-v8 详情页 + v9 修订）。
 * 测试服务（scripts/e2e.sh：API 8800、网站 8810、数据库 vco_e2e，模拟模型）；字幕数据直接写入测试数据库。
 * 回原站不真的打开 YouTube / X：新标签的请求被拦下并返回空白页，只核对地址。
 */
import { chromium, expect, test, type Browser, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { passwordLogin } from './helpers/auth';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EVIDENCE = path.resolve(ROOT, process.env.VCO_EVIDENCE_DIR ?? '.dev-logs/e2e/evidence', 'f10_2');
const BASE = 'http://127.0.0.1:8810';
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
// 四色 + 用户批准的例外：覆盖条浅灰 #D9D9D9、占位行浅灰底 #F2F2F2
const PALETTE = new Set(['rgb(255, 255, 255)', 'rgb(20, 20, 20)', 'rgb(112, 112, 112)', 'rgb(255, 212, 0)', 'rgba(0, 0, 0, 0)']);
fs.mkdirSync(EVIDENCE, { recursive: true });
const sql = (q: string) => execFileSync('psql', [DB, '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' }).trim();
const uniq = () => `f102-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
let n = 0;
const id = (p: string) => `${p}_f102${Date.now().toString(36)}${(n++).toString(36)}`;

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
    `insert into subtitle_versions (id, owner_id, video_id, source_track_id, source_language, target_language, domain_id, domain_hash, status, generation_metadata) values ('${ver}', '${owner}', '${vid}', '${tr}', '${s.sourceLanguage ?? 'en'}', 'zh-Hans', 'computing', 'h', '${s.status ?? 'partial'}', '${s.meta ?? '{}'}')`,
    `insert into jobs (id, owner_id, video_id, version_id, mode, source_policy, status, config_snapshot, idempotency_key, request_hash) values ('${job}', '${owner}', '${vid}', '${ver}', 'generate', 'audio', '${s.jobStatus ?? 'partial'}', '{}', '${job}', 'x')`,
  ];
  (s.segs ?? []).forEach(([a, b, st], i) => q.push(`insert into asr_segments (job_id, epoch, start_frame, end_frame, media_start_ms, media_end_ms, status, version_id) values ('${job}', 0, ${i * 1000}, ${i * 1000 + 999}, ${a}, ${b}, '${st}', '${ver}')`));
  (s.cues ?? []).forEach(([a, src, tgt], i) => {
    q.push(`insert into source_cues (track_id, cue_id, start_ms, end_ms, text) values ('${tr}', 'c${i}', ${a}, ${a + 2000}, '${src}')`);
    q.push(`insert into translated_cues (version_id, cue_id, revision, start_ms, end_ms, source_text, target_text, finalized) values ('${ver}', 'c${i}', 1, ${a}, ${a + 2000}, '${src}', '${tgt}', true)`);
  });
  (s.untranslated ?? []).forEach(([a, src], j) => q.push(`insert into source_cues (track_id, cue_id, start_ms, end_ms, text) values ('${tr}', 'u${j}', ${a}, ${a + 2000}, '${src}')`));
  q.push(`insert into library_items (id, owner_id, video_id, subtitle_version_id, title, author, duration_ms, created_at) values ('${item}', '${owner}', '${vid}', '${ver}', '${s.title}', 'Author', ${dur ?? 'null'}, now() - interval '${100 - (s.age ?? 0)} minutes')`);
  sql(`begin; ${q.join('; ')}; commit;`);
  return [item, ver, url];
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

/** 录音字幕：0–60 有字幕，60–100 没人说话（40 秒），100–150 有字幕，150–300 没处理，300–400 有字幕，400–500 没处理 */
const PARTIAL: Seed = {
  title: 'Partial lecture',
  duration: 500_000,
  segs: [[0, 60_000, 'done'], [60_000, 100_000, 'silent'], [100_000, 150_000, 'done'], [150_000, 300_000, 'failed'], [300_000, 400_000, 'done']],
  cues: [[2_000, 'Welcome to the lecture', '欢迎来到这一讲'], [110_000, 'The middle part', '中间部分'], [310_000, 'Near the end', '快结束了']],
};

test('部分字幕详情：覆盖条、缺几段、占位行、没人说话、跳到下一段缺的', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [item] = seed(me, PARTIAL);
  await p.goto(`${BASE}/library`);
  await p.click('.card .card-open');
  await expect(p).toHaveURL(new RegExp(`/library/${item}$`));
  await expect(p.locator('.detail-title')).toHaveText('Partial lecture');
  await expect(p.locator('.row .badge').first()).toHaveText('部分字幕');
  await expect(p.locator('.cov.big .cov-label')).toHaveText('已有 50%（04:10 / 08:20）');
  await expect(p.locator('[data-notice="gaps"]')).toContainText('已有 50%，还缺 2 段');
  const rows = p.locator('#timeline > *');
  await expect(rows).toHaveCount(6);
  expect(await rows.evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.row))).toEqual(['cue', 'silent', 'cue', 'gap', 'cue', 'gap']);
  await expect(p.locator('[data-row="silent"]')).toHaveText('01:00–01:40 · 这段没有人说话');
  await expect(p.locator('.gap-row').first().locator('b')).toHaveText('02:30–05:00 · 这部分还没有字幕');
  await expect(p.locator('.gap-row').first()).toContainText('想补上，请用“在原站接着生成”'); // F10.7-v2：占位行只回原站看（v2-7）
  expect(await p.locator('.gap-main').first().evaluate((e) => getComputedStyle(e).backgroundColor)).toBe('rgb(242, 242, 242)');
  await expect(p.locator('#cue-c0')).toContainText('Welcome to the lecture');
  await expect(p.locator('#cue-c0')).toContainText('欢迎来到这一讲');
  await expect(p.locator('.end-note')).toHaveText('已到最后。');
  await expect(p.locator('.info-list')).toContainText('视频声音识别');
  await expect(p.locator('.info-list')).toContainText('仅自己可见');
  await expect(p.locator('[data-open-source]')).toHaveText('在 YouTube 打开');
  await p.screenshot({ path: path.join(EVIDENCE, '01-detail-partial.png'), fullPage: true });
  await p.click('[data-next-gap]');
  await expect(p.locator('.gap-row[data-from="150000"] .gap-main')).toBeFocused();
  await p.click('[data-next-gap]');
  await expect(p.locator('.gap-row[data-from="400000"] .gap-main')).toBeFocused();
  await p.click('[data-next-gap]');
  await expect(p.locator('.gap-row[data-from="150000"] .gap-main')).toBeFocused(); // 循环
  // 右侧：在原站打开 + 在原站接着生成（F10.7，部分字幕）+ 导出（F10.3）+ 共享（F11.1）+ 删除（F10.5）
  await expect(p.locator('aside .btn')).toHaveCount(5);
});

test('回原站：时间码、占位行、右侧按钮打开回看链接；浏览器拦截时可在当前标签打开', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [item, ver, url] = seed(me, PARTIAL);
  await p.goto(`${BASE}/library/${item}`);
  for (const [sel, sec] of [['#cue-c1 .time', 110], ['.gap-row[data-from="150000"] .gap-main', 150], ['[data-open-source]', 0]] as const) {
    const [tab] = await Promise.all([p.context().waitForEvent('page'), p.click(sel)]);
    expect(tab.url()).toBe(`${url}#vco=${ver}&vco_t=${sec}`);
    expect(await tab.evaluate(() => window.opener)).toBeNull();
    await tab.close();
  }
  // 拦截新标签
  await p.addInitScript(() => {
    window.open = () => null;
  });
  await p.reload();
  await p.click('#cue-c2 .time');
  const dlg = p.locator('dialog[open]');
  await expect(dlg.locator('#modal-title')).toHaveText('返回原站视频');
  await expect(dlg).toContainText('如果没有自动跳到指定位置，请手动拖到 05:10');
  expect(await dlg.locator('[data-manual-open]').getAttribute('href')).toBe(`${url}#vco=${ver}&vco_t=310`);
  await p.screenshot({ path: path.join(EVIDENCE, '02-popup-blocked.png') });
  await dlg.locator('[data-manual-open]').click();
  await expect(p).toHaveURL(`${url}#vco=${ver}&vco_t=310`);
});

test('人工字幕：翻译没成功显示灰色原文；时长未知；录音字幕一句都没有时整段显示为占位行', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [human] = seed(me, { title: 'Human failed', kind: 'human_caption', duration: 844_000, cues: [[0, 'First line', '第一句']], untranslated: [[5_000, 'Second line'], [9_000, 'Third line']], age: 1 });
  const [unknown] = seed(me, { title: 'Unknown length', duration: null, segs: [[0, 130_000, 'done']], cues: [[0, 'Two hours from launch', '离发射还有两小时']], age: 2 });
  const [empty] = seed(me, { title: 'Nothing yet', duration: 60_000, segs: [], jobStatus: 'failed', age: 3 });
  await p.goto(`${BASE}/library/${human}`);
  await expect(p.locator('[data-notice="failed"]')).toHaveText('有 2 句翻译没成功，显示为灰色原文。');
  await expect(p.locator('[data-row="failed"]')).toHaveCount(2);
  await expect(p.locator('#cue-u0 .failed-src')).toHaveText('Second line');
  await expect(p.locator('#cue-u0 .badge')).toHaveText('翻译没成功');
  expect(await p.locator('#cue-u0 .failed-src').evaluate((e) => getComputedStyle(e).color)).toBe('rgb(112, 112, 112)');
  await expect(p.locator('.info-list')).toContainText('人工字幕翻译');
  await p.screenshot({ path: path.join(EVIDENCE, '03-human-failed.png') });
  await p.goto(`${BASE}/library/${unknown}`);
  await expect(p.locator('[data-notice="unknown-len"]')).toHaveText('已有 02:10。视频总长未知，02:10 之后可能还没有字幕。');
  await expect(p.locator('.detail-title + p')).toContainText('时长未知');
  await expect(p.locator('.gap-row')).toHaveCount(0);
  await p.goto(`${BASE}/library/${empty}`);
  await expect(p.locator('.gap-row')).toHaveCount(1);
  await expect(p.locator('.gap-row b')).toHaveText('00:00–01:00 · 这部分还没有字幕');
});

test('长字幕分段加载（150 行一段）与搜索命中定位', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const cues: [number, string, string][] = Array.from({ length: 400 }, (_, i) => [i * 3000, `line ${i}`, `第 ${i} 句`]);
  const [item] = seed(me, { title: 'Long one', kind: 'human_caption', status: 'complete', duration: 1_200_000, cues, jobStatus: 'completed' });
  await p.goto(`${BASE}/library/${item}`);
  await expect(p.locator('.row .badge').first()).toHaveText('完整');
  await expect(p.locator('.cov.big')).toHaveCount(0);
  await expect(p.locator('#timeline .cue')).toHaveCount(150);
  await expect(p.locator('.more-rows')).toContainText('已显示 150 / 400 行');
  await p.click('[data-more-rows]');
  await expect(p.locator('#timeline .cue')).toHaveCount(300);
  await p.locator('.more-rows').scrollIntoViewIfNeeded(); // 向下滚动接着加载
  await expect(p.locator('#timeline .cue')).toHaveCount(400);
  await expect(p.locator('.end-note')).toHaveText('已到最后。');
  // 命中定位：直接给到那一句之后 20 行，滚到并高亮
  await p.goto(`${BASE}/library/${item}?cue=c320`);
  await expect(p.locator('#cue-c320')).toHaveClass(/hit/);
  await expect(p.locator('#timeline .cue')).toHaveCount(341);
  await expect(p.locator('#cue-c320')).toBeInViewport();
  await p.screenshot({ path: path.join(EVIDENCE, '04-hit.png') });
  // 那一句已不在：从头显示
  await p.goto(`${BASE}/library/${item}?cue=c9999`);
  await expect(p.locator('#timeline .cue')).toHaveCount(150);
  await expect(p.locator('.cue.hit')).toHaveCount(0);
});

test('修订来源语言：显示认出的语言、修订、改回、保存失败、认不出时必须先选', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const [welsh] = seed(me, { title: 'Market briefing', sourceLanguage: 'und', meta: '{"asr_language": "welsh"}', segs: [[0, 60_000, 'done']], cues: [[0, 'Good morning', '早上好']], age: 1 });
  const [unknown] = seed(me, { title: 'Concert clip', sourceLanguage: 'und', segs: [[0, 60_000, 'done']], age: 2 });
  await p.goto(`${BASE}/library/${welsh}`);
  await expect(p.locator('[data-src-lang]')).toHaveText('威尔士语');
  await p.click('[data-revise]');
  const dlg = p.locator('dialog[open]');
  await expect(dlg.locator('#modal-title')).toHaveText('修订来源语言');
  await expect(dlg.locator('[data-rev-origin]')).toHaveText('自动识别的结果：威尔士语');
  await expect(dlg).toContainText('只改你资料库里这一份的显示，不改字幕内容，也不影响别人。');
  await expect(dlg.locator('[data-rev-restore]')).toHaveCount(0);
  await expect(dlg.locator('#rev-lang')).toBeFocused();
  await p.screenshot({ path: path.join(EVIDENCE, '05-revise-dialog.png') });
  // 保存失败：对话框里提示，原显示不变；重试成功
  await p.route('**/source-language', (r) => r.abort(), { times: 1 });
  await dlg.locator('#rev-lang').selectOption('ja');
  await dlg.locator('[data-rev-save]').click();
  await expect(dlg.locator('.error-text')).toHaveText('保存失败，请重试。');
  await expect(p.locator('[data-src-lang]')).toHaveText('威尔士语');
  await dlg.locator('[data-rev-save]').click();
  await expect(p.locator('dialog[open]')).toHaveCount(0);
  await expect(p.locator('[data-src-lang]')).toHaveText('日语（已修订）');
  await expect(p.locator('#toast')).toContainText('来源语言已改为日语');
  await p.screenshot({ path: path.join(EVIDENCE, '06-revised.png') });
  // 资料库卡片同样显示；刷新后仍在
  await p.goto(`${BASE}/library`);
  await expect(p.locator('.card', { hasText: 'Market briefing' }).locator('.card-meta')).toContainText('日语（已修订）');
  await expect(p.locator('.card', { hasText: 'Concert clip' }).locator('[data-langs]')).toHaveText('auto → 简体中文'); // F10.6：语言写成一句
  // 改回识别结果
  await p.goto(`${BASE}/library/${welsh}`);
  await p.click('[data-revise]');
  await expect(p.locator('dialog[open] #rev-lang')).toHaveValue('ja');
  await p.click('dialog[open] [data-rev-restore]');
  await expect(p.locator('[data-src-lang]')).toHaveText('威尔士语');
  // 取消不改
  await p.click('[data-revise]');
  await p.locator('dialog[open] #rev-lang').selectOption('de');
  await p.keyboard.press('Escape');
  await expect(p.locator('[data-src-lang]')).toHaveText('威尔士语');
  // 认不出语言：必须先选
  await p.goto(`${BASE}/library/${unknown}`);
  await expect(p.locator('[data-src-lang]')).toHaveText('auto');
  await p.click('[data-revise]');
  await expect(p.locator('dialog[open] [data-rev-origin]')).toHaveText('自动识别没有认出语言（显示为 auto）');
  await p.click('dialog[open] [data-rev-save]');
  await expect(p.locator('dialog[open] .error-text')).toHaveText('请选择一种语言');
  await p.locator('dialog[open] #rev-lang').selectOption('en');
  await p.click('dialog[open] [data-rev-save]');
  await expect(p.locator('[data-src-lang]')).toHaveText('英语（已修订）');
});

test('找不到 / 没权限一样；读取失败可重试；登录失效回登录后回到这份详情', async () => {
  const p = await newPage();
  const email = uniq();
  const me = await login(p, email);
  const other = id('usr');
  sql(`insert into users (id, email) values ('${other}', '${other}@example.com')`);
  const [theirs] = seed(other, { title: 'Not mine', segs: [[0, 60_000, 'done']], cues: [[0, 'secret', '秘密']] });
  for (const bad of [theirs, 'lib_doesnotexist']) {
    await p.goto(`${BASE}/library/${bad}`);
    await expect(p.locator('[data-empty="notfound"]')).toContainText('找不到这份字幕');
    await expect(p.locator('body')).not.toContainText('Not mine');
  }
  await p.screenshot({ path: path.join(EVIDENCE, '07-notfound.png') });
  await p.click('[data-empty="notfound"] a');
  await expect(p).toHaveURL(/\/library$/);
  const [mine] = seed(me, PARTIAL);
  await p.route('**/api/v1/library/*/timeline*', (r) => r.abort());
  await p.goto(`${BASE}/library/${mine}`);
  await expect(p.locator('[data-empty="load-fail"]')).toContainText('暂时无法读取这份字幕');
  await p.unroute('**/api/v1/library/*/timeline*');
  await p.click('[data-empty="load-fail"] button');
  await expect(p.locator('#timeline > *')).toHaveCount(6);
  await p.context().clearCookies();
  await p.reload();
  await expect(p).toHaveURL(new RegExp(`/login\\?next=%2Flibrary%2F${mine}`));
  await passwordLogin(p, email);
  await expect(p).toHaveURL(new RegExp(`/library/${mine}$`));
  await expect(p.locator('#timeline > *')).toHaveCount(6);
});

test('四色（两处浅灰例外除外）、宽屏居中、手机宽、英文 / 日文无缺失文案', async () => {
  const p = await newPage('zh-CN', 2000);
  const me = await login(p, uniq());
  const [item] = seed(me, { ...PARTIAL, untranslated: [[130_000, 'Lost line']] });
  await p.goto(`${BASE}/library/${item}`);
  await expect(p.locator('#timeline > *').first()).toBeVisible();
  const bad = await p.evaluate((allowed) => {
    const ok = new Set(allowed as string[]);
    const out: string[] = [];
    for (const el of Array.from(document.querySelectorAll('body *'))) {
      if (el.closest('img,.detail-cover')) continue;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      for (const prop of ['color', 'background-color', 'border-top-color'] as const) {
        const v = cs.getPropertyValue(prop);
        if (prop === 'border-top-color' && cs.borderTopStyle === 'none') continue;
        if (prop === 'background-color' && el.classList.contains('cov-bar') && v === 'rgb(217, 217, 217)') continue;
        if (prop === 'background-color' && el.classList.contains('gap-main') && v === 'rgb(242, 242, 242)') continue;
        if (!ok.has(v)) out.push(`${el.tagName}.${(el as HTMLElement).className} ${prop}=${v}`);
      }
      if (cs.boxShadow !== 'none') out.push(`${el.tagName} box-shadow`);
    }
    return out.slice(0, 10);
  }, [...PALETTE]);
  expect(bad).toEqual([]);
  const [l, r] = await p.evaluate(() => {
    const m = document.getElementById('main')!.getBoundingClientRect();
    const s = document.querySelector('.shell')!.getBoundingClientRect();
    return [m.left - s.left, s.right - m.right];
  });
  expect(l).toBeGreaterThan(100);
  expect(Math.abs(l - r)).toBeLessThanOrEqual(2);
  await p.setViewportSize({ width: 390, height: 844 });
  await expect(p.locator('.detail-title')).toBeVisible();
  expect(await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
  await p.screenshot({ path: path.join(EVIDENCE, '08-narrow.png'), fullPage: true });
  await p.setViewportSize({ width: 1440, height: 900 });
  for (const lang of ['en', 'ja'] as const) {
    await p.selectOption('#app-lang', lang);
    await expect(p.locator('html')).toHaveAttribute('lang', lang);
    for (const open of [null, '[data-revise]']) {
      if (open) await p.click(open);
      const text = await p.evaluate(() => {
        const c = document.body.cloneNode(true) as HTMLElement;
        c.querySelectorAll('[translate=no], select#app-lang, option').forEach((x) => x.remove());
        return c.innerText;
      });
      expect(text).not.toMatch(/\b(lib|cov|det|rev|src)\.[a-zA-Z]/);
      if (lang === 'en') expect(text.replace(/中文|日本語/g, '')).not.toMatch(/[一-鿿]/);
      await p.screenshot({ path: path.join(EVIDENCE, `09-${lang}${open ? '-revise' : ''}.png`) });
      if (open) await p.keyboard.press('Escape');
    }
  }
});

test('同时加载更多与“跳到下一段缺的”：等前一次读完，不跳过这一段（独立审查中 1）', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  // 200 句在 0–600 秒，600–700 秒没处理（占位行在第 151 行以后），700–800 秒有字幕
  const cues: [number, string, string][] = Array.from({ length: 200 }, (_, i) => [i * 3000, `line ${i}`, `第 ${i} 句`]);
  const [item] = seed(me, { title: 'Gap after 150', duration: 800_000, segs: [[0, 600_000, 'done'], [700_000, 800_000, 'done']], cues });
  await p.goto(`${BASE}/library/${item}`);
  await expect(p.locator('#timeline > *')).toHaveCount(150);
  await p.route('**/timeline?offset=*', async (r) => {
    await new Promise((x) => setTimeout(x, 800));
    await r.continue();
  });
  await p.click('[data-more-rows]');
  await p.click('[data-next-gap]');
  await expect(p.locator('.gap-row[data-from="600000"] .gap-main')).toBeFocused();
  await expect(p.locator('#timeline > *')).toHaveCount(201);
});

test('停在页面上时登录过期：修订保存、加载更多都回到登录，登录后回到这份详情（独立审查低 7）', async () => {
  const p = await newPage();
  const email = uniq();
  const me = await login(p, email);
  const cues: [number, string, string][] = Array.from({ length: 200 }, (_, i) => [i * 3000, `line ${i}`, `第 ${i} 句`]);
  const [item] = seed(me, { title: 'Expire here', kind: 'human_caption', status: 'complete', duration: 600_000, cues, jobStatus: 'completed' });
  const expired = { status: 401, contentType: 'application/json', body: JSON.stringify({ code: 'auth.session_expired', message: '', retryable: false, request_id: 'x', details: {} }) };
  for (const act of ['revise', 'more'] as const) {
    await p.goto(`${BASE}/library/${item}`);
    await expect(p.locator('#timeline .cue')).toHaveCount(150);
    if (act === 'revise') {
      await p.route('**/source-language', (r) => r.fulfill(expired), { times: 1 });
      await p.click('[data-revise]');
      await p.locator('dialog[open] #rev-lang').selectOption('ja');
      await p.click('dialog[open] [data-rev-save]');
    } else {
      await p.route('**/timeline?offset=*', (r) => r.fulfill(expired), { times: 1 });
      await p.click('[data-more-rows]');
    }
    await expect(p).toHaveURL(new RegExp(`/login\\?next=%2Flibrary%2F${item}`));
  }
  // /me 仍有效时登录页会直接回去；这里清掉会话再登录一次，核对回到这份详情
  await p.context().clearCookies();
  await p.goto(`${BASE}/login?next=${encodeURIComponent(`/library/${item}`)}`);
  await passwordLogin(p, email);
  await expect(p).toHaveURL(new RegExp(`/library/${item}$`));
  await expect(p.locator('[data-src-lang]')).toHaveText('英语');
});
