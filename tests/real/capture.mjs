// 固定样本采集（2026-10-10 用户确认的测试策略，ISS-032）：访问一次真实页面，只保存插件实际会用到的数据，
// 之后的本机样本测试用这些数据代替真实网站（不再打开 YouTube / X）。
// - YouTube：播放器信息（视频信息、可播放状态、字幕轨道列表）+ 播放器自己请求的一份字幕（json3）。
// - X：X 自己的帖子数据请求（graphql）返回内容、视频播放清单（m3u8）与字幕分段（vtt）。
// 样本存本机私有目录 ~/.vco-test-samples/pages/<日期>-<名称>/（第三方内容，不进仓库）；清单见 docs/m2/test-samples.md。
// 经 guard.mjs 打开页面（访问上限、间隔、同一视频每天 1 次、平台限制即停）；不使用 AutomationControlled（只在交付前 YouTube 冒烟中使用）。
// 用法：node tests/real/capture.mjs <名称> <网址> [<名称> <网址> …]
import { chromium } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AccessGuard, classify, launchArgs, STATUS, statusOf } from './guard.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EXT_DIR = path.join(ROOT, 'apps/extension/dist');
const PROFILE = process.env.VCO_TEST_PROFILE ?? path.join(os.homedir(), '.vco-test-profile/m2');
const SAMPLES = path.join(os.homedir(), '.vco-test-samples', 'pages');
const VERSION = 1; // 采集脚本版本：保存的内容变化时加 1
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const args = process.argv.slice(2);
if (!args.length || args.length % 2) {
  console.error('用法：node tests/real/capture.mjs <名称> <网址> [<名称> <网址> …]');
  process.exit(2);
}
const jobs = [];
for (let i = 0; i < args.length; i += 2) jobs.push({ name: args[i], url: args[i + 1] });

const guard = new AccessGuard({ script: 'capture' });
const ctx = await chromium.launchPersistentContext(PROFILE, { channel: 'chromium', headless: false, locale: 'en-US', viewport: { width: 1280, height: 860 }, args: launchArgs(EXT_DIR) });
const results = [];
for (const j of jobs) {
  const c = classify(j.url);
  const rec = { name: j.name, url: j.url, site: c?.site ?? null };
  const dir = path.join(SAMPLES, `${new Date().toISOString().slice(0, 10)}-${j.name}`);
  const page = await ctx.newPage();
  const saved = [];
  const save = (file, text, url) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
    // 只记网址的路径（查询参数里有平台的临时令牌，不保存）
    saved.push({ file, url: url.split('?')[0], bytes: Buffer.byteLength(text) });
  };
  let n = 0;
  page.on('response', async (res) => {
    const u = res.url();
    try {
      if (c?.site === 'youtube' && /\/api\/timedtext/.test(u) && !saved.some((s) => s.file === 'timedtext.json')) save('timedtext.json', await res.text(), u);
      if (c?.site === 'x' && /^https:\/\/(?:[a-z]+\.)?(?:x|twitter)\.com\/(?:i\/api\/)?graphql\//.test(u)) save(`graphql-${++n}.json`, await res.text(), u.split('?')[0]);
      if (c?.site === 'x' && /^https:\/\/video\.twimg\.com\//.test(u) && /\.(m3u8|vtt)(\?|$)/.test(u)) save(`media-${++n}${u.match(/\.(m3u8|vtt)/)[0]}`, await res.text(), u);
    } catch {
      /* 页面关闭或响应不可读：跳过 */
    }
  });
  try {
    if (!c) throw new Error('只采集 YouTube / X 页面');
    await guard.open(page, j.url);
    await sleep(7000);
    if (c.site === 'youtube') {
      const pr = await page.evaluate(() => {
        const p = document.getElementById('movie_player')?.getPlayerResponse?.();
        return p ? { videoDetails: p.videoDetails, playabilityStatus: { status: p.playabilityStatus?.status }, captions: p.captions } : null;
      });
      if (!pr) throw new Error('页面上没有播放器信息');
      save('player.json', JSON.stringify(pr, null, 2), j.url);
      // 打开播放器字幕，让播放器自己请求一次字幕（与真实使用相同）
      if (!saved.some((s) => s.file === 'timedtext.json')) {
        await page.evaluate(() => {
          const b = document.querySelector('.ytp-subtitles-button');
          if (b && b.getAttribute('aria-pressed') !== 'true') b.click();
        });
        await sleep(5000);
      }
      await guard.check(page, 'youtube');
      const tt = saved.find((s) => s.file === 'timedtext.json');
      rec.captionEvents = tt ? (JSON.parse(fs.readFileSync(path.join(dir, 'timedtext.json'), 'utf8') || '{}').events ?? []).filter((e) => e.segs).length : 0;
      if (!rec.captionEvents) rec.note = '播放器没有返回字幕内容（可能受平台限制）';
    } else {
      const v = page.locator('article video').first();
      await v.scrollIntoViewIfNeeded().catch(() => undefined);
      await v.evaluate((el) => { el.muted = true; return el.play().catch(() => undefined); }).catch(() => undefined);
      await sleep(8000);
      await guard.check(page, 'x');
      rec.graphql = saved.filter((s) => s.file.startsWith('graphql')).length;
      rec.playlists = saved.filter((s) => s.file.endsWith('.m3u8')).length;
      rec.vtt = saved.filter((s) => s.file.endsWith('.vtt')).length;
    }
    rec.status = (c.site === 'youtube' ? rec.captionEvents > 0 : rec.graphql > 0 && rec.playlists > 0) ? STATUS.PASS : STATUS.LIMITED;
  } catch (e) {
    rec.error = String(e).slice(0, 300);
    rec.status = statusOf(e);
  }
  if (saved.length) {
    rec.dir = dir;
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ name: j.name, url: j.url, site: c?.site, captured_at: new Date().toISOString(), capture_script_version: VERSION, status: rec.status, files: saved }, null, 2));
  }
  results.push(rec);
  console.log(JSON.stringify(rec));
  await page.close();
  if (rec.status === STATUS.LIMITED || rec.status === STATUS.MANUAL) break; // 平台限制或超出上限：停止本轮
}
await ctx.close();
