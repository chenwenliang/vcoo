// ISS-133 交付前真实检查（PLAN-013-v1 T4）：在本机开发服务上用测试账户 f07-real 登录网站，
// 翻译服务（gpt-5.4-mini）点一次“测试连接”，确认照样通过、没有被判为“没有照原样抄回原文”。
// 只打开本机网站，不打开 YouTube / X；真实调用模型一次（费用不到 0.01 美元）。
//   set -a; . ~/.config/vco-m0/test-account.env; set +a; node tests/real/iss133_probe.mjs <结果文件.json>
import { chromium } from '@playwright/test';
import fs from 'node:fs';
import * as H from './helpers.mjs';

const OUT = process.argv[2];
const EMAIL = 'f07-real@example.com';
const MODEL = 'gpt-5.4-mini';
const result = { name: '测试连接：真实模型测试通过、没有误判（真实开发服务）', env: H.ENV.name, at: new Date().toISOString(), steps: [] };
const step = (name, ok, extra = {}) => {
  result.steps.push({ name, ok, ...extra });
  if (!ok) throw new Error(`步骤失败：${name}`);
};

const browser = await chromium.launch({ channel: 'chromium' });
try {
  step('开发服务健康检查为真实模式', H.health().simulated === false);
  const page = await (await browser.newContext({ locale: 'zh-CN' })).newPage();
  await page.goto(`${H.ENV.site}/login?next=/settings/translation`);
  await page.fill('#email', EMAIL);
  await page.fill('#password', H.TEST_PASSWORD);
  const img = page.locator('img[data-captcha-id]');
  await img.waitFor({ timeout: 15000 });
  await H.sleep(500); // 开发模式会取两次校验码，等稳定
  const cid = await img.getAttribute('data-captcha-id');
  await page.fill('#captcha', (await (await fetch(`${H.ENV.api}/dev/captcha-answer?captcha_id=${encodeURIComponent(cid)}`)).json()).answer);
  await page.click('#login-form button[type=submit]');
  await page.waitForURL(/\/settings\/translation/, { timeout: 15000 });
  const model = (await page.locator('#model').isVisible()) ? await page.inputValue('#model') : await page.inputValue('#model-choice');
  step(`翻译服务是 ${MODEL}`, model === MODEL, { model });
  const before = Number(H.sql(`select coalesce(max(id), 0) from usage_records where owner_id = ${H.uid(EMAIL)}`));
  await page.getByRole('button', { name: H.T('settings.test'), exact: true }).click();
  await page.getByRole('button', { name: H.T('settings.test.run') }).click();
  const notice = page.locator('.notice[role=status]');
  await notice.waitFor({ timeout: 40000 });
  const text = await notice.innerText();
  await page.screenshot({ path: OUT.replace(/\.json$/, '.png'), fullPage: true });
  step('测试连接显示“测试通过，可以使用。”', text === H.T('settings.test.passed'), { text });
  step('没有显示“没有照原样抄回原文”', text !== H.T('error.model.echo_mismatch'));
  step('标记为“已验证”', (await page.locator('.panel-head .badge').innerText()) === H.T('settings.badge.verified'));
  const usage = H.sql(`select operation, outcome, coalesce(error_code, ''), tokens_in, tokens_out from usage_records where owner_id = ${H.uid(EMAIL)} and id > ${before} order by id`);
  step('只真实请求了一次模型', usage.split('\n').filter(Boolean).length === 1, { usage });
  const [, , , tin, tout] = usage.split('\t').map(Number);
  result.tokens = { in: tin, out: tout };
  result.ok = true;
  result.result = '通过';
} catch (e) {
  result.ok = false;
  result.result = '失败';
  result.error = String(e?.message ?? e);
} finally {
  await browser.close();
  fs.writeFileSync(OUT, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
}
