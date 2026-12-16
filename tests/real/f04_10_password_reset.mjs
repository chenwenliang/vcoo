// F04.10 交付前真实检查（PLAN-009-v1-F04.10 Q3）：在本机开发服务上用测试账户 f07-real 走一遍
// 找回密码 → 打开邮件链接设置新密码 → 用新密码登录；再找回一次把密码换回原来的（本机密码文件不用改）。
// 邮件在本机收件箱（开发环境不会真的发出）。只打开本机网站，不打开 YouTube / X，不调用模型（费用 0）。
// 注意：设置新密码会让这个账户所有网站和插件登录都退出（包括测试浏览器资料里的插件登录）。
//   set -a; . ~/.config/vco-m0/test-account.env; set +a; node tests/real/f04_10_password_reset.mjs <结果文件.json>
import { chromium } from '@playwright/test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as H from './helpers.mjs';

const OUT = process.argv[2];
const EMAIL = 'f07-real@example.com';
const result = { name: '找回密码 → 设置新密码 → 新密码登录（真实开发服务，本机收件箱）', env: H.ENV.name, at: new Date().toISOString(), steps: [] };
const step = (name, ok, extra = {}) => {
  result.steps.push({ name, ok, ...extra });
  if (!ok) throw new Error(`步骤失败：${name}`);
};
const shot = (page, name) => page.screenshot({ path: OUT.replace(/\.json$/, `-${name}.png`), fullPage: true });
const openSessions = () => Number(H.sql(`select count(*) from sessions where user_id = ${H.uid(EMAIL)} and revoked_at is null`));

async function fillCaptcha(page) {
  const img = page.locator('img[data-captcha-id]');
  await img.waitFor({ timeout: 15000 });
  await H.sleep(500); // 开发模式会取两次校验码，等稳定
  const cid = await img.getAttribute('data-captcha-id');
  const answer = (await (await fetch(`${H.ENV.api}/dev/captcha-answer?captcha_id=${encodeURIComponent(cid)}`)).json()).answer;
  await page.fill('#captcha', answer);
}
async function login(page, password) {
  await page.goto(`${H.ENV.site}/login`);
  await page.fill('#email', EMAIL);
  await page.fill('#password', password);
  await fillCaptcha(page);
  const r = page.waitForResponse((x) => new URL(x.url()).pathname === '/api/v1/auth/login');
  await page.click('#login-form button[type=submit]');
  return (await r).status();
}
async function latestLink() {
  const items = (await (await fetch(`${H.ENV.api}/dev/outbox?email=${encodeURIComponent(EMAIL)}`)).json()).items;
  return { mail: items[0], link: items[0]?.body.match(/https?:\/\/\S+\/reset-password\?token=[A-Za-z0-9_-]+/)?.[0] };
}
/** 找回并设成 password，返回邮件（不记录链接与令牌）。 */
async function resetTo(page, password, tag) {
  const before = (await latestLink()).mail?.created_at;
  await page.goto(`${H.ENV.site}/forgot-password`);
  await page.fill('#email', EMAIL);
  await fillCaptcha(page);
  await page.click('#forgot-form button[type=submit]');
  await page.locator('[data-reset-sent]').waitFor({ timeout: 15000 });
  await shot(page, `${tag}-sent`);
  const got = (await H.waitFor(latestLink, (x) => !!x.link && x.mail.created_at !== before, 15000)).value;
  step(`${tag}：收到找回邮件`, !!got?.link, { subject: got?.mail?.subject });
  await page.goto(got.link);
  await page.locator('#reset-form').waitFor({ timeout: 15000 });
  step(`${tag}：打开链接后地址栏没有令牌`, !page.url().includes('token='));
  await page.fill('#password', password);
  await page.fill('#confirm', password);
  await page.click('#reset-form button[type=submit]');
  await page.locator('[data-reset-done]').waitFor({ timeout: 15000 });
  await shot(page, `${tag}-done`);
  step(`${tag}：显示密码已更新`, true);
  step(`${tag}：这个账户所有登录都已退出`, openSessions() === 0);
  return got.mail;
}

const problem = H.envProblem();
if (problem || !H.TEST_PASSWORD) {
  result.result = '需人工验证';
  result.note = problem || '没有设置 VCO_REAL_TEST_PASSWORD';
} else {
  const temp = `Tmp-${crypto.randomBytes(6).toString('base64url')}`; // 临时密码，不写进结果
  const browser = await chromium.launch({ channel: 'chromium', headless: false });
  let restored = false;
  try {
    const page = await (await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 860 } })).newPage();
    step('原密码能登录', (await login(page, H.TEST_PASSWORD)) === 200);
    step('登录后有未退出的登录', openSessions() > 0, { open: openSessions() });
    const mail = await resetTo(page, temp, 'first');
    step('邮件是中文、写明 15 分钟', mail.subject === 'VCO 找回密码' && mail.body.includes('15 分钟内有效'));
    step('原密码不能再登录', (await login(page, H.TEST_PASSWORD)) === 400);
    step('新密码能登录', (await login(page, temp)) === 200);
    await shot(page, 'login-new');
    await H.sleep(61_000); // 同一邮箱 60 秒内只发一封
    await resetTo(page, H.TEST_PASSWORD, 'restore');
    restored = true;
    step('换回原密码后能登录', (await login(page, H.TEST_PASSWORD)) === 200);
    result.result = '通过';
  } catch (e) {
    result.result = '失败';
    result.error = String(e?.message ?? e).slice(0, 500);
  } finally {
    result.passwordRestored = restored;
    await browser.close();
  }
}
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result));
