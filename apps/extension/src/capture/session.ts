/** 说明书：docs/reference/modules.md 3.4（选来源）、3.5（字幕缓冲）（改这里时同步更新）。S2b 3.1、3.4。某一级在本页失败后，本次任务不再反复尝试（避免反复动网页）。 */
import { AheadTap, Ranges } from './ahead';
import { BufferGate } from './buffering';
import type { AudioCapture } from './capture';
import { END_GUARD_MS, Prefetcher, type PrefetchResult } from './prefetch';
import { TICK_MS, VideoControl } from './video-control';

export const WINDOW_MS = 30_000;
/** ISS-058：用户 2026-10-13 选“开头预读补到底”；拖动后的预读仍最长 WINDOW_MS（同日选“收回，拖动后仍最长 30 秒”） */
export const YT_FILL_MAX_MS = 60_000;
export const TRIGGER_MS = 10_000;
export const SHORT_MS = 60_000;
const A_COVER_MS = 1500;
/** 真实 YouTube 点开始后第 5–6 秒才首次送数据（S1） */
const A_START_MS = 10_000;
const MAX_B_FAILURES = 2;
/** 你在预读中点击、按键后以你为准（S2b 独立审查重要 1） */
const USER_COOLDOWN_MS = 30_000;
/** 收到数据却一帧都解不出声音：解码失败（S2b 独立审查一般 9） */
const A_DECODE_FAIL_FRAMES = 50;
const A_SEEK_GRACE_MS = 2000;
/** S2b 真实冒烟发现：原来只在拖动和每 30 秒心跳时报告，提前拿到的声音超过“位置 + 30 秒”就一直不处理 */
export const POSITION_MS = 2000;

export type Mode = 'ahead' | 'live';

export function ytFillEnd(t: number, aNext: number | null, bufferedEnd: number | null, opening: boolean): number {
  if (!opening) return Math.min(t + WINDOW_MS, bufferedEnd ?? t + WINDOW_MS);
  return Math.min(t + YT_FILL_MAX_MS, aNext ?? bufferedEnd ?? t + WINDOW_MS);
}
export type Note = 'slow' | 'fallback' | null;

/** 只有插件自己停住等字幕时才带“正在等字幕”，切段据此提早切当前位置附近的声音（ISS-063） */
export function positionReport(s: { playing: boolean; autoPaused: boolean; prefetching: boolean; sinceLastMs: number }): { waiting: boolean } | null {
  if (!(s.playing || s.autoPaused) || s.prefetching || s.sinceLastMs < POSITION_MS) return null;
  return { waiting: s.autoPaused };
}

export function aSourceFailed(frames: number, decoded: number, playedMs: number): boolean {
  return (frames >= A_DECODE_FAIL_FRAMES && decoded === 0) || (frames === 0 && playedMs > A_START_MS);
}

/**
 * YouTube 只在开头 / 拖动后预读一次（第 8 轮冒烟）；来源 A 不可用时像 X 一样一直可以预读（ISS-106 独立审查高 1，用户 2026-10-19 选）。
 * 只有从未拿到过帧才判不可用，不会因暂停下载而误判。live：Plan 3.1，独立审查一般 6。
 */
export function sourcePlan(s: {
  aCovers: boolean;
  bCovers: boolean;
  usingB: boolean;
  jobActive: boolean;
  hidden: boolean;
  durationMs: number;
  now: number;
  cooldownUntil: number;
  platform: 'youtube' | 'x';
  allowance: boolean;
  aGone: boolean;
}): { canFill: boolean; live: boolean } {
  const canFill = s.usingB && s.jobActive && !s.hidden && s.durationMs > 0 && s.now >= s.cooldownUntil && (s.platform !== 'youtube' || s.allowance || s.aGone);
  return { canFill, live: !s.aCovers && !s.bCovers && !canFill };
}

