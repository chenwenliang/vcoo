/**
 * 注册与密码登录共用的输入部件（F04.9，原型 PROTO-001-v22 P1、P2）：输入规则、密码框（显示 / 隐藏）、图形校验码、
 * 每个输入框下的错误提示，以及登录 / 注册成功后让插件登录（从插件来的）。规则数字只在后端定义（GET /auth/rules）。
 */
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState, type ReactNode } from 'react';
import { ApiError } from '@vco/contracts';
import { errorText } from '@vco/i18n';
import { Notice, useI18n } from '@vco/ui';
import { api } from './app';
import { isVcoExtensionRedirect, sendLoginCode } from './extension';

export type AuthRules = { email_max_len: number; password_min_len: number; password_max_len: number; password_pattern: string; mail_available: boolean; reset_link_minutes: number; reset_resend_wait_s: number };

/** 读一次输入规则；还在读时为 undefined，读不到时为 null（只影响即时提示，后端提交时照样校验）。 */
export function useAuthRules(): AuthRules | null | undefined {
  const [rules, setRules] = useState<AuthRules | null | undefined>(undefined);
  useEffect(() => {
    api.get('/auth/rules').then(setRules, () => setRules(null));
  }, []);
  return rules;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** 邮箱的即时检查（返回语言包键，没问题返回空串）。 */
export function emailError(value: string, rules: AuthRules | null | undefined): string {
  const v = value.trim();
  if (!v) return 'err.emailRequired';
  if (rules && v.length > rules.email_max_len) return 'err.emailLong';
  if (!EMAIL.test(v)) return 'err.emailInvalid';
  return '';
}

/** 新密码的即时检查：先看字符，再看长度（与原型一致）。 */
export function passwordError(value: string, rules: AuthRules | null | undefined): string {
  if (!value) return 'err.pwRequired';
  if (rules && !new RegExp(rules.password_pattern).test(value)) return 'err.pwChars';
  if (rules && (value.length < rules.password_min_len || value.length > rules.password_max_len)) return 'err.pwLength';
  return '';
}

export function Field({ id, label, hint, error, children }: { id: string; label: string; hint?: string; error?: string; children: ReactNode }) {
  return (
    <label className="field" htmlFor={id}>
      {label}
      {children}
      {hint && <small id={`${id}-hint`}>{hint}</small>}
      <span className="field-error" id={`${id}-err`} role="alert" hidden={!error}>
        {error}
      </span>
    </label>
  );
}

/** 密码框：右侧“显示 / 隐藏”，完整说法给读屏。 */
export const PasswordInput = forwardRef<HTMLInputElement, { id: string; value: string; onChange: (v: string) => void; onBlur?: () => void; autoComplete: string; invalid: boolean; describedBy: string }>(
  function PasswordInput({ id, value, onChange, onBlur, autoComplete, invalid, describedBy }, ref) {
    const { t } = useI18n();
    const [shown, setShown] = useState(false);
    return (
      <span className="pw-field">
        <input ref={ref} id={id} type={shown ? 'text' : 'password'} autoComplete={autoComplete} maxLength={64} value={value} aria-invalid={invalid} aria-describedby={describedBy} onChange={(e) => onChange(e.target.value)} onBlur={onBlur} />
        <button type="button" className="pw-toggle" aria-pressed={shown} aria-label={t(shown ? 'login.pwHide' : 'login.pwShow')} onClick={() => setShown(!shown)}>
          {t(shown ? 'login.pwHideShort' : 'login.pwShowShort')}
        </button>
      </span>
    );
  },
);

export type CaptchaHandle = { id: () => string; answer: () => string; renew: (focus?: boolean) => void; focus: () => void };

/** 图形校验码：图片 + “换一张” + 输入框。每张只能用一次：提交后（不论对错）调用 renew 换一张。 */
export const CaptchaField = forwardRef<CaptchaHandle, { error: string; onInput: () => void }>(function CaptchaField({ error, onInput }, ref) {
  const { t, lang } = useI18n();
  const [cap, setCap] = useState<{ captcha_id: string; image: string } | null>(null);
  const [answer, setAnswer] = useState('');
  const [loadError, setLoadError] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const load = useCallback(
    (focus = false) => {
      setAnswer('');
      setLoadError('');
      setCap(null); // 旧的那张已作废：新图到之前不显示，免得照着旧图输入
      api.get('/auth/captcha').then(
        (c) => {
          setCap(c);
          if (focus) input.current?.focus();
        },
        (e) => setLoadError(errorText(lang, e instanceof ApiError ? e.code : undefined)),
      );
    },
    [lang],
  );
  useEffect(() => load(), [load]);
  useImperativeHandle(ref, () => ({ id: () => cap?.captcha_id ?? '', answer: () => answer, renew: load, focus: () => input.current?.focus() }), [cap, answer, load]);
  const msg = error || loadError;
  return (
    <Field id="captcha" label={t('login.captcha')} error={msg}>
      <span className="captcha">
        <input
          ref={input}
          id="captcha"
          autoComplete="off"
          maxLength={8}
          placeholder={t('login.captchaPh')}
          value={answer}
          aria-invalid={!!msg}
          aria-describedby="captcha-err"
          onChange={(e) => {
            setAnswer(e.target.value);
            onInput();
          }}
        />
        {cap ? <img src={cap.image} alt={t('login.captchaAlt')} width={140} height={48} data-captcha-id={cap.captcha_id} /> : <span className="captcha-ph" aria-hidden="true" />}
        <button type="button" className="btn small" onClick={() => load(true)}>
          {t('login.captchaNew')}
        </button>
      </span>
    </Field>
  );
});

export type BridgeState = 'idle' | 'connecting' | 'done' | 'done_reopen' | 'failed' | 'no_extension';

/** 从插件来的登录 / 注册：网站登录后换一次性码，让插件登录（原 Login.tsx 的做法，注册页共用）。 */
export function useExtensionBridge(challenge: string | null, extRedirect: string | null) {
  const { lang } = useI18n();
  const [bridge, setBridge] = useState<BridgeState>('idle');
  const [error, setError] = useState('');
  const bridged = useRef(false);
  const run = useCallback(async () => {
    if (bridged.current || !challenge) return;
    bridged.current = true;
    setBridge('connecting');
    let oneTime: string;
    try {
      oneTime = (await api.post('/auth/extension/code', { code_challenge: challenge })).code;
    } catch (e) {
      setBridge('failed');
      setError(errorText(lang, e instanceof ApiError ? e.code : undefined));
      return;
    }
    if (extRedirect) {
      // 自建服务通过 chrome.identity.launchWebAuthFlow 登录：只交给已登记的 VCO 插件（M4.8 F4）
      if (!isVcoExtensionRedirect(extRedirect)) return setBridge('failed');
      window.location.replace(`${extRedirect}?code=${encodeURIComponent(oneTime)}`);
      return;
    }
    const r = await sendLoginCode(oneTime);
    if (r === null) setBridge('no_extension');
    else if (!r.ok) setBridge('failed');
    else setBridge(r.popupOpened ? 'done' : 'done_reopen');
  }, [challenge, extRedirect, lang]);
  return { bridge, error, run };
}

/** 插件登录结果（沿用现有 login.ext.* 文字）。 */
export function BridgeResult({ state }: { state: BridgeState }) {
  const { t } = useI18n();
  if (state === 'connecting') return <p>{t('login.ext.connecting')}</p>;
  if (state === 'done') return <Notice>{t('login.ext.done')}</Notice>;
  if (state === 'done_reopen')
    return (
      <Notice>
        {t('login.ext.done')} {t('login.ext.reopen')}
      </Notice>
    );
  if (state === 'failed') return <Notice tone="warn">{t('login.ext.failed')}</Notice>;
  if (state === 'no_extension') return <Notice tone="warn">{t('login.ext.noExtension')}</Notice>;
  return null;
}

/** 本机测试收件箱说明（开发环境，邮件不会真的发出；PROTO-001-v22 P11）。 */
export const SHOW_DEV_OUTBOX = import.meta.env.DEV || import.meta.env.VITE_VCO_DEV_OUTBOX === '1';
