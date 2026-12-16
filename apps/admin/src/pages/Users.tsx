/** A5 用户管理（PROTO-002-v3，PLAN-010-v1-F18.2）：列表（搜索邮箱、按状态筛选、分页）、详情抽屉、停用 / 启用、重置密码（新密码只显示一次）。
 *  抽屉里“查看他的字幕”（F18.2 Q4，F18.3 加上）：有内容管理菜单才显示，到内容管理按这个用户筛选。 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { Schemas } from '@vco/contracts';
import { errorKey, get, post } from '../api';
import { useT } from '../i18n';
import { channelOf, maybeText, tzLabel } from '../rules';
import { useSession } from '../session';
import { Dialog, Icon, PasswordOnce, fmtTime, toast } from '../ui';

type Page = Schemas['EndUserPage'];
type Row = Schemas['EndUserRow'];
type Detail = Schemas['EndUserDetail'];
type Envelope = Schemas['EndUserEnvelope'];
type Status = Row['status'];

const PAGE = 15; // 与操作记录、原型相同
const STATUSES: Status[] = ['active', 'mustChange', 'disabled'];
const SEARCH_WAIT_MS = 300; // 输入停下来这么久再查，不是每个字都请求

type Modal = { kind: 'detail'; id: string } | { kind: 'disable' | 'enable' | 'reset'; u: Row } | { kind: 'password'; email: string; password: string } | null;

/** “停用 {e} 后：”这类句子：{e} 处放加粗的邮箱。 */
function withEmail(text: string, email: string): ReactNode {
  const [a, b] = text.split('{e}');
  return (
    <>
      {a}
      <b translate="no">{email}</b>
      {b}
    </>
  );
}

function StatusBadge({ s }: { s: Status }) {
  const { t } = useT();
  return (
    <span className="nowrap">
      <span className={`dot ${s === 'active' ? 'on' : s === 'disabled' ? 'off' : 'warn'}`} />
      {t(`users.st.${s}`)}
    </span>
  );
}

