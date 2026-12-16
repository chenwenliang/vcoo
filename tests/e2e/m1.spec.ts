/**
 * M1 端到端：真实后端 + 真实网站 + 已加载的插件（Playwright Chromium 独立资料目录）。
 * 模型服务为开发用模拟服务（P3：OpenAI 真实调用未实测）；Google 登录未实测（P1）。
 */
import { chromium, expect, test, type BrowserContext, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sitePaletteViolations } from './site-palette';
import { captchaAnswer, clickLogin, ensureAccount, fillLogin, oldAccount, passwordLogin } from './helpers/auth';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EXT_DIR = path.join(ROOT, 'apps/extension/dist-e2e');
const EXT_ID = fs.readFileSync(path.join(ROOT, 'apps/extension/dev-extension-id.txt'), 'utf8').trim();
const EVIDENCE = path.resolve(ROOT, process.env.VCO_EVIDENCE_DIR ?? 'docs/m1/evidence');
const BASE = 'http://127.0.0.1:8810';
const PALETTE = new Set(['rgb(255, 255, 255)', 'rgb(20, 20, 20)', 'rgb(112, 112, 112)', 'rgb(255, 212, 0)', 'rgba(0, 0, 0, 0)']);

const uniq = () => `e2e-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;

async function withExtension(locale = 'zh-CN'): Promise<BrowserContext> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-e2e-'));
  return chromium.launchPersistentContext(dir, {
    channel: 'chromium',
    locale,
    args: [`--disable-extensions-except=${EXT_DIR}`, `--load-extension=${EXT_DIR}`],
  });
}

async function plain(locale = 'zh-CN', userAgent?: string): Promise<BrowserContext> {
  const b = await chromium.launch({ channel: 'chromium' });
  return b.newContext({ locale, userAgent });
}

async function emailLogin(page: Page, email: string) {
  await passwordLogin(page, email);
}

/** 模型名称是下拉列表；手填时先选“其他模型…”。 */
async function typeModel(page: Page, name: string) {
  if (!(await page.locator('#model').isVisible())) await page.selectOption('#model-choice', '__other');
  await page.fill('#model', name);
}

/** A26：VCO 自身界面只用四色；无阴影、无渐变。返回违规元素描述。 */
async function paletteViolations(page: Page): Promise<string[]> {
  return page.evaluate((allowed) => {
    const ok = new Set(allowed as string[]);
    const out: string[] = [];
    for (const el of Array.from(document.querySelectorAll('body *'))) {
      if (el.closest('video,img,svg image,[data-content-color]')) continue;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      for (const prop of ['color', 'background-color', 'border-top-color'] as const) {
        const v = cs.getPropertyValue(prop);
        if (prop === 'border-top-color' && cs.borderTopStyle === 'none') continue;
        if (!ok.has(v)) out.push(`${el.tagName}.${(el as HTMLElement).className} ${prop}=${v}`);
      }
      if (cs.boxShadow !== 'none') out.push(`${el.tagName} box-shadow`);
      if (cs.backgroundImage.includes('gradient')) out.push(`${el.tagName} gradient`);
    }
    return out.slice(0, 20);
  }, [...PALETTE]);
}

async function noHorizontalOverflow(page: Page) {
  const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(over).toBeLessThanOrEqual(1);
}

async function noRawKeys(page: Page) {
  const text = await page.locator('body').innerText();
  expect(text).not.toMatch(/\b(home|install|login|settings|popup|error|nav|help|illo)\.[a-z]+/);
}

test.describe('网站（未安装插件）', () => {
  for (const [locale, lang, title] of [
    ['zh-CN', 'zh', '在 YouTube 和 X 上，看懂外语视频。'],
    ['en-US', 'en', null],
    ['ja-JP', 'ja', null],
    ['fr-FR', 'en', null],
  ] as const) {
    test(`首页按浏览器语言显示 · ${locale}`, async () => {
      const ctx = await plain(locale);
      const page = await ctx.newPage();
      await page.goto('/');
      await expect(page.locator('html')).toHaveAttribute('lang', { zh: 'zh-CN', en: 'en', ja: 'ja' }[lang]);
      if (title) await expect(page.locator('h1')).toHaveText(title);
      await noRawKeys(page);
      // 首页改版（PLAN-008-v1，原型 PROTO-001-v21 已确认）：四色及其透明度、黑卡片遮罩与阴影，见 site-palette.ts
      expect(await sitePaletteViolations(page)).toEqual([]);
      await page.screenshot({ path: `${EVIDENCE}/home-${locale}.png`, fullPage: true });
      await ctx.close();
    });
  }

  test('页面刚送到时不写死中文语言标记（ISS-101：否则英日界面下 Chrome 提示“翻译此页”）', async () => {
    const ctx = await plain('en-US');
    const page = await ctx.newPage();
    for (const p of ['/', '/install']) {
      const html = await (await page.request.get(p)).text();
      expect(html.match(/<html[^>]*>/)?.[0], p).toBe('<html>');
    }
    await page.goto('/install');
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await ctx.close();
  });

  test('设置 · 账号：长邮箱在卡片里折行，手机宽度三语都不左右滚动，电脑宽度邮箱一行（ISS-102，PROTO-001-v20）', async () => {
    const ctx = await plain('ja-JP');
    const page = await ctx.newPage();
    const email = `yamada.taro.subtitles.${Date.now().toString(36)}@examplecompany.co.jp`; // 不带连字符：浏览器本来只能在连字符处折行，这是最难放下的情况
    await page.goto('/login?next=/settings/account');
    await emailLogin(page, email);
    await expect(page).toHaveURL(/\/settings\/account/);
    const lines = () => page.evaluate(() => { const r = document.createRange(); r.selectNodeContents(document.querySelector('.account-id h3')!); return new Set([...r.getClientRects()].map((x) => Math.round(x.top))).size; });
    for (const lang of ['ja', 'zh', 'en']) {
      await page.selectOption('select.ui-lang', lang);
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(page.locator('.account-id h3')).toHaveText(email);
      await noHorizontalOverflow(page);
      expect(await lines(), `${lang} 手机宽度邮箱折行`).toBeGreaterThan(1);
      await expect(page.locator('.setting-row .badge').first()).toBeInViewport({ ratio: 1 });
      await page.screenshot({ path: `${EVIDENCE}/account-390-${lang}.png`, fullPage: true });
      await page.setViewportSize({ width: 1280, height: 860 });
      expect(await lines(), `${lang} 电脑宽度邮箱一行`).toBe(1);
    }
    await ctx.close();
  });

  test('首页演示录屏位置、键盘可用、窄屏无横向滚动', async () => {
    const ctx = await plain('zh-CN');
    const page = await ctx.newPage();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    await noHorizontalOverflow(page);
    await page.getByRole('button', { name: '如何使用' }).first().click(); // 2026-10-19 用户要求改名（PLAN-008-v1）
    await expect(page.locator('dialog[open]')).toContainText('演示录屏将在正式发布前制作');
    await page.keyboard.press('Escape');
    await expect(page.locator('dialog[open]')).not.toBeVisible();
    await page.screenshot({ path: `${EVIDENCE}/home-narrow.png`, fullPage: true });
    await ctx.close();
  });

  test('安装页：未检测到插件、应用商店未上架只显示直接下载、复制地址', async () => {
    const ctx = await plain('zh-CN');
    const page = await ctx.newPage();
    await page.goto('/install');
    await expect(page.locator('.install-status')).toContainText('未检测到插件');
    // 未完成的步骤显示“未…”，只有检测到真实状态才显示“已…”
    await expect(page.locator('.install-status li .label')).toHaveText(['未检测到插件', '未固定到工具栏', '未登录', '未连接模型']);
    await expect(page.locator('.install-status')).not.toContainText('已登录');
    // 未登录时保留“登录”按钮
    await expect(page.locator('.install-status li').nth(2).getByRole('button', { name: '登录' })).toBeVisible();
    await expect(page.getByRole('tab')).toHaveCount(1);
    await expect(page.getByRole('tab')).toContainText('直接下载安装');
    await expect(page.locator('.tutorial .tut-step')).toHaveCount(6);
    await expect(page.locator('.install-faq details')).toHaveCount(6);
    expect(await sitePaletteViolations(page)).toEqual([]);
    await noRawKeys(page);
    await page.screenshot({ path: `${EVIDENCE}/install-not-installed.png`, fullPage: true });
    await ctx.close();
  });

  test('安装页真实截图（M4.10）：三语截图、第 2 步示意图、切换语言、加载失败隐藏、窄屏、上架后商店组仍是示意图', async () => {
    const SHOTS = [1, 3, 4, 5, 6];
    const DISC = { zh: '截图来自 Mac 版 Chrome，Windows 上外观略有不同；第 2 步为示意图。', en: 'Screenshots are from Chrome on Mac and may look slightly different on Windows. Step 2 is an illustration.', ja: 'スクリーンショットは Mac 版 Chrome のものです。Windows では見た目が少し異なる場合があります。手順 2 はイメージ図です。' };
    const ctx = await plain('zh-CN');
    const page = await ctx.newPage();
    const steps = () =>
      page.evaluate(async () => {
        const imgs = [...document.querySelectorAll<HTMLImageElement>('.tut-step .illo-shot img')];
        imgs.forEach((i) => (i.loading = 'eager'));
        await Promise.all(imgs.map((i) => (i.complete ? 0 : new Promise((r) => (i.onload = i.onerror = r)))));
        return [...document.querySelectorAll('.tutorial .tut-step')].map((s) => {
          const f = s.querySelector('figure');
          const img = f?.querySelector('img');
          return { shot: !!f?.classList.contains('illo-shot'), illo: !!f?.querySelector('.illo-win'), src: img ? new URL(img.currentSrc || 'http://x/').pathname : '', loaded: img ? img.complete && img.naturalWidth > 0 : null, alt: img?.getAttribute('alt'), hidden: f?.getAttribute('aria-hidden'), w: img ? img.getBoundingClientRect().width : 0, nw: img ? img.naturalWidth : 0 };
        });
      });
    await page.goto('/install');
    for (const lang of ['zh', 'en', 'ja'] as const) {
      await page.selectOption('.site-header select.lang-select', lang);
      await expect(page.locator('.install-disclaimer')).toHaveText(DISC[lang]);
      const st = await steps();
      expect(st).toHaveLength(6);
      for (const n of SHOTS) expect(st[n - 1], `${lang} 第 ${n} 步`).toMatchObject({ shot: true, src: `/install/${lang}/dl-${n}.png`, loaded: true, alt: '', hidden: 'true' });
      expect(st[1], `${lang} 第 2 步`).toMatchObject({ shot: false, illo: true });
      // 按 2 倍像素显示、不放大（naturalWidth 已按 2 倍折算成原图一半）
      for (const s of st.filter((x) => x.shot)) expect(s.w).toBeLessThanOrEqual(s.nw + 2.5); // 加左右各 1 像素边框
      expect(st[3].nw, '开发者模式截图按一半大小显示').toBe(320);
      await noRawKeys(page);
      await page.locator('.tutorial').screenshot({ path: `${EVIDENCE}/install-shots-${lang}.png` });
    }
    // 某张截图加载失败：整张图不显示（不出现破图），步骤文字照常
    await page.route('**/install/ja/dl-3.png', (r) => r.abort());
    await page.reload();
    await expect(page.locator('.tutorial .tut-step').nth(2).locator('figure')).toHaveCount(0);
    await expect(page.locator('.tutorial .tut-step').nth(2).locator('h3')).not.toBeEmpty();
    await expect(page.locator('.tutorial .tut-step').nth(3).locator('.illo-shot img')).toBeVisible();
    await page.unroute('**/install/ja/dl-3.png');
    // 手机宽度：截图按比例缩小，不左右滚动
    await page.selectOption('.site-header select.lang-select', 'zh');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await steps();
    await noHorizontalOverflow(page);
    expect(await sitePaletteViolations(page)).toEqual([]);
    await page.screenshot({ path: `${EVIDENCE}/install-shots-390.png`, fullPage: true });
    // 上架后（模拟应用商店已上架）：商店那组仍是示意图，底部说明用原来的说法
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.route('**/api/v1/extension/latest', async (r) => {
      const res = await r.fetch();
      await r.fulfill({ response: res, json: { ...(await res.json()), store_listed: true, store_url: 'https://chromewebstore.google.com/' } });
    });
    await page.reload();
    // 按标题开头找（“直接下载安装”的小字里也有“应用商店”）；等版本信息到了、商店页签出现再点
    await page.getByRole('tab', { name: /^从 Chrome 应用商店安装/ }).click();
    const store = await steps();
    expect(store.every((s) => !s.shot && s.illo), JSON.stringify(store)).toBe(true);
    await expect(page.locator('.install-disclaimer')).toHaveText('本页插图为示意图。');
    await page.getByRole('tab', { name: /^直接下载安装/ }).click();
    await expect(page.locator('.install-disclaimer')).toHaveText(DISC.zh);
    await ctx.close();
  });

  test('非 Chrome 浏览器提示', async () => {
    const ctx = await plain('zh-CN', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14.0; rv:131.0) Gecko/20100101 Firefox/131.0');
    const page = await ctx.newPage();
    await page.goto('/install');
    // 改版（PLAN-008-v1）：原标题区 .install-head 换成星空标题区，提示移到正文最上面
    await expect(page.locator('.install-page > .notice')).toContainText('只支持电脑上的 Chrome');
    await page.screenshot({ path: `${EVIDENCE}/install-not-chrome.png` });
    await ctx.close();
  });

  // F04.9：原“错误验证码、重发冷却”改为密码登录（验证码登录已去掉，PLAN-009-v1-F04.9 Q1）
  test('密码登录：密码错提示、登录后进入原来要去的页面；设置需登录', async () => {
    const ctx = await plain('zh-CN');
    const page = await ctx.newPage();
    await page.goto('/settings/translation');
    await expect(page).toHaveURL(/\/login\?next=/);
    const email = uniq();
    await ensureAccount(email);
    await fillLogin(page, email, 'Wrong-pass1');
    await page.click('#login-form button[type=submit]');
    await expect(page.locator('#login-form .error-text')).toHaveText('邮箱或密码不正确。');
    await passwordLogin(page, email);
    await expect(page).toHaveURL(/\/settings\/translation/);
    await expect(page.locator('.sidebar .profile')).toContainText(email);
    await ctx.close();
  });

  // F04.9（PLAN-009-v1 Q10、PLAN-009-v1-F04.9 Q8）：Google 按钮保留，点击后在按钮下方提示暂时不可用，不再跳转
  test('Google 登录暂时不可用：点击后在按钮下方提示', async () => {
    const ctx = await plain('zh-CN');
    const page = await ctx.newPage();
    await page.goto('/login');
    await page.getByRole('button', { name: '使用 Google 继续' }).click();
    await expect(page.locator('.google-note')).toHaveText('Google 登录暂时不可用，请用邮箱和密码登录。');
    await ctx.close();
  });

  test('模型配置：保存只显示掩码、危险地址被拒、测试连接（模拟服务）、识别不给时间码不可用、删除密钥', async () => {
    const ctx = await plain('zh-CN');
    const page = await ctx.newPage();
    await page.goto('/login?next=/settings/translation');
    await emailLogin(page, uniq());
    await expect(page).toHaveURL(/\/settings\/translation/);
    // 常用模型下拉：按协议列出，默认第一项；切换协议换成新协议的常用模型
    await expect(page.locator('#model-choice')).toHaveValue('gpt-4o-mini');
    await expect(page.locator('#model-choice option')).toHaveText(['gpt-4', 'gpt-4-turbo', 'gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4.1-mini', 'gpt-4.1-nano', 'gpt-5', 'gpt-5-mini', 'gpt-5-nano', 'gpt-5.2', 'gpt-5.4-mini', 'gpt-5.4-nano', 'gpt-5.5', '其他模型…']);
    await page.selectOption('#provider', 'gemini');
    await expect(page.locator('#model-choice')).toHaveValue('gemini-3.8-flash');
    await expect(page.locator('#model-choice option')).toHaveText(['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-3.6-flash', '其他模型…']);
    // Anthropic：按官方模型目录列出当前可用的文字模型，默认 claude-sonnet-5-5（PLAN-006-v2-M4.4-v2）
    await page.selectOption('#provider', 'anthropic');
    await expect(page.locator('#model-choice')).toHaveValue('claude-sonnet-5-5');
    await expect(page.locator('#model-choice option')).toHaveText(['claude-sonnet-5-5', 'claude-sonnet-5', 'claude-sonnet-4-6', 'claude-sonnet-4-5', 'claude-haiku-5-5', 'claude-haiku-4-5', 'claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6', 'claude-fable-5-1', 'claude-fable-5', '其他模型…']);
    await page.selectOption('#provider', 'openai_compatible');
    await expect(page.locator('#model')).toBeHidden();
    // 选择协议自动填入官方地址；用户改过的地址不被覆盖
    await expect(page.locator('#endpoint')).toHaveValue('https://api.openai.com/v1');
    await page.selectOption('#provider', 'gemini');
    await expect(page.locator('#endpoint')).toHaveValue('https://generativelanguage.googleapis.com');
    await page.selectOption('#provider', 'anthropic');
    await expect(page.locator('#endpoint')).toHaveValue('https://api.anthropic.com');
    await page.fill('#endpoint', 'https://my-proxy.example.com/v1');
    await page.selectOption('#provider', 'openai_compatible');
    await expect(page.locator('#endpoint')).toHaveValue('https://my-proxy.example.com/v1');
    await typeModel(page, 'gpt-test');
    await page.fill('#endpoint', 'https://127.0.0.1/v1');
    await page.fill('#key', 'sk-e2e-secret-abcd1234');
    await page.getByRole('button', { name: '保存配置' }).click();
    await expect(page.locator('.error-text')).toContainText('不能使用内网或本机地址');
    await page.fill('#endpoint', 'https://api.example.com/v1');
    await page.getByRole('button', { name: '保存配置' }).click();
    await expect(page.locator('#key')).toHaveAttribute('placeholder', '已保存 ••••1234 · 留空保留');
    await expect(page.locator('#key')).toHaveValue('');
    expect(await page.content()).not.toContain('sk-e2e-secret');
    await expect(page.locator('.panel-head .badge')).toHaveText('待验证');
    await expect(page.locator('.panel-head .badge')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await page.getByRole('button', { name: '测试连接' }).click();
    await expect(page.locator('dialog[open]')).toContainText('可能产生少量费用');
    await page.getByRole('button', { name: '开始测试' }).click();
    await expect(page.locator('.notice[role=status]')).toHaveText('测试通过，可以使用。');
    await expect(page.locator('.panel-head .badge')).toHaveText('已验证');
    // 已验证：统一字幕黄底；待验证/未通过：描边
    await expect(page.locator('.panel-head .badge')).toHaveCSS('background-color', 'rgb(255, 212, 0)');
    // 测试通过后什么都不改、再点保存：不提示“尚未测试”，仍为已验证
    await page.getByRole('button', { name: '保存配置' }).click();
    await expect(page.locator('#toast')).toHaveText('配置已保存。');
    await expect(page.locator('.panel-head .badge')).toHaveText('已验证');
    // 密钥无效
    await typeModel(page, 'fail-auth-model');
    await page.getByRole('button', { name: '测试连接' }).click();
    await page.getByRole('button', { name: '开始测试' }).click();
    await expect(page.locator('.notice[role=status]')).toHaveText('密钥无效或没有权限，请更换密钥。');
    // 语音识别：不给时间码
    await page.getByRole('tab', { name: '语音识别' }).click();
    await expect(page.locator('.panel-head h2')).toHaveText('语音识别');
    // 语音识别的 OpenAI 常用模型；第三方模型给出服务地址提示
    // PLAN-004-v3-S2c：只列能用于字幕的识别模型，带实测标注
    await expect(page.locator('#model-choice option')).toHaveText(['whisper-1 · 可用于字幕', 'whisper-large-v3-turbo · 推荐采用', '其他模型…']);
    await page.selectOption('#model-choice', 'whisper-large-v3-turbo');
    await expect(page.locator('#model-choice + small')).toContainText('Groq');
    await expect(page.locator('#endpoint')).toHaveValue('https://api.groq.com/openai/v1');
    await page.selectOption('#model-choice', 'whisper-1');
    await expect(page.locator('#endpoint')).toHaveValue('https://api.openai.com/v1');
    // 与翻译服务相同的模型名称不允许
    await typeModel(page, 'fail-auth-model');
    await page.fill('#endpoint', 'https://api.example.com/v1');
    await page.fill('#key', 'sk-e2e-asr-key-9999');
    await page.getByRole('button', { name: '保存配置' }).click();
    await expect(page.locator('.error-text')).toHaveText('翻译服务和语音识别不能使用相同的模型名称。');
    await typeModel(page, 'text-only-asr');
    await page.fill('#endpoint', 'https://api.example.com/v1');
    await page.fill('#key', 'sk-e2e-asr-key-9999');
    await page.getByRole('button', { name: '测试连接' }).click();
    await page.getByRole('button', { name: '开始测试' }).click();
    await expect(page.locator('.notice[role=status]')).toContainText('没有返回可靠的时间码');
    await expect(page.locator('.panel-head .badge')).toHaveText('不能用于字幕');
    // 更换地址需重新输入密钥
    await page.fill('#endpoint', 'https://other.example.com/v1');
    await page.getByRole('button', { name: '保存配置' }).click();
    await expect(page.locator('.error-text')).toContainText('请重新输入 API Key');
    await page.fill('#endpoint', 'https://api.example.com/v1');
    await page.getByRole('button', { name: '删除密钥' }).click();
    await page.locator('dialog[open]').getByRole('button', { name: '删除密钥' }).click();
    await expect(page.locator('#key')).toHaveAttribute('placeholder', '输入你的 API Key');
    expect(await paletteViolations(page)).toEqual([]);
    await page.screenshot({ path: `${EVIDENCE}/settings-asr.png`, fullPage: true });
    await ctx.close();
  });

  // ISS-133（PLAN-013-v1）：模型抄回的原文对不上时测试连接不通过；提示文字按已确认 Plan Q1
  for (const [lang, testBtn, runBtn, failed, message, passed, verified] of [
    ['zh', '测试连接', '开始测试', '测试未通过', '能连上这个模型，但它没有按 VCO 的要求回答（没有照原样抄回原文），用来翻译字幕可能整份失败。请换一个模型。', '测试通过，可以使用。', '已验证'],
    ['en', 'Test connection', 'Run test', 'Test failed', 'VCO reached this model, but it did not answer in the required format (it did not copy the original text back exactly), so subtitle translation may fail. Please choose another model.', 'Test passed. Ready to use.', 'Verified'],
    ['ja', '接続テスト', 'テストを実行', 'テスト失敗', 'このモデルには接続できましたが、VCO が求める形式で回答しませんでした（原文をそのまま書き戻していません）。字幕の翻訳に失敗するおそれがあるため、別のモデルを選んでください。', 'テストに合格しました。使用できます。', '確認済み'],
  ] as const) {
    test(`测试连接：抄回的原文对不上时不通过 · ${lang}`, async () => {
      const ctx = await plain('zh-CN');
      const page = await ctx.newPage();
      await page.goto('/login?next=/settings/translation');
      await emailLogin(page, uniq());
      await expect(page).toHaveURL(/\/settings\/translation/);
      await page.selectOption('select.ui-lang', lang);
      await typeModel(page, 'bad-echo-model');
      await page.fill('#endpoint', 'https://api.example.com/v1');
      await page.fill('#key', 'sk-e2e-secret-abcd1234');
      await page.getByRole('button', { name: testBtn, exact: true }).click();
      await page.getByRole('button', { name: runBtn }).click();
      await expect(page.locator('.notice[role=status]')).toHaveText(message);
      await expect(page.locator('.panel-head .badge')).toHaveText(failed);
      await page.screenshot({ path: `${EVIDENCE}/settings-echo-mismatch-${lang}.png`, fullPage: true });
      // 换成照原样抄回的模型：照常通过
      await typeModel(page, 'gpt-test');
      await page.getByRole('button', { name: testBtn, exact: true }).click();
      await page.getByRole('button', { name: runBtn }).click();
      await expect(page.locator('.notice[role=status]')).toHaveText(passed);
      await expect(page.locator('.panel-head .badge')).toHaveText(verified);
      await ctx.close();
    });
  }

  // PLAN-004-v3-S2c：语音识别只列能用于字幕的服务类型与模型，带实测标注与说明
  for (const [locale, rec, usable, other, hintRec, hintW1, hintOther, wxAdd] of [
    ['zh-CN', '推荐采用', '可用于字幕', '其他模型…', '实测最快', '实测可用于字幕，每段约 1–2 秒', '以“测试连接”的结果为准', '准确度接近推荐的服务'],
    ['en-US', 'Recommended', 'Works for subtitles', 'Other model…', 'Fastest in our tests', 'about 1–2 s per segment', 'rely on the “Test connection” result', 'accuracy close to the recommended service'],
    ['ja-JP', 'おすすめ', '字幕に使用可', 'その他のモデル…', '実測で最速', '1 区間あたり約 1〜2 秒', '「接続テスト」の結果に従います', '精度はおすすめのサービスに近く'],
  ] as const) {
    test(`语音识别：推荐采用标注 · ${locale}`, async () => {
      const ctx = await plain(locale);
      const page = await ctx.newPage();
      await page.goto('/login?next=/settings/asr');
      await emailLogin(page, uniq());
      await expect(page).toHaveURL(/\/settings\/asr/);
      // 服务类型只剩 OpenAI 兼容与 WhisperX（自建）；不能用于字幕的模型不列出
      await expect(page.locator('#provider option')).toHaveCount(2);
      await expect(page.locator('#provider option[value=gemini], #provider option[value=anthropic]')).toHaveCount(0);
      await expect(page.locator('#model-choice option')).toHaveText([`whisper-1 · ${usable}`, `whisper-large-v3-turbo · ${rec}`, other]);
      await expect(page.locator('#model-choice')).toHaveValue('whisper-1'); // 新建默认仍是 whisper-1（Q2）
      await expect(page.locator('#model-choice + small')).toContainText(hintW1);
      await expect(page.locator('#model-choice + small .badge')).toHaveCount(0);
      await page.selectOption('#model-choice', 'whisper-large-v3-turbo');
      await expect(page.locator('#model-choice + small .badge')).toHaveText(rec);
      await expect(page.locator('#model-choice + small')).toContainText(hintRec);
      await page.screenshot({ path: `${EVIDENCE}/settings-asr-recommended-${locale}.png`, fullPage: true });
      await page.selectOption('#model-choice', '__other');
      await expect(page.locator('#model + small')).toContainText(hintOther);
      await page.selectOption('#provider', 'whisperx');
      await expect(page.locator('#endpoint + small')).toContainText(wxAdd);
      // 窄屏：没有横向滚动
      await page.setViewportSize({ width: 375, height: 800 });
      await page.selectOption('#provider', 'openai_compatible');
      await page.selectOption('#model-choice', 'whisper-large-v3-turbo');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await page.screenshot({ path: `${EVIDENCE}/settings-asr-recommended-narrow-${locale}.png`, fullPage: true });
      if (locale === 'zh-CN') {
        // 翻译页服务类型不变（三种），模型没有标注
        await page.setViewportSize({ width: 1280, height: 800 });
        await page.getByRole('tab', { name: '翻译服务' }).click();
        await expect(page.locator('#provider option')).toHaveCount(3);
        await expect(page.locator('#model-choice option', { hasText: '·' })).toHaveCount(0);
        // 以前已保存的识别配置（现已不列出的服务类型 / 模型）：照常显示服务类型与模型（手填形式），可以改成别的
        const saveOld = (protocol: string, endpoint: string, model: string) =>
          page.evaluate(async (b) => {
            const csrf = document.cookie.match(/(?:^|; )vco_csrf=([^;]+)/)?.[1] ?? '';
            const r = await fetch('/api/v1/model-profiles', { method: 'POST', headers: { 'content-type': 'application/json', 'x-vco-csrf': decodeURIComponent(csrf) }, body: JSON.stringify({ purpose: 'asr', ...b, api_key: 'old-e2e-key-12345' }) });
            return r.status;
          }, { protocol, endpoint, model });
        const openAsr = async () => {
          await page.reload();
          await page.getByRole('tab', { name: '语音识别' }).click();
        };
        expect(await saveOld('gemini', 'https://generativelanguage.googleapis.com', 'gemini-3.5-transcribe')).toBe(200);
        await openAsr();
        await expect(page.locator('#provider')).toHaveValue('gemini');
        await expect(page.locator('#model')).toHaveValue('gemini-3.5-transcribe');
        await page.getByRole('button', { name: '测试连接' }).click();
        await page.getByRole('button', { name: '开始测试' }).click();
        await expect(page.locator('.notice[role=status]')).toHaveText('免费档每天只能识别 25 段且较慢，不能用于边看边出。本次测试没有发出请求，不产生费用。');
        await page.selectOption('#provider', 'openai_compatible');
        await expect(page.locator('#provider option')).toHaveCount(3); // 旧的服务类型仍可切回
        // 切到 WhisperX 再切回旧的 Gemini 原生：没有默认模型，出现手填框（独立审查 G1）
        await page.selectOption('#provider', 'whisperx');
        await page.selectOption('#provider', 'gemini');
        await expect(page.locator('#model')).toBeVisible();
        await expect(page.locator('#model')).toHaveValue('');
        // Anthropic 原生、OpenAI 兼容 + gpt-transcribe 的旧配置（独立审查 G3）
        expect(await saveOld('anthropic', 'https://api.anthropic.com', 'claude-asr-old')).toBe(200);
        await openAsr();
        await expect(page.locator('#provider')).toHaveValue('anthropic');
        await expect(page.locator('#provider option')).toHaveCount(3);
        await expect(page.locator('#model')).toHaveValue('claude-asr-old');
        expect(await saveOld('openai_compatible', 'https://api.openai.com/v1', 'gpt-transcribe')).toBe(200);
        await openAsr();
        await expect(page.locator('#provider')).toHaveValue('openai_compatible');
        await expect(page.locator('#provider option')).toHaveCount(2);
        await expect(page.locator('#model-choice')).toHaveValue('__other');
        await expect(page.locator('#model')).toHaveValue('gpt-transcribe');
      }
      await ctx.close();
    });
  }

  // PLAN-004-v3-ASR-WhisperX：语音识别可选用户自建的 WhisperX（模拟服务）
  for (const [locale, name, hint] of [
    ['zh-CN', 'WhisperX（自建）', '填写你自建 WhisperX 服务的完整识别地址'],
    ['en-US', 'WhisperX (self-hosted)', 'Enter the full recognition URL of your self-hosted WhisperX service'],
    ['ja-JP', 'WhisperX（セルフホスト）', 'セルフホストの WhisperX サービスの認識 URL'],
  ] as const) {
    test(`语音识别：WhisperX（自建）· ${locale}`, async () => {
      const ctx = await plain(locale);
      const page = await ctx.newPage();
      await page.goto('/login?next=/settings/asr');
      await emailLogin(page, uniq());
      await expect(page).toHaveURL(/\/settings\/asr/);
      await expect(page.locator('#provider option[value=whisperx]')).toHaveText(name);
      await page.selectOption('#provider', 'whisperx');
      await expect(page.locator('#model-choice')).toHaveCount(0); // 自建服务没有“模型”可选
      await expect(page.locator('#endpoint')).toHaveValue('');
      await expect(page.locator('#endpoint + small')).toContainText(hint);
      if (locale !== 'zh-CN') {
        await page.screenshot({ path: `${EVIDENCE}/settings-asr-whisperx-${locale}.png`, fullPage: true });
        await ctx.close();
        return;
      }
      await page.fill('#endpoint', 'https://asr.example.com/asr');
      await page.fill('#key', 'wx-e2e-key-12345');
      await page.getByRole('button', { name: '测试连接' }).click();
      await page.getByRole('button', { name: '开始测试' }).click();
      await expect(page.locator('.notice[role=status]')).toHaveText('测试通过，可以使用。');
      await expect(page.locator('.panel-head .badge')).toHaveText('已验证');
      await page.reload();
      await expect(page.locator('#provider')).toHaveValue('whisperx');
      await expect(page.locator('#endpoint')).toHaveValue('https://asr.example.com/asr');
      // 翻译页没有这个选项
      await page.getByRole('tab', { name: '翻译服务' }).click();
      await expect(page.locator('#provider option[value=whisperx]')).toHaveCount(0);
      // 切回 OpenAI 兼容：恢复模型下拉
      await page.getByRole('tab', { name: '语音识别' }).click();
      await expect(page.locator('#endpoint')).toHaveValue('https://asr.example.com/asr'); // 等已保存的配置载入完
      await page.selectOption('#provider', 'openai_compatible');
      await expect(page.locator('#model-choice')).toHaveValue('whisper-1');
      expect(await paletteViolations(page)).toEqual([]);
      await page.screenshot({ path: `${EVIDENCE}/settings-asr-whisperx-zh-CN.png`, fullPage: true });
      await ctx.close();
    });
  }

  test('观看偏好与账户：保存偏好、界面语言随账户、删除账户', async () => {
    const ctx = await plain('zh-CN');
    const page = await ctx.newPage();
    const email = uniq();
    await page.goto('/login?next=/settings/preferences');
    await emailLogin(page, email);
    await page.selectOption('#default-language', 'ja');
    await page.getByRole('button', { name: '保存偏好' }).click();
    await expect(page.locator('#toast')).toHaveText('偏好已保存。');
    // 保存后可以再次修改：改成其他语言，再改成列表外的语言代码
    await page.selectOption('#default-language', 'ko');
    await expect(page.locator('#default-language')).toHaveValue('ko');
    await page.selectOption('#default-language', '__other');
    await page.fill('#default-language-custom', 'es-419');
    await page.getByRole('button', { name: '保存偏好' }).click();
    await page.reload();
    await expect(page.locator('#default-language')).toHaveValue('__other');
    await expect(page.locator('#default-language-custom')).toHaveValue('es-419');
    await page.selectOption('#default-language', 'ja');
    await page.selectOption('#default-domain', 'finance');
    await page.check('#default-bilingual');
    await page.getByRole('button', { name: '保存偏好' }).click();
    await expect(page.locator('#toast')).toHaveText('偏好已保存。');
    await page.selectOption('#pref-lang', 'en');
    await expect(page.locator('h1')).toHaveText('Settings');
    await page.reload();
    await expect(page.locator('#default-domain')).toHaveValue('finance');
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    // 删除账户
    await page.goto('/settings/account');
    await page.getByRole('button', { name: 'Delete account' }).first().click();
    await page.getByRole('button', { name: 'Delete account permanently' }).click();
    await expect(page).toHaveURL(`${BASE}/`);
    const me = await page.request.get(`${BASE}/api/v1/me`);
    expect(me.status()).toBe(401);
    await ctx.close();
  });
});

test.describe('插件', () => {
  test('安装后打开安装页、网站读到插件状态、面板未登录状态', async () => {
    const ctx = await withExtension('zh-CN');
    const opened = await ctx.waitForEvent('page', { predicate: (p) => p.url().includes('/install?installed=1'), timeout: 15000 });
    await expect(opened.locator('.install-status')).toContainText('已安装');
    await expect(opened.locator('.install-status')).toContainText('直接下载');
    await expect(opened.locator('.install-status')).toContainText(JSON.parse(fs.readFileSync(path.join(ROOT, 'apps/extension/package.json'), 'utf8')).version);
    await opened.screenshot({ path: `${EVIDENCE}/install-detected.png`, fullPage: true });
    const popup = await ctx.newPage();
    await popup.setViewportSize({ width: 360, height: 600 });
    await popup.goto(`chrome-extension://${EXT_ID}/popup.html`);
    await expect(popup.locator('.ext-account')).toHaveText('未登录');
    await expect(popup.getByRole('button', { name: '登录 / 注册' })).toBeVisible();
    await expect(popup.locator('.ext-links button')).toHaveCount(2); // F10.7：任务进度已取消
    expect(await paletteViolations(popup)).toEqual([]);
    await popup.screenshot({ path: `${EVIDENCE}/popup-logged-out.png` });
    await ctx.close();
  });

  test('面板登录桥接：面板 → 网站登录 → 插件登录；网站与面板语言同步；网站退出时插件也退出', async () => {
    const ctx = await withExtension('zh-CN');
    await ctx.waitForEvent('page', { predicate: (p) => p.url().includes('/install'), timeout: 15000 });
    const popup = await ctx.newPage();
    await popup.goto(`chrome-extension://${EXT_ID}/popup.html`);
    const loginPagePromise = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('/login?from=extension'), timeout: 15000 });
    await popup.getByRole('button', { name: '登录 / 注册' }).click();
    const login = await loginPagePromise;
    expect(new URL(login.url()).searchParams.get('cc')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const email = uniq();
    await emailLogin(login, email);
    // 两种合格结果：插件自动打开工具栏面板并关闭登录页；或打不开时网站提示“再点一次 VCO”（Q7a 备选）
    const outcome = await Promise.race([
      login.waitForEvent('close').then(() => 'popup-opened'),
      login.locator('.notice', { hasText: '插件已登录' }).waitFor().then(() => 'reopen-hint'),
    ]);
    test.info().annotations.push({ type: 'bridge-outcome', description: outcome });
    if (outcome === 'reopen-hint') await login.screenshot({ path: `${EVIDENCE}/extension-login-done.png` });
    await popup.reload();
    await expect(popup.locator('.ext-account')).toContainText(email);
    // M2 F07.1 起：已登录面板识别当前标签页的视频；这里当前标签页是面板本身，不是视频页
    await expect(popup.locator('.ext-body')).toContainText('打开一个 YouTube 或 X 视频后再点 VCO。');
    await popup.screenshot({ path: `${EVIDENCE}/popup-logged-in.png` });
    // 安装页显示已登录
    const site = await ctx.newPage();
    await site.goto('/install');
    await expect(site.locator('.install-status li').nth(2)).toHaveClass(/done/);
    await expect(site.locator('.install-status li').nth(2)).toContainText('已登录');
    // 网站切换语言 → 面板同语言
    await site.selectOption('#site-lang', 'ja');
    await expect(site.locator('h1')).toHaveText('VCO をインストール');
    await popup.reload();
    await expect(popup.getByRole('button', { name: 'ログアウト' })).toBeVisible();
    await popup.screenshot({ path: `${EVIDENCE}/popup-logged-in-ja.png` });
    // 面板切换语言 → 网站（登录后随账户）
    await popup.selectOption('#ext-lang', 'en');
    await site.reload();
    await expect(site.locator('h1')).toHaveText('Install VCO');
    // 网站退出 → 插件退出
    await site.goto('/settings/account');
    await site.getByRole('button', { name: 'Log out' }).click();
    await expect(site).toHaveURL(`${BASE}/`);
    await popup.reload();
    await expect(popup.getByRole('button', { name: /Log in/ })).toBeVisible();
    await ctx.close();
  });

  test('只在网站登录：插件自动跟随登录，安装页显示已登录；插件已登录时不重复登录', async () => {
    const ctx = await withExtension('zh-CN');
    const install = await ctx.waitForEvent('page', { predicate: (p) => p.url().includes('/install'), timeout: 15000 });
    await expect(install.locator('.install-status li').nth(2)).toContainText('未登录');
    await expect(install.locator('.install-status li').nth(2).getByRole('button', { name: '登录' })).toBeVisible();
    const site = await ctx.newPage();
    const email = uniq();
    await site.goto('/login?next=/install');
    await emailLogin(site, email);
    await expect(site).toHaveURL(/\/install/);
    await expect(site.locator('.install-status li').nth(2)).toContainText('已登录');
    await expect(site.locator('.install-status li').nth(2)).toHaveClass(/done/);
    const popup = await ctx.newPage();
    await popup.goto(`chrome-extension://${EXT_ID}/popup.html`);
    await expect(popup.locator('.ext-account')).toContainText(email);
    // 再次打开安装页：插件已登录，不再发起新的插件登录
    const before = await site.request.get(`${BASE}/api/v1/me`);
    expect(before.status()).toBe(200);
    let exchanges = 0;
    ctx.on('request', (r) => r.url().includes('/auth/extension/') && exchanges++);
    await site.reload();
    await expect(site.locator('.install-status li').nth(2)).toContainText('已登录');
    await site.waitForTimeout(1000);
    expect(exchanges).toBe(0);
    await site.screenshot({ path: `${EVIDENCE}/install-logged-in-sync.png`, fullPage: true });
    await ctx.close();
  });

  // F04.8（独立审查中-1，用户 2026-10-19 选“这次一起修”）：没同意注册协议时，安装页不让插件跟随登录
  test('补同意前打开安装页：插件不跟随登录；点“登录”先补同意，同意后回安装页、插件登录', async () => {
    const ctx = await withExtension('zh-CN');
    await ctx.waitForEvent('page', { predicate: (p) => p.url().includes('/install'), timeout: 15000 });
    let exchanges = 0;
    ctx.on('request', (r) => r.url().includes('/auth/extension/') && exchanges++);
    const site = await ctx.newPage();
    const email = uniq();
    await site.goto('/login?next=/library');
    await oldAccount(email);
    await fillLogin(site, email);
    await site.click('#login-form button[type=submit]');
    await expect(site.locator('[data-terms-consent]')).toBeVisible(); // 不同意，直接去安装页
    await site.goto('/install');
    await expect(site.locator('.install-status li').nth(2)).toContainText('未登录');
    await site.waitForTimeout(1500);
    expect(exchanges, '没同意协议时不应发起插件登录').toBe(0);
    await site.locator('.install-status li').nth(2).getByRole('button', { name: '登录' }).click();
    await expect(site).toHaveURL(/\/login\?next=%2Finstall|\/login\?next=\/install/);
    await site.locator('[data-terms-consent] .btn.primary').click();
    await expect(site).toHaveURL(/\/install/);
    await expect(site.locator('.install-status li').nth(2)).toContainText('已登录');
    const popup = await ctx.newPage();
    await popup.goto(`chrome-extension://${EXT_ID}/popup.html`);
    await expect(popup.locator('.ext-account')).toContainText(email);
    await ctx.close();
  });

  // F04.9：从插件面板“登录 / 注册”去注册：注册成功后插件登录，成功页不显示“下载插件”
  test('从插件面板注册：注册成功后插件登录；成功页只给“进入我的资料库”', async () => {
    const ctx = await withExtension('zh-CN');
    await ctx.waitForEvent('page', { predicate: (p) => p.url().includes('/install'), timeout: 15000 });
    const popup = await ctx.newPage();
    await popup.goto(`chrome-extension://${EXT_ID}/popup.html`);
    await expect(popup.locator('.ext-body .notice').first()).toHaveText('登录 VCO 后即可在当前页面翻译。还没有账户？点“登录 / 注册”，用邮箱注册即可。');
    const lp = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('from=extension'), timeout: 15000 });
    await popup.getByRole('button', { name: '登录 / 注册' }).click();
    const login = await lp;
    await login.getByRole('link', { name: '注册' }).click();
    await expect(login).toHaveURL(/\/register\?.*from=extension/);
    const email = uniq();
    await login.fill('#email', email);
    await login.fill('#password', 'Secret-1');
    await login.fill('#confirm', 'Secret-1');
    await login.fill('#captcha', await captchaAnswer((await login.locator('img[data-captcha-id]').getAttribute('data-captcha-id'))!));
    await login.check('#agree');
    await login.click('#register-form button[type=submit]');
    const done = login.locator('[data-register-done]');
    await expect(done.locator('h1')).toHaveText('注册成功').catch((e) => {
      if (!login.isClosed()) throw e; // 插件面板重新打开后登录页会被关掉
    });
    if (!login.isClosed()) await expect(done.getByRole('link', { name: '下载最新插件' })).toHaveCount(0);
    const after = await ctx.newPage();
    await after.goto(`chrome-extension://${EXT_ID}/popup.html`);
    await expect(after.locator('.ext-account')).toContainText(email);
    await ctx.close();
  });

  // F04.8（独立审查低-1）：从插件登录时，同意之前插件还没登录
  test('从插件登录需补同意：同意之前插件仍未登录，同意后插件登录', async () => {
    const ctx = await withExtension('zh-CN');
    await ctx.waitForEvent('page', { predicate: (p) => p.url().includes('/install'), timeout: 15000 });
    const popup = await ctx.newPage();
    await popup.goto(`chrome-extension://${EXT_ID}/popup.html`);
    const lp = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('from=extension'), timeout: 15000 });
    await popup.getByRole('button', { name: '登录 / 注册' }).click();
    const login = await lp;
    const email = uniq();
    await oldAccount(email);
    await fillLogin(login, email);
    await login.click('#login-form button[type=submit]');
    await expect(login.locator('[data-terms-consent]')).toBeVisible();
    await login.waitForTimeout(1500);
    const check = await ctx.newPage();
    await check.goto(`chrome-extension://${EXT_ID}/popup.html`);
    await expect(check.locator('.ext-account')).toHaveText('未登录');
    await check.close();
    await login.locator('[data-terms-consent] .btn.primary').click();
    await login.waitForEvent('close').catch(() => undefined);
    const after = await ctx.newPage();
    await after.goto(`chrome-extension://${EXT_ID}/popup.html`);
    await expect(after.locator('.ext-account')).toContainText(email);
    await ctx.close();
  });

  test('重新检测：真实重新读取状态，逐项依次显示结果', async () => {
    const ctx = await withExtension('zh-CN');
    const install = await ctx.waitForEvent('page', { predicate: (p) => p.url().includes('/install'), timeout: 15000 });
    const site = await ctx.newPage();
    await site.goto('/login?next=/install');
    await emailLogin(site, uniq());
    await expect(site.locator('.install-status li').nth(2)).toContainText('已登录');
    await expect(site.locator('.install-status li').nth(3)).toContainText('未连接模型');
    // 在另一个标签页配置并测试模型（安装页不会自动知道）
    const cfg = await ctx.newPage();
    await cfg.goto('/settings/translation');
    await typeModel(cfg, 'gpt-recheck');
    await cfg.fill('#key', 'sk-recheck-key-0001');
    await cfg.getByRole('button', { name: '测试连接' }).click();
    await cfg.getByRole('button', { name: '开始测试' }).click();
    await expect(cfg.locator('.notice[role=status]')).toHaveText('测试通过，可以使用。');
    await site.bringToFront();
    await expect(site.locator('.install-status li').nth(3)).toContainText('未连接模型');
    const btn = site.locator('.install-status').getByRole('button', { name: /重新检测|检测中/ });
    await btn.click();
    await expect(btn).toBeDisabled();
    await expect(btn).toHaveText('检测中…');
    await expect(site.locator('.install-status li.checking').first()).toBeVisible();
    // 依次出结果：最后一项最后出现
    await expect(site.locator('.install-status li').nth(0)).not.toHaveClass(/checking/);
    await expect(site.locator('.install-status [role=status]')).toHaveText('检测完成 · 刚刚', { timeout: 5000 });
    await expect(site.locator('.install-status li.checking')).toHaveCount(0);
    await expect(site.locator('.install-status li').nth(3)).toContainText('已连接模型');
    await expect(btn).toBeEnabled();
    await ctx.close();
    void install;
  });

  test('插件令牌不对网页开放：网页无法读取插件存储，状态查询不含令牌', async () => {
    const ctx = await withExtension('zh-CN');
    const page = await ctx.waitForEvent('page', { predicate: (p) => p.url().includes('/install'), timeout: 15000 });
    const status = await page.evaluate(
      (id) => new Promise((r) => chrome.runtime.sendMessage(id, { type: 'vco.status' }, r)),
      EXT_ID,
    );
    expect(Object.keys(status as object).sort()).toEqual(['build', 'installType', 'installed', 'loggedIn', 'pinned', 'serverOrigin', 'version']);
    const bad = await page.evaluate(
      (id) => new Promise((r) => chrome.runtime.sendMessage(id, { type: 'vco.auth.code', code: 'forged-code-forged-code' }, r)),
      EXT_ID,
    );
    expect(bad).toEqual({ ok: false, error: 'auth.exchange_invalid' });
    await ctx.close();
  });
});

