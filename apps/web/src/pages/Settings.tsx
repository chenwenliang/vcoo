import { useCallback, useEffect, useMemo, useState } from 'react';
import { Navigate, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ApiError, type ModelProfile, type ProfileInput } from '@vco/contracts';
import { errorText, languageName } from '@vco/i18n';
import { Badge, Button, ErrorText, LangSwitch, Modal, Notice, useI18n, useToast } from '@vco/ui';
import { api, useSession } from '../app';
import { notifyLogout, switchServer } from '../extension';
import { AppShell, PageHead } from '../layout';
import { EMPTY_CATALOG, choiceOf, choicesFor, defaultModel, endpointFor, hintText, isAutoEndpoint, modelsFor, protocolsFor, type Catalog } from '../modelOptions';

type Tab = 'translation' | 'asr' | 'preferences' | 'account' | 'backend';
const TABS: Tab[] = ['translation', 'asr', 'preferences', 'account', 'backend'];
/** 自建 WhisperX（PLAN-004-v3-ASR-WhisperX）：填完整识别地址，没有“模型”可选。 */
const SELF_HOSTED = 'whisperx';
const DOMAINS = ['general', 'finance', 'computing', 'gaming', 'technology', 'education', 'news', 'entertainment'];

function ModelForm({ purpose, profile, otherModel, catalog, onChange }: { purpose: 'translation' | 'asr'; profile: ModelProfile | undefined; otherModel?: string; catalog: Catalog; onChange: (p: ModelProfile | undefined) => void }) {
  const { t, lang } = useI18n();
  const toast = useToast();
  // 服务类型、模型、默认选中、自动填的地址都来自后台清单（F18.4）
  const firstProtocol = catalog.protocols[purpose]?.[0] ?? '';
  const [protocol, setProtocol] = useState<string>(profile?.protocol ?? firstProtocol);
  const listFor = (proto: string) => modelsFor(catalog, purpose, proto);
  const defaultFor = (proto: string) => defaultModel(catalog, purpose, proto);
  const initialModel = profile?.model ?? defaultFor(profile?.protocol ?? firstProtocol);
  const [model, setModel] = useState(initialModel);
  // 选了“其他模型…”或已保存的名称不在清单中（含后台已停用的）：显示输入框手填
  const [customModel, setCustomModel] = useState(!initialModel || !listFor(profile?.protocol ?? firstProtocol).includes(initialModel));
  const [endpoint, setEndpoint] = useState(profile?.endpoint ?? endpointFor(catalog, purpose, firstProtocol, initialModel));
  const [key, setKey] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [testOpen, setTestOpen] = useState(false);
  const [delOpen, setDelOpen] = useState(false);
  const [result, setResult] = useState<{ tone: '' | 'warn'; text: string } | null>(null);

  useEffect(() => {
    setProtocol(profile?.protocol ?? firstProtocol);
    const m = profile?.model ?? defaultFor(profile?.protocol ?? firstProtocol);
    setModel(m);
    setCustomModel(!m || !listFor(profile?.protocol ?? firstProtocol).includes(m));
    setEndpoint(profile?.endpoint ?? endpointFor(catalog, purpose, firstProtocol, m));
  }, [profile?.id, profile?.protocol, profile?.model, profile?.endpoint]);

  // 地址为空或仍是某个协议的官方地址时，随协议切换；用户自己填的地址保持不变
  const changeProtocol = (next: string) => {
    setProtocol(next);
    if (isAutoEndpoint(catalog, endpoint)) setEndpoint(catalog.endpoints[next] ?? '');
    if (next === SELF_HOSTED || protocol === SELF_HOSTED) {
      // 自建 WhisperX 没有模型可选：固定名称；切回其他类型时换成该类型的默认模型
      // 没有默认模型的类型（以前保存过的 Gemini 原生 / Anthropic 原生识别配置）：改为手填
      const m = defaultFor(next);
      setModel(m);
      setCustomModel(!m);
      return;
    }
    // 从常用列表选的模型随协议换成新协议的常用模型；手填的名称保持不变
    if (!customModel) {
      const first = defaultFor(next);
      if (first) setModel(first);
      else {
        setModel('');
        setCustomModel(true);
      }
    }
  };

  // 以前已保存、现已不列出的服务类型（如 Gemini 原生识别）：照常显示，可以改成别的
  const protocols = protocolsFor(catalog, purpose, profile?.protocol);
  const choice = customModel ? undefined : choiceOf(catalog, purpose, protocol, model);
  const tagText = (tag: string | null | undefined) => (tag ? t(`settings.modelTag.${tag}`) : '');

  const dirty = !profile || key !== '' || protocol !== profile.protocol || model !== profile.model || endpoint !== profile.endpoint;

  const save = async (): Promise<ModelProfile | null> => {
    setError('');
    // 翻译服务与语音识别的模型名称不能相同（后台同样检查）
    if (otherModel && otherModel.trim().toLowerCase() === model.trim().toLowerCase()) {
      setError(errorText(lang, 'profile.model_duplicate'));
      return null;
    }
    setBusy(true);
    try {
      const p = await api.post('/model-profiles', { purpose, protocol: protocol as ProfileInput['protocol'], endpoint, model, ...(key ? { api_key: key } : {}) }); // 服务类型来自后端给的选项列表（普通字符串）
      setKey('');
      setResult(null);
      onChange(p);
      return p;
    } catch (e) {
      setError(errorText(lang, (e as ApiError).code));
      return null;
    } finally {
      setBusy(false);
    }
  };

  const runTest = async () => {
    setTestOpen(false);
    setResult(null);
    const p = dirty ? await save() : profile!;
    if (!p) return;
    setBusy(true);
    try {
      const r = await api.post(`/model-profiles/${p.id}/test`);
      onChange(r);
      if (r.test_error_code) setResult({ tone: 'warn', text: errorText(lang, r.test_error_code) });
      else if (r.usable) setResult({ tone: '', text: t('settings.test.passed') });
      else if (r.capabilities.asr_timestamps === 'unknown') setResult({ tone: 'warn', text: t('settings.test.asrUnknown') });
      else setResult({ tone: 'warn', text: t('settings.test.asrUnsupported') });
    } catch (e) {
      setResult({ tone: 'warn', text: errorText(lang, (e as ApiError).code) });
    } finally {
      setBusy(false);
    }
  };

  const deleteKey = async () => {
    setDelOpen(false);
    setError('');
    setResult(null);
    try {
      onChange(await api.del(`/model-profiles/${profile!.id}/key`));
      toast(t('settings.keyDeleted'));
    } catch (e) {
      setError(errorText(lang, (e as ApiError).code));
    }
  };

  const badge = !profile ? null : profile.usable ? (
    <Badge tone="yellow">{t('settings.badge.verified')}</Badge>
  ) : profile.test_status === 'failed' ? (
    <Badge>{t('settings.badge.failed')}</Badge>
  ) : profile.test_status === 'passed' ? (
    <Badge>{t('settings.badge.notUsable')}</Badge>
  ) : (
    <Badge>{t('settings.badge.unverified')}</Badge>
  );

  return (
    <>
      <div className="panel">
        <div className="panel-head">
          <div>
            <h2>{t(`settings.tab.${purpose}`)}</h2>
            <p className="small muted" style={{ marginTop: 8 }}>
              {t(`settings.${purpose}.desc`)}
            </p>
          </div>
          {badge}
        </div>
        {catalog.failed && (
          <Notice tone="warn" role="alert">
            {t('settings.modelListFailed')}
          </Notice>
        )}
        <form
          id="model-form"
          onSubmit={async (e) => {
            e.preventDefault();
            const saved = await save();
            // 测试结论仍有效（没改模型、地址、协议或密钥）时不提示“尚未测试”
            if (saved) toast(saved.test_status === 'untested' ? t('settings.saved') : t('settings.savedOnly'));
          }}
        >
          <div className="form-grid">
            <label className="field">
              {t('settings.protocol')}
              <select id="provider" value={protocol} onChange={(e) => changeProtocol(e.target.value)}>
                {protocols.map((p) => (
                  <option key={p} value={p}>
                    {t(`settings.protocol.${p}`)}
                  </option>
                ))}
              </select>
            </label>
            {protocol !== SELF_HOSTED && (<label className="field">
              {t('settings.model')}
              <select
                id="model-choice"
                value={customModel ? '__other' : model}
                onChange={(e) => {
                  if (e.target.value === '__other') {
                    setCustomModel(true);
                    setModel('');
                  } else {
                    setCustomModel(false);
                    setModel(e.target.value);
                    // 地址仍是自动填入的默认值时，跟随所选模型（第三方模型用其服务地址，其余用协议官方地址）
                    if (isAutoEndpoint(catalog, endpoint)) setEndpoint(endpointFor(catalog, purpose, protocol, e.target.value));
                  }
                }}
                translate="no"
              >
                {choicesFor(catalog, purpose, protocol).map((c) => (
                  <option key={c.model} value={c.model}>
                    {c.tag ? `${c.model} · ${tagText(c.tag)}` : c.model}
                  </option>
                ))}
                <option value="__other">{t('settings.modelOther')}</option>
              </select>
              {hintText(choice, lang) && (
                <small>
                  {choice?.tag === 'recommended' && <><Badge tone="yellow">{tagText('recommended')}</Badge> </>}
                  {hintText(choice, lang)}
                </small>
              )}
              {customModel && <input id="model" aria-label={t('settings.model')} value={model} required placeholder={t('settings.modelPlaceholder')} onChange={(e) => setModel(e.target.value)} translate="no" />}
              {customModel && purpose === 'asr' && <small>{t('settings.modelHint.other')}</small>}
            </label>)}
          </div>
          <label className="field">
            {t('settings.endpoint')}
            <input id="endpoint" type="url" value={endpoint} required placeholder={protocol === SELF_HOSTED ? 'https://example.com/asr' : 'https://api.example.com/v1'} onChange={(e) => setEndpoint(e.target.value)} translate="no" />
            <small>
              {protocol === SELF_HOSTED ? (
                <>
                  {t('settings.whisperxHint')}{' '}
                  {/* 自建服务要按什么格式收发（ISS-126，PROTO-001-v23 S1）：新标签页打开说明页 */}
                  <a className="link" id="wx-format" href="/help/self-hosted-asr" target="_blank" rel="noopener">
                    {t('settings.whisperxFormat')}
                  </a>
                </>
              ) : (
                t('settings.endpointHint')
              )}
            </small>
          </label>
          <label className="field">
            {t('settings.key')}
            <input id="key" type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} placeholder={profile?.key_mask ? t('settings.keySaved', { mask: profile.key_mask }) : t('settings.keyNew')} />
            <small>{t('settings.keyHint')}</small>
          </label>
          <Notice>{t('settings.saveNotice')}</Notice>
          {result && (
            <Notice tone={result.tone} role="status">
              {result.text}
            </Notice>
          )}
          {profile?.tested_at && <p className="small muted">{t('settings.test.lastTested', { time: new Date(profile.tested_at).toLocaleString() })}</p>}
          <ErrorText>{error}</ErrorText>
          <div className="form-footer">
            {profile?.has_key && (
              <Button variant="danger" onClick={() => setDelOpen(true)} disabled={busy}>
                {t('settings.deleteKey')}
              </Button>
            )}
            <Button onClick={() => setTestOpen(true)} disabled={busy || !protocol || (!profile?.has_key && !key)}>
              {busy ? t('settings.test.running') : t('settings.test')}
            </Button>
            <Button type="submit" variant="primary" disabled={busy || !protocol}>
              {t('settings.save')}
            </Button>
          </div>
        </form>
      </div>
      <Notice tone={purpose === 'asr' ? 'warn' : ''}>{purpose === 'asr' ? t('settings.asrNotice') : t('settings.translationNotice')}</Notice>
      <Modal
        title={t('settings.test.title')}
        open={testOpen}
        onClose={() => setTestOpen(false)}
        footer={
          <>
            <Button onClick={() => setTestOpen(false)}>{t('common.cancel')}</Button>
            <Button variant="primary" onClick={() => void runTest()}>
              {t('settings.test.run')}
            </Button>
          </>
        }
      >
        <p>{t('settings.test.body')}</p>
      </Modal>
      <Modal
        title={t('settings.deleteKey')}
        open={delOpen}
        onClose={() => setDelOpen(false)}
        footer={
          <>
            <Button onClick={() => setDelOpen(false)}>{t('common.cancel')}</Button>
            <Button variant="primary danger" onClick={() => void deleteKey()}>
              {t('settings.deleteKey')}
            </Button>
          </>
        }
      >
        <p>{t('settings.deleteKey.confirm')}</p>
      </Modal>
    </>
  );
}

