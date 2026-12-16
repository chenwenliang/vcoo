// F18.3 交付前真实检查（PLAN-010-v1-F18.3 第五节“真实检查”）：本机开发服务（API 8700、网站 8710、后台网站 8720，开发库 vco）。
// 不打开 YouTube / X、不调用模型、不用插件，费用 0。开发库里的 admin、你的字幕和现有平台公共字幕都不动（只读浏览，不打开查看、不删除）。
// 用后端代码临时建测试超级管理员 rc-sup（初始密码只在本次运行内存里），注册临时用户 rc-f183@example.com，
// 并直接在开发库里给他写一份测试字幕（新的测试视频，不是真实视频），然后：
//   后台内容管理浏览（卡片）、平台公共字幕页签 4 个数与数据库一致 → 搜索测试字幕 → 视频详情 → 查看原文与译文
//   → 删除（先勾选）→ 所有者在网站上加载不到、没有转成平台公共、操作记录有“查看字幕”“删除字幕”各一条。
// 结束时（含出错）删除测试字幕、测试视频、临时用户（按删除账户的做法）、rc-sup 及其登录记录；后台操作记录只追加，保留。
//   node tests/real/f18_3_content.mjs <结果文件.json>
import { chromium } from '@playwright/test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { STATUS } from './guard.mjs';
import * as H from './helpers.mjs';

const [OUT] = process.argv.slice(2);
if (!OUT) {
  console.error('用法：node tests/real/f18_3_content.mjs <结果文件.json>');
  process.exit(2);
}
const ADMIN = process.env.VCO_ADMIN_SITE ?? 'http://127.0.0.1:8720';
const AZH = JSON.parse(fs.readFileSync(new URL('../../apps/admin/src/i18n/zh.json', import.meta.url), 'utf8'));
const SUP = 'rc-sup';
const EMAIL = 'rc-f183@example.com';
const TAG = `rc-f183-${Date.now().toString(36)}`;
const VID = `vid_rcf183${Date.now().toString(36)}`;
const VER = `sub_rcf183${Date.now().toString(36)}`;
const TRK = `trk_rcf183${Date.now().toString(36)}`;
const out = { at: new Date().toISOString(), env: H.ENV.name, results: [] };
const rec = { name: '内容管理：浏览、公共字幕 4 个数、搜索、视频详情、查看、真正删除（开发服务，测试字幕，费用 0）', steps: [] };
out.results.push(rec);
const save = () => fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
const shot = (p, name) => p.screenshot({ path: OUT.replace(/\.json$/, `-${name}.png`) }).catch(() => undefined);
const step = (s) => {
  rec.steps.push(s);
  console.log(`· ${s}`);
};
const pw = () => `Rc${crypto.randomBytes(6).toString('hex')}9`;
const answer = async (id) => (await (await fetch(`${H.ENV.api}/dev/captcha-answer?captcha_id=${encodeURIComponent(id)}`)).json()).answer;
const fill = (s, v) => Object.entries(v).reduce((x, [k, val]) => x.split(`{${k}}`).join(String(val)), s);

function cleanup() {
  // 先把测试字幕真删（不能让删除账户把它转成平台公共字幕），再删账户、测试视频
  H.sql(`delete from subtitle_versions where id like 'sub_rcf183%'`);
  H.sql(`delete from source_tracks where id like 'trk_rcf183%'`);
  H.pyRun([
    '-c',
    `from sqlalchemy import func, select\nfrom vco.app import account\nfrom vco.db import session_scope\nfrom vco.models import User\nwith session_scope() as db:\n    for uid in db.scalars(select(User.id).where(func.lower(User.email) == "${EMAIL}")).all():\n        account.delete_account(db, uid)`,
  ]);
  H.sql(`delete from videos where id like 'vid_rcf183%'`);
  H.sql(`delete from admin_users where account = '${SUP}'`);
  H.sql(`delete from admin_login_failures where account = '${SUP}'`);
  H.sql(`delete from login_failures where email = '${EMAIL}'`);
}

