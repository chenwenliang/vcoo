/** 数据看板与详情页共用的画面部件（类名、结构照已确认原型 PROTO-002-v4 / v5）：格子、卡片、口径“?”、升降、横条、空白说明、趋势图。 */
import type { KeyboardEvent, MouseEvent, ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { useT } from '../i18n';
import { Spark } from '../charts/Spark';
import { Trend, type TrendSeries } from '../charts/Trend';
import { cellText, deltaParts, noteText, type Cell } from './format';

/** 指标名称与口径（语言包 m.<编号>.name / .def，原型 METRICS 原文）。 */
export function useMetric() {
  const { t } = useT();
  return (id: string) => [t(`m.${id.replace(/c$/, '')}.name`), t(`m.${id.replace(/c$/, '')}.def`)] as const;
}

export function HelpTip({ id }: { id: string }) {
  const mt = useMetric();
  const def = mt(id)[1];
  return (
    <span className="help-tip" tabIndex={0} aria-label={def}>
      ?<span className="tip" role="tooltip">{def}</span>
    </span>
  );
}

export function Delta({ cell, upGood = true }: { cell: Pick<Cell, 'delta'>; upGood?: boolean }) {
  const { t } = useT();
  const d = deltaParts(cell.delta, upGood);
  if (!d) return <span className="delta muted">{t('d.vsPrev')} —</span>;
  return (
    <span className="delta">
      {t('d.vsPrev')} <b style={d.bad ? { textDecoration: 'underline' } : undefined}>{d.text === 'flat' ? t('d.flat') : d.text}</b>
    </span>
  );
}

/** 点击或 Enter 打开详情页；点到格子里的“?”、链接、按钮不跳（第十节 10.1）。 */
export function useOpen() {
  const nav = useNavigate();
  return (href: string) => ({
    onClick: (e: MouseEvent) => {
      if ((e.target as HTMLElement).closest('.help-tip, a, button')) return;
      nav(href);
    },
    onKeyDown: (e: KeyboardEvent) => {
      if (e.key === 'Enter' && e.target === e.currentTarget) {
        e.preventDefault();
        nav(href);
      }
    },
  });
}

export function Tile({ id, cell, fmt, label, hero, extra = [], spark, small, href, upGood = true, title }: {
  id: string; cell: Cell; fmt: (v: number) => string; label?: string; hero?: boolean; extra?: string[]; spark?: ReactNode; small?: string;
  href?: string; upGood?: boolean; title?: string;
}) {
  const { t } = useT();
  const mt = useMetric();
  const open = useOpen();
  const notes = [...(cell.notes ?? []).map((n) => noteText(t, n)), ...extra].filter(Boolean);
  const name = label ?? mt(id)[0];
  const blank = cell.st === 'none' || cell.st === 'na' || cell.st === 'wait';
  return (
    <div className={`tile${hero ? ' hero' : ''}${href ? ' is-link' : ''} st-${cell.st}`} data-metric={id} data-st={cell.st} title={title}
      {...(href ? { role: 'link', tabIndex: 0, 'aria-label': `${name} · ${t('d.openDetail')}`, 'data-go': href, ...open(href) } : {})}>
      {href ? <span className="go-arrow" aria-hidden="true">{t('d.detail')} →</span> : null}
      <span className="lbl"><span className="mid">{id.replace(/c$/, '')}</span>{name}<HelpTip id={id} /></span>
      <span className="val">{cellText(t, cell, fmt)}{small && !blank ? <small>{small}</small> : null}</span>
      {spark}
      {cell.has_delta && !blank ? <Delta cell={cell} upGood={upGood} /> : null}
      {notes.map((x, i) => <span className="note" key={i}>{x}</span>)}
    </div>
  );
}

export function SparkOrNote({ values, cell }: { values: (number | null)[]; cell?: Cell }) {
  const { t } = useT();
  const ok = values.filter((v) => v != null);
  if (!ok.length || cell?.st === 'none') return null;
  if (ok.length < 2) return <span className="spark-few">{t('d.sparkFew')}</span>;
  return <div className="rc spark"><Spark values={values} /></div>;
}

export function Card({ id, title, href, wide, legend, tableBtn, children }: { id: string; title: string; href?: string; wide?: boolean; legend?: ReactNode; tableBtn?: ReactNode; children: ReactNode }) {
  const nav = useNavigate();
  return (
    <section className={`chart-card${wide ? ' wide' : ''}`} data-metric={id} aria-labelledby={`${id}-h`}>
      <div className="chart-head">
        <h3 id={`${id}-h`}>
          <span className="mid">{id.replace(/c$/, '')}</span>
          {href ? (
            <a className="card-go" href={href} onClick={(e) => { e.preventDefault(); nav(href); }}>{title}<span aria-hidden="true"> →</span></a>
          ) : title}
          <HelpTip id={id} />
        </h3>
        {tableBtn}
      </div>
      {legend}
      {children}
    </section>
  );
}

export function Legend({ items }: { items: [string, string][] }) {
  return (
    <div className="legend">
      {items.map(([name, cls]) => <span key={name} className={cls.includes('off') ? 'off' : ''}><i className={cls} />{name}</span>)}
    </div>
  );
}

export function Empty({ text }: { text: string }) {
  return <p className="chart-empty" data-empty>{text}</p>;
}

export interface BarItem { key: string; label: string; value: number; href?: string }

/** 横条（排行）用原生 HTML/CSS（PROTO-002-v5 V1：每行能点、能用键盘选中）。类别固定的 0 也列出；不固定的只列大于 0 的；一项都没有时写一句说明。 */
export function Bars({ items, fmt, fixed, empty }: { items: BarItem[]; fmt: (v: number) => string; fixed?: boolean; empty?: string }) {
  const open = useOpen();
  const list = fixed ? items : items.filter((i) => i.value > 0);
  if (!list.length) return <Empty text={empty ?? ''} />;
  const max = Math.max(1e-9, ...list.map((i) => i.value));
  return (
    <div className="hbars">
      {list.map((i) => (
        <div key={i.key} className={`hbar${i.value ? '' : ' zero'}${i.href ? ' is-link' : ''}`} tabIndex={0} title={`${i.label}：${fmt(i.value)}`}
          {...(i.href ? { role: 'link', 'data-go': i.href, ...open(i.href) } : {})}>
          <span>{i.label}</span>
          <span className="track"><span className="fill" style={{ display: 'block', width: `${(i.value / max) * 100}%` }} /></span>
          <span className="v">{fmt(i.value)}</span>
        </div>
      ))}
    </div>
  );
}

/** 趋势卡片的图：整张没有数据 → 浅灰底写说明（不画坐标轴）；全是 0 → 照画 0 线写“本时段都是 0”；上一时段没记录 → 图例变灰写“（无记录）”。 */
export function useTrendBlock({ id, labels, tipLabels, prevLabels, cur, prev, fmt, axisFmt, cap, emptyText, small, incomplete, second }: {
  id: string; labels: string[]; tipLabels?: string[]; prevLabels?: (string | null)[]; cur: (number | null)[]; prev?: (number | null)[] | null; fmt: (v: number) => string;
  axisFmt?: (v: number) => string; cap?: number | null; emptyText: string; small?: boolean[]; incomplete?: boolean[]; second?: { name: string; values: (number | null)[] };
}) {
  const { t } = useT();
  const ok = cur.filter((v) => v != null);
  if (!ok.length) return { legend: null, chart: <Empty text={emptyText} /> };
  const prevNone = !second && (!prev || prev.every((v) => v == null));
  const series: TrendSeries[] = [{ name: second ? t('d.medianLine') : t('d.seriesThis'), values: cur, style: 'main', fmt, small, incomplete }];
  if (second) series.push({ name: second.name, values: second.values, style: 'second', fmt });
  else series.push({ name: t('d.seriesPrev'), values: prev ?? cur.map(() => null), style: 'prev', fmt });
  const legend = <Legend items={second ? [[t('d.medianLine'), ''], [second.name, 'gray']] : [[t('d.seriesThis'), ''], [prevNone ? t('d.prevNone') : t('d.seriesPrev'), prevNone ? 'dash off' : 'dash']]} />;
  const chart = (
    <>
      {ok.every((v) => v === 0) ? <p className="small muted chart-zero">{t('d.allZero')}</p> : null}
      <div className="rc trend-wrap">
        <Trend id={id} labels={labels} tipLabels={tipLabels} prevLabels={prevLabels} series={series} axisFmt={axisFmt} cap={cap}
          text={{ noData: t('d.noData'), small: t('d.smallShort'), incomplete: t('d.incomplete') }} />
      </div>
    </>
  );
  return { legend, chart };
}
