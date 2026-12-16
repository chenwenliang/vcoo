/**
 * 说明书：docs/reference/modules.md 3.3（改这里时同步更新）。X 页面上看不到视频编号（M0），只能从页面打开起只读旁听 X 自己的请求
 * （S2b 用户 2026-10-12 确认 Q1）；只读返回内容的副本，不改请求与页面，不在网页上留全局标记。
 */
import type { CaptionTrack } from '../detect/types';
import { matches, onRequest, respondTo } from './channel';
import { extractTweets, MASTER_RETRY_MS, MASTER_WAIT_MS, MEDIA_IN_URL, subtitleLanguages } from '../detect/x-parse';
import { isXMediaUrl, mergeCues, parseVtt, pickAutoTrack, pickTrack, segmentUris, subtitleTracks, type RawCue } from '../detect/captions';

type Any = Record<string, any>;

const MAX_TWEETS = 400;
const MAX_BODY = 5_000_000;
const tweets = new Map<string, Any>();
const subs = new Map<string, CaptionTrack[]>();
const subTracks = new Map<string, ReturnType<typeof subtitleTracks>>();
const MAX_SEGMENTS = 2000;
// ISS-183
const masters = new Map<string, string>();
const masterTried = new Map<string, number>();

function remember(postId: string, t: Any) {
  tweets.delete(postId);
  tweets.set(postId, t);
  while (tweets.size > MAX_TWEETS) tweets.delete(tweets.keys().next().value as string);
}

function onGraphql(text: string) {
  if (text.length > MAX_BODY) return;
  try {
    for (const t of extractTweets(JSON.parse(text))) {
      remember(t.postId, t);
      for (const m of t.media) if (m.master) masters.set(String(m.id), m.master);
    }
    while (masters.size > MAX_TWEETS) masters.delete(masters.keys().next().value as string);
  } catch {
    /* 非 JSON 忽略 */
  }
}

// ISS-183：点面板时视频还没加载、或插件晚于播放器挂上
function readMissingMasters(): Promise<void>[] {
  const post = location.href.match(/\/status\/(\d+)/)?.[1];
  const t = post ? tweets.get(post) : undefined;
  if (!t) return [];
  const started: Promise<void>[] = [];
  for (const m of t.media as { id: unknown }[]) {
    const id = String(m.id);
    const url = masters.get(id);
    if (!url || subs.has(id) || Date.now() - (masterTried.get(id) ?? -Infinity) < MASTER_RETRY_MS) continue;
    masterTried.set(id, Date.now());
    started.push(getText(url).then((text) => onPlaylist(url, text), () => undefined));
  }
  return started;
}

function onPlaylist(url: string, text: string) {
  const id = url.match(MEDIA_IN_URL)?.[1];
  const langs = id ? subtitleLanguages(text) : null;
  if (!id || !langs) return;
  subs.set(id, langs);
  subTracks.set(id, subtitleTracks(text, url).filter((t) => isXMediaUrl(t.uri)));
  while (subs.size > MAX_TWEETS) subs.delete(subs.keys().next().value as string);
  while (subTracks.size > MAX_TWEETS) subTracks.delete(subTracks.keys().next().value as string);
}

function inspect(raw: string, read: () => Promise<string>) {
  let url: string;
  try {
    url = new URL(raw, location.href).href;
  } catch {
    return;
  }
  // 登录后为 x.com/i/api/graphql/…，未登录为 api.x.com/graphql/…
  if (/^https:\/\/(?:[a-z]+\.)?(?:x|twitter)\.com\/(?:i\/api\/)?graphql\//.test(url)) void read().then(onGraphql, () => undefined);
  else if (MEDIA_IN_URL.test(url) && /\.m3u8(\?|$)/.test(url)) void read().then((t) => onPlaylist(url, t), () => undefined);
}

let origFetch: typeof fetch = window.fetch;

async function getText(url: string): Promise<string> {
  const r = await origFetch.call(window, url, { credentials: 'omit' });
  if (!r.ok) throw new Error(String(r.status));
  return r.text();
}

async function captions(mediaId: string, source: string, target: string): Promise<unknown> {
  const tracks = subTracks.get(mediaId) ?? [];
  const kinds = tracks.map((t) => ({ lang: t.lang, kind: t.kind }));
  const lang = pickTrack(kinds, source, target);
  const autoLang = lang ? null : pickAutoTrack(kinds, source);
  const track = lang ? tracks.find((t) => t.lang === lang && t.kind === 'manual') : tracks.find((t) => t.lang === autoLang && t.kind === 'auto');
  if (!track) return { ok: false, reason: 'no_manual_track' };
  const playlist = await getText(track.uri);
  const segs = playlist.includes('#EXTINF') ? segmentUris(playlist, track.uri, MAX_SEGMENTS).filter(isXMediaUrl) : [];
  let cues: RawCue[] = [];
  if (!segs.length) cues = parseVtt(playlist);
  for (let i = 0; i < segs.length; i += 6) {
    const texts = await Promise.all(segs.slice(i, i + 6).map(getText));
    for (const t of texts) cues.push(...parseVtt(t));
  }
  cues = mergeCues(cues);
  if (!cues.length) return { ok: false, reason: 'empty' };
  return { ok: true, lang: track.lang, label: track.name, kind: track.kind, cues };
}

function install() {
  origFetch = window.fetch;
  window.fetch = async function (this: unknown, ...args: Parameters<typeof fetch>) {
    const res = await origFetch.apply(this, args);
    try {
      const input = args[0];
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      inspect(url, () => res.clone().text());
    } catch {
      /* 不影响页面自身请求 */
    }
    return res;
  } as typeof fetch;
  // 播放清单走 XHR、创作者字幕只列在主清单里（M2.9 真实 X 核实，ISS-059），所以 XHR 也只读旁听
  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
    const href = String(url);
    this.addEventListener('load', () => {
      try {
        if (this.responseType === '' || this.responseType === 'text') inspect(href, async () => this.responseText);
      } catch {
        /* 不影响页面自身请求 */
      }
    });
    return (origOpen as (...a: unknown[]) => void).call(this, method, url, ...rest);
  } as typeof XMLHttpRequest.prototype.open;
}

install();

onRequest((raw) => {
  const req = raw as { id?: unknown; captions?: { mediaId?: unknown; source?: unknown; target?: unknown } };
  if (typeof req.id !== 'string') return;
  const id = req.id;
  const respond = (data: unknown) => respondTo(id, data);
  const c = req.captions;
  if (c) {
    if (typeof c.mediaId !== 'string' || !matches(/^\d{1,25}$/, c.mediaId)) return respond({ ok: false, reason: 'bad_request' });
    void captions(c.mediaId, typeof c.source === 'string' ? c.source : 'auto', typeof c.target === 'string' ? c.target : '').then(respond, () => respond({ ok: false, reason: 'fetch_failed' }));
    return;
  }
  const reading = (raw as { readMasters?: unknown }).readMasters === true ? readMissingMasters() : [];
  if (!reading.length) return respond({ tweets: [...tweets.values()], subs: Object.fromEntries(subs) });
  void Promise.race([Promise.all(reading), new Promise((r) => setTimeout(r, MASTER_WAIT_MS))]).then(() => respond({ tweets: [...tweets.values()], subs: Object.fromEntries(subs) }));
});
