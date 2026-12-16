/** 说明书：docs/reference/modules.md 3.3（改这里时同步更新）。页面环境回传的数据和网页一样不可信：只按这里的规则取值，格式不对就丢弃。 */

export type Platform = 'youtube' | 'x';

export interface CaptionTrack {
  lang: string;
  kind: 'manual' | 'auto';
}

export interface Candidate {
  key: string;
  platform: Platform;
  /** X 用视频本身的媒体编号，不是帖子编号（M0） */
  videoId: string;
  postId: string | null;
  title: string;
  author: string;
  thumb: string | null;
  durationMs: number | null;
  currentMs: number;
  isLive: boolean;
  playable: 'ok' | 'restricted' | 'unknown';
  captionsKnown: boolean;
  tracks: CaptionTrack[];
}

export interface FeedPost {
  postId: string;
  author: string;
  text: string;
}

export type Detect =
  | { status: 'ok'; candidates: Candidate[]; selected: number }
  | { status: 'x_feed'; posts: FeedPost[] }
  | { status: 'loading' }
  | { status: 'none' }
  | { status: 'youtube_link'; url: string }
  | { status: 'unrecognized' };

// 与后端 vco/domain/catalog.py 的规则相同（改一处要同时改另一处）
const BCP47 = /^[A-Za-z]{2,3}(-[A-Za-z]{4})?(-([A-Za-z]{2}|[0-9]{3}))?$/;
export const isLangTag = (s: unknown): s is string => typeof s === 'string' && BCP47.test(s);
// und（不确定）/ mul（多种）系：规则同后端 catalog.is_undetermined（ISS-238）
export const isUndetermined = (s: string): boolean => isLangTag(s) && ['und', 'mul'].includes(s.split('-')[0].toLowerCase());

// X 的播放清单写作 "EN"
export function normalizeTag(tag: string): string {
  return tag
    .split('-')
    .map((p, i) => (i === 0 ? p.toLowerCase() : p.length === 4 ? p[0].toUpperCase() + p.slice(1).toLowerCase() : p.toUpperCase()))
    .join('-');
}

export const YT_ID = /^[A-Za-z0-9_-]{11}$/;
export const X_ID = /^[0-9]{1,25}$/;

export const str = (v: unknown, max = 300): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
export const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : typeof v === 'string' && /^\d{1,12}$/.test(v) ? Number(v) : null);

// 防止网页塞入任意地址
export function safeThumb(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  try {
    const u = new URL(v);
    if (u.protocol !== 'https:') return null;
    if (!['i.ytimg.com', 'pbs.twimg.com'].includes(u.hostname)) return null;
    return u.href;
  } catch {
    return null;
  }
}

// 不接受网页给的链接
export function youtubeUrl(id: string): string | null {
  return YT_ID.test(id) ? `https://www.youtube.com/watch?v=${id}` : null;
}

export function youtubeIdFromUrl(href: string): string | null {
  try {
    const u = new URL(href);
    const host = u.hostname.replace(/^(www|m|music)\./, '');
    let id: string | null = null;
    if (host === 'youtu.be') id = u.pathname.slice(1).split('/')[0];
    else if (host === 'youtube.com') {
      id = u.searchParams.get('v');
      const m = u.pathname.match(/^\/(shorts|live|embed)\/([^/?#]+)/);
      if (!id && m) id = m[2];
    }
    return id && YT_ID.test(id) ? id : null;
  } catch {
    return null;
  }
}

// ---------------- 页面环境回传的数据 ----------------

export interface YtSnapshot {
  videoId: string;
  title: string;
  author: string;
  lengthSeconds: number | null;
  isLive: boolean;
  isUpcoming: boolean;
  playability: string;
  tracks: CaptionTrack[];
}

export function sanitizeYt(raw: unknown): YtSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const videoId = str(r.videoId, 20);
  if (!YT_ID.test(videoId)) return null;
  const tracks: CaptionTrack[] = [];
  if (Array.isArray(r.tracks)) {
    for (const t of r.tracks.slice(0, 300)) {
      const lang = (t as Record<string, unknown>)?.lang;
      const kind = (t as Record<string, unknown>)?.kind;
      if (isLangTag(lang) && (kind === 'manual' || kind === 'auto')) tracks.push({ lang: normalizeTag(lang), kind });
    }
  }
  return {
    videoId,
    title: str(r.title),
    author: str(r.author, 120),
    lengthSeconds: num(r.lengthSeconds),
    isLive: r.isLive === true,
    isUpcoming: r.isUpcoming === true,
    playability: str(r.playability, 40),
    tracks,
  };
}

export interface XMedia {
  id: string;
  durationMs: number | null;
  thumb: string | null;
  available: boolean;
}
export interface XTweet {
  postId: string;
  author: string;
  text: string;
  media: XMedia[];
  youtube: string[];
}
export interface XSnapshot {
  tweets: XTweet[];
  subs: Record<string, CaptionTrack[]>;
}

export function sanitizeX(raw: unknown): XSnapshot {
  const out: XSnapshot = { tweets: [], subs: {} };
  if (!raw || typeof raw !== 'object') return out;
  const r = raw as Record<string, unknown>;
  if (Array.isArray(r.tweets)) {
    for (const t of r.tweets.slice(0, 500)) {
      const o = t as Record<string, unknown>;
      const postId = str(o?.postId, 30);
      if (!X_ID.test(postId)) continue;
      const media: XMedia[] = [];
      if (Array.isArray(o.media)) {
        for (const m of o.media.slice(0, 8)) {
          const mm = m as Record<string, unknown>;
          const id = str(mm?.id, 30);
          if (X_ID.test(id)) media.push({ id, durationMs: num(mm.durationMs), thumb: safeThumb(mm.thumb), available: mm.available !== false });
        }
      }
      const youtube = Array.isArray(o.youtube) ? o.youtube.filter((y): y is string => typeof y === 'string' && YT_ID.test(y)).slice(0, 4) : [];
      out.tweets.push({ postId, author: str(o.author, 120), text: str(o.text, 300), media, youtube });
    }
  }
  if (r.subs && typeof r.subs === 'object') {
    for (const [k, v] of Object.entries(r.subs as Record<string, unknown>).slice(0, 500)) {
      // 旧格式（只有语言，没有人工 / 自动）不认，当作字幕清单还没加载
      if (!X_ID.test(k) || !Array.isArray(v) || v.some((t) => typeof t === 'string')) continue;
      const tracks: CaptionTrack[] = [];
      for (const t of v) {
        const lang = (t as Record<string, unknown>)?.lang;
        const kind = (t as Record<string, unknown>)?.kind;
        if (!isLangTag(lang) || (kind !== 'manual' && kind !== 'auto')) continue;
        const tag = normalizeTag(lang);
        if (!tracks.some((x) => x.lang === tag && x.kind === kind)) tracks.push({ lang: tag, kind });
      }
      out.subs[k] = tracks.slice(0, 50);
    }
  }
  return out;
}
