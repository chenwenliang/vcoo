/** A10 发布管理（PROTO-002-v3，PLAN-010-v1-F18.7；接口见 docs/reference/api-admin-ops.md 7.9）：当前版本、上传新版本（检查 → 更新说明 → 发布）、插件面板提示效果、历史版本与退回。
 *  检查以后端为准（vco/domain/release.py）：这里只先挡住不是 .zip、超过大小上限的文件；上限数字来自 GET /admin/release 的 rules。
 *  面板示意用插件自己的语言包文字（@vco/i18n 的 popup.*），不在后台另写一份。 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Schemas } from '@vco/contracts';
import { translate } from '@vco/i18n';
import { ApiError, del, errorKey, get, post, upload } from '../api';
import { useT } from '../i18n';
import { fmtSize, releaseFileProblem, releaseNotesProblems, releaseReasonKey } from '../rules';
import { Dialog, Field, Icon, toast } from '../ui';

type Data = Schemas['ReleasePage'];
type Rel = Schemas['ReleaseOut'];
type Uploaded = Schemas['ReleaseUploadOut'];

type Up = { kind: 'idle' } | { kind: 'checking' } | { kind: 'error'; text: string } | { kind: 'ok'; file: string; pkg: Uploaded };

export default function Release() {
  const { t, lang } = useT();
  const [data, setData] = useState<Data | null>(null);
  const [loadErr, setLoadErr] = useState('');
  const [up, setUp] = useState<Up>({ kind: 'idle' });
  const [notes, setNotes] = useState({ zh: '', en: '', ja: '' });
  const [errs, setErrs] = useState<Record<string, string>>({});
  const [formErr, setFormErr] = useState('');
  const [drag, setDrag] = useState(false);
  const [dialog, setDialog] = useState<{ kind: 'publish' } | { kind: 'rollback'; rel: Rel } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const focusNext = useRef<string | null>(null); // 画面更新后要聚焦的元素（上传区内容换了之后）
  useEffect(() => {
    if (!focusNext.current) return;
    document.querySelector<HTMLElement>(focusNext.current)?.focus();
    focusNext.current = null;
  });

  const load = useCallback(async () => {
    try {
      setData(await get('/release'));
      setLoadErr('');
    } catch (e) {
      setLoadErr(t(errorKey(e)));
    }
  }, [t]);
  useEffect(() => {
    void load();
  }, [load]);

  /** 后端的“不通过”原因 → 文字；其他错误按通用说法。 */
  const errorText = useCallback(
    (e: unknown): string => {
      if (e instanceof ApiError && e.code === 'request.too_large') return t('release.err.too_large', { n: String(data?.rules.max_mb ?? '') });
      if (e instanceof ApiError && e.code === 'admin.release_invalid') {
        const d = e.details as Record<string, string>;
        const reason = d.reason ?? '';
        return t(releaseReasonKey(reason), { ...d, n: String(data?.rules.max_mb ?? '') });
      }
      if (e instanceof ApiError && e.code === 'admin.conflict') return t('common.conflict');
      return t(errorKey(e));
    },
    [t, data],
  );

  if (!data) {
    return (
      <>
        <div className="page-head">
          <div>
            <h1>{t('release.title')}</h1>
            <p>{t('release.lead')}</p>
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

  const c = data.current;
  const noteOf = (r: Rel) => r.notes[lang] || r.notes.en || '';
  const focusAfter = (sel: string) => {
    focusNext.current = sel;
  };

  async function handle(f: File | undefined) {
    if (!f) return;
    setFormErr('');
    setErrs({});
    const problem = releaseFileProblem(f.name, f.size, data!.rules.max_mb);
    if (problem) {
      setUp({ kind: 'error', text: t(releaseReasonKey(problem), { n: String(data!.rules.max_mb) }) });
      return focusAfter('#r-clear');
    }
    setUp({ kind: 'checking' });
    try {
      const pkg = await upload('/release/upload', new Blob([f], { type: 'application/zip' }));
      setNotes({ zh: '', en: '', ja: '' });
      setUp({ kind: 'ok', file: f.name, pkg });
      focusAfter('#n-zh');
    } catch (e) {
      setUp({ kind: 'error', text: errorText(e) });
      focusAfter('#r-clear');
    }
  }

  function clear() {
    if (up.kind === 'ok') void del(`/release/uploads/${up.pkg.upload_id}`).catch(() => undefined); // 删不掉的到期由维护清理删除
    setUp({ kind: 'idle' });
    setErrs({});
    setFormErr('');
    focusAfter('#r-file');
  }

  function askPublish() {
    const e = Object.fromEntries(releaseNotesProblems(notes).map((id) => [id, t('common.required')]));
    setErrs(e);
    if (Object.keys(e).length) {
      setFormErr(t('release.errNotes'));
      return focusAfter('#up-area [aria-invalid="true"]');
    }
    setFormErr('');
    setDialog({ kind: 'publish' });
  }

  const panelMini = (v: string) => (
    <div className="panel-mini" aria-label={t('release.panelPreview')}>
      <div className="ph">
        <span className="logo-mark" style={{ width: 22, height: 22 }}>
          <Icon name="activity" />
        </span>
        <b>vco</b>
        <span className="small muted" style={{ marginLeft: 'auto' }} translate="no">
          demo@example.com · {translate(lang, 'popup.loggedIn')}
        </span>
      </div>
      <div className="pb">
        <div className="notice warn">
          <b>{translate(lang, 'popup.newVersion')}</b> <span className="tc">{v}</span>{' '}
          <span className="btn small ghost" style={{ pointerEvents: 'none' }}>
            {translate(lang, 'popup.viewUpdate')}
          </span>
        </div>
        <p className="small muted">{translate(lang, 'popup.loginFoot')}</p>
      </div>
    </div>
  );

  const inv = (id: string) => ({ 'aria-invalid': !!errs[id], 'aria-describedby': `${id}-err` });
  const noteField = (id: 'n-zh' | 'n-en' | 'n-ja', key: 'zh' | 'en' | 'ja', label: string, hint?: string) => (
    <Field id={id} label={label} hint={hint} error={errs[id]}>
      <textarea
        id={id}
        rows={2}
        maxLength={data.rules.notes_max}
        value={notes[key]}
        onChange={(e) => {
          setNotes({ ...notes, [key]: e.target.value });
          if (errs[id]) setErrs({ ...errs, [id]: '' });
        }}
        {...inv(id)}
      />
    </Field>
  );

  let upArea;
  if (up.kind === 'checking') upArea = <p role="status">{t('release.checking')}</p>;
  else if (up.kind === 'error')
    upArea = (
      <>
        <div className="notice error" role="alert">
          {up.text}
        </div>
        <button type="button" className="btn small" id="r-clear" onClick={clear}>
          {t('common.close')}
        </button>
      </>
    );
  else if (up.kind === 'ok')
    upArea = (
      <>
        <div role="status">
          <p>
            <b>
              <Icon name="check" /> {t('release.checkOk')}
            </b>{' '}
            · {t('release.fileName', { f: '' })}
            <span className="mono">{up.file}</span>
          </p>
          <ul className="check-list">
            <li>
              <Icon name="check" />
              {t('release.checkItems', { v: up.pkg.version, c: up.pkg.current_version ?? '—' })}
            </li>
            <li className="mono">
              {t('release.size')}: {fmtSize(up.pkg.size_bytes)} · SHA-256: {up.pkg.sha256.slice(0, 16)}…
            </li>
          </ul>
        </div>
        {noteField('n-zh', 'zh', t('release.notesZh'))}
        {noteField('n-en', 'en', t('release.notesEn'))}
        {noteField('n-ja', 'ja', t('release.notesJa'), t('release.notesJaNote'))}
        <p className="form-error" id="r-err" role="alert">
          {formErr}
        </p>
        <div className="form-footer">
          <button type="button" className="btn" id="r-clear" onClick={clear}>
            {t('common.cancel')}
          </button>
          <button type="button" className="btn primary" id="r-pub" onClick={askPublish}>
            {t('release.publish')}
          </button>
        </div>
      </>
    );
  else
    upArea = (
      <label
        className={`dropzone${drag ? ' drag' : ''}`}
        id="drop"
        htmlFor="r-file"
        onDragOver={(e) => {
          e.preventDefault();
          setDrag(true);
        }}
        onDragLeave={() => setDrag(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDrag(false);
          void handle(e.dataTransfer.files[0]);
        }}
      >
        {t('release.drop')}{' '}
        <span className="btn small" style={{ marginLeft: 6 }}>
          {t('release.choose')}
        </span>
        <input
          id="r-file"
          ref={fileRef}
          type="file"
          accept=".zip,application/zip"
          className="sr"
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = ''; // 同一个文件再选一次也能触发
            void handle(f);
          }}
        />
      </label>
    );

  return (
    <>
      <div className="page-head">
        <div>
          <h1>{t('release.title')}</h1>
          <p>{t('release.lead')}</p>
        </div>
      </div>
      <div className="grid-2" style={{ alignItems: 'start' }}>
        <section className="card-box" aria-labelledby="rc-h">
          <h2 id="rc-h">
            {t('release.current')} <span className="mono">{c?.version ?? '—'}</span>
          </h2>
          {c && !data.current_file_ok ? (
            <div className="notice error" role="alert" id="rc-missing">
              {t('release.err.file_missing')}
            </div>
          ) : null}
          {c ? (
            <dl className="kv">
              <dt>{t('release.date')}</dt>
              <dd className="mono">{c.date}</dd>
              <dt>{t('release.size')}</dt>
              <dd>{fmtSize(c.size_bytes)}</dd>
              <dt>{t('release.sha')}</dt>
              <dd className="mono" style={{ overflowWrap: 'anywhere' }}>
                {c.sha256}
              </dd>
              <dt>{t('release.downloads')}</dt>
              <dd>{c.downloads.toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US')}</dd>
              <dt>{t('release.notes')}</dt>
              <dd>{noteOf(c)}</dd>
            </dl>
          ) : null}
        </section>
        <section className="card-box" aria-labelledby="ru-h">
          <h2 id="ru-h">{t('release.upload')}</h2>
          <div id="up-area">{upArea}</div>
        </section>
      </div>
      {c ? (
        <section className="card-box" aria-labelledby="rp-h">
          <h2 id="rp-h">{t('release.panelPreview')}</h2>
          {panelMini(c.version)}
        </section>
      ) : null}
      <section aria-labelledby="rh-h">
        <h2 id="rh-h" style={{ fontSize: 18, margin: '8px 0 12px' }}>
          {t('release.history')}
        </h2>
        <div className="table-wrap">
          <table className="data">
            <thead>
              <tr>
                <th>{t('release.version')}</th>
                <th>{t('release.date')}</th>
                <th className="num">{t('release.size')}</th>
                <th className="num">{t('release.downloads')}</th>
                <th>{t('release.notes')}</th>
                <th className="num">{t('common.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {data.history.map((r) => (
                <tr key={r.version}>
                  <td className="mono">
                    {r.version}
                    {r.current ? (
                      <>
                        {' '}
                        <span className="badge amber">{t('release.isCurrent')}</span>
                      </>
                    ) : null}
                  </td>
                  <td className="mono">{r.date}</td>
                  <td className="num">{fmtSize(r.size_bytes)}</td>
                  <td className="num">{r.downloads.toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US')}</td>
                  <td>
                    <span className="clip small">{noteOf(r)}</span>
                  </td>
                  <td>
                    <div className="row-actions">
                      {r.current ? null : (
                        <button type="button" className="btn small" data-rb={r.version} onClick={() => setDialog({ kind: 'rollback', rel: r })}>
                          {t('release.rollback')}
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      {dialog?.kind === 'publish' && up.kind === 'ok' ? (
        <ActionDialog
          title={t('release.publishTitle', { v: up.pkg.version })}
          ok={t('release.publish')}
          body={
            <>
              <p>{t('release.publishBody', { v: up.pkg.version })}</p>
              {panelMini(up.pkg.version)}
            </>
          }
          run={() => post(`/release/uploads/${up.pkg.upload_id}/publish`, { notes: { zh: notes.zh, en: notes.en, ja: notes.ja }, version: data.version })}
          errorText={errorText}
          onClose={() => setDialog(null)}
          onFail={(e) => {
            if (e instanceof ApiError && e.code === 'admin.conflict') void load();
            if (e instanceof ApiError && e.code === 'not_found') {
              setDialog(null);
              setUp({ kind: 'error', text: t('error.not_found') });
              void load();
            }
          }}
          onDone={(d) => {
            setDialog(null);
            setData(d);
            setUp({ kind: 'idle' });
            toast(t('release.published', { v: up.pkg.version }));
          }}
        />
      ) : null}
      {dialog?.kind === 'rollback' ? (
        <ActionDialog
          title={t('release.rollbackTitle', { v: dialog.rel.version })}
          ok={t('release.rollback')}
          body={<p>{t('release.rollbackBody', { v: dialog.rel.version, c: c?.version ?? '—' })}</p>}
          run={() => post(`/release/versions/${encodeURIComponent(dialog.rel.version)}/rollback`, { version: data.version })}
          errorText={errorText}
          onClose={() => setDialog(null)}
          onFail={(e) => {
            if (e instanceof ApiError && (e.code === 'admin.conflict' || e.code === 'not_found')) void load();
          }}
          onDone={(d) => {
            setDialog(null);
            setData(d);
            toast(t('release.rolledBack', { v: dialog.rel.version }));
          }}
        />
      ) : null}
    </>
  );
}

function ActionDialog({ title, ok, body, run, errorText, onClose, onFail, onDone }: {
  title: string;
  ok: string;
  body: React.ReactNode;
  run: () => Promise<Data>;
  errorText: (e: unknown) => string;
  onClose: () => void;
  onFail: (e: unknown) => void;
  onDone: (d: Data) => void;
}) {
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
          setErr(errorText(e));
          onFail(e);
        } finally {
          setBusy(false);
        }
      }}
    >
      {body}
    </Dialog>
  );
}
