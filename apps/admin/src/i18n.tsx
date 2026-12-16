/** 后台界面中、英两种语言（PLAN-010-v1 Q1）。文字照已确认原型 PROTO-002-v3；语言包在 ./i18n/，与用户网站的三语语言包分开。 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import zh from './i18n/zh.json';
import en from './i18n/en.json';

export type Lang = 'zh' | 'en';
export const LANGS: Lang[] = ['zh', 'en'];
export const LANG_LABELS: Record<Lang, string> = { zh: '中文', en: 'English' };
const HTML_LANG: Record<Lang, string> = { zh: 'zh-Hans', en: 'en' };
export const PACKS: Record<Lang, Record<string, string>> = { zh, en };
const STORAGE_KEY = 'vco-admin-lang';

export function translate(lang: Lang, key: string, vars?: Record<string, string | number>): string {
  let s = PACKS[lang][key] ?? PACKS.zh[key] ?? key;
  if (vars) for (const [n, v] of Object.entries(vars)) s = s.split(`{${n}}`).join(String(v));
  return s;
}

/** 浏览器语言是中文就用中文，其他一律英文。 */
export function fromBrowser(languages: readonly string[] | undefined): Lang {
  return (languages?.[0] ?? '').toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

function initialLang(): Lang {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    if (v === 'zh' || v === 'en') return v;
  } catch {
    /* 本地存储不可用：按浏览器语言 */
  }
  return fromBrowser(navigator.languages);
}

interface Ctx {
  lang: Lang;
  setLang: (l: Lang) => void;
  t: (key: string, vars?: Record<string, string | number>) => string;
}
const I18nCtx = createContext<Ctx | null>(null);

export function I18nProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Lang>(initialLang);
  useEffect(() => {
    document.documentElement.lang = HTML_LANG[lang];
  }, [lang]);
  const setLang = useCallback((l: Lang) => {
    setLangState(l);
    try {
      localStorage.setItem(STORAGE_KEY, l);
    } catch {
      /* 只在本页生效 */
    }
  }, []);
  const value = useMemo<Ctx>(() => ({ lang, setLang, t: (k, v) => translate(lang, k, v) }), [lang, setLang]);
  return <I18nCtx.Provider value={value}>{children}</I18nCtx.Provider>;
}

export function useT(): Ctx {
  const c = useContext(I18nCtx);
  if (!c) throw new Error('I18nProvider missing');
  return c;
}
