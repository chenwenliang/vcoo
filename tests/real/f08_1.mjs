// F08.1 真实网站 + 真实模型测试（手动运行；会调用测试账户配置的翻译服务并产生少量费用，记入 docs/m2/usage-ledger.md）。
// 依赖：scripts/dev.sh 的服务（API、处理程序为真实模型连接；网站）；测试账户 f07-real@example.com 已配置可用的翻译服务。
// 用测试专用浏览器资料（~/.vco-test-profile/m2）加载 apps/extension/dist：在真实 YouTube / X 页面点“开始翻译”，
// 检查字幕浮窗：出现、位置（播放器正下方）、暂停冻结、跳转后与数据库中该时刻的译文一致、1.5× 倍速、隐藏/显示、停止；全程录屏。
// 另：拆行选 2（DEC-009）前后对照。结果写入 docs/m2/F08.1/real/。用法：node tests/real/f08_1.mjs [样本名…]
import { chromium } from '@playwright/test';
import { AccessGuard, GuardStop, launchArgs, PlatformLimited, STATUS, statusOf } from './guard.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EXT_DIR = path.join(ROOT, 'apps/extension/dist');
const OUT = path.join(ROOT, 'docs/m2/F08.1/real');
const PROFILE = process.env.VCO_TEST_PROFILE ?? path.join(os.homedir(), '.vco-test-profile/m2');
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco';

// 领域与 F07.2 的样本不同，避免命中已保存字幕（命中时不建任务）
const SAMPLES = [
  { name: 'yt-ted', url: 'https://www.youtube.com/watch?v=RcGyVTAoXEU', domain: process.env.VCO_TED_DOMAIN ?? 'technology', seek: 120, compare: { video: 'RcGyVTAoXEU', target: 'zh-Hans', oldDomain: 'general' }, expect: 'TED（英语人工字幕 → 简体中文）：浮窗完整检查；拆行前后对照' },
  { name: 'yt-stanford', url: 'https://www.youtube.com/watch?v=6YnLB0XbTnI', domain: 'education', seek: 1800, stop: true, expect: '斯坦福课程（较长）：运行中跳转到 30 分钟处先翻新位置；停止任务' },
  { name: 'x-nasa', url: 'https://x.com/NASA/status/2107850292305818006', domain: process.env.VCO_X_DOMAIN ?? 'news', seek: 20, expect: 'X 创作者字幕：浮窗位置与对时' },
];
// 全屏、页面内换视频（真实网站）：需要新建任务才有浮窗（加载已保存字幕在 F09.1），所以用未用过的领域
SAMPLES.push(
  { name: 'yt-extra', flow: 'extra', url: 'https://www.youtube.com/watch?v=RcGyVTAoXEU', domain: 'news', expect: 'YouTube 全屏（播放器按钮）、页内点推荐视频换视频 → 浮窗隐藏，返回 → 重新显示' },
  { name: 'x-extra', flow: 'extra', url: 'https://x.com/NASA/status/2107850292305818006', domain: process.env.VCO_X_EXTRA_DOMAIN ?? 'gaming', expect: 'X 全屏（播放器按钮）' },
);
const only = process.argv.slice(2).length ? process.argv.slice(2) : ['yt-ted', 'x-nasa'];
// 访问规则（ISS-032）：经 guard.mjs 打开页面（上限、间隔、同一视频每天 1 次、平台限制即停）；结果为四种状态之一。
const guard = new AccessGuard({ script: 'f08_1' });
const ytOnly = SAMPLES.filter((s) => only.includes(s.name)).every((s) => !s.url.includes('x.com'));
const SMOKE = process.env.VCO_PREDELIVERY_SMOKE === '1' && ytOnly ? 'youtube' : null; // AutomationControlled 只在交付前 YouTube 冒烟（选 C）
fs.mkdirSync(path.join(OUT, 'video'), { recursive: true });

