/**
 * 说明书：docs/reference/modules.md 3.4（改这里时同步更新）。浏览器给的声音时间戳与样本数不一致（本机实测时间戳只走了样本时长的 87%，
 * 2026-10-12），所以帧号按样本数累加，时间戳只用来发现真正的中断。
 */
import type { SegmentBody } from '../segment/protocol';
import type { AudioRules } from '../segment/rules';
import { ANCHOR_MS, BEAT_MS, Chunker, Outbox, SAMPLE_RATE, mixDown, type Anchor, type ChunkBody } from './model';
import type { SegLink } from './seglink';

/** 浏览器的 MediaStreamTrackProcessor（类型库中还没有） */
declare class MediaStreamTrackProcessor {
  constructor(init: { track: MediaStreamTrack });
  readonly readable: ReadableStream<AudioData>;
}

export function trackProcessorAvailable(): boolean {
  return typeof (globalThis as { MediaStreamTrackProcessor?: unknown }).MediaStreamTrackProcessor === 'function';
}

export function readChannels(d: AudioData): Float32Array[] {
  const n = d.numberOfFrames;
  const out: Float32Array[] = [];
  try {
    for (let c = 0; c < d.numberOfChannels; c++) {
      const a = new Float32Array(n);
      d.copyTo(a, { planeIndex: c, format: 'f32-planar' });
      out.push(a);
    }
    return out;
  } catch {
    // 不支持转换格式时：按原格式读（交错的 32 位浮点 / 16 位整数）
    const ch = d.numberOfChannels;
    const raw = d.format === 's16' ? new Int16Array(n * ch) : new Float32Array(n * ch);
    d.copyTo(raw, { planeIndex: 0 });
    const scale = d.format === 's16' ? 1 / 32768 : 1;
    for (let c = 0; c < ch; c++) out.push(Float32Array.from({ length: n }, (_, i) => raw[i * ch + c] * scale));
    return out;
  }
}

export type EndReason = 'user' | 'ended' | 'navigate' | 'closed' | 'logout' | 'error';
/** format：ISS-181 S3 D7 */
export type SendResult = { ok: true; format?: 'opus' | 'wav' } | { ok: false; retry: boolean; code?: string; status?: string; retryAfterS?: number };
export type PrepareFail = 'no_audio' | 'unsupported';

export interface LiveState {
  epoch: number;
  active: boolean;
  net: 'ok' | 'retrying' | 'gap';
  ahead: boolean;
}

export interface CaptureDeps {
  send(jobId: string, body: ChunkBody): Promise<SendResult>;
  end(jobId: string, reason: EndReason): void;
  beat(jobId: string, positionMs: number, rate: number, at: number, prefetchFailure?: string, waiting?: boolean): void;
  onState(s: LiveState): void;
  isAd(): boolean;
  offVideo(): boolean;
  link(jobId: string, rules: AudioRules, onSeg: (b: SegmentBody) => void, onLost: (ms: number) => void): SegLink;
}

const TRACK_WAIT_MS = 4000;
/**
 * 后端对边看边录固定扣 80 毫秒（旧插件仍适用）；本机逐段比对（tests/real/b_align/live.mjs）实测还早 112 毫秒，共 192。
 * 真实网站冒烟时再核对。
 */
const LIVE_SHIFT_MS = 192;
const GAP_US = 100_000;
const RETRY_MS = 1000;
/** ISS-200，用户 2026-11-14 定 5 秒 */
const RATE_LIMITED_WAIT_MS = 5000;
const GAP_NOTE_MS = 8000;
const FINAL_FLUSH_MS = 3000;
/** 同原后端：每次安排约 1 秒一次 */
const POS_MS = 1000;
const MAX_INVALID_RUN = 5;
const ACTIVE_STATES = new Set(['running', 'awaiting_capture', 'created', 'probing']);

/** skip：不合格的只丢这一包、不停止录音（独立审查 B5）；连续 MAX_INVALID_RUN 次说明不是偶发，停止（第二次审查发现 4） */
export function afterSendFailure(r: { retry: boolean; code?: string; status?: string }, invalidRun: number): 'retry' | 'skip' | 'hold' | 'stop' | 'stop-quiet' {
  if (r.retry) return 'retry';
  if (r.code === 'request.invalid' && invalidRun < MAX_INVALID_RUN) return 'skip';
  if (r.status === 'blocked_configuration') return 'hold';
  return r.code !== 'auth' && r.code !== 'not_capturing' ? 'stop' : 'stop-quiet';
}

