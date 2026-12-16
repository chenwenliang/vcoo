import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { ApiError, type Schemas } from '@vco/contracts';
import { languageName } from '@vco/i18n';
import { Badge, Button, CoverageBar, Modal, useI18n, useToast } from '@vco/ui';
import { api, useSession } from './app';
import { covText, dateText } from './pages/Library';
import { sourceLanguageText } from './srcLang';

type Entry = Schemas['LibraryEntry'];
type T = ReturnType<typeof useI18n>['t'];

/** 不能共享时按钮下面的说明（F11.1 第六节；门槛说明按 v2 写法 C，数字取后台给的）；来自共享的一项不显示按钮，这里不会用到 not_owner */
export function shareNote(t: T, v: Entry): string | null {
  if (v.sharing_enabled || v.share_block == null || v.share_block === 'not_owner') return null;
  if (v.share_block === 'simulated') return t('share.simulated');
  if (v.share_block === 'no_content') return t('share.noContent');
  const m = Math.round(v.share_min_ms / 6000) / 10; // 分钟，最多一位小数
  const one = m === 1 ? 'One' : ''; // 英文 1 分钟用单数（ISS-078）；中文、日文两种写法相同
  return v.coverage.total_ms ? t(`share.below${one}`, { m, p: v.share_min_percent }) : t(`share.belowNoDuration${one}`, { m });
}

/** “共享”一栏的状态：已共享（日期 起）/ 加“最近更新”（v2 第四之二节）/ 仅自己可见 */
export function sharingText(t: T, lang: Parameters<typeof dateText>[0], v: Entry): string {
  if (!v.sharing_enabled) return t('lib.private');
  if (!v.shared_at) return t('lib.sharedOn');
  const d = dateText(lang, v.shared_at);
  return v.shared_updated_at ? t('det.sharedSinceUpdated', { d, u: dateText(lang, v.shared_updated_at) }) : t('det.sharedSince', { d });
}

/** 按钮能不能点：已共享的随时可以管理；没共享的看后台给的 share_block */
export const canOpenShare = (v: Entry) => v.sharing_enabled || v.share_block == null;

/** 共享 / 管理共享 / 撤销确认（F11.1，原型 v8 已确认的三种对话框）。
 *  lines：这份有字幕的句数（详情已有）；不给时打开后读一次详情。
 *  门槛只看后台（share_block），这里不自己算。找不到（被别处删了）时提示后由调用方回资料库。 */
