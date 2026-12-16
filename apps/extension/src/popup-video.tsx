/** 面板“当前视频”区域（结构与原型 popupBody 一致；F07.1–F07.3、F08.1、F09.1、F09.3、F11.2、F11.3）。发给插件后台的消息见 docs/reference/modules.md 3.2、3.7。 */
import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { isJobEnded, type Job, type SavedVersion } from '@vco/contracts';
import { languageName, type UiLang } from '@vco/i18n';
import { Badge, Button, Icon, Notice, useI18n } from '@vco/ui';
import { startOutcome } from './start-outcome';
import { send, type LoadResult, type LookupResult, type ReplayNotice, type StartResult, type VideoView } from './shared';
import type { FeedPost } from './detect/types';
import { askedSource, captionLanguages, continueSource, continueState, currentSource, partialKey, savedMeta, sourceName } from './saved-text';

const RETRIES = 6;
const RETRY_MS = 700;
const OTHER = '__other';
const POLL_MS = 1000;
const CUSTOM_LOOKUP_MS = 600;

/** 开始时页面上的视频已不是面板显示的那个（ISS-088，PROTO-001-v15 Q2）：面板换成当前视频并提示；再点开始时提示消失 */
const MovedContext = createContext<{ moved: boolean; notReady: boolean; onMoved: () => void; onNotReady: () => void; clear: () => void }>({ moved: false, notReady: false, onMoved: () => undefined, onNotReady: () => undefined, clear: () => undefined });

export function timeText(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** 人工字幕语言摘要：与目标语言同语种的、英语排前面，最多列 3 种，其余只给总数 */
export function captionSummary(langs: string[], target: string): { shown: string[]; total: number } {
  const base = (t: string) => t.split('-')[0].toLowerCase();
  const rank = (t: string) => (base(t) === base(target) ? 0 : base(t) === 'en' ? 1 : 2);
  const shown = langs
    .map((l, i) => ({ l, i }))
    .sort((a, b) => rank(a.l) - rank(b.l) || a.i - b.i)
    .slice(0, 3)
    .map((x) => x.l);
  return { shown, total: langs.length };
}

/** 默认目标语言：账户偏好；未设置时按界面语言 */
function defaultTarget(pref: string | null, ui: UiLang): string {
  return pref ?? ({ zh: 'zh-Hans', en: 'en', ja: 'ja' } as const)[ui];
}

function LanguageSelect({ id, label, hint, value, onChange, languages, auto }: { id: string; label: string; hint?: string; value: string; onChange: (v: string) => void; languages: string[]; auto?: boolean }) {
  const { t, lang } = useI18n();
  const [other, setOther] = useState(!!value && value !== 'auto' && !languages.includes(value));
  return (
    <label className="field">
      {label}
      <select
        id={id}
        value={other ? OTHER : value}
        onChange={(e) => {
          const v = e.target.value;
          setOther(v === OTHER);
          onChange(v === OTHER ? '' : v);
        }}
      >
        {auto && <option value="auto">{t('popup.sourceAuto')}</option>}
        {languages.map((l) => (
          <option key={l} value={l}>
            {languageName(lang, l)} ({l})
          </option>
        ))}
        <option value={OTHER}>{t('settings.prefs.targetOther')}</option>
      </select>
      {other && <input id={`${id}-custom`} aria-label={t('settings.prefs.targetCustom')} value={value} onChange={(e) => onChange(e.target.value)} placeholder="pt-BR" translate="no" />}
      <small>{other ? t('settings.prefs.targetCustomHint') : hint}</small>
    </label>
  );
}

function Target({ view }: { view: VideoView }) {
  const { t } = useI18n();
  const c = view.candidate!;
  const site = c.platform === 'youtube' ? 'YouTube' : 'X';
  return (
    <div className="ext-target">
      <div className="ext-thumb">{c.thumb && <img src={c.thumb} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} referrerPolicy="no-referrer" />}</div>
      <div>
        <b translate="no">{c.title || c.author}</b>
        <small>
          {site}
          {c.platform === 'x' && c.author ? <span translate="no"> · {c.author}</span> : null} · {t('popup.currentTab')} · <span className="tc">{timeText(c.currentMs)}</span>
        </small>
      </div>
    </div>
  );
}

/** “视频变了”提示（PROTO-001-v15）、“暂时认不出这个视频”提示（PROTO-001-v16）：显示在当前视频下面 */
function MovedNote() {
  const { t } = useI18n();
  const { moved, notReady } = useContext(MovedContext);
  return moved || notReady ? (
    <Notice tone="warn" role="status">
      {t(moved ? 'popup.videoMoved' : 'popup.notReady')}
    </Notice>
  ) : null;
}

/** X 信息流（PROTO-001-v15）：不开始翻译，列出屏幕上带视频的帖子，点哪条在本页打开哪条（Q3、Q4）；在帖子页开始过的任务说明（Q5） */
function FeedPosts({ posts, notes }: { posts: FeedPost[]; notes: ('caption' | 'audio')[] }) {
  const { t } = useI18n();
  return (
    <>
      <Notice>{t('popup.xFeed')}</Notice>
      <div className="post-list">
        {posts.map((p) => (
          <button key={p.postId} type="button" className="post-btn" data-post={p.postId} aria-label={`${t('popup.xFeedOpen')} · ${p.author}`} onClick={() => void send({ type: 'openPost', postId: p.postId }).then(() => window.close())}>
            <span className="post-who" translate="no">
              {p.author}
            </span>
            <span className="post-text" translate="no">
              {p.text}
            </span>
            <span className="post-open">{t('popup.xFeedOpen')}</span>
          </button>
        ))}
      </div>
      {notes.includes('caption') && <Notice role="status">{t('popup.xFeedJob')}</Notice>}
      {notes.includes('audio') && <Notice role="status">{t('popup.xFeedJobAudio')}</Notice>}
      <p className="ext-foot-note">{t('popup.xFeedFoot')}</p>
    </>
  );
}

