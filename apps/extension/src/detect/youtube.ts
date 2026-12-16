/** 说明书：docs/reference/modules.md 3.3（改这里时同步更新）。 */
import { type Candidate, type Detect, type YtSnapshot, YT_ID } from './types';

export function youtubeIdFromLocation(loc: { pathname: string; search: string }): string | null {
  const m = loc.pathname.match(/^\/(shorts|live)\/([A-Za-z0-9_-]{11})(?:[/?#]|$)/);
  const id = m ? m[2] : loc.pathname === '/watch' ? new URLSearchParams(loc.search).get('v') : null;
  return id && YT_ID.test(id) ? id : null;
}

export function activeYoutubeVideo(doc: Document, shorts: boolean): HTMLVideoElement | null {
  const sel = shorts ? ['ytd-reel-video-renderer[is-active] video', '#shorts-player video'] : ['#movie_player video'];
  for (const s of sel) {
    const v = doc.querySelector<HTMLVideoElement>(s);
    if (v) return v;
  }
  return null;
}

export function youtubePlayable(status: string): Candidate['playable'] {
  if (status === 'OK') return 'ok';
  if (status === '') return 'unknown';
  if (status === 'LIVE_STREAM_OFFLINE') return 'ok';
  return 'restricted';
}

export function youtubeDetect(loc: { pathname: string; search: string }, snap: YtSnapshot | null, video: HTMLVideoElement | null): Detect {
  const id = youtubeIdFromLocation(loc);
  if (!id) return { status: 'none' };
  // 页内跳转后播放器可能还是上一个视频：编号对不上就等一下再识别
  if (!snap || snap.videoId !== id) return { status: 'loading' };
  const live = snap.isLive || snap.isUpcoming || snap.playability === 'LIVE_STREAM_OFFLINE';
  const durationMs = snap.lengthSeconds && snap.lengthSeconds > 0 ? snap.lengthSeconds * 1000 : video && Number.isFinite(video.duration) ? Math.round(video.duration * 1000) : null;
  const c: Candidate = {
    key: `youtube:${id}`,
    platform: 'youtube',
    videoId: id,
    postId: null,
    title: snap.title,
    author: snap.author,
    thumb: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
    durationMs: live ? null : durationMs,
    currentMs: video && Number.isFinite(video.currentTime) ? Math.round(video.currentTime * 1000) : 0,
    isLive: live,
    playable: youtubePlayable(snap.playability),
    captionsKnown: true,
    tracks: snap.tracks,
  };
  return { status: 'ok', candidates: [c], selected: 0 };
}
