/**
 * 说明书：docs/reference/modules.md 第三节开头（消息来源核对、本机记录）、3.1（登录）、3.2（当前视频、开始、已保存字幕、在原站接着生成）、
 * 3.4（转交录音）、3.6（隐藏页面）、3.8（上报）（改这里时同步更新）。
 */
import { buildOf } from './dev-build';
import { createClient, ApiError, isJobEnded, type ApiClient, type ExtensionTokens, type Job, type JobStatus, type Schemas, type VersionCuesOut } from '@vco/contracts';
import type { EndReason } from './capture/capture';
import { beatEpoch, type ChunkBody } from './capture/model';
import type { SegmentBody } from './segment/protocol';

/** 只用来问浏览器支不支持；实际码率随任务由后端给 */
const OPUS_CHECK_BITRATE = 24_000;
import { isUiLang, type UiLang } from '@vco/i18n';
import { clear, DEFAULT_SERVER, load, save, serverOf, uiLangOf, type LoadResult, type LookupResult, type PopupRequest, type PopupState, type StartResult, type VideoView } from './shared';
import { type CaptionError, type CaptionResult } from './detect/captions';
import { X_ID, youtubeIdFromUrl, youtubeUrl, type Candidate, type Detect } from './detect/types';
import { announceJob, armAutoPlay, broadcastUiLang, clearSaved, installOverlayWorker, noteStatus, overlayState, primeSaved, rememberSaved, rememberSource, reopenAll, replayNeedsLogin, replayNotice, savedIndex, savedKey, sendAutoNote, setOverlayVisible } from './overlay/worker';
import type { AutoNote } from './overlay/protocol';
import { autoStartNote } from './auto-note';
import { replayUrl, VERSION_ID } from './replay';
import { continueSource, continueState, currentSource } from './saved-text';
import { feedNoteKinds, type FeedNote } from './feed-notes';
import { blocksLogin, flushPending, sendRevoke } from './logout-pending';
import { keepRefreshed } from './token-refresh';
import { afterReport, needsReport, onInstalledState } from './install-report';
import { addWatch, rotateWatch, sendable, settle, STATS_REQUEST_TIMEOUT_MS, type WatchOwner, type WatchStore } from './watch-report';
import { restrictStorage } from './storage-access';
import { serial } from './storage-queue';
import { dropStart, pickStart, unanswered, type PendingStarts } from './start-key';
import { uploadFailure } from './start-outcome';

// C5，R-P2-23
void restrictStorage({ local: chrome.storage.local, session: chrome.storage.session });

const enc = new TextEncoder();

function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (const b of arr) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function pkcePair(): Promise<{ verifier: string; challenge: string }> {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
  const challenge = b64url(await crypto.subtle.digest('SHA-256', enc.encode(verifier)));
  return { verifier, challenge };
}

// ---------------- 令牌 ----------------

interface Access {
  token: string;
  exp: number;
}

async function getAccessStored(): Promise<Access | undefined> {
  return (await chrome.storage.session.get('access')).access as Access | undefined;
}

let refreshing: Promise<string | null> | null = null;
// 退出前发出的续期请求回来后不再保存新凭据，否则插件会变回登录（F04.11）
let authGen = 0;

async function accessToken(): Promise<string | null> {
  const a = await getAccessStored();
  if (a && a.exp - 60 > Date.now() / 1000) return a.token;
  if (!refreshing) {
    refreshing = (async () => {
      const gen = authGen;
      const s = await load();
      if (!s.refresh) return null;
      const api = createClient({ baseUrl: await serverOf(s) });
      try {
        const t = await api.post('/auth/refresh', { refresh_token: s.refresh });
        return await keepRefreshed(t, gen, s.refresh, {
          gen: () => authGen,
          currentRefresh: async () => (await load()).refresh,
          currentAccess: async () => (await getAccessStored())?.token ?? null,
          store: storeTokens,
          drop: async () => {
            await chrome.storage.session.remove('access');
            await clear(['refresh']);
          },
        });
      } catch (e) {
        // 换新期间已重新登录（凭据已变）时不清除新登录（ISS-034 ①）
        if (e instanceof ApiError && (e.code === 'auth.refresh_invalid' || e.status === 401)) {
          if ((await load()).refresh === s.refresh) await forgetSession();
        }
        else throw e; // 网络问题：保留登录状态
        return null;
      }
    })().finally(() => {
      refreshing = null;
    });
  }
  return refreshing;
}

async function storeTokens(t: ExtensionTokens): Promise<void> {
  await chrome.storage.session.set({ access: { token: t.access_token, exp: t.access_expires_at } satisfies Access });
  await save({ refresh: t.refresh_token });
}

async function forgetSession(): Promise<void> {
  authGen += 1;
  // 已无法上传：只停录音，后端 5 分钟收不到消息会自行结束采集
  for (const [tab, jobId] of Object.entries(await captureIndex().catch(() => ({}) as Record<string, string>))) await chrome.tabs.sendMessage(Number(tab), { type: 'vco.capture.stop', jobId, notify: false }).catch(() => undefined);
  await serial(() => chrome.storage.session.remove(['access', 'captures']));
  await clear(['refresh', 'user', 'pending', 'loginNotice']);
  await clearSaved().catch(() => undefined);
  await setBadge(false);
}

async function authedClient() {
  return createClient({ baseUrl: await serverOf(), getToken: accessToken });
}

// ---------------- 登录 ----------------

async function setBadge(on: boolean): Promise<void> {
  await chrome.action.setBadgeText({ text: on ? '•' : '' });
  if (on) await chrome.action.setBadgeBackgroundColor({ color: '#FFD400' });
}

async function startLogin(): Promise<void> {
  await flushFresh().catch(() => undefined); // 网站那份作废后，打开的才是登录页（补不上时交接会被 finishLogin 拒绝）
  const s = await load();
  const server = await serverOf(s);
  const { verifier, challenge } = await pkcePair();
  const [origin] = await chrome.tabs.query({ active: true, currentWindow: true });
  const base = `${server}/login?from=extension&cc=${encodeURIComponent(challenge)}`;
  if (server === DEFAULT_SERVER) {
    const tab = await chrome.tabs.create({ url: base });
    await save({ pending: { verifier, originTabId: origin?.id, loginTabId: tab.id, startedAt: Date.now() } });
    return;
  }
  // 自建服务：经插件专用回调地址取一次性码，不需要额外网站权限（ISS-008）
  await save({ pending: { verifier, originTabId: origin?.id, startedAt: Date.now() } });
  const redirect = chrome.identity.getRedirectURL('auth');
  const result = await chrome.identity.launchWebAuthFlow({ url: `${base}&redirect=${encodeURIComponent(redirect)}`, interactive: true });
  const code = result ? new URL(result).searchParams.get('code') : null;
  if (code) await finishLogin(code);
}

