/**
 * 说明书：docs/reference/modules.md 3.4（来源 B）（改这里时同步更新）。动作由 S1 验证（D2、D6）；按浏览器给的采样率录
 * （S1：16 kHz 在 8 倍以上明显变差）；录音延迟会被倍速放大（S1），所以取多块的中位数定基准。
 */
import { readChannels } from './capture';
import { Chunker, mixDown, SAMPLE_RATE } from './model';
import type { AheadSink } from './ahead';

declare class MediaStreamTrackProcessor {
  constructor(init: { track: MediaStreamTrack });
  readonly readable: ReadableStream<AudioData>;
}

export const SPEED = 8;
export const EXTRA_MS = 1000;
/**
 * ISS-182，PLAN-024-v1 Q2：快放到视频真正的结尾会让 X 播放器记成“已播完”，之后接着播时被立即暂停（2026-11-05 用户 Chrome 实测）。
 * 8 倍速下每 50 毫秒检查一次，最多多播约 0.4 秒（审查中-2）；片尾这不到 1 秒不预读（用户选接受可能没有字幕，修订 1）。
 */
export const END_GUARD_MS = 1000;

export function prefetchEndMs(durationMs: number, toMs: number): number {
  return Math.min(durationMs - END_GUARD_MS, toMs + EXTRA_MS);
}
/**
 * 本机校准（2026-10-12，tests/real/b_align，逐段互相关）：取 −40 时预读声音整体晚 373 毫秒（视频时间，36 段一致），
 * 还差 373 ÷ 8 ≈ 47，取 −87。负值表示播放位置比实际出声的位置落后。真实网站冒烟时再核对。
 */
export const LATENCY_MS = -87;
/**
 * 上面校准时的声音输出延迟（2026-10-13 本机 MacBook Air 扬声器，docs/m2/M2.9/iss062-speaker*）。录到的是送往输出之前的声音，
 * 播放位置按“听到的时刻”走；蓝牙耳机等输出延迟大的设备上，8 倍速放大后会被标早约 1 秒（ISS-062，M2.9 本机 AirPods 0.168 秒）。
 */
export const OUTPUT_LATENCY_REF_MS = 32;

/** 打开过声音处理对象后，浏览器声音时序会变：M2.9 本机对照实测预读声音整体再晚约 18 毫秒，取 15 */
export const READ_SHIFT_MS = 15;

export function latencyFor(outputMs: number | null): number {
  return outputMs == null ? LATENCY_MS : LATENCY_MS + READ_SHIFT_MS - (outputMs - OUTPUT_LATENCY_REF_MS);
}

/**
 * ISS-062。不在预读前临时打开：M2.9 实测要多等约 0.6 秒，这段时间里你的操作会被忽略；打开过后声音时序会变（READ_SHIFT_MS），
 * 一直开着则整个任务期间都是同一种状态。
 */
export class OutputLatencyProbe {
  private ctx: AudioContext | null = null;

  constructor() {
    try {
      const Ctx = (globalThis as { AudioContext?: typeof AudioContext }).AudioContext;
      if (!Ctx) return;
      const c = new Ctx();
      const mute = c.createGain();
      mute.gain.value = 0;
      const src = c.createConstantSource();
      src.connect(mute).connect(c.destination);
      src.start();
      void c.resume().catch(() => undefined);
      this.ctx = c;
    } catch {
      this.ctx = null;
    }
  }

  current(): number | null {
    const c = this.ctx;
    if (!c) return null;
    if (c.state !== 'running') {
      if (c.state === 'suspended') void c.resume().catch(() => undefined);
      return null;
    }
    const o = c.outputLatency;
    return Number.isFinite(o) && o > 0 && o < 1 ? Math.round(o * 1000) : null;
  }

  close(): void {
    const c = this.ctx;
    this.ctx = null;
    if (c) void c.close().catch(() => undefined);
  }
}
const TIMEOUT_FACTOR = 3;
const USER_SEEK_WAIT_MS = 400;
const OVERLAP_MAX = 10 * SAMPLE_RATE;
const SEEK_WAIT_MS = 8000;
const TAIL_KEEP_MS = 200;

/** moved：留在你拖到的位置（用户 2026-10-12 选） */
export type PrefetchResult = 'ok' | 'aborted' | 'moved' | 'timeout' | 'error';

export interface Block {
  mediaNowUs: number;
  frames: number;
  sampleRate: number;
  mono: Float32Array;
}

export function placeBlocks(blocks: Block[], speed = SPEED, latencyMs = LATENCY_MS): number[] {
  if (!blocks.length) return [];
  const cum: number[] = [];
  let acc = 0;
  for (const b of blocks) {
    cum.push(acc);
    acc += (b.frames / b.sampleRate) * 1e6 * speed;
  }
  const est = blocks.map((b, i) => b.mediaNowUs - latencyMs * 1000 * speed - cum[i] - (b.frames / b.sampleRate) * 1e6 * speed);
  const base = [...est].sort((a, b) => a - b)[est.length >> 1];
  return cum.map((c) => base + c);
}

