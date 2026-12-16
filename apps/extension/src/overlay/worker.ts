/** 说明书：docs/reference/modules.md 3.7（改这里时同步更新）。 */
import { SEG_PORT } from '../segment/protocol';
import { ApiError, backoffMs, readEventStream, TERMINAL_EVENTS, type ApiClient, type CueEvent, type JobStatus, type SavedVersion, type StreamEventName, type VersionCuesOut } from '@vco/contracts';
import type { UiLang } from '@vco/i18n';
import type { Platform } from '../detect/types';
import { DEFAULT_STYLE, fromAccount, isEnded, sanitizeHeights, toAccount, type OverlayStyle, type SavedHeights, type SourceCue } from './model';
import { PORT_NAME, type AutoNote, type JobEntry, type ToContent, type ToWorker } from './protocol';
import { VERSION_ID } from '../replay';
import type { ReplayNotice } from '../shared';
import { serial } from '../storage-queue';

export interface WorkerDeps {
  authedClient(): Promise<ApiClient>;
  serverOf(): Promise<string>;
  accessToken(): Promise<string | null>;
  loggedIn(): Promise<boolean>;
  loginGen(): Promise<string | null>;
  onAuthLost(gen: string | null): Promise<void>;
  uiLang(): Promise<UiLang>;
  jobIndex(): Promise<Record<string, string>>;
  onReplayLoaded?(tabId: number, key: string): Promise<void>;
  /** ISS-039 ①：这种标签页回看链接照旧处理 */
  isAutoTab?(tabId: number): Promise<boolean>;
  onAutoPlay?(tabId: number, key: string): Promise<void>;
  onAutoSlow?(tabId: number, key: string): Promise<void>;
  onTabGone?(tabId: number): Promise<void>;
  onWatchTime?(items: { versionId: string; ms: number }[]): Promise<void>;
  onWatchFlush?(): Promise<void>;
}

interface Stream {
  key: string;
  jobId: string;
  status: JobStatus;
  abort: AbortController;
  saved?: { versionId: string; videoId: string; libraryItemId: string | null };
}

type ReplayReq = Extract<ToWorker, { type: 'replay' }>;

const ports = new Map<number, chrome.runtime.Port>();
const streams = new Map<number, Stream>();
/** C4，R-P2-19 */
const openSeq = new Map<number, number>();
const MAX_SOURCES = 3;
const MAX_SAVED = 50;
const replayNotices = new Map<number, ReplayNotice>();
const replayWaiting = new Map<number, ReplayReq>();
const replayPrevJob = new Map<number, { key: string; jobId: string }>();
let primed: { data: VersionCuesOut; at: number } | null = null;

const platformOf = (key: string): Platform => (key.startsWith('x:') ? 'x' : 'youtube');

// ---------------- 本机存储 ----------------

async function hiddenMap(): Promise<Record<string, boolean>> {
  return ((await chrome.storage.session.get('overlayHidden')).overlayHidden as Record<string, boolean> | undefined) ?? {};
}

export async function setHidden(key: string, hidden: boolean): Promise<void> {
  await serial(async () => {
    const m = await hiddenMap();
    if (hidden) m[key] = true;
    else delete m[key];
    await chrome.storage.session.set({ overlayHidden: m });
  });
}

export async function isHidden(key: string): Promise<boolean> {
  return !!(await hiddenMap())[key];
}

/** Q1 选 1：译文未到时先显示原文 */
export async function rememberSource(jobId: string, cues: SourceCue[]): Promise<void> {
  await serial(async () => {
    const list = ((await chrome.storage.session.get('srcJobs')).srcJobs as string[] | undefined) ?? [];
    const next = [...list.filter((j) => j !== jobId), jobId];
    const drop = next.slice(0, Math.max(0, next.length - MAX_SOURCES));
    await chrome.storage.session.remove(drop.map((j) => `src:${j}`));
    await chrome.storage.session.set({ [`src:${jobId}`]: cues.map((c) => ({ start_ms: c.start_ms, end_ms: c.end_ms, text: c.text })), srcJobs: next.slice(-MAX_SOURCES) });
  });
}

async function sourceOf(jobId: string): Promise<SourceCue[]> {
  return ((await chrome.storage.session.get(`src:${jobId}`))[`src:${jobId}`] as SourceCue[] | undefined) ?? [];
}

