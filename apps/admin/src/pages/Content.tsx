/** A6 内容管理（PROTO-002-v3，PLAN-010-v1-F18.3；接口见 docs/reference/api-admin-ops.md 7.3）：一个视频一张卡片（可切列表）、“全部字幕”与“平台公共字幕”两个页签、
 *  视频详情、查看一份字幕（只读）、真正删除（单份；公共字幕页签可勾选多个视频一次删除）。不审核。 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import type { Schemas } from '@vco/contracts';
import { ApiError, errorKey, get, post, type AdminArgs, type AdminPath, type AdminResponse } from '../api';
import { useT } from '../i18n';
import { tzLabel } from '../rules';
import { Dialog, Icon, fmtTime, toast } from '../ui';

type Page = Schemas['ContentVideoPage'];
type Row = Schemas['ContentVideoRow'];
type Video = Schemas['ContentVideo'];
type Version = Schemas['ContentVersion'];
type Stats = Schemas['ContentPublicStats'];
type Lines = Schemas['ContentLines'];
type Kind = Version['kind'];
type Done = 'complete' | 'partial';

const PAGE = 15; // 与用户管理、操作记录相同
const SEARCH_WAIT_MS = 300;
const VIEW_KEY = 'vco_admin_content_view'; // 记住卡片 / 列表（只在这台浏览器）
const KINDS: Kind[] = ['private', 'shared', 'public'];

/** 列表的筛选在这次打开后台期间保留：从详情返回列表时不丢（原型同样）。 */
const kept: { tab: 'all' | 'public'; q: string; kind: '' | Kind; done: '' | Done; page: number } = { tab: 'all', q: '', kind: '', done: '', page: 1 };

function readView(): 'card' | 'list' {
  try {
    return localStorage.getItem(VIEW_KEY) === 'list' ? 'list' : 'card';
  } catch {
    return 'card';
  }
}
function saveView(v: 'card' | 'list') {
  try {
    localStorage.setItem(VIEW_KEY, v);
  } catch {
    /* 存不了就只在这次有效 */
  }
}

const day = (iso: string | null | undefined) => (iso ? fmtTime(iso).slice(0, 10) : '—');
const clock = (ms: number | null | undefined) => {
  if (ms == null) return '';
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600);
  const p = (n: number) => String(n).padStart(2, '0');
  return h ? `${h}:${p(Math.floor((s % 3600) / 60))}:${p(s % 60)}` : `${p(Math.floor(s / 60))}:${p(s % 60)}`;
};
const platName = (p: string) => (p === 'youtube' ? 'YouTube' : 'X');

function useLangPair() {
  const { t, lang } = useT();
  const code = (tag: string) => {
    if (tag === 'zh-Hans') return lang === 'zh' ? '简中' : 'ZH';
    if (tag === 'zh-Hant') return lang === 'zh' ? '繁中' : 'ZH-HANT';
    return tag.split('-')[0].toUpperCase();
  };
  return (v: Version) => {
    const src = v.source_language === 'und' ? v.detected_source_language : v.source_language;
    return `${src ? code(src) : t('content.auto')} → ${code(v.target_language)}`;
  };
}

/** 截图：用视频平台的封面地址；没有或读不出来时用深色占位，不出现破图。 */
function Thumb({ v, big }: { v: Video; big?: boolean }) {
  const { t } = useT();
  const [bad, setBad] = useState(false);
  const ok = !!v.cover_url && v.cover_url.startsWith('https://') && !bad;
  return (
    <div className={big ? 'thumb big' : 'thumb'} data-cover={ok ? 'img' : 'none'}>
      {ok ? <img className="art" src={v.cover_url!} alt={t('content.cover')} loading="lazy" referrerPolicy="no-referrer" style={{ objectFit: 'cover' }} onError={() => setBad(true)} /> : <div className="art" role="img" aria-label={t('content.noCover')} style={{ background: 'var(--ink)' }} />}
      <span className="platform">
        <b>{platName(v.platform)}</b>
      </span>
      {v.duration_ms ? <span className="duration">{clock(v.duration_ms)}</span> : null}
    </div>
  );
}

