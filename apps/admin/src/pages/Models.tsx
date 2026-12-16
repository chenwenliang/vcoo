/** A7 模型管理（PROTO-002-v3，PLAN-010-v1-F18.4；接口见 docs/reference/api-admin-ops.md 7.4）：用户设置页下拉里能选的模型。翻译 / 语音识别两个页签，每个服务类型一张表；
 *  新增、编辑、停用（先确认）/ 启用、上移下移。服务类型、官方地址、名称规则都来自 GET /admin/models（后端一处定义）。
 *  WhisperX 那一行不能改名、停用（Q7）；一组里没有显示中的模型时写明用户只能手填（Q6）。 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Schemas } from '@vco/contracts';
import { ApiError, errorKey, get, post, put } from '../api';
import { useT } from '../i18n';
import { endpointOk, modelGroup, modelNameProblem } from '../rules';
import { Dialog, Field, Icon, toast } from '../ui';

type Opt = Schemas['ModelOptionOut'];
type Page = Schemas['ModelOptionPage'];
type Purpose = 'translation' | 'asr';

type Modal = { kind: 'form'; o: Opt | null } | { kind: 'disable'; o: Opt } | null;

export default function Models() {
  const { t, lang } = useT();
  const [tab, setTab] = useState<Purpose>('translation');
  const [data, setData] = useState<Page | null>(null);
  const [loadErr, setLoadErr] = useState('');
  const [modal, setModal] = useState<Modal>(null);
  const focusAfter = useRef<string | null>(null);
  const load = useCallback(async () => {
    try {
      setData(await get('/models'));
      setLoadErr('');
    } catch (e) {
      setLoadErr(t(errorKey(e)));
    }
  }, [t]);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    // 调整顺序后焦点留在同一个按钮上（照原型）
    if (focusAfter.current) {
      document.querySelector<HTMLButtonElement>(focusAfter.current)?.focus();
      focusAfter.current = null;
    }
  });

  const close = () => setModal(null);
  const saved = () => {
    close();
    void load();
    toast(t('models.saved'));
  };

  async function enable(o: Opt) {
    try {
      await post(`/models/${o.id}/enabled`, { enabled: true, version: o.version });
      void load();
      toast(t('models.saved'));
    } catch (e) {
      toast(t(errorKey(e)));
      if (e instanceof ApiError && e.code === 'admin.conflict') void load();
    }
  }

  async function move(o: Opt, dir: -1 | 1) {
    if (!data) return;
    const g = modelGroup(data.items, o.purpose, o.protocol);
    const nb = g[g.findIndex((x) => x.id === o.id) + dir];
    if (!nb) return;
    try {
      const r = await post(`/models/${o.id}/move`, { direction: dir, version: o.version, neighbor_id: nb.id, neighbor_version: nb.version });
      const moved = new Map(r.items.map((x) => [x.id, x]));
      focusAfter.current = `[data-mv="${dir}"][data-id="${o.id}"]`;
      setData({ ...data, items: data.items.map((x) => moved.get(x.id) ?? x) });
    } catch (e) {
      toast(t(errorKey(e)));
      if (e instanceof ApiError && e.code === 'admin.conflict') void load();
    }
  }

  const protoName = (p: string) => t(`models.proto.${p}`);
  const hintOf = (o: Opt) => (lang === 'en' ? o.hint_en : o.hint_zh) || o.hint_zh || o.hint_en || '';

  return (
    <>
      <div className="page-head">
        <div>
          <h1>{t('models.title')}</h1>
          <p>{t('models.lead')}</p>
        </div>
        <div className="row">
          {data ? (
            <a className="btn" id="m-preview" href={data.user_settings_url} target="_blank" rel="noopener">
              {t('models.preview')}
            </a>
          ) : null}
          <button type="button" className="btn primary" id="m-add" disabled={!data} onClick={() => setModal({ kind: 'form', o: null })}>
            {t('models.add')}
          </button>
        </div>
      </div>
      <nav className="tabs-row" aria-label={t('models.title')}>
        {(['translation', 'asr'] as Purpose[]).map((k) => (
          <a
            key={k}
            href="/models"
            data-mtab={k}
            aria-current={tab === k ? 'page' : undefined}
            onClick={(e) => {
              e.preventDefault();
              setTab(k);
            }}
          >
            {t(k === 'translation' ? 'models.tabTr' : 'models.tabAsr')}
          </a>
        ))}
      </nav>
      {loadErr ? (
        <div className="notice error" role="alert">
          {loadErr}{' '}
          <button type="button" className="btn small" onClick={() => void load()}>
            {t('common.refresh')}
          </button>
        </div>
      ) : null}
      {data
        ? (data.protocols[tab] ?? []).map((p) => {
            const list = modelGroup(data.items, tab, p);
            const empty = (data.addable[tab] ?? []).includes(p) && !list.some((x) => x.enabled); // 自建服务那一组没有模型可选，不提示
            return (
              <section key={p} className="card-box" aria-labelledby={`mg-${p}`} data-group={p}>
                <h2 id={`mg-${p}`}>
                  {protoName(p)} <span className="small muted mono">{data.endpoints[p] || ''}</span>
                </h2>
                {empty ? (
                  <div className="notice warn" role="note" data-empty={p}>
                    {t('models.emptyGroup')}
                  </div>
                ) : null}
                <div className="table-wrap">
                  <table className="data">
                    <thead>
                      <tr>
                        <th>{t('models.colOrder')}</th>
                        <th>{t('models.colModel')}</th>
                        <th>{t('models.colEndpoint')}</th>
                        <th>{t('models.colTag')}</th>
                        <th>{t('models.colHint')}</th>
                        <th>{t('common.status')}</th>
                        <th className="num">{t('common.actions')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {list.map((o, i) => (
                        <tr key={o.id} data-model={o.model} style={o.enabled ? undefined : { color: 'var(--gray)' }}>
                          <td className="nowrap">
                            <button type="button" className="icon-btn" data-mv="-1" data-id={o.id} aria-label={`${t('models.up')} ${o.model}`} disabled={i === 0} onClick={() => void move(o, -1)}>
                              <Icon name="up" />
                            </button>
                            <button type="button" className="icon-btn" data-mv="1" data-id={o.id} aria-label={`${t('models.down')} ${o.model}`} disabled={i === list.length - 1} onClick={() => void move(o, 1)}>
                              <Icon name="down" />
                            </button>
                          </td>
                          <td className="mono nowrap" translate="no">
                            {o.model}
                            {o.is_default ? (
                              <>
                                {' '}
                                <span className="badge amber">{t('models.default')}</span>
                              </>
                            ) : null}
                            {o.locked ? <span className="sub-note">{t('models.lockedNote')}</span> : null}
                          </td>
                          <td className="mono wrap-any" translate="no">
                            {o.endpoint || '—'}
                          </td>
                          <td>{o.tag ? <span className="badge">{t(`models.tag.${o.tag}`)}</span> : <span className="muted">—</span>}</td>
                          <td>
                            <span className="clip small">{hintOf(o) || '—'}</span>
                          </td>
                          <td className="nowrap">
                            <span className={`dot ${o.enabled ? 'on' : 'off'}`} />
                            {o.enabled ? t('common.enabled') : t('models.hidden')}
                          </td>
                          <td>
                            {o.locked ? null : (
                              <div className="row-actions">
                                <button type="button" className="btn small" data-medit={o.id} onClick={() => setModal({ kind: 'form', o })}>
                                  {t('common.edit')}
                                </button>
                                <button type="button" className="btn small" data-mtoggle={o.id} onClick={() => (o.enabled ? setModal({ kind: 'disable', o }) : void enable(o))}>
                                  {o.enabled ? t('common.disabled') : t('common.enabled')}
                                </button>
                              </div>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            );
          })
        : null}
      {modal?.kind === 'form' && data ? <ModelForm o={modal.o} purpose={modal.o ? (modal.o.purpose as Purpose) : tab} data={data} onClose={close} onSaved={saved} /> : null}
      {modal?.kind === 'disable' ? <DisableConfirm o={modal.o} onClose={close} onDone={saved} onConflict={() => void load()} /> : null}
    </>
  );
}

function DisableConfirm({ o, onClose, onDone, onConflict }: { o: Opt; onClose: () => void; onDone: () => void; onConflict: () => void }) {
  const { t } = useT();
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [before, after] = t('models.disableBody').split('{m}');
  return (
    <Dialog
      title={t('models.disableTitle')}
      ok={t('models.disableOk')}
      busy={busy}
      error={err}
      onClose={onClose}
      onOk={async () => {
        setErr('');
        setBusy(true);
        try {
          await post(`/models/${o.id}/enabled`, { enabled: false, version: o.version });
          onDone();
        } catch (e) {
          setErr(t(errorKey(e)));
          if (e instanceof ApiError && e.code === 'admin.conflict') onConflict();
        } finally {
          setBusy(false);
        }
      }}
    >
      <p>
        {before}
        <b className="mono">{o.model}</b>
        {after}
      </p>
    </Dialog>
  );
}

function ModelForm({ o, purpose, data, onClose, onSaved }: { o: Opt | null; purpose: Purpose; data: Page; onClose: () => void; onSaved: () => void }) {
  const { t } = useT();
  const protos = data.addable[purpose] ?? []; // 自建服务没有模型可选，不能再加（后端给出）
  const [proto, setProto] = useState(o?.protocol ?? protos[0]);
  const [model, setModel] = useState(o?.model ?? '');
  const [ep, setEp] = useState(o?.endpoint ?? '');
  const [tag, setTag] = useState<'none' | 'recommended' | 'usable'>(o?.tag ?? 'none');
  const [hz, setHz] = useState(o?.hint_zh ?? '');
  const [he, setHe] = useState(o?.hint_en ?? '');
  const [hj, setHj] = useState(o?.hint_ja ?? '');
  const [isDefault, setIsDefault] = useState(o?.is_default ?? false);
  const [enabled, setEnabled] = useState(o?.enabled ?? true);
  const [errs, setErrs] = useState<Record<string, string>>({});
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const first = useRef<HTMLInputElement & HTMLSelectElement>(null);
  useEffect(() => first.current?.focus(), []);

  const nameMsg: Record<string, string> = { required: 'common.required', format: 'models.errModel', dup: 'models.errDup' };
  function focusFirstInvalid() {
    document.querySelector<HTMLElement>('#dlg [aria-invalid="true"]')?.focus();
  }
  async function save() {
    setErr('');
    const np = modelNameProblem(model, data, data.items, purpose, proto, o?.id);
    // 不显示的模型不能新设为默认（用户 2026-10-22 决定）；已经是默认、后来停用的照常能保存
    const hiddenDefault = isDefault && !enabled && !(o?.is_default && proto === o.protocol); // 换到别的服务类型 = 在那一组新设默认
    const next = { 'm-model': np ? t(nameMsg[np]) : '', 'm-ep': endpointOk(ep) ? '' : t('models.errHttps'), 'm-def': hiddenDefault ? t('models.errDefaultHidden') : '' };
    setErrs(next);
    if (next['m-model'] || next['m-ep'] || next['m-def']) return setTimeout(focusFirstInvalid);
    const body = { purpose, protocol: proto, model: model.trim(), endpoint: ep.trim(), tag: tag === 'none' ? null : tag, hint_zh: hz, hint_en: he, hint_ja: hj, is_default: isDefault, enabled };
    setBusy(true);
    try {
      if (o) await put(`/models/${o.id}`, { ...body, version: o.version });
      else await post('/models', body);
      onSaved();
    } catch (e) {
      const field = e instanceof ApiError ? (e.details.field as string | undefined) : undefined;
      if (e instanceof ApiError && e.code === 'admin.model_taken') setErrs({ 'm-model': t('models.errDup') });
      else if (e instanceof ApiError && e.code === 'request.invalid' && field === 'model') setErrs({ 'm-model': t('models.errModel') });
      else if (e instanceof ApiError && e.code === 'request.invalid' && field === 'endpoint') setErrs({ 'm-ep': t('models.errHttps') });
      else if (e instanceof ApiError && e.code === 'request.invalid' && field === 'is_default') setErrs({ 'm-def': t('models.errDefaultHidden') });
      else return setErr(t(errorKey(e)));
      setTimeout(focusFirstInvalid);
    } finally {
      setBusy(false);
    }
  }
  const [epBefore, epAfter] = t('models.fEndpointHint').split('{d}');
  return (
    <Dialog title={t(o ? 'models.editTitle' : 'models.addTitle')} ok={t('common.save')} wide busy={busy} error={err} onOk={() => void save()} onClose={onClose}>
      <div className="form-grid">
        <Field id="m-proto" label={t('models.fProto')}>
          <select id="m-proto" ref={o ? first : undefined} value={proto} onChange={(e) => setProto(e.target.value)}>
            {protos.map((p) => (
              <option key={p} value={p}>
                {t(`models.proto.${p}`)}
              </option>
            ))}
          </select>
        </Field>
        <Field id="m-model" label={t('models.fModel')} hint={t('models.fModelHint')} error={errs['m-model']}>
          <input id="m-model" ref={o ? undefined : first} value={model} maxLength={data.model_max_len} translate="no" onChange={(e) => setModel(e.target.value)} aria-invalid={!!errs['m-model']} aria-describedby="m-model-hint m-model-err" />
        </Field>
      </div>
      <label className="field" htmlFor="m-ep">
        {t('models.fEndpoint')}
        <input id="m-ep" type="url" value={ep} placeholder="https://" translate="no" onChange={(e) => setEp(e.target.value)} aria-invalid={!!errs['m-ep']} aria-describedby="m-ep-hint m-ep-err" />
        <small id="m-ep-hint">
          {epBefore}
          <span className="mono" id="m-ep-def">
            {data.endpoints[proto] || '—'}
          </span>
          {epAfter}
        </small>
        <span className="field-error" id="m-ep-err" role="alert" hidden={!errs['m-ep']}>
          {errs['m-ep']}
        </span>
      </label>
      <Field id="m-tag" label={t('models.fTag')}>
        <select id="m-tag" value={tag} onChange={(e) => setTag(e.target.value as typeof tag)}>
          {['none', 'recommended', 'usable'].map((g) => (
            <option key={g} value={g}>
              {t(`models.tag.${g}`)}
            </option>
          ))}
        </select>
      </Field>
      <Field id="m-hz" label={t('models.fHintZh')}>
        <textarea id="m-hz" rows={2} maxLength={data.hint_max_len} value={hz} onChange={(e) => setHz(e.target.value)} />
      </Field>
      <Field id="m-he" label={t('models.fHintEn')}>
        <textarea id="m-he" rows={2} maxLength={data.hint_max_len} value={he} onChange={(e) => setHe(e.target.value)} />
      </Field>
      <Field id="m-hj" label={t('models.fHintJa')} hint={t('models.fHintJaNote')}>
        <textarea id="m-hj" rows={2} maxLength={data.hint_max_len} value={hj} onChange={(e) => setHj(e.target.value)} aria-describedby="m-hj-hint" />
      </Field>
      <label className="check-line" htmlFor="m-def">
        <input type="checkbox" id="m-def" checked={isDefault} onChange={(e) => setIsDefault(e.target.checked)} aria-invalid={!!errs['m-def']} aria-describedby="m-def-err" />
        {t('models.fDefault')}
      </label>
      <span className="field-error" id="m-def-err" role="alert" hidden={!errs['m-def']}>
        {errs['m-def']}
      </span>
      <label className="check-line" htmlFor="m-en">
        <input type="checkbox" id="m-en" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
        {t('models.fEnabled')}
      </label>
    </Dialog>
  );
}
