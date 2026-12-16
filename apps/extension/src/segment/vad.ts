/** 说明书：docs/reference/modules.md 3.6（改这里时同步更新）。与原后端 worker/vad.py 同样的算法；计算组件由调用者传入。 */
import { CONTEXT, FRAME, SAMPLE_RATE } from './rules';

export interface OrtLike {
  Tensor: new (type: string, data: Float32Array | BigInt64Array, dims: number[]) => unknown;
}
export interface OrtSession {
  run(feeds: Record<string, unknown>): Promise<Record<string, { data: ArrayLike<number> }>>;
}

export class VadStream {
  private state = new Float32Array(2 * 128);
  private ctx = new Float32Array(CONTEXT);
  private pending = new Float32Array(0);
  private readonly sr: unknown;
  /** 累计计算用时（毫秒），用于实测用户电脑的 CPU */
  computeMs = 0;

  constructor(
    private ort: OrtLike,
    private session: OrtSession,
  ) {
    this.sr = new ort.Tensor('int64', BigInt64Array.from([BigInt(SAMPLE_RATE)]), []);
  }

  async push(pcm: Int16Array): Promise<number[]> {
    const t0 = performance.now();
    const x = new Float32Array(this.pending.length + pcm.length);
    x.set(this.pending);
    for (let i = 0; i < pcm.length; i++) x[this.pending.length + i] = pcm[i] / 32768;
    const out: number[] = [];
    let i = 0;
    for (; i + FRAME <= x.length; i += FRAME) {
      const chunk = new Float32Array(CONTEXT + FRAME);
      chunk.set(this.ctx);
      chunk.set(x.subarray(i, i + FRAME), CONTEXT);
      const r = await this.session.run({
        input: new this.ort.Tensor('float32', chunk, [1, CONTEXT + FRAME]),
        state: new this.ort.Tensor('float32', this.state, [2, 1, 128]),
        sr: this.sr,
      });
      out.push(r.output.data[0]);
      this.state = Float32Array.from(r.stateN.data);
      this.ctx = x.slice(i + FRAME - CONTEXT, i + FRAME);
    }
    this.pending = x.slice(i);
    this.computeMs += performance.now() - t0;
    return out;
  }
}
