import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, Navigate, useNavigate } from 'react-router-dom';
import { ApiError, type Schemas } from '@vco/contracts';
import { languageName, type UiLang } from '@vco/i18n';
import { Badge, Button, CoverageBar, Icon, Modal, useI18n } from '@vco/ui';
import { api, useSession } from '../app';
import { AppShell } from '../layout';
import { DeleteDialog } from '../Delete';
import { ExportDialog } from '../Export';
import { canOpenShare, shareNote, ShareDialog } from '../Share';
import { langSummary, pctText, versionLabel } from '../grouping';
import { ContinueDialog, isBlocked, JobNotice } from '../jobs';

type Entry = Schemas['LibraryEntry'];
type Group = Schemas['LibraryGroup'];
type LibraryOut = Schemas['LibraryOut'];
type LastWatched = Schemas['LastWatched'];
type Tab = 'all' | 'shared_by_me' | 'shared_with_me';
const PAGE = 6;
export const PLATFORM: Record<string, string> = { youtube: 'YouTube', x: 'X' };

export function fmtTime(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const p = (n: number) => String(n).padStart(2, '0');
  return h ? `${h}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}` : `${p(Math.floor(s / 60))}:${p(s % 60)}`;
}

export function dateText(lang: UiLang, iso: string): string {
  const d = new Date(iso);
  if (lang === 'en') return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(d);
  return lang === 'zh' ? `${d.getMonth() + 1} 月 ${d.getDate()} 日` : `${d.getMonth() + 1}月${d.getDate()}日`;
}

/** 回原站：F09.1 回看链接，插件识别后加载这份字幕并跳到该时间 */
export function replayUrl(canonicalUrl: string, versionId: string, ms: number): string {
  return `${canonicalUrl.split('#')[0]}#vco=${versionId}&vco_t=${Math.floor(ms / 1000)}`;
}

export function covText(t: ReturnType<typeof useI18n>['t'], c: Entry['coverage']): string {
  switch (c.label) {
    case 'complete':
      return t('cov.complete');
    case 'percent':
      return t('cov.pct', { pct: c.percent ?? 0, a: fmtTime(c.processed_ms), b: fmtTime(c.total_ms ?? 0) });
    case 'processed_only':
      return t('cov.unknown', { a: fmtTime(c.processed_ms) });
    case 'untranslated':
      return t('cov.failedOnly', { k: c.untranslated_cues });
    case 'stopped':
      return t('cov.stopped', { k: c.untranslated_cues });
    case 'translating':
      return t('cov.translating', { m: c.total_cues - c.untranslated_cues, n: c.total_cues });
  }
}

function Highlight({ text, q }: { text: string; q: string }) {
  const i = q ? text.toLowerCase().indexOf(q.toLowerCase()) : -1;
  if (i < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, i)}
      <mark>{text.slice(i, i + q.length)}</mark>
      {text.slice(i + q.length)}
    </>
  );
}

/** 进度一行并排分块：每种目标语言一块，最多 3 块，其余“…还有 X 种”；只有一种时与原来相同（F10.6，原型 v10） */
function MultiCov({ vs }: { vs: Entry[] }) {
  const { t, lang } = useI18n();
  return (
    <div className="cov-multi" data-cov-multi>
      {vs.slice(0, 3).map((v) => {
        const label = `${versionLabel(t, lang, v, vs)} ${pctText(t, v, fmtTime)}`;
        return (
          <div className="cov-chip" key={v.id} data-chip={v.id}>
            <span className="cov-label" title={label}>
              {isBlocked(v) ? (
                <>
                  {versionLabel(t, lang, v, vs)} <b className="badge amber chip-badge">{pctText(t, v, fmtTime)}</b>
                </>
              ) : (
                label
              )}
            </span>
            <CoverageBar blocks={v.coverage.blocks} total={v.coverage.total_ms} label={label} />
          </div>
        );
      })}
      {vs.length > 3 ? (
        <span className="cov-more" data-cov-more>
          {t('grp.rest', { n: vs.length - 3 })}
        </span>
      ) : null}
    </div>
  );
}

/** 卡片“…”菜单（F10.3，原型 v10）：导出、在原站接着生成（F10.7，能接着生成时才有）作用于这张卡的主要那一份（Q1）；
 *  删除 / 移除（F10.5 Q1）作用于这个视频的全部 */
