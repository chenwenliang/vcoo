/**
 * ISS-126 自建语音识别服务的格式说明（PLAN-010-v1-ISS-126）：已确认原型 PROTO-001-v23 的检查项（prototypes/PROTO-001-v23/check.mjs）改写成对真实网站的测试。
 * 独立测试服务（scripts/e2e.sh：网站 8810、API 8800，模拟模型）。
 */
import { chromium, expect, test, type BrowserContext, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { passwordLogin } from './helpers/auth';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EVIDENCE = path.resolve(ROOT, process.env.VCO_EVIDENCE_DIR ?? '.dev-logs/e2e/evidence', 'iss126');
const BASE = 'http://127.0.0.1:8810';
const DOC = '/help/self-hosted-asr';
const LANGS = ['zh', 'en', 'ja'] as const;
const LOCALE = { zh: 'zh-CN', en: 'en-US', ja: 'ja-JP' } as const;
const HTML_LANG = { zh: 'zh-CN', en: 'en', ja: 'ja' } as const; // 与网站现有页面相同（@vco/i18n HTML_LANG；原型用的是 zh-Hans）
const pack = (l: string): Record<string, string> => JSON.parse(fs.readFileSync(path.join(ROOT, `packages/i18n/src/${l}.json`), 'utf8'));
const W = { zh: pack('zh'), en: pack('en'), ja: pack('ja') };
const EXAMPLES = JSON.parse(fs.readFileSync(path.join(ROOT, 'apps/web/src/site/self-hosted-asr-examples.json'), 'utf8'));
const fill = (s: string, v: Record<string, string | number>) => Object.entries(v).reduce((x, [k, val]) => x.split(`{${k}}`).join(String(val)), s);
const RAW_KEY = /\b(asrdoc|settings|legal|nav|footer|common)\.[a-zA-Z][\w.]*/g;
const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
fs.mkdirSync(EVIDENCE, { recursive: true });

async function ctxFor(lang: (typeof LANGS)[number], width = 1440): Promise<BrowserContext> {
  const b = await chromium.launch({ channel: 'chromium' });
  const ctx = await b.newContext({ locale: LOCALE[lang], viewport: { width, height: 900 } });
  await ctx.addInitScript((l) => {
    try {
      if (!localStorage.getItem('vco-ui-lang')) localStorage.setItem('vco-ui-lang', l);
    } catch {
      /* 无本地存储时跟随浏览器语言（同一语言） */
    }
  }, lang);
  return ctx;
}

async function spec(): Promise<Record<string, number | number[]>> {
  return (await fetch(`${BASE}/api/v1/asr/self-hosted-spec`)).json();
}

async function layout(p: Page) {
  return p.evaluate((re) => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, lang: document.documentElement.lang, raw: document.body.innerText.match(new RegExp(re, 'g')) ?? [] }), RAW_KEY.source);
}

