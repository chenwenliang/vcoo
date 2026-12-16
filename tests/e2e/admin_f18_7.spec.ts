/**
 * F18.7 发布管理（PLAN-010-v1-F18.7）：已确认原型 PROTO-002-v3 的 A10，改为对真实后台网站。
 * 原型 check.mjs 发布管理的检查（不是 zip / 没有清单 / 版本不高 各有说明、中英更新说明必填、发布确认框、历史、退回）逐项对应到下面，
 * 另加 Plan 确认的：拖放与选择文件、更多检查（Q3：连接的网站不是本网站）、退回过的版本号不能再用（Q4）、大小上限（Q7）、取消上传、
 * 两人同时改、断网保留、当前版本的文件不见了（Q1）、中英、三种宽度；以及用户网站与插件：
 * **发布后安装页显示新版本、下载的文件校验码一致；载入旧版插件后面板显示“有新版本”；退回后不提示**。
 * 独立测试服务（scripts/e2e.sh：管理后台 8820、用户网站 8810、API 8800、数据库 vco_e2e、安装包文件夹 .dev-logs/e2e/releases，模拟模型）。
 * 测试用安装包由测试用插件 apps/extension/dist-e2e 现做（改版本号、去掉开发版构建编号），连接测试网站 8810。
 * 开始与结束都把测试库的版本放回迁移导入的那一版（rel_seed），删掉其他版本的记录与文件。
 * 没有“发布管理”菜单时接口的拒绝：后端 test_admin_release.py 权限交叉。
 */
import { chromium, expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BASE, captchaAnswer } from './helpers/auth';

const ADMIN = 'http://127.0.0.1:8820';
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EVIDENCE = path.resolve(ROOT, process.env.VCO_EVIDENCE_DIR ?? '.dev-logs/e2e/evidence', 'admin_f18_7');
fs.mkdirSync(EVIDENCE, { recursive: true });
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
const RELEASES = path.join(ROOT, '.dev-logs/e2e/releases');
const EXT_DIR = path.join(ROOT, 'apps/extension/dist-e2e');
const EXT_ID = fs.readFileSync(path.join(ROOT, 'apps/extension/dev-extension-id.txt'), 'utf8').trim();
const SUPER_PW = 'Admin-pass1';
const apack = (l: string): Record<string, string> => JSON.parse(fs.readFileSync(path.join(ROOT, `apps/admin/src/i18n/${l}.json`), 'utf8'));
const A = { zh: apack('zh'), en: apack('en') };
const upack = (l: string): Record<string, string> => JSON.parse(fs.readFileSync(path.join(ROOT, `packages/i18n/src/${l}.json`), 'utf8'));
const U = { zh: upack('zh'), en: upack('en') };
const fill = (s: string, v: Record<string, string | number>) => Object.entries(v).reduce((x, [n, y]) => x.split(`{${n}}`).join(String(y)), s);
const T = (k: string, v: Record<string, string | number> = {}) => fill(A.zh[k], v);
const sql = (q: string) => execFileSync('psql', [DB, '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' }).trim();
const RAW_KEY = /\b(app|lang|common|nav|release|error|audit|popup)\.[a-zA-Z][\w.]*/g;
const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
const SEED = sql("select version from extension_releases where id = 'rel_seed'");

/** 测试库放回迁移导入的那一版：其他版本的记录与文件全部删掉。 */
function reset() {
  sql("update release_state set current_id = 'rel_seed', version = version + 1");
  sql("delete from extension_releases where id <> 'rel_seed'");
  if (fs.existsSync(RELEASES))
    for (const f of fs.readdirSync(RELEASES, { recursive: true }) as string[]) {
      const p = path.join(RELEASES, f);
      if (fs.statSync(p).isFile() && f !== `vco-extension-${SEED}.zip`) fs.rmSync(p);
    }
}

/** 由测试用插件现做一个安装包（改版本号；去掉开发版构建编号；可另改清单）。 */
function makePackage(version: string, edit: (m: Record<string, unknown>) => void = () => undefined, name = `vco-extension-${version}.zip`): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-rel-'));
  const src = path.join(dir, 'src');
  fs.cpSync(EXT_DIR, src, { recursive: true });
  const mf = path.join(src, 'manifest.json');
  const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
  m.version = version;
  delete m.version_name;
  edit(m);
  fs.writeFileSync(mf, JSON.stringify(m));
  const out = path.join(dir, name);
  execFileSync('zip', ['-qrX', out, '.'], { cwd: src });
  return out;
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

