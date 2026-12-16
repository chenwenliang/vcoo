/** 说明书：docs/reference/modules.md 3.4（改这里时同步更新）。 */
import { offVideo } from '../overlay/model';
import type { SegmentBody } from '../segment/protocol';

export const SAMPLE_RATE = 16_000;
export const BUFFER_LIMIT_MS = 30_000;
export const ANCHOR_MS = 100;
/** 暂停时也让后端知道插件还在（后端 5 分钟收不到消息才算插件已不在） */
export const BEAT_MS = 30_000;

/** at：读位置那一刻的时间，插件后台用它作新旧标记（C4，R-P2-21） */
export interface BeatReport {
  type: 'vco.audio.beat';
  jobId: string;
  positionMs: number;
  rate: number;
  at: number;
  prefetchFailure?: string;
  waiting?: boolean;
}

// 不把新视频的位置报给这个任务（C4，R-P2-20）
export function beatReport(b: Omit<BeatReport, 'type'>, pageKey: string | null, captureKey: string | null): BeatReport | null {
  if (offVideo(pageKey, captureKey)) return null;
  const { prefetchFailure, waiting, ...rest } = b;
  return { type: 'vco.audio.beat', ...rest, ...(prefetchFailure ? { prefetchFailure } : {}), ...(waiting ? { waiting: true } : {}) };
}

// 停止录音与不再收集、不再上传用同一个判断（C5，ISS-174；审查低-5）
export function leftVideo(pageKey: string | null, captureKey: string): boolean {
  return pageKey !== captureKey;
}

export function beatEpoch(at: unknown, now: number): number {
  return typeof at === 'number' && Number.isFinite(at) && at > 0 && at <= now ? Math.round(at) : now;
}

export interface Anchor {
  f: number;
  m: number;
  r: number;
}

export type Source = 'a' | 'b' | 'c';

export type ChunkBody = SegmentBody & { gap_ms: number };

export interface Queued {
  body: SegmentBody;
  ms: number;
}

// 提前拿到的声音一下子就有几十秒，不算积压
const counts = (q: Queued) => q.body.source === 'c';

export class Outbox {
  private items: Queued[] = [];
  private gap = 0;

  get queuedMs(): number {
    return this.items.reduce((a, b) => a + (counts(b) ? b.ms : 0), 0);
  }

  get size(): number {
    return this.items.length;
  }

  push(body: SegmentBody, ms: number): boolean {
    this.items.push({ body, ms });
    return this.queuedMs > BUFFER_LIMIT_MS;
  }

  addGap(ms: number): void {
    this.gap += Math.round(ms);
  }

  peek(): ChunkBody | null {
    const q = this.items[0];
    return q ? { ...q.body, gap_ms: this.gap } : null;
  }

  shift(): void {
    if (this.items.shift()) this.gap = 0;
  }

  drop(): number {
    const ms = this.items.reduce((a, b) => a + b.ms, 0);
    this.gap += Math.round(ms);
    this.items = [];
    return ms;
  }
}

export function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** 降采样时防止混叠 */
const TAPS = 31;

export class Resampler {
  private readonly step: number;
  private readonly taps: Float32Array | null;
  private hist: Float32Array;
  private pos = 1;
  private last = 0;

  constructor(
    readonly inRate: number,
    readonly outRate: number,
  ) {
    this.step = inRate / outRate;
    this.taps = outRate < inRate ? lowpass(0.45 * (outRate / inRate)) : null;
    this.hist = new Float32Array(this.taps ? TAPS - 1 : 0);
  }

  reset(): void {
    this.hist.fill(0);
    this.pos = 1;
    this.last = 0;
  }

  push(x: Float32Array): Float32Array {
    if (!x.length) return new Float32Array(0);
    let y = x;
    if (this.taps) {
      const ext = new Float32Array(this.hist.length + x.length);
      ext.set(this.hist);
      ext.set(x, this.hist.length);
      y = new Float32Array(x.length);
      const t = this.taps;
      for (let i = 0; i < x.length; i++) {
        let s = 0;
        for (let k = 0; k < t.length; k++) s += t[k] * ext[i + k];
        y[i] = s;
      }
      this.hist = ext.slice(ext.length - this.hist.length);
    }
    // z[0] = 上一块最后一个样本，z[j] = y[j - 1]；在 z 上按步长取点
    const out = new Float32Array(Math.ceil((y.length - this.pos) / this.step) + 1);
    let n = 0;
    let p = this.pos;
    while (p < y.length) {
      const i = Math.floor(p);
      const fr = p - i;
      const a = i === 0 ? this.last : y[i - 1];
      const b = y[i];
      out[n++] = a + (b - a) * fr;
      p += this.step;
    }
    this.pos = p - y.length;
    this.last = y[y.length - 1];
    return out.subarray(0, n);
  }
}

function lowpass(fc: number): Float32Array {
  const m = (TAPS - 1) / 2;
  const h = new Float32Array(TAPS);
  let sum = 0;
  for (let k = 0; k < TAPS; k++) {
    const x = k - m;
    const sinc = x === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * x) / (Math.PI * x);
    const w = 0.54 - 0.46 * Math.cos((2 * Math.PI * k) / (TAPS - 1));
    h[k] = sinc * w;
    sum += h[k];
  }
  for (let k = 0; k < TAPS; k++) h[k] /= sum;
  return h;
}

const JITTER_S = 0.02;

// speed：快放时录下的声音按 1 / speed 还原成原速（不保持音调时这样还原即为原声）
export class Chunker {
  private rs: Resampler;
  private buf: Int16Array;
  private n = 0;
  private start = -1;
  private next = -1;

  constructor(
    readonly inRate: number,
    private emit: (start: number, pcm: Int16Array) => void,
    readonly outRate = SAMPLE_RATE,
    readonly speed = 1,
  ) {
    this.rs = new Resampler(inRate / speed, outRate);
    this.buf = new Int16Array(outRate);
  }

  push(tsUs: number, mono: Float32Array): number {
    const f = Math.round((tsUs * this.outRate * this.speed) / 1e6); // 快速播放时 1 秒录音 = speed 秒原声
    if (this.next < 0 || Math.abs(f - this.next) > this.outRate * JITTER_S) {
      this.flush();
      this.rs.reset();
      this.next = f;
    }
    const at = this.next;
    const out = this.rs.push(mono);
    for (let i = 0; i < out.length; i++) {
      if (this.start < 0) this.start = this.next;
      this.buf[this.n++] = Math.max(-1, Math.min(1, out[i])) * 32767;
      this.next++;
      if (this.n === this.buf.length) this.flush();
    }
    return at;
  }

  flush(): void {
    if (this.n > 0) this.emit(this.start, this.buf.slice(0, this.n));
    this.n = 0;
    this.start = -1;
  }

  cut(): void {
    this.flush();
    this.next = -1;
  }
}

export function mixDown(channels: Float32Array[]): Float32Array {
  if (channels.length === 1) return channels[0];
  const n = channels[0].length;
  const out = new Float32Array(n);
  for (const ch of channels) for (let i = 0; i < n; i++) out[i] += ch[i];
  for (let i = 0; i < n; i++) out[i] /= channels.length;
  return out;
}