const sql = (q) => execFileSync('psql', [DB, '-At', '-F', '\t', '-c', q], { encoding: 'utf8' }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function openPanel(ctx, page) {
  await page.bringToFront();
  const sw = ctx.serviceWorkers()[0];
  const popupP = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('popup.html'), timeout: 10000 });
  await sw.evaluate(() => chrome.windows.create({ url: chrome.runtime.getURL('popup.html'), type: 'popup', width: 380, height: 760, focused: false }));
  const popup = await popupP;
  await popup.waitForLoadState();
  await popup.waitForFunction(() => !/正在识别/.test(document.body.innerText) && document.querySelector('.ext-body'), null, { timeout: 20000 }).catch(() => undefined);
  return popup;
}

// ---------------- 浮窗读取（closed shadow root，经开发者协议，仅测试用） ----------------

async function rootObject(cdp) {
  const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const find = (n) => {
    if (n.shadowRoots?.[0] && JSON.stringify(n.shadowRoots[0]).includes('"drag-handle"')) return n; // 浮窗外壳：封闭的内部有拖动把手（外壳不带固定属性，S2b）
    for (const c of [...(n.children ?? []), ...(n.shadowRoots ?? [])]) {
      const f = find(c);
      if (f) return f;
    }
    return null;
  };
  const host = find(root);
  if (!host?.shadowRoots?.[0]) return null;
  return (await cdp.send('DOM.resolveNode', { backendNodeId: host.shadowRoots[0].backendNodeId })).object.objectId ?? null;
}

async function overlay(cdp) {
  const id = await rootObject(cdp).catch(() => null);
  if (!id) return { present: false, visible: false };
  const { result } = await cdp.send('Runtime.callFunctionOn', {
    objectId: id,
    returnByValue: true,
    functionDeclaration: `function () {
      const q = (s) => this.querySelector(s); const box = q('.overlay'); const src = q('.source'); const tgt = q('.target'); const r = box.getBoundingClientRect();
      return { present: true, visible: !box.hidden, status: q('.drag-handle .status').textContent, source: src.hidden ? null : src.textContent, target: tgt.textContent,
        original: tgt.classList.contains('original'), marked: !!tgt.querySelector('mark:not([hidden])'), footer: q('.overlay-footer').textContent,
        rect: box.hidden ? null : { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
        connected: this.host.isConnected, parent: this.host.parentElement?.tagName ?? null,
        onTop: !box.hidden && document.elementsFromPoint(r.x + r.width / 2, r.y + r.height / 2)[0] === this.host };
    }`,
  });
  return result.value;
}

async function clickInOverlay(cdp, selectorJs) {
  const id = await rootObject(cdp);
  await cdp.send('Runtime.callFunctionOn', { objectId: id, functionDeclaration: `function () { ${selectorJs}.click(); }` });
}

async function waitFor(fn, pred, timeout) {
  const t0 = Date.now();
  let v = await fn();
  while (!pred(v) && Date.now() - t0 < timeout) {
    await sleep(500);
    v = await fn();
  }
  return { value: v, ok: pred(v), ms: Date.now() - t0 };
}

const playerRect = (page) =>
  page.evaluate(() => {
    const v = [...document.querySelectorAll('#movie_player video, article video')].find((x) => x.getBoundingClientRect().width > 0);
    const p = v?.closest('#movie_player, [data-testid="videoPlayer"]') ?? v;
    if (!p) return null;
    const r = p.getBoundingClientRect();
    return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height), vh: innerHeight };
  });

// 测试操作页面上可见的那个视频（X 页面中同一视频可能另有一个不可见的副本；浮窗跟随可见的播放器）
const videoOf = (page) => page.locator('#movie_player video, article video').filter({ visible: true }).first();

/** 数据库中该时刻（考虑偏移 0）的译文 */
function dbCueAt(version, ms) {
  const row = sql(`select coalesce(target_text,'') from translated_cues where version_id='${version}' and start_ms <= ${ms} and end_ms > ${ms} order by start_ms desc limit 1`);
  return row || null;
}

