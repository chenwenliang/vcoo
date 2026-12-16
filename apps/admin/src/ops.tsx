/** 运行状态（ISS-181 S4，原型 PROTO-002-v7 / v8）共用：告警的文字、所有后台页面顶部的提示条。
 *  数字和判断都来自后端（接口见 docs/reference/api-admin-ops.md 7.8）；这里只按语言包写出来。
 *  提示条只给有“运行状态”权限的管理员，按后端给的间隔定时查（定时自动请求，不算“操作”，修订 4）。 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type { Schemas } from '@vco/contracts';
import { bgGet } from './api';
import { useT } from './i18n';
import { useSession } from './session';
import { Icon } from './ui';

export type OpsAlert = Schemas['OpsAlertOut'];
type T = (k: string, p?: Record<string, string | number>) => string;

/** 秒数：不到 0.1 秒写 3 位小数，其余 2 位（同原型） */
export function secText(t: T, v: number): string {
  return t('ops.sec', { v: v < 0.1 ? v.toFixed(3) : v.toFixed(2) });
}

/** 告警的数（此刻或最严重时）：“0.62 秒（报警线 0.5 秒）”、“worker-2 已 4 分钟没报到”…… */
export function alertValue(t: T, key: string, level: string, v: Record<string, unknown>, recordMin: number): string {
  if (key === 'worker') {
    if (v.state === 'none') return t('ops.a.workerNone');
    return t('ops.a.workerVal', { w: String(v.worker ?? ''), m: Math.max(1, Math.round(Number(v.ago_s ?? 0) / 60)) });
  }
  if (key === 'record') return t('ops.a.recordVal', { p: String(v.proc ?? ''), m: recordMin });
  if (key === 'inflight') return `${Number(v.v ?? 0)}%`;
  return t('ops.a.val', { v: secText(t, Number(v.v ?? 0)), lvl: t(`ops.lvl.${level}`), th: secText(t, Number(v.th ?? 0)) });
}

/** 提示条上的一句：处理程序那条的值本身已说清楚，其余前面加告警名称 */
export function bannerText(t: T, a: OpsAlert, recordMin: number): string {
  const val = alertValue(t, a.key, a.level, a.value, recordMin);
  return a.key === 'worker' ? val : `${t(`ops.a.${a.key}`)} ${val}`;
}

/** 运行状态页读到新数据时通知提示条（两边对得上，不等下一次定时查） */
export const OPS_EVENT = 'vco-ops-alerts';
export function announceAlerts(alerts: OpsAlert[], recordMin: number): void {
  window.dispatchEvent(new CustomEvent(OPS_EVENT, { detail: { alerts, recordMin } }));
}

export function OpsBanner({ menu }: { menu: string | null }) {
  const { t } = useT();
  const { me } = useSession();
  const allowed = !!me?.menus.includes('ops');
  const [alerts, setAlerts] = useState<OpsAlert[]>([]);
  const [recordMin, setRecordMin] = useState(2);
  const [every, setEvery] = useState(15);
  const alive = useRef(true);
  const load = useCallback(async () => {
    try {
      const r = await bgGet('/ops/alerts');
      if (!alive.current) return;
      setAlerts(r.alerts);
      setRecordMin(r.record_miss_min);
      setEvery(r.refresh_s);
    } catch {
      /* 查不到就保持上一次的；登录失效由公共处理回登录页 */
    }
  }, []);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    if (!allowed) return undefined;
    void load();
    const id = setInterval(() => void load(), every * 1000);
    return () => clearInterval(id);
  }, [allowed, load, every, menu]);
  useEffect(() => {
    const on = (e: Event) => {
      const d = (e as CustomEvent<{ alerts: OpsAlert[]; recordMin: number }>).detail;
      setAlerts(d.alerts);
      setRecordMin(d.recordMin);
    };
    window.addEventListener(OPS_EVENT, on);
    return () => window.removeEventListener(OPS_EVENT, on);
  }, []);
  if (!allowed || !alerts.length) return null;
  const top = alerts[0];
  const x = bannerText(t, top, recordMin);
  const more = alerts.length > 1 ? ` · ${t('ops.bannerMore', { n: alerts.length - 1 })}` : '';
  return (
    <div className="ops-banner" data-lvl={top.level} role={top.level === 'alarm' ? 'alert' : 'status'} id="ops-banner">
      <span className="ops-banner-ico">
        <Icon name="alert" />
      </span>
      <b>{t(top.level === 'alarm' ? 'ops.bannerAlarm' : 'ops.bannerWarn', { x })}</b>
      <span>{more}</span>
      {menu === 'ops' ? null : (
        <Link to="/ops" className="ops-banner-go">
          {t('ops.goOps')}
        </Link>
      )}
    </div>
  );
}
