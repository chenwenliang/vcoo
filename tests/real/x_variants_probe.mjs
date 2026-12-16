// PLAN-024-v1 第 2 步（ISS-183 前提，只读）：X 帖子数据（graphql 返回）里有没有视频的主播放清单地址（video_info.variants 中的 .m3u8），
// 与播放器实际下载的主清单（带 #EXT-X-STREAM-INF 的 .m3u8）是否同一个。打开一次帖子页（经 guard），用浏览器调试通道（网页看不到）记录；
// 不点“开始翻译”，不调用模型。
//   VCO_OUT=<结果目录> node tests/real/x_variants_probe.mjs <帖子地址>
// 结果写 <结果目录>/x-variants-probe-<时刻>.json。不用 AutomationControlled（X）。
import { chromium } from '@playwright/test';
import { AccessGuard, launchArgs } from './guard.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EXT_DIR = path.join(ROOT, 'apps/extension/dist');
if (!process.env.VCO_OUT) { console.error('请设置 VCO_OUT（结果目录）'); process.exit(2); }
const OUT = path.resolve(ROOT, process.env.VCO_OUT);
const PROFILE = path.join(os.homedir(), '.vco-test-profile/m2');
const url = process.argv[2];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rec = { url, at: new Date().toISOString(), graphql_variants: [], player_masters: [], graphql_responses: 0 };

/** 在返回的数据里找 video_info.variants 中的 .m3u8 地址，连同所属视频编号 */
function variantsIn(root) {
  const out = [];
  const walk = (o, depth) => {
    if (!o || typeof o !== 'object' || depth > 60) return;
    if (Array.isArray(o)) return o.forEach((x) => walk(x, depth + 1));
    if (o.type === 'video' && o.video_info?.variants) {
      for (const v of o.video_info.variants) if (/\.m3u8(\?|$)/.test(String(v?.url ?? ''))) out.push({ media_id: o.id_str ?? null, content_type: v.content_type ?? null, url: String(v.url) });
    }
    for (const k in o) if (o[k] && typeof o[k] === 'object') walk(o[k], depth + 1);
  };
  walk(root, 0);
  return out;
}

fs.mkdirSync(OUT, { recursive: true });
fs.rmSync(path.join(PROFILE, 'Default', 'Service Worker'), { recursive: true, force: true });
const ctx = await chromium.launchPersistentContext(PROFILE, { channel: 'chromium', headless: false, locale: 'zh-CN', viewport: { width: 1280, height: 860 }, args: launchArgs(EXT_DIR) });
try {
  const guard = new AccessGuard({ script: 'x_variants_probe' });
  const page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Network.enable');
  const reqs = new Map();
  cdp.on('Network.requestWillBeSent', (e) => {
    const u = e.request.url;
    if (/\/graphql\//.test(u) || /video\.twimg\.com\/.*\.m3u8(\?|$)/.test(u)) reqs.set(e.requestId, { url: u, type: e.type });
  });
  cdp.on('Network.loadingFinished', async (e) => {
    const r = reqs.get(e.requestId);
    if (!r) return;
    try {
      const { body, base64Encoded } = await cdp.send('Network.getResponseBody', { requestId: e.requestId });
      const text = base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body;
      if (/\/graphql\//.test(r.url)) {
        rec.graphql_responses++;
        try {
          for (const v of variantsIn(JSON.parse(text))) if (!rec.graphql_variants.some((x) => x.url === v.url)) rec.graphql_variants.push({ ...v, from: r.url.split('?')[0].split('/').pop() });
        } catch { /* 不是 JSON */ }
      } else if (text.includes('#EXT-X-STREAM-INF')) {
        rec.player_masters.push({ url: r.url, type: r.type, subtitles: text.split('\n').filter((l) => l.startsWith('#EXT-X-MEDIA:') && l.includes('TYPE=SUBTITLES')) });
      }
    } catch (err) {
      /* 取不到内容（已被丢弃）：忽略 */
    }
  });
  await guard.open(page, url);
  await sleep(6000);
  await page.mouse.wheel(0, 700); // 滚到视频，让播放器下载主清单
  await sleep(8000);
  const strip = (u) => u.split('?')[0];
  rec.same_master = rec.player_masters.length > 0 && rec.player_masters.every((m) => rec.graphql_variants.some((v) => strip(v.url) === strip(m.url)));
  rec.note = `帖子数据 ${rec.graphql_responses} 次；其中 .m3u8 地址 ${rec.graphql_variants.length} 个；播放器主清单 ${rec.player_masters.length} 个；主清单地址都在帖子数据里：${rec.same_master}`;
} catch (err) {
  rec.error = String(err).slice(0, 300);
} finally {
  await ctx.close().catch(() => undefined);
}
const file = path.join(OUT, `x-variants-probe-${Date.now()}.json`);
fs.writeFileSync(file, JSON.stringify(rec, null, 2));
console.log(rec.error ?? rec.note, file);
