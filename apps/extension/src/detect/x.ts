/** 说明书：docs/reference/modules.md 3.3（改这里时同步更新）。时间线里播放器会被复用：每次都按当前画面重新识别（M0）。 */
import { type Candidate, type Detect, type FeedPost, type XMedia, type XSnapshot, type XTweet, safeThumb, str, X_ID, youtubeIdFromUrl, youtubeUrl } from './types';

export interface Geometry {
  rect(el: Element): { top: number; bottom: number; left: number; right: number } | null;
  viewport: { width: number; height: number };
}

export function browserGeometry(win: Window): Geometry {
  return {
    rect(el) {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0 || r.bottom <= 0 || r.right <= 0 || r.top >= win.innerHeight || r.left >= win.innerWidth) return null;
      return r;
    },
    viewport: { width: win.innerWidth, height: win.innerHeight },
  };
}

const THUMB_ID = /(?:ext_tw_video_thumb|amplify_video_thumb)\/(\d+)\//;
const GIF_THUMB = /tweet_video_thumb\//;
const SRC_ID = /video\.twimg\.com\/(?:amplify_video|ext_tw_video)\/(\d+)\//;

const thumbKey = (u: string | null | undefined): string | null => {
  if (!u) return null;
  try {
    const url = new URL(u);
    return url.hostname + url.pathname.replace(/\.[a-z]+$/i, '');
  } catch {
    return null;
  }
};

interface Index {
  byMedia: Map<string, { tweet: XTweet; media: XMedia }>;
  byThumb: Map<string, string>;
  byPost: Map<string, XTweet>;
}

function index(snap: XSnapshot): Index {
  const byMedia = new Map<string, { tweet: XTweet; media: XMedia }>();
  const byThumb = new Map<string, string>();
  const byPost = new Map<string, XTweet>();
  for (const t of snap.tweets) {
    byPost.set(t.postId, t);
    for (const m of t.media) {
      // 同一视频被转发 / 引用时以最早出现的原帖为准
      if (!byMedia.has(m.id)) byMedia.set(m.id, { tweet: t, media: m });
      const k = thumbKey(m.thumb);
      if (k && !byThumb.has(k)) byThumb.set(k, m.id);
    }
  }
  return { byMedia, byThumb, byPost };
}

const STATUS_HREF = /\/status\/(\d+)(?:$|[?#])/;

// 未登录时时间不在链接里：取第一个指向帖子本身的链接（不含 /photo、/video 等子页面）
function statusIdOf(article: Element | null): string | null {
  if (!article) return null;
  const timed = article.querySelector('a[href*="/status/"] time')?.closest('a')?.getAttribute('href') ?? '';
  let id = timed.match(/\/status\/(\d+)/)?.[1] ?? null;
  if (!id) for (const a of article.querySelectorAll('a[href*="/status/"]')) {
    id = (a.getAttribute('href') ?? '').match(STATUS_HREF)?.[1] ?? null;
    if (id) break;
  }
  return id && X_ID.test(id) ? id : null;
}

function hasLinkTo(article: Element, statusId: string): boolean {
  return [...article.querySelectorAll('a[href*="/status/"]')].some((a) => (a.getAttribute('href') ?? '').match(STATUS_HREF)?.[1] === statusId);
}

export type KnownVideos = Map<HTMLVideoElement, string>;

function mediaIdOf(v: HTMLVideoElement, idx: Index, playingMediaId: string | null, known?: KnownVideos): string | null | 'gif' {
  const poster = v.getAttribute('poster') ?? '';
  if (GIF_THUMB.test(poster)) return 'gif';
  const k = thumbKey(poster);
  if (k && idx.byThumb.has(k)) return idx.byThumb.get(k)!;
  const fromPoster = poster.match(THUMB_ID)?.[1];
  if (fromPoster) return fromPoster;
  const src = v.currentSrc || v.getAttribute('src') || v.querySelector('source')?.getAttribute('src') || '';
  const fromSrc = src.match(SRC_ID)?.[1];
  if (fromSrc) return fromSrc;
  // 封面已不含编号：只有正在播放的视频能从分段请求中取到编号
  if (!v.paused && playingMediaId) return playingMediaId;
  // 暂停中沿用浮窗之前认出的（它若播放了别的视频，上面会先取到新编号）
  return known?.get(v) ?? null;
}

// 未登录时 X 页面不带测试标记：作者取个人主页链接，正文取页面标题里引号内的文字
function domAuthor(article: Element): string {
  const named = str(article.querySelector('[data-testid="User-Name"] span')?.textContent ?? '', 120);
  if (named) return named;
  for (const a of article.querySelectorAll('a[href^="/"]')) {
    const h = (a.getAttribute('href') ?? '').match(/^\/([A-Za-z0-9_]{1,15})$/)?.[1];
    if (h) return `@${h}`;
  }
  return '';
}

function domText(article: Element, doc: Document, isMain: boolean): string {
  const t = str(article.querySelector('[data-testid="tweetText"]')?.textContent ?? '', 300);
  if (t || !isMain) return t;
  // 标题形如：X 上的 作者：“正文” / X、作者 on X: "正文" / X（作者名本身可能含「」，只认双引号）
  // 正文过长时标题被截断，没有结束引号：取到 “… / X” 之前
  const m = doc.title.match(/“([^”]+)/) ?? doc.title.match(/"([^"]+)/);
  return str((m?.[1] ?? '').replace(/…?\s*\/\s*X\s*$/, ''), 300);
}

