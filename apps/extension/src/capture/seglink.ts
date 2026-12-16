/**
 * 说明书：docs/reference/modules.md 3.6（改这里时同步更新）。隐藏页面被浏览器关掉时连接方收不到断开（独立审查 H2，测试浏览器实测），
 * 只能按“回声”判断；按事件判断、不用定时器（后台标签页、隐藏页面的定时器会被浏览器放慢）。
 */
import { SEG_PORT, type Anchor, type FromSeg, type SegmentBody, type ToSeg } from '../segment/protocol';
import type { AudioRules } from '../segment/rules';
import type { Source } from '../segment/segmenter';
import { SAMPLE_RATE, toBase64 } from './model';

export interface PortLike {
  postMessage(m: ToSeg): void;
  disconnect(): void;
  onMessage: { addListener(fn: (m: FromSeg) => void): void };
  onDisconnect: { addListener(fn: () => void): void };
}

export interface SegLinkDeps {
  connect(name: string): PortLike;
  ensure(): Promise<void>;
  now?: () => number;
}

/** 正常几毫秒内就有回声；留足语音检测忙时的余量 */
export const ACK_TIMEOUT_MS = 8000;

export class SegLink {
  private port: PortLike | null = null;
  private ready: Promise<void> | null = null;
  private pending = 0;
  private seq = 0;
  private ending: { resolve: () => void } | null = null;
  // 近似：最近一次回声后送出的第一块
  private unacked = 0;
  private unackedSince: number | null = null;

  constructor(
    private jobId: string,
    private rules: AudioRules,
    private onSeg: (b: SegmentBody) => void,
    private onLost: (ms: number) => void,
    private deps: SegLinkDeps,
  ) {}

  private open(): Promise<void> {
    this.ready ??= (async () => {
      if (!this.port) {
        await this.deps.ensure();
        const port = this.deps.connect(`${SEG_PORT}${this.jobId}`);
        this.port = port;
        port.onMessage.addListener((m) => {
          if (this.port !== port) return;
          if (m.type === 'got') {
            this.unacked = Math.max(0, this.unacked - 1);
            this.unackedSince = this.unacked ? this.now() : null;
          } else if (m.type === 'seg') {
            this.pending = Math.max(0, this.pending - (m.body.end_frame - m.body.start_frame));
            this.seq = Math.max(this.seq, m.body.seq + 1);
            this.onSeg(m.body);
          } else if (m.type === 'ended') this.ending?.resolve();
        });
        port.onDisconnect.addListener(() => {
          if (this.port === port) this.lost();
        });
        port.postMessage({ type: 'rules', rules: this.rules, seq: this.seq });
      }
    })().catch((e) => {
      this.ready = null;
      throw e;
    });
    return this.ready;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private lost(): void {
    const port = this.port;
    this.port = null;
    this.ready = null;
    this.unacked = 0;
    this.unackedSince = null;
    const lost = this.pending;
    this.pending = 0;
    this.ending?.resolve();
    port?.disconnect();
    if (lost > 0) this.onLost((lost * 1000) / SAMPLE_RATE);
  }

  private send(m: ToSeg, onFail?: () => void): void {
    void this.open()
      .then(() => {
        if (!this.port) throw new Error('no port');
        this.port.postMessage(m);
        if (m.type === 'pcm') {
          this.unacked++;
          this.unackedSince ??= this.now();
        }
      })
      .catch(() => onFail?.());
  }

  push(epoch: number, source: Source, start: number, pcm: Int16Array, anchors: Anchor[]): void {
    if (this.port && this.unackedSince !== null && this.now() - this.unackedSince > ACK_TIMEOUT_MS) this.lost();
    this.pending += pcm.length;
    this.send({ type: 'pcm', epoch, source, start, pcm: toBase64(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength)), anchors }, () => {
      // 独立审查 M1
      this.pending = Math.max(0, this.pending - pcm.length);
      this.onLost((pcm.length * 1000) / SAMPLE_RATE);
    });
  }

  // 开头的位置（0）也要送：切段器知道播放位置，提前拿到的声音才按位置切尾巴（同原后端：建任务时就有位置）
  position(ms: number, waiting: boolean): void {
    this.send({ type: 'pos', ms, waiting });
  }

  setFormat(format: 'opus' | 'wav'): void {
    if (this.rules.format === format) return;
    this.rules = { ...this.rules, format };
    this.send({ type: 'format', format });
  }

  get format(): string {
    return this.rules.format;
  }

  async end(timeoutMs: number): Promise<void> {
    if (!this.port && !this.ready) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      this.ending = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
      };
      this.send({ type: 'end' });
    });
    this.close();
  }

  close(): void {
    const p = this.port;
    this.port = null;
    this.ready = null;
    p?.disconnect();
  }
}
