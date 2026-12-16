/** A4 数据看板（PLAN-010-v1-F18.8；原型 PROTO-002-v4 首页、PROTO-002-v5 可点进详情页）。
 *  数都由后端算好（只到昨天；接口、保存与每天定时计算见 docs/reference/api-admin-ops.md 7.10）；这里只按 5 种情况显示、画图、带上条件去详情页。
 *  /dashboard/<编号> 是指标详情页（DashboardMetric）。 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { useLocation } from 'react-router-dom';
import type { Schemas } from '@vco/contracts';
import { errorKey, get } from '../api';
import { useT } from '../i18n';
import { maybeText } from '../rules';
import { Icon } from '../ui';
import { detailHref, langName, makeFmt, metricFmt, noteText, pairName, regionName, type Cell } from '../dashboard/format';
import { Bars, Card, Empty, SparkOrNote, Tile, useMetric, useOpen, useTrendBlock, type BarItem } from '../dashboard/parts';
import DashboardMetric from './DashboardMetric';

type Data = Schemas['DashboardOut'];
type Dist = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const FILTER_KEY = 'vco-admin-dash';
interface Filters { days: number; country: string; pair: string; platform: string }

function loadFilters(): Filters {
  try {
    const v = JSON.parse(sessionStorage.getItem(FILTER_KEY) ?? '{}');
    return { days: v.days ?? 30, country: v.country ?? '', pair: v.pair ?? '', platform: v.platform ?? '' };
  } catch {
    return { days: 30, country: '', pair: '', platform: '' };
  }
}

export default function Dashboard() {
  const { pathname } = useLocation();
  const sub = pathname.replace(/^\/dashboard\/?/, '');
  return sub ? <DashboardMetric id={decodeURIComponent(sub)} /> : <Home />;
}

function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function Home() {
  const { t, lang } = useT();
  const mt = useMetric();
  const [f, setF] = useState<Filters>(loadFilters);
  const [data, setData] = useState<Data | null>(null);
  const [err, setErr] = useState('');
  const [dauMode, setDauMode] = useState<'dau' | 'wau' | 'mau'>('dau');
  const [table, setTable] = useState<Record<string, boolean>>({});
  const seq = useRef(0);
  const load = useCallback(async () => {
    const n = ++seq.current;
    const q = new URLSearchParams({ days: String(f.days) });
    if (f.country) q.set('country', f.country);
    if (f.pair) q.set('pair', f.pair);
    if (f.platform) q.set('platform', f.platform);
    try {
      const r = await get(`/dashboard?${q}`);
      if (n !== seq.current) return;
      setData(r);
      setErr('');
    } catch (e) {
      if (n === seq.current) setErr(t(errorKey(e)));
    }
  }, [f, t]);
  useEffect(() => {
    void load();
    try {
      sessionStorage.setItem(FILTER_KEY, JSON.stringify(f));
    } catch {
      /* 只在本页生效 */
    }
  }, [load, f]);

  const fm = useMemo(() => makeFmt(t, lang, data?.meta.usd_to_cny ?? 0), [t, lang, data?.meta.usd_to_cny]);
  if (err && !data) {
    return (
      <>
        <Head />
        <div className="error-block" role="alert" data-load-error>
          <p>{t('d.loadFailed')}</p>
          <button type="button" className="btn small" onClick={() => void load()}>{t('d.retry')}</button>
        </div>
      </>
    );
  }
  if (!data) return <><Head /><p className="muted" aria-busy="true">{t('common.loading')}</p></>;

  const m = data.meta;
  const tl = data.tiles as Record<string, Cell>;
  const d = data.dist as Dist;
  const filtered = !!(f.country || f.pair || f.platform);
  const listSep = lang === 'zh' ? '、' : ', ';
  const userNote = f.pair || f.platform ? t('d.notFiltered', { f: [f.pair && t('d.pair'), f.platform && t('d.platform')].filter(Boolean).join(listSep) }) : '';
  const pairNote = f.pair ? t('d.notFiltered', { f: t('d.pair') }) : '';
  const countryNote = f.country ? t('d.notFiltered', { f: t('d.country') }) : '';
  const recNote = t('d.recNote', { d: m.rec_start });
  const go = (id: string, extra: Record<string, string> = {}) => detailHref(id, { from: data.cur[0], to: data.cur[1], country: f.country, pair: f.pair, platform: f.platform, ...extra });
  const last30 = (id: string) => detailHref(id, { from: addDays(m.yesterday, -29), to: m.yesterday, country: f.country, pair: f.pair, platform: f.platform });
  const fmt = (id: string) => metricFmt(id, fm);
  // M27 可能收费另写一行，不计入估算费用（PLAN-015-v1-A3b，原型 PROTO-002-v6）
  const m27f = (tl.M27.r?.extra as { maybe?: Schemas['CostMaybe'] } | undefined)?.maybe;
  const m27Maybe = m27f?.calls ? t('d.maybeLine', { x: maybeText(m27f, t, fm.n) }) : '';
  const tile = (id: string, extra: Partial<Parameters<typeof Tile>[0]> = {}) => <Tile id={id} cell={tl[id]} fmt={fmt(id)} href={id === 'M12' || id === 'M16' ? last30(id) : go(id)} upGood={(m.defs[id] as { up_good?: boolean } | undefined)?.up_good !== false} {...extra} />;
  const people = (v: number) => t('d.people', { n: v });
  const S = data.series;
  const last = data.dates.length - 1;
  const lastPrev = data.prev_dates.length - 1;
  const waitDate = (n: number) => t('d.waitDate', { n, d: addDays(m.rec_start, n) });

  // 周活（近 7 天，截至昨天）
  const wauNow = S.wau[0][last];
  const wau: Cell = data.cover_cur === 'none' ? { st: 'none', v: null, delta: null, notes: [{ k: 'rec', d: m.rec_start }], has_delta: false } : wauNow == null ? { st: 'wait', v: null, delta: null, notes: [{ k: 'wait_date', n: 7, d: addDays(m.rec_start, 7) }], has_delta: false } : { st: wauNow === 0 ? 'zero' : 'ok', v: wauNow, delta: deltaOf(wauNow, S.wau[1][lastPrev]), notes: [], has_delta: true };

  const toItems = (o: Record<string, number> | undefined, name: (k: string) => string, top: number, metric: string, extra: (k: string) => Record<string, string>): BarItem[] =>
    Object.entries(o ?? {}).sort((a, b) => b[1] - a[1]).slice(0, top).map(([k, v]) => ({ key: k, label: k === '—' || k === 'ZZ' ? t('d.unknown') : name(k), value: v, href: go(metric, extra(k)) }));
  const rn = (k: string) => regionName(k, lang, t);
  const recLine = (extra: string[] = []) => {
    const s = [data.cur[0] < m.rec_start ? recNote : '', ...extra].filter(Boolean).join(' ');
    return s ? <p className="small muted" style={{ marginTop: 6 }}>{s}</p> : null;
  };
  const recOnly = (body: ReactElement) => (data.cover_cur === 'none' ? <Empty text={recNote} /> : <>{body}{data.cover_cur === 'part' ? <p className="small muted" style={{ marginTop: 6 }}>{recNote}</p> : null}</>);
  const emptyFor = (cell: Cell, fallback: string) => (cell.st === 'none' ? recNote : (cell.notes ?? []).map((n) => noteText(t, n)).filter(Boolean)[0] ?? fallback);
  const tableBtn = (id: string) => <button type="button" className="btn small ghost" data-tv={id} onClick={() => setTable((x) => ({ ...x, [id]: !x[id] }))}>{t(table[id] ? 'd.chart' : 'd.table')}</button>;
  const few = filtered && d.active < m.small_n && d.regs < m.small_n;
  const banner = m.rec_days === 0 ? t('d.bannerLaunch', { d: m.rec_start }) : m.rec_days < 14 ? t('d.bannerDays', { d: m.rec_start, n: m.rec_days }) : '';
  const countries = data.options.country ?? [];
  const pairs = data.options.pair ?? [];

  return (
    <>
      <Head />
      {banner ? <p className="dash-banner" role="note" data-banner><Icon name="alert" /><span>{banner}</span></p> : null}
      {err ? <p className="form-err" role="alert">{err}</p> : null}
      <div className="filter-row dash-filters" role="group" aria-label={t('d.range')}>
        <span className="small">{t('d.range')}</span>
        <span className="seg-ctl">
          {m.ranges.map((n) => <button key={n} type="button" data-range={n} aria-pressed={f.days === n} onClick={() => setF({ ...f, days: n })}>{t('d.last', { n })}</button>)}
        </span>
        <label htmlFor="f-country">{t('d.country')}<select id="f-country" value={f.country} onChange={(e) => setF({ ...f, country: e.target.value })}><option value="">{t('d.all')}</option>{countries.map((k) => <option key={k} value={k}>{rn(k)}</option>)}</select></label>
        <label htmlFor="f-pair">{t('d.pair')}<select id="f-pair" value={f.pair} onChange={(e) => setF({ ...f, pair: e.target.value })}><option value="">{t('d.all')}</option>{pairs.map((k) => <option key={k} value={k}>{pairName(k, t)}</option>)}</select></label>
        <label htmlFor="f-plat">{t('d.platform')}<select id="f-plat" value={f.platform} onChange={(e) => setF({ ...f, platform: e.target.value })}><option value="">{t('d.all')}</option>{['youtube', 'x'].map((k) => <option key={k} value={k}>{t(`d.plat.${k}`)}</option>)}</select></label>
        {filtered ? <button type="button" className="btn small ghost" id="f-clear" onClick={() => setF({ ...f, country: '', pair: '', platform: '' })}>{t('d.reset')}</button> : null}
        {few ? <span className="small filter-few" data-few>{t('d.filterFew')}</span> : null}
        <span className="spacer" />
        <span className="small muted as-of" data-asof>{t('d.asOf', { d: m.yesterday, t: m.build_at })}</span>
      </div>

      <section className="dash-section" aria-labelledby="ds-hero"><h2 id="ds-hero">{t('d.hero')}</h2>
        <div className="tiles">
          {tile('M11', { hero: true, spark: <SparkOrNote values={S.north[0]} cell={tl.M11} />, extra: [pairNote] })}
          <Tile id="M10" cell={wau} fmt={fm.n} label={`${mt('M10')[0]} · ${t('d.mode.wau')}`} href={go('M10')} spark={<SparkOrNote values={S.wau[0]} cell={wau} />} />
          {tile('M7', { extra: [t('d.matured'), userNote || pairNote] })}
          {tile('M13', { extra: [t('d.matured14'), userNote] })}
        </div>
      </section>

      <section className="chart-card wide funnel-card" aria-labelledby="fn-h" style={{ marginTop: 14 }}>
        <div className="chart-head"><h3 id="fn-h">{t('d.funnel')}</h3></div>
        <Funnel data={data} go={go} />
      </section>

      <section className="dash-section" aria-labelledby="ds-g1"><h2 id="ds-g1">{t('d.g1')}</h2>
        <div className="tiles">
          {tile('M1', { extra: [userNote] })}
          {tile('M2', { extra: [userNote] })}
          {tile('M3', { extra: [userNote] })}
          {tile('M4', { extra: [userNote] })}
          {tile('M5', { extra: [userNote] })}
        </div>
        <div className="charts">
          <Card id="M21" title={mt('M21')[0]} href={go('M21')} wide>
            {d.regs ? (
              <>
                <div className="grid-3b">
                  <div><h4>{t('d.country')}</h4><Bars items={toItems(d.country, rn, 8, 'M21', (k) => ({ tab: 'country', hl: k }))} fmt={fm.n} empty={t('d.noRegs')} /></div>
                  <div><h4>{t('d.uiLang')}</h4><Bars items={toItems(d.ui, (k) => langName(k, t), 8, 'M21', (k) => ({ tab: 'ui', hl: k }))} fmt={fm.n} empty={t('d.noRegs')} /></div>
                  <div><h4>{t('d.browserLang')}</h4><Bars items={toItems(d.browser, (k) => k, 6, 'M21', (k) => ({ tab: 'browser', hl: k }))} fmt={fm.n} empty={t('d.noRegs')} /></div>
                </div>
                {recLine([userNote])}
              </>
            ) : <Empty text={t('d.noRegs')} />}
          </Card>
          <Card id="CH" title={mt('CH')[0]} href={go('CH')}>
            {d.regs ? <><Bars items={toItems(d.channel, (k) => (k === 'direct' ? t('d.channel.direct') : k), 8, 'CH', (k) => ({ hl: k }))} fmt={fm.n} empty={t('d.noRegs')} />{recLine([userNote])}</> : <Empty text={t('d.noRegs')} />}
          </Card>
          <Card id="M20" title={mt('M20')[0]} href={go('M20')} tableBtn={Object.keys(d.pairs ?? {}).length ? tableBtn('M20') : undefined}>
            {table.M20 && Object.keys(d.pairs ?? {}).length ? (
              <DataTable cols={[t('d.colPair'), t('d.colTimes'), t('d.colUsers')]} rows={Object.entries(d.pairs as Record<string, { times: number; users: number }>).sort((a, b) => b[1].times - a[1].times).map(([k, v]) => [pairName(k, t), fm.n(v.times), fm.n(v.users)])} />
            ) : (
              <Bars items={Object.entries((d.pairs ?? {}) as Record<string, { times: number }>).sort((a, b) => b[1].times - a[1].times).slice(0, 8).map(([k, v]) => ({ key: k, label: pairName(k, t), value: v.times, href: go('M20', { hl: k }) }))} fmt={fm.n} empty={t('d.noPairs')} />
            )}
          </Card>
        </div>
      </section>

      <section className="dash-section" aria-labelledby="ds-g2"><h2 id="ds-g2">{t('d.g2')}</h2>
        <div className="tiles">
          {tile('M6', { extra: [t('d.matured'), userNote] })}
          {tile('M7', { extra: [t('d.matured'), userNote || pairNote] })}
          {tile('M9', { extra: [userNote] })}
        </div>
        <div className="charts">
          <Card id="M8" title={mt('M8')[0]} href={go('M8')}>
            {d.matured ? (
              <>
                <Bars fixed items={Object.entries(d.stages as Record<string, number>).map(([k, v]) => ({ key: k, label: t(`d.stage.${k}`), value: v, href: go('M8', { hl: k }) }))} fmt={people} />
                <p className="small muted" style={{ marginTop: 6 }}>{[Object.values(d.stages as Record<string, number>).some((v) => v > 0) ? '' : t('d.noStuck'), t('d.matured'), userNote].filter(Boolean).join(' ')}</p>
              </>
            ) : <Empty text={emptyFor(tl.M6, t('d.noMatured7'))} />}
          </Card>
          <Card id="M14" title={mt('M14')[0]} href={go('M14')}>
            {data.cover_cur === 'none' ? <Empty text={recNote} /> : d.aha.yes_n + d.aha.no_n ? (
              <>
                <Bars fixed fmt={(v) => `${v.toFixed(1)}%`} items={[['yes', t('d.ahaYes'), d.aha.yes_n, d.aha.yes], ['no', t('d.ahaNo'), d.aha.no_n, d.aha.no]].map(([k, label, n, v]) => ({ key: String(k), label: `${label} (${n})${n && Number(n) < m.small_n ? ' · ' + t('d.small', { n: Number(n) }) : ''}`, value: Number(v ?? 0) }))} />
                <p className="small" style={{ marginTop: 8 }}>{t('d.ahaJudge')}</p>
              </>
            ) : <Empty text={(tl.M13.st === 'wait' && noteText(t, tl.M13.notes[0])) || t('d.noMatured14')} />}
          </Card>
        </div>
      </section>

      <section className="dash-section" aria-labelledby="ds-g3"><h2 id="ds-g3">{t('d.g3')}</h2>
        <div className="tiles">
          {tile('M10', { label: `${mt('M10')[0]} · ${t('d.mode.dau')}` })}
          {tile('M12')}
          {tile('M16')}
        </div>
        <div className="charts">
          <ActivityCard data={data} mode={dauMode} setMode={setDauMode} table={!!table.M10c} tableBtn={tableBtn('M10c')} go={go} waitDate={waitDate} />
          <NorthCard data={data} table={!!table.M11c} tableBtn={tableBtn('M11c')} go={go} waitDate={waitDate} />
          <Card id="M15" title={mt('M15')[0]} href={go('M15')}>
            {data.cover_cur === 'none' ? <Empty text={recNote} /> : d.comp_need_prev ? <Empty text={t('d.compNeedPrev')} /> : d.active ? (
              <Bars fixed fmt={people} items={Object.entries(d.comp as Record<string, number>).map(([k, v]) => ({ key: k, label: t(`d.comp.${k}`), value: v, href: go('M15', { hl: k }) }))} />
            ) : <Empty text={t('d.noActive')} />}
          </Card>
          <Card id="M13" title={mt('M13')[0]} href={go('M13')} wide>
            <Cohorts rows={data.cohorts} weeks={4} small={m.small_n} empty={data.cover_cur === 'none' ? recNote : t('d.noCohort')} />
          </Card>
        </div>
      </section>

      <section className="dash-section" aria-labelledby="ds-g4"><h2 id="ds-g4">{t('d.g4')}</h2>
        <div className="tiles">
          {tile('M17', { small: tl.M17.v ? ` / ${fm.n(Number((tl.M17.r?.extra as Dist)?.done ?? 0))}` : undefined })}
          {tile('M19', { extra: [pairNote], small: (tl.M19.r?.extra as Dist)?.viewers ? ` · ${t('d.perUser', { n: fm.dur(Number(tl.M19.v) / Number((tl.M19.r?.extra as Dist).viewers)) })}` : undefined })}
          {tile('M22')}
          {tile('M23')}
          {tile('M24')}
          {tile('M26', { small: data.cover_cur === 'none' ? undefined : ` · ${t('d.times', { n: Number((tl.M26.r?.extra as Dist)?.loads ?? 0) })}` })}
          {tile('M31', { small: tl.M31.v ? ` · ${t('d.complete')} ${(tl.M31.r?.extra as Dist)?.complete ?? 0}` : undefined, extra: [tl.M31.v ? t('d.newVideos', { n: Number((tl.M31.r?.extra as Dist)?.fresh ?? 0) }) : t('d.noVideos'), countryNote] })}
          {tile('M32', { extra: [countryNote] })}
        </div>
        <div className="charts">
          <Card id="M18" title={mt('M18')[0]} href={go('M18')}>
            {recOnly(<><Bars fixed fmt={fm.n} items={Object.entries(d.loads as Record<string, number>).map(([k, v]) => ({ key: k, label: t(`d.load.${k}`), value: v, href: go('M18', { hl: k }) }))} />{Object.values(d.loads as Record<string, number>).some((v) => v) ? null : <p className="small muted chart-zero">{t('d.noLoads')}</p>}</>)}
          </Card>
          <Card id="M22c" title={mt('M22')[0]} href={go('M22')}>
            <Bars fmt={fm.n} empty={d.gens ? t('d.noFail') : t('d.noGen')} items={Object.entries((d.fail_reasons ?? {}) as Record<string, number>).sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ key: k, label: t(`d.reason.${k}`), value: v, href: go('M22', { hl: k }) }))} />
          </Card>
          <Card id="M25" title={mt('M25')[0]} href={go('M25')}>
            {recOnly(<WaitTable waits={d.waits} fm={fm} />)}
          </Card>
          <Card id="M32c" title={mt('M32')[0]} href={go('M32')}>
            {d.videos ? (
              <>
                <Bars fixed fmt={(v) => t('d.nVideos', { n: v })} items={['1', '2', '3', '4'].map((k) => ({ key: k, label: k === '4' ? t('d.versions4') : t('d.versions', { n: k }), value: Number(d.versions[k] ?? 0) }))} />
                <p className="small muted" style={{ marginTop: 6 }}>{t('d.complete')} {(tl.M31.r?.extra as Dist)?.complete ?? 0} · {t('d.partial')} {Number(d.videos) - Number((tl.M31.r?.extra as Dist)?.complete ?? 0)}</p>
              </>
            ) : <Empty text={t('d.noVideos')} />}
          </Card>
        </div>
      </section>

      <section className="dash-section" aria-labelledby="ds-g5"><h2 id="ds-g5">{t('d.g5')}</h2>
        <div className="tiles">
          {tile('M27', { small: ` (${fm.cny(Number(tl.M27.v ?? 0))})`, extra: m27Maybe ? [m27Maybe] : [] })}
          {tile('M29')}
          <WorkerTile w={data.worker} />
        </div>
        <div className="charts">
          <Card id="M27c" title={mt('M27')[0]} href={go('M27')}>
            {Object.keys(d.providers ?? {}).length ? <Bars fixed fmt={fm.usd} items={Object.entries(d.providers as Record<string, number>).sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ key: k, label: k, value: v, href: go('M27', { tab: 'provider', dim: 'provider', val: k }) }))} /> : <Empty text={t('d.noCost')} />}
            {d.no_price ? <p className="small muted" style={{ marginTop: 6 }}>{t('d.noPriceNote')}</p> : null}
            {m27Maybe ? <p className="small muted" style={{ marginTop: 6 }} data-maybe-card>{m27Maybe}</p> : null}
          </Card>
          <Card id="M28" title={mt('M28')[0]} href={go('M28')}>
            {(d.models ?? []).length ? (
              <table className="data">
                <thead><tr><th>{t('d.colModel')}</th><th className="num">{t('d.colCost')}</th><th className="num">{t('d.colVideoHours')}</th><th className="num">{t('d.colCostHour')}</th></tr></thead>
                <tbody>{(d.models as Dist[]).map((r) => <tr key={r.model}><td className="mono">{r.model === '—' ? t('d.unknown') : r.model}</td><td className="num">{r.priced ? fm.usd(r.cost) : t('d.noPrice')}</td><td className="num">{(r.sec / 3600).toFixed(1)}</td><td className="num">{r.per_hour != null ? `$${Number(r.per_hour).toFixed(3)}` : '—'}</td></tr>)}</tbody>
              </table>
            ) : <Empty text={t('d.noRecordPeriod')} />}
          </Card>
          <Card id="M29c" title={mt('M29')[0]} href={go('M29')}>
            <Bars fmt={fm.n} empty={d.calls ? t('d.noFail') : t('d.noCalls')} items={Object.entries((d.call_fail ?? {}) as Record<string, number>).sort((a, b) => b[1] - a[1]).map(([k, v]) => ({ key: k, label: k === 'unrecorded' ? t('d.reason.unrecorded', { d: m.rec_start }) : t(`d.reason.${k}`), value: v, href: go('M29', { hl: k }) }))} />
          </Card>
        </div>
      </section>
      <p className="small muted dash-foot" data-dbip>{t('d.dbip')}</p>
    </>
  );
}

