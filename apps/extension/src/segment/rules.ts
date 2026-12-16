/**
 * 说明书：docs/reference/modules.md 3.6（改这里时同步更新）。原后端 worker/vad.py 的规则原样搬来（PLAN-025-v4-S3 D3），
 * 数字随任务由后端给（S3-Q2 = A），这里只有 Silero 模型本身的性质；与原后端逐项一致由 rules.test.ts 核对。
 */
import type { Schemas } from '@vco/contracts';

export type AudioRules = Schemas['JobAudio'];

export const SAMPLE_RATE = 16_000;
export const FRAME = 512;
export const CONTEXT = 64;

export function speechFlags(probs: ArrayLike<number>, r: Pick<AudioRules, 'vad_on' | 'vad_off'>): boolean[] {
  const out: boolean[] = [];
  let cur = false;
  for (let i = 0; i < probs.length; i++) {
    cur = cur ? probs[i] >= r.vad_off : probs[i] >= r.vad_on;
    out.push(cur);
  }
  return out;
}

export function isSilent(probs: ArrayLike<number>, r: Pick<AudioRules, 'vad_on' | 'vad_off' | 'min_speech_s'>): boolean {
  return (speechFlags(probs, r).filter(Boolean).length * FRAME) / SAMPLE_RATE < r.min_speech_s;
}

export function firstSpeech(probs: ArrayLike<number>, r: Pick<AudioRules, 'vad_on' | 'vad_off'>): number {
  const i = speechFlags(probs, r).indexOf(true);
  return i < 0 ? 0 : i;
}

/** 与原后端一致：Python round 恰好一半时取偶数（6.25 → 6） */
function pyRound(x: number): number {
  const f = Math.floor(x);
  const d = x - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

export function chooseCut(probs: ArrayLike<number>, minS: number, flush: boolean, r: Pick<AudioRules, 'vad_on' | 'vad_off' | 'min_gap_s' | 'target_seg_s' | 'max_seg_s'>): number | null {
  const perS = SAMPLE_RATE / FRAME;
  const n = probs.length;
  const speech = speechFlags(probs, r);
  const gapN = Math.max(1, pyRound(r.min_gap_s * perS));
  const lo = Math.trunc(minS * perS);
  const hi = Math.min(n, Math.trunc(r.max_seg_s * perS));
  let run = 0;
  for (let i = Math.max(lo - gapN, 0); i < hi; i++) {
    run = speech[i] ? 0 : run + 1;
    if (run >= gapN && i - Math.floor(run / 2) >= lo) return i - Math.floor(run / 2);
  }
  if (n >= Math.trunc(r.max_seg_s * perS)) {
    const a = Math.trunc(r.target_seg_s * perS);
    const b = Math.trunc(r.max_seg_s * perS);
    let best = a;
    for (let i = a + 1; i < b; i++) if (probs[i] < probs[best]) best = i;
    return best;
  }
  return flush && n > 0 ? n : null;
}
