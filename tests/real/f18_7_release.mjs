// F18.7 交付前真实检查（PLAN-010-v1-F18.7 第五节“真实检查”、Q9）：本机开发服务（API 8700、网站 8710、后台网站 8720，开发库 vco，
// 安装包文件夹按配置 release_dir，默认 services/backend/var/releases）。须先迁移开发库、重启开发服务（scripts/dev.sh）再运行。不打开 YouTube / X、不调用模型、不用插件，费用 0。**不改开发库的当前版本**（不发布、不退回）。
// 用后端代码临时建测试超级管理员 rc-sup（初始密码只在本次运行内存里），然后：
//   ① 打开发布管理：当前版本卡与 /extension/latest、开发库一致；文件没有不见（没有“文件不见了”提示）；
//   ② 当前版本的安装包（/extension/files/...，不计下载次数）校验码 = 开发库记录 = 改动前的版本文件 infra/extension-release.json（迁移导入正确）；
//      用户网站安装页显示同一版本与校验码；
//   ③ 上传一个版本号不高的包 → 页面写“版本 … 不高于当前版本 …”，没有留下待发布记录；
//   ④ 上传一个检查能通过的测试包（由本机插件构建 apps/extension/dist 现做：改版本号、去掉开发版构建编号）→“检查通过”→ 点“取消”：
//      待发布记录与文件都删除；
//   ⑤ 当前版本、release_state 版本号都没变。
// 结束时（含出错）删除 rc-sup 及其登录记录、删除本次留下的待发布上传（记录与文件）；后台操作记录只追加，保留。
//   node tests/real/f18_7_release.mjs <结果文件.json>
import { chromium } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { STATUS } from './guard.mjs';
import * as H from './helpers.mjs';

const [OUT] = process.argv.slice(2);
if (!OUT) {
  console.error('用法：node tests/real/f18_7_release.mjs <结果文件.json>');
  process.exit(2);
}
const ADMIN = process.env.VCO_ADMIN_SITE ?? 'http://127.0.0.1:8720';
// 安装包文件夹按开发服务的配置读（release_dir，审查低-8），不写死
let RELEASES = null; // 安装包文件夹：在下面 try 里按开发服务的配置读（release_dir，审查低-8；读不出时照常写结果文件，复核低-2）
const AZH = JSON.parse(fs.readFileSync(new URL('../../apps/admin/src/i18n/zh.json', import.meta.url), 'utf8'));
const T = (k, v = {}) => Object.entries(v).reduce((s, [n, x]) => s.split(`{${n}}`).join(String(x)), AZH[k]);
const SUP = 'rc-sup';
const out = { at: new Date().toISOString(), env: H.ENV.name, results: [] };
const rec = { name: '发布管理：开发服务上当前版本与导入的版本文件一致、下载文件校验码一致；上传检查（不通过 / 通过后取消）不改当前版本（费用 0）', steps: [] };
out.results.push(rec);
const save = () => fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
const shot = (p, name) => p.screenshot({ path: OUT.replace(/\.json$/, `-${name}.png`), fullPage: true }).catch(() => undefined);
const step = (s) => {
  rec.steps.push(s);
  console.log(`· ${s}`);
};
const pw = () => `Rc${crypto.randomBytes(6).toString('hex')}9`;
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const answer = async (id) => (await (await fetch(`${H.ENV.api}/dev/captcha-answer?captcha_id=${encodeURIComponent(id)}`)).json()).answer;
const STATE = () => H.sql("select s.version || '|' || v.version from release_state s join extension_releases v on v.id = s.current_id");

function cleanup() {
  // 本脚本（rc-sup）留下的待发布上传：记录与文件
  if (RELEASES) for (const name of H.sql(`select file_name from extension_releases where status = 'pending' and uploaded_by = '${SUP}'`).split('\n').filter(Boolean)) fs.rmSync(path.join(RELEASES, name), { force: true });
  H.sql(`delete from extension_releases where status = 'pending' and uploaded_by = '${SUP}'`);
  H.sql(`delete from admin_users where account = '${SUP}'`);
  H.sql(`delete from admin_login_failures where account = '${SUP}'`);
}

/** 由本机插件构建现做一个安装包（改版本号；去掉开发版构建编号）。 */
function makePackage(version) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-real-rel-'));
  const src = path.join(dir, 'src');
  fs.cpSync(path.join(H.ROOT, 'apps/extension/dist'), src, { recursive: true });
  const mf = path.join(src, 'manifest.json');
  const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
  m.version = version;
  delete m.version_name;
  fs.writeFileSync(mf, JSON.stringify(m));
  const file = path.join(dir, `vco-extension-${version}.zip`);
  execFileSync('zip', ['-qrX', file, '.'], { cwd: src });
  return file;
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

