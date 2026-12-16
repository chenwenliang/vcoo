import { languageName, type UiLang } from '@vco/i18n';
import type { Schemas } from '@vco/contracts';

type Entry = Pick<Schemas['LibraryEntry'], 'source_language' | 'detected_source_language' | 'source_language_override'>;

/** 原来显示的来源语言（不含修订）：开始时指定的；自动识别（und）时为认出的语言；认不出为 null */
export function baseSourceLanguage(it: Entry): string | null {
  return it.source_language !== 'und' ? it.source_language : (it.detected_source_language ?? null);
}

/** 来源语言显示（资料库卡片、详情共用一处，PROTO-001-v9）：修订 > 开始时指定 > 自动识别出的 > auto */
export function sourceLanguageText(t: (k: string, v?: Record<string, string | number>) => string, lang: UiLang, it: Entry): string {
  if (it.source_language_override) return t('rev.marked', { l: languageName(lang, it.source_language_override) });
  const base = baseSourceLanguage(it);
  return base ? languageName(lang, base) : 'auto';
}
