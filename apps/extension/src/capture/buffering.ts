/** 说明书：docs/reference/modules.md 3.5（改这里时同步更新）。S2b 3.4（用户提议）。数字为配置项，真实测试后如需调整先告诉用户。 */
import { Ranges } from './ahead';

export const BUFFER = {
  aheadMs: 6000,
  catchMs: 500,
  maxWaitMs: 15_000,
  slowCooldownMs: 60_000,
  userCooldownMs: 30_000,
  slowNoteMs: 8000,
};

export interface GateInput {
  now: number;
  t: number;
  playing: boolean;
  durationMs: number;
  enabled: boolean;
}

export type GateAction = 'pause' | 'play' | null;

export class BufferGate {
  autoPaused = false;
  fresh = true;
  slowNoteUntil = 0;
  readonly prepared = new Ranges();
  private waitSince = 0;
  private cooldownUntil = 0;

  /** endGuardMs：ISS-182；有字幕视频不预读，用 0（PLAN-024-v1 修订 2，复核低-1） */
  constructor(private readonly endGuardMs = 0) {}

  addPrepared(from: number | null, until: number | null): void {
    if (from == null || until == null || until < from) return;
    this.prepared.add(from, until);
  }

  readyUntil(t: number): number | null {
    return this.prepared.until(t);
  }

  seeked(): void {
    this.fresh = true;
  }

  userPlayed(now: number): void {
    if (!this.autoPaused) return;
    this.autoPaused = false;
    this.fresh = false;
    this.cooldownUntil = now + BUFFER.userCooldownMs;
  }

  userActed(now: number): void {
    this.autoPaused = false;
    this.fresh = true;
    this.cooldownUntil = now + BUFFER.userCooldownMs;
  }

  holdAfterPrefetch(now: number): void {
    this.autoPaused = true;
    this.fresh = true;
    this.waitSince = now;
  }

  step(i: GateInput): GateAction {
    const ready = this.readyUntil(i.t);
    // 预读准备不到片尾留白之后（PLAN-024-v1 修订 2，审查中-1）
    const left = i.durationMs > 0 ? i.durationMs - this.endGuardMs - i.t : Infinity;
    if (!i.enabled) {
      if (!this.autoPaused) return null;
      this.autoPaused = false;
      return 'play';
    }
    if (this.autoPaused) {
      if ((ready != null && ready >= i.t + Math.min(BUFFER.aheadMs, left - 300)) || left <= 300) {
        this.autoPaused = false;
        this.fresh = false;
        return 'play';
      }
      if (i.now - this.waitSince > BUFFER.maxWaitMs) {
        this.autoPaused = false;
        this.fresh = false;
        this.cooldownUntil = i.now + BUFFER.slowCooldownMs;
        this.slowNoteUntil = i.now + BUFFER.slowNoteMs;
        return 'play';
      }
      return null;
    }
    if (!i.playing || i.now < this.cooldownUntil) return null;
    const need = this.fresh ? BUFFER.aheadMs : BUFFER.catchMs;
    if (left <= BUFFER.aheadMs) return null; // 快结束了（剩不足 6 秒）：不停——最后一小截要等视频结束才处理，停了只会白等（S2b T2 发现）
    if (ready == null || ready < i.t + need) {
      this.autoPaused = true;
      this.waitSince = i.now;
      return 'pause';
    }
    this.fresh = false;
    return null;
  }
}