function candidate(v: HTMLVideoElement, article: Element, idx: Index, snap: XSnapshot, playingMediaId: string | null, isMain: boolean, knownVideos?: KnownVideos): Candidate | null | 'gif' {
  const id = mediaIdOf(v, idx, playingMediaId, knownVideos);
  if (id === 'gif') return 'gif';
  if (!id || !X_ID.test(id)) return null;
  const hit = idx.byMedia.get(id);
  const known = Object.prototype.hasOwnProperty.call(snap.subs, id);
  return {
    key: `x:${id}`,
    platform: 'x',
    videoId: id,
    postId: hit?.tweet.postId ?? statusIdOf(article),
    title: str(hit?.tweet.text || domText(article, article.ownerDocument, isMain), 120),
    author: hit?.tweet.author || domAuthor(article),
    thumb: hit?.media.thumb ?? safeThumb(v.getAttribute('poster')),
    durationMs: v.duration === Infinity ? null : (hit?.media.durationMs ?? (Number.isFinite(v.duration) && v.duration > 0 ? Math.round(v.duration * 1000) : null)),
    currentMs: Number.isFinite(v.currentTime) ? Math.round(v.currentTime * 1000) : 0,
    isLive: v.duration === Infinity,
    playable: hit && !hit.media.available ? 'restricted' : 'ok',
    // 字幕清单还没加载时为“不知道”（ISS-082）
    captionsKnown: known,
    tracks: known ? snap.subs[id] : [],
  };
}

/** PLAN-006-v2-ISS-088-089-v2 Q3 */
export const FEED_MAX = 3;

// 不止一个视频在播放时，分段请求里的编号不知道属于哪一个（ISS-088 Q3）
function onlyPlaying(videos: HTMLVideoElement[], playingMediaId: string | null): string | null {
  return videos.filter((v) => !v.paused).length > 1 ? null : playingMediaId;
}

