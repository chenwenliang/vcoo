/**
 * 说明书：docs/reference/modules.md 3.3（播放器信息、人工字幕）、3.4（来源 A）（改这里时同步更新）。
 * 直接下载字幕地址会被 YouTube 拦截（M0），只能旁听播放器自己加载的。平时不改网页、不留全局标记，
 * 只在取字幕期间、来源 A 开着时改写，用完恢复（S2b D1、D5、N1、N3）。
 */
import type { CaptionTrack } from '../detect/types';
import { emit, matches, onRequest, respondTo } from './channel';
import { parseJson3, parseSrv3, pickTrack } from '../detect/captions';
import { AudioExtractor } from '../capture/media';

type Any = Record<string, any>;

function playerResponse(wantId: string): Any | null {
  const players = [
    document.querySelector('ytd-reel-video-renderer[is-active] #shorts-player'),
    document.querySelector('#shorts-player'),
    document.getElementById('movie_player'),
  ] as (Any | null)[];
  for (const p of players) {
    try {
      const pr = p?.getPlayerResponse?.();
      if (pr?.videoDetails?.videoId === wantId) return pr;
    } catch {
      /* 播放器尚未就绪 */
    }
  }
  const initial = (window as Any).ytInitialPlayerResponse;
  return initial?.videoDetails?.videoId === wantId ? initial : null;
}

function snapshot(wantId: string) {
  const pr = playerResponse(wantId);
  if (!pr) return null;
  const d = pr.videoDetails ?? {};
  const tracks = (pr.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? []) as Any[];
  return {
    videoId: d.videoId,
    title: d.title,
    author: d.author,
    lengthSeconds: d.lengthSeconds,
    isLive: d.isLive === true,
    isUpcoming: d.isUpcoming === true,
    playability: pr.playabilityStatus?.status ?? '',
    // kind=asr 或 vssId 以 "a." 开头为平台自动生成；自动翻译不在轨道清单内
    tracks: tracks.map((t) => ({ lang: t.languageCode, kind: t.kind === 'asr' || String(t.vssId ?? '').startsWith('a.') ? 'auto' : 'manual' })),
  };
}

// ---------------- 人工字幕（F07.2） ----------------

const loaded = new Map<string, string>();

const playerParams = new Map<string, URLSearchParams>();
// 字幕地址中由轨道决定的参数；其余（播放器校验令牌、客户端信息）沿用播放器自己的请求
const TRACK_PARAMS = new Set(['v', 'lang', 'kind', 'tlang', 'name', 'fmt']);

function noteTimedtext(raw: string, text: string) {
  let u: URL;
  try {
    u = new URL(raw, location.href);
  } catch {
    return;
  }
  if (!u.pathname.endsWith('/api/timedtext')) return;
  const p = u.searchParams;
  if (p.get('v') && p.has('pot')) {
    playerParams.set(p.get('v')!, p);
    while (playerParams.size > 10) playerParams.delete(playerParams.keys().next().value as string);
  }
  if (p.get('kind') === 'asr' || p.has('tlang') || !p.get('v') || !p.get('lang') || !text) return;
  const k = `${p.get('v')}|${p.get('lang')}`;
  loaded.delete(k);
  loaded.set(k, text);
  while (loaded.size > 10) loaded.delete(loaded.keys().next().value as string);
}

let hookUsers = 0;
let unhook: (() => void) | null = null;

function hookTimedtext(): () => void {
  hookUsers += 1;
  unhook ??= installHooks();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    hookUsers -= 1;
    if (hookUsers === 0 && unhook) {
      unhook();
      unhook = null;
    }
  };
}

function installHooks(): () => void {
  let live = true;
  const origFetch = window.fetch;
  const fetchHook = async function (this: unknown, ...args: Parameters<typeof fetch>) {
    const res = await origFetch.apply(this, args);
    if (!live) return res;
    try {
      const input = args[0];
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('/api/timedtext')) void res.clone().text().then((t) => noteTimedtext(url, t), () => undefined);
    } catch {
      /* 不影响页面自身请求 */
    }
    return res;
  } as typeof fetch;
  window.fetch = fetchHook;
  const proto = XMLHttpRequest.prototype;
  const origOpen = proto.open;
  const openHook = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
    const href = String(url);
    if (live && href.includes('/api/timedtext'))
      this.addEventListener('load', () => {
        try {
          if (this.responseType === '' || this.responseType === 'text') noteTimedtext(href, this.responseText);
        } catch {
          /* 忽略 */
        }
      });
    return (origOpen as (...a: unknown[]) => void).call(this, method, url, ...rest);
  } as typeof XMLHttpRequest.prototype.open;
  proto.open = openHook;
  return () => {
    live = false;
    // 只在仍是插件装的那一层时换回原版；网页之后自己又包了一层时不去动它（否则会拆掉网页自己的改动），插件这层已改为直接放行
    if (window.fetch === fetchHook) window.fetch = origFetch;
    if (proto.open === openHook) proto.open = origOpen;
  };
}

