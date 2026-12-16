// M3.9 真实网站闭环冒烟（PLAN-005-v4-M3.9 第二节；手动运行，会真实调用测试账户的识别 / 翻译，花少量钱）：
//   node tests/real/m3_9_smoke.mjs "<视频地址>|complete|<目标语言>" "<视频地址>|partial|<目标语言>" ...
// complete = 完整字幕闭环（有人工字幕的视频）；partial = 部分字幕闭环（没有字幕的视频，所有者看到够共享门槛就停）。
// 每个视频在原站只打开一次（同一页面换账户）；网站上的步骤用所有者自己的网站会话调用本机网站接口（8700，不访问平台），
// 资料库与详情另截网站页面图：
//   ① 所有者（新建测试账户，复制 f07-real 的模型配置）在原站生成 → ② 资料库（覆盖情况、搜索）→ 详情（时间线、用量与参考花费）→ 改一句译文 → 导出 TXT / SRT
//   → 开启共享 → ③ 对方（新建测试账户，复制 f07-real 的模型配置）在面板：完整 → 加载、浮窗显示改后的译文；
//   部分 → “用这份，补上缺的部分”，只补缺的部分 → ④ 所有者撤销 → 第三个账户面板找不到，对方照常
//   → ⑤ 所有者删除 → 转为平台公共字幕，对方照常。
// 同一份字幕在资料库、详情、时间线、导出、共享门槛、面板中的覆盖情况逐项比对（M3.9-3）。
// 被平台限制时停止，记为“受平台限制·未测”，不重试。
// 共用部分在 helpers.mjs（A7）；面板文字从语言包读。VCO_DRYRUN=1：在独立测试服务（模拟模型）与本机 YouTube 测试页上试跑脚本，结果标“模拟·脚本试跑”。
// 脚本自身出错（找不到元素、超时等）记“需人工验证 · 脚本出错”，不当作产品失败（M4.3 核查 S11）。
import { chromium } from '@playwright/test';
import { AccessGuard, GuardStop, launchArgs, PlatformLimited, STATUS } from './guard.mjs';
import { routeDryYoutube } from './dryrun.mjs';
import * as H from './helpers.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { DRY, ENV, ROOT, T, Tprefix, sql, sleep, uid, overlay, openPanel, loginAs, siteSession, VIDEO, play } = H;
// 结果目录必须指定（M4.3 格子 1 漏设 m2_9 的、覆盖了 M2.9 的截图；独立审查低 6）
if (!process.env.VCO_OUT) { console.error('请设置 VCO_OUT（结果目录），例如 VCO_OUT=docs/m4/M4.3/evidence/real'); process.exit(2); }
const OUT = path.resolve(ROOT, process.env.VCO_OUT);
const PROFILE = process.env.VCO_TEST_PROFILE ?? path.join(os.homedir(), '.vco-test-profile/m2');
const SOURCE = process.env.VCO_TEST_EMAIL ?? 'f07-real@example.com'; // 模型配置从这个测试账户复制（密钥重新加密，不打印）
const PLATFORM = 'usr_platform'; // vco/app/deletion.py PLATFORM_USER_ID
const MAX_GEN_MS = Number(process.env.VCO_MAX_GEN_MS ?? 15 * 60_000); // 2026-10-16 第 7 轮 7 分半视频 10 分钟只播到 06:08（广告或等字幕） // 所有者生成最多等多久
const MAX_OWNER_PARTIAL_MS = Number(process.env.VCO_MAX_OWNER_PARTIAL_MS ?? 6 * 60_000); // 部分字幕：最多看多久仍不够共享门槛就停
const MAX_FILL_MS = Number(process.env.VCO_MAX_FILL_MS ?? 4 * 60_000); // 对方补缺的部分最多播多久
const MARK = '【M3.9 已改】';
const TERMINAL = ['completed', 'partial', 'failed', 'cancelled'];
const RUNS = process.argv.slice(2).map((a) => { const [url, kind, target] = a.split('|'); return { url, kind, target: target || 'zh-Hans' }; });
fs.mkdirSync(OUT, { recursive: true });
const py = (...args) => JSON.parse(H.pyRun([path.join(ROOT, 'tests/real/f11_3_prepare.py'), ...args]).trim().split('\n').pop());
const cancelJob = H.cancelJob;
const waitFor = (fn, pred, ms) => H.waitFor(fn, pred, ms, 500);
const cues = (ver) => Number(sql(`select count(*) from translated_cues where version_id='${ver}' and finalized and target_text<>''`) || 0);
const content = (ver) => sql(`select md5(coalesce(string_agg(cue_id || ':' || target_text, '|' order by cue_id), '')) from translated_cues where version_id='${ver}' and finalized`); // 内容指纹（审查低 6）
const usageCount = (email) => Number(sql(`select count(*) from usage_records where owner_id=${uid(email)}`) || 0);
const jobStatus = (j) => sql(`select status from jobs where id='${j}'`);
const covKey = (c) => (c ? JSON.stringify({ complete: c.complete, processed_ms: c.processed_ms, percent: c.percent, gaps: c.gaps }) : 'null');