// 同一视频要么是任务、要么是已保存字幕：记一种就去掉另一种（任务记录在 sw.ts 的 jobs）

export async function savedIndex(): Promise<Record<string, SavedVersion>> {
  return ((await chrome.storage.session.get('saved')).saved as Record<string, SavedVersion> | undefined) ?? {};
}

export async function rememberSaved(key: string, v: SavedVersion): Promise<void> {
  await serial(async () => {
    const idx = await savedIndex();
    delete idx[key];
    idx[key] = v;
    const keys = Object.keys(idx);
    for (const k of keys.slice(0, Math.max(0, keys.length - MAX_SAVED))) delete idx[k];
    const jobs = ((await chrome.storage.session.get('jobs')).jobs as Record<string, string> | undefined) ?? {};
    delete jobs[key];
    await chrome.storage.session.set({ saved: idx, jobs });
  });
}

export async function forgetSaved(key: string, versionId?: string): Promise<void> {
  await serial(async () => {
    const idx = await savedIndex();
    if (!idx[key] || (versionId && idx[key].id !== versionId)) return;
    delete idx[key];
    await chrome.storage.session.set({ saved: idx });
  });
}

/** 换账户后不再显示上一个账户的字幕 */
export async function clearSaved(): Promise<void> {
  primed = null;
  await serial(() => chrome.storage.session.remove('saved'));
}

export function primeSaved(data: VersionCuesOut): void {
  primed = { data, at: Date.now() };
}

export const savedKey = (v: VersionCuesOut['video']): string => `${v.platform}:${v.platform_video_id}`;

export function replayNotice(tabId: number): ReplayNotice | null {
  return replayNotices.get(tabId) ?? null;
}

export function replayNeedsLogin(tabId: number): boolean {
  return replayWaiting.has(tabId);
}

type LocalPrefs = { overlayPos?: Partial<Record<Platform, { rx: number; ry: number }>>; overlayLocal?: Partial<Record<Platform, OverlayStyle>>; overlayBilingual?: boolean; overlayHeight?: Partial<Record<Platform, SavedHeights>> };

async function localPrefs(): Promise<LocalPrefs> {
  return (await chrome.storage.local.get(['overlayPos', 'overlayLocal', 'overlayBilingual', 'overlayHeight'])) as LocalPrefs;
}

// ---------------- 图标小圆点 ----------------

export async function updateBadge(tabId: number): Promise<void> {
  const st = streams.get(tabId);
  const on = !!st && (!isEnded(st.status) || !(await isHidden(st.key)));
  try {
    // 不设标签页自己的标记时恢复为全局标记（登录完成提示）
    await chrome.action.setBadgeText({ tabId, text: on ? '•' : (null as unknown as string) });
    if (on) await chrome.action.setBadgeBackgroundColor({ tabId, color: '#FFD400' });
  } catch {
    /* 标签页已关闭 */
  }
}

// ---------------- 消息 ----------------

function send(tabId: number, m: ToContent): void {
  try {
    ports.get(tabId)?.postMessage(m);
  } catch {
    ports.delete(tabId);
  }
}

async function entriesFor(platform: Platform, deps: WorkerDeps): Promise<JobEntry[]> {
  const [idx, saved] = await Promise.all([deps.jobIndex(), savedIndex()]);
  const jobs: JobEntry[] = Object.entries(idx).map(([key, jobId]) => ({ key, jobId }));
  const loaded: JobEntry[] = Object.entries(saved)
    .filter(([key]) => !idx[key])
    .map(([key, v]) => ({ key, versionId: v.id }));
  return [...jobs, ...loaded].filter((e) => platformOf(e.key) === platform);
}

export async function announceJob(tabId: number, key: string, deps: WorkerDeps): Promise<void> {
  await setHidden(key, false);
  send(tabId, { type: 'jobs', entries: await entriesFor(platformOf(key), deps), open: key });
}

export function sendAutoNote(tabId: number, key: string, note: AutoNote | null): void {
  send(tabId, { type: 'autoNote', key, note });
}

export function armAutoPlay(tabId: number, key: string): void {
  send(tabId, { type: 'autoArm', key });
}

export async function setOverlayVisible(tabId: number, key: string, on: boolean): Promise<void> {
  await setHidden(key, !on);
  send(tabId, { type: 'visible', key, on });
  await updateBadge(tabId);
}