async function adminPage(browser: Browser, opts: { width?: number; lang?: 'zh' | 'en' } = {}) {
  const ctx = await browser.newContext({ viewport: { width: opts.width ?? 1280, height: 900 }, locale: opts.lang === 'en' ? 'en-US' : 'zh-CN' });
  const p = await ctx.newPage();
  const errs: string[] = [];
  p.on('pageerror', (e) => errs.push(e.message));
  const cap = trackCaptcha(p);
  const first = sql("select must_change_password from admin_users where account = 'admin'") === 't';
  await p.goto(`${ADMIN}/login`);
  await p.fill('#l-acc', 'admin');
  await p.fill('#l-pw', first ? 'admin' : SUPER_PW);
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
  await p.goto(`${ADMIN}/release`);
  await expect(p.locator('.page-head h1')).toHaveText((opts.lang === 'en' ? A.en : A.zh)['release.title']);
  await expect(p.locator('#rc-h')).toBeVisible();
  return { p, errs };
}

async function layout(p: Page) {
  return p.evaluate((re) => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, raw: document.body.innerText.match(new RegExp(re, 'g')) ?? [] }), RAW_KEY.source);
}

async function choose(p: Page, file: string) {
  await p.setInputFiles('#r-file', file);
}

/** 拖放一个文件到上传区（原型：拖入或选择）。 */
async function drop(p: Page, file: string) {
  const b64 = fs.readFileSync(file).toString('base64');
  await p.evaluate(
    ([data, name]) => {
      const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], name, { type: 'application/zip' }));
      const el = document.getElementById('drop')!;
      el.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
      el.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    },
    [b64, path.basename(file)],
  );
}

async function upError(p: Page, file: string, text: string) {
  await choose(p, file);
  await expect(p.locator('#up-area .notice.error')).toHaveText(text);
  await expect(p.locator('#r-pub')).toHaveCount(0);
  await p.click('#r-clear');
  await expect(p.locator('#drop')).toBeVisible();
}

async function fillNotes(p: Page, zh = '修正若干问题', en = 'Bug fixes') {
  await p.fill('#n-zh', zh);
  await p.fill('#n-en', en);
}

async function withExtension(dir = EXT_DIR): Promise<BrowserContext> {
  return chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'vco-e2e-')), {
    channel: 'chromium',
    locale: 'zh-CN',
    args: [`--disable-extensions-except=${dir}`, `--load-extension=${dir}`],
  });
}

/** 测试用插件复制一份并改成指定版本（构建编号不变，不触发“开发版过旧”），用来模拟“已经装了更高版本”的人（审查低-7）。 */
function extensionAt(version: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-e2e-ext-'));
  fs.cpSync(EXT_DIR, dir, { recursive: true });
  const mf = path.join(dir, 'manifest.json');
  const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
  m.version_name = String(m.version_name ?? '').replace(m.version, version);
  m.version = version;
  fs.writeFileSync(mf, JSON.stringify(m));
  return dir;
}

/** 插件面板与网站安装页上的“有新版本”提示（直接下载安装的插件，本机版本低于当前版本时才有）。 */
async function newVersionShown(version: string | null, extDir = EXT_DIR) {
  const ctx = await withExtension(extDir);
  const site = await ctx.waitForEvent('page', { predicate: (pg) => pg.url().includes('/install'), timeout: 15000 });
  const popup = await ctx.newPage();
  await popup.goto(`chrome-extension://${EXT_ID}/popup.html`);
  await expect(popup.locator('.ext-body')).toBeVisible();
  await site.reload();
  await expect(site.locator('.install-status')).toBeVisible();
  if (version) {
    await expect(popup.locator('.ext-body .notice').first()).toContainText(U.zh['popup.newVersion']);
    await expect(popup.locator('.ext-body .notice').first()).toContainText(version);
    await expect(site.locator('.install-status .notice')).toContainText(version);
    await popup.screenshot({ path: path.join(EVIDENCE, `popup-new-${version}.png`) });
  } else {
    await expect(popup.locator('.ext-body')).not.toContainText(U.zh['popup.newVersion']);
    await expect(site.locator('.install-status')).not.toContainText(U.zh['install.status.newVersion']);
  }
  await ctx.close();
}