function PreferencesPanel() {
  const { t, lang } = useI18n();
  const toast = useToast();
  const { me, reload } = useSession();
  const prefs = me!.preferences;
  const [bilingual, setBilingual] = useState(!!prefs.default_bilingual);
  // 字幕缓冲（S2b）：不填视为开
  const [buffering, setBuffering] = useState(prefs.subtitle_buffering !== false);
  const [target, setTarget] = useState(prefs.default_target_language ?? '');
  const [domain, setDomain] = useState(prefs.default_domain ?? 'general');
  const [langs, setLangs] = useState<string[]>([]);
  // 列表之外的语言选“其他语言…”后手动输入语言代码
  const [other, setOther] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    api.get('/languages').then(
      (r) => {
        const tags = r.items.map((i) => i.tag);
        setLangs(tags);
        if (target && !tags.includes(target)) setOther(true);
      },
      () => undefined,
    );
    // 只在首次加载时判断已保存的值是否在列表内
  }, []);
  const save = async () => {
    setError('');
    try {
      await api.patch('/me/preferences', { default_bilingual: bilingual, subtitle_buffering: buffering, default_target_language: target.trim() || null, default_domain: domain });
      await reload();
      toast(t('settings.prefs.saved'));
    } catch (e) {
      setError(errorText(lang, (e as ApiError).code));
    }
  };
  return (
    <div className="panel">
      <h2>{t('settings.prefs.title')}</h2>
      <div className="setting-row">
        <div>
          <h3>{t('settings.prefs.uiLang')}</h3>
          <p>{t('settings.prefs.uiLangDesc')}</p>
        </div>
        <LangSwitch id="pref-lang" />
      </div>
      <div className="setting-row">
        <div>
          <h3>{t('settings.prefs.bilingual')}</h3>
          <p>{t('settings.prefs.bilingualDesc')}</p>
        </div>
        <input className="switch" type="checkbox" id="default-bilingual" aria-label={t('settings.prefs.bilingual')} checked={bilingual} onChange={(e) => setBilingual(e.target.checked)} />
      </div>
      <div className="setting-row">
        <div>
          <h3>{t('settings.prefs.buffering')}</h3>
          <p>{t('settings.prefs.bufferingDesc')}</p>
        </div>
        <input className="switch" type="checkbox" id="subtitle-buffering" aria-label={t('settings.prefs.buffering')} checked={buffering} onChange={(e) => setBuffering(e.target.checked)} />
      </div>
      <div className="form-grid" style={{ marginTop: 24 }}>
        <label className="field">
          {t('settings.prefs.target')}
          <select
            id="default-language"
            value={other ? '__other' : target}
            onChange={(e) => {
              if (e.target.value === '__other') {
                setOther(true);
                setTarget('');
              } else {
                setOther(false);
                setTarget(e.target.value);
              }
            }}
          >
            <option value="">{t('settings.prefs.targetNone')}</option>
            {langs.map((l) => (
              <option key={l} value={l}>
                {languageName(lang, l)} ({l})
              </option>
            ))}
            <option value="__other">{t('settings.prefs.targetOther')}</option>
          </select>
          {other && (
            <>
              <input id="default-language-custom" aria-label={t('settings.prefs.targetCustom')} value={target} onChange={(e) => setTarget(e.target.value)} placeholder="pt-BR" translate="no" />
              <small>{target ? languageName(lang, target) : t('settings.prefs.targetCustomHint')}</small>
            </>
          )}
        </label>
        <label className="field">
          {t('settings.prefs.domain')}
          <select id="default-domain" value={domain} onChange={(e) => setDomain(e.target.value)}>
            {DOMAINS.map((d) => (
              <option key={d} value={d}>
                {t(`domain.${d}`)}
              </option>
            ))}
          </select>
        </label>
      </div>
      <p className="small muted">{t('settings.prefs.overlayNote')}</p>
      <ErrorText>{error}</ErrorText>
      <div className="form-footer">
        <Button variant="primary" onClick={() => void save()}>
          {t('settings.prefs.save')}
        </Button>
      </div>
    </div>
  );
}