/** 你自己暂停着的时候不预读（用户 2026-10-12 选） */
export function prefetchRange(s: {
  may: boolean;
  t: number;
  durationMs: number;
  hasTap: boolean;
  aCovers: boolean;
  bCovers: boolean;
  sinceSeekMs: number;
  opening: boolean;
  aNext: number | null;
  bufferedEnd: number | null;
  bAhead: number | null;
}): [number, number] | null {
  if (!s.may || s.t >= s.durationMs - 1000) return null;
  const { t, durationMs, bAhead } = s;
  let range: [number, number] | null = null;
  if (s.hasTap) {
    if (!s.aCovers && !s.bCovers && s.sinceSeekMs > A_SEEK_GRACE_MS) range = [t, ytFillEnd(t, s.aNext, s.bufferedEnd, s.opening)];
  } else if (bAhead == null) range = [t, durationMs && durationMs <= SHORT_MS ? durationMs : t + WINDOW_MS];
  else if (bAhead - t < TRIGGER_MS && (!durationMs || bAhead < durationMs - 500)) range = [bAhead, bAhead + WINDOW_MS];
  if (range && durationMs) range[1] = Math.min(range[1], durationMs);
  return range && range[1] - range[0] >= 1000 ? range : null;
}

/**
 * ISS-106（用户 2026-10-19 选）：开头那次预读时来源 A 常还没送来第一帧，之后来源 A 从更远处才开始、或很久不给，原来只能边看边录、晚几秒到十几秒。
 * 当前位置不在预读里不读：仍按用户 2026-10-12 的选择改边看边出、不快进。
 */
export function gapFillRange(s: {
  t: number;
  durationMs: number;
  bAhead: number | null;
  aNext: number | null;
  aAtStart: boolean;
}): [number, number] | null {
  if (s.bAhead == null || s.aAtStart || s.t >= s.durationMs - 1000) return null;
  const start = s.bAhead;
  if (start - s.t >= TRIGGER_MS || (s.durationMs && start >= s.durationMs - 500)) return null;
  const end = Math.min(s.aNext ?? Infinity, start + WINDOW_MS, s.durationMs || Infinity);
  return end - start >= 1000 ? [start, end] : null;
}

export interface AfterPrefetch {
  covered: boolean;
  stopB: boolean;
  note: boolean;
  seek: boolean;
  play: boolean;
  cooldown: boolean;
  hold: boolean;
}

/** 你在预读中点击、按键：以你为准（独立审查重要 1） */
export function afterPrefetch(r: PrefetchResult, s: { failures: number; platform: 'youtube' | 'x'; ytFailNoted: boolean; resume: boolean }): AfterPrefetch {
  const covered = r === 'ok';
  const stopB = !covered && s.failures >= MAX_B_FAILURES;
  const note = !covered && !stopB && s.platform === 'youtube' && r !== 'aborted' && r !== 'moved' && !s.ytFailNoted;
  return { covered, stopB, note, seek: r === 'moved', play: r === 'moved' && s.resume, cooldown: r === 'aborted', hold: r !== 'moved' && r !== 'aborted' && s.resume };
}

export interface SessionState {
  mode: Mode;
  preparing: boolean;
  note: Note;
}

export interface SessionDeps {
  platform: 'youtube' | 'x';
  buffering: boolean;
  ask(payload: Record<string, unknown>): Promise<unknown>;
  isAd(): boolean;
  limited(): string | null;
  cover?(on: boolean): void;
  onState(s: SessionState): void;
}

export class CaptureSession {
  readonly gate = new BufferGate(END_GUARD_MS); // ISS-182
  private tap: AheadTap | null = null;
  private pre: Prefetcher | null = null;
  private bCovered = new Ranges();
  private bOff = false;
  private aPlayed = 0;
  private timer = 0;
  private ctl: VideoControl;
  private seekAt = 0;
  private lastBeat = 0;
  private bCooldownUntil = 0;
  /** 用户 2026-10-12 选“只在开头和你拖动后快进一次”；例外见 gapFillRange（ISS-106） */
  private bAllowance = true;
  /** N6，不重试 */
  limitedBy: string | null = null;
  private stopped = false;
  private jobActive = true;
  private fallbackNoteUntil = 0;
  /** 用户 2026-10-12 选“仍只快进一次 + 提示” */
  private ytFailNoted = false;
  private last = '';
  private readonly listeners: [string, () => void][] = [];

  constructor(
    readonly capture: AudioCapture,
    private deps: SessionDeps,
  ) {
    this.ctl = new VideoControl(capture.video);
  }

  private get video(): HTMLVideoElement {
    return this.capture.video;
  }

