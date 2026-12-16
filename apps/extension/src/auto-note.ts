/** 说明书：docs/reference/modules.md 3.2（改这里时同步更新）。 */
import type { AutoNote } from './overlay/protocol';
import type { StartResult } from './shared';

// 视频变了、暂时认不出也算“没能自动开始”（PLAN-006-v2-ISS-088-089-r1 补充 A）
export function autoStartNote(r: StartResult): AutoNote {
  return r.result === 'job' ? 'started' : r.result === 'changed' ? 'changed' : r.result === 'noaudio' ? 'noAudio' : r.result === 'cache' ? 'done' : 'failed';
}
