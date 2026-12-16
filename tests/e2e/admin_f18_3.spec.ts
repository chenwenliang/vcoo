/**
 * F18.3 内容管理（PLAN-010-v1-F18.3）：已确认原型 PROTO-002-v3 的 A6（全部字幕、平台公共字幕、视频详情、查看、删除）与 U3（隐私说明 1.1、补同意），
 * 改为对真实后台网站与用户网站。原型 check.mjs 内容管理 26 项逐项对应到下面的检查。
 * 独立测试服务（scripts/e2e.sh：管理后台 8820、用户网站 8810、API 8800、数据库 vco_e2e，模拟模型）。字幕直接写进测试库，属“模拟数据”。
 */
import { expect, test, type Browser, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { BASE, captchaAnswer, ensureAccount, fillLogin, passwordLogin } from './helpers/auth';

const ADMIN = 'http://127.0.0.1:8820';
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
const SUPER_PW = 'Admin-pass1';
const apack = (l: string): Record<string, string> => JSON.parse(fs.readFileSync(path.join(ROOT, `apps/admin/src/i18n/${l}.json`), 'utf8'));
const wpack = (l: string): Record<string, string> => JSON.parse(fs.readFileSync(path.join(ROOT, `packages/i18n/src/${l}.json`), 'utf8'));
const A = { zh: apack('zh'), en: apack('en') };
const W = { zh: wpack('zh'), en: wpack('en'), ja: wpack('ja') };
const fill = (s: string, vars: Record<string, string | number> = {}) => Object.entries(vars).reduce((x, [n, v]) => x.split(`{${n}}`).join(String(v)), s);
const T = (k: string, vars: Record<string, string | number> = {}) => fill(A.zh[k], vars);
const sql = (q: string) => execFileSync('psql', [DB, '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' }).trim();
const RAW_KEY = /\b(app|lang|common|nav|users|content|error|audit)\.[a-zA-Z][\w.]*/g;
const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const uniq = (tag: string) => `e2e-f183-${tag}-${RUN}@example.com`;
let n = 0;
const nid = (p: string) => `${p}_f183${RUN}${(n++).toString(36)}`;

type Seed = { owner: string | null; title?: string; cover?: string | null; status?: string; shared?: boolean; lines?: number; target?: string; publicAt?: string | null; video?: string; updatedMin?: number; text?: string };

/** 在测试库里写一份字幕（视频、原文、译文、所有者资料库条目）。owner 为空 = 平台公共字幕。返回 [视频编号, 字幕编号]。 */
function seed(o: Seed): [string, string] {
  const vid = o.video ?? nid('vid');
  const ver = nid('sub');
  const trk = nid('trk');
  const owner = o.owner ? `(select id from users where email = '${o.owner}')` : `'usr_platform'`;
  const lines = o.lines ?? 3;
  const upd = `now() - interval '${o.updatedMin ?? 0} minutes'`;
  const q = [
    `insert into users (id, email, preferences) values ('usr_platform', null, '{}') on conflict do nothing`,
    o.video ? '' : `insert into videos (id, platform, platform_video_id, canonical_url, duration_ms, title, cover_url) values ('${vid}', 'youtube', '${vid.slice(-11)}', 'https://www.youtube.com/watch?v=${vid.slice(-11)}', 754000, ${o.title ? `'${o.title}'` : 'null'}, ${o.cover ? `'${o.cover}'` : 'null'})`,
    `insert into source_tracks (id, owner_id, video_id, source_type, language) values ('${trk}', ${owner}, '${vid}', 'human_caption', 'en')`,
    `insert into subtitle_versions (id, owner_id, video_id, source_track_id, source_language, target_language, domain_id, domain_hash, status, sharing_enabled, public_at, created_at)
       values ('${ver}', ${owner}, '${vid}', '${trk}', 'en', '${o.target ?? 'zh-Hans'}', 'general', 'h', '${o.status ?? 'partial'}', ${o.shared || !o.owner ? 'true' : 'false'}, ${o.publicAt ? `'${o.publicAt}'` : 'null'}, ${upd})`,
    `insert into source_cues (track_id, cue_id, start_ms, end_ms, text) select '${trk}', 'c' || i, i * 3000, i * 3000 + 2000, '${o.text ?? 'line'} ' || i from generate_series(1, ${lines}) i`,
    `insert into translated_cues (version_id, cue_id, revision, start_ms, end_ms, source_text, target_text, finalized, updated_at) select '${ver}', 'c' || i, 1, i * 3000, i * 3000 + 2000, '${o.text ?? 'line'} ' || i, '译文 ' || i, true, ${upd} from generate_series(1, ${Math.max(1, lines - 1)}) i`,
    o.owner ? `insert into library_items (id, owner_id, video_id, subtitle_version_id, title) values ('${nid('lib')}', ${owner}, '${vid}', '${ver}', '${o.title ?? ''}')` : '',
  ].filter(Boolean);
  sql(q.join(';\n'));
  return [vid, ver];
}

function trackCaptcha(p: Page) {
  const ids = new Map<string, string>();
  p.on('response', async (r) => {
    if (!r.url().endsWith('/api/v1/admin/captcha') || !r.ok()) return;
    try {
      const b = await r.json();
      ids.set(b.image, b.captcha_id);
    } catch {
      /* 页面已离开 */
    }
  });
  return async () => {
    await expect(p.locator('#cap-img')).toBeVisible();
    const src = (await p.getAttribute('#cap-img', 'src'))!;
    await expect.poll(() => ids.has(src)).toBe(true);
    return captchaAnswer(ids.get(src)!);
  };
}

/** 后台登录（第一次把 admin / admin 改成 SUPER_PW；也可用别的管理员），停在内容管理。 */
async function adminPage(browser: Browser, opts: { width?: number; account?: string; password?: string } = {}) {
  const ctx = await browser.newContext({ viewport: { width: opts.width ?? 1280, height: 900 }, locale: 'zh-CN' });
  const p = await ctx.newPage();
  const errs: string[] = [];
  p.on('pageerror', (e) => errs.push(e.message));
  const cap = trackCaptcha(p);
  const account = opts.account ?? 'admin';
  const first = account === 'admin' && sql("select must_change_password from admin_users where account = 'admin'") === 't';
  await p.goto(`${ADMIN}/login`);
  await p.fill('#l-acc', account);
  await p.fill('#l-pw', first ? 'admin' : (opts.password ?? SUPER_PW));
  await p.fill('#cap', await cap());
  await p.click('#submit');
  if (first) {
    await expect(p).toHaveURL(`${ADMIN}/password`);
    await p.fill('#p-old', 'admin');
    await p.fill('#p-new', SUPER_PW);
    await p.fill('#p-new2', SUPER_PW);
    await p.click('#submit');
  }
  await expect(p).not.toHaveURL(/\/(login|password)$/);
  return { p, errs };
}

async function openContent(p: Page) {
  await p.goto(`${ADMIN}/content`);
  await expect(p.locator('.page-head h1')).toHaveText(T('nav.content'));
}

async function search(p: Page, q: string) {
  // 搜索在输入停下 0.3 秒后才生效：等按这个词查的结果回来再往下（否则列表里刚好已有那一行时会抢在搜索生效前点下去）
  const changed = (await p.inputValue('#c-q')).trim() !== q.trim();
  const done = changed
    ? p.waitForResponse((r) => r.url().includes('/content/videos?') && (new URL(r.url()).searchParams.get('q') ?? '') === q.trim())
    : null;
  await p.fill('#c-q', q);
  await done;
  await expect(p.locator('.table-foot')).toBeVisible();
}

async function layout(p: Page) {
  return p.evaluate((re) => ({
    sw: document.documentElement.scrollWidth,
    cw: document.documentElement.clientWidth,
    raw: document.body.innerText.match(new RegExp(re, 'g')) ?? [],
    tableOverflow: [...document.querySelectorAll('.table-wrap')].filter((w) => (w as HTMLElement).offsetParent && w.scrollWidth > w.clientWidth + 1).length,
    brokenImg: [...document.querySelectorAll('img')].filter((i) => i.complete && i.naturalWidth === 0).length,
  }), RAW_KEY.source);
}

const audits = (action: string, target: string) => Number(sql(`select count(*) from admin_audit_log where action = '${action}' and target_id = '${target}'`));

test.describe.serial('F18.3 内容管理', () => {
  const owner = uniq('owner');
  const other = uniq('other');
  const tag = `T${RUN}`; // 本次测试数据的标题前缀，搜索时只看到自己造的
  let vA = '';
  let vB = '';
  let vC = '';
  let sA1 = '';
  let sA2 = '';
  let sB = '';
  let sC = '';

  test.beforeAll(async () => {
    sql('truncate admin_audit_log, admin_sessions, admin_login_failures, admin_user_roles, admin_users, admin_roles restart identity cascade');
    sql('delete from rate_limits');
    execFileSync('sh', [path.join(ROOT, 'scripts/e2e-stack.sh'), 'restart-api'], { stdio: 'ignore' });
    await ensureAccount(owner);
    await ensureAccount(other);
    // A：两份（自己的完整私人 + 别人的已共享），截图地址读不出来（换占位图）；B：私人、只有部分、没有截图；C：平台公共
    [vA, sA1] = seed({ owner, title: `${tag} Alpha 视频`, cover: 'https://127.0.0.1:9/none.jpg', status: 'complete', updatedMin: 10, text: 'quantum physics', lines: 205 });
    [, sA2] = seed({ owner: other, video: vA, shared: true, target: 'ja', updatedMin: 5 });
    [vB, sB] = seed({ owner, title: `${tag} Bravo`, updatedMin: 1 });
    [vC, sC] = seed({ owner: null, title: `${tag} Charlie 公共`, publicAt: new Date().toISOString(), updatedMin: 30 });
    sql(`insert into daily_loads (user_id, day, version_id, kind) values (null, current_date, '${sA2}', 'shared'), (null, current_date - 1, '${sA2}', 'shared'), (null, current_date, '${sA1}', 'own')`);
  });

  test('A6 全部字幕：默认卡片、按更新时间排、卡片只写三项、截图占位、切列表并记住、搜索、筛选（中英；1024 / 1280 / 1440 宽）', async ({ browser }) => {
    const { p, errs } = await adminPage(browser);
    await openContent(p);
    await expect(p.locator('[data-ctab="all"]')).toHaveAttribute('aria-current', 'page');
    await expect(p.locator('[data-cview="card"]')).toHaveAttribute('aria-pressed', 'true');
    await search(p, tag);
    const cards = p.locator('.admin-cards article');
    await expect(cards).toHaveCount(3);
    await expect(cards.locator('h3')).toHaveText([`${tag} Bravo`, `${tag} Alpha 视频`, `${tag} Charlie 公共`]); // 更新时间从新到旧
    const a = p.locator(`article[data-video="${vA}"]`);
    await expect(a.locator('.card-meta > span')).toHaveText([T('content.versionsN', { n: 2 }), T('content.complete'), new RegExp(`^${fill(A.zh['content.updatedOn'], { d: '\\d{4}-\\d{2}-\\d{2}' })}$`)]);
    await expect(p.locator(`article[data-video="${vB}"] .card-meta > span`).nth(1)).toHaveText(T('content.partial'));
    await expect(a.locator('.thumb')).toHaveAttribute('data-cover', 'none'); // 截图地址读不出来 → 占位，不出现破图
    await expect(a.locator('.thumb .platform')).toHaveText('YouTube');
    await expect(a.locator('.thumb .duration')).toHaveText('12:34');
    // 搜索：vid_ 编号、地址、字幕内容
    await search(p, vB);
    await expect(cards).toHaveCount(1);
    await search(p, vA.slice(-11)); // 地址里的平台视频编号
    await expect(cards.locator('h3')).toHaveText([`${tag} Alpha 视频`]);
    await search(p, 'QUANTUM PHYS');
    // 只看本次造的卡：以前运行留在测试库里的同样内容也会被搜出来（ISS-224）
    await expect(cards.filter({ hasText: tag }).locator('h3')).toHaveText([`${tag} Alpha 视频`]);
    const [vNo] = seed({ owner }); // 没人留下过标题：卡片显示视频编号（审查低-1）
    await search(p, vNo);
    await expect(cards.locator('h3')).toHaveText([vNo]);
    await search(p, `${tag}-nothing`);
    await expect(p.locator('.admin-cards .empty')).toHaveText(T('common.empty'));
    // 筛选：类别、完整情况（份数按筛选后的算）
    await search(p, tag);
    await p.selectOption('#c-kind', 'shared');
    await expect(cards).toHaveCount(1);
    await expect(a.locator('.card-meta > span').first()).toHaveText(T('content.versionsN', { n: 1 }));
    await p.selectOption('#c-kind', 'public');
    await expect(cards.locator('h3')).toHaveText([`${tag} Charlie 公共`]);
    await p.selectOption('#c-kind', '');
    await p.selectOption('#c-done', 'complete');
    await expect(cards.locator('h3')).toHaveText([`${tag} Alpha 视频`]);
    await p.selectOption('#c-done', '');
    // 列表视图，刷新后仍是列表
    await p.click('[data-cview="list"]');
    await expect(p.locator('thead th')).toHaveText([T('content.colTitle'), T('content.colVid'), T('content.colVersions'), T('content.colStatus'), T('content.colUpdated'), T('common.actions')]);
    await expect(p.locator(`tr[data-video="${vA}"] td`).nth(1)).toHaveText(vA);
    await p.reload();
    await expect(p.locator('[data-cview="list"]')).toHaveAttribute('aria-pressed', 'true');
    // 进详情再“返回列表”：搜索与列表视图都保留（原型同样）
    await search(p, tag);
    await p.locator(`tr[data-video="${vA}"] .row-actions a`).click();
    await expect(p).toHaveURL(`${ADMIN}/content/video/${vA}`);
    await p.locator('.breadcrumb a').click();
    await expect(p.locator('#c-q')).toHaveValue(tag);
    await expect(p.locator(`tr[data-video="${vA}"]`)).toBeVisible();
    expect(await layout(p)).toMatchObject({ raw: [], tableOverflow: 0, brokenImg: 0 });
    for (const w of [1024, 1440]) {
      await p.setViewportSize({ width: w, height: 900 });
      for (const v of ['list', 'card']) {
        await p.click(`[data-cview="${v}"]`);
        const l = await layout(p);
        expect(l.sw, `${w} ${v}`).toBeLessThanOrEqual(l.cw);
        expect(l.tableOverflow, `${w} ${v}`).toBe(0);
      }
    }
    await p.selectOption('#a-lang', 'en');
    await expect(p.locator('.page-head h1')).toHaveText(A.en['nav.content']);
    await expect(p.locator('[data-ctab="public"]')).toContainText(A.en['content.tabPublic']);
    expect((await layout(p)).raw).toEqual([]);
    await p.selectOption('#a-lang', 'zh');
    expect(errs).toEqual([]);
    await p.context().close();
  });

  test('A6 视频详情与查看：每份一行、所有者与“平台”、被加载次数；原文译文只读、显示更多；查看留记录、不算使用', async ({ browser }) => {
    const { p, errs } = await adminPage(browser);
    await openContent(p);
    await search(p, tag);
    await p.click('[data-cview="card"]');
    await p.locator(`article[data-video="${vA}"] .card-open`).click();
    await expect(p).toHaveURL(`${ADMIN}/content/video/${vA}`);
    await expect(p.locator('.video-head h1')).toHaveText(`${tag} Alpha 视频`);
    await expect(p.locator('thead th')).toHaveText([T('content.colLang'), T('content.colOwner'), T('content.colKind'), T('content.colDone'), T('content.loaded'), T('content.colUpdated'), T('common.actions')]);
    const r1 = p.locator(`tr[data-version="${sA1}"] td`);
    const r2 = p.locator(`tr[data-version="${sA2}"] td`);
    await expect(p.locator('tbody tr')).toHaveCount(2);
    await expect(r2.nth(0)).toHaveText('EN → JA'); // 更新时间新的在前
    await expect(p.locator('tbody tr').first()).toHaveAttribute('data-version', sA2);
    await expect(r1.nth(0)).toHaveText('EN → 简中');
    await expect(r1.nth(1)).toHaveText(owner);
    await expect(r1.nth(2)).toHaveText(T('content.kind.private'));
    await expect(r1.nth(3)).toHaveText('100%');
    await expect(r1.nth(4)).toHaveText('—'); // 私人字幕不显示被加载次数
    await expect(r2.nth(1)).toHaveText(other);
    await expect(r2.nth(2)).toHaveText(T('content.kind.shared'));
    await expect(r2.nth(4)).toHaveText('2'); // 每人每天一次；所有者自己加载不算
    await expect(p.locator('main, body').last()).toContainText(T('content.loadsSince', { d: sql('select min(day) from daily_loads') }));
    const loadsBefore = sql('select count(*) from daily_loads');
    await p.locator(`tr[data-version="${sA1}"] a`).click();
    await expect(p).toHaveURL(`${ADMIN}/content/${sA1}`);
    await expect(p.locator('.cue-pair')).toHaveCount(200);
    await expect(p.locator('.cue-pair').first()).toContainText('quantum physics 1');
    await expect(p.locator('.cue-pair').first()).toContainText('译文 1');
    await expect(p.locator('#c-more')).toHaveText(T('content.more'));
    await p.click('#c-more');
    await expect(p.locator('.cue-pair')).toHaveCount(205);
    await expect(p.locator('.cue-pair').last()).toContainText(T('content.noTranslation')); // 最后一行没有译文
    await expect(p.locator('#c-more')).toHaveCount(0);
    await expect(p.locator('.card-box dt')).toHaveText([T('content.colOwner'), T('content.colKind'), T('content.colUpdated')]);
    await expect(p.locator('textarea, [contenteditable="true"]')).toHaveCount(0); // 只读
    expect(audits('content_view', sA1)).toBe(1);
    expect(sql('select count(*) from daily_loads')).toBe(loadsBefore);
    // 平台公共字幕详情：所有者“平台”、转入公共时间；没有“来自用户”和审核按钮
    await p.goto(`${ADMIN}/content/${sC}`);
    await expect(p.locator('.card-box dt')).toHaveText([T('content.colOwner'), T('content.colKind'), T('content.publicAt'), T('content.loaded'), T('content.colUpdated')]);
    await expect(p.locator('.card-box dd').first()).toHaveText(T('content.platformOwner'));
    await expect(p.locator('body')).not.toContainText('来自用户');
    await expect(p.locator('.card-box button')).toHaveText([T('content.del')]);
    // 一个视频很多份字幕：每页 15 份翻页（实现中发现一次全算太慢，F18.3 报告说明）
    const [vMany] = seed({ owner, title: `${tag} Many` });
    for (let i = 0; i < 15; i++) seed({ owner, video: vMany, target: i % 2 ? 'ja' : 'ko' });
    await p.goto(`${ADMIN}/content/video/${vMany}`);
    await expect(p.locator('tbody tr')).toHaveCount(15);
    await expect(p.locator('.video-head dd').nth(3)).toHaveText('16');
    await expect(p.locator('.table-foot .muted')).toHaveText(T('common.page', { p: 1, n: 2, c: 16 }));
    await p.click('[data-pg="2"]');
    await expect(p.locator('tbody tr')).toHaveCount(1);
    // 不存在的编号 → 回到列表
    await p.goto(`${ADMIN}/content/video/vid_nope`);
    await expect(p).toHaveURL(`${ADMIN}/content`);
    expect((await layout(p)).raw).toEqual([]);
    expect(errs).toEqual([]);
    await p.context().close();
  });

  test('A6 删除一份：要先勾选、Esc 关闭焦点回原处、真正删除（所有者与拿到共享的人都加载不到）、留操作记录', async ({ browser }) => {
    const { p, errs } = await adminPage(browser);
    // 拿到共享的人（other 对 sB 有授权与资料库条目）
    sql(`update subtitle_versions set sharing_enabled = true where id = '${sB}'`);
    const g = nid('grt');
    sql(`insert into share_grants (id, owner_user_id, recipient_user_id, version_id) select '${g}', (select id from users where email = '${owner}'), id, '${sB}' from users where email = '${other}'`);
    sql(`insert into library_items (id, owner_id, video_id, subtitle_version_id, share_grant_id, title) select '${nid('lib')}', id, '${vB}', '${sB}', '${g}', 'shared' from users where email = '${other}'`);
    await p.goto(`${ADMIN}/content/video/${vB}`);
    const del = p.locator(`[data-del="${sB}"]`);
    await del.click();
    const d = p.locator('dialog#dlg');
    await expect(d.locator('h2')).toHaveText(T('content.delTitle'));
    await expect(d.locator('.conseq li')).toHaveText([T('content.delL1'), T('content.delL2'), T('content.delL3')]);
    await expect(d.locator('#dlg-ok')).toBeDisabled();
    await expect(d.locator('#del-ck')).toBeFocused();
    await p.keyboard.press('Escape');
    await expect(d).toHaveCount(0);
    await expect(del).toBeFocused();
    expect(sql(`select count(*) from subtitle_versions where id = '${sB}'`)).toBe('1');
    await del.click();
    await d.locator('#del-ck').check();
    await d.locator('#dlg-ok').click();
    await expect(p.locator('#toast')).toHaveText(T('content.delToast'));
    await expect(p).toHaveURL(`${ADMIN}/content`); // 这个视频已经没有字幕 → 回列表
    expect(sql(`select count(*) from subtitle_versions where id = '${sB}'`)).toBe('0');
    expect(sql(`select count(*) from share_grants where version_id = '${sB}'`)).toBe('0');
    expect(sql(`select count(*) from library_items where subtitle_version_id = '${sB}'`)).toBe('0');
    expect(sql(`select count(*) from subtitle_versions where owner_id = 'usr_platform' and video_id = '${vB}'`)).toBe('0'); // 不转平台公共
    expect(audits('content_delete', sB)).toBe(1);
    // 所有者在用户网站加载不到
    const site = await (await browser.newContext({ baseURL: BASE, locale: 'zh-CN' })).newPage();
    await site.goto('/login');
    await passwordLogin(site, owner);
    await expect(site).not.toHaveURL(/\/login/);
    expect((await site.request.get(`${BASE}/api/v1/subtitle-versions/${sB}/cues`)).status()).toBe(404);
    await site.context().close();
    expect(errs).toEqual([]);
    await p.context().close();
  });

  test('A6 平台公共字幕：4 个数与数据库一致、按转入时间排、勾选批量删除（断网不删、成功后清空选择、每份一条记录）', async ({ browser }) => {
    const [vD, sD] = seed({ owner: null, title: `${tag} Delta 公共`, publicAt: new Date(Date.now() - 3600_000).toISOString() });
    const [, sD2] = seed({ owner: null, video: vD, target: 'ko', publicAt: new Date(Date.now() - 7200_000).toISOString() });
    const [vE, sE] = seed({ owner: null, title: `${tag} Echo 公共`, publicAt: null }); // 补不到转入时间：排最后
    const { p, errs } = await adminPage(browser);
    await openContent(p);
    await p.click('[data-ctab="public"]');
    await expect(p.locator('[data-ctab="public"]')).toHaveAttribute('aria-current', 'page');
    await expect(p.locator('#c-kind')).toHaveCount(0);
    const total = sql("select count(*) from subtitle_versions where owner_id = 'usr_platform'");
    const videos = sql("select count(distinct video_id) from subtitle_versions where owner_id = 'usr_platform'");
    await expect(p.locator('[data-stat="total"] .val')).toHaveText(`${total}${T('content.pubVideos', { n: videos })}`);
    const week = sql("select count(*) from subtitle_versions where owner_id = 'usr_platform' and public_at >= date_trunc('week', now() at time zone 'Asia/Shanghai') at time zone 'Asia/Shanghai'");
    const month = sql("select count(*) from subtitle_versions where owner_id = 'usr_platform' and public_at >= date_trunc('month', now() at time zone 'Asia/Shanghai') at time zone 'Asia/Shanghai'");
    const loads = sql("select count(*) from daily_loads where kind in ('shared','public') and version_id in (select id from subtitle_versions where owner_id = 'usr_platform')");
    await expect(p.locator('[data-stat="week"] .val')).toHaveText(week);
    await expect(p.locator('[data-stat="month"] .val')).toHaveText(month);
    await expect(p.locator('[data-stat="loads"] .val')).toHaveText(loads);
    await expect(p.locator('.pub-stats + p')).toContainText('中国标准时间（GMT+08:00）');
    await search(p, tag);
    await p.click('[data-cview="card"]');
    const cards = p.locator('.admin-cards article');
    await expect(cards.locator('h3')).toHaveText([`${tag} Charlie 公共`, `${tag} Delta 公共`, `${tag} Echo 公共`]);
    await expect(p.locator(`article[data-video="${vD}"] .card-meta > span`).first()).toHaveText(T('content.publicN', { n: 2 }));
    // 勾选两个视频
    await p.check(`[data-pick="${vD}"]`);
    await p.check(`[data-pick="${vE}"]`);
    await expect(p.locator('.bulk-bar b')).toHaveText(T('content.selected', { v: 2, n: 3 }));
    await expect(p.locator(`article[data-video="${vD}"]`)).toHaveClass(/selected/);
    // 断网：不删，选择保留
    await p.route('**/api/v1/admin/content/delete', (r) => r.abort());
    await p.click('#bulk-del');
    const d = p.locator('dialog#dlg');
    await expect(d.locator('h2')).toHaveText(T('content.bulkTitle'));
    await expect(d.locator('p').first()).toHaveText(T('content.bulkBody', { v: 2, n: 3 }));
    await d.locator('#del-ck').check();
    await d.locator('#dlg-ok').click();
    await expect(d.locator('.form-error')).toHaveText(A.zh['common.network']);
    expect(sql(`select count(*) from subtitle_versions where id in ('${sD}','${sD2}','${sE}')`)).toBe('3');
    await p.keyboard.press('Escape');
    await expect(p.locator('.bulk-bar')).toBeVisible();
    await p.unroute('**/api/v1/admin/content/delete');
    await p.click('#bulk-del');
    await d.locator('#del-ck').check();
    await d.locator('#dlg-ok').click();
    await expect(p.locator('#toast')).toHaveText(T('content.bulkToast', { n: 3 }));
    await expect(p.locator('.bulk-bar')).toHaveCount(0);
    await expect(cards.locator('h3')).toHaveText([`${tag} Charlie 公共`]);
    expect(sql(`select count(*) from subtitle_versions where id in ('${sD}','${sD2}','${sE}')`)).toBe('0');
    for (const s of [sD, sD2, sE]) expect(audits('content_delete', s)).toBe(1);
    expect(sql(`select count(*) from subtitle_versions where id = '${sC}'`)).toBe('1');
    // 换页签清空选择
    await p.check(`[data-pick="${vC}"]`);
    await p.click('[data-ctab="all"]');
    await p.click('[data-ctab="public"]');
    await expect(p.locator('.bulk-bar')).toHaveCount(0);
    expect((await layout(p)).raw).toEqual([]);
    expect(errs).toEqual([]);
    await p.context().close();
  });

  test('用户详情“查看他的字幕”：有内容管理菜单才显示，按所有者筛选；没有权限的管理员看不到也进不去', async ({ browser }) => {
    const { p, errs } = await adminPage(browser);
    await p.goto(`${ADMIN}/users`);
    await p.fill('#u-q', owner);
    await expect(p.locator(`tr[data-user="${owner}"]`)).toBeVisible();
    await p.locator(`tr[data-user="${owner}"] [data-u]`).click();
    await p.locator('dialog#drawer [data-ua="subs"]').click();
    await expect(p).toHaveURL(new RegExp(`${ADMIN}/content\\?owner=usr_`));
    await expect(p.locator('[data-owner-filter]')).toContainText(owner);
    await expect(p.locator('.admin-cards article, tbody tr[data-video]')).toHaveCount(3); // owner 剩 A 视频、没有标题的视频与 Many 视频（B 已删）
    await p.click('#c-owner-x');
    await expect(p.locator('[data-owner-filter]')).toHaveCount(0);
    // 只有“用户管理”的管理员
    const role = await p.evaluate(async () => {
      const csrf = document.cookie.match(/vco_admin_csrf=([^;]+)/)![1];
      const h = { 'content-type': 'application/json', 'x-vco-csrf': csrf };
      const r = await (await fetch('/api/v1/admin/roles', { method: 'POST', headers: h, body: JSON.stringify({ name: '只管用户', menus: ['users'] }) })).json();
      const a = await (await fetch('/api/v1/admin/admins', { method: 'POST', headers: h, body: JSON.stringify({ account: 'ops-f183', display_name: 'ops', role_ids: [r.id] }) })).json();
      return a.password as string;
    });
    await p.context().close();
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'zh-CN' });
    const o = await ctx.newPage();
    const cap = trackCaptcha(o);
    await o.goto(`${ADMIN}/login`);
    await o.fill('#l-acc', 'ops-f183');
    await o.fill('#l-pw', role);
    await o.fill('#cap', await cap());
    await o.click('#submit');
    await o.fill('#p-old', role);
    await o.fill('#p-new', 'Ops-pass9x');
    await o.fill('#p-new2', 'Ops-pass9x');
    await o.click('#submit');
    await expect(o).toHaveURL(`${ADMIN}/users`);
    await o.fill('#u-q', owner);
    await o.locator(`tr[data-user="${owner}"] [data-u]`).click();
    await expect(o.locator('dialog#drawer [data-ua]')).toHaveText([T('users.disable'), T('users.reset')]);
    await o.goto(`${ADMIN}/content?owner=x`);
    await expect(o.locator('.denied h1')).toBeVisible();
    expect(errs).toEqual([]);
    await ctx.close();
  });

  test('U3 隐私说明 1.1：“管理员访问”一节与新段落（中英日）；同意过 1.0 的老用户登录先补同意', async ({ browser }) => {
    for (const lang of ['zh', 'en', 'ja'] as const) {
      const ctx = await browser.newContext({ baseURL: BASE, locale: { zh: 'zh-CN', en: 'en-US', ja: 'ja-JP' }[lang] });
      await ctx.addInitScript((l) => localStorage.setItem('vco-ui-lang', l), lang); // 与 site.spec 同一做法
      const p = await ctx.newPage();
      await p.goto('/privacy');
      const body = p.locator('.legal-body');
      await expect(p.locator('.legal-body > section')).toHaveCount(9);
      for (const k of ['legal.privacy.s5.h', 'legal.privacy.s5.p1', 'legal.privacy.s5.p2', 'legal.privacy.s1.p5', 'legal.privacy.s1.p9', 'legal.privacy.s7.p2']) await expect(body).toContainText(W[lang][k]);
      const legal = await (await p.request.get(`${BASE}/api/v1/legal`)).json();
      expect(legal.version).toBe('1.2'); // 当前版本：F18.3 1.0 → 1.1（PLAN-010-v1 Q10）；1.1 → 1.2（PLAN-043-v1，ISS-246、ISS-177）
      await expect(p.locator('[data-legal-meta]')).toContainText(legal.version);
      await expect(p.locator('[data-legal-meta]')).toContainText(legal.effective_date);
      if (lang === 'zh') await expect(body).not.toContainText('审核平台公共字幕'); // F18.3 Q9
      await ctx.close();
    }
    // 老用户：同意的是旧版本 1.0 → 登录后先补同意当前版本
    const ctx = await browser.newContext({ baseURL: BASE, locale: 'zh-CN' });
    const p = await ctx.newPage();
    const old = uniq('old');
    await ensureAccount(old);
    sql(`update users set terms_version = '1.0' where email = '${old}'`);
    await p.goto('/login');
    await fillLogin(p, old);
    const me = p.waitForResponse((r) => new URL(r.url()).pathname === '/api/v1/me' && r.request().method() === 'GET' && r.ok());
    await p.click('#login-form button[type=submit]');
    expect((await (await me).json()).terms).toEqual({ accepted_version: '1.0', current_version: '1.2' });
    const consent = p.locator('[data-terms-consent]');
    await expect(consent).toBeVisible();
    await consent.locator('.btn.primary').click();
    await expect(consent).toBeHidden();
    await expect.poll(() => sql(`select terms_version from users where email = '${old}'`)).toBe('1.2');
    await ctx.close();
  });
});