export async function overlayState(tabId: number, key: string): Promise<{ connected: boolean; hidden: boolean }> {
  return { connected: ports.has(tabId) && streams.get(tabId)?.key === key, hidden: await isHidden(key) };
}

export function broadcastUiLang(lang: UiLang): void {
  for (const tabId of ports.keys()) send(tabId, { type: 'uiLang', lang });
}

export function noteStatus(jobId: string, status: JobStatus): void {
  for (const [tabId, st] of streams) {
    if (st.jobId !== jobId) continue;
    st.status = status;
    send(tabId, { type: 'status', key: st.key, status });
    void updateBadge(tabId);
  }
}

export function reopenAll(deps: WorkerDeps): void {
  for (const [tabId, st] of streams) void openSession(tabId, st.key, deps);
  for (const [tabId, req] of replayWaiting) void handleReplay(tabId, req, deps).catch(() => undefined);
}

// ---------------- 快照 + 推送 ----------------

async function openSession(tabId: number, key: string, deps: WorkerDeps): Promise<void> {
  const n = (openSeq.get(tabId) ?? 0) + 1;
  openSeq.set(tabId, n);
  const jobId = (await deps.jobIndex())[key];
  const saved = jobId ? undefined : (await savedIndex())[key];
  if (openSeq.get(tabId) !== n || (!jobId && !saved)) return;
  streams.get(tabId)?.abort.abort();
  const st: Stream = { key, jobId: jobId ?? '', status: 'created', abort: new AbortController() };
  streams.set(tabId, st);
  if (saved) void runSaved(tabId, st, saved.id, deps).catch(() => undefined);
  else void runStream(tabId, st, deps).catch(() => undefined);
}

/** ISS-179：字幕缓冲读不到按开，与开始录音时的读法一致 */
async function loadStyle(platform: Platform, deps: WorkerDeps): Promise<{ style: OverlayStyle; bilingual: boolean; buffering: boolean }> {
  const local = await localPrefs();
  let style = local.overlayLocal?.[platform] ?? { ...DEFAULT_STYLE };
  let bilingual = local.overlayBilingual ?? true;
  let buffering = true;
  try {
    const p = await (await deps.authedClient()).get('/me/preferences');
    if (p.overlay_styles?.[platform]) style = fromAccount(p.overlay_styles[platform]);
    if (typeof p.default_bilingual === 'boolean') bilingual = p.default_bilingual;
    buffering = p.subtitle_buffering !== false;
  } catch {
    /* 读取失败用本机保存的样式 */
  }
  return { style, bilingual, buffering };
}

function rangesOf(x: unknown): [number, number][] {
  if (!Array.isArray(x)) return [];
  return x.filter((r): r is [number, number] => Array.isArray(r) && r.length === 2 && r.every((n) => typeof n === 'number' && Number.isFinite(n)));
}

/** C4，R-P2-19 */
const superseded = (tabId: number, st: Stream): boolean => st.abort.signal.aborted || streams.get(tabId) !== st;

/** ISS-034 ① */
async function loginLost(tabId: number, st: Stream, gen: string | null, deps: WorkerDeps): Promise<boolean> {
  if (superseded(tabId, st)) return true;
  if ((await deps.loginGen()) !== gen) return false;
  send(tabId, { type: 'auth' });
  await deps.onAuthLost(gen).catch(() => undefined);
  return true;
}

