/** 说明书：docs/reference/modules.md 3.2（改这里时同步更新）。文字与 PROTO-001-v7 相同。 */
import type { SavedVersion } from '@vco/contracts';
import { languageName, type UiLang } from '@vco/i18n';
import { humanFor } from './detect/captions';
import { isUndetermined } from './detect/types';

type T = (k: string, p?: Record<string, string | number>) => string;

export function savedDate(lang: UiLang, iso: string): string {
  const d = new Date(iso);
  if (lang === 'en') return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(d);
  return lang === 'zh' ? `${d.getMonth() + 1} 月 ${d.getDate()} 日` : `${d.getMonth() + 1}月${d.getDate()}日`;
}

export function savedMeta(t: T, lang: UiLang, v: SavedVersion): string {
  const domain = v.domain.id === 'custom' ? (v.domain.custom_text ?? '') : t(`domain.${v.domain.id}`);
  return `${savedDate(lang, v.created_at)} · ${languageName(lang, v.target_language)} · ${domain}`;
}


export type SourceKind = 'human_caption' | 'platform_auto' | 'audio';

export function currentSource(probe: { source_path?: string | null; human_caption_languages: string[]; platform_auto_languages?: string[] } | null | undefined, source = 'auto'): SourceKind | null {
  if (!probe) return null;
  if (probe.source_path === 'human_caption') return humanFor(source, probe.human_caption_languages) ? 'human_caption' : null;
  if (probe.source_path === 'platform_auto') return humanFor(source, probe.platform_auto_languages ?? []) ? 'platform_auto' : null;
  return probe.source_path === 'audio' ? 'audio' : null;
}

/** 有字幕、但没有所选原文语言时面板列出的语言：后端定的来源是哪种就列哪种，选了都能开始（ISS-240） */
export function captionLanguages(probe: Parameters<typeof currentSource>[0]): string[] {
  if (probe?.source_path === 'human_caption') return probe.human_caption_languages;
  if (probe?.source_path === 'platform_auto') return probe.platform_auto_languages ?? [];
  return [];
}

// 中文句子里以英文字母开头的名称前加空格（用户 2026-10-17 确认 PROTO-001-v14 时要求）
export function sourceName(t: T, lang: UiLang, k: string | null | undefined): string {
  const name = t(k === 'human_caption' ? 'popup.saved.kindHuman' : k === 'platform_auto' ? 'popup.saved.kindXAuto' : 'popup.saved.kindAudio');
  return lang === 'zh' && /^[A-Za-z]/.test(name) ? ` ${name}` : name;
}

export function continueState(v: SavedVersion, current: SourceKind | null, unavailable: boolean): 'ok' | 'diff' | 'no' {
  if (v.status !== 'partial' || unavailable || current === null) return 'no';
  if (v.source_kind && v.source_kind !== current) return 'diff';
  return 'ok';
}

/** 面板里手输的 und / mul 系等于没指定原文语言，按自动识别（ISS-238）；空的也是自动识别 */
export const askedSource = (source: string): string => (!source || isUndetermined(source) ? 'auto' : source);

// 人工字幕视频要按同一种语言取字幕，才能与原来的核对（F09.3）
export function continueSource(source: string, v: SavedVersion | null): string {
  return source === 'auto' && v && v.source_language && v.source_language !== 'und' ? v.source_language : source;
}

// 一句没翻译成功的都没有时不说“0 句”，改说“视频还有部分没有字幕”（用户 2026-10-13）
export function partialKey(prefix: 'popup.saved.found' | 'popup.saved.loaded', stopped: boolean, untranslated: number): string {
  return `${prefix}${stopped ? 'Stopped' : 'Partial'}${untranslated > 0 ? '' : 'Gaps'}`;
}
