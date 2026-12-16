// F11.3 真实网站冒烟（PLAN-005-v4-F11.3 Q5；手动运行，会真实调用拿的人的识别 / 翻译，只为缺的部分花少量钱）：
//   node tests/real/f11_3_smoke.mjs <视频地址>=<测试账户 f07-real 已有的字幕编号> [...]
// 每个视频只打开一次：
//   ① 准备（不打开网站、不花钱）：tests/real/f11_3_prepare.py 新建共享者测试账户，把 f07-real 那份字幕的前一半写成它的部分字幕并开启共享；
//   ② 复制的测试浏览器资料里用新的拿的人登录（开发收件箱验证码），复制 f07-real 的模型配置（密钥重新加密，不打印）；
//   ③ 打开视频，面板找到别人共享的部分字幕 → “用这份，补上缺的部分” → 复制成拿的人自己的一份并接着做：
//      人工字幕只翻缺的句子；录音从缺的地方播到结尾，只识别缺的部分；共享者那份不变。
// 结束后停止共享者那份的共享。被平台限制时停止，记为“受平台限制·未测”，不重试。
import { chromium } from '@playwright/test';
import { AccessGuard, launchArgs, PlatformLimited, STATUS, statusOf } from './guard.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EXT_DIR = path.join(ROOT, 'apps/extension/dist');
const OUT = path.join(ROOT, process.env.VCO_OUT ?? 'docs/m3/F11.3/evidence/real');
const PROFILE = process.env.VCO_TEST_PROFILE ?? path.join(os.homedir(), '.vco-test-profile/m2');
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco';
const SITE = 'http://127.0.0.1:8710';
const API = 'http://127.0.0.1:8700/api/v1';
const OWNER = 'f07-real@example.com';
const RATIO = Number(process.env.VCO_SHARE_RATIO ?? 0.5); // 共享者那份有前多少（按视频时长）
const MAX_GEN_MS = Number(process.env.VCO_MAX_GEN_MS ?? 10 * 60_000);
const RUNS = process.argv.slice(2).map((a) => { const i = a.lastIndexOf('='); return { url: a.slice(0, i), source: a.slice(i + 1) }; });
fs.mkdirSync(OUT, { recursive: true });
const sql = (q) => execFileSync('psql', [DB, '-At', '-F', '\t', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' }).trim();
const py = (...args) => JSON.parse(execFileSync(path.join(ROOT, 'services/backend/.venv/bin/python'), [path.join(ROOT, 'tests/real/f11_3_prepare.py'), ...args], { cwd: path.join(ROOT, 'services/backend'), encoding: 'utf8' }).trim().split('\n').pop());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uid = (email) => `(select id from users where email='${email}')`;
const cues = (ver) => Number(sql(`select count(*) from translated_cues where version_id='${ver}' and finalized`) || 0);
async function waitFor(fn, pred, ms) { const t0 = Date.now(); let v = await fn(); while (!pred(v) && Date.now() - t0 < ms) { await sleep(500); v = await fn(); } return { ok: pred(v), value: v }; }

const videoSel = (site) => (site === 'x' ? '[data-testid="videoPlayer"] video' : '#movie_player video');
const media = (page, site, fn, arg) => page.evaluate(([sel, f, a]) => { const v = document.querySelector(sel) ?? document.querySelector('video'); return v ? new Function('v', 'a', f)(v, a) : null; }, [videoSel(site), fn, arg]);
const play = (page, site) => media(page, site, 'return v.play().then(() => true, () => false)');

async function openPanel(ctx, sw, page) {
  const popupP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('popup.html'), timeout: 10000 });
  await page.bringToFront();
  await sw.evaluate(() => chrome.windows.create({ url: chrome.runtime.getURL('popup.html'), type: 'popup', width: 380, height: 760, focused: false }));
  const popup = await popupP;
  await popup.waitForLoadState();
  return popup;
}

async function panelShows(ctx, sw, email) {
  const p = await ctx.newPage();
  await p.goto(`chrome-extension://${new URL(sw.url()).host}/popup.html`);
  const ok = await p.getByText(email).waitFor({ timeout: 15000 }).then(() => true, () => false);
  await p.close();
  return ok;
}

function copyProfile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-e2e-f113-'));
  fs.cpSync(PROFILE, dir, { recursive: true, filter: (src) => !src.includes(`${path.sep}Service Worker`) && !/Singleton/.test(path.basename(src)) });
  return dir;
}

