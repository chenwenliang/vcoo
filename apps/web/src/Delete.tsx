import { useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { ApiError, type Schemas } from '@vco/contracts';
import { Button, Modal, useI18n, useToast } from '@vco/ui';
import { api, useSession } from './app';
import { versionLabel } from './grouping';

type Entry = Schemas['LibraryEntry'];

/** 删除 / 移除（F10.5，PLAN-005-v4-F10.5-v2；原型 v8 第三节 6，文字按 Plan 第六节）。
 *  资料库卡片（videoId）：这个视频你的全部字幕，列出会删哪几种语言（Q1）；详情（item）：当前页签这一份。
 *  自己生成的：删除后从你的资料库和账户消失，有译文的匿名留给平台（模拟生成的除外，docs/reference/api.md 4.9）；来自共享的：只移除你的这一项。
 *  删除后再点（网络重试时第一次其实已成功）返回“找不到”：当作已删除。 */
export function DeleteDialog({ item, videoId, versions, onClose, onDone }: { item: Entry; videoId?: string; versions: Entry[]; onClose: () => void; onDone: () => void }) {
  const { t, lang } = useI18n();
  const toast = useToast();
  const nav = useNavigate();
  const loc = useLocation();
  const { reload } = useSession();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const scope = videoId ? versions : [item];
  const mine = scope.filter((v) => v.origin === 'mine');
  const shared = scope.filter((v) => v.origin === 'shared');
  const removing = mine.length === 0;
  const running = mine.some((v) => v.job != null);
  const title = removing ? t('del.removeTitle') : scope.length > 1 ? t('del.videoTitle') : t('del.title');
  const names = (vs: Entry[]) => vs.map((v) => versionLabel(t, lang, v, versions)).join(t('common.sep'));

  const go = async () => {
    setBusy(true);
    setFailed(false);
    try {
      await api.del(videoId ? `/library/videos/${encodeURIComponent(videoId)}` : `/library/${encodeURIComponent(item.id)}`);
    } catch (e) {
      if (e instanceof ApiError && (e.code === 'auth.required' || e.code === 'auth.session_expired')) {
        await reload();
        nav(`/login?next=${encodeURIComponent(loc.pathname + loc.search)}`, { replace: true });
        return;
      }
      if (!(e instanceof ApiError && e.code === 'not_found')) {
        setBusy(false);
        setFailed(true);
        return;
      }
    }
    toast(removing ? t('del.removed') : t('del.done'));
    onDone();
  };

  return (
    <Modal
      title={title}
      open
      onClose={busy ? () => undefined : onClose}
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            {t('common.cancel')}
          </Button>
          <Button variant="primary" onClick={() => void go()} disabled={busy} data-del-yes>
            {failed ? t('common.retry') : removing ? t('del.removeConfirm') : t('del.confirm')}
          </Button>
        </>
      }
    >
      <div data-delete={videoId ?? item.id}>
        <p translate="no">
          <b>{item.title}</b>
          {scope.length === 1 ? ` · ${versionLabel(t, lang, item, versions)}` : ''}
        </p>
        {scope.length > 1 ? (
          <ul className="small del-list" data-del-list>
            {mine.length ? <li>{t('del.listDelete', { l: names(mine) })}</li> : null}
            {shared.length ? <li>{t('del.listRemove', { l: names(shared) })}</li> : null}
          </ul>
        ) : null}
        <p data-del-body>{removing ? t('del.removeBody') : t('del.body')}</p>
        {running ? (
          <div className="notice warn" data-del-running>
            {t('del.running')}
          </div>
        ) : null}
        {failed ? (
          <p className="error-text" role="alert" data-del-error>
            {t('del.fail')}
          </p>
        ) : null}
      </div>
    </Modal>
  );
}
