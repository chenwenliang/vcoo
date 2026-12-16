// S2c 真实检查：本机开发服务（真实模式）上用测试账户打开设置页“语音识别”，三语截图并核对标注；只看页面，不点测试连接、不保存（费用 0）。
// 用法：node tests/real/s2c_settings.mjs（需开发服务 8700 / 8710 运行）；结果 docs/m2/S2c/evidence/real/settings.json
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(new URL('../../package.json', import.meta.url));
const { chromium } = require('@playwright/test');
const BASE = 'http://127.0.0.1:8710', OUT = new URL('../../docs/m2/S2c/evidence/real', import.meta.url).pathname;
fs.mkdirSync(OUT, { recursive: true });
const email = 'f07-real@example.com';
const b = await chromium.launch({ channel: 'chromium' });
const page = await (await b.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 900 } })).newPage();
await page.goto(`${BASE}/login`);
await page.fill('#email', email);
await page.click('#login-form button[type=submit]');
await page.waitForSelector('#otp');
const r = await page.request.get(`${BASE}/api/v1/dev/outbox?email=${encodeURIComponent(email)}`);
await page.fill('#otp', (await r.json()).items[0].body.match(/(?<!\d)(\d{6})(?!\d)/)[1]);
await page.click('#login-form button[type=submit]');
await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 }).catch(async (e) => { console.error('LOGIN', await page.innerText('body')); throw e; });
await page.goto(`${BASE}/settings/asr`);
await page.waitForSelector('#provider');
const health = await (await page.request.get('http://127.0.0.1:8700/api/v1/health')).json();
const orig = await page.inputValue('select.ui-lang');
const res = { health, orig_lang: orig, pages: {} };
for (const lang of ['zh', 'en', 'ja']) {
  const opts = await page.$$eval('select.ui-lang option', (o) => o.map((x) => x.value));
  const v = opts.find((o) => o.startsWith(lang));
  await page.selectOption('select.ui-lang', v);
  await page.waitForTimeout(800);
  await page.reload(); await page.waitForSelector('#model-choice');
  const saved = { provider: await page.inputValue('#provider'), model: await page.inputValue('#model-choice') };
  const info = {
    saved,
    providers: await page.$$eval('#provider option', (o) => o.map((x) => x.textContent)),
    models: await page.$$eval('#model-choice option', (o) => o.map((x) => x.textContent)),
    hint_saved: await page.textContent('#model-choice + small'),
  };
  await page.screenshot({ path: `${OUT}/settings-asr-${lang}.png`, fullPage: true });
  await page.selectOption('#model-choice', 'whisper-large-v3-turbo'); // 只看，不保存
  info.hint_groq = await page.textContent('#model-choice + small');
  await page.screenshot({ path: `${OUT}/settings-asr-groq-${lang}.png`, fullPage: true });
  res.pages[lang] = info;
}
await page.selectOption('select.ui-lang', orig); await page.waitForTimeout(800);
await page.reload(); await page.waitForSelector('#model-choice');
res.restored_lang = await page.inputValue('select.ui-lang');
res.after_provider_model = [await page.inputValue('#provider'), await page.inputValue('#model-choice')];
const EXP = { zh: ['推荐采用', '可用于字幕'], en: ['Recommended', 'Works for subtitles'], ja: ['おすすめ', '字幕に使用可'] };
res.at = new Date().toISOString();
res.environment = '真实（本机开发服务 simulated=false，测试账户 f07-real，只看页面，不点测试连接、不保存，费用 0）';
res.results = Object.entries(res.pages).map(([l, p]) => {
  const ok = p.providers.length === 2 && p.models.length === 3 && p.models[0].endsWith(EXP[l][1]) && p.models[1].endsWith(EXP[l][0]) && p.hint_groq.startsWith(EXP[l][0]) && p.hint_saved === p.hint_saved.trimStart() && p.saved.model === 'whisper-1';
  return { name: `设置页语音识别标注（真实）· ${l}`, result: ok ? '通过' : '失败', note: `服务类型 ${p.providers.length} 种、模型 ${p.models.join(' / ')}；已保存配置仍为 ${p.saved.provider} / ${p.saved.model}` };
});
res.results.push({ name: '测试账户配置与界面语言未被改动（真实）', result: res.restored_lang === res.orig_lang && res.after_provider_model.join('/') === 'openai_compatible/whisper-1' ? '通过' : '失败', note: `界面语言 ${res.restored_lang}；识别配置 ${res.after_provider_model.join(' / ')}` });
fs.writeFileSync(`${OUT}/settings.json`, JSON.stringify(res, null, 2));
console.log(JSON.stringify(res, null, 2));
await b.close();
