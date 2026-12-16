import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { Link, Navigate, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ApiError, type Schemas } from '@vco/contracts';
import { languageName } from '@vco/i18n';
import { Badge, Button, CoverageBar, ErrorText, Icon, Modal, useI18n, useToast } from '@vco/ui';
import { api, useSession } from '../app';
import { AppShell } from '../layout';
import { DeleteDialog } from '../Delete';
import { ExportDialog } from '../Export';
import { canOpenShare, shareNote, ShareDialog, sharingText } from '../Share';
import { baseSourceLanguage, sourceLanguageText } from '../srcLang';
import { pctText, versionLabel } from '../grouping';
import { ContinueDialog, isBlocked, JobNotice } from '../jobs';
import { UsagePanel } from '../Usage';
import { covText, dateText, fmtTime, PLATFORM, replayUrl } from './Library';

type Detail = Schemas['LibraryDetail'];
type Entry = Schemas['LibraryEntry'];
type Line = Schemas['TimelineLine'];
type EditOut = Schemas['SentenceEditOut'];
const EDIT_MAX = 500; // 与后端一致
const NOTE_KEY = 'vco-edit-note-seen'; // 第一次修改时的说明只出现一次（记在这个浏览器里）
const ROWS = 150; // 原型 v8
const ASIDE_BOTTOM_GAP = 16; // 右侧比屏幕高时，底部离屏幕底部留的距离（原型 v13 fitAside）