  async start(): Promise<void> {
    const v = this.video;
    const onPlay = () => {
      if (!this.ctl.ours()) this.gate.userPlayed(Date.now());
    };
    const onSeeking = () => {
      if (!this.ctl.ours() && !this.pre?.busy) {
        this.gate.seeked();
        this.seekAt = Date.now();
        this.bAllowance = true;
      }
    };
    for (const [ev, fn] of [['play', onPlay], ['seeking', onSeeking]] as [string, () => void][]) {
      v.addEventListener(ev, fn);
      this.listeners.push([ev, fn]);
    }
    if (this.deps.buffering && Prefetcher.available(v)) this.pre = new Prefetcher(v, this.capture, this.deps.isAd, undefined, { show: () => this.deps.cover?.(true), hide: () => this.deps.cover?.(false) });
    if (this.deps.platform === 'youtube') {
      const tap = new AheadTap(this.deps.ask, this.capture, this.deps.isAd, this.capture.video);
      if (await tap.start()) {
        if (this.stopped) tap.stop();
        else this.tap = tap;
      }
    }
    if (!this.tap && !this.pre) this.capture.setLive(true);
    else this.capture.setLive(false); // 开头是广告时不显示“边看边出”（第二次审查一般 2）
    this.timer = window.setInterval(() => void this.tick(), TICK_MS);
    void this.tick();
  }

  prepared(from: number | null, until: number | null): void {
    this.gate.addPrepared(from, until);
  }

  setJobActive(on: boolean): void {
    this.jobActive = on;
    void this.tick();
  }

  get mode(): Mode {
    return this.capture.liveEnabled ? 'live' : 'ahead';
  }