export class Joiner {
  private lastEnd = -1;
  private epoch = -1;

  constructor(private sink: AheadSink) {}

  push(start: number, pcm: Int16Array): void {
    if (this.lastEnd >= 0 && start < this.lastEnd && this.lastEnd - start <= OVERLAP_MAX) {
      const cut = this.lastEnd - start;
      if (cut >= pcm.length) return;
      pcm = pcm.subarray(cut);
      start = this.lastEnd;
    }
    if (start !== this.lastEnd) this.epoch = this.sink.alloc();
    this.lastEnd = start + pcm.length;
    this.sink.pushAhead('b', this.epoch, start, pcm.slice());
  }

  reset(): void {
    this.lastEnd = -1;
  }
}

interface Saved {
  pos: number;
  muted: boolean;
  volume: number;
  rate: number;
  pitch: boolean;
}

function once(v: HTMLVideoElement, ev: string, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      v.removeEventListener(ev, on);
      resolve(false);
    }, ms);
    const on = () => {
      clearTimeout(t);
      resolve(true);
    };
    v.addEventListener(ev, on, { once: true });
  });
}

export class Prefetcher {
  busy = false;
  failures = 0;
  srcChanged = false;
  /** ISS-053 */
  lastReason: 'timeout' | 'page_interrupted' | 'seek_back' | 'no_track' | 'error' | null = null;
  lastOutputLatencyMs: number | null = null;
  private probe = new OutputLatencyProbe();
  private abortFlag = false;
  private byUser = false;
  private userAt = 0;
  readonly joiner: Joiner;

  constructor(
    private video: HTMLVideoElement,
    private sink: AheadSink & { cloneTrack(): MediaStreamTrack | null; prefetching?: boolean },
    private isAd: () => boolean,
    private speed = SPEED,
    /** PLAN-004-v3-S2b-cover */
    private cover?: { show(): void; hide(): void },
  ) {
    this.joiner = new Joiner(sink);
    this.trackOf = () => sink.cloneTrack();
  }

  private trackOf: () => MediaStreamTrack | null;

  static available(v: HTMLVideoElement): boolean {
    return typeof (v as HTMLVideoElement & { captureStream?: unknown }).captureStream === 'function' && typeof (globalThis as { MediaStreamTrackProcessor?: unknown }).MediaStreamTrackProcessor === 'function' && 'preservesPitch' in v;
  }

  abort(): void {
    this.abortFlag = true;
    this.byUser = true;
  }

  dispose(): void {
    this.abort();
    this.probe.close();
  }