const videoSel = (site) => VIDEO[site];
const media = (page, site, fn, arg) => page.evaluate(([sel, f, a]) => { const v = document.querySelector(sel) ?? document.querySelector('video'); return v ? new Function('v', 'a', f)(v, a) : null; }, [videoSel(site), fn, arg]);
const copyProfile = () => H.copyProfile(PROFILE, 'vco-e2e-m39-');

async function run({ url, kind, target }, guard, n) {
  const site = url.includes('x.com') ? 'x' : 'youtube';
  const partial = kind === 'partial';
  const rec = { site, url, kind, target, at: new Date().toISOString(), environment: DRY ? `${ENV.name}（测试服务 + 模拟模型 + 本机 YouTube 测试页）` : `真实网站 + 真实服务（所有者与对方测试账户（模型配置复制自 ${SOURCE}）真实识别 / 翻译；网站步骤调用本机网站接口）`, checks: {}, steps: {} };
  const ok = (k, v, note) => (rec.checks[k] = { ok: !!v, ...(note === undefined ? {} : { note }) });
  const tag = `${site}-${kind}-${Date.now().toString(36)}`;
  const shot = (page, name) => page.screenshot({ path: path.join(OUT, `${tag}-${name}.png`) }).catch(() => undefined);
  const dir = copyProfile();
  const ctx = await chromium.launchPersistentContext(dir, { channel: 'chromium', headless: false, locale: 'zh-CN', viewport: { width: 1280, height: 860 }, args: launchArgs(ENV.ext, { smoke: site === 'youtube' && !DRY ? 'youtube' : null }) });
  let page = null;
  let popup = null;
  let ownerJob = null;
  let recipientJob = null;
  const OWNER = `m39-owner+${Date.now().toString(36)}@example.com`; // 所有者：新建测试账户（f07-real 一小时只能要 5 次验证码）
  const RECIPIENT = `m39-recipient+${Date.now().toString(36)}@example.com`;
  const THIRD = `m39-third+${Date.now().toString(36)}@example.com`;
  try {
    if (DRY) await routeDryYoutube(ctx);
    const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
    // ---------- ① 所有者在原站生成 ----------
    await loginAs(ctx, sw, OWNER);
    rec.ownerProfiles = py('clone-profiles', SOURCE, OWNER);
    const owner = await siteSession(ctx);
    page = await ctx.newPage();
    await guard.open(page, url);
    await sleep(7000);
    await guard.check(page, site);
    if (site === 'x') await page.locator(videoSel(site)).first().click({ timeout: 15000 }).catch(() => undefined);
    await media(page, site, 'v.currentTime = 0; return true');
    await play(page, site);
    await sleep(3000);
    popup = await openPanel(ctx, sw, page, 760);
    ok('ownerRealMode', DRY || (await popup.locator('.sim-banner').count()) === 0, DRY ? '试跑：模拟模式，不检查' : '真实连接时面板没有“模拟模式”提示条');
    if (target !== 'zh-Hans') await popup.selectOption('#target-language', target).catch(() => undefined);
    let start = popup.getByRole('button', { name: T('popup.start'), exact: true });
    // 这个视频上已有别人共享的字幕时（例如平台公共字幕），面板先给“加载共享字幕”，所有者选“自己从头生成”；
    // 按实际代码（popup-video.tsx）这一下只弹出确认，要再点“生成新的一份”才开始（M4.3 核查 S7）
    const fresh = popup.getByRole('button', { name: T('popup.shared.useOwn'), exact: true });
    if (await fresh.waitFor({ timeout: 8000 }).then(() => true, () => false)) {
      rec.ownerSawShared = true;
      await fresh.click();
      start = popup.getByRole('button', { name: T('popup.saved.regenConfirm'), exact: true });
    }
    if (!(await start.waitFor({ timeout: 30000 }).then(() => true, () => false))) {
      const text = (await popup.locator('.ext-body').innerText().catch(() => '')).replace(/\n+/g, ' | ');
      await popup.screenshot({ path: path.join(OUT, `${tag}-0-owner-panel.png`) });
      if (text.includes(T('popup.unrecognized')) || text.includes(T('popup.noVideo'))) rec.noVideo = `面板没有认出视频：${text.slice(0, 120)}`;
      throw new H.ProductError(`所有者面板没有“${T('popup.start')}”：${text.slice(0, 200)}`);
    }
    await start.click();
    ownerJob = (await waitFor(() => sql(`select id from jobs where owner_id=${uid(OWNER)} and created_at > now() - interval '1 minute' order by created_at desc limit 1`), (x) => !!x, 15000)).value;
    if (!ownerJob) throw new H.ProductError('所有者没有创建任务');
    await popup.close().catch(() => undefined);
    popup = null;
    await page.bringToFront();
    const ver = sql(`select version_id from jobs where id='${ownerJob}'`);
    const item = (await waitFor(() => sql(`select id from library_items where owner_id=${uid(OWNER)} and subtitle_version_id='${ver}'`), (x) => !!x, 15000)).value;
    rec.version = ver;
    rec.ownerPath = sql(`select t.source_type from subtitle_versions v join source_tracks t on t.id = v.source_track_id where v.id='${ver}'`) === 'human_caption' ? '人工字幕' : '视频声音';
    rec.item = item;
    const t0 = Date.now();
    let st = '';
    while (Date.now() - t0 < (partial ? MAX_OWNER_PARTIAL_MS : MAX_GEN_MS)) {
      st = jobStatus(ownerJob);
      if (TERMINAL.includes(st)) break;
      if (partial && cues(ver) > 0) {
        // 部分字幕：够共享门槛（后台 share_block 为空）且至少看了 2 分钟就停
        const e = await owner.call('GET', `/library/${item}`);
        if (e.status === 200 && e.body.share_block === null && Date.now() - t0 > 120_000) break;
      }
      await play(page, site).catch(() => undefined);
      await sleep(3000);
    }
    if (!TERMINAL.includes(jobStatus(ownerJob))) {
      cancelJob(OWNER, ownerJob);
      rec.ownerStoppedByScript = true;
      st = (await waitFor(() => jobStatus(ownerJob), (s) => TERMINAL.includes(s), 120_000)).value;
    }
    await media(page, site, 'v.pause(); return true');
    rec.ownerJob = { id: ownerJob, status: st, seconds: Math.round((Date.now() - t0) / 1000), cues: cues(ver), path: rec.ownerPath };
    await shot(page, '1-owner-done');
    ok('ownerGenerated', cues(ver) > 0 && (partial ? sql(`select status from subtitle_versions where id='${ver}'`) === 'partial' : sql(`select status from subtitle_versions where id='${ver}'`) === 'complete'), `任务 ${st}，字幕 ${sql(`select status from subtitle_versions where id='${ver}'`)}，译文 ${cues(ver)} 句，用时 ${rec.ownerJob.seconds} 秒（${rec.ownerPath}）`);
    if (!cues(ver)) throw new H.ProductError(`所有者没有生成出译文（任务 ${st}）`);
    // 仅试跑（测试库）：模拟生成的字幕按产品规则不能共享（share_block=simulated，用量也不显示），与浏览器测试 f11_3.spec.ts 相同，
    // 去掉这份的“模拟生成”标记，才能把后面的共享步骤走一遍；真实运行不做
    if (DRY) { sql(`update subtitle_versions set generation_metadata = generation_metadata - 'simulated' where id='${ver}'`); rec.dryUnmarkedSimulated = true; }

    // ---------- ② 网站：资料库 → 详情 → 改一句 → 导出 → 共享 ----------
    const lib = await owner.call('GET', '/library');
    const entry = lib.body.items.flatMap((g) => g.versions).find((v) => v.id === item);
    ok('libraryCard', !!entry && entry.origin === 'mine', entry ? `覆盖：${entry.coverage.label} ${entry.coverage.percent ?? ''}` : '资料库没有这一项');
    const detail = await owner.call('GET', `/library/${item}`);
    const d = detail.body;
    ok('detailSameCoverage', detail.status === 200 && covKey(d.coverage) === covKey(entry?.coverage), `资料库 ${covKey(entry?.coverage)} / 详情 ${covKey(d.coverage)}`);
    ok('usageShown', d.usage?.state === 'detail' && d.usage.runs >= 1 && d.usage.usd_total !== null, `用量：${d.usage?.state}，${d.usage?.runs} 次，约 ${d.usage?.usd_total} 美元`);
    const tl = await owner.call('GET', `/library/${item}/timeline?limit=500`);
    const lines = tl.body.lines;
    const gapLines = lines.filter((l) => l.kind === 'gap').map((l) => [l.start_ms, l.end_ms]);
    ok('timelineGapsMatch', JSON.stringify(gapLines) === JSON.stringify(d.coverage.gaps), `时间线缺口 ${JSON.stringify(gapLines)} / 覆盖缺口 ${JSON.stringify(d.coverage.gaps)}`);
    const cueLines = lines.filter((l) => l.kind === 'cue' && l.target_text);
    // 搜索：用一句译文里的几个字
    const pick = cueLines[Math.min(2, cueLines.length - 1)];
    const word = (pick.target_text.match(/[^\s\p{P}]{2,4}/u) ?? [pick.target_text.slice(0, 4)])[0]; // 不跨标点（2026-10-16 X 那次去掉逗号拼出了原文里没有的词）
    const search = await owner.call('GET', `/library?q=${encodeURIComponent(word)}`);
    ok('search', search.body.items.some((g) => g.versions.some((v) => v.id === item)), `搜索“${word}”`);
    // 改一句译文（选靠前的一句，部分字幕时在已有部分里）
    const edit = cueLines[Math.min(1, cueLines.length - 1)];
    const editedText = `${MARK}${edit.target_text}`;
    const put = await owner.call('PUT', `/library/${item}/sentences/${edit.cue_id}`, { target_text: editedText });
    ok('editTranslation', put.status === 200 && put.body.line?.edited && put.body.line.target_text === editedText, `第 ${edit.cue_id} 句（${Math.round(edit.start_ms / 1000)} 秒）`);
    rec.edited = { cue_id: edit.cue_id, start_ms: edit.start_ms };
    // 导出
    const after = (await owner.call('GET', `/library/${item}`)).body;
    for (const fmt of ['txt', 'srt']) {
      const ex = await owner.call('GET', `/library/${item}/export?format=${fmt}&lang=zh`);
      fs.writeFileSync(path.join(OUT, `${tag}-export.${fmt}`), ex.body?.content ?? '');
      const named = /\.partial\./.test(ex.body?.file_name ?? '') === partial;
      ok(`export_${fmt}`, ex.status === 200 && ex.body.content.includes(MARK) && named && covKey(ex.body.coverage) === covKey(after.coverage), `${ex.body?.file_name}；含改后的译文 ${ex.body?.content.includes(MARK)}；覆盖与详情一致 ${covKey(ex.body?.coverage) === covKey(after.coverage)}`);
    }
    // 网站页面截图（所有者的网站会话）
    const web = await ctx.newPage();
    await web.goto(`${ENV.site}/library`);
    await web.waitForTimeout(3000);
    await web.screenshot({ path: path.join(OUT, `${tag}-2-library.png`) });
    await web.goto(`${ENV.site}/library/${item}`);
    await web.waitForTimeout(3000);
    await web.screenshot({ path: path.join(OUT, `${tag}-3-detail.png`), fullPage: true });
    // 共享（部分字幕先看门槛）
    ok('shareThreshold', after.share_block === null, `share_block=${after.share_block}（门槛 ${after.share_min_ms / 1000} 秒或 ${after.share_min_percent}%）；已有 ${after.coverage.processed_ms / 1000} 秒 / ${after.coverage.percent ?? '-'}%`);
    const sh = await owner.call('PUT', `/library/${item}/sharing`, { enabled: true });
    ok('shared', sh.status === 200 && sh.body.entry.sharing_enabled, `共享 ${sh.status}`);
    if (!(sh.status === 200 && sh.body.entry.sharing_enabled)) throw new H.ProductError('开启共享失败，后面的步骤无法进行');
    const sharedCov = sh.body.entry.coverage;
    rec.ownerCoverage = sharedCov;
    await web.close();

    // ---------- ③ 对方在原站使用 ----------
    await loginAs(ctx, sw, RECIPIENT);
    rec.profiles = py('clone-profiles', SOURCE, RECIPIENT);
    const ownerCuesBefore = cues(ver);
    const ownerContentBefore = content(ver);
    const usageBefore = usageCount(RECIPIENT);
    const jobsBefore = Number(sql(`select count(*) from jobs where owner_id=${uid(RECIPIENT)}`) || 0);
    const FOUND_SHARED = new RegExp(`${Tprefix('popup.shared.foundComplete').slice(0, 6)}|${Tprefix('popup.shared.foundPartial').slice(0, 6)}`); // 都以“找到别人共享的”开头
    const fillFrom = Math.max(0, (sharedCov.gaps[0]?.[0] ?? sharedCov.processed_ms) - 2000); // 从第一个缺口前 2 秒接着播
    if (partial) await media(page, site, 'v.pause(); v.currentTime = a; return true', fillFrom / 1000);
    popup = await openPanel(ctx, sw, page, 760);
    if (target !== 'zh-Hans') await popup.selectOption('#target-language', target).catch(() => undefined);
    let found = await popup.getByText(FOUND_SHARED).waitFor({ timeout: 30000 }).then(() => true, () => false);
    if (!found && (await popup.getByText(T('popup.noVideo')).isVisible().catch(() => false))) {
      // 2026-10-16 X 部分字幕那次：页面上有视频，面板却说没有视频。记下插件识别结果与页面上的视频，再像用户那样点播放、重开面板一次
      const tabId = await sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id ?? null, page.url());
      rec.noVideo = {
        detect: tabId === null ? 'no-tab' : await sw.evaluate((id) => chrome.tabs.sendMessage(id, { type: 'vco.detect' }).catch((e) => String(e)), tabId),
        page: await page.evaluate(() => ({ url: location.href, articleVideos: document.querySelectorAll('article video').length, videos: [...document.querySelectorAll('video')].map((v) => ({ inArticle: !!v.closest('article'), paused: v.paused, t: v.currentTime, poster: (v.getAttribute('poster') ?? '').slice(0, 80) })) })),
        activeTab: await sw.evaluate(async () => (await chrome.tabs.query({ active: true })).map((t) => t.url)),
        // 插件后台此刻认为的“当前标签页”（tabOf 的取法）与视频页是不是同一个（ISS-081 排查）
        panelTab: await sw.evaluate(async (id) => { const [t] = await chrome.tabs.query({ active: true, currentWindow: true }); return { id: t?.id ?? null, url: t?.url ?? null, isVideoTab: t?.id === id }; }, tabId),
      };
      await popup.screenshot({ path: path.join(OUT, `${tag}-4a-novideo.png`) });
      await popup.close().catch(() => undefined);
      await play(page, site);
      await sleep(2000);
      await media(page, site, 'v.pause(); return true');
      popup = await openPanel(ctx, sw, page, 760);
      if (target !== 'zh-Hans') await popup.selectOption('#target-language', target).catch(() => undefined);
      found = await popup.getByText(FOUND_SHARED).waitFor({ timeout: 30000 }).then(() => true, () => false);
      rec.noVideo.afterPlay = found;
      ok('panelSawVideoFirstTime', false, `第一次打开面板说“没有视频”，点播放后重开：${found ? '找到' : '仍没有'}（见 noVideo）`);
    }
    const p2 = (await popup.locator('.ext-body').innerText().catch(() => '')).replace(/\n+/g, ' | ');
    await popup.screenshot({ path: path.join(OUT, `${tag}-4-recipient-found.png`) });
    ok('recipientFound', found && !p2.includes(OWNER), p2.slice(0, 240));
    if (!found) throw new H.ProductError('对方面板没有找到共享字幕');
    const pct = p2.match(new RegExp(`${Tprefix('cov.pct')}(\\d+)%`));
    ok('panelSameCoverage', sharedCov.complete ? p2.includes(Tprefix('popup.shared.foundComplete')) : !!pct && Number(pct[1]) === sharedCov.percent, sharedCov.complete ? '面板写“找到别人共享的完整字幕”' : `面板 ${pct?.[0]} / 资料库 ${sharedCov.percent}%`); // 2026-10-16 第 7 轮：原来只查“完整”二字，部分字幕的说明里也有
    const cdp = await ctx.newCDPSession(page);
    if (!partial) {
      await popup.locator('#load-shared').click();
      ok('loaded', await popup.getByText(T('popup.saved.loadedTitle'), { exact: true }).waitFor({ timeout: 20000 }).then(() => true, () => false));
      await popup.close().catch(() => undefined);
      popup = null;
      await page.bringToFront();
      await media(page, site, 'v.currentTime = a; v.pause(); return true', rec.edited.start_ms / 1000 + 0.3);
      const shown = await waitFor(() => overlay(cdp), (o) => o.visible && (o.full ?? '').includes(MARK), 20000);
      ok('overlayShowsEdited', shown.ok, JSON.stringify(shown.value).slice(0, 200));
      await shot(page, '5-recipient-overlay');
      ok('noJobForLoad', Number(sql(`select count(*) from jobs where owner_id=${uid(RECIPIENT)}`) || 0) === jobsBefore && usageCount(RECIPIENT) === usageBefore, `加载不建任务、没有用量记录（${usageBefore} → ${usageCount(RECIPIENT)}）`);
      ok('grant', Number(sql(`select count(*) from share_grants where recipient_user_id=${uid(RECIPIENT)} and version_id='${ver}'`)) === 1);
    } else {
      await play(page, site);
      await popup.getByRole('button', { name: T('popup.saved.continue'), exact: true }).click();
      ok('copiedNotice', await popup.getByText(Tprefix('popup.shared.copied').slice(0, 12)).waitFor({ timeout: 30000 }).then(() => true, () => false));
      await popup.close().catch(() => undefined);
      popup = null;
      await page.bringToFront();
      const j = (await waitFor(() => sql(`select id || '|' || version_id from jobs where owner_id=${uid(RECIPIENT)} order by created_at desc limit 1`), (s) => !!s, 15000)).value;
      if (!j) throw new H.ProductError('对方没有创建任务');
      const [jid, copy] = j.split('|');
      recipientJob = jid;
      rec.copy = copy;
      ok('copyHasEdited', sql(`select count(*) from translated_cues where version_id='${copy}' and target_text like '${MARK}%'`) !== '0' || sql(`select count(*) from sentence_edits where version_id='${copy}' and text like '${MARK}%'`) !== '0', '复制出的那份带着所有者改后的译文');
      const t1 = Date.now();
      while (Date.now() - t1 < MAX_FILL_MS && !TERMINAL.includes(jobStatus(jid))) {
        const at = await media(page, site, 'return v.currentTime * 1000').catch(() => null);
        if (at !== null && at < fillFrom - 5000 && Date.now() - t1 > 20_000) break; // 播完循环回到开始补的位置之前（审查中 5：原来拿已处理时长比）
        await play(page, site).catch(() => undefined);
        await sleep(3000);
      }
      await media(page, site, 'v.pause(); return true');
      if (!TERMINAL.includes(jobStatus(jid))) cancelJob(RECIPIENT, jid);
      const rst = (await waitFor(() => jobStatus(jid), (s) => TERMINAL.includes(s), 120_000)).value;
      // 按共享那一刻的覆盖条算（2026-10-16 BloombergTV：缺口在开头时原来的“缺口起点之后”判断太宽）
      // 新增句：复制出的那份里、共享者那份没有的句子（审查中 5：不按时间范围猜）
      const newCues = Number(sql(`select count(*) from translated_cues c where c.version_id='${copy}' and c.finalized and c.target_text<>'' and not exists (select 1 from translated_cues o where o.version_id='${ver}' and o.cue_id=c.cue_id)`) || 0);
      // 已有部分被重新识别的秒数：对方识别过的段与共享那一刻覆盖条的重叠（跨缺口边界的段也算，ISS-080）
      const blocksSql = sharedCov.blocks.map(([a, b]) => `select ${a} a, ${b} b`).join(' union all ') || 'select 0 a, 0 b';
      const overlapMs = Number(sql(`select coalesce(sum(greatest(0, least(s.media_end_ms, k.b) - greatest(s.media_start_ms, k.a))), 0) from asr_segments s, (${blocksSql}) k where s.job_id='${jid}' and s.status='done'`) || 0);
      const early = overlapMs;
      rec.recipientJob = { id: jid, status: rst, seconds: Math.round((Date.now() - t1) / 1000), usage: sql(`select operation || ':' || count(*) || ':' || coalesce(sum(audio_ms),0) from usage_records where owner_id=${uid(RECIPIENT)} and operation in ('asr','translate') group by operation order by 1`).replace(/\n/g, ' ') };
      ok('filledMissing', newCues > 0, `任务 ${rst}，共享者那份没有的新句子 ${newCues} 句；从 ${Math.round(fillFrom / 1000)} 秒接着播`);
      ok('onlyMissingRecognized', early === 0, `已有部分被重新识别 ${(early / 1000).toFixed(1)} 秒（跨缺口边界的段见 ISS-080）；用量 ${rec.recipientJob.usage}`);
      await shot(page, '5-recipient-filled');
    }
    ok('ownerUnchanged', cues(ver) === ownerCuesBefore && content(ver) === ownerContentBefore && sql(`select owner_id from subtitle_versions where id='${ver}'`) === sql(`select id from users where email='${OWNER}'`), `所有者那份 ${ownerCuesBefore} → ${cues(ver)} 句`);

    // ---------- ④ 撤销 ----------
    const rv = await owner.call('PUT', `/library/${item}/sharing`, { enabled: false });
    ok('revoked', rv.status === 200 && !rv.body.entry.sharing_enabled);
    await loginAs(ctx, sw, THIRD);
    py('clone-profiles', SOURCE, THIRD); // 有配置时面板才显示“开始翻译”，与对方的条件相同
    popup = await openPanel(ctx, sw, page, 760);
    if (target !== 'zh-Hans') await popup.selectOption('#target-language', target).catch(() => undefined);
    const startShown = await popup.getByRole('button', { name: T('popup.start'), exact: true }).waitFor({ timeout: 30000 }).then(() => true, () => false);
    const p3 = (await popup.locator('.ext-body').innerText().catch(() => '')).replace(/\n+/g, ' | ');
    await popup.screenshot({ path: path.join(OUT, `${tag}-6-third-after-revoke.png`) });
    ok('thirdCannotFind', startShown && !FOUND_SHARED.test(p3) && sql(`select count(*) from share_grants where recipient_user_id=${uid(THIRD)}`) === '0', p3.slice(0, 200));
    await popup.close().catch(() => undefined);
    popup = null;
    ok('recipientKeepsAfterRevoke', partial ? sql(`select owner_id from subtitle_versions where id='${rec.copy}'`) === sql(`select id from users where email='${RECIPIENT}'`) && cues(rec.copy) > 0 : sql(`select count(*) from share_grants where recipient_user_id=${uid(RECIPIENT)} and version_id='${ver}'`) === '1', partial ? '对方复制的那份照常' : '对方的授权照常');

    // ---------- ⑤ 删除 ----------
    const del = await owner.call('DELETE', `/library/${item}`);
    ok('deleted', del.status === 200 && sql(`select count(*) from library_items where id='${item}'`) === '0', `删除 ${del.status}`);
    ok('becamePublic', sql(`select owner_id from subtitle_versions where id='${ver}'`) === PLATFORM, `字幕现在属于 ${sql(`select owner_id from subtitle_versions where id='${ver}'`)}`);
    ok('recipientKeepsAfterDelete', partial ? cues(rec.copy) > 0 : sql(`select count(*) from library_items where owner_id=${uid(RECIPIENT)}`) === '1', partial ? '对方复制的那份照常' : '对方“来自共享”那一项照常');
  } catch (err) {
    H.recordError(rec, err, { PlatformLimited, GuardStop });
    if (page) await shot(page, 'error');
    if (popup) await popup.screenshot({ path: path.join(OUT, `${tag}-error-panel.png`) }).catch(() => undefined);
  }
  // 收尾：中途失败时收回所有者那份的共享（2026-10-16 第 1、2 轮留下的共享挡住了后面的运行）
  if (rec.version && sql(`select coalesce(sharing_enabled::text,'') from subtitle_versions where id='${rec.version}' and owner_id <> '${PLATFORM}'`) === 'true') { py('unshare', rec.version); rec.unsharedOnCleanup = true; }
  // 收尾：留下的进行中任务停止（已处理的照常保存）
  for (const [email, j] of [[OWNER, ownerJob], [RECIPIENT, recipientJob]]) {
    if (j && !TERMINAL.includes(jobStatus(j))) { try { cancelJob(email, j); } catch { /* 账户可能已不存在 */ } }
  }
  rec.result = H.resultOf(rec, STATUS);
  await ctx.close();
  fs.rmSync(dir, { recursive: true, force: true });
  return rec;
}