  private get usingB(): boolean {
    return !!this.pre && !this.bOff;
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.timer);
    for (const [ev, fn] of this.listeners) this.video.removeEventListener(ev, fn);
    this.pre?.dispose();
    this.tap?.stop();
    this.tap = null;
    if (this.gate.autoPaused) {
      this.gate.autoPaused = false;
      this.play();
    }
  }

  private play(): void {
    void this.ctl.play();
  }

  private pause(): void {
    this.ctl.pause();
  }

  private failA(): void {
    this.tap?.stop();
    this.tap = null;
    if (!this.usingB) this.capture.setLive(true);
    this.fallbackNoteUntil = this.usingB ? 0 : Date.now() + 8000;
  }

  /** N6，用户 2026-10-12 选“在 S2b 内补上” */
  private platformLimited(signal: string): void {
    this.limitedBy = signal;
    this.pre?.dispose();
    this.tap?.stop();
    this.tap = null;
    this.bOff = true;
    if (this.gate.autoPaused) this.gate.autoPaused = false; // 不再替你停住视频；也不替你继续（页面已出问题）
    this.capture.setLive(true);
    this.fallbackNoteUntil = Date.now() + 8000;
  }

  private failB(): void {
    this.bOff = true;
    this.pre?.dispose();
    if (!this.tap) this.capture.setLive(true);
    this.fallbackNoteUntil = Date.now() + 8000;
  }

  private async tick(): Promise<void> {
    if (this.stopped) return;
    if (this.capture.isStopped) return this.stop();
    const v = this.video;
    const now = Date.now();
    const t = v.currentTime * 1000;
    const playing = !v.paused && !v.ended;
    const ad = this.deps.isAd();
    const durationMs = Number.isFinite(v.duration) ? v.duration * 1000 : 0;
    if (!this.limitedBy && (this.tap || this.usingB)) {
      const sig = this.deps.limited();
      if (sig) this.platformLimited(sig);
    }
    const report = positionReport({ playing, autoPaused: this.gate.autoPaused, prefetching: !!this.pre?.busy, sinceLastMs: now - this.lastBeat });
    if (report) {
      this.lastBeat = now;
      this.capture.beatNow(undefined, report.waiting);
    }
    if (!this.pre?.busy && !ad && !v.seeking) {
      const tap = this.tap;
      let aCovers = false;
      if (tap) {
        if (playing) this.aPlayed += TICK_MS;
        if (aSourceFailed(tap.frames, tap.decoded, this.aPlayed)) this.failA();
        aCovers = tap.aheadMs(t) >= A_COVER_MS;
        if (aCovers) this.bAllowance = false;
      }
      const bAhead = this.bCovered.until(t);
      const bCovers = bAhead != null && bAhead - t >= A_COVER_MS;
      // 来源 A 暂时没有新数据不算失效（真实冒烟第 8 轮：原“15 秒没有新数据即失效”在开头预读覆盖期间误判）
      const plan = sourcePlan({ aCovers, bCovers, usingB: this.usingB, jobActive: this.jobActive, hidden: document.hidden, durationMs, now, cooldownUntil: this.bCooldownUntil, platform: this.deps.platform, allowance: this.bAllowance, aGone: !this.tap });
      this.capture.setLive(plan.live);
      const tapNow = this.tap;
      const range = prefetchRange({
        may: plan.canFill && (playing || this.gate.autoPaused),
        t,
        durationMs,
        hasTap: !!tapNow,
        aCovers,
        bCovers,
        sinceSeekMs: now - this.seekAt,
        opening: this.seekAt === 0,
        aNext: tapNow ? tapNow.nextStart(t) : null,
        bufferedEnd: tapNow ? this.bufferedEnd(t) : null,
        bAhead,
      });
      let fill = range;
      if (!fill && tapNow && (playing || this.gate.autoPaused) && sourcePlan({ aCovers, bCovers, usingB: this.usingB, jobActive: this.jobActive, hidden: document.hidden, durationMs, now, cooldownUntil: this.bCooldownUntil, platform: this.deps.platform, allowance: true, aGone: false }).canFill) {
        // ISS-106
        fill = bAhead == null ? null : gapFillRange({ t, durationMs, bAhead, aNext: tapNow.nextStart(bAhead), aAtStart: tapNow.aheadMs(bAhead) > 0 });
      }
      if (fill) await this.prefetch(fill[0], fill[1], playing || this.gate.autoPaused);
    }
    if (this.stopped) return;
    // 字幕缓冲
    const p = this.video;
    const enabled = this.deps.buffering && this.jobActive && this.mode === 'ahead' && !ad;
    const act = this.pre?.busy ? null : this.gate.step({ now: Date.now(), t: p.currentTime * 1000, playing: !p.paused && !p.ended, durationMs, enabled });
    if (act === 'pause') this.pause();
    else if (act === 'play') this.play();
    this.emit();
  }

  /** 来源 A 拿不到开头已缓冲的那段（ISS-052） */
  private bufferedEnd(t: number): number | null {
    const b = this.video.buffered;
    for (let i = 0; i < b.length; i++) if (b.start(i) * 1000 <= t + 300 && b.end(i) * 1000 > t) return b.end(i) * 1000;
    return null;
  }

  private async prefetch(from: number, to: number, resume: boolean): Promise<void> {
    const pre = this.pre!;
    this.emit(true);
    if (this.deps.platform === 'youtube') this.bAllowance = false;
    const r = await pre.run(from, to);
    if (this.stopped) {
      // 预读中任务停止、换视频、退出登录：恢复原来的播放状态（S2b 独立审查一般 7）
      if (resume && !pre.srcChanged) void this.video.play().catch(() => undefined); // 换了视频：不替新视频播放
      return;
    }
    // ISS-053
    this.capture.beatNow(r !== 'ok' && r !== 'aborted' ? (pre.lastReason ?? 'error') : undefined);
    const a = afterPrefetch(r, { failures: pre.failures, platform: this.deps.platform, ytFailNoted: this.ytFailNoted, resume });
    if (a.covered) this.bCovered.add(from, to);
    if (a.stopB) this.failB();
    if (a.note) {
      this.ytFailNoted = true;
      this.fallbackNoteUntil = Date.now() + 8000;
    }
    if (a.seek) {
      this.gate.seeked();
      this.seekAt = Date.now();
      this.bAllowance = true;
    }
    if (a.play) this.play();
    if (a.cooldown) {
      this.bCooldownUntil = Date.now() + USER_COOLDOWN_MS;
      this.gate.userActed(Date.now());
    }
    if (a.hold) this.gate.holdAfterPrefetch(Date.now());
  }

  private emit(preparingNow = false): void {
    const now = Date.now();
    const s: SessionState = {
      mode: this.mode,
      preparing: preparingNow || !!this.pre?.busy || this.gate.autoPaused,
      note: now < this.gate.slowNoteUntil ? 'slow' : now < this.fallbackNoteUntil ? 'fallback' : null,
    };
    const key = JSON.stringify(s);
    if (key === this.last) return;
    this.last = key;
    this.deps.onState(s);
  }
}