  async run(fromMs: number, toMs: number): Promise<PrefetchResult> {
    this.lastReason = null;
    if (this.busy) return 'error';
    const v = this.video;
    if (this.isAd() || document.hidden || !Number.isFinite(v.duration) || toMs <= fromMs) return 'error';
    this.busy = true;
    this.lastReason = null;
    this.sink.prefetching = true; // 预读快速播到片尾时的“播完”不算真的播完
    this.abortFlag = false;
    this.byUser = false;
    const saved: Saved = { pos: v.currentTime, muted: v.muted, volume: v.volume, rate: v.playbackRate, pitch: v.preservesPitch };
    // 同一个视频元素换片（YouTube 常见）：不跳回、不替新视频播放，立即撤下盖板（盖板独立审查一般 4）
    const savedSrc = v.currentSrc;
    this.srcChanged = false;
    const onEmptied = () => {
      this.srcChanged = true;
      this.abortFlag = true;
    };
    const start = Math.max(0, fromMs - EXTRA_MS) / 1000;
    const end = prefetchEndMs(v.duration * 1000, toMs) / 1000;
    const blocks: Block[] = [];
    let reader: ReadableStreamDefaultReader<AudioData> | null = null;
    let track: MediaStreamTrack | null = null;
    let ours = true;
    const userAct = () => {
      this.abortFlag = true;
      this.byUser = true;
      this.userAt = Date.now();
    };
    // 视频事件不是插件自己引起的：紧跟在你的操作之后算你的，否则是网页自己做的
    const other = () => {
      this.abortFlag = true;
      if (Date.now() - this.userAt < 1000) this.byUser = true;
    };
    let userSeek = false;
    const onSeek = () => {
      if (ours) return;
      other();
      if (this.byUser) userSeek = true;
    };
    const onRate = () => !ours && v.playbackRate !== this.speed && other();
    const onPause = () => !ours && !v.ended && v.currentTime < end - 0.05 && other();
    window.addEventListener('pointerdown', userAct, true);
    window.addEventListener('keydown', userAct, true);
    v.addEventListener('seeking', onSeek);
    v.addEventListener('ratechange', onRate);
    v.addEventListener('pause', onPause);
    v.addEventListener('emptied', onEmptied);
    let result: PrefetchResult = 'ok';
    try {
      v.pause();
      this.cover?.show(); // 先盖住再快放、跳转：你看不到快进和跳回
      v.muted = true;
      v.preservesPitch = false;
      v.playbackRate = this.speed;
      v.currentTime = start;
      if (!(await once(v, 'seeked', SEEK_WAIT_MS))) {
        this.lastReason = 'timeout';
        return (result = 'timeout');
      }
      const deadline = Date.now() + ((end - start) * 1000 * TIMEOUT_FACTOR) / this.speed + 2000;
      await v.play();
      ours = false;
      // 开始播放之后才开始读声音：之前排队的旧声音块会被算进累计时长，使整段时间前移（2026-10-12 校准发现约 0.37 秒）
      track = this.trackOf(); // 复用边看边录的录音流（重新取会结束它正在用的轨道）
      if (!track) {
        this.lastReason = 'no_track';
        return (result = 'error');
      }
      reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
      const r = reader;
      let playing = false;
      const reading = (async () => {
        for (;;) {
          const { value: d, done } = await r.read();
          if (done || !d) break;
          try {
            if (playing && !v.paused) blocks.push({ mediaNowUs: v.currentTime * 1e6, frames: d.numberOfFrames, sampleRate: d.sampleRate, mono: mixDown(readChannels(d)).slice() });
          } finally {
            d.close();
          }
        }
      })().catch(() => undefined);
      playing = true;
      while (!this.abortFlag && !v.ended && v.currentTime < end) {
        if (Date.now() > deadline) {
          result = 'timeout';
          break;
        }
        if (this.isAd()) {
          result = 'error';
          break;
        }
        if (v.playbackRate !== this.speed) {
          other(); // 倍速被改回（网页在插件改倍速的同一时刻改回时，事件会被当成插件自己的）
          break;
        }
        await new Promise((res) => setTimeout(res, 50));
      }
      if (this.abortFlag) result = this.byUser ? 'aborted' : 'error';
      if (this.srcChanged) this.byUser = false;
      if (this.abortFlag && !this.byUser) this.lastReason = 'page_interrupted';
      else if (result === 'timeout') this.lastReason = 'timeout';
      ours = true;
      playing = false;
      v.pause();
      void r.cancel().catch(() => undefined);
      await reading;
    } catch {
      result = 'error';
    } finally {
      // 你点了一下：拖动进度条时跳转可能稍后才到，等一下再决定是否回到原处
      if (this.byUser && !userSeek) await new Promise((res) => setTimeout(res, USER_SEEK_WAIT_MS));
      ours = true;
      window.removeEventListener('pointerdown', userAct, true);
      window.removeEventListener('keydown', userAct, true);
      v.removeEventListener('seeking', onSeek);
      v.removeEventListener('ratechange', onRate);
      v.removeEventListener('pause', onPause);
      v.removeEventListener('emptied', onEmptied);
      track?.stop();
      if (v.currentSrc !== savedSrc) this.srcChanged = true;
      if (this.srcChanged) this.cover?.hide();
      try {
        v.pause();
        v.playbackRate = saved.rate;
        v.preservesPitch = saved.pitch;
        if (!userSeek && !this.srcChanged && Math.abs(v.currentTime - saved.pos) > 0.01) {
          v.currentTime = saved.pos;
          await once(v, 'seeked', SEEK_WAIT_MS);
          if (Math.abs(v.currentTime - saved.pos) > 0.5) {
            v.currentTime = saved.pos; // 独立审查一般 10
            await once(v, 'seeked', SEEK_WAIT_MS);
            if (Math.abs(v.currentTime - saved.pos) > 0.5) {
              result = 'error';
              this.lastReason = 'seek_back';
            }
          }
        }
        v.muted = saved.muted;
        v.volume = saved.volume;
      } catch {
        result = 'error';
      }
      this.cover?.hide();
      this.sink.prefetching = false;
      this.busy = false;
    }
    if (result === 'aborted' && userSeek) return 'moved';
    if (result !== 'ok' || !blocks.length) {
      if (result !== 'aborted' && !this.srcChanged) this.failures++;
      return result === 'ok' ? 'error' : result;
    }
    this.failures = 0;
    // 末尾多取的 1 秒质量较弱（本机等长重测：最后约 0.3 秒的词会丢）
    const last = toMs >= v.duration * 1000 - 500;
    this.lastOutputLatencyMs = this.probe.current();
    this.upload(blocks, last ? Infinity : toMs + TAIL_KEEP_MS, latencyFor(this.lastOutputLatencyMs));
    return 'ok';
  }

  private upload(blocks: Block[], untilMs: number, latencyMs: number): void {
    const starts = placeBlocks(blocks, this.speed, latencyMs);
    const limit = untilMs * (SAMPLE_RATE / 1000);
    const chunker = new Chunker(
      blocks[0].sampleRate,
      (s, pcm) => {
        const part = s + pcm.length > limit ? pcm.subarray(0, Math.max(0, Math.floor(limit - s))) : pcm;
        if (part.length) this.joiner.push(s, part);
      },
      SAMPLE_RATE,
      this.speed,
    );
    blocks.forEach((b, i) => {
      if (b.sampleRate !== chunker.inRate || starts[i] < 0) return;
      chunker.push(starts[i] / this.speed, b.mono); // Chunker 按“时间 × 倍速”算帧号：传入视频时间 ÷ 倍速
    });
    chunker.flush();
  }
}
