// 用法：node tests/real/b_align/live.mjs <测试视频.webm> <原始声音16k.raw>
// 用后台同样的换算（最近的时间点按倍速推算、扣 latency）算每包的视频位置，与原始声音互相关，找出还差多少。
import { chromium } from '@playwright/test';
import { build } from 'vite';
import fs from 'node:fs';
import path from 'node:path';
const here = path.dirname(new URL(import.meta.url).pathname);
const [video, raw] = process.argv.slice(2);
const out = await build({ root: here, configFile: false, logLevel: 'warn', build: { write: false, lib: { entry: path.join(here, 'live.ts'), name: 'h', formats: ['iife'] }, minify: false } });
const code = out[0].output[0].code;
const orig = new Int16Array(fs.readFileSync(raw).buffer.slice(0));
const vbuf = fs.readFileSync(video);
const ranged = (range) => {
  const m = /bytes=(\d+)-(\d*)/.exec(range ?? '');
  if (!m) return { status: 200, headers: { 'content-type': 'video/webm', 'accept-ranges': 'bytes', 'content-length': String(vbuf.length) }, body: vbuf };
  const a = Number(m[1]), z = m[2] ? Math.min(Number(m[2]), vbuf.length - 1) : vbuf.length - 1;
  return { status: 206, headers: { 'content-type': 'video/webm', 'accept-ranges': 'bytes', 'content-range': `bytes ${a}-${z}/${vbuf.length}`, 'content-length': String(z - a + 1) }, body: vbuf.subarray(a, z + 1) };
};
const b = await chromium.launch({ channel: 'chromium' });
const page = await b.newPage();
await page.route('https://t.test/**', (r) => (r.request().url().endsWith('.webm') ? r.fulfill(ranged(r.request().headers()['range'])) : r.fulfill({ status: 200, contentType: 'text/html', body: '<video src="/v.webm" muted playsinline preload="auto"></video>' })));
await page.goto('https://t.test/');
await page.waitForFunction(() => document.querySelector('video').readyState >= 4);
await page.addScriptTag({ content: code });
const { bodies } = await page.evaluate(() => window.__live(5000, 20));
await b.close();
const SR = 16000;
const anchors = bodies.flatMap((x) => x.anchors);
// 后台 media_ms（不扣延迟）：最近的不晚于该帧的时间点按倍速推算
const mediaMs = (f) => { let best = null; for (const a of anchors) if (a.f <= f && (!best || a.f >= best.f)) best = a; best ??= anchors.reduce((x, y) => (y.f < x.f ? y : x)); return best.m + ((f - best.f) * 1000) / SR * best.r; };
const lags = [];
for (const x of bodies) {
  const pcm = new Int16Array(Buffer.from(x.pcm, 'base64').buffer.slice(0));
  if (pcm.length < SR / 2) continue;
  const claimed = Math.round((mediaMs(x.start_frame) - 80) * 16); // 后台对来源 c 扣 80 毫秒
  let best = -Infinity, bestLag = 0;
  for (let lag = -SR; lag <= SR; lag += 4) {
    const s0 = claimed + lag;
    if (s0 < 0 || s0 + pcm.length > orig.length) continue;
    let dot = 0, n1 = 0, n2 = 0;
    for (let i = 0; i < pcm.length; i += 2) { const o = orig[s0 + i]; dot += pcm[i] * o; n1 += pcm[i] * pcm[i]; n2 += o * o; }
    const r = dot / Math.sqrt(n1 * n2 + 1e-9);
    if (r > best) { best = r; bestLag = lag; }
  }
  if (best > 0.5) lags.push(Math.round(bestLag / 16));
}
lags.sort((a, b) => a - b);
console.log('packets', bodies.length, 'lags (ms, 含后台扣的 80；正 = 实际声音在后台换算位置之后)', JSON.stringify(lags), 'median', lags[lags.length >> 1]);
