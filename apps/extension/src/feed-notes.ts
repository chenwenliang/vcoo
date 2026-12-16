/** 说明书：docs/reference/modules.md 3.2（改这里时同步更新）。 */
import { isJobEnded, type JobStatus } from '@vco/contracts';

export type FeedNote = 'caption' | 'audio';

export function feedNoteKinds(last: { id: string; status: string; source_path: string | null } | null, leftAudioJobId: string | undefined): FeedNote[] {
  const notes: FeedNote[] = [];
  if (last && !isJobEnded(last.status as JobStatus) && last.source_path !== 'audio') notes.push('caption');
  if (last && leftAudioJobId === last.id) notes.push('audio');
  return notes;
}