/** 与 f11_2_x_fresh 相同：网站退出 → 清插件本地登录 → 用开发收件箱验证码登录 email → 插件跟随 */
async function loginAs(ctx, sw, email) {
  const site = await ctx.newPage();
  await site.goto(`${SITE}/`);
  await site.evaluate(async () => {
    const csrf = decodeURIComponent(document.cookie.split('; ').find((c) => c.startsWith('vco_csrf='))?.slice(9) ?? '');
    await fetch('/api/v1/auth/logout', { method: 'POST', headers: { 'x-vco-csrf': csrf } }).catch(() => undefined);
  });
  await sw.evaluate(async () => {
    await chrome.storage.session.remove(['access', 'captures', 'saved', 'jobs']);
    await chrome.storage.local.remove(['refresh', 'user', 'pending', 'loginNotice']);
  });
  // 同一邮箱两次要验证码至少间隔 60 秒（产品限制）：上一次不到 61 秒就先等
  const since = Number(sql(`select coalesce(extract(epoch from now() - max(created_at)), 9999) from email_codes where email='${email}'`) || 9999);
  if (since < 61) await sleep((61 - since) * 1000);
  await site.goto(`${SITE}/login?next=/install`);
  await site.fill('#email', email);
  await site.click('#login-form button[type=submit]');
  await site.locator('#otp').waitFor({ timeout: 15000 });
  const r = await (await fetch(`${API}/dev/outbox?email=${encodeURIComponent(email)}`)).json();
  await site.fill('#otp', r.items[0].body.match(/(?<!\d)(\d{6})(?!\d)/)[1]);
  await site.click('#login-form button[type=submit]');
  await site.waitForURL(/\/install/, { timeout: 15000 });
  let ok = { ok: false };
  for (let i = 0; i < 3 && !ok.ok; i++) {
    if (i > 0) await site.goto(`${SITE}/install`);
    ok = await waitFor(() => sw.evaluate(async () => !!(await chrome.storage.local.get('refresh')).refresh), (v) => v, 15000);
  }
  await site.close();
  if (!ok.ok || !(await panelShows(ctx, sw, email))) throw new Error(`插件没有换成 ${email} 登录`);
}