function DoneText({ complete }: { complete: boolean }) {
  const { t } = useT();
  return (
    <span className="nowrap">
      <span className={`dot ${complete ? 'on' : 'warn'}`} />
      {t(complete ? 'content.complete' : 'content.partial')}
    </span>
  );
}

function KindBadge({ k }: { k: Kind }) {
  const { t } = useT();
  return <span className={`badge${k === 'public' ? ' dark' : k === 'private' ? ' gray' : ''}`}>{t(`content.kind.${k}`)}</span>;
}

const titleOf = (v: Video) => v.title || v.id; // 没人留下过标题：显示视频编号（Plan 第三节；审查低-1）

export default function Content() {
  const { pathname } = useLocation();
  const rest = pathname.replace(/^\/+content\/?/, '');
  if (rest.startsWith('video/')) return <VideoPage key={rest} vid={decodeURIComponent(rest.slice(6))} />;
  if (rest) return <VersionPage key={rest} id={decodeURIComponent(rest)} />;
  return <ListPage />;
}

// ---------------- 删除 ----------------

type DelTarget = { ids: string[]; bulk: false; title: string; pair: string } | { ids: string[]; bulk: true; videos: number };

function DeleteDialog({ target, onClose, onDone }: { target: DelTarget; onClose: () => void; onDone: (r: Schemas['ContentDeleteOut'] | 'gone') => void }) {
  const { t } = useT();
  const [checked, setChecked] = useState(false);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const ck = useRef<HTMLInputElement>(null);
  useEffect(() => ck.current?.focus(), []);
  const [a, b] = (target.bulk ? '' : t('content.delBody')).split('{t}');
  return (
    <Dialog
      title={t(target.bulk ? 'content.bulkTitle' : 'content.delTitle')}
      ok={t('content.delOk')}
      busy={busy}
      okDisabled={!checked}
      error={err}
      onClose={onClose}
      onOk={async () => {
        if (!checked) return setErr(t('content.delNeedCheck'));
        setErr('');
        setBusy(true);
        try {
          onDone(await post('/content/delete', { ids: target.ids }));
        } catch (e) {
          if (e instanceof ApiError && e.code === 'not_found') onDone('gone');
          else setErr(t(errorKey(e)));
        } finally {
          setBusy(false);
        }
      }}
    >
      {target.bulk ? (
        <p>{t('content.bulkBody', { v: target.videos, n: target.ids.length })}</p>
      ) : (
        <p>
          {a}
          <b>{target.title}</b>
          {b.replace('{l}', target.pair)}
        </p>
      )}
      <ul className="conseq">
        <li>{t('content.delL1')}</li>
        {target.bulk ? null : <li>{t('content.delL2')}</li>}
        <li>{t('content.delL3')}</li>
      </ul>
      <label className="check-line" htmlFor="del-ck">
        <input type="checkbox" id="del-ck" ref={ck} checked={checked} onChange={(e) => setChecked(e.target.checked)} />
        {t('content.delCheck')}
      </label>
    </Dialog>
  );
}

function deletedToast(t: (k: string, v?: Record<string, string | number>) => string, r: Schemas['ContentDeleteOut'], bulk: boolean) {
  if (r.missing) return toast(t('content.delPartly', { n: r.deleted, m: r.missing }));
  toast(bulk ? t('content.bulkToast', { n: r.deleted }) : t('content.delToast'));
}

// ---------------- 列表 ----------------

