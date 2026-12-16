// S2b 浮窗显示复现（真实识别与翻译，本机页面，不访问真实网站）：独立审查重要 3 / 第 4 轮冒烟发现“按后台记录 100%、按浮窗实际显示偏低”，在本机查原因。
// 浏览器打开的是 youtube.com 地址，但所有 youtube.com 请求都被本机拦截，返回本机分段加载播放器（声音为 TED 样本，与 s2b.spec.ts 的 MSE 页相同结构）。
// 账户：测试账户 f07-real（测试浏览器资料 ~/.vco-test-profile/m2，识别 whisper-1、翻译 gpt-5.4-mini），会产生少量费用。
// 输出 .dev-logs/s2b-local-real.json：每次取样（同一次读取里的播放时间与浮窗内容）、每句字幕的定稿时刻、两种口径的统计、逐句明细。
// 用法：node tests/real/s2b_local_real.mjs [秒数，默认 75]
import { chromium } from '@playwright/test';
import { firstAppearance } from './s2b_overlay_metric.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const EXT = path.join(ROOT, 'apps/extension/dist');
const PROFILE = path.join(os.homedir(), '.vco-test-profile/m2');
const MEDIA = path.join(os.tmpdir(), 'vco-s2b-ted');
const DB = 'postgresql://vco:vco-dev-only@127.0.0.1:5432/vco';
const SECONDS = Number(process.argv[2] ?? 75);
const VID = 'VcoLoc' + Math.random().toString(36).slice(2, 7).padEnd(5, 'x'); // 每次新编号：同一本机视频已有保存的字幕时面板会改为“加载已保存字幕”
const sql = (q) => execFileSync('psql', [DB, '-At', '-F', '\t', '-c', q], { encoding: 'utf8' }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const page = `<!doctype html><html><head><meta charset="utf-8"><title>Local TED - YouTube</title>
<style>body{margin:0}#movie_player{width:800px;height:450px;margin:60px 0 0 40px;background:#000}#movie_player video{width:100%;height:100%}</style></head>
<body><div id="movie_player"><video class="html5-main-video" muted playsinline></video></div>
<script>
const pr = { videoDetails: { videoId: '${VID}', title: 'Local TED sample', author: 'VCO test', lengthSeconds: '120', isLive: false }, playabilityStatus: { status: 'OK' }, captions: { playerCaptionsTracklistRenderer: { captionTracks: [] } } };
document.getElementById('movie_player').getPlayerResponse = () => pr;
const SEG = 5, DUR = 120, N = DUR / SEG, AHEAD = 30;
const v = document.querySelector('video'); const ms = new MediaSource(); v.src = URL.createObjectURL(ms);
const st = { next: [0, 0], busy: [false, false], gen: 0, sbs: [] };
const get = async (k, n) => new Uint8Array(await (await fetch('/vco-test/seg/' + k + '-' + n + '.webm')).arrayBuffer());
const append = (sb, d) => new Promise((res, rej) => { sb.addEventListener('updateend', res, { once: true }); sb.addEventListener('error', rej, { once: true }); sb.appendBuffer(d); });
const ahead = (sb) => { const t = v.currentTime, b = sb.buffered; for (let i = 0; i < b.length; i++) if (b.start(i) <= t + 0.3 && b.end(i) > t) return b.end(i) - t; return 0; };
async function pump(i) { if (st.busy[i]) return; st.busy[i] = true; const gen = st.gen;
  try { const sb = st.sbs[i]; while (gen === st.gen && st.next[i] < N && ahead(sb) < AHEAD) { const n = st.next[i]; const d = await get(i ? 'a' : 'v', n); if (gen !== st.gen) break; await append(sb, d); st.next[i] = n + 1; } } finally { st.busy[i] = false; } }
ms.addEventListener('sourceopen', () => { ms.duration = DUR; st.sbs.push(ms.addSourceBuffer('video/webm; codecs="vp8"'), ms.addSourceBuffer('audio/webm; codecs="opus"')); setInterval(() => { pump(0); pump(1); }, 250); });
v.addEventListener('seeking', async () => { const n = Math.floor(v.currentTime / SEG); st.gen += 1; for (const [i, sb] of st.sbs.entries()) { while (st.busy[i]) await new Promise((r) => setTimeout(r, 20)); if (sb.updating) sb.abort(); if (sb.buffered.length) await new Promise((r) => { sb.addEventListener('updateend', r, { once: true }); sb.remove(0, DUR); }); st.next[i] = n; } });
</script></body></html>`;

fs.rmSync(path.join(PROFILE, 'Default', 'Service Worker'), { recursive: true, force: true });
const ctx = await chromium.launchPersistentContext(PROFILE, { channel: 'chromium', headless: false, locale: 'zh-CN', viewport: { width: 1280, height: 860 }, args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`] });
// 所有 youtube.com 请求都在本机处理（不访问真实网站）
await ctx.route('https://www.youtube.com/**', (route) => {
  const u = new URL(route.request().url());
  if (u.pathname === '/watch') return route.fulfill({ status: 200, contentType: 'text/html', body: page });
  const m = /^\/vco-test\/seg\/([av])-(\d+)\.webm$/.exec(u.pathname);
  if (m) return route.fulfill({ status: 200, contentType: 'video/webm', body: fs.readFileSync(path.join(MEDIA, `${m[1]}-${m[2]}.webm`)) });
  return route.fulfill({ status: 404, body: '' });
});
await ctx.route(/^https:\/\/(?!www\.youtube\.com)[^/]*(youtube|ytimg|googlevideo|google)\./, (route) => route.abort());
const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
await sw.evaluate(() => chrome.storage.session.remove(['jobs', 'saved', 'captures']));
const p = await ctx.newPage();
await p.goto(`https://www.youtube.com/watch?v=${VID}`);
await p.waitForFunction(() => document.querySelector('video').readyState >= 3, null, { timeout: 30000 });
await p.evaluate(() => document.querySelector('video').play());
const popupP = ctx.waitForEvent('page', { predicate: (x) => x.url().includes('popup.html') });
await sw.evaluate(() => chrome.windows.create({ url: chrome.runtime.getURL('popup.html'), type: 'popup', width: 380, height: 900, focused: false }));
const popup = await popupP;
await popup.waitForLoadState();
await popup.getByRole('button', { name: '开始翻译' }).click({ timeout: 30000 });
await p.bringToFront();
const cdp = await ctx.newCDPSession(p);
let hostId = null;
async function overlay() {
  if (!hostId) {
    const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
    const find = (n) => { if (n.shadowRoots?.[0] && JSON.stringify(n.shadowRoots[0]).includes('"drag-handle"')) return n; for (const c of [...(n.children ?? []), ...(n.shadowRoots ?? [])]) { const f = find(c); if (f) return f; } return null; };
    const host = find(root);
    if (!host) return null;
    hostId = (await cdp.send('DOM.resolveNode', { backendNodeId: host.shadowRoots[0].backendNodeId })).object.objectId;
  }
  const { result } = await cdp.send('Runtime.callFunctionOn', { objectId: hostId, returnByValue: true, functionDeclaration: `function () {
    const q = (s) => this.querySelector(s); const tgt = q('.target'); const src = q('.source'); const v = document.querySelector('video');
    const cur = (el) => { const c = el.querySelector('.seg.cur'); return c ? c.textContent : el.textContent; };
    return { t: Math.round(v.currentTime * 1000), rate: v.playbackRate, paused: v.paused, visible: !q('.overlay').hidden, status: q('.drag-handle .status').textContent, target: cur(tgt), source: src.hidden ? null : cur(src), footer: q('.overlay-footer').textContent, now: Date.now() };
  }` });
  return result.value;
}
const samples = [];
const t0 = Date.now();
while (Date.now() - t0 < SECONDS * 1000) {
  const o = await overlay().catch(() => null);
  if (o) samples.push(o);
  await sleep(150);
}
const job = sql(`select j.id from jobs j join videos v on v.id=j.video_id where v.platform_video_id='${VID}' order by j.created_at desc limit 1`);
await popup.reload();
await popup.getByRole('button', { name: '停止任务' }).click({ timeout: 15000 }).catch(() => undefined);
await popup.getByRole('button', { name: '停止并保留字幕' }).click({ timeout: 5000 }).catch(() => undefined);
await sleep(2000);
await ctx.close();
const cues = sql(`select t.cue_id, t.start_ms, t.end_ms, t.target_text, coalesce(t.sentence_id,''), (select extract(epoch from e.created_at)*1000 from job_events e where e.job_id='${job}' and e.type='cue.finalized' and e.payload->>'cue_id'=t.cue_id order by e.event_seq limit 1) from translated_cues t join jobs j on j.version_id=t.version_id where j.id='${job}' and t.finalized and t.target_text<>'' order by t.start_ms`).split('\n').filter(Boolean).map((l) => { const [id, s, e, tt, sid, fin] = l.split('\t'); return { id, start: +s, end: +e, target: tt, sid, finAt: +fin }; });
const detail = firstAppearance(cues, samples);
const out = { job, seconds: SECONDS, samples: samples.length, cues: cues.length, checked: detail.length, translatedAtFirstAppearance: detail.filter((d) => d.ready).length, detail, samplesHead: samples.slice(0, 400) };
fs.writeFileSync(path.join(ROOT, '.dev-logs/s2b-local-real.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify({ job: out.job, samples: out.samples, cues: out.cues, checked: out.checked, translatedAtFirstAppearance: out.translatedAtFirstAppearance }));