export function ShareDialog({ item, lines, onClose, onDone, onGone }: { item: Entry; lines?: number; onClose: () => void; onDone: (e: Entry) => void; onGone: () => void }) {
  const { t, lang } = useI18n();
  const toast = useToast();
  const nav = useNavigate();
  const loc = useLocation();
  const { reload } = useSession();
  const [n, setN] = useState<number | undefined>(lines);
  const [step, setStep] = useState<'main' | 'revoke'>('main');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [blocked, setBlocked] = useState<string | null>(null); // 后台说现在不能共享（独立审查低 4）：写原因，不给“重试”

  useEffect(() => {
    if (lines != null) return;
    let alive = true;
    api
      .get(`/library/${encodeURIComponent(item.id)}`)
      .then((d) => alive && setN(d.cue_lines))
      .catch(() => undefined); // 读不到句数不影响开关，概览里不写句数
    return () => {
      alive = false;
    };
  }, [item.id, lines]);

  const put = async (enabled: boolean) => {
    setBusy(true);
    setFailed(false);
    try {
      const r = await api.put(`/library/${encodeURIComponent(item.id)}/sharing`, { enabled });
      toast(enabled ? t('share.onDone') : t('share.offDone'));
      onDone(r.entry);
    } catch (e) {
      if (e instanceof ApiError && (e.code === 'auth.required' || e.code === 'auth.session_expired')) {
        await reload();
        nav(`/login?next=${encodeURIComponent(loc.pathname + loc.search)}`, { replace: true });
        return;
      }
      if (e instanceof ApiError && e.code === 'not_found') {
        toast(t('share.gone'));
        onGone();
        return;
      }
      setBusy(false);
      if (e instanceof ApiError && e.code === 'library.not_shareable') {
        const reason = e.details.reason as string | undefined;
        setBlocked(shareNote(t, { ...item, sharing_enabled: false, share_block: (reason ?? 'below_threshold') as Entry['share_block'] }) ?? t('error.library.not_shareable'));
        return;
      }
      setFailed(true);
    }
  };

  const c = item.coverage;
  const domain = item.domain.id === 'custom' ? (item.domain.custom_text ?? '') : t(`domain.${item.domain.id}`);
  const stats = t('share.stats', { n: n ?? '—', src: sourceLanguageText(t, lang, item), tgt: languageName(lang, item.target_language), d: domain });
  const overview = (
    <div className="share-overview" data-share-overview>
      <b translate="no">{item.title}</b>
      <p className="small muted">{stats}</p>
      {c.complete ? (
        <span>
          <Badge>{t('cov.complete')}</Badge>
        </span>
      ) : (
        <>
          <span className="cov-label small">{covText(t, c)}</span>
          <CoverageBar blocks={c.blocks} total={c.total_ms} label={covText(t, c)} />
        </>
      )}
    </div>
  );
  const error = blocked ? (
    <p className="error-text" role="alert" data-share-error>
      {blocked}
    </p>
  ) : failed ? (
    <p className="error-text" role="alert" data-share-error>
      {t('share.fail')}
    </p>
  ) : null;
  const close = busy ? () => undefined : onClose;

  if (item.sharing_enabled && step === 'revoke')
    return (
      <Modal
        title={t('share.revokeTitle')}
        open
        onClose={close}
        footer={
          <>
            <Button onClick={() => setStep('main')} disabled={busy}>
              {t('share.back')}
            </Button>
            <Button variant="primary" onClick={() => void put(false)} disabled={busy} data-revoke-yes>
              {failed ? t('common.retry') : t('share.revokeConfirm')}
            </Button>
          </>
        }
      >
        <div data-share={item.id} data-share-step="revoke">
          <p>{t('share.revokeBody')}</p>
          <div className="notice">{t('share.revokeKeep')}</div>
          {error}
        </div>
      </Modal>
    );

  if (item.sharing_enabled)
    return (
      <Modal
        title={t('share.manageTitle')}
        open
        onClose={close}
        footer={
          <>
            <Button onClick={onClose} disabled={busy}>
              {t('common.close')}
            </Button>
            <Button variant="primary" onClick={() => setStep('revoke')} disabled={busy} data-revoke>
              {t('share.revoke')}
            </Button>
          </>
        }
      >
        <div data-share={item.id} data-share-step="manage">
          {overview}
          <p data-share-state>{sharingText(t, lang, item)}</p>
          {c.complete ? null : <p className="small">{t('share.grows')}</p>}
          <div className="notice">{t('share.revokeMeaning')}</div>
        </div>
      </Modal>
    );

  return (
    <Modal
      title={t('share.title')}
      open
      onClose={close}
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            {t('common.cancel')}
          </Button>
          <Button variant="primary" onClick={() => void put(true)} disabled={busy || blocked != null} data-share-yes>
            {failed ? t('common.retry') : t('share.confirm')}
          </Button>
        </>
      }
    >
      <div data-share={item.id} data-share-step="on">
        {overview}
        <h3 className="share-h">{t('share.whatTitle')}</h3>
        <p className="small">{t('share.what')}</p>
        <h3 className="share-h">{t('share.whoTitle')}</h3>
        <p className="small">{t('share.who')}</p>
        {c.complete ? null : <p className="small">{t('share.grows')}</p>}
        <div className="notice warn">{t('share.revokeMeaning')}</div>
        {error}
      </div>
    </Modal>
  );
}