function CardMenu({ it, vs, onChanged }: { it: Entry; vs: Entry[]; onChanged: () => Promise<void> }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [continuing, setContinuing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [sharing, setSharing] = useState(false);
  const wasContinuing = useRef(false);
  const wasSharing = useRef(false);
  // 共享对话框关闭（取消、Esc、完成）：焦点回到“…”
  useEffect(() => {
    if (wasSharing.current && !sharing) btn.current?.focus();
    wasSharing.current = sharing;
  }, [sharing]);
  // 说明框关闭（取消、Esc、开始后）：焦点回到“…”（对话框移除之后）
  useEffect(() => {
    if (wasContinuing.current && !continuing) btn.current?.focus();
    wasContinuing.current = continuing;
  }, [continuing]);
  // 删除确认框取消（取消、Esc）：同样在对话框移除之后回到“…”；删除成功时卡片随后消失，焦点另放到页面主体
  const cancelledDelete = useRef(false);
  useEffect(() => {
    if (!deleting && cancelledDelete.current) {
      cancelledDelete.current = false;
      btn.current?.focus();
    }
  }, [deleting]);
  const box = useRef<HTMLSpanElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      btn.current?.focus();
    };
    const leave = (e: FocusEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    box.current?.querySelector<HTMLButtonElement>('.menu [role=menuitem]:not(:disabled)')?.focus();
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    document.addEventListener('focusin', leave);
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', esc);
      document.removeEventListener('focusin', leave);
    };
  }, [open]);
  return (
    <span ref={box} className="card-menu">
      <button ref={btn} className="icon-btn" aria-haspopup="menu" aria-expanded={open} aria-label={t('lib.more', { title: it.title })} onClick={() => setOpen((x) => !x)} data-menu={it.id}>
        <Icon name="more" />
      </button>
      {open ? (
        <div className="menu" role="menu">
          <button
            role="menuitem"
            disabled={!it.exportable}
            onClick={() => {
              setOpen(false);
              setExporting(true);
            }}
            data-menu-export
          >
            <Icon name="download" />
            {t('act.export')}
          </button>
          {it.continue_at_ms != null ? (
            <button
              role="menuitem"
              onClick={() => {
                setOpen(false);
                setContinuing(true);
              }}
              data-menu-continue
            >
              <Icon name="play" />
              {t('task.continue')}
            </button>
          ) : null}
          {it.origin === 'mine' ? (
            <>
              <button
                role="menuitem"
                disabled={!canOpenShare(it)}
                onClick={() => {
                  setOpen(false);
                  setSharing(true);
                }}
                data-menu-share
              >
                <Icon name="share" />
                {it.sharing_enabled ? t('act.manageShare') : t('act.share')}
              </button>
              {shareNote(t, it) ? (
                <p className="menu-note" data-menu-share-note>
                  {shareNote(t, it)}
                </p>
              ) : null}
            </>
          ) : null}
          <button
            role="menuitem"
            onClick={() => {
              setOpen(false);
              setDeleting(true);
            }}
            data-menu-delete
          >
            <Icon name="trash" />
            {vs.every((v) => v.origin === 'shared') ? t('act.remove') : t('act.delete')}
          </button>
        </div>
      ) : null}
      {deleting ? (
        <DeleteDialog
          item={it}
          videoId={it.video.id}
          versions={vs}
          onClose={() => {
            cancelledDelete.current = true;
            setDeleting(false);
          }}
          onDone={() => {
            setDeleting(false);
            document.getElementById('main')?.focus({ preventScroll: true }); // 卡片随后消失：焦点放到页面主体
            void onChanged();
          }}
        />
      ) : null}
      {exporting ? <ExportDialog item={it} versions={vs} open onClose={() => setExporting(false)} /> : null}
      {sharing ? (
        <ShareDialog
          item={it}
          onClose={() => setSharing(false)}
          onDone={() => {
            setSharing(false);
            void onChanged();
          }}
          onGone={() => {
            setSharing(false);
            void onChanged();
          }}
        />
      ) : null}
      {continuing ? (
        <ContinueDialog
          v={it}
          open
          replayUrl={replayUrl}
          onClose={() => setContinuing(false)}
        />
      ) : null}
    </span>
  );
}