async function finishLogin(code: string): Promise<{ ok: boolean; popupOpened?: boolean; error?: string }> {
  const s = await load();
  const p = s.pending;
  if (!p || Date.now() - p.startedAt > 15 * 60 * 1000) return { ok: false, error: 'auth.exchange_invalid' };
  if (!(await readyToLogin())) return { ok: false, error: 'network' };
  const server = await serverOf(s);
  try {
    const t = await createClient({ baseUrl: server }).post('/auth/extension/exchange', { code, code_verifier: p.verifier });
    await storeTokens(t);
    try {
      const me = await (await authedClient()).get('/me');
      const lang = me.preferences.ui_language;
      await save({ user: { id: me.id, email: me.email }, ...(isUiLang(lang) ? { uiLang: lang } : {}) });
      await clear(['pending']);
      void reportInstall().catch(() => undefined);
    } finally {
      // 凭据已存好就通知各浮窗，读取账户信息失败也通知（ISS-034 ②）
      reopenAll(overlayDeps);
    }
  } catch (e) {
    return { ok: false, error: e instanceof ApiError ? e.code : 'internal' };
  }
  // 网站发起的同步登录：用户就在网站上，不打开面板、不加标记
  if (p.fromWeb) return { ok: true, popupOpened: false };
  let popupOpened = false;
  if (p.originTabId !== undefined) {
    try {
      const tab = await chrome.tabs.update(p.originTabId, { active: true });
      if (tab?.windowId !== undefined) await chrome.windows.update(tab.windowId, { focused: true });
      await chrome.action.openPopup();
      popupOpened = true;
    } catch {
      popupOpened = false;
    }
  }
  if (popupOpened && p.loginTabId !== undefined) await chrome.tabs.remove(p.loginTabId).catch(() => undefined);
  if (!popupOpened) {
    await save({ loginNotice: true });
    await setBadge(true);
  }
  return { ok: true, popupOpened };
}

async function logout(): Promise<void> {
  await endAllCaptures('logout').catch(() => undefined);
  const s = await load();
  if (s.refresh) await save({ logoutPending: [...(s.logoutPending ?? []), { refresh: s.refresh, server: await serverOf(s), at: Date.now() }] });
  await forgetSession();
  // 不等服务器答复：服务器卡住不回时面板也马上显示未登录
  void flushFresh().catch(() => undefined);
}

let flushing: Promise<void> | null = null;

function flushLogout(): Promise<void> {
  flushing ??= (async () => {
    const list = (await load()).logoutPending ?? [];
    if (!list.length) return;
    const left = await flushPending(list, Date.now(), (p) => sendRevoke(p));
    const added = ((await load()).logoutPending ?? []).filter((p) => !list.some((q) => q.refresh === p.refresh));
    const next = [...left, ...added];
    if (next.length) await save({ logoutPending: next });
    else await clear(['logoutPending']);
  })().finally(() => {
    flushing = null;
  });
  return flushing;
}

/** 正在进行的那一轮可能是网络恢复前发的、或不含刚记下的退出 */
async function flushFresh(): Promise<void> {
  await flushing?.catch(() => undefined);
  await flushLogout();
}

/** 免得网站那份还没作废就自动登录回去 */
async function readyToLogin(): Promise<boolean> {
  await flushFresh().catch(() => undefined);
  const s = await load();
  return !blocksLogin(s.logoutPending ?? [], await serverOf(s));
}

// ---------------- 状态 ----------------

async function installType(): Promise<string> {
  try {
    return (await chrome.management.getSelf()).installType;
  } catch {
    return 'other';
  }
}

async function pinned(): Promise<boolean | null> {
  try {
    return (await chrome.action.getUserSettings()).isOnToolbar;
  } catch {
    return null;
  }
}

async function popupState(): Promise<PopupState> {
  void flushFresh().catch(() => undefined);
  const s = await load();
  const server = await serverOf(s);
  let serverError = false;
  let latestVersion: string | null = null;
  let devBuild: string | null = null;
  let simulated = false;
  let uiLang = uiLangOf(s);
  let loggedIn = !!s.refresh;
  const pub = createClient({ baseUrl: server });
  try {
    const [latest, health] = await Promise.all([pub.get('/extension/latest'), pub.get('/health')]);
    latestVersion = latest.version;
    devBuild = latest.dev_build ?? null;
    simulated = health.simulated === true;
  } catch {
    serverError = true;
  }
  if (loggedIn) {
    try {
      const prefs = await (await authedClient()).get('/me/preferences');
      if (isUiLang(prefs.ui_language)) {
        uiLang = prefs.ui_language;
        await save({ uiLang });
      }
      loggedIn = !!(await load()).refresh;
    } catch (e) {
      if (e instanceof ApiError && (e.code === 'auth.session_expired' || e.code === 'auth.required')) {
        await forgetSession();
        loggedIn = false;
      } else serverError = true;
    }
  }
  const after = await load();
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
  return {
    loggedIn,
    email: after.user?.email ?? null,
    server,
    official: server === DEFAULT_SERVER,
    uiLang,
    version: chrome.runtime.getManifest().version,
    installType: await installType(),
    latestVersion,
    build: buildOf(chrome.runtime.getManifest().version_name),
    devBuild,
    serverError,
    loginPending: !!after.pending,
    simulated,
    replayLogin: tab?.id !== undefined && replayNeedsLogin(tab.id),
  };
}

async function setUiLang(lang: UiLang): Promise<void> {
  await save({ uiLang: lang });
  broadcastUiLang(lang);
  if ((await load()).refresh) await (await authedClient()).patch('/me/preferences', { ui_language: lang }).catch(() => undefined);
}

// ---------------- 当前视频（F07.1） ----------------

const SITE = /^https:\/\/(www\.youtube\.com|x\.com|twitter\.com)\//;
const selections = new Map<number, string>();
let catalog: { languages: string[]; domains: string[]; customDomainMax: number } | null = null;

async function detectInTab(tab: chrome.tabs.Tab): Promise<Detect> {
  if (tab.id === undefined || !tab.url || !SITE.test(tab.url)) return { status: 'none' };
  const ask = () => chrome.tabs.sendMessage(tab.id!, { type: 'vco.detect' }) as Promise<Detect | undefined>;
  try {
    return (await ask()) ?? { status: 'unrecognized' };
  } catch {
    // 页面环境脚本在插件重新加载后仍留在页面里：不重复挂接，也不靠网页上的全局标记（S2b）
    try {
      const main = tab.url.includes('youtube.com') ? 'youtube-main.js' : 'x-main.js';
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
      const has = await (chrome.tabs.sendMessage(tab.id, { type: 'vco.main.check' }) as Promise<{ ok?: boolean } | undefined>).then((r) => r?.ok === true, () => false);
      if (!has) await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: [main], world: 'MAIN' });
      return (await ask()) ?? { status: 'unrecognized' };
    } catch {
      return { status: 'unrecognized' };
    }
  }
}

function resolveBody(c: Candidate) {
  return {
    platform: c.platform,
    platform_video_id: c.videoId,
    media_variant: '',
    post_id: c.postId,
    duration_ms: c.durationMs,
    probe: { is_live: c.isLive, playable: c.playable, captions_known: c.captionsKnown, caption_tracks: c.tracks },
  };
}

