/**
 * F18.9 管理后台整体验收（PLAN-010-v1-F18.9 F18.9-2、F18.9-3，Q1）：几种角色一起交叉检查 9 个菜单的网页权限（含直接输地址与下一层地址），
 * 超级管理员从登录起经左侧菜单把整个后台走一遍、每页切换中英。预期值按实际代码取（菜单顺序 domain/admin.py MENUS、
 * 地址判断 apps/admin/src/rules.ts resolveMenu、页面标题各页的 <h1>、跨菜单入口 Users.tsx “查看他的字幕”），不按原型或注释。
 * 独立测试服务（scripts/e2e.sh：管理后台 8820、API 8800、数据库 vco_e2e，模拟模型）；数据是模拟数据（tests/dashboard_data.py normal，英文标题）。
 * 开始前清空测试库里的管理员与账户等（同 admin_f18_8.spec.ts），只动 vco_e2e。
 */
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { captchaAnswer } from './helpers/auth';

const ADMIN = 'http://127.0.0.1:8820';
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const BACKEND = path.join(ROOT, 'services/backend');
const EVIDENCE = path.resolve(ROOT, process.env.VCO_EVIDENCE_DIR ?? '.dev-logs/e2e/evidence', 'admin_f18_9');
fs.mkdirSync(EVIDENCE, { recursive: true });
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
const SUPER_PW = 'Admin-pass1';
const NEW_PW = 'Cross-pass9';
const apack = (l: string): Record<string, string> => JSON.parse(fs.readFileSync(path.join(ROOT, `apps/admin/src/i18n/${l}.json`), 'utf8'));
const A = { zh: apack('zh'), en: apack('en') };
type Lang = keyof typeof A;
const T = (k: string, v: Record<string, string | number> = {}, l: Lang = 'zh') => Object.entries(v).reduce((s, [n, x]) => s.split(`{${n}}`).join(String(x)), A[l][k]);
const sql = (q: string) => execFileSync('psql', [DB, '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' }).trim();

// 菜单与顺序：按后端 vco/domain/admin.py MENUS（左侧菜单按这个顺序，menus_of）
const MENUS = ['dashboard', 'ops', 'users', 'content', 'models', 'usage', 'config', 'release', 'perm', 'audit'] as const; // ops 运行状态（ISS-181 S4）
type Menu = (typeof MENUS)[number];
// 各页 <h1> 用的文字（按各页面代码）
const TITLE: Record<Menu, string> = { dashboard: 'd.title', ops: 'ops.title', users: 'users.title', content: 'nav.content', models: 'models.title', usage: 'usage.title', config: 'config.title', release: 'release.title', perm: 'perm.title', audit: 'audit.title' };
// 后台语言包全部键前缀（21 个）：页面上出现“前缀.键名”就是漏翻
const RAW_KEY = new RegExp(`\\b(${[...new Set(Object.keys(A.zh).map((k) => k.split('.')[0]))].join('|')})\\.[a-zA-Z][\\w.]*`, 'g');
const CJK = /[぀-ヿ㐀-鿿＀-￯]/;
// Q1 的两个组合角色
const OPS: Menu[] = ['dashboard', 'users', 'content'];
const TECH: Menu[] = ['models', 'config', 'release'];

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

async function newPage(browser: Browser, opts: { width?: number; locale?: string } = {}) {
  const ctx = await browser.newContext({ viewport: { width: opts.width ?? 1280, height: 900 }, locale: opts.locale ?? 'zh-CN' });
  const p = await ctx.newPage();
  const errs: string[] = [];
  p.on('pageerror', (e) => errs.push(e.message));
  p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errs.push(m.text()); });
  return { p, errs, cap: trackCaptcha(p) };
}

async function login(p: Page, cap: () => Promise<string>, account: string, pw: string) {
  await p.goto(`${ADMIN}/login`);
  await p.fill('#l-acc', account);
  await p.fill('#l-pw', pw);
  await p.fill('#cap', await cap());
  await p.click('#submit');
}

