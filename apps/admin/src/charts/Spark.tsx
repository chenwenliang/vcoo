/** 小趋势图（Recharts，F18.8）：120 × 28，灰线、最后一天墨黑点；没有坐标轴与悬停。少于 2 个点时由调用处写“数据还不够画趋势”。 */
import { memo } from 'react';
import { Line, LineChart, YAxis } from 'recharts';

function SparkChart({ values }: { values: (number | null)[] }) {
  const data = values.map((v, i) => ({ i, v }));
  const top = Math.max(0, ...values.filter((v): v is number => v != null));
  const last = values.length - 1;
  return (
    <LineChart width={120} height={28} data={data} margin={{ top: 3, right: 3, bottom: 3, left: 0 }} className="rc-spark" accessibilityLayer={false}>
      <YAxis hide domain={[0, top || 1]} />
      <Line dataKey="v" stroke="var(--gray)" strokeWidth={1.5} isAnimationActive={false} connectNulls={false} activeDot={false}
        dot={(p: { index?: number; cx?: number; cy?: number }) => (p.index === last && values[last] != null ? <circle key={p.index} cx={p.cx} cy={p.cy} r={3} fill="var(--ink)" /> : <g key={p.index} />)} />
    </LineChart>
  );
}

export const Spark = memo(SparkChart);