async function tabOf(tabId?: number): Promise<chrome.tabs.Tab | undefined> {
  if (tabId !== undefined) return chrome.tabs.get(tabId).catch(() => undefined);
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

async function leftAudio(): Promise<Record<string, string>> {
  return ((await chrome.storage.session.get('leftAudio')).leftAudio as Record<string, string> | undefined) ?? {};
}

async function setLeftAudio(tabId: number, jobId: string | null): Promise<void> {
  await serial(async () => {
    const idx = await leftAudio();
    if (jobId) idx[String(tabId)] = jobId;
    else delete idx[String(tabId)];
    await chrome.storage.session.set({ leftAudio: idx });
  });
}

async function feedNotes(tabId: number | undefined): Promise<FeedNote[]> {
  const last = Object.entries(await jobIndex()).filter(([k]) => k.startsWith('x:')).at(-1)?.[1];
  const job = last ? await (await authedClient()).get(`/jobs/${last}`).catch(() => null) : null;
  return feedNoteKinds(job, tabId === undefined ? undefined : (await leftAudio())[String(tabId)]);
}

async function videoView(select?: string, tabId?: number): Promise<VideoView> {
  const view: VideoView = { detect: { status: 'none' }, candidate: null, resolved: null, languages: [], domains: [], customDomainMax: 200, defaults: { targetLanguage: null, domain: null }, error: null, job: null, overlay: { connected: false, hidden: false }, saved: null, replay: null };
  const tab = await tabOf(tabId);
  if (!tab) return view;
  view.detect = await detectInTab(tab);
  if (view.detect.status === 'x_feed') {
    view.feedNotes = await feedNotes(tab.id);
    return view;
  }
  if (view.detect.status !== 'ok') return view;
  const { candidates, selected } = view.detect;
  if (select && tab.id !== undefined && candidates.some((c) => c.key === select)) selections.set(tab.id, select);
  const remembered = tab.id !== undefined ? selections.get(tab.id) : undefined;
  view.candidate = candidates.find((c) => c.key === remembered) ?? candidates[selected] ?? candidates[0];
  if (tab.id !== undefined) {
    view.overlay = await overlayState(tab.id, view.candidate.key);
    view.replay = replayNotice(tab.id);
  }
  view.saved = (await savedIndex())[view.candidate.key] ?? null;
  try {
    const api = await authedClient();
    const server = await serverOf();
    const pub = createClient({ baseUrl: server });
    const [resolved, prefs, cat] = await Promise.all([
      api.post('/videos/resolve', resolveBody(view.candidate)),
      api.get('/me/preferences'),
      catalog ??
        Promise.all([pub.get('/languages'), pub.get('/domains')]).then(([l, d]) => ({
          languages: l.items.map((i) => i.tag),
          domains: d.items,
          customDomainMax: Number((d.custom as { max_length?: number }).max_length ?? 200),
        })),
    ]);
    catalog = cat;
    Object.assign(view, cat);
    view.resolved = resolved;
    view.defaults = { targetLanguage: prefs.default_target_language ?? null, domain: prefs.default_domain ?? null };
    const jobId = (await jobIndex())[view.candidate.key];
    if (jobId) view.job = await api.get(`/jobs/${jobId}`).catch(() => null);
  } catch (e) {
    if (e instanceof ApiError && (e.code === 'auth.session_expired' || e.code === 'auth.required')) {
      await forgetSession();
      view.error = 'auth';
    } else view.error = 'server';
  }
  return view;
}

// ---------------- 开始翻译 ----------------

async function jobIndex(): Promise<Record<string, string>> {
  return ((await chrome.storage.session.get('jobs')).jobs as Record<string, string> | undefined) ?? {};
}

async function rememberJob(key: string, jobId: string): Promise<void> {
  await serial(async () => {
    // 与任务记录在同一次排队里一起改（C5）
    const saved = await savedIndex();
    delete saved[key];
    const idx = await jobIndex();
    delete idx[key];
    idx[key] = jobId;
    const keys = Object.keys(idx);
    for (const k of keys.slice(0, Math.max(0, keys.length - 50))) delete idx[k];
    await chrome.storage.session.set({ saved, jobs: idx });
  });
}

function withStarts<T>(fn: (m: PendingStarts) => T): Promise<T> {
  return serial(async () => {
    const m = ((await chrome.storage.session.get('startKeys')).startKeys as PendingStarts | undefined) ?? {};
    const r = fn(m);
    await chrome.storage.session.set({ startKeys: m });
    return r;
  });
}

async function createJob(api: ApiClient, video: string, body: Schemas['JobCreate']): Promise<Schemas['JobCreateOut']> {
  const pick = await withStarts((m) => pickStart(m, video, body, Date.now(), () => crypto.randomUUID()));
  let created: Schemas['JobCreateOut'];
  try {
    created = await api.post('/jobs', pick.body as Schemas['JobCreate'], { 'Idempotency-Key': pick.key });
  } catch (e) {
    if (!unanswered(e)) await withStarts((m) => dropStart(m, video, pick.key));
    throw e;
  }
  await withStarts((m) => dropStart(m, video, pick.key));
  return pick.reused && created.job && isJobEnded(created.job.status as JobStatus) ? createJob(api, video, body) : created;
}

function continueOf(msg: Extract<PopupRequest, { type: 'start' }>): string | undefined {
  return !msg.force && !msg.continueShared && typeof msg.continueVersion === 'string' && VERSION_ID.test(msg.continueVersion) ? msg.continueVersion : undefined;
}

function continueSharedOf(msg: Extract<PopupRequest, { type: 'start' }>): string | undefined {
  return !msg.force && msg.continueShared === true && typeof msg.continueVersion === 'string' && VERSION_ID.test(msg.continueVersion) ? msg.continueVersion : undefined;
}

async function startJob(msg: Extract<PopupRequest, { type: 'start' }>, tabId?: number): Promise<StartResult> {
  const view = await videoView(msg.select, tabId);
  const c = view.candidate;
  // videoView 显示时会退回当前视频，开始时不能这样（ISS-088）；“正在加载”不是视频变了（PLAN-006-v2-ISS-088-089-r1）
  if (msg.select && c?.key !== msg.select) return { result: view.detect.status === 'loading' ? 'notready' : 'moved' };
  const probe = view.resolved?.probe;
  const tab = await tabOf(tabId);
  if (!c || !view.resolved || !probe || probe.unavailable_reason || !probe.source_path || tab?.id === undefined) return { result: 'unavailable' };
  if (view.job && !isJobEnded(view.job.status)) return { result: 'job', job: view.job };
  if (probe.source_path === 'audio') return startAudio(msg, view, c, tab.id);
  // 先取字幕：取不到不建任务、不花钱
  let cap: CaptionResult | CaptionError;
  try {
    cap = ((await chrome.tabs.sendMessage(tab.id, { type: 'vco.captions', videoId: c.videoId, source: msg.source, target: msg.target })) as CaptionResult | CaptionError | undefined) ?? { ok: false, reason: 'no_response' };
  } catch {
    cap = { ok: false, reason: 'no_content_script' };
  }
  if (!cap.ok) return { result: 'capture', reason: cap.reason };
  const api = await authedClient();
  // 停止并切换：旧任务在录音的也停掉（C5）
  if (msg.stopActive && /^job_[a-z0-9]{1,40}$/.test(msg.stopActive)) {
    const stopped = await api.post(`/jobs/${msg.stopActive}/cancel`).catch(() => null);
    if (stopped) {
      noteStatus(stopped.id, stopped.status as JobStatus);
      await stopCaptureFor(stopped.id);
    }
  }
  try {
    const profiles = await api.get('/model-profiles');
    const translation = profiles.items.find((p) => p.purpose === 'translation');
    const created = await createJob(api, c.key, {
      video_id: view.resolved.video.id,
      source_language: msg.source,
      target_language: msg.target,
      domain: { id: msg.domain, custom_text: msg.domain === 'custom' ? (msg.customText ?? '') : null },
      translation_profile_id: translation?.id ?? null,
      source_path: cap.kind === 'auto' ? 'platform_auto' : 'human_caption', // ISS-085
      force_regenerate: !!msg.force,
      continue_version_id: continueOf(msg),
      continue_shared_version_id: continueSharedOf(msg),
      initial_position_ms: c.currentMs,
      video_meta: { title: c.title, author: c.author, cover_url: c.thumb, duration_ms: c.durationMs },
    });
    if (created.cache_hit || !created.job) return { result: 'cache' };
    const job = created.job;
    await rememberJob(c.key, job.id);
    // 被拒绝时任务已由后端结束
    try {
      const up = await api.post(`/jobs/${job.id}/source-track`, { platform: c.platform, language: cap.lang, kind: cap.kind ?? 'manual', auto_translated: false, label: cap.label, cues: cap.cues });
      if (!up.accepted) return up.job.error_code === 'source.changed' ? { result: 'changed', job: up.job } : { result: 'rejected', job: up.job };
      await rememberSource(job.id, cap.cues).catch(() => undefined);
      await announceJob(tab.id, c.key, overlayDeps);
      await settleAuto(tab.id, c.key);
      return { result: 'job', job: up.job };
    } catch (e) {
      await api.post(`/jobs/${job.id}/cancel`).catch(() => undefined);
      return { result: uploadFailure(e) };
    }
  } catch (e) {
    if (e instanceof ApiError && e.code === 'job.active_exists') return { result: 'active', activeJobId: typeof e.details.active_job_id === 'string' ? e.details.active_job_id : undefined };
    if (e instanceof ApiError && e.code === 'version.not_continuable') return { result: 'notcontinuable' };
    return { result: 'error' };
  }
}

// ---------------- 录视频声音、边看边出（F07.3） ----------------

async function captureIndex(): Promise<Record<string, string>> {
  return ((await chrome.storage.session.get('captures')).captures as Record<string, string> | undefined) ?? {};
}

/** 旧任务的迟到回应不清掉新任务的登记（第二次审查发现 5） */
async function clearCaptureIf(tabId: number, jobId: string): Promise<void> {
  await serial(async () => {
    const idx = await captureIndex();
    if (idx[String(tabId)] !== jobId) return;
    delete idx[String(tabId)];
    await chrome.storage.session.set({ captures: idx });
  });
}

async function setCapture(tabId: number, jobId: string | null): Promise<void> {
  await serial(async () => {
    const idx = await captureIndex();
    if (jobId) idx[String(tabId)] = jobId;
    else delete idx[String(tabId)];
    await chrome.storage.session.set({ captures: idx });
  });
}

async function startAudio(msg: Extract<PopupRequest, { type: 'start' }>, view: VideoView, c: Candidate, tabId: number): Promise<StartResult> {
  // 浏览器做不了语音检测与压缩：不建任务、不花钱（S3-Q4）
  if (!(await segReady(OPUS_CHECK_BITRATE))) return { result: 'noaudio', reason: 'unsupported' };
  let prep: { ok: boolean; reason?: string } | undefined;
  try {
    prep = await chrome.tabs.sendMessage(tabId, { type: 'vco.capture.prepare', key: c.key });
  } catch {
    prep = { ok: false, reason: 'no_content_script' };
  }
  if (!prep?.ok) return prep?.reason === 'no_audio' || prep?.reason === 'unsupported' ? { result: 'noaudio', reason: prep.reason } : { result: 'capture', reason: prep?.reason ?? 'no_response' };
  const api = await authedClient();
  if (msg.stopActive && /^job_[a-z0-9]{1,40}$/.test(msg.stopActive)) {
    const stopped = await api.post(`/jobs/${msg.stopActive}/cancel`).catch(() => null);
    if (stopped) {
      noteStatus(stopped.id, stopped.status as JobStatus);
      await stopCaptureFor(stopped.id);
    }
  }
  try {
    const profiles = await api.get('/model-profiles');
    const translation = profiles.items.find((p) => p.purpose === 'translation');
    const asr = profiles.items.find((p) => p.purpose === 'asr');
    const created = await createJob(api, c.key, {
      video_id: view.resolved!.video.id,
      source_language: msg.source,
      target_language: msg.target,
      domain: { id: msg.domain, custom_text: msg.domain === 'custom' ? (msg.customText ?? '') : null },
      translation_profile_id: translation?.id ?? null,
      asr_profile_id: asr?.id ?? null,
      source_path: 'audio',
      audio_upload: 'segments', // ISS-181 S3
      force_regenerate: !!msg.force,
      continue_version_id: continueOf(msg),
      continue_shared_version_id: continueSharedOf(msg),
      initial_position_ms: c.currentMs,
      video_meta: { title: c.title, author: c.author, cover_url: c.thumb, duration_ms: c.durationMs },
    });
    if (created.cache_hit || !created.job) {
      void chrome.tabs.sendMessage(tabId, { type: 'vco.capture.discard' }).catch(() => undefined);
      return { result: 'cache' };
    }
    const job = created.job;
    await rememberJob(c.key, job.id);
    // 独立审查 B8
    const prev = (await captureIndex())[String(tabId)];
    if (prev && prev !== job.id) await endCapture(prev, 'navigate');
    await setCapture(tabId, job.id);
    // 字幕缓冲读不到偏好时按开
    const prefs = await api.get('/me/preferences').catch(() => null);
    // uiLang：浮窗还没收到任务会话时（如第一次预读的盖板）也按你的界面语言显示
    const begun = (await chrome.tabs.sendMessage(tabId, { type: 'vco.capture.begin', key: c.key, jobId: job.id, audio: job.audio, buffering: prefs?.subtitle_buffering !== false, uiLang: uiLangOf(await load()) }).catch(() => null)) as { ok?: boolean } | null;
    if (!begun?.ok) {
      await setCapture(tabId, null);
      await api.post(`/jobs/${job.id}/cancel`).catch(() => undefined);
      return { result: 'error' };
    }
    await announceJob(tabId, c.key, overlayDeps);
    await settleAuto(tabId, c.key);
    return { result: 'job', job };
  } catch (e) {
    void chrome.tabs.sendMessage(tabId, { type: 'vco.capture.discard' }).catch(() => undefined);
    if (e instanceof ApiError && e.code === 'job.active_exists') return { result: 'active', activeJobId: typeof e.details.active_job_id === 'string' ? e.details.active_job_id : undefined };
    if (e instanceof ApiError && e.code === 'version.not_continuable') return { result: 'notcontinuable' };
    return { result: 'error' };
  }
}

async function stopCaptureFor(jobId: string): Promise<void> {
  const idx = await captureIndex();
  for (const [tab, id] of Object.entries(idx)) {
    if (id !== jobId) continue;
    await chrome.tabs.sendMessage(Number(tab), { type: 'vco.capture.stop', jobId, notify: false }).catch(() => undefined);
    await clearCaptureIf(Number(tab), jobId); // C5 审查低-3
  }
}

async function endCapture(jobId: string, reason: EndReason): Promise<void> {
  await (await authedClient()).post(`/jobs/${jobId}/capture-end`, { reason }).catch(() => undefined);
}

type AudioMsg =
  | { type: 'vco.audio.segment'; jobId: string; body: ChunkBody }
  | { type: 'vco.audio.end'; jobId: string; reason: string }
  | { type: 'vco.audio.beat'; jobId: string; positionMs: number; rate: number; at?: number; prefetchFailure?: string; waiting?: boolean };

const END_REASONS = new Set(['user', 'ended', 'navigate', 'closed', 'logout', 'error']);
/** 与契约 PlaybackIn.prefetch_failure 一致（ISS-053） */
type PrefetchFailure = NonNullable<Schemas['PlaybackIn']['prefetch_failure']>;
const PREFETCH_FAILURES = new Set(['timeout', 'page_interrupted', 'seek_back', 'no_track', 'error']);

async function onAudio(msg: AudioMsg, tabId: number): Promise<unknown> {
  if (typeof msg.jobId !== 'string' || (await captureIndex())[String(tabId)] !== msg.jobId) return { ok: false, retry: false, code: 'not_capturing' };
  if (!(await load()).refresh) return { ok: false, retry: false, code: 'auth' };
  const api = await authedClient();
  switch (msg.type) {
    case 'vco.audio.segment':
      try {
        const r = await api.post(`/jobs/${msg.jobId}/audio-segments`, msg.body);
        return { ok: true, format: r.format }; // ISS-181 S3 D7
      } catch (e) {
        if (e instanceof ApiError) {
          if (e.code === 'audio.not_accepting' || e.code === 'audio.chunk_conflict' || e.code === 'not_found' || e.code === 'request.invalid') {
            const status = typeof e.details.status === 'string' ? e.details.status : undefined;
            if (status !== 'blocked_configuration' && e.code !== 'request.invalid') await clearCaptureIf(tabId, msg.jobId);
            return { ok: false, retry: false, code: e.code, status };
          }
          if (isAuth(e)) return { ok: false, retry: false, code: 'auth' };
          if (e.code === 'audio.rate_limited') {
            const s = e.details.retry_after_s;
            return { ok: false, retry: true, code: e.code, ...(typeof s === 'number' ? { retryAfterS: s } : {}) };
          }
        }
        return { ok: false, retry: true };
      }
    case 'vco.audio.end':
      await clearCaptureIf(tabId, msg.jobId);
      // PLAN-006-v2-ISS-088-089-v2
      if (msg.reason === 'navigate') await setLeftAudio(tabId, msg.jobId);
      await endCapture(msg.jobId, END_REASONS.has(msg.reason) ? (msg.reason as EndReason) : 'error');
      return { ok: true };
    case 'vco.audio.beat': {
      const reason = typeof msg.prefetchFailure === 'string' && PREFETCH_FAILURES.has(msg.prefetchFailure) ? (msg.prefetchFailure as PrefetchFailure) : undefined;
      // 新旧标记用页面读位置那一刻的时间（不是这里等完几步之后的时间），拖动前后的位置先后不会颠倒（C4，R-P2-21）
      const body = { position_ms: Math.max(0, Math.round(Number(msg.positionMs) || 0)), rate: Math.min(4, Math.max(0.25, Number(msg.rate) || 1)), epoch: beatEpoch(msg.at, Date.now()), ...(reason ? { prefetch_failure: reason } : {}), ...(msg.waiting === true ? { waiting: true } : {}) };
      await api.post(`/jobs/${msg.jobId}/playback`, body).catch(() => undefined);
      return { ok: true };
    }
  }
  return { ok: false, retry: false };
}

chrome.runtime.onMessage.addListener((msg: AudioMsg, sender, reply) => {
  // 只接受本插件内容脚本（来自标签页）的录音消息
  if (sender.id !== chrome.runtime.id || sender.tab?.id === undefined || typeof msg?.type !== 'string' || !msg.type.startsWith('vco.audio.')) return false;
  void onAudio(msg, sender.tab.id).then(reply, () => reply({ ok: false, retry: true }));
  return true;
});

// ---------------- 插件隐藏页面：语音检测、切段、压缩（ISS-181 S3 D2） ----------------

const OFFSCREEN = 'offscreen.html';
let creating: Promise<void> | null = null;

async function ensureOffscreen(): Promise<void> {
  if (await chrome.offscreen.hasDocument()) return;
  creating ??= chrome.offscreen
    .createDocument({ url: OFFSCREEN, reasons: [chrome.offscreen.Reason.WORKERS], justification: 'Detect speech and compress video audio before upload.' })
    .catch((e) => {
      if (!String(e).includes('Only a single offscreen')) throw e; // 别处刚建好
    })
    .finally(() => (creating = null));
  await creating;
}

async function segReady(bitrate: number): Promise<boolean> {
  try {
    await ensureOffscreen();
    const r = (await chrome.runtime.sendMessage({ type: 'vco.seg.check', bitrate })) as { ok?: boolean } | undefined;
    return r?.ok === true;
  } catch {
    return false;
  }
}

const tails = new Map<string, Promise<unknown>>();

function uploadTail(jobId: string, body: SegmentBody): void {
  const p = (async () => {
    if (!(await load()).refresh) return;
    const api = await authedClient();
    for (let i = 0; i < 3; i++) {
      try {
        await api.post(`/jobs/${jobId}/audio-segments`, { ...body, gap_ms: 0 });
        return;
      } catch (e) {
        if (e instanceof ApiError && !e.retryable) return;
        await new Promise((r) => setTimeout(r, 300));
      }
    }
  })();
  const all = Promise.all([tails.get(jobId), p]);
  tails.set(jobId, all);
  void all.finally(() => tails.get(jobId) === all && tails.delete(jobId));
}

chrome.runtime.onMessage.addListener((msg: { type?: string; jobId?: unknown; body?: SegmentBody }, sender, reply) => {
  if (sender.id !== chrome.runtime.id) return false;
  if (msg?.type === 'vco.seg.ensure' && sender.tab?.id !== undefined) {
    void ensureOffscreen().then(() => reply({ ok: true }), () => reply({ ok: false }));
    return true;
  }
  if (msg?.type === 'vco.seg.tail' && sender.url === chrome.runtime.getURL(OFFSCREEN) && typeof msg.jobId === 'string' && msg.body) {
    uploadTail(msg.jobId, msg.body);
    return false;
  }
  return false;
});

// 关标签页：内容脚本来不及发采集结束时由这里兜底
chrome.tabs.onRemoved.addListener((tabId) => {
  void (async () => {
    const jobId = (await captureIndex())[String(tabId)];
    if (!jobId) return;
    await clearCaptureIf(tabId, jobId);
    // 先等隐藏页面交来的尾巴上传完：通知采集结束后后端就不再收了
    await new Promise((r) => setTimeout(r, 300));
    await Promise.race([tails.get(jobId), new Promise((r) => setTimeout(r, 1200))]);
    await endCapture(jobId, 'closed');
  })();
});

// 独立审查 B2；页内换地址（单页跳转）也有这个信号，录音还在就不管（页面自己处理换视频）
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status !== 'loading') return;
  void (async () => {
    const jobId = (await captureIndex())[String(tabId)];
    if (!jobId) return;
    await new Promise((r) => setTimeout(r, 1500));
    const alive = (await chrome.tabs.sendMessage(tabId, { type: 'vco.capture.alive' }).catch(() => null)) as { jobId?: string | null } | null;
    if (alive?.jobId === jobId || (await captureIndex())[String(tabId)] !== jobId) return;
    await clearCaptureIf(tabId, jobId);
    await endCapture(jobId, 'navigate');
  })();
});