/** 一张卡 = 一个视频（F10.6）：第一份（最完整的，或筛选的那种语言）用于第一句、点开与“在原站打开” */
function Card({ g, q, onChanged }: { g: Group; q: string; onChanged: () => Promise<void> }) {
  const { t, lang } = useI18n();
  const vs = g.versions;
  const it = vs[0];
  const c = it.coverage;
  const first = it.first_cue;
  const hv = q ? vs.find((v) => v.hit) : undefined;
  const hitText = hv?.hit ? (q && hv.hit.target_text.toLowerCase().includes(q.toLowerCase()) ? hv.hit.target_text : hv.hit.source_text) : '';
  const status = vs.some((v) => v.origin === 'mine' && v.sharing_enabled) ? t('lib.sharedOn') : vs.every((v) => v.origin === 'shared') ? t('lib.fromShared') : t('lib.private');
  const domain = new Set(vs.map((v) => `${v.domain.id}|${v.domain.custom_text ?? ''}`)).size > 1 ? t('grp.domains') : it.domain.id === 'custom' ? (it.domain.custom_text ?? '') : t(`domain.${it.domain.id}`);
  return (
    <article className="card" data-item={it.id}>
      <Link className="card-open" to={`/library/${it.id}`} aria-label={t('lib.open', { title: it.title })}>
        <div className="thumb">
          {it.cover_url ? <img className="art" src={it.cover_url} alt="" style={{ objectFit: 'cover' }} /> : <div className="art" style={{ background: 'var(--ink)' }} />}
          <span className="platform">{PLATFORM[it.video.platform] ?? it.video.platform}</span>
          {it.duration_ms ? <span className="duration">{fmtTime(it.duration_ms)}</span> : null}
        </div>
        <div className="card-body">
          <h3 translate="no">{it.title}</h3>
          <span className="author" translate="no">
            {it.author}
          </span>
          <p className="card-cue">
            {first ? (
              <>
                <span className="tc">{fmtTime(first.start_ms)}</span>
                <span translate="no">{first.target_text || first.source_text}</span>
              </>
            ) : (
              <span className="muted">{t('lib.noCueYet')}</span>
            )}
          </p>
          <div className="card-meta">
            <span data-langs>{langSummary(t, lang, vs)}</span>
            <span className="meta-domain">{domain}</span>
          </div>
          {vs.length > 1 ? (
            <MultiCov vs={vs} />
          ) : (
            <div className="cov" data-cov={it.id}>
              {isBlocked(it) ? (
                <>
                  <Badge tone="yellow">{t('job.blocked')}</Badge>
                  <CoverageBar blocks={c.blocks} total={c.total_ms} label={t('job.blocked')} />
                </>
              ) : c.complete ? (
                <Badge>{t('cov.complete')}</Badge>
              ) : (
                <>
                  <span className="cov-label">{covText(t, c)}</span>
                  <CoverageBar blocks={c.blocks} total={c.total_ms} label={covText(t, c)} />
                </>
              )}
            </div>
          )}
        </div>
      </Link>
      {hv?.hit && q ? (
        <Link className="card-hit" data-hit={hv.id} to={`/library/${hv.id}?cue=${encodeURIComponent(hv.hit.cue_id)}`}>
          <span className="tc">{fmtTime(hv.hit.start_ms)}</span>
          <span translate="no">
            <Highlight text={hitText} q={q} />
          </span>
        </Link>
      ) : null}
      {vs.filter(isBlocked).map((v) => (
        <JobNotice key={v.id} v={v} withLang={vs.length > 1} onChanged={onChanged} />
      ))}
      <div className="card-footer">
        <span>
          {status} · {dateText(lang, g.created_at)}
        </span>
        <span className="card-actions">
          <a className="icon-btn card-source" href={replayUrl(it.video.canonical_url, it.subtitle_version_id, 0)} target="_blank" rel="noopener" aria-label={t('lib.openSource', { p: PLATFORM[it.video.platform] ?? '' })}>
            <Icon name="external" />
          </a>
          <CardMenu it={it} vs={vs} onChanged={onChanged} />
        </span>
      </div>
    </article>
  );
}

