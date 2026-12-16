/**
 * 网站改版（PLAN-008-v1，F16.6–F16.10）端到端：按已确认原型 PROTO-001-v21 的检查项（prototypes/PROTO-001-v21/check.mjs）改写成对真实网站的测试。
 * 独立测试服务（scripts/e2e.sh：网站 8810、API 8800，模拟模型）；不加载插件。登录用真实的邮箱 + 密码 + 校验码流程（helpers/auth.ts）。
 */
import { chromium, expect, test, type BrowserContext, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { sitePaletteViolations } from './site-palette';
import { fillLogin, oldAccount, passwordLogin } from './helpers/auth';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EVIDENCE = path.resolve(ROOT, process.env.VCO_EVIDENCE_DIR ?? '.dev-logs/e2e/evidence', 'site');
const BASE = 'http://127.0.0.1:8810';
const PAGES: Record<string, string> = { home: '/', features: '/features', pricing: '/pricing', faq: '/faq', install: '/install', help: '/help' };
const LANGS = ['zh', 'en', 'ja'] as const;
const LOCALE = { zh: 'zh-CN', en: 'en-US', ja: 'ja-JP' } as const;
const SHOT_IDS = ['yt-overlay', 'yt-show', 'x-overlay', 'panel', 'library', 'detail', 'export'];
fs.mkdirSync(EVIDENCE, { recursive: true });

async function ctxFor(lang: (typeof LANGS)[number] = 'zh', opts: { width?: number; reducedMotion?: 'reduce' } = {}): Promise<BrowserContext> {
  const b = await chromium.launch({ channel: 'chromium' });
  const ctx = await b.newContext({ locale: LOCALE[lang], viewport: { width: opts.width ?? 1440, height: 900 }, reducedMotion: opts.reducedMotion });
  await ctx.addInitScript((l) => {
    try {
      if (!localStorage.getItem('vco-ui-lang')) localStorage.setItem('vco-ui-lang', l); // 只设初始语言；之后页面里切换的语言要留住
    } catch {
      /* 无本地存储时跟随浏览器语言（同一语言） */
    }
  }, lang);
  return ctx;
}

async function pageWithErrors(ctx: BrowserContext): Promise<[Page, string[]]> {
  const page = await ctx.newPage();
  const errs: string[] = [];
  page.on('pageerror', (e) => errs.push(e.message));
  // 资源请求失败逐个记下地址（未登录时 /me 返回 401 是正常的登录状态检查，不算错误）
  page.on('response', (r) => r.status() >= 400 && !(r.status() === 401 && /\/api\/v1\/me(\?|$)/.test(r.url())) && errs.push(`${r.status()} ${r.url()}`));
  page.on('console', (m) => m.type() === 'error' && !m.text().startsWith('Failed to load resource') && errs.push(m.text()));
  return [page, errs];
}

/** 把懒加载的图片都滚进视口再等加载完。 */
async function loadAllImages(page: Page) {
  await page.evaluate(async () => {
    const imgs = Array.from(document.images);
    for (const img of imgs) img.loading = 'eager';
    await Promise.all(imgs.map((i) => i.decode().catch(() => undefined)));
  });
}

/** 产品画面的截图：等它换成 src 这张、下载并解码完，返回是否加载成功。换图后 networkidle 会立刻返回、不等新图片（ISS-160）。 */
async function showcaseLoaded(page: Page, src: string): Promise<boolean> {
  const img = page.locator('#show-panel img');
  await expect(img).toHaveAttribute('src', src);
  return img.evaluate((im: HTMLImageElement) => im.decode().then(() => im.naturalWidth > 0, () => false), undefined, { timeout: 5_000 });
}

test.describe('网站改版（PROTO-001-v21）', () => {
  for (const lang of LANGS) {
    test(`每页 × 四种宽度：无错误、不横向滚动、无漏翻、无破图、只用四色 · ${lang}`, async () => {
      test.setTimeout(240_000);
      for (const w of [390, 768, 1280, 1440]) {
        const ctx = await ctxFor(lang, { width: w });
        const [page, errs] = await pageWithErrors(ctx);
        for (const [name, url] of Object.entries(PAGES)) {
          await page.goto(url);
          await expect(page.locator('h1').first()).toBeVisible();
          await loadAllImages(page);
          const r = await page.evaluate(() => ({
            over: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            lang: document.documentElement.lang,
            raw: document.body.innerText.match(/\b(?:site|nav|footer|home|install|help|illo|del|share|exp|act|use|settings)\.[a-zA-Z][\w.-]*/g) ?? [],
            broken: Array.from(document.images).filter((i) => i.complete && i.naturalWidth === 0 && getComputedStyle(i).display !== 'none').map((i) => i.src),
          }));
          const where = `${lang} ${name} ${w}px`;
          expect(r.over, `${where} 横向滚动`).toBeLessThanOrEqual(1);
          expect(r.lang, where).toBe({ zh: 'zh-CN', en: 'en', ja: 'ja' }[lang]);
          expect(r.raw, `${where} 漏翻`).toEqual([]);
          expect(r.broken, `${where} 破图`).toEqual([]);
          expect(await sitePaletteViolations(page), `${where} 颜色`).toEqual([]);
          if (w === 1440 || w === 390) await page.screenshot({ path: path.join(EVIDENCE, `${name}-${lang}-${w}.png`), fullPage: true });
        }
        expect(errs, `${lang} ${w}px 脚本错误`).toEqual([]);
        await ctx.close();
      }
    });
  }

  test('导航：当前页高亮；页头、页脚的链接都通到真实页面；不存在的地址回首页', async () => {
    const ctx = await ctxFor('zh');
    const page = await ctx.newPage();
    for (const [name, url] of Object.entries(PAGES)) {
      if (name === 'home') continue;
      await page.goto(url);
      await expect(page.locator('.site-nav a[aria-current=page]')).toHaveAttribute('href', url);
    }
    await page.goto('/');
    const hrefs = await page.$$eval('header a[href], footer a[href], main a[href^="/"]', (as) => [...new Set(as.map((a) => a.getAttribute('href')!))]);
    expect(hrefs.sort()).toEqual(['/', '/faq', '/features', '/features#s2', '/features#s3', '/features#s5', '/features#s6', '/features#s7', '/help', '/install', '/library', '/login', '/pricing', '/privacy', '/terms'].sort()); // F04.8 页脚加了注册协议、隐私说明
    await page.click('.site-nav >> text=常见问题');
    await expect(page).toHaveURL(/\/faq$/);
    await expect(page.locator('h1')).toHaveText('常见问题');
    await page.click('footer >> text=费用与隐私');
    await expect(page).toHaveURL(/\/pricing$/);
    await expect(page.locator('h1')).toHaveText('费用与隐私');
    await expect.poll(() => page.evaluate(() => window.scrollY), { timeout: 3000 }).toBe(0); // 换页回到顶部
    await page.click('footer >> text=字幕资料库');
    await expect(page).toHaveURL(/\/login/); // 未登录时资料库转到登录
    await page.goto('/no-such-page');
    await expect(page).toHaveURL(`${BASE}/`);
    await ctx.close();
  });

  test('语言切换：页头换成日文、刷新后记住；页脚换成英文；换页后仍是英文', async () => {
    const ctx = await ctxFor('zh');
    const page = await ctx.newPage();
    await page.goto('/');
    await page.selectOption('.site-header select.lang-select', 'ja');
    await expect(page.locator('h1')).toContainText('YouTube と X');
    await page.reload();
    await expect(page.locator('h1')).toContainText('YouTube と X');
    await expect(page.locator('html')).toHaveAttribute('lang', 'ja');
    await page.selectOption('footer select.lang-select', 'en');
    await expect(page.locator('h1')).toContainText('Understand');
    await page.click('.site-nav >> text=FAQ');
    await expect(page.locator('h1')).toHaveText('FAQ');
    await ctx.close();
  });

  test('登录前后：页头与手机菜单显示“登录” / “我的资料库”，并通到对应页面', async () => {
    const ctx = await ctxFor('zh');
    const page = await ctx.newPage();
    await page.goto('/pricing');
    await expect(page.locator('.head-login')).toHaveText('登录');
    await page.click('.head-login');
    await expect(page).toHaveURL(/\/login/);
    const email = `site-${Date.now()}@example.com`;
    await passwordLogin(page, email);
    await expect(page).not.toHaveURL(/\/login/);
    await page.goto('/features');
    await expect(page.locator('.head-login')).toHaveText('我的资料库');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.click('.menu-btn');
    await expect(page.locator('#mobile-nav nav a').last()).toHaveText('我的资料库');
    await page.locator('#mobile-nav nav a').last().click();
    await expect(page).toHaveURL(/\/library$/);
    await page.screenshot({ path: path.join(EVIDENCE, 'logged-in-library.png') });
    await ctx.close();
  });

  test('截图轮播（PLAN-011-v1 / PROTO-001-v24）：5 个页签、没有 YouTube / X 小页签、YouTube 字幕用新截图、首屏大图不变、箭头循环、键盘、不自动播放、加载失败显示占位', async () => {
    const ctx = await ctxFor('zh');
    const page = await ctx.newPage();
    await page.goto('/');
    const sel = () => page.locator('[role=tab][aria-selected=true]');
    const shot = () => page.locator('#show-panel .shot').getAttribute('data-shot');
    await expect(page.locator('[role=tab]')).toHaveText(['YouTube 字幕', 'X 字幕', '插件面板', '资料库', '字幕详情与导出']);
    await expect(page.locator('.showcase .stage button:not(.arrow)')).toHaveCount(0); // 画面上方没有 YouTube / X 小页签（除左右箭头外没有按钮）
    await expect(sel()).toHaveText('YouTube 字幕');
    expect(await shot()).toBe('yt-show');
    expect(await page.locator('.hero-shot .shot').getAttribute('data-shot')).toBe('yt-overlay'); // 首屏大图不变
    await expect(page.locator('.show-cap')).toHaveText('YouTube 的视频下方显示双语字幕，可以拖动、调字号，也可以只看译文。');
    await page.click('.arrow.next');
    await expect(sel()).toHaveText('X 字幕');
    expect(await shot()).toBe('x-overlay');
    await expect(page.locator('.show-cap')).toHaveText('X 帖子里的视频同样在下方显示双语字幕，用法和 YouTube 一样。');
    await page.click('.arrow.next');
    await expect(sel()).toHaveText('插件面板');
    expect(await shot()).toBe('panel');
    await page.click('.arrow.prev');
    await page.click('.arrow.prev');
    await page.click('.arrow.prev');
    await expect(sel()).toHaveText('字幕详情与导出');
    await page.click('[role=tab]:nth-child(4)');
    await expect(sel()).toHaveText('资料库');
    await expect(page.locator('.show-cap')).toContainText('资料库');
    await sel().focus();
    await page.keyboard.press('ArrowRight');
    await expect(sel()).toHaveText('字幕详情与导出');
    expect(await page.evaluate(() => document.activeElement?.getAttribute('aria-selected'))).toBe('true');
    await page.keyboard.press('Home');
    await expect(sel()).toHaveText('YouTube 字幕');
    await page.keyboard.press('End');
    await expect(sel()).toHaveText('字幕详情与导出');
    await page.keyboard.press('Home');
    await page.keyboard.press('ArrowLeft');
    await expect(sel()).toHaveText('字幕详情与导出'); // 第一个按左键到最后一个
    await page.keyboard.press('Home');
    await page.waitForTimeout(7000);
    await expect(sel()).toHaveText('YouTube 字幕'); // 不自动播放
    // 每个画面都是本语言的真实截图并已加载
    for (const [i, id] of ['yt-show', 'x-overlay', 'panel', 'library', 'detail'].entries()) {
      await page.click(`[role=tab]:nth-child(${i + 1})`);
      expect(await showcaseLoaded(page, `/site/shots/zh/${id}.webp`), id).toBe(true);
    }
    // 在页面上直接切到 English：页签名、说明、截图都跟着换（不重新打开页面）
    await page.click('[role=tab]:nth-child(1)');
    await page.selectOption('footer select.lang-select', 'en');
    await expect(page.locator('[role=tab]')).toHaveText(['YouTube subtitles', 'X subtitles', 'Extension panel', 'Library', 'Subtitle details & export']);
    await expect(page.locator('.show-cap')).toHaveText('Bilingual subtitles appear under YouTube videos. Drag them, change the size, or show only the translation.');
    await expect(page.locator('#show-panel img')).toHaveAttribute('src', '/site/shots/en/yt-show.webp');
    await page.selectOption('footer select.lang-select', 'zh');
    await ctx.close();
    // 截图加载失败：整张换成占位，不出现破图
    const ctx2 = await ctxFor('zh');
    await ctx2.route('**/site/shots/**', (r) => r.fulfill({ status: 404, body: '' }));
    const p2 = await ctx2.newPage();
    await p2.goto('/');
    await expect(p2.locator('#show-panel .ph')).toContainText('截图没有加载出来');
    await expect(p2.locator('#show-panel img')).toHaveCount(0);
    await p2.screenshot({ path: path.join(EVIDENCE, 'shot-failed.png') });
    await ctx2.close();
  });

  test('英日界面：产品画面 5 个页签名、两句说明、截图按语言、首屏大图不变（PLAN-011-v1 Q1、Q2；文字按已确认原型 PROTO-001-v24）', async () => {
    const WANT = {
      en: {
        tabs: ['YouTube subtitles', 'X subtitles', 'Extension panel', 'Library', 'Subtitle details & export'],
        yt: 'Bilingual subtitles appear under YouTube videos. Drag them, change the size, or show only the translation.',
        x: 'Videos in X posts get bilingual subtitles underneath too, and work the same way as on YouTube.',
      },
      ja: {
        tabs: ['YouTube の字幕', 'X の字幕', '拡張機能パネル', 'ライブラリ', '字幕の詳細とエクスポート'],
        yt: 'YouTube の動画の下に二言語字幕を表示。ドラッグや文字サイズの変更、訳文だけの表示もできます。',
        x: 'X のポストの動画にも、同じように下に二言語字幕を表示します。使い方は YouTube と同じです。',
      },
    } as const;
    for (const lang of ['en', 'ja'] as const) {
      const ctx = await ctxFor(lang);
      const page = await ctx.newPage();
      await page.goto('/');
      await expect(page.locator('[role=tab]')).toHaveText([...WANT[lang].tabs]);
      await expect(page.locator('.show-cap')).toHaveText(WANT[lang].yt);
      expect(await page.locator('.hero-shot .shot').getAttribute('data-shot')).toBe('yt-overlay');
      expect(await showcaseLoaded(page, `/site/shots/${lang}/yt-show.webp`)).toBe(true);
      await page.click('[role=tab]:nth-child(2)');
      await expect(page.locator('.show-cap')).toHaveText(WANT[lang].x);
      expect(await showcaseLoaded(page, `/site/shots/${lang}/x-overlay.webp`)).toBe(true);
      await ctx.close();
    }
  });

  test('三语截图文件齐全且能加载；功能页 4 张截图', async () => {
    for (const lang of LANGS) {
      for (const id of SHOT_IDS) expect(fs.existsSync(path.join(ROOT, 'apps/web/public/site/shots', lang, `${id}.webp`)), `${lang}/${id}`).toBe(true);
      const ctx = await ctxFor(lang);
      const page = await ctx.newPage();
      await page.goto('/features');
      await loadAllImages(page);
      const imgs = await page.$$eval('.shot img', (is) => (is as HTMLImageElement[]).map((i) => [i.getAttribute('src'), i.naturalWidth > 0]));
      expect(imgs).toEqual(['yt-overlay', 'x-overlay', 'detail', 'export'].map((id) => [`/site/shots/${lang}/${id}.webp`, true]));
      await ctx.close();
    }
  });

  test('常见问题：首页展开收起（鼠标、键盘）、查看全部、常见问题页全部展开 / 收起、目录跳转', async () => {
    const ctx = await ctxFor('zh');
    const page = await ctx.newPage();
    await page.goto('/');
    const q = page.locator('.faq-q').first();
    await q.click();
    await expect(q).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('#hf-free')).toBeVisible();
    await q.press('Enter');
    await expect(q).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('#hf-free')).toBeHidden();
    await page.click('.faq-more');
    await expect(page).toHaveURL(/\/faq$/);
    await expect(page.locator('.faq-a')).toHaveCount(14);
    await page.click('text=全部展开');
    await expect(page.locator('.faq-a:visible')).toHaveCount(14);
    await page.click('text=全部收起');
    await expect(page.locator('.faq-a:visible')).toHaveCount(0);
    await page.click('.faq-toc >> text=隐私');
    await expect(page).toHaveURL(/\/faq#g-privacy$/);
    await expect(page.locator('#g-privacy h2')).toBeInViewport();
    await ctx.close();
  });

  test('锚点：首页“了解更多”与直接打开 /features#s5 都跳到对应段落', async () => {
    const ctx = await ctxFor('zh');
    const page = await ctx.newPage();
    await page.goto('/');
    await page.locator('.feature-grid .link').nth(3).click();
    await expect(page).toHaveURL(/\/features#s5$/);
    await expect(page.locator('#s5 h2')).toBeInViewport();
    await page.goto('/pricing#privacy');
    await expect(page.locator('#priv-t')).toBeInViewport();
    const p2 = await ctx.newPage();
    await p2.goto('/features#s6');
    await expect(p2.locator('#s6 h2')).toBeInViewport();
    await ctx.close();
  });

  test('“如何使用”弹窗：三处都叫“如何使用”，照实显示“待提供”，Esc 关闭', async () => {
    const ctx = await ctxFor('zh');
    const page = await ctx.newPage();
    await page.goto('/');
    await expect(page.getByRole('button', { name: '如何使用' })).toHaveCount(2); // 首屏按钮、三步用法第 2 步
    await page.locator('.hero').getByRole('button', { name: '如何使用' }).click();
    await expect(page.locator('dialog[open]')).toContainText('如何使用');
    await expect(page.locator('dialog[open]')).toContainText('演示录屏将在正式发布前制作');
    await page.screenshot({ path: path.join(EVIDENCE, 'demo-dialog.png') });
    await page.keyboard.press('Escape');
    await expect(page.locator('dialog[open]')).toHaveCount(0);
    await ctx.close();
    for (const [lang, label] of [['en', 'How It Works'], ['ja', '使い方を見る']] as const) {
      const c = await ctxFor(lang);
      const p = await c.newPage();
      await p.goto('/');
      await expect(p.getByRole('button', { name: label })).toHaveCount(2);
      await c.close();
    }
  });

  test('手机宽度菜单：收成菜单按钮；打开后 5 个页面 + 登录 + 语言 + 安装；Esc 关闭、焦点回到按钮；点链接后关闭', async () => {
    const ctx = await ctxFor('zh', { width: 390 });
    const page = await ctx.newPage();
    await page.goto('/');
    await expect(page.locator('.site-nav')).toBeHidden();
    await expect(page.locator('.menu-btn')).toBeVisible();
    await page.click('.menu-btn');
    await expect(page.locator('#mobile-nav')).toBeVisible();
    await expect(page.locator('#mobile-nav nav a')).toHaveCount(6);
    await expect(page.locator('#mobile-nav select')).toBeVisible();
    await expect(page.locator('.menu-btn')).toHaveAttribute('aria-expanded', 'true');
    await page.screenshot({ path: path.join(EVIDENCE, 'mobile-menu.png') });
    await page.keyboard.press('Escape');
    await expect(page.locator('#mobile-nav')).toBeHidden();
    expect(await page.evaluate(() => document.activeElement?.classList.contains('menu-btn'))).toBe(true);
    await page.click('.menu-btn');
    await page.click('#mobile-nav >> text=功能');
    await expect(page).toHaveURL(/\/features$/);
    await expect(page.locator('#mobile-nav')).toBeHidden();
    expect(await page.evaluate(() => document.body.style.overflow)).toBe('');
    await ctx.close();
  });

  test('安装、使用说明：正文与改版前（2026-10-19 实际页面）逐字相同，只换外观；安装截图都加载', async () => {
    const snap = JSON.parse(fs.readFileSync(path.join(ROOT, 'prototypes/PROTO-001-v21/source/snap-2026-10-19.json'), 'utf8'));
    for (const lang of LANGS) {
      const ctx = await ctxFor(lang);
      const page = await ctx.newPage();
      for (const pg of ['install', 'help']) {
        await page.goto(`/${pg}`);
        await expect(page.locator('.legacy-body h2').first()).toBeVisible();
        // 下载包的版本、日期、大小、校验码随测试环境不同，不比较
        const norm = (html: string) =>
          page.evaluate((h) => {
            const d = document.createElement('div');
            d.innerHTML = h;
            d.querySelectorAll('.install-head,.page-head,.dl-meta').forEach((x) => x.remove());
            return d.textContent!.replace(/\s+/g, '');
          }, html);
        const expected = await norm(snap[`${pg}_${lang}`]);
        const actual = await norm(await page.locator('.legacy-body').innerHTML());
        expect(actual, `${lang} ${pg}`).toBe(expected);
        const h1 = await page.locator('.page-hero h1').textContent();
        expect(snap[`${pg}_${lang}`]).toContain(`<h1>${h1}</h1>`);
      }
      await page.goto('/install');
      await loadAllImages(page);
      const imgs = await page.$$eval('.legacy-body figure img', (is) => (is as HTMLImageElement[]).map((i) => i.naturalWidth > 0));
      expect(imgs).toEqual([true, true, true, true, true]);
      await ctx.close();
    }
  });

  test('星空照片只用在黑卡片上，页脚写明出处；减少动态效果时无动画、无平滑滚动', async () => {
    const ctx = await ctxFor('zh', { reducedMotion: 'reduce' });
    const page = await ctx.newPage();
    await page.goto('/');
    const bgs = await page.evaluate(() =>
      Array.from(document.querySelectorAll('*'))
        .filter((e) => /\/site\/bg\//.test(getComputedStyle(e, '::before').backgroundImage))
        .map((e) => e.classList.contains('card-dark')),
    );
    expect(bgs.length).toBeGreaterThanOrEqual(8);
    expect(bgs.every(Boolean)).toBe(true);
    await expect(page.locator('.foot-bottom')).toContainText('NASA');
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).scrollBehavior)).toBe('auto');
    expect(await page.locator('.faq-q .pm').first().evaluate((e) => getComputedStyle(e).transitionDuration)).toBe('0s');
    await ctx.close();
  });

  test('登录后的页面不受改版样式影响（资料库仍是原来的侧栏外框）', async () => {
    const ctx = await ctxFor('zh');
    const page = await ctx.newPage();
    await page.goto('/login');
    await expect(page.locator('body')).toHaveAttribute('data-surface', 'app');
    await expect(page.locator('.sidebar')).toBeVisible();
    await expect(page.locator('.site-header')).toHaveCount(0);
    await ctx.close();
  });
});

