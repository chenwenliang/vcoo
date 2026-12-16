/** 说明书：docs/reference/events.md（改这里时同步更新）。字段与 events.schema.json 是同一内容的两份，改一处必须同时改另一处。 */

export const EVENT_SCHEMA_VERSION = 1;

export type JobStatus = 'created' | 'probing' | 'awaiting_capture' | 'running' | 'waiting_input' | 'blocked_configuration' | 'completed' | 'partial' | 'failed' | 'cancelled';

/** 与后端 vco/domain/jobs.py 的 TERMINAL 是同一规则的两份（后端契约测试核对）。 */
export const ENDED_JOB_STATUSES = ['completed', 'partial', 'failed', 'cancelled'] as const satisfies readonly JobStatus[];
export type EndedJobStatus = (typeof ENDED_JOB_STATUSES)[number];

export function isJobEnded(status: JobStatus): status is EndedJobStatus {
  return (ENDED_JOB_STATUSES as readonly JobStatus[]).includes(status);
}

interface Base {
  schema_version: 1;
  job_id: string;
}

export interface JobStateEvent extends Base {
  status: JobStatus;
  error_code: string | null;
  details?: Record<string, unknown>;
}

export interface CueEvent extends Base {
  version_id: string;
  cue_id: string;
  revision: number;
  epoch: number;
  start_ms: number;
  end_ms: number;
  source_text: string;
  target_text: string;
  finalized: boolean;
  sentence_id?: string | null;
}

export interface CueFailedEvent extends Base {
  version_id: string;
  ranges: [number, number][];
}

export interface ConfigurationRequiredEvent extends Base {
  error_code: string | null;
  details: Record<string, unknown>;
}

export interface TerminalEvent extends Base {
  status: EndedJobStatus;
  error_code: string | null;
  version_id: string;
}

export interface SourceSelectedEvent extends Base {
  source_path: 'human_caption' | 'platform_auto' | 'audio';
  language: string;
  cues: number;
}

export interface LanguageDetectedEvent extends Base {
  language: string;
}

export interface ProgressEvent extends Base {
  done: number;
  total: number;
  failed: number;
  refused?: number;
  received_ms?: number;
  prepared_until_ms?: number | null;
  prepared_from_ms?: number | null;
}

export interface WarningEvent extends Base {
  code: string;
  retry_after_s?: number;
}

export type JobEventMap = {
  'job.state': JobStateEvent;
  'cue.finalized': CueEvent;
  'cue.failed': CueFailedEvent;
  'configuration.required': ConfigurationRequiredEvent;
  'job.completed': TerminalEvent;
  'job.partial': TerminalEvent;
  'job.failed': TerminalEvent;
  'job.cancelled': TerminalEvent;
  'source.selected': SourceSelectedEvent;
  'language.detected': LanguageDetectedEvent;
  'progress.updated': ProgressEvent;
  'job.warning': WarningEvent;
};

/** 按它比较事件名：写错名字时类型检查报错（ISS-165） */
export type StreamEventName = keyof JobEventMap | 'stream.closed';

export const TERMINAL_EVENTS = new Set<string>(['job.completed', 'job.partial', 'job.failed', 'job.cancelled'] satisfies (keyof JobEventMap)[]);

export function mergeCue(map: Map<string, CueEvent>, ev: CueEvent): boolean {
  const key = `${ev.version_id}:${ev.cue_id}`;
  const cur = map.get(key);
  if (cur && (cur.finalized || cur.revision >= ev.revision)) return false;
  map.set(key, ev);
  return true;
}