export default function Library() {
  const { t, lang } = useI18n();
  const { me, loading, reload } = useSession();
  const nav = useNavigate();
  const [tab, setTab] = useState<Tab>('all');
  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');
  const [platform, setPlatform] = useState('');
  const [target, setTarget] = useState('');
  const [comp, setComp] = useState('');
  const [list, setList] = useState(false);
  const [data, setData] = useState<LibraryOut | null>(null);
  const [failed, setFailed] = useState(false);
  const [more, setMore] = useState(false);
  const [last, setLast] = useState<LastWatched | null>(null);
  const [goOpen, setGoOpen] = useState(false);
  const seq = useRef(0);

  useEffect(() => {
    const h = window.setTimeout(() => setQuery(q.trim()), 300);
    return () => window.clearTimeout(h);
  }, [q]);

  const onAuth = useCallback(
    async (e: unknown) => {
      if (e instanceof ApiError && (e.code === 'auth.required' || e.code === 'auth.session_expired')) {
        await reload();
        nav(`/login?next=${encodeURIComponent('/library')}`, { replace: true });
        return true;
      }
      return false;
    },
    [nav, reload],
  );

  const params = useCallback(
    (cursor?: string) => {
      const p = new URLSearchParams({ tab, limit: String(PAGE) });
      if (query) p.set('q', query);
      if (platform) p.set('platform', platform);
      if (target) p.set('target_language', target);
      if (comp) p.set('completeness', comp);
      if (cursor) p.set('cursor', cursor);
      return p.toString();
    },
    [tab, query, platform, target, comp],
  );

  const load = useCallback(async () => {
    const my = ++seq.current;
    setFailed(false);
    try {
      const body = await api.get(`/library?${params()}`);
      if (my === seq.current) setData(body);
    } catch (e) {
      if (!(await onAuth(e)) && my === seq.current) setFailed(true);
    }
  }, [params, onAuth]);

  useEffect(() => {
    if (me) void load();
  }, [me, load]);

  useEffect(() => {
    if (!me) return;
    api.get('/me/last-watched').then(
      (r) => setLast(r.last_watched),
      () => setLast(null),
    );
  }, [me]);

  const loadMore = async () => {
    if (!data?.next_cursor) return;
    const my = seq.current; // 期间换了分类、筛选或搜索：丢弃这次结果（独立审查低 3）
    setMore(true);
    try {
      const body = await api.get(`/library?${params(data.next_cursor)}`);
      if (my !== seq.current) return;
      setData((prev) => (prev ? { ...body, items: [...prev.items, ...body.items.filter((x) => !prev.items.some((y) => y.video_id === x.video_id))] } : body));
    } catch (e) {
      if (!(await onAuth(e)) && my === seq.current) setFailed(true);
    } finally {
      setMore(false);
    }
  };

  const clear = () => {
    setQ('');
    setQuery('');
    setPlatform('');
    setTarget('');
    setComp('');
    setTab('all');
  };

  if (loading) return <AppShell title={t('nav.library')}>{null}</AppShell>;
  if (!me) return <Navigate to={`/login?next=${encodeURIComponent('/library')}`} replace />;

  const counts = data?.counts;
  const filtered = Boolean(query || platform || target || comp);
  const tabs: [Tab, string][] = [
    ['all', t('lib.tabAll')],
    ['shared_by_me', t('lib.tabMineShared')],
    ['shared_with_me', t('lib.tabSharedMe')],
  ];
  const lw = last?.library_item ? last : null;
  const goWatch = (
    <Button variant="primary" onClick={() => setGoOpen(true)}>
      <Icon name="external" />
      {t('lib.goWatch')}
    </Button>
  );

  let body: React.ReactNode;
  if (failed) {
    body = (
      <div className="empty" role="alert" data-empty="load-fail">
        <Icon name="refresh" />
        <h2>{t('lib.loadFail')}</h2>
        <p>{t('lib.loadFailNote')}</p>
        <Button variant="primary" onClick={() => void load()}>
          {t('common.retry')}
        </Button>
      </div>
    );
  } else if (!data) {
    body = <p className="muted">{t('common.loading')}</p>;
  } else if (counts && counts.all === 0) {
    body = (
      <div className="empty" data-empty="never">
        <Icon name="library" />
        <h2>{t('lib.emptyTitle')}</h2>
        <p>{t('lib.emptyNote')}</p>
        {goWatch}
      </div>
    );
  } else if (!data.items.length) {
    body =
      tab === 'shared_with_me' && !filtered ? (
        <div className="empty" data-empty="shared">
          <Icon name="library" />
          <h2>{t('lib.sharedEmpty')}</h2>
          <p>{t('lib.sharedEmptyNote')}</p>
        </div>
      ) : (
        <div className="empty" data-empty="filter">
          <Icon name="search" />
          <h2>{t('lib.noResult')}</h2>
          <p>{t('lib.noResultNote')}</p>
          <Button onClick={clear}>{t('lib.clear')}</Button>
        </div>
      );
  } else {
    body = (
      <>
        <div className={`cards${list ? ' list-mode' : ''}`}>
          {data.items.map((g) => (
            <Card key={g.video_id} g={g} q={query} onChanged={load} />
          ))}
        </div>
        <div className="pagination">
          <span>{t('lib.showing', { n: data.items.length, m: data.total })}</span>
          {data.next_cursor ? (
            <Button variant="small" disabled={more} onClick={() => void loadMore()} data-more>
              {t('lib.more2', { n: Math.max(0, data.total - data.items.length) })}
            </Button>
          ) : null}
        </div>
      </>
    );
  }

  return (
    <AppShell title={t('nav.library')}>
      <div className="page-head">
        <div>
          <h1>{t('nav.library')}</h1>
          <p>{t('lib.sub')}</p>
        </div>
        <div className="row wrap">{goWatch}</div>
      </div>
      {lw && counts && counts.all > 0 ? (
        <div className="resume" data-resume>
          <span className="small">{t('lib.resume')}</span>
          <b translate="no">{lw.library_item!.title}</b>
          <span className="tc">{fmtTime(lw.position_ms)}</span>
          <a className="btn small" href={replayUrl(lw.video.canonical_url, lw.library_item!.subtitle_version_id, lw.position_ms)} target="_blank" rel="noopener">
            <Icon name="play" />
            {t('lib.resumeBtn', { p: PLATFORM[lw.video.platform] ?? '' })}
          </a>
        </div>
      ) : null}
      {counts && counts.all > 0 ? (
        <>
          <div className="section-head">
            <h2>{t('lib.mine')}</h2>
          </div>
          <div className="tabs" role="tablist" aria-label={t('lib.tabsLabel')}>
            {tabs.map(([id, label]) => (
              <button key={id} className={`tab${tab === id ? ' active' : ''}`} role="tab" aria-selected={tab === id} data-tab={id} onClick={() => setTab(id)}>
                {label}
                <span>{counts[id]}</span>
              </button>
            ))}
          </div>
          <div className="filters">
            <label className="search">
              <Icon name="search" />
              <input id="q" type="search" aria-label={t('lib.search')} placeholder={t('lib.search')} value={q} maxLength={100} onChange={(e) => setQ(e.target.value)} />
            </label>
            <select id="f-platform" aria-label={t('lib.fPlatform')} value={platform} onChange={(e) => setPlatform(e.target.value)}>
              <option value="">{t('lib.allPlatforms')}</option>
              <option value="youtube">YouTube</option>
              <option value="x">X</option>
            </select>
            <select id="f-tgt" aria-label={t('lib.fLang')} value={target} onChange={(e) => setTarget(e.target.value)}>
              <option value="">{t('lib.allLangs')}</option>
              {data?.target_languages.map((l) => (
                <option key={l} value={l}>
                  {languageName(lang, l)}
                </option>
              ))}
            </select>
            <select id="f-comp" aria-label={t('lib.fComp')} value={comp} onChange={(e) => setComp(e.target.value)}>
              <option value="">{t('lib.compAll')}</option>
              <option value="complete">{t('lib.compComplete')}</option>
              <option value="partial">{t('lib.compPartial')}</option>
            </select>
            <div className="view-toggle">
              <button className={`icon-btn${list ? '' : ' on'}`} aria-pressed={!list} aria-label={t('lib.viewGrid')} onClick={() => setList(false)} data-view="grid">
                <Icon name="grid" />
              </button>
              <button className={`icon-btn${list ? ' on' : ''}`} aria-pressed={list} aria-label={t('lib.viewList')} onClick={() => setList(true)} data-view="list">
                <Icon name="list" />
              </button>
            </div>
          </div>
        </>
      ) : null}
      <div id="results">{body}</div>
      <Modal title={t('lib.goWatch')} open={goOpen} onClose={() => setGoOpen(false)} footer={<Button onClick={() => setGoOpen(false)}>{t('common.close')}</Button>}>
        <div className="site-choices">
          <a className="site-choice" href="https://www.youtube.com/" target="_blank" rel="noopener">
            <span className="site-choice-mark">Y</span>
            <div>
              <b>YouTube</b>
              <small>{t('lib.goYt')}</small>
            </div>
          </a>
          <a className="site-choice" href="https://x.com/" target="_blank" rel="noopener">
            <span className="site-choice-mark">X</span>
            <div>
              <b>X</b>
              <small>{t('lib.goX')}</small>
            </div>
          </a>
        </div>
      </Modal>
    </AppShell>
  );
}
