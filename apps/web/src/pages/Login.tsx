import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { ApiError } from '@vco/contracts';
import { errorText } from '@vco/i18n';
import { Button, ErrorText, useI18n } from '@vco/ui';
import { api, syncExtensionLogin, useSession } from '../app';
import { BridgeResult, CaptchaField, Field, PasswordInput, SHOW_DEV_OUTBOX, emailError, useAuthRules, useExtensionBridge, type CaptchaHandle } from '../auth';
import { AppShell, needsTerms } from '../layout';

const SERVICE_SELF = import.meta.env.VITE_VCO_INSTANCE === 'self';

/** 登录 / 注册后只跳站内地址：// 开头与带反斜杠的不算（浏览器把 \ 当 /，可能跳到别的网站；与后端 safe_return_to 一致，PLAN-015-v1-C2） */
export function safeNext(next: string | null): string {
  return next && next.startsWith('/') && !next.startsWith('//') && !next.includes('\\') ? next : '/library';
}

/** 登录（F04.9，原型 PROTO-001-v22 P1）：邮箱 + 密码 + 校验码；Google 按钮保留，点击只提示暂时不可用（PLAN-009-v1 Q10）。 */
export default function Login() {
  const { t, lang } = useI18n();
  const { me, reload } = useSession();
  const nav = useNavigate();
  const loc = useLocation();
  const [params] = useSearchParams();
  const fromExtension = params.get('from') === 'extension';
  const rules = useAuthRules();
  const { bridge, error: bridgeError, run: runBridge } = useExtensionBridge(params.get('cc'), params.get('redirect'));
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [errs, setErrs] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState(params.get('error') ? errorText(lang, params.get('error')!) : '');
  const [googleNote, setGoogleNote] = useState('');
  const [busy, setBusy] = useState(false);
  const captcha = useRef<CaptchaHandle>(null);
  const pwRef = useRef<HTMLInputElement>(null);
  const leaving = useRef(false);

  // 已登录网站：插件发起的登录直接完成桥接；普通登录直接进入下一页
  useEffect(() => {
    if (!me || me.must_change_password || needsTerms(me)) return; // 先改密码（F18.2）、先同意注册协议（F04.8），外框显示对应页面，完成后再继续
    if (fromExtension) void runBridge();
    else if (loc.pathname === '/login' && !params.get('error') && !leaving.current) {
      // 普通网站登录：已安装的插件也跟随登录（未安装或已登录时什么也不做）
      leaving.current = true;
      void syncExtensionLogin().finally(() => nav(safeNext(params.get('next')), { replace: true }));
    }
  }, [me, fromExtension, runBridge, nav, params, loc.pathname]);

  const submit = async () => {
    setFormError('');
    const next = { email: emailError(email, rules), password: password ? '' : 'err.pwRequired', captcha: captcha.current?.answer().trim() ? '' : 'err.captchaRequired' };
    setErrs(next);
    const first = (['email', 'password', 'captcha'] as const).find((k) => next[k]);
    if (first) return document.getElementById(first)?.focus();
    setBusy(true);
    try {
      await api.post('/auth/login', { email: email.trim(), password, captcha_id: captcha.current!.id(), captcha_answer: captcha.current!.answer() });
      await reload();
    } catch (e) {
      const ae = e instanceof ApiError ? e : null;
      captcha.current?.renew(); // 每张校验码只能用一次
      if (ae?.code === 'auth.captcha_invalid' || ae?.code === 'auth.captcha_expired') {
        setErrs({ captcha: ae.code === 'auth.captcha_invalid' ? 'error.auth.captcha_invalid' : 'error.auth.captcha_expired' });
        captcha.current?.focus();
      } else {
        const minutes = Number(ae?.details?.minutes);
        // 锁定的分钟数由后端给（config.login_lock_s）；万一没给就用通用的“操作太频繁”
        setFormError(ae?.code === 'auth.login_locked' ? (minutes > 0 ? t('error.auth.login_locked', { m: minutes }) : errorText(lang, 'auth.rate_limited')) : errorText(lang, ae?.code ?? 'network'));
        if (ae?.code === 'auth.bad_credentials' || ae?.code === 'auth.account_disabled') {
          setPassword('');
          pwRef.current?.focus();
        }
      }
    } finally {
      setBusy(false);
    }
  };

  if (me && fromExtension) {
    return (
      <AppShell title={t('nav.login')}>
        <div className="auth-layout">
          <section className="auth-form" aria-live="polite">
            <h1>{t('login.title')}</h1>
            <BridgeResult state={bridge} />
            <ErrorText>{bridgeError}</ErrorText>
          </section>
        </div>
      </AppShell>
    );
  }

  const keep = loc.search; // 去注册 / 找回密码时带上 next、from=extension 等
  const err = (k: string) => (errs[k] ? t(errs[k]) : '');
  return (
    <AppShell title={t('nav.login')}>
      <div className="auth-layout">
        <section className="auth-form">
          <h1>{t('login.title')}</h1>
          <p>{t('login.lead')}</p>
          <p className="muted small">{t('login.note')}</p>
          <Button variant="fullwidth" onClick={() => setGoogleNote(t('login.googleOff'))} disabled={busy}>
            {t('login.google')}
          </Button>
          <p className="small google-note" role="status">
            {googleNote}
          </p>
          <div className="divider">{t('login.or')}</div>
          <form
            id="login-form"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <Field id="email" label={t('login.email')} error={err('email')}>
              <input
                id="email"
                type="email"
                placeholder="you@example.com"
                autoComplete="email"
                maxLength={320}
                value={email}
                aria-invalid={!!errs.email}
                aria-describedby="email-err"
                onChange={(e) => {
                  setEmail(e.target.value);
                  if (errs.email) setErrs((x) => ({ ...x, email: emailError(e.target.value, rules) })); // 边输入边更新，离开时按钮不跳动（ISS-113）
                }}
                onBlur={() => email && setErrs((x) => ({ ...x, email: emailError(email, rules) }))}
              />
            </Field>
            <Field id="password" label={t('login.password')} error={err('password')}>
              <PasswordInput ref={pwRef} id="password" value={password} onChange={setPassword} autoComplete="current-password" invalid={!!errs.password} describedBy="password-err" />
            </Field>
            <CaptchaField ref={captcha} error={err('captcha')} onInput={() => errs.captcha && setErrs((x) => ({ ...x, captcha: '' }))} />
            <ErrorText>{formError}</ErrorText>
            <Button type="submit" variant="primary fullwidth" disabled={busy}>
              {t(busy ? 'login.busy' : 'login.submit')}
            </Button>
          </form>
          <div className="auth-links">
            <Link to={`/forgot-password${keep}`}>{t('login.forgot')}</Link>
            <span>
              {t('login.noAccount')} <Link to={`/register${keep}`}>{t('login.toRegister')}</Link>
            </span>
          </div>
          <p className="auth-foot">
            <span>{t('login.service')}</span>：<span>{SERVICE_SELF ? t('login.serviceSelf') : t('login.serviceOfficial')}</span>
          </p>
          {SHOW_DEV_OUTBOX && rules?.mail_available && (
            <p className="auth-foot">
              {t('login.devOutbox')}{' '}
              <a href={`/api/v1/dev/outbox?email=${encodeURIComponent(email.trim().toLowerCase())}`} target="_blank" rel="noreferrer">
                {t('login.devOutboxLink')}
              </a>
            </p>
          )}
        </section>
      </div>
    </AppShell>
  );
}