async function endAllCaptures(reason: EndReason): Promise<void> {
  const idx = await captureIndex();
  for (const [tab, jobId] of Object.entries(idx)) {
    await chrome.tabs.sendMessage(Number(tab), { type: 'vco.capture.stop', jobId, notify: false }).catch(() => undefined);
    await endCapture(jobId, reason);
  }
  await serial(() => chrome.storage.session.remove('captures'));
}

// ---------------- 已保存字幕（F09.1） ----------------

const isAuth = (e: unknown) => e instanceof ApiError && (e.code === 'auth.session_expired' || e.code === 'auth.required');
const DOMAIN_IDS = /^[a-z]{2,20}$/;

async function lookup(msg: Extract<PopupRequest, { type: 'lookup' }>): Promise<LookupResult> {
  if (typeof msg.videoId !== 'string' || !/^[a-z]{2,5}_[a-z0-9]{1,40}$/.test(msg.videoId) || typeof msg.target !== 'string' || !msg.target || typeof msg.domain !== 'string' || !DOMAIN_IDS.test(msg.domain)) return { result: 'invalid' };
  const custom = msg.domain === 'custom' ? String(msg.customText ?? '').trim() : null;
  if (msg.domain === 'custom' && !custom) return { result: 'none' };
  try {
    const r = await (await authedClient()).post('/subtitle-matches', { video_id: msg.videoId, source_language: msg.source || 'auto', target_language: msg.target, domain: { id: msg.domain, custom_text: custom } });
    if (r.active_job) return { result: 'active', job: r.active_job };
    // 旧后端没有 others（ISS-258）：照旧工作
    const others = r.others ?? [];
    return r.match || r.shared || others.length ? { result: 'found', match: r.match, shared: r.shared ?? null, others, othersTotal: r.others_total ?? others.length } : { result: 'none' };
  } catch (e) {
    if (isAuth(e)) {
      await forgetSession();
      return { result: 'auth' };
    }
    if (e instanceof ApiError && e.status === 422) return { result: 'invalid' };
    return { result: 'error' };
  }
}