test.describe('下载、版本提示与自建服务', () => {
  // F18.7 起当前版本在数据库（后台“发布管理”发布），不再读 infra/extension-release.json
  const sql = (q: string) => execFileSync('psql', ['postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e', '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' }).trim();
  const currentRelease = () => {
    const [version, sha256] = sql('select v.version, v.sha256 from release_state s join extension_releases v on v.id = s.current_id').split('|');
    return { version, sha256 };
  };

  test('直接下载：版本、大小、校验码与下载文件一致', async () => {
    const ctx = await plain('zh-CN');
    const page = await ctx.newPage();
    await page.goto('/install');
    const release = currentRelease();
    await expect(page.locator('.dl-meta')).toContainText(release.sha256);
    await expect(page.locator('.dl-meta')).toContainText(release.version);
    const href = await page.getByRole('link', { name: '下载 VCO 插件' }).getAttribute('href');
    const res = await page.request.get(`${BASE}${href}`);
    expect(res.status()).toBe(200);
    const crypto = await import('node:crypto');
    expect(crypto.createHash('sha256').update(await res.body()).digest('hex')).toBe(release.sha256);
    await ctx.close();
  });

  test('直接下载版本过旧：安装页与面板都提示新版本', async () => {
    // 测试库里发布一个 9.9.9（文件沿用当前版本的，只看版本号），结束后放回
    const cur = sql('select current_id from release_state');
    sql(`insert into extension_releases (id, version, status, file_name, size_bytes, sha256, notes, published_at) select 'rel_m1_999', '9.9.9', 'published', file_name, size_bytes, sha256, notes, now() from extension_releases where id = '${cur}'`);
    sql("update release_state set current_id = 'rel_m1_999', version = version + 1");
    try {
      const ctx = await withExtension('zh-CN');
      const page = await ctx.waitForEvent('page', { predicate: (p) => p.url().includes('/install'), timeout: 15000 });
      await expect(page.locator('.install-status .notice')).toContainText('有新版本');
      await expect(page.locator('.install-status .notice')).toContainText('9.9.9');
      const popup = await ctx.newPage();
      await popup.goto(`chrome-extension://${EXT_ID}/popup.html`);
      await expect(popup.locator('.ext-body .notice').first()).toContainText('有新版本');
      await popup.screenshot({ path: `${EVIDENCE}/popup-outdated.png` });
      await ctx.close();
    } finally {
      sql(`update release_state set current_id = '${cur}', version = version + 1`);
      sql("delete from extension_releases where id = 'rel_m1_999'");
    }
  });

  test('开发版插件过旧（F16.5）：重新构建后未重新加载时安装页与面板提示，加载最新构建后不提示', async () => {
    // 不改测试服务读取的 dist-e2e：复制一份加载，把“已加载那一版”的编号改成另一个，等同于本机已重新构建、浏览器还没重新加载
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-e2e-ext-'));
    fs.cpSync(EXT_DIR, copy, { recursive: true });
    const manifestFile = path.join(copy, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    const latest = await (await fetch(`${BASE}/api/v1/extension/latest`)).json();
    expect(latest.dev_build).toMatch(/^[0-9a-f]{8}$/);
    expect(manifest.version_name).toBe(`${manifest.version} (${latest.dev_build})`);
    const launch = () =>
      chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'vco-e2e-')), {
        channel: 'chromium',
        locale: 'zh-CN',
        args: [`--disable-extensions-except=${copy}`, `--load-extension=${copy}`],
      });
    try {
      fs.writeFileSync(manifestFile, JSON.stringify({ ...manifest, version_name: `${manifest.version} (00000000)` }));
      const ctx = await launch();
      const page = await ctx.waitForEvent('page', { predicate: (p) => p.url().includes('/install'), timeout: 15000 });
      const notice = page.locator('.install-status .notice', { hasText: '插件已更新，还没重新加载' });
      await expect(notice).toContainText('chrome://extensions');
      await expect(notice.getByRole('button', { name: '复制地址' })).toBeVisible();
      await expect(page.locator('.install-status')).not.toContainText('有新版本');
      await page.screenshot({ path: `${EVIDENCE}/install-dev-stale.png` });
      const popup = await ctx.newPage();
      await popup.goto(`chrome-extension://${EXT_ID}/popup.html`);
      await expect(popup.locator('.ext-body .notice').first()).toContainText('插件已更新，还没重新加载');
      await expect(popup.locator('.ext-body')).not.toContainText('有新版本');
      await popup.screenshot({ path: `${EVIDENCE}/popup-dev-stale.png` });
      await ctx.close();

      // 加载到最新构建（测试浏览器里插件自我重新加载后不会再装回，改为用最新构建重新启动；chrome://extensions 的重新加载按钮由用户验收时实测）
      fs.writeFileSync(manifestFile, JSON.stringify(manifest));
      const fresh = await launch();
      const page2 = await fresh.waitForEvent('page', { predicate: (p) => p.url().includes('/install'), timeout: 15000 });
      await expect(page2.locator('.install-status li').first()).toContainText('已安装');
      await expect(page2.locator('.install-status')).not.toContainText('插件已更新');
      const popup2 = await fresh.newPage();
      await popup2.goto(`chrome-extension://${EXT_ID}/popup.html`);
      await expect(popup2.locator('.ext-head')).toBeVisible();
      await expect(popup2.locator('.ext-body')).not.toContainText('插件已更新');

      // 安装页一直开着：期间重新构建（网站读到的最新编号变了）→ 切回页面出现提示；重新加载后（编号又一致）→ 点“重新检测”提示消失
      const rebuilt = async (route: import('@playwright/test').Route) => {
        const res = await route.fetch();
        await route.fulfill({ response: res, json: { ...(await res.json()), dev_build: 'ffffffff' } });
      };
      await page2.route('**/api/v1/extension/latest', rebuilt);
      await page2.evaluate(() => window.dispatchEvent(new Event('focus')));
      await expect(page2.locator('.install-status .notice', { hasText: '插件已更新，还没重新加载' })).toBeVisible();
      await page2.unroute('**/api/v1/extension/latest', rebuilt);
      await page2.getByRole('button', { name: '重新检测' }).click();
      await expect(page2.locator('.install-status [role=status]')).toHaveText('检测完成 · 刚刚', { timeout: 5000 });
      await expect(page2.locator('.install-status')).not.toContainText('插件已更新');
      await fresh.close();
    } finally {
      fs.rmSync(copy, { recursive: true, force: true });
    }
  });

  test('发布包（清单没有构建编号）在本机开发服务下：安装页与面板都不提示“插件已更新”（M4.9）', async () => {
    const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-e2e-ext-'));
    fs.cpSync(EXT_DIR, copy, { recursive: true });
    const manifestFile = path.join(copy, 'manifest.json');
    const { version_name: _drop, ...release } = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    fs.writeFileSync(manifestFile, JSON.stringify(release));
    try {
      const latest = await (await fetch(`${BASE}/api/v1/extension/latest`)).json();
      expect(latest.dev_build).toMatch(/^[0-9a-f]{8}$/); // 本机确有更新的开发版编号
      const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'vco-e2e-')), {
        channel: 'chromium',
        locale: 'zh-CN',
        args: [`--disable-extensions-except=${copy}`, `--load-extension=${copy}`],
      });
      const page = await ctx.waitForEvent('page', { predicate: (p) => p.url().includes('/install'), timeout: 15000 });
      await expect(page.locator('.install-status li').first()).toContainText('已安装');
      await page.getByRole('button', { name: '重新检测' }).click();
      await expect(page.locator('.install-status [role=status]')).toHaveText('检测完成 · 刚刚', { timeout: 5000 });
      await expect(page.locator('.install-status')).not.toContainText('插件已更新');
      const popup = await ctx.newPage();
      await popup.goto(`chrome-extension://${EXT_ID}/popup.html`);
      await expect(popup.locator('.ext-head')).toBeVisible();
      await expect(popup.locator('.ext-body')).not.toContainText('插件已更新');
      await ctx.close();
    } finally {
      fs.rmSync(copy, { recursive: true, force: true });
    }
  });

  test('高级 · 自建服务：切换后插件退出原服务并改用新地址，跳转新服务登录页', async () => {
    const ctx = await withExtension('zh-CN');
    await ctx.waitForEvent('page', { predicate: (p) => p.url().includes('/install'), timeout: 15000 });
    // 不访问真实外部网站：拦截新服务地址
    await ctx.route('https://vco.example.com/**', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<h1>self-hosted login</h1>' }));
    const page = await ctx.newPage();
    await page.goto('/login?next=/settings/backend');
    await emailLogin(page, uniq());
    await expect(page).toHaveURL(/settings\/backend/);
    await page.selectOption('#instance', 'self');
    await page.fill('#backend-url', 'http://vco.example.com');
    await page.getByRole('button', { name: '切换服务' }).click();
    await expect(page.locator('.error-text')).toHaveText('请输入完整有效的 https 网址。');
    await page.fill('#backend-url', 'https://vco.example.com/some/path');
    await page.getByRole('button', { name: '切换服务' }).click();
    await page.waitForURL('https://vco.example.com/login');
    const popup = await ctx.newPage();
    await popup.goto(`chrome-extension://${EXT_ID}/popup.html`);
    await expect(popup.locator('.ext-body')).toContainText('https://vco.example.com');
    await expect(popup.locator('.ext-account')).toHaveText('未登录');
    await ctx.close();
  });
});

