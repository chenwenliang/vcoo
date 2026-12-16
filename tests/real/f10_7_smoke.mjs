// F10.7-v2 真实网站冒烟（交付前一次，手动运行；真实识别与翻译，会产生少量费用）：资料库“在原站接着生成”打开后自动开始。
//   node tests/real/f10_7_smoke.mjs --yt <资料库条目编号> --x <资料库条目编号>
// 每个条目是测试账户已有的一份部分字幕（以前测试留下的）。每个视频只由插件打开一次（经 guard.mjs 记数、间隔与平台限制）：
// ① 网站（本机开发服务 8710，测试账户）打开这份字幕的详情 → “在原站接着生成” → “打开并开始”；
// ② 插件自己打开原视频：加载这份字幕、跳到第一段缺口，录音视频等播放（10 秒没播放提示点一下播放，脚本这时代为点播放）后自动开始，
//    不打开面板；浮窗底部写“正在接着生成…”；
// ③ 后台核对：新任务为“补齐”（fill_gaps）、在同一份字幕上；看约 40 秒后新增了字幕；之后由脚本停止任务。
// AutomationControlled 只用于 YouTube 冒烟（用户 2026-10-10 选 C）；X 不用。被平台限制时停止本轮，记为“受平台限制·未测”，不重试。
// 结果写入 docs/m3/F10.7/evidence/real/smoke.json。
import { chromium } from '@playwright/test';
import { AccessGuard, GuardStop, launchArgs, PlatformLimited, STATUS, statusOf } from './guard.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EXT_DIR = path.join(ROOT, 'apps/extension/dist');
const OUT = path.join(ROOT, process.env.VCO_OUT ?? 'docs/m3/F10.7/evidence/real');
const PROFILE = process.env.VCO_TEST_PROFILE ?? path.join(os.homedir(), '.vco-test-profile/m2');
const SITE = 'http://127.0.0.1:8710';
const API = 'http://127.0.0.1:8700';
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco';
const EMAIL = 'f07-real@example.com';
fs.mkdirSync(OUT, { recursive: true });
const sql = (q) => execFileSync('psql', [DB, '-At', '-F', '\t', '-c', q], { encoding: 'utf8' }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const owner = `(select id from users where email='${EMAIL}')`;

const args = process.argv.slice(2);
const items = [];
for (let i = 0; i < args.length; i += 2) if (/^--(yt|x)$/.test(args[i])) items.push({ site: args[i] === '--yt' ? 'youtube' : 'x', item: args[i + 1] });

async function overlay(cdp) {
  const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const find = (n) => {
    if (n.shadowRoots?.[0] && JSON.stringify(n.shadowRoots[0]).includes('"drag-handle"')) return n;
    for (const c of [...(n.children ?? []), ...(n.shadowRoots ?? [])]) { const f = find(c); if (f) return f; }
    return null;
  };
  const host = find(root);
  if (!host?.shadowRoots?.[0]) return { present: false, foot: '' };
  const id = (await cdp.send('DOM.resolveNode', { backendNodeId: host.shadowRoots[0].backendNodeId })).object.objectId;
  const { result } = await cdp.send('Runtime.callFunctionOn', { objectId: id, returnByValue: true, functionDeclaration: `function () {
    const q = (s) => this.querySelector(s);
    return { present: true, visible: !q('.overlay').hidden, status: q('.drag-handle .status').textContent, foot: q('.overlay-footer span').textContent };
  }` });
  return result.value;
}
async function waitFor(fn, pred, ms) { const t0 = Date.now(); let v = await fn(); while (!pred(v) && Date.now() - t0 < ms) { await sleep(500); v = await fn(); } return { ok: pred(v), value: v }; }

async function siteLogin(page) {
  await page.goto(`${SITE}/library`);
  await sleep(3000); // 已登录时停在资料库；没登录时网站转到登录页
  if (!page.url().includes('/login')) return;
  await page.fill('#email', EMAIL);
  await page.click('#login-form button[type=submit]');
  await page.waitForSelector('#otp');
  await sleep(1500);
  const r = await (await fetch(`${API}/api/v1/dev/outbox?email=${encodeURIComponent(EMAIL)}`)).json();
  const code = (r.items[0]?.body ?? '').match(/(?<!\d)(\d{6})(?!\d)/)?.[1];
  await page.fill('#otp', code);
  await page.click('#login-form button[type=submit]');
  await page.waitForURL((u) => u.pathname === '/library', { timeout: 15000 });
}

const VIDEO = { youtube: '#movie_player video', x: '[data-testid="videoPlayer"] video' };
const cancelJob = (j) => execFileSync(path.join(ROOT, 'services/backend/.venv/bin/python'), ['-c', `from vco.db import session_scope\nfrom vco.app.jobs import cancel_job\nfrom sqlalchemy import text\nwith session_scope() as db:\n    cancel_job(db, db.execute(text("select id from users where email='${EMAIL}'")).scalar(), '${j}')`], { cwd: path.join(ROOT, 'services/backend') });

const out = { at: new Date().toISOString(), environment: '真实：本机开发服务（8700 / 8710，simulated:false）+ 测试账户真实模型 + 真实 YouTube / X 页面（测试浏览器资料）', results: [] };
const guard = new AccessGuard({ script: 'f10_7_smoke' });

for (const { site, item } of items) {
  const rec = { site, item, checks: {}, notes: [] };
  out.results.push(rec);
  const check = (name, ok, note = '') => { rec.checks[name] = { ok: !!ok, note: String(note) }; console.log(ok ? 'PASS' : 'FAIL', site, name, note); };
  const [ver, url] = sql(`select s.id, v.canonical_url from library_items li join subtitle_versions s on s.id = li.subtitle_version_id join videos v on v.id = li.video_id where li.id='${item}' and li.owner_id=${owner}`).split('\t');
  rec.version = ver;
  rec.url = url;
  const ctx = await chromium.launchPersistentContext(PROFILE, { channel: 'chromium', headless: false, locale: 'zh-CN', viewport: { width: 1280, height: 860 }, args: launchArgs(EXT_DIR, site === 'youtube' ? { smoke: 'youtube' } : {}) });
  let job = null;
  try {
    const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
    await sw.evaluate(() => chrome.storage.session.remove(['jobs', 'saved', 'overlayHidden', 'autoTabs']));
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    await siteLogin(page);
    await page.goto(`${SITE}/library/${item}`);
    await page.click('[data-continue]', { timeout: 15000 });
    await page.waitForSelector('dialog[open] [data-cont-go]:not([disabled])', { timeout: 15000 });
    rec.dialog = await page.locator('dialog[open]').innerText();
    await page.screenshot({ path: path.join(OUT, `${site}-01-dialog.png`) });
    const prev = sql(`select coalesce(max(created_at)::text,'') from jobs where owner_id=${owner}`);
    const cues0 = Number(sql(`select count(*) from translated_cues where version_id='${ver}' and finalized and target_text <> ''`));
    await guard.before(url); // 插件自己打开这个视频：先经访问规则记数、等间隔
    // 插件新开的标签页刚出现时地址可能还是空白：先等出现，再等它导航到视频（2026-10-15 第 1 次运行按地址过滤，等不到而超时）
    const opened = ctx.waitForEvent('page', { timeout: 20000 });
    await page.click('dialog[open] [data-cont-go]');
    const tab = await opened;
    await tab.waitForURL(/youtube\.com|x\.com/, { timeout: 30000 });
    await tab.waitForLoadState('domcontentloaded');
    await sleep(3000);
    await guard.check(tab, site);
    check('网站提示“已在新标签打开原视频”', (await page.locator('#toast').innerText().catch(() => '')).includes('已在新标签打开原视频'));
    check('插件打开的是这个视频，并带回看参数', tab.url().startsWith(url.split('#')[0]) || tab.url().includes('vco='), tab.url());
    const cdp = await ctx.newCDPSession(tab);
    // 等自动开始：录音视频没自动播放时 10 秒后提示点一下播放，这时代为点播放
    const first = await waitFor(() => overlay(cdp), (o) => /正在接着生成|请点一下播放|正在等视频开始播放|没能|录不到|已被作者修改|已经完整|正在生成中/.test(o.foot ?? ''), 45000);
    rec.notes.push(`浮窗底注：${first.value.foot}`);
    if (/正在等视频开始播放|请点一下播放/.test(first.value.foot)) {
      const prompt = await waitFor(() => overlay(cdp), (o) => /请点一下播放|正在接着生成/.test(o.foot ?? ''), 20000);
      rec.notes.push(`等播放后底注：${prompt.value.foot}`);
      if (/请点一下播放/.test(prompt.value.foot)) {
        await tab.screenshot({ path: path.join(OUT, `${site}-02-click-play.png`) });
        await tab.evaluate((sel) => (document.querySelector(sel) ?? document.querySelector('video'))?.play(), VIDEO[site]);
      }
    }
    const started = await waitFor(() => overlay(cdp), (o) => /正在接着生成/.test(o.foot ?? ''), 30000);
    check('不用打开面板，浮窗底部写“正在接着生成…”', started.ok, started.value.foot);
    await tab.screenshot({ path: path.join(OUT, `${site}-03-started.png`) });
    const j = await waitFor(async () => sql(`select id || '|' || mode || '|' || coalesce(version_id,'') from jobs where owner_id=${owner} and created_at > '${prev || '1970-01-01'}' order by created_at desc limit 1`), (s) => !!s, 20000);
    job = j.value ? j.value.split('|')[0] : null;
    rec.job = job;
    check('新任务为“补齐”，在同一份字幕上', j.ok && j.value.endsWith(`|fill_gaps|${ver}`), j.value);
    await tab.evaluate((sel) => (document.querySelector(sel) ?? document.querySelector('video'))?.play(), VIDEO[site]).catch(() => undefined);
    await sleep(40000);
    const cues1 = Number(sql(`select count(*) from translated_cues where version_id='${ver}' and finalized and target_text <> ''`));
    rec.cues = { before: cues0, after: cues1 };
    check('看约 40 秒后新增了字幕（同一份）', cues1 > cues0, `${cues0} → ${cues1}`);
    await tab.screenshot({ path: path.join(OUT, `${site}-04-after.png`) });
    rec.usage = sql(`select operation || ':' || count(*) from usage_records where job_id='${job}' group by operation`).split('\n').filter(Boolean);
  } catch (e) {
    if (e instanceof PlatformLimited) rec.platformLimited = e.message;
    else if (e instanceof GuardStop) rec.guardStop = e.message;
    else rec.error = String(e?.stack ?? e);
    console.log('ERROR', site, rec.platformLimited ?? rec.guardStop ?? rec.error);
  } finally {
    if (job && /^(created|probing|awaiting_capture|running|waiting_input|blocked_configuration)$/.test(sql(`select status from jobs where id='${job}'`))) {
      cancelJob(job);
      rec.cancelled_by_script = true;
    }
    await ctx.close();
  }
  rec.result = rec.platformLimited ? STATUS.LIMITED : rec.guardStop ? STATUS.MANUAL : rec.error ? statusOf(new Error(rec.error)) : Object.values(rec.checks).every((c) => c.ok) ? STATUS.PASS : STATUS.FAIL;
}

fs.writeFileSync(path.join(OUT, 'smoke.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out.results.map((r) => ({ site: r.site, result: r.result, checks: r.checks, notes: r.notes })), null, 1));