/** 浮窗显示与数据库一致（取两次时间之间，避免读取间隔中换句造成误判） */
async function checkSync(page, cdp, version) {
  const t1 = await videoOf(page).evaluate((v) => v.currentTime * 1000);
  const st = await overlay(cdp);
  const t2 = await videoOf(page).evaluate((v) => v.currentTime * 1000);
  const want = [dbCueAt(version, Math.round(t1)), dbCueAt(version, Math.round(t2))];
  const shown = st.marked ? st.target : st.original ? `（原文）${st.target}` : st.target;
  return { atMs: Math.round(t1), shown, db: want[0], match: st.marked ? want.includes(st.target) : want[0] === null, status: st.status, footer: st.footer };
}

async function startHere(page, s) {
  await guard.open(page, s.url);
  await sleep(7000);
  await videoOf(page).evaluate((v) => { v.muted = true; return v.play().catch(() => undefined); }).catch(() => undefined);
  await sleep(3000);
  const cdp = await ctx.newCDPSession(page);
  const popup = await openPanel(ctx, page);
  if (s.domain) await popup.selectOption('#domain', s.domain);
  if (s.domain === 'custom') await popup.fill('#custom-domain', process.env.VCO_CUSTOM_DOMAIN ?? 'space science');
  await popup.getByRole('button', { name: '开始翻译' }).click();
  const marked = await waitFor(() => overlay(cdp), (o) => o.marked, 120000);
  if (!marked.ok) marked.panel = (await popup.locator('.ext-body').innerText().catch(() => '')).replace(/\n+/g, ' | ');
  await popup.close().catch(() => undefined);
  return { cdp, marked };
}

