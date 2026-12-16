/** 指标详情页（PLAN-010-v1-F18.8 第十节、第十一节；原型 PROTO-002-v5 第〇节）：/dashboard/<编号>?from=&to=&gran=&<筛选>=&dim=&val=&tab=&hl=
 *  按类型各一种版面：数量（趋势 + 构成）、比率（趋势与分子分母 + 原因构成 + 分组对比）、分布（排行 + 每行小趋势线，M20 另有源 × 目标表；
 *  其他维度只作筛选）、时长（中位数趋势 + 区间分布 + 分组对比；M28 按模型对比表）、留存（M13 留存表、M14 两组对比）。
 *  数都由后端算好（与看板同一个算法；接口见 docs/reference/api-admin-ops.md 7.10）；条件都在地址里，可以收藏、发给同事。 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import type { Schemas } from '@vco/contracts';
import { ApiError, errorKey, get } from '../api';
import { useT } from '../i18n';
import { Icon } from '../ui';
import { DIM_LABEL, axisFmt, bucketLabel, cellText, detailHref, makeFmt, metricFmt, noteText, pairName, regionName, valName, type Cell } from '../dashboard/format';
import { Delta, Empty, Legend, SparkOrNote, Tile, useMetric, useTrendBlock } from '../dashboard/parts';
import { Trend } from '../charts/Trend';
import { Cohorts } from './Dashboard';

type Detail = Schemas['MetricDetailOut'];
type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const FILTERS = ['country', 'pair', 'platform', 'source', 'model', 'channel', 'entry'] as const;
const FILTER_LABEL: Record<string, string> = { country: 'd.country', pair: 'd.pair', platform: 'd.platform', source: 'd.colSource', model: 'd.colModel', channel: 'd.channel', entry: 'd.entry' };
/** 每个指标的类型、筛选、构成 / 分组维度、粒度、页签由后端随数据给出（dashboard.defs_info），这里不另写一份。 */
type Def = { kind: string; up_good: boolean; filters: string[]; compose: string[]; groups: string[]; gran: string[]; tabs: string[]; cat: string | null; fixed_order: boolean; ignores: string[] };
const defOf = (data: Detail, id: string) => data.meta.defs[id] as unknown as Def;
const isDate = (s: string) => /^\d{4}-\d\d-\d\d$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));

