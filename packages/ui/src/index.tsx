/** VCO 设计规范组件（与已确认原型 PROTO-001-v5 相同的类名与结构）。网站与插件面板共用。 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { HTML_LANG, translate, UI_LANG_LABELS, UI_LANGS, type MessageKey, type UiLang } from '@vco/i18n';
import './vco.css';

// ---------------- 界面语言 ----------------

interface I18nCtx {
  lang: UiLang;
  setLang: (l: UiLang) => void;
  t: (key: MessageKey | string, vars?: Record<string, string | number>) => string;
}

const Ctx = createContext<I18nCtx | null>(null);

export function I18nProvider({ lang, onChange, children }: { lang: UiLang; onChange: (l: UiLang) => void; children: ReactNode }) {
  useEffect(() => {
    document.documentElement.lang = HTML_LANG[lang];
  }, [lang]);
  const value = useMemo<I18nCtx>(() => ({ lang, setLang: onChange, t: (k, v) => translate(lang, k, v) }), [lang, onChange]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useI18n(): I18nCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error('I18nProvider missing');
  return c;
}

export function LangSwitch({ id }: { id: string }) {
  const { lang, setLang, t } = useI18n();
  return (
    <label className="lang-switch">
      <span>{t('lang.label')}</span>
      <select id={id} className="ui-lang" translate="no" value={lang} onChange={(e) => setLang(e.target.value as UiLang)}>
        {UI_LANGS.map((l) => (
          <option key={l} value={l}>
            {UI_LANG_LABELS[l]}
          </option>
        ))}
      </select>
    </label>
  );
}

/** 模拟模式提示条（ISS-029）：本机服务使用模拟模型服务时在网站每页与插件面板顶部显示；真实连接时不显示 */
export function SimulatedBanner() {
  const { t } = useI18n();
  return (
    <div className="sim-banner" role="status" data-simulated="">
      {t('common.simulated')}
    </div>
  );
}

// ---------------- 图标 ----------------

const PATHS: Record<string, string> = {
  library: 'M4 5h16v15H4z M8 5v15 M4 9h16',
  settings: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8 M9 3h6l1 3 3 1 2 5-2 5-3 1-1 3H9l-1-3-3-1-2-5 2-5 3-1z',
  activity: 'M3 12h4l3-8 4 16 3-8h4',
  chevron: 'm9 5 7 7-7 7',
  download: 'M12 3v12m-5-5 5 5 5-5 M4 16v5h16v-5',
  trash: 'M4 7h16 M9 7V4h6v3 M6 7l1 13h10l1-13',
  check: 'm5 12 4 4L20 5',
  close: 'm6 6 12 12M18 6 6 18',
  help: 'M9 8a3 3 0 1 1 5 2c-2 1-2 2-2 3 M12 17v1 M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20',
  external: 'M14 3h7v7M21 3 10 14M10 3H3v18h18v-7',
  puzzle: 'M4 8h4V6a2 2 0 1 1 4 0v2h4v4h-2a2 2 0 1 0 0 4h2v4H4v-4h2a2 2 0 1 0 0-4H4z',
  pin: 'M9 3h6l-1 6 4 4H6l4-4z M12 13v8',
  user: 'M12 3a4 4 0 1 0 0 8 4 4 0 0 0 0-8 M4 21v-3a8 8 0 0 1 16 0v3',
  mail: 'M3 5h18v14H3z m0 0 9 8 9-8',
  refresh: 'M20 7v5h-5 M4 17v-5h5 M5 8a8 8 0 0 1 13-3l2 3 M19 16a8 8 0 0 1-13 3l-2-3',
  play: 'm9 5 11 7-11 7z',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14 m5 12 5 5',
  grid: 'M4 4h7v7H4z M13 4h7v7h-7z M4 13h7v7H4z M13 13h7v7h-7z',
  list: 'M4 6h16 M4 12h16 M4 18h16',
  lock: 'M6 11h12v9H6z M8 11V8a4 4 0 0 1 8 0v3',
  more: 'M5 11h2v2H5z M11 11h2v2h-2z M17 11h2v2h-2z',
  share: 'M16 6a3 3 0 1 0 0-.1 M8 12a3 3 0 1 0 0-.1 M16 18a3 3 0 1 0 0-.1 M10.6 10.7l2.8-1.4 M10.6 13.3l2.8 1.4',
};