async function changePw(p: Page, old: string, next: string) {
  await expect(p).toHaveURL(`${ADMIN}/password`);
  await p.fill('#p-old', old);
  await p.fill('#p-new', next);
  await p.fill('#p-new2', next);
  await p.click('#submit');
}

/** 超级管理员 admin 登录（第一次把 admin / admin 改成 SUPER_PW）。 */
async function superPage(browser: Browser, opts: { width?: number; locale?: string } = {}) {
  const s = await newPage(browser, opts);
  const first = sql("select must_change_password from admin_users where account = 'admin'") === 't';
  await login(s.p, s.cap, 'admin', first ? 'admin' : SUPER_PW);
  if (first) await changePw(s.p, 'admin', SUPER_PW);
  await expect(s.p).toHaveURL(`${ADMIN}/dashboard`);
  return s;
}

/** 在已登录的后台页面里调后台接口（带后台的防伪记号）。 */
const call = (p: Page, method: string, q: string, body?: unknown) =>
  p.evaluate(async ([m, s, b]) => {
    const csrf = document.cookie.split('; ').find((x) => x.startsWith('vco_admin_csrf='))?.split('=')[1] ?? '';
    const r = await fetch(`/api/v1/admin/${s}`, { method: m as string, credentials: 'include', headers: { 'content-type': 'application/json', 'x-vco-csrf': decodeURIComponent(csrf) }, body: b === undefined ? undefined : JSON.stringify(b) });
    return { status: r.status, body: await r.json() };
  }, [method, q, body] as const);

async function layout(p: Page, lang: Lang) {
  const r = await p.evaluate(([re, cjk]) => {
    // 只跳过语言下拉 #a-lang（选项“中文 / English”本来就两种语言都写）和看不见的元素；其余下拉选项、translate="no" 里的文字都查
    const texts: string[] = [];
    const walk = (n: Node) => {
      if (n.nodeType === Node.ELEMENT_NODE) {
        const e = n as HTMLElement;
        const cs = getComputedStyle(e);
        if (e.matches('#a-lang, script, style') || cs.visibility === 'hidden' || cs.display === 'none' || (e.offsetParent === null && e.tagName !== 'BODY' && e.tagName !== 'OPTION' && cs.position !== 'fixed')) return; // 看不见的（如已隐藏的提示框）不算；下拉选项在 Chromium 里没有 offsetParent，单独放行照样检查
      } else if (n.nodeType === Node.TEXT_NODE) {
        const t = (n.textContent ?? '').trim();
        if (t) texts.push(t);
      }
      n.childNodes.forEach(walk);
    };
    walk(document.body);
    return {
      sw: document.documentElement.scrollWidth,
      cw: document.documentElement.clientWidth,
      lang: document.documentElement.lang,
      raw: document.body.innerText.match(new RegExp(re, 'g')) ?? [],
      cjk: texts.filter((t) => new RegExp(cjk).test(t)).slice(0, 10),
      broken: [...document.images].filter((i) => i.complete && i.naturalWidth === 0).length,
    };
  }, [RAW_KEY.source, CJK.source] as const);
  return { ...r, cjk: lang === 'en' ? r.cjk : [] };
}

/** 超出窗口右边的元素（只列最外层的几个，便于找原因）。 */
const overflowing = (p: Page) =>
  p.evaluate(() => {
    const cw = document.documentElement.clientWidth;
    const out: string[] = [];
    for (const e of document.querySelectorAll<HTMLElement>('body *')) {
      const b = e.getBoundingClientRect();
      if (b.right > cw + 1 && b.width > 0 && !(e.parentElement && e.parentElement.getBoundingClientRect().right > cw + 1)) {
        out.push(`${e.tagName.toLowerCase()}.${[...e.classList].join('.')} right=${Math.round(b.right)} text=${(e.textContent ?? '').trim().slice(0, 40)}`);
      }
      if (out.length >= 6) break;
    }
    return out;
  });

const navHrefs = (p: Page) => p.$$eval('.nav a', (a) => a.map((x) => x.getAttribute('href')));
const pageReady = (p: Page) => expect(p.locator('#main h1').first()).toBeVisible();

