/** 柱状图（ISS-181 S4 运行状态页“发给识别服务的声音”，照已确认原型 PROTO-002-v7 的 columnChart）：墨黑柱、顶端 4px 圆角、
 *  悬停 / 键盘左右键看每根柱（Recharts 自带的 accessibilityLayer）。数字由后端算好传进来，这里只画。 */
import { memo } from 'react';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { compact, niceMax, ticksOf } from './scale';

interface Props {
  id: string;
  labels: string[];
  values: number[];
  name: string;
  fmt: (v: number) => string;
  tickFmt: (label: string) => string;
  tipFmt: (label: string) => string;
}

function ColumnChart({ id, labels, values, name, fmt, tickFmt, tipFmt }: Props) {
  const rows = labels.map((label, i) => ({ label, v: values[i] }));
  const max = niceMax(Math.max(1, ...values));
  return (
    <div className="rc-trend" data-chart={id}>
      <ResponsiveContainer width="100%" aspect={640 / 220} initialDimension={{ width: 640, height: 220 }}>
        <BarChart data={rows} margin={{ top: 12, right: 12, bottom: 0, left: 0 }} accessibilityLayer>
          <CartesianGrid vertical={false} stroke="#e3e3e3" />
          <XAxis dataKey="label" ticks={ticksOf(labels)} tickFormatter={tickFmt} tick={{ fontSize: 11, fill: 'var(--gray)' }} tickLine={false} axisLine={false} interval={0} />
          <YAxis domain={[0, max]} ticks={[0, max / 2, max]} tickFormatter={compact} tick={{ fontSize: 11, fill: 'var(--gray)' }} tickLine={false} axisLine={false} width={44} />
          <Tooltip
            cursor={{ fill: 'rgba(0,0,0,0.04)' }}
            isAnimationActive={false}
            wrapperStyle={{ outline: 'none' }}
            content={({ active, payload }) => {
              if (!active || !payload?.length) return null;
              const r = payload[0].payload as { label: string; v: number };
              return (
                <div className="chart-tip rc">
                  <div className="d">{tipFmt(r.label)}</div>
                  <div className="r"><i /><b>{fmt(r.v)}</b><span className="muted">{name}</span></div>
                </div>
              );
            }}
          />
          <Bar dataKey="v" name={name} fill="var(--ink)" radius={[4, 4, 0, 0]} maxBarSize={24} isAnimationActive={false} activeBar={{ fill: 'var(--yellow)', stroke: 'var(--ink)', strokeWidth: 1 }} />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

export const Column = memo(ColumnChart);