export default function DashboardMetric({ id }: { id: string }) {
  const { t, lang } = useT();
  const mt = useMetric();
  const nav = useNavigate();
  const { search } = useLocation();
  const q = useMemo(() => Object.fromEntries(new URLSearchParams(search)), [search]);
  const [data, setData] = useState<Detail | null>(null);
  const [err, setErr] = useState('');
  const [linkErr, setLinkErr] = useState(''); // 地址里的条件不对时：改回默认条件打开，并说明原因（与原型相同）
  const [from, setFrom] = useState(q.from ?? '');
  const [to, setTo] = useState(q.to ?? '');
  const [dateErr, setDateErr] = useState('');
  const seq = useRef(0);
  const [unknown, setUnknown] = useState(false);
  const load = useCallback(async () => {
    const n = ++seq.current;
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) if (k !== 'hl' && v) p.set(k, v);
    try {
      const r = await get(`/dashboard/metric/${encodeURIComponent(id)}?${p}`);
      if (n !== seq.current) return;
      setData(r);
      setErr('');
      setFrom(r.from);
      setTo(r.to);
    } catch (e) {
      if (n !== seq.current) return;
      // 地址里的条件不对（日期、粒度、维度）：说明原因，按默认条件重新打开
      if (e instanceof ApiError && e.code === 'request.invalid') {
        if (e.details.field === 'metric') setUnknown(true);
        else {
          setLinkErr(String(e.details.field ?? ''));
          const keep = Object.fromEntries(Object.entries(q).filter(([k]) => !['from', 'to', 'gran', 'dim', 'val', 'tab', 'hl'].includes(k)));
          nav(detailHref(id, keep), { replace: true });
        }
      } else setErr(t(errorKey(e)));
    }
  }, [id, q, t, nav]);
  useEffect(() => { void load(); }, [load]);

  const fm = useMemo(() => makeFmt(t, lang, data?.meta.usd_to_cny ?? 0), [t, lang, data?.meta.usd_to_cny]);
  const go = (change: Record<string, string>) => { setLinkErr(''); nav(detailHref(id, { ...q, ...change })); };
  const back = <a className="back-link" href="/dashboard" data-back onClick={(e) => { e.preventDefault(); nav('/dashboard'); }}>← {t('d.title')}</a>;

  if (unknown) return <div className="page-head"><div>{back}<h1>{t('d.noMetric')}</h1></div></div>;
  const [name, def] = mt(id);
  const head = (
    <div className="page-head detail-head" data-kind={data?.type}>
      <div>{back}<h1><span className="mid">{id}</span>{name}</h1><p className="def-text" data-def>{def}</p></div>
    </div>
  );
  if (err && !data) return <>{head}<div className="error-block" role="alert" data-load-error><p>{t('d.loadFailed')}</p><button type="button" className="btn small" onClick={() => void load()}>{t('d.retry')}</button></div></>;
  if (!data) return <>{head}<p className="muted" aria-busy="true">{t('common.loading')}</p></>;

  const m = data.meta;
  const fmt = metricFmt(id, fm);
  const recNote = t('d.recNote', { d: m.rec_start });
  const banner = m.rec_days === 0 ? t('d.bannerLaunch', { d: m.rec_start }) : m.rec_days < 14 ? t('d.bannerDays', { d: m.rec_start, n: m.rec_days }) : '';
  const apply = () => {
    const msg = !isDate(from) || !isDate(to) ? t('d.errDate') : to > m.yesterday ? t('d.errTo', { d: m.yesterday }) : from > to ? t('d.errOrder') : spanDays(from, to) > m.max_span ? t('d.errSpan', { n: m.max_span }) : '';
    if (msg) { setDateErr(msg); return; }
    setDateErr('');
    go({ from, to });
  };
  const preset = (n: number) => go({ from: addDays(m.yesterday, -(n - 1)), to: m.yesterday });
  const ctx: Ctx = { id, data, fmt, fm, q, go, recNote };

  let blocks: ReactNode = null;
  if (data.type === 'count') blocks = <><TrendCard ctx={ctx} /><Compose ctx={ctx} /></>;
  else if (data.type === 'rate') blocks = <><TrendCard ctx={ctx} />{id === 'M26' ? <LoadsCard ctx={ctx} /> : null}{data.reasons ? <Reasons ctx={ctx} /> : null}<Groups ctx={ctx} />{id === 'M6' ? <p className="see-also" data-see><a href={detailHref('M8', { from: q.from, to: q.to, country: q.country })} onClick={(e) => { e.preventDefault(); nav(detailHref('M8', { from: q.from, to: q.to, country: q.country })); }}>{t('d.see.M8')} →</a></p> : null}</>;
  else if (data.type === 'dist') blocks = <><Rank ctx={ctx} />{id === 'M20' ? <Matrix ctx={ctx} /> : null}{id === 'M32' ? <TrendCard ctx={ctx} title={t('d.avgVersionsTrend')} /> : null}</>;
  else if (data.type === 'time') blocks = id === 'M28' ? <><Models ctx={ctx} /><TrendCard ctx={ctx} title={t('d.overallPerHour')} /></> : <><TrendCard ctx={ctx} /><Bins ctx={ctx} /><Groups ctx={ctx} /></>;
  else if (id === 'M13') blocks = <><section className="chart-card wide" data-cohort aria-labelledby="co-h"><div className="chart-head"><h3 id="co-h">{t('d.cohortTable')}</h3></div><Cohorts rows={data.cohort ?? []} weeks={8} small={m.small_n} empty={data.cover_cur === 'none' ? recNote : t('d.noCohort')} /></section><TrendCard ctx={ctx} title={t('d.w1Trend')} /><Groups ctx={ctx} /></>;
  else if (id === 'M14') blocks = <Aha ctx={ctx} />;

  return (
    <>
      {head}
      {banner ? <p className="dash-banner" role="note" data-banner><Icon name="alert" /><span>{banner}</span></p> : null}
      {err ? <p className="form-err" role="alert">{err}</p> : null}
      {linkErr ? <p className="form-err" role="alert" data-err>{linkErr === 'to' ? t('d.errTo', { d: m.yesterday }) : t('d.errLink')}</p> : null}
      <div className="filter-row dash-filters detail-filters" role="group" aria-label={t('d.range')}>
        <span className="small">{t('d.range')}</span>
        <span className="seg-ctl">{m.presets.map((n) => <button key={n} type="button" data-preset={n} aria-pressed={data.from === addDays(m.yesterday, -(n - 1)) && data.to === m.yesterday} onClick={() => preset(n)}>{t('d.last', { n })}</button>)}</span>
        <label htmlFor="m-from">{t('d.from')}<input type="date" id="m-from" value={from} max={m.yesterday} onChange={(e) => setFrom(e.target.value)} /></label>
        <label htmlFor="m-to">{t('d.to')}<input type="date" id="m-to" value={to} max={m.yesterday} onChange={(e) => setTo(e.target.value)} /></label>
        <button type="button" className="btn small" id="m-apply" onClick={apply}>{t('d.apply')}</button>
        {dateErr ? <span className="small form-err" id="m-date-err" role="alert">{dateErr}</span> : null}
      </div>
      <FilterRow ctx={ctx} />
      <section className="dash-section" aria-labelledby="sum-h">
        <h2 id="sum-h">{t('d.summary')}<span className="small muted range-text"> {data.from} – {data.to}</span></h2>
        <Summary ctx={ctx} />
      </section>
      {blocks}
      <p className="small muted dash-foot" data-dbip>{t('d.dbip')}</p>
    </>
  );
}

interface Ctx { id: string; data: Detail; fmt: (v: number) => string; fm: ReturnType<typeof makeFmt>; q: Record<string, string>; go: (c: Record<string, string>) => void; recNote: string }

function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const spanDays = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000) + 1;

