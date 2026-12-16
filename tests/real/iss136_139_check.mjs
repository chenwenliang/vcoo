// PLAN-015-v1-A3 交付前真实检查（第六节 6，Q7 ① ③ ④）：在本机开发服务上用测试账户 f07-real 登录网站，
// 翻译服务（gpt-5.4-mini）与语音识别（Groq whisper-large-v3-turbo）各点一次“测试连接”，确认：
// 照样通过、仍“已验证”；每项只真实请求一次模型；费用记录带上了服务商的请求编号（Q5）。
// 另在本机真实查一个按规定一定不存在的域名（vco-check.invalid，RFC 6761），确认连接时判为“域名不存在”（Q6，免费，不发请求）。
// 只打开本机网站，不打开 YouTube / X；真实调用模型两次（合计不到 0.01 美元）。
//   set -a; . ~/.config/vco-m0/test-account.env; set +a; node tests/real/iss136_139_check.mjs <结果文件.json>
import { chromium } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import * as H from './helpers.mjs';

const OUT = process.argv[2];
const EMAIL = 'f07-real@example.com';
const WANT = { translation: 'gpt-5.4-mini', asr: 'whisper-large-v3-turbo' };
const result = { name: 'A3：真实模型测试连接照常通过、记下请求编号；不存在的域名判为“域名不存在”（真实开发服务）', env: H.ENV.name, at: new Date().toISOString(), steps: [], calls: {} };
const step = (name, ok, extra = {}) => {
  result.steps.push({ name, ok, ...extra });
  if (!ok) throw new Error(`步骤失败：${name}`);
};

const browser = await chromium.launch({ channel: 'chromium' });
try {
  step('开发服务健康检查为真实模式', H.health().simulated === false);
  step('数据库已有“请求编号”字段（迁移 f2b4d6a8c0e3）', H.sql(`select count(*) from information_schema.columns where table_name = 'usage_records' and column_name = 'request_id'`) === '1');
  // Q6：真实系统解析一个一定不存在的域名，连接时判为“域名不存在”（不发请求）
  const dns = execFileSync('services/backend/.venv/bin/python', ['-c', [
    'from vco.adapters.http_call import send, post, guarded_transport, CallError',
    'import httpx, json',
    'h = httpx.Client(transport=guarded_transport(exempt=frozenset()), timeout=httpx.Timeout(10, connect=5), trust_env=False)',
    'a = []',
    'try:',
    '    send(h, "translate", a, lambda: post(h, "https://vco-check.invalid/v1/chat/completions", json={}))',
    '    print(json.dumps({"sent": True}))',
    'except CallError as e:',
    '    print(json.dumps({"code": e.code, "gone": e.gone, "attempts": len(a), "outcome": a[-1].outcome if a else None}))',
  ].join('\n')], { cwd: process.cwd(), encoding: 'utf8' }).trim();
  const d = JSON.parse(dns);
  step('vco-check.invalid：判为“域名不存在”、只试 1 次、确认未收费', d.code === 'model.unexpected_redirect' && d.gone === true && d.attempts === 1 && d.outcome === 'error', { dns: d });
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
  await page.waitForURL((u) => u.pathname === '/settings/translation', { timeout: 15000 }); // 登录页地址里也带着 next=/settings/translation，只认真正跳过去
  for (const purpose of ['translation', 'asr']) {
    await page.goto(`${H.ENV.site}/settings/${purpose}`);
    await page.getByRole('button', { name: H.T('settings.test'), exact: true }).waitFor({ timeout: 15000 });
    await H.sleep(500); // 等配置读回来
    const model = (await page.locator('#model').isVisible()) ? await page.inputValue('#model') : await page.inputValue('#model-choice');
    step(`${purpose}：模型是 ${WANT[purpose]}`, model === WANT[purpose], { model });
    const pid = H.sql(`select id from model_profiles where owner_id = ${H.uid(EMAIL)} and purpose = '${purpose}'`);
    const before = Number(H.sql(`select coalesce(max(id), 0) from usage_records where owner_id = ${H.uid(EMAIL)}`));
    const t0 = Date.now();
    await page.getByRole('button', { name: H.T('settings.test'), exact: true }).click();
    await page.getByRole('button', { name: H.T('settings.test.run') }).click();
    const notice = page.locator('.notice[role=status]');
    await notice.waitFor({ timeout: 40000 });
    const ms = Date.now() - t0;
    const text = await notice.innerText();
    await page.screenshot({ path: OUT.replace(/\.json$/, `-${purpose}.png`), fullPage: true });
    step(`${purpose}：测试连接显示“测试通过，可以使用。”`, text === H.T('settings.test.passed'), { text, ms });
    step(`${purpose}：标记为“已验证”`, (await page.locator('.panel-head .badge').innerText()) === H.T('settings.badge.verified'));
    step(`${purpose}：用时在 20 秒以内`, ms < 20000, { ms });
    const usage = H.sql(`select operation, outcome, coalesce(error_code, ''), coalesce(profile_id, ''), tokens_in, tokens_out, audio_ms, coalesce(request_id, '') from usage_records where owner_id = ${H.uid(EMAIL)} and id > ${before} order by id`);
    const rows = usage.split('\n').filter(Boolean).map((l) => l.split('\t'));
    step(`${purpose}：只真实请求了一次模型，结果“已处理”、记在这份配置下`, rows.length === 1 && rows[0][0] === 'capability_test' && rows[0][1] === 'ok' && rows[0][2] === '' && rows[0][3] === pid, { usage });
    step(`${purpose}：费用记录带上了服务商的请求编号`, rows[0][7] !== '', { request_id: rows[0][7] });
    result.calls[purpose] = { ms, tokens_in: Number(rows[0][4]) || null, tokens_out: Number(rows[0][5]) || null, audio_ms: Number(rows[0][6]) || null, request_id: rows[0][7] };
  }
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