export function retryWaitMs(r: { code?: string; retryAfterS?: number }): number {
  if (r.code !== 'audio.rate_limited') return RETRY_MS;
  const ms = typeof r.retryAfterS === 'number' ? r.retryAfterS * 1000 : Number.NaN;
  if (!Number.isFinite(ms) || ms <= 0) return RATE_LIMITED_WAIT_MS;
  return Math.max(RETRY_MS, ms); // 不比改前更密（PLAN-029-v1 修订 1，用户 2026-11-14）
}

export function jobStatusAction(status: string): 'hold' | 'resume' | 'stop' {
  if (status === 'blocked_configuration') return 'hold';
  return ACTIVE_STATES.has(status) ? 'resume' : 'stop';
}

export function collecting(s: {
  stopped: boolean;
  holding: boolean;
  srcChanged: boolean;
  refreshing: boolean;
  paused: boolean;
  ended: boolean;
  seeking: boolean;
  readyState: number;
  rate: number;
  ad: boolean;
  hasReader: boolean;
  liveOn: boolean;
  offVideo: boolean;
}): boolean {
  return !s.stopped && !s.holding && !s.srcChanged && !s.refreshing && !s.paused && !s.ended && !s.seeking && s.readyState >= 3 && s.rate >= 0.25 && s.rate <= 4 && !s.ad && s.hasReader && s.liveOn && !s.offVideo;
}

function waitTrack(stream: MediaStream, ms: number): Promise<boolean> {
  if (stream.getAudioTracks().length) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = (v: boolean) => {
      stream.removeEventListener('addtrack', onAdd);
      clearTimeout(timer);
      resolve(v);
    };
    const onAdd = () => {
      if (stream.getAudioTracks().length) done(true);
    };
    const timer = setTimeout(() => done(stream.getAudioTracks().length > 0), ms);
    stream.addEventListener('addtrack', onAdd);
  });
}

export class AudioCapture {
  private liveOn = true;
  prefetching = false;
  private lastEpoch = 0;
  private reader: ReadableStreamDefaultReader<AudioData> | null = null;
  private track: MediaStreamTrack | null = null;
  private chunker: Chunker | null = null;
  private offsetUs = Infinity;
  /** -1 = 下一块重新起算 */
  private clockUs = -1;
  private lastTs = 0;
  private lastDur = 0;
  private jobId = '';
  private epoch = 0;
  private active = false;
  private lastAd = false;
  private anchors = new Map<number, Anchor[]>();
  private outbox = new Outbox();
  private pumping = false;
  private net: LiveState['net'] = 'ok';
  private gapUntil = 0;
  private holding = false;
  private stopped = false;
  private timers: number[] = [];
  private listeners: [EventTarget, string, () => void][] = [];
  private flushDeadline = 0;
  private srcChanged = false;
  private invalidRun = 0;
  private refreshing = false;
  private link: SegLink | null = null;
  /** ISS-063 */
  private waiting = false;
  private posSent = 0;

  private constructor(
    readonly video: HTMLVideoElement,
    private stream: MediaStream,
    private deps: CaptureDeps,
  ) {}

  static async prepare(video: HTMLVideoElement, deps: CaptureDeps): Promise<{ ok: true; capture: AudioCapture } | { ok: false; reason: PrepareFail }> {
    const fn = (video as HTMLVideoElement & { captureStream?: () => MediaStream }).captureStream;
    if (typeof fn !== 'function' || !trackProcessorAvailable()) return { ok: false, reason: 'unsupported' };
    let stream: MediaStream;
    try {
      stream = fn.call(video);
    } catch {
      return { ok: false, reason: 'no_audio' }; // 受版权保护（加密）的视频不允许录
    }
    // 暂停中的视频要等开始播放才有声音轨道：先放行
    const playing = !video.paused && !video.ended;
    const has = await waitTrack(stream, playing ? TRACK_WAIT_MS : 300);
    if (!has && playing) return { ok: false, reason: 'no_audio' };
    return { ok: true, capture: new AudioCapture(video, stream, deps) };
  }