export function Icon({ name }: { name: keyof typeof PATHS | string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={PATHS[name] ?? PATHS.activity} />
    </svg>
  );
}

export function Logo({ href, label, onClick }: { href: string; label: string; onClick?: (e: React.MouseEvent) => void }) {
  return (
    <a className="logo" href={href} aria-label={label} onClick={onClick}>
      <span className="logo-mark">
        <Icon name="activity" />
      </span>
      <span className="wordmark">vco</span>
    </a>
  );
}

// ---------------- 基础组件 ----------------

type BtnProps = React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: string };
export function Button({ variant = '', className = '', type = 'button', ...rest }: BtnProps) {
  return <button type={type} className={`btn ${variant} ${className}`.trim()} {...rest} />;
}

/** 状态标签：yellow = 已完成/可用（字幕黄底黑字），默认 = 描边（待处理、未通过）。 */
export function Badge({ children, tone = '' }: { children: ReactNode; tone?: '' | 'yellow' }) {
  return <span className={`badge ${tone === 'yellow' ? 'amber' : ''}`.trim()}>{children}</span>;
}

export function Notice({ children, tone = '', role }: { children: ReactNode; tone?: '' | 'warn' | 'error'; role?: string }) {
  return (
    <div className={`notice ${tone}`.trim()} role={role}>
      {children}
    </div>
  );
}

export function ErrorText({ children }: { children?: ReactNode }) {
  return (
    <div className="error-text" role="alert">
      {children}
    </div>
  );
}

// ---------------- 对话框与提示 ----------------

export function Modal({ title, open, onClose, children, footer, className = '' }: { title: string; open: boolean; onClose: () => void; children: ReactNode; footer?: ReactNode; className?: string }) {
  const ref = useRef<HTMLDialogElement>(null);
  const { t } = useI18n();
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog ref={ref} className={className} aria-labelledby="modal-title" onClose={onClose} onCancel={onClose}>
      <div className="modal-head">
        <h2 id="modal-title">{title}</h2>
        <button className="icon-btn" aria-label={t('common.close')} onClick={onClose}>
          <Icon name="close" />
        </button>
      </div>
      <div className="modal-body">{children}</div>
      {footer && <div className="modal-footer">{footer}</div>}
    </dialog>
  );
}

const ToastCtx = createContext<(msg: string) => void>(() => {});

export function ToastProvider({ children }: { children: ReactNode }) {
  const [msg, setMsg] = useState('');
  const timer = useRef<number | undefined>(undefined);
  const show = useCallback((m: string) => {
    setMsg(m);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setMsg(''), 4000);
  }, []);
  return (
    <ToastCtx.Provider value={show}>
      {children}
      <div id="toast" className={msg ? 'visible' : ''} role="status" aria-live="polite">
        {msg}
      </div>
    </ToastCtx.Provider>
  );
}

export function useToast() {
  return useContext(ToastCtx);
}

// ---------------- 覆盖条（F10.1；资料库、详情、共享、面板共用） ----------------

/** 一份字幕哪些时间有字幕：深色段为有字幕，其余浅灰。blocks 与 total 单位相同（毫秒）；总长不知道时不画（PLAN-005-v2 第四节）。 */
export function CoverageBar({ blocks, total, label, big = false }: { blocks: number[][]; total: number | null; label: string; big?: boolean }) {
  if (!total) return null;
  return (
    <div className={`cov-bar${big ? ' big' : ''}`} role="img" aria-label={label}>
      {blocks.map(([s, e]) => (
        <i key={s} style={{ left: `${(s / total) * 100}%`, width: `${((e - s) / total) * 100}%` }} />
      ))}
    </div>
  );
}
