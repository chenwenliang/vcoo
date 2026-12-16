// 脚本试跑（VCO_DRYRUN=1，模拟）用的本机 YouTube 测试页：把 https://www.youtube.com/** 指向本机生成的页面与视频，不连真实网站。
// 做法沿用浏览器测试（tests/e2e/f07_3.spec.ts、f08_1.spec.ts 的测试页）：
//   编号用 11 位（与真实 YouTube 编号一样，如 VcoDryHuman、VcoDryAudi1）；以 Human 结尾 → 有人工字幕（英文，每 2 秒一行）、视频无声；其他编号 → 没有字幕、视频有人声（macOS say 朗读，每 3 秒一句）。
// 视频长 200 秒：够脚本里“拖到没处理过的地方”“往后拖一大段”“播到结尾”几项都适用。X 没有本机测试页，试跑只覆盖 YouTube。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DRY_SECONDS = 200;
const TMP = os.tmpdir();

function voiceUnit() {
  const unit = path.join(TMP, 'vco-dry-voice-unit3.wav');
  if (!fs.existsSync(unit)) {
    const raw = path.join(TMP, 'vco-dry-voice-raw.wav');
    execFileSync('say', ['-r', '215', '-o', raw, '--data-format=LEI16@48000', 'Hello there, this is a short test sentence.']);
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', raw, '-af', 'apad=whole_dur=3,atrim=0:3', unit]);
  }
  return unit;
}
function media() {
  const voice = path.join(TMP, `vco-dry-voice-${DRY_SECONDS}.webm`);
  if (!fs.existsSync(voice)) execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=gray:s=320x180:r=10:d=${DRY_SECONDS}`, '-stream_loop', String(Math.ceil(DRY_SECONDS / 3)), '-i', voiceUnit(), '-c:v', 'libvpx', '-b:v', '40k', '-c:a', 'libopus', '-b:a', '32k', '-t', String(DRY_SECONDS), voice]);
  const silent = path.join(TMP, `vco-dry-silent-${DRY_SECONDS}.webm`);
  if (!fs.existsSync(silent)) execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=gray:s=320x180:r=10:d=${DRY_SECONDS}`, '-c:v', 'libvpx', '-b:v', '40k', silent]);
  return { voice: fs.readFileSync(voice), silent: fs.readFileSync(silent) };
}

function videoResponse(data, range) {
  const m = /bytes=(\d+)-(\d*)/.exec(range ?? '');
  const total = data.length;
  if (!m) return { status: 200, headers: { 'content-type': 'video/webm', 'accept-ranges': 'bytes', 'content-length': String(total) }, body: data };
  const start = Number(m[1]);
  const end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
  return { status: 206, headers: { 'content-type': 'video/webm', 'accept-ranges': 'bytes', 'content-range': `bytes ${start}-${end}/${total}`, 'content-length': String(end - start + 1) }, body: data.subarray(start, end + 1) };
}

function captions() {
  const events = [];
  for (let i = 0; i * 2000 < DRY_SECONDS * 1000; i++) events.push({ tStartMs: i * 2000, dDurationMs: 1900, segs: [{ utf8: `Caption line number ${i}.` }] });
  return JSON.stringify({ events });
}

function page(id, human) {
  const title = human ? 'VCO dry run human captions' : 'VCO dry run audio';
  const tracks = human ? `[{ languageCode: 'en', name: { simpleText: 'English' }, baseUrl: 'https://www.youtube.com/api/timedtext?v=${id}&lang=en', kind: '' }]` : '[]';
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title} - YouTube</title>
<style>body{margin:0;font-family:sans-serif}#movie_player{width:800px;height:450px;margin:60px 0 0 40px;background:#000}#movie_player video{width:100%;height:100%}.below{margin:16px 40px;height:1400px}</style></head>
<body><div id="movie_player"><video class="html5-main-video" src="/vco-dry/${human ? 'silent' : 'voice'}.webm" muted playsinline preload="auto"></video></div>
<div class="below"><h1 id="title">${title}</h1></div>
<script>
const pr = { videoDetails: { videoId: '${id}', title: '${title}', author: 'VCO dry run', lengthSeconds: '${DRY_SECONDS}', isLive: false }, playabilityStatus: { status: 'OK' },
  captions: { playerCaptionsTracklistRenderer: { captionTracks: ${tracks}${human ? ', audioTracks: [{ defaultCaptionTrackIndex: 0 }]' : ''} } } };
const mp = document.getElementById('movie_player');
mp.getPlayerResponse = () => pr;
{ let cc = null;
  mp.getOption = (m, k) => (k === 'track' ? cc : k === 'tracklist' ? ${human ? "[{ languageCode: 'en', kind: '' }]" : '[]'} : null);
  mp.setOption = (m, k, v) => { if (k !== 'track') return; cc = v && v.languageCode ? v : null; if (cc) fetch('/api/timedtext?v=${id}&lang=' + cc.languageCode + '&pot=test&fmt=json3'); };
  mp.loadModule = () => {}; mp.unloadModule = () => { cc = null; }; }