const isComplete = (v: SavedVersion) => v.status === 'complete' && !v.stopped;

/** 覆盖情况文字（与资料库同一个后台计算，F11.2）：完整 / 已有 62%（12:00 / 20:00）/ 已有 12:00 */
function covText(t: (k: string, p?: Record<string, string | number>) => string, v: SavedVersion): string {
  const c = v.coverage;
  if (c.complete) return t('cov.complete');
  if (c.percent != null && c.total_ms != null) return t('cov.pct', { pct: c.percent, a: timeText(c.processed_ms), b: timeText(c.total_ms) });
  return t('cov.unknown', { a: timeText(c.processed_ms) });
}

/** 覆盖文字与覆盖条（原型 v8 面板“已有 62%”） */
function CovLine({ v }: { v: SavedVersion }) {
  const { t } = useI18n();
  const c = v.coverage;
  const text = covText(t, v);
  return (
    <div className="cov w-cov">
      <span className="cov-label">{text}</span>
      {c.total_ms ? (
        <div className="cov-bar" role="img" aria-label={text}>
          {c.blocks.map(([a, b]) => (
            <i key={a} style={{ left: `${(a * 100) / c.total_ms!}%`, width: `${((b - a) * 100) / c.total_ms!}%` }} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function ReplayNote({ replay }: { replay: ReplayNotice | null }) {
  const { t } = useI18n();
  if (!replay || replay.kind === 'login') return null;
  const at = timeText(replay.ms ?? 0);
  if (replay.kind === 'ok')
    return (
      <Notice role="status">
        {t('popup.saved.replayOk', { t: at })}
      </Notice>
    );
  const key = { seekfail: 'popup.saved.replaySeekFail', mismatch: 'popup.saved.replayMismatch', unavailable: 'popup.saved.replayUnavailable', failed: 'popup.saved.loadFailed' }[replay.kind];
  return (
    <Notice tone="warn" role="status">
      {t(key, { t: at })}
    </Notice>
  );
}

/** 别人共享、共享者还在生成的那份按部分字幕处理（能复制再补，F11.3） */
const asPartial = (v: SavedVersion): SavedVersion => (v.status === 'in_progress' ? { ...v, status: 'partial' } : v);

/** 开始了任务；copied：是把别人共享的部分字幕复制成自己的一份再接着做（F11.3） */
type OnStarted = (job: Job, copied?: boolean) => void;

/** “补上缺的部分”按钮（F09.3）：字幕已加载 · 部分字幕（Q2），以及任务刚结束为部分完成时（用户 2026-10-13 选 A）。
 *  只在这份字幕的来源与这次探测到的相同、视频当前可用时显示；那一份已不能接着做时回到选择、重新查找。
 *  别人共享的（shared，F11.3）：先复制成自己的一份再接着做 */
function ContinueGenerate({ view, version, source, shared, onStarted, onRelookup }: { view: VideoView; version: Pick<SavedVersion, 'id' | 'status' | 'source_kind' | 'target_language' | 'domain'>; source: string; shared?: boolean; onStarted: OnStarted; onRelookup: () => void }) {
  const { t } = useI18n();
  const moved = useContext(MovedContext);
  const probe = view.resolved?.probe;
  const current = currentSource(probe);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [activeJob, setActiveJob] = useState<string | null>(null);
  if (continueState(version as SavedVersion, current, !!probe?.unavailable_reason) !== 'ok') return null;
  const go = async (stopActive?: string) => {
    setBusy(true);
    setNote(null);
    setActiveJob(null);
    const msg = { type: 'start' as const, select: view.candidate!.key, source, target: version.target_language, domain: version.domain.id, customText: version.domain.custom_text ?? '', stopActive, continueVersion: version.id, continueShared: !!shared };
    moved.clear();
    const r = await send<StartResult>(msg).catch(() => ({ result: 'error' }) as StartResult);
    setBusy(false);
    if (r.result === 'moved') return moved.onMoved();
    if (r.result === 'notready') return moved.onNotReady();
    if (r.result === 'job' && r.job) onStarted(r.job, !!shared);
    else if (r.result === 'active' && r.activeJobId && !stopActive) setActiveJob(r.activeJobId);
    else if (r.result === 'notcontinuable' || r.result === 'cache') onRelookup(); // 那一份已不能接着做：回到选择，重新查找
    else setNote(outcomeMessage(t, r.result === 'changed' ? 'ended:source.changed' : startOutcome(r)));
  };
  return (
    <>
      <Button variant="fullwidth" disabled={busy || !!activeJob} onClick={() => void go()}>
        {t('popup.saved.continueLoaded')}
      </Button>
      {busy && <Notice role="status">{t('popup.capturing')}</Notice>}
      {activeJob && <Confirm body={t('popup.switchBody')} confirm={t('popup.switchConfirm')} onConfirm={() => void go(activeJob)} onCancel={() => setActiveJob(null)} />}
      {note && (
        <Notice tone="warn" role="status">
          {note}
        </Notice>
      )}
    </>
  );
}

/** 字幕已加载（F09.1）：不建任务、不调用模型。部分字幕可“接着生成”（F09.3 Q2） */
function Loaded({ view, version, onChange, onStarted }: { view: VideoView; version: SavedVersion; onChange: () => void; onStarted: OnStarted }) {
  const { t, lang } = useI18n();
  const meta = savedMeta(t, lang, version);
  const complete = isComplete(version);
  const text = complete ? t('popup.saved.loadedComplete', { meta }) : t(partialKey('popup.saved.loaded', version.stopped, version.untranslated_cues), { meta, k: version.untranslated_cues });
  const shared = version.origin === 'shared';
  return (
    <>
      <Target view={view} />
      <MovedNote />
      <ReplayNote replay={view.replay} />
      <div className="ext-status" role="status" id="loaded-status">
        <div className="row between">
          <b>{t('popup.saved.loadedTitle')}</b>
          {shared ? (
            <span>
              <Badge tone="yellow">{t('popup.shared.badge')}</Badge>
              {!complete && <> <Badge>{t('popup.saved.badgePartial')}</Badge></>}
            </span>
          ) : (
            <Badge tone={complete ? 'yellow' : ''}>{complete ? t('popup.saved.badgeSaved') : t('popup.saved.badgePartial')}</Badge>
          )}
        </div>
        <p className="small muted" style={{ marginTop: 6 }}>
          {text}
        </p>
        {!complete && version.untranslated_cues > 0 && <RefusedNote n={version.refused_cues} />}
        {shared && !complete && <CovLine v={version} />}
        <p className="small muted">
          {shared && (
            <>
              {t('popup.shared.loadedNote')}
              <br />
            </>
          )}
          {t('popup.saved.zero')}
        </p>
      </div>
      <OverlayToggle view={view} ended />
      {/* 别人共享的部分字幕也可以补（F11.3：复制成自己的一份再接着做） */}
      <ContinueGenerate view={view} version={shared ? asPartial(version) : version} source={continueSource('auto', version)} shared={shared} onStarted={onStarted} onRelookup={onChange} />
      <Button variant="fullwidth" onClick={onChange}>
        {t('popup.saved.change')}
      </Button>
    </>
  );
}

/** “N 句没有翻译成功”下面：其中被模型拒绝翻译的句数（ISS-094，PROTO-001-v17）；0 句时不显示 */
function RefusedNote({ n }: { n: number | null | undefined }) {
  const { t, lang } = useI18n();
  if (!n || n <= 0) return null;
  return (
    <p className="small muted" id="refused-note">
      {t(lang === 'en' && n === 1 ? 'popup.refusedNoteOne' : 'popup.refusedNote', { m: n })}
    </p>
  );
}

function outcomeMessage(t: (k: string, p?: Record<string, string | number>) => string, outcome: string): string {
  if (outcome.startsWith('ended:')) return t('popup.doneFailed', { reason: reasonText(t, outcome.slice(6)) || t('popup.status.cancelled') });
  return ({ capture: t('popup.captureFailed'), noaudio: t('popup.noAudio'), unsupported: t('popup.captureUnsupported'), active: t('popup.activeExists'), rejected: t('popup.sourceRejected') } as Record<string, string>)[outcome] ?? t('popup.startFailed');
}

function reasonText(t: (k: string, p?: Record<string, string | number>) => string, code: string | null | undefined, purpose?: string | null): string {
  if (!code) return '';
  // 语音识别服务出问题时用“语音识别服务…”文字（ISS-051）；没有对应文字的错误码仍用通用文字
  if (purpose === 'asr') {
    const asr = t(`job_error.asr.${code}`);
    if (asr !== `job_error.asr.${code}`) return asr;
  }
  return t(`job_error.${code}`);
}

/** 隐藏字幕 / 显示字幕（F08.1）：只隐藏浮窗，任务继续。ended：没有进行中的任务（已结束、或只加载了已保存字幕）时提示只说已隐藏（ISS-083） */
function OverlayToggle({ view, ended }: { view: VideoView; ended: boolean }) {
  const { t } = useI18n();
  // 插件后台若仍是旧版本（未带浮窗状态），按“浮窗未显示”处理，不让面板报错
  const [hidden, setHidden] = useState(view.overlay?.hidden ?? false);
  const key = view.candidate!.key;
  const toggle = () => {
    const on = hidden;
    setHidden(!on);
    void send({ type: 'overlay', key, on });
  };
  return (
    <>
      {hidden && <Notice role="status">{t(ended ? 'popup.overlayHiddenEnded' : 'popup.overlayHidden')}</Notice>}
      <Button variant="fullwidth" onClick={toggle}>
        {hidden ? t('popup.showOverlay') : t('popup.hideOverlay')}
      </Button>
    </>
  );
}

/** 面板内确认（不弹出浏览器对话框） */
function Confirm({ title, body, confirm, onConfirm, onCancel, busy }: { title?: string; body: string; confirm: string; onConfirm: () => void; onCancel: () => void; busy?: boolean }) {
  const { t } = useI18n();
  return (
    <div className="notice warn" role="alertdialog" aria-label={title ?? confirm}>
      {title && <b>{title}</b>} {body}
      <div className="row" style={{ marginTop: 8, gap: 8 }}>
        <Button variant="small primary" disabled={busy} onClick={onConfirm}>
          {confirm}
        </Button>
        <Button variant="small" disabled={busy} onClick={onCancel}>
          {t('common.cancel')}
        </Button>
      </div>
    </div>
  );
}

/** 运行中 / 需要处理 / 已结束（原型 ext-status；Q1 选 1） */
function JobStatus({ job: initial, view, copied, onStopped, onChange, onStarted }: { job: Job; view: VideoView; copied?: boolean; onStopped: (job: Job) => void; onChange: () => void; onStarted: OnStarted }) {
  const { t } = useI18n();
  const [job, setJob] = useState(initial);
  const [confirming, setConfirming] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [resumeFailed, setResumeFailed] = useState(false);
  const resume = async () => {
    setResuming(true);
    setResumeFailed(false);
    const j = await send<Job | null>({ type: 'resume', jobId: job.id }).catch(() => null);
    setResuming(false);
    if (j) setJob(j);
    else setResumeFailed(true);
  };
  const stop = async () => {
    setStopping(true);
    const j = await send<Job | null>({ type: 'cancel', jobId: job.id }).catch(() => null);
    setStopping(false);
    setConfirming(false);
    if (j) {
      setJob(j);
      onStopped(j);
    }
  };
  // 录音任务：视频暂停时说明“已暂停”，进度条不再显示进行中（用户 2026-10-11 选 A）
  const [paused, setPaused] = useState(false);
  // S2b：正在用提前拿到的声音（字幕同步）还是边看边出
  const [ahead, setAhead] = useState(false);
  useEffect(() => {
    if (job.source_path !== 'audio' || isJobEnded(job.status)) {
      setPaused(false);
      return;
    }
    let alive = true;
    const check = () =>
      void send<{ paused: boolean | null; ahead?: boolean | null }>({ type: 'captureState', jobId: job.id }).then(
        (r) => {
          if (!alive) return;
          setPaused(r?.paused === true);
          setAhead(r?.ahead === true);
        },
        () => undefined,
      );
    check();
    const timer = setInterval(check, POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [job.id, job.source_path, job.status]);
  useEffect(() => {
    if (isJobEnded(job.status)) return;
    const timer = setTimeout(() => {
      void send<Job | null>({ type: 'job', jobId: job.id }).then(
        (j) => {
          if (!j) return;
          setJob(j);
          if (j.status !== job.status) onStopped(j); // 让外层知道任务已结束（“换语言或领域”据此回到选择表单）
        },
        () => undefined,
      );
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [job]);
  const p = job.progress;
  const audio = job.source_path === 'audio';
  // 录音路径没有总句数：进度条不显示百分比（Q3 ⑤）
  const pct = !audio && p && p.total > 0 ? Math.round((100 * (p.done + p.failed)) / p.total) : null;
  let note: string;
  if (job.status === 'completed') note = t('popup.doneComplete');
  else if (job.status === 'partial') note = t((p?.failed ?? 0) > 0 ? 'popup.donePartial' : 'popup.donePartialGaps', { k: p?.failed ?? 0 }); // 0 句没翻译成功时不提“没翻译成功”（用户 2026-10-13）
  else if (job.status === 'blocked_configuration') note = t('popup.blocked', { reason: reasonText(t, job.error_code, job.error_purpose) });
  else if (audio && paused && ['running', 'awaiting_capture', 'created', 'probing'].includes(job.status)) note = t('popup.livePaused');
  else if (audio && ['running', 'awaiting_capture', 'created', 'probing'].includes(job.status)) note = t(ahead ? 'popup.liveRunningSync' : 'popup.liveRunningLive');
  else if (p && job.status === 'running') note = t('popup.progressRunning', { n: p.done, m: p.total });
  else note = t('popup.progressPreparing');
  const liveProgress = audio && !isJobEnded(job.status) && job.status !== 'blocked_configuration' ? t('popup.liveProgress', { t: timeText(p?.received_ms ?? 0), n: p?.done ?? 0 }) : null;
  return (
    <>
      <div className="ext-status" role="status">
        <div className="row between">
          <b>{t(`popup.status.${job.status}`)}</b>
          <Badge>{t(audio ? 'popup.pathAudio' : job.source_path === 'platform_auto' ? 'popup.pathXAuto' : 'popup.pathHuman')}</Badge>
        </div>
        <div className={`progress-track${pct === null && !(audio && isJobEnded(job.status)) ? ' indeterminate' : ''}${audio && paused ? ' paused' : ''}`}>
          <i style={pct === null ? (audio && isJobEnded(job.status) ? { width: '100%' } : undefined) : { width: `${job.status === 'completed' ? 100 : pct}%` }} />
        </div>
        <p className="small muted">
          {note}
          {liveProgress && (
            <>
              <br />
              <span className="tc">{liveProgress}</span>
            </>
          )}
        </p>
        {job.status === 'partial' && (p?.failed ?? 0) > 0 && <RefusedNote n={p?.refused} />}
      </div>
      {copied && <Notice role="status">{t('popup.shared.copied')}</Notice>}
      {job.rate_limited && <Notice>{t('popup.rateLimited')}</Notice>}
      {job.status === 'blocked_configuration' && (
        <Button
          variant="primary fullwidth"
          onClick={() => {
            void send({ type: 'openPage', path: '/settings' });
            window.close();
          }}
        >
          {t('popup.configure')}
        </Button>
      )}
      {job.status === 'blocked_configuration' && (
        <>
          {/* 原型 v5“配置完成，恢复任务”（F07.3：配置好后继续；2026-10-11 用户同意人工字幕路径也加） */}
          <Button variant="fullwidth" disabled={resuming} onClick={() => void resume()}>
            {t('popup.resume')}
          </Button>
          {resumeFailed && (
            <Notice tone="warn" role="status">
              {t('popup.resumeFailed')}
            </Notice>
          )}
        </>
      )}
      <OverlayToggle view={view} ended={isJobEnded(job.status)} />
      {!isJobEnded(job.status) &&
        (confirming ? (
          <Confirm title={t('popup.stopTitle')} body={t('popup.stopBody')} confirm={t('popup.stopConfirm')} busy={stopping} onConfirm={() => void stop()} onCancel={() => setConfirming(false)} />
        ) : (
          <Button variant={job.status === 'blocked_configuration' ? 'fullwidth ghost' : 'fullwidth'} onClick={() => setConfirming(true)}>
            {t('popup.stopTask')}
          </Button>
        ))}
      {/* 任务刚结束为部分完成：直接在这一份上接着生成（F09.3，用户 2026-10-13 选 A） */}
      {job.status === 'partial' && job.version_id && job.target_language && job.domain && (
        <ContinueGenerate
          view={view}
          version={{ id: job.version_id, status: 'partial', source_kind: job.source_path === 'human_caption' || job.source_path === 'platform_auto' || job.source_path === 'audio' ? job.source_path : null, target_language: job.target_language, domain: { id: String(job.domain.id), custom_text: typeof job.domain.custom_text === 'string' ? job.domain.custom_text : null } }}
          source={job.source_language || 'auto'}
          onStarted={onStarted}
          onRelookup={onChange}
        />
      )}
      {(job.status === 'completed' || job.status === 'partial') && (
        <Button variant="fullwidth" onClick={onChange}>
          {t('popup.saved.change')}
        </Button>
      )}
      <Notice>{t('popup.cost')}</Notice>
    </>
  );
}

type Lookup = { state: 'pending' | 'none' | 'error' } | { state: 'found'; match: SavedVersion | null; shared: SavedVersion | null };

function Ready({ view, onSelect, onStarted, onLoaded, onActive, onAuthLost, changing, onBack }: { view: VideoView; onSelect: (key: string) => void; onStarted: OnStarted; onLoaded: (v: SavedVersion) => void; onActive: (job: Job) => void; onAuthLost: () => void; changing: boolean; onBack: () => void }) {
  const { t, lang } = useI18n();
  const c = view.candidate!;
  const probe = view.resolved?.probe;
  const [source, setSource] = useState('auto');
  // 查找、判断来源、开始都用它：手输 und / mul 系按自动识别（ISS-238）；输入框里仍显示用户打的字
  const asked = askedSource(source);
  const [target, setTarget] = useState(defaultTarget(view.defaults.targetLanguage, lang));
  const [domain, setDomain] = useState(view.defaults.domain ?? 'general');
  const [custom, setCustom] = useState('');
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<string | null>(view.job && ['failed', 'cancelled'].includes(view.job.status) ? `ended:${view.job.error_code ?? ''}` : null);
  const [activeJob, setActiveJob] = useState<string | null>(null);
  const [lookup, setLookup] = useState<Lookup>({ state: 'pending' });
  const [lookupRun, setLookupRun] = useState(0);
  const [loading, setLoading] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [confirmRegen, setConfirmRegen] = useState(false);
  /** 自己有部分字幕时点了“改用这份”（原型 v8 Q3）：显示别人共享的那一份，可“返回” */
  const [useShared, setUseShared] = useState(false);
  /** 刚点加载时共享字幕已不可用（F11.2）：说明没有加载、没有花钱；换选择后去掉 */
  const [gone, setGone] = useState(false);
  const seq = useRef(0);
  const videoId = view.resolved?.video.id ?? null;
  // 每次换选择就查找一次（Q1）；自定义领域输入停顿后再查
  useEffect(() => {
    const my = ++seq.current;
    setConfirmRegen(false);
    setLoadFailed(false);
    setUseShared(false);
    if (!videoId || !target || (domain === 'custom' && !custom.trim())) {
      setLookup({ state: 'none' });
      return;
    }
    setLookup({ state: 'pending' });
    const timer = setTimeout(
      () => {
        void send<LookupResult>({ type: 'lookup', videoId, source: asked, target, domain, customText: custom }).then(
          (r) => {
            if (my !== seq.current) return;
            if (r.result === 'found') setLookup({ state: 'found', match: r.match, shared: r.shared });
            else if (r.result === 'active') onActive(r.job);
            else if (r.result === 'auth') onAuthLost();
            else setLookup({ state: r.result === 'error' ? 'error' : 'none' });
          },
          () => my === seq.current && setLookup({ state: 'error' }),
        );
      },
      domain === 'custom' ? CUSTOM_LOOKUP_MS : 0,
    );
    return () => clearTimeout(timer);
  }, [videoId, source, target, domain, custom, lookupRun, onActive, onAuthLost]);
  // 换了选择：去掉“已不可用”的说明（重新查找时保留，原型 v8 shared-gone）
  useEffect(() => setGone(false), [videoId, source, target, domain, custom]);
  const loadVersion = async (v: SavedVersion) => {
    const shared = v.origin === 'shared';
    setLoading(true);
    setLoadFailed(false);
    setGone(false);
    const r = await send<LoadResult>({ type: 'loadSaved', key: c.key, versionId: v.id, shared }).catch(() => ({ result: 'error' }) as LoadResult);
    setLoading(false);
    if (r.result === 'ok') onLoaded(r.version);
    else if (r.result === 'auth') onAuthLost();
    else if (r.result === 'unavailable') {
      if (shared) setGone(true); // 共享者刚停止共享或已删除：没有加载、没有花钱（F11.2）
      setLookupRun((n) => n + 1); // 已不存在：重新查找
    } else setLoadFailed(true);
  };
  const candidates = view.detect.status === 'ok' ? view.detect.candidates : [];
  const reason = probe?.unavailable_reason ?? null;
  // 这次能用的来源（人工字幕 / X 平台自动字幕 ISS-085 / 录视频声音）：选了源语言时，字幕要有这种语言
  const current = currentSource(probe, asked);
  const human = current === 'human_caption';
  const xauto = current === 'platform_auto';
  // F07.3：没有人工字幕时录视频声音、边看边出
  const audio = current === 'audio';
  const canStart = !!probe && !reason && (human || xauto || audio) && !!target && (domain !== 'custom' || !!custom.trim()) && !busy && lookup.state !== 'pending';
  // 最近一次点的是哪种开始（停止并切换时照原样再开始）：重新生成一份 / 接着做（F09.3）/ 补上别人共享的那份缺的部分（F11.3）
  const lastStart = useRef<{ force?: boolean; cont?: SavedVersion }>({});
  const movedCtx = useContext(MovedContext);
  const start = async (stopActive?: string, force?: boolean, cont?: SavedVersion) => {
    lastStart.current = { force, cont };
    movedCtx.clear();
    const sharedCont = cont?.origin === 'shared';
    setBusy(true);
    setOutcome(null);
    setActiveJob(null);
    setGone(false);
    const src = cont ? continueSource(asked, cont) : asked;
    const r = await send<StartResult>({ type: 'start', select: c.key, source: src, target, domain, customText: custom, stopActive, force, continueVersion: cont?.id, continueShared: sharedCont }).catch(() => ({ result: 'error' }) as StartResult);
    setBusy(false);
    if (r.result === 'moved') return movedCtx.onMoved();
    if (r.result === 'notready') return movedCtx.onNotReady();
    if (r.result === 'job' && r.job) onStarted(r.job, sharedCont);
    else if (r.result === 'active' && r.activeJobId && !stopActive) setActiveJob(r.activeJobId);
    else if (r.result === 'notcontinuable' && sharedCont) {
      setGone(true); // 共享者刚停止共享或已删除：没有复制、没有花钱（F11.3）
      setLookupRun((n) => n + 1);
    } else if (r.result === 'cache' || r.result === 'notcontinuable') setLookupRun((n) => n + 1); // 刚好已有保存的 / 那一份已不能接着做：重新查找，按查到的显示
    else if (r.result === 'changed') setOutcome('ended:source.changed'); // 人工字幕已被作者修改（F09.3）
    else {
      if ('reason' in r && r.reason) console.info('vco start', r.result, r.reason); // 便于排查（不含字幕内容）
      setOutcome(startOutcome(r));
    }
  };
  const outcomeText = outcome === null ? null : outcomeMessage(t, outcome);
  const ended = outcome?.startsWith('ended:') ?? false;
  const startNotes = (
    <>
      {busy && <Notice role="status">{t('popup.capturing')}</Notice>}
      {activeJob && <Confirm body={t('popup.switchBody')} confirm={t('popup.switchConfirm')} onConfirm={() => void start(activeJob, lastStart.current.force, lastStart.current.cont)} onCancel={() => setActiveJob(null)} />}
      {outcomeText && !ended && (
        <Notice tone="warn" role="status">
          {outcomeText}
        </Notice>
      )}
    </>
  );
  const own = lookup.state === 'found' ? lookup.match : null;
  const sharedFound = lookup.state === 'found' ? lookup.shared : null;
  // 显示别人共享的那一份：自己没有，或自己有部分时点了“改用这份”
  const showShared = !!sharedFound && (!own || useShared);
  const found = showShared ? null : own;
  const cont = found ? continueState(found, current, !!reason) : 'no';
  // 共享者还在生成的那份也可以补（F11.3 第四节“复制时共享者正在接着做”；独立审查低 4）：按部分字幕判断
  const contShared = sharedFound ? continueState(asPartial(sharedFound), current, !!reason) : 'no';
  const kindName = (k: string | null | undefined) => sourceName(t, lang, k);
  const summary = captionSummary(probe?.human_caption_languages ?? [], target);
  const names = summary.shown.map((l) => languageName(lang, l)).join(lang === 'en' ? ', ' : '、');
  const humanLangs = summary.total > summary.shown.length ? t('popup.humanLangsMore', { langs: names, n: summary.total }) : t('popup.humanLangs', { langs: names });
  // 有字幕、但没有所选原文语言：仍不能开始（2026-10-17 决定），提示说清楚、列出能用的（ISS-240，PROTO-001-v27）
  const capLangs = captionLanguages(probe);
  const noLang = !!probe && !reason && current === null && capLangs.length > 0;
  const capSummary = captionSummary(capLangs, target);
  const capNames = capSummary.shown.map((l) => languageName(lang, l)).join(lang === 'en' ? ', ' : '、');
  const noLangNote = capSummary.total > capSummary.shown.length ? t('popup.noLangNoteMore', { langs: capNames, n: capSummary.total }) : t('popup.noLangNote', { langs: capNames });
  return (
    <>
      <Target view={view} />
      <MovedNote />
      {!changing && <ReplayNote replay={view.replay} />}
      {ended && (
        <Notice tone="warn" role="status">
          {outcomeText}
        </Notice>
      )}
      {candidates.length > 1 && (
        <label className="field">
          {t('popup.target')}
          <select id="ext-target" aria-label={t('popup.target')} value={c.key} onChange={(e) => onSelect(e.target.value)}>
            {candidates.map((x, i) => (
              <option key={x.key} value={x.key}>
                {t('popup.postVideo', { n: i + 1 })}
                {x.title ? ` · ${x.title.slice(0, 40)}` : ''}
              </option>
            ))}
          </select>
          <small>{t('popup.targetHint')}</small>
        </label>
      )}
      <LanguageSelect id="source-language" label={t('popup.sourceLang')} hint={t('popup.sourceHint')} value={source} onChange={(v) => { movedCtx.clear(); setSource(v); }} languages={view.languages} auto />
      <LanguageSelect id="target-language" label={t('popup.targetLang')} value={target} onChange={(v) => { movedCtx.clear(); setTarget(v); }} languages={view.languages} />
      <label className="field">
        {t('popup.domain')}
        <select id="domain" value={domain} onChange={(e) => { movedCtx.clear(); setDomain(e.target.value); }}>
          {[...view.domains, 'custom'].map((d) => (
            <option key={d} value={d}>
              {t(`domain.${d}`)}
            </option>
          ))}
        </select>
      </label>
      {domain === 'custom' && (
        <label className="field">
          {t('popup.domainCustom')}
          <textarea id="custom-domain" maxLength={view.customDomainMax} value={custom} onChange={(e) => setCustom(e.target.value)} />
          <small>{t('popup.domainMax', { n: view.customDomainMax })}</small>
        </label>
      )}
      {lookup.state === 'pending' ? (
        <>
          <Notice role="status">{t('popup.saved.lookup')}</Notice>
          <Notice>{t('popup.cost')}</Notice>
          <Button variant="primary fullwidth" disabled>
            {t('popup.start')}
          </Button>
        </>
      ) : lookup.state === 'error' ? (
        <>
          <Notice tone="warn" role="status">
            {t('popup.saved.lookupFailed')}
          </Notice>
          <Button variant="primary fullwidth" onClick={() => setLookupRun((n) => n + 1)}>
            {t('popup.saved.retry')}
          </Button>
        </>
      ) : showShared && sharedFound ? (
        <>
          {reason && (
            <Notice tone="warn" role="status">
              {t(`popup.unavailable.${reason}`, { h: Math.round((probe?.max_duration_ms ?? 0) / 3_600_000) })}
            </Notice>
          )}
          {gone && (
            <Notice tone="error" role="alert">
              {t('popup.shared.gone')}
            </Notice>
          )}
          {isComplete(sharedFound) ? (
            <Notice role="status">{t('popup.shared.foundComplete', { meta: savedMeta(t, lang, sharedFound) })}</Notice>
          ) : (
            <Notice role="status">
              {t('popup.shared.foundPartial', { meta: savedMeta(t, lang, sharedFound) })}
              <CovLine v={sharedFound} />
              {contShared === 'ok' && <span className="small muted">{t('popup.shared.continueNote')}</span>}
            </Notice>
          )}
          {contShared === 'diff' && <Notice role="status">{t('popup.saved.continueSourceDiff', { source: kindName(sharedFound.source_kind), other: kindName(current) })}</Notice>}
          {loading && <Notice role="status">{t('popup.saved.loading')}</Notice>}
          {loadFailed && (
            <Notice tone="warn" role="status">
              {t('popup.saved.loadFailed')}
            </Notice>
          )}
          {contShared === 'ok' ? (
            <>
              {/* 部分的共享字幕：主按钮“用这份，补上缺的部分”——复制成自己的一份再接着做（F11.3） */}
              <Button variant="primary fullwidth" id="continue-shared" disabled={!canStart || !!activeJob || loading} onClick={() => void start(undefined, false, sharedFound)}>
                {t('popup.saved.continue')}
              </Button>
              <Button variant="fullwidth" id="load-shared" disabled={loading || busy} onClick={() => void loadVersion(sharedFound)}>
                {t('popup.saved.loadOnly')}
              </Button>
            </>
          ) : (
            <Button variant="primary fullwidth" id="load-shared" disabled={loading || busy} onClick={() => void loadVersion(sharedFound)}>
              {isComplete(sharedFound) ? t('popup.shared.load') : t('popup.saved.loadOnly')}
            </Button>
          )}
          {confirmRegen ? (
            <Confirm
              title={t('popup.saved.regenTitle')}
              body={t('popup.shared.regenBody')}
              confirm={t('popup.saved.regenConfirm')}
              busy={busy}
              onConfirm={() => {
                setConfirmRegen(false);
                void start(undefined, !!own); // 自己也有一份时：新的一份，自己那份保留
              }}
              onCancel={() => setConfirmRegen(false)}
            />
          ) : (
            <Button variant="fullwidth" disabled={!canStart || !!activeJob || loading} onClick={() => setConfirmRegen(true)}>
              {t('popup.shared.useOwn')}
            </Button>
          )}
          {own && (
            <Button variant="ghost fullwidth" id="shared-back" onClick={() => setUseShared(false)}>
              {t('popup.saved.back')}
            </Button>
          )}
          {startNotes}
        </>
      ) : found ? (
        <>
          {reason && (
            <Notice tone="warn" role="status">
              {t(`popup.unavailable.${reason}`, { h: Math.round((probe?.max_duration_ms ?? 0) / 3_600_000) })}
            </Notice>
          )}
          {isComplete(found) ? (
            <Notice role="status">{t('popup.saved.foundComplete', { meta: savedMeta(t, lang, found) })}</Notice>
          ) : (
            <Notice role="status">
              {t(partialKey('popup.saved.found', found.stopped, found.untranslated_cues), { meta: savedMeta(t, lang, found), m: found.total_cues, k: found.untranslated_cues })}
              {found.untranslated_cues > 0 && <RefusedNote n={found.refused_cues} />}
              {cont === 'ok' && (
                <>
                  {' '}
                  <span className="small muted">{t('popup.saved.continueNote')}</span>
                </>
              )}
            </Notice>
          )}
          {cont === 'diff' && <Notice role="status">{t('popup.saved.continueSourceDiff', { source: kindName(found.source_kind), other: kindName(current) })}</Notice>}
          {loading && <Notice role="status">{t('popup.saved.loading')}</Notice>}
          {loadFailed && (
            <Notice tone="warn" role="status">
              {t('popup.saved.loadFailed')}
            </Notice>
          )}
          {cont === 'ok' ? (
            <>
              {/* 部分字幕：主按钮“用这份，补上缺的部分”，只处理还没有字幕的部分（F09.3，PLAN-004-v4 Q3；名称 F11.3 3.4） */}
              <Button variant="primary fullwidth" disabled={!canStart || !!activeJob || loading} onClick={() => void start(undefined, false, found)}>
                {t('popup.saved.continue')}
              </Button>
              <Button variant="fullwidth" disabled={loading || busy} onClick={() => void loadVersion(found)}>
                {t('popup.saved.loadOnly')}
              </Button>
            </>
          ) : (
            <Button variant="primary fullwidth" disabled={loading || busy} onClick={() => void loadVersion(found)}>
              {t('popup.saved.load')}
            </Button>
          )}
          {confirmRegen ? (
            <Confirm
              title={t('popup.saved.regenTitle')}
              body={t('popup.saved.regenBody')}
              confirm={t('popup.saved.regenConfirm')}
              busy={busy}
              onConfirm={() => {
                setConfirmRegen(false);
                void start(undefined, true);
              }}
              onCancel={() => setConfirmRegen(false)}
            />
          ) : (
            <Button variant="fullwidth" disabled={!canStart || !!activeJob || loading} onClick={() => setConfirmRegen(true)}>
              {t('popup.saved.regen')}
            </Button>
          )}
          {sharedFound && (
            // 自己的是部分、别人共享的更完整（原型 v8 Q3）
            <div className="alt-line" id="alt-line">
              <span>{t('popup.shared.altBetter', { cov: covText(t, sharedFound) })}</span>
              <Button variant="small" id="use-alt" onClick={() => setUseShared(true)}>
                {t('popup.shared.useAlt')}
              </Button>
            </div>
          )}
          {startNotes}
        </>
      ) : (
        <>
          {noLang && (
            <>
              <div className="source-step">
                <Icon name="close" /> {t('popup.pathNoLang')}
              </div>
              <Notice tone="warn" role="status">
                {noLangNote}
              </Notice>
            </>
          )}
          {probe && !reason && !noLang && (
            <>
              <div className="source-step active">
                <Icon name="check" /> {human ? t('popup.pathHuman') : xauto ? t('popup.pathXAuto') : t('popup.pathAudio')}
              </div>
              {human ? (
                <Notice>
                  {t('popup.humanNote')} <span className="small">{humanLangs}</span>
                </Notice>
              ) : (
                <Notice>{t(xauto ? 'popup.xautoNote' : 'popup.audioNote')}</Notice>
              )}
            </>
          )}
          {reason && (
            <Notice tone="warn" role="status">
              {t(`popup.unavailable.${reason}`, { h: Math.round((probe?.max_duration_ms ?? 0) / 3_600_000) })}
            </Notice>
          )}
          {gone && (
            <Notice tone="error" role="alert">
              {t('popup.shared.gone')}
            </Notice>
          )}
          {startNotes}
          <Notice>{t('popup.cost')}</Notice>
          <Button variant="primary fullwidth" disabled={!canStart || !!activeJob} onClick={() => void start()}>
            {t('popup.start')}
          </Button>
        </>
      )}
      {view.overlay?.connected && view.job && <OverlayToggle view={view} ended={isJobEnded(view.job.status)} />}
      {changing && (
        <Button variant="small ghost" onClick={onBack}>
          {t('popup.saved.back')}
        </Button>
      )}
    </>
  );
}

export function VideoSection({ onAuthLost }: { onAuthLost: (whileLoading?: boolean) => void }) {
  const { t } = useI18n();
  const [view, setView] = useState<VideoView | null>(null);
  /** “换语言或领域”：回到选择表单，“返回”回到原来的状态 */
  const [changing, setChanging] = useState(false);
  /** 刚把别人共享的字幕复制成自己的一份并开始补（F11.3）：任务状态里说明一句 */
  const [copiedJob, setCopiedJob] = useState<string | null>(null);
  const authLostLoading = useCallback(() => onAuthLost(true), [onAuthLost]);
  const onActive = useCallback((job: Job) => {
    setView((v) => (v ? { ...v, job, saved: null } : v));
    setChanging(false);
  }, []);
  const [gaveUp, setGaveUp] = useState(false);
  const [moved, setMoved] = useState(false);
  const [notReady, setNotReady] = useState(false);
  const alive = useRef(true);
  const load = useCallback(
    async (select?: string) => {
      for (let i = 0; i < RETRIES && alive.current; i++) {
        const v = await send<VideoView>({ type: 'detect', select }).catch(() => null);
        if (!alive.current) return;
        if (v && v.detect.status !== 'loading') {
          if (v.error === 'auth') onAuthLost();
          setView(v);
          return;
        }
        await new Promise((r) => setTimeout(r, RETRY_MS));
      }
      if (alive.current) setGaveUp(true);
    },
    [onAuthLost],
  );
  useEffect(() => {
    alive.current = true;
    void load();
    return () => {
      alive.current = false;
    };
  }, [load]);

  const movedValue = {
    moved,
    notReady,
    clear: () => {
      setMoved(false);
      setNotReady(false);
    },
    // 开始时插件暂时认不出页面上的视频：不开始，面板保留，提示先播放几秒（PLAN-006-v2-ISS-088-089-r1）
    onNotReady: () => setNotReady(true),
    // 开始时页面上的视频变了：不开始，面板重新读页面换成当前视频，并提示（ISS-088）
    onMoved: () => {
      setMoved(true);
      setView(null);
      setChanging(false);
      void load();
    },
  };
  return <MovedContext.Provider value={movedValue}>{body()}</MovedContext.Provider>;

  /** 面板内容（放在 MovedContext 里，开始类按钮可以报告“视频变了”） */
  function body() {
    if (gaveUp) return <Notice tone="warn">{t('popup.unrecognized')}</Notice>;
    if (!view)
      return (
        <Notice role="status">
          {t('popup.detecting')}
        </Notice>
      );
    const d = view.detect;
    if (d.status === 'none') return <Notice>{t('popup.noVideo')}</Notice>;
    if (d.status === 'unrecognized' || d.status === 'loading') return <Notice tone="warn">{t('popup.unrecognized')}</Notice>;
    if (d.status === 'youtube_link')
      return (
        <>
          <Notice>{t('popup.youtubeLink')}</Notice>
          <Button variant="primary fullwidth" onClick={() => void send({ type: 'openYoutube', url: d.url }).then(() => window.close())}>
            {t('popup.openYoutube')}
          </Button>
        </>
      );
    if (d.status === 'x_feed') return <FeedPosts posts={d.posts} notes={view.feedNotes ?? []} />;
    if (view.error === 'server') return <Notice tone="warn">{t('popup.serverError')}</Notice>;
    const jobDone = view.job && ['completed', 'partial'].includes(view.job.status);
    if (view.job && !['failed', 'cancelled'].includes(view.job.status) && !(changing && jobDone))
      return (
        <>
          <Target view={view} />
        <MovedNote />
          <JobStatus
            key={view.job.id}
            job={view.job}
            view={view}
            copied={copiedJob === view.job.id}
            onStopped={(job) => setView((v) => (v ? { ...v, job } : v))}
            onChange={() => setChanging(true)}
            onStarted={(job, copied) => {
              setCopiedJob(copied ? job.id : null);
              setView((v) => (v ? { ...v, job, saved: null, overlay: { connected: true, hidden: false } } : v));
              setChanging(false);
            }}
          />
        </>
      );
    if (view.saved && !changing)
      return (
        <Loaded
          view={view}
          version={view.saved}
          onChange={() => setChanging(true)}
          onStarted={(job, copied) => {
            setCopiedJob(copied ? job.id : null);
            setView({ ...view, job, saved: null, overlay: { connected: true, hidden: false } });
            setChanging(false);
          }}
        />
      );
    return (
      <Ready
        key={`${view.candidate?.key}:${changing}`}
        view={view}
        changing={changing}
        onBack={() => setChanging(false)}
        onSelect={(key) => {
          setView(null);
          setChanging(false);
          void load(key);
        }}
        onStarted={(job, copied) => {
          setCopiedJob(copied ? job.id : null);
          setView({ ...view, job, saved: null, overlay: { connected: true, hidden: false } });
          setChanging(false);
        }}
        onLoaded={(saved) => {
          setView({ ...view, saved, job: null, replay: null, overlay: { connected: true, hidden: false } });
          setChanging(false);
        }}
        onActive={onActive}
        onAuthLost={authLostLoading}
      />
    );
  }
}
