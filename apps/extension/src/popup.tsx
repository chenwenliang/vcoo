/** 工具栏面板（与原型 popupBody 相同的结构与类名）。发给插件后台的消息见 docs/reference/modules.md 3.1、3.2。 */
import { StrictMode, useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { UiLang } from '@vco/i18n';
import { Button, I18nProvider, Icon, LangSwitch, Notice, SimulatedBanner, useI18n } from '@vco/ui';
import { devStale } from './dev-build';
import { send, type PopupState } from './shared';
import { VideoSection } from './popup-video';

function versionLess(a: string, b: string): boolean {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) < (pb[i] ?? 0);
  return false;
}

function Panel({ state, refresh, loggedOut }: { state: PopupState; refresh: () => void; loggedOut: () => void }) {
  const { t } = useI18n();
  const [waiting, setWaiting] = useState(state.loginPending && !state.loggedIn);
  // 加载已保存字幕时登录失效（F09.1）：登录页说明“登录后可以继续加载”
  const [authLostLoading, setAuthLostLoading] = useState(false);
  const outdated = state.installType === 'development' && !!state.latestVersion && versionLess(state.version, state.latestVersion);
  // 本机已重新构建、浏览器里还是旧插件（F16.5，只在开发时出现）
  const stale = devStale(state.installType, state.build, state.devBuild);
  const open = (path: string) => {
    void send({ type: 'openPage', path });
    window.close();
  };
  return (
    <>
      {state.simulated && <SimulatedBanner />}
      <div className="ext-head">
        <h2 id="modal-title" className="logo">
          <span className="logo-mark">
            <Icon name="activity" />
          </span>
          vco
        </h2>
        <span className="ext-account" translate="no">
          {state.loggedIn ? `${state.email ?? ''} · ${t('popup.loggedIn')}` : t('popup.notLoggedIn')}
        </span>
        <button className="icon-btn" aria-label={t('popup.close')} onClick={() => window.close()}>
          <Icon name="close" />
        </button>
      </div>
      <div className="ext-body">
        {outdated && (
          <Notice tone="warn">
            <b>{t('popup.newVersion')}</b> <span className="tc">{state.latestVersion}</span>{' '}
            <Button variant="small ghost" onClick={() => open('/install#faq-update')}>
              {t('popup.viewUpdate')}
            </Button>
          </Notice>
        )}
        {stale && (
          <Notice tone="warn">
            <b>{t('popup.devStale')}</b>
            <br />
            {t('popup.devStaleBody')}
          </Notice>
        )}
        {state.serverError && <Notice tone="warn">{t('popup.serverError')}</Notice>}
        {!state.loggedIn ? (
          <>
            {authLostLoading && (
              <Notice tone="warn" role="status">
                {t('popup.saved.authLost')}
              </Notice>
            )}
            {state.replayLogin && <Notice role="status">{t('popup.saved.replayLogin')}</Notice>}
            <Notice>{t('popup.loginPrompt')}</Notice>
            {waiting && (
              <Notice role="status">
                {t('popup.waiting')}
              </Notice>
            )}
            <Button
              variant="primary fullwidth"
              onClick={() => {
                setWaiting(true);
                void send({ type: 'login' });
              }}
            >
              {t('popup.login')}
            </Button>
            <p className="small muted ext-foot-note">{t('popup.loginFoot')}</p>
          </>
        ) : (
          <>
            <VideoSection
              onAuthLost={(whileLoading) => {
                if (whileLoading) setAuthLostLoading(true);
                refresh();
              }}
            />
            <Button
              variant="small ghost"
              onClick={async () => {
                await send({ type: 'logout' });
                loggedOut(); // 先显示未登录：再去读状态要连服务器，服务器卡住不回时也不让面板停在“已登录”（F04.11）
                refresh();
              }}
            >
              {t('popup.logout')}
            </Button>
          </>
        )}
        {!state.official && (
          <p className="small muted ext-foot-note" translate="no">
            {t('popup.server')}: {state.server}
          </p>
        )}
      </div>
      <div className="ext-links">
        <Button variant="small ghost" onClick={() => open('/library')}>
          {t('popup.library')}
        </Button>
        <Button variant="small ghost" onClick={() => open('/settings')}>
          {t('popup.settings')}
        </Button>
      </div>
      <div className="ext-lang">
        <LangSwitch id="ext-lang" />
      </div>
    </>
  );
}

function App() {
  const [state, setState] = useState<PopupState | null>(null);
  // 只用最新一次读取的结果：退出前发出、退出后才回来的旧状态不能把面板改回“已登录”
  const seq = useRef(0);
  const refresh = useCallback(() => {
    const n = ++seq.current;
    send<PopupState>({ type: 'state' }).then((s) => n === seq.current && setState(s), () => undefined);
  }, []);
  const loggedOut = useCallback(() => {
    seq.current += 1;
    setState((s) => (s ? { ...s, loggedIn: false, email: null } : s));
  }, []);
  useEffect(() => {
    refresh();
    void send({ type: 'popupOpened' });
    // 登录在另一个标签页完成后，面板若仍开着就刷新
    const onChange = (changes: Record<string, chrome.storage.StorageChange>) => {
      if ('refresh' in changes || 'user' in changes) refresh();
    };
    chrome.storage.onChanged.addListener(onChange);
    return () => chrome.storage.onChanged.removeListener(onChange);
  }, [refresh]);
  const setLang = useCallback(
    (lang: UiLang) => {
      setState((s) => (s ? { ...s, uiLang: lang } : s));
      void send({ type: 'setUiLang', lang });
    },
    [],
  );
  if (!state) return null;
  return (
    <I18nProvider lang={state.uiLang} onChange={setLang}>
      <Panel state={state} refresh={refresh} loggedOut={loggedOut} />
    </I18nProvider>
  );
}

createRoot(document.getElementById('app')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
