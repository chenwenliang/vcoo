/** 说明书：docs/reference/modules.md 3.7（改这里时同步更新）。只在你点开始翻译或加载字幕后才创建浮窗（DEC-002）。 */
import { languageName, translate, type UiLang } from '@vco/i18n';
import type { Platform } from '../detect/types';
import { ACTIVE_STATUSES, clampHeight, clampPosition, CueStore, cueView, DEFAULT_STYLE, defaultHeight, defaultPosition, focusPosition, focusGrowDelta, focusScrollDelta, heightMode, heldView, inMissing, isEnded, KEY_STEP_PX, LateQueue, MARGIN, MAX_HEIGHT_RATIO, maxHeight, minHeight, offVideo, playerOnScreen, focusWidth, fromRatio, overlayWidth, sanitizeHeights, savedStatusKey, scaledHeight, SourceIndex, statusKey, Throttle, toRatio, type CueView, type OverlayStyle, type Rect, type SavedHeights } from './model';
import type { LiveState } from '../capture/capture';

export type Live = LiveState & { jobId: string; preparing?: boolean; note?: 'slow' | 'fallback' | null };
import { KEEPALIVE_MS, PORT_NAME, type AutoNote, type JobEntry, type SavedSession, type SessionJob, type ToContent, type ToWorker } from './protocol';
import { parseReplay, seekLanded, stripReplay, type Replay } from '../replay';
import { OverlayView } from './view';
import { subtitlesReady, WATCH_HANDOFF_MS, WatchClock } from './watch-time';
import { CaptionHold } from './caption-hold';
import { TICK_MS, VideoControl } from '../capture/video-control';

export interface Bound {
  key: string;
  video: HTMLVideoElement;
  player: Element;
}

export interface PageAdapter {
  platform: Platform;
  /** ISS-030 */
  controlsPx: number;
  find(keys: string[], prefer: string | null, current: Bound | null): Promise<Bound | null>;
  pageKey(): string | null;
  /** 广告中跳转会被拉回（ISS-039 ⑤） */
  isAd?(): boolean;
}

const CHECK_MS = 1000;
const PLAYBACK_THROTTLE_MS = 3000;
const FS_NOTE_MS = 8000;
const WATCH_MS = 15_000;
const REPLAY_WAIT_MS = 15_000;
const SEEK_CHECK_MS = 1500;
/** F10.7-v2 Q2，用户 2026-10-15 */
export const AUTO_WAIT_MS = 10_000;
/** 独立审查中 1 */
const AUTO_STARTED_MS = 10_000;
const AUTO_RESULT_MS = 30_000;

interface Session {
  key: string;
  job: SessionJob;
  source: SourceIndex;
  bilingual: boolean;
  style: OverlayStyle;
  position: { rx: number; ry: number } | null;
  /** 这个网站拉过的高度（双语 / 只看译文各一个；PLAN-039） */
  heights: SavedHeights;
  hidden: boolean;
  simulated: boolean;
  saved: SavedSession | null;
  buffering: boolean;
  failed: [number, number][];
}

/** 固定的那条边：top 时上边固定（edge 是上边），否则底边固定；hi 是这样放时最高多高 */
interface Anchor {
  top: boolean;
  edge: number;
  x: number;
  hi: number;
}

export class OverlayController {
  private port: chrome.runtime.Port | null = null;
  private retry = 0;
  private entries: JobEntry[] = [];
  private prefer: string | null = null;
  private bound: Bound | null = null;
  private session: Session | null = null;
  private store = new CueStore();
  private lang: UiLang = 'en';
  private authLost = false;
  private view: OverlayView | null = null;
  private raf = 0;
  private checking = false;
  private fsFailed = false;
  private fsNoteUntil = 0;
  private requested: string | null = null;
  private stale = false;
  private focus = false;
  private focusKey: string | null = null;
  private pendingFit = false;
  /** ISS-036 ⑤ */
  private focusHeight: number | null = null;
  private userScrollAt = 0;
  /** 上一次定位：H 是设的高度（不含临时变高），lo 是最矮 */
  private layout: (Anchor & { H: number; lo: number }) | null = null;
  /** 正在拉：按下时定下固定边，拉完前不变（设计预审中-4） */
  private resize: (Anchor & { y0: number; h0: number; h: number; lo: number }) | null = null;
  private playback = new Throttle(PLAYBACK_THROTTLE_MS, () => this.reportPlayback());
  private watch = new Throttle(WATCH_MS, () => this.reportWatch());
  private watchClock = new WatchClock();
  private replay: Replay | null = null;
  private lastHash: string | null = null;
  private pendingSeek: { key: string; ms: number | null; waitForKey: boolean; job: boolean; deadline: number } | null = null;
  private live: Live | null = null;
  private late = new LateQueue();
  private autoArm: { key: string; at: number; slowSent: boolean } | null = null;
  private autoNote: { key: string; note: AutoNote; until: number } | null = null;
  onJobStatus: ((jobId: string, status: string) => void) | null = null;
  onPrepared: ((jobId: string, from: number | null, until: number | null) => void) | null = null;
  suppressPlayback: (() => boolean) | null = null;
  /** ISS-179 */
  private hold: { h: CaptionHold; jobId: string; key: string; ctl: VideoControl | null } | null = null;
  private holdDirty = false;
  private onVideoEvent = (e: Event) => {
    const hd = this.hold;
    if (hd?.ctl && e.target === hd.ctl.video && e.type === 'play' && !hd.ctl.ours()) hd.h.userPlayed(Date.now());
    if (this.offPage()) {
      // 网址已换成别的视频：这是新视频的事件，不报给旧视频；马上重新认视频
      this.tick();
      void this.check();
      return;
    }
    if (e.type === 'ended') this.flushWatch();
    if (this.session?.saved) {
      if (e.type === 'timeupdate' || e.type === 'seeked' || e.type === 'pause') this.watch.call();
    } else if (e.type === 'seeked' || e.type === 'ratechange') this.playback.call();
    this.checkAuto();
    this.tick();
  };