test.describe('ISS-126 自建语音识别服务的格式', () => {
  test('S2 说明页：不登录可看；7 节目录可跳转；数字来自接口；字段表、规则、例子、出错表；中英日 × 390 / 768 / 1280 / 1440 宽不横向滚动、没有漏翻', async () => {
    const sp = await spec();
    expect(sp).toEqual({ sample_rate: 16000, in_flight: 1, time_slack_s: 1, no_speech_prob: 0.6, avg_logprob: -1, language_max: 35, max_attempts: 3, timeout_s: 60, test_timeout_s: 20, ports: [443, 8443], probe_s: 2.2 });
    for (const lang of LANGS) {
      const L = W[lang];
      for (const width of [390, 768, 1280, 1440]) {
        const ctx = await ctxFor(lang, width);
        const p = await ctx.newPage();
        const errs: string[] = [];
        p.on('pageerror', (e) => errs.push(e.message));
        await p.goto(DOC);
        await expect(p.locator('h1')).toHaveText(L['asrdoc.title']);
        await expect(p.locator('.doc-body #s2')).toContainText(fill(L['asrdoc.s2.li3'], { rate: sp.sample_rate }));
        const l = await layout(p);
        expect(l.sw, `${lang} ${width}`).toBeLessThanOrEqual(l.cw);
        expect(l.lang).toBe(HTML_LANG[lang]);
        expect(l.raw).toEqual([]);
        expect(errs).toEqual([]);
        if (width === 390 || width === 1440) await p.screenshot({ path: `${EVIDENCE}/doc-${lang}-${width}.png`, fullPage: true });
        if (width === 1440) {
          await expect(p.locator('.legal-toc a')).toHaveCount(7);
          for (const href of await p.locator('.legal-toc a').evaluateAll((as) => as.map((a) => a.getAttribute('href')!))) await expect(p.locator(href)).toHaveCount(1);
          await expect(p.locator('#s3 tbody tr')).toHaveCount(7);
          await expect(p.locator('#s3')).toContainText(fill(L['asrdoc.r1'], { slack: sp.time_slack_s }));
          await expect(p.locator('#s3')).toContainText(fill(L['asrdoc.r3'], { nsp: sp.no_speech_prob, alp: sp.avg_logprob }));
          await expect(p.locator('#s3')).toContainText(fill(L['asrdoc.f.language'], { n: sp.language_max }));
          await expect(p.locator('#s2')).toContainText(fill(L['asrdoc.s2.p2'], { n: sp.in_flight }));
          expect(await p.locator('pre.code-block').allInnerTexts()).toEqual([EXAMPLES.request, ...EXAMPLES.responses]);
          await expect(p.locator('pre.code-block[translate=no]')).toHaveCount(3);
          // 出错表：状态码 / 标准定义 / 可能的原因 / VCO 怎么处理（2026-10-22 用户决定），9 行；不是状态码的 4 种情况列在表下
          await expect(p.locator('#s5 thead th')).toHaveText([L['asrdoc.col.code'], L['asrdoc.col.def'], L['asrdoc.col.cause'], L['asrdoc.col.vco']]);
          expect(await p.locator('#s5 tbody tr td:first-child').allInnerTexts()).toEqual(['401', '403', '402', '404', '429', '502 / 503 / 529', '530', L['asrdoc.e.5xx.code'], '3xx']);
          await expect(p.locator('#s5')).toContainText(fill(L['asrdoc.e.503.vco'], { n: sp.max_attempts }));
          await expect(p.locator('#s5')).toContainText(fill(L['asrdoc.e.5xx.vco'], { n: sp.max_attempts }));
          await expect(p.locator('#s5 .doc-list li')).toHaveText([fill(L['asrdoc.e.timeout'], { s: sp.timeout_s }), fill(L['asrdoc.e.refused'], { n: sp.max_attempts }), L['asrdoc.e.bad200'], L['asrdoc.e.other']]);
          await expect(p.locator('#s6')).toContainText(fill(L['asrdoc.s6.p1'], { sec: sp.probe_s, test: sp.test_timeout_s, s: sp.timeout_s }));
          await expect(p.locator('#s1')).toContainText(fill(L['asrdoc.s1.p2'], { ports: (sp.ports as unknown as number[]).join(' / ') }));
          await expect(p.locator('#spec-down')).toHaveCount(0);
          await expect(p.locator('.legal-see a')).toHaveAttribute('href', '/settings/asr');
        }
        if (width === 390) {
          // 手机宽：长命令在代码框里横向滚动；表格每行上下排列，说明文字有整行宽度
          const box = await p.locator('pre.code-block').first().evaluate((e) => ({ sw: e.scrollWidth, cw: e.clientWidth }));
          expect(box.sw).toBeGreaterThan(box.cw);
          expect(await p.locator('#s3 tbody tr').first().locator('td').last().evaluate((e) => e.getBoundingClientRect().width)).toBeGreaterThan(300);
        }
        await ctx.close();
      }
    }
  });

  test('S2 数字读不出来：顶部提示刷新、数字处显示“—”、文字照常（中英日）', async () => {
    for (const lang of LANGS) {
      const ctx = await ctxFor(lang, 1280);
      const p = await ctx.newPage();
      await p.route('**/api/v1/asr/self-hosted-spec', (r) => r.abort());
      await p.goto(DOC);
      await expect(p.locator('#spec-down')).toHaveText(W[lang]['asrdoc.specDown']);
      await expect(p.locator('#s2')).toContainText(fill(W[lang]['asrdoc.s2.li3'], { rate: '—' }));
      await expect(p.locator('.legal-toc a')).toHaveCount(7);
      await p.screenshot({ path: `${EVIDENCE}/doc-down-${lang}.png`, fullPage: true });
      await ctx.close();
    }
  });

  test('S1 设置页：WhisperX 时提示末尾有“自建服务需要的格式”，新标签页打开说明页；换成 OpenAI 兼容就没有；键盘能到', async () => {
    const ctx = await ctxFor('zh', 1280);
    const page = await ctx.newPage();
    await page.goto('/login?next=/settings/asr');
    await passwordLogin(page, `e2e-iss126-${RUN}@example.com`);
    await expect(page).toHaveURL(/\/settings\/asr/);
    await expect(page.locator('#wx-format')).toHaveCount(0); // 新用户默认 OpenAI 兼容
    await page.selectOption('#provider', 'whisperx');
    const a = page.locator('#endpoint + small #wx-format');
    await expect(a).toHaveText(W.zh['settings.whisperxFormat']);
    await expect(a).toHaveAttribute('target', '_blank');
    await expect(a).toHaveAttribute('rel', 'noopener');
    await expect(page.locator('#endpoint + small')).toContainText(W.zh['settings.whisperxHint']); // 原来的提示不变
    await page.focus('#endpoint');
    await page.keyboard.press('Tab');
    await expect(a).toBeFocused();
    await page.screenshot({ path: `${EVIDENCE}/settings-whisperx-link.png`, fullPage: true });
    const [doc] = await Promise.all([ctx.waitForEvent('page'), a.click()]);
    await expect(doc).toHaveURL(`${BASE}${DOC}`);
    await expect(doc.locator('h1')).toHaveText(W.zh['asrdoc.title']);
    await page.selectOption('#provider', 'openai_compatible');
    await expect(page.locator('#wx-format')).toHaveCount(0);
    await expect(page.locator('#endpoint + small')).toHaveText(W.zh['settings.endpointHint']);
    await ctx.close();
  });
});