  get live(): LiveState {
    const net = Date.now() < this.gapUntil ? 'gap' : this.net;
    const v = this.video;
    // ISS-056
    const active = this.liveOn ? this.active : !this.stopped && !this.holding && !v.paused && !v.ended && !this.deps.isAd();
    return { epoch: this.epoch, active, net, ahead: !this.liveOn };
  }

  get job(): string {
    return this.jobId;
  }

  async begin(jobId: string, rules: AudioRules): Promise<void> {
    this.jobId = jobId;
    if (this.stopped) return;
    this.link = this.deps.link(jobId, rules, (b) => this.onSegment(b), (ms) => this.onLost(ms));
    this.connectSource();
    this.watchStream();
    const v = this.video;
    const bump = () => this.newEpoch();
    this.on(v, 'seeking', bump);
    this.on(v, 'ratechange', bump);
    for (const ev of ['play', 'playing', 'pause', 'waiting', 'seeked', 'stalled']) this.on(v, ev, () => this.tick());
    // 预读快放到片尾也会触发，那不是真的播完（S2b 真实冒烟发现：X 短视频因此提前结束）
    this.on(v, 'ended', () => !this.prefetching && void this.stop('ended'));
    this.on(v, 'loadstart', () => {
      if (this.reader) this.srcChanged = true;
    });
    this.timers.push(window.setInterval(() => this.tick(), ANCHOR_MS));
    this.timers.push(window.setInterval(() => this.beat(), BEAT_MS));
    this.lastAd = this.deps.isAd();
    this.tick();
    this.emit(); // 开始时视频可能暂停着：浮窗也要显示“等待播放”
    this.beat();
  }

  private on(target: EventTarget, ev: string, fn: () => void): void {
    target.addEventListener(ev, fn);
    this.listeners.push([target, ev, fn]);
  }

  private connectSource(): void {
    if (this.stopped || this.reader) return;
    const tracks = this.stream.getAudioTracks();
    if (!tracks.length) return;
    const track = tracks[tracks.length - 1].clone();
    let reader: ReadableStreamDefaultReader<AudioData>;
    try {
      reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
    } catch {
      track.stop();
      return;
    }
    this.track = track;
    this.reader = reader;
    void this.readLoop(reader);
  }

  private async readLoop(reader: ReadableStreamDefaultReader<AudioData>): Promise<void> {
    try {
      for (;;) {
        const r = await reader.read();
        if (r.done || reader !== this.reader) {
          r.value?.close();
          if (r.done && reader === this.reader && !this.stopped) {
            this.reader = null;
            this.track = null;
            this.chunker?.cut();
            this.clockUs = -1;
            this.connectSource();
          }
          break;
        }
        try {
          this.onAudio(r.value);
        } finally {
          r.value.close();
        }
      }
    } catch {
      /* 已停止或轨道结束 */
    }
  }

  private onAudio(d: AudioData): void {
    const now = performance.now() * 1000;
    const durUs = (d.numberOfFrames / d.sampleRate) * 1e6;
    const broken = this.clockUs < 0 || Math.abs(d.timestamp - this.lastTs - this.lastDur) > GAP_US;
    this.lastTs = d.timestamp;
    this.lastDur = durUs;
    if (broken) {
      this.clockUs = now - durUs;
      this.offsetUs = Infinity;
    }
    const ts = this.clockUs;
    this.clockUs += durUs;
    this.offsetUs = Math.min(this.offsetUs, now - this.clockUs);
    // 不等下一次检查（每 0.1 秒）才停（C5，ISS-174）
    if (!this.active || this.deps.offVideo()) {
      this.chunker?.cut();
      this.clockUs = -1;
      return;
    }
    if (!this.chunker || this.chunker.inRate !== d.sampleRate) {
      this.chunker?.cut();
      this.chunker = new Chunker(d.sampleRate, (start, pcm) => this.queueChunk(start, pcm));
    }
    this.chunker.push(ts, mixDown(readChannels(d)));
  }

  private queueChunk(start: number, pcm: Int16Array): void {
    if (!pcm.length || start < 0 || this.holding || !this.link) return;
    const list = this.anchors.get(this.epoch) ?? [];
    const end = start + pcm.length;
    const near = list.filter((a) => a.f >= start - 4 * SAMPLE_RATE && a.f <= end + SAMPLE_RATE);
    this.link.push(this.epoch, 'c', start, pcm, near.slice(-60));
  }

