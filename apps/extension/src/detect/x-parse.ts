/** 说明书：docs/reference/modules.md 3.3（改这里时同步更新）。 */
import { isXMediaUrl, xTrackKind } from './captions';
import { type CaptionTrack, youtubeIdFromUrl } from './types';

type Any = Record<string, any>;

export interface RawTweet {
  postId: string;
  author: string;
  text: string;
  media: { id: unknown; durationMs: unknown; thumb: unknown; available: boolean; master: string | null }[];
  youtube: string[];
}

export const MEDIA_IN_URL = /video\.twimg\.com\/(?:amplify_video|ext_tw_video)\/(\d+)\//;

/** ISS-183，PLAN-024-v1 Q4 */
export const MASTER_WAIT_MS = 3000;
export const MASTER_RETRY_MS = 10_000;

// 只收 https、video.twimg.com 上、路径里的编号与它一致的 .m3u8
function masterOf(id: unknown, variants: unknown): string | null {
  if (!Array.isArray(variants)) return null;
  for (const v of variants as Any[]) {
    const url = String(v?.url ?? '');
    if (/\.m3u8(\?|$)/.test(url) && isXMediaUrl(url) && url.match(MEDIA_IN_URL)?.[1] === String(id)) return url;
  }
  return null;
}

export function extractTweets(root: unknown): RawTweet[] {
  const out: RawTweet[] = [];
  const walk = (o: unknown, depth: number) => {
    if (!o || typeof o !== 'object' || depth > 60) return;
    if (Array.isArray(o)) {
      for (const x of o) walk(x, depth + 1);
      return;
    }
    const n = o as Any;
    const legacy = n.legacy;
    if (typeof n.rest_id === 'string' && legacy && typeof legacy === 'object' && 'full_text' in legacy) {
      const media = ((legacy.extended_entities?.media ?? []) as Any[])
        .filter((m) => m?.type === 'video')
        .map((m) => ({ id: m.id_str, durationMs: m.video_info?.duration_millis ?? null, thumb: m.media_url_https, available: m.ext_media_availability?.status !== 'Unavailable', master: masterOf(m.id_str, m.video_info?.variants) }));
      const youtube = ((legacy.entities?.urls ?? []) as Any[]).map((u) => youtubeIdFromUrl(String(u?.expanded_url ?? ''))).filter((x): x is string => !!x);
      const user = n.core?.user_results?.result;
      out.push({
        postId: n.rest_id,
        author: String(user?.core?.name ?? user?.legacy?.name ?? ''),
        text: String(n.note_tweet?.note_tweet_results?.result?.text ?? legacy.full_text ?? ''),
        media,
        youtube,
      });
    }
    for (const k in n) {
      const v = n[k];
      if (v && typeof v === 'object') walk(v, depth + 1);
    }
  };
  walk(root, 0);
  return out;
}

export function subtitleLanguages(text: string): CaptionTrack[] | null {
  if (!text.includes('#EXT-X-STREAM-INF')) return null;
  const tracks: CaptionTrack[] = [];
  for (const line of text.split('\n')) {
    if (!line.startsWith('#EXT-X-MEDIA:') || !line.includes('TYPE=SUBTITLES')) continue;
    const lang = line.match(/LANGUAGE="([^"]+)"/)?.[1];
    const kind = xTrackKind(line);
    if (lang && !tracks.some((t) => t.lang === lang && t.kind === kind)) tracks.push({ lang, kind });
  }
  return tracks;
}
