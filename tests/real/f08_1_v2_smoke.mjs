// F08.1-v2 真实网站冒烟（交付前，手动运行；真实模型，少量费用，记入 docs/m2/usage-ledger.md）。
// 只打开 1 个 YouTube 视频：开始翻译 → 跳到一句多行的句子 → 检查整句显示与当前行突出（与数据库一致）→ 专注模式开启 / Esc 退出。
// 被平台限制（取不到人工字幕、要求验证等）时：停止，记为“受平台限制，未测”，不重试。结果写入 docs/m2/F08.1/v2/real/。
import { chromium } from '@playwright/test';
import { AccessGuard, launchArgs, PlatformLimited, STATUS, statusOf } from './guard.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EXT_DIR = path.join(ROOT, 'apps/extension/dist');
const OUT = path.join(ROOT, 'docs/m2/F08.1/v2/real');
const PROFILE = process.env.VCO_TEST_PROFILE ?? path.join(os.homedir(), '.vco-test-profile/m2');
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco';
const VIDEO_URL = process.env.VCO_URL ?? 'https://www.youtube.com/watch?v=RcGyVTAoXEU';
const DOMAIN = process.env.VCO_DOMAIN ?? 'finance';
fs.mkdirSync(OUT, { recursive: true });
const sql = (q) => execFileSync('psql', [DB, '-At', '-F', '\t', '-c', q], { encoding: 'utf8' }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const squash = (s) => s.replace(/\s+/g, '');
const rec = { at: new Date().toISOString(), url: VIDEO_URL, domain: DOMAIN, environment: '真实网站 + 真实模型', checks: {} };
const ok = (k, v, note) => (rec.checks[k] = { ok: !!v, ...(note === undefined ? {} : { note }) });

async function rootObject(cdp) {
  const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const find = (n) => {
    if (n.shadowRoots?.[0] && JSON.stringify(n.shadowRoots[0]).includes('"drag-handle"')) return n; // 浮窗外壳：封闭的内部有拖动把手（外壳不带固定属性，S2b）
    for (const c of [...(n.children ?? []), ...(n.shadowRoots ?? [])]) { const f = find(c); if (f) return f; }
    return null;
  };
  const host = find(root);
  return host?.shadowRoots?.[0] ? (await cdp.send('DOM.resolveNode', { backendNodeId: host.shadowRoots[0].backendNodeId })).object.objectId : null;
}
async function overlay(cdp) {
  const id = await rootObject(cdp).catch(() => null);
  if (!id) return { present: false };
  const { result } = await cdp.send('Runtime.callFunctionOn', { objectId: id, returnByValue: true, functionDeclaration: `function () {
    const q = (s) => this.querySelector(s); const box = q('.overlay'); const tgt = q('.target'); const segs = [...tgt.querySelectorAll('.seg')]; const r = box.getBoundingClientRect();
    return { present: true, visible: !box.hidden, status: q('.drag-handle .status').textContent, fullTarget: tgt.textContent, segs: segs.map((s) => s.textContent), cur: segs.findIndex((s) => s.classList.contains('cur')),
      marked: !!tgt.querySelector('mark'), masks: [...this.querySelectorAll('.mask')].filter((m) => !m.hidden).length, focusBtn: q('.focus-btn').textContent, rect: { top: r.top, bottom: r.bottom, width: r.width } };
  }` });
  return result.value;
}
async function waitFor(fn, pred, ms) { const t0 = Date.now(); let v = await fn(); while (!pred(v) && Date.now() - t0 < ms) { await sleep(500); v = await fn(); } return { ok: pred(v), value: v }; }

fs.rmSync(path.join(PROFILE, 'Default', 'Service Worker'), { recursive: true, force: true });
// AutomationControlled：用户 2026-10-10 选 C——只在交付前的 YouTube 冒烟中保留（已知例外）；本脚本即交付前 YouTube 冒烟
const guard = new AccessGuard({ script: 'f08_1_v2_smoke' });
const ctx = await chromium.launchPersistentContext(PROFILE, { channel: 'chromium', headless: false, locale: 'zh-CN', viewport: { width: 1280, height: 860 }, args: launchArgs(EXT_DIR, { smoke: 'youtube' }) });
const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
const health = JSON.parse(execFileSync('curl', ['-sf', 'http://127.0.0.1:8700/api/v1/health'], { encoding: 'utf8' }));
rec.simulated = health.simulated;
const page = await ctx.newPage();
try {
  if (health.simulated !== false) throw new Error('本机服务不是真实模型连接');
  await guard.open(page, VIDEO_URL); // 访问规则与平台限制识别（guard.mjs）
  await sleep(7000);
  await guard.check(page, 'youtube');
  const v = page.locator('#movie_player video');
  await v.evaluate((el) => { el.muted = true; return el.play().catch(() => undefined); }).catch(() => undefined);
  const cdp = await ctx.newCDPSession(page);
  const popupP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('popup.html'), timeout: 10000 });
  await page.bringToFront();
  await sw.evaluate(() => chrome.windows.create({ url: chrome.runtime.getURL('popup.html'), type: 'popup', width: 380, height: 760, focused: false }));
  const popup = await popupP;
  await popup.waitForFunction(() => document.querySelector('#domain'), null, { timeout: 20000 });
  ok('realModeNoBanner', (await popup.locator('.sim-banner').count()) === 0, '真实连接时面板没有“模拟模式”提示条');
  await popup.selectOption('#domain', DOMAIN);
  const before = await sw.evaluate(async () => (await chrome.storage.session.get('jobs')).jobs ?? {});
  await popup.getByRole('button', { name: '开始翻译' }).click();
  const shown = await waitFor(() => overlay(cdp), (o) => o.marked, 150000);
  if (!shown.ok) {
    const panel = (await popup.locator('.ext-body').innerText().catch(() => '')).replace(/\n+/g, ' | ');
    if (/没能获取这个视频的人工字幕/.test(panel)) { rec.platformLimited = 'YouTube 未给出人工字幕（ISS-027）'; throw new Error('platform-limited'); }
    throw new Error('浮窗未出现译文：' + panel.slice(-200));
  }
  await popup.close().catch(() => undefined);
  const jobs = await sw.evaluate(async () => (await chrome.storage.session.get('jobs')).jobs ?? {});
  rec.jobId = Object.values(jobs).find((j) => !Object.values(before).includes(j));
  await waitFor(async () => sql(`select status from jobs where id='${rec.jobId}'`), (s) => ['completed', 'partial', 'failed', 'cancelled'].includes(s), 300000);
  rec.status = sql(`select status from jobs where id='${rec.jobId}'`);
  const version = sql(`select version_id from jobs where id='${rec.jobId}'`);
  // 一句多行：取第一个有 3 行以上（没有则 2 行）的句子，跳到它的第 2 行
  const sid = sql(`select sentence_id from translated_cues where version_id='${version}' and sentence_id is not null group by sentence_id having count(*) >= 2 order by count(*) >= 3 desc, min(start_ms) limit 1`);
  const lines = sql(`select start_ms, replace(target_text, E'\\t', ' ') from translated_cues where version_id='${version}' and sentence_id='${sid}' order by start_ms`).split('\n').map((l) => l.split('\t'));
  rec.sentence = { sentence_id: sid, lines: lines.map(([s, t]) => ({ start_ms: Number(s), target: t })) };
  await v.evaluate((el, t) => { el.pause(); el.currentTime = t; }, Number(lines[1][0]) / 1000 + 0.3);
  await sleep(1500);
  const s = await overlay(cdp);
  rec.overlay = s;
  ok('wholeSentence', squash(s.fullTarget) === squash(lines.map((l) => l[1]).join('')) && s.segs.length === lines.length, `${s.segs.length} 段`);
  ok('currentLine', s.cur === 1 && squash(s.segs[1]) === squash(lines[1][1]), s.segs[s.cur]);
  await page.screenshot({ path: path.join(OUT, 'yt-whole-sentence.png') });
  // 专注模式：YouTube 默认关闭；开启后蒙版 + 浮窗在视频正下方；Esc 退出
  ok('focusDefaultOffYoutube', s.masks === 0 && s.focusBtn === '专注模式');
  const id = await rootObject(cdp);
  await cdp.send('Runtime.callFunctionOn', { objectId: id, functionDeclaration: `function () { this.querySelector('.focus-btn').click(); }` });
  const f = await waitFor(() => overlay(cdp), (o) => o.masks === 4, 5000);
  const pr = await page.locator('#movie_player').boundingBox();
  ok('focusOnBelowVideo', f.ok && Math.abs(f.value.rect.top - (pr.y + pr.height + 8)) <= 3 && f.value.focusBtn === '退出专注', `${f.value.rect.top} vs ${pr.y + pr.height + 8}`);
  await page.screenshot({ path: path.join(OUT, 'yt-focus.png') });
  await page.keyboard.press('Escape');
  const e = await waitFor(() => overlay(cdp), (o) => o.masks === 0, 5000);
  ok('escExitsFocus', e.ok);
  const [calls, tin, tout] = sql(`select count(*), coalesce(sum(tokens_in),0), coalesce(sum(tokens_out),0) from usage_records where job_id='${rec.jobId}'`).split('\t').map(Number);
  Object.assign(rec, { calls, tokensIn: tin, tokensOut: tout });
  rec.result = Object.values(rec.checks).every((c) => c.ok) ? STATUS.PASS : STATUS.FAIL;
} catch (err) {
  rec.error = String(err).slice(0, 300);
  if (err instanceof PlatformLimited) rec.platformLimited = err.signal;
  rec.result = rec.platformLimited ? STATUS.LIMITED : statusOf(err);
}
fs.writeFileSync(path.join(OUT, `smoke-${Date.now()}.json`), JSON.stringify(rec, null, 2));
console.log(JSON.stringify({ ...rec, overlay: undefined }));
await ctx.close();