async function loadSaved(msg: Extract<PopupRequest, { type: 'loadSaved' }>): Promise<LoadResult> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id === undefined || typeof msg.key !== 'string' || typeof msg.versionId !== 'string' || !VERSION_ID.test(msg.versionId)) return { result: 'unavailable' };
  try {
    const api = await authedClient();
    if (msg.shared) {
      // F11.2：先拿到授权（后端在锁里确认还在共享）
      const c = (await videoView(msg.key, tab.id)).candidate;
      if (!c || c.key !== msg.key) return { result: 'unavailable' };
      await api.post(`/subtitle-versions/${msg.versionId}/reuse`, { video_meta: { title: c.title, author: c.author, cover_url: c.thumb, duration_ms: c.durationMs } });
    }
    const data = await api.get(`/subtitle-versions/${msg.versionId}/cues`);
    if (savedKey(data.video) !== msg.key) return { result: 'unavailable' };
    primeSaved(data);
    await rememberSaved(msg.key, data.version);
    await announceJob(tab.id, msg.key, overlayDeps);
    return { result: 'ok', version: data.version };
  } catch (e) {
    if (isAuth(e)) {
      await forgetSession();
      return { result: 'auth' };
    }
    if (e instanceof ApiError && e.code === 'not_found') return { result: 'unavailable' };
    return { result: 'error' };
  }
}

