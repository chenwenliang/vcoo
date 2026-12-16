/** A9 配置管理（PROTO-002-v3，PLAN-010-v1-F18.6；接口见 docs/reference/api-admin-ops.md 7.7）：发信（SMTP）设置、当前状态、发一封测试信。
 *  规则数字来自后端，后端保存与测试时再检查一遍。 */
import { useCallback, useEffect, useState } from 'react';
import type { Schemas } from '@vco/contracts';
import { ApiError, del, errorKey, get, post, put } from '../api';
import { useT } from '../i18n';
import { alertList, alertProblem, mailFormProblems } from '../rules';
import { Dialog, Field, Icon, PwInput, fmtTime, toast } from '../ui';

type Data = Schemas['MailSettingsOut'];
type Mode = 'smtp' | 'off';
type Sec = 'starttls' | 'ssl' | 'none';

interface Form {
  mode: Mode | null;
  host: string;
  port: string;
  security: Sec;
  username: string;
  password: string;
  from: string;
  notice: boolean;
  alert: string; // 告警邮件收件人（S4 修订 3），文本框原样
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function formOf(d: Data): Form {
  return { mode: d.mode ?? null, host: d.host, port: String(d.port), security: d.security, username: d.username, password: '', from: d.from_addr, notice: d.register_notice, alert: d.alert_to.join('\n') };
}

export default function Config() {
  const { t, lang } = useT();
  const [data, setData] = useState<Data | null>(null);
  const [f, setF] = useState<Form | null>(null);
  const [loadErr, setLoadErr] = useState('');
  const [errs, setErrs] = useState<Record<string, string>>({});
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [to, setTo] = useState('');
  const [toErr, setToErr] = useState('');
  const [sending, setSending] = useState(false);
  const [res, setRes] = useState<{ ok: boolean; text: string } | null>(null);
  const [resetOpen, setResetOpen] = useState(false);

  const load = useCallback(async () => {
    try {
      const d = await get('/config/mail');
      setData(d);
      setF(formOf(d));
      setLoadErr('');
    } catch (e) {
      setLoadErr(t(errorKey(e)));
    }
  }, [t]);
  useEffect(() => {
    void load();
  }, [load]);

  if (!data || !f) {
    return (
      <>
        <div className="page-head">
          <div>
            <h1>{t('config.title')}</h1>
            <p>{t('config.lead')}</p>
          </div>
        </div>
        {loadErr ? (
          <div className="notice error" role="alert">
            {loadErr}{' '}
            <button type="button" className="btn small" onClick={() => void load()}>
              {t('common.refresh')}
            </button>
          </div>
        ) : (
          <p className="muted">{t('common.loading')}</p>
        )}
      </>
    );
  }

  const r = data.rules;
  const set = (patch: Partial<Form>) => setF({ ...f, ...patch });
  const focusFirstInvalid = () => setTimeout(() => document.querySelector<HTMLElement>('#cfg [aria-invalid="true"]')?.focus());

  /** 表单检查（保存与测试信共用）；返回是否通过。 */
  function validate(): boolean {
    const keys = mailFormProblems(data!, f!);
    const e: Record<string, string> = Object.fromEntries(Object.entries(keys).map(([k, v]) => [k, t(v)]));
    const ap = alertProblem(alertList(f!.alert), data!.rules.alert_to_max); // 不发信时也检查（原型：选“不发信”也能保存收件人）
    if (ap) e['s-alert'] = t(ap.key, { e: ap.e ?? '' });
    setErrs(e);
    if (Object.keys(e).length) focusFirstInvalid();
    return !Object.keys(e).length;
  }

  function body() {
    return {
      mode: f!.mode as Mode,
      host: f!.host.trim(),
      port: Number(f!.port.trim()) || 0,
      security: f!.security,
      username: f!.username.trim(),
      password: f!.password || null,
      from_addr: f!.from.trim(),
      register_notice: f!.notice,
      alert_to: alertList(f!.alert),
    };
  }

  /** 后端的字段错误放回对应的输入框；其他错误写在表单下方。 */
  function showError(e: unknown, setGeneral: (m: string) => void) {
    if (e instanceof ApiError && (e.code === 'request.invalid' || e.code === 'admin.mail_password_required')) {
      const field = e.details.field as string | undefined;
      const map: Record<string, [string, string]> = {
        host: ['s-host', 'config.errHost'],
        port: ['s-port', 'config.errPort'],
        username: ['s-user', 'config.errUser'],
        from_addr: ['s-from', 'config.errFrom'],
        password: ['s-pw', e.code === 'request.invalid' ? 'config.errPw' : e.details.reason === 'changed' ? 'config.pwRequired' : 'config.pwMissing'],
      };
      if (field && map[field]) {
        setErrs({ [map[field][0]]: t(map[field][1]) });
        focusFirstInvalid();
        return;
      }
      if (field === 'alert_to') {
        const v = e.details.value as string | undefined;
        setErrs({ 's-alert': v ? t('config.errAlertTo', { e: v }) : t('config.errAlertToMax') });
        focusFirstInvalid();
        return;
      }
      if (field === 'to') {
        setToErr(t('config.errEmail'));
        return;
      }
    }
    setGeneral(t(e instanceof ApiError && e.code === 'admin.conflict' ? 'common.conflict' : errorKey(e)));
  }

  async function save(ev: React.FormEvent) {
    ev.preventDefault();
    setErr('');
    if (!f!.mode) return setErr(t('config.modeRequired'));
    if (!validate()) return;
    setBusy(true);
    try {
      const d = await put('/config/mail', { ...body(), version: data!.version });
      setData(d);
      setF(formOf(d));
      setErrs({});
      toast(t(d.last_test && d.last_test.ok === false ? 'config.saveWarn' : 'common.savedOk'));
    } catch (e) {
      showError(e, setErr);
    } finally {
      setBusy(false);
    }
  }

  async function sendTest() {
    setRes(null);
    const addr = to.trim();
    if (!addr) return setToErr(t('common.required'));
    if (!EMAIL.test(addr)) return setToErr(t('config.errEmail'));
    setToErr('');
    if (!f!.mode) return setRes({ ok: false, text: t('config.modeRequired') }); // 还没选发信方式（本机测试收件箱时，审查低-7）
    if (f!.mode !== 'smtp') return setRes({ ok: false, text: t('config.testFail', { r: t('config.statusOff') }) });
    if (!validate()) return;
    setSending(true);
    try {
      const out = await post('/config/mail/test', { ...body(), to: addr, lang });
      setData({ ...data!, last_test: out.last_test });
      if (out.ok) setRes({ ok: true, text: t('config.testOk', { e: addr }) });
      else setRes({ ok: false, text: t('config.testFail', { r: t(`config.reason.${out.reason ?? 'other'}`, { c: String(out.code ?? '') }) }) });
    } catch (e) {
      showError(e, (m) => setRes({ ok: false, text: m }));
    } finally {
      setSending(false);
    }
  }

  const statusText =
    data.status === 'ok'
      ? t('config.statusOk', { s: t(data.source === 'admin' ? 'config.srcAdmin' : 'config.srcEnv') })
      : data.status === 'off'
        ? t('config.statusOff')
        : data.status === 'dev_outbox'
          ? t('config.statusDevOutbox')
          : data.status === 'password_unreadable'
            ? t('config.statusPwUnreadable')
            : t('config.statusIncomplete');
  const last = data.last_test ? t('config.lastTest', { r: t(data.last_test.ok ? 'config.lastTestOk' : 'config.lastTestFail'), d: fmtTime(data.last_test.at) }) : '';
  const pwHint = data.source === 'admin' && data.password_mask ? t('config.pwMask', { m: data.password_mask }) : t('config.pwNote');
  const inv = (id: string) => ({ 'aria-invalid': !!errs[id], 'aria-describedby': `${id}-err` });

  return (
    <>
      <div className="page-head">
        <div>
          <h1>{t('config.title')}</h1>
          <p>{t('config.lead')}</p>
        </div>
      </div>
      <div className="grid-2" style={{ gridTemplateColumns: 'minmax(0,1fr) 340px', alignItems: 'start' }}>
        <form className="card-box" id="cfg" noValidate onSubmit={(e) => void save(e)}>
          <h2>SMTP</h2>
          <fieldset style={{ border: 0, padding: 0, margin: '0 0 14px' }}>
            <legend className="small" style={{ fontWeight: 500, marginBottom: 6 }}>
              {t('config.mode')}
            </legend>
            <span className="seg-ctl">
              {(['smtp', 'off'] as Mode[]).map((m) => (
                <button key={m} type="button" data-mode={m} aria-pressed={f.mode === m} onClick={() => set({ mode: m })}>
                  {t(`config.mode.${m}`)}
                </button>
              ))}
            </span>
            {f.mode === 'off' ? (
              <p className="small muted" style={{ marginTop: 8 }}>
                {t('config.modeOffNote')}
              </p>
            ) : null}
          </fieldset>
          <div id="smtp-fields" hidden={f.mode === 'off'}>
            <div className="grid-3">
              <Field id="s-host" label={t('config.host')} error={errs['s-host']}>
                <input id="s-host" value={f.host} maxLength={r.host_max} placeholder="smtp.example.com" translate="no" onChange={(e) => set({ host: e.target.value })} {...inv('s-host')} />
              </Field>
              <Field id="s-port" label={t('config.port')} error={errs['s-port']}>
                <input id="s-port" inputMode="numeric" value={f.port} onChange={(e) => set({ port: e.target.value })} {...inv('s-port')} />
              </Field>
              <Field id="s-sec" label={t('config.security')}>
                <select id="s-sec" value={f.security} onChange={(e) => set({ security: e.target.value as Sec })}>
                  {r.securities.map((s) => (
                    <option key={s} value={s}>
                      {t(`config.sec.${s}`)}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
            <div className="form-grid">
              <Field id="s-user" label={t('config.user')} error={errs['s-user']}>
                <input id="s-user" value={f.username} maxLength={r.user_max} autoComplete="off" translate="no" onChange={(e) => set({ username: e.target.value })} {...inv('s-user')} />
              </Field>
              <Field id="s-pw" label={t('config.password')} hint={pwHint} error={errs['s-pw']}>
                <PwInput id="s-pw" value={f.password} onChange={(v) => set({ password: v })} autoComplete="new-password" invalid={!!errs['s-pw']} />
              </Field>
            </div>
            <Field id="s-from" label={t('config.from')} error={errs['s-from']}>
              <input id="s-from" value={f.from} maxLength={r.from_max} placeholder={t('config.fromHint')} translate="no" onChange={(e) => set({ from: e.target.value })} {...inv('s-from')} />
            </Field>
          </div>
          <label className="check-line" htmlFor="s-notice">
            <input type="checkbox" id="s-notice" checked={f.notice} onChange={(e) => set({ notice: e.target.checked })} />
            <span>
              {t('config.notice')}
              <br />
              <span className="small muted">{t('config.noticeNote')}</span>
            </span>
          </label>
          <Field id="s-alert" label={t('config.alertTo')} hint={t('config.alertToNote')} error={errs['s-alert']}>
            <textarea id="s-alert" rows={2} translate="no" placeholder="ops@example.com" value={f.alert} onChange={(e) => set({ alert: e.target.value })} {...inv('s-alert')} />
          </Field>
          <p className="form-error" id="cfg-err" role="alert">
            {err}
          </p>
          <div className="form-footer">
            <button type="submit" className="btn primary" id="s-save" disabled={busy}>
              {busy ? t('common.saving') : t('common.save')}
            </button>
          </div>
        </form>
        <div>
          <section className="card-box" aria-labelledby="cs-h">
            <h2 id="cs-h">{t('config.status')}</h2>
            <p role="status" id="cs-status">
              <span className={`dot ${data.status === 'ok' || data.status === 'dev_outbox' ? 'on' : 'off'}`} />
              {statusText}
            </p>
            {data.status !== 'ok' ? (
              <p className="small muted" id="cs-source" style={{ marginTop: 6 }}>
                {t('config.source', { s: t(data.source === 'admin' ? 'config.srcAdmin' : 'config.srcEnv') })}
              </p>
            ) : null}
            {last ? (
              <p className="small muted" id="cs-last" style={{ marginTop: 6 }}>
                {last}
              </p>
            ) : null}
            {data.source === 'admin' ? (
              <p style={{ marginTop: 10 }}>
                <button type="button" className="btn small" id="cs-reset" onClick={() => setResetOpen(true)}>
                  {t('config.reset')}
                </button>
              </p>
            ) : null}
          </section>
          <section className="card-box" aria-labelledby="ct-h">
            <h2 id="ct-h">{t('config.test')}</h2>
            <Field id="t-to" label={t('config.testTo')} error={toErr}>
              <input
                id="t-to"
                type="email"
                value={to}
                placeholder="you@example.com"
                translate="no"
                onChange={(e) => {
                  setTo(e.target.value);
                  if (toErr) setToErr('');
                }}
                aria-invalid={!!toErr}
                aria-describedby="t-to-err"
              />
            </Field>
            <p className="small muted">{t('config.testUnsaved')}</p>
            <p className="small" id="t-res" role="status" style={{ margin: '8px 0' }}>
              {res ? (
                res.ok ? (
                  <>
                    <Icon name="check" /> {res.text}
                  </>
                ) : (
                  <b>{res.text}</b>
                )
              ) : null}
            </p>
            <button type="button" className="btn" id="t-send" disabled={sending} onClick={() => void sendTest()}>
              {sending ? t('config.testSending') : t('config.testSend')}
            </button>
          </section>
        </div>
      </div>
      {resetOpen ? <ResetDialog version={data.version} onClose={() => setResetOpen(false)} onDone={(d) => { setResetOpen(false); setData(d); setF(formOf(d)); setErrs({}); toast(t('config.resetDone')); }} onConflict={() => void load()} /> : null}
    </>
  );
}

function ResetDialog({ version, onClose, onDone, onConflict }: { version: number; onClose: () => void; onDone: (d: Data) => void; onConflict: () => void }) {
  const { t } = useT();
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <Dialog
      title={t('config.reset')}
      ok={t('config.reset')}
      busy={busy}
      error={err}
      onClose={onClose}
      onOk={async () => {
        setErr('');
        setBusy(true);
        try {
          onDone(await del(`/config/mail?version=${version}`));
        } catch (e) {
          const conflict = e instanceof ApiError && e.code === 'admin.conflict';
          setErr(t(conflict ? 'common.conflict' : errorKey(e)));
          if (conflict) onConflict();
        } finally {
          setBusy(false);
        }
      }}
    >
      <p>{t('config.resetBody')}</p>
    </Dialog>
  );
}
