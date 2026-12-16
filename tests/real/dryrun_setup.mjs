// 脚本试跑（VCO_DRYRUN=1，模拟）的准备：在独立测试服务（vco_e2e，模拟模型）上新建一个测试账户，配好模拟的翻译与识别服务，
// 并让一个新的测试浏览器资料里的插件登录这个账户（相当于真实运行时的 f07-real 与 ~/.vco-test-profile/m2）。
//   VCO_DRYRUN=1 node tests/real/dryrun_setup.mjs <资料目录>   → 输出 {"email": …, "profile": …}
import { chromium } from '@playwright/test';
import { launchArgs } from './guard.mjs';
import * as H from './helpers.mjs';
import fs from 'node:fs';

if (!H.DRY) {
  console.error('只用于试跑：请设 VCO_DRYRUN=1');
  process.exit(2);
}
const problem = H.envProblem();
if (problem) {
  console.error(problem);
  process.exit(2);
}
const dir = process.argv[2];
fs.mkdirSync(dir, { recursive: true });
const email = `dry-source+${Date.now().toString(36)}@example.com`;
const ctx = await chromium.launchPersistentContext(dir, { channel: 'chromium', headless: false, locale: 'zh-CN', args: launchArgs(H.ENV.ext, {}) });
try {
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  await H.loginAs(ctx, sw, email);
  const site = await H.siteSession(ctx);
  // 模型地址用能解析的 example.com：m3_9 复制配置（tests/real/f11_3_prepare.py 直接调后台 save_profile，不经 API 的模拟解析）时会真的解析域名；
  // 测试服务为模拟模型（MockTransport），任何地址都不发生真实连接
  for (const [purpose, model] of [['translation', 'gpt-5.4-mini'], ['asr', 'whisper-1']]) {
    const saved = await site.call('POST', '/model-profiles', { purpose, protocol: 'openai_compatible', endpoint: 'https://example.com/v1', model, api_key: `sk-dryrun-${purpose}-0001` });
    if (saved.status !== 200) throw new Error(`保存模拟${purpose}配置失败：${saved.status}`);
    const tested = await site.call('POST', `/model-profiles/${saved.body.id}/test`);
    if (tested.status !== 200) throw new Error(`测试模拟${purpose}配置失败：${tested.status}`);
  }
} finally {
  await ctx.close();
}
console.log(JSON.stringify({ email, profile: dir }));
