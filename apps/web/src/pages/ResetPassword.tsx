import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { ApiError } from '@vco/contracts';
import { errorText } from '@vco/i18n';
import { Button, ErrorText, Icon, Notice, useI18n } from '@vco/ui';
import { api, useSession } from '../app';
import { Field, PasswordInput, passwordError, useAuthRules } from '../auth';
import { AppShell } from '../layout';

type State = { kind: 'checking' } | { kind: 'failed'; code: string } | { kind: 'form'; email: string } | { kind: 'bad' } | { kind: 'done' };

/** 设置新密码（F04.10，原型 PROTO-001-v22 P5）：从找回邮件的链接打开；成功后这个账户所有网站和插件登录都已退出。 */
export default function ResetPassword() {
  const { t, lang } = useI18n();
  const { setMe } = useSession();
  const rules = useAuthRules();
  const nav = useNavigate();
  const loc = useLocation();
  // 令牌只留在内存里（断网后“重试”还能用），打开页面后立刻从地址栏去掉
  const [token] = useState(() => new URLSearchParams(window.location.search).get('token') ?? '');
  const [state, setState] = useState<State>({ kind: 'checking' });
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [errs, setErrs] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState('');
  const [busy, setBusy] = useState(false);
  const doneTitle = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    const q = new URLSearchParams(loc.search);
    if (!q.has('token')) return;
    q.delete('token');
    nav({ pathname: loc.pathname, search: q.size ? `?${q}` : '', hash: loc.hash }, { replace: true });
  }, [loc, nav]);

  // 这一页不把地址带给其他网站（no-referrer）
  useEffect(() => {
    const meta = document.createElement('meta');
    meta.name = 'referrer';
    meta.content = 'no-referrer';
    document.head.appendChild(meta);
    return () => meta.remove();
  }, []);

  const check = useCallback(async () => {
    if (!token) return setState({ kind: 'bad' }); // 没有令牌：不用问后端
    setState({ kind: 'checking' });
    try {
      const r = await api.post('/auth/password-reset/check', { token });
      setState({ kind: 'form', email: r.email });
    } catch (e) {
      const code = e instanceof ApiError ? e.code : undefined;
      if (code === 'auth.reset_invalid' || code === 'request.invalid') setState({ kind: 'bad' });
      else setState({ kind: 'failed', code: code ?? 'network' });
    }
  }, [token]); // 不随界面语言重新检查（会清掉已填的密码）
  useEffect(() => {
    void check();
  }, [check]);
  useEffect(() => {
    if (state.kind === 'done') doneTitle.current?.focus();
  }, [state.kind]);

  const vars = { min: rules?.password_min_len ?? '', max: rules?.password_max_len ?? '' };
  const err = (k: string) => (errs[k] ? t(errs[k], vars) : '');
  const confirmError = (v: string, pw = password) => (!v ? 'err.confirmRequired' : v === pw ? '' : 'err.pwMismatch');
  // 已有错误提示时边输入边更新：免得离开输入框时提示消失、按钮上移，点“保存”落空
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
      await api.post('/auth/password-reset/confirm', { token: token, password });
      setMe(null); // 本浏览器的登录也已退出
      setState({ kind: 'done' });
    } catch (e) {
      const code = e instanceof ApiError ? e.code : undefined;
      if (code === 'auth.reset_invalid') setState({ kind: 'bad' });
      else if (code === 'request.invalid') {
        setErrs({ password: 'err.pwLength' });
        document.getElementById('password')?.focus();
      } else setFormError(errorText(lang, code ?? 'network')); // 断网 / 后端不可用：已填的保留
    } finally {
      setBusy(false);
    }
  };

  let body;
  if (state.kind === 'checking') body = <p className="muted">{t('common.loading')}</p>;
  else if (state.kind === 'failed')
    body = (
      <>
        <h1>{t('rp.title')}</h1>
        <ErrorText>{errorText(lang, state.code)}</ErrorText>
        <div className="btn-stack">
          <Button variant="fullwidth" onClick={() => void check()}>
            {t('common.retry')}
          </Button>
        </div>
      </>
    );
  else if (state.kind === 'bad')
    body = (
      <div data-reset-bad="">
        <h1>{t('rp.badTitle')}</h1>
        <Notice tone="warn" role="status">
          {t('rp.badBody')}
        </Notice>
        <div className="btn-stack">
          <Link className="btn primary fullwidth" to="/forgot-password">
            {t('rp.again')}
          </Link>
          <Link className="btn fullwidth" to="/login">
            {t('fp.back')}
          </Link>
        </div>
      </div>
    );
  else if (state.kind === 'done')
    body = (
      <div data-reset-done="">
        <div className="big-check">
          <Icon name="check" />
        </div>
        <h1 ref={doneTitle} tabIndex={-1}>
          {t('rp.doneTitle')}
        </h1>
        <Notice role="status">{t('rp.doneBody')}</Notice>
        <div className="btn-stack">
          <Link className="btn primary fullwidth" to="/login">
            {t('rp.toLogin')}
          </Link>
        </div>
      </div>
    );
  else {
    const [before, after] = t('rp.lead').split('{email}');
    body = (
      <>
        <h1>{t('rp.title')}</h1>
        <p>
          {before}
          <b translate="no">{state.email}</b>
          {after}
        </p>
        <form
          id="reset-form"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <Field id="password" label={t('rp.new')} hint={t('reg.passwordHint', vars)} error={err('password')}>
            <PasswordInput id="password" value={password} onChange={onPassword} onBlur={() => password && setErrs((x) => ({ ...x, password: passwordError(password, rules) }))} autoComplete="new-password" invalid={!!errs.password} describedBy="password-err password-hint" />
          </Field>
          <Field id="confirm" label={t('rp.confirm')} error={err('confirm')}>
            <PasswordInput id="confirm" value={confirm} onChange={onConfirm} onBlur={() => confirm && setErrs((x) => ({ ...x, confirm: confirmError(confirm) }))} autoComplete="new-password" invalid={!!errs.confirm} describedBy="confirm-err" />
          </Field>
          <ErrorText>{formError}</ErrorText>
          <Button type="submit" variant="primary fullwidth" disabled={busy}>
            {t(busy ? 'rp.busy' : 'rp.submit')}
          </Button>
        </form>
      </>
    );
  }

  return (
    <AppShell title={t(state.kind === 'bad' ? 'rp.badTitle' : state.kind === 'done' ? 'rp.doneTitle' : 'rp.title')}>
      <div className="auth-layout">
        <section className="auth-form" aria-live="polite">
          {body}
        </section>
      </div>
    </AppShell>
  );
}
