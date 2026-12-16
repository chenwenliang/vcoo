/** 说明书：docs/reference/modules.md 3.8（改这里时同步更新）。 */

export const WATCH_REPORT_MS = 5 * 60 * 1000;
/** 与后端 watch_report_retention_days 一致（再晚补报的，服务器已无法判断是否重复；改一处要同时改另一处） */
export const WATCH_KEEP_MS = 7 * 24 * 3600 * 1000;
/** 与后端 watch_report_max_items 一致（服务器超过就拒收；改一处要同时改另一处） */
export const WATCH_ITEMS_MAX = 50;
export const STATS_REQUEST_TIMEOUT_MS = 15_000;

export interface WatchOwner {
  user: string;
  server: string;
}

export interface WatchCurrent extends WatchOwner {
  since: number;
  items: Record<string, number>;
}

export interface WatchBatch extends WatchOwner {
  id: string;
  at: number;
  items: Record<string, number>;
}

export interface WatchStore {
  current?: WatchCurrent;
  queue: WatchBatch[];
}

const same = (a: WatchOwner, b: WatchOwner) => a.user === b.user && a.server === b.server;

function freeze(cur: WatchCurrent, now: number, newId: () => string): WatchBatch[] {
  const entries = Object.entries(cur.items)
    .map(([v, ms]) => [v, Math.round(ms / 1000)] as const)
    .filter(([, s]) => s > 0);
  const out: WatchBatch[] = [];
  for (let i = 0; i < entries.length; i += WATCH_ITEMS_MAX) out.push({ id: newId(), user: cur.user, server: cur.server, at: now, items: Object.fromEntries(entries.slice(i, i + WATCH_ITEMS_MAX)) });
  return out;
}

export function addWatch(st: WatchStore, owner: WatchOwner, items: { versionId: string; ms: number }[], now: number, newId: () => string): WatchStore {
  const good = items.filter((x) => typeof x.versionId === 'string' && x.versionId.length > 0 && x.versionId.length <= 40 && Number.isFinite(x.ms) && x.ms > 0);
  if (!good.length) return st;
  let queue = st.queue;
  let cur = st.current;
  if (cur && !same(cur, owner)) {
    queue = [...queue, ...freeze(cur, now, newId)];
    cur = undefined;
  }
  const next: WatchCurrent = cur ? { ...cur, items: { ...cur.items } } : { ...owner, since: now, items: {} };
  for (const x of good) next.items[x.versionId] = (next.items[x.versionId] ?? 0) + Math.min(x.ms, WATCH_REPORT_MS * 2);
  return { current: next, queue };
}

export function rotateWatch(st: WatchStore, now: number, force: boolean, newId: () => string): WatchStore {
  const cur = st.current;
  if (!cur || (!force && now - cur.since < WATCH_REPORT_MS)) return st;
  return { current: undefined, queue: [...st.queue, ...freeze(cur, now, newId)] };
}

export function sendable(st: WatchStore, owner: WatchOwner | null, now: number): { store: WatchStore; ready: WatchBatch[] } {
  const queue = st.queue.filter((b) => now - b.at <= WATCH_KEEP_MS);
  const ready = owner ? queue.filter((b) => same(b, owner)) : [];
  return { store: { ...st, queue }, ready };
}

export function settle(st: WatchStore, id: string): WatchStore {
  return { ...st, queue: st.queue.filter((b) => b.id !== id) };
}
