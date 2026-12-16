import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ApiError, createClient, readCookie, type Me } from '@vco/contracts';
import { fromBrowser, isUiLang, STORAGE_KEY, type UiLang } from '@vco/i18n';
import { I18nProvider, SimulatedBanner, ToastProvider } from '@vco/ui';
import { notifyUiLang, syncLoginToExtension } from './extension';

export const api = createClient({ baseUrl: '', csrf: () => readCookie('vco_csrf') });

interface Session {
  me: Me | null;
  loading: boolean;
  reload: () => Promise<Me | null>;
  setMe: (m: Me | null) => void;
}

const SessionCtx = createContext<Session | null>(null);

export function useSession(): Session {
  const s = useContext(SessionCtx);
  if (!s) throw new Error('SessionProvider missing');
  return s;
}

function storedLang(): UiLang {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    if (isUiLang(v)) return v;
  } catch {
    /* 本地存储不可用时跟随浏览器 */
  }
  return fromBrowser(navigator.languages);
}

/** 界面语言：未登录存本机；登录后随账户保存，并通知插件（同一设置，R19）。 */
export function AppProviders({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<UiLang>(storedLang);
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);
  // 你选界面语言的次数与当前语言：取回账户信息期间你选过语言时，不用账户里原来的语言覆盖（ISS-074）
  const picks = useRef(0);
  const langNow = useRef(lang);
  langNow.current = lang;

  const reload = useCallback(async () => {
    const picksBefore = picks.current;
    try {
      const m = await api.get('/me');
      setMe(m);
      const l = m.preferences.ui_language;
      if (picks.current !== picksBefore) {
        // 这期间你选了语言：用你选的，并存进账户
        if (l !== langNow.current) void api.patch('/me/preferences', { ui_language: langNow.current }).catch(() => undefined);
      } else if (isUiLang(l)) setLangState(l);
      return m;
    } catch (e) {
      if (!(e instanceof ApiError) || (e.code !== 'auth.required' && e.code !== 'auth.session_expired')) console.warn('load /me failed', e);
      setMe(null);
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  // 回到页面时重新确认一次登录状态（F04.11：在插件里退出后，切回开着的网站页面就显示已退出）。
  // 只按服务器的明确结果改：已退出 → 未登录；换了账户或刚登录 → 重新读取；断网、确认不了 → 保持原样
  const meNow = useRef(me);
  meNow.current = me;
  useEffect(() => {
    let checking = false;
    const recheck = () => {
      if (document.visibilityState !== 'visible' || checking) return;
      checking = true;
      const before = meNow.current;
      api
        .get('/me')
        .then(
          (m) => {
            if (meNow.current?.id !== m.id) void reload();
          },
          (e) => {
            // 确认期间登录状态已变（比如刚登录）：这个回复已过时，丢弃，免得把新登录改回未登录
            if (meNow.current !== before) return;
            if (e instanceof ApiError && (e.code === 'auth.required' || e.code === 'auth.session_expired')) setMe(null);
          },
        )
        .finally(() => {
          checking = false;
        });
    };
    window.addEventListener('focus', recheck);
    document.addEventListener('visibilitychange', recheck);
    return () => {
      window.removeEventListener('focus', recheck);
      document.removeEventListener('visibilitychange', recheck);
    };
  }, [reload]);

  // 模拟模式标识（ISS-029）：每次打开页面和回到页面时向服务确认
  const [simulated, setSimulated] = useState(false);
  useEffect(() => {
    const check = () => void api.get('/health').then((h) => setSimulated(h.simulated === true), () => undefined);
    check();
    window.addEventListener('focus', check);
    return () => window.removeEventListener('focus', check);
  }, []);
  useEffect(() => {
    document.body.classList.toggle('simulated', simulated);
  }, [simulated]);

  const setLang = useCallback(
    (l: UiLang) => {
      picks.current += 1;
      langNow.current = l;
      setLangState(l);
      try {
        localStorage.setItem(STORAGE_KEY, l);
      } catch {
        /* 忽略 */
      }
      void notifyUiLang(l);
      if (me) void api.patch('/me/preferences', { ui_language: l }).catch(() => undefined);
    },
    [me],
  );

  const session = useMemo(() => ({ me, loading, reload, setMe }), [me, loading, reload]);
  return (
    <I18nProvider lang={lang} onChange={setLang}>
      <ToastProvider>
        {simulated && <SimulatedBanner />}
        <SessionCtx.Provider value={session}>{children}</SessionCtx.Provider>
      </ToastProvider>
    </I18nProvider>
  );
}

/** 网站登录后让已安装的插件跟随登录（插件未登录时）。 */
export async function syncExtensionLogin(): Promise<boolean> {
  return syncLoginToExtension(async (challenge) => (await api.post('/auth/extension/code', { code_challenge: challenge })).code);
}
