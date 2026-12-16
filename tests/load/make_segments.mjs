// ISS-181 S3（PLAN-025-v4-S3 D9）：压测用的“插件切好、压好的段”，用插件同一套切段器预先算好。
// 做法：Chrome（Playwright 自带）加载构建好的插件，在插件自己的页面里像录音脚本一样连到隐藏页面（vco-seg:），
// 把 load-config.json 的 5 段本机声音样本首尾相接、1 秒一块按“字幕缓冲预读”（来源 b）送进去，收回切好、编好的段。
// 结果存本机测试样本目录（不进仓库）：<out>/manifest.json（每段起止帧、送识别起点、格式、文件名）与 NNNNN.ogg。
// 用法（仓库根目录）：node tests/load/make_segments.mjs <构建好的插件目录> [输出目录，默认 ~/.vco-test-samples/s3-segments]
import { chromium } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname);
const repo = path.resolve(here, '../..');
const ext = path.resolve(process.argv[2] ?? 'apps/extension/dist');
const out = path.resolve((process.argv[3] ?? '~/.vco-test-samples/s3-segments').replace(/^~/, os.homedir()));
const cfg = JSON.parse(fs.readFileSync(path.join(here, 'load-config.json'), 'utf8'));

function pcmOf(file) {
  const b = fs.readFileSync(path.join(repo, file));
  let o = 12;
  while (b.toString('latin1', o, o + 4) !== 'data') o += 8 + b.readUInt32LE(o + 4);
  if (b.readUInt32LE(24) !== 16000 || b.readUInt16LE(22) !== 1 || b.readUInt16LE(34) !== 16) throw new Error(`声音样本格式不对：${file}`);
  return b.subarray(o + 8, o + 8 + b.readUInt32LE(o + 4));
}
const pcm = Buffer.concat(cfg.samples.audio.map(pcmOf));
// 切段设置：由后端按它的设置算（vco.app.audio.audio_rules；地址同 seed.py ENDPOINT，压测的模拟识别服务收 Opus、不是 Groq），不在这里写数字
const backend = path.join(repo, 'services/backend');
const rules = JSON.parse(execFileSync(path.join(backend, '.venv/bin/python'), ['-c', `import json; from vco.app.audio import audio_rules; print(json.dumps(audio_rules('opus', 'https://api.load.test/v1')))`], { cwd: backend, env: { ...process.env, VCO_ENV: 'test' } }).toString());

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-s3-seg-'));
const ctx = await chromium.launchPersistentContext(dir, { channel: 'chromium', args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`] });
try {
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  const id = new URL(sw.url()).host;
  await sw.evaluate(async () => {
    if (!(await chrome.offscreen.hasDocument())) await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['WORKERS'], justification: 'load test segments' });
  });
  const page = await ctx.newPage();
  await page.goto(`chrome-extension://${id}/popup.html`);
  const segs = await page.evaluate(
    async ({ b64, rules }) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const port = chrome.runtime.connect({ name: 'vco-seg:loadtool' });
      const got = [];
      const ended = new Promise((resolve) => port.onMessage.addListener((m) => (m.type === 'seg' ? got.push(m.body) : m.type === 'ended' && resolve())));
      port.postMessage({ type: 'rules', rules, seq: 0 });
      const step = 32000; // 1 秒
      for (let o = 0; o < bytes.length; o += step) {
        const part = bytes.subarray(o, o + step);
        let s = '';
        for (let i = 0; i < part.length; i += 0x8000) s += String.fromCharCode(...part.subarray(i, i + 0x8000));
        port.postMessage({ type: 'pcm', epoch: 1, source: 'b', start: o / 2, pcm: btoa(s), anchors: [{ f: o / 2, m: Math.round(o / 32), r: 1 }] });
      }
      port.postMessage({ type: 'end' });
      await ended;
      return got;
    },
    { b64: pcm.toString('base64'), rules },
  );
  fs.mkdirSync(out, { recursive: true });
  for (const f of fs.readdirSync(out)) if (f.endsWith('.ogg')) fs.unlinkSync(path.join(out, f));
  const manifest = segs.map((s, i) => {
    const file = s.audio ? `${String(i).padStart(5, '0')}.ogg` : null;
    if (file) fs.writeFileSync(path.join(out, file), Buffer.from(s.audio, 'base64'));
    return { start: s.start_frame, end: s.end_frame, audio_start: s.audio_start_frame, format: s.format, file, sha256: s.sha256 };
  });
  const total = pcm.length / 2;
  fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify({ note: 'tests/load/make_segments.mjs 生成：load-config.json 的声音样本首尾相接，用插件切段器切好、压好（来源 b）', samples: cfg.samples.audio, frames: total, rules, segments: manifest }, null, 1));
  const speech = manifest.filter((m) => m.file);
  console.log(`段 ${manifest.length}（说话 ${speech.length}、静音 ${manifest.length - speech.length}），声音 ${(total / 16000).toFixed(1)} 秒，文件合计 ${speech.reduce((a, m) => a + fs.statSync(path.join(out, m.file)).size, 0)} 字节 → ${out}`);
} finally {
  await ctx.close();
}
