/** A14 运行状态（ISS-181 S4，PLAN-025-v4-S4 D6；原型 PROTO-002-v7、v8）：当前告警、此刻六张卡片、时间范围与四张趋势图、五张表、告警规则。
 *  数字、级别、阈值都由后端给（接口见 docs/reference/api-admin-ops.md 7.8）；这里只显示。
 *  每 refresh_s 秒自动刷新（定时自动请求，不算“操作”，修订 4）。 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { Schemas } from '@vco/contracts';
import { bgGet, errorKey, get } from '../api';
import { Column } from '../charts/Column';
import { Trend, type TrendSeries } from '../charts/Trend';
import { useT } from '../i18n';
import { alertValue, announceAlerts, secText, type OpsAlert } from '../ops';
import { Icon, fmtTime } from '../ui';

type Data = Schemas['OpsOut'];
type Stat = Schemas['OpsStat'];
type Range = '1h' | '24h' | '7d';
type Lvl = 'ok' | 'warn' | 'alarm' | 'few' | 'none';
const RANK: Lvl[] = ['ok', 'warn', 'alarm'];
const MB = 1024 * 1024;

const worst = (...l: Lvl[]): Lvl => l.reduce((a, b) => (RANK.indexOf(b) > RANK.indexOf(a) ? b : a), 'ok' as Lvl);
const p2 = (n: number) => String(n).padStart(2, '0');
const hm = (d: Date) => `${p2(d.getHours())}:${p2(d.getMinutes())}`;
const hms = (d: Date) => `${hm(d)}:${p2(d.getSeconds())}`;
const md = (d: Date) => `${p2(d.getMonth() + 1)}/${p2(d.getDate())}`;

export default function Ops() {
  const { t, lang } = useT();
  const [range, setRange] = useState<Range>('1h');
  const [data, setData] = useState<Data | null>(null);
  const [err, setErr] = useState('');
  const [stamp, setStamp] = useState<Date | null>(null);
  const seq = useRef(0);
  const load = useCallback(
    async (background: boolean) => {
      const n = ++seq.current;
      try {
        const d = await (background ? bgGet : get)(`/ops?range=${range}`);
        if (n !== seq.current) return;
        setData(d);
        setErr('');
        setStamp(new Date());
        announceAlerts(d.alerts, d.rules.record_miss_min);
      } catch (e) {
        if (n === seq.current) setErr(t(errorKey(e)));
      }
    },
    [range, t],
  );
  useEffect(() => {
    void load(false);
  }, [load]);
  const every = data?.rules.refresh_s ?? 15;
  useEffect(() => {
    const id = setInterval(() => void load(true), every * 1000);
    return () => clearInterval(id);
  }, [load, every]);

  const loc = lang === 'zh' ? 'zh-CN' : 'en-US';
  const fmtN = useCallback((v: number) => Number(v).toLocaleString(loc), [loc]);
  const head = (
    <div className="page-head">
      <div>
        <h1>{t('ops.title')}</h1>
        <p>{t('ops.lead')}</p>
      </div>
      <div className="ops-refresh">
        <span className="small muted" id="ops-stamp" aria-live="polite">
          {stamp ? t('ops.refreshed', { t: hms(stamp), s: every }) : ''}
        </span>
        <button type="button" className="btn small" id="ops-refresh" onClick={() => void load(false)}>
          {t('ops.refresh')}
        </button>
      </div>
    </div>
  );
  if (!data) {
    return (
      <>
        {head}
        {err ? (
          <div className="error-block" role="alert" data-load-error>
            <p>{t('ops.loadFailed')} {err}</p>
            <button type="button" className="btn small" onClick={() => void load(false)}>{t('ops.retry')}</button>
          </div>
        ) : (
          <p className="muted" aria-busy="true">{t('common.loading')}</p>
        )}
      </>
    );
  }
  return (
    <>
      {head}
      {err ? <p className="notice error" role="alert">{t('ops.loadFailed')} {err}</p> : null}
      <Body data={data} range={range} setRange={setRange} fmtN={fmtN} />
    </>
  );
}

function Body({ data, range, setRange, fmtN }: { data: Data; range: Range; setRange: (r: Range) => void; fmtN: (v: number) => string }) {
  const { t } = useT();
  const R = data.rules;
  const w = Math.round(R.window_s / 60);
  const sec = (v: number) => secText(t, v);
  const none = !data.has_data;
  const lv = data.levels as Record<string, 'warn' | 'alarm'>;
  const few = (s: Stat) => s.n < R.min_samples;
  const level = (s: Stat, ...keys: string[]): Lvl => (none ? 'none' : few(s) ? 'few' : worst(...keys.map((k) => (lv[k] ?? 'ok') as Lvl)));
  const workers = data.workers.workers.filter((x) => x.state !== 'replaced'); // 已被同一台机器上新启动的替换：不再算（修订 1）
  const okWorkers = workers.filter((x) => x.state === 'ok');
  const audioToday = data.audio_days[data.audio_days.length - 1];
  const todayMb = audioToday ? (audioToday.opus + audioToday.wav) / MB : 0;
  const mbText = (mb: number) => (mb > 0 && mb < 10 ? mb.toFixed(1) : fmtN(Math.round(mb)));
  const money = (mb: number) => {
    const v = (mb / 1024) * R.usd_per_gb;
    return v > 0 && v < 0.01 ? `$${Number(v.toPrecision(2))}` : `$${v.toFixed(2)}`;
  };
  const noneVal = <span className="muted">—</span>;
  const stateNote = (s: Stat) => (none ? t('ops.noneNote') : few(s) ? t('ops.fewNote', { n: s.n, min: R.min_samples }) : '');
  const secVal = (v: number | null | undefined) => (v == null ? noneVal : <>{secText(t, v).replace(/ ?(秒|s)$/, '')}<small>{t('ops.sec', { v: '' }).trim()}</small></>);
  const pTriple = (s: Stat) => (none || s.p95 == null ? '' : `${t('ops.p95')} · ${t('ops.p50p99', { a: sec(s.p50 ?? 0), b: sec(s.p99 ?? 0) })}`);
  const W = data.window;

  // 在途
  const cap = data.inflight.cap;
  const pct = cap ? Math.round((data.inflight.n / cap) * 100) : 0; // 卡片按此刻（同原型）；级别与报警按这一分钟最多（后端 levels，S4 修订 10）
  const iLvl: Lvl = none ? 'none' : (lv.inflight as Lvl | undefined) ?? 'ok';
  // 处理程序
  const wLvl: Lvl = data.workers.state === 'ok' ? 'ok' : 'alarm';
  const badW = workers.filter((x) => x.state === 'bad').sort((a, b) => b.ago_s - a.ago_s)[0];
  const wSub = !workers.length ? t('ops.workersNone') : badW ? t('ops.workersBad', { w: badW.id, m: Math.max(1, Math.round(badW.ago_s / 60)) }) : t('ops.workersAllOk', { s: Math.round(Math.max(...okWorkers.map((x) => x.ago_s))) });

  const tile = (key: string, lvl: Lvl, val: ReactNode, sub: string, note: string, help: string) => (
    <div className="tile ops-tile" data-ops={key} data-lvl={lvl} key={key}>
      <span className="lbl">
        {t(`ops.k.${key}`)}
        <span className="lvl" data-lvl={lvl}>{t(`ops.lvl.${lvl}`)}</span>
      </span>
      <div className="val">{val}</div>
      <div className="note">{sub}</div>
      {note ? <div className="note">{note}</div> : null}
      <span className="ops-help">{help}</span>
    </div>
  );
  const th = (r: number[]) => t('ops.threshold', { w: sec(r[0]), a: sec(r[1]) });
  const tiles = (
    <div className="tiles ops-tiles">
      {tile('queue', level(W.queue, 'queue95', 'queue99'), none ? noneVal : secVal(W.queue.p95), pTriple(W.queue), stateNote(W.queue) || th(R.queue95), t('ops.k.queueHelp', { a: sec(R.queue95[1]), b: sec(R.queue99[1]) }))}
      {tile('inflight', iLvl, none ? noneVal : t('ops.inflightVal', { n: fmtN(data.inflight.n), cap: fmtN(cap) }), none || !cap ? '' : t('ops.inflightSub', { p: pct, m: fmtN(data.inflight.max) }), none ? t('ops.noneNote') : t('ops.thresholdPct', { w: R.inflight_warn_pct }), t('ops.k.inflightHelp'))}
      {tile('workers', wLvl, workers.length ? t('ops.workersVal', { ok: okWorkers.length, n: workers.length }) : t('ops.workersZero'), wSub, '', t('ops.k.workersHelp', { s: R.every_s, d: R.dead_s }))}
      {tile('api', level(W.api, 'api'), none ? noneVal : secVal(W.api.p95), pTriple(W.api), stateNote(W.api) || th(R.api95), t('ops.k.apiHelp', { a: sec(R.api95[1]) }))}
      {tile('push', level(W.push, 'push'), none ? noneVal : secVal(W.push.p95), pTriple(W.push), stateNote(W.push) || th(R.push95), t('ops.k.pushHelp', { a: sec(R.push95[1]) }))}
      {tile('audio', none ? 'none' : 'ok', none ? noneVal : <>{mbText(todayMb)}<small>MB</small></>, none ? '' : t('ops.audioSub', { c: money(todayMb) }), none ? t('ops.noneNote') : '', t('ops.k.audioHelp', { p: R.usd_per_gb }))}
    </div>
  );

  return (
    <>
      <AlertBox data={data} w={w} />
      <h2 className="ops-h">
        {t('ops.now')} <span className="small muted">{t('ops.window', { w })}</span>
      </h2>
      {tiles}
      <div className="ops-range">
        <h2 className="ops-h">{t('ops.range')}</h2>
        <div className="seg-ctl" role="group" aria-label={t('ops.range')}>
          {(['1h', '24h', '7d'] as Range[]).map((r) => (
            <button key={r} type="button" data-range={r} aria-pressed={range === r} onClick={() => setRange(r)}>
              {t(`ops.r${r}`)}
            </button>
          ))}
        </div>
      </div>
      <Charts data={data} range={range} fmtN={fmtN} />
      <Tables data={data} fmtN={fmtN} mbText={mbText} money={money} w={w} />
      <details className="ops-rules">
        <summary>{t('ops.rules')}</summary>
        <p className="small">{t('ops.rulesBody', { w, n: R.min_samples, g: Math.round(R.mail_gap_s / 60) })}</p>
        <table className="data">
          <thead>
            <tr><th>{t('ops.t.item')}</th><th>{t('ops.lvl.warn')}</th><th>{t('ops.lvl.alarm')}</th></tr>
          </thead>
          <tbody>
            <tr><td>{t('ops.a.queue95')}</td><td>&gt; {sec(R.queue95[0])}</td><td>&gt; {sec(R.queue95[1])}</td></tr>
            <tr><td>{t('ops.a.queue99')}</td><td>&gt; {sec(R.queue99[0])}</td><td>&gt; {sec(R.queue99[1])}</td></tr>
            <tr><td>{t('ops.a.push')}</td><td>&gt; {sec(R.push95[0])}</td><td>&gt; {sec(R.push95[1])}</td></tr>
            <tr><td>{t('ops.a.api')}</td><td>&gt; {sec(R.api95[0])}</td><td>&gt; {sec(R.api95[1])}</td></tr>
            <tr><td>{t('ops.a.inflight')}</td><td>≥ {R.inflight_warn_pct}%</td><td>100%</td></tr>
            <tr><td>{t('ops.a.worker')}</td><td>—</td><td>&gt; {t('ops.sec', { v: R.dead_s })}</td></tr>
            <tr><td>{t('ops.a.record')}</td><td>{R.record_miss_min} min</td><td>—</td></tr>
          </tbody>
        </table>
      </details>
    </>
  );
}

/** 报警邮件那一行：发出 / 发送中 / 限发 / 没设收件人 / 没发出（原因）；预警不发 */
function mailLine(t: (k: string, p?: Record<string, string | number>) => string, a: OpsAlert): { text: string; bad: boolean } {
  const start = (a.mail as { start?: { status?: string; n?: number; reason?: string | null; code?: number | null } }).start;
  // 报警降回预警的：已经发过（或试过）的邮件照实写（独立审查低 6）
  if (a.level !== 'alarm' && !start) return { text: t('ops.mailWarn'), bad: false };
  const st = start ?? {};
  switch (st.status) {
    case 'sent':
      return { text: t('ops.mailSent', { n: st.n ?? 0 }), bad: false };
    case 'limited':
      return { text: t('ops.mailLimited'), bad: false };
    case 'none':
      return { text: t('ops.mailNone'), bad: true };
    case 'failed': {
      const why = st.reason === 'unavailable' || !st.reason ? t('ops.why.unavailable') : t(`config.reason.${st.reason}`, { c: String(st.code ?? '') }).replace(/[。.]$/, '');
      return { text: t('ops.mailFail', { why }), bad: true };
    }
    default:
      return { text: t('ops.mailPending', { n: st.n ?? 0 }), bad: false };
  }
}