function deltaOf(cur: number | null, prev: number | null | undefined): Cell['delta'] {
  if (cur == null || prev == null) return null;
  if (prev === 0) return cur === 0 ? { dir: 'flat', pct: 0 } : null;
  const p = ((cur - prev) / prev) * 100;
  if (Math.abs(p) < 0.5) return { dir: 'flat', pct: 0 };
  return { dir: p > 0 ? 'up' : 'down', pct: Math.abs(p) };
}

function Head() {
  const { t } = useT();
  return <div className="page-head"><div><h1>{t('d.title')}</h1><p>{t('d.lead')}</p></div></div>;
}

export function DataTable({ cols, rows }: { cols: string[]; rows: (string | number)[][] }) {
  return (
    <div className="chart-table">
      <table className="data">
        <thead><tr>{cols.map((c, i) => <th key={c} className={i ? 'num' : undefined}>{c}</th>)}</tr></thead>
        <tbody>{rows.map((r, i) => <tr key={i}>{r.map((v, j) => <td key={j} className={j ? 'num' : 'mono'}>{v}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}

function Funnel({ data, go }: { data: Data; go: (id: string) => string }) {
  const { t } = useT();
  const open = useOpen();
  const m = data.meta;
  if (!data.funnel) {
    const why = data.cover_cur === 'none' ? t('d.recNote', { d: m.rec_start }) : data.days < 14 ? t('d.waitRange', { n: 14 }) : t('d.waitDate', { n: 14, d: addDays(m.rec_start, 14) });
    return <Empty text={why} />;
  }
  const TO: Record<string, string> = { download: 'M1', install: 'M2', register: 'M3', activate: 'M6', aha: 'M7', retain: 'M13' };
  const steps = data.funnel as [string, number][];
  // 这一步的转化：上一步为 0 → “—”；上一步人数少于样本门槛 → 标“样本少”，不参与“掉人最多”
  const conv = steps.map(([, v], i) => (i === 0 || !steps[i - 1][1] ? null : { p: (v / steps[i - 1][1]) * 100, small: steps[i - 1][1] < m.small_n, base: steps[i - 1][1] }));
  let worst = -1;
  if (steps[0][1] > 0) conv.forEach((c, i) => { if (c && !c.small && (worst < 0 || c.p < (conv[worst]?.p ?? Infinity))) worst = i; });
  const max = Math.max(1, ...steps.map(([, v]) => v));
  return (
    <>
      <ol className="funnel">
        {steps.map(([k, v], i) => {
          const c = conv[i];
          const href = go(TO[k]);
          return (
            <li key={k} className={`${i === worst ? 'worst' : ''}${c?.small ? ' small-sample' : ''} is-link`} role="link" tabIndex={0} data-go={href} {...open(href)}>
              <span className="f-name">{t(`d.step.${k}`)}</span>
              <span className="f-bar"><span className={v ? '' : 'zero'} style={{ width: `${(v / max) * 100}%` }} /></span>
              <span className="f-val">{v.toLocaleString()}</span>
              <span className="f-conv">{i === 0 ? '' : c == null ? t('d.stepConv', { p: '—' }) : t('d.stepConv', { p: `${c.p.toFixed(1)}%` }) + (c.small ? ` · ${t('d.small', { n: c.base })}` : '')}{i === worst ? <> <b className="badge amber">{t('d.biggestDrop')}</b></> : null}</span>
            </li>
          );
        })}
      </ol>
      {steps.every(([, v]) => !v) ? <p className="small muted chart-zero" style={{ marginTop: 8 }}>{t('d.allZero')}</p> : null}
      <p className="small muted" style={{ marginTop: 8 }}>{t('d.funnelNote')}</p>
    </>
  );
}

export function Cohorts({ rows, weeks, small, empty }: { rows: Dist[]; weeks: number; small: number; empty: string }) {
  const { t } = useT();
  if (!rows.some((r) => (r.cells as Dist[]).some((x) => x.st === 'ok'))) return <Empty text={empty} />;
  return (
    <div className="chart-table" style={{ maxHeight: weeks > 4 ? 520 : 'none' }}>
      <table className="data cohort">
        <thead><tr><th>{t('d.cohort')}</th><th className="num">{t('d.cohortSize')}</th>{Array.from({ length: weeks }, (_, i) => <th key={i} className="num">{t('d.week', { n: i + 1 })}</th>)}</tr></thead>
        <tbody>
          {rows.map((r) => {
            const cells = r.cells as Dist[];
            if (!r.size && cells.some((x) => x.st === 'ok' || x.st === 'empty')) return <tr key={r.start} className="cohort-empty"><td className="mono">{r.start}</td><td className="num">0</td><td colSpan={weeks} className="muted">{t('d.cohortEmpty')}</td></tr>;
            return (
              <tr key={r.start}>
                <td className="mono">{r.start}{r.incomplete ? <span className="small-tag">{t('d.incomplete')}</span> : null}</td>
                <td className="num">{r.size}{r.size && r.size < small ? <span className="small-tag">{t('d.small', { n: r.size })}</span> : null}</td>
                {cells.map((x, i) => (x.st === 'ok'
                  ? <td key={i} className={`num heat${r.size < small ? ' small-sample' : ''}`} style={{ ['--h' as string]: Math.min(1, x.v / 60) }}>{Number(x.v).toFixed(0)}%</td>
                  : <td key={i} className="num notyet">{x.st === 'wait' ? t('d.notYet') : t('d.noData')}</td>))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function WaitTable({ waits, fm }: { waits: Dist; fm: ReturnType<typeof makeFmt> }) {
  const { t } = useT();
  return (
    <table className="data">
      <thead><tr><th>{t('d.colSource')}</th><th className="num">{t('d.median')}</th><th className="num">{t('d.p90')}</th></tr></thead>
      <tbody>
        {['human', 'xauto', 'asr'].map((k) => {
          const w = waits?.[k] ?? { n: 0 };
          return (
            <tr key={k}>
              <td>{t(`d.src.${k}`)}</td>
              <td className="num">{w.n ? fm.sec(w.median) + (w.n < 5 ? t('d.nTimes', { n: w.n }) : '') : t('d.noData')}</td>
              <td className={`num${w.n && w.n < 10 ? ' muted' : ''}`}>{!w.n ? t('d.noData') : w.n < 10 ? t('d.tooFew') : fm.sec(w.p90)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function ActivityCard({ data, mode, setMode, table, tableBtn, go, waitDate }: { data: Data; mode: 'dau' | 'wau' | 'mau'; setMode: (m: 'dau' | 'wau' | 'mau') => void; table: boolean; tableBtn: ReactElement; go: (id: string) => string; waitDate: (n: number) => string }) {
  const { t } = useT();
  const mt = useMetric();
  const [cur, prev] = data.series[mode];
  const blk = useTrendBlock({ id: 'c-act', labels: data.dates, prevLabels: data.prev_dates, cur, prev, fmt: (v) => v.toLocaleString(), emptyText: data.cover_cur === 'none' ? t('d.recNote', { d: data.meta.rec_start }) : mode === 'dau' ? t('d.noRecordPeriod') : waitDate(mode === 'wau' ? 7 : 30) });
  return (
    <Card id="M10c" title={mt('M10')[0]} href={go('M10')} wide legend={blk.legend} tableBtn={cur.some((v) => v != null) ? tableBtn : undefined}>
      <div className="seg-ctl" role="group" aria-label={t('d.dauMode')} style={{ margin: '2px 0 8px' }}>
        {(['dau', 'wau', 'mau'] as const).map((m) => <button key={m} type="button" data-dmode={m} aria-pressed={mode === m} onClick={() => setMode(m)}>{t(`d.mode.${m}`)}</button>)}
      </div>
      {table ? <DataTable cols={[t('d.colDate'), t('d.seriesThis'), t('d.seriesPrev')]} rows={data.dates.map((d, i) => [d, cur[i] ?? t('d.noData'), prev[i] ?? t('d.noData')])} /> : blk.chart}
    </Card>
  );
}

function NorthCard({ data, table, tableBtn, go, waitDate }: { data: Data; table: boolean; tableBtn: ReactElement; go: (id: string) => string; waitDate: (n: number) => string }) {
  const { t } = useT();
  const mt = useMetric();
  const [cur, prev] = data.series.north;
  const blk = useTrendBlock({ id: 'c-north', labels: data.dates, prevLabels: data.prev_dates, cur, prev, fmt: (v) => v.toLocaleString(), emptyText: data.cover_cur === 'none' ? t('d.recNote', { d: data.meta.rec_start }) : waitDate(7) });
  return (
    <Card id="M11c" title={mt('M11')[0]} href={go('M11')} legend={blk.legend} tableBtn={cur.some((v) => v != null) ? tableBtn : undefined}>
      {table ? <DataTable cols={[t('d.colDate'), t('d.seriesThis'), t('d.seriesPrev')]} rows={data.dates.map((d, i) => [d, cur[i] ?? t('d.noData'), prev[i] ?? t('d.noData')])} /> : blk.chart}
    </Card>
  );
}

function WorkerTile({ w }: { w: Data['worker'] }) {
  const { t } = useT();
  const mt = useMetric();
  const ok = w.state === 'ok';
  const text = ok ? t('d.workerOk', { s: Math.round(w.ago_s ?? 0) }) : w.state === 'bad' ? t('d.workerBad', { m: Math.max(1, Math.round((w.ago_s ?? 0) / 60)) }) : t('d.workerNone');
  return (
    <div className="tile" data-metric="M30" data-st={w.state} title={t('d.noHistory')}>
      <span className="lbl"><span className="mid">M30</span>{mt('M30')[0]}<span className="badge now">{t('d.current')}</span></span>
      <div className={`status-card ${ok ? 'ok' : 'bad'}`} role="status" style={{ border: 0, padding: '6px 0 0' }}>
        <span className="st-icon"><Icon name={ok ? 'check' : 'alert'} /></span>
        <div><b>{text}</b><p className="small muted">{t('d.workerHelp', { s: w.every_s, d: w.dead_s })}</p></div>
      </div>
    </div>
  );
}

