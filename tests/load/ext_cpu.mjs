// ISS-181 S3（PLAN-025-v4-S3 S3-Q6 第 5 条）：插件在用户电脑上做语音检测、切段、压缩用多少 CPU（本机实测，Playwright 自带 Chromium）。
// 做法：加载构建好的插件，在插件自己的页面里像录音脚本一样连到隐藏页面，按真实节奏送声音（load-config.json 的本机样本，1 秒一块）：
//   1 倍速（边看边录）seconds1 秒；8 倍速（字幕缓冲预读）seconds8 秒。
// 用 Chrome 的进程信息（CDP SystemInfo.getProcessInfo）读隐藏页面所在进程（渲染进程）前后的 CPU 时间，得出“占一个核的百分比”。
// 只量 S3 新加的部分（语音检测、切段、编码、往隐藏页面传声音）；录音本身（S3 以前就有）不在内。
// 用法（仓库根目录）：node tests/load/ext_cpu.mjs <构建好的插件目录> <结果文件> [seconds1=60] [seconds8=30]
import { chromium } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname);
const repo = path.resolve(here, '../..');
const ext = path.resolve(process.argv[2]);
const outFile = path.resolve(process.argv[3]);
const sec1 = Number(process.argv[4] ?? 60);
const sec8 = Number(process.argv[5] ?? 30);
const cfg = JSON.parse(fs.readFileSync(path.join(here, 'load-config.json'), 'utf8'));
const backend = path.join(repo, 'services/backend');
const rules = JSON.parse(execFileSync(path.join(backend, '.venv/bin/python'), ['-c', "import json; from vco.app.audio import audio_rules; print(json.dumps(audio_rules('opus', '')))"], { cwd: backend, env: { ...process.env, VCO_ENV: 'test' } }).toString());

function pcmOf(file) {
  const b = fs.readFileSync(path.join(repo, file));
  let o = 12;
  while (b.toString('latin1', o, o + 4) !== 'data') o += 8 + b.readUInt32LE(o + 4);
  return b.subarray(o + 8, o + 8 + b.readUInt32LE(o + 4));
}
const pcm = Buffer.concat(cfg.samples.audio.map(pcmOf));

const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'vco-s3-cpu-')), { channel: 'chromium', args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`] });
try {
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  const id = new URL(sw.url()).host;
  await sw.evaluate(async () => {
    if (!(await chrome.offscreen.hasDocument())) await chrome.offscreen.createDocument({ url: 'offscreen.html', reasons: ['WORKERS'], justification: 'cpu measurement' });
  });
  const browserCdp = await ctx.browser().newBrowserCDPSession();
  const page = await ctx.newPage();
  await page.goto(`chrome-extension://${id}/popup.html`);
  // 隐藏页面所在的渲染进程：按网址找到它的目标，再按进程号读 CPU 时间
  const targets = (await browserCdp.send('Target.getTargets')).targetInfos;
  const off = targets.find((t) => t.url.endsWith('/offscreen.html'));
  if (!off) throw new Error('找不到隐藏页面');
  const offPid = async () => {
    const info = await browserCdp.send('SystemInfo.getProcessInfo');
    return info.processInfo;
  };
  const procs0 = await offPid();
  // 样本先放进页面（解码一次 17 MB，不在计时之内；真实使用时没有这一步）
  await page.evaluate((b64) => {
    window.__pcm = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  }, pcm.toString('base64'));
  const run = async (speed, seconds) => {
    const before = await offPid();
    const t0 = Date.now();
    const r = await page.evaluate(
      async ({ rules, speed, seconds }) => {
        const bytes = window.__pcm;
        const port = chrome.runtime.connect({ name: `vco-seg:cpu-${speed}` });
        let segs = 0;
        const ended = new Promise((resolve) => port.onMessage.addListener((m) => (m.type === 'seg' ? segs++ : m.type === 'ended' && resolve())));
        port.postMessage({ type: 'rules', rules, seq: 0 });
        const t0 = performance.now();
        for (let k = 0; k < seconds * speed; k++) {
          const o = (k * 32000) % (bytes.length - 32000);
          const part = bytes.subarray(o, o + 32000);
          let s = '';
          for (let i = 0; i < part.length; i += 0x8000) s += String.fromCharCode(...part.subarray(i, i + 0x8000));
          port.postMessage({ type: 'pcm', epoch: 1, source: speed > 1 ? 'b' : 'c', start: k * 16000, pcm: btoa(s), anchors: [{ f: k * 16000, m: k * 1000, r: 1 }] });
          await new Promise((r) => setTimeout(r, Math.max(0, t0 + ((k + 1) * 1000) / speed - performance.now())));
        }
        port.postMessage({ type: 'end' });
        await ended;
        port.disconnect();
        return { segs, audioS: seconds * speed };
      },
      { rules, speed, seconds },
    );
    const wall = (Date.now() - t0) / 1000;
    const after = await offPid();
    return { speed, wallS: wall, ...r, before, after };
  };
  // 空闲底数：同样的页面开着、什么都不送，量 sec1 秒（从各项里扣掉）
  const idleBefore = await offPid();
  const ti = Date.now();
  await page.waitForTimeout(sec1 * 1000);
  const idle = { wallS: (Date.now() - ti) / 1000, before: idleBefore, after: await offPid() };
  const live = await run(1, sec1);
  const fast = await run(8, sec8);
  // 每个渲染进程的 CPU 时间增量；隐藏页面所在的那个增量最大（其余页面这期间闲着）
  const delta = (a, b) => {
    const m = new Map(a.map((p) => [p.id, p.cpuTime]));
    return b.filter((p) => p.type === 'renderer').map((p) => ({ id: p.id, cpu: p.cpuTime - (m.get(p.id) ?? 0) })).sort((x, y) => y.cpu - x.cpu)[0];
  };
  const out = { environment: '本机（Playwright 自带 Chromium，模拟节奏，不访问网站）', ua: await page.evaluate(() => navigator.userAgent), cores: os.cpus().length, cpu: os.cpus()[0]?.model, rules, results: [] };
  const di = delta(idle.before, idle.after);
  const idlePerS = di.cpu / idle.wallS;
  out.idle = { wall_s: Math.round(idle.wallS * 10) / 10, cpu_s: Math.round(di.cpu * 100) / 100, core_percent: Math.round(idlePerS * 1000) / 10 };
  for (const r of [live, fast]) {
    const d = delta(r.before, r.after);
    const net = Math.max(0, d.cpu - idlePerS * r.wallS);
    out.results.push({ speed: r.speed, audio_s: r.audioS, wall_s: Math.round(r.wallS * 10) / 10, segments: r.segs, offscreen_cpu_s: Math.round(d.cpu * 100) / 100, core_percent: Math.round((d.cpu / r.wallS) * 1000) / 10, net_core_percent: Math.round((net / r.wallS) * 1000) / 10, cpu_ms_per_audio_s: Math.round((net * 1000 * 10) / r.audioS) / 10 });
  }
  void procs0;
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(out, null, 1));
  console.log(JSON.stringify({ idle: out.idle, results: out.results }));
} finally {
  await ctx.close();
}