/**
 * 注册协议与隐私说明（PLAN-009-v1-F04.8，按已确认原型 PROTO-001-v22 P6、P7）。
 */
test.describe('注册协议、隐私说明与补同意（F04.8）', () => {
  const LEGAL_PAGES = { terms: 9, privacy: 9 } as const; // 隐私说明 1.1 加“管理员访问”一节（F18.3）
  const TITLES = { terms: { zh: '注册协议', en: 'Terms of Service', ja: '利用規約' }, privacy: { zh: '隐私说明', en: 'Privacy Notice', ja: 'プライバシーについて' } } as const;

  for (const lang of LANGS) {
    test(`协议页 × 四种宽度：无错误、不横向滚动、无漏翻、只用四色、节数与目录、版本与日期 · ${lang}`, async () => {
      test.setTimeout(180_000);
      for (const w of [390, 768, 1280, 1440]) {
        const ctx = await ctxFor(lang, { width: w });
        const [page, errs] = await pageWithErrors(ctx);
        for (const [kind, n] of Object.entries(LEGAL_PAGES) as [keyof typeof LEGAL_PAGES, number][]) {
          await page.goto(`/${kind}`);
          await expect(page.locator('h1')).toHaveText(TITLES[kind][lang]);
          const legal = await (await page.request.get(`${BASE}/api/v1/legal`)).json(); // 版本与生效日期以后端为准（F18.3 审查低-5：Q12 可能改日期）
          await expect(page.locator('[data-legal-meta]')).toContainText(legal.version);
          await expect(page.locator('[data-legal-meta]')).toContainText(legal.effective_date);
          const r = await page.evaluate(() => ({
            over: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            raw: document.body.innerText.match(/\b(?:legal|consent|site|nav|footer)\.[a-zA-Z][\w.-]*/g) ?? [],
            secs: document.querySelectorAll('.legal-body > section').length,
            toc: Array.from(document.querySelectorAll('.legal-toc a')).every((a) => !!document.querySelector(a.getAttribute('href')!)),
            vco: document.querySelector('.page-hero')!.textContent!.includes('VCO') && !/vco\.ai/i.test(document.querySelector('.page-hero')!.textContent!), // ISS-246：顶部写产品名 VCO，不写 Vco.ai（PLAN-043-v1）
            mail: /@/.test(document.querySelector('.legal-body')!.textContent!),
          }));
          const where = `${lang} ${kind} ${w}px`;
          expect(r.over, `${where} 横向滚动`).toBeLessThanOrEqual(1);
          expect(r.raw, `${where} 漏翻`).toEqual([]);
          expect(r.secs, `${where} 节数`).toBe(n);
          expect(r.toc && r.vco && !r.mail, `${where} 目录、VCO、不写邮箱`).toBe(true);
          expect(await sitePaletteViolations(page), `${where} 颜色`).toEqual([]);
          if (w === 1440 || w === 390) await page.screenshot({ path: path.join(EVIDENCE, `${kind}-${lang}-${w}.png`), fullPage: true });
        }
        expect(errs, `${lang} ${w}px 脚本错误`).toEqual([]);
        await ctx.close();
      }
    });
  }

  test('协议页：页脚链接、互相“另见”、目录跳转、直接打开 /terms#s6、读取版本失败时只是不显示版本行', async () => {
    const ctx = await ctxFor('zh');
    const page = await ctx.newPage();
    await page.goto('/');
    await page.click('footer >> text=注册协议');
    await expect(page).toHaveURL(/\/terms$/);
    await page.click('.legal-see a');
    await expect(page).toHaveURL(/\/privacy$/);
    await expect(page.locator('h1')).toHaveText('隐私说明');
    await page.click('footer >> text=注册协议');
    await page.click('.legal-toc a[href="#s6"]');
    await expect.poll(() => page.evaluate(() => Math.round(document.getElementById('s6')!.getBoundingClientRect().top))).toBeLessThan(200);
    await page.goto('/terms#s6');
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    await page.route('**/api/v1/legal', (r) => r.abort());
    await page.goto('/privacy');
    await expect(page.locator('.legal-body > section')).toHaveCount(9); // 隐私说明 1.1（F18.3）
    await expect(page.locator('[data-legal-meta]')).toHaveCount(0);
    await expect(page.locator('.page-hero')).toContainText('VCO');
    await expect(page.locator('.page-hero')).not.toContainText(/vco\.ai/i);
    await ctx.close();
  });

  /** 用没同意过协议的老账户登录（F04.9 起注册时就记下同意，见 helpers/auth.ts oldAccount）。 */
  async function consentLogin(page: Page, email: string, next = '/library') {
    await oldAccount(email);
    await page.goto(`/login?next=${next}`);
    await fillLogin(page, email);
    await page.click('#login-form button[type=submit]');
  }

  test('补同意：没同意过的账户登录后先同意（资料库、设置都拦住），链接新标签打开；同意后进资料库、不再出现', async () => {
    const ctx = await ctxFor('zh');
    const page = await ctx.newPage();
    const email = `consent-${Date.now()}@example.com`;
    await consentLogin(page, email);
    const box = page.locator('[data-terms-consent]');
    await expect(box).toBeVisible();
    await expect(box.locator('h1')).toHaveText('请先同意注册协议');
    await expect(box).toContainText(`版本 ${(await (await page.request.get(`${BASE}/api/v1/legal`)).json()).version}`); // 以后端为准（F18.3 审查低-5）
    await expect(box.locator('a[target=_blank]')).toHaveCount(2);
    await expect(box.locator('a[href="/terms"]')).toHaveText('《注册协议》');
    await expect(page).toHaveURL(/\/login/); // 同意前不离开登录页
    await page.screenshot({ path: path.join(EVIDENCE, 'consent-zh-1440.png') });
    await page.goto('/settings/account');
    await expect(box).toBeVisible();
    await expect(page.locator('.setting-row')).toHaveCount(0);
    await page.goto('/library');
    await expect(box).toBeVisible();
    const [tab] = await Promise.all([ctx.waitForEvent('page'), box.locator('a[href="/privacy"]').click()]);
    await expect(tab).toHaveURL(/\/privacy$/);
    await tab.close();
    await box.locator('.btn.primary').click();
    await expect(box).toBeHidden();
    await expect(page.locator('.topbar b')).toHaveText('字幕资料库');
    await page.reload();
    await expect(page.locator('.topbar b')).toHaveText('字幕资料库');
    await expect(box).toHaveCount(0);
    await ctx.close();
  });

  test('补同意：点“退出登录”回登录页；再登录仍要求同意（没有记录同意）', async () => {
    const ctx = await ctxFor('zh');
    const page = await ctx.newPage();
    const email = `consent-out-${Date.now()}@example.com`;
    await consentLogin(page, email);
    const box = page.locator('[data-terms-consent]');
    await box.getByRole('button', { name: '退出登录' }).click();
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.locator('#email')).toBeVisible();
    expect((await page.request.get('/api/v1/me')).status()).toBe(401);
    await consentLogin(page, email);
    await expect(box).toBeVisible();
    await ctx.close();
  });

  test('补同意：网络断开 → 提示、仍停在补同意、按钮可再点；协议刚升级（409）→ 提示并重新读取', async () => {
    const ctx = await ctxFor('zh');
    const page = await ctx.newPage();
    await consentLogin(page, `consent-net-${Date.now()}@example.com`);
    const box = page.locator('[data-terms-consent]');
    await expect(box).toBeVisible();
    await page.route('**/api/v1/me/terms', (r) => r.abort());
    await box.locator('.btn.primary').click();
    await expect(box.locator('.error-text')).toHaveText('网络连接失败，请检查网络后重试。');
    await expect(box.locator('.btn.primary')).toBeEnabled();
    await page.unroute('**/api/v1/me/terms');
    await page.route('**/api/v1/me/terms', (r) => r.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ code: 'terms.version_outdated', message: '', retryable: false, request_id: 'x', details: { current_version: '1.0' } }) }));
    const reread = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/v1/me' && r.request().method() === 'GET');
    await box.locator('.btn.primary').click();
    await reread;
    await expect(box.locator('.error-text')).toHaveText('注册协议刚刚更新了，请阅读新版本后再同意。');
    await expect(box).toBeVisible();
    await page.unroute('**/api/v1/me/terms');
    await box.locator('.btn.primary').click();
    await expect(box).toBeHidden();
    await ctx.close();
  });
});
