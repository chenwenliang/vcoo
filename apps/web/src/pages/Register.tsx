import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { acquisition } from '../acquisition';
import { ApiError } from '@vco/contracts';
import { errorText } from '@vco/i18n';
import { Button, ErrorText, Icon, Notice, useI18n } from '@vco/ui';
import { api, useSession } from '../app';
import { BridgeResult, CaptchaField, Field, PasswordInput, SHOW_DEV_OUTBOX, emailError, passwordError, useAuthRules, useExtensionBridge, type CaptchaHandle } from '../auth';
import { AppShell } from '../layout';
import { safeNext } from './Login';

type Done = { email: string; noticeSent: boolean };

/** 注册（F04.9，原型 PROTO-001-v22 P2、P3）：成功后自动登录并记下同意的协议版本，同一页显示注册成功。 */
export default function Register() {
  const { t, lang } = useI18n();
  const { me, setMe } = useSession();
  const nav = useNavigate();
  const loc = useLocation();
  const [params] = useSearchParams();
  const fromExtension = params.get('from') === 'extension';
  const rules = useAuthRules();
  const { bridge, error: bridgeError, run: runBridge } = useExtensionBridge(params.get('cc'), params.get('redirect'));
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [agree, setAgree] = useState(false);
  const [errs, setErrs] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState('');
  const [taken, setTaken] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<Done | null>(null);
  const captcha = useRef<CaptchaHandle>(null);

  // 已登录时打开注册页：与登录页相同，直接进入下一页（从插件来的去登录页完成插件登录）
  useEffect(() => {
    if (!me || done || busy) return;
    nav(fromExtension ? `/login${loc.search}` : safeNext(params.get('next')), { replace: true });
  }, [me, done, busy, fromExtension, nav, params, loc.search]);

  const vars = { min: rules?.password_min_len ?? '', max: rules?.password_max_len ?? '' };
  const err = (k: string) => (errs[k] ? t(errs[k], k === 'email' ? { max: rules?.email_max_len ?? '' } : vars) : '');
  const confirmError = (v: string, pw = password) => (!v ? 'err.confirmRequired' : v === pw ? '' : 'err.pwMismatch');
  // 已有错误提示时边输入边更新：免得离开输入框时提示消失、按钮上移，点“注册”落空（ISS-113）
  const onEmail = (v: string) => {
    setEmail(v);
    if (errs.email) setErrs((x) => ({ ...x, email: emailError(v, rules) }));
  };
  const onPassword = (v: string) => {
    setPassword(v);
    if (errs.password || errs.confirm) setErrs((x) => ({ ...x, ...(x.password && { password: passwordError(v, rules) }), ...(x.confirm && confirm && { confirm: confirmError(confirm, v) }) }));
  };
  const onConfirm = (v: string) => {
    setConfirm(v);
    if (errs.confirm) setErrs((x) => ({ ...x, confirm: confirmError(v) }));
  };

  const submit = async () => {
    setFormError('');
    setTaken(false);
    const next = {
      email: emailError(email, rules),
      password: passwordError(password, rules),
      confirm: confirmError(confirm),
      captcha: captcha.current?.answer().trim() ? '' : 'err.captchaRequired',
      agree: agree ? '' : 'err.agree',
    };
    setErrs(next);
    const first = (['email', 'password', 'confirm', 'captcha', 'agree'] as const).find((k) => next[k]);
    if (first) return document.getElementById(first)?.focus();
    setBusy(true);
    try {
      const terms = (await api.get('/legal')).version;
      const r = await api.post('/auth/register', {
        email: email.trim(),
        password,
        terms_version: terms,
        ui_language: lang,
        captcha_id: captcha.current!.id(),
        captcha_answer: captcha.current!.answer(),
        signup_via: fromExtension ? 'extension' : 'web',
        acquisition: acquisition(),
      });
      setDone({ email: r.user.email ?? email.trim(), noticeSent: r.notice_sent });
      setMe(r.user);
      if (fromExtension) void runBridge();
    } catch (e) {
      const ae = e instanceof ApiError ? e : null;
      captcha.current?.renew(); // 每张校验码只能用一次
      if (ae?.code === 'auth.captcha_invalid' || ae?.code === 'auth.captcha_expired') {
        setErrs({ captcha: `error.${ae.code}` });
        captcha.current?.focus();
      } else if (ae?.code === 'auth.email_taken') {
        setTaken(true);
      } else {
        setFormError(errorText(lang, ae?.code ?? 'network'));
      }
    } finally {
      setBusy(false);
    }
  };

  const keep = loc.search;
  if (done) {
    return (
      <AppShell title={t('done.title')}>
        <div className="auth-layout">
          <section className="auth-form" aria-live="polite" data-register-done="">
            <div className="big-check">
              <Icon name="check" />
            </div>
            <h1>{t('done.title')}</h1>
            <p>
              {t('done.body').split('{email}')[0]}
              <b translate="no">{done.email}</b>
              {t('done.body').split('{email}')[1]}
            </p>
            {done.noticeSent && <p className="muted small">{t('done.mail', { email: done.email })}</p>}
            {fromExtension ? (
              <>
                <BridgeResult state={bridge} />
                <ErrorText>{bridgeError}</ErrorText>
                <div className="btn-stack">
                  <Link className="btn primary fullwidth" to="/library">
                    {t('done.library')}
                  </Link>
                </div>
              </>
            ) : (
              <>
                <p style={{ marginTop: 18 }}>{t('done.next')}</p>
                <div className="btn-stack">
                  <Link className="btn primary fullwidth" to="/install">
                    {t('done.download')}
                  </Link>
                  <Link className="btn fullwidth" to="/library">
                    {t('done.library')}
                  </Link>
                </div>
              </>
            )}
          </section>
        </div>
      </AppShell>
    );
  }

  const [agreeBefore, agreeRest] = t('reg.agree').split('{terms}');
  const [agreeMiddle, agreeAfter] = (agreeRest ?? '').split('{privacy}');
  return (
    <AppShell title={t('reg.title')}>
      <div className="auth-layout">
        <section className="auth-form">
          <h1>{t('reg.title')}</h1>
          <p>{t('reg.lead')}</p>
          <form
            id="register-form"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <Field id="email" label={t('reg.email')} hint={t('reg.emailHint', { max: rules?.email_max_len ?? '' })} error={err('email')}>
              <input
                id="email"
                type="email"
                placeholder="you@example.com"
                autoComplete="email"
                maxLength={320}
                value={email}
                aria-invalid={!!errs.email}
                aria-describedby="email-err email-hint"
                onChange={(e) => onEmail(e.target.value)}
                onBlur={() => email && setErrs((x) => ({ ...x, email: emailError(email, rules) }))}
              />
            </Field>
            <Field id="password" label={t('reg.password')} hint={t('reg.passwordHint', vars)} error={err('password')}>
              <PasswordInput id="password" value={password} onChange={onPassword} onBlur={() => password && setErrs((x) => ({ ...x, password: passwordError(password, rules) }))} autoComplete="new-password" invalid={!!errs.password} describedBy="password-err password-hint" />
            </Field>
            <Field id="confirm" label={t('reg.confirm')} error={err('confirm')}>
              <PasswordInput id="confirm" value={confirm} onChange={onConfirm} onBlur={() => confirm && setErrs((x) => ({ ...x, confirm: confirmError(confirm) }))} autoComplete="new-password" invalid={!!errs.confirm} describedBy="confirm-err" />
            </Field>
            <CaptchaField ref={captcha} error={err('captcha')} onInput={() => errs.captcha && setErrs((x) => ({ ...x, captcha: '' }))} />
            <div>
              <label className="row check-row" htmlFor="agree">
                <input
                  type="checkbox"
                  id="agree"
                  checked={agree}
                  aria-invalid={!!errs.agree}
                  aria-describedby="agree-err"
                  onChange={(e) => {
                    setAgree(e.target.checked);
                    if (e.target.checked) setErrs((x) => ({ ...x, agree: '' }));
                  }}
                />
                <span>
                  {agreeBefore}
                  <a href="/terms" target="_blank" rel="noopener">
                    {t('legal.termsLink')}
                  </a>
                  {agreeMiddle}
                  <a href="/privacy" target="_blank" rel="noopener">
                    {t('legal.privacyLink')}
                  </a>
                  {agreeAfter}
                </span>
              </label>
              <span className="field-error" id="agree-err" role="alert" hidden={!errs.agree}>
                {err('agree')}
              </span>
            </div>
            {taken && (
              <Notice role="alert">
                <b>{t('error.auth.email_taken')}</b>
                <span className="row wrap taken-links">
                  <Link className="btn small" to={`/login${keep}`}>
                    {t('err.takenLogin')}
                  </Link>
                  <Link className="btn small" to={`/forgot-password${keep}`}>
                    {t('err.takenForgot')}
                  </Link>
                </span>
              </Notice>
            )}
            <ErrorText>{formError}</ErrorText>
            <Button type="submit" variant="primary fullwidth" disabled={busy}>
              {t(busy ? 'reg.busy' : 'reg.submit')}
            </Button>
          </form>
          <div className="auth-links">
            <span>
              {t('reg.haveAccount')} <Link to={`/login${keep}`}>{t('reg.toLogin')}</Link>
            </span>
          </div>
          {SHOW_DEV_OUTBOX && rules?.mail_available && <p className="auth-foot">{t('login.devOutbox')}</p>}
        </section>
      </div>
    </AppShell>
  );
}