// ---------------- 来源 A：播放器已下载的声音（S2b） ----------------

let tap: { channel: string; off: () => void } | null = null;

function b64(u8: Uint8Array): string {
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return btoa(s);
}

function tapOn(channel: string): void {
  if (tap) {
    tap.channel = channel;
    return;
  }
  let live = true;
  let seq = 0;
  const states = new WeakMap<SourceBuffer, { id: number; x: AudioExtractor }>();
  const state = (sb: SourceBuffer, mime = '') => {
    let st = states.get(sb);
    if (!st) states.set(sb, (st = { id: ++seq, x: new AudioExtractor(mime) }));
    return st;
  };
  const msProto = MediaSource.prototype;
  const sbProto = SourceBuffer.prototype;
  const origAdd = msProto.addSourceBuffer;
  const origAppend = sbProto.appendBuffer;
  const addHook = function (this: MediaSource, mime: string) {
    const sb = origAdd.call(this, mime);
    if (live) state(sb, mime);
    return sb;
  };
  const appendHook = function (this: SourceBuffer, data: BufferSource) {
    if (live && tap)
      try {
        const st = state(this);
        if (!st.x.isVideo) {
          const u8 = data instanceof ArrayBuffer ? new Uint8Array(data.slice(0)) : new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
          const frames = st.x.push(u8);
          const cfg = st.x.config;
          if (frames.length && cfg) {
            const off = this.timestampOffset || 0;
            const ad = !!document.querySelector('#movie_player.ad-showing');
            emit(tap.channel, { sb: st.id, ad, cfg: { codec: cfg.codec, sampleRate: cfg.sampleRate, numberOfChannels: cfg.numberOfChannels, description: cfg.description ? b64(cfg.description) : null }, frames: frames.map((f) => [f.t + off, f.d, b64(f.data)]) });
          }
        }
      } catch {
        /* 不影响播放器 */
      }
    return origAppend.call(this, data);
  };
  msProto.addSourceBuffer = addHook as typeof msProto.addSourceBuffer;
  sbProto.appendBuffer = appendHook as typeof sbProto.appendBuffer;
  tap = {
    channel,
    off: () => {
      live = false;
      // 只在仍是插件装的那一层时换回原版（网页之后自己又包了一层时不去拆，插件这层已改为直接放行）
      if (msProto.addSourceBuffer === (addHook as unknown)) msProto.addSourceBuffer = origAdd;
      if (sbProto.appendBuffer === (appendHook as unknown)) sbProto.appendBuffer = origAppend;
    },
  };
}

