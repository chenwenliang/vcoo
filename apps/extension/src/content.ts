/** 说明书：docs/reference/modules.md 3.3（识别）、3.4（录音）、3.7（浮窗）（改这里时同步更新）。不在页面上放任何按钮或面板（DEC-002）。 */
import { SegLink, type PortLike } from './capture/seglink';
import type { AudioRules } from './segment/rules';
import { sanitizeX, sanitizeYt, X_ID, YT_ID, type Detect } from './detect/types';
import { MASTER_WAIT_MS } from './detect/x-parse';
import { REQ_EVENT, RES_EVENT } from './detect/channel';
import { sanitizeCaptions, type CaptionError, type CaptionResult } from './detect/captions';
import { activeYoutubeVideo, youtubeDetect, youtubeIdFromLocation } from './detect/youtube';
import { browserGeometry, xDetect, xVideoFor } from './detect/x';
import { OverlayController, type Bound, type PageAdapter } from './overlay/controller';
import { ACTIVE_STATUSES, X_CONTROLS_PX } from './overlay/model';
import { AudioCapture, type CaptureDeps, type EndReason, type SendResult } from './capture/capture';
import { beatReport, leftVideo } from './capture/model';
import { CaptureSession, type SessionState } from './capture/session';

declare global {
  interface Window {
    __vcoContent?: boolean;
  }
}

const PAGE_TIMEOUT_MS = 1500;
const CAPTIONS_TIMEOUT_MS = 90_000; // 含等待广告结束（最多 60 秒）