  private closeReader(): void {
    this.chunker?.cut();
    const r = this.reader;
    const t = this.track;
    this.reader = null;
    this.track = null;
    void r?.cancel().catch(() => undefined);
    t?.stop();
  }

  // 换了声音来源时旧轨道仍显示在用却已无声，两条一起接时浏览器只取旧的（2026-10-11 真实网站冒烟发现）：见 refreshStream
  private watchStream(): void {
    const stream = this.stream;
    stream.addEventListener('addtrack', () => stream === this.stream && this.connectSource());
  }

  private async refreshStream(): Promise<void> {
    if (this.stopped) return;
    let fresh: MediaStream;
    try {
      fresh = (this.video as HTMLVideoElement & { captureStream(): MediaStream }).captureStream();
    } catch {
      return;
    }
    await waitTrack(fresh, TRACK_WAIT_MS);
    if (this.stopped) return;
    this.closeReader();
    this.offsetUs = Infinity;
    this.clockUs = -1;
    this.stream = fresh;
    this.connectSource();
    this.watchStream();
    this.newEpoch();
  }

  private shouldCollect(): boolean {
    const v = this.video;
    return collecting({ stopped: this.stopped, holding: this.holding, srcChanged: this.srcChanged, refreshing: this.refreshing, paused: v.paused, ended: v.ended, seeking: v.seeking, readyState: v.readyState, rate: v.playbackRate, ad: this.deps.isAd(), hasReader: !!this.reader, liveOn: this.liveOn, offVideo: this.deps.offVideo() });
  }

  private tick(): void {
    if (this.stopped) return;
    if (this.srcChanged && this.video.readyState >= 2 && !this.refreshing) {
      this.srcChanged = false;
      this.refreshing = true;
      void this.refreshStream().finally(() => (this.refreshing = false));
    }
    const ad = this.deps.isAd();
    if (ad !== this.lastAd) {
      this.lastAd = ad;
      this.newEpoch();
    }
    const on = this.shouldCollect();
    if (on !== this.active) {
      this.active = on;
      if (!on) this.chunker?.cut();
      this.emit();
    } else if (this.live.net !== this.emitted) this.emit();
    if (on) this.anchor();
    this.position();
  }

  private position(): void {
    const v = this.video;
    if (!this.link || this.prefetching || !Number.isFinite(v.currentTime) || performance.now() - this.posSent < POS_MS) return;
    this.posSent = performance.now();
    this.link.position(Math.round(v.currentTime * 1000), this.waiting);
  }

  private anchor(): void {
    if (!Number.isFinite(this.offsetUs)) return; // 还没读到声音
    const v = this.video;
    const r = v.playbackRate || 1;
    const a: Anchor = { f: Math.round(((performance.now() * 1000 - this.offsetUs) * SAMPLE_RATE) / 1e6 - (LIVE_SHIFT_MS * SAMPLE_RATE) / 1000 / r), m: Math.round(v.currentTime * 1000), r };
    const list = this.anchors.get(this.epoch) ?? [];
    list.push(a);
    if (list.length > 600) list.splice(0, list.length - 600);
    this.anchors.set(this.epoch, list);
  }

  private newEpoch(): void {
    if (this.stopped) return;
    this.chunker?.cut();
    this.epoch = this.alloc();
    this.active = false;
    // 保留最近几段的时间点：连续换段时，处理器手上旧段的最后一包仍要用到（独立审查 B5）
    for (const k of this.anchors.keys()) if (k < this.epoch - 4) this.anchors.delete(k);
    this.tick();
    this.emit();
  }

  beatNow(prefetchFailure?: string, waiting = false): void {
    this.waiting = waiting;
    this.posSent = 0; // 等字幕的变化立即告诉切段器
    this.position();
    this.beat(prefetchFailure, waiting);
  }

  private beat(prefetchFailure?: string, waiting = false): void {
    if (this.stopped || !this.jobId || this.prefetching) return; // 独立审查一般 8
    const v = this.video;
    if (Number.isFinite(v.currentTime)) this.deps.beat(this.jobId, Math.round(v.currentTime * 1000), v.playbackRate || 1, Date.now(), prefetchFailure, waiting);
  }

  private emitted: LiveState['net'] = 'ok';

  private emit(): void {
    const s = this.live;
    this.emitted = s.net;
    this.deps.onState(s);
  }

