/**
 * PLAN-032-v1（ISS-216）设置页保存模型配置：服务地址多打一个点时提示“请输入完整有效的服务地址。”。页面 / 接口 / 数据库三方核对（模拟环境）。
 * - 独立测试服务（scripts/e2e.sh：网站 8810、API 8800，模拟模型）。模拟域名查询和真实查询一样先检查域名格式（Plan 修订 1）。结果属“模拟”。
 * - ISS-214（测试连接等回答时不占数据库名额）是后端同时请求的行为，由后端 tests/test_iss214_216.py 检查；浏览器回归 m1、iss135。
 * - 用自己新注册的账户，只改这个账户的配置，不改共用设置。
 */
import { chromium, expect, test, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { passwordLogin } from './helpers/auth';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EVIDENCE = path.resolve(ROOT, process.env.VCO_EVIDENCE_DIR ?? '.dev-logs/e2e/evidence', 'iss214_216');
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e';
const sql = (q: string) => execFileSync('psql', [DB, '-At', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' }).trim();
const pack = (l: string): Record<string, string> => JSON.parse(fs.readFileSync(path.join(ROOT, `packages/i18n/src/${l}.json`), 'utf8'));
const uniq = () => `iss216-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
fs.mkdirSync(EVIDENCE, { recursive: true });

const rows = (email: string) => ({
  profiles: sql(`select count(*) from model_profiles mp join users u on u.id = mp.owner_id where u.email = '${email}'`),
  credentials: sql(`select count(*) from provider_credentials pc join users u on u.id = pc.owner_id where u.email = '${email}'`),
  endpoints: sql(`select coalesce(string_agg(mp.endpoint, ','), '') from model_profiles mp join users u on u.id = mp.owner_id where u.email = '${email}'`),
});

async function save(page: Page, saveText: string) {
  const answer = page.waitForResponse((r) => r.url().endsWith('/api/v1/model-profiles') && r.request().method() === 'POST');
  await page.getByRole('button', { name: saveText, exact: true }).click();
  const r = await answer;
  return { status: r.status(), body: await r.json() };
}

test('保存配置：地址多打一个点提示地址不合格、不保存；改对后照常保存', async () => {
  const W = pack('zh');
  expect(W['error.profile.endpoint_invalid']).toBe('请输入完整有效的服务地址。');
  const email = uniq();
  const b = await chromium.launch({ channel: 'chromium' });
  const ctx = await b.newContext({ locale: 'zh-CN' });
  const page = await ctx.newPage();
  await page.goto('/login?next=/settings/translation');
  await passwordLogin(page, email);
  await expect(page).toHaveURL(/\/settings\/translation/);

  await page.fill('#endpoint', 'https://api..openai.com/v1');
  await page.fill('#key', 'sk-e2e-secret-abcd1234');
  const bad = await save(page, W['settings.save']);
  // 页面
  await expect(page.locator('.error-text')).toHaveText(W['error.profile.endpoint_invalid']);
  await page.screenshot({ path: `${EVIDENCE}/endpoint-invalid-zh.png`, fullPage: true });
  // 接口
  expect(bad.status).toBe(422);
  expect(bad.body.code).toBe('profile.endpoint_invalid');
  // 数据库：什么都没存
  const afterBad = rows(email);
  expect(afterBad).toEqual({ profiles: '0', credentials: '0', endpoints: '' });

  // 改对后照常保存（分支：用户看到提示后改正）
  await page.fill('#endpoint', 'https://api.openai.com/v1');
  const good = await save(page, W['settings.save']);
  await expect(page.locator('#key')).toHaveAttribute('placeholder', '已保存 ••••1234 · 留空保留');
  await expect(page.locator('.error-text')).toHaveText('');
  await page.screenshot({ path: `${EVIDENCE}/saved-after-fix-zh.png`, fullPage: true });
  expect(good.status).toBe(200);
  expect(good.body.endpoint).toBe('https://api.openai.com/v1');
  const afterGood = rows(email);
  expect(afterGood).toEqual({ profiles: '1', credentials: '1', endpoints: 'https://api.openai.com/v1' });

  fs.writeFileSync(
    `${EVIDENCE}/api-db.json`,
    JSON.stringify({ email, bad: { status: bad.status, code: bad.body.code, message: bad.body.message }, db_after_bad: afterBad, good: { status: good.status, endpoint: good.body.endpoint, test_status: good.body.test_status }, db_after_good: afterGood }, null, 2),
  );
  await b.close();
});
