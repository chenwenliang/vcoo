/** 后台共用小部件（照已确认原型 PROTO-002-v3 的类名与结构；用户网站的同类部件不动，F18.1 Q2）。 */
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState, type ReactNode } from 'react';
import { get } from './api';
import { useT } from './i18n';

const PATHS: Record<string, string> = {
  activity: 'M3 12h4l3-8 4 16 3-8h4',
  dashboard: 'M4 13h6v7H4z M14 4h6v16h-6z M4 4h6v5H4z',
  ops: 'M12 20a8 8 0 1 1 8-8 M12 12l4-3 M4 20h16',
  users: 'M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8 M2 21c0-4 3-6 7-6s7 2 7 6 M16 3a4 4 0 0 1 0 8 M18 15c2 .6 4 2.4 4 6',
  content: 'M4 5h16v15H4z M8 5v15 M4 9h16',
  models: 'M12 2 3 7l9 5 9-5-9-5z M3 12l9 5 9-5 M3 17l9 5 9-5',
  usage: 'M3 20h18 M6 16V9 M11 16V5 M16 16v-4 M21 16V8',
  config: 'M4 6h16v12H4z M4 7l8 6 8-6',
  release: 'M12 3v12 M7 10l5 5 5-5 M4 20h16',
  perm: 'M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6z M9 12l2 2 4-4',
  audit: 'M6 3h9l4 4v14H6z M9 10h7 M9 14h7 M9 18h4',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14 M20 20l-4-4',
  close: 'm6 6 12 12M18 6 6 18',
  check: 'm5 12 4 4L20 5',
  logout: 'M15 4h4v16h-4 M10 8l-4 4 4 4 M6 12h10',
  up: 'm6 15 6-6 6 6',
  down: 'm6 9 6 6 6-6',
  alert: 'M12 3 2 21h20z M12 10v5 M12 18v.5',
};

export function Icon({ name }: { name: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={PATHS[name]} />
    </svg>
  );
}

export function Logo() {
  const { t } = useT();
  return (
    <span className="logo">
      <span className="logo-mark">
        <Icon name="activity" />
      </span>
      <span className="wordmark">vco</span>
      <span className="admin-badge">{t('app.short')}</span>
    </span>
  );
}

export function Field({ id, label, hint, error, children }: { id: string; label: string; hint?: string; error?: string; children: ReactNode }) {
  return (
    <label className="field" htmlFor={id}>
      {label}
      {children}
      {hint ? <small id={`${id}-hint`}>{hint}</small> : null}
      <span className="field-error" id={`${id}-err`} role="alert" hidden={!error}>
        {error}
      </span>
    </label>
  );
}

export const PwInput = forwardRef<HTMLInputElement, { id: string; value: string; onChange: (v: string) => void; onBlur?: () => void; autoComplete: string; invalid: boolean }>(
  function PwInput({ id, value, onChange, onBlur, autoComplete, invalid }, ref) {
    const { t, lang } = useT();
    const [show, setShow] = useState(false);
    const SHORT = lang === 'zh' ? ['显示', '隐藏'] : ['Show', 'Hide'];
    return (
      <span className="pw-field">
        <input id={id} ref={ref} type={show ? 'text' : 'password'} autoComplete={autoComplete} maxLength={128} value={value} onChange={(e) => onChange(e.target.value)} onBlur={onBlur} aria-invalid={invalid} aria-describedby={`${id}-err`} />
        <button type="button" className="pw-toggle" aria-pressed={show} aria-label={t(show ? 'login.pwHide' : 'login.pwShow')} onClick={() => setShow(!show)}>
          {SHORT[show ? 1 : 0]}
        </button>
      </span>
    );
  },
);

export interface CaptchaHandle {
  reload: (focus?: boolean) => void;
  value: () => { captcha_id: string; captcha_answer: string };
  focus: () => void;
}

/** 校验码：后端画图（GET /admin/captcha），每张只能用一次；提交失败后由调用方 reload。 */
export const Captcha = forwardRef<CaptchaHandle, { invalid: boolean; onInput: () => void }>(function Captcha({ invalid, onInput }, ref) {
  const { t } = useT();
  const [img, setImg] = useState<{ id: string; src: string } | null>(null);
  const [failed, setFailed] = useState(false);
  const [answer, setAnswer] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const seq = useRef(0);
  const load = useCallback(async (focus?: boolean) => {
    const n = ++seq.current;
    setAnswer('');
    try {
      const r = await get('/captcha');
      if (n !== seq.current) return; // 连点“换一张”：只用最后一次取到的
      setImg({ id: r.captcha_id, src: r.image });
      setFailed(false);
    } catch {
      if (n !== seq.current) return;
      setImg(null);
      setFailed(true);
    }
    if (focus) input.current?.focus();
  }, []);
  useEffect(() => {
    if (seq.current === 0) void load(); // 打开页面只取一张（开发模式下效果会执行两次）
  }, [load]);
  useImperativeHandle(ref, () => ({ reload: (f) => void load(f), value: () => ({ captcha_id: img?.id ?? '', captcha_answer: answer.trim() }), focus: () => input.current?.focus() }), [img, answer, load]);
  return (
    <span className="captcha">
      <input
        id="cap"
        ref={input}
        autoComplete="off"
        maxLength={8}
        placeholder={t('login.captchaPh')}
        value={answer}
        onChange={(e) => {
          setAnswer(e.target.value);
          onInput();
        }}
        aria-invalid={invalid}
        aria-describedby="cap-err"
      />
      {img ? <img id="cap-img" src={img.src} alt={t('login.captchaAlt')} width={140} height={48} /> : <span className="captcha-ph">{failed ? t('login.captchaLoadFail') : t('common.loading')}</span>}
      <button type="button" className="btn small" id="cap-new" onClick={() => void load(true)}>
        {t('login.captchaNew')}
      </button>
    </span>
  );
});