async function register(password) {
  const cap = await (await fetch(`${H.ENV.api}/auth/captcha`)).json();
  const version = (await (await fetch(`${H.ENV.api}/legal`)).json()).version;
  const r = await fetch(`${H.ENV.api}/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: H.ENV.site },
    body: JSON.stringify({ email: EMAIL, password, terms_version: version, captcha_id: cap.captcha_id, captcha_answer: await answer(cap.captcha_id), ui_language: 'zh' }),
  });
  if (!r.ok) throw new Error(`注册临时用户失败：${r.status} ${await r.text()}`);
}

function trackCaptcha(p) {
  const ids = new Map();
  p.on('response', async (r) => {
    if (!r.url().endsWith('/api/v1/admin/captcha') || !r.ok()) return;
    const b = await r.json().catch(() => null);
    if (b) ids.set(b.image, b.captcha_id);
  });
  return async () => {
    await p.locator('#cap-img').waitFor();
    const src = await p.getAttribute('#cap-img', 'src');
    const { ok, value: id } = await H.waitFor(() => ids.get(src), Boolean, 10000);
    if (!ok) throw new Error('10 秒内没拿到校验码编号');
    return answer(id);
  };
}

const problem = H.envProblem();
const health = H.health();
rec.health = health;
let browser;
try {
  if (problem) throw new Error(`开发服务不可用：${problem}`);
  if (health.simulated !== false) throw new Error(`开发服务不是真实模式：simulated=${health.simulated}`);
  cleanup(); // 上次中断留下的
  const publicBefore = H.sql("select count(*) from subtitle_versions where owner_id = 'usr_platform'");
  const supPw = pw();
  H.pyRun([
    '-c',
    `import sys\nfrom sqlalchemy import select\nfrom vco import security\nfrom vco.db import session_scope\nfrom vco.ids import new_id\nfrom vco.models import AdminRole, AdminUser, AdminUserRole\nwith session_scope() as db:\n    role = db.scalars(select(AdminRole).where(AdminRole.is_super)).one()\n    a = AdminUser(id=new_id("adm"), account="${SUP}", display_name="真实检查", password_hash=security.hash_password(sys.argv[1]), must_change_password=True)\n    db.add(a)\n    db.flush()\n    db.add(AdminUserRole(admin_id=a.id, role_id=role.id))`,
    supPw,
  ]);
  const userPw = pw();
  await register(userPw);
  const owner = `(select id from users where email = '${EMAIL}')`;
  H.sql(
    [
      `insert into videos (id, platform, platform_video_id, canonical_url, duration_ms, title) values ('${VID}', 'youtube', 'rcF183${Date.now().toString(36).slice(-5)}', 'https://www.youtube.com/watch?v=rcF183test', 60000, '${TAG} 测试视频')`,
      `insert into source_tracks (id, owner_id, video_id, source_type, language) values ('${TRK}', ${owner}, '${VID}', 'human_caption', 'en')`,
      `insert into subtitle_versions (id, owner_id, video_id, source_track_id, source_language, target_language, domain_id, domain_hash, status) values ('${VER}', ${owner}, '${VID}', '${TRK}', 'en', 'zh-Hans', 'general', 'h', 'complete')`,
      `insert into source_cues (track_id, cue_id, start_ms, end_ms, text) select '${TRK}', 'c' || i, i * 3000, i * 3000 + 2000, 'real check line ' || i from generate_series(1, 5) i`,
      `insert into translated_cues (version_id, cue_id, revision, start_ms, end_ms, source_text, target_text, finalized) select '${VER}', 'c' || i, 1, i * 3000, i * 3000 + 2000, 'real check line ' || i, '真实检查第 ' || i || ' 句', true from generate_series(1, 5) i`,
      `insert into library_items (id, owner_id, video_id, subtitle_version_id, title) values ('lib_rcf183${Date.now().toString(36)}', ${owner}, '${VID}', '${VER}', '${TAG} 测试视频')`,
    ].join(';\n'),
  );
  step(`临时建测试超级管理员 ${SUP}、注册临时用户 ${EMAIL}，并在开发库写一份测试字幕（测试视频 ${VID}，5 句）`);

  browser = await chromium.launch();
  // 所有者：网站登录，确认能加载这份测试字幕
  const uctx = await browser.newContext({ locale: 'zh-CN' });
  const site = await uctx.newPage();
  await site.goto(`${H.ENV.site}/login?next=/library`);
  await site.fill('#email', EMAIL);
  await site.fill('#password', userPw);
  const img = site.locator('img[data-captcha-id]');
  for (let i = 0; i < 5; i++) {
    // 页面刚打开时校验码可能再取一次（换图并清空输入，ISS-119）：填完稍等，核对图还是那张、答案还在
    await img.waitFor();
    const id = await img.getAttribute('data-captcha-id');
    const ans = await answer(id);
    await site.fill('#captcha', ans);
    await H.sleep(800);
    if ((await img.getAttribute('data-captcha-id')) === id && (await site.inputValue('#captcha')) === ans) break;
  }
  await site.click('#login-form button[type=submit]');
  await site.waitForURL((u) => new URL(u).pathname === '/library', { timeout: 15000 }); // 登录页地址里也有 next=/library，只认真正进入资料库
  const owner_api = await H.siteSession(uctx); // 带上网站的登录（Cookie 与 CSRF），直接请求接口
  const before = (await owner_api.call('GET', `/subtitle-versions/${VER}/cues`)).status;
  if (before !== 200) throw new Error(`删除前所有者加载测试字幕应为 200，实际 ${before}`);
  step('所有者在网站登录，能加载这份测试字幕');

  // 后台：rc-sup 登录、改密码
  const actx = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'zh-CN' });
  const a = await actx.newPage();
  const errs = [];
  a.on('pageerror', (e) => errs.push(e.message));
  const cap = trackCaptcha(a);
  await a.goto(`${ADMIN}/login`);
  await a.fill('#l-acc', SUP);
  await a.fill('#l-pw', supPw);
  await a.fill('#cap', await cap());
  await a.click('#submit');
  await a.waitForURL(`${ADMIN}/password`);
  const supPw2 = pw();
  await a.fill('#p-old', supPw);
  await a.fill('#p-new', supPw2);
  await a.fill('#p-new2', supPw2);
  await a.click('#submit');
  await a.waitForURL(`${ADMIN}/dashboard`);

  // 浏览：全部字幕（卡片），只读
  await a.goto(`${ADMIN}/content`);
  await a.locator('.admin-cards article').first().waitFor({ timeout: 15000 });
  rec.videosOnFirstPage = await a.locator('.admin-cards article').count();
  rec.totalText = (await a.locator('.table-foot .muted').innerText()).trim();
  await shot(a, 'cards');
  step(`全部字幕卡片：第一页 ${rec.videosOnFirstPage} 个视频（${rec.totalText}）`);

  // 平台公共字幕 4 个数与数据库一致（只读）
  await a.click('[data-ctab="public"]');
  await a.locator('[data-stat="total"]').waitFor({ timeout: 10000 });
  const tz = "'Asia/Shanghai'";
  const want = {
    total: `${H.sql("select count(*) from subtitle_versions where owner_id = 'usr_platform'")}${fill(AZH['content.pubVideos'], { n: H.sql("select count(distinct video_id) from subtitle_versions where owner_id = 'usr_platform'") })}`,
    week: H.sql(`select count(*) from subtitle_versions where owner_id = 'usr_platform' and public_at >= date_trunc('week', now() at time zone ${tz}) at time zone ${tz}`),
    month: H.sql(`select count(*) from subtitle_versions where owner_id = 'usr_platform' and public_at >= date_trunc('month', now() at time zone ${tz}) at time zone ${tz}`),
    loads: H.sql("select count(*) from daily_loads where kind in ('shared','public') and version_id in (select id from subtitle_versions where owner_id = 'usr_platform')"),
  };
  const got = {};
  for (const k of Object.keys(want)) got[k] = (await a.locator(`[data-stat="${k}"] .val`).innerText()).replace(/\s+/g, ' ').replace(' ·', ' ·').trim();
  rec.publicStats = { page: got, database: want };
  for (const k of Object.keys(want)) if (got[k].replace(/\s/g, '') !== want[k].replace(/\s/g, '')) throw new Error(`公共字幕“${k}”页面 ${got[k]}，数据库 ${want[k]}`);
  await shot(a, 'public');
  step(`平台公共字幕 4 个数与开发库一致：总数 ${got.total}，本周 ${got.week}，本月 ${got.month}，被别人加载 ${got.loads}`);

  // 搜索测试字幕 → 视频详情 → 查看
  await a.click('[data-ctab="all"]');
  await a.fill('#c-q', TAG);
  const card = a.locator(`article[data-video="${VID}"]`);
  await card.waitFor({ timeout: 15000 });
  // 输入后停 0.3 秒才查：等列表刷新成搜索结果（测试视频最新，搜索前就在第一页）
  const { ok: only } = await H.waitFor(() => a.locator('.admin-cards article').count(), (n) => n === 1, 15000);
  if (!only) throw new Error('按测试标题搜索应只剩 1 个视频');
  await card.locator('.card-open').click();
  await a.waitForURL(`${ADMIN}/content/video/${VID}`);
  const row = a.locator(`tr[data-version="${VER}"]`);
  await row.waitFor({ timeout: 10000 }).catch(async (e) => {
    await shot(a, 'video-fail');
    throw new Error(`视频详情没有出现这份字幕：${(await a.locator('main').innerText().catch(() => '')).slice(0, 300)}；页面脚本出错：${errs.join(' | ').slice(0, 400)}`);
  });
  const cells = (await row.locator('td').allInnerTexts()).map((s) => s.trim());
  rec.videoRow = cells;
  if (cells[1] !== EMAIL || cells[3] !== '100%') throw new Error(`视频详情这一行不对：${cells.join(' | ')}`);
  await row.locator('a').click();
  await a.waitForURL(`${ADMIN}/content/${VER}`);
  await a.locator('.cue-pair').nth(4).waitFor({ timeout: 10000 });
  if ((await a.locator('.cue-pair').count()) !== 5 || !(await a.locator('.cue-pair').first().innerText()).includes('真实检查第 1 句')) throw new Error('查看页的原文与译文不对');
  await shot(a, 'view');
  step('搜索测试标题只剩这个视频；详情显示所有者邮箱、100%；查看页 5 句原文与译文对照');

  // 删除
  await a.click('#c-del');
  if (!(await a.locator('#dlg-ok').isDisabled())) throw new Error('没勾选时删除按钮应不能点');
  await a.check('#del-ck');
  await a.click('#dlg-ok');
  await a.locator('#toast').filter({ hasText: AZH['content.delToast'] }).waitFor({ timeout: 10000 });
  await a.waitForURL(`${ADMIN}/content`, { timeout: 10000 });
  step('确认框先勾选“我知道删除后无法恢复”才能删；删除后提示“已删除。”并回到列表（这个视频已没有字幕）');

  const after = (await owner_api.call('GET', `/subtitle-versions/${VER}/cues`)).status;
  rec.db = {
    version: H.sql(`select count(*) from subtitle_versions where id = '${VER}'`),
    cues: H.sql(`select count(*) from translated_cues where version_id = '${VER}'`),
    library: H.sql(`select count(*) from library_items where subtitle_version_id = '${VER}'`),
    track: H.sql(`select count(*) from source_tracks where id = '${TRK}'`),
    publicAfter: H.sql("select count(*) from subtitle_versions where owner_id = 'usr_platform'"),
    publicBefore,
  };
  if (after !== 404) throw new Error(`删除后所有者加载应为 404，实际 ${after}`);
  if (rec.db.version !== '0' || rec.db.cues !== '0' || rec.db.library !== '0' || rec.db.track !== '0') throw new Error(`删除后还有残留：${JSON.stringify(rec.db)}`);
  if (rec.db.publicAfter !== publicBefore) throw new Error(`平台公共字幕数变了：${publicBefore} → ${rec.db.publicAfter}`);
  rec.audit = H.sql(`select string_agg(action, ',' order by id) from admin_audit_log where account = '${SUP}' and target_id = '${VER}'`);
  if (rec.audit !== 'content_view,content_delete') throw new Error(`操作记录不对：${rec.audit}`);
  step('所有者再加载得到“找不到”；字幕、句子、资料库条目、原文都已删除；没有转成平台公共（公共字幕数不变）；操作记录依次是“查看字幕”“删除字幕”');
  rec.pageErrors = errs;
  if (errs.length) throw new Error(`页面脚本出错：${errs.join(' | ')}`);
  rec.result = STATUS.PASS;
} catch (e) {
  rec.result = STATUS.FAIL;
  rec.error = String(e?.message ?? e).slice(0, 500);
  console.error(rec.error);
} finally {
  await browser?.close().catch(() => undefined);
  try {
    cleanup();
    rec.cleanup = `已删除测试字幕与测试视频；已按删除账户的做法删除 ${EMAIL}；已删除 ${SUP} 及其登录 / 锁定记录；后台操作记录按只追加保留`;
  } catch (e) {
    rec.cleanup = `清理失败：${String(e?.message ?? e).slice(0, 200)}`;
    rec.result = STATUS.FAIL;
  }
  save();
  console.log(`${rec.result}，结果已写入 ${OUT}`);
}