${human ? `fetch('/api/timedtext?v=${id}&lang=en&pot=test&fmt=json3');` : ''}
</script></body></html>`;
}

/** 在测试浏览器里把 YouTube 地址指向本机测试页（只在 VCO_DRYRUN=1 时调用） */
export async function routeDryYoutube(ctx) {
  const m = media();
  await ctx.route('https://www.youtube.com/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname === '/watch') {
      const id = u.searchParams.get('v') ?? 'VcoDryAudi1';
      return route.fulfill({ status: 200, contentType: 'text/html', body: page(id, id.endsWith('Human')) });
    }
    if (u.pathname === '/api/timedtext') return route.fulfill({ status: 200, contentType: 'application/json', body: captions() });
    if (u.pathname === '/vco-dry/voice.webm') return route.fulfill(videoResponse(m.voice, route.request().headers()['range']));
    if (u.pathname === '/vco-dry/silent.webm') return route.fulfill(videoResponse(m.silent, route.request().headers()['range']));
    return route.fulfill({ status: 404, body: '' });
  });
}

// ---------- X（ISS-085 起）：模拟的 X 帖子页，只有 X 平台自动字幕；做法与格式同 tests/e2e/x_caption.spec.ts（字幕行照 thepage_jp 的真实写法） ----------
const CORS = { 'access-control-allow-origin': '*' };
const XS = DRY_SECONDS; // 与模拟视频一样长
function xVtt() {
  const ts = (s) => `00:${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}.000`;
  const cues = [];
  for (let i = 0; i * 3 + 3 <= XS; i++) cues.push(`${ts(i * 3)} --> ${ts(i * 3 + 2)}\num so the storm is moving north, part ${i}.`);
  return `WEBVTT\n\n${cues.join('\n\n')}\n`;
}
function xPage(post, media) {
  const thumb = `https://pbs.twimg.com/amplify_video_thumb/${media}/img/p.jpg`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>Dry Brief on X</title>
<style>body{margin:0;font-family:sans-serif}article{width:600px;margin:40px}[data-testid="videoPlayer"] video{width:560px;height:315px;background:#000}</style></head>
<body><main><article><a href="/DryBrief/status/${post}"><time>17 Oct</time></a><div data-testid="User-Name"><span>Dry Brief</span></div>
<div data-testid="tweetText">VCO dry run: X auto captions</div>
<div data-testid="videoPlayer"><video poster="${thumb}" src="https://video.twimg.com/amplify_video/${media}/vid/avc1/320x180/v.webm" muted playsinline preload="auto"></video></div></article></main>
<script>
fetch('/i/api/graphql/vcoDry/TweetDetail').then((r) => r.text());
const x = new XMLHttpRequest(); x.open('GET', 'https://video.twimg.com/amplify_video/${media}/pl/master.m3u8'); x.send();
</script></body></html>`;
}
/** 在测试浏览器里把 X 地址指向本机模拟的帖子页（只在 VCO_DRYRUN=1 时调用）。媒体编号 = 帖子编号前加 9 */
export async function routeDryX(ctx) {
  const silent = media().silent;
  await ctx.route('https://x.com/**', async (route) => {
    const u = new URL(route.request().url());
    const post = u.pathname.match(/\/status\/(\d+)/)?.[1];
    if (post) return route.fulfill({ status: 200, contentType: 'text/html', body: xPage(post, `9${post}`.slice(0, 19)) });
    if (u.pathname.startsWith('/i/api/graphql/')) {
      const ref = new URL(route.request().headers()['referer'] ?? 'https://x.com/').pathname.match(/\/status\/(\d+)/)?.[1] ?? '0';
      const m = `9${ref}`.slice(0, 19);
      const body = { data: { tweetResult: { result: { rest_id: ref, core: { user_results: { result: { core: { name: 'Dry Brief' } } } }, legacy: { full_text: 'VCO dry run: X auto captions', entities: { urls: [] }, extended_entities: { media: [{ id_str: m, type: 'video', media_url_https: `https://pbs.twimg.com/amplify_video_thumb/${m}/img/p.jpg`, video_info: { duration_millis: XS * 1000 } }] } } } } } };
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    }
    return route.fulfill({ status: 404, body: '' });
  });
  await ctx.route('https://video.twimg.com/**', async (route) => {
    const u = new URL(route.request().url());
    const m = u.pathname.match(/^\/amplify_video\/(\d+)\/(.*)$/);
    if (!m) return route.fulfill({ status: 404, headers: CORS, body: '' });
    const [, id, rest] = m;
    if (rest === 'pl/master.m3u8') return route.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'application/x-mpegURL' }, body: `#EXTM3U\n#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="en (auto-generated)",DEFAULT=NO,FORCED=NO,URI="/amplify_video/${id}/pl/subs/en.m3u8",LANGUAGE="en",AUTOSELECT=YES,CHARACTERISTICS="twitter.show-text-when-muted,twitter.auto-generated"\n#EXT-X-STREAM-INF:BANDWIDTH=256000,RESOLUTION=320x180,SUBTITLES="subs"\n/amplify_video/${id}/pl/avc1/320x180/a.m3u8\n` });
    if (rest === 'pl/subs/en.m3u8') return route.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'application/x-mpegURL' }, body: `#EXTM3U\n#EXT-X-TARGETDURATION:${XS}\n#EXTINF:${XS}.000,\n/amplify_video/${id}/pl/subs/en-0.vtt\n#EXT-X-ENDLIST\n` });
    if (rest === 'pl/subs/en-0.vtt') return route.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'text/vtt' }, body: xVtt() });
    if (rest === 'vid/avc1/320x180/v.webm') return route.fulfill({ ...videoResponse(silent, route.request().headers()['range']), headers: { ...videoResponse(silent, route.request().headers()['range']).headers, ...CORS } });
    return route.fulfill({ status: 404, headers: CORS, body: '' });
  });
  await ctx.route('https://pbs.twimg.com/**', (route) => route.fulfill({ status: 404, body: '' }));
}