function askPage(payload: Record<string, unknown>, timeoutMs = PAGE_TIMEOUT_MS): Promise<unknown> {
  const id = crypto.randomUUID();
  return new Promise((resolve) => {
    const done = (data: unknown) => {
      document.removeEventListener(RES_EVENT, onRes);
      clearTimeout(timer);
      resolve(data);
    };
    const onRes = (e: Event) => {
      try {
        const msg = JSON.parse(String((e as CustomEvent).detail));
        if (msg?.id === id) done(msg.data);
      } catch {
        /* 忽略格式不对的回传 */
      }
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    document.addEventListener(RES_EVENT, onRes);
    document.dispatchEvent(new CustomEvent(REQ_EVENT, { detail: JSON.stringify({ id, ...payload }) }));
  });
}

function pageResponds(timeoutMs = 600): Promise<boolean> {
  const id = crypto.randomUUID();
  return new Promise((resolve) => {
    const onRes = (e: Event) => {
      try {
        if (JSON.parse(String((e as CustomEvent).detail))?.id === id) done(true);
      } catch {
        /* 忽略 */
      }
    };
    const done = (v: boolean) => {
      document.removeEventListener(RES_EVENT, onRes);
      clearTimeout(timer);
      resolve(v);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    document.addEventListener(RES_EVENT, onRes);
    const vid = isYoutube ? (youtubeIdFromLocation(location) ?? 'aaaaaaaaaaa') : undefined;
    document.dispatchEvent(new CustomEvent(REQ_EVENT, { detail: JSON.stringify(isYoutube ? { id, videoId: vid } : { id }) }));
  });
}

// X：正在播放的视频会持续请求分段，地址中带视频编号（M0 方法）
const xMedia: string[] = [];
function watchXSegments() {
  try {
    performance.setResourceTimingBufferSize(5000);
  } catch {
    /* 忽略 */
  }
  const grab = (list: PerformanceEntryList) => {
    for (const e of list) {
      const id = e.name.match(/video\.twimg\.com\/(?:amplify_video|ext_tw_video)\/(\d+)\//)?.[1];
      if (id && xMedia.at(-1) !== id) {
        xMedia.push(id);
        if (xMedia.length > 50) xMedia.shift();
      }
    }
  };
  grab(performance.getEntriesByType('resource'));
  new PerformanceObserver((l) => grab(l.getEntries())).observe({ type: 'resource', buffered: true });
}

const isYoutube = location.hostname.endsWith('youtube.com');

async function detect(): Promise<Detect> {
  try {
    if (isYoutube) {
      const id = youtubeIdFromLocation(location);
      if (!id) return { status: 'none' };
      const snap = sanitizeYt(await askPage({ videoId: id }));
      return youtubeDetect(location, snap, activeYoutubeVideo(document, location.pathname.startsWith('/shorts/')));
    }
    // 只有面板来问时才让页面脚本补读主播放清单（ISS-183）；浮窗找视频不读、不等
    const snap = sanitizeX(await askPage({ readMasters: true }, PAGE_TIMEOUT_MS + MASTER_WAIT_MS));
    return xDetect(document, location, snap, browserGeometry(window), xMedia.at(-1) ?? null, known(controller?.current ?? null));
  } catch {
    return { status: 'unrecognized' };
  }
}

async function captions(msg: { videoId?: unknown; source?: unknown; target?: unknown }): Promise<CaptionResult | CaptionError> {
  const videoId = typeof msg.videoId === 'string' ? msg.videoId : '';
  const opts = { source: typeof msg.source === 'string' ? msg.source : 'auto', target: typeof msg.target === 'string' ? msg.target : '' };
  if (isYoutube ? !YT_ID.test(videoId) : !X_ID.test(videoId)) return { ok: false, reason: 'bad_request' };
  const raw = await askPage(isYoutube ? { videoId, captions: opts } : { captions: { mediaId: videoId, ...opts } }, CAPTIONS_TIMEOUT_MS);
  return sanitizeCaptions(raw);
}

function known(b: Bound | null): Map<HTMLVideoElement, string> | undefined {
  return b?.key.startsWith('x:') && b.video.isConnected ? new Map([[b.video, b.key.slice(2)]]) : undefined;
}

const page: PageAdapter = {
  platform: isYoutube ? 'youtube' : 'x',
  controlsPx: isYoutube ? 0 : X_CONTROLS_PX,
  async find(keys, prefer, current): Promise<Bound | null> {
    if (isYoutube) {
      const id = youtubeIdFromLocation(location);
      const key = id ? `youtube:${id}` : null;
      if (!key || !keys.includes(key)) return null;
      const shorts = location.pathname.startsWith('/shorts/');
      const video = activeYoutubeVideo(document, shorts);
      if (!video) return null;
      return { key, video, player: video.closest('#movie_player, #shorts-player') ?? video };
    }
    const ids = keys.filter((k) => k.startsWith('x:')).map((k) => k.slice(2));
    if (!ids.length) return null;
    // PLAN-006-v2-ISS-088-089-v2 Q5
    if (!/\/status\/\d+/.test(location.pathname)) return null;
    const snap = sanitizeX(await askPage({}));
    const hit = xVideoFor(document, snap, ids, xMedia.at(-1) ?? null, browserGeometry(window), prefer?.startsWith('x:') ? prefer.slice(2) : null, known(current));
    if (!hit) return null;
    return { key: `x:${hit.mediaId}`, video: hit.video, player: hit.video.closest('[data-testid="videoPlayer"]') ?? hit.video };
  },
  pageKey(): string | null {
    if (!isYoutube) return null;
    const id = youtubeIdFromLocation(location);
    return id ? `youtube:${id}` : null;
  },
  isAd: () => captureDeps.isAd(),
};

let controller: OverlayController | null = null;

// ---------------- 录视频声音（F07.3） ----------------

let prepared: { key: string; capture: AudioCapture } | null = null;
let capture: { key: string; capture: AudioCapture } | null = null;

const captureDeps: CaptureDeps = {
  send: (jobId, body) => chrome.runtime.sendMessage({ type: 'vco.audio.segment', jobId, body }).then((r: SendResult | undefined) => r ?? { ok: false, retry: true }),
  end: (jobId, reason) => void chrome.runtime.sendMessage({ type: 'vco.audio.end', jobId, reason }).catch(() => undefined),
  beat: (jobId, positionMs, rate, at, prefetchFailure, waiting) => {
    const m = beatReport({ jobId, positionMs, rate, at, prefetchFailure, waiting }, page.pageKey(), capture?.capture.job === jobId ? capture.key : null);
    if (m) void chrome.runtime.sendMessage(m).catch(() => undefined);
  },
  onState: () => pushLive(),
  // YouTube 广告期间播放器带 ad-showing 标记；X 没有片中广告
  isAd: () => isYoutube && !!document.querySelector('#movie_player.ad-showing'),
  // 不等 watchCapture（每秒）停录音，收集与上传前就核对（C5，ISS-174）
  offVideo: () => isYoutube && !!capture && leftVideo(page.pageKey(), capture.key),
  // 隐藏页面由插件后台建（内容脚本建不了）
  link: (jobId, rules, onSeg, onLost) => new SegLink(jobId, rules, onSeg, onLost, { connect: (name) => chrome.runtime.connect({ name }) as unknown as PortLike, ensure: () => chrome.runtime.sendMessage({ type: 'vco.seg.ensure' }).then(() => undefined) }),
};

async function prepareCapture(key: unknown): Promise<{ ok: boolean; reason?: string }> {
  if (typeof key !== 'string') return { ok: false, reason: 'bad_request' };
  const bound = await page.find([key], key, controller?.current ?? null);
  if (!bound) return { ok: false, reason: 'no_video' };
  const r = await AudioCapture.prepare(bound.video, captureDeps);
  if (!r.ok) return { ok: false, reason: r.reason };
  prepared = { key, capture: r.capture };
  return { ok: true };
}

async function beginCapture(key: unknown, jobId: unknown, buffering: boolean, audio: unknown): Promise<{ ok: boolean }> {
  if (!prepared || prepared.key !== key || typeof jobId !== 'string' || !audio || typeof audio !== 'object') return { ok: false };
  const next = prepared;
  prepared = null;
  if (capture && !capture.capture.isStopped) {
    session?.stop();
    session = null;
    await capture.capture.stop('navigate');
  }
  capture = next;
  try {
    await next.capture.begin(jobId, audio as AudioRules);
  } catch {
    capture = null;
    return { ok: false };
  }
  sessionState = null;
  session = new CaptureSession(next.capture, { platform: isYoutube ? 'youtube' : 'x', buffering, ask: askPage, isAd: captureDeps.isAd, limited: () => platformSignal(next.capture.video), cover: (on) => controller?.setCover(on ? next.capture.video : null, next.capture.video.closest('#movie_player, #shorts-player, [data-testid="videoPlayer"]') ?? next.capture.video), onState: (st) => ((sessionState = st), pushLive()) });
  void session.start();
  return { ok: true };
}

// ---------------- 来源选择与字幕缓冲（S2b） ----------------

const LIMIT_TEXT = [/confirm you(?:’|')re not a bot/i, /sign in to confirm/i, /unusual traffic/i, /rate limit exceeded/i, /something went wrong/i, /确认您不是机器人|确认你不是机器人|出错了|ロボットでないことを確認|問題が発生しました/];

/** N6：只读页面，不交互 */
function platformSignal(v: HTMLVideoElement): string | null {
  if (v.error) return `player_error:${v.error.code}`;
  if (/google\.com\/sorry|accounts\.google\.com|\/i\/flow\/login/.test(location.href)) return 'login_or_verify_page';
  const box = isYoutube ? document.querySelector('#movie_player .ytp-error') : v.closest('[data-testid="videoPlayer"]');
  if (isYoutube && box && (box as HTMLElement).offsetParent !== null) return 'youtube_player_error';
  const text = (isYoutube ? (box as HTMLElement | null)?.innerText : (box as HTMLElement | null)?.innerText) ?? '';
  if (text && LIMIT_TEXT.some((re) => re.test(text))) return 'limit_text';
  return null;
}

let session: CaptureSession | null = null;
let sessionState: SessionState | null = null;

function pushLive(): void {
  const c = capture?.capture;
  controller?.setLive(c ? { jobId: c.job, ...c.live, preparing: sessionState?.preparing ?? false, note: sessionState?.note ?? null } : null);
}

function stopCapture(reason: EndReason, notify: boolean, jobId?: string): void {
  if (!capture || (jobId && capture.capture.job !== jobId)) return;
  const c = capture;
  capture = null;
  // 先停调度：来源 A 手上的声音交给录音会话一起送出、页面脚本恢复原版；自动暂停中的视频继续播放
  session?.stop();
  session = null;
  sessionState = null;
  controller?.setLive(null);
  void c.capture.stop(reason, notify);
}

function watchCapture(): void {
  if (!capture || capture.capture.isStopped) return;
  if (!capture.capture.video.isConnected) stopCapture('navigate', true);
  else if (isYoutube && leftVideo(page.pageKey(), capture.key)) stopCapture('navigate', true);
}

if (!window.__vcoContent) {
  window.__vcoContent = true;
  if (!isYoutube) watchXSegments();
  controller = new OverlayController(page);
  controller.onJobStatus = (jobId, status) => {
    if (capture?.capture.job === jobId) capture.capture.setJobStatus(status);
    if (capture?.capture.job === jobId) session?.setJobActive((ACTIVE_STATUSES as string[]).includes(status));
  };
  controller.suppressPlayback = () => !!capture?.capture.prefetching;
  controller.onPrepared = (jobId, from, until) => {
    if (capture?.capture.job === jobId) session?.prepared(from, until);
  };
  controller.start();
  setInterval(watchCapture, 1000);
  // 页面卸载时异步操作来不及：先同步发出采集结束，再停止录音（独立审查 B2）
  window.addEventListener('pagehide', () => {
    if (!capture) return;
    captureDeps.end(capture.capture.job, 'closed');
    stopCapture('closed', false);
  });
  chrome.runtime.onMessage.addListener((msg: { type?: string }, sender, reply) => {
    // 只有插件自身（后台）能发来请求；sender.tab 存在说明来自其他内容脚本
    if (sender.id !== chrome.runtime.id || sender.tab) return false;
    if (msg?.type === 'vco.ping') {
      reply({ ok: true });
      return false;
    }
    if (msg?.type === 'vco.main.check') {
      // 不另设可被网页探测的“ping”（S2b 独立审查 ISS-054）
      void pageResponds().then((ok) => reply({ ok }));
      return true;
    }
    if (msg?.type === 'vco.captions') {
      void captions(msg as Record<string, unknown>).then(reply, () => reply({ ok: false, reason: 'error' }));
      return true;
    }
    const m = msg as { type?: string; key?: unknown; jobId?: unknown; notify?: unknown; buffering?: unknown; uiLang?: unknown; audio?: unknown };
    if (m.type === 'vco.capture.prepare') {
      void prepareCapture(m.key).then(reply, () => reply({ ok: false, reason: 'error' }));
      return true;
    }
    if (m.type === 'vco.capture.begin') {
      if (typeof m.uiLang === 'string') controller?.setLangIfUnset(m.uiLang);
      void beginCapture(m.key, m.jobId, m.buffering !== false, m.audio).then(reply, () => reply({ ok: false }));
      return true;
    }
    if (m.type === 'vco.capture.alive') {
      const on = capture && !capture.capture.isStopped;
      reply({ jobId: on ? capture!.capture.job : null, paused: on ? capture!.capture.video.paused && !session?.gate.autoPaused : null, ahead: on ? session?.mode === 'ahead' : null });
      return false;
    }
    if (m.type === 'vco.capture.discard') {
      prepared = null;
      reply({ ok: true });
      return false;
    }
    if (m.type === 'vco.capture.stop') {
      stopCapture('user', m.notify === true, typeof m.jobId === 'string' ? m.jobId : undefined);
      reply({ ok: true });
      return false;
    }
    if (msg?.type !== 'vco.detect') return false;
    void detect().then(reply, () => reply({ status: 'unrecognized' }));
    return true;
  });
}