/** 字幕详情（F10.2，原型 v8 详情页 + v9 修订来源语言；F10.8 按句显示、修改译文，原型 v13） */
export default function DetailPage() {
  const { t, lang } = useI18n();
  const { me, loading, reload } = useSession();
  const nav = useNavigate();
  const { itemId = '' } = useParams();
  const [sp] = useSearchParams();
  const hitCue = sp.get('cue');
  const [d, setD] = useState<Detail | null>(null);
  const [lines, setLines] = useState<Line[]>([]);
  const [total, setTotal] = useState(0);
  const [state, setState] = useState<'loading' | 'ok' | 'notfound' | 'failed'>('loading');
  const [busy, setBusy] = useState(false);
  const [blocked, setBlocked] = useState<{ url: string; ms: number } | null>(null);
  const [revOpen, setRevOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [continuing, setContinuing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [sharing, setSharing] = useState(false);
  const wasSharing = useRef(false);
  // 共享对话框关闭后焦点回到“共享 / 管理共享”按钮（F11.1）
  useEffect(() => {
    if (wasSharing.current && !sharing) document.querySelector<HTMLElement>('[data-share-btn]')?.focus();
    wasSharing.current = sharing;
  }, [sharing]);
  // 修改译文（F10.8）：正在改的一句（这一句第一行的编号）、写了什么、出错说明；离开前要问的下一步
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [editErr, setEditErr] = useState('');
  const [saving, setSaving] = useState(false);
  const [discard, setDiscard] = useState<{ at: number; then: () => void } | null>(null);
  const [restoring, setRestoring] = useState<Line | null>(null);
  const [noteSeen, setNoteSeen] = useState(() => {
    try {
      return localStorage.getItem(NOTE_KEY) === '1';
    } catch {
      return false;
    }
  });
  const toast = useToast();
  const asideRef = useRef<HTMLElement>(null);
  const [focusId, setFocusId] = useState<string | null>(null); // 保存 / 取消 / 恢复后焦点回到这一句（页面更新之后）
  useEffect(() => {
    if (!focusId) return;
    document.querySelector<HTMLElement>(`#cue-${CSS.escape(focusId)} .edit-btn`)?.focus();
    setFocusId(null);
  }, [focusId, lines]);
  const wasContinuing = useRef(false);
  // 说明框关闭后焦点回到“在原站接着生成”（对话框移除之后）
  useEffect(() => {
    if (wasContinuing.current && !continuing) document.querySelector<HTMLButtonElement>('[data-continue]')?.focus();
    wasContinuing.current = continuing;
  }, [continuing]);
  const gapIdx = useRef(-1);
  const more = useRef<HTMLDivElement>(null);
  const seq = useRef(0); // 只认最后一次读取的结果
  const here = `/library/${itemId}${hitCue ? `?cue=${encodeURIComponent(hitCue)}` : ''}`;

  const onAuth = useCallback(
    async (e: unknown) => {
      if (e instanceof ApiError && (e.code === 'auth.required' || e.code === 'auth.session_expired')) {
        await reload();
        nav(`/login?next=${encodeURIComponent(here)}`, { replace: true });
        return true;
      }
      return false;
    },
    [nav, reload, here],
  );

  const load = useCallback(async () => {
    const my = ++seq.current;
    gapIdx.current = -1; // 换了页签（另一份）：“跳到下一段缺的”从头开始
    setState('loading');
    try {
      const q = new URLSearchParams({ limit: String(ROWS) });
      if (hitCue) q.set('cue_id', hitCue);
      const [det, tl] = await Promise.all([api.get(`/library/${encodeURIComponent(itemId)}`), api.get(`/library/${encodeURIComponent(itemId)}/timeline?${q}`)]);
      if (my !== seq.current) return;
      setD(det);
      setLines(tl.lines);
      setTotal(tl.total);
      setState('ok');
    } catch (e) {
      if ((await onAuth(e)) || my !== seq.current) return;
      setState(e instanceof ApiError && e.code === 'not_found' ? 'notfound' : 'failed');
    }
  }, [itemId, hitCue, onAuth]);

  useEffect(() => {
    if (me) void load();
  }, [me, load]);

  // 右侧比屏幕矮：照旧贴在顶部；比屏幕高：top 取负数，右侧跟着页面走，底部到屏幕底部才停住，上下内容都能看全（原型 v13；F10.9）
  useEffect(() => {
    const a = asideRef.current;
    if (!a) return;
    const fit = () => {
      a.style.top = '';
      const cs = getComputedStyle(a);
      if (cs.position !== 'sticky') return;
      if (a.offsetHeight > window.innerHeight - parseFloat(cs.top) - ASIDE_BOTTOM_GAP) a.style.top = `${window.innerHeight - a.offsetHeight - ASIDE_BOTTOM_GAP}px`;
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(a);
    window.addEventListener('resize', fit);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', fit);
    };
  }, [d, state]);

  const editLine = editing ? lines.find((x) => x.cue_id === editing) : undefined;
  const dirty = !!editLine && draft.trim() !== (editLine.target_text ?? '').trim();
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  useEffect(() => {
    if (!dirty) return;
    const onUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    // 页面里的链接（面包屑、语言页签等）：先问“放弃这句的修改？”
    const onClick = (e: MouseEvent) => {
      const a = (e.target as HTMLElement | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
      if (!a || !dirtyRef.current || a.target === '_blank' || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
      e.preventDefault();
      e.stopPropagation();
      const href = a.getAttribute('href') ?? '';
      setDiscard({
        at: editLine?.start_ms ?? 0,
        then: () => (href.startsWith('/') ? nav(href) : (window.location.href = a.href)),
      });
    };
    window.addEventListener('beforeunload', onUnload);
    document.addEventListener('click', onClick, true);
    return () => {
      window.removeEventListener('beforeunload', onUnload);
      document.removeEventListener('click', onClick, true);
    };
  }, [dirty, editLine, nav]);

  useEffect(() => {
    if (state !== 'ok' || !hitCue) return;
    document.getElementById(`cue-${hitCue}`)?.scrollIntoView({ block: 'center' });
  }, [state, hitCue]);

  // 正在进行的读取：滚动加载与“跳到下一段缺的”同时发生时，后者等前者结束再接着读（独立审查中 1）
  const inflight = useRef<Promise<Line[]> | null>(null);
  const linesRef = useRef<Line[]>([]);
  linesRef.current = lines;
  const loadMore = useCallback(
    async (until?: number): Promise<Line[]> => {
      if (inflight.current) {
        const prev = await inflight.current;
        if (until === undefined) return prev; // 滚动加载重复触发：这一段已经在读，不再多读一段
      }
      const has = (ls: Line[]) => until === undefined || ls.some((x) => x.kind === 'gap' && x.start_ms === until);
      if (linesRef.current.length >= total || (until !== undefined && has(linesRef.current))) return linesRef.current;
      const my = seq.current; // 期间换了页签（另一份）：丢弃这次结果（独立审查低 4）
      const run = (async () => {
        setBusy(true);
        try {
          let got = linesRef.current;
          do {
            const tl = await api.get(`/library/${encodeURIComponent(itemId)}/timeline?offset=${got.length}&limit=${ROWS}`);
            got = [...got, ...tl.lines];
            if (!tl.lines.length) break;
          } while (!has(got) && got.length < total && my === seq.current);
          if (my !== seq.current) return linesRef.current;
          linesRef.current = got;
          setLines(got);
          return got;
        } catch (e) {
          if (!(await onAuth(e)) && my === seq.current) setState('failed');
          return linesRef.current;
        } finally {
          setBusy(false);
          inflight.current = null;
        }
      })();
      inflight.current = run;
      return run;
    },
    [total, itemId, onAuth],
  );

  useEffect(() => {
    const el = more.current;
    if (!el || !('IntersectionObserver' in window)) return;
    const io = new IntersectionObserver((es) => es.some((x) => x.isIntersecting) && void loadMore(), { rootMargin: '200px' });
    io.observe(el);
    return () => io.disconnect();
  }, [loadMore, lines.length, total]);

  if (loading) return <AppShell title={t('det.title')}>{null}</AppShell>;
  if (!me) return <Navigate to={`/login?next=${encodeURIComponent(here)}`} replace />;

  const crumb = (title?: string) => (
    <nav className="breadcrumb">
      <Link to="/library">{t('nav.library')}</Link>
      {title ? (
        <>
          <Icon name="chevron" />
          <span translate="no">{title}</span>
        </>
      ) : null}
    </nav>
  );

  if (state === 'notfound')
    return (
      <AppShell title={t('det.title')}>
        {crumb()}
        <div className="empty" data-empty="notfound">
          <Icon name="lock" />
          <h2>{t('det.notFound')}</h2>
          <p>{t('det.notFoundNote')}</p>
          <Link className="btn primary" to="/library">
            {t('det.backLib')}
          </Link>
        </div>
      </AppShell>
    );
  if (state === 'failed')
    return (
      <AppShell title={t('det.title')}>
        {crumb()}
        <div className="empty" role="alert" data-empty="load-fail">
          <Icon name="refresh" />
          <h2>{t('det.loadFail')}</h2>
          <p>{t('lib.loadFailNote')}</p>
          <Button variant="primary" onClick={() => void load()}>
            {t('common.retry')}
          </Button>
        </div>
      </AppShell>
    );
  if (!d) return <AppShell title={t('det.title')}>{crumb()}</AppShell>;

  const c = d.coverage;
  const p = PLATFORM[d.video.platform] ?? d.video.platform;
  const mine = d.origin === 'mine';
  const gaps = c.gaps;
  const status = d.origin === 'shared' ? t('lib.fromShared') : d.sharing_enabled ? t('lib.sharedOn') : t('lib.private');
  const domain = d.domain.id === 'custom' ? (d.domain.custom_text ?? '') : t(`domain.${d.domain.id}`);

  // 回原站：新标签打开回看链接；被浏览器拦截时给“在当前标签打开”
  const openSource = (ms: number) => {
    const url = replayUrl(d.video.canonical_url, d.subtitle_version_id, ms);
    const w = window.open(url, '_blank');
    if (w) w.opener = null;
    else setBlocked({ url, ms });
  };

  const nextGap = async () => {
    if (!gaps.length) return;
    gapIdx.current = (gapIdx.current + 1) % gaps.length;
    const from = gaps[gapIdx.current][0];
    const got = await loadMore(from);
    if (!got.some((x) => x.kind === 'gap' && x.start_ms === from)) {
      gapIdx.current = (gapIdx.current - 1 + gaps.length) % gaps.length; // 没读到这一段：下次仍从这一段开始
      return;
    }
    window.setTimeout(() => {
      const el = document.querySelector<HTMLElement>(`.gap-row[data-from="${from}"]`);
      el?.scrollIntoView({ block: 'center' });
      el?.querySelector<HTMLElement>('.gap-main')?.focus({ preventScroll: true });
    }, 0);
  };

  // 任务状态（F10.7，原型 v11）：需要处理写原因并给“前往配置”“恢复”；正在生成提示刷新可见新增的句子
  const jobNotice = isBlocked(d) ? (
    <JobNotice key={d.job!.id} v={d} withLang={false} onChanged={load} />
  ) : d.job?.status === 'running' ? (
    <div className="notice" data-notice="running">
      {t('job.runningNote')}
    </div>
  ) : null;
  // 需要处理时不说“正在翻译”（ISS-068）
  const covLabel = isBlocked(d) && c.label === 'translating' ? t('job.blocked') : covText(t, c);

  let notice: ReactNode = null;
  if (!c.complete && gaps.length)
    notice = (
      <div className="notice gapnote" data-notice="gaps">
        <span>{c.percent != null ? t('det.gapsPct', { pct: c.percent, n: gaps.length }) : t('det.gapsUnknown', { a: fmtTime(c.processed_ms), n: gaps.length })}</span>
        <Button className="small" onClick={() => void nextGap()} data-next-gap>
          {t('det.nextGap')}
        </Button>
      </div>
    );
  else if (!c.complete && c.total_ms == null)
    notice = (
      <div className="notice" data-notice="unknown-len">
        {t('det.unknownLen', { a: fmtTime(c.processed_ms) })}
      </div>
    );
  else if (c.label === 'untranslated')
    notice = (
      <div className="notice" data-notice="failed">
        {t('det.failedNote', { k: c.untranslated_cues })}
      </div>
    );
  else if (c.label === 'stopped')
    notice = (
      <div className="notice" data-notice="stopped">
        {t('cov.stopped', { k: c.untranslated_cues })}
      </div>
    );

  const focusRow = (id: string) => setFocusId(id);
  const startEdit = (r: Line) => {
    const go = () => {
      setEditing(r.cue_id);
      setDraft(r.target_text ?? '');
      setEditErr('');
      window.setTimeout(() => {
        const ta = document.getElementById('edit-text') as HTMLTextAreaElement | null;
        ta?.focus();
        ta?.setSelectionRange(ta.value.length, ta.value.length);
      }, 0);
    };
    if (dirty && editing !== r.cue_id) setDiscard({ at: editLine!.start_ms, then: go });
    else go();
  };
  const cancelEdit = () => {
    const id = editing;
    setEditing(null);
    setEditErr('');
    if (id) focusRow(id);
  };
  const applyEdit = (out: EditOut) => {
    if (out.line) setLines((ls) => ls.map((x) => (x.cue_id === out.line!.cue_id ? out.line! : x)));
    setD((x) => (x ? { ...x, coverage: out.coverage, continue_at_ms: out.continue_at_ms } : x)); // 补写 / 恢复后完整度可能变
  };
  const saveEdit = async () => {
    if (!editing || saving) return;
    const v = draft.trim();
    const n = [...v].length;
    if (!v) return setEditErr(t('edit.empty'));
    if (n > EDIT_MAX) return setEditErr(t('edit.tooLong', { n }));
    setSaving(true);
    setEditErr('');
    try {
      const out = await api.put(`/library/${encodeURIComponent(d.id)}/sentences/${encodeURIComponent(editing)}`, { target_text: v });
      applyEdit(out);
      const id = editing;
      setEditing(null);
      if (!noteSeen) {
        setNoteSeen(true);
        try {
          localStorage.setItem(NOTE_KEY, '1');
        } catch {
          /* 浏览器存储不可用：下次再说明一次 */
        }
      }
      toast(t('edit.saved'));
      focusRow(id);
    } catch (e) {
      if (!(await onAuth(e))) setEditErr(t('edit.fail')); // 保存失败：保留你写的内容
    } finally {
      setSaving(false);
    }
  };
  const doRestore = async () => {
    const r = restoring;
    if (!r?.cue_id) return;
    try {
      const out = await api.del(`/library/${encodeURIComponent(d.id)}/sentences/${encodeURIComponent(r.cue_id)}/edit`);
      applyEdit(out);
      setRestoring(null);
      toast(t('edit.restored'));
      focusRow(r.cue_id);
    } catch (e) {
      setRestoring(null);
      if (!(await onAuth(e))) toast(t('edit.fail'));
    }
  };
  const editable = mine; // 只能改自己生成的（来自共享的没有按钮，后台也拒绝）

  const row = (r: Line, i: number) => {
    if (r.kind === 'gap')
      return (
        <div key={`g${r.start_ms}`} className="cue gap-row" data-row="gap" data-from={r.start_ms}>
          <button className="time" onClick={() => openSource(r.start_ms)} aria-label={t('det.gapOpen', { a: fmtTime(r.start_ms) })}>
            {fmtTime(r.start_ms)}
          </button>
          <button className="gap-main" onClick={() => openSource(r.start_ms)}>
            <b>
              {fmtTime(r.start_ms)}–{fmtTime(r.end_ms)} · {t('det.gap')}
            </b>
            <span className="small">{mine ? (d.continue_at_ms != null ? t('det.gapHint') : t('det.gapHintPlain')) : t('det.gapHintShared')}</span>
          </button>
        </div>
      );
    if (r.kind === 'silent')
      return (
        <div key={`s${r.start_ms}`} className="silent-row" data-row="silent">
          {fmtTime(r.start_ms)}–{fmtTime(r.end_ms)} · {t('det.silent')}
        </div>
      );
    const isHit = r.cue_id === hitCue || (!!hitCue && r.cue_ids.includes(hitCue));
    const head = (
      <button className="time" onClick={() => openSource(r.start_ms)} aria-label={t('det.cueOpen', { a: fmtTime(r.start_ms) })}>
        {fmtTime(r.start_ms)}
      </button>
    );
    const cls = `cue${r.kind === 'failed' ? ' failed' : ''}${isHit ? ' hit' : ''}${r.edited ? ' edited' : ''}`;
    if (editable && editing === r.cue_id)
      return (
        <div key={r.cue_id ?? i} className={cls} id={`cue-${r.cue_id}`} data-row={r.kind}>
          {head}
          <div
            className="cue-editor"
            data-editor={r.cue_id}
            onKeyDown={(e) => {
              // 编辑框里任何地方（含保存 / 取消按钮）：Esc 取消，Ctrl / ⌘ + Enter 保存
              if (e.key === 'Escape') {
                e.preventDefault();
                cancelEdit();
              } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                void saveEdit();
              }
            }}
          >
            <p className="source" translate="no">
              {r.source_text}
            </p>
            <label className="field">
              <span>{t('edit.label')}</span>
              <textarea
                id="edit-text"
                rows={3}
                maxLength={600}
                translate="no"
                value={draft}
                onChange={(e) => {
                  setDraft(e.target.value);
                  setEditErr('');
                }}
              />
            </label>
            <p className="small muted edit-meta">
              <span>{t('edit.keys')}</span>
              <span id="edit-count">{t('edit.count', { n: [...draft].length })}</span>
            </p>
            {noteSeen ? null : (
              <div className="notice" data-edit-note>
                {t('edit.note')}
              </div>
            )}
            <ErrorText>{editErr}</ErrorText>
            <div className="row wrap">
              <Button variant="primary" className="small" onClick={() => void saveEdit()} disabled={saving} data-edit-save>
                {t('edit.save')}
              </Button>
              <Button className="small" onClick={cancelEdit} data-edit-cancel>
                {t('edit.cancel')}
              </Button>
            </div>
          </div>
        </div>
      );
    return (
      <div key={r.cue_id ?? i} className={cls} id={`cue-${r.cue_id}`} data-row={r.kind}>
        {head}
        <div translate="no">
          {r.kind === 'failed' ? (
            <>
              <p className="failed-src">{r.source_text}</p>
              <p className="small">
                <span className="badge" translate="yes">
                  {t('det.failed')}
                </span>
              </p>
            </>
          ) : (
            <>
              <p className="source">{r.source_text}</p>
              <p className="tgt-text">{r.target_text}</p>
            </>
          )}
          {editable && r.edited ? (
            <p className="cue-tools" translate="yes">
              <span className="badge" data-edited>
                {t('edit.marked')}
              </span>
              <Button variant="ghost" className="small" onClick={() => setRestoring(r)} data-edit-restore>
                {t('edit.restore')}
              </Button>
            </p>
          ) : null}
        </div>
        {editable ? (
          <Button className="small edit-btn" onClick={() => startEdit(r)} aria-label={t('edit.rowLabel', { a: fmtTime(r.start_ms) })} translate="yes" data-edit-btn>
            {r.kind === 'failed' ? t('edit.fill') : t('edit.btn')}
          </Button>
        ) : null}
      </div>
    );
  };

  return (
    <AppShell title={t('det.title')}>
      {crumb(d.title)}
      <div className="two-col">
        <section>
          <div className="detail-cover">
            {d.cover_url ? <img className="art" src={d.cover_url} alt="" style={{ objectFit: 'cover' }} /> : <div className="art" style={{ background: 'var(--ink)' }} />}
            <span className="platform">{p}</span>
            {d.duration_ms ? <span className="duration">{fmtTime(d.duration_ms)}</span> : null}
          </div>
          <div className="row wrap">
            {c.complete ? <Badge>{t('cov.complete')}</Badge> : <Badge tone="yellow">{t('det.partial')}</Badge>}
            <Badge>{status}</Badge>
          </div>
          <h1 className="detail-title" translate="no">
            {d.title}
          </h1>
          <p className="muted small">
            <span translate="no">{d.author}</span> · {p} · {d.duration_ms ? fmtTime(d.duration_ms) : t('det.durUnknown')} · <span data-src-lang>{sourceLanguageText(t, lang, d)}</span> → {languageName(lang, d.target_language)}{' '}
            <Button variant="ghost" className="small revise-btn" onClick={() => setRevOpen(true)} data-revise>
              {t('rev.btn')}
            </Button>
          </p>
          {d.siblings.length > 1 ? (
            // 同一视频的各份按语言分页签（F10.6，原型 v10）：点页签打开那一份
            <div className="tabs lang-tabs" role="tablist" aria-label={t('grp.tabs')}>
              {d.siblings.map((v) => (
                <Link key={v.id} className={`tab${v.id === d.id ? ' active' : ''}`} role="tab" aria-selected={v.id === d.id} to={`/library/${v.id}`} data-lang-tab={v.id}>
                  {versionLabel(t, lang, v, d.siblings)}
                  {v.origin === 'shared' ? ` · ${t('lib.fromShared')}` : ''}
                  <span>{pctText(t, v, fmtTime)}</span>
                </Link>
              ))}
            </div>
          ) : null}
          {c.complete ? null : (
            <div className="cov big" data-cov={d.id}>
              <span className="cov-label">{covLabel}</span>
              <CoverageBar blocks={c.blocks} total={c.total_ms} label={covLabel} big />
            </div>
          )}
          {jobNotice}
          {notice}
          <div className="timeline" id="timeline" aria-label={t('det.timeline')}>
            {lines.map(row)}
          </div>
          {lines.length < total ? (
            <div className="more-rows" ref={more}>
              <span className="small muted">{t('det.rowsShown', { n: lines.length, m: total })}</span>
              <Button className="small" onClick={() => void loadMore()} disabled={busy} data-more-rows>
                {t('det.moreRows')}
              </Button>
            </div>
          ) : d.cue_lines || lines.length ? (
            <p className="small muted end-note">{t('det.end')}</p>
          ) : (
            <div className="empty" data-empty="no-cues">
              {t('det.noCues')}
            </div>
          )}
        </section>
        <aside className="stack aside-sticky" ref={asideRef}>
          <div className="panel aside-panel">
            <div className="stack">
              <Button variant="primary" className="fullwidth" onClick={() => openSource(0)} data-open-source>
                <Icon name="external" />
                {t('det.openOn', { p })}
              </Button>
              {d.continue_at_ms != null ? (
                <Button className="fullwidth" onClick={() => setContinuing(true)} data-continue>
                  <Icon name="play" />
                  {t('task.continue')}
                </Button>
              ) : null}
              <Button className="fullwidth" onClick={() => setExporting(true)} disabled={!d.exportable} data-export-btn>
                <Icon name="download" />
                {t('act.export')}
              </Button>
              {mine ? (
                <>
                  <Button className="fullwidth" onClick={() => setSharing(true)} disabled={!canOpenShare(d)} data-share-btn>
                    <Icon name="share" />
                    {d.sharing_enabled ? t('act.manageShare') : t('act.share')}
                  </Button>
                  {shareNote(t, d) ? (
                    <p className="small muted" data-share-note>
                      {shareNote(t, d)}
                    </p>
                  ) : null}
                </>
              ) : null}
              <Button variant="ghost" className="fullwidth" onClick={() => setDeleting(true)} data-delete-btn>
                <Icon name="trash" />
                {mine ? t('act.delete') : t('act.remove')}
              </Button>
            </div>
            <dl className="info-list">
              <dt>{t('det.source')}</dt>
              <dd>{t(d.source_kind === 'human_caption' ? 'det.kindHuman' : d.source_kind === 'platform_auto' ? 'det.kindXAuto' : 'det.kindAudio')}</dd>
              <dt>{t('det.domain')}</dt>
              <dd>{domain}</dd>
              <dt>{t('det.saved')}</dt>
              <dd>{dateText(lang, d.created_at)}</dd>
              <dt>{t('det.owner')}</dt>
              <dd>{mine ? t('lib.ownerMe') : t('lib.ownerShared')}</dd>
              {mine ? (
                <>
                  <dt>{t('det.sharing')}</dt>
                  <dd data-sharing>{sharingText(t, lang, d)}</dd>
                </>
              ) : d.shared_updated_at ? (
                <>
                  <dt>{t('det.updated')}</dt>
                  <dd data-shared-updated>{dateText(lang, d.shared_updated_at)}</dd>
                </>
              ) : null}
              <dt>{t('det.link')}</dt>
              <dd className="source-link small" translate="no">
                {d.video.canonical_url.split('#')[0]}
              </dd>
            </dl>
          </div>
          <UsagePanel u={d.usage} />
        </aside>
      </div>
      {continuing ? (
        <ContinueDialog
          key={d.id}
          v={d}
          open
          replayUrl={replayUrl}
          onClose={() => setContinuing(false)}
        />
      ) : null}
      {exporting ? <ExportDialog key={d.id} item={d} versions={d.siblings} open onClose={() => setExporting(false)} /> : null}
      {sharing ? (
        <ShareDialog
          key={d.id}
          item={d}
          lines={d.cue_lines}
          onClose={() => setSharing(false)}
          onDone={() => {
            setSharing(false);
            void load();
          }}
          onGone={() => {
            setSharing(false);
            nav('/library', { replace: true });
          }}
        />
      ) : null}
      {deleting ? (
        <DeleteDialog
          key={d.id}
          item={d}
          versions={d.siblings}
          onClose={() => setDeleting(false)}
          onDone={() => {
            // 删的是当前这一种语言（F10.5 Q1）：还有其他语言时打开下一个页签，否则回到资料库
            setDeleting(false);
            const next = d.siblings.find((v) => v.id !== d.id);
            nav(next ? `/library/${next.id}` : '/library', { replace: true });
          }}
        />
      ) : null}
      <Modal
        title={t('src.blockedTitle')}
        open={blocked !== null}
        onClose={() => setBlocked(null)}
        footer={
          <>
            <Button onClick={() => setBlocked(null)}>{t('common.cancel')}</Button>
            <a className="btn primary" href={blocked?.url} target="_self" data-manual-open>
              {t('src.manual')}
            </a>
          </>
        }
      >
        <p>{t('src.blocked')}</p>
        <div className="notice">
          <span translate="no">{d.title}</span>
          <br />
          {t('src.seekHint', { a: fmtTime(blocked?.ms ?? 0) })}
        </div>
        <p className="small muted source-link" translate="no">
          {blocked?.url}
        </p>
      </Modal>
      <Modal title={t('edit.discardTitle')} open={discard !== null} onClose={() => setDiscard(null)} footer={
          <>
            <Button variant="primary" onClick={() => setDiscard(null)} data-discard-keep>
              {t('edit.keep')}
            </Button>
            <Button
              onClick={() => {
                const next = discard?.then;
                setDiscard(null);
                setEditing(null);
                setEditErr('');
                dirtyRef.current = false;
                next?.();
              }}
              data-discard-yes
            >
              {t('edit.discard')}
            </Button>
          </>
        }
      >
        <p>{t('edit.discardBody', { a: fmtTime(discard?.at ?? 0) })}</p>
      </Modal>
      <Modal title={t('edit.restoreTitle')} open={restoring !== null} onClose={() => setRestoring(null)} footer={
          <>
            <Button onClick={() => setRestoring(null)}>{t('common.cancel')}</Button>
            <Button variant="primary" onClick={() => void doRestore()} data-restore-yes>
              {t('edit.restoreConfirm')}
            </Button>
          </>
        }
      >
        {restoring?.machine_text ? (
          <>
            <p>{t('edit.restoreBody')}</p>
            <p className="notice" translate="no" data-restore-orig>
              {restoring.machine_text}
            </p>
          </>
        ) : (
          <p>{t('edit.restoreNone')}</p>
        )}
      </Modal>
      {revOpen ? <Revise d={d} onClose={() => setRevOpen(false)} onSaved={(e) => setD({ ...d, ...e })} onAuth={onAuth} /> : null}
    </AppShell>
  );
}

/** 修订来源语言（PROTO-001-v9，ISS-065）：只改自己这一份的显示 */
function Revise({ d, onClose, onSaved, onAuth }: { d: Detail; onClose: () => void; onSaved: (e: Entry) => void; onAuth: (e: unknown) => Promise<boolean> }) {
  const { t, lang } = useI18n();
  const base = baseSourceLanguage(d);
  const [tags, setTags] = useState<string[]>([]);
  const [value, setValue] = useState(d.source_language_override ?? base ?? '');
  const [err, setErr] = useState('');
  const [saving, setSaving] = useState(false);
  const toast = useToast();

  useEffect(() => {
    window.setTimeout(() => document.getElementById('rev-lang')?.focus(), 0); // 打开时焦点在语言下拉（原型 v9）
    api.get('/languages').then(
      (r) => setTags(r.items.map((x) => x.tag)),
      () => setErr(t('rev.langFail')), // 语言列表读不到：说明，而不是只剩一两个选项（独立审查低 6）
    );
  }, [t]);

  const options = [...new Set([...(value ? [value] : []), ...(base ? [base] : []), ...tags])];
  const origin = d.source_language === 'und' ? (base ? t('rev.detected', { l: languageName(lang, base) }) : t('rev.unknown')) : t('rev.chosen', { l: languageName(lang, base ?? d.source_language) });

  const save = async (language: string | null) => {
    if (language === '') {
      setErr(t('rev.pick'));
      return;
    }
    setSaving(true);
    setErr('');
    try {
      const e = await api.put(`/library/${encodeURIComponent(d.id)}/source-language`, { language });
      onSaved(e);
      toast(language ? t('rev.done', { l: languageName(lang, language) }) : t('rev.restored'));
      onClose();
    } catch (e) {
      if (!(await onAuth(e))) setErr(t('rev.fail'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      title={t('rev.title')}
      open
      onClose={onClose}
      footer={
        <>
          {d.source_language_override ? (
            <Button variant="ghost" onClick={() => void save(null)} disabled={saving} data-rev-restore>
              {t('rev.restore')}
            </Button>
          ) : null}
          <Button onClick={onClose}>{t('common.cancel')}</Button>
          <Button variant="primary" onClick={() => void save(value)} disabled={saving} data-rev-save>
            {t('rev.save')}
          </Button>
        </>
      }
    >
      <p translate="no">
        <b>{d.title}</b>
      </p>
      <p className="small muted" data-rev-origin>
        {origin}
      </p>
      <label className="field">
        <span>{t('rev.label')}</span>
        <select id="rev-lang" value={value} onChange={(e) => setValue(e.target.value)}>
          {value ? null : (
            <option value="" disabled>
              {t('rev.pick')}
            </option>
          )}
          {options.map((l) => (
            <option key={l} value={l}>
              {languageName(lang, l)}
            </option>
          ))}
        </select>
      </label>
      <p className="small muted">{t('rev.note')}</p>
      <ErrorText>{err}</ErrorText>
    </Modal>
  );
}
