/** 资料库与详情里的任务入口（F10.7，原型 v11）：需要处理的提示与恢复、在原站接着生成的说明框。卡片与详情共用。 */
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ApiError, type Schemas } from '@vco/contracts';
import { languageName } from '@vco/i18n';
import { Button, Icon, Modal, useI18n, useToast } from '@vco/ui';
import { api, syncExtensionLogin } from './app';
import { continueInExtension, getExtensionStatus } from './extension';
import { fmtTime } from './pages/Library';

type Entry = Schemas['LibraryEntry'];
type T = (k: string, p?: Record<string, string | number>) => string;
const PLATFORM: Record<string, string> = { youtube: 'YouTube', x: 'X' };
const CHECK_EVERY = 2000; // 恢复后每 2 秒查一次任务（Plan 3.4 ②）
const CHECKS = 5; // 最多约 10 秒
const ENDED = new Set(['completed', 'partial', 'failed', 'cancelled']);

/** 恢复后查几次任务（Plan 3.4 ②）：又回到需要处理就回调一次后停止；已结束也停止 */
function watchResume(jobId: string, onBlocked: (now: Schemas['JobOut']) => void, n = 1) {
  window.setTimeout(async () => {
    try {
      const now = await api.get(`/jobs/${encodeURIComponent(jobId)}`);
      if (now.status === 'blocked_configuration') return onBlocked(now);
      if (['completed', 'partial', 'failed', 'cancelled'].includes(now.status)) return;
    } catch {
      /* 查不到就等下一次；最后一次也查不到就停止，刷新后可见真实状态 */
    }
    if (n < CHECKS) watchResume(jobId, onBlocked, n + 1);
  }, CHECK_EVERY);
}

export const isBlocked = (v: Entry) => v.job?.status === 'blocked';

/** 出问题的原因：语音识别服务出问题时用“语音识别服务…”文字（与面板同一套，ISS-051） */
export function jobReason(t: T, code: string | null | undefined, purpose?: string | null): string {
  if (!code) return '';
  if (purpose === 'asr') {
    const asr = t(`job_error.asr.${code}`);
    if (asr !== `job_error.asr.${code}`) return asr;
  }
  return t(`job_error.${code}`);
}

/** “需要处理”：写原因，给“前往配置”“恢复”（用户 2026-10-15 选 A）。
 *  恢复成功后立刻重新取数据（这份字幕按进行中显示，提示条随之消失、焦点到页面主体）；之后每 2 秒查一次任务、最多约 10 秒，
 *  又回到需要处理就提示“还是没法继续”、再取一次数据，焦点回到“恢复”。查询不依赖提示条是否还在页面上。
 *  onChanged：重新取这一页的数据。 */
export function JobNotice({ v, withLang, onChanged }: { v: Entry; withLang: boolean; onChanged: () => Promise<void> }) {
  const { t, lang } = useI18n();
  const toast = useToast();
  const nav = useNavigate();
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const job = v.job!;
  const reason = jobReason(t, job.error_code, job.error_purpose);

  const resume = async () => {
    setErr('');
    setBusy(true);
    try {
      await api.post(`/jobs/${encodeURIComponent(job.id)}/resume`);
    } catch (e) {
      setBusy(false);
      if (e instanceof ApiError && (e.code === 'auth.required' || e.code === 'auth.session_expired')) {
        nav(`/login?next=${encodeURIComponent(location.pathname + location.search)}`, { replace: true });
        return;
      }
      setErr(t('popup.resumeFailed'));
      return;
    }
    toast(job.source_path === 'audio' ? t('job.resumedAudio') : t('job.resumed'));
    document.getElementById('main')?.focus({ preventScroll: true }); // 提示条随后消失：焦点放到页面主体（原型 v11）
    void onChanged().finally(() => setBusy(false)); // 提示条还在（又卡住）时“恢复”可以再点（独立审查中 2）
    watchResume(job.id, (now) => {
      toast(t('job.stillBlocked', { reason: jobReason(t, now.error_code, now.error_purpose) }));
      void onChanged().then(() => window.setTimeout(() => document.querySelector<HTMLButtonElement>(`[data-resume="${job.id}"]`)?.focus(), 0));
    });
  };

  return (
    <div className="notice warn job-notice" data-job={v.id} role="alert">
      <span>{withLang ? t('job.blockedLine', { l: languageName(lang, v.target_language), reason }) : reason}</span>
      <span className="row wrap job-actions">
        <Button className="small" onClick={() => nav('/settings')} data-configure>
          {t('popup.configure')}
        </Button>
        <Button className="small" onClick={() => void resume()} disabled={busy} data-resume={job.id}>
          {t('job.resume')}
        </Button>
      </span>
      {err ? (
        <span className="error-text" data-resume-error>
          {err}
        </span>
      ) : null}
    </div>
  );
}