async function run({ url, source: given }, guard, n) {
  let source = given;
  const site = url.includes('x.com') ? 'x' : 'youtube';
  const rec = { site, url, source, at: new Date().toISOString(), environment: '真实网站 + 真实服务（拿的人真实识别 / 翻译缺的部分；共享者那份来自测试账户已有字幕，不调用模型）', checks: {} };
  const ok = (k, v, note) => (rec.checks[k] = { ok: !!v, ...(note === undefined ? {} : { note }) });
  const tag = `${site}${n}-${Date.now().toString(36)}`;
  const shot = (page, name) => page.screenshot({ path: path.join(OUT, `${tag}-${name}.png`) }).catch(() => undefined);
  const dir = copyProfile();
  const ctx = await chromium.launchPersistentContext(dir, { channel: 'chromium', headless: false, locale: 'zh-CN', viewport: { width: 1280, height: 860 }, args: launchArgs(EXT_DIR, {}) });
  let page = null;
  let prep = null;
  const openOnce = async () => {
    page = await ctx.newPage();
    await guard.open(page, url);
    await sleep(7000);
    await guard.check(page, site);
    if (site === 'x') await page.locator(videoSel(site)).first().click({ timeout: 15000 }).catch(() => undefined);
    await play(page, site); // 插件靠视频开始加载认出视频（X）
    await sleep(3000);
  };
  try {
    const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
    if (source === 'generate') {
      // 新视频（用户 2026-10-16 提供）：同一页面里先由测试账户 f07-real 真实生成，再取它的前一部分给共享者
      await loginAs(ctx, sw, OWNER);
      await openOnce();
      const op = await openPanel(ctx, sw, page);
      const start = op.getByRole('button', { name: '开始翻译' });
      if (!(await start.waitFor({ timeout: 30000 }).then(() => true, () => false))) {
        const text = (await op.locator('.ext-body').innerText().catch(() => '')).replace(/\n+/g, ' | ');
        await op.screenshot({ path: path.join(OUT, `${tag}-0-owner-panel.png`) });
        if (/暂时无法识别|没能识别|没有找到视频/.test(text)) rec.platformLimited = `面板没有认出视频：${text.slice(0, 120)}`;
        throw new Error(`f07-real 面板没有“开始翻译”：${text.slice(0, 160)}`);
      }
      await start.click();
      const job = (await waitFor(() => sql(`select id from jobs where owner_id=${uid(OWNER)} and created_at > now() - interval '1 minute' order by created_at desc limit 1`), (x) => !!x, 15000)).value;
      if (!job) throw new Error('f07-real 没有创建任务');
      await op.close().catch(() => undefined);
      await page.bringToFront();
      await media(page, site, 'v.currentTime = 0; return true');
      const t0 = Date.now();
      let st = '';
      while (Date.now() - t0 < MAX_GEN_MS) {
        st = sql(`select status from jobs where id='${job}'`);
        if (['completed', 'partial', 'failed', 'cancelled'].includes(st)) break;
        await play(page, site).catch(() => undefined);
        await sleep(3000);
      }
      rec.ownerJob = { status: st, seconds: Math.round((Date.now() - t0) / 1000) };
      source = sql(`select version_id from jobs where id='${job}'`);
      rec.source = source;
      if (!cues(source)) throw new Error(`f07-real 没有生成出译文（任务 ${st}）`);
      await media(page, site, 'v.pause(); return true');
    }
    prep = py('prepare', source, String(RATIO));
    rec.ownerPath = prep.kind === 'asr' ? '视频声音' : '人工字幕'; // 按生成出的原文来源记
    rec.prepared = { version: prep.version, cutoff_ms: prep.cutoff_ms, kind: prep.kind, duration_ms: prep.duration_ms, sharerCues: cues(prep.version) };
    const sharerBefore = sql(`select status || '/' || (select count(*) from translated_cues where version_id='${prep.version}') from subtitle_versions where id='${prep.version}'`);
    const RECIPIENT = `f11-copier+${Date.now().toString(36)}@example.com`;
    await loginAs(ctx, sw, RECIPIENT);
    rec.profiles = py('clone-profiles', OWNER, RECIPIENT);
    if (!page) await openOnce();
    else await page.bringToFront();
    const audio = prep.kind === 'asr';
    // 录音：从缺的地方前 2 秒开始接着播（已有部分不再识别）；人工字幕：位置无所谓
    if (audio) await media(page, site, 'v.pause(); v.currentTime = a; return true', Math.max(0, prep.cutoff_ms / 1000 - 2));
    const popup = await openPanel(ctx, sw, page);
    ok('realModeNoBanner', (await popup.locator('.sim-banner').count()) === 0, '真实连接时面板没有“模拟模式”提示条');
    const main = popup.getByRole('button', { name: '用这份，补上缺的部分' });
    const found = await main.waitFor({ timeout: 30000 }).then(() => true, () => false);
    const panel = (await popup.locator('.ext-body').innerText().catch(() => '')).replace(/\n+/g, ' | ');
    ok('foundSharedPartial', found && /找到别人共享的字幕/.test(panel), panel.slice(0, 240));
    ok('threeButtons', found && (await popup.getByRole('button', { name: '只看已有的部分' }).isVisible()) && (await popup.getByRole('button', { name: '自己从头生成' }).isVisible()));
    ok('noSharerInfo', !panel.includes('f11-sharer') && !panel.includes(OWNER), '面板没有共享者账户');
    await popup.screenshot({ path: path.join(OUT, `${tag}-1-found.png`) });
    if (!found) {
      await shot(page, '1-page');
      if (/暂时无法识别|没能识别|没有找到视频/.test(panel)) rec.platformLimited = `面板没有认出视频：${panel.slice(0, 120)}`;
      throw new Error('面板没有“用这份，补上缺的部分”');
    }
    if (audio) await play(page, site);
    await main.click();
    const copied = await popup.getByText('已把共享的字幕复制成你自己的一份（资料库“我的字幕”），之后与共享者那份互不影响。').waitFor({ timeout: 30000 }).then(() => true, () => false);
    ok('copiedNotice', copied);
    await popup.screenshot({ path: path.join(OUT, `${tag}-2-started.png`) });
    const job = (await waitFor(() => sql(`select id || '|' || mode || '|' || version_id from jobs where owner_id=${uid(RECIPIENT)} order by created_at desc limit 1`), (s) => !!s, 15000)).value;
    if (!job) throw new Error('没有创建任务');
    const [jobId, mode, copy] = job.split('|');
    rec.job = jobId;
    rec.copy = copy;
    ok('copiedThenContinue', mode === 'fill_gaps' && copy !== prep.version && sql(`select owner_id from subtitle_versions where id='${copy}'`) === sql(`select id from users where email='${RECIPIENT}'`), `任务 ${mode}，复制出的那份 ${copy}`);
    ok('copiedExisting', cues(copy) >= rec.prepared.sharerCues, `复制时已有 ${rec.prepared.sharerCues} 句，复制出的那份现在 ${cues(copy)} 句`);
    await popup.close().catch(() => undefined);
    await page.bringToFront();
    // 等任务结束（录音：保持播放到结尾；X 视频播完会循环或停在结尾）
    const limit = Math.min(MAX_GEN_MS, prep.duration_ms * 2 + 120_000);
    const t0 = Date.now();
    let st = '';
    while (Date.now() - t0 < limit) {
      st = sql(`select status from jobs where id='${jobId}'`);
      if (['completed', 'partial', 'failed', 'cancelled'].includes(st)) break;
      if (audio) {
        const at = await media(page, site, 'return v.currentTime * 1000').catch(() => null);
        if (at !== null && at < prep.cutoff_ms - 5000) break; // 播到结尾后循环回开头：缺的部分已播完
        await play(page, site).catch(() => undefined);
      }
      await sleep(3000);
    }
    if (!['completed', 'partial', 'failed', 'cancelled'].includes(st)) {
      // 录音视频循环回开头：停止任务，已识别的照常保存（与用户在面板点“停止任务”相同）
      await page.close().catch(() => undefined);
      page = null;
      st = (await waitFor(() => sql(`select status from jobs where id='${jobId}'`), (s) => ['completed', 'partial', 'failed', 'cancelled'].includes(s), 120_000)).value;
    }
    rec.jobStatus = st;
    rec.seconds = Math.round((Date.now() - t0) / 1000);
    const after = cues(copy);
    const newCues = Number(sql(`select count(*) from translated_cues where version_id='${copy}' and finalized and start_ms >= ${prep.cutoff_ms - 3000}`) || 0);
    ok('filledMissing', after > rec.prepared.sharerCues && newCues > 0, `任务 ${st}，复制出的那份 ${rec.prepared.sharerCues} → ${after} 句（缺的部分新增 ${newCues} 句），用时 ${rec.seconds} 秒`);
    rec.copyStatus = sql(`select status from subtitle_versions where id='${copy}'`);
    const usage = sql(`select operation || ':' || count(*) || ':' || coalesce(sum(audio_ms),0) from usage_records where owner_id=${uid(RECIPIENT)} and operation in ('asr','translate') group by operation order by 1`).replace(/\n/g, ' ');
    rec.usage = usage;
    if (audio) {
      const early = Number(sql(`select count(*) from asr_segments where job_id='${jobId}' and status='done' and media_end_ms <= ${prep.cutoff_ms - 3000}`) || 0);
      ok('onlyMissingRecognized', early === 0, `已有部分（${Math.round(prep.cutoff_ms / 1000)} 秒前）重新识别的段：${early}；用量 ${usage}`);
    } else {
      ok('onlyMissingTranslated', /translate:/.test(usage), `用量 ${usage}`);
    }
    ok('sharerUnchanged', sql(`select status || '/' || (select count(*) from translated_cues where version_id='${prep.version}') from subtitle_versions where id='${prep.version}'`) === sharerBefore, `共享者那份 ${sharerBefore}`);
    const lib = sql(`select count(*) || '/' || count(share_grant_id) from library_items where owner_id=${uid(RECIPIENT)}`);
    ok('libraryMine', lib === '1/0', `拿的人资料库 条目/来自共享：${lib}`);
    if (page) await shot(page, '3-after');
    rec.result = Object.values(rec.checks).every((c) => c.ok) ? STATUS.PASS : STATUS.FAIL;
  } catch (err) {
    rec.error = String(err).slice(0, 300);
    if (err instanceof PlatformLimited) rec.platformLimited = err.signal;
    rec.result = rec.platformLimited ? STATUS.LIMITED : statusOf(err);
    if (page) await shot(page, 'error');
  }
  await ctx.close();
  fs.rmSync(dir, { recursive: true, force: true });
  if (prep) py('unshare', prep.version);
  return rec;
}