async function runStream(tabId: number, st: Stream, deps: WorkerDeps): Promise<void> {
  const platform = platformOf(st.key);
  let attempt = 0;
  let needSnapshot = true;
  let seq = 0;
  let versionId = '';
  while (!st.abort.signal.aborted) {
    const gen = await deps.loginGen();
    try {
      if (needSnapshot) {
        const api = await deps.authedClient();
        const snap = await api.get(`/jobs/${st.jobId}/snapshot`);
        if (st.abort.signal.aborted) return;
        const [{ style, bilingual, buffering }, source, hidden, local, uiLang] = await Promise.all([loadStyle(platform, deps), sourceOf(st.jobId), isHidden(st.key), localPrefs(), deps.uiLang()]);
        if (superseded(tabId, st)) return; // 读样式要联网：等待期间换了视频，晚到的旧字幕不再盖掉新的
        versionId = snap.job.version_id;
        seq = snap.last_event_seq;
        st.status = snap.job.status as JobStatus;
        send(tabId, {
          type: 'session',
          key: st.key,
          job: { id: snap.job.id, status: st.status, version_id: versionId, target_language: snap.job.target_language ?? null },
          cues: snap.cues.map((c) => ({ schema_version: 1, job_id: st.jobId, version_id: versionId, ...c }) as CueEvent),
          source,
          style,
          bilingual,
          position: local.overlayPos?.[platform] ?? null,
          height: sanitizeHeights(local.overlayHeight?.[platform]),
          hidden,
          uiLang,
          simulated: !!(snap as { simulated?: boolean }).simulated,
          buffering,
          failed: rangesOf(snap.failed_ranges),
        });
        await updateBadge(tabId);
        needSnapshot = false;
        if (isEnded(st.status)) return;
      }
      const token = await deps.accessToken();
      if (!token) {
        if (await loginLost(tabId, st, gen, deps)) return;
        continue;
      }
      let ended = false;
      let authLost = false;
      const status = await readEventStream({
        url: `${await deps.serverOf()}/api/v1/jobs/${st.jobId}/events`,
        headers: { authorization: `Bearer ${token}` },
        lastEventId: seq,
        signal: st.abort.signal,
        onMessage: (m) => {
          const n = Number(m.id);
          if (Number.isFinite(n) && n > seq) seq = n;
          let data: Record<string, unknown>;
          try {
            data = JSON.parse(m.data);
          } catch {
            return;
          }
          attempt = 0;
          const ev = m.event as StreamEventName; // 按事件表里的名字比较：写错名字时类型检查报错（ISS-165）
          if (ev === 'cue.finalized') send(tabId, { type: 'cue', key: st.key, cue: { ...(data as unknown as CueEvent), version_id: (data.version_id as string) ?? versionId } });
          else if (ev === 'cue.failed') send(tabId, { type: 'failed', key: st.key, ranges: rangesOf(data.ranges) });
          else if (ev === 'progress.updated' && 'prepared_until_ms' in data) {
            const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
            send(tabId, { type: 'prepared', key: st.key, from: num(data.prepared_from_ms), until: num(data.prepared_until_ms) });
          } else if (ev === 'job.state' && typeof data.status === 'string') {
            st.status = data.status as JobStatus;
            send(tabId, { type: 'status', key: st.key, status: st.status });
            void updateBadge(tabId);
          } else if (TERMINAL_EVENTS.has(ev)) ended = true;
          else if (ev === 'stream.closed') authLost = true;
        },
      });
      if (authLost) {
        if (await loginLost(tabId, st, gen, deps)) return;
        continue;
      }
      if (ended || isEnded(st.status)) return;
      if (status === 410) needSnapshot = true;
      else if (status === 401) {
        // 可能只是令牌到期：确认登录真的失效才清除
        const gone = !(await deps.loggedIn()) || (await (await deps.authedClient()).get('/me').then(() => false, (e) => e instanceof ApiError && (e.code === 'auth.session_expired' || e.code === 'auth.required')));
        if (gone && (await loginLost(tabId, st, gen, deps))) return;
      } else if (status === 404) return await forgetJob(tabId, st, deps);
    } catch (e) {
      if (st.abort.signal.aborted) return;
      if (e instanceof ApiError && (e.code === 'auth.session_expired' || e.code === 'auth.required')) {
        if (await loginLost(tabId, st, gen, deps)) return;
        continue;
      }
      if (e instanceof ApiError && e.code === 'not_found') return await forgetJob(tabId, st, deps);
    }
    if (st.abort.signal.aborted) return;
    await new Promise((r) => setTimeout(r, backoffMs(attempt++)));
  }
}

/** ISS-037 ② */
async function forgetJob(tabId: number, st: Stream, deps: WorkerDeps): Promise<void> {
  await serial(async () => {
    const jobs = ((await chrome.storage.session.get('jobs')).jobs as Record<string, string> | undefined) ?? {};
    if (jobs[st.key] !== st.jobId) return;
    delete jobs[st.key];
    await chrome.storage.session.set({ jobs });
  });
  if (streams.get(tabId) === st) streams.delete(tabId);
  send(tabId, { type: 'jobs', entries: await entriesFor(platformOf(st.key), deps) });
  await updateBadge(tabId);
}

