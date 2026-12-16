// F07.2 真实站点 + 真实模型测试（手动运行；会调用测试账户配置的翻译服务并产生少量费用，P2 记账）。
// 依赖：scripts/dev.sh 的服务（API、处理程序、网站）；测试账户 f07-real@example.com 已配置可用的翻译服务。
// 用测试专用浏览器资料（~/.vco-test-profile/m2）加载 apps/extension/dist，在真实 YouTube / X 页面点“开始翻译”，
// 记录面板截图、任务结果、原文/译文对照到 docs/m2/F07.2/real/。用法：node tests/real/f07_2.mjs [样本名…]
import { chromium } from '@playwright/test';
import { AccessGuard, GuardStop, launchArgs, PlatformLimited, STATUS, statusOf } from './guard.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EXT_DIR = path.join(ROOT, 'apps/extension/dist');
const OUT = path.join(ROOT, 'docs/m2/F07.2/real');
const PROFILE = process.env.VCO_TEST_PROFILE ?? path.join(os.homedir(), '.vco-test-profile/m2');
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco';
const DONE = /已完成|部分完成|需要处理|处理失败|没能获取|无法使用|已有|没能开始/;

const SAMPLES = [
  { name: 'yt-ted', url: 'https://www.youtube.com/watch?v=RcGyVTAoXEU', expect: 'TED 多语言人工字幕 → 英语原文翻译成中文' },
  { name: 'yt-stanford', search: 'Stanford CS329A Self-Improving AI Agents Part 1 Course Overview', expect: '用户截图中的斯坦福课程（英语人工字幕，较长）' },
  { name: 'yt-middle', url: 'https://www.youtube.com/watch?v=RcGyVTAoXEU&t=300s', target: 'ja', expect: '从 5 分钟处开始、目标日语：先翻译当前位置往后；原文复用' },
  { name: 'yt-ted-hant', url: 'https://www.youtube.com/watch?v=RcGyVTAoXEU', target: 'zh-Hant', expect: '拆行规则改进后再翻一次（繁体中文）：没有标点时不把词切开；原文复用' },
  { name: 'yt-ted-v2', url: 'https://www.youtube.com/watch?v=RcGyVTAoXEU', domain: 'education', expect: '拆行规则第二次改进后（领域：教育，生成新的一份）' },
  { name: 'x-nasa', url: 'https://x.com/NASA/status/2107850292305818006', expect: 'X 创作者字幕（EN）→ 翻译' },
];
for (const s of (process.env.VCO_EXTRA ?? '').split(';').filter(Boolean)) {
  const [name, url, expect] = s.split('|');
  SAMPLES.push({ name, url, expect });
}
// 默认只跑交付前冒烟各 1 个（YouTube、X）；翻译效果改用已保存字幕样本测试（f08_1_line_recheck.py 等）
const only = process.argv.slice(2).length ? process.argv.slice(2) : ['yt-ted', 'x-nasa'];
// 访问规则（ISS-032）：经 guard.mjs 打开页面（上限、间隔、同一视频每天 1 次、平台限制即停）；结果为四种状态之一。
const guard = new AccessGuard({ script: 'f07_2' });
// AutomationControlled：只在交付前的 YouTube 冒烟中使用（用户 2026-10-10 选 C）——需 VCO_PREDELIVERY_SMOKE=1 且本次只有 YouTube 样本
const ytOnly = SAMPLES.filter((s) => only.includes(s.name)).every((s) => !(s.url ?? '').includes('x.com'));
const SMOKE = process.env.VCO_PREDELIVERY_SMOKE === '1' && ytOnly ? 'youtube' : null;
fs.mkdirSync(OUT, { recursive: true });

const sql = (q) => execFileSync('psql', [DB, '-At', '-F', '\t', '-c', q], { encoding: 'utf8' }).trim();

async function openPanel(ctx, page) {
  await page.bringToFront();
  const sw = ctx.serviceWorkers()[0];
  const popupP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('popup.html'), timeout: 10000 });
  await sw.evaluate(() => chrome.windows.create({ url: chrome.runtime.getURL('popup.html'), type: 'popup', width: 380, height: 760, focused: false }));
  const popup = await popupP;
  await popup.waitForLoadState();
  await popup.waitForFunction(() => !/正在识别/.test(document.body.innerText) && document.querySelector('.ext-body'), null, { timeout: 15000 }).catch(() => undefined);
  return popup;
}

