/** 说明书：docs/reference/modules.md 3.2（改这里时同步更新）。 */
import { ApiError } from '@vco/contracts';
import type { StartResult } from './shared';

// 任务在“需要配置”时字幕不合格，后端回答这个组合（ISS-208，api.md 3.9）
export function uploadFailure(e: unknown): 'rejected' | 'error' {
  return e instanceof ApiError && e.code === 'job.invalid_transition' && e.details.from === 'blocked_configuration' && e.details.to === 'failed' ? 'rejected' : 'error';
}

export function startOutcome(r: StartResult): string {
  return r.result === 'noaudio' && r.reason === 'unsupported' ? 'unsupported' : r.result;
}