function AlertBox({ data, w }: { data: Data; w: number }) {
  const { t } = useT();
  const now = new Date(data.now).getTime();
  const list = data.alerts;
  return (
    <section className="card-box ops-now" aria-labelledby="ops-now-h">
      <h2 id="ops-now-h">
        {t('ops.alertsNow')} <span className="small muted">{t('ops.window', { w })}</span>
      </h2>
      {list.length ? (
        <ul className="ops-alerts">
          {list.map((a) => {
            const m = mailLine(t, a);
            const since = new Date(a.started_at);
            return (
              <li key={a.id} data-lvl={a.level} data-k={a.key}>
                <span className="lvl" data-lvl={a.level}>{t(`ops.lvl.${a.level}`)}</span>
                <div>
                  <b>{t(`ops.a.${a.key}`)}</b> <span>{alertValue(t, a.key, a.level, a.value, data.rules.record_miss_min)}</span>
                  <p className="small muted">{t('ops.since', { t: hm(since), m: Math.max(0, Math.round((now - since.getTime()) / 60000)) })}</p>
                  <p className={`small ${m.bad ? 'ops-mailfail' : 'muted'}`} data-mail>
                    {m.text}
                    {m.bad ? <> <Link to="/config">{t('ops.goConfig')}</Link></> : null}
                  </p>
                </div>
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="ops-allok">
          <Icon name="check" />
          <span>{t('ops.alertsNone')}</span>
        </p>
      )}
    </section>
  );
}

function Charts({ data, range, fmtN }: { data: Data; range: Range; fmtN: (v: number) => string }) {
  const { t } = useT();
  const S = data.series;
  const sec = (v: number) => secText(t, v);
  const tick = useMemo(() => (range === '7d' ? (l: string) => md(new Date(l)) : (l: string) => hm(new Date(l))), [range]);
  const tip = useMemo(() => (l: string) => `${md(new Date(l))} ${hm(new Date(l))}`, []);
  const tipLabels = useMemo(() => S.labels.map(tip), [S.labels, tip]);
  const secMax = (m: number) => {
    let v = 0.5;
    while (v < m) v *= 2;
    return v;
  };
  const text = { noData: t('ops.noData'), small: '', incomplete: '' };
  const empty = !data.has_data;
  const has = (...l: (number | null)[][]) => l.some((v) => v.some((x) => x != null));
  // 这张图还一个数都没有（刚部署、处理程序刚启动还没写完第一分钟）：同原型写“还没有数据”
  const card = (id: string, title: string, legend: [string, string][], chart: ReactNode, any: boolean) => (
    <div className="chart-card" data-ops-chart={id}>
      <div className="chart-head"><h3>{title}</h3></div>
      {legend.length && !empty && any ? (
        <div className="legend">{legend.map(([n, c]) => <span key={n}><i className={c} />{n}</span>)}</div>
      ) : null}
      {empty || !any ? <div className="ops-empty">{t('ops.noData')}</div> : <div className="rc trend-wrap">{chart}</div>}
    </div>
  );
  const ser = (name: string, values: (number | null)[], style: TrendSeries['style'], fmt: (v: number) => string): TrendSeries => ({ name, values, style, fmt });
  return (
    <div className="charts">
      {card('queue', t('ops.c.queue'), [[t('ops.s.p95'), ''], [t('ops.s.p99'), 'gray']],
        <Trend id="ops-q" labels={S.labels} tipLabels={tipLabels} series={[ser(t('ops.s.p95'), S.q95, 'main', sec), ser(t('ops.s.p99'), S.q99, 'second', sec)]} text={text} yMax={secMax} tickFmt={tick} area={false} axisFmt={(v) => String(v)} />, has(S.q95, S.q99))}
      {card('inflight', t('ops.c.inflight'), [[t('ops.s.max'), ''], [t('ops.s.cap'), 'dash']],
        <Trend id="ops-i" labels={S.labels} tipLabels={tipLabels} series={[ser(t('ops.s.max'), S.inflight, 'main', fmtN), ser(t('ops.s.cap'), S.cap, 'prev', fmtN)]} text={text} tickFmt={tick} />, has(S.inflight))}
      {card('latency', t('ops.c.latency'), [[t('ops.s.api'), ''], [t('ops.s.push'), 'gray']],
        <Trend id="ops-l" labels={S.labels} tipLabels={tipLabels} series={[ser(t('ops.s.api'), S.api, 'main', sec), ser(t('ops.s.push'), S.push, 'second', sec)]} text={text} yMax={secMax} tickFmt={tick} area={false} axisFmt={(v) => String(v)} />, has(S.api, S.push))}
      {card('audio', t('ops.c.audio'), [],
        <Column id="ops-a" labels={S.labels} values={S.audio.map((b) => Math.round((b / MB) * 10) / 10)} name={t('ops.s.audio')} fmt={(v) => `${fmtN(v)} MB`} tickFmt={tick} tipFmt={tip} />, true)}
    </div>
  );
}

function Tables({ data, fmtN, mbText, money, w }: { data: Data; fmtN: (v: number) => string; mbText: (mb: number) => string; money: (mb: number) => string; w: number }) {
  const { t } = useT();
  const sec = (v: number | null | undefined) => (v == null ? <span className="muted">—</span> : secText(t, v));
  const dash = <span className="muted">—</span>;
  const none = !data.has_data;
  const K: [string, string][] = [['caption', 'cap'], ['asr', 'asr'], ['translate', 'tr']];
  const workers = data.workers.workers.filter((x) => x.state !== 'replaced');
  const box = (id: string, title: string, head: [string, boolean?][], rows: ReactNode, after?: ReactNode) => (
    <section className="card-box" data-ops-table={id}>
      <h2>{title}</h2>
      <div className="table-wrap">
        <table className="data">
          <thead><tr>{head.map(([k, num]) => <th key={k} className={num ? 'num' : undefined}>{t(k)}</th>)}</tr></thead>
          <tbody>{rows}</tbody>
        </table>
      </div>
      {after}
    </section>
  );
  const recordMin = data.rules.record_miss_min;
  const mailCell = (a: OpsAlert) => {
    if (a.peak_level !== 'alarm') return t('ops.t.mailNo');
    const st = ((a.mail as { start?: { status?: string } }).start ?? {}).status;
    return t(st === 'sent' ? 'ops.t.mailYes' : st === 'failed' ? 'ops.t.mailFailed' : st === 'none' ? 'ops.t.mailNone' : st === 'limited' ? 'ops.t.mailLimited' : 'ops.t.mailPending');
  };
  return (
    <>
      <div className="grid-2 ops-grid">
        {box('queue', t('ops.t.queue', { w }), [['ops.t.kind'], ['ops.t.p50', true], ['ops.t.p95', true], ['ops.t.p99', true], ['ops.t.n', true]],
          K.map(([k, label]) => {
            const s = data.window.kinds[k];
            return (
              <tr key={k} data-kind={label}>
                <td>{t(`ops.t.${label}`)}</td>
                <td className="num">{none ? dash : sec(s?.p50)}</td>
                <td className="num">{none ? dash : sec(s?.p95)}</td>
                <td className="num">{none ? dash : sec(s?.p99)}</td>
                <td className="num">{fmtN(s?.n ?? 0)}</td>
              </tr>
            );
          }))}
        {box('workers', t('ops.t.workers'), [['ops.t.name'], ['ops.t.seen'], ['ops.t.state'], ['ops.t.inflight', true]],
          workers.length ? workers.map((x) => {
            const bad = x.state === 'bad';
            return (
              <tr key={x.id} data-worker={x.id}>
                <td className="mono" translate="no">{x.id}</td>
                <td>{x.ago_s >= 60 ? t('ops.t.agoMin', { m: Math.round(x.ago_s / 60) }) : t('ops.t.ago', { s: Math.round(x.ago_s) })}</td>
                <td><span className="lvl" data-lvl={bad ? 'alarm' : 'ok'}>{t(`ops.lvl.${bad ? 'alarm' : 'ok'}`)}</span></td>
                <td className="num">{bad || !x.inflight ? dash : `${fmtN(x.inflight.n)} / ${fmtN(x.inflight.cap)}`}</td>
              </tr>
            );
          }) : <tr><td colSpan={4} className="muted">{t('ops.workersNone')}</td></tr>)}
        {box('slow', t('ops.t.slow', { n: data.rules.slow_top_n, w }), [['ops.t.ep'], ['ops.t.calls', true], ['ops.t.p95', true], ['ops.t.p99', true]],
          !data.window.slow.length ? <tr><td colSpan={4} className="muted">{t('ops.noData')}</td></tr> : data.window.slow.map((e) => (
            <tr key={e.ep}>
              <td className="mono" translate="no">{e.ep}</td>
              <td className="num">{fmtN(e.n)}</td>
              <td className="num">{sec(e.p95)}</td>
              <td className="num">{sec(e.p99)}</td>
            </tr>
          )))}
        {box('audio', t('ops.t.audio'), [['ops.t.day'], ['ops.t.opus', true], ['ops.t.wav', true], ['ops.t.total', true], ['ops.t.cost', true]],
          data.audio_days.map((d) => {
            const o = d.opus / MB;
            const v = d.wav / MB;
            return (
              <tr key={d.day}>
                <td className="nowrap">{d.day}</td>
                <td className="num">{none ? dash : `${mbText(o)} MB`}</td>
                <td className="num">{none ? dash : `${mbText(v)} MB`}</td>
                <td className="num">{none ? dash : `${mbText(o + v)} MB`}</td>
                <td className="num">{none ? dash : money(o + v)}</td>
              </tr>
            );
          }),
          <p className="small muted" style={{ marginTop: 8 }}>{t('ops.t.wavNote')}</p>)}
      </div>
      {box('hist', t('ops.t.hist'), [['ops.t.item'], ['ops.t.level'], ['ops.t.start'], ['ops.t.end'], ['ops.t.peak'], ['ops.t.mail']],
        !data.history.length ? <tr><td colSpan={6} className="muted">{t('ops.t.histNone')}</td></tr> : data.history.map((a) => (
          <tr key={a.id} data-hist={a.key}>
            <td>{t(`ops.a.${a.key}`)}</td>
            <td><span className="lvl" data-lvl={a.peak_level}>{t(`ops.lvl.${a.peak_level}`)}</span></td>
            <td className="nowrap">{fmtTime(a.started_at)}</td>
            <td className="nowrap">{a.ended_at ? fmtTime(a.ended_at) : <b>{t('ops.t.ongoing')}</b>}</td>
            <td>{alertValue(t, a.key, a.peak_level, a.peak, recordMin)}</td>
            <td>{mailCell(a)}</td>
          </tr>
        )))}
    </>
  );
}