function AccountPanel() {
  const { t, lang } = useI18n();
  const toast = useToast();
  const { me, setMe } = useSession();
  const [params, setParams] = useSearchParams();
  const [error, setError] = useState(params.get('error') ? errorText(lang, params.get('error')!) : '');
  const [delOpen, setDelOpen] = useState(false);
  const google = me!.identities.find((i) => i.provider === 'google');

  useEffect(() => {
    if (params.get('linked') === '1') {
      toast(t('settings.account.linked'));
      setParams({}, { replace: true });
    }
  }, [params, setParams, t, toast]);

  const bind = async () => {
    setError('');
    try {
      const r = await api.post('/me/identities/google', { return_to: '/settings/account', ui_language: lang });
      window.location.href = r.redirect_url;
    } catch (e) {
      setError(errorText(lang, (e as ApiError).code));
    }
  };
  const unbind = async () => {
    setError('');
    try {
      setMe(await api.del(`/me/identities/${google!.id}`));
    } catch (e) {
      setError(errorText(lang, (e as ApiError).code));
    }
  };
  const logout = async () => {
    await api.post('/auth/logout').catch(() => undefined);
    await notifyLogout();
    // 整页回到首页：清除所有页面状态，也避免“已退出”先于跳转生效而被转到登录页
    window.location.assign('/');
  };
  const del = async () => {
    setDelOpen(false);
    try {
      await api.del('/me', { confirm: true });
      await notifyLogout();
      window.location.assign('/');
    } catch (e) {
      setError(errorText(lang, (e as ApiError).code));
    }
  };

  return (
    <div className="panel">
      <h2>{t('settings.account.title')}</h2>
      <div className="setting-row">
        <div className="row account-id">
          <span className="avatar">{(me!.email ?? '?').slice(0, 1).toUpperCase()}</span>
          <div>
            <h3 translate="no">{me!.email}</h3>
          </div>
        </div>
        <Badge tone="yellow">{t('settings.account.loggedIn')}</Badge>
      </div>
      <div className="setting-row">
        <div>
          <h3>{t('settings.account.google')}</h3>
          <p>{google ? t('settings.account.googleBound', { email: google.email ?? '' }) : t('settings.account.googleDesc')}</p>
        </div>
        {google ? (
          <Button variant="small" onClick={() => void unbind()}>
            {t('settings.account.unbind')}
          </Button>
        ) : (
          <Button variant="small" onClick={() => void bind()}>
            {t('settings.account.bind')}
          </Button>
        )}
      </div>
      <div className="setting-row">
        <div>
          <h3>{t('settings.account.sessions')}</h3>
          <p>{t('settings.account.sessionsDesc')}</p>
        </div>
        <Button variant="small" onClick={() => void logout()}>
          {t('settings.account.logout')}
        </Button>
      </div>
      <div className="setting-row">
        <div>
          <h3>{t('settings.account.delete')}</h3>
          <p>{t('settings.account.deleteDesc')}</p>
        </div>
        <Button variant="small danger" onClick={() => setDelOpen(true)}>
          {t('settings.account.delete')}
        </Button>
      </div>
      <ErrorText>{error}</ErrorText>
      <Modal
        title={t('settings.account.deleteConfirmTitle')}
        open={delOpen}
        onClose={() => setDelOpen(false)}
        footer={
          <>
            <Button onClick={() => setDelOpen(false)}>{t('common.cancel')}</Button>
            <Button variant="primary danger" onClick={() => void del()}>
              {t('settings.account.deleteConfirm')}
            </Button>
          </>
        }
      >
        <p>{t('settings.account.deleteConfirmBody')}</p>
        <p data-delete-public>{t('settings.account.deletePublic')}</p>
      </Modal>
    </div>
  );
}