/** 在原站接着生成（F10.7-v2，原型 PROTO-001-v12）：请插件打开原视频、跳到 continue_at_ms 并自动开始接着生成（不用再开面板）。
 *  有没结束的任务时先说明会停止它（Q1）；插件没装 / 停用 / 太旧时只给“只打开原视频”。网站不预先标成“正在生成”。
 *  是否显示这一项只看后台给的 continue_at_ms（与插件开始任务同一个判断）。 */
export function ContinueDialog({ v, open, onClose, replayUrl }: { v: Entry; open: boolean; onClose: () => void; replayUrl: (canonicalUrl: string, versionId: string, ms: number) => string }) {
  const { t } = useI18n();
  const toast = useToast();
  const [mode, setMode] = useState<'checking' | 'ready' | 'noext' | 'blocked'>('checking');
  const [other, setOther] = useState<Schemas['JobOut'] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const p = PLATFORM[v.video.platform] ?? v.video.platform;
  const ms = v.continue_at_ms ?? 0;
  const url = replayUrl(v.video.canonical_url, v.subtitle_version_id, ms);
  useEffect(() => {
    if (!open) return;
    let alive = true;
    void (async () => {
      const [ext, jobs] = await Promise.all([getExtensionStatus(), api.get('/jobs?limit=20').catch(() => ({ items: [] }))]);
      if (!alive) return;
      setOther(jobs.items.find((j) => !ENDED.has(j.status) && j.version_id !== v.subtitle_version_id) ?? null);
      setMode(ext ? 'ready' : 'noext');
    })();
    return () => {
      alive = false;
    };
  }, [open, v.subtitle_version_id]);
  const close = () => {
    setMode('checking');
    setErr('');
    onClose();
  };
  /** 只打开原视频（没装插件，或插件没登录时退回到普通的回看链接） */
  const openOnly = () => {
    const w = window.open(url, '_blank');
    if (w) {
      w.opener = null;
      close();
    } else setMode('blocked');
  };
  const go = async () => {
    setBusy(true);
    setErr('');
    const ext = await getExtensionStatus();
    if (ext && !ext.loggedIn) await syncExtensionLogin().catch(() => false); // 网站已登录：让插件跟随登录
    const r = await continueInExtension(v.subtitle_version_id, ms, other?.id);
    setBusy(false);
    if (r?.ok) {
      toast(t('cont.opened'));
      close();
    } else if (!r) setMode('noext');
    else if (r.reason === 'login') openOnly(); // 插件仍没登录：只打开原视频，登录后只加载、不自动开始
    else setErr(t('cont.fail'));
  };
  const switchNote = other ? t('cont.switch', { title: other.title || other.video?.canonical_url || '', s: other.status === 'blocked_configuration' ? t('job.blocked') : t('cont.stateRunning') }) : '';
  return (
    <Modal
      title={mode === 'blocked' ? t('src.blockedTitle') : t('cont.title')}
      open={open}
      onClose={close}
      footer={
        <>
          <Button onClick={close}>{t('common.cancel')}</Button>
          {mode === 'blocked' ? (
            <a className="btn primary" href={url} target="_self" data-manual-open>
              <Icon name="external" />
              {t('src.manual')}
            </a>
          ) : mode === 'noext' ? (
            <Button variant="primary" onClick={openOnly} data-cont-only>
              <Icon name="external" />
              {t('cont.openOnly', { p })}
            </Button>
          ) : (
            <Button variant="primary" onClick={() => void go()} disabled={mode === 'checking' || busy} data-cont-go>
              <Icon name="play" />
              {t('cont.go')}
            </Button>
          )}
        </>
      }
    >
      {mode === 'blocked' ? (
        <>
          <p>{t('src.blocked')}</p>
          <p className="small muted source-link" translate="no">
            {url}
          </p>
        </>
      ) : mode === 'noext' ? (
        <>
          <div className="notice warn" data-noext>
            {t('cont.noExt')}
          </div>
          <p className="small muted">{t('cont.noExtNote')}</p>
        </>
      ) : (
        <>
          <p data-cont-auto>{t('cont.auto', { p, a: fmtTime(ms) })}</p>
          <p className="small muted">{t('cont.cost')}</p>
          {switchNote ? (
            <div className="notice warn" data-switch>
              {switchNote}
            </div>
          ) : null}
          {err ? (
            <p className="error-text" role="alert" data-cont-error>
              {err}
            </p>
          ) : null}
        </>
      )}
    </Modal>
  );
}