// Chrome 会沿用缓存的旧版插件后台代码（版本号不变时）：启动前清掉测试资料里的后台脚本缓存，保证运行的是刚构建的插件
fs.rmSync(path.join(PROFILE, 'Default', 'Service Worker'), { recursive: true, force: true });
const ctx = await chromium.launchPersistentContext(PROFILE, {
  channel: 'chromium',
  headless: false,
  locale: 'zh-CN',
  viewport: { width: 1280, height: 860 },
  args: launchArgs(EXT_DIR, { smoke: SMOKE }),
});
const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
const results = [];
for (const s of SAMPLES) {
  if (only.length && !only.includes(s.name)) continue;
  const page = await ctx.newPage();
  const rec = { name: s.name, expect: s.expect };
  try {
    if (s.search) {
      await guard.open(page, `https://www.youtube.com/results?search_query=${encodeURIComponent(s.search)}`);
      await page.waitForTimeout(5000);
      const href = await page.evaluate(() => [...document.querySelectorAll('ytd-video-renderer a#thumbnail[href*="/watch?v="]')].find((a) => a.getBoundingClientRect().width > 0)?.getAttribute('href'));
      if (!href) throw new Error('search found nothing');
      s.url = `https://www.youtube.com${href.split('&')[0]}`;
    }
    rec.url = s.url;
    await guard.open(page, s.url);
    await page.waitForTimeout(7000);
    if (s.url.includes('x.com')) {
      const v = page.locator('article video').first();
      await v.scrollIntoViewIfNeeded().catch(() => undefined);
      await v.evaluate((el) => el.play().catch(() => undefined)).catch(() => undefined);
      await page.waitForTimeout(5000);
    }
    rec.adBefore = await page.evaluate(() => !!document.querySelector('#movie_player.ad-showing'));
    const ccBefore = await page.evaluate(() => document.querySelector('.ytp-subtitles-button')?.getAttribute('aria-pressed') ?? null);
    const popup = await openPanel(ctx, page);
    popup.on('console', (m) => m.text().startsWith('vco start') && (rec.startNote = m.text()));
    const jobsBefore = await sw.evaluate(async () => (await chrome.storage.session.get('jobs')).jobs ?? {});
    if (s.target) await popup.selectOption('#target-language', s.target);
    if (s.domain) await popup.selectOption('#domain', s.domain);
    rec.panelBefore = (await popup.locator('.ext-body').innerText()).replace(/\n+/g, ' | ');
    await popup.screenshot({ path: path.join(OUT, `${s.name}-1-ready.png`) });
    const t0 = Date.now();
    await popup.getByRole('button', { name: '开始翻译' }).click();
    await popup.waitForFunction(() => /正在翻译|翻译中|已完成|部分完成|需要处理|处理失败|没能获取|无法使用|已有|没能开始/.test(document.body.innerText), null, { timeout: 120000 });
    rec.firstStatusMs = Date.now() - t0;
    await popup.screenshot({ path: path.join(OUT, `${s.name}-2-running.png`) });
    for (let i = 0; i < 300 && !DONE.test(await popup.locator('.ext-body').innerText()); i++) await popup.waitForTimeout(2000);
    rec.totalMs = Date.now() - t0;
    rec.panelAfter = (await popup.locator('.ext-body').innerText()).replace(/\n+/g, ' | ');
    await popup.screenshot({ path: path.join(OUT, `${s.name}-3-done.png`) });
    rec.ccBefore = ccBefore;
    rec.ccAfter = await page.evaluate(() => document.querySelector('.ytp-subtitles-button')?.getAttribute('aria-pressed') ?? null);
    await page.screenshot({ path: path.join(OUT, `${s.name}-page.png`) });
    const jobs = await sw.evaluate(async () => (await chrome.storage.session.get('jobs')).jobs ?? {});
    // 只认这次新建的任务（取字幕失败时不建任务）
    const jobId = Object.values(jobs).find((j) => !Object.values(jobsBefore).includes(j));
    rec.jobId = jobId;
    if (jobId && /^job_[a-z0-9]+$/.test(jobId)) {
      const [status, err, version] = sql(`select status, coalesce(error_code,''), version_id from jobs where id='${jobId}'`).split('\t');
      Object.assign(rec, { status, error: err || null, version });
      const [src, tgt] = sql(`select source_language, target_language from subtitle_versions where id='${version}'`).split('\t');
      Object.assign(rec, { sourceLanguage: src, targetLanguage: tgt });
      rec.cues = Number(sql(`select count(*) from source_cues where track_id=(select source_track_id from subtitle_versions where id='${version}')`));
      rec.translated = Number(sql(`select count(*) from translated_cues where version_id='${version}'`));
      rec.tracks = Number(sql(`select count(*) from source_tracks t join subtitle_versions v on v.video_id=t.video_id where v.id='${version}'`));
      const [calls, tin, tout, unknown] = sql(`select count(*), coalesce(sum(tokens_in),0), coalesce(sum(tokens_out),0), count(*) filter (where outcome<>'ok') from usage_records where job_id='${jobId}'`).split('\t').map(Number);
      Object.assign(rec, { calls, tokensIn: tin, tokensOut: tout, failedCalls: unknown });
      rec.metadata = JSON.parse(sql(`select generation_metadata from subtitle_versions where id='${version}'`) || '{}');
      // 原文/译文对照：开头 20 行 + 中段 20 行（供人工检查整句翻译效果）
      const rows = sql(`select start_ms, end_ms, replace(source_text, E'\\t', ' '), replace(target_text, E'\\t', ' ') from translated_cues where version_id='${version}' order by start_ms, cue_id`)
        .split('\n')
        .filter(Boolean)
        .map((l) => l.split('\t'));
      const mid = Math.max(20, Math.floor(rows.length / 2) - 10);
      rec.sample = [...rows.slice(0, 20), ...(rows.length > 40 ? [['…', '', '', '']] : []), ...rows.slice(mid, mid + 20)];
    }
    await popup.close().catch(() => undefined);
    rec.result = rec.status === 'completed' ? STATUS.PASS : /没能获取/.test(rec.panelAfter ?? '') ? STATUS.LIMITED : STATUS.FAIL;
  } catch (e) {
    rec.error = String(e).slice(0, 300);
    rec.result = statusOf(e);
  }
  results.push(rec);
  console.log(JSON.stringify({ ...rec, sample: undefined }));
  await page.close();
  if (rec.result === STATUS.LIMITED || rec.result === STATUS.MANUAL) break; // 平台限制或超出上限：停止本轮，不重试
}
const prev = fs.existsSync(path.join(OUT, 'results.json')) ? JSON.parse(fs.readFileSync(path.join(OUT, 'results.json'), 'utf8')).results : [];
const merged = [...prev.filter((r) => !results.some((x) => x.name === r.name)), ...results];
fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({ at: new Date().toISOString(), chrome: ctx.browser()?.version() ?? null, results: merged }, null, 2));
const ms = (v) => {
  const s = Math.floor(Number(v) / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};
let md = '# F07.2 真实样本：原文 / 译文对照（节选）\n\n自动生成（tests/real/f07_2.mjs）。每个样本列开头 20 行与中段 20 行；时间为视频时间。\n';
for (const r of merged) {
  md += `\n## ${r.name}\n\n${r.url ?? ''}\n\n状态：${r.status ?? r.error} · ${r.sourceLanguage ?? ''} → ${r.targetLanguage ?? ''} · 已翻译 ${r.translated ?? 0} / ${r.cues ?? 0} 行\n\n| 时间 | 原文 | 译文 |\n| --- | --- | --- |\n`;
  for (const [s, , src, tgt] of r.sample ?? []) md += s === '…' ? '| … | … | … |\n' : `| ${ms(s)} | ${String(src).replace(/\|/g, '\\|')} | ${String(tgt).replace(/\|/g, '\\|')} |\n`;
}
fs.writeFileSync(path.join(OUT, 'samples.md'), md);
console.log('saved', OUT);
await ctx.close();