async function extraFlow(s, page, rec, ok) {
  const { cdp, marked } = await startHere(page, s);
  ok('started', marked.ok, marked.ok ? marked.value.target?.slice(0, 60) : marked.panel);
  if (!marked.ok) return;
  // 全屏：点播放器自己的全屏按钮（真实用户手势）
  const fsBtn = s.url.includes('x.com') ? page.locator('article button[aria-label*="全屏"], article button[aria-label*="ull screen"]').first() : page.locator('.ytp-fullscreen-button');
  // X 未登录时底部有“继续前往 X”提示条挡住鼠标：先把鼠标移到视频上显示控制条，再直接点全屏按钮
  const box = await (s.url.includes('x.com') ? videoOf(page) : page.locator('#movie_player')).boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 3);
  await sleep(500);
  if (s.url.includes('x.com')) {
    // 浮窗贴在播放器底部时盖住了 X 的控制条（ISS-030）：像用户一样先把浮窗拖开
    const id = await rootObject(cdp);
    const { result } = await cdp.send('Runtime.callFunctionOn', { objectId: id, returnByValue: true, functionDeclaration: `function () { const r = this.querySelector('.drag-handle').getBoundingClientRect(); return { x: r.x + 20, y: r.y + r.height / 2 }; }` });
    await page.mouse.move(result.value.x, result.value.y);
    await page.mouse.down();
    await page.mouse.move(result.value.x + 400, result.value.y - 300, { steps: 6 });
    await page.mouse.up();
    rec.draggedTo = (await overlay(cdp)).rect;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 3);
    await sleep(500);
    // 仅测试：未登录时 X 底部提示条的装饰层盖住了全屏按钮，让它不接收点击（不改动 VCO，也不影响视频）
    const r = await fsBtn.boundingBox();
    const cx = r.x + r.width / 2;
    const cy = r.y + r.height / 2;
    rec.unblocked = await page.evaluate(([x, y]) => {
      const btn = [...document.querySelectorAll('article [aria-label="全屏"], article [aria-label*="ull screen"]')][0];
      const out = [];
      for (let i = 0, el = document.elementFromPoint(x, y); i < 10 && el && el !== btn && !btn.contains(el); i++, el = document.elementFromPoint(x, y)) {
        out.push(el.tagName);
        el.style.pointerEvents = 'none';
      }
      return out;
    }, [cx, cy]);
    await page.mouse.click(cx, cy);
  } else await fsBtn.click({ timeout: 10000, force: true });
  await sleep(2500);
  const fs = await page.evaluate(() => ({ el: document.fullscreenElement?.tagName ?? null, id: document.fullscreenElement?.id ?? '', testid: document.fullscreenElement?.getAttribute('data-testid') ?? '' }));
  const inFs = await overlay(cdp);
  rec.fullscreen = { element: fs, overlay: inFs };
  // 浮窗挂在全屏元素内（YouTube 让整个页面全屏，全屏元素就是 HTML）
  ok('fullscreenMounted', !!fs.el && inFs.visible && inFs.parent === fs.el, `${fs.el}#${fs.id}${fs.testid ? `[${fs.testid}]` : ''} · 浮窗父元素 ${inFs.parent}`);
  await page.screenshot({ path: path.join(OUT, `${s.name}-1-fullscreen.png`) });
  await page.evaluate(() => document.exitFullscreen().catch(() => undefined));
  await sleep(1500);
  const out = await overlay(cdp);
  ok('fullscreenExit', !!out.visible && out.parent === 'HTML', out.footer);
  if (s.url.includes('youtube.com')) {
    // 页内换视频：点右侧推荐（单页应用跳转，不重新载入页面）
    const link = page.locator('ytd-watch-next-secondary-results-renderer a[href*="/watch?v="]').filter({ visible: true }).first();
    const href = await link.getAttribute('href');
    await link.click();
    await page.waitForURL((u) => !u.href.includes('RcGyVTAoXEU'), { timeout: 15000 });
    await sleep(3000);
    const other = await overlay(cdp);
    ok('switchHides', other.present && !other.visible, `${href?.slice(0, 30)} · 同一页面（未重新载入）`);
    await page.screenshot({ path: path.join(OUT, `${s.name}-2-other-video.png`) });
    await page.goBack();
    await page.waitForURL((u) => u.href.includes('RcGyVTAoXEU'), { timeout: 15000 });
    const back = await waitFor(() => overlay(cdp), (o) => o.visible, 15000);
    ok('switchBackShows', back.ok, back.value.status);
    await page.screenshot({ path: path.join(OUT, `${s.name}-3-back.png`) });
  }
  const jobs = await sw.evaluate(async () => (await chrome.storage.session.get('jobs')).jobs ?? {});
  const key = s.url.includes('x.com') ? Object.keys(jobs).find((k) => k.startsWith('x:')) : 'youtube:RcGyVTAoXEU';
  rec.jobId = jobs[key] ?? null;
  if (rec.jobId) {
    await waitFor(async () => sql(`select status from jobs where id='${rec.jobId}'`), (x) => ['completed', 'partial', 'failed', 'cancelled'].includes(x), 300000);
    rec.status = sql(`select status from jobs where id='${rec.jobId}'`);
    const [calls, tin, tout] = sql(`select count(*), coalesce(sum(tokens_in),0), coalesce(sum(tokens_out),0) from usage_records where job_id='${rec.jobId}'`).split('\t').map(Number);
    Object.assign(rec, { calls, tokensIn: tin, tokensOut: tout });
  }
}