export default function Users() {
  const { t, lang } = useT();
  const [f, setF] = useState<{ q: string; status: '' | Status; page: number }>({ q: '', status: '', page: 1 });
  const [typed, setTyped] = useState('');
  const [data, setData] = useState<Page | null>(null);
  const [err, setErr] = useState('');
  const [modal, setModal] = useState<Modal>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const h = setTimeout(() => setF((x) => (x.q === typed ? x : { ...x, q: typed, page: 1 })), SEARCH_WAIT_MS);
    return () => clearTimeout(h);
  }, [typed]);
  useEffect(() => {
    const q = new URLSearchParams({ page: String(f.page), page_size: String(PAGE) });
    if (f.q.trim()) q.set('q', f.q.trim());
    if (f.status) q.set('status', f.status);
    let live = true;
    get(`/users?${q}`).then(
      (r) => {
        if (!live) return;
        setData(r);
        setErr('');
      },
      (e) => live && setErr(t(errorKey(e))),
    );
    return () => {
      live = false;
    };
  }, [f, t, tick]);
  const reload = () => setTick((n) => n + 1);

  const usd = (n: number | null | undefined) => (n == null ? '—' : `$${n.toFixed(2)}`);
  const num = (n: number) => n.toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US');
  const pages = data ? Math.max(1, Math.ceil(data.total / PAGE)) : 1;
  const close = () => setModal(null);

  return (
    <>
      <div className="page-head">
        <div>
          <h1>{t('users.title')}</h1>
          <p>{t('users.lead')}</p>
        </div>
      </div>
      <div className="filter-row">
        <label className="search" htmlFor="u-q">
          <span className="sr">{t('users.search')}</span>
          <Icon name="search" />
          <input id="u-q" type="search" maxLength={320} placeholder={t('users.search')} value={typed} onChange={(e) => setTyped(e.target.value)} />
        </label>
        <label htmlFor="u-st">
          {t('users.filterStatus')}
          <select id="u-st" value={f.status} onChange={(e) => setF({ ...f, status: e.target.value as '' | Status, page: 1 })}>
            <option value="">{t('common.all')}</option>
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {t(`users.st.${s}`)}
              </option>
            ))}
          </select>
        </label>
      </div>
      {err ? (
        <div className="notice error" role="alert">
          {err}{' '}
          <button type="button" className="btn small" onClick={reload}>
            {t('common.refresh')}
          </button>
        </div>
      ) : null}
      <div className="table-wrap">
        <table className="data">
          <thead>
            <tr>
              <th>{t('users.colEmail')}</th>
              <th>{t('common.status')}</th>
              <th>{t('users.colCreated')}</th>
              <th>{t('users.colLastUsed')}</th>
              <th className="num">{t('users.colSubs')}</th>
              <th className="num">{t('users.colCost')}</th>
              <th className="num">{t('common.actions')}</th>
            </tr>
          </thead>
          <tbody>
            {data && data.items.length ? (
              data.items.map((u) => (
                <tr key={u.id} data-user={u.email}>
                  <td className="wrap-any">
                    <button type="button" className="link-btn" data-u={u.id} translate="no" onClick={() => setModal({ kind: 'detail', id: u.id })}>
                      {u.email}
                    </button>
                  </td>
                  <td>
                    <StatusBadge s={u.status} />
                  </td>
                  <td className="mono nowrap">{fmtTime(u.created_at).slice(0, 10)}</td>
                  <td className="mono nowrap">{u.last_used_day ?? <span className="muted">{t('users.noRecord')}</span>}</td>
                  <td className="num">{num(u.subtitles)}</td>
                  <td className="num" title={u.month_has_unpriced ? t('users.unpriced') : undefined}>
                    {usd(u.month_usd)}
                    {u.month_has_unpriced ? <span className="muted"> *</span> : null}
                    {u.month_maybe.calls ? (
                      <span className="muted" title={t('users.maybeNote')} data-mark>
                        {' †'}
                      </span>
                    ) : null}
                  </td>
                  <td>
                    <div className="row-actions">
                      <button type="button" className="btn small" data-act={u.status === 'disabled' ? 'enable' : 'disable'} data-id={u.id} onClick={() => setModal({ kind: u.status === 'disabled' ? 'enable' : 'disable', u })}>
                        {t(u.status === 'disabled' ? 'users.enable' : 'users.disable')}
                      </button>
                      <button type="button" className="btn small" data-act="reset" data-id={u.id} onClick={() => setModal({ kind: 'reset', u })}>
                        {t('users.reset')}
                      </button>
                    </div>
                  </td>
                </tr>
              ))
            ) : (
              <tr>
                <td colSpan={7} className="muted">
                  {data ? t('common.empty') : t('common.loading')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {data ? (
        <div className="table-foot">
          <span className="muted">
            {t('common.page', { p: f.page, n: pages, c: data.total })}
            {` · ${t('users.monthTz', { tz: tzLabel(data.stats_timezone, lang) })}`}
            {data.items.some((u) => u.month_has_unpriced) ? ` · * ${t('users.unpriced')}` : ''}
          </span>
          <span className="row">
            <button type="button" className="btn small" data-pg={f.page - 1} disabled={f.page <= 1} onClick={() => setF({ ...f, page: f.page - 1 })}>
              {t('common.prev')}
            </button>
            <button type="button" className="btn small" data-pg={f.page + 1} disabled={f.page >= pages} onClick={() => setF({ ...f, page: f.page + 1 })}>
              {t('common.next')}
            </button>
          </span>
        </div>
      ) : null}
      {data?.items.some((u) => u.month_maybe.calls) ? (
        <p className="small muted" style={{ marginTop: 8 }} id="u-maybe-note">
          † {t('users.maybeNote')}
        </p>
      ) : null}

      {modal?.kind === 'detail' ? <UserDrawer id={modal.id} onClose={close} onAct={(kind, u) => setModal({ kind, u })} /> : null}
      {modal?.kind === 'disable' ? (
        <Confirm
          title={t('users.disableTitle')}
          body={
            <>
              <p>{withEmail(t('users.disableBody'), modal.u.email)}</p>
              <ul className="conseq">
                {['users.disableL1', 'users.disableL2', 'users.disableL3', 'users.disableL4'].map((k) => (
                  <li key={k}>{t(k)}</li>
                ))}
              </ul>
            </>
          }
          ok={t('users.disableOk')}
          run={() => post(`/users/${modal.u.id}/disable`)}
          onClose={close}
          onDone={() => {
            close();
            reload();
            toast(t('users.disabledToast', { e: modal.u.email }));
          }}
        />
      ) : null}
      {modal?.kind === 'enable' ? (
        <Confirm
          title={t('users.enableTitle')}
          body={<p>{withEmail(t('users.enableBody'), modal.u.email)}</p>}
          ok={t('users.enableOk')}
          run={() => post(`/users/${modal.u.id}/enable`)}
          onClose={close}
          onDone={() => {
            close();
            reload();
            toast(t('users.enabledToast', { e: modal.u.email }));
          }}
        />
      ) : null}
      {modal?.kind === 'reset' ? (
        <Confirm
          title={t('users.resetTitle')}
          body={<p>{withEmail(t('users.resetBody'), modal.u.email)}</p>}
          ok={t('users.resetOk')}
          run={() => post(`/users/${modal.u.id}/reset-password`)}
          onClose={close}
          onDone={(r) => {
            reload();
            setModal({ kind: 'password', email: modal.u.email, password: (r as { password: string }).password });
          }}
        />
      ) : null}
      {modal?.kind === 'password' ? <PasswordOnce title={t('users.newPwTitle')} body={withEmail(t('users.newPwBody'), modal.email)} password={modal.password} onClose={close} /> : null}
    </>
  );
}

function Confirm({ title, body, ok, run, onClose, onDone }: { title: ReactNode; body: ReactNode; ok: string; run: () => Promise<unknown>; onClose: () => void; onDone: (r: unknown) => void }) {
  const { t } = useT();
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <Dialog
      title={title}
      ok={ok}
      busy={busy}
      error={err}
      onClose={onClose}
      onOk={async () => {
        setErr('');
        setBusy(true);
        try {
          onDone(await run());
        } catch (e) {
          setErr(t(errorKey(e)));
        } finally {
          setBusy(false);
        }
      }}
    >
      {body}
    </Dialog>
  );
}