// ---------------- 已保存字幕（F09.1） ----------------

const savedStatus = (v: SavedVersion): JobStatus => (v.stopped ? 'cancelled' : v.status === 'complete' ? 'completed' : 'partial');

async function runSaved(tabId: number, st: Stream, versionId: string, deps: WorkerDeps): Promise<void> {
  const platform = platformOf(st.key);
  let attempt = 0;
  while (!st.abort.signal.aborted) {
    const gen = await deps.loginGen();
    try {
      let data: VersionCuesOut;
      if (primed && primed.data.version.id === versionId && Date.now() - primed.at < 60_000) data = primed.data;
      else data = await (await deps.authedClient()).get(`/subtitle-versions/${versionId}/cues`);
      if (superseded(tabId, st)) return;
      if (savedKey(data.video) !== st.key) throw new ApiError('not_found', 404);
      const [{ style, bilingual }, hidden, local, uiLang] = await Promise.all([loadStyle(platform, deps), isHidden(st.key), localPrefs(), deps.uiLang()]);
      if (superseded(tabId, st)) return;
      const v = data.version;
      st.status = savedStatus(v);
      st.saved = { versionId: v.id, videoId: v.video_id, libraryItemId: v.library_item_id };
      send(tabId, {
        type: 'session',
        key: st.key,
        job: { id: '', status: st.status, version_id: v.id, target_language: v.target_language },
        cues: data.cues.map((c) => ({ schema_version: 1, job_id: '', version_id: v.id, ...c }) as CueEvent),
        source: data.source,
        style,
        bilingual,
        position: local.overlayPos?.[platform] ?? null,
        height: sanitizeHeights(local.overlayHeight?.[platform]),
        hidden,
        uiLang,
        simulated: v.simulated,
        saved: { versionId: v.id, partial: st.status !== 'completed', shared: v.origin === 'shared', missing: v.missing },
      });
      await updateBadge(tabId);
      return;
    } catch (e) {
      if (st.abort.signal.aborted) return;
      if (e instanceof ApiError && (e.code === 'auth.session_expired' || e.code === 'auth.required')) {
        if (await loginLost(tabId, st, gen, deps)) return;
        continue;
      }
      if (e instanceof ApiError && e.code === 'not_found') {
        await forgetSaved(st.key, versionId);
        streams.delete(tabId);
        send(tabId, { type: 'jobs', entries: await entriesFor(platform, deps) });
        await updateBadge(tabId);
        return;
      }
    }
    await new Promise((r) => setTimeout(r, backoffMs(attempt++)));
  }
}

/** 越权与不存在同样处理 */
async function handleReplay(tabId: number, req: ReplayReq, deps: WorkerDeps): Promise<void> {
  if (!VERSION_ID.test(req.versionId)) return;
  const ms = typeof req.ms === 'number' && Number.isFinite(req.ms) && req.ms >= 0 ? Math.round(req.ms) : null;
  const pageKey = typeof req.pageKey === 'string' ? req.pageKey : null;
  if (!(await deps.loggedIn())) {
    replayWaiting.set(tabId, req);
    replayNotices.set(tabId, { kind: 'login', ms });
    return;
  }
  let data: VersionCuesOut;
  try {
    data = await (await deps.authedClient()).get(`/subtitle-versions/${req.versionId}/cues`);
  } catch (e) {
    if (e instanceof ApiError && e.code === 'not_found') {
      replayWaiting.delete(tabId);
      replayNotices.set(tabId, { kind: 'unavailable', ms });
      send(tabId, { type: 'replayDone' });
    } else if (e instanceof ApiError && (e.code === 'auth.session_expired' || e.code === 'auth.required')) {
      replayWaiting.set(tabId, req);
      replayNotices.set(tabId, { kind: 'login', ms });
    } else replayNotices.set(tabId, { kind: 'failed', ms });
    return;
  }
  replayWaiting.delete(tabId);
  const key = savedKey(data.video);
  if (!ports.has(tabId)) return;
  if (pageKey && pageKey !== key) {
    replayNotices.set(tabId, { kind: 'mismatch', ms });
    send(tabId, { type: 'replayDone' });
    return;
  }
  replayNotices.delete(tabId);
  const prevJob = (await deps.jobIndex())[key];
  if (prevJob && !(await deps.isAutoTab?.(tabId)) && (await jobActive(prevJob, deps))) {
    // ISS-039 ①，PLAN-006-v2-M4.5 Q2
    send(tabId, { type: 'seek', key, ms, waitForKey: !pageKey, job: true });
    return;
  }
  primeSaved(data);
  if (prevJob && !pageKey) replayPrevJob.set(tabId, { key, jobId: prevJob });
  else replayPrevJob.delete(tabId);
  await rememberSaved(key, data.version);
  await setHidden(key, false);
  send(tabId, { type: 'jobs', entries: await entriesFor(platformOf(key), deps), open: key });
  send(tabId, { type: 'seek', key, ms, waitForKey: !pageKey });
}

