/** A8 用量与费用（PROTO-002-v3，PLAN-010-v1-F18.5；接口见 docs/reference/api-admin-ops.md 7.5、7.6）：只看，不收费。两个页签：
 *  用量汇总（最近 7 / 30 / 90 天；按天 / 按用户 / 按模型；数都由后端从用量记录算出）；
 *  价格表（编辑从今天起生效 Q1、改汇率 Q2、新增 / 删除价格 Q3、获取最新价格：先对比、勾选后保存，异常的不能勾 D6、官网上没找到的列出 Q4、已排定的新价格一起比 Q5）。 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { Schemas } from '@vco/contracts';
import { ApiError, del, errorKey, get, post, put } from '../api';
import { useT } from '../i18n';
import { fmtAudio, fmtMoney, fmtPrice, priceInput, priceInputOk, rateInputOk, tzLabel } from '../rules';
import { Dialog, Field, toast } from '../ui';

type Report = Schemas['AdminUsageReport'];
type Row = Schemas['AdminUsageRow'];
type Table = Schemas['PriceTableMeta'];
type Item = Schemas['PriceItem'];
type Fetched = Schemas['PriceFetchOut'];
type Vals = { usd_in: number | null; usd_out: number | null; usd_minute: number | null };
type By = 'day' | 'user' | 'model';

type Modal = { kind: 'edit'; p: Item; provider: string } | { kind: 'delete'; p: Item; provider: string } | { kind: 'add' } | { kind: 'rate' } | { kind: 'fetch'; f: Fetched } | null;

const RANGES = [7, 30, 90] as const;
const BYS: By[] = ['day', 'user', 'model'];

export default function Usage() {
  const { t } = useT();
  const [tab, setTab] = useState<'report' | 'prices'>('report');
  return (
    <>
      <div className="page-head">
        <div>
          <h1>{t('usage.title')}</h1>
          <p>{t('usage.lead')}</p>
        </div>
      </div>
      <nav className="tabs-row" aria-label={t('usage.title')}>
        {(['report', 'prices'] as const).map((k) => (
          <a
            key={k}
            href="/usage"
            data-utab={k}
            aria-current={tab === k ? 'page' : undefined}
            onClick={(e) => {
              e.preventDefault();
              setTab(k);
            }}
          >
            {t(k === 'report' ? 'usage.tabReport' : 'usage.tabPrices')}
          </a>
        ))}
      </nav>
      {tab === 'report' ? <ReportTab /> : <PricesTab />}
    </>
  );
}

// ---------------- 用量汇总 ----------------

function ReportTab() {
  const { t, lang } = useT();
  const [days, setDays] = useState<number>(30);
  const [by, setBy] = useState<By>('day');
  const [page, setPage] = useState(1);
  const [data, setData] = useState<Report | null>(null);
  const [err, setErr] = useState('');
  const seq = useRef(0);
  const load = useCallback(async () => {
    const n = ++seq.current; // 连着切换时只用最后一次请求的结果（先发的可能后回来）
    try {
      const r = await get(`/usage/report?days=${days}&by=${by}&page=${page}`);
      if (n !== seq.current) return;
      setData(r);
      setErr('');
    } catch (e) {
      if (n === seq.current) setErr(t(errorKey(e)));
    }
  }, [days, by, page, t]);
  useEffect(() => {
    void load();
  }, [load]);

  const usd = (r: Schemas['AdminUsageTotal']) => moneyCell(r, data?.usd_to_cny ?? 0, 'USD', t);
  const cny = (r: Schemas['AdminUsageTotal']) => moneyCell(r, data?.usd_to_cny ?? 0, 'CNY', t);
  const tok = (r: Row, n: number) => (by === 'model' && r.purpose === 'asr' ? '—' : n.toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US'));
  const audio = (r: Row) => (by === 'model' && r.purpose === 'translate' ? '—' : fmtAudio(r.audio_ms));
  const n = (v: number) => v.toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US');
  const partial = !!data && [data.total, ...data.rows].some((r) => r.usd != null && r.has_unpriced);
  // 可能收费一格（PLAN-015-v1-A3b，原型 PROTO-002-v6）：第一行次数，下面小字各占一行写能算出的约数金额、算不出的次数
  const maybeCell = (r: Schemas['AdminUsageTotal']) => {
    const m = r.maybe;
    const cant = m.no_usage + m.no_price;
    const sub = [m.usd != null ? t('fee.amt', { v: fmtMoney(m.usd, 'USD') }) : '', cant ? t('fee.cantK', { k: n(cant) }) : ''].filter(Boolean);
    return (
      <td className="num wrap" data-maybe={m.calls}>
        {m.calls ? (
          <>
            {t('fee.n', { n: n(m.calls) })}
            {sub.map((x) => (
              <span key={x} className="small muted fee-sub">
                {x}
              </span>
            ))}
          </>
        ) : (
          <span className="muted">0</span>
        )}
      </td>
    );
  };
  const freeCell = (r: Schemas['AdminUsageTotal']) => (
    <td className="num" data-free={r.free}>
      {n(r.free)}
    </td>
  );

  return (
    <>
      <div className="filter-row">
        <span className="small">{t('usage.range')}</span>
        <span className="seg-ctl">
          {RANGES.map((d) => (
            <button
              key={d}
              type="button"
              data-urange={d}
              aria-pressed={days === d}
              onClick={() => {
                setDays(d);
                setPage(1);
              }}
            >
              {t('usage.last', { n: d })}
            </button>
          ))}
        </span>
        <span className="small">{t('usage.by')}</span>
        <span className="seg-ctl">
          {BYS.map((b) => (
            <button
              key={b}
              type="button"
              data-uby={b}
              aria-pressed={by === b}
              onClick={() => {
                setBy(b);
                setPage(1);
              }}
            >
              {t(`usage.by${b[0].toUpperCase()}${b.slice(1)}`)}
            </button>
          ))}
        </span>
      </div>
      {err ? (
        <div className="notice error" role="alert">
          {err}{' '}
          <button type="button" className="btn small" onClick={() => void load()}>
            {t('common.refresh')}
          </button>
        </div>
      ) : null}
      <div className="table-wrap">
        <table className="data usage-report" id="usage-table">
          <thead>
            <tr>
              <th>{t('usage.colKey')}</th>
              <th className="num">{t('usage.colCalls')}</th>
              <th className="num">{t('usage.colTokIn')}</th>
              <th className="num">{t('usage.colTokOut')}</th>
              <th className="num">{t('usage.colAudio')}</th>
              <th className="num">{t('usage.colCost')}</th>
              <th className="num">{t('usage.colCny')}</th>
              <th className="num">{t('usage.colMaybe')}</th>
              <th className="num">{t('usage.colFree')}</th>
            </tr>
          </thead>
          <tbody>
            {data ? (
              <>
                <tr className="total">
                  <td>{t('usage.total')}</td>
                  <td className="num">{n(data.total.calls)}</td>
                  <td className="num">{n(data.total.tokens_in)}</td>
                  <td className="num">{n(data.total.tokens_out)}</td>
                  <td className="num">{fmtAudio(data.total.audio_ms)}</td>
                  <td className="num">{usd(data.total)}</td>
                  <td className="num">{cny(data.total)}</td>
                  {maybeCell(data.total)}
                  {freeCell(data.total)}
                </tr>
                {data.rows.map((r) => (
                  <tr key={r.key} data-row={r.label}>
                    <td className={by === 'day' ? 'mono' : 'wrap-any'} translate="no">
                      {r.label || '—'}
                      {by === 'model' && (r.provider || r.host) ? <span className="small muted"> {r.provider ?? r.host}</span> : null}
                    </td>
                    <td className="num">{n(r.calls)}</td>
                    <td className="num">{tok(r, r.tokens_in)}</td>
                    <td className="num">{tok(r, r.tokens_out)}</td>
                    <td className="num">{audio(r)}</td>
                    <td className="num">{usd(r)}</td>
                    <td className="num">{cny(r)}</td>
                    {maybeCell(r)}
                    {freeCell(r)}
                  </tr>
                ))}
              </>
            ) : (
              <tr>
                <td colSpan={9} className="muted">
                  {t('common.loading')}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {data && by === 'user' ? (
        <div className="table-foot">
          <span className="muted">{t('common.page', { p: data.page, n: data.pages, c: data.row_count })}</span>
          <span className="row">
            <button type="button" className="btn small" data-pg={data.page - 1} disabled={data.page <= 1} onClick={() => setPage(data.page - 1)}>
              {t('common.prev')}
            </button>
            <button type="button" className="btn small" data-pg={data.page + 1} disabled={data.page >= data.pages} onClick={() => setPage(data.page + 1)}>
              {t('common.next')}
            </button>
          </span>
        </div>
      ) : null}
      {data ? (
        <p className="small muted" id="usage-note" style={{ marginTop: 10 }}>
          {t('usage.noPriceNote')} {t('usage.costHelp', { r: data.usd_to_cny })} {t('usage.tzNote', { tz: tzLabel(data.stats_timezone, lang) })}
          {partial ? ` * ${t('usage.partUnpriced')}` : ''}
        </p>
      ) : null}
      {data ? (
        <p className="small muted" id="usage-kinds" style={{ marginTop: 6 }}>
          {t('usage.kindsNote')}
        </p>
      ) : null}
    </>
  );
}

/** 费用格子：全部没有价格写“没有价格”；部分没有价格的数字后面加 *（表格下方说明）；没有调用为 0。 */
function moneyCell(r: Schemas['AdminUsageTotal'], rate: number, cur: 'USD' | 'CNY', t: (k: string) => string): ReactNode {
  if (r.usd == null) return r.has_unpriced ? cur === 'USD' ? <span className="badge gray">{t('usage.noPrice')}</span> : '—' : fmtMoney(0, cur);
  return `${fmtMoney(cur === 'USD' ? r.usd : r.usd * rate, cur)}${r.has_unpriced ? ' *' : ''}`;
}