let browser;
try {
  const problem = H.envProblem();
  if (problem) throw new Error(problem);
  RELEASES = H.pyRun(['-c', 'from vco.app.releases import root\nfrom vco.config import get_settings\nprint(root(get_settings()))']).trim();
  cleanup(); // 上次中断留下的
  rec.stateBefore = STATE();

  const supPw = pw();
  H.pyRun([
    '-c',
    `import sys\nfrom sqlalchemy import select\nfrom vco import security\nfrom vco.db import session_scope\nfrom vco.ids import new_id\nfrom vco.models import AdminRole, AdminUser, AdminUserRole\nwith session_scope() as db:\n    role = db.scalars(select(AdminRole).where(AdminRole.is_super)).one()\n    a = AdminUser(id=new_id("adm"), account="${SUP}", display_name="真实检查", password_hash=security.hash_password(sys.argv[1]), must_change_password=True)\n    db.add(a)\n    db.flush()\n    db.add(AdminUserRole(admin_id=a.id, role_id=role.id))`,
    supPw,
  ]);
  step(`临时建测试超级管理员 ${SUP}`);

  browser = await chromium.launch();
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

  // ① 发布管理页与 /extension/latest、开发库一致
  await a.goto(`${ADMIN}/release`);
  await a.locator('#rc-h').waitFor({ timeout: 15000 });
  const latest = await (await fetch(`${H.ENV.api}/extension/latest`)).json();
  const [dbVer, dbSha] = H.sql("select v.version || '|' || v.sha256 from release_state s join extension_releases v on v.id = s.current_id").split('|');
  const card = await a.locator('#rc-h').innerText();
  const kv = await a.locator('.kv').innerText();
  if (latest.version !== dbVer || latest.sha256 !== dbSha || !card.includes(dbVer) || !kv.includes(dbSha)) throw new Error(`当前版本不一致：页面“${card}” / 接口 ${latest.version} / 开发库 ${dbVer}`);
  if (await a.locator('#rc-missing').count()) throw new Error('页面提示当前版本的安装包文件不见了');
  rec.current = { version: dbVer, sha256: dbSha, history: await a.locator('table.data tbody tr').count() };
  await shot(a, 'page');
  step(`发布管理：当前版本 ${dbVer}，页面、/extension/latest、开发库一致；文件在；历史 ${rec.current.history} 行`);

  // ② 安装包文件：后端给的 = 开发库记录 = 改动前的版本文件
  const info = JSON.parse(fs.readFileSync(path.join(H.ROOT, 'infra/extension-release.json'), 'utf8'));
  const res = await fetch(`${H.ENV.api}/extension/files/vco-extension-${dbVer}.zip`);
  const body = Buffer.from(await res.arrayBuffer());
  if (res.status !== 200 || sha(body) !== dbSha) throw new Error(`下载 ${res.status}，校验码 ${sha(body)} ≠ ${dbSha}`);
  const imported = rec.current.history === 1;
  if (imported && (info.version !== dbVer || info.sha256 !== dbSha)) throw new Error(`导入的版本 ${dbVer} / ${dbSha} 与版本文件 ${info.version} / ${info.sha256} 不同`);
  const site = await browser.newContext({ locale: 'zh-CN' });
  const sp = await site.newPage();
  await sp.goto(`${H.ENV.site}/install`);
  await sp.locator('.dl-meta').waitFor({ timeout: 15000 });
  const meta = await sp.locator('.dl-meta').innerText();
  if (!meta.includes(dbVer) || !meta.includes(dbSha)) throw new Error(`安装页显示“${meta.replace(/\n/g, ' ')}”`);
  await site.close();
  step(`当前版本安装包 ${res.status}、校验码与开发库一致${imported ? '，也与改动前的版本文件 infra/extension-release.json 一致（迁移导入正确）' : ''}；用户网站安装页显示同一版本与校验码`);

  // ③ 版本号不高 → 说明原因，不留记录
  await a.setInputFiles('#r-file', makePackage(dbVer));
  await a.locator('#up-area .notice.error').waitFor({ timeout: 15000 });
  const err = (await a.locator('#up-area .notice.error').innerText()).trim();
  if (err !== T('release.errVersion', { v: dbVer, c: dbVer })) throw new Error(`版本不高时页面写“${err}”`);
  if (H.sql(`select count(*) from extension_releases where status = 'pending' and uploaded_by = '${SUP}'`) !== '0') throw new Error('检查不通过却留下了待发布记录');
  await a.click('#r-clear');
  step(`上传版本 ${dbVer} 的包：页面“${err}”，没有留下待发布记录`);

  // ④ 能通过的测试包 → 检查通过 → 取消
  const ver = '999.0.0';
  await a.setInputFiles('#r-file', makePackage(ver));
  await a.locator('#r-pub').waitFor({ timeout: 15000 });
  const ok = await a.locator('#up-area').innerText();
  if (!ok.includes(T('release.checkOk')) || !ok.includes(T('release.checkItems', { v: ver, c: dbVer }))) throw new Error(`检查通过时页面写“${ok.slice(0, 200)}”`);
  const pending = H.sql(`select file_name from extension_releases where status = 'pending' and uploaded_by = '${SUP}'`);
  if (!pending || !fs.existsSync(path.join(RELEASES, pending))) throw new Error(`待发布记录或文件不在：${pending}`);
  await shot(a, 'check-ok');
  await a.click('#r-clear');
  await a.locator('#drop').waitFor();
  const gone = await H.waitFor(() => H.sql(`select count(*) from extension_releases where status = 'pending' and uploaded_by = '${SUP}'`), (n) => n === '0', 10000);
  if (!gone.ok || fs.existsSync(path.join(RELEASES, pending))) throw new Error('取消后待发布记录或文件还在');
  step(`上传测试包 ${ver}：页面“检查通过 · 版本 ${ver} 高于当前 ${dbVer}”，文件存到 ${pending}；点“取消”后记录与文件都删除`);

  // ⑤ 当前版本没变
  rec.stateAfter = STATE();
  if (rec.stateAfter !== rec.stateBefore) throw new Error(`当前版本被改了：${rec.stateBefore} → ${rec.stateAfter}`);
  step('当前版本与版本号没变（没有发布、没有退回）');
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
    rec.cleanup = `已删除 ${SUP} 及其登录 / 锁定记录与本次留下的待发布上传；当前版本未改；后台操作记录按只追加保留`;
  } catch (e) {
    rec.cleanup = `清理失败：${String(e?.message ?? e).slice(0, 200)}`;
    rec.result = STATUS.FAIL;
  }
  save();
  console.log(`${rec.result}，结果已写入 ${OUT}`);
}
