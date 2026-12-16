// 用法：node tests/real/b_align/run.mjs <测试视频.webm> <原始声音16k.raw>
// 在普通测试页上预读 [5, 35) 秒，逐个 1 秒声音块与原始声音做互相关，找出预读声音的实际位置与标注位置之差。
import { chromium } from '@playwright/test';
import { build } from 'vite';
import fs from 'node:fs';
import path from 'node:path';
const here = path.dirname(new URL(import.meta.url).pathname);
const [video, raw] = process.argv.slice(2);
const out = await build({ root: here, configFile: false, logLevel: 'warn', build: { write: false, lib: { entry: path.join(here, 'harness.ts'), name: 'h', formats: ['iife'] }, minify: false } });
const code = out[0].output[0].code;
const orig = new Int16Array(fs.readFileSync(raw).buffer.slice(0));
const b = await chromium.launch({ channel: 'chromium' });
const page = await b.newPage();
const vbuf = fs.readFileSync(video);
const ranged = (range) => {
  const m = /bytes=(\d+)-(\d*)/.exec(range ?? '');
  if (!m) return { status: 200, headers: { 'content-type': 'video/webm', 'accept-ranges': 'bytes', 'content-length': String(vbuf.length) }, body: vbuf };
  const a = Number(m[1]), z = m[2] ? Math.min(Number(m[2]), vbuf.length - 1) : vbuf.length - 1;
  return { status: 206, headers: { 'content-type': 'video/webm', 'accept-ranges': 'bytes', 'content-range': `bytes ${a}-${z}/${vbuf.length}`, 'content-length': String(z - a + 1) }, body: vbuf.subarray(a, z + 1) };
};
await page.route('https://t.test/**', (r) => (r.request().url().endsWith('.webm') ? r.fulfill(ranged(r.request().headers()['range'])) : r.fulfill({ status: 200, contentType: 'text/html', body: '<video src="/v.webm" muted playsinline preload="auto"></video>' })));
page.on('console', (m) => console.log('page:', m.text()));
await page.goto('https://t.test/');
await page.waitForFunction(() => document.querySelector('video').readyState >= 4);
await page.addScriptTag({ content: code });
const res = await page.evaluate(() => window.__bAlign(5000, 35000));
await b.close();
if (process.env.OUT_RAW) {
  // 导出预读还原后的声音（16 kHz）与同一段、等长的原始声音，供识别对比（本机等长重测）
  const first = res.chunks[0].start, last = res.chunks.at(-1);
  const total = last.start + last.pcm.length - first;
  const b16 = new Int16Array(total);
  for (const c of res.chunks) b16.set(c.pcm, c.start - first);
  fs.writeFileSync(process.env.OUT_RAW + '.b.raw', Buffer.from(b16.buffer));
  fs.writeFileSync(process.env.OUT_RAW + '.orig.raw', Buffer.from(orig.slice(first, first + total).buffer));
  console.log('exported', first / 16, 'ms ..', (first + total) / 16, 'ms');
}
console.log('result', res.result, 'chunks', res.chunks.length, 'first starts (ms)', JSON.stringify(res.chunks.slice(0, 3).map((c) => Math.round(c.start / 16))));
const SR = 16000;
const offsets = [];
for (const c of res.chunks) {
  const x = Float32Array.from(c.pcm);
  if (x.length < SR / 2) continue;
  let best = -Infinity, bestLag = 0;
  for (let lag = -5 * SR; lag <= 5 * SR; lag += 4) {
    const s0 = c.start + lag;
    if (s0 < 0 || s0 + x.length > orig.length) continue;
    let dot = 0, n1 = 0, n2 = 0;
    for (let i = 0; i < x.length; i += 2) { const o = orig[s0 + i]; dot += x[i] * o; n1 += x[i] * x[i]; n2 += o * o; }
    const r = dot / Math.sqrt(n1 * n2 + 1e-9);
    if (r > best) { best = r; bestLag = lag; }
  }
  offsets.push({ at_ms: Math.round(c.start / 16), lag_ms: Math.round(bestLag / 16), r: +best.toFixed(3) });
}
console.log(JSON.stringify(offsets));
const good = offsets.filter((o) => o.r > 0.5).map((o) => o.lag_ms).sort((a, b) => a - b);
console.log('median lag (ms, 正 = 预读声音实际在标注位置之后)', good[good.length >> 1], 'n', good.length);
