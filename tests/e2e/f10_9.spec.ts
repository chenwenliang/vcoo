/**
 * F10.9 用了多少 + 参考花费（PLAN-005-v4-F10.9；原型 PROTO-001-v11 / v13）。
 * 测试服务（scripts/e2e.sh：API 8800、网站 8810、数据库 vco_e2e，模拟模型）；字幕与用量记录直接写入测试数据库（模拟数据，不调用任何模型）。
 * 价格、汇率取自后台价格表（接口返回），测试不另写一份价格。
 */
import { chromium, expect, test, type Browser, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { passwordLogin } from './helpers/auth';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EVIDENCE = path.resolve(ROOT, process.env.VCO_EVIDENCE_DIR ?? '.dev-logs/e2e/evidence', 'f10_9');
const BASE = 'http://127.0.0.1:8810';
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
fs.mkdirSync(EVIDENCE, { recursive: true });
const sql = (q: string) => execFileSync('psql', [DB, '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' }).trim();
const uniq = () => `f109-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
let n = 0;
const id = (p: string) => `${p}_f109${Date.now().toString(36)}${(n++).toString(36)}`;

async function login(page: Page, email: string) {
  sql('delete from rate_limits'); // 仅测试库（与 f10_1 / f10_8 相同）
  await page.goto(`${BASE}/login?next=/library`);
  await passwordLogin(page, email);
  await page.waitForURL((u) => u.pathname === '/library');
  return page.evaluate(async () => (await (await fetch('/api/v1/me', { credentials: 'include' })).json()).id as string);
}

/** 一条用量：[第几次任务, 用途, 模型, 域名, 协议, 输入, 输出, 声音毫秒, 结果] */
type U = [number, 'translate' | 'asr' | 'capability_test', string | null, string | null, string, number | null, number | null, number | null, string];
type Seed = { cues?: number; runs?: number; usage?: U[]; meta?: string; grantFrom?: string };

/** 写入一份录音视频字幕（cues 句）、runs 次任务与用量记录；返回条目编号 */
function seed(owner: string, s: Seed = {}): string {
  const vid = id('vid'), ver = id('sub'), tr = id('trk'), item = id('lib');
  const pv = vid.slice(-11);
  const verOwner = s.grantFrom ?? owner;
  const jobs = Array.from({ length: s.runs ?? 1 }, () => id('job'));
  const q: string[] = [
    `insert into videos (id, platform, platform_video_id, canonical_url, duration_ms) values ('${vid}', 'youtube', '${pv}', 'https://www.youtube.com/watch?v=${pv}', 600000)`,
    `insert into source_tracks (id, owner_id, video_id, source_type, language) values ('${tr}', '${verOwner}', '${vid}', 'asr', 'en')`,
    `insert into subtitle_versions (id, owner_id, video_id, source_track_id, source_language, target_language, domain_id, domain_hash, status, generation_metadata) values ('${ver}', '${verOwner}', '${vid}', '${tr}', 'en', 'zh-Hans', 'computing', 'h', 'partial', '${s.meta ?? '{}'}')`,
  ];
  jobs.forEach((j, i) => q.push(`insert into jobs (id, owner_id, video_id, version_id, mode, source_policy, status, config_snapshot, idempotency_key, request_hash) values ('${j}', '${verOwner}', '${vid}', '${ver}', '${i ? 'fill_gaps' : 'generate'}', 'audio', 'partial', '{}', '${j}', 'x')`));
  for (let i = 0; i < (s.cues ?? 3); i++) {
    const a = i * 4000;
    q.push(`insert into source_cues (track_id, cue_id, start_ms, end_ms, text) values ('${tr}', 'c${i}', ${a}, ${a + 3000}, 'Sentence number ${i}.')`);
    q.push(`insert into translated_cues (version_id, cue_id, revision, start_ms, end_ms, source_text, target_text, finalized) values ('${ver}', 'c${i}', 1, ${a}, ${a + 3000}, 'Sentence number ${i}.', '第 ${i} 句。', true)`);
  }
  const v = (x: string | number | null) => (x === null ? 'null' : typeof x === 'number' ? String(x) : `'${x}'`);
  for (const [run, op, model, host, proto, tin, tout, ms, outcome] of s.usage ?? []) {
    q.push(`insert into usage_records (owner_id, job_id, protocol, model, endpoint_host, operation, tokens_in, tokens_out, audio_ms, outcome) values ('${verOwner}', ${op === 'capability_test' ? 'null' : `'${jobs[run]}'`}, '${proto}', ${v(model)}, ${v(host)}, '${op}', ${v(tin)}, ${v(tout)}, ${v(ms)}, '${outcome}')`);
  }
  let grant = 'null';
  if (s.grantFrom) {
    grant = `'${id('grt')}'`;
    q.push(`insert into share_grants (id, owner_user_id, recipient_user_id, version_id) values (${grant}, '${s.grantFrom}', '${owner}', '${ver}')`);
  }
  q.push(`insert into library_items (id, owner_id, video_id, subtitle_version_id, share_grant_id, title, author, duration_ms) values ('${item}', '${owner}', '${vid}', '${ver}', ${grant}, 'Usage demo', 'Author', 600000)`);
  sql(`begin; ${q.join('; ')}; commit;`);
  return item;
}

const OA = 'api.openai.com';
const TWO_RUNS: U[] = [
  [0, 'translate', 'gpt-5.4-mini', OA, 'openai_compatible', 1_000_000, 100_000, null, 'ok'],
  [1, 'translate', 'gpt-5.4-mini', OA, 'openai_compatible', 500_000, 0, null, 'ok'],
  [0, 'asr', 'whisper-1', OA, 'openai_compatible', null, null, 60_000, 'ok'],
  [1, 'asr', 'whisper-1', OA, 'openai_compatible', null, null, 30_000, 'unknown'], // 结果不确定：不进用量与花费，另写一行（A3b）
  [1, 'asr', 'whisper-1', OA, 'openai_compatible', null, null, 99_000, 'error'], // 失败：不算
  [0, 'capability_test', 'gpt-5.4-mini', OA, 'openai_compatible', 99, 99, null, 'ok'], // 测试连接：不算
];

let browser: Browser;
test.beforeAll(async () => {
  browser = await chromium.launch({ channel: 'chromium' });
});
test.afterAll(async () => {
  await browser.close();
  sql('delete from rate_limits');
});

async function newPage(locale = 'zh-CN', width = 1440, height = 900) {
  const ctx = await browser.newContext({ locale, viewport: { width, height } });
  await ctx.route(/^https:\/\/(www\.youtube\.com|x\.com)\//, (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<title>blank</title>' }));
  return ctx.newPage();
}

const usageOf = (p: Page, item: string) => p.evaluate(async (i) => (await (await fetch(`/api/v1/library/${i}`, { credentials: 'include' })).json()).usage, item);
const money = (code: string, v: number, d: number) => new Intl.NumberFormat('en', { style: 'currency', currency: code, currencyDisplay: 'narrowSymbol', minimumFractionDigits: d, maximumFractionDigits: d }).format(v);
/** 人民币金额的中文写法（与网站相同）：不到 ¥0.01 写“不到 ¥0.01”，否则“约 ¥x.xx” */
const about = (cny: number) => (cny > 0 && cny < 0.01 ? `不到 ${money('CNY', 0.01, 2)}` : `约 ${money('CNY', cny, 2)}`);

test('明细（中文）：两次生成两种用途、失败与测试连接不算、结果不确定另写一行、参考花费人民币、怎么算的', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const item = seed(me, { runs: 2, usage: TWO_RUNS });
  await p.goto(`${BASE}/library/${item}`);
  const box = p.locator('[data-usage]');
  await expect(box.locator('h3')).toHaveText('用了多少');
  await expect(box).toContainText('翻译gpt-5.4-mini · 输入 150 万 token · 输出 10 万 token');
  await expect(box).toContainText('语音识别whisper-1 · 1 分 0 秒'); // 只算已确认收费的 60 秒；结果不确定的 30 秒、失败的 99 秒不算（A3b 改写，以前是 1 分 30 秒）
  await expect(box).toContainText('共 2 次生成（含接着生成）');
  await expect(box).toContainText('参考价格，以服务商账单为准。');
  const u = await usageOf(p, item);
  expect(u.state).toBe('detail');
  await expect(p.locator('[data-cost]')).toHaveText(`约 ${money('CNY', u.usd_total * u.rates.CNY, 2)}`);
  await expect(p.locator('[data-cost]')).toHaveText(/^约 ¥\d+\.\d\d$/);
  expect(u.maybe.calls).toBe(1);
  await expect(box.locator('[data-maybe]')).toHaveText(`另有 1 次结果不确定，可能已收费（${about(u.maybe.usd * u.rates.CNY)}），未计入上面的花费。`);
  await box.locator('.usage-how summary').click();
  const how = box.locator('.usage-how');
  await expect(how).toContainText('结果不确定：请求已发给服务商');
  await expect(how).toContainText('gpt-5.4-mini：输入 ¥');
  await expect(how).toContainText('/ 百万 token');
  await expect(how).toContainText('whisper-1：¥');
  await expect(how).toContainText('/ 分钟');
  await expect(how).toContainText(`汇率：1 美元 = ${u.rates.CNY} 元`);
  await expect(how).toContainText('价格与汇率抄录于 ');
  await box.scrollIntoViewIfNeeded();
  await p.screenshot({ path: path.join(EVIDENCE, '01-usage-zh.png') });
});

test('没有参考价格、自建不计费、没记下型号：照写用量，合计注明不含', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const item = seed(me, {
    usage: [
      [0, 'translate', 'gpt-5.4-mini', OA, 'openai_compatible', 900, 600, null, 'ok'],
      [0, 'translate', 'qwen3-local', 'llm.example.com', 'openai_compatible', 700, 500, null, 'ok'],
      [0, 'translate', 'gpt-5.4-mini', 'my-proxy.example.com', 'openai_compatible', 100, 100, null, 'ok'], // 非官方地址
      [0, 'asr', 'whisperx', 'abc.trycloudflare.com', 'whisperx', null, null, 125_000, 'ok'],
      [0, 'asr', null, null, 'openai_compatible', null, null, 10_000, 'ok'], // 早期记录认不准
    ],
  });
  await p.goto(`${BASE}/library/${item}`);
  const box = p.locator('[data-usage]');
  await expect(box.locator('dd')).toHaveCount(6); // 3 行翻译 + 2 行识别 + 参考花费
  await expect(box.locator('[data-noprice]')).toHaveCount(3);
  await expect(box.locator('[data-self]')).toHaveText('自建，不计费');
  await expect(box).toContainText('whisperx · 2 分 5 秒 · 自建，不计费');
  await expect(box.locator('[data-nomodel]')).toHaveText('没记下型号');
  await expect(p.locator('[data-cost]')).toContainText('（不含没有参考价格的模型）');
  await p.screenshot({ path: path.join(EVIDENCE, '02-usage-noprice.png') });
});

test('全部没有参考价格：写“没有参考价格”，不写 ¥0.00；金额很小写“不到 ¥0.01”（另有没价格的模型时不加“约”）', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const none = seed(me, { usage: [[0, 'translate', 'qwen3-local', 'llm.example.com', 'openai_compatible', 700, 500, null, 'ok']] });
  await p.goto(`${BASE}/library/${none}`);
  await expect(p.locator('[data-cost]')).toHaveText('没有参考价格');
  const tiny = seed(me, { usage: [[0, 'translate', 'gpt-5.4-mini', OA, 'openai_compatible', 10, 5, null, 'ok']] });
  await p.goto(`${BASE}/library/${tiny}`);
  await expect(p.locator('[data-cost]')).toHaveText('不到 ¥0.01');
  const tinyMixed = seed(me, {
    usage: [
      [0, 'translate', 'gpt-5.4-mini', OA, 'openai_compatible', 10, 5, null, 'ok'],
      [0, 'translate', 'qwen3-local', 'llm.example.com', 'openai_compatible', 700, 500, null, 'ok'],
    ],
  });
  await p.goto(`${BASE}/library/${tinyMixed}`);
  await expect(p.locator('[data-cost]')).toHaveText('不到 ¥0.01（不含没有参考价格的模型）');
});

test('没有记录 / 模拟生成 / 还没有用量 / 来自共享', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const old = seed(me);
  await p.goto(`${BASE}/library/${old}`);
  await expect(p.locator('[data-usage-state="none"]')).toHaveText('没有记录（这份字幕生成时还没有记录用量）。');
  const sim = seed(me, { meta: '{"simulated": true}', usage: [[0, 'translate', 'gpt-5.4-mini', OA, 'openai_compatible', 900, 600, null, 'ok']] });
  await p.goto(`${BASE}/library/${sim}`);
  await expect(p.locator('[data-usage-state="none"]')).toBeVisible();
  await expect(p.locator('[data-usage]')).not.toContainText('¥');
  const fresh = seed(me, { cues: 0 });
  await p.goto(`${BASE}/library/${fresh}`);
  await expect(p.locator('[data-usage-state="empty"]')).toHaveText('还没有用量。');
  const owner = sql(`insert into users (id, email) values ('${id('usr')}', '${uniq()}') returning id`).split('\n')[0];
  const shared = seed(me, { grantFrom: owner, runs: 2, usage: TWO_RUNS });
  await p.goto(`${BASE}/library/${shared}`);
  await expect(p.locator('[data-usage-state="shared"]')).toHaveText('来自共享，没有花你的钱。');
  await expect(p.locator('[data-usage]')).not.toContainText('token');
});

test('英文界面美元、日文界面日元；英文不显示汇率；手机宽不横向滚动', async () => {
  for (const [locale, re, title] of [
    ['en-US', /^≈ \$\d+\.\d\d$/, 'Usage'],
    ['ja-JP', /^約 ¥[\d,]+$/, '使用量'],
  ] as const) {
    const p = await newPage(locale, 390);
    const me = await login(p, uniq());
    const item = seed(me, { runs: 2, usage: TWO_RUNS });
    await p.goto(`${BASE}/library/${item}`);
    await expect(p.locator('[data-usage] h3')).toHaveText(title);
    await expect(p.locator('[data-cost]')).toHaveText(re);
    await p.locator('.usage-how summary').click();
    if (locale === 'en-US') await expect(p.locator('.usage-how li')).toHaveCount(4); // 两个价格 + 日期 + 结果不确定的说明（A3b），没有汇率
    else await expect(p.locator('.usage-how')).toContainText('為替：1 米ドル = ');
    expect(await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
    await p.locator('[data-usage]').scrollIntoViewIfNeeded();
    await p.screenshot({ path: path.join(EVIDENCE, `03-${locale}-mobile.png`) });
  }
});

test('宽屏右侧看全：页面在顶部时按钮完整可见，滚到底时“用了多少”完整可见，右侧不单独滚动', async () => {
  const p = await newPage('zh-CN', 1440, 640);
  const me = await login(p, uniq());
  const item = seed(me, { cues: 120, runs: 2, usage: TWO_RUNS });
  await p.goto(`${BASE}/library/${item}`);
  await expect(p.locator('[data-usage]')).toBeVisible();
  await p.locator('.usage-how summary').click(); // 展开后右侧更高
  const fit = () =>
    p.evaluate(() => {
      const a = document.querySelector('aside.aside-sticky') as HTMLElement;
      const b = a.querySelector('.btn')!.getBoundingClientRect();
      const u = document.querySelector('[data-usage]')!.getBoundingClientRect();
      return { tall: a.offsetHeight > innerHeight - 76, btnTop: b.top, usageBottom: u.bottom, h: innerHeight, own: a.scrollHeight > a.clientHeight + 1 };
    });
  await p.evaluate(() => scrollTo(0, 0));
  await p.waitForTimeout(100);
  const top = await fit();
  expect(top.tall).toBe(true); // 确实比屏幕高，才测得到
  expect(top.own).toBe(false);
  expect(top.btnTop).toBeGreaterThanOrEqual(0);
  await p.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
  await p.waitForTimeout(150);
  const end = await fit();
  expect(end.usageBottom).toBeLessThanOrEqual(end.h + 1);
  await p.screenshot({ path: path.join(EVIDENCE, '04-aside-bottom.png') });
});

// ---------------- A3b：可能收费另写一行（PLAN-015-v1-A3b，原型 PROTO-001-v25 ①–⑦） ----------------

const BASE_USE: U[] = [
  [0, 'translate', 'gpt-5.4-mini', OA, 'openai_compatible', 182_340, 41_200, null, 'ok'],
  [0, 'asr', 'whisper-1', OA, 'openai_compatible', null, null, 25 * 60_000 + 12_000, 'ok'],
];
const MAYBE_ASR = (ms: number): U => [0, 'asr', 'whisper-1', OA, 'openai_compatible', null, null, ms, 'unknown'];
const MAYBE_TR: U = [0, 'translate', 'gpt-5.4-mini', OA, 'openai_compatible', null, null, null, 'unknown'];

test('A3b 可能收费（中文）：①–⑦ 参考花费只算已确认收费，结果不确定的另写一行，确认未收费不显示', async () => {
  const p = await newPage();
  const me = await login(p, uniq());
  const open = async (usage: U[]) => {
    const item = seed(me, { usage });
    await p.goto(`${BASE}/library/${item}`);
    await expect(p.locator('[data-usage] h3')).toHaveText('用了多少');
    return usageOf(p, item);
  };
  // ① 只有已确认收费：没有那一行、“怎么算的”没有那条说明
  const u1 = await open(BASE_USE);
  const cost1 = await p.locator('[data-cost]').innerText();
  await expect(p.locator('[data-maybe]')).toHaveCount(0);
  await p.locator('.usage-how summary').click();
  await expect(p.locator('.usage-how')).not.toContainText('结果不确定');
  expect(u1.maybe.calls).toBe(0);
  // ② 另有 3 次识别：参考花费不变；另有一次确认未收费不出现
  const u2 = await open([...BASE_USE, MAYBE_ASR(31_000), MAYBE_ASR(29_500), MAYBE_ASR(30_200), [0, 'asr', 'whisper-1', OA, 'openai_compatible', null, null, 40_000, 'error']]);
  await expect(p.locator('[data-cost]')).toHaveText(cost1);
  await expect(p.locator('[data-usage]')).toContainText('whisper-1 · 25 分 12 秒');
  await expect(p.locator('[data-maybe]')).toHaveText(`另有 3 次结果不确定，可能已收费（${about(u2.maybe.usd * u2.rates.CNY)}），未计入上面的花费。`);
  await expect(p.locator('[data-usage]')).not.toContainText('未收费');
  await p.locator('.usage-how summary').click();
  await expect(p.locator('.usage-how li').last()).toHaveText('结果不确定：请求已发给服务商，但没收到完整回答（例如回答中途断开、超时、服务商出错），服务商可能已收费，以服务商账单为准。');
  await p.locator('[data-usage]').scrollIntoViewIfNeeded();
  await p.screenshot({ path: path.join(EVIDENCE, 'a3b-2-asr.png') });
  // ③ 翻译没拿到回答：用量不明
  await open([...BASE_USE, MAYBE_TR]);
  await expect(p.locator('[data-cost]')).toHaveText(cost1);
  await expect(p.locator('[data-maybe]')).toHaveText('另有 1 次结果不确定，可能已收费（用量不明），未计入上面的花费。');
  // ④ 两种都有
  const u4 = await open([...BASE_USE, MAYBE_ASR(30_000), MAYBE_ASR(28_000), MAYBE_TR]);
  await expect(p.locator('[data-maybe]')).toHaveText(`另有 3 次结果不确定，可能已收费（${about(u4.maybe.usd * u4.rates.CNY)}，其中 1 次算不出金额），未计入上面的花费。`);
  await p.screenshot({ path: path.join(EVIDENCE, 'a3b-4-both.png') });
  // ⑤ 只有可能收费：不写 0 元合计和用量行；“怎么算的”列出估算用的 whisper-1 价格
  const u5 = await open([MAYBE_ASR(4_200), MAYBE_ASR(3_700)]);
  await expect(p.locator('[data-cost]')).toHaveCount(0);
  await expect(p.locator('[data-usage] dl')).toHaveCount(0);
  await expect(p.locator('[data-maybe]')).toHaveText(`有 2 次结果不确定，可能已收费（${about(u5.maybe.usd * u5.rates.CNY)}）；没有确定收费的调用。`);
  await p.locator('.usage-how summary').click();
  await expect(p.locator('.usage-how')).toContainText('whisper-1：¥');
  await p.screenshot({ path: path.join(EVIDENCE, 'a3b-5-only.png') });
  // ⑥ 没有参考价格
  await open([[0, 'translate', 'my-custom-model', 'llm.example.com', 'openai_compatible', 95_000, 20_100, null, 'ok'], [0, 'asr', 'whisper-1', OA, 'openai_compatible', null, null, 760_000, 'ok'], [0, 'translate', 'my-custom-model', 'llm.example.com', 'openai_compatible', null, null, null, 'unknown']]);
  await expect(p.locator('[data-cost]')).toContainText('（不含没有参考价格的模型）');
  await expect(p.locator('[data-maybe]')).toHaveText('另有 1 次结果不确定，可能已收费（没有参考价格），未计入上面的花费。');
  // ⑦ 不到最小单位
  await open([...BASE_USE, MAYBE_ASR(3_460)]);
  await expect(p.locator('[data-maybe]')).toHaveText('另有 1 次结果不确定，可能已收费（不到 ¥0.01），未计入上面的花费。');
});

test('A3b 可能收费（英文、日文）：货币随界面语言；手机宽不横向滚动、那一行在框内', async () => {
  for (const [locale, start] of [
    ['en-US', 'Uncertain results: 3 (may have been charged, '],
    ['ja-JP', 'ほかに結果が不明な呼び出しが 3 回あり、課金された可能性があります（'],
  ] as const) {
    for (const width of [390, 1280]) {
      const p = await newPage(locale, width);
      const me = await login(p, uniq());
      const item = seed(me, { usage: [...BASE_USE, MAYBE_ASR(30_000), MAYBE_ASR(28_000), MAYBE_TR] });
      await p.goto(`${BASE}/library/${item}`);
      const line = p.locator('[data-maybe]');
      await expect(line).toContainText(start);
      await expect(line).toContainText(locale === 'en-US' ? '1 can’t be estimated' : 'うち 1 回は金額を算出できません');
      expect(await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
      const inside = await p.evaluate(() => {
        const box = document.querySelector('[data-usage]')!.getBoundingClientRect();
        const l = document.querySelector('[data-maybe]')!.getBoundingClientRect();
        return l.left >= box.left - 1 && l.right <= box.right + 1;
      });
      expect(inside).toBe(true);
      await line.scrollIntoViewIfNeeded();
      await p.screenshot({ path: path.join(EVIDENCE, `a3b-${locale}-${width}.png`) });
      await p.context().close();
    }
  }
});
