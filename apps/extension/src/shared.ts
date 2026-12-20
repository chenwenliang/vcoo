/** 说明书：docs/reference/modules.md 3.1（本机记录）、3.2（面板消息）（改这里时同步更新）。 */
import type { Job, OtherVersion, ResolveOut, SavedVersion } from '@vco/contracts';
import { fromBrowser, isUiLang, type UiLang } from '@vco/i18n';
import type { Candidate, Detect } from './detect/types';
import type { FeedNote } from './feed-notes';
import type { LogoutPending } from './logout-pending';
import type { InstallState } from './install-report';
import type { WatchStore } from './watch-report';

declare const __VCO_SERVER__: string;
export const DEFAULT_SERVER: string = __VCO_SERVER__;

export interface Stored {
  server?: string;
  refresh?: string;
  user?: { id: string; email: string | null };
  uiLang?: UiLang;
  pending?: { verifier: string; originTabId?: number; loginTabId?: number; startedAt: number; fromWeb?: boolean };
  loginNotice?: boolean;
  logoutPending?: LogoutPending[];
  install?: InstallState;
  watch?: WatchStore;
}

export async function load(): Promise<Stored> {
  return (await chrome.storage.local.get(null)) as Stored;
}

export async function save(patch: Partial<Stored>): Promise<void> {
  await chrome.storage.local.set(patch);
}

export async function clear(keys: (keyof Stored)[]): Promise<void> {
  await chrome.storage.local.remove(keys);
}

export async function serverOf(s?: Stored): Promise<string> {
  return (s ?? (await load())).server ?? DEFAULT_SERVER;
}

export function uiLangOf(s: Stored): UiLang {
  return isUiLang(s.uiLang) ? s.uiLang : fromBrowser(navigator.languages);
}

export type PopupRequest =
  | { type: 'state' }
  | { type: 'login' }
  | { type: 'logout' }
  | { type: 'setUiLang'; lang: UiLang }
  | { type: 'openPage'; path: string }
  | { type: 'popupOpened' }
  | { type: 'detect'; select?: string }
  | { type: 'openYoutube'; url: string }
  | { type: 'openPost'; postId: string }
  | { type: 'start'; select?: string; source: string; target: string; domain: string; customText?: string; stopActive?: string; force?: boolean; continueVersion?: string; continueShared?: boolean }
  | { type: 'lookup'; videoId: string; source: string; target: string; domain: string; customText?: string }
  | { type: 'loadSaved'; key: string; versionId: string; shared?: boolean }
  | { type: 'job'; jobId: string }
  | { type: 'cancel'; jobId: string }
  | { type: 'captureState'; jobId: string }
  | { type: 'resume'; jobId: string }
  | { type: 'overlay'; key: string; on: boolean };

export type StartResult =
  | { result: 'job'; job: Job }
  | { result: 'capture' | 'noaudio' | 'cache' | 'active' | 'rejected' | 'unavailable' | 'error' | 'notcontinuable' | 'changed' | 'moved' | 'notready'; job?: Job; reason?: string; activeJobId?: string };

// others：这个视频你自己其他设置的字幕（ISS-258，后端已排好序）；othersTotal 是一共几种
export type LookupResult = { result: 'found'; match: SavedVersion | null; shared: SavedVersion | null; others: OtherVersion[]; othersTotal: number } | { result: 'active'; job: Job } | { result: 'none' | 'error' | 'auth' | 'invalid' };

export type LoadResult = { result: 'ok'; version: SavedVersion } | { result: 'unavailable' | 'error' | 'auth' };

export type ReplayNotice = { kind: 'ok' | 'seekfail' | 'mismatch' | 'unavailable' | 'login' | 'failed'; ms: number | null };

export interface VideoView {
  detect: Detect;
  candidate: Candidate | null;
  resolved: ResolveOut | null;
  languages: string[];
  domains: string[];
  customDomainMax: number;
  defaults: { targetLanguage: string | null; domain: string | null };
  error: 'server' | 'auth' | null;
  job: Job | null;
  overlay: { connected: boolean; hidden: boolean };
  saved: SavedVersion | null;
  replay: ReplayNotice | null;
  feedNotes?: FeedNote[];
}

export interface PopupState {
  loggedIn: boolean;
  email: string | null;
  server: string;
  official: boolean;
  uiLang: UiLang;
  version: string;
  installType: string;
  latestVersion: string | null;
  build: string | null;
  devBuild: string | null;
  serverError: boolean;
  loginPending: boolean;
  simulated: boolean;
  replayLogin: boolean;
}

export function send<T>(msg: PopupRequest): Promise<T> {
  return chrome.runtime.sendMessage(msg) as Promise<T>;
}