/** 弹窗：原生 showModal（Esc 关闭、焦点留在弹窗里），关闭后焦点回到打开它的按钮。 */
export function Dialog({ id = 'dlg', title, children, error, ok, okClass = 'primary', busy, okDisabled, cancel = true, drawer, wide, onOk, onClose }: {
  id?: string;
  drawer?: boolean; // 右侧抽屉（用户详情）
  wide?: boolean; // 宽弹窗（模型的新增 / 编辑，F18.4）
  title: ReactNode;
  children: ReactNode;
  error?: string;
  ok?: string;
  okClass?: string;
  busy?: boolean;
  okDisabled?: boolean; // 例如删除前要先勾选“我知道删除后无法恢复”（F18.3）
  cancel?: boolean;
  onOk?: () => void;
  onClose: () => void;
}) {
  const { t } = useT();
  const ref = useRef<HTMLDialogElement>(null);
  const opener = useRef<Element | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    opener.current = document.activeElement;
    const d = ref.current!;
    d.showModal();
    // Esc：交给调用方关闭（由它卸载弹窗）。不用 close 事件：它是排队触发的，开发模式下效果重跑时会误关刚打开的弹窗
    const onCancel = (e: Event) => {
      e.preventDefault();
      closeRef.current();
    };
    d.addEventListener('cancel', onCancel);
    return () => {
      d.removeEventListener('cancel', onCancel);
      if (d.open) d.close();
      const o = opener.current as HTMLElement | null;
      if (o && document.contains(o)) o.focus();
    };
  }, []);
  return (
    <dialog id={id} ref={ref} className={drawer ? 'drawer' : wide ? 'wide' : undefined} aria-labelledby={`${id}-t`}>
      <div className="modal-head">
        <h2 id={`${id}-t`}>{title}</h2>
        <button type="button" className="icon-btn" aria-label={t('common.close')} onClick={onClose}>
          <Icon name="close" />
        </button>
      </div>
      <div className="modal-body">
        {children}
        <p className="form-error" id={`${id}-err`} role="alert">
          {error}
        </p>
      </div>
      {ok || cancel ? (
        <div className="modal-footer">
          {cancel ? (
            <button type="button" className="btn" onClick={onClose}>
              {t(ok ? 'common.cancel' : 'common.close')}
            </button>
          ) : null}
          {ok ? (
            <button type="button" className={`btn ${okClass}`} id={`${id}-ok`} disabled={busy || okDisabled} onClick={onOk}>
              {busy ? t('common.saving') : ok}
            </button>
          ) : null}
        </div>
      ) : null}
    </dialog>
  );
}

let toastTimer: ReturnType<typeof setTimeout> | undefined;
export function toast(msg: string) {
  let el = document.getElementById('toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    el.setAttribute('role', 'status');
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el!.classList.remove('visible'), 3000);
}

export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
    } catch {
      /* 复制不了时用户可手动选中 */
    }
    ta.remove();
  }
}

/** 只显示一次的新密码。 */
export function PasswordOnce({ title, body, password, onClose }: { title: string; body: ReactNode; password: string; onClose: () => void }) {
  const { t } = useT();
  const [copied, setCopied] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  useEffect(() => btn.current?.focus(), []);
  return (
    <Dialog title={title} cancel={false} ok={t('users.newPwDone')} okClass="" onOk={onClose} onClose={onClose}>
      <p>{body}</p>
      <div className="new-pw">
        <code id="new-pw">{password}</code>
        <button
          type="button"
          className="btn small"
          id="pw-copy"
          ref={btn}
          onClick={() => {
            void copyText(password);
            setCopied(true);
          }}
        >
          {t(copied ? 'common.copied' : 'common.copy')}
        </button>
      </div>
    </Dialog>
  );
}

/** 时间按管理员浏览器所在时区显示（YYYY-MM-DD HH:mm）。 */
export function fmtTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