/** 用户网站安装页：显示的版本 / 校验码，下载到的文件校验码一致。 */
async function siteOffers(browser: Browser, version: string, file: Buffer) {
  const ctx = await browser.newContext({ locale: 'zh-CN' });
  const page = await ctx.newPage();
  await page.goto(`${BASE}/install`);
  await expect(page.locator('.dl-meta')).toContainText(version);
  await expect(page.locator('.dl-meta')).toContainText(sha(file));
  const href = await page.getByRole('link', { name: '下载 VCO 插件' }).getAttribute('href');
  const res = await page.request.get(`${BASE}${href}`);
  expect(res.status()).toBe(200);
  expect(sha(await res.body())).toBe(sha(file));
  await ctx.close();
}

test.describe.serial('F18.7 发布管理', () => {
  test.beforeAll(async () => {
    sql('truncate admin_audit_log, admin_sessions, admin_login_failures, admin_user_roles, admin_users, admin_roles restart identity cascade');
    sql('delete from rate_limits');
    reset();
    execFileSync('sh', [path.join(ROOT, 'scripts/e2e-stack.sh'), 'restart-api'], { stdio: 'ignore' });
  });

  test.afterAll(() => {
    reset();
  });

  test('A10 当前版本卡、面板示意与历史（上线当天与改动前相同）', async ({ browser }) => {
    const { p, errs } = await adminPage(browser);
    const seedSha = sql("select sha256 from extension_releases where id = 'rel_seed'");
    await expect(p.locator('#rc-h')).toContainText(SEED);
    await expect(p.locator('.kv')).toContainText(seedSha);
    await expect(p.locator('#rc-missing')).toHaveCount(0);
    await expect(p.locator('.panel-mini')).toContainText(U.zh['popup.newVersion']);
    await expect(p.locator('.panel-mini')).toContainText(U.zh['popup.viewUpdate']);
    await expect(p.locator('table.data tbody tr')).toHaveCount(1);
    await expect(p.locator('table.data tbody tr').first()).toContainText(T('release.isCurrent'));
    await expect(p.locator('[data-rb]')).toHaveCount(0);
    await p.screenshot({ path: path.join(EVIDENCE, '01-initial.png'), fullPage: true });
    expect(errs).toEqual([]);
    await p.context().close();
  });

  test('A10 上传检查：不是 zip、坏 zip、没有清单、版本不高、连接的不是本网站、太大，各有说明，不能发布', async ({ browser }) => {
    const { p, errs } = await adminPage(browser);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-rel-bad-'));
    const txt = path.join(dir, 'notes.txt');
    fs.writeFileSync(txt, 'hello');
    await upError(p, txt, T('release.errZip'));
    const broken = path.join(dir, 'broken.zip');
    fs.writeFileSync(broken, 'not really a zip');
    await upError(p, broken, T('release.errZip'));
    const noManifest = path.join(dir, 'empty.zip');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'x');
    execFileSync('zip', ['-qX', noManifest, 'a.txt'], { cwd: dir });
    await upError(p, noManifest, T('release.errManifest'));
    await upError(p, makePackage(SEED), T('release.errVersion', { v: SEED, c: SEED }));
    await upError(p, makePackage('0.3.0', (m) => ((m.externally_connectable as { matches: string[] }).matches = ['https://evil.example/*'])), T('release.err.wrong_origin', { o: 'https://evil.example', w: BASE }));
    const big = path.join(dir, 'big.zip');
    fs.writeFileSync(big, Buffer.alloc(20 * 1024 * 1024 + 1));
    await upError(p, big, T('release.err.too_large', { n: 20 }));
    expect(sql("select count(*) from extension_releases where status = 'pending'")).toBe('0');
    await p.screenshot({ path: path.join(EVIDENCE, '02-check-failed.png') });
    expect(errs).toEqual([]);
    await p.context().close();
  });

  test('A10 拖入 0.3.0 → 检查通过 → 更新说明必填 → 发布确认 → 网站下载新版、旧版插件面板提示“有新版本”', async ({ browser }) => {
    const { p, errs } = await adminPage(browser);
    const file = makePackage('0.3.0');
    const data = fs.readFileSync(file);
    await drop(p, file);
    await expect(p.locator('#up-area [role="status"]').first()).toContainText(T('release.checkOk'));
    await expect(p.locator('#up-area')).toContainText(T('release.checkItems', { v: '0.3.0', c: SEED }));
    await expect(p.locator('#up-area')).toContainText(sha(data).slice(0, 16));
    await expect(p.locator('#up-area')).toContainText('vco-extension-0.3.0.zip');
    expect(await p.evaluate(() => document.activeElement?.id)).toBe('n-zh');
    // 中英必填
    await p.click('#r-pub');
    await expect(p.locator('#r-err')).toHaveText(T('release.errNotes'));
    await expect(p.locator('#n-zh-err')).toHaveText(T('common.required'));
    await expect(p.locator('#n-en-err')).toHaveText(T('common.required'));
    await fillNotes(p);
    await p.click('#r-pub');
    await expect(p.locator('#dlg-t')).toHaveText(T('release.publishTitle', { v: '0.3.0' }));
    await expect(p.locator('#dlg')).toContainText(T('release.publishBody', { v: '0.3.0' }));
    await expect(p.locator('#dlg .panel-mini')).toContainText('0.3.0');
    await p.screenshot({ path: path.join(EVIDENCE, '03-publish-confirm.png') });
    await p.click('#dlg-ok');
    await expect(p.locator('#toast')).toHaveText(T('release.published', { v: '0.3.0' }));
    await expect(p.locator('#rc-h')).toContainText('0.3.0');
    await expect(p.locator('.kv')).toContainText('修正若干问题');
    await expect(p.locator('table.data tbody tr')).toHaveCount(2);
    await expect(p.locator(`[data-rb="${SEED}"]`)).toBeVisible();
    await expect(p.locator('#drop')).toBeVisible();
    expect(sql("select count(*) from admin_audit_log where action = 'release_publish' and target_label = '0.3.0'")).toBe('1');
    expect(sql("select notes::text from extension_releases where version = '0.3.0'")).toBe('{"en": "Bug fixes", "zh": "修正若干问题"}');
    expect(errs).toEqual([]);
    await p.context().close();
    await siteOffers(browser, '0.3.0', data);
    await newVersionShown('0.3.0');
  });

  test('A10 退回到上一版：网站下载变回、插件不提示降级；退回过的版本号不能再用（Q4）', async ({ browser }) => {
    const { p, errs } = await adminPage(browser);
    await p.click(`[data-rb="${SEED}"]`);
    await expect(p.locator('#dlg-t')).toHaveText(T('release.rollbackTitle', { v: SEED }));
    await expect(p.locator('#dlg')).toContainText(T('release.rollbackBody', { v: SEED, c: '0.3.0' }));
    await p.click('#dlg-ok');
    await expect(p.locator('#toast')).toHaveText(T('release.rolledBack', { v: SEED }));
    await expect(p.locator('#rc-h')).toContainText(SEED);
    await expect(p.locator('[data-rb="0.3.0"]')).toBeVisible();
    expect(sql("select target_label from admin_audit_log where action = 'release_rollback'")).toBe(`0.3.0 → ${SEED}`);
    await upError(p, makePackage('0.3.0'), T('release.err.used_before', { v: '0.3.0', m: '0.3.0' }));
    expect(errs).toEqual([]);
    await p.context().close();
    await siteOffers(browser, SEED, fs.readFileSync(path.join(RELEASES, `vco-extension-${SEED}.zip`)));
    await newVersionShown(null); // 装着 0.2.0 的
    const higher = extensionAt('0.3.0');
    await newVersionShown(null, higher); // 已经装了 0.3.0 的：不提示降级（Plan 第四节）
    fs.rmSync(higher, { recursive: true, force: true });
  });

  test('取消上传：回到上传区，待发布的记录与文件删除', async ({ browser }) => {
    const { p, errs } = await adminPage(browser);
    await choose(p, makePackage('0.3.1'));
    await expect(p.locator('#r-pub')).toBeVisible();
    const id = sql("select id from extension_releases where status = 'pending'");
    expect(fs.existsSync(path.join(RELEASES, 'pending', `${id}.zip`))).toBe(true);
    await p.click('#r-clear');
    await expect(p.locator('#drop')).toBeVisible();
    await expect.poll(() => sql("select count(*) from extension_releases where status = 'pending'")).toBe('0');
    expect(fs.existsSync(path.join(RELEASES, 'pending', `${id}.zip`))).toBe(false);
    expect(errs).toEqual([]);
    await p.context().close();
  });

  test('两人同时改：后操作的提示已被别人修改；断网时提示稍后再试、已填的更新说明保留', async ({ browser }) => {
    const a = await adminPage(browser);
    const b = await adminPage(browser);
    // a 退回到 0.3.0，b 还看着旧页面再退回 → 已被别人修改
    await a.p.click('[data-rb="0.3.0"]');
    await a.p.click('#dlg-ok');
    await expect(a.p.locator('#rc-h')).toContainText('0.3.0');
    await b.p.click('[data-rb="0.3.0"]');
    await b.p.click('#dlg-ok');
    await expect(b.p.locator('#dlg-err')).toHaveText(T('common.conflict'));
    await b.p.click('#dlg .modal-footer .btn:not(.primary)');
    await expect(b.p.locator('#rc-h')).toContainText('0.3.0'); // 已重新读取
    // 断网：上传
    await a.p.route('**/api/v1/admin/release/**', (r) => r.abort());
    await choose(a.p, makePackage('0.4.0'));
    await expect(a.p.locator('#up-area .notice.error')).toHaveText(T('common.network'));
    await a.p.unroute('**/api/v1/admin/release/**');
    await a.p.click('#r-clear');
    // 断网：发布时已填的更新说明保留
    await choose(a.p, makePackage('0.4.0'));
    await fillNotes(a.p, '断网测试', 'Offline test');
    await a.p.click('#r-pub');
    await a.p.route('**/api/v1/admin/release/**', (r) => r.abort());
    await a.p.click('#dlg-ok');
    await expect(a.p.locator('#dlg-err')).toHaveText(T('common.network'));
    await a.p.unroute('**/api/v1/admin/release/**');
    await a.p.click('#dlg .modal-footer .btn:not(.primary)');
    await expect(a.p.locator('#n-zh')).toHaveValue('断网测试');
    await expect(a.p.locator('#n-en')).toHaveValue('Offline test');
    expect(sql("select v.version from release_state s join extension_releases v on v.id = s.current_id")).toBe('0.3.0');
    // 恢复网络后可以发布
    await a.p.click('#r-pub');
    await a.p.click('#dlg-ok');
    await expect(a.p.locator('#toast')).toHaveText(T('release.published', { v: '0.4.0' }));
    expect(a.errs.concat(b.errs)).toEqual([]);
    await a.p.context().close();
    await b.p.context().close();
  });

  test('当前版本的安装包文件不见了（Q1）：后台提示；网站下载不给错包', async ({ browser }) => {
    const current = path.join(RELEASES, 'vco-extension-0.4.0.zip');
    const saved = fs.readFileSync(current);
    fs.rmSync(current);
    try {
      const { p, errs } = await adminPage(browser);
      await expect(p.locator('#rc-missing')).toHaveText(T('release.err.file_missing'));
      const res = await p.request.get(`${BASE}/api/v1/extension/files/vco-extension-0.4.0.zip`);
      expect(res.status()).toBe(503);
      expect((await res.json()).code).toBe('service.unavailable');
      await p.screenshot({ path: path.join(EVIDENCE, '04-file-missing.png') });
      expect(errs).toEqual([]);
      await p.context().close();
    } finally {
      fs.writeFileSync(current, saved);
    }
  });

  test('英文界面：说明文字与失败原因', async ({ browser }) => {
    const { p, errs } = await adminPage(browser, { lang: 'en' });
    await expect(p.locator('.panel-mini')).toContainText(U.en['popup.newVersion']);
    await choose(p, makePackage('0.0.1'));
    await expect(p.locator('#up-area .notice.error')).toHaveText(fill(A.en['release.errVersion'], { v: '0.0.1', c: '0.4.0' }));
    await p.click('#r-clear');
    await choose(p, makePackage('0.5.0', (m) => delete m.key));
    await expect(p.locator('#up-area .notice.error')).toHaveText(A.en['release.err.no_key']);
    expect(errs).toEqual([]);
    await p.context().close();
  });

  for (const lang of ['zh', 'en'] as const)
    for (const width of [1024, 1280, 1440])
      test(`布局：${lang} ${width} 宽不横向滚动、没有漏出的文字键`, async ({ browser }) => {
        const { p, errs } = await adminPage(browser, { width, lang });
        await choose(p, makePackage('0.9.0'));
        await expect(p.locator('#r-pub')).toBeVisible();
        const l = await layout(p);
        expect(l.raw).toEqual([]);
        expect(l.sw).toBeLessThanOrEqual(l.cw);
        if (width === 1280) await p.screenshot({ path: path.join(EVIDENCE, `05-${lang}-1280.png`), fullPage: true });
        await p.click('#r-clear');
        expect(errs).toEqual([]);
        await p.context().close();
      });
});
