import { useEffect, useState } from 'react';
import { ApiError, type Me } from '@vco/contracts';
import { errorText } from '@vco/i18n';
import { Button, ErrorText, useI18n } from '@vco/ui';
import { api, useSession } from '../app';
import { Field, PasswordInput, passwordError, useAuthRules } from '../auth';
import { notifyLogout } from '../extension';

/** 请先修改密码（F18.2，原型 PROTO-002-v3 U2）：管理员重置密码后用新密码登录，先到这一页；改完才显示原来的页面
 *  （从插件发起的登录随后接着完成，见 Login.tsx）。后端同样只允许看自己、改密码、退出。 */
const DONE_SHOW_MS = 1500; // “密码已更新。”显示这么久再回到原来的页面（原型 U2）

export default function MustChange() {
  const { t, lang } = useI18n();
  const { setMe, reload } = useSession();
  const [done, setDone] = useState<Me | null>(null);
  useEffect(() => {
    document.getElementById('password')?.focus();
  }, []);
  useEffect(() => {
    if (!done) return;
    const h = setTimeout(() => setMe(done), DONE_SHOW_MS);
    return () => clearTimeout(h);
  }, [done, setMe]);
  const rules = useAuthRules();
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [errs, setErrs] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState('');
  const [busy, setBusy] = useState(false);

  const vars = { min: rules?.password_min_len ?? '', max: rules?.password_max_len ?? '' };
  const err = (k: string) => (errs[k] ? t(errs[k], vars) : '');
  const confirmError = (v: string, pw = password) => (!v ? 'err.confirmRequired' : v === pw ? '' : 'err.pwMismatch');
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
    const next = { password: passwordError(password, rules), confirm: confirmError(confirm) };
    setErrs(next);
    const first = (['password', 'confirm'] as const).find((k) => next[k]);
    if (first) return document.getElementById(first)?.focus();
    setBusy(true);
    try {
      setDone(await api.post('/me/password', { password }));
    } catch (e) {
      const ae = e instanceof ApiError ? e : null;
      if (ae?.code === 'request.invalid' && ae.details?.reason === 'not_required') await reload(); // 别的页签已经改好了
      else if (ae?.code === 'request.invalid' && ae.details?.field === 'password') {
        setErrs({ password: ae.details.reason === 'same' ? 'mc.same' : 'err.pwLength' });
        document.getElementById('password')?.focus();
      } else setFormError(errorText(lang, ae?.code ?? 'network')); // 断网 / 后端不可用：已填的保留
    } finally {
      setBusy(false);
    }
  };
  const logout = async () => {
    await api.post('/auth/logout').catch(() => undefined);
    await notifyLogout();
    window.location.assign('/login');
  };

  if (done)
    return (
      <div className="auth-layout">
        <section className="auth-form" data-must-change-done="">
          <h1 role="status">{t('mc.done')}</h1>
        </section>
      </div>
    );
  return (
    <div className="auth-layout">
      <section className="auth-form" data-must-change="">
        <h1>{t('mc.title')}</h1>
        <p>{t('mc.lead')}</p>
        <form
          id="mc-form"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <Field id="password" label={t('mc.new')} hint={t('reg.passwordHint', vars)} error={err('password')}>
            <PasswordInput id="password" value={password} onChange={onPassword} onBlur={() => password && setErrs((x) => ({ ...x, password: passwordError(password, rules) }))} autoComplete="new-password" invalid={!!errs.password} describedBy="password-err password-hint" />
          </Field>
          <Field id="confirm" label={t('mc.confirm')} error={err('confirm')}>
            <PasswordInput id="confirm" value={confirm} onChange={onConfirm} onBlur={() => confirm && setErrs((x) => ({ ...x, confirm: confirmError(confirm) }))} autoComplete="new-password" invalid={!!errs.confirm} describedBy="confirm-err" />
          </Field>
          <ErrorText>{formError}</ErrorText>
          <Button type="submit" variant="primary fullwidth" disabled={busy}>
            {t(busy ? 'mc.busy' : 'mc.submit')}
          </Button>
        </form>
        <div className="btn-stack">
          <Button variant="fullwidth ghost" disabled={busy} onClick={() => void logout()}>
            {t('consent.logout')}
          </Button>
        </div>
      </section>
    </div>
  );
}
