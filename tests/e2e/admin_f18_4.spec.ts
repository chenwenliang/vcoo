/**
 * F18.4 模型管理（PLAN-010-v1-F18.4）：已确认原型 PROTO-002-v3 的 A7（模型管理）与 U4（用户设置页改读后台清单），改为对真实后台网站与用户网站。
 * 原型 check.mjs 模型管理的检查（新增：名称带空格 / 重复 / http 地址；在用户设置页查看效果；停用；上移下移）逐项对应到下面。
 * 独立测试服务（scripts/e2e.sh：管理后台 8820、用户网站 8810、API 8800、数据库 vco_e2e，模拟模型）。
 * 测试库的清单在开始前存一份、结束后原样放回（m1.spec.ts 核对设置页下拉内容与顺序，不能被这里的改动影响）。
 */
import { expect, test, type Browser, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { BASE, captchaAnswer, passwordLogin } from './helpers/auth';

const ADMIN = 'http://127.0.0.1:8820';
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
const SUPER_PW = 'Admin-pass1';
const apack = (l: string): Record<string, string> => JSON.parse(fs.readFileSync(path.join(ROOT, `apps/admin/src/i18n/${l}.json`), 'utf8'));
const wpack = (l: string): Record<string, string> => JSON.parse(fs.readFileSync(path.join(ROOT, `packages/i18n/src/${l}.json`), 'utf8'));
const A = { zh: apack('zh'), en: apack('en') };
const W = { zh: wpack('zh'), en: wpack('en'), ja: wpack('ja') };
const T = (k: string) => A.zh[k];
const sql = (q: string) => execFileSync('psql', [DB, '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' }).trim();
const RAW_KEY = /\b(app|lang|common|nav|models|error|audit)\.[a-zA-Z][\w.]*/g;
const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
const uniq = (tag: string) => `e2e-f184-${tag}-${RUN}@example.com`;
const NEW = `e2e-m${RUN}`; // 本次新增的模型名
const OPENAI_TR = ['gpt-4', 'gpt-4-turbo', 'gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4.1-mini', 'gpt-4.1-nano', 'gpt-5', 'gpt-5-mini', 'gpt-5-nano', 'gpt-5.2', 'gpt-5.4-mini', 'gpt-5.4-nano', 'gpt-5.5'];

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

/** 后台登录（第一次把 admin / admin 改成 SUPER_PW），停在模型管理。 */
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
  await p.goto(`${ADMIN}/models`);
  await expect(p.locator('.page-head h1')).toHaveText((opts.lang === 'en' ? A.en : A.zh)['models.title']);
  return { p, errs };
}

/** 用户网站设置页（新账户，没有配置过模型）。 */
async function userSettings(browser: Browser, tab: 'translation' | 'asr', locale = 'zh-CN', email = uniq(`u${Math.floor(Math.random() * 1e6)}`)) {
  const ctx = await browser.newContext({ locale });
  const page = await ctx.newPage();
  await page.goto(`${BASE}/login?next=/settings/${tab}`);
  await passwordLogin(page, email);
  await expect(page).toHaveURL(new RegExp(`/settings/${tab}`));
  await expect(page.locator('#provider')).toBeVisible();
  return { page, email };
}

const options = (page: Page) => page.locator('#model-choice option').allTextContents();
const row = (p: Page, model: string) => p.locator(`tr[data-model="${model}"]`);
const audits = (action: string, label: string) => Number(sql(`select count(*) from admin_audit_log where action = '${action}' and target_label = '${label}'`));

async function layout(p: Page) {
  return p.evaluate((re) => ({
    sw: document.documentElement.scrollWidth,
    cw: document.documentElement.clientWidth,
    raw: document.body.innerText.match(new RegExp(re, 'g')) ?? [],
  }), RAW_KEY.source);
}