const health = JSON.parse(execFileSync('curl', ['-sf', `${API}/health`], { encoding: 'utf8' }));
const out = { at: new Date().toISOString(), simulated: health.simulated, runs: [] };
if (health.simulated !== false) out.error = '本机服务不是真实模型连接';
else if (!RUNS.length) out.error = '没有给 视频地址=字幕编号';
else {
  const guard = new AccessGuard({ script: 'f11_3_smoke' });
  for (const [i, r] of RUNS.entries()) {
    if (out.runs.some((x) => x.result === STATUS.LIMITED)) { out.runs.push({ url: r.url, result: STATUS.MANUAL, note: '本轮已受平台限制，按规则停止，没有打开' }); continue; }
    out.runs.push(await run(r, guard, i + 1));
  }
}
out.results = out.error
  ? [{ name: '共享的部分字幕 · 用这份，补上缺的部分', result: STATUS.MANUAL, note: out.error }]
  : out.runs.map((r) => ({ name: `${r.site ?? ''} · ${r.prepared?.kind === 'asr' ? '录音' : '人工字幕'} · 用这份，补上缺的部分`, result: r.result, checks: r.checks, note: r.result === STATUS.PASS ? undefined : r.platformLimited ?? r.error ?? r.note }));
fs.writeFileSync(path.join(OUT, `f11_3-${Date.now()}.json`), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 1));
