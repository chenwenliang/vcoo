/** A1 后台登录（PROTO-002-v3）。 */
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { ApiError, errorKey, post } from '../api';
import { useT } from '../i18n';
import { useSession } from '../session';
import { Captcha, Field, Logo, PwInput, type CaptchaHandle } from '../ui';
import { AuthLang } from './Shell';

export default function Login() {
  const { t } = useT();
  const nav = useNavigate();
  const { rules, setMe, notice, setNotice } = useSession();
  const [account, setAccount] = useState('');
  const [pw, setPw] = useState('');
  const [errs, setErrs] = useState<Record<string, string>>({});
  const [formErr, setFormErr] = useState('');
  const [busy, setBusy] = useState(false);
  const accRef = useRef<HTMLInputElement>(null);
  const pwRef = useRef<HTMLInputElement>(null);
  const cap = useRef<CaptchaHandle>(null);
  const [shownNotice] = useState(notice);
  useEffect(() => {
    setNotice('');
    accRef.current?.focus();
  }, [setNotice]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setFormErr('');
    const c = cap.current!.value();
    const next = { 'l-acc': account.trim() ? '' : t('common.required'), 'l-pw': pw ? '' : t('common.required'), cap: c.captcha_answer ? '' : t('common.required') };
    setErrs(next);
    if (next['l-acc']) return accRef.current?.focus();
    if (next['l-pw']) return pwRef.current?.focus();
    if (next.cap) return cap.current!.focus();
    setBusy(true);
    try {
      const r = await post('/auth/login', { account: account.trim(), password: pw, ...c });
      setMe(r.admin);
      nav(r.admin.must_change_password ? '/password' : '/', { replace: true });
    } catch (err) {
      const code = err instanceof ApiError ? err.code : 'network';
      if (code === 'auth.captcha_invalid' || code === 'auth.captcha_expired') {
        setErrs({ cap: t(code === 'auth.captcha_expired' ? 'login.captchaExpired' : 'login.captchaBad') });
        cap.current!.reload(true);
      } else if (code === 'network' || code === 'service.unavailable' || code === 'internal') {
        setFormErr(t('common.network')); // 已填的内容保留
      } else {
        if (code === 'admin.login_locked') setFormErr(t('login.locked', { m: Number((err as ApiError).details.minutes ?? rules?.login_lock_minutes ?? 15) }));
        else if (code === 'admin.disabled') setFormErr(t('login.accountDisabled'));
        else if (code === 'admin.bad_credentials') setFormErr(t('login.bad'));
        else setFormErr(t(errorKey(err)));
        setPw('');
        cap.current!.reload();
        if (code === 'admin.bad_credentials') pwRef.current?.focus();
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="admin-auth">
      <AuthLang />
      <Logo />
      <h1>{t('login.title')}</h1>
      <p className="muted">{t('login.lead')}</p>
      {shownNotice ? (
        <div className="notice" role="status">
          {t(shownNotice, rules ? { m: Math.round(rules.idle_s / 60) } : undefined)}
        </div>
      ) : null}
      <form id="login-form" noValidate onSubmit={submit}>
        <Field id="l-acc" label={t('login.account')} error={errs['l-acc']}>
          <input id="l-acc" ref={accRef} autoComplete="username" maxLength={32} value={account} onChange={(e) => setAccount(e.target.value)} aria-invalid={!!errs['l-acc']} aria-describedby="l-acc-err" />
        </Field>
        <Field id="l-pw" label={t('login.password')} error={errs['l-pw']}>
          <PwInput id="l-pw" ref={pwRef} value={pw} onChange={setPw} autoComplete="current-password" invalid={!!errs['l-pw']} />
        </Field>
        <Field id="cap" label={t('login.captcha')} error={errs.cap}>
          <Captcha ref={cap} invalid={!!errs.cap} onInput={() => errs.cap && setErrs({ ...errs, cap: '' })} />
        </Field>
        <p className="error-text" id="form-err" role="alert">
          {formErr}
        </p>
        <button type="submit" className="btn primary fullwidth" id="submit" disabled={busy}>
          {t(busy ? 'login.busy' : 'login.submit')}
        </button>
      </form>
      {rules ? <p className="auth-foot">{t('login.foot', { n: rules.login_max_failures, m: rules.login_lock_minutes })}</p> : null}
    </div>
  );
}
