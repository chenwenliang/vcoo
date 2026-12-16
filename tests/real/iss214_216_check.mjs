// PLAN-032-v1 交付前真实检查（第六节第 7 步）：在本机开发服务上用测试账户 f07-real 登录网站，
// 翻译服务与语音识别各点一次“测试连接”（真实模型），确认：照样通过、标记“已验证”；“正在测试”标记清掉；
// 费用照记在这份配置下（翻译 1 条；openai_compatible 识别通过后还送一次 Opus 版，所以 1–2 条，ISS-181 S3）；
// 前后 /health 正常。另在翻译页把地址改成多打一个点的写法点保存（真实域名查询，ISS-216）：提示地址不合格、配置不变。
// 不改 tests/real/iss135_check.mjs（它按 10 月规则只认识别 1 条调用）。只打开本机网站，不打开 YouTube / X；真实调用模型 2–3 次（合计约 0.001 美元）。
//   set -a; . ~/.config/vco-m0/test-account.env; set +a; node tests/real/iss214_216_check.mjs <结果文件.json>
import { chromium } from '@playwright/test';
import fs from 'node:fs';
import * as H from './helpers.mjs';

const OUT = process.argv[2];
const EMAIL = 'f07-real@example.com';
const BAD = 'https://api..openai.com/v1';
const result = { name: 'PLAN-032-v1：真实模型测试连接照常通过、费用照记、/health 正常；地址多打一个点提示不合格（真实开发服务）', env: H.ENV.name, at: new Date().toISOString(), steps: [], calls: {} };
const step = (name, ok, extra = {}) => {
  result.steps.push({ name, ok, ...extra });
  if (!ok) throw new Error(`步骤失败：${name}`);
};
const healthy = (label) => {
  const h = H.health();
  step(`${label}：开发服务健康检查正常、真实模式`, h.status === 'ok' && h.simulated === false && h.worker === 'ok', { health: h });
};

const browser = await chromium.launch({ channel: 'chromium' });
try {
  healthy('开始前');
  const page = await (await browser.newContext({ locale: 'zh-CN' })).newPage();
  await page.goto(`${H.ENV.site}/login?next=/settings/translation`);
  await page.fill('#email', EMAIL);
  await page.fill('#password', H.TEST_PASSWORD);
  const img = page.locator('img[data-captcha-id]');
  await img.waitFor({ timeout: 15000 });
  await H.sleep(500);
  const cid = await img.getAttribute('data-captcha-id');
  await page.fill('#captcha', (await (await fetch(`${H.ENV.api}/dev/captcha-answer?captcha_id=${encodeURIComponent(cid)}`)).json()).answer);
  await page.click('#login-form button[type=submit]');
  await page.waitForURL((u) => u.pathname === '/settings/translation', { timeout: 15000 });
  for (const purpose of ['translation', 'asr']) {
    await page.goto(`${H.ENV.site}/settings/${purpose}`);
    await page.getByRole('button', { name: H.T('settings.test'), exact: true }).waitFor({ timeout: 15000 });
    await H.sleep(500);
    const pid = H.sql(`select id from model_profiles where owner_id = ${H.uid(EMAIL)} and purpose = '${purpose}'`);
    const model = H.sql(`select protocol || ' ' || model from model_profiles where id = '${pid}'`);
    const before = Number(H.sql(`select coalesce(max(id), 0) from usage_records where owner_id = ${H.uid(EMAIL)}`));
    const t0 = Date.now();
    const answer = page.waitForResponse((r) => r.url().endsWith(`/model-profiles/${pid}/test`) && r.request().method() === 'POST', { timeout: 60000 });
    await page.getByRole('button', { name: H.T('settings.test'), exact: true }).click();
    await page.getByRole('button', { name: H.T('settings.test.run') }).click();
    const r = await answer;
    const notice = page.locator('.notice[role=status]');
    await notice.waitFor({ timeout: 40000 });
    const ms = Date.now() - t0;
    const text = await notice.innerText();
    await page.screenshot({ path: OUT.replace(/\.json$/, `-${purpose}.png`), fullPage: true });
    const body = await r.json();
    step(`${purpose}（${model}）：接口 200、test_status passed`, r.status() === 200 && body.test_status === 'passed', { status: r.status(), test_status: body.test_status, ms });
    step(`${purpose}：页面显示“测试通过，可以使用。”`, text === H.T('settings.test.passed'), { text });
    step(`${purpose}：标记为“已验证”`, (await page.locator('.panel-head .badge').innerText()) === H.T('settings.badge.verified'));
    step(`${purpose}：“正在测试”标记已清掉`, H.sql(`select test_started_at is null from model_profiles where id = '${pid}'`) === 't');
    const usage = H.sql(`select operation, outcome, coalesce(error_code, ''), coalesce(profile_id, ''), tokens_in, tokens_out, audio_ms from usage_records where owner_id = ${H.uid(EMAIL)} and id > ${before} order by id`);
    const rows = usage.split('\n').filter(Boolean).map((l) => l.split('\t'));
    const max = purpose === 'asr' ? 2 : 1;
    step(`${purpose}：费用照记，${max === 1 ? '1 条' : '1–2 条（WAV + Opus）'}测试连接调用，记在这份配置下，第一条已处理`, rows.length >= 1 && rows.length <= max && rows.every((x) => x[0] === 'capability_test' && x[3] === pid) && rows[0][1] === 'ok', { usage });
    result.calls[purpose] = { ms, rows: rows.map((x) => ({ outcome: x[1], error_code: x[2] || null, tokens_in: Number(x[4]) || null, tokens_out: Number(x[5]) || null, audio_ms: Number(x[6]) || null })) };
  }
  healthy('测试连接之后');

  // ISS-216：真实域名查询下，地址多打一个点
  await page.goto(`${H.ENV.site}/settings/translation`);
  await page.getByRole('button', { name: H.T('settings.save'), exact: true }).waitFor({ timeout: 15000 });
  await H.sleep(500);
  const snap = () => H.sql(`select endpoint || ' ' || model || ' ' || test_status || ' ' || coalesce(credential_id, '') from model_profiles where owner_id = ${H.uid(EMAIL)} and purpose = 'translation'`);
  const before = snap();
  await page.fill('#endpoint', BAD);
  const saved = page.waitForResponse((r) => r.url().endsWith('/api/v1/model-profiles') && r.request().method() === 'POST');
  await page.getByRole('button', { name: H.T('settings.save'), exact: true }).click();
  const sr = await saved;
  const sb = await sr.json();
  await page.locator('.error-text').filter({ hasText: H.T('error.profile.endpoint_invalid') }).waitFor({ timeout: 10000 });
  await page.screenshot({ path: OUT.replace(/\.json$/, '-endpoint-invalid.png'), fullPage: true });
  step('地址多打一个点：接口 422 profile.endpoint_invalid', sr.status() === 422 && sb.code === 'profile.endpoint_invalid', { status: sr.status(), code: sb.code, message: sb.message });
  step('地址多打一个点：页面提示“请输入完整有效的服务地址。”', true);
  step('地址多打一个点：数据库里的配置没变', snap() === before, { before });
  await page.goto(`${H.ENV.site}/settings/translation`); // 丢掉没保存的输入
  healthy('结束时');
  result.ok = true;
  result.result = '通过';
} catch (e) {
  result.ok = false;
  result.result = '失败';
  result.error = String(e?.message ?? e);
} finally {
  await browser.close();
  fs.writeFileSync(OUT, JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ ok: result.ok, result: result.result, error: result.error, steps: result.steps.length }));
}