function BackendPanel() {
  const { t } = useI18n();
  const toast = useToast();
  const [instance, setInstance] = useState<'official' | 'self'>('official');
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');
  const doSwitch = async () => {
    setError('');
    let target: string;
    if (instance === 'official') {
      target = window.location.origin;
    } else {
      try {
        const u = new URL(url.trim());
        if (u.protocol !== 'https:') throw new Error('https');
        target = u.origin;
      } catch {
        return setError(t('settings.backend.invalidUrl'));
      }
    }
    if (!(await switchServer(target))) return setError(t('settings.backend.noExtension'));
    toast(t('settings.backend.switched'));
    window.location.href = `${target}/login`;
  };
  return (
    <div className="panel">
      <h2>{t('settings.backend.title')}</h2>
      <p className="small muted" style={{ margin: '12px 0 24px' }}>
        {t('settings.backend.desc')}
      </p>
      <label className="field">
        {t('settings.backend.instance')}
        <select id="instance" value={instance} onChange={(e) => setInstance(e.target.value as 'official' | 'self')}>
          <option value="official">{t('settings.backend.official')}</option>
          <option value="self">{t('settings.backend.self')}</option>
        </select>
      </label>
      {instance === 'self' && (
        <label className="field">
          {t('settings.backend.url')}
          <input id="backend-url" type="url" placeholder="https://vco.example.com" value={url} onChange={(e) => setUrl(e.target.value)} translate="no" />
        </label>
      )}
      <Notice tone="warn">{t('settings.backend.warn')}</Notice>
      <ErrorText>{error}</ErrorText>
      <Button variant="primary" onClick={() => void doSwitch()}>
        {t('settings.backend.switch')}
      </Button>
    </div>
  );
}

