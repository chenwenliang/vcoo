/** A11、A12 权限管理（PROTO-002-v3）：管理员（新建、改角色、重置密码、停用 / 启用）与角色（新建、编辑、删除；超级管理员锁定）。 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { Schemas } from '@vco/contracts';
import { ApiError, del, errorKey, get, post, put } from '../api';
import { useT } from '../i18n';
import { accountOk } from '../rules';
import { useSession } from '../session';
import { Dialog, Field, PasswordOnce, fmtTime, toast } from '../ui';
import { roleLabel } from './Shell';

type AdminOut = Schemas['AdminOut'];
type RoleOut = Schemas['RoleOut'];
type Tab = 'admins' | 'roles';

type Modal =
  | { kind: 'adminNew' }
  | { kind: 'adminRoles'; a: AdminOut }
  | { kind: 'adminDisable'; a: AdminOut }
  | { kind: 'adminReset'; a: AdminOut }
  | { kind: 'role'; r: RoleOut | null }
  | { kind: 'roleDelete'; r: RoleOut }
  | { kind: 'password'; title: string; account: string; password: string }
  | null;

export default function Perm() {
  const { t } = useT();
  const { me } = useSession();
  const [tab, setTab] = useState<Tab>('admins');
  const [admins, setAdmins] = useState<AdminOut[] | null>(null);
  const [roles, setRoles] = useState<RoleOut[] | null>(null);
  const [loadErr, setLoadErr] = useState('');
  const [modal, setModal] = useState<Modal>(null);
  const load = useCallback(async () => {
    try {
      const [a, r] = await Promise.all([get('/admins'), get('/roles')]);
      setAdmins(a.items);
      setRoles(r.items);
      setLoadErr('');
    } catch (e) {
      setLoadErr(t(errorKey(e)));
    }
  }, [t]);
  useEffect(() => {
    void load();
  }, [load]);

  const close = () => setModal(null);
  const done = (msg: string) => {
    close();
    void load();
    toast(msg);
  };

  const head = (
    <div className="page-head">
      <div>
        <h1>{t('perm.title')}</h1>
        <p>{t('perm.lead')}</p>
      </div>
      <button type="button" className="btn primary" id="p-add" onClick={() => setModal(tab === 'admins' ? { kind: 'adminNew' } : { kind: 'role', r: null })}>
        {t(tab === 'admins' ? 'perm.addAdmin' : 'perm.addRole')}
      </button>
    </div>
  );
  const tabs = (
    <nav className="tabs-row" aria-label={t('perm.title')}>
      {(['admins', 'roles'] as Tab[]).map((k) => (
        <a
          key={k}
          href="/perm"
          data-ptab={k}
          aria-current={tab === k ? 'page' : undefined}
          onClick={(e) => {
            e.preventDefault();
            setTab(k);
          }}
        >
          {t(k === 'admins' ? 'perm.tabAdmins' : 'perm.tabRoles')}
        </a>
      ))}
    </nav>
  );

  return (
    <>
      {head}
      {tabs}
      {loadErr ? (
        <div className="notice error" role="alert">
          {loadErr}{' '}
          <button type="button" className="btn small" onClick={() => void load()}>
            {t('common.refresh')}
          </button>
        </div>
      ) : null}
      {tab === 'admins' && admins ? (
        <div className="table-wrap">
          <table className="data">
            <thead>
              <tr>
                <th>{t('perm.colAccount')}</th>
                <th>{t('perm.colName')}</th>
                <th>{t('perm.colRoles')}</th>
                <th>{t('common.status')}</th>
                <th>{t('perm.colLastLogin')}</th>
                <th className="num">{t('common.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {admins.map((a) => (
                <tr key={a.id} data-account={a.account}>
                  <td className="mono">
                    {a.account}
                    {a.id === me?.id ? <span className="small muted"> {t('perm.you')}</span> : null}
                  </td>
                  <td>{a.display_name || '—'}</td>
                  <td>{a.roles.map((r) => roleLabel(r, t)).join(t('common.listSep'))}</td>
                  <td className="nowrap">
                    <span className={`dot ${a.disabled ? 'off' : 'on'}`} />
                    {t(a.disabled ? 'common.disabled' : 'common.enabled')}
                    {a.must_change_password ? (
                      <>
                        <br />
                        <span className="small muted">{t('users.st.mustChange')}</span>
                      </>
                    ) : null}
                  </td>
                  <td className="mono nowrap">{a.last_login_at ? fmtTime(a.last_login_at) : t('perm.never')}</td>
                  <td>
                    <div className="row-actions">
                      <button type="button" className="btn small" data-aroles={a.account} onClick={() => setModal({ kind: 'adminRoles', a })}>
                        {t('perm.editRoles')}
                      </button>
                      <button type="button" className="btn small" data-areset={a.account} onClick={() => setModal({ kind: 'adminReset', a })}>
                        {t('perm.resetPw')}
                      </button>
                      <button
                        type="button"
                        className="btn small"
                        data-atoggle={a.account}
                        onClick={() => {
                          if (a.disabled) void enable(a);
                          else if (a.id === me?.id) toast(t('perm.errSelf'));
                          else setModal({ kind: 'adminDisable', a });
                        }}
                      >
                        {t(a.disabled ? 'perm.enableAdmin' : 'perm.disableAdmin')}
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {tab === 'roles' && roles ? (
        <div className="table-wrap">
          <table className="data">
            <thead>
              <tr>
                <th>{t('perm.fRoleName')}</th>
                <th>{t('perm.colMenus')}</th>
                <th className="num">{t('perm.colUsers')}</th>
                <th className="num">{t('common.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {roles.map((r) => (
                <tr key={r.id} data-role={r.name}>
                  <td>
                    <b>{roleLabel(r, t)}</b>
                    {r.is_super ? (
                      <>
                        <br />
                        <span className="small muted">{t('perm.superLocked')}</span>
                      </>
                    ) : null}
                  </td>
                  <td className="small">{r.menus.map((m) => t(`nav.${m}`)).join(t('common.listSep'))}</td>
                  <td className="num">{r.admins.length}</td>
                  <td>
                    <div className="row-actions">
                      {r.is_super ? null : (
                        <>
                          <button type="button" className="btn small" data-redit={r.id} onClick={() => setModal({ kind: 'role', r })}>
                            {t('common.edit')}
                          </button>
                          <button type="button" className="btn small" data-rdel={r.id} onClick={() => setModal({ kind: 'roleDelete', r })}>
                            {t('perm.delRole')}
                          </button>
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      {modal?.kind === 'adminNew' || modal?.kind === 'adminRoles' ? (
        <AdminForm
          a={modal.kind === 'adminRoles' ? modal.a : null}
          roles={roles ?? []}
          admins={admins ?? []}
          onClose={close}
          onCreated={(account, password) => {
            void load();
            setModal({ kind: 'password', title: t('perm.created', { a: account }), account, password });
          }}
          onSaved={() => done(t('common.savedOk'))}
        />
      ) : null}
      {modal?.kind === 'adminDisable' ? (
        <Confirm
          title={
            <>
              {t('perm.disableAdmin')} · <span className="mono">{modal.a.account}</span>
            </>
          }
          body={<p>{t('perm.disableAdminBody', { a: modal.a.account })}</p>}
          ok={t('perm.disableAdmin')}
          run={() => post(`/admins/${modal.a.id}/disable`, { version: modal.a.version })}
          onClose={close}
          onDone={() => done(t('common.savedOk'))}
        />
      ) : null}
      {modal?.kind === 'adminReset' ? (
        <Confirm
          title={
            <>
              {t('perm.resetPw')} · <span className="mono">{modal.a.account}</span>
            </>
          }
          body={<p>{t('perm.resetPwBody', { a: modal.a.account })}</p>}
          ok={t('users.resetOk')}
          run={() => post(`/admins/${modal.a.id}/reset-password`, { version: modal.a.version })}
          onClose={close}
          onDone={(r) => {
            void load();
            setModal({ kind: 'password', title: t('users.newPwTitle'), account: modal.a.account, password: (r as { password: string }).password });
          }}
        />
      ) : null}
      {modal?.kind === 'password' ? (
        <PasswordOnce
          title={modal.title}
          body={t('perm.initPwBody', { a: modal.account })}
          password={modal.password}
          onClose={() => {
            close();
            if (modal.account === me?.account) window.location.reload(); // 重置了自己的密码：登录已作废（PLAN-015-v1-A1 C4 起后端拒绝重置自己，走不到）
          }}
        />
      ) : null}
      {modal?.kind === 'role' ? <RoleForm r={modal.r} roles={roles ?? []} onClose={close} onSaved={() => done(t('perm.roleSaved'))} /> : null}
      {modal?.kind === 'roleDelete' ? (
        modal.r.admins.length ? (
          <Dialog title={t('perm.delRoleTitle', { r: roleLabel(modal.r, t) })} onClose={close}>
            <div className="notice warn" role="alert">
              {t('perm.delRoleInUse', { n: modal.r.admins.length, a: modal.r.admins.join(t('common.listSep')) })}
            </div>
          </Dialog>
        ) : (
          <Confirm title={t('perm.delRoleTitle', { r: roleLabel(modal.r, t) })} body={null} ok={t('perm.delRoleOk')} run={() => del(`/roles/${modal.r.id}?version=${modal.r.version}`)} onClose={close} onDone={() => done(t('common.savedOk'))} />
        )
      ) : null}
    </>
  );

  async function enable(a: AdminOut) {
    try {
      await post(`/admins/${a.id}/enable`, { version: a.version });
      void load();
      toast(t('common.savedOk'));
    } catch (e) {
      toast(t(errorKey(e)));
    }
  }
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

function RoleChecks({ roles, selected, onChange, error }: { roles: RoleOut[]; selected: string[]; onChange: (ids: string[]) => void; error: string }) {
  const { t } = useT();
  return (
    <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
      <legend className="small" style={{ fontWeight: 500 }}>
        {t('perm.fRoles')}
      </legend>
      <div className="checks" id="ar">
        {roles.map((r) => (
          <label key={r.id} htmlFor={`ar-${r.id}`}>
            <input type="checkbox" id={`ar-${r.id}`} value={r.id} checked={selected.includes(r.id)} onChange={(e) => onChange(e.target.checked ? [...selected, r.id] : selected.filter((x) => x !== r.id))} />
            {roleLabel(r, t)}
          </label>
        ))}
      </div>
      <span className="field-error" id="ar-err" role="alert" hidden={!error}>
        {error}
      </span>
    </fieldset>
  );
}

function AdminForm({ a, roles, admins, onClose, onCreated, onSaved }: { a: AdminOut | null; roles: RoleOut[]; admins: AdminOut[]; onClose: () => void; onCreated: (account: string, password: string) => void; onSaved: () => void }) {
  const { t } = useT();
  const { rules } = useSession();
  const [account, setAccount] = useState('');
  const [name, setName] = useState('');
  const [sel, setSel] = useState<string[]>(a ? a.roles.map((r) => r.id) : []);
  const [errs, setErrs] = useState<Record<string, string>>({});
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const accRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (a) document.querySelector<HTMLInputElement>('#ar input')?.focus();
    else accRef.current?.focus();
  }, [a]);
  async function save() {
    setErr('');
    const acc = account.trim().toLowerCase();
    const accErr = a ? '' : rules && !accountOk(acc, rules) ? t('perm.errAccount') : admins.some((x) => x.account === acc) ? t('perm.errAccountTaken') : '';
    const next = { 'na-acc': accErr, ar: sel.length ? '' : t('perm.errRoles') };
    setErrs(next);
    if (next['na-acc']) return accRef.current?.focus();
    if (next.ar) return document.querySelector<HTMLInputElement>('#ar input')?.focus();
    setBusy(true);
    try {
      if (a) {
        await put(`/admins/${a.id}/roles`, { role_ids: sel, version: a.version });
        onSaved();
      } else {
        const r = await post('/admins', { account: account.trim(), display_name: name.trim(), role_ids: sel });
        onCreated(r.admin.account, r.password);
      }
    } catch (e) {
      if (e instanceof ApiError && e.code === 'admin.account_taken') {
        setErrs({ 'na-acc': t('perm.errAccountTaken') });
        accRef.current?.focus();
      } else if (e instanceof ApiError && e.code === 'request.invalid' && e.details.field === 'account') {
        setErrs({ 'na-acc': t('perm.errAccount') });
        accRef.current?.focus();
      } else setErr(t(errorKey(e)));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      title={
        a ? (
          <>
            {t('perm.editRoles')} · <span className="mono">{a.account}</span>
          </>
        ) : (
          t('perm.addAdmin')
        )
      }
      ok={t('common.save')}
      busy={busy}
      error={err}
      onOk={() => void save()}
      onClose={onClose}
    >
      {a ? null : (
        <>
          <Field id="na-acc" label={t('perm.fAccount')} hint={t('perm.fAccountHint')} error={errs['na-acc']}>
            <input id="na-acc" ref={accRef} maxLength={32} autoComplete="off" translate="no" value={account} onChange={(e) => setAccount(e.target.value)} aria-invalid={!!errs['na-acc']} aria-describedby="na-acc-hint na-acc-err" />
          </Field>
          <Field id="na-name" label={`${t('perm.fName')} ${t('common.optional')}`}>
            <input id="na-name" maxLength={40} value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
        </>
      )}
      <RoleChecks roles={roles} selected={sel} onChange={setSel} error={errs.ar ?? ''} />
    </Dialog>
  );
}

function RoleForm({ r, roles, onClose, onSaved }: { r: RoleOut | null; roles: RoleOut[]; onClose: () => void; onSaved: () => void }) {
  const { t } = useT();
  const { rules } = useSession();
  const [name, setName] = useState(r?.name ?? '');
  const [menus, setMenus] = useState<string[]>(r?.menus ?? []);
  const [errs, setErrs] = useState<Record<string, string>>({});
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);
  useEffect(() => nameRef.current?.focus(), []);
  async function save() {
    setErr('');
    const n = name.trim();
    // 名称不分大小写不能重复（与后端同样判断；超级管理员按界面上显示的名称比）
    const dup = roles.some((x) => x.id !== r?.id && [x.name, roleLabel(x, t)].some((v) => v.toLowerCase() === n.toLowerCase()));
    const next = { 'rf-name': !n ? t('perm.errRoleName') : dup ? t('perm.errRoleDup') : '', 'rf-m': menus.length ? '' : t('perm.errMenus') };
    setErrs(next);
    if (next['rf-name']) return nameRef.current?.focus();
    if (next['rf-m']) return document.querySelector<HTMLInputElement>('#rf-m input')?.focus();
    setBusy(true);
    try {
      if (r) await put(`/roles/${r.id}`, { name: name.trim(), menus, version: r.version });
      else await post('/roles', { name: name.trim(), menus });
      onSaved();
    } catch (e) {
      if (e instanceof ApiError && e.code === 'admin.role_taken') {
        setErrs({ 'rf-name': t('perm.errRoleDup') });
        nameRef.current?.focus();
      } else setErr(t(errorKey(e)));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog title={t(r ? 'perm.editRole' : 'perm.addRole')} ok={t('common.save')} busy={busy} error={err} onOk={() => void save()} onClose={onClose}>
      <Field id="rf-name" label={t('perm.fRoleName')} error={errs['rf-name']}>
        <input id="rf-name" ref={nameRef} maxLength={30} value={name} onChange={(e) => setName(e.target.value)} aria-invalid={!!errs['rf-name']} aria-describedby="rf-name-err" />
      </Field>
      <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
        <legend className="small" style={{ fontWeight: 500 }}>
          {t('perm.fMenus')}
        </legend>
        <div className="checks" id="rf-m">
          {(rules?.menus ?? []).map((m) => (
            <label key={m} htmlFor={`rf-${m}`}>
              <input type="checkbox" id={`rf-${m}`} value={m} checked={menus.includes(m)} onChange={(e) => setMenus(e.target.checked ? [...menus, m] : menus.filter((x) => x !== m))} />
              {t(`nav.${m}`)}
            </label>
          ))}
        </div>
        <span className="field-error" id="rf-m-err" role="alert" hidden={!errs['rf-m']}>
          {errs['rf-m']}
        </span>
      </fieldset>
    </Dialog>
  );
}
