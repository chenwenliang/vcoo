/** A2 修改密码（PROTO-002-v3）：首次登录或被重置后只能进这一页，改完才能用其他功能。 */
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { ApiError, errorKey, post } from '../api';
import { useT } from '../i18n';
import { passwordProblem, PW_MESSAGE } from '../rules';
import { useSession } from '../session';
import { Field, Logo, PwInput, toast } from '../ui';
import { AuthLang } from './Shell';

export default function Password() {
  const { t } = useT();
  const nav = useNavigate();
  const { rules, setMe, logout } = useSession();
  const [old, setOld] = useState('');
  const [nw, setNw] = useState('');
  const [nw2, setNw2] = useState('');
  const [errs, setErrs] = useState<Record<string, string>>({});
  const [formErr, setFormErr] = useState('');
  const [busy, setBusy] = useState(false);
  const refs = { 'p-old': useRef<HTMLInputElement>(null), 'p-new': useRef<HTMLInputElement>(null), 'p-new2': useRef<HTMLInputElement>(null) };
  useEffect(() => refs['p-old'].current?.focus(), []);
  const lenVars = rules ? { min: rules.password_min_len, max: rules.password_max_len } : undefined;
  const pwMsg = (v: string, current?: string) => {
    if (!rules) return '';
    const p = passwordProblem(v, rules, current);
    return p ? t(PW_MESSAGE[p], lenVars) : '';
  };
  const focusFirst = (e: Record<string, string>) => {
    const k = (['p-old', 'p-new', 'p-new2'] as const).find((x) => e[x]);
    if (k) refs[k].current?.focus();
    return !!k;
  };

  async function submit(e: FormEvent) {
    e.preventDefault();
    setFormErr('');
    const next = { 'p-old': old ? '' : t('common.required'), 'p-new': pwMsg(nw, old), 'p-new2': nw2 ? (nw2 === nw ? '' : t('pw.errMatch')) : t('common.required') };
    setErrs(next);
    if (focusFirst(next)) return;
    setBusy(true);
    try {
      const r = await post('/me/password', { current_password: old, new_password: nw });
      setMe(r.admin);
      toast(t('pw.done'));
      nav('/', { replace: true });
    } catch (err) {
      const d = err instanceof ApiError ? err.details : {};
      if (err instanceof ApiError && err.code === 'request.invalid' && d.field === 'current_password') {
        const n = { 'p-old': t('pw.errOld') };
        setErrs(n);
        focusFirst(n);
      } else if (err instanceof ApiError && err.code === 'request.invalid' && d.field === 'new_password') {
        const n = { 'p-new': t(PW_MESSAGE[d.reason as keyof typeof PW_MESSAGE] ?? 'error.request.invalid', lenVars) };
        setErrs(n);
        focusFirst(n);
      } else setFormErr(t(errorKey(err)));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="admin-auth">
      <AuthLang />
      <Logo />
      <h1>{t('pw.title')}</h1>
      <p className="muted">{t('pw.leadFirst')}</p>
      <form id="pw-form" noValidate onSubmit={submit}>
        <Field id="p-old" label={t('pw.old')} error={errs['p-old']}>
          <PwInput id="p-old" ref={refs['p-old']} value={old} onChange={setOld} autoComplete="current-password" invalid={!!errs['p-old']} />
        </Field>
        <Field id="p-new" label={t('pw.new')} hint={lenVars ? t('pw.rule', lenVars) : undefined} error={errs['p-new']}>
          <PwInput id="p-new" ref={refs['p-new']} value={nw} onChange={setNw} onBlur={() => nw && setErrs({ ...errs, 'p-new': pwMsg(nw) })} autoComplete="new-password" invalid={!!errs['p-new']} />
        </Field>
        <Field id="p-new2" label={t('pw.new2')} error={errs['p-new2']}>
          <PwInput id="p-new2" ref={refs['p-new2']} value={nw2} onChange={setNw2} autoComplete="new-password" invalid={!!errs['p-new2']} />
        </Field>
        <p className="error-text" id="form-err" role="alert">
          {formErr}
        </p>
        <button type="submit" className="btn primary fullwidth" id="submit" disabled={busy}>
          {t(busy ? 'common.saving' : 'pw.submit')}
        </button>
      </form>
      <p className="auth-foot">
        <button type="button" className="btn ghost small" id="logout" onClick={() => void logout('login.loggedOut')}>
          {t('nav.logout')}
        </button>
      </p>
    </div>
  );
}