function feed(videos: HTMLVideoElement[], idx: Index, geo: Geometry, playingMediaId: string | null, known?: KnownVideos): Detect {
  const shown = videos.map((v) => ({ v, r: geo.rect(v) })).filter((x) => x.r).sort((a, b) => a.r!.top - b.r!.top);
  const posts: FeedPost[] = [];
  for (const { v } of shown) {
    const article = v.closest('article');
    if (!article) continue;
    const id = mediaIdOf(v, idx, playingMediaId, known);
    const hit = id && id !== 'gif' ? idx.byMedia.get(id) : undefined;
    const postId = hit?.tweet.postId ?? statusIdOf(article);
    if (!postId || !X_ID.test(postId) || posts.some((p) => p.postId === postId)) continue;
    posts.push({ postId, author: str(hit?.tweet.author || domAuthor(article), 120), text: str(hit?.tweet.text || domText(article, article.ownerDocument, false), 120) });
    if (posts.length === FEED_MAX) break;
  }
  return posts.length ? { status: 'x_feed', posts } : { status: 'none' };
}

export function xDetect(doc: Document, loc: { pathname: string }, snap: XSnapshot, geo: Geometry, playingMediaId: string | null, known?: KnownVideos): Detect {
  const idx = index(snap);
  const statusId = loc.pathname.match(/\/status\/(\d+)/)?.[1] ?? null;
  // 动图没有声音，不算视频
  const allVideos = [...doc.querySelectorAll<HTMLVideoElement>('article video')].filter((v) => !GIF_THUMB.test(v.getAttribute('poster') ?? ''));
  const pm = onlyPlaying(allVideos, playingMediaId);
  if (!statusId) return feed(allVideos, idx, geo, pm, known);
  // 只在主帖元素里选视频：父帖、回复里的即使在播放也不选；X 把主帖引用的帖子画在主帖元素里，它的视频算主帖的（ISS-089；Q1：主帖没有视频就不选别的）
  const main = [...doc.querySelectorAll('article')].find((a) => statusIdOf(a) === statusId || hasLinkTo(a, statusId)) ?? null;
  if (!main) return { status: 'loading' };
  const mainVideos = allVideos.filter((v) => main.contains(v));
  const target = mainVideos.find((v) => !v.paused) ?? mainVideos[0];
  if (!target) {
    // 未登录时页面上的链接直接是 YouTube 地址
    let yt = idx.byPost.get(statusId)?.youtube[0];
    if (!yt) for (const a of main.querySelectorAll('a[href]')) if ((yt = youtubeIdFromUrl(a.getAttribute('href') ?? '') ?? undefined)) break;
    const url = yt ? youtubeUrl(yt) : null;
    if (url) return { status: 'youtube_link', url };
    return { status: 'none' };
  }
  const article = target.closest('article') ?? main;
  const out: Candidate[] = [];
  let selected = -1;
  let targetUnknown = false;
  for (const v of article.querySelectorAll<HTMLVideoElement>('video')) {
    const c = candidate(v, article, idx, snap, pm, article === main, known);
    if (c === 'gif') continue;
    if (!c) {
      if (v === target) targetUnknown = true;
      continue;
    }
    if (out.some((o) => o.key === c.key)) continue;
    if (v === target) selected = out.length;
    out.push(c);
  }
  if (targetUnknown || selected < 0) return { status: 'loading' };
  return { status: 'ok', candidates: out, selected };
}

export function xVideoFor(doc: Document, snap: XSnapshot, mediaIds: string[], playingMediaId: string | null, geo: Geometry, prefer: string | null = null, known?: KnownVideos): { mediaId: string; video: HTMLVideoElement } | null {
  const idx = index(snap);
  const want = new Set(mediaIds);
  const hits: { mediaId: string; video: HTMLVideoElement; score: number }[] = [];
  const videos = [...doc.querySelectorAll<HTMLVideoElement>('article video')];
  const pm = onlyPlaying(videos, playingMediaId);
  for (const v of videos) {
    const id = mediaIdOf(v, idx, pm, known);
    if (!id || id === 'gif' || !want.has(id)) continue;
    hits.push({ mediaId: id, video: v, score: (v.paused ? 0 : 4) + (geo.rect(v) ? 2 : 0) + (id === prefer ? 1 : 0) });
  }
  hits.sort((a, b) => b.score - a.score);
  return hits[0] ?? null;
}