function ListPage() {
  const { t, lang } = useT();
  const [params, setParams] = useSearchParams();
  const owner = params.get('owner') ?? '';
  // 从用户详情“查看他的字幕”进来：全部字幕页签、不带搜索（原型 filterOwner 同样）
  const [f, setF] = useState(() => (owner ? { ...kept, tab: 'all' as const, q: '', page: 1 } : { ...kept }));
  const [typed, setTyped] = useState(f.q);
  const [view, setView] = useState(readView);
  const [data, setData] = useState<Page | null>(null);
  const [stats, setStats] = useState<Stats | null>(null);
  const [err, setErr] = useState('');
  const [tick, setTick] = useState(0);
  const [sel, setSel] = useState<Map<string, string[]>>(new Map()); // 勾选的视频 → 当时看到的公共字幕编号
  const [del, setDel] = useState<DelTarget | null>(null);
  const pub = f.tab === 'public';

  useEffect(() => {
    Object.assign(kept, f);
  }, [f]);
  useEffect(() => {
    const h = setTimeout(() => setF((x) => (x.q === typed ? x : { ...x, q: typed, page: 1 })), SEARCH_WAIT_MS);
    return () => clearTimeout(h);
  }, [typed]);
  useEffect(() => {
    const q = new URLSearchParams({ tab: f.tab, page: String(f.page), page_size: String(PAGE) });
    if (f.q.trim()) q.set('q', f.q.trim());
    if (!pub && f.kind) q.set('kind', f.kind);
    if (f.done) q.set('done', f.done);
    if (owner) q.set('owner', owner);
    let live = true;
    Promise.all([get(`/content/videos?${q}`), pub ? get('/content/public-stats') : Promise.resolve(null)]).then(
      ([r, s]) => {
        if (!live) return;
        setData(r);
        setStats(s);
        setErr('');
      },
      (e) => live && setErr(t(errorKey(e))),
    );
    return () => {
      live = false;
    };
  }, [f, owner, pub, t, tick]);
  const reload = () => setTick((n) => n + 1);
  const num = (n: number) => n.toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US');
  const pages = data ? Math.max(1, Math.ceil(data.total / PAGE)) : 1;
  const setTab = (tab: 'all' | 'public') => {
    setSel(new Map());
    setF({ ...f, tab, page: 1 });
  };
  const pick = (r: Row, on: boolean) => {
    const m = new Map(sel);
    if (on) m.set(r.video.id, r.version_ids);
    else m.delete(r.video.id);
    setSel(m);
  };
  const selIds = [...sel.values()].flat();
  const meta = (r: Row) => (
    <>
      <span>{t(pub ? 'content.publicN' : 'content.versionsN', { n: r.versions })}</span>
      <span>
        <DoneText complete={r.complete} />
      </span>
      <span className="mono">{t(pub ? 'content.publicOn' : 'content.updatedOn', { d: day(pub ? r.public_at : r.updated_at) })}</span>
    </>
  );
  const Pick = ({ r, card }: { r: Row; card?: boolean }) => {
    const box = <input type="checkbox" id={card ? `pk-${r.video.id}` : undefined} data-pick={r.video.id} checked={sel.has(r.video.id)} onChange={(e) => pick(r, e.target.checked)} aria-label={card ? undefined : `${t('content.select')} ${titleOf(r.video)}`} />;
    return card ? (
      <label className="pick" htmlFor={`pk-${r.video.id}`}>
        {box}
        <span className="sr">
          {t('content.select')} {titleOf(r.video)}
        </span>
      </label>
    ) : (
      box
    );
  };
  const items = data?.items ?? [];

  return (
    <>
      <div className="page-head">
        <div>
          <h1>{t('nav.content')}</h1>
          <p>{t(pub ? 'content.pubLead' : 'content.lead')}</p>
        </div>
      </div>
      <nav className="tabs-row" aria-label={t('nav.content')}>
        {(['all', 'public'] as const).map((k) => (
          <a
            key={k}
            href="/content"
            data-ctab={k}
            aria-current={f.tab === k ? 'page' : undefined}
            onClick={(e) => {
              e.preventDefault();
              setTab(k);
            }}
          >
            {t(k === 'all' ? 'content.tabAll' : 'content.tabPublic')}
            {k === 'public' && stats ? <span className="mono small"> {stats.total}</span> : null}
          </a>
        ))}
      </nav>
      {pub && stats ? (
        <>
          <div className="tiles pub-stats">
            <div className="tile" data-stat="total">
              <span className="lbl">{t('content.pubTotal')}</span>
              <span className="val">
                {num(stats.total)}
                <small>{t('content.pubVideos', { n: num(stats.videos) })}</small>
              </span>
            </div>
            <div className="tile" data-stat="week">
              <span className="lbl">{t('content.pubWeek')}</span>
              <span className="val">{num(stats.week)}</span>
            </div>
            <div className="tile" data-stat="month">
              <span className="lbl">{t('content.pubMonth')}</span>
              <span className="val">{num(stats.month)}</span>
            </div>
            <div className="tile" data-stat="loads">
              <span className="lbl">{t('content.pubLoads')}</span>
              <span className="val">{num(stats.loads)}</span>
            </div>
          </div>
          <p className="small muted" style={{ margin: '-6px 0 12px' }}>
            {t('content.pubNote', { tz: tzLabel(stats.stats_timezone, lang) })} {stats.loads_since ? t('content.loadsSince', { d: stats.loads_since }) : t('content.loadsNone')}
          </p>
        </>
      ) : null}
      <div className="filter-row">
        <label className="search" htmlFor="c-q">
          <span className="sr">{t('content.search')}</span>
          <Icon name="search" />
          <input id="c-q" type="search" maxLength={100} placeholder={t('content.search')} value={typed} onChange={(e) => setTyped(e.target.value)} />
        </label>
        {pub ? null : (
          <label htmlFor="c-kind">
            {t('content.kind')}
            <select id="c-kind" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value as '' | Kind, page: 1 })}>
              <option value="">{t('common.all')}</option>
              {KINDS.map((k) => (
                <option key={k} value={k}>
                  {t(`content.kind.${k}`)}
                </option>
              ))}
            </select>
          </label>
        )}
        <label htmlFor="c-done">
          {t('content.colStatus')}
          <select id="c-done" value={f.done} onChange={(e) => setF({ ...f, done: e.target.value as '' | Done, page: 1 })}>
            <option value="">{t('common.all')}</option>
            {(['complete', 'partial'] as const).map((k) => (
              <option key={k} value={k}>
                {t(`content.${k}`)}
              </option>
            ))}
          </select>
        </label>
        {owner ? (
          <span className="badge" data-owner-filter>
            {t('content.owner', { o: '' })}
            <span translate="no">{data?.owner_email ?? owner}</span>{' '}
            <button
              type="button"
              className="icon-btn"
              id="c-owner-x"
              aria-label={t('content.ownerClear')}
              style={{ width: 20, height: 20 }}
              onClick={() => {
                params.delete('owner');
                setParams(params);
                setF({ ...f, page: 1 });
              }}
            >
              <Icon name="close" />
            </button>
          </span>
        ) : null}
        <span className="spacer" />
        <span className="seg-ctl" role="group" aria-label={t('content.viewMode')}>
          {(['card', 'list'] as const).map((v) => (
            <button
              key={v}
              type="button"
              data-cview={v}
              aria-pressed={view === v}
              onClick={() => {
                saveView(v);
                setView(v);
              }}
            >
              {t(v === 'card' ? 'content.viewCard' : 'content.viewList')}
            </button>
          ))}
        </span>
      </div>
      {err ? (
        <div className="notice error" role="alert">
          {err}{' '}
          <button type="button" className="btn small" onClick={reload}>
            {t('common.refresh')}
          </button>
        </div>
      ) : null}
      {pub && sel.size ? (
        <div className="bulk-bar" role="status">
          <b>{t('content.selected', { v: sel.size, n: selIds.length })}</b>
          <button
            type="button"
            className="btn small primary"
            id="bulk-del"
            onClick={() => (data && selIds.length > data.delete_max ? toast(t('content.tooMany', { n: data.delete_max })) : setDel({ ids: selIds, bulk: true, videos: sel.size }))}
          >
            {t('content.delSelected')}
          </button>
          <button type="button" className="btn small ghost" id="bulk-clear" onClick={() => setSel(new Map())}>
            {t('content.clearSel')}
          </button>
        </div>
      ) : null}
      {view === 'card' ? (
        <div className="cards admin-cards">
          {items.length ? (
            items.map((r) => (
              <article key={r.video.id} className={`card${sel.has(r.video.id) ? ' selected' : ''}`} data-video={r.video.id}>
                {pub ? <Pick r={r} card /> : null}
                <Link className="card-open" to={`/content/video/${encodeURIComponent(r.video.id)}`}>
                  <Thumb v={r.video} />
                  <div className="card-body">
                    <h3>{titleOf(r.video)}</h3>
                  </div>
                </Link>
                <div className="card-meta">{meta(r)}</div>
              </article>
            ))
          ) : (
            <div className="empty">
              <p>{data ? t('common.empty') : t('common.loading')}</p>
            </div>
          )}
        </div>
      ) : (
        <div className="table-wrap">
          <table className="data">
            <thead>
              <tr>
                {pub ? <th /> : null}
                <th>{t('content.colTitle')}</th>
                <th>{t('content.colVid')}</th>
                <th className="num">{t('content.colVersions')}</th>
                <th>{t('content.colStatus')}</th>
                <th>{t(pub ? 'content.publicAt' : 'content.colUpdated')}</th>
                <th className="num">{t('common.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {items.length ? (
                items.map((r) => (
                  <tr key={r.video.id} data-video={r.video.id}>
                    {pub ? (
                      <td>
                        <Pick r={r} />
                      </td>
                    ) : null}
                    <td>
                      <Link className="clip" to={`/content/video/${encodeURIComponent(r.video.id)}`}>
                        {titleOf(r.video)}
                      </Link>
                      <span className="small muted">{platName(r.video.platform)}</span>
                    </td>
                    <td className="mono nowrap">{r.video.id}</td>
                    <td className="num">{r.versions}</td>
                    <td>
                      <DoneText complete={r.complete} />
                    </td>
                    <td className="mono nowrap">{day(pub ? r.public_at : r.updated_at)}</td>
                    <td>
                      <div className="row-actions">
                        <Link className="btn small" to={`/content/video/${encodeURIComponent(r.video.id)}`}>
                          {t('content.view')}
                        </Link>
                      </div>
                    </td>
                  </tr>
                ))
              ) : (
                <tr>
                  <td colSpan={7} className="muted">
                    {data ? t('common.empty') : t('common.loading')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
      {data ? (
        <div className="table-foot">
          <span className="muted">{t('common.page', { p: f.page, n: pages, c: data.total })}</span>
          <span className="row">
            <button type="button" className="btn small" data-pg={f.page - 1} disabled={f.page <= 1} onClick={() => setF({ ...f, page: f.page - 1 })}>
              {t('common.prev')}
            </button>
            <button type="button" className="btn small" data-pg={f.page + 1} disabled={f.page >= pages} onClick={() => setF({ ...f, page: f.page + 1 })}>
              {t('common.next')}
            </button>
          </span>
        </div>
      ) : null}
      {del ? (
        <DeleteDialog
          target={del}
          onClose={() => setDel(null)}
          onDone={(r) => {
            setDel(null);
            setSel(new Map());
            reload();
            if (r === 'gone') toast(t('content.gone'));
            else deletedToast(t, r, true);
          }}
        />
      ) : null}
    </>
  );
}

// ---------------- 视频详情 ----------------

type Loaded<T> = { data: T | null; err: string; gone: boolean; reload: () => void };
// 调用处按接口清单核对路径与返回内容（重载声明只在类型里）；下面的实现只管收发
function useLoad<P extends AdminPath<'get'>>(path: P, ...known: AdminArgs<P, 'get', []>): Loaded<AdminResponse<P, 'get'>>;
function useLoad(path: string): Loaded<unknown> {
  const { t } = useT();
  const [data, setData] = useState<unknown>(null);
  const [err, setErr] = useState('');
  const [gone, setGone] = useState(false);
  const seq = useRef(0);
  const load = useCallback(async () => {
    const n = ++seq.current;
    try {
      const r = await (get as (p: string) => Promise<unknown>)(path);
      if (n === seq.current) {
        setData(r);
        setErr('');
      }
    } catch (e) {
      if (n !== seq.current) return;
      if (e instanceof ApiError && e.code === 'not_found') setGone(true);
      else setErr(t(errorKey(e)));
    }
  }, [path, t]);
  const loaded = useRef('');
  useEffect(() => {
    if (loaded.current === path) return; // 开发模式下效果会执行两次：查看一份字幕会留操作记录，同一地址只取一次
    loaded.current = path;
    void load();
  }, [load, path]);
  return { data, err, gone, reload: () => void load() };
}

function Back() {
  const { t } = useT();
  return (
    <nav className="breadcrumb">
      <Link to="/content">{t('content.backList')}</Link>
    </nav>
  );
}

function VideoPage({ vid }: { vid: string }) {
  const { t, lang } = useT();
  const nav = useNavigate();
  const pair = useLangPair();
  const [page, setPage] = useState(1);
  const { data, err, gone, reload } = useLoad(`/content/videos/${encodeURIComponent(vid)}?page=${page}&page_size=${PAGE}`);
  const [del, setDel] = useState<DelTarget | null>(null);
  useEffect(() => {
    if (gone) nav('/content', { replace: true }); // 这个视频已经没有字幕了
  }, [gone, nav]);
  useEffect(() => {
    if (data && !data.versions.length && page > 1) setPage(Math.max(1, Math.ceil(data.total / PAGE))); // 删掉这一页最后一份：回到最后一页
  }, [data, page]);
  const num = (n: number) => n.toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US');
  if (!data)
    return (
      <>
        <Back />
        {err ? <ErrorNotice err={err} reload={reload} /> : <p className="muted">{t('common.loading')}</p>}
      </>
    );
  const v = data.video;
  return (
    <>
      <Back />
      {err ? <ErrorNotice err={err} reload={reload} /> : null}
      <div className="video-head">
        <Thumb v={v} big />
        <div>
          <h1 style={{ fontSize: 24, marginBottom: 10 }}>{titleOf(v)}</h1>
          <dl className="kv" style={{ gridTemplateColumns: '110px 1fr' }}>
            <dt>{t('content.colVid')}</dt>
            <dd className="mono">{v.id}</dd>
            <dt>{t('content.platform')}</dt>
            <dd>
              {platName(v.platform)}
              {v.duration_ms ? ` · ${clock(v.duration_ms)}` : ''}
            </dd>
            <dt>{t('content.url')}</dt>
            <dd className="mono" style={{ overflowWrap: 'anywhere' }}>
              <a href={v.canonical_url} target="_blank" rel="noopener noreferrer">
                {v.canonical_url}
              </a>
            </dd>
            <dt>{t('content.colVersions')}</dt>
            <dd>{num(data.total)}</dd>
          </dl>
        </div>
      </div>
      <div className="table-wrap">
        <table className="data">
          <thead>
            <tr>
              <th>{t('content.colLang')}</th>
              <th>{t('content.colOwner')}</th>
              <th>{t('content.colKind')}</th>
              <th className="num">{t('content.colDone')}</th>
              <th className="num">{t('content.loaded')}</th>
              <th>{t('content.colUpdated')}</th>
              <th className="num">{t('common.actions')}</th>
            </tr>
          </thead>
          <tbody>
            {data.versions.map((s) => (
              <tr key={s.id} data-version={s.id}>
                <td className="nowrap">{pair(s)}</td>
                <td className="wrap-any" translate="no">
                  {s.owner_email ?? t('content.platformOwner')}
                </td>
                <td>
                  <KindBadge k={s.kind} />
                </td>
                <td className="num">{s.percent == null ? '—' : `${s.percent}%`}</td>
                <td className="num">{s.kind === 'private' ? '—' : num(s.loads)}</td>
                <td className="mono nowrap">{day(s.updated_at)}</td>
                <td>
                  <div className="row-actions">
                    <Link className="btn small" to={`/content/${encodeURIComponent(s.id)}`}>
                      {t('content.view')}
                    </Link>
                    <button type="button" className="btn small" data-del={s.id} onClick={() => setDel({ ids: [s.id], bulk: false, title: titleOf(v), pair: pair(s) })}>
                      {t('common.delete')}
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {data.total > PAGE ? (
        <div className="table-foot">
          <span className="muted">{t('common.page', { p: page, n: Math.ceil(data.total / PAGE), c: data.total })}</span>
          <span className="row">
            <button type="button" className="btn small" data-pg={page - 1} disabled={page <= 1} onClick={() => setPage(page - 1)}>
              {t('common.prev')}
            </button>
            <button type="button" className="btn small" data-pg={page + 1} disabled={page >= Math.ceil(data.total / PAGE)} onClick={() => setPage(page + 1)}>
              {t('common.next')}
            </button>
          </span>
        </div>
      ) : null}
      <p className="small muted">{data.loads_since ? t('content.loadsSince', { d: data.loads_since }) : t('content.loadsNone')}</p>
      {del ? (
        <DeleteDialog
          target={del}
          onClose={() => setDel(null)}
          onDone={(r) => {
            setDel(null);
            reload(); // 这个视频已经没有字幕时回到列表
            if (r === 'gone') toast(t('content.gone'));
            else deletedToast(t, r, false);
          }}
        />
      ) : null}
    </>
  );
}

function ErrorNotice({ err, reload }: { err: string; reload: () => void }) {
  const { t } = useT();
  return (
    <div className="notice error" role="alert">
      {err}{' '}
      <button type="button" className="btn small" onClick={reload}>
        {t('common.refresh')}
      </button>
    </div>
  );
}

// ---------------- 查看一份字幕 ----------------

function VersionPage({ id }: { id: string }) {
  const { t, lang } = useT();
  const nav = useNavigate();
  const pair = useLangPair();
  const { data, err, gone, reload } = useLoad(`/content/versions/${encodeURIComponent(id)}`);
  const [lines, setLines] = useState<Lines['lines']>([]);
  const [total, setTotal] = useState(0);
  const [more, setMore] = useState<'idle' | 'busy' | string>('idle');
  const [del, setDel] = useState<DelTarget | null>(null);
  const fetchLines = useCallback(
    async (offset: number) => {
      setMore('busy');
      try {
        const r = await get(`/content/versions/${encodeURIComponent(id)}/lines?offset=${offset}`);
        setLines((x) => (offset === 0 ? r.lines : [...x, ...r.lines]));
        setTotal(r.total);
        setMore('idle');
      } catch (e) {
        setMore(t(errorKey(e)));
      }
    },
    [id, t],
  );
  useEffect(() => {
    if (data) void fetchLines(0);
  }, [data, fetchLines]);
  useEffect(() => {
    if (gone) nav('/content', { replace: true });
  }, [gone, nav]);
  const num = (n: number) => n.toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US');
  if (!data)
    return (
      <>
        <Back />
        {err ? <ErrorNotice err={err} reload={reload} /> : <p className="muted">{t('common.loading')}</p>}
      </>
    );
  const { video: v, version: s } = data;
  const srcLang = s.source_language === 'und' ? (s.detected_source_language ?? undefined) : s.source_language;
  const kv: [string, ReactNode][] = [
    [t('content.colOwner'), <span translate="no">{s.owner_email ?? t('content.platformOwner')}</span>],
    [t('content.colKind'), <KindBadge k={s.kind} />],
    ...(s.public_at ? ([[t('content.publicAt'), <span className="mono">{fmtTime(s.public_at)}</span>]] as [string, ReactNode][]) : []),
    ...(s.kind !== 'private' ? ([[t('content.loaded'), num(s.loads)]] as [string, ReactNode][]) : []),
    [t('content.colUpdated'), <span className="mono">{fmtTime(s.updated_at)}</span>],
  ];
  return (
    <>
      <nav className="breadcrumb">
        <Link to="/content">{t('content.backList')}</Link> › <Link to={`/content/video/${encodeURIComponent(v.id)}`}>{titleOf(v)}</Link>
      </nav>
      {err ? <ErrorNotice err={err} reload={reload} /> : null}
      <div className="content-head">
        <div>
          <h1 style={{ fontSize: 24, marginBottom: 8 }}>{titleOf(v)}</h1>
          <p className="small muted">
            {platName(v.platform)} · {pair(s)} · {t('content.sentences', { n: num(data.lines) })} · {s.percent == null ? '—' : `${s.percent}%`} · <span className="mono">{s.id}</span> ·{' '}
            <Link className="mono" to={`/content/video/${encodeURIComponent(v.id)}`}>
              {v.id}
            </Link>
          </p>
        </div>
        <div className="card-box">
          <dl className="kv" style={{ gridTemplateColumns: '90px 1fr', margin: 0 }}>
            {kv.map(([k, val]) => (
              <Pair key={k} k={k} v={val} />
            ))}
          </dl>
          <div className="drawer-actions">
            <button type="button" className="btn small" id="c-del" onClick={() => setDel({ ids: [s.id], bulk: false, title: titleOf(v), pair: pair(s) })}>
              {t('content.del')}
            </button>
          </div>
        </div>
      </div>
      <section className="card-box" aria-labelledby="cues-h">
        <h2 id="cues-h">{t('content.cues')}</h2>
        <p className="small muted" style={{ marginBottom: 8 }}>
          {t('content.cuesNote')}
        </p>
        {lines.map((c, i) => (
          <div className="cue-pair" key={i}>
            <span className="n">{String(i + 1).padStart(3, '0')}</span>
            <span lang={srcLang}>{c.source_text}</span>
            <span>{c.target_text || <span className="muted">{t('content.noTranslation')}</span>}</span>
          </div>
        ))}
        {more !== 'idle' && more !== 'busy' ? <ErrorNotice err={more} reload={() => void fetchLines(lines.length)} /> : null}
        {lines.length < total ? (
          <p style={{ marginTop: 8 }}>
            <button type="button" className="btn small" id="c-more" disabled={more === 'busy'} onClick={() => void fetchLines(lines.length)}>
              {more === 'busy' ? t('common.loading') : t('content.more')}
            </button>{' '}
            <span className="small muted">
              {num(lines.length)} / {num(total)}
            </span>
          </p>
        ) : null}
      </section>
      {del ? (
        <DeleteDialog
          target={del}
          onClose={() => setDel(null)}
          onDone={(r) => {
            setDel(null);
            if (r === 'gone') toast(t('content.gone'));
            else deletedToast(t, r, false);
            nav(`/content/video/${encodeURIComponent(v.id)}`, { replace: true });
          }}
        />
      ) : null}
    </>
  );
}

function Pair({ k, v }: { k: string; v: ReactNode }) {
  return (
    <>
      <dt>{k}</dt>
      <dd>{v}</dd>
    </>
  );
}
