// ISS-051 真实环境测试（2026-10-12 用户要求，选“模拟密钥事后失效”）：测试账户的识别服务为 whisper-1、已通过测试连接，
// 但保存的密钥已在后台换成错误密钥（相当于密钥在服务商处被作废）。经 guard.mjs 打开 YouTube 1 个没有人工字幕的视频，
// 点“开始翻译”（有已保存字幕时点“重新生成一份”），等面板“需要处理”，记录面板文字与截图，然后停止任务。
// 识别与恢复配置由主会话另行处理（不在本脚本）。被平台限制时停止，不重试。结果写入 docs/m2/ISS-050-051/real/。
import { chromium } from '@playwright/test';
import { AccessGuard, launchArgs, PlatformLimited, STATUS } from './guard.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EXT_DIR = path.join(ROOT, 'apps/extension/dist');
const OUT = path.join(ROOT, 'docs/m2/ISS-050-051/real');
const PROFILE = process.env.VCO_TEST_PROFILE ?? path.join(os.homedir(), '.vco-test-profile/m2');
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco';
const EMAIL = 'f07-real@example.com';
const URL_ = process.env.VCO_YT_URL ?? 'https://www.youtube.com/watch?v=gVOW1Zw6_bY';
fs.mkdirSync(OUT, { recursive: true });
const sql = (q) => execFileSync('psql', [DB, '-At', '-F', '\t', '-c', q], { encoding: 'utf8' }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const owner = `(select id from users where email='${EMAIL}')`;

const health = JSON.parse(execFileSync('curl', ['-sf', 'http://127.0.0.1:8700/api/v1/health'], { encoding: 'utf8' }));
const rec = { at: new Date().toISOString(), url: URL_, simulated: health.simulated, environment: '真实网站 + 真实服务（测试账户：whisper-1 识别，保存的密钥已换成错误密钥；gpt-5.4-mini 翻译）', checks: {} };
const ok = (k, v, note) => (rec.checks[k] = { ok: !!v, ...(note === undefined ? {} : { note }) });
if (health.simulated !== false) {
  rec.error = '本机服务不是真实模型连接';
} else {
  // 用户 2026-10-12 同意同一视频今天再开 1 次（第 1 次运行脚本有误）：只对这个视频、只放过“今天已开过”这一条，
  // 访问仍写入记录，其余规则（每次上限、间隔、平台限制）不变。
  const LOG = path.join(os.homedir(), '.vco-test-samples', 'access-log.json');
  const readLog = () => { try { return JSON.parse(fs.readFileSync(LOG, 'utf8')); } catch { return { opens: [] }; } };
  const reopen = process.env.VCO_USER_APPROVED_REOPEN === 'youtube:gVOW1Zw6_bY';
  const log = reopen
    ? { read: () => { const l = readLog(); return { opens: l.opens.map((o) => (o.video === 'youtube:gVOW1Zw6_bY' ? { ...o, video: `${o.video}#earlier` } : o)) }; },
        write: (l) => { const real = readLog(); real.opens.push(l.opens[l.opens.length - 1]); fs.writeFileSync(LOG, JSON.stringify(real, null, 2)); } }
    : undefined;
  if (reopen) rec.user_approved_reopen = '用户 2026-10-12 同意同一视频今天第 2 次打开';
  const guard = new AccessGuard({ script: 'iss051_real', ...(log ? { log } : {}) });
  fs.rmSync(path.join(PROFILE, 'Default', 'Service Worker'), { recursive: true, force: true });
  const ctx = await chromium.launchPersistentContext(PROFILE, { channel: 'chromium', headless: false, locale: 'zh-CN', viewport: { width: 1280, height: 860 }, args: launchArgs(EXT_DIR, { smoke: 'youtube' }) });
  const before = sql(`select coalesce(max(created_at)::text,'') from jobs where owner_id=${owner}`);
  try {
    const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
    await sw.evaluate(() => chrome.storage.session.remove(['jobs', 'saved', 'captures']));
    const page = await ctx.newPage();
    await guard.open(page, URL_);
    await sleep(7000);
    await guard.check(page, 'youtube');
    await page.locator('#movie_player video').first().click({ timeout: 15000 }).catch(() => undefined);
    await sleep(800);
    await page.evaluate(() => document.querySelector('#movie_player video')?.play().catch(() => undefined));
    const popupP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('popup.html'), timeout: 10000 });
    await page.bringToFront();
    await sw.evaluate(() => chrome.windows.create({ url: chrome.runtime.getURL('popup.html'), type: 'popup', width: 380, height: 900, focused: false }));
    const popup = await popupP;
    await popup.waitForLoadState();
    ok('realModeNoBanner', (await popup.locator('.sim-banner').count()) === 0, '真实连接时面板没有“模拟模式”提示条');
    // 有已保存字幕时面板显示“加载已保存字幕 / 重新生成一份”（不显示来源一行）；没有时显示“视频声音 → 识别 → 翻译”
    const regen = popup.getByRole('button', { name: '重新生成一份' });
    const ready = await regen.or(popup.locator('.source-step').filter({ hasText: '视频声音 → 识别 → 翻译' })).first().waitFor({ timeout: 30000 }).then(() => true, () => false);
    if (!ready) {
      rec.panel_text = (await popup.locator('.ext-body').innerText().catch(() => '')).replace(/\n+/g, ' | ');
      await popup.screenshot({ path: path.join(OUT, 'panel-not-ready.png'), fullPage: true });
      throw new Error('面板 30 秒内没有出现开始方式');
    }
    if (await regen.count()) {
      await regen.click();
      await popup.getByRole('button', { name: '生成新的一份' }).click();
      rec.started_by = '重新生成一份（该视频有已保存的部分字幕）';
    } else {
      await popup.getByRole('button', { name: '开始翻译' }).click({ timeout: 15000 });
      rec.started_by = '开始翻译';
    }
    const blocked = await popup.locator('.ext-status').filter({ hasText: '需要处理' }).waitFor({ timeout: 90000 }).then(() => true, () => false);
    await sleep(1500);
    const text = (await popup.locator('.ext-body').innerText().catch(() => '')).replace(/\n+/g, ' | ');
    rec.panel_text = text;
    await popup.screenshot({ path: path.join(OUT, 'panel-blocked-asr.png'), fullPage: true });
    await page.screenshot({ path: path.join(OUT, 'page.png') });
    ok('blocked', blocked, '面板显示“需要处理”');
    ok('asrText', text.includes('语音识别服务密钥无效或没有权限。'), '面板写“语音识别服务密钥无效或没有权限。”');
    ok('noTranslationText', !text.includes('翻译服务密钥无效'), '面板没有写“翻译服务密钥无效…”');
    const job = sql(`select id, status, coalesce(error_code,''), coalesce(error_purpose,'') from jobs where owner_id=${owner} and created_at::text > '${before}' order by created_at desc limit 1`).split('\t');
    rec.job = { id: job[0], status: job[1], error_code: job[2], error_purpose: job[3] };
    ok('jobRecord', job[1] === 'blocked_configuration' && job[2] === 'model.auth_failed' && job[3] === 'asr', JSON.stringify(rec.job));
    rec.asr_calls = sql(`select count(*) from usage_records where job_id='${job[0]}' and operation='asr'`);
    await popup.getByRole('button', { name: '停止任务' }).click({ timeout: 15000 }).catch(() => undefined);
    await popup.getByRole('button', { name: '停止并保留字幕' }).click({ timeout: 5000 }).catch(() => undefined);
    await sleep(3000);
    rec.job_after_stop = sql(`select status from jobs where id='${job[0]}'`);
  } catch (err) {
    rec.error = String(err).slice(0, 300);
    if (err instanceof PlatformLimited) rec.platformLimited = err.signal;
  }
  await ctx.close();
}
rec.result = rec.platformLimited ? STATUS.LIMITED : rec.error ? STATUS.FAIL : Object.values(rec.checks).every((c) => c.ok) ? STATUS.PASS : STATUS.FAIL;
fs.writeFileSync(path.join(OUT, 'iss051-real.json'), JSON.stringify(rec, null, 2));
console.log(JSON.stringify(rec, null, 2));