// ---------------- 价格表 ----------------

function PricesTab() {
  const { t } = useT();
  const [data, setData] = useState<Table | null>(null);
  const [loadErr, setLoadErr] = useState('');
  const [modal, setModal] = useState<Modal>(null);
  const [fetching, setFetching] = useState(false);
  const fetchBtn = useRef<HTMLButtonElement>(null);
  const load = useCallback(async () => {
    try {
      setData(await get('/prices'));
      setLoadErr('');
    } catch (e) {
      setLoadErr(t(errorKey(e)));
    }
  }, [t]);
  useEffect(() => {
    void load();
  }, [load]);
  const close = () => setModal(null);
  // 读官网时按钮暂时不能点（焦点会离开它），对比框关闭后把焦点放回按钮
  const closeFetch = () => {
    close();
    setTimeout(() => fetchBtn.current?.focus());
  };
  const done = (msg: string) => {
    close();
    void load();
    toast(msg);
  };

  async function fetchPrices() {
    setFetching(true);
    try {
      setModal({ kind: 'fetch', f: await post('/prices/fetch') });
    } catch (e) {
      toast(t(errorKey(e)));
    } finally {
      setFetching(false);
    }
  }

  return (
    <>
      {loadErr ? (
        <div className="notice error" role="alert">
          {loadErr}{' '}
          <button type="button" className="btn small" onClick={() => void load()}>
            {t('common.refresh')}
          </button>
        </div>
      ) : null}
      {data ? (
        <>
          <div className="filter-row">
            <span className="small muted" id="p-rate">
              {t('usage.rate', { r: data.rates.usd_to.CNY ?? '—', d: data.rates.date })}
            </span>
            <button type="button" className="btn small" id="p-rate-edit" onClick={() => setModal({ kind: 'rate' })}>
              {t('common.edit')}
            </button>
            <span className="spacer" />
            <button type="button" className="btn" id="p-add" onClick={() => setModal({ kind: 'add' })}>
              {t('usage.addPrice')}
            </button>
            <button type="button" className="btn primary" id="p-fetch" ref={fetchBtn} disabled={fetching} onClick={() => void fetchPrices()}>
              {t(fetching ? 'usage.fetching' : 'usage.fetch')}
            </button>
          </div>
          {data.providers.map((pv) => (
            <section key={pv.id} className="card-box" aria-labelledby={`pv-${pv.id}`} data-provider={pv.name}>
              <h2 id={`pv-${pv.id}`}>
                {pv.name}{' '}
                <a className="small" href={pv.source_url} target="_blank" rel="noopener">
                  {t('usage.sourceLink')}
                </a>
              </h2>
              <div className="table-wrap">
                <table className="data">
                  <thead>
                    <tr>
                      <th>{t('usage.pModel')}</th>
                      <th className="num">{t('usage.pIn')}</th>
                      <th className="num">{t('usage.pOut')}</th>
                      <th className="num">{t('usage.pAudio')}</th>
                      <th>{t('usage.pSource')}</th>
                      <th>{t('usage.pUpdated')}</th>
                      <th className="num">{t('common.actions')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pv.prices.map((p) => (
                      <tr key={p.id} data-price={p.model}>
                        <td className="mono nowrap" translate="no">
                          {p.model}
                          {p.next ? <span className="sub-note">{t('usage.next', { d: p.next.start, i: fmtPrice(p.next.usd_in), o: fmtPrice(p.next.usd_out) })}</span> : null}
                        </td>
                        {p.purpose === 'asr' ? (
                          <>
                            <td className="num">—</td>
                            <td className="num">—</td>
                            <td className="num">{fmtPrice(p.current.usd_minute)}</td>
                          </>
                        ) : (
                          <>
                            <td className="num">{fmtPrice(p.current.usd_in)}</td>
                            <td className="num">{fmtPrice(p.current.usd_out)}</td>
                            <td className="num">—</td>
                          </>
                        )}
                        <td className="nowrap">{p.current.source === 'manual' ? <span className="badge amber">{t('usage.src.manual')}</span> : t('usage.src.official')}</td>
                        <td className="mono nowrap">{new Date(p.current.updated_at).toISOString().slice(0, 10)}</td>
                        <td>
                          <div className="row-actions">
                            <button type="button" className="btn small" data-pedit={p.id} onClick={() => setModal({ kind: 'edit', p, provider: pv.name })}>
                              {t('common.edit')}
                            </button>
                            <button type="button" className="btn small" data-pdel={p.id} onClick={() => setModal({ kind: 'delete', p, provider: pv.name })}>
                              {t('common.delete')}
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          ))}
        </>
      ) : null}
      {modal?.kind === 'edit' && data ? <EditPrice p={modal.p} data={data} onClose={close} onDone={() => done(t('usage.priceSaved'))} onConflict={() => void load()} /> : null}
      {modal?.kind === 'add' && data ? <AddPrice data={data} onClose={close} onDone={() => done(t('usage.priceAdded'))} onConflict={() => void load()} /> : null}
      {modal?.kind === 'delete' && data ? <DeletePrice p={modal.p} data={data} onClose={close} onDone={() => done(t('usage.priceDeleted'))} onConflict={() => void load()} /> : null}
      {modal?.kind === 'rate' && data ? <EditRates data={data} onClose={close} onDone={() => done(t('usage.rateSaved'))} onConflict={() => void load()} /> : null}
      {modal?.kind === 'fetch' && data ? <FetchResult f={modal.f} data={data} onClose={closeFetch} onDone={(k) => done(t('usage.fetchSaved', { n: k }))} onConflict={() => void load()} /> : null}
    </>
  );
}

type DialogProps = { data: Table; onClose: () => void; onDone: () => void; onConflict: () => void };

/** 保存出错：版本号对不上时刷新价格表；对话框里已填的内容保留。 */
function useSave(onConflict: () => void) {
  const { t } = useT();
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  async function run(fn: () => Promise<unknown>, onField?: (field: string, code: string) => boolean): Promise<boolean> {
    setErr('');
    setBusy(true);
    try {
      await fn();
      return true;
    } catch (e) {
      const field = e instanceof ApiError ? (e.details.field as string | undefined) : undefined;
      if (e instanceof ApiError && onField && onField(field ?? '', e.code)) return false;
      setErr(t(errorKey(e)));
      if (e instanceof ApiError && e.code === 'admin.conflict') onConflict();
      return false;
    } finally {
      setBusy(false);
    }
  }
  return { err, busy, run };
}

function focusFirstInvalid() {
  setTimeout(() => document.querySelector<HTMLElement>('#dlg [aria-invalid="true"]')?.focus());
}

/** 一组价格输入框：翻译两个（输入 / 输出每百万 token），识别一个（每分钟）。 */
function PriceFields({ prefix, purpose, vals, setVals, errs, minSeconds }: { prefix: string; purpose: string; vals: Record<string, string>; setVals: (v: Record<string, string>) => void; errs: Record<string, string>; minSeconds?: boolean }) {
  const { t } = useT();
  const keys = purpose === 'asr' ? [['usd_minute', 'usage.pAudio'], ...(minSeconds ? [['min_seconds', 'usage.fMinSeconds']] : [])] : [['usd_in', 'usage.pIn'], ['usd_out', 'usage.pOut']];
  return (
    <div className="form-grid">
      {keys.map(([k, label]) => {
        const id = `${prefix}-${k}`;
        return (
          <Field key={k} id={id} label={k === 'min_seconds' ? t(label) : `${t(label)} (USD)`} error={errs[id]}>
            <input id={id} inputMode="decimal" value={vals[k] ?? ''} onChange={(e) => setVals({ ...vals, [k]: e.target.value })} aria-invalid={!!errs[id]} aria-describedby={`${id}-err`} />
          </Field>
        );
      })}
    </div>
  );
}

function checkVals(prefix: string, purpose: string, vals: Record<string, string>, max: number, msg: string): Record<string, string> {
  const keys = purpose === 'asr' ? ['usd_minute'] : ['usd_in', 'usd_out'];
  return Object.fromEntries(keys.map((k) => [`${prefix}-${k}`, priceInputOk(vals[k] ?? '', max) ? '' : msg]));
}

/** 识别的“每次最少按几秒”（审查低-8）：可不填；填了是 0–max 的数字（max 来自后端 pricing.MIN_SECONDS_MAX）。 */
function checkMinSeconds(prefix: string, purpose: string, vals: Record<string, string>, max: number, msg: string): Record<string, string> {
  if (purpose !== 'asr') return {};
  const v = (vals.min_seconds ?? '').trim();
  return { [`${prefix}-min_seconds`]: !v || priceInputOk(v, max) ? '' : msg };
}

function numbers(purpose: string, vals: Record<string, string>): Vals & { min_seconds?: number | null } {
  if (purpose !== 'asr') return { usd_in: Number(vals.usd_in), usd_out: Number(vals.usd_out), usd_minute: null };
  const ms = (vals.min_seconds ?? '').trim();
  return { usd_in: null, usd_out: null, usd_minute: Number(vals.usd_minute), min_seconds: ms ? Number(ms) : null };
}

const asInputs = (v: Vals, minSeconds?: number) => ({ usd_in: priceInput(v.usd_in), usd_out: priceInput(v.usd_out), usd_minute: priceInput(v.usd_minute), min_seconds: minSeconds == null ? '' : String(minSeconds) });

function EditPrice({ p, data, onClose, onDone, onConflict }: DialogProps & { p: Item }) {
  const { t } = useT();
  const [vals, setVals] = useState<Record<string, string>>(asInputs(p.current, p.current.min_seconds));
  const [next, setNext] = useState<Record<string, string>>(p.next ? asInputs(p.next) : {});
  const [errs, setErrs] = useState<Record<string, string>>({});
  const { err, busy, run } = useSave(onConflict);
  const first = useRef<HTMLDivElement>(null);
  useEffect(() => first.current?.querySelector('input')?.focus(), []);
  async function save() {
    const msg = t('usage.errPrice');
    const e = { ...checkVals('pr', p.purpose, vals, data.price_max, msg), ...checkMinSeconds('pr', p.purpose, vals, data.min_seconds_max, t('usage.errMinSeconds', { n: data.min_seconds_max })), ...(p.next ? checkVals('nx', p.purpose, next, data.price_max, msg) : {}) };
    setErrs(e);
    if (Object.values(e).some(Boolean)) return focusFirstInvalid();
    const ok = await run(
      // 编辑框里清空“每次最少按几秒”= 0（与文字“可不填，默认 0”一致；复核低-A）
      () => put(`/prices/${p.id}`, { version: data.version, ...numbers(p.purpose, vals), ...(p.purpose === 'asr' && !(vals.min_seconds ?? '').trim() ? { min_seconds: 0 } : {}), next: p.next ? { ...numbers(p.purpose, next), min_seconds: null } : null }),
      (field) => {
        const id = field.startsWith('next_') ? `nx-${field.slice(5)}` : `pr-${field}`;
        if (!document.getElementById(id)) return false;
        setErrs({ [id]: field === 'min_seconds' ? t('usage.errMinSeconds', { n: data.min_seconds_max }) : msg });
        focusFirstInvalid();
        return true;
      },
    );
    if (ok) onDone();
  }
  return (
    <Dialog
      title={
        <>
          {t('usage.editPrice')} · <span className="mono">{p.model}</span>
        </>
      }
      ok={t('common.save')}
      busy={busy}
      error={err}
      onOk={() => void save()}
      onClose={onClose}
    >
      <div ref={first}>
        <PriceFields prefix="pr" purpose={p.purpose} vals={vals} setVals={setVals} errs={errs} minSeconds />
      </div>
      <p className="small muted" id="pr-note">
        {t('usage.fromToday')}
      </p>
      {p.next ? (
        <>
          <h3 className="small">{t('usage.fNextHead', { d: p.next.start })}</h3>
          <PriceFields prefix="nx" purpose={p.purpose} vals={next} setVals={setNext} errs={errs} />
        </>
      ) : null}
    </Dialog>
  );
}

function AddPrice({ data, onClose, onDone, onConflict }: DialogProps) {
  const { t } = useT();
  const [provider, setProvider] = useState(data.providers[0]?.id ?? '');
  const [purpose, setPurpose] = useState<'translate' | 'asr'>('translate');
  const [model, setModel] = useState('');
  const [vals, setVals] = useState<Record<string, string>>({});
  const [errs, setErrs] = useState<Record<string, string>>({});
  const { err, busy, run } = useSave(onConflict);
  const first = useRef<HTMLSelectElement>(null);
  useEffect(() => first.current?.focus(), []);
  async function save() {
    const m = model.trim();
    const pv = data.providers.find((x) => x.id === provider);
    const dup = !!pv?.prices.some((x) => x.purpose === purpose && x.model.toLowerCase() === m.toLowerCase());
    const nameErr = !m ? t('common.required') : m.length > data.model_max_len || !new RegExp(data.model_pattern).test(m) ? t('usage.errModel') : dup ? t('usage.errDup') : '';
    const e = { 'pa-model': nameErr, ...checkVals('pa', purpose, vals, data.price_max, t('usage.errPrice')), ...checkMinSeconds('pa', purpose, vals, data.min_seconds_max, t('usage.errMinSeconds', { n: data.min_seconds_max })) };
    setErrs(e);
    if (Object.values(e).some(Boolean)) return focusFirstInvalid();
    const ok = await run(
      () => post('/prices', { version: data.version, provider_id: provider, purpose, model: m, ...numbers(purpose, vals) }),
      (field, code) => {
        if (code === 'admin.price_taken') setErrs({ 'pa-model': t('usage.errDup') });
        else if (field === 'model') setErrs({ 'pa-model': t('usage.errModel') });
        else if (field === 'min_seconds') setErrs({ 'pa-min_seconds': t('usage.errMinSeconds', { n: data.min_seconds_max }) });
        else if (document.getElementById(`pa-${field}`)) setErrs({ [`pa-${field}`]: t('usage.errPrice') });
        else return false;
        focusFirstInvalid();
        return true;
      },
    );
    if (ok) onDone();
  }
  return (
    <Dialog title={t('usage.addPrice')} ok={t('common.save')} busy={busy} error={err} onOk={() => void save()} onClose={onClose}>
      <div className="form-grid">
        <Field id="pa-provider" label={t('usage.fProvider')}>
          <select id="pa-provider" ref={first} value={provider} onChange={(e) => setProvider(e.target.value)}>
            {data.providers.map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
          </select>
        </Field>
        <Field id="pa-purpose" label={t('usage.fPurpose')}>
          <select id="pa-purpose" value={purpose} onChange={(e) => setPurpose(e.target.value as 'translate' | 'asr')}>
            {(['translate', 'asr'] as const).map((x) => (
              <option key={x} value={x}>
                {t(`usage.purpose.${x}`)}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <Field id="pa-model" label={t('usage.fModel')} error={errs['pa-model']}>
        <input id="pa-model" value={model} maxLength={data.model_max_len} translate="no" onChange={(e) => setModel(e.target.value)} aria-invalid={!!errs['pa-model']} aria-describedby="pa-model-err" />
      </Field>
      <PriceFields prefix="pa" purpose={purpose} vals={vals} setVals={setVals} errs={errs} minSeconds />
    </Dialog>
  );
}

function DeletePrice({ p, data, onClose, onDone, onConflict }: DialogProps & { p: Item }) {
  const { t } = useT();
  const { err, busy, run } = useSave(onConflict);
  const [before, after] = t('usage.deleteBody').split('{m}');
  return (
    <Dialog
      title={t('usage.deleteTitle')}
      ok={t('common.delete')}
      busy={busy}
      error={err}
      onClose={onClose}
      onOk={async () => {
        if (await run(() => del(`/prices/${p.id}?version=${data.version}`))) onDone();
      }}
    >
      <p>
        {before}
        <b className="mono">{p.model}</b>
        {after}
      </p>
    </Dialog>
  );
}

function EditRates({ data, onClose, onDone, onConflict }: DialogProps) {
  const { t } = useT();
  const today = new Date().toISOString().slice(0, 10); // 后端按 UTC 日期检查“不晚于今天”
  const [cny, setCny] = useState(String(data.rates.usd_to.CNY ?? ''));
  const [jpy, setJpy] = useState(String(data.rates.usd_to.JPY ?? ''));
  const [day, setDay] = useState(data.rates.date);
  const [errs, setErrs] = useState<Record<string, string>>({});
  const { err, busy, run } = useSave(onConflict);
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => first.current?.focus(), []);
  async function save() {
    const e = {
      'r-cny': rateInputOk(cny, data.price_max) ? '' : t('usage.errRate'),
      'r-jpy': rateInputOk(jpy, data.price_max) ? '' : t('usage.errRate'),
      'r-date': /^\d{4}-\d{2}-\d{2}$/.test(day) && day <= today ? '' : t('usage.errRateDate'),
    };
    setErrs(e);
    if (Object.values(e).some(Boolean)) return focusFirstInvalid();
    const map: Record<string, string> = { rate_CNY: 'r-cny', rate_JPY: 'r-jpy', rates_date: 'r-date' };
    const ok = await run(
      () => put('/prices/rates', { version: data.version, cny: Number(cny), jpy: Number(jpy), date: day }),
      (field) => {
        if (!map[field]) return false;
        setErrs({ [map[field]]: t(field === 'rates_date' ? 'usage.errRateDate' : 'usage.errRate') });
        focusFirstInvalid();
        return true;
      },
    );
    if (ok) onDone();
  }
  return (
    <Dialog title={t('usage.editRate')} ok={t('common.save')} busy={busy} error={err} onOk={() => void save()} onClose={onClose}>
      <div className="form-grid">
        <Field id="r-cny" label={t('usage.fCny')} error={errs['r-cny']}>
          <input id="r-cny" ref={first} inputMode="decimal" value={cny} onChange={(e) => setCny(e.target.value)} aria-invalid={!!errs['r-cny']} aria-describedby="r-cny-err" />
        </Field>
        <Field id="r-jpy" label={t('usage.fJpy')} error={errs['r-jpy']}>
          <input id="r-jpy" inputMode="decimal" value={jpy} onChange={(e) => setJpy(e.target.value)} aria-invalid={!!errs['r-jpy']} aria-describedby="r-jpy-err" />
        </Field>
      </div>
      <Field id="r-date" label={t('usage.fRateDate')} error={errs['r-date']}>
        <input id="r-date" type="date" max={today} value={day} onChange={(e) => setDay(e.target.value)} aria-invalid={!!errs['r-date']} aria-describedby="r-date-err" />
      </Field>
    </Dialog>
  );
}

const pair = (v: Vals) => (v.usd_minute != null ? fmtPrice(v.usd_minute) : `${fmtPrice(v.usd_in)} / ${fmtPrice(v.usd_out)}`);

function FetchResult({ f, data, onClose, onDone, onConflict }: Omit<DialogProps, 'onDone'> & { f: Fetched; onDone: (n: number) => void }) {
  const { t } = useT();
  const [picked, setPicked] = useState<Set<string>>(() => new Set(f.rows.filter((r) => !r.odd).map((r) => r.price_id)));
  const { err, busy, run } = useSave(onConflict);
  if (f.all_failed)
    return (
      <Dialog title={t('usage.fetchTitle')} onClose={onClose}>
        <div className="notice warn" role="alert">
          {t('usage.fetchFailAll')}
        </div>
      </Dialog>
    );
  const links = data.providers.filter((p) => p.fetchable && !f.failed.includes(p.name));
  return (
    <Dialog
      title={t('usage.fetchTitle')}
      wide
      ok={f.rows.some((r) => !r.odd) ? t('usage.fetchSave', { n: picked.size }) : undefined}
      okDisabled={picked.size === 0}
      busy={busy}
      error={err}
      onClose={onClose}
      onOk={async () => {
        const ids = [...picked];
        if (await run(() => post('/prices/apply', { version: f.version, token: f.token, price_ids: ids }))) onDone(ids.length);
      }}
    >
      {f.rows.length ? <p className="small">{t('usage.fetchLead')}</p> : null}
      {f.failed.map((name) => (
        <div key={name} className="notice warn" role="alert" data-failed={name}>
          {t('usage.fetchFailOne', { p: name })}
        </div>
      ))}
      {f.rows.length ? (
        <div className="table-wrap">
          <table className="data cmp-table">
            <thead>
              <tr>
                <th />
                <th>{t('usage.pModel')}</th>
                <th className="num">{t('usage.fetchNow')}</th>
                <th className="num">{t('usage.fetchNew')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {f.rows.map((r, i) => (
                <tr key={r.price_id} className={r.odd ? 'odd-row' : ''} data-fetch={r.model}>
                  <td>
                    <input
                      type="checkbox"
                      id={`fp-${i}`}
                      disabled={r.odd}
                      checked={picked.has(r.price_id)}
                      aria-label={r.model}
                      onChange={(e) => {
                        const s = new Set(picked);
                        if (e.target.checked) s.add(r.price_id);
                        else s.delete(r.price_id);
                        setPicked(s);
                      }}
                    />
                  </td>
                  <td className="mono">
                    <label htmlFor={`fp-${i}`}>
                      {r.provider} · {r.model}
                    </label>
                  </td>
                  <td className="num">
                    {pair(r.now)}
                    {r.next_official && r.next_now ? <span className="sub-note">{t('usage.next', { d: r.next_now.start, i: fmtPrice(r.next_now.usd_in), o: fmtPrice(r.next_now.usd_out) })}</span> : null}
                  </td>
                  <td className={`num ${r.odd ? '' : 'chg'}`}>
                    {pair(r.official)}
                    {r.next_official ? <span className="sub-note">{t('usage.next', { d: r.next_official.start, i: fmtPrice(r.next_official.usd_in), o: fmtPrice(r.next_official.usd_out) })}</span> : null}
                  </td>
                  <td className="flag small">{r.odd ? t('usage.fetchOdd') : ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p id="fetch-none">{t(f.failed.length ? 'usage.fetchNoneRest' : 'usage.fetchNone')}</p>
      )}
      {f.not_found.length ? (
        <p className="small muted" id="fetch-notfound">
          {t('usage.notFound', { m: f.not_found.map((x) => `${x.provider} · ${x.model}`).join(t('common.listSep')) })}
        </p>
      ) : null}
      <p className="small muted" style={{ marginTop: 8 }}>
        {links.map((p, i) => (
          <span key={p.id}>
            {i ? ' · ' : ''}
            {p.name}
            {t('common.colon')}
            <a href={p.source_url} target="_blank" rel="noopener">
              {t('usage.sourceLink')}
            </a>
          </span>
        ))}
      </p>
    </Dialog>
  );
}