test.describe.serial('F18.4 模型管理', () => {
  let snapshot = '';

  test.beforeAll(async () => {
    sql('truncate admin_audit_log, admin_sessions, admin_login_failures, admin_user_roles, admin_users, admin_roles restart identity cascade');
    sql('delete from rate_limits');
    execFileSync('sh', [path.join(ROOT, 'scripts/e2e-stack.sh'), 'restart-api'], { stdio: 'ignore' });
    snapshot = sql('select coalesce(json_agg(t), \'[]\') from model_options t');
    // 测试库经过迁移，是原样导入的清单。不是 33 行 = 上次运行被强行中断、没来得及放回（审查低-5）。恢复办法：只对测试库 vco_e2e
    // 重新做这一步迁移（一定要带上数据库地址，否则会作用在开发库 vco 上，把后台加过的模型删掉；复核低-B）：
    //   cd services/backend && VCO_DATABASE_URL=postgresql+psycopg://vco:vco-dev-only@127.0.0.1:5432/vco_e2e .venv/bin/alembic downgrade e7a9c1d3f5b6
    //   cd services/backend && VCO_DATABASE_URL=postgresql+psycopg://vco:vco-dev-only@127.0.0.1:5432/vco_e2e .venv/bin/alembic upgrade head
    expect(JSON.parse(snapshot), '测试库模型清单不是原样的 33 行（见上方注释的恢复办法）').toHaveLength(33);
  });

  test.afterAll(() => {
    // 放回开始前的清单（含本次新增的、停用的、调过顺序的）；没存到（开始前就失败）就不动
    if (!snapshot) return;
    sql(`begin; delete from model_options; insert into model_options select * from json_populate_recordset(null::model_options, '${snapshot.replace(/'/g, "''")}'); commit;`);
  });

  test('A7 列表：两个页签、每个服务类型一张表、默认选中标记、WhisperX 不能改；中英；1024 / 1280 / 1440 宽', async ({ browser }) => {
    for (const lang of ['zh', 'en'] as const) {
      const { p, errs } = await adminPage(browser, { lang });
      const L = A[lang];
      await expect(p.locator('section[data-group]')).toHaveCount(3);
      await expect(p.locator('#mg-openai_compatible')).toContainText(L['models.proto.openai_compatible']);
      await expect(p.locator('#mg-openai_compatible')).toContainText('https://api.openai.com/v1');
      await expect(p.locator('section[data-group="openai_compatible"] tbody tr')).toHaveCount(14);
      await expect(p.locator('section[data-group="gemini"] tbody tr')).toHaveCount(3);
      await expect(p.locator('section[data-group="anthropic"] tbody tr')).toHaveCount(13);
      await expect(row(p, 'gpt-4o-mini').locator('.badge.amber')).toHaveText(L['models.default']);
      await expect(row(p, 'gpt-4').locator('[data-mv="-1"]')).toBeDisabled();
      await expect(row(p, 'gpt-5.5').locator('[data-mv="1"]')).toBeDisabled();
      await expect(p.locator('#m-preview')).toHaveAttribute('href', `${BASE}/settings/translation`);
      await expect(p.locator('#m-preview')).toHaveAttribute('target', '_blank');
      await p.click('[data-mtab="asr"]');
      await expect(p.locator('section[data-group]')).toHaveCount(2);
      await expect(row(p, 'whisper-large-v3-turbo')).toContainText('https://api.groq.com/openai/v1');
      await expect(row(p, 'whisper-large-v3-turbo').locator('.badge').first()).toHaveText(L['models.tag.recommended']);
      await expect(row(p, 'whisper-1').locator('.clip')).toHaveText(lang === 'en' ? /^Works for subtitles/ : /^实测可用于字幕/);
      // Q7：WhisperX 那一行写明原因，没有编辑 / 停用按钮
      await expect(row(p, 'whisperx')).toContainText(L['models.lockedNote']);
      await expect(row(p, 'whisperx').locator('[data-medit], [data-mtoggle]')).toHaveCount(0);
      for (const w of [1024, 1280, 1440]) {
        await p.setViewportSize({ width: w, height: 900 });
        const l = await layout(p);
        expect(l.sw, `宽 ${w}`).toBeLessThanOrEqual(l.cw);
        expect(l.raw).toEqual([]);
      }
      expect(errs).toEqual([]);
      await p.context().close();
    }
  });

  test('A7 新增：名称带空格 / 重复 / http 地址给出提示、焦点到第一个错处；保存后用户设置页刷新即可选到（U4），提示按界面语言、日文空用英文', async ({ browser }) => {
    const { p, errs } = await adminPage(browser);
    const user = await userSettings(browser, 'translation');
    expect(await options(user.page)).toEqual([...OPENAI_TR, W.zh['settings.modelOther']]);

    await p.click('#m-add');
    await expect(p.locator('#dlg')).toBeVisible();
    await expect(p.locator('#m-model')).toBeFocused();
    await p.click('#dlg-ok');
    await expect(p.locator('#m-model-err')).toHaveText(T('common.required'));
    await p.fill('#m-model', 'deep seek');
    await p.click('#dlg-ok');
    await expect(p.locator('#m-model-err')).toHaveText(T('models.errModel'));
    await p.fill('#m-model', 'GPT-4O');
    await p.click('#dlg-ok');
    await expect(p.locator('#m-model-err')).toHaveText(T('models.errDup'));
    await expect(p.locator('#m-model')).toBeFocused();
    await p.fill('#m-model', NEW);
    await p.fill('#m-ep', 'http://api.example.com/v1');
    await p.click('#dlg-ok');
    await expect(p.locator('#m-ep-err')).toHaveText(T('models.errHttps'));
    await expect(p.locator('#m-ep')).toBeFocused();
    // 换服务类型：提示里的官方地址跟着变
    await p.selectOption('#m-proto', 'gemini');
    await expect(p.locator('#m-ep-def')).toHaveText('https://generativelanguage.googleapis.com');
    await p.selectOption('#m-proto', 'openai_compatible');
    await p.fill('#m-ep', 'https://api.e2e-example.com/v1/');
    await p.selectOption('#m-tag', 'usable');
    await p.fill('#m-hz', '这是测试模型的提示');
    await p.fill('#m-he', 'Hint for the e2e model');
    await p.click('#dlg-ok');
    await expect(p.locator('#toast')).toHaveText(T('models.saved'));
    await expect(p.locator('#dlg')).toHaveCount(0);
    await expect(p.locator('section[data-group="openai_compatible"] tbody tr').last()).toHaveAttribute('data-model', NEW);
    await expect(row(p, NEW)).toContainText('https://api.e2e-example.com/v1');
    expect(audits('model_save', `openai_compatible / ${NEW}`)).toBe(1);

    // U4：刷新用户设置页，最后一个就是新模型（带标签）；选中后自动填地址、显示中文提示
    await user.page.reload();
    await expect(user.page.locator('#model-choice option').nth(OPENAI_TR.length)).toHaveText(`${NEW} · ${W.zh['settings.modelTag.usable']}`);
    await user.page.selectOption('#model-choice', NEW);
    await expect(user.page.locator('#endpoint')).toHaveValue('https://api.e2e-example.com/v1');
    await expect(user.page.locator('#model-choice + small')).toHaveText('这是测试模型的提示');
    const ja = await userSettings(browser, 'translation', 'ja-JP');
    await ja.page.selectOption('#model-choice', NEW);
    await expect(ja.page.locator('#model-choice + small')).toHaveText('Hint for the e2e model'); // 日文没填：看英文
    expect(errs).toEqual([]);
    await Promise.all([p.context().close(), user.page.context().close(), ja.page.context().close()]);
  });

  test('A7 编辑与默认选中：设为默认后原来的默认取消，新用户新建配置时默认选它', async ({ browser }) => {
    const { p } = await adminPage(browser);
    await row(p, NEW).locator('[data-medit]').click();
    await expect(p.locator('#m-proto')).toBeFocused();
    await expect(p.locator('#m-model')).toHaveValue(NEW);
    // 不显示的模型不能新设为默认（用户 2026-10-22 决定）
    await p.check('#m-def');
    await p.uncheck('#m-en');
    await p.click('#dlg-ok');
    await expect(p.locator('#m-def-err')).toHaveText(T('models.errDefaultHidden'));
    await expect(p.locator('#m-def')).toBeFocused();
    await p.check('#m-en');
    await p.click('#dlg-ok');
    await expect(p.locator('#toast')).toHaveText(T('models.saved'));
    await expect(row(p, NEW).locator('.badge.amber')).toHaveText(T('models.default'));
    await expect(row(p, 'gpt-4o-mini').locator('.badge.amber')).toHaveCount(0);
    const user = await userSettings(browser, 'translation');
    await expect(user.page.locator('#model-choice')).toHaveValue(NEW);
    // 改回 gpt-4o-mini 为默认
    await row(p, 'gpt-4o-mini').locator('[data-medit]').click();
    await p.check('#m-def');
    await p.click('#dlg-ok');
    await expect(row(p, 'gpt-4o-mini').locator('.badge.amber')).toHaveText(T('models.default'));
    await Promise.all([p.context().close(), user.page.context().close()]);
  });

  test('A7 停用：先确认（Esc 关闭、焦点回按钮）；停用后用户下拉里没有了，已配置的人照常显示为手填；启用回到原位置', async ({ browser }) => {
    const { p } = await adminPage(browser);
    // 先让一个用户把新模型配好
    const user = await userSettings(browser, 'translation');
    await user.page.selectOption('#model-choice', NEW);
    await user.page.fill('#key', 'sk-e2e-key-12345678');
    await user.page.click('#model-form button[type=submit]');
    await expect(user.page.locator('#key')).toHaveValue('');

    const toggle = row(p, NEW).locator('[data-mtoggle]');
    await toggle.click();
    await expect(p.locator('#dlg-t')).toHaveText(T('models.disableTitle'));
    await expect(p.locator('#dlg .modal-body p').first()).toContainText(NEW);
    await p.keyboard.press('Escape');
    await expect(p.locator('#dlg')).toHaveCount(0);
    await expect(toggle).toBeFocused();
    await toggle.click();
    await p.click('#dlg-ok');
    await expect(p.locator('#toast')).toHaveText(T('models.saved'));
    await expect(row(p, NEW)).toContainText(T('models.hidden'));
    expect(audits('model_disable', `openai_compatible / ${NEW}`)).toBe(1);

    await user.page.reload();
    await expect(user.page.locator('#model-choice')).toHaveValue('__other'); // 已配置的：显示为“其他模型…”加已填名称
    await expect(user.page.locator('#model')).toHaveValue(NEW);
    expect(await user.page.locator('#model-choice option').allTextContents()).not.toContain(`${NEW} · ${W.zh['settings.modelTag.usable']}`);
    const fresh = await userSettings(browser, 'translation');
    expect(await options(fresh.page)).toEqual([...OPENAI_TR, W.zh['settings.modelOther']]);

    await row(p, NEW).locator('[data-mtoggle]').click(); // 启用不需确认
    await expect(p.locator('#toast')).toHaveText(T('models.saved'));
    await expect(p.locator('section[data-group="openai_compatible"] tbody tr').last()).toHaveAttribute('data-model', NEW);
    await fresh.page.reload();
    await expect(fresh.page.locator('#model-choice option').nth(OPENAI_TR.length)).toHaveText(`${NEW} · ${W.zh['settings.modelTag.usable']}`);
    await Promise.all([p.context().close(), user.page.context().close(), fresh.page.context().close()]);
  });

  test('A7 上移下移：用户下拉顺序随之变、焦点留在按钮上、留操作记录（Q4）', async ({ browser }) => {
    const { p } = await adminPage(browser);
    const up = row(p, NEW).locator('[data-mv="-1"]');
    await up.click();
    await expect(p.locator('section[data-group="openai_compatible"] tbody tr').nth(OPENAI_TR.length - 1)).toHaveAttribute('data-model', NEW);
    await expect(up).toBeFocused();
    const user = await userSettings(browser, 'translation');
    expect((await options(user.page)).slice(-3)).toEqual([`${NEW} · ${W.zh['settings.modelTag.usable']}`, 'gpt-5.5', W.zh['settings.modelOther']]);
    await row(p, NEW).locator('[data-mv="1"]').click();
    await expect(p.locator('section[data-group="openai_compatible"] tbody tr').last()).toHaveAttribute('data-model', NEW);
    expect(audits('model_move', `openai_compatible / ${NEW}`)).toBe(2);
    await Promise.all([p.context().close(), user.page.context().close()]);
  });

  test('两人同时改：后保存的提示已被别人修改、对话框里已填的保留；断网：提示稍后再试、什么都不改', async ({ browser }) => {
    const a = await adminPage(browser);
    const b = await adminPage(browser);
    await a.p.locator(`tr[data-model="${NEW}"] [data-medit]`).click();
    await a.p.fill('#m-hz', '甲改的提示');
    await b.p.locator(`tr[data-model="${NEW}"] [data-medit]`).click();
    await b.p.fill('#m-hz', '乙先保存');
    await b.p.click('#dlg-ok');
    await expect(b.p.locator('#toast')).toHaveText(T('models.saved'));
    await a.p.click('#dlg-ok');
    await expect(a.p.locator('#dlg-err')).toHaveText(A.zh['error.admin.conflict']);
    await expect(a.p.locator('#m-hz')).toHaveValue('甲改的提示');
    expect(sql(`select hint_zh from model_options where model = '${NEW}'`)).toBe('乙先保存');
    await a.p.keyboard.press('Escape');
    // 断网
    await a.p.reload();
    await a.p.locator(`tr[data-model="${NEW}"] [data-medit]`).click();
    await a.p.fill('#m-hz', '断网时填的');
    await a.p.route('**/api/v1/admin/models/**', (r) => r.abort());
    await a.p.click('#dlg-ok');
    await expect(a.p.locator('#dlg-err')).toHaveText(T('common.network'));
    await expect(a.p.locator('#m-hz')).toHaveValue('断网时填的');
    expect(sql(`select hint_zh from model_options where model = '${NEW}'`)).toBe('乙先保存');
    await Promise.all([a.p.context().close(), b.p.context().close()]);
  });

  test('Q6 一组全部停用：后台写明用户只能手填，用户那边只剩“其他模型…”输入框；Q5 清单读不出来：提示刷新，已保存的照常', async ({ browser }) => {
    sql("update model_options set enabled = false, version = version + 1 where purpose = 'translation' and protocol = 'gemini'");
    const { p } = await adminPage(browser);
    await expect(p.locator('[data-empty="gemini"]')).toHaveText(T('models.emptyGroup'));
    await expect(p.locator('[data-empty]')).toHaveCount(1);
    const user = await userSettings(browser, 'translation');
    await user.page.selectOption('#provider', 'gemini');
    expect(await options(user.page)).toEqual([W.zh['settings.modelOther']]);
    await expect(user.page.locator('#model')).toBeVisible();
    await expect(user.page.locator('#endpoint')).toHaveValue('https://generativelanguage.googleapis.com');
    sql("update model_options set enabled = true, version = version + 1 where purpose = 'translation' and protocol = 'gemini'");

    // Q5：读清单失败。先保存一份配置（Gemini 原生 + 手填的名称），读不出来时它照常显示、还能保存
    await user.page.fill('#model', 'my-gemini-model');
    await user.page.fill('#key', 'sk-e2e-key-12345678');
    await user.page.click('#model-form button[type=submit]');
    await expect(user.page.locator('#key')).toHaveValue('');
    await user.page.route('**/api/v1/model-options', (r) => r.abort());
    await user.page.reload();
    await expect(user.page.getByRole('alert').filter({ hasText: W.zh['settings.modelListFailed'] })).toBeVisible();
    expect(await options(user.page)).toEqual([W.zh['settings.modelOther']]);
    await expect(user.page.locator('#provider')).toHaveValue('gemini');
    await expect(user.page.locator('#model')).toHaveValue('my-gemini-model');
    await expect(user.page.locator('#endpoint')).toHaveValue('https://generativelanguage.googleapis.com');
    const saved = user.page.waitForResponse((r) => r.url().endsWith('/api/v1/model-profiles') && r.request().method() === 'POST');
    await user.page.fill('#model', 'my-gemini-model-2');
    await user.page.click('#model-form button[type=submit]');
    expect((await saved).status()).toBe(200);
    await Promise.all([p.context().close(), user.page.context().close()]);
  });

  test('没有“模型管理”菜单的管理员：页面是没有权限，接口也拒绝', async ({ browser }) => {
    const { p } = await adminPage(browser);
    const r = await p.evaluate(async () => {
      const csrf = document.cookie.match(/(?:^|; )vco_admin_csrf=([^;]+)/)?.[1] ?? '';
      const h = { 'content-type': 'application/json', 'x-vco-csrf': decodeURIComponent(csrf) };
      const role = await (await fetch('/api/v1/admin/roles', { method: 'POST', headers: h, body: JSON.stringify({ name: 'no-models', menus: ['users'] }) })).json();
      return (await (await fetch('/api/v1/admin/admins', { method: 'POST', headers: h, body: JSON.stringify({ account: 'nomodels', display_name: '', role_ids: [role.id] }) })).json()).password as string;
    });
    const ctx = await browser.newContext({ locale: 'zh-CN' });
    const q = await ctx.newPage();
    const cap = trackCaptcha(q);
    await q.goto(`${ADMIN}/login`);
    await q.fill('#l-acc', 'nomodels');
    await q.fill('#l-pw', r);
    await q.fill('#cap', await cap());
    await q.click('#submit');
    await expect(q).toHaveURL(`${ADMIN}/password`);
    await q.fill('#p-old', r);
    await q.fill('#p-new', 'Other-pass2');
    await q.fill('#p-new2', 'Other-pass2');
    await q.click('#submit');
    await q.goto(`${ADMIN}/models`);
    await expect(q.locator('.denied h1')).toHaveText(T('denied.title'));
    const code = await q.evaluate(async () => (await (await fetch('/api/v1/admin/models')).json()).code);
    expect(code).toBe('admin.forbidden');
    await Promise.all([p.context().close(), ctx.close()]);
  });
});