// Chrome 会沿用缓存的旧版插件后台代码（版本号不变时）：启动前清掉测试资料里的后台脚本缓存，保证运行的是刚构建的插件
fs.rmSync(path.join(PROFILE, 'Default', 'Service Worker'), { recursive: true, force: true });
const ctx = await chromium.launchPersistentContext(PROFILE, {
  channel: 'chromium',
  headless: false,
  locale: 'zh-CN',
  viewport: { width: 1280, height: 860 },
  recordVideo: { dir: path.join(OUT, 'video'), size: { width: 1280, height: 860 } },
  args: launchArgs(EXT_DIR, { smoke: SMOKE, extra: ['--autoplay-policy=no-user-gesture-required'] }),
});
const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
const health = JSON.parse(execFileSync('curl', ['-sf', 'http://127.0.0.1:8700/api/v1/health'], { encoding: 'utf8' }));
const results = [];
for (const s of SAMPLES) {
  if (only.length && !only.includes(s.name)) continue;
  const page = await ctx.newPage();
  const rec = { name: s.name, at: new Date().toISOString(), url: s.url, expect: s.expect, domain: s.domain, checks: {} };
  const ok = (k, v, note) => (rec.checks[k] = { ok: !!v, ...(note === undefined ? {} : { note }) });
  if (s.flow === 'extra') {
    try {
      await extraFlow(s, page, rec, ok);
    } catch (e) {
      rec.error = String(e).slice(0, 400);
      rec.result = statusOf(e);
    }
    rec.result ??= Object.values(rec.checks).every((c) => c.ok) ? STATUS.PASS : STATUS.FAIL;
    results.push(rec);
    console.log(JSON.stringify(rec));
    await page.close();
    continue;
  }
  try {
    await guard.open(page, s.url);
    await sleep(7000);
    if (s.url.includes('x.com')) {
      const v = page.locator('article video').first();
      await v.scrollIntoViewIfNeeded().catch(() => undefined);
      await v.evaluate((el) => { el.muted = true; return el.play().catch(() => undefined); }).catch(() => undefined);
      await sleep(4000);
    } else await videoOf(page).evaluate((v) => { v.muted = true; return v.play().catch(() => undefined); }).catch(() => undefined);
    const cdp = await ctx.newCDPSession(page);
    ok('noOverlayBeforeStart', !(await overlay(cdp)).present, 'DEC-002：开始前页面上没有浮窗');
    const popup = await openPanel(ctx, page);
    ok('realModeNoBanner', (await popup.locator('.sim-banner').count()) === 0, '真实连接时面板没有“模拟模式”提示条');
    const jobsBefore = await sw.evaluate(async () => (await chrome.storage.session.get('jobs')).jobs ?? {});
    if (s.domain) await popup.selectOption('#domain', s.domain);
    const t0 = Date.now();
    await popup.getByRole('button', { name: '开始翻译' }).click();
    const first = await waitFor(() => overlay(cdp), (o) => o.visible, 120000);
    rec.firstOverlayMs = first.ms;
    ok('overlayAppears', first.ok, first.value.status);
    if (!first.ok) {
      rec.panelOnFail = (await popup.locator('.ext-body').innerText().catch(() => '')).replace(/\n+/g, ' | ').slice(-400);
      await popup.screenshot({ path: path.join(OUT, `${s.name}-fail-panel.png`) }).catch(() => undefined);
      throw new Error('浮窗未出现');
    }
    await page.screenshot({ path: path.join(OUT, `${s.name}-1-first.png`) });
    const marked = await waitFor(() => overlay(cdp), (o) => o.marked, 180000);
    rec.firstTranslationMs = Date.now() - t0;
    ok('translationShown', marked.ok, marked.value.target?.slice(0, 80));
    const jobs = await sw.evaluate(async () => (await chrome.storage.session.get('jobs')).jobs ?? {});
    rec.jobId = Object.values(jobs).find((j) => !Object.values(jobsBefore).includes(j)) ?? null;
    rec.version = rec.jobId ? sql(`select version_id from jobs where id='${rec.jobId}'`) : null;
    // 位置：播放器正下方，或下方看不到时贴在播放器底部可见区域（Q2 选 1）
    const pr = await playerRect(page);
    const or = (await overlay(cdp)).rect;
    rec.position = { player: pr, overlay: or };
    const below = pr && or && Math.abs(or.y - (pr.y + pr.height + 8)) <= 3;
    const insideBottom = pr && or && or.y + or.height <= Math.min(pr.y + pr.height, pr.vh) && or.y >= pr.y;
    ok('positionQ2', below || insideBottom, below ? '播放器正下方' : insideBottom ? '贴在播放器底部可见区域' : '不符合');
    await page.screenshot({ path: path.join(OUT, `${s.name}-2-translated.png`) });
    // 暂停冻结
    await videoOf(page).evaluate((v) => v.pause());
    await sleep(800);
    const p1 = await overlay(cdp);
    await sleep(1500);
    const p2 = await overlay(cdp);
    ok('pauseFreezes', p1.footer.includes('已暂停') && p1.target === p2.target, p1.footer);
    rec.syncAtStart = await checkSync(page, cdp, rec.version);
    // 跳转：立即按新位置显示；运行中先翻新位置
    await videoOf(page).evaluate((v, t) => (v.currentTime = Math.min(t, (v.duration || t + 10) - 5)), s.seek);
    await sleep(1500);
    rec.syncAfterSeek = await checkSync(page, cdp, rec.version);
    rec.overlayAfterSeek = await overlay(cdp);
    rec.videosOnPage = await page.evaluate(() => [...document.querySelectorAll('article video')].map((v) => { const r = v.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height), t: Math.round(v.currentTime * 1000), paused: v.paused, connected: v.isConnected }; }));
    const after = await waitFor(() => overlay(cdp), (o) => o.marked, 90000);
    rec.seekTranslatedMs = after.ms;
    rec.syncAfterSeekTranslated = await checkSync(page, cdp, rec.version);
    ok('seekSync', rec.syncAfterSeekTranslated.match, `${rec.syncAfterSeekTranslated.atMs} ms`);
    rec.playback = sql(`select playback::text from jobs where id='${rec.jobId}'`);
    await page.screenshot({ path: path.join(OUT, `${s.name}-3-after-seek.png`) });
    // 1.5× 倍速
    await videoOf(page).evaluate((v) => { v.playbackRate = 1.5; v.muted = true; return v.play().catch(() => undefined); });
    await sleep(4000);
    rec.syncAt15 = await checkSync(page, cdp, rec.version);
    ok('rate15Sync', rec.syncAt15.match, rec.syncAt15.footer);
    await videoOf(page).evaluate((v) => { v.pause(); v.playbackRate = 1; });
    // 隐藏 → 面板显示字幕
    await clickInOverlay(cdp, `this.querySelectorAll('.icon-btn')[1]`);
    await sleep(500);
    const hidden = !(await overlay(cdp)).visible;
    await popup.close().catch(() => undefined);
    const p2p = await openPanel(ctx, page);
    await sleep(2000);
    rec.panelWhileHidden = (await p2p.locator('.ext-body').innerText()).replace(/\n+/g, ' | ');
    await p2p.screenshot({ path: path.join(OUT, `${s.name}-4a-panel-hidden.png`) });
    await p2p.getByRole('button', { name: '显示字幕' }).click({ timeout: 15000 });
    const shown = await waitFor(() => overlay(cdp), (o) => o.visible, 5000);
    ok('hideShow', hidden && shown.ok);
    await p2p.screenshot({ path: path.join(OUT, `${s.name}-4-panel.png`) });
    // 停止（仍在运行时）
    const status = sql(`select status from jobs where id='${rec.jobId}'`);
    if (s.stop && status === 'running') {
      await p2p.getByRole('button', { name: '停止任务' }).click();
      await p2p.getByRole('button', { name: '停止并保留字幕' }).click();
      const stopped = await waitFor(() => overlay(cdp), (o) => o.status === '已停止 · 已完成的字幕保留', 15000);
      ok('stopKeepsSubtitles', stopped.ok && sql(`select status from jobs where id='${rec.jobId}'`) === 'cancelled', stopped.value.status);
      await page.screenshot({ path: path.join(OUT, `${s.name}-5-stopped.png`) });
    } else if (s.stop) ok('stopKeepsSubtitles', false, `任务已是 ${status}，未能在运行中停止`);
    await p2p.close().catch(() => undefined);
    // 不停止的样本等它完成（拆行对照需要完整结果）
    if (!s.stop) await waitFor(async () => sql(`select status from jobs where id='${rec.jobId}'`), (x) => ['completed', 'partial', 'failed', 'cancelled'].includes(x), 300000);
    rec.status = sql(`select status from jobs where id='${rec.jobId}'`);
    rec.metadata = JSON.parse(sql(`select generation_metadata from subtitle_versions where id='${rec.version}'`) || '{}');
    const [calls, tin, tout, failed] = sql(`select count(*), coalesce(sum(tokens_in),0), coalesce(sum(tokens_out),0), count(*) filter (where outcome<>'ok') from usage_records where job_id='${rec.jobId}'`).split('\t').map(Number);
    Object.assign(rec, { calls, tokensIn: tin, tokensOut: tout, failedCalls: failed });
    // 拆行对照（DEC-009）：同一视频、同一目标语言，旧版本（规则拆行，提示版本 1）与新版本（模型按行，提示版本 2）
    if (s.compare && rec.version) {
      const old = sql(`select v.id from subtitle_versions v join videos d on d.id=v.video_id where d.platform_video_id='${s.compare.video}' and v.target_language='${s.compare.target}' and v.domain_id='${s.compare.oldDomain}' and v.status='complete' order by v.created_at limit 1`);
      const rows = sql(`select n.start_ms, replace(n.source_text, E'\\t',' '), replace(coalesce(o.target_text,''), E'\\t',' '), replace(n.target_text, E'\\t',' ') from translated_cues n left join translated_cues o on o.version_id='${old}' and o.cue_id=n.cue_id where n.version_id='${rec.version}' order by n.start_ms`)
        .split('\n').filter(Boolean).map((l) => l.split('\t'));
      // 只列跨行句子中的行（前一行或本行不以句末标点结束）
      const term = /[.!?。！？…]["'”’)\]]*$/;
      const multi = rows.filter((r, i) => !term.test(r[1]) || (i > 0 && !term.test(rows[i - 1][1])));
      rec.lineCompare = { oldVersion: old, rows: multi.slice(0, 40) };
    }
  } catch (e) {
    rec.error = String(e).slice(0, 400);
    rec.result = statusOf(e);
  }
  rec.result ??= Object.values(rec.checks).every((c) => c.ok) ? STATUS.PASS : STATUS.FAIL;
  results.push(rec);
  console.log(JSON.stringify({ ...rec, lineCompare: rec.lineCompare ? `${rec.lineCompare.rows.length} rows` : undefined }));
  await page.close();
}
const prev = fs.existsSync(path.join(OUT, 'results.json')) ? JSON.parse(fs.readFileSync(path.join(OUT, 'results.json'), 'utf8')).results : [];
// 每次运行追加记录（不覆盖之前的结果，失败的尝试也保留）
const merged = [...prev, ...results];
fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({ at: new Date().toISOString(), environment: { simulated: health.simulated, note: '真实网站 + 真实模型（健康检查 simulated=false）' }, results: merged }, null, 2));
const ms = (v) => {
  const s = Math.floor(Number(v) / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};
let md = '# F08.1 拆行对照（DEC-009）\n\n自动生成（tests/real/f08_1.mjs）。同一视频、同一目标语言：旧 = F07.2 规则拆行（提示版本 1，领域：通用），新 = 模型按行返回（提示版本 2，领域见下）。只列跨行句子中的行。两次翻译领域不同，个别用词差异来自翻译本身。\n';
for (const r of merged.filter((x) => x.lineCompare && x.lineCompare.rows.length)) {
  md += `\n## ${r.name}\n\n新版本领域：${r.domain ?? ''} · 退回规则拆行次数：${r.metadata?.line_split_fallbacks ?? '—'}\n\n| 时间 | 原文（行） | 旧：规则拆行 | 新：模型按行 |\n| --- | --- | --- | --- |\n`;
  for (const [t, src, o, n] of r.lineCompare.rows) md += `| ${ms(t)} | ${src.replace(/\|/g, '\\|')} | ${o.replace(/\|/g, '\\|')} | ${n.replace(/\|/g, '\\|')} |\n`;
}
fs.writeFileSync(path.join(OUT, 'line-split-compare.md'), md);
console.log('saved', OUT);
await ctx.close();