test('操作录屏：首页 → 安装检测 → 面板登录 → 配置模型 → 面板已登录', async () => {
  // 每个关键步骤截取真实画面，再由 scripts/m1-video.sh 合成为逐步演示视频
  const steps = path.join(EVIDENCE, 'video');
  fs.rmSync(steps, { recursive: true, force: true });
  fs.mkdirSync(steps, { recursive: true });
  let n = 0;
  const shot = async (pg: Page) => {
    await pg.waitForTimeout(400);
    await pg.screenshot({ path: path.join(steps, `${String(++n).padStart(2, '0')}.png`) });
  };
  const ctx = await withExtension('zh-CN');
  const install = await ctx.waitForEvent('page', { predicate: (p) => p.url().includes('/install'), timeout: 15000 });
  await install.setViewportSize({ width: 1280, height: 800 });
  await install.goto('/');
  await shot(install);
  await install.goto('/install');
  await shot(install);
  const popup = await ctx.newPage();
  await popup.setViewportSize({ width: 1280, height: 800 });
  await popup.goto(`chrome-extension://${EXT_ID}/popup.html`);
  await shot(popup);
  const lp = ctx.waitForEvent('page', { predicate: (p) => p.url().includes('from=extension'), timeout: 15000 });
  await popup.getByRole('button', { name: '登录 / 注册' }).click();
  const login = await lp;
  await login.setViewportSize({ width: 1280, height: 800 });
  const email = uniq();
  await ensureAccount(email);
  await fillLogin(login, email);
  await shot(login);
  await clickLogin(login);
  await login.waitForEvent('close').catch(() => undefined);
  await popup.reload();
  await shot(popup);
  const site = await ctx.newPage();
  await site.setViewportSize({ width: 1280, height: 800 });
  await site.goto('/settings/translation');
  await typeModel(site, 'gpt-demo');
  await site.fill('#endpoint', 'https://api.example.com/v1');
  await site.fill('#key', 'sk-demo-key-00001234');
  await shot(site);
  await site.getByRole('button', { name: '保存配置' }).click();
  await site.getByRole('button', { name: '测试连接' }).click();
  await shot(site);
  await site.getByRole('button', { name: '开始测试' }).click();
  await expect(site.locator('.notice[role=status]')).toHaveText('测试通过，可以使用。');
  await shot(site);
  await site.goto('/install');
  await expect(site.locator('.install-status li.done')).toHaveCount(3);
  await shot(site);
  await ctx.close();
});