test.describe.serial('F18.9 管理后台整体验收', () => {
  let vid = '';
  let sub = '';

  test.beforeAll(async () => {
    sql('truncate admin_audit_log, admin_sessions, admin_login_failures, admin_user_roles, admin_users, admin_roles restart identity cascade');
    sql('delete from rate_limits');
    sql('truncate users, videos, extension_downloads, extension_installs, daily_usage, daily_loads, daily_watch, watch_reports, dashboard_cache restart identity cascade');
    execFileSync(path.join(BACKEND, '.venv/bin/python'), ['-m', 'tests.dashboard_data', 'normal'], {
      cwd: BACKEND, encoding: 'utf8', env: { ...process.env, VCO_DATABASE_URL: DB.replace('postgresql://', 'postgresql+psycopg://') },
    });
    execFileSync('sh', [path.join(ROOT, 'scripts/e2e-stack.sh'), 'restart-api'], { stdio: 'ignore' });
    [vid, sub] = sql("select v.id, s.id from subtitle_versions s join videos v on v.id = s.video_id join translated_cues c on c.version_id = s.id where s.owner_id is not null order by s.id limit 1").split('|');
    expect(vid && sub).toBeTruthy();
  });

  test('网页权限交叉：10 个单菜单 + “运营”“技术” + 同时两个角色 + 超级管理员——左侧菜单、直接输地址（含下一层）、没有权限页、跨菜单入口', async ({ browser }) => {
    test.setTimeout(900_000);
    const { p: s } = await superPage(browser);
    const role = async (name: string, menus: readonly string[]) => {
      const r = await call(s, 'POST', 'roles', { name, menus });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      return r.body.id as string;
    };
    const single: Record<string, string> = {};
    for (const m of MENUS) single[m] = await role(`Only ${m}`, [m]);
    const rOps = await role('Ops', OPS);
    const rTech = await role('Tech', TECH);
    const cases: { account: string; roles: string[]; menus: Menu[] }[] = [
      ...MENUS.map((m) => ({ account: `only.${m}`, roles: [single[m]], menus: [m] as Menu[] })),
      { account: 'ops01', roles: [rOps], menus: OPS },
      { account: 'tech01', roles: [rTech], menus: TECH },
      { account: 'both01', roles: [rOps, rTech], menus: [...OPS, ...TECH] },
      { account: 'admin', roles: [], menus: [...MENUS] },
    ];
    // 每个菜单的地址，看板与内容管理再加下一层（只有这两页读地址后半段：Dashboard.tsx、Content.tsx）
    const addrs: { menu: Menu; url: string }[] = [
      ...MENUS.map((m) => ({ menu: m, url: `/${m}` })),
      { menu: 'dashboard', url: '/dashboard/M3' },
      { menu: 'content', url: `/content/video/${vid}` },
      { menu: 'content', url: `/content/${sub}` },
    ];
    const summary: Record<string, unknown> = {};
    for (const c of cases) {
      const own = MENUS.filter((m) => c.menus.includes(m)); // 按固定顺序
      const first = own[0];
      let p: Page;
      let ctx: BrowserContext | undefined;
      if (c.account === 'admin') {
        p = s;
      } else {
        const r = await call(s, 'POST', 'admins', { account: c.account, display_name: c.account, role_ids: c.roles });
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        const n = await newPage(browser);
        p = n.p;
        ctx = p.context();
        await login(p, n.cap, c.account, r.body.password);
        await changePw(p, r.body.password, NEW_PW);
      }
      await expect(p).toHaveURL(`${ADMIN}/${first}`);
      expect(await navHrefs(p), c.account).toEqual(own.map((m) => `/${m}`));
      for (const a of addrs) {
        const logged = own.includes(a.menu) ? null : p.waitForResponse((r) => r.url().endsWith('/api/v1/admin/audit/denied'));
        await p.goto(`${ADMIN}${a.url}`);
        await logged;
        if (own.includes(a.menu)) {
          await pageReady(p);
          await expect(p.locator('.denied'), `${c.account} ${a.url}`).toHaveCount(0);
          await expect(p.locator('.nav a.active')).toHaveAttribute('href', `/${a.menu}`);
          await expect(p, `${c.account} ${a.url}`).toHaveURL(new RegExp(`^${ADMIN}${a.url}(\\?.*)?$`));
          if (a.url === '/dashboard/M3') await expect(p.locator('[data-def]')).toHaveText(T('m.M3.def'));
          if (a.url.startsWith('/content/video/')) await expect(p.locator('.video-head h1')).toBeVisible();
          if (a.url === `/content/${sub}`) await expect(p.locator('.cue-pair').first()).toBeVisible();
        } else {
          await expect(p.locator('.denied h1'), `${c.account} ${a.url}`).toHaveText(T('denied.title'));
          await expect(p.locator('.denied a')).toHaveAttribute('href', `/${first}`);
          await expect(p.locator('.denied a')).toHaveText(T('denied.back', { m: T(`nav.${first}`) }));
          expect(await navHrefs(p)).toEqual(own.map((m) => `/${m}`));
        }
      }
      // 根地址与不存在的地址：转到自己的第一个菜单（rules.ts resolveMenu）
      for (const u of ['/', '/zz-nowhere']) {
        await p.goto(`${ADMIN}${u}`);
        await expect(p, `${c.account} ${u}`).toHaveURL(`${ADMIN}/${first}`);
      }
      // 跨菜单入口：用户详情“查看他的字幕”只在也有内容管理时显示（Users.tsx）
      if (own.includes('users')) {
        await p.goto(`${ADMIN}/users`);
        await p.locator('[data-u]').first().click();
        await expect(p.locator('#drawer [data-ua="reset"]')).toBeVisible();
        await expect(p.locator('#drawer [data-ua="subs"]'), c.account).toHaveCount(own.includes('content') ? 1 : 0);
      }
      // 打开没有权限的页面都留了记录（每个被拒菜单至少一条）
      if (c.account !== 'admin') {
        const got = sql(`select string_agg(distinct l.target_id, ',' order by l.target_id) from admin_audit_log l join admin_users u on u.id = l.admin_id where u.account = '${c.account}' and l.action = 'access_denied'`);
        expect(got.split(',').filter(Boolean), c.account).toEqual(MENUS.filter((m) => !own.includes(m)).sort());
      }
      summary[c.account] = { nav: own, denied: MENUS.filter((m) => !own.includes(m)) };
      await ctx?.close();
    }

    // 改角色：同时有两个角色的人被去掉“运营”，刷新后菜单少了、内容管理地址变成没有权限；加回去刷新后又能用
    const n = await newPage(browser);
    await login(n.p, n.cap, 'both01', NEW_PW);
    await expect(n.p).toHaveURL(`${ADMIN}/dashboard`);
    const both = async () => (await call(s, 'GET', 'admins')).body.items.find((x: { account: string }) => x.account === 'both01');
    let b = await both();
    expect((await call(s, 'PUT', `admins/${b.id}/roles`, { role_ids: [rTech], version: b.version })).status).toBe(200);
    await n.p.goto(`${ADMIN}/content`);
    await expect(n.p.locator('.denied h1')).toHaveText(T('denied.title'));
    expect(await navHrefs(n.p)).toEqual(TECH.map((m) => `/${m}`));
    b = await both();
    expect((await call(s, 'PUT', `admins/${b.id}/roles`, { role_ids: [rOps, rTech], version: b.version })).status).toBe(200);
    await n.p.reload();
    await pageReady(n.p);
    await expect(n.p.locator('.denied')).toHaveCount(0);
    expect(await navHrefs(n.p)).toEqual([...OPS, ...TECH].map((m) => `/${m}`));
    await n.p.context().close();
    fs.writeFileSync(path.join(EVIDENCE, 'cross.json'), JSON.stringify(summary, null, 2));
    await s.context().close();
  });

  test('整体走查：从登录起经左侧菜单进 10 个菜单，进下一层再返回，每页切换中英、刷新与回登录页保持语言，三种宽度不横向滚动', async ({ browser }) => {
    test.setTimeout(1_200_000);
    const { p, errs, cap } = await newPage(browser);
    await p.goto(`${ADMIN}/login`);
    await expect(p.locator('#a-lang')).toHaveValue('zh');
    const first = sql("select must_change_password from admin_users where account = 'admin'") === 't'; // 单独跑这一项时 admin 还没改过初始密码
    await login(p, cap, 'admin', first ? 'admin' : SUPER_PW);
    if (first) await changePw(p, 'admin', SUPER_PW);
    await expect(p).toHaveURL(`${ADMIN}/dashboard`);
    const findings: string[] = [];

    const check = async (where: string, lang: Lang) => {
      // 已显示的提示框不随切换语言改变（F18.9 发现，登记为问题），等它按时消失（3 秒）后再查
      if (await p.locator('#toast.visible').count()) {
        const t = (await p.locator('#toast').innerText()).trim();
        if (lang === 'en' && CJK.test(t)) findings.push(`${where}：切到英文时正在显示的提示框仍是中文“${t}”（3 秒后消失）`);
        await expect(p.locator('#toast.visible')).toHaveCount(0, { timeout: 5000 });
      }
      for (const w of [1280, 1024, 1440]) {
        await p.setViewportSize({ width: w, height: 900 });
        // 改窗口宽度后图表（Recharts 按容器宽度重画）要一会儿才跟上：最多等 5 秒
        await expect.poll(async () => { const x = await layout(p, lang); return x.sw <= x.cw; }, { timeout: 5000 }).toBe(true).catch(() => undefined);
        const r = await layout(p, lang);
        const wide = r.sw > r.cw ? await overflowing(p) : [];
        expect({ ...r, wide }, `${where} ${lang} ${w}`).toMatchObject({ sw: r.cw, lang: lang === 'zh' ? 'zh-Hans' : 'en', raw: [], cjk: [], broken: 0, wide: [] });
      }
      await p.setViewportSize({ width: 1280, height: 900 });
      // 截图前等页面按 1280 宽排好（宽度回到窗口内、页面高度连续两次不变）
      let last = -1;
      await expect.poll(async () => {
        const x = await p.evaluate(() => ({ ok: document.documentElement.scrollWidth <= document.documentElement.clientWidth, h: document.documentElement.scrollHeight }));
        const stable = x.ok && x.h === last;
        last = x.h;
        return stable;
      }, { timeout: 5000, intervals: [300] }).toBe(true).catch(() => undefined);
    };
    const setLang = async (lang: Lang) => {
      await p.selectOption('#a-lang', lang);
      await expect(p.locator('html')).toHaveAttribute('lang', lang === 'zh' ? 'zh-Hans' : 'en');
    };

    for (const m of MENUS) {
      await p.click(`.nav a[href="/${m}"]`);
      await expect(p).toHaveURL(new RegExp(`/${m}$`));
      await pageReady(p);
      await expect(p.locator('.nav a.active')).toHaveAttribute('href', `/${m}`);
      await expect(p.locator('.nav a.active')).toHaveAttribute('aria-current', 'page');
      for (const lang of ['zh', 'en'] as const) {
        await setLang(lang);
        await expect(p.locator('#main h1').first()).toHaveText(A[lang][TITLE[m]]);
        await expect(p.locator('.nav a.active')).toContainText(A[lang][`nav.${m}`]);
        await expect.poll(() => p.title()).toBe(`${A[lang][`nav.${m}`]} · ${A[lang]['app.name']}`);
        if (m === 'dashboard' || m === 'content' || m === 'audit' || m === 'users') await p.waitForLoadState('networkidle');
        await check(m, lang);
        await p.screenshot({ path: path.join(EVIDENCE, `walk-${m}-${lang}.png`), fullPage: true });
      }
      await setLang('zh');

      // 进下一层再返回
      if (m === 'dashboard') {
        await p.selectOption('#f-country', 'JP');
        await p.click('[data-metric="M20"] .card-go');
        await expect(p).toHaveURL(/\/dashboard\/M20\?.*country=JP/);
        await expect(p.locator('[data-asof]').first()).toBeVisible();
        await expect(p.locator('.nav a.active')).toHaveAttribute('href', '/dashboard');
        await setLang('en');
        await check('dashboard/M20', 'en');
        await p.screenshot({ path: path.join(EVIDENCE, 'walk-dashboard-M20-en.png'), fullPage: true });
        await setLang('zh');
        await p.click('[data-back]');
        await expect(p).toHaveURL(/\/dashboard(\?.*)?$/);
        await expect(p.locator('#f-country')).toHaveValue('JP'); // 返回后筛选还在
      } else if (m === 'content') {
        // 测试库里视频多，先按这个视频的标题（= 编号，tests/dashboard_data.py）搜索，等按这个词查的结果回来再点开
        const searched = p.waitForResponse((r) => r.url().includes('/content/videos?') && new URL(r.url()).searchParams.get('q') === vid);
        await p.fill('#c-q', vid);
        await searched;
        await p.locator(`article[data-video="${vid}"] .card-open`).click({ timeout: 10_000 });
        await expect(p).toHaveURL(`${ADMIN}/content/video/${vid}`);
        // 这个视频的字幕多、分页显示：点第一行的“查看”，按它的地址核对
        const view = p.locator('tbody tr[data-version] a').first();
        const href = (await view.getAttribute('href', { timeout: 10_000 }))!;
        expect(href).toMatch(/^\/content\/[^/]+$/);
        await view.click({ timeout: 10_000 });
        await expect(p).toHaveURL(`${ADMIN}${href}`);
        await expect(p.locator('.cue-pair').first()).toBeVisible();
        await setLang('en');
        await check('content/<sub>', 'en');
        await p.screenshot({ path: path.join(EVIDENCE, 'walk-content-sub-en.png'), fullPage: true });
        await setLang('zh');
        await p.goBack();
        await expect(p).toHaveURL(`${ADMIN}/content/video/${vid}`);
        await p.goBack();
        await expect(p).toHaveURL(new RegExp(`/content(\\?.*)?$`));
        await p.click('[data-ctab="public"]');
        await pageReady(p);
      } else if (m === 'users') {
        await p.locator('[data-u]').first().click({ timeout: 10_000 });
        await expect(p.locator('#drawer [data-ua="subs"]')).toBeVisible();
        await setLang('en');
        await check('users drawer', 'en');
        await setLang('zh');
        await p.click('#drawer [data-ua="subs"]');
        await expect(p).toHaveURL(/\/content\?owner=/);
        await expect(p.locator('.nav a.active')).toHaveAttribute('href', '/content');
      } else if (m === 'usage' || m === 'perm') {
        const attr = m === 'usage' ? 'data-utab' : 'data-ptab';
        const keys = await p.$$eval(`[${attr}]`, (e, a) => e.map((x) => x.getAttribute(a) ?? ''), attr);
        expect(keys, m).toHaveLength(2);
        for (const k of keys) {
          await p.click(`[${attr}="${k}"]`);
          await expect(p.locator(`[${attr}="${k}"]`)).toHaveAttribute('aria-current', 'page');
          await pageReady(p);
          await setLang('en');
          await check(`${m}#${k}`, 'en');
          await setLang('zh');
        }
      }
    }

    // 语言保持：切到英文后刷新仍是英文；退出后登录页也是英文
    await setLang('en');
    await p.reload();
    await pageReady(p);
    await expect(p.locator('html')).toHaveAttribute('lang', 'en');
    await p.click('#logout');
    await expect(p).toHaveURL(`${ADMIN}/login`);
    await expect(p.locator('html')).toHaveAttribute('lang', 'en');
    await expect(p.locator('h1:visible')).toHaveText(A.en['login.title']);
    await expect(p.locator('#a-lang')).toHaveValue('en');
    await check('login', 'en');
    await setLang('zh');
    await expect(p.locator('h1:visible')).toHaveText(A.zh['login.title']);
    expect(errs).toEqual([]);
    fs.writeFileSync(path.join(EVIDENCE, 'walk.json'), JSON.stringify({ menus: MENUS, findings }, null, 2));
    await p.context().close();
  });
});
