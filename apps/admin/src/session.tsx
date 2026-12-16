/** 后台登录状态与自动退出（F18.1；接口和计时规则见 docs/reference/api.md 6.3）。 */
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import type { Schemas } from '@vco/contracts';
import { ApiError, get, onRequest, post } from './api';
import { useT } from './i18n';
import type { AdminRules } from './rules';
import { Dialog } from './ui';

export type AdminMe = Schemas['AdminMe'];

interface Ctx {
  rules: AdminRules | null;
  me: AdminMe | null;
  ready: boolean;
  setMe: (m: AdminMe | null) => void;
  logout: (msgKey?: string) => Promise<void>;
  /** 登录已失效（超时等）：只回到登录页并说明，不调用退出接口 */
  expire: (msgKey?: string) => void;
  /** 登录页上方的说明（已退出 / 超时退出） */
  notice: string;
  setNotice: (k: string) => void;
}
const SessionCtx = createContext<Ctx | null>(null);

export function useSession(): Ctx {
  const c = useContext(SessionCtx);
  if (!c) throw new Error('SessionProvider missing');
  return c;
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const nav = useNavigate();
  const [rules, setRules] = useState<AdminRules | null>(null);
  const [me, setMe] = useState<AdminMe | null>(null);
  const [ready, setReady] = useState(false);
  const [notice, setNotice] = useState('');
  const meRef = useRef<AdminMe | null>(null);
  meRef.current = me;
  useEffect(() => {
    void Promise.allSettled([
      get('/rules').then(setRules),
      get('/me').then((r) => setMe(r.admin)),
    ]).then(() => setReady(true));
  }, []);
  const logout = useCallback(
    async (msgKey?: string) => {
      try {
        await post('/auth/logout');
      } catch {
        /* 断网也在本页退出；服务器 30 分钟后自行作废 */
      }
      setMe(null);
      setNotice(msgKey ?? '');
      nav('/login', { replace: true });
    },
    [nav],
  );
  const expire = useCallback(
    (msgKey?: string) => {
      setMe(null);
      setNotice(msgKey ?? '');
      nav('/login', { replace: true });
    },
    [nav],
  );
  // 超时之外的失效一律显示“登录已失效，请重新登录。”（PLAN-015-v1-C2，用户 2026-11-02 选 1A）
  useEffect(
    () =>
      onRequest((e) => {
        if (e instanceof ApiError && e.code === 'admin.session_expired' && meRef.current) expire(e.details.reason === 'idle' ? 'login.timedOut' : 'error.admin.session_expired');
      }),
    [expire],
  );
  return (
    <SessionCtx.Provider value={{ rules, me, ready, setMe, logout, expire, notice, setNotice }}>
      {children}
      {me && rules ? <IdleWatch rules={rules} /> : null}
    </SessionCtx.Provider>
  );
}

/** 同一浏览器的各个页签共用：服务器按最后一次后台请求计时，别的页签的请求也算。 */
const LAST_KEY = 'vco-admin-last-request';
const lastLocal = { at: Date.now() };
function lastRequest(): number {
  try {
    return Math.max(lastLocal.at, Number(localStorage.getItem(LAST_KEY) ?? 0));
  } catch {
    return lastLocal.at;
  }
}
onRequest((e, background) => {
  if (background) return; // 定时自动请求不算操作（S4 修订 4，服务器同样不算）
  if (e && (!(e instanceof ApiError) || e.status === 0)) return; // 断网：服务器没收到
  lastLocal.at = Date.now();
  try {
    localStorage.setItem(LAST_KEY, String(lastLocal.at));
  } catch {
    /* 本地存储不可用：只按本页签的请求算 */
  }
});

/** 超时不调用退出接口：服务器按同样的时间判断；也免得一个空闲的页签把别的页签正在用的登录退掉（独立审查中-1）。 */
function IdleWatch({ rules }: { rules: AdminRules }) {
  const { t } = useT();
  const { expire } = useSession();
  const [left, setLeft] = useState<number | null>(null);
  useEffect(() => {
    const id = setInterval(() => {
      const idle = (Date.now() - lastRequest()) / 1000;
      if (idle >= rules.idle_s) {
        clearInterval(id);
        expire('login.timedOut');
      } else if (idle >= rules.idle_s - rules.idle_warn_s) setLeft(Math.ceil(rules.idle_s - idle));
      else setLeft(null);
    }, 1000);
    return () => clearInterval(id);
  }, [rules, expire]);
  if (left == null) return null;
  const stay = () => void post('/me/ping').then(() => setLeft(null), () => undefined);
  return (
    <Dialog id="idle" title={t('idle.title')} cancel={false} ok={t('idle.stay')} onOk={stay} onClose={stay}>
      <p>{t('idle.body', { m: Math.round(rules.idle_s / 60), w: Math.round(rules.idle_warn_s / 60) })}</p>
      <p className="mono" id="idle-left" aria-live="polite">
        {left}
      </p>
    </Dialog>
  );
}