// ---------------- 资料库“在原站接着生成”：打开后自动开始（F10.7-v2，原型 PROTO-001-v12） ----------------

interface AutoTab {
  versionId: string;
  stage: 'open' | 'wait';
  /** 网站说明框里你同意停止的那一个，只停止它（F10.7-v2 Q1） */
  stopActive?: string;
}

async function autoTabs(): Promise<Record<string, AutoTab>> {
  return ((await chrome.storage.session.get('autoTabs')).autoTabs as Record<string, AutoTab> | undefined) ?? {};
}

async function setAuto(tabId: number, a: AutoTab | null): Promise<void> {
  await serial(async () => {
    const m = await autoTabs();
    if (a) m[String(tabId)] = a;
    else delete m[String(tabId)];
    await chrome.storage.session.set({ autoTabs: m });
  });
}

async function continueFromSite(msg: { versionId?: unknown; ms?: unknown; stopActive?: unknown }): Promise<{ ok: boolean; reason?: string }> {
  if (typeof msg.versionId !== 'string' || !VERSION_ID.test(msg.versionId)) return { ok: false, reason: 'bad_request' };
  const ms = typeof msg.ms === 'number' && Number.isFinite(msg.ms) && msg.ms >= 0 ? Math.round(msg.ms) : 0;
  if (!(await load()).refresh) return { ok: false, reason: 'login' };
  let data: VersionCuesOut;
  try {
    data = await (await authedClient()).get(`/subtitle-versions/${msg.versionId}/cues`);
  } catch (e) {
    if (e instanceof ApiError && (e.code === 'auth.session_expired' || e.code === 'auth.required')) return { ok: false, reason: 'login' };
    return { ok: false, reason: e instanceof ApiError && e.code === 'not_found' ? 'not_found' : 'error' };
  }
  const url = replayUrl(data.video.canonical_url, msg.versionId, ms);
  if (!SITE.test(url)) return { ok: false, reason: 'bad_request' };
  primeSaved(data);
  const tab = await chrome.tabs.create({ url });
  const stopActive = typeof msg.stopActive === 'string' && /^job_[a-z0-9]{1,40}$/.test(msg.stopActive) ? msg.stopActive : undefined;
  if (tab.id !== undefined) await setAuto(tab.id, { versionId: msg.versionId, stage: 'open', stopActive });
  return { ok: true };
}