function tapOff(): void {
  tap?.off();
  tap = null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const AD_WAIT_STEPS = 120;

// 直接读轨道地址会被 YouTube 返回空内容（M0）：校验参数要取自播放器刚发出的字幕请求
async function fetchLikePlayer(videoId: string, baseUrl: unknown): Promise<string | null> {
  const params = playerParams.get(videoId);
  if (!params || typeof baseUrl !== 'string') return null;
  let u: URL;
  try {
    u = new URL(baseUrl, location.href);
  } catch {
    return null;
  }
  if (u.hostname !== 'www.youtube.com' || u.pathname !== '/api/timedtext' || u.searchParams.get('v') !== videoId) return null;
  for (const [k, v] of params) if (!TRACK_PARAMS.has(k) && !u.searchParams.has(k)) u.searchParams.set(k, v);
  u.searchParams.set('fmt', 'json3');
  try {
    const r = await fetch(u.href, { credentials: 'include' });
    const text = r.ok ? await r.text() : '';
    return text || null;
  } catch {
    return null;
  }
}

async function captions(videoId: string, source: string, target: string): Promise<unknown> {
  const release = hookTimedtext();
  try {
    return await readCaptions(videoId, source, target);
  } finally {
    release();
  }
}

async function readCaptions(videoId: string, source: string, target: string): Promise<unknown> {
  const pr = playerResponse(videoId);
  if (!pr) return { ok: false, reason: 'no_player' };
  const list = pr.captions?.playerCaptionsTracklistRenderer;
  const raw = (list?.captionTracks ?? []) as Any[];
  const tracks: CaptionTrack[] = raw.map((t) => ({ lang: String(t.languageCode), kind: t.kind === 'asr' || String(t.vssId ?? '').startsWith('a.') ? 'auto' : 'manual' }));
  const defIdx = list?.audioTracks?.[0]?.defaultCaptionTrackIndex;
  const defaultLang = typeof defIdx === 'number' && tracks[defIdx]?.kind === 'manual' ? tracks[defIdx].lang : null;
  const lang = pickTrack(tracks, source, target, defaultLang);
  if (!lang) return { ok: false, reason: 'no_manual_track' };
  const track = raw.find((t) => t.languageCode === lang && t.kind !== 'asr' && !String(t.vssId ?? '').startsWith('a.'));
  const label = String(track?.name?.simpleText ?? track?.name?.runs?.[0]?.text ?? lang);
  const key = `${videoId}|${lang}`;
  let text = loaded.get(key) ?? (await fetchLikePlayer(videoId, track?.baseUrl));
  if (!text) {
    const player = (document.querySelector('ytd-reel-video-renderer[is-active] #shorts-player') ?? document.getElementById('movie_player')) as Any | null;
    if (!player?.setOption) return { ok: false, reason: 'no_player' };
    // 广告期间播放器不加载正片字幕
    for (let i = 0; i < AD_WAIT_STEPS && (player as HTMLElement).classList?.contains('ad-showing'); i++) await sleep(500);
    if ((player as HTMLElement).classList?.contains('ad-showing')) return { ok: false, reason: 'ad_playing' };
    let prev: Any | null = null;
    try {
      prev = player.getOption?.('captions', 'track') ?? null;
      // 平时不旁听（S2b）：你已经开着这种语言的字幕时，播放器不会再请求一次，先关掉再打开让它重新加载
      if (prev?.languageCode === lang) player.unloadModule?.('captions');
      player.loadModule?.('captions');
      const entry = ((player.getOption?.('captions', 'tracklist') ?? []) as Any[]).find((t) => t?.languageCode === lang && t?.kind !== 'asr' && !String(t?.vss_id ?? '').startsWith('a.'));
      player.setOption('captions', 'track', entry ?? { languageCode: lang });
      for (let i = 0; i < 75 && !loaded.get(key) && !playerParams.has(videoId); i++) await sleep(200);
    } finally {
      try {
        if (prev?.languageCode) player.setOption('captions', 'track', prev);
        else player.unloadModule?.('captions');
      } catch {
        /* 恢复失败不影响结果 */
      }
    }
    text = loaded.get(key) ?? (await fetchLikePlayer(videoId, track?.baseUrl));
  }
  if (!text) return { ok: false, reason: 'not_loaded' };
  const cues = parseJson3(text) ?? parseSrv3(text);
  if (!cues?.length) return { ok: false, reason: 'unparsable' };
  return { ok: true, lang, label, cues };
}

onRequest((raw) => {
  const req = raw as { id?: unknown; videoId?: unknown; tap?: { on?: unknown; channel?: unknown }; captions?: { source?: unknown; target?: unknown } };
  if (typeof req.id !== 'string') return;
  const id = req.id;
  const respond = (data: unknown) => respondTo(id, data);
  if (req.tap) {
    if (req.tap.on === true && typeof req.tap.channel === 'string' && matches(/^[0-9a-f-]{36}$/, req.tap.channel)) {
      if (typeof MediaSource !== 'function' || typeof SourceBuffer !== 'function') return respond({ ok: false });
      tapOn(req.tap.channel);
      return respond({ ok: true });
    }
    tapOff();
    return respond({ ok: true });
  }
  if (typeof req.videoId !== 'string') return;
  if (req.captions) {
    const src = typeof req.captions.source === 'string' ? req.captions.source : 'auto';
    const tgt = typeof req.captions.target === 'string' ? req.captions.target : '';
    void captions(req.videoId, src, tgt).then(respond, () => respond({ ok: false, reason: 'error' }));
    return;
  }
  let data: unknown = null;
  try {
    data = snapshot(req.videoId);
  } catch {
    data = null;
  }
  respond(data);
});