/** VCO_LOGIN_CHECK=1：只核对换人登录（所有者 → 对方 → 所有者的网站会话仍有效），不打开平台网站、不调用模型 */
async function loginCheck() {
  const dir = copyProfile();
  const ctx = await chromium.launchPersistentContext(dir, { channel: 'chromium', headless: false, locale: 'zh-CN', args: launchArgs(ENV.ext, {}) });
  const out = {};
  try {
    const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
    const o = `m39-owner+${Date.now().toString(36)}@example.com`;
    await loginAs(ctx, sw, o);
    const owner = await siteSession(ctx);
    out.ownerLibrary = (await owner.call('GET', '/library')).status;
    await loginAs(ctx, sw, `m39-recipient+${Date.now().toString(36)}@example.com`);
    out.recipientPanel = true;
    out.ownerStillValid = (await owner.call('GET', '/library')).status;
  } catch (e) { out.error = String(e).slice(0, 300); }
  await ctx.close();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(JSON.stringify(out));
}
if (process.env.VCO_LOGIN_CHECK) { await loginCheck(); process.exit(0); }

const problem = H.envProblem();
const out = { at: new Date().toISOString(), environment: ENV.name, runs: [] };
if (problem) out.error = problem;
else if (!RUNS.length) out.error = '没有给 视频地址|complete 或 partial|目标语言';
else {
  // VCO_SECOND_OPEN=youtube:编号,x:编号：用户同意的当天第 2 次打开（2026-10-16 M3.9 第 3 轮：Ce48xYhIaTY、thepage_jp）
  const guard = new AccessGuard({ script: 'm3_9_smoke', secondOpen: (process.env.VCO_SECOND_OPEN ?? '').split(',').filter(Boolean) });
  for (const [i, r] of RUNS.entries()) {
    if (out.runs.some((x) => x.result === STATUS.LIMITED)) { out.runs.push({ url: r.url, result: STATUS.MANUAL, note: '本轮已受平台限制，按规则停止，没有打开' }); continue; }
    out.runs.push(await run(r, guard, i + 1));
  }
}
out.results = out.error
  ? [{ name: 'M3 闭环', result: STATUS.MANUAL, note: out.error }]
  : out.runs.map((r) => ({ name: `${ENV.name} · ${r.site === 'x' ? 'X' : r.site === 'youtube' ? 'YouTube' : ''} · ${r.kind === 'partial' ? '部分字幕' : '完整字幕'}闭环 · ${r.url}`, result: r.result, checks: r.checks, note: r.result === STATUS.PASS ? undefined : H.noteOf(r) ?? Object.entries(r.checks ?? {}).filter(([, c]) => !c.ok).map(([k, c]) => `${k}：${c.note ?? ''}`).join('；') }));
fs.writeFileSync(path.join(OUT, `m3_9-${Date.now()}.json`), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 1));