async function autoLoaded(tabId: number, key: string): Promise<void> {
  const a = (await autoTabs())[String(tabId)];
  if (!a || a.stage !== 'open') return;
  const v = (await savedIndex())[key];
  if (!v || v.id !== a.versionId) return;
  if (v.status === 'complete') return autoDone(tabId, key, 'done');
  const jobs = await (await authedClient()).get('/jobs?limit=20').catch(() => ({ items: [] as Job[] }));
  const busy = jobs.items.find((j) => j.version_id === v.id && !isJobEnded(j.status as JobStatus));
  if (busy) return autoDone(tabId, key, busy.status === 'blocked_configuration' ? 'failed' : 'busy'); // 独立审查低 7
  const view = await videoView(key, tabId);
  if (view.resolved?.probe?.source_path === 'audio') {
    // 查询期间你可能已在面板开始（独立审查低 4）
    const now = (await autoTabs())[String(tabId)];
    if (!now || now.stage !== 'open' || now.versionId !== a.versionId) return;
    await setAuto(tabId, { ...a, stage: 'wait' });
    sendAutoNote(tabId, key, 'waiting');
    armAutoPlay(tabId, key);
    return;
  }
  await autoGo(tabId, key);
}

async function autoDone(tabId: number, key: string, note: AutoNote): Promise<void> {
  await setAuto(tabId, null);
  sendAutoNote(tabId, key, note);
}

async function autoGo(tabId: number, key: string): Promise<void> {
  const a = (await autoTabs())[String(tabId)];
  if (!a) return;
  await setAuto(tabId, null); // 只开始一次
  const v = (await savedIndex())[key];
  if (!v || v.id !== a.versionId) return;
  const view = await videoView(key, tabId);
  const probe = view.resolved?.probe;
  if (continueState(v, currentSource(probe), !!probe?.unavailable_reason) !== 'ok') return sendAutoNote(tabId, key, 'failed');
  const msg = { type: 'start' as const, select: key, source: continueSource('auto', v), target: v.target_language, domain: v.domain.id, customText: v.domain.custom_text ?? '', continueVersion: v.id };
  let r = await startJob(msg, tabId).catch(() => ({ result: 'error' }) as StartResult);
  // 只停止网站说明框里你同意停止的那一个（F10.7-v2 Q1）
  if (r.result === 'active' && a.stopActive && r.activeJobId === a.stopActive) r = await startJob({ ...msg, stopActive: a.stopActive }, tabId).catch(() => ({ result: 'error' }) as StartResult);
  sendAutoNote(tabId, key, autoStartNote(r));
}

async function settleAuto(tabId: number, key: string): Promise<void> {
  const a = (await autoTabs())[String(tabId)];
  if (!a) return;
  await setAuto(tabId, null);
  sendAutoNote(tabId, key, 'started');
}

chrome.tabs.onRemoved.addListener((tabId) => void setAuto(tabId, null).catch(() => undefined));

// ---------------- 消息 ----------------

chrome.runtime.onMessage.addListener((msg: PopupRequest, sender, reply) => {
  // 只接受插件自己的页面（面板、插件内页面）；网页与内容脚本的 sender.url 不是插件地址
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(''))) return false;
  (async () => {
    switch (msg.type) {
      case 'state':
        return popupState();
      case 'login':
        void startLogin().catch(() => undefined);
        return { ok: true };
      case 'logout':
        await logout();
        return { ok: true };
      case 'setUiLang':
        if (isUiLang(msg.lang)) await setUiLang(msg.lang);
        return { ok: true };
      case 'openPage': {
        const path = msg.path.startsWith('/') ? msg.path : '/';
        await chrome.tabs.create({ url: `${await serverOf()}${path}` });
        return { ok: true };
      }
      case 'detect':
        return videoView(typeof msg.select === 'string' ? msg.select : undefined);
      case 'openYoutube': {
        // 只打开由视频编号重新构造的 YouTube 链接
        const id = typeof msg.url === 'string' ? youtubeIdFromUrl(msg.url) : null;
        const url = id ? youtubeUrl(id) : null;
        if (url) await chrome.tabs.create({ url });
        return { ok: !!url };
      }
      case 'openPost': {
        // 只接受帖子编号，自己拼成帖子地址，在当前标签页打开（Q4）
        const id = typeof msg.postId === 'string' && X_ID.test(msg.postId) ? msg.postId : null;
        const tab = id ? await tabOf() : undefined;
        if (!id || tab?.id === undefined) return { ok: false };
        await chrome.tabs.update(tab.id, { url: `https://x.com/i/status/${id}` });
        return { ok: true };
      }
      case 'start':
        return startJob(msg);
      case 'lookup':
        return lookup(msg);
      case 'loadSaved':
        return loadSaved(msg);
      case 'job':
        if (typeof msg.jobId !== 'string' || !/^job_[a-z0-9]{1,40}$/.test(msg.jobId)) return null;
        return (await authedClient()).get(`/jobs/${msg.jobId}`).catch(() => null);
      case 'cancel': {
        if (typeof msg.jobId !== 'string' || !/^job_[a-z0-9]{1,40}$/.test(msg.jobId)) return null;
        const job = await (await authedClient()).post(`/jobs/${msg.jobId}/cancel`).catch(() => null);
        if (job) {
          noteStatus(job.id, job.status as JobStatus);
          await stopCaptureFor(job.id);
        }
        return job;
      }
      case 'captureState': {
        if (typeof msg.jobId !== 'string') return { paused: null };
        const tab = Object.entries(await captureIndex()).find(([, id]) => id === msg.jobId)?.[0];
        if (!tab) return { paused: null };
        const r = (await chrome.tabs.sendMessage(Number(tab), { type: 'vco.capture.alive' }).catch(() => null)) as { jobId?: string | null; paused?: boolean | null; ahead?: boolean | null } | null;
        return r?.jobId === msg.jobId ? { paused: !!r.paused, ahead: !!r.ahead } : { paused: null, ahead: null };
      }
      case 'resume': {
        if (typeof msg.jobId !== 'string' || !/^job_[a-z0-9]{1,40}$/.test(msg.jobId)) return null;
        const job = await (await authedClient()).post(`/jobs/${msg.jobId}/resume`).catch(() => null);
        if (job) noteStatus(job.id, job.status as JobStatus);
        return job;
      }
      case 'overlay': {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (tab?.id === undefined || typeof msg.key !== 'string') return { ok: false };
        await setOverlayVisible(tab.id, msg.key, !!msg.on);
        return { ok: true };
      }
      case 'popupOpened':
        await clear(['loginNotice']);
        await setBadge(false);
        return { ok: true };
    }
  })().then(reply, () => reply({ ok: false }));
  return true;
});

type ExternalMsg = { type: 'vco.continue'; versionId?: unknown; ms?: unknown; stopActive?: unknown } | { type: 'vco.status' } | { type: 'vco.login.begin' } | { type: 'vco.auth.code'; code: string } | { type: 'vco.setUiLang'; lang: string } | { type: 'vco.logout' } | { type: 'vco.setServer'; serverOrigin: string };