function UserDrawer({ id, onClose, onAct }: { id: string; onClose: () => void; onAct: (kind: 'disable' | 'enable' | 'reset', u: Row) => void }) {
  const { t, lang } = useT();
  const { me } = useSession();
  const [env, setEnv] = useState<Envelope | null>(null);
  const [err, setErr] = useState('');
  const seq = useRef(0);
  const load = useCallback(async () => {
    const n = ++seq.current;
    try {
      const r = await get(`/users/${id}`);
      if (n === seq.current) {
        setEnv(r);
        setErr('');
      }
    } catch (e) {
      if (n === seq.current) setErr(t(errorKey(e)));
    }
  }, [id, t]);
  useEffect(() => {
    void load();
  }, [load]);
  const u: Detail | undefined = env?.user;
  const region = (c: string | null | undefined) => {
    if (!c) return t('d.unknown');
    try {
      return new Intl.DisplayNames([lang === 'zh' ? 'zh-Hans' : 'en'], { type: 'region' }).of(c) ?? c;
    } catch {
      return c;
    }
  };
  const uiLang = (c: string | null | undefined) => {
    if (!c) return '—';
    const k = `d.lang.${c}`;
    const s = t(k);
    return s === k ? c : s;
  };
  const channel = (d: Detail) => {
    const c = channelOf(d.acquisition, d.signup_via);
    return c.kind === 'list' ? c.text : t(c.kind === 'direct' ? 'd.channel.direct' : 'd.unknown');
  };
  const usd = (n: number | null | undefined) => (n == null ? '—' : `$${n.toFixed(2)}`);
  const cny = (n: number | null | undefined) => (n == null || !env ? '—' : `¥${(n * env.usd_to_cny).toFixed(2)}`);
  const num = (n: number) => n.toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US');
  return (
    <Dialog id="drawer" drawer cancel={false} title={<span translate="no" style={{ overflowWrap: 'anywhere' }}>{u?.email ?? t('users.detail')}</span>} onClose={onClose}>
      {err ? (
        <div className="notice error" role="alert">
          {err}{' '}
          <button type="button" className="btn small" onClick={() => void load()}>
            {t('common.refresh')}
          </button>
        </div>
      ) : null}
      {u ? (
        <>
          <dl className="kv">
            <dt>{t('common.status')}</dt>
            <dd>
              <StatusBadge s={u.status} />
            </dd>
            <dt>{t('users.dCreated')}</dt>
            <dd className="mono">{fmtTime(u.created_at)}</dd>
            <dt>{t('users.dLastUsed')}</dt>
            <dd className="mono">{u.last_used_day ?? t('users.noRecord')}</dd>
            <dt>{t('users.dFirst')}</dt>
            <dd className="mono">{u.first_generation_at ? fmtTime(u.first_generation_at) : '—'}</dd>
            <dt>{t('users.dSubs')}</dt>
            <dd>
              {num(u.subtitles)} {t('common.paren', { x: `${t('users.dShared')} ${num(u.shared)}` })}
            </dd>
            <dt>{t('users.dCalls')}</dt>
            <dd data-calls>{t('users.callsSplit', { a: num(u.month_calls), b: num(u.month_maybe.calls), c: num(u.month_free) })}</dd>
            <dt>{t('users.dCost')}</dt>
            <dd>
              {usd(u.month_usd)} <span className="muted">({cny(u.month_usd)})</span>
              {u.month_has_unpriced ? <span className="small muted"> · {t('users.unpriced')}</span> : null}
            </dd>
            <dt>{t('users.dMaybe')}</dt>
            <dd data-maybe={u.month_maybe.calls}>
              {u.month_maybe.calls ? (
                <>
                  {maybeText(u.month_maybe, t, num, env?.usd_to_cny)}
                  <br />
                  <span className="small muted">{t('users.dMaybeNote')}</span>
                </>
              ) : (
                '0'
              )}
            </dd>
            <dt>{t('users.dModels')}</dt>
            <dd className="mono">{u.models.length ? u.models.map((m) => <div key={m.purpose}>{m.model}</div>) : '—'}</dd>
            <dt>{t('users.dSessions')}</dt>
            <dd>{t('users.dSessionsV', { w: u.web_sessions, x: u.extension_sessions })}</dd>
            <dt>{t('users.dTerms')}</dt>
            <dd>{u.terms_version || '—'}</dd>
            <dt>{t('d.country')}</dt>
            <dd>{region(u.country)}</dd>
            <dt>
              {t('d.uiLang')} / {t('d.browserLang')}
            </dt>
            <dd>
              {uiLang(u.ui_language)} / <span className="mono">{u.browser_language || '—'}</span>
            </dd>
            <dt>{t('d.channel')}</dt>
            <dd>{channel(u)}</dd>
          </dl>
          <p className="small muted">{t('users.dNoKey')}</p>
          <p className="small muted">{env ? t('users.monthTz', { tz: tzLabel(env.stats_timezone, lang) }) : null}</p>
          <p className="small muted">{env?.last_used_since ? t('users.recordSince', { d: env.last_used_since }) : t('users.recordNone')}</p>
          <div className="drawer-actions">
            <button type="button" className="btn small" data-ua={u.status === 'disabled' ? 'enable' : 'disable'} onClick={() => onAct(u.status === 'disabled' ? 'enable' : 'disable', u)}>
              {t(u.status === 'disabled' ? 'users.enable' : 'users.disable')}
            </button>
            <button type="button" className="btn small" data-ua="reset" onClick={() => onAct('reset', u)}>
              {t('users.reset')}
            </button>
            {me?.menus.includes('content') ? (
              <Link className="btn small ghost" data-ua="subs" to={`/content?owner=${encodeURIComponent(u.id)}`} onClick={onClose}>
                {t('users.dViewSubs')}
              </Link>
            ) : null}
          </div>
        </>
      ) : err ? null : (
        <p className="muted">{t('common.loading')}</p>
      )}
    </Dialog>
  );
}