export default function Settings() {
  const { t } = useI18n();
  const { me, loading } = useSession();
  const { tab: raw } = useParams();
  const nav = useNavigate();
  const tab: Tab = TABS.includes(raw as Tab) ? (raw as Tab) : 'translation';
  const [profiles, setProfiles] = useState<ModelProfile[]>([]);
  const [catalog, setCatalog] = useState<Catalog | null>(null);

  useEffect(() => {
    // 可选模型清单（F18.4）：每次打开设置页都读一次；读不出来（Q5）用空清单并提示刷新
    api.get('/model-options').then(setCatalog, () => setCatalog(EMPTY_CATALOG));
  }, []);

  const load = useCallback(async () => {
    setProfiles((await api.get('/model-profiles')).items);
  }, []);
  useEffect(() => {
    if (me) void load().catch(() => undefined);
  }, [me, load]);

  const byPurpose = useMemo(() => Object.fromEntries(profiles.map((p) => [p.purpose, p])), [profiles]);
  const update = (p: ModelProfile | undefined) => p && setProfiles((cur) => [...cur.filter((x) => x.purpose !== p.purpose), p]);

  if (loading) return null;
  if (!me) return <Navigate to={`/login?next=${encodeURIComponent(`/settings/${tab}`)}`} replace />;

  let content;
  if (tab === 'translation' || tab === 'asr') content = catalog ? <ModelForm key={tab} purpose={tab} profile={byPurpose[tab]} otherModel={byPurpose[tab === 'translation' ? 'asr' : 'translation']?.model} catalog={catalog} onChange={update} /> : null;
  else if (tab === 'preferences') content = <PreferencesPanel />;
  else if (tab === 'account') content = <AccountPanel />;
  else content = <BackendPanel />;

  return (
    <AppShell title={t('settings.title')}>
      <PageHead title={t('settings.title')} subtitle={t('settings.subtitle')} />
      <div className="settings-tabs" role="tablist" aria-label={t('settings.tabs')}>
        {TABS.map((id) => (
          <button key={id} role="tab" aria-selected={tab === id} className={tab === id ? 'active' : ''} onClick={() => nav(`/settings/${id}`)}>
            {t(`settings.tab.${id}`)}
          </button>
        ))}
      </div>
      <div className="two-col">
        <section>{content}</section>
        <aside className="panel aside-panel">
          <h3>{t('settings.aside.title')}</h3>
          <p className="small muted">{t('settings.aside.cost')}</p>
          <hr />
          <p className="small muted">{t('settings.aside.privacy')}</p>
        </aside>
      </div>
    </AppShell>
  );
}
