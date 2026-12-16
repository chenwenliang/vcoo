/**
 * 界面三语（R19）。网站、插件面板、字幕浮窗共用同一套文案键与语言包。
 * 默认跟随浏览器语言；不是中/英/日时用英文。界面语言与字幕目标语言相互独立。
 */
import zh from './zh.json';
import en from './en.json';
import ja from './ja.json';

export type UiLang = 'zh' | 'en' | 'ja';
export type MessageKey = keyof typeof zh;
export const UI_LANGS: UiLang[] = ['zh', 'en', 'ja'];
export const UI_LANG_LABELS: Record<UiLang, string> = { zh: '中文', en: 'English', ja: '日本語' };
export const HTML_LANG: Record<UiLang, string> = { zh: 'zh-CN', en: 'en', ja: 'ja' };

const PACKS: Record<UiLang, Record<string, string>> = { zh, en, ja };
export const STORAGE_KEY = 'vco-ui-lang';

export function isUiLang(v: unknown): v is UiLang {
  return v === 'zh' || v === 'en' || v === 'ja';
}

/** 浏览器语言 → 界面语言；不是中/英/日时用英文。 */
export function fromBrowser(languages: readonly string[] | undefined): UiLang {
  const first = (languages?.[0] ?? '').toLowerCase();
  if (first.startsWith('zh')) return 'zh';
  if (first.startsWith('ja')) return 'ja';
  return 'en';
}

export function translate(lang: UiLang, key: MessageKey | string, vars?: Record<string, string | number>): string {
  const raw = PACKS[lang][key] ?? PACKS.en[key] ?? key;
  if (!vars) return raw;
  return raw.replace(/\{(\w+)\}/g, (m, name) => (name in vars ? String(vars[name]) : m));
}

/** 接口只返回错误码；界面文字由这里按语言给出。未知错误码显示通用说明，不显示原始信息。 */
export function errorText(lang: UiLang, code: string | undefined): string {
  if (code && PACKS[lang][`error.${code}`]) return PACKS[lang][`error.${code}`];
  return translate(lang, 'error.internal');
}

export function jobErrorText(lang: UiLang, code: string | undefined): string {
  if (code && PACKS[lang][`job_error.${code}`]) return PACKS[lang][`job_error.${code}`];
  return translate(lang, 'error.internal');
}

/** 语言目录显示名称：用浏览器内置名称，随界面语言变化。 */
export function languageName(uiLang: UiLang, tag: string): string {
  try {
    const dn = new Intl.DisplayNames([HTML_LANG[uiLang]], { type: 'language' });
    return dn.of(tag) ?? tag;
  } catch {
    return tag;
  }
}

export const packs = PACKS;