/** 读取失败按不在进行处理：回看链接照常加载 */
async function jobActive(jobId: string, deps: WorkerDeps): Promise<boolean> {
  try {
    const j = await (await deps.authedClient()).get(`/jobs/${jobId}`);
    return !isEnded(j.status);
  } catch {
    return false;
  }
}

async function onReplayResult(tabId: number, m: Extract<ToWorker, { type: 'replayResult' }>, deps: WorkerDeps): Promise<void> {
  if (typeof m.key !== 'string' || !['ok', 'seekfail', 'mismatch'].includes(m.kind)) return;
  if (m.job === true) {
    // ISS-039 ①
    if (m.kind === 'mismatch') replayNotices.set(tabId, { kind: 'mismatch', ms: typeof m.ms === 'number' && Number.isFinite(m.ms) ? Math.max(0, Math.round(m.ms)) : null });
    else replayNotices.delete(tabId);
    return;
  }
  const ms = typeof m.ms === 'number' && Number.isFinite(m.ms) ? Math.max(0, Math.round(m.ms)) : null;
  const prev = replayPrevJob.get(tabId);
  replayPrevJob.delete(tabId);
  if (m.kind === 'mismatch') {
    await forgetSaved(m.key);
    if (prev?.key === m.key)
      await serial(async () => {
        const jobs = ((await chrome.storage.session.get('jobs')).jobs as Record<string, string> | undefined) ?? {};
        if (!jobs[m.key]) await chrome.storage.session.set({ jobs: { ...jobs, [m.key]: prev.jobId } });
      });
    if (streams.get(tabId)?.key === m.key) streams.delete(tabId);
    send(tabId, { type: 'jobs', entries: await entriesFor(platformOf(m.key), deps) });
    await updateBadge(tabId);
  }
  if (m.kind === 'ok' && ms === null) replayNotices.delete(tabId);
  else replayNotices.set(tabId, { kind: m.kind, ms });
  if (m.kind !== 'mismatch') await deps.onReplayLoaded?.(tabId, m.key);
}

// ---------------- 浮窗发来的消息 ----------------

