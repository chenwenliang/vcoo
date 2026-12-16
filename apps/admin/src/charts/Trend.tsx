/** 趋势折线（Recharts 3.10.1，F18.8 第十节 Q18）：本时段墨黑实线 + 浅黄面积，上一时段灰色虚线，同一时段的第二条线灰色实线。
 *  样子按已确认原型 PROTO-002-v4 / v5：单色、没记录的一段浅灰底写“无数据”、单独一天画点标值、最后一天标值、样本少空心点、
 *  悬停提示框、键盘左右键逐格查看（Recharts 自带的 accessibilityLayer）。数字由后端算好传进来，这里只画。 */
import { memo, useMemo } from 'react';
import { Area, CartesianGrid, ComposedChart, Line, ReferenceArea, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { axisMax, compact, dotKind, firstValue, shortDate, ticksOf } from './scale';

const INK = 'var(--ink)';
const GRAY = 'var(--gray)';

export interface TrendSeries {
  name: string;
  values: (number | null)[];
  style: 'main' | 'prev' | 'second';
  fmt: (v: number) => string;
  small?: boolean[];
  incomplete?: boolean[];
}

interface Props {
  id: string;
  labels: string[]; // 横轴（唯一）
  tipLabels?: string[]; // 悬停里写的日期 / 周 / 月
  prevLabels?: (string | null)[];
  series: TrendSeries[];
  axisFmt?: (v: number) => string;
  cap?: number | null;
  text: { noData: string; small: string; incomplete: string };
  /** 运行状态页用（ISS-181 S4，原型 PROTO-002-v7 新增的两个可选项；不给时与原来相同）：纵轴最大值的取法（秒数取 0.5 / 1 / 2 / 4……）、横轴文字（写时刻） */
  yMax?: (top: number) => number;
  tickFmt?: (label: string) => string;
  /** 主线下面的浅黄面积；不给时照旧（主线为 main 就画） */
  area?: boolean;
}

interface Row {
  i: number;
  label: string;
  [k: string]: number | string | null;
}

function Tip({ active, payload, rows, series, text, tipLabels, prevLabels }: { active?: boolean; payload?: { payload: Row }[]; rows: Row[]; series: TrendSeries[]; text: Props['text']; tipLabels?: string[]; prevLabels?: (string | null)[] }) {
  if (!active || !payload?.length) return null;
  const i = payload[0].payload.i;
  const r = rows[i];
  return (
    <div className="chart-tip rc">
      <div className="d">
        {tipLabels?.[i] ?? r.label}
        {prevLabels?.[i] ? ` / ${prevLabels[i]}` : ''}
      </div>
      {series.map((s, k) => {
        const v = r[`s${k}`] as number | null;
        return (
          <div className="r" key={k}>
            <i className={s.style === 'prev' ? 'dash' : s.style === 'second' ? 'gray' : ''} />
            <b>{v == null ? text.noData : s.fmt(v)}</b>
            <span className="muted">
              {s.name}
              {s.small?.[i] ? ` · ${text.small}` : ''}
              {s.incomplete?.[i] ? ` · ${text.incomplete}` : ''}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function TrendChart({ id, labels, tipLabels, prevLabels, series, axisFmt, cap, text, yMax, tickFmt, area }: Props) {
  const rows = useMemo<Row[]>(() => labels.map((label, i) => {
    const r: Row = { i, label };
    series.forEach((s, k) => { r[`s${k}`] = s.values[i]; });
    return r;
  }), [labels, series]);
  const max = yMax ? yMax(Math.max(0, ...series.flatMap((s) => s.values).filter((v): v is number => v != null))) : axisMax(series.flatMap((s) => s.values), cap);
  const main = series[0];
  const first = firstValue(main.values);
  const n = labels.length;
  const dot = (k: number) => function Dot(p: { index?: number; cx?: number; cy?: number }) {
    const index = p.index ?? 0;
    const s = series[k];
    const v = s.values[index];
    const kind = dotKind(s.values, index, s.small?.[index]);
    if (kind === 'none' || v == null || p.cy == null || p.cx == null) return <g key={index} />;
    const col = s.style === 'main' ? INK : GRAY;
    const hollow = !!s.small?.[index];
    return (
      <g key={index}>
        <circle cx={p.cx} cy={p.cy} r={4} fill={hollow ? 'var(--white)' : col} stroke={hollow ? col : 'var(--white)'} strokeWidth={2} />
        {kind === 'end' || kind === 'lone' ? <text className="end-label" x={p.cx + 7} y={p.cy + 4}>{s.fmt(v)}</text> : null}
      </g>
    );
  };
  return (
    <div className="rc-trend" data-chart={id}>
      <ResponsiveContainer width="100%" aspect={640 / 220} initialDimension={{ width: 640, height: 220 }}>
        <ComposedChart data={rows} margin={{ top: 12, right: 44, bottom: 0, left: 0 }} accessibilityLayer>
          {first > 0 ? (
            <ReferenceArea x1={labels[0]} x2={labels[first]} fill="#f4f4f4" fillOpacity={1} ifOverflow="hidden" className="rc-nodata"
              label={first / n > 0.12 ? { value: text.noData, position: 'center', fill: GRAY, fontSize: 12 } : undefined} />
          ) : null}
          <CartesianGrid vertical={false} stroke="#e3e3e3" />
          <XAxis dataKey="label" ticks={ticksOf(labels)} tickFormatter={tickFmt ?? shortDate} tick={{ fontSize: 11, fill: GRAY }} tickLine={false} axisLine={false} interval={0} />
          <YAxis domain={[0, max]} ticks={[0, max / 2, max]} tickFormatter={axisFmt ?? compact} tick={{ fontSize: 11, fill: GRAY }} tickLine={false} axisLine={false} width={44} />
          <Tooltip content={<Tip rows={rows} series={series} text={text} tipLabels={tipLabels} prevLabels={prevLabels} />} cursor={{ stroke: INK, strokeWidth: 1 }} isAnimationActive={false} wrapperStyle={{ outline: 'none' }} />
          {main.style === 'main' && area !== false ? <Area dataKey="s0" stroke="none" fill="var(--yellow)" fillOpacity={0.18} isAnimationActive={false} activeDot={false} connectNulls={false} /> : null}
          {series.map((s, k) => (
            <Line key={k} dataKey={`s${k}`} name={s.name} stroke={s.style === 'main' ? INK : GRAY} strokeWidth={2} strokeDasharray={s.style === 'prev' ? '5 4' : undefined}
              dot={s.style === 'prev' ? false : dot(k)} activeDot={{ r: 4, fill: s.style === 'main' ? INK : GRAY, stroke: 'var(--white)', strokeWidth: 2 }}
              connectNulls={false} isAnimationActive={false} strokeLinejoin="round" strokeLinecap="round" />
          ))}
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

export const Trend = memo(TrendChart);