function FilterRow({ ctx }: { ctx: Ctx }) {
  const { t, lang } = useT();
  const { id, data, q, go } = ctx;
  const df = defOf(data, id);
  const shown = FILTERS.filter((k) => df.filters.includes(k) || (['country', 'pair', 'platform'].includes(k) && q[k]));
  const name = (k: string, v: string) => (k === 'country' ? regionName(v, lang, t) : k === 'pair' ? pairName(v, t) : k === 'platform' ? t(`d.plat.${v}`) : k === 'source' ? t(`d.src.${v}`) : k === 'channel' ? (v === 'direct' ? t('d.channel.direct') : v) : k === 'entry' ? t(`d.entry.${v}`) : v);
  const listSep = lang === 'zh' ? '、' : ', ';
  // 看板带来、对这个指标不起作用的条件（按人统计的不按语言对 / 平台，看字幕时长不按语言对，M31 / M32 不按地区）
  const notBy = df.ignores.filter((k) => q[k]).map((k) => t(FILTER_LABEL[k]));
  const opts = (k: string) => (k === 'platform' ? ['youtube', 'x'] : k === 'source' ? ['human', 'xauto', 'asr'] : data.options[k] ?? []);
  return (
    <div className="filter-row dash-filters detail-filters">
      {shown.map((k) => (
        <label key={k} htmlFor={`m-${k}`}>{t(FILTER_LABEL[k])}
          <select id={`m-${k}`} data-filter={k} value={q[k] ?? ''} onChange={(e) => go({ [k]: e.target.value, dim: '', val: '' })}>
            <option value="">{t('d.all')}</option>
            {opts(k).map((v) => <option key={v} value={v}>{name(k, v)}</option>)}
          </select>
        </label>
      ))}
      {q.dim && q.val ? <span className="sel-chip" data-chip>{t('d.selected', { d: t(DIM_LABEL[q.dim]), v: valName(q.dim, q.val, lang, t, data.meta.rec_start) })}<a href={detailHref(id, { ...q, dim: '', val: '' })} aria-label={t('d.clearSel')} onClick={(e) => { e.preventDefault(); go({ dim: '', val: '' }); }}>×</a></span> : null}
      {notBy.length ? <span className="small muted" data-notby>{t('d.notFiltered', { f: notBy.join(listSep) })}</span> : null}
      <span className="spacer" />
      <span className="small muted as-of" data-asof>{t('d.asOf', { d: data.meta.yesterday, t: data.meta.build_at })}</span>
    </div>
  );
}

function Plain({ k, label, text, st = 'ok', notes = [] }: { k: string; label: string; text: string; st?: string; notes?: string[] }) {
  return <div className={`tile st-${st}`} data-sum={k}><span className="lbl">{label}</span><span className="val">{text}</span>{notes.filter(Boolean).map((n, i) => <span className="note" key={i}>{n}</span>)}</div>;
}

function Summary({ ctx }: { ctx: Ctx }) {
  const { t } = useT();
  const { id, data, fmt, fm } = ctx;
  const main = data.summary as Cell;
  const r = (main.r ?? {}) as Row;
  const ex = (r.extra ?? {}) as Row;
  const blank = main.st === 'none' || main.st === 'na' || main.st === 'wait';
  const label = id === 'M14' ? `${t('d.ahaYes')} (${r.n ?? 0})` : id === 'M10' ? t('d.avgDau') : id === 'M32' ? t('d.avgVersions') : data.type === 'dist' ? t(`d.totalOf.${id}`) : id === 'M28' ? t('d.overallPerHour') : t('d.thisRange');
  const tiles: ReactNode[] = [<Tile key="main" id={id} cell={main} fmt={fmt} hero label={label} upGood={defOf(data, id).up_good} extra={['M11', 'M16', 'M31', 'M32'].includes(id) ? [t('d.asAt', { d: data.to })] : []} />];
  if ((data.type === 'rate' || id === 'M13') && main.st !== 'none' && main.st !== 'wait' && r.den != null) {
    tiles.push(<Plain key="num" k="num" label={t(`d.num.${id}`)} text={id === 'M12' ? Number(r.num).toFixed(1) : fm.n(r.num)} />, <Plain key="den" k="den" label={t(`d.den.${id}`)} text={fm.n(r.den)} />);
  }
  if (id === 'M10' && data.m10) {
    for (const [k, n, lab] of [['wau', 7, 'd.wau7'], ['mau', 30, 'd.mau30']] as const) {
      const x = data.m10[k] as Row;
      tiles.push(<Plain key={k} k={k} label={t(lab, { d: data.to })} text={x.st === 'none' ? t('d.noData') : x.st === 'wait' ? '—' : fm.n(x.v)} st={x.st} notes={x.st === 'none' ? [ctx.recNote] : x.st === 'wait' ? [t('d.waitDate', { n, d: addDays(data.meta.rec_start, n) })] : []} />);
    }
  }
  if (data.type === 'dist' && main.st !== 'none' && data.rank) tiles.push(<Plain key="items" k="items" label={t('d.itemCount')} text={String((data.rank as Row[]).filter((x) => x.val !== '__other' && x.v > 0).length)} />);
  if (id === 'M25' && !blank) tiles.push(<Plain key="p90" k="p90" label={t('d.p90')} text={r.p90 == null ? t('d.tooFew') : fmt(r.p90)} st={r.p90 == null ? 'na' : 'ok'} notes={r.n < 5 ? [t('d.nTimes', { n: r.n })] : []} />);
  if ((id === 'M9' || id === 'M25') && r.n) tiles.push(<Plain key="n" k="n" label={t(id === 'M9' ? 'd.colPeople' : 'd.colTimesN')} text={fm.n(r.n)} />);
  if (id === 'M17' && main.v) tiles.push(<Plain key="done" k="done" label={t('d.done')} text={fm.n(ex.done ?? 0)} />);
  if (id === 'M19' && ex.viewers) tiles.push(<Plain key="per" k="per" label={t('d.perUserLabel')} text={fm.dur(Number(main.v) / ex.viewers)} />);
  if (id === 'M27') tiles.push(<Plain key="cny" k="cny" label={t('d.cny')} text={fm.cny(Number(main.v ?? 0))} />);
  const mb = ex.maybe as Schemas['CostMaybe'] | undefined;
  if (id === 'M27' && mb?.calls) {
    // 可能收费（PLAN-015-v1-A3b，原型 PROTO-002-v6）：大字只写约数金额，次数与说明写在下面
    const cant = mb.no_usage + mb.no_price;
    const count = cant ? t('d.maybeCountCant', { n: fm.n(mb.calls), k: fm.n(cant) }) : t('d.maybeCount', { n: fm.n(mb.calls) });
    tiles.push(<Plain key="maybe" k="maybe" label={t('d.maybeTile')} text={mb.usd != null ? t('fee.amt', { v: fm.usd(mb.usd) }) : t('fee.cantAll')} notes={[count, t('d.maybeTileNote')]} />);
  }
  if (id === 'M31') tiles.push(<Plain key="complete" k="complete" label={t('d.complete')} text={fm.n(ex.complete ?? 0)} />, <Plain key="fresh" k="fresh" label={t('d.newInRange')} text={fm.n(ex.fresh ?? 0)} />);
  if (id === 'M26' && data.cover_cur !== 'none') tiles.push(<Plain key="loads" k="loads" label={t('d.sharedLoads')} text={fm.n(ex.loads ?? 0)} />);
  if (id === 'M14' && main.st !== 'none' && r.v2 != null) tiles.push(<Plain key="no" k="no" label={`${t('d.ahaNo')} (${r.n2})`} text={`${Number(r.v2).toFixed(1)}%`} st={r.n2 < data.meta.small_n ? 'small' : 'ok'} notes={r.n2 < data.meta.small_n ? [t('d.small', { n: r.n2 })] : []} />);
  return <div className="tiles">{tiles}</div>;
}

