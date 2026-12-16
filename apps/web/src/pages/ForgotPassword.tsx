import { useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { ApiError } from '@vco/contracts';
import { errorText } from '@vco/i18n';
import { Button, ErrorText, Notice, useI18n, useToast } from '@vco/ui';
import { api } from '../app';
import { CaptchaField, Field, SHOW_DEV_OUTBOX, emailError, useAuthRules, type AuthRules, type CaptchaHandle } from '../auth';
import { AppShell } from '../layout';

/**
 * 找回密码（F04.10，原型 PROTO-001-v22 P4）：没有可用发信时只显示“当前还不支持找回密码”；
 * 有发信时输入邮箱 + 校验码，不论邮箱是否注册都显示“已发送”。“重新发送”在原处再输一次校验码（用户 2026-10-20 选择）。
 */
export default function ForgotPassword() {
  const { t, lang } = useI18n();
  const loc = useLocation();
  const toast = useToast();
  const loaded = useAuthRules();
  const [late, setLate] = useState<AuthRules | null>(null); // 打开页面时没读到规则（断网等）：发送成功后再读一次
  const rules = loaded ?? late;
  const [email, setEmail] = useState('');
  const [sentTo, setSentTo] = useState('');
  const [errs, setErrs] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState('');
  const [busy, setBusy] = useState(false);
  const [wait, setWait] = useState(0);
  const [resending, setResending] = useState(false);
  const captcha = useRef<CaptchaHandle>(null);
  const sentNotice = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (wait <= 0) return;
    const id = setTimeout(() => setWait((s) => s - 1), 1000);
    return () => clearTimeout(id);
  }, [wait]);

  /** 发一次；成功返回 true。校验码错 / 过期、邮箱格式错显示在对应输入框，其他（断网等）显示在表单下方，已填的保留。 */
  const send = async (addr: string): Promise<boolean> => {
    setFormError('');
    setBusy(true);
    try {
      await api.post('/auth/password-reset', { email: addr, ui_language: lang, captcha_id: captcha.current!.id(), captcha_answer: captcha.current!.answer() });
      return true;
    } catch (e) {
      const ae = e instanceof ApiError ? e : null;
      captcha.current?.renew(); // 每张校验码只能用一次
      if (ae?.code === 'auth.captcha_invalid' || ae?.code === 'auth.captcha_expired') {
        setErrs({ captcha: `error.${ae.code}` });
        captcha.current?.focus();
      } else if (ae?.code === 'request.invalid' && !sentTo) {
        setErrs({ email: 'err.emailInvalid' });
        document.getElementById('email')?.focus();
      } else setFormError(errorText(lang, ae?.code ?? 'network'));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const submit = async () => {
    const next = { email: emailError(email, rules), captcha: captcha.current?.answer().trim() ? '' : 'err.captchaRequired' };
    setErrs(next);
    const first = (['email', 'captcha'] as const).find((k) => next[k]);
    if (first) return document.getElementById(first)?.focus();
    if (await send(email.trim())) {
      setSentTo(email.trim());
      if (rules) setWait(rules.reset_resend_wait_s);
      else
        api.get('/auth/rules').then(
          (r) => {
            setLate(r);
            setWait(r.reset_resend_wait_s);
          },
          () => undefined,
        );
    }
  };

  const resend = async () => {
    if (!captcha.current?.answer().trim()) {
      setErrs({ captcha: 'err.captchaRequired' });
      return captcha.current?.focus();
    }
    if (await send(sentTo)) {
      setResending(false);
      setWait(rules?.reset_resend_wait_s ?? 0); // 倒计时秒数由后端给（config.reset_email_interval_s）
      toast(t('fp.sent', { email: sentTo, m: rules?.reset_link_minutes ?? '' }));
    }
  };

  useEffect(() => {
    if (sentTo) sentNotice.current?.focus();
  }, [sentTo]);

  const keep = loc.search; // 返回登录时带上 next、from=extension 等
  const err = (k: string) => (errs[k] ? t(errs[k], { max: rules?.email_max_len ?? '' }) : '');
  const devOutbox = SHOW_DEV_OUTBOX && rules?.mail_available && (
    <p className="auth-foot">
      {t('login.devOutbox')}{' '}
      {sentTo && (
        <a href={`/api/v1/dev/outbox?email=${encodeURIComponent(sentTo.toLowerCase())}`} target="_blank" rel="noreferrer">
          {t('login.devOutboxLink')}
        </a>
      )}
    </p>
  );
  const back = (
    <Link className="btn fullwidth" to={`/login${keep}`}>
      {t('fp.back')}
    </Link>
  );

  let body;
  if (loaded === undefined) body = <p className="muted">{t('common.loading')}</p>;
  else if (rules && !rules.mail_available) // 读不到规则（断网等）时照样显示填写框，提交时由后端回答
    body = (
      <>
        <Notice tone="warn" role="status">
          {t('fp.off')}
        </Notice>
        <div className="btn-stack">{back}</div>
      </>
    );
  else if (sentTo) {
    const [before, after] = t('fp.sent', { m: rules?.reset_link_minutes ?? '' }).split('{email}');
    body = (
      <div data-reset-sent="">
        <div className="notice" role="status" tabIndex={-1} ref={sentNotice}>
          {before}
          <b translate="no">{sentTo}</b>
          {after}
        </div>
        <p className="small muted">{t('fp.sentHelp')}</p>
        {resending && (
          <form
            id="resend-form"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              void resend();
            }}
          >
            <CaptchaField ref={captcha} error={err('captcha')} onInput={() => errs.captcha && setErrs((x) => ({ ...x, captcha: '' }))} />
            <ErrorText>{formError}</ErrorText>
          </form>
        )}
        <div className="row wrap" style={{ marginTop: 12 }}>
          {resending ? (
            <Button type="submit" form="resend-form" variant="small primary" disabled={busy}>
              {t(busy ? 'fp.busy' : 'fp.resend')}
            </Button>
          ) : (
            <Button
              variant="small ghost"
              id="resend"
              disabled={wait > 0}
              onClick={() => {
                setErrs({});
                setFormError('');
                setResending(true);
              }}
            >
              {wait > 0 ? t('fp.resendIn', { s: wait }) : t('fp.resend')}
            </Button>
          )}
          <Button
            variant="small ghost"
            id="change"
            onClick={() => {
              setSentTo('');
              setEmail('');
              setResending(false);
              setWait(0);
              setErrs({});
              setFormError('');
            }}
          >
            {t('fp.changeEmail')}
          </Button>
        </div>
        <div className="btn-stack">{back}</div>
        {devOutbox}
      </div>
    );
  } else
    body = (
      <>
        <p>{t('fp.lead')}</p>
        <form
          id="forgot-form"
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
                if (errs.email) setErrs((x) => ({ ...x, email: emailError(e.target.value, rules) })); // 边输入边更新，离开时按钮不跳动
              }}
              onBlur={() => email && setErrs((x) => ({ ...x, email: emailError(email, rules) }))}
            />
          </Field>
          <CaptchaField ref={captcha} error={err('captcha')} onInput={() => errs.captcha && setErrs((x) => ({ ...x, captcha: '' }))} />
          <ErrorText>{formError}</ErrorText>
          <Button type="submit" variant="primary fullwidth" disabled={busy}>
            {t(busy ? 'fp.busy' : 'fp.submit')}
          </Button>
        </form>
        <div className="auth-links">
          <Link to={`/login${keep}`}>{t('fp.back')}</Link>
        </div>
        {devOutbox}
      </>
    );

  return (
    <AppShell title={t('fp.title')}>
      <div className="auth-layout">
        <section className="auth-form" aria-live="polite">
          <h1>{t('fp.title')}</h1>
          {body}
        </section>
      </div>
    </AppShell>
  );
}