async function onPortMessage(tabId: number, m: ToWorker, deps: WorkerDeps): Promise<void> {
  switch (m?.type) {
    case 'hello':
      if (m.platform === 'youtube' || m.platform === 'x') send(tabId, { type: 'jobs', entries: await entriesFor(m.platform, deps) });
      return;
    case 'open':
      // 收到就进 openSession 排先后（它自己核对有没有任务或已保存字幕）：先在外面核对的话，先发的那次在核对时慢了会排到后发的后面（C4 审查中-1）
      if (typeof m.key === 'string') await openSession(tabId, m.key, deps);
      return;
    case 'replay':
      if (typeof m.versionId === 'string') await handleReplay(tabId, m, deps);
      return;
    case 'replayResult':
      await onReplayResult(tabId, m, deps);
      return;
    case 'watch': {
      const st = streams.get(tabId);
      if (!st?.saved || st.key !== m.key || !(await deps.loggedIn())) return;
      const body = { video_id: st.saved.videoId, position_ms: Math.max(0, Math.round(Number(m.positionMs) || 0)), library_item_id: st.saved.libraryItemId };
      await (await deps.authedClient()).post('/watch-progress', body).catch(() => undefined);
      return;
    }
    case 'playback': {
      const st = streams.get(tabId);
      if (!st || !st.jobId || st.jobId !== m.jobId || isEnded(st.status)) return;
      const body = { position_ms: Math.max(0, Math.round(Number(m.positionMs) || 0)), rate: Math.min(4, Math.max(0.25, Number(m.rate) || 1)), epoch: Math.max(0, Math.round(Number(m.epoch) || 0)) };
      await (await deps.authedClient()).post(`/jobs/${st.jobId}/playback`, body).catch(() => undefined);
      return;
    }
    case 'autoPlay':
      if (typeof m.key === 'string') await deps.onAutoPlay?.(tabId, m.key);
      return;
    case 'watchTime':
      if (Array.isArray(m.items)) await deps.onWatchTime?.(m.items);
      return;
    case 'watchFlush':
      await deps.onWatchFlush?.();
      return;
    case 'autoSlow':
      if (typeof m.key === 'string') await deps.onAutoSlow?.(tabId, m.key);
      return;
    case 'hide':
      if (streams.get(tabId)?.key === m.key) {
        await setHidden(m.key, true);
        await updateBadge(tabId);
      }
      return;
    case 'style': {
      if (m.platform !== 'youtube' && m.platform !== 'x') return;
      const local = await localPrefs();
      const style = fromAccount(toAccount(m.style));
      await chrome.storage.local.set({ overlayLocal: { ...local.overlayLocal, [m.platform]: style }, overlayBilingual: !!m.bilingual });
      if (await deps.loggedIn()) await (await deps.authedClient()).patch('/me/preferences', { overlay_styles: { [m.platform]: toAccount(style) }, default_bilingual: !!m.bilingual }).catch(() => undefined);
      return;
    }
    case 'position': {
      const platform = m.platform;
      if (platform !== 'youtube' && platform !== 'x') return;
      await serial(async () => {
        const local = await localPrefs();
        const pos = { ...local.overlayPos };
        const ok = m.pos && Number.isFinite(m.pos.rx) && Number.isFinite(m.pos.ry);
        if (ok) pos[platform] = { rx: Math.min(1, Math.max(0, m.pos!.rx)), ry: Math.min(1, Math.max(0, m.pos!.ry)) };
        else delete pos[platform];
        await chrome.storage.local.set({ overlayPos: pos });
      });
      return;
    }
    case 'height': {
      // PLAN-039：按网站、按双语 / 只看译文存本机，和位置一样排队写（设计预审低-1）
      const platform = m.platform;
      if ((platform !== 'youtube' && platform !== 'x') || (m.mode !== 'bi' && m.mode !== 'tgt')) return;
      const mode = m.mode;
      await serial(async () => {
        const local = await localPrefs();
        const raw: unknown = local.overlayHeight;
        const all = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...(raw as Record<string, unknown>) } : {}; // 整个坏了：当作没有，不写回坏的内容（审查低-7）
        const site = sanitizeHeights(all[platform]);
        const v = m.px === null ? undefined : sanitizeHeights({ [mode]: { px: m.px, size: m.size } })[mode];
        if (m.px !== null && !v) return; // 不合法的值不写
        if (v ? site[mode]?.px === v.px && site[mode]?.size === v.size : !site[mode]) return; // 没变：不重写
        if (v) site[mode] = v;
        else delete site[mode];
        all[platform] = site;
        await chrome.storage.local.set({ overlayHeight: all });
      });
      return;
    }
  }
}

export function installOverlayWorker(deps: WorkerDeps): void {
  chrome.runtime.onConnect.addListener((port) => {
    if (port.name.startsWith(SEG_PORT)) return; // 切段连接归插件隐藏页面，这里不管也不断开
    const tabId = port.sender?.tab?.id;
    // 只接受本插件内容脚本的连接（网页无法连接插件后台）
    if (port.name !== PORT_NAME || port.sender?.id !== chrome.runtime.id || tabId === undefined) {
      port.disconnect();
      return;
    }
    ports.get(tabId)?.disconnect();
    ports.set(tabId, port);
    port.onMessage.addListener((m: ToWorker) => void onPortMessage(tabId, m, deps).catch(() => undefined));
    port.onDisconnect.addListener(() => {
      if (ports.get(tabId) !== port) return;
      ports.delete(tabId);
      replayNotices.delete(tabId);
      replayWaiting.delete(tabId);
      streams.get(tabId)?.abort.abort();
      streams.delete(tabId);
      void updateBadge(tabId);
      void deps.onTabGone?.(tabId);
    });
  });
}