function TrendCard({ ctx, title }: { ctx: Ctx; title?: string }) {
  const { t } = useT();
  const { id, data, fmt, fm, go } = ctx;
  const cur = (data.trend ?? []) as Row[];
  const prv = (data.trend_prev ?? []) as Row[];
  const numden = data.type === 'rate' || id === 'M13';
  const p90 = id === 'M25';
  const grans = defOf(data, id).gran;
  const vals = cur.map((b) => b.v as number | null);
  const p90s = cur.map((b) => (b.p90 ?? null) as number | null);
  const pvals = cur.map((_, i) => (prv[i] ? (prv[i].v as number | null) : null));
  const main = data.summary as Cell;
  const empty = main.st === 'none' ? ctx.recNote : (main.notes ?? []).map((n) => noteText(t, n)).filter(Boolean)[0] ?? t('d.noRecordPeriod');
  const blk = useTrendBlock({
    id: 'c-detail', labels: cur.map((b) => b.label), tipLabels: cur.map((b) => bucketLabel(t, b as never, data.gran)), prevLabels: p90 ? undefined : cur.map((_, i) => (prv[i] ? bucketLabel(t, prv[i] as never, data.gran) : null)),
    cur: vals, prev: p90 ? null : pvals, fmt, axisFmt: axisFmt(id, fm, t), cap: numden ? 100 : null, emptyText: empty,
    small: cur.map((b) => !!b.small), incomplete: cur.map((b) => !!b.incomplete), second: p90 ? { name: t('d.p90Line'), values: p90s } : undefined,
  });
  const waitB = [...cur].reverse().find((b) => b.v == null && b.wait);
  const note = (b: Row) => [b.small ? t('d.smallShort') : '', b.incomplete ? t('d.incomplete') : ''].filter(Boolean).join('、');
  const cols = [t(data.gran === 'day' ? 'd.colDate' : data.gran === 'week' ? 'd.colWeek' : 'd.colMonth'), p90 ? t('d.medianLine') : t('d.seriesThis'), p90 ? t('d.p90Line') : t('d.seriesPrev'), ...(numden ? [t(`d.num.${id}`), t(`d.den.${id}`)] : []), t('d.colNote')];
  const sec = (i: number) => (p90 ? p90s[i] : pvals[i]);
  const table = (
    <div className={`chart-table${numden ? ' numden' : ''}`} data-trend-table>
      <table className="data">
        <thead><tr>{cols.map((c, i) => <th key={c} className={i ? 'num' : undefined}>{c}</th>)}</tr></thead>
        <tbody>
          {cur.map((b, i) => (
            <tr key={b.label}>
              <td className="mono">{bucketLabel(t, b as never, data.gran)}</td>
              <td className="num">{b.v == null ? t('d.noData') : fmt(b.v)}</td>
              <td className="num">{sec(i) == null ? t('d.noData') : fmt(sec(i) as number)}</td>
              {numden ? <><td className="num">{b.v == null && !b.den ? '—' : id === 'M12' ? Number(b.num ?? 0).toFixed(1) : fm.n(b.num ?? 0)}</td><td className="num">{b.v == null && !b.den ? '—' : fm.n(b.den ?? 0)}</td></> : null}
              <td className="muted small">{note(b)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
  return (
    <section className="chart-card wide" data-trend aria-labelledby="tr-h">
      <div className="chart-head">
        <h3 id="tr-h">{title ?? t('d.trend')}</h3>
        <div className="seg-ctl" role="group" aria-label={t('d.gran')}>
          {grans.map((g) => <button key={g} type="button" data-gran={g} aria-pressed={data.gran === g} onClick={() => go({ gran: g })}>{t(`d.gran.${g}`)}</button>)}
        </div>
      </div>
      {blk.legend}
      {blk.chart}
      {vals.some((v) => v != null) && waitB ? <p className="small muted" data-trend-wait>{t('d.trendWait', { w: noteText(t, waitB.wait) })}</p> : null}
      {numden ? <><h4 className="numden-h">{t('d.numden')}</h4>{table}</> : <details className="trend-table"><summary>{t('d.table')}</summary>{table}</details>}
    </section>
  );
}

function Tabs({ dims, cur, go }: { dims: string[]; cur: string; go: (c: Record<string, string>) => void }) {
  const { t } = useT();
  return (
    <div className="seg-ctl dim-tabs" role="tablist">
      {dims.map((d) => <button key={d} type="button" role="tab" data-tab={d} aria-selected={cur === d} aria-pressed={cur === d} onClick={() => go({ tab: d })}>{t(DIM_LABEL[d])}</button>)}
    </div>
  );
}

/** 一行一行的表（构成、排行、原因构成）：名称、数值、占比、比上一时段、小趋势线。 */
function RowsTable({ dim, rows, ctx, select, fmt, extraCol, upGood = true }: { dim: string; rows: Row[]; ctx: Ctx; select?: boolean; fmt: (v: number) => string; extraCol?: { label: string; get: (r: Row) => string }; upGood?: boolean }) {
  const { t, lang } = useT();
  const { q, go, data } = ctx;
  const total = rows.reduce((s, r) => s + (Number(r.v) || 0), 0);
  const sel = q.dim === dim ? q.val : '';
  const pick = (val: string) => go(sel === val ? { dim: '', val: '' } : { dim, val, tab: dim });
  return (
    <table className="data dim-table">
      <thead><tr><th>{t(DIM_LABEL[dim] ?? 'd.colItem')}</th><th className="num">{t('d.colValue')}</th><th className="num">{t('d.colShare')}</th>{extraCol ? <th className="num">{extraCol.label}</th> : null}<th>{t('d.colVsPrev')}</th><th className="spark-col">{t('d.colTrend')}</th></tr></thead>
      <tbody>
        {rows.map((r) => {
          const isSel = !!sel && sel === r.val;
          const hl = q.hl && q.hl === r.val;
          return (
            <tr key={r.val} className={`dim-row${select ? ' pick' : ''}${isSel || hl ? ' selected' : ''}${r.st === 'small' ? ' st-small' : ''}`} data-row={r.val}
              {...(select ? { 'data-val': r.val, tabIndex: 0, role: 'button', 'aria-pressed': isSel, onClick: () => pick(r.val), onKeyDown: (e: KeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(r.val); } } } : {})}>
              <td>{valName(dim, r.val, lang, t, data.meta.rec_start)}{r.note ? <span className="small-tag">{r.note}</span> : null}</td>
              <td className="num">{r.text ?? fmt(Number(r.v) || 0)}</td>
              <td className="num">{total && r.v != null ? `${((Number(r.v) / total) * 100).toFixed(1)}%` : '—'}</td>
              {extraCol ? <td className="num">{extraCol.get(r)}</td> : null}
              <td>{r.val === '__other' ? '' : <Delta cell={{ delta: r.delta ?? null }} upGood={upGood} />}</td>
              <td className="spark-col">{r.spark ? <SparkOrNote values={r.spark} /> : null}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function Compose({ ctx }: { ctx: Ctx }) {
  const { t } = useT();
  const { data, fmt, go } = ctx;
  const dim = data.compose_tab ?? '';
  const rows = ((data.compose ?? []) as Row[]).map((x) => {
    const c = x.cell as Cell;
    return { val: x.val, v: c.v, text: cellText(t, c, fmt), st: c.st, note: (c.notes ?? []).map((n) => noteText(t, n)).filter(Boolean).join(' '), delta: c.delta, spark: x.spark };
  });
  const dims = defOf(data, ctx.id).compose;
  const empty = !rows.length || rows.every((r) => r.v == null);
  return (
    <section className="chart-card wide" data-compose aria-labelledby="cp-h">
      <div className="chart-head"><h3 id="cp-h">{t('d.compose')}</h3></div>
      <Tabs dims={dims} cur={dim} go={go} />
      <p className="small muted" style={{ margin: '6px 0' }}>{t('d.pickPart')} {data.spark_gran ? t('d.sparkGran', { g: t(`d.gran.${data.spark_gran}`) }) : ''}</p>
      {empty ? <Empty text={data.cover_cur === 'none' ? ctx.recNote : t('d.noRecordPeriod')} /> : <RowsTable dim={dim} rows={rows} ctx={ctx} select={dim !== 'done'} fmt={fmt} upGood={defOf(data, ctx.id).up_good} />}
      {rows.some((r) => r.val === '__other') ? <p className="small muted" style={{ marginTop: 6 }}>{t('d.topNote', { n: data.meta.top_n })}</p> : null}
    </section>
  );
}

function Groups({ ctx }: { ctx: Ctx }) {
  const { t, lang } = useT();
  const { id, data, fmt, q, go } = ctx;
  const dim = data.groups_tab ?? '';
  const nOf = (c: Cell) => { const r = (c.r ?? {}) as Row; const n = r.den != null && data.type !== 'time' ? (r.n ?? r.den) : r.n; return n; };
  const rows = ((data.groups ?? []) as Row[]).filter((x) => (x.cell as Cell).st === 'none' || nOf(x.cell) !== 0);
  const max = Math.max(1e-9, ...rows.map((x) => Number((x.cell as Cell).v) || 0));
  const sel = q.dim === dim ? q.val : '';
  const pick = (val: string) => go(sel === val ? { dim: '', val: '' } : { dim, val, tab: dim });
  const isTime = data.type === 'time';
  return (
    <section className="chart-card wide" data-groups aria-labelledby="gp-h">
      <div className="chart-head"><h3 id="gp-h">{t('d.groupCmp')}</h3></div>
      <Tabs dims={defOf(data, id).groups} cur={dim} go={go} />
      <p className="small muted" style={{ margin: '6px 0' }}>{t('d.pickGroup')}</p>
      {!rows.length || rows.every((x) => (x.cell as Cell).st === 'none') ? <Empty text={ctx.recNote} /> : (
        <table className="data dim-table">
          <thead><tr><th>{t(DIM_LABEL[dim])}</th><th className="num">{isTime ? t('d.medianLine') : t('d.colRate')}</th>{id === 'M25' ? <th className="num">{t('d.p90Line')}</th> : null}<th className="num">{t((((data.groups ?? [])[0] as Row | undefined)?.cell?.r?.unit) === 'times' ? 'd.colTimesN' : 'd.colPeople')}</th><th>{t('d.colVsPrev')}</th><th className="bar-col" /></tr></thead>
          <tbody>
            {rows.map((x) => {
              const c = x.cell as Cell;
              const isSel = sel === x.val;
              const n = nOf(c);
              const note = (c.notes ?? []).map((nn) => noteText(t, nn)).filter(Boolean).join(' ');
              return (
                <tr key={x.val} className={`dim-row pick${isSel ? ' selected' : ''} st-${c.st}`} data-val={x.val} data-row={x.val} tabIndex={0} role="button" aria-pressed={isSel}
                  onClick={() => pick(x.val)} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(x.val); } }}>
                  <td>{valName(dim, x.val, lang, t)}{note ? <span className="small-tag">{note}</span> : null}</td>
                  <td className="num">{cellText(t, c, fmt)}</td>
                  {id === 'M25' ? <td className="num">{(c.r as Row)?.p90 != null ? fmt((c.r as Row).p90) : t('d.tooFew')}</td> : null}
                  <td className="num">{n == null ? '—' : Number(n).toLocaleString()}</td>
                  <td>{c.has_delta ? <Delta cell={c} upGood={defOf(data, id).up_good} /> : null}</td>
                  <td className="bar-col"><span className="track"><span className={`fill${c.v ? '' : ' zero'}`} style={{ width: `${c.v ? (Number(c.v) / max) * 100 : 0}%` }} /></span></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {rows.some((r) => r.val === '__other') ? <p className="small muted" style={{ marginTop: 6 }}>{t('d.topNote', { n: data.meta.top_n })}</p> : null}
    </section>
  );
}

function Reasons({ ctx }: { ctx: Ctx }) {
  const { t } = useT();
  const { data, fm } = ctx;
  const rows = (data.reasons ?? []) as Row[];
  const total = rows.reduce((s, r) => s + (Number(r.v) || 0), 0);
  const r = (data.summary.r ?? {}) as Row;
  return (
    <section className="chart-card wide" data-reasons aria-labelledby="rs-h">
      <div className="chart-head"><h3 id="rs-h">{t('d.reasonsCard')}</h3></div>
      <p className="small muted" style={{ margin: '6px 0' }}>{t('d.reasonsNote', { n: fm.n(total) })} {data.spark_gran ? t('d.sparkGran', { g: t(`d.gran.${data.spark_gran}`) }) : ''}</p>
      {!rows.length ? <Empty text={r.den ? t('d.noFail') : t('d.noRecordPeriod')} /> : <RowsTable dim="reason" rows={rows} ctx={ctx} fmt={fm.n} upGood={false} />}
    </section>
  );
}

function Rank({ ctx }: { ctx: Ctx }) {
  const { t } = useT();
  const { id, data, fm, go } = ctx;
  const tab = data.rank_tab ?? null;
  const df = defOf(data, id);
  const dim = tab ?? df.cat ?? '';
  const rows = (data.rank ?? null) as Row[] | null;
  const body = () => {
    if (data.cover_cur === 'none' && rows == null) return <Empty text={ctx.recNote} />;
    if (data.rank_wait) return <Empty text={noteText(t, data.rank_wait)} />;
    if (!rows) return <Empty text={ctx.recNote} />;
    const total = rows.reduce((s, x) => s + (Number(x.v) || 0), 0);
    if (!rows.length || (!df.fixed_order && !total)) return <Empty text={id === 'M8' ? t('d.noStuck') : t('d.noRecordPeriod')} />;
    return (
      <>
        <RowsTable dim={dim} rows={rows} ctx={ctx} fmt={id === 'M32' ? fm.n : fm.n} extraCol={id === 'M20' ? { label: t('d.colUsersPair'), get: (x) => fm.n(x.users ?? 0) } : undefined} />
        {total === 0 ? <p className="small muted chart-zero">{t('d.allZero')}</p> : null}
        {rows.some((x) => x.val === '__other') ? <p className="small muted" style={{ marginTop: 6 }}>{t('d.topNote', { n: data.meta.top_n })}</p> : null}
      </>
    );
  };
  return (
    <section className="chart-card wide" data-rank aria-labelledby="rk-h">
      <div className="chart-head"><h3 id="rk-h">{t('d.rank')}</h3></div>
      {df.tabs.length ? <Tabs dims={df.tabs} cur={tab ?? df.tabs[0]} go={go} /> : null}
      <p className="small muted" style={{ margin: '6px 0' }}>{df.fixed_order ? `${t('d.fixedOrder')} ` : ''}{data.spark_gran ? t('d.sparkGran', { g: t(`d.gran.${data.spark_gran}`) }) : ''}</p>
      {body()}
    </section>
  );
}

function Matrix({ ctx }: { ctx: Ctx }) {
  const { t } = useT();
  const { data, fm } = ctx;
  const parts = (data.matrix ?? {}) as Record<string, number>;
  const keys = Object.keys(parts).filter((k) => parts[k] > 0);
  const lang = (code: string) => { const k = `d.lang.${code}`; const s = t(k); return s === k ? code : s; };
  if (!keys.length) return <section className="chart-card wide" data-matrix><div className="chart-head"><h3>{t('d.matrix')}</h3></div><Empty text={t('d.noRecordPeriod')} /></section>;
  const srcs = [...new Set(keys.map((k) => k.split('>')[0]))].sort();
  const dsts = [...new Set(keys.map((k) => k.split('>')[1]))].sort();
  const max = Math.max(...keys.map((k) => parts[k]));
  return (
    <section className="chart-card wide" data-matrix aria-labelledby="mx-h">
      <div className="chart-head"><h3 id="mx-h">{t('d.matrix')}</h3></div>
      <p className="small muted" style={{ margin: '6px 0' }}>{t('d.matrixNote')}</p>
      <div className="chart-table" style={{ maxHeight: 'none' }}>
        <table className="data matrix">
          <thead><tr><th>{t('d.srcLang')} \ {t('d.dstLang')}</th>{dsts.map((d) => <th key={d} className="num">{lang(d)}</th>)}<th className="num">{t('d.total')}</th></tr></thead>
          <tbody>
            {srcs.map((s) => (
              <tr key={s}>
                <td>{lang(s)}</td>
                {dsts.map((d) => { const v = parts[`${s}>${d}`] ?? 0; return <td key={d} className={`num heat${v ? '' : ' empty-cell'}`} style={{ ['--h' as string]: v ? Math.max(0.08, v / max) : 0 }} data-cell={`${s}>${d}`}>{v ? fm.n(v) : '—'}</td>; })}
                <td className="num"><b>{fm.n(dsts.reduce((x, d) => x + (parts[`${s}>${d}`] ?? 0), 0))}</b></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Bins({ ctx }: { ctx: Ctx }) {
  const { t } = useT();
  const { id, data } = ctx;
  const b = data.bins as Row | undefined;
  const isM9 = id === 'M9';
  const labels = isM9 ? ['d.bin.h1', 'd.bin.h24', 'd.bin.d3', 'd.bin.d7'] : ['d.bin.s3', 'd.bin.s10', 'd.bin.s30', 'd.bin.s30p'];
  const main = data.summary as Cell;
  let body: ReactNode;
  if (!b) body = <Empty text={ctx.recNote} />;
  else if (!b.n) body = <Empty text={(main.notes ?? []).map((n) => noteText(t, n)).filter(Boolean)[0] ?? t('d.noRecordPeriod')} />;
  else {
    const counts = b.counts as number[];
    const max = Math.max(1, ...counts);
    body = (
      <>
        <p className="small muted" style={{ margin: '6px 0' }}>{t(isM9 ? 'd.binsNotePeople' : 'd.binsNoteTimes', { n: b.n })}</p>
        <table className="data dim-table">
          <thead><tr><th>{t('d.colRange')}</th><th className="num">{t(isM9 ? 'd.colPeople' : 'd.colTimesN')}</th><th className="num">{t('d.colShare')}</th><th className="bar-col" /></tr></thead>
          <tbody>{counts.map((n, i) => <tr key={i} data-row={labels[i]}><td>{t(labels[i])}</td><td className="num">{n}</td><td className="num">{((n / b.n) * 100).toFixed(1)}%</td><td className="bar-col"><span className="track"><span className={`fill${n ? '' : ' zero'}`} style={{ width: `${(n / max) * 100}%` }} /></span></td></tr>)}</tbody>
        </table>
      </>
    );
  }
  return <section className="chart-card wide" data-bins aria-labelledby="bn-h"><div className="chart-head"><h3 id="bn-h">{t('d.bins')}</h3></div>{body}</section>;
}

function Models({ ctx }: { ctx: Ctx }) {
  const { t } = useT();
  const { data, fm } = ctx;
  const rows = (data.models ?? []) as Row[];
  const small = data.meta.small_n;
  return (
    <section className="chart-card wide" data-models aria-labelledby="md-h">
      <div className="chart-head"><h3 id="md-h">{t('d.modelTable')}</h3></div>
      {!rows.length ? <Empty text={t('d.noRecordPeriod')} /> : (
        <table className="data">
          <thead><tr><th>{t('d.colModel')}</th><th className="num">{t('d.colCostHour')}</th><th className="num">{t('d.colCost')}</th><th className="num">{t('d.colVideoHours')}</th><th className="num">{t('d.colTimesN')}</th></tr></thead>
          <tbody>
            {rows.map((m) => (
              <tr key={m.model} className={m.n < small ? 'st-small' : ''} data-row={m.model}>
                <td className="mono">{m.model === '—' ? t('d.unknown') : m.model}{m.n < small ? <span className="small-tag">{t('d.smallTimes', { n: m.n })}</span> : null}</td>
                <td className="num"><b>{m.per_hour == null ? t('d.noPrice') : `$${Number(m.per_hour).toFixed(3)}`}</b></td>
                <td className="num">{m.priced ? fm.usd(m.cost) : '—'}</td>
                <td className="num">{(m.sec / 3600).toFixed(1)}</td>
                <td className="num">{fm.n(m.n)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function LoadsCard({ ctx }: { ctx: Ctx }) {
  const { t } = useT();
  const { data, fm } = ctx;
  const bs = (data.loads ?? []) as Row[];
  const vals = bs.map((b) => b.v as number | null);
  const ok = vals.filter((v) => v != null);
  return (
    <section className="chart-card wide" data-loads aria-labelledby="ld-h">
      <div className="chart-head"><h3 id="ld-h">{t('d.sharedLoadsTrend')}</h3></div>
      {!ok.length ? <Empty text={ctx.recNote} /> : (
        <>
          {ok.every((v) => v === 0) ? <p className="small muted chart-zero">{t('d.allZero')}</p> : null}
          <Legend items={[[t('d.sharedLoads'), '']]} />
          <div className="rc trend-wrap"><Trend id="c-loads" labels={bs.map((b) => b.label)} tipLabels={bs.map((b) => bucketLabel(t, b as never, data.gran))} series={[{ name: t('d.sharedLoads'), values: vals, style: 'main', fmt: fm.n, incomplete: bs.map((b) => !!b.incomplete) }]} text={{ noData: t('d.noData'), small: t('d.smallShort'), incomplete: t('d.incomplete') }} /></div>
        </>
      )}
    </section>
  );
}

function Aha({ ctx }: { ctx: Ctx }) {
  const { t } = useT();
  const { data } = ctx;
  const wk = (data.aha_weekly ?? []) as Row[];
  const ok = wk.some((w) => w.yes != null || w.no != null);
  const fmt = (v: number) => `${v.toFixed(1)}%`;
  const small = data.meta.small_n;
  const span = spanDays(data.from, data.to);
  return (
    <>
      <section className="chart-card wide" data-aha aria-labelledby="ah-h">
        <div className="chart-head"><h3 id="ah-h">{t('d.ahaWeekly')}</h3></div>
        {ok ? (
          <>
            <Legend items={[[t('d.ahaYes'), ''], [t('d.ahaNo'), 'gray']]} />
            <div className="rc trend-wrap">
              <Trend id="c-aha" labels={wk.map((w) => w.label)} tipLabels={wk.map((w) => bucketLabel(t, { label: w.label, first: w.label, last: w.last, incomplete: w.incomplete }, 'week'))} axisFmt={(v) => `${Math.round(v)}%`} cap={100}
                series={[{ name: t('d.ahaYes'), values: wk.map((w) => w.yes), style: 'main', fmt, small: wk.map((w) => w.n_yes > 0 && w.n_yes < small) }, { name: t('d.ahaNo'), values: wk.map((w) => w.no), style: 'second', fmt, small: wk.map((w) => w.n_no > 0 && w.n_no < small) }]}
                text={{ noData: t('d.noData'), small: t('d.smallShort'), incomplete: t('d.incomplete') }} />
            </div>
          </>
        ) : <Empty text={data.cover_cur === 'none' ? ctx.recNote : span < 14 ? t('d.waitRange', { n: 14 }) : t('d.noMatured14')} />}
        <p className="small" style={{ marginTop: 8 }}>{t('d.ahaJudge')}</p>
      </section>
      <section className="chart-card wide" data-ahatable aria-labelledby="at-h">
        <div className="chart-head"><h3 id="at-h">{t('d.ahaTable')}</h3></div>
        <table className="data" data-aha-table>
          <thead><tr><th>{t('d.colWeekReg')}</th><th className="num">{t('d.ahaYes')}</th><th className="num">{t('d.cohortSize')}</th><th className="num">{t('d.ahaNo')}</th><th className="num">{t('d.cohortSize')}</th></tr></thead>
          <tbody>{wk.map((w) => <tr key={w.label}><td className="mono">{bucketLabel(t, { label: w.label, first: w.label, last: w.last, incomplete: w.incomplete }, 'week')}</td><td className="num">{w.yes == null ? (w.waiting ? t('d.notYet') : '—') : fmt(w.yes)}</td><td className="num">{w.n_yes}</td><td className="num">{w.no == null ? (w.waiting ? t('d.notYet') : '—') : fmt(w.no)}</td><td className="num">{w.n_no}</td></tr>)}</tbody>
        </table>
      </section>
    </>
  );
}