chrome.runtime.onMessageExternal.addListener((msg: ExternalMsg, sender, reply) => {
  (async () => {
    const server = await serverOf();
    // 只信任当前服务的网站（manifest 已限制可发消息的来源，这里再按当前服务核对一次）
    if (!sender.origin || sender.origin !== new URL(server).origin) return undefined;
    switch (msg?.type) {
      case 'vco.continue':
        return continueFromSite(msg);
      case 'vco.status':
        void flushFresh().catch(() => undefined);
        return { installed: true, version: chrome.runtime.getManifest().version, build: buildOf(chrome.runtime.getManifest().version_name), installType: await installType(), pinned: await pinned(), loggedIn: !!(await load()).refresh, serverOrigin: server };
      case 'vco.login.begin': {
        // 校验串只留在插件内
        if (!(await readyToLogin())) return undefined; // 有没补完的退出：不跟随登录（F04.11）
        const { verifier, challenge } = await pkcePair();
        await save({ pending: { verifier, startedAt: Date.now(), fromWeb: true } });
        return { challenge };
      }
      case 'vco.auth.code':
        if (typeof msg.code !== 'string' || msg.code.length > 200) return { ok: false };
        return finishLogin(msg.code);
      case 'vco.setUiLang':
        if (isUiLang(msg.lang)) await save({ uiLang: msg.lang });
        return { ok: true };
      case 'vco.logout':
        await logout();
        return { ok: true };
      case 'vco.setServer': {
        let origin: string;
        try {
          const u = new URL(msg.serverOrigin);
          if (u.protocol !== 'https:' && u.origin !== DEFAULT_SERVER) return { ok: false };
          origin = u.origin;
        } catch {
          return { ok: false };
        }
        // 两边账户与数据互不相通：先退出当前服务，不迁移任何凭据
        await logout();
        await save({ server: origin });
        return { ok: true };
      }
      default:
        return undefined;
    }
  })().then(reply, () => reply(undefined));
  return true;
});

// ---------------- 看板数据：安装与看字幕时长（F18.1b） ----------------

const rejected = (e: unknown) => e instanceof ApiError && e.status >= 400 && e.status < 500 && e.status !== 401 && e.status !== 429;

function statsClient(server: string, loggedIn: boolean) {
  return createClient({ baseUrl: server, getToken: () => (loggedIn ? accessToken() : null), fetchImpl: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(STATS_REQUEST_TIMEOUT_MS) }) });
}

/** 复核中-2：免得新冻结的汇总、新的登录状态要等下次插件被唤醒才报 */
function oneAtATime(run: () => Promise<void>): () => Promise<void> {
  let current: Promise<void> | null = null;
  let again = false;
  const loop = async () => {
    do {
      again = false;
      await run().catch(() => undefined);
    } while (again);
  };
  return () => {
    if (current) {
      again = true;
      return current;
    }
    current = loop().finally(() => {
      current = null;
    });
    return current;
  };
}

/** 网络请求在排队之外：不挡住看字幕时长的累计 */
const reportInstall = oneAtATime(async () => {
  {
    const s = await serial(load);
    const loggedIn = !!s.refresh;
    if (!needsReport(s.install, loggedIn)) return;
    const st = s.install!;
    let status: 'ok' | 'rejected' | 'retry' = 'ok';
    try {
      await statsClient(await serverOf(s), loggedIn).post('/extension/installs', { install_id: st.id, kind: st.kind, version: chrome.runtime.getManifest().version, browser_language: chrome.i18n.getUILanguage() });
    } catch (e) {
      status = rejected(e) ? 'rejected' : 'retry';
    }
    await serial(async () => {
      const now = await load();
      if (now.install?.id === st.id) await save({ install: afterReport(now.install, loggedIn && !!now.refresh, status) });
    });
  }
});

async function watchOwner(): Promise<WatchOwner | null> {
  const s = await load();
  return s.refresh && s.user?.id ? { user: s.user.id, server: await serverOf(s) } : null;
}

const watchStore = async (): Promise<WatchStore> => (await load()).watch ?? { queue: [] };

async function onWatchTime(items: { versionId: string; ms: number }[]): Promise<void> {
  await serial(async () => {
    const owner = await watchOwner();
    if (!owner) return;
    const now = Date.now();
    await save({ watch: rotateWatch(addWatch(await watchStore(), owner, items, now, () => crypto.randomUUID()), now, false, () => crypto.randomUUID()) });
  });
  await sendWatch();
}

async function flushWatch(): Promise<void> {
  await serial(async () => save({ watch: rotateWatch(await watchStore(), Date.now(), true, () => crypto.randomUUID()) }));
  await sendWatch();
}

/** 网络请求在排队之外：服务器慢时浮窗交来的时间照样能存下 */
const sendWatch = oneAtATime(async () => {
  {
    const owner = await watchOwner();
    const ready = await serial(async () => {
      const r = sendable(await watchStore(), owner, Date.now());
      await save({ watch: r.store });
      return r.ready;
    });
    if (!owner || !ready.length) return;
    const api = statsClient(owner.server, true);
    for (const b of ready) {
      try {
        await api.post('/usage/watch', { report_id: b.id, items: Object.entries(b.items).map(([version_id, seconds]) => ({ version_id, seconds })) });
      } catch (e) {
        if (!rejected(e)) return;
      }
      await serial(async () => save({ watch: settle(await watchStore(), b.id) }));
    }
  }
});

// ---------------- 字幕浮窗（F08.1） ----------------

const overlayDeps = {
  authedClient,
  serverOf: () => serverOf(),
  accessToken,
  loggedIn: async () => !!(await load()).refresh,
  loginGen: async () => (await load()).refresh ?? null,
  onAuthLost: async (gen: string | null) => {
    if ((await load()).refresh === (gen ?? undefined)) await forgetSession();
  },
  uiLang: async () => uiLangOf(await load()),
  jobIndex,
  onReplayLoaded: (tabId: number, key: string) => autoLoaded(tabId, key).catch(() => undefined),
  isAutoTab: async (tabId: number) => !!(await autoTabs())[String(tabId)],
  onAutoPlay: async (tabId: number, key: string) => {
    if ((await autoTabs())[String(tabId)]?.stage === 'wait') await autoGo(tabId, key).catch(() => undefined);
  },
  onAutoSlow: async (tabId: number, key: string) => {
    if ((await autoTabs())[String(tabId)]?.stage === 'wait') sendAutoNote(tabId, key, 'clickPlay');
  },
  onTabGone: (tabId: number) => setAuto(tabId, null).catch(() => undefined),
  onWatchTime: (items: { versionId: string; ms: number }[]) => onWatchTime(items).catch(() => undefined),
  onWatchFlush: () => flushWatch().catch(() => undefined),
};
installOverlayWorker(overlayDeps);

// 插件每次被唤醒都补做没完成的退出（F04.11）
void flushLogout().catch(() => undefined);
// F18.1b：上次可能是直接关掉浏览器
void reportInstall().catch(() => undefined);
void sendWatch().catch(() => undefined);
chrome.runtime.onStartup.addListener(() => {
  void flushLogout().catch(() => undefined);
  void flushWatch().catch(() => undefined);
});

chrome.runtime.onInstalled.addListener(async (details) => {
  const st = onInstalledState(details.reason, (await load()).install, () => crypto.randomUUID());
  if (st) await save({ install: st });
  void reportInstall().catch(() => undefined);
  if (details.reason === 'install') await chrome.tabs.create({ url: `${await serverOf()}/install?installed=1` });
});