  private onSegment(body: SegmentBody): void {
    if (this.holding || this.deps.offVideo()) return; // C5，ISS-174
    const over = this.outbox.push(body, ((body.end_frame - body.start_frame) * 1000) / SAMPLE_RATE);
    if (over) {
      this.outbox.drop();
      this.gapUntil = Date.now() + GAP_NOTE_MS;
      this.newEpoch();
    }
    void this.pump();
  }

  private onLost(ms: number): void {
    if (this.stopped) return;
    this.outbox.addGap(ms);
    this.gapUntil = Date.now() + GAP_NOTE_MS;
    this.newEpoch();
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      for (;;) {
        const body = this.outbox.peek();
        if (!body || !this.jobId) break;
        const r = await this.deps.send(this.jobId, body).catch((): SendResult => ({ ok: false, retry: true }));
        if (r.ok) {
          this.invalidRun = 0;
          this.outbox.shift();
          if (r.format) this.link?.setFormat(r.format);
          if (this.net !== 'ok') {
            this.net = 'ok';
            this.emit();
          }
          continue;
        }
        if (!r.retry && r.code === 'request.invalid') this.invalidRun++;
        const act = afterSendFailure(r, this.invalidRun);
        if (act === 'retry') {
          if (this.net !== 'retrying') {
            this.net = 'retrying';
            this.emit();
          }
          if (this.stopped && this.outbox.size === 0) break;
          // 停止后的最后 3 秒照旧每 1 秒再试，等待中途停止也最多 1 秒回到这个节奏（PLAN-029-v1 Q1）
          const until = Date.now() + (this.stopped ? RETRY_MS : retryWaitMs(r));
          do await new Promise((res) => setTimeout(res, Math.min(RETRY_MS, until - Date.now())));
          while (!this.stopped && Date.now() < until);
          if (this.stopped && Date.now() > this.flushDeadline) break;
          continue;
        }
        if (act === 'skip') {
          this.outbox.shift();
          this.newEpoch();
          continue;
        }
        this.outbox.drop();
        if (act === 'hold') this.hold(true);
        else void this.stop('error', act === 'stop');
        break;
      }
    } finally {
      this.pumping = false;
    }
  }

  /** 预读用副本：重新取录音流会结束边看边录正在用的那条 */
  cloneTrack(): MediaStreamTrack | null {
    return this.stream.getAudioTracks().at(-1)?.clone() ?? null;
  }

  /** 三种来源共用一个计数：后端要求同一段只有一种来源 */
  alloc(): number {
    this.lastEpoch = Math.max(this.lastEpoch, this.epoch) + 1;
    return this.lastEpoch;
  }

  setLive(on: boolean): void {
    if (this.liveOn === on) return;
    this.liveOn = on;
    if (on) this.newEpoch();
    else this.tick();
    this.emit();
  }

  get liveEnabled(): boolean {
    return this.liveOn;
  }

  pushAhead(source: 'a' | 'b', epoch: number, start: number, pcm: Int16Array): void {
    if (this.stopped || this.holding || !pcm.length || this.deps.offVideo() || !this.link) return; // C5，ISS-174
    this.link.push(epoch, source, start, pcm, [{ f: start, m: Math.round((start * 1000) / SAMPLE_RATE), r: 1 }]);
  }

  private hold(on: boolean): void {
    if (this.holding === on) return;
    this.holding = on;
    if (!on) this.newEpoch();
    this.tick();
  }

  setJobStatus(status: string): void {
    if (this.stopped) return;
    const act = jobStatusAction(status);
    if (act === 'hold') this.hold(true);
    else if (act === 'resume') this.hold(false);
    else void this.stop('error', false);
  }

  async stop(reason: EndReason, notify = true): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    for (const [target, ev, fn] of this.listeners) target.removeEventListener(ev, fn);
    this.active = false;
    this.chunker?.cut();
    this.emit();
    if (notify && this.jobId) {
      this.flushDeadline = Date.now() + FINAL_FLUSH_MS;
      await this.link?.end(FINAL_FLUSH_MS);
      await this.pump();
      while (this.pumping && Date.now() < this.flushDeadline) await new Promise((r) => setTimeout(r, 100));
      this.deps.end(this.jobId, reason);
    }
    this.link?.close();
    this.closeReader();
  }

  get isStopped(): boolean {
    return this.stopped;
  }
}
