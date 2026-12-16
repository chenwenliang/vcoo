/** A13 操作记录（PROTO-002-v3）：只能看；按管理员、操作类型、日期筛选；分页。日期按管理员所在时区换算后查询。 */
import { useEffect, useState } from 'react';
import type { Schemas } from '@vco/contracts';
import { errorKey, get } from '../api';
import { useT } from '../i18n';
import { useSession } from '../session';
import { fmtTime } from '../ui';

type AuditPage = Schemas['AuditPage'];
const PAGE = 15;

/** 本地日期（YYYY-MM-DD）的 0 点 → ISO 时间；plusDay 用于“到”这一天结束（不含次日 0 点）。 */
export function localDayStart(d: string, plusDay = false): string {
  const [y, m, day] = d.split('-').map(Number);
  return new Date(y, m - 1, day + (plusDay ? 1 : 0)).toISOString();
}

export default function Audit() {
  const { t } = useT();
  const { rules } = useSession();
  const [f, setF] = useState({ admin: '', action: '', from: '', to: '', page: 1 });
  const [data, setData] = useState<AuditPage | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    const q = new URLSearchParams({ page: String(f.page), page_size: String(PAGE) });
    if (f.admin) q.set('admin_id', f.admin);
    if (f.action) q.set('action', f.action);
    if (f.from) q.set('from', localDayStart(f.from));
    if (f.to) q.set('to', localDayStart(f.to, true));
    let live = true;
    get(`/audit?${q}`).then(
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
  }, [f, t]);
  const set = (k: keyof typeof f, v: string) => setF({ ...f, [k]: v, page: 1 });
  const target = (i: AuditPage['items'][number]) => {
    if (i.target_type === 'menu' && i.target_id) return t(`nav.${i.target_id}`);
    // 保存发信配置（F18.6）：SMTP 服务器 / 是否改了密码 / 不发信，按界面语言显示
    if (i.target_type === 'mail' && i.target_id && i.target_id !== 'reset') return t(`config.audit.${i.target_id}`, { l: i.target_label ?? '' });
    return i.target_label || '—';
  };
  const actionLabel = (a: string) => {
    const k = `audit.a.${a}`;
    const s = t(k);
    return s === k ? a : s;
  };
  const pages = data ? Math.max(1, Math.ceil(data.total / PAGE)) : 1;
  return (
    <>
      <div className="page-head">
        <div>
          <h1>{t('audit.title')}</h1>
          <p>{t('audit.lead', { y: rules ? Math.round(rules.audit_retention_days / 365) : 1 })}</p>
        </div>
      </div>
      <div className="filter-row">
        <label htmlFor="f-ad">
          {t('audit.filterAdmin')}
          <select id="f-ad" value={f.admin} onChange={(e) => set('admin', e.target.value)}>
            <option value="">{t('common.all')}</option>
            {data?.admins.map((a) => (
              <option key={a.id} value={a.id}>
                {a.account}
              </option>
            ))}
          </select>
        </label>
        <label htmlFor="f-ac">
          {t('audit.filterAction')}
          <select id="f-ac" value={f.action} onChange={(e) => set('action', e.target.value)}>
            <option value="">{t('common.all')}</option>
            {data?.actions.map((a) => (
              <option key={a} value={a}>
                {actionLabel(a)}
              </option>
            ))}
          </select>
        </label>
        <label htmlFor="f-from">
          {t('audit.filterFrom')}
          <input type="date" id="f-from" value={f.from} onChange={(e) => set('from', e.target.value)} />
        </label>
        <label htmlFor="f-to">
          {t('audit.filterTo')}
          <input type="date" id="f-to" value={f.to} onChange={(e) => set('to', e.target.value)} />
        </label>
      </div>
      {err ? (
        <div className="notice error" role="alert">
          {err}
        </div>
      ) : null}
      <div className="table-wrap">
        <table className="data">
          <thead>
            <tr>
              <th>{t('audit.colTime')}</th>
              <th>{t('audit.colAdmin')}</th>
              <th>{t('audit.colAction')}</th>
              <th>{t('audit.colTarget')}</th>
              <th>{t('audit.colResult')}</th>
            </tr>
          </thead>
          <tbody>
            {data && data.items.length ? (
              data.items.map((i) => (
                <tr key={i.id}>
                  <td className="mono nowrap">{fmtTime(i.created_at)}</td>
                  <td className="mono">{i.account || '—'}</td>
                  <td>{actionLabel(i.action)}</td>
                  <td className="wrap-any" translate="no">
                    {target(i)}
                  </td>
                  <td className="nowrap">
                    <span className={`dot ${i.result === 'ok' ? 'on' : 'off'}`} />
                    {t(`audit.res.${i.result}`)}
                  </td>
                </tr>
              ))
            ) : (
              <tr>
                <td colSpan={5} className="muted">
                  {data ? t('common.empty') : t('common.loading')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {data ? (
        <div className="table-foot">
          <span className="muted">{t('common.page', { p: f.page, n: pages, c: data.total })}</span>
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
    </>
  );
}
