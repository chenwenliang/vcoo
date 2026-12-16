/** 说明书：docs/reference/modules.md 3.6（改这里时同步更新）。 */
import type { Schemas } from '@vco/contracts';
import type { AudioRules } from './rules';
import type { Source } from './segmenter';

export const SEG_PORT = 'vco-seg:';

export type Anchor = Schemas['Anchor'];
export type SegmentBody = Omit<Schemas['SegmentIn'], 'gap_ms'>;

export type ToSeg =
  | { type: 'rules'; rules: AudioRules; seq: number }
  | { type: 'pcm'; epoch: number; source: Source; start: number; pcm: string; anchors: Anchor[] }
  | { type: 'pos'; ms: number; waiting: boolean }
  | { type: 'format'; format: 'opus' | 'wav' }
  | { type: 'end' };

export type FromSeg = { type: 'seg'; body: SegmentBody } | { type: 'ended' } | { type: 'got' };

/** 开始前检查（插件后台 → 隐藏页面）；关页后剩下的尾巴（隐藏页面 → 插件后台） */
export type OffscreenMsg = { type: 'vco.seg.check'; bitrate: number } | { type: 'vco.seg.tail'; jobId: string; body: SegmentBody };