  constructor(private page: PageAdapter) {}

  setLive(state: Live | null): void {
    this.live = state;
    this.tick();
  }

  get current(): Bound | null {
    return this.bound;
  }

  start(): void {
    this.connect();
    setInterval(() => void this.check(), CHECK_MS);
    setInterval(() => this.stepWatch(), CHECK_MS);
    setInterval(() => this.stepHold(), TICK_MS);
    setInterval(() => this.handOffWatch(false), WATCH_HANDOFF_MS);
    window.addEventListener('pagehide', () => this.flushWatch());
    // 只在本页有任务时才定期唤醒插件后台（没有任务的页面不让后台一直运行）
    setInterval(() => this.entries.length && this.post({ type: 'ping' }), KEEPALIVE_MS);
    window.addEventListener('resize', () => this.tick());
    window.addEventListener('scroll', () => this.focus && this.tick(), { passive: true, capture: true });
    // ISS-036 ⑤
    const userScroll = () => (this.userScrollAt = Date.now());
    window.addEventListener('wheel', userScroll, { passive: true, capture: true });
    window.addEventListener('touchmove', userScroll, { passive: true, capture: true });
    // 拉手上的方向键是调高度，不算（PLAN-039，设计预审中-5）
    document.addEventListener('keydown', (e) => ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(e.key) && !this.view?.ownsResizeKey(e) && userScroll(), true);
    document.addEventListener('fullscreenchange', () => this.tick());
    document.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Escape' && this.focus && this.view?.visible && !this.view.styleOpen && !document.fullscreenElement) {
          this.focus = false;
          this.tick();
        }
      },
      true,
    );
  }

  // ---------------- 与后台的长连接 ----------------

  private connect(): void {
    let port: chrome.runtime.Port;
    try {
      port = chrome.runtime.connect({ name: PORT_NAME });
    } catch {
      return; // 插件已被重新加载或停用：本页旧脚本不再工作
    }
    this.port = port;
    port.onMessage.addListener((m: ToContent) => this.onMessage(m));
    port.onDisconnect.addListener(() => {
      this.port = null;
      this.requested = null;
      this.stale = true;
      // 插件后台被休眠或重启：重连后重新读快照再续上推送，不丢字幕
      if (!chrome.runtime?.id) return;
      setTimeout(() => this.connect(), Math.min(10_000, 500 * 2 ** this.retry++));
    });
    this.post({ type: 'hello', platform: this.page.platform });
    if (this.replay) this.postReplay(this.replay);
  }

  private postReplay(r: Replay): void {
    this.post({ type: 'replay', versionId: r.versionId, ms: r.ms, pageKey: this.page.pageKey() });
  }

  private readReplay(): void {
    const h = location.hash;
    if (h === this.lastHash) return;
    this.lastHash = h;
    const r = parseReplay(h);
    if (r === 'invalid') this.finishReplay();
    else if (r && r.versionId !== this.replay?.versionId) {
      this.replay = r;
      this.postReplay(r);
    }
  }

  private finishReplay(): void {
    this.replay = null;
    this.pendingSeek = null;
    const h = stripReplay(location.hash);
    if (h !== location.hash) {
      try {
        history.replaceState(history.state, '', location.pathname + location.search + h);
      } catch {
        /* 页面不允许改地址：保留参数 */
      }
    }
    this.lastHash = location.hash;
  }

  private async seek(b: Bound, ms: number | null, job = false): Promise<void> {
    this.pendingSeek = null;
    const key = b.key;
    if (ms === null) {
      this.post({ type: 'replayResult', key, kind: 'ok', ms: null, job });
      this.finishReplay();
      return;
    }
    const v = b.video;
    if (v.readyState < 1)
      await new Promise<void>((resolve) => {
        const done = () => {
          v.removeEventListener('loadedmetadata', done);
          resolve();
        };
        v.addEventListener('loadedmetadata', done);
        setTimeout(done, 10_000);
      });
    try {
      v.currentTime = ms / 1000;
    } catch {
      /* 页面不让定位 */
    }
    await new Promise((r) => setTimeout(r, SEEK_CHECK_MS));
    this.post({ type: 'replayResult', key, kind: seekLanded(v.currentTime * 1000, ms) ? 'ok' : 'seekfail', ms, job });
    this.finishReplay();
    this.tick();
  }

  private checkAuto(): void {
    const a = this.autoArm;
    const b = this.bound;
    if (!a || b?.key !== a.key) return;
    if (!b.video.paused && !b.video.ended) {
      this.autoArm = null;
      this.post({ type: 'autoPlay', key: a.key });
    } else if (!a.slowSent && Date.now() - a.at >= AUTO_WAIT_MS) {
      a.slowSent = true;
      this.post({ type: 'autoSlow', key: a.key });
    }
  }

  private post(m: ToWorker): void {
    try {
      this.port?.postMessage(m);
    } catch {
      this.port = null;
    }
  }

  private onMessage(m: ToContent): void {
    this.retry = 0;
    switch (m.type) {
      case 'jobs':
        this.entries = m.entries;
        if (m.open) this.prefer = m.open;
        this.requested = null;
        if (this.session && !this.entries.some((e) => e.key === this.session!.key)) this.session = null;
        void this.check();
        return;
      case 'session':
        // 独立审查中 1
        if (m.job.id && this.autoNote?.key === m.key && this.autoNote.note !== 'started' && this.session?.job.id !== m.job.id) this.autoNote = null;
        // 晚到的旧消息：下一次检查重新请求眼前的视频，不会一直空白（R-P2-19）
        if (this.bound && this.bound.key !== m.key) this.requested = null;
        if (this.session?.key !== m.key) this.endResize(); // 换了视频：按原来的视频保存；同一视频重新连上不打断拖动
        const prevJob = this.session?.job.id ?? null;
        this.session = { key: m.key, job: m.job, source: new SourceIndex(m.source), bilingual: m.bilingual, style: m.style, position: m.position, heights: sanitizeHeights(m.height), hidden: m.hidden, simulated: !!m.simulated, saved: m.saved ?? null, buffering: m.buffering !== false, failed: [...(m.failed ?? [])] };
        this.store.reset(m.cues.map((c) => ({ ...c, version_id: c.version_id ?? m.job.version_id })));
        this.late.clear();
        this.onJobStatus?.(m.job.id, m.job.status);
        this.armHold(m.key, prevJob);
        this.lang = m.uiLang;
        this.authLost = false;
        this.stale = false;
        this.tick();
        if (this.bound?.key === m.key) this.reportPlayback();
        return;
      case 'cue':
        if (this.session?.key === m.key && this.store.merge(m.cue)) {
          this.holdDirty = true;
          const v = this.bound?.video;
          if (this.live && this.live.jobId === this.session.job.id && v && Number.isFinite(v.currentTime)) this.late.arrive(m.cue, v.currentTime * 1000 + this.session.style.offsetMs, this.live.ahead ? -1 : this.live.epoch);
          this.tick();
        }
        return;
      case 'failed':
        if (this.session?.key === m.key) {
          this.session.failed.push(...m.ranges);
          this.holdDirty = true;
        }
        return;
      case 'prepared':
        if (this.session?.key === m.key) this.onPrepared?.(this.session.job.id, m.from, m.until);
        return;
      case 'status':
        if (this.session?.key === m.key) {
          this.session.job.status = m.status;
          this.onJobStatus?.(this.session.job.id, m.status);
          this.stepHold(); // 停住的视频马上继续
          this.tick();
        }
        return;
      case 'visible':
        if (this.session?.key === m.key) {
          this.session.hidden = !m.on;
          this.tick();
        }
        return;
      case 'auth':
        this.authLost = true;
        this.stale = true;
        this.tick();
        return;
      case 'uiLang':
        this.lang = m.lang;
        this.tick();
        return;
      case 'seek':
        if (typeof m.key === 'string') this.pendingSeek = { key: m.key, ms: typeof m.ms === 'number' ? m.ms : null, waitForKey: !!m.waitForKey, job: m.job === true, deadline: Date.now() + REPLAY_WAIT_MS };
        void this.check();
        return;
      case 'replayDone':
        this.finishReplay();
        return;
      case 'autoArm':
        if (typeof m.key === 'string') this.autoArm = { key: m.key, at: Date.now(), slowSent: false };
        this.checkAuto();
        return;
      case 'autoNote':
        if (m.note === null) {
          if (this.autoNote?.key === m.key) this.autoNote = null;
          if (this.autoArm?.key === m.key) this.autoArm = null;
        } else this.autoNote = { key: m.key, note: m.note, until: m.note === 'started' ? Date.now() + AUTO_STARTED_MS : m.note === 'waiting' || m.note === 'clickPlay' ? Infinity : Date.now() + AUTO_RESULT_MS };
        if (m.note === 'started' && this.autoArm?.key === m.key) this.autoArm = null;
        this.tick();
        return;
    }
  }

  // ---------------- 视频绑定 ----------------

  private async check(): Promise<void> {
    if (this.checking) return;
    this.checking = true;
    try {
      this.readReplay();
      const found = this.entries.length ? await this.page.find(this.entries.map((e) => e.key), this.prefer, this.bound) : null;
      if (found?.key !== this.bound?.key || found?.video !== this.bound?.video) this.bind(found);
      const entry = this.entries.find((e) => e.key === found?.key);
      const want = entry?.jobId ?? (entry?.versionId ? `saved:${entry.versionId}` : null);
      const have = this.session ? (this.session.saved ? `saved:${this.session.saved.versionId}` : this.session.job.id) : null;
      if (found && (this.session?.key !== found.key || this.stale || (want && have !== want)) && this.requested !== found.key + want) {
        this.requested = found.key + want;
        this.post({ type: 'open', key: found.key });
      }
      this.checkAuto();
      const ps = this.pendingSeek;
      if (ps && !ps.waitForKey && this.page.pageKey() !== ps.key) {
        // ISS-039 ④
        this.pendingSeek = null;
        this.finishReplay();
      } else if (ps && found?.key === ps.key && this.session?.key === ps.key && (this.session.saved || ps.job) && this.page.isAd?.()) {
        ps.deadline = Date.now() + REPLAY_WAIT_MS; // ISS-039 ⑤
      } else if (ps && found?.key === ps.key && this.session?.key === ps.key && (this.session.saved || ps.job)) void this.seek(found, ps.ms, ps.job);
      else if (ps && Date.now() > ps.deadline) {
        this.pendingSeek = null;
        this.post({ type: 'replayResult', key: ps.key, kind: ps.waitForKey ? 'mismatch' : 'seekfail', ms: ps.ms, job: ps.job });
        this.finishReplay();
      }
    } finally {
      this.checking = false;
    }
    this.tick();
  }

  private bind(b: Bound | null): void {
    const events = ['play', 'pause', 'seeked', 'seeking', 'ratechange', 'timeupdate', 'loadedmetadata', 'ended'];
    if (this.bound) for (const ev of events) this.bound.video.removeEventListener(ev, this.onVideoEvent);
    const keyChanged = b?.key !== this.bound?.key;
    if (keyChanged && this.bound) this.flushWatch();
    this.bound = b;
    if (keyChanged) this.focusKey = null;
    if (b) for (const ev of events) b.video.addEventListener(ev, this.onVideoEvent);
    if (b && keyChanged && this.session?.key === b.key) this.reportPlayback();
  }

  // ---------------- 显示 ----------------

  private coverOf: { video: HTMLVideoElement; player: Element } | null = null;

  setLangIfUnset(lang: string): void {
    if (!this.session && (lang === 'zh' || lang === 'en' || lang === 'ja')) this.lang = lang;
  }

  setCover(video: HTMLVideoElement | null, player?: Element | null): void {
    const view = video || this.view ? this.ensureView() : null;
    if (!view) return;
    if (!video) {
      this.coverOf = null;
      view.hideCover();
      return;
    }
    this.coverOf = { video, player: player ?? video };
    const r = this.coverRect();
    view.showCover(video, r.rect, r.radius, translate(this.lang, 'overlay.preparing'));
    this.tick();
  }

  private coverRect(): { rect: Rect; radius: string } {
    const view = this.view!;
    const c = this.coverOf!;
    const fs = document.fullscreenElement;
    if (fs && fs.contains(c.video) && !(fs instanceof HTMLVideoElement)) {
      if (view.host.parentNode !== fs) fs.append(view.host);
      return { rect: rectOf(fs), radius: '0px' };
    }
    if (!fs && view.host.parentNode !== document.documentElement) document.documentElement.append(view.host);
    return { rect: rectOf(c.player), radius: getComputedStyle(c.player as HTMLElement).borderRadius || '0px' };
  }

  private ensureView(): OverlayView {
    if (this.view) return this.view;
    this.view = new OverlayView(document, {
      onFocus: () => {
        this.focus = !this.focus;
        this.pendingFit = this.focus;
        this.focusHeight = null;
        this.tick();
      },
      onBilingual: () => {
        if (!this.session) return;
        this.session.bilingual = !this.session.bilingual;
        this.saveStyle();
        this.tick();
      },
      onClose: () => {
        if (!this.session) return;
        this.session.hidden = true;
        this.post({ type: 'hide', key: this.session.key });
        this.tick();
      },
      onSaveStyle: (style) => {
        if (!this.session) return;
        this.session.style = style;
        this.saveStyle();
        this.tick();
      },
      onResetStyle: () => {
        if (!this.session) return;
        this.session.style = { ...DEFAULT_STYLE };
        this.session.bilingual = true;
        this.session.position = null;
        this.session.heights = {};
        this.saveStyle();
        this.post({ type: 'position', platform: this.page.platform, pos: null });
        for (const mode of ['bi', 'tgt'] as const) this.post({ type: 'height', platform: this.page.platform, mode, px: null });
        this.tick();
      },
      onMoved: (pos) => {
        if (!this.session) return;
        this.session.position = toRatio(pos, viewport());
        this.post({ type: 'position', platform: this.page.platform, pos: this.session.position });
      },
      clamp: (pos) => clampPosition(pos, this.view!.size, viewport()),
      onResize: (phase, y) => {
        const L = this.layout;
        if (phase === 'start') {
          if (this.session && L) this.resize = { ...L, y0: y, h0: L.H, h: L.H };
        } else if (this.resize) {
          const r = this.resize;
          if (phase === 'move') r.h = clampHeight(r.top ? r.h0 + (y - r.y0) : r.h0 - (y - r.y0), r.lo, r.hi);
          else this.finishResize();
        }
        this.tick();
      },
      onResizeKey: (dir) => {
        const L = this.layout;
        if (!this.session || !L || this.resize) return;
        // 朝哪边按，那条边就往哪边动
        const h = clampHeight(L.H + (L.top ? dir : -dir) * KEY_STEP_PX, L.lo, L.hi);
        if (h !== L.H) this.saveHeight(h);
        this.tick();
      },
    });
    this.view.site = this.page.platform === 'youtube' ? 'YouTube' : 'X';
    document.documentElement.append(this.view.host);
    return this.view;
  }

  /** 松开拉手：停在最后的高度并保存；只点了一下没拉不算拉过 */
  private finishResize(): void {
    const r = this.resize;
    if (!r) return;
    this.resize = null;
    if (r.h !== r.h0) this.saveHeight(r.h);
  }

  /** 拖着拉手时浮窗隐藏、换了视频：当作松开（审查低-1） */
  private endResize(): void {
    if (!this.resize) return;
    this.view?.cancelResize();
    this.finishResize();
  }

  private saveHeight(px: number): void {
    const s = this.session;
    if (!s) return;
    const mode = heightMode(s.bilingual);
    const v = { px: Math.round(px * 10) / 10, size: s.style.size };
    if (s.heights[mode]?.px === v.px && s.heights[mode]?.size === v.size) return;
    s.heights = { ...s.heights, [mode]: v };
    this.post({ type: 'height', platform: this.page.platform, mode, ...v });
  }

  private saveStyle(): void {
    if (this.session) this.post({ type: 'style', platform: this.page.platform, style: this.session.style, bilingual: this.session.bilingual });
  }

  private shouldShow(): boolean {
    return !!this.session && !!this.bound && this.session.key === this.bound.key && !this.session.hidden && !this.offPage();
  }

  private offPage(): boolean {
    return offVideo(this.page.pageKey(), this.bound?.key ?? null);
  }

  private tick(): void {
    cancelAnimationFrame(this.raf);
    // 浮窗不显示时盖板也要跟随（盖板独立审查一般 2）
    const covering = !!this.coverOf && !!this.view?.coverShown;
    if (covering) {
      const r = this.coverRect();
      this.view!.placeCover(r.rect, r.radius);
    }
    if (!this.shouldShow()) {
      this.endResize();
      this.view?.setVisible(false);
      if (covering) this.raf = requestAnimationFrame(() => this.tick());
      return;
    }
    const view = this.ensureView();
    const s = this.session!;
    if (this.focusKey !== s.key) {
      // c：开启后一直显示，直到关闭或离开这个视频；a：X 默认开启，YouTube 默认关闭
      this.focusKey = s.key;
      this.focus = this.page.platform === 'x';
      this.pendingFit = this.focus;
      this.focusHeight = null;
    }
    const v = this.bound!.video;
    const placed = this.place(view, s);
    view.setVisible(placed);
    if (!placed) return;
    const t = Number.isFinite(v.currentTime) ? v.currentTime * 1000 : 0;
    let cue: CueView = cueView(this.store, s.source, s.job.status, t, s.style.offsetMs);
    const tr = (k: string) => translate(this.lang, k);
    const live = !s.saved && this.live && this.live.jobId === s.job.id && !isEnded(s.job.status) ? this.live : null;
    // ISS-069，用户 2026-10-15 选 A
    const hold = !s.saved && this.hold?.jobId === s.job.id ? this.hold.h.gate : null;
    const preparing = !s.saved && ((live && live.preparing) || covering || !!hold?.autoPaused) && s.job.status !== 'blocked_configuration';
    if (preparing) cue = { kind: 'none' };
    // 没人说话处不在 missing 里
    if (s.saved && cue.kind === 'none' && inMissing(s.saved.missing, t + s.style.offsetMs)) cue = { kind: 'gap' };
    let late = false;
    if (live) this.late.playhead(t + s.style.offsetMs);
    if (live && cue.kind === 'none' && !preparing) {
      const hit = this.late.current(t + s.style.offsetMs, live.ahead ? -1 : live.epoch, Date.now());
      if (hit) {
        const lines = this.store.sentenceOf(hit);
        cue = { kind: 'translated', source: lines.map((c) => ({ text: c.source_text, cur: c === hit })), target: lines.map((c) => ({ text: c.target_text, cur: c === hit })) };
        late = true;
      }
    }
    // PLAN-039 Q2 A：本来要空着时再留上一句（显示例外；看字幕时长仍按 cueView）。准备中、登录失效时不留
    if (cue.kind === 'none' && !preparing && !this.authLost) cue = heldView(this.store, s.source, s.job.status, t, s.style.offsetMs);
    let status = s.saved ? tr(savedStatusKey(s.saved)) : tr(statusKey(s.job.status));
    if (preparing) status = tr('overlay.preparing');
    else if (live && !live.active && s.job.status !== 'blocked_configuration') status = tr('overlay.status.waiting');
    if (this.authLost) status = tr('overlay.authLost');
    else if (s.saved) {
      /* 已保存字幕：状态行保持“已保存字幕”，没翻译的句子显示灰色原文 */
    } else if (cue.kind === 'pending') status = tr('overlay.cuePending');
    else if (cue.kind === 'failed') status = tr('overlay.cueFailed');
    const an = this.autoNote && this.autoNote.key === s.key && Date.now() < this.autoNote.until ? this.autoNote.note : null;
    view.render({
      lang: this.lang,
      status,
      cue,
      bilingual: s.bilingual,
      style: s.style,
      paused: v.paused && !hold?.autoPaused, // 插件自己停住等字幕不算“已暂停”
      timeMs: t,
      language: s.job.target_language ? languageName(this.lang, s.job.target_language) : '',
      footerNote: Date.now() < this.fsNoteUntil ? tr('overlay.fullscreenFail') : an ? tr(`overlay.auto.${an}`) : live ? tr(live.net === 'retrying' ? 'overlay.netRetrying' : live.net === 'gap' ? 'overlay.netGap' : late ? 'overlay.late' : live.note === 'slow' ? 'overlay.slowResume' : live.note === 'fallback' ? 'overlay.fallback' : live.ahead ? 'overlay.sync' : 'overlay.liveSlight') : hold && Date.now() < hold.slowNoteUntil ? tr('overlay.slowResume') : null,
      focus: this.focus,
      simulated: s.simulated,
      footerStrong: an === 'clickPlay',
    });
    this.place(view, s); // 内容变化后高度可能变化，再定位一次
    if (this.pendingFit && this.focus && !document.fullscreenElement) {
      this.pendingFit = false;
      const delta = focusScrollDelta(rectOf(this.bound!.player), view.size.height, window.innerHeight);
      if (Math.abs(delta) > 1) window.scrollBy({ top: delta, behavior: 'instant' as ScrollBehavior });
      this.place(view, s);
    } else if (this.focus && !document.fullscreenElement && this.focusHeight !== null && !this.resize) {
      // ISS-036 ⑤
      const top = focusPosition(rectOf(this.bound!.player), view.size, window.innerWidth).y;
      const delta = focusGrowDelta(this.focusHeight, top, view.size.height, window.innerHeight, Date.now() - this.userScrollAt);
      if (delta > 0) {
        window.scrollBy({ top: delta, behavior: 'instant' as ScrollBehavior });
        this.place(view, s);
      }
    }
    // 拉的过程中不补滚；松开后和拉之前比，变高露不全时补滚一次（设计预审中-5）
    if (!this.resize) this.focusHeight = this.focus && !document.fullscreenElement ? view.size.height : null;
    if (!v.paused || Date.now() < this.fsNoteUntil || late || covering) this.raf = requestAnimationFrame(() => this.tick());
  }

  private place(view: OverlayView, s: Session): boolean {
    const fs = document.fullscreenElement;
    const vp = viewport();
    let pr: Rect = { left: 0, top: 0, width: vp.width, height: vp.height };
    let w: number;
    if (fs) {
      view.setMask(null); // 全屏本身已只显示视频，不需要蒙版
      view.dragEnabled = true;
      if (fs instanceof HTMLVideoElement || !fs.contains(this.bound!.video)) {
        this.fsFailed = true;
        return false;
      }
      if (view.host.parentNode !== fs) {
        try {
          fs.append(view.host);
        } catch {
          this.fsFailed = true;
          return false;
        }
      }
      w = overlayWidth(pr, Math.min(s.style.width, 80), vp.width);
    } else {
      if (view.host.parentNode !== document.documentElement) document.documentElement.append(view.host);
      if (this.fsFailed) {
        this.fsFailed = false;
        this.fsNoteUntil = Date.now() + FS_NOTE_MS;
      }
      pr = rectOf(this.bound!.player);
      view.dragEnabled = !this.focus;
      // ISS-035 选 A
      if (this.focus) view.setMask(playerOnScreen(pr, vp) ? pr : null, getComputedStyle(this.bound!.player).borderRadius || '0px', vp);
      else view.setMask(null);
      w = this.focus ? focusWidth(pr, vp.width) : overlayWidth(pr, s.style.width, vp.width);
    }
    view.setWidth(w);
    // 固定高度（PLAN-039）：你拉过的（改字号按比例，Q5）或默认的，夹在最矮和最高之间
    const fr = view.frame() ?? { actual: 0, base: 0 }; // 隐藏时量不出：同一帧显示后会再定位一次
    const size = s.style.size;
    const saved = s.heights[heightMode(s.bilingual)];
    const base = saved ? scaledHeight(saved, fr.base, size) : defaultHeight(fr.base, size, s.bilingual);
    const lo = minHeight(fr.base, size, s.bilingual);
    const r = this.resize;
    const L = r ?? this.anchor(!!fs, pr, Math.round(w), clampHeight(base, lo, vp.height * MAX_HEIGHT_RATIO), vp);
    const H = r ? r.h : clampHeight(base, lo, L.hi);
    // 放不下先缩字；缩到最小还放不下，这一句临时变高，只从固定的那条边往外长（修订 1）
    const f = view.fit(H, size);
    const shown = r ? H : Math.min(Math.max(H, L.hi), H + f.extra);
    view.setBox({ x: L.x, y: L.top ? L.edge : L.edge - shown }, shown, !L.top, H + f.extra > shown + 0.5);
    this.layout = { top: L.top, edge: L.edge, x: L.x, hi: L.hi, H, lo };
    return true;
  }

  /** 按现在的放法定固定边（设计预审中-4）：全屏、压在播放器底部时底边固定，其余上边固定。h：按设的高度放 */
  private anchor(fs: boolean, pr: Rect, w: number, h: number, vp: { width: number; height: number }): Anchor {
    if (fs) {
      const edge = vp.height * 0.9;
      return { top: false, edge, x: Math.round((vp.width - w) / 2), hi: maxHeight(vp.height, edge - MARGIN) };
    }
    if (this.focus) {
      const p = focusPosition(pr, { width: w }, vp.width);
      return { top: true, edge: p.y, x: p.x, hi: vp.height * MAX_HEIGHT_RATIO }; // 松开后补滚一次，不按到窗口底边的距离（修订 1）
    }
    const s = this.session!;
    const p = this.view?.moving ?? (s.position ? clampPosition(fromRatio(s.position, vp), { width: w, height: h }, vp) : null);
    if (p) return { top: true, edge: p.y, x: p.x, hi: maxHeight(vp.height, vp.height - p.y - MARGIN) };
    const d = defaultPosition(pr, { width: w, height: h }, vp, this.page.controlsPx);
    if (pr.top + pr.height + MARGIN + h <= vp.height - MARGIN) return { top: true, edge: d.y, x: d.x, hi: maxHeight(vp.height, vp.height - d.y - MARGIN) };
    return { top: false, edge: d.y + h, x: d.x, hi: maxHeight(vp.height, d.y + h - MARGIN) };
  }

  private reportWatch(): void {
    const b = this.bound;
    const s = this.session;
    if (!b || !s?.saved || s.key !== b.key || !Number.isFinite(b.video.currentTime) || this.offPage()) return;
    this.post({ type: 'watch', key: s.key, positionMs: Math.round(b.video.currentTime * 1000) });
  }

  private stepWatch(): void {
    const b = this.bound;
    const s = this.session;
    const shown = this.shouldShow() && !!this.view?.visible;
    // 用户 2026-10-21 选口径 A
    let ready = false;
    if (s && b && shown && Number.isFinite(b.video.currentTime)) {
      const t = b.video.currentTime * 1000;
      const kind = s.saved && inMissing(s.saved.missing, t + s.style.offsetMs) ? 'gap' : cueView(this.store, s.source, s.job.status, t, s.style.offsetMs).kind;
      ready = subtitlesReady(this.store.sorted.some((c) => !!c.target_text), kind);
    }
    const live = s && !s.saved && this.live && this.live.jobId === s.job.id ? this.live : null;
    const preparing = !!s && !s.saved && (!!live?.preparing || (!!this.coverOf && !!this.view?.coverShown) || !!this.suppressPlayback?.() || (this.hold?.jobId === s.job.id && this.hold.h.gate.autoPaused));
    this.watchClock.step(Date.now(), {
      versionId: s && b && s.key === b.key && !this.authLost ? (s.saved?.versionId ?? s.job.version_id ?? null) : null,
      playing: !!b && !b.video.paused && !b.video.ended && !b.video.seeking,
      shown,
      visible: document.visibilityState === 'visible',
      preparing,
      ready,
    });
  }

  private handOffWatch(flush: boolean): void {
    if (!this.port) return; // 重连中：留到连上后再交，不丢
    const items = this.watchClock.take();
    if (items.length) this.post({ type: 'watchTime', items });
    if (flush) this.post({ type: 'watchFlush' });
  }

  private flushWatch(): void {
    this.stepWatch();
    this.handOffWatch(true);
  }

  // ---------------- 有字幕的视频开始时先等第一句译文（ISS-179） ----------------

  /** 刷新页面接着看也算新任务（ISS-179，PLAN-023-v2 Q4） */
  private armHold(key: string, prevJob: string | null): void {
    const s = this.session!;
    const id = s.job.id;
    if (this.hold && this.hold.jobId !== id) this.dropHold();
    if (this.hold || id === prevJob) {
      this.holdDirty = true;
      return;
    }
    if (s.saved || !id || isEnded(s.job.status) || !s.buffering || !s.source.sorted.length) return;
    this.hold = { h: new CaptionHold(), jobId: id, key, ctl: null };
    this.holdDirty = true;
  }

  /** 只放开原来那个视频，不替别的视频播放 */
  private dropHold(): void {
    const hd = this.hold;
    this.hold = null;
    if (!hd?.h.gate.autoPaused || !hd.ctl || !hd.ctl.video.isConnected || offVideo(this.page.pageKey(), hd.key)) return;
    if (this.bound && (this.bound.video !== hd.ctl.video || this.bound.key !== hd.key)) return;
    void hd.ctl.play();
  }

  private stepHold(): void {
    const hd = this.hold;
    if (!hd) return;
    const s = this.session;
    const b = this.bound;
    if (!s || s.job.id !== hd.jobId || !b || b.key !== hd.key || (hd.ctl && hd.ctl.video !== b.video) || offVideo(this.page.pageKey(), hd.key)) {
      this.dropHold();
      this.tick();
      return;
    }
    if (!hd.h.phase && !hd.h.gate.autoPaused) return;
    hd.ctl ??= new VideoControl(b.video);
    if (this.holdDirty) {
      this.holdDirty = false;
      hd.h.update(s.source.sorted, this.store.sorted, s.failed);
    }
    const v = b.video;
    const t = (Number.isFinite(v.currentTime) ? v.currentTime * 1000 : 0) + s.style.offsetMs;
    const was = hd.h.gate.autoPaused;
    const act = hd.h.step({
      now: Date.now(),
      t,
      playing: !v.paused && !v.ended,
      durationMs: Number.isFinite(v.duration) ? v.duration * 1000 : 0,
      on: s.buffering && ACTIVE_STATUSES.includes(s.job.status) && !s.hidden && !this.authLost,
      ad: !!this.page.isAd?.() || !this.shouldShow() || !this.view?.visible,
      nextDone: CaptionHold.nextDone(s.source.sorted, this.store.sorted, t, s.failed),
    });
    if (act === 'pause') hd.ctl.pause();
    else if (act === 'play')
      void hd.ctl.play().then((ok) => {
        if (ok) return;
        hd.h.end(); // 浏览器不让继续播放：你按播放即可
        this.tick();
      });
    if (act || was !== hd.h.gate.autoPaused) this.tick();
  }

  private reportPlayback(): void {
    const b = this.bound;
    const s = this.session;
    if (!b || !s || s.saved || s.key !== b.key || !Number.isFinite(b.video.currentTime) || this.suppressPlayback?.() || this.offPage()) return;
    const rate = Math.min(4, Math.max(0.25, b.video.playbackRate || 1));
    // 用当前时间：页面重新载入、插件后台重启后仍递增，后端不会把新位置当成旧的丢弃
    this.post({ type: 'playback', jobId: s.job.id, positionMs: Math.round(b.video.currentTime * 1000), rate, epoch: Date.now() });
  }
}

function viewport(): { width: number; height: number } {
  return { width: window.innerWidth, height: window.innerHeight };
}

function rectOf(el: Element): Rect {
  const r = el.getBoundingClientRect();
  return { left: r.left, top: r.top, width: r.width, height: r.height };
}

