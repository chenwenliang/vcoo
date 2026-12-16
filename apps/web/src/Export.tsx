import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { ApiError, type Schemas } from '@vco/contracts';
import { Button, Icon, Modal, useI18n, useToast } from '@vco/ui';
import { api, useSession } from './app';
import { versionLabel } from './grouping';
import { covText, fmtTime } from './pages/Library';

type Entry = Schemas['LibraryEntry'];
type ExportOut = Schemas['ExportOut'];
type Fmt = 'srt' | 'txt';

/** 预览：开头 14 行；TXT 第一个缺口在后面时把它也露出来（原型 v8） */
function preview(content: string, fmt: Fmt, gapText: string): string {
  const full = content.split('\n');
  if (fmt === 'txt') {
    const gi = full.findIndex((l) => l === gapText);
    if (gi > 14) return [...full.slice(0, 10), '…', ...full.slice(gi - 2, gi + 3), '…'].join('\n');
  }
  return full.length > 14 ? `${full.slice(0, 14).join('\n')}\n…` : content;
}

/** 导出双语字幕（F10.3，原型 v8 导出对话框）：详情导出当前页签那一份，资料库卡片导出主要那一份（Q1）。
 *  文件由后台按界面语言写好；打开时取一次，预览与下载是同一份内容。 */
export function ExportDialog({ item, versions, open, onClose }: { item: Entry; versions: Entry[]; open: boolean; onClose: () => void }) {
  const { t, lang } = useI18n();
  const toast = useToast();
  const nav = useNavigate();
  const loc = useLocation();
  const { reload } = useSession();
  const [fmt, setFmt] = useState<Fmt>('srt');
  const [file, setFile] = useState<ExportOut | null>(null);
  const [failed, setFailed] = useState<false | 'retry' | 'empty'>(false);
  const [consent, setConsent] = useState(false);
  const seq = useRef(0);
  // 取到文件后以文件那一刻的覆盖情况为准（页面停留期间任务可能已完成或有了新内容，独立审查低 6）
  const c = file?.coverage ?? item.coverage;
  const part = !c.complete;

  const fetchFile = useCallback(async () => {
    const my = ++seq.current;
    setFile(null);
    setFailed(false);
    try {
      const out = await api.get(`/library/${encodeURIComponent(item.id)}/export?format=${fmt}&lang=${lang}`);
      if (my === seq.current) setFile(out);
    } catch (e) {
      if (my !== seq.current) return;
      if (e instanceof ApiError && (e.code === 'auth.required' || e.code === 'auth.session_expired')) {
        await reload();
        nav(`/login?next=${encodeURIComponent(loc.pathname + loc.search)}`, { replace: true });
        return;
      }
      // 一句都没有（例如任务刚开始、还没有定稿的句子）：说明原因，不给重试
      setFailed(e instanceof ApiError && e.code === 'library.nothing_to_export' ? 'empty' : 'retry');
    }
  }, [item.id, fmt, lang, reload, nav, loc.pathname, loc.search]);

  useEffect(() => {
    if (open) void fetchFile();
  }, [open, fetchFile]);

  useEffect(() => {
    if (!open) {
      seq.current++;
      setFmt('srt');
      setConsent(false);
    }
  }, [open]);

  const save = () => {
    if (!file) return;
    const url = URL.createObjectURL(new Blob(['﻿' + file.content], { type: 'text/plain;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = file.file_name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    onClose();
    toast(t('exp.done', { name: file.file_name }));
  };

  const gaps = c.gaps.map(([s, e]) => `${fmtTime(s)}–${fmtTime(e)}`).join(t('common.sep'));
  const notice = c.gaps.length ? t('exp.partial', { gaps }) : c.label === 'untranslated' ? t('exp.partialFailed', { k: c.untranslated_cues }) : t('exp.partialState', { s: covText(t, c) });
  const which = `${versionLabel(t, lang, item, versions)} · ${c.complete ? t('cov.complete') : covText(t, c)}`;

  return (
    <Modal
      title={t('exp.title')}
      open={open}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>{t('common.cancel')}</Button>
          {failed === 'retry' ? (
            <Button variant="primary" onClick={() => void fetchFile()} data-exp-retry>
              <Icon name="refresh" />
              {t('common.retry')}
            </Button>
          ) : (
            <Button variant="primary" onClick={save} disabled={!file || (part && !consent)} data-exp-download>
              <Icon name="download" />
              {t('exp.download')}
            </Button>
          )}
        </>
      }
    >
      <div data-export={item.id}>
        <p translate="no">
          <b>{item.title}</b>
        </p>
        <p className="small muted" data-exp-which>
          {which}
        </p>
        <label className="field">
          {t('exp.format')}
          <select id="exp-fmt" value={fmt} onChange={(e) => setFmt(e.target.value as Fmt)}>
            <option value="srt">{t('exp.srt')}</option>
            <option value="txt">{t('exp.txt')}</option>
          </select>
          <small>{fmt === 'srt' ? t('exp.srtNote') : t('exp.txtNote')}</small>
        </label>
        {part ? (
          <div className="notice warn" data-exp-partial>
            {notice}
          </div>
        ) : null}
        <p className="small muted">
          {t('exp.file')}{' '}
          <span className="tc" id="exp-name" translate="no">
            {file?.file_name ?? '…'}
          </span>
        </p>
        <pre className="export-preview" id="exp-preview" translate="no" aria-busy={!file && !failed}>
          {file ? preview(file.content, fmt, t('det.gap')) : failed ? '' : t('exp.loading')}
        </pre>
        {part ? (
          <label className="row small check-row">
            <input type="checkbox" id="exp-consent" style={{ width: 'auto' }} checked={consent} onChange={(e) => setConsent(e.target.checked)} />
            {t('exp.consent')}
          </label>
        ) : null}
        <div className="error-text" id="exp-error" role="alert">
          {failed === 'retry' ? t('exp.fail') : failed === 'empty' ? t('error.library.nothing_to_export') : ''}
        </div>
      </div>
    </Modal>
  );
}
