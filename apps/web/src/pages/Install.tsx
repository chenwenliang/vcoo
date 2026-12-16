import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import type { ExtensionLatest } from '@vco/contracts';
import { Button, Icon, Notice, useI18n, useToast } from '@vco/ui';
import { downloadHref } from '../acquisition';
import { api, syncExtensionLogin, useSession } from '../app';
import { getExtensionStatus, isDesktopChrome, type ExtensionStatus } from '../extension';
import { PublicShell, needsTerms } from '../layout';
import { PageHero } from '../site/parts';

export function versionLess(a: string, b: string): boolean {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x !== y) return x < y;
  }
  return false;
}

function formatSize(bytes: number | null | undefined): string {
  if (!bytes) return '—';
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`;
}

// ---------------- 示意插图（与原型相同的四色示意图；直接下载第 1、3–6 步已换成真实截图，见下面 Shot） ----------------

type IlloKind = 'store' | 'confirm' | 'pin' | 'login' | 'models' | 'translate' | 'download' | 'unzip' | 'extensions' | 'devmode' | 'load';

function Win({ bar, children }: { bar: string; children: ReactNode }) {
  return (
    <div className="illo-win">
      <div className="illo-bar">
        <i />
        <i />
        <i />
        <span>{bar}</span>
      </div>
      <div className="illo-body">{children}</div>
    </div>
  );
}

function Illo({ kind, latest }: { kind: IlloKind; latest: ExtensionLatest | null }) {
  const { t } = useI18n();
  const ver = latest?.version ?? '';
  const parts: Record<IlloKind, ReactNode> = {
    store: (
      <Win bar="chromewebstore.google.com">
        <div className="illo-row">
          <span className="illo-icon"><Icon name="activity" /></span>
          <div><b>VCO</b><small>{t('illo.storeTagline')}</small></div>
          <span className="illo-hl illo-btn">{t('illo.addToChrome')}</span>
        </div>
      </Win>
    ),
    confirm: (
      <Win bar="chrome://">
        <div className="illo-dialog">
          <b>{t('illo.confirmTitle')}</b>
          <small>{t('illo.itCan')}</small>
          <ul><li>{t('install.perm.sites')}</li></ul>
          <div className="illo-actions"><span className="illo-btn">{t('illo.cancel')}</span><span className="illo-hl illo-btn">{t('illo.addExtension')}</span></div>
        </div>
      </Win>
    ),
    pin: (
      <Win bar="youtube.com">
        <div className="illo-toolbar"><span className="illo-hl illo-ico"><Icon name="puzzle" /></span></div>
        <div className="illo-menu">
          <b>{t('illo.extensions')}</b>
          <div className="illo-row"><span className="illo-icon small"><Icon name="activity" /></span><span>VCO</span><span className="illo-hl illo-ico"><Icon name="pin" /></span></div>
        </div>
      </Win>
    ),
    login: (
      <Win bar="youtube.com">
        <div className="illo-toolbar"><span className="illo-hl illo-ico"><Icon name="activity" /></span></div>
        <div className="illo-menu"><b>vco</b><small>{t('illo.loginHint')}</small><span className="illo-hl illo-btn wide">{t('popup.login')}</span></div>
      </Win>
    ),
    models: (
      <Win bar={t('illo.settingsBar')}>
        <div className="illo-form">
          <b>{t('illo.translationService')}</b>
          <span className="illo-field">{t('settings.protocol.openai_compatible')}</span>
          <span className="illo-field">{t('settings.model')}</span>
          <span className="illo-field">API Key ••••</span>
          <span className="illo-hl illo-btn">{t('settings.save')}</span>
        </div>
      </Win>
    ),
    translate: (
      <Win bar="youtube.com/watch">
        <div className="illo-video" />
        <div className="illo-sub" translate="no"><small>Beneath our feet, an extraordinary network connects them.</small><mark>在我们脚下，一张非凡的网络将它们连接在一起。</mark></div>
      </Win>
    ),
    download: (
      <Win bar={t('illo.installBar')}>
        <div className="illo-row"><span className="illo-icon"><Icon name="download" /></span><div><b translate="no">vco-extension-{ver}.zip</b><small>{formatSize(latest?.size_bytes)}</small></div></div>
        <span className="illo-hl illo-btn wide">{t('install.dl.button')}</span>
      </Win>
    ),
    unzip: (
      <Win bar={t('illo.documents')}>
        <div className="illo-files"><span className="illo-folder" /><span><b>VCO</b><small>manifest.json · …</small></span></div>
        <small className="illo-note">{t('illo.keepFolder')}</small>
      </Win>
    ),
    extensions: (
      <Win bar="">
        <div className="illo-address"><span className="illo-hl">chrome://extensions</span></div>
        <div className="illo-form"><b>{t('illo.extensions')}</b><span className="illo-field">{t('illo.searchExtensions')}</span></div>
      </Win>
    ),
    devmode: (
      <Win bar="chrome://extensions">
        <div className="illo-row between"><b>{t('illo.extensions')}</b><span className="illo-toggle-wrap"><small>{t('illo.devMode')}</small><span className="illo-hl illo-toggle"><i /></span></span></div>
      </Win>
    ),
    load: (
      <Win bar="chrome://extensions">
        <div className="illo-row"><span className="illo-hl illo-btn">{t('illo.loadUnpacked')}</span><span className="illo-btn">{t('illo.pack')}</span></div>
        <div className="illo-files"><span className="illo-folder" /><span><b>VCO</b><small>{t('illo.selectFolder')}</small></span></div>
      </Win>
    ),
  };
  return (
    <figure className="illo" aria-hidden="true">
      {parts[kind]}
    </figure>
  );
}

// ---------------- 真实截图（直接下载各步，M4.10 / PROTO-001-v19；拍摄方法见 scripts/install-shots） ----------------

/** 截图文件：public/install/<界面语言>/dl-<步骤>.png，按 2 倍像素拍摄。 */
const SHOT_DIR = '/install';

function Shot({ n }: { n: number }) {
  const { lang } = useI18n();
  const src = `${SHOT_DIR}/${lang}/dl-${n}.png`;
  const [failed, setFailed] = useState<string | null>(null);
  if (failed === src) return null;
  return (
    <figure className="illo illo-shot" aria-hidden="true">
      {/* 只给 2 倍像素来源（不写 src）：任何屏幕都按原图一半大小显示，不放大 */}
      <img srcSet={`${src} 2x`} alt="" loading="lazy" onError={() => setFailed(src)} />
    </figure>
  );
}

function Step({ n, title, body, kind, latest, shot, children }: { n: number; title: string; body: string; kind: IlloKind; latest: ExtensionLatest | null; shot?: boolean; children?: ReactNode }) {
  return (
    <li className="tut-step">
      <div className="tut-text">
        <span className="tut-num">{n}</span>
        <h3>{title}</h3>
        <p>{body}</p>
        {children}
      </div>
      {shot ? <Shot n={n} /> : <Illo kind={kind} latest={latest} />}
    </li>
  );
}

// ---------------- 页面 ----------------

const FAQ = ['icon', 'browser', 'disabled', 'company', 'update', 'switch'] as const;

export default function Install() {
  const { t } = useI18n();
  const toast = useToast();
  const nav = useNavigate();
  const { me, reload } = useSession();
  const [params] = useSearchParams();
  const [ext, setExt] = useState<ExtensionStatus | null | undefined>(undefined);
  const [latest, setLatest] = useState<ExtensionLatest | null>(null);
  const [models, setModels] = useState(false);
  const [tab, setTab] = useState<'store' | 'download'>('store');
  const [faqOpen, setFaqOpen] = useState<string | null>(null);
  const cardRef = useRef<HTMLElement>(null);
  const supported = isDesktopChrome();

  // 最新版本信息每次检测都重新读：本机构建编号（F16.5）在页面打开期间会变
  const fetchLatest = useCallback(() => api.get('/extension/latest').catch(() => null), []);

  const detect = useCallback(async () => {
    const [status, l] = await Promise.all([getExtensionStatus(), fetchLatest()]);
    setExt(status);
    setLatest(l);
  }, [fetchLatest]);

  useEffect(() => {
    void detect();
    const onFocus = () => void detect();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [detect]);

  const fetchModels = useCallback(async (): Promise<boolean> => {
    try {
      const r = await api.get('/model-profiles');
      return r.items.some((p) => p.purpose === 'translation' && p.usable);
    } catch {
      return false;
    }
  }, []);

  useEffect(() => {
    if (!me) return setModels(false);
    void fetchModels().then(setModels);
  }, [me, fetchModels]);

  // 重新检测：真实重新读取插件、登录、模型三方面状态；结果出来后逐项依次显示（每项约 0.4 秒），
  // 让用户看到检测在进行。系统开启“减少动态效果”时不等待，直接显示结果。
  const [checking, setChecking] = useState(false);
  const [revealed, setRevealed] = useState(4);
  const [checked, setChecked] = useState(false);
  const recheck = async () => {
    if (checking) return;
    setChecking(true);
    setChecked(false);
    setRevealed(0);
    const [status, m, l] = await Promise.all([getExtensionStatus(), reload(), fetchLatest()]);
    const hasModels = m ? await fetchModels() : false;
    setExt(status);
    setLatest(l);
    setModels(hasModels);
    const step = matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 400;
    for (let i = 1; i <= 4; i++) {
      await new Promise((r) => setTimeout(r, step));
      setRevealed(i);
    }
    setChecking(false);
    setChecked(true);
  };

  // 网站已登录而插件未登录：自动让插件跟随登录（只尝试一次，失败时保留“登录”按钮）
  const synced = useRef(false);
  useEffect(() => {
    if (!me || me.must_change_password || needsTerms(me) || !ext || ext.loggedIn || synced.current) return; // 没改密码（F18.2）、没同意注册协议时（F04.8）不让插件跟随登录
    synced.current = true;
    void syncExtensionLogin().then((ok) => {
      if (ok) void detect();
    });
  }, [me, ext, detect]);

  const loginAction = async () => {
    if (!me || me.must_change_password || needsTerms(me)) return nav('/login?next=/install'); // 没改密码 / 没同意协议：登录页先显示对应页面，完成后回到这里
    if (await syncExtensionLogin()) await detect();
  };

  // 插件安装完成后打开本页并定位到下一步（需求 3.1）
  useEffect(() => {
    if (params.get('installed') === '1') cardRef.current?.scrollIntoView({ block: 'start' });
  }, [params]);

  const storeListed = !!latest?.store_listed;
  const activeTab = storeListed ? tab : 'download';
  const inst = !!ext;
  const via = ext?.installType === 'development' ? 'download' : 'store';
  const outdated = inst && via === 'download' && !!latest && versionLess(ext!.version, latest.version);
  // 本机已重新构建、浏览器里还是旧插件（F16.5，只在开发时出现）；没有编号的是发布包，不提示（M4.9 用户选 A）
  const devStale = inst && ext!.installType === 'development' && !!latest?.dev_build && !!ext!.build && ext!.build !== latest.dev_build;
  const loggedIn = ext ? ext.loggedIn : !!me;

  const row = (index: number, ok: boolean, label: ReactNode, action?: ReactNode) =>
    checking && index >= revealed ? (
      <li className="checking">
        <span className="check" />
        <span className="label">{t('install.status.checking')}</span>
      </li>
    ) : (
      <li className={ok ? 'done' : ''}>
        <span className="check">{ok && <Icon name="check" />}</span>
        <span className="label">{label}</span>
        {!ok && action}
      </li>
    );

  const copy = async () => {
    try {
      await navigator.clipboard.writeText('chrome://extensions');
      toast(t('install.dl.copied'));
    } catch {
      toast(t('install.dl.copyFailed'));
    }
  };

  return (
    <PublicShell title={t('install.title')} legacy>
      {/* 改版（PLAN-008-v1）：标题移到星空标题区，正文只换外观 */}
      <PageHero title={t('install.title')} sub={t('install.lead')} />
      <div className="site-wrap legacy-body">
        <div className="install-page">
          {!supported && <Notice tone="warn">{t('install.unsupported')}</Notice>}

          <section className="install-status" aria-label={t('install.status.title')} ref={cardRef}>
            <div className="row between">
              <h2>{t('install.status.title')}</h2>
              <Button variant="small" disabled={checking} onClick={() => void recheck()}>
                {checking ? t('install.status.checking') : t('install.status.recheck')}
              </Button>
            </div>
            <p className="small muted" role="status" aria-live="polite">
              {checked && !checking ? t('install.status.checked') : ''}
            </p>
            <ul>
              {row(
                0,
                inst,
                inst ? (
                  <>
                    <span>{t('install.status.installed')}</span> · <span>{via === 'download' ? t('install.status.viaDownload') : t('install.status.viaStore')}</span> · <span>{t('install.status.version')}</span> <span className="tc">{ext!.version}</span>
                  </>
                ) : (
                  <span>{ext === undefined ? t('common.loading') : t('install.status.notDetected')}</span>
                ),
              )}
              {row(1, inst && ext!.pinned === true, <span>{inst && ext!.pinned === true ? t('install.status.pinned') : t('install.status.notPinned')}{inst && ext!.pinned === null ? ` · ${t('install.status.manualCheck')}` : ''}</span>)}
              {row(2, loggedIn, <span>{loggedIn ? t('install.status.loggedIn') : t('install.status.notLoggedIn')}</span>, (
                <Button variant="small" onClick={() => void loginAction()}>
                  {t('install.status.login')}
                </Button>
              ))}
              {row(3, models && loggedIn, <span>{models && loggedIn ? t('install.status.models') : t('install.status.noModels')}</span>, (
                <Button variant="small" onClick={() => nav(me ? '/settings/translation' : '/login?next=/settings/translation')}>
                  {t('install.status.goSettings')}
                </Button>
              ))}
            </ul>
            {outdated && (
              <Notice tone="warn">
                <b>{t('install.status.newVersion')}</b> <span className="tc">{latest!.version}</span> · <span>{t('install.status.currentVersion')}</span> <span className="tc">{ext!.version}</span>{' '}
                <Button variant="small ghost" onClick={() => setFaqOpen('update')}>
                  {t('install.status.viewUpdate')}
                </Button>
              </Notice>
            )}
            {devStale && (
              <Notice tone="warn">
                <b>{t('install.status.devStale')}</b> <span>{t('install.status.devStaleBody')}</span>{' '}
                <Button variant="small ghost" onClick={() => void copy()}>
                  {t('install.dl.copy')}
                </Button>
              </Notice>
            )}
            {inst && ext!.pinned && loggedIn && models && (
              <div className="install-ready">
                <span>{t('install.status.ready')}</span>
              </div>
            )}
          </section>

          <div className="method-tabs" role="tablist" aria-label={t('install.methods')}>
            {storeListed && (
              <button role="tab" aria-selected={activeTab === 'store'} className={activeTab === 'store' ? 'active' : ''} onClick={() => setTab('store')}>
                <b>{t('install.method.store')}</b>
                <small>{t('install.method.storeSub')}</small>
              </button>
            )}
            <button role="tab" aria-selected={activeTab === 'download'} className={activeTab === 'download' ? 'active' : ''} onClick={() => setTab('download')}>
              <b>{t('install.method.download')}</b>
              <small>{storeListed ? t('install.method.downloadSub') : t('install.method.downloadSubSoon')}</small>
            </button>
          </div>

          {activeTab === 'store' ? (
            <ol className="tutorial">
              <Step n={1} title={t('install.store.1.title')} body={t('install.store.1.body')} kind="store" latest={latest}>
                <Button variant="primary" disabled={!supported || !latest?.store_url} onClick={() => window.open(latest!.store_url!, '_blank', 'noopener')}>
                  {t('install.store.open')}
                </Button>
              </Step>
              <Step n={2} title={t('install.store.2.title')} body={t('install.store.2.body')} kind="confirm" latest={latest}>
                <ul className="perm-list">
                  <li><b>{t('install.perm.sites')}</b><span>{t('install.perm.sitesBody')}</span></li>
                </ul>
              </Step>
              <Step n={3} title={t('install.store.3.title')} body={t('install.store.3.body')} kind="pin" latest={latest} />
              <Step n={4} title={t('install.store.4.title')} body={t('install.store.4.body')} kind="login" latest={latest} />
              <Step n={5} title={t('install.store.5.title')} body={t('install.store.5.body')} kind="models" latest={latest} />
              <Step n={6} title={t('install.store.6.title')} body={t('install.store.6.body')} kind="translate" latest={latest} />
            </ol>
          ) : (
            <>
              <ol className="tutorial">
                <Step n={1} title={t('install.dl.1.title')} body={t('install.dl.1.body')} kind="download" latest={latest} shot>
                  {latest?.download_url ? (
                    <a className="btn primary" href={supported ? downloadHref() : undefined} aria-disabled={!supported} download>
                      {t('install.dl.button')}
                    </a>
                  ) : (
                    <Button variant="primary" disabled>
                      {t('install.dl.unavailable')}
                    </Button>
                  )}
                  <dl className="dl-meta">
                    <dt>{t('install.dl.version')}</dt>
                    <dd className="tc">{latest?.version ?? '—'}</dd>
                    <dt>{t('install.dl.date')}</dt>
                    <dd className="tc">{latest?.date ?? '—'}</dd>
                    <dt>{t('install.dl.size')}</dt>
                    <dd className="tc">{formatSize(latest?.size_bytes)}</dd>
                    <dt>{t('install.dl.sha')}</dt>
                    <dd className="tc" translate="no">
                      <span className="sha">{latest?.sha256 ?? '—'}</span>
                    </dd>
                  </dl>
                </Step>
                <Step n={2} title={t('install.dl.2.title')} body={t('install.dl.2.body')} kind="unzip" latest={latest} />
                <Step n={3} title={t('install.dl.3.title')} body={t('install.dl.3.body')} kind="extensions" latest={latest} shot>
                  <div className="copy-row">
                    <code className="tc" translate="no">chrome://extensions</code>
                    <Button variant="small" onClick={() => void copy()}>
                      {t('install.dl.copy')}
                    </Button>
                  </div>
                </Step>
                <Step n={4} title={t('install.dl.4.title')} body={t('install.dl.4.body')} kind="devmode" latest={latest} shot />
                <Step n={5} title={t('install.dl.5.title')} body={t('install.dl.5.body')} kind="load" latest={latest} shot />
                <Step n={6} title={t('install.dl.6.title')} body={t('install.dl.6.body')} kind="pin" latest={latest} shot />
              </ol>
              <section className="dl-notes">
                <h2>{t('install.notes.title')}</h2>
                <ul>
                  <li>{t('install.notes.1')}</li>
                  <li>{t('install.notes.2')}</li>
                  <li>{t('install.notes.3')}</li>
                  <li>{t('install.notes.4')}</li>
                </ul>
              </section>
            </>
          )}

          <section className="install-faq">
            <h2>{t('install.faq.title')}</h2>
            {FAQ.map((id) => (
              <details key={id} id={`faq-${id}`} open={faqOpen === id} onToggle={(e) => (e.currentTarget.open ? setFaqOpen(id) : faqOpen === id && setFaqOpen(null))}>
                <summary>{t(`install.faq.${id}.q`)}</summary>
                <p>{t(`install.faq.${id}.a`)}</p>
              </details>
            ))}
          </section>
          <p className="install-disclaimer">{t(activeTab === 'download' ? 'illo.disclaimerShots' : 'illo.disclaimer')}</p>
        </div>
      </div>
    </PublicShell>
  );
}
