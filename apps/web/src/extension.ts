/**
 * 网站 ↔ 插件桥（F16.3、F04.4）。插件只对已登记的网站来源开放（manifest externally_connectable），
 * 只返回安装方式、版本（含构建编号）、是否固定、是否登录、连的后端地址，不返回令牌或账户信息。
 * 插件被停用或未安装时，Chrome 报“找不到接收方”，网站视为未安装（需求 3.1）。
 */

export interface ExtensionStatus {
  installed: true;
  version: string;
  /** 构建编号（F16.5，开发版插件过旧提示）；本功能之前构建的插件没有 */
  build?: string | null;
  installType: 'normal' | 'development' | 'other';
  pinned: boolean | null; // null：浏览器不支持读取
  loggedIn: boolean;
  serverOrigin: string;
}

const IDS: string[] = (import.meta.env.VITE_VCO_EXTENSION_IDS ?? '').split(',').map((s: string) => s.trim()).filter(Boolean);

/**
 * 自建服务的插件专用登录窗口（chrome.identity.launchWebAuthFlow）回调地址：只接受构建时登记的 VCO 插件，
 * 不把一次性登录码交给别的插件（M4.8 F4）。
 */
export function isVcoExtensionRedirect(url: string, ids: readonly string[] = IDS): boolean {
  const m = /^https:\/\/([a-p]{32})\.chromiumapp\.org\/[\w/-]*$/.exec(url);
  return !!m && ids.includes(m[1]);
}

function runtime(): typeof chrome.runtime | undefined {
  return typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.sendMessage === 'function' ? chrome.runtime : undefined;
}

function sendTo<T>(id: string, msg: unknown, timeoutMs = 3000): Promise<T | undefined> {
  const rt = runtime();
  if (!rt) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), timeoutMs);
    try {
      rt.sendMessage(id, msg, (resp: T) => {
        clearTimeout(timer);
        // 读取 lastError 以免控制台报未处理错误；未安装/停用时 resp 为 undefined
        void chrome.runtime.lastError;
        resolve(resp);
      });
    } catch {
      clearTimeout(timer);
      resolve(undefined);
    }
  });
}

async function first<T>(msg: unknown, timeoutMs?: number): Promise<{ id: string; resp: T } | undefined> {
  for (const id of IDS) {
    const resp = await sendTo<T>(id, msg, timeoutMs);
    if (resp !== undefined) return { id, resp };
  }
  return undefined;
}

export async function getExtensionStatus(): Promise<ExtensionStatus | null> {
  const r = await first<ExtensionStatus>({ type: 'vco.status' });
  return r?.resp?.installed ? r.resp : null;
}

export async function sendLoginCode(code: string): Promise<{ ok: boolean; popupOpened?: boolean; error?: string } | null> {
  const r = await first<{ ok: boolean; popupOpened?: boolean; error?: string }>({ type: 'vco.auth.code', code }, 15000);
  return r?.resp ?? null;
}

export async function notifyUiLang(lang: string): Promise<void> {
  await first({ type: 'vco.setUiLang', lang }, 1500);
}

export async function notifyLogout(): Promise<void> {
  await first({ type: 'vco.logout' }, 3000);
}

export async function switchServer(serverOrigin: string): Promise<boolean> {
  const r = await first<{ ok: boolean }>({ type: 'vco.setServer', serverOrigin }, 5000);
  return !!r?.resp?.ok;
}

export function isDesktopChrome(ua = navigator.userAgent): boolean {
  const isChrome = /Chrome\/\d+/.test(ua) && !/Edg\/|OPR\/|SamsungBrowser|Brave/.test(ua);
  const mobile = /Android|iPhone|iPad|Mobile/.test(ua);
  return isChrome && !mobile;
}

/** 网站已登录、插件未登录时，让插件跟随网站登录。返回是否成功。 */
export async function syncLoginToExtension(issueCode: (challenge: string) => Promise<string>): Promise<boolean> {
  const status = await getExtensionStatus();
  if (!status) return false;
  if (status.loggedIn) return true;
  const begin = await first<{ challenge: string }>({ type: 'vco.login.begin' });
  if (!begin?.resp?.challenge) return false;
  let code: string;
  try {
    code = await issueCode(begin.resp.challenge);
  } catch {
    return false;
  }
  const r = await sendTo<{ ok: boolean }>(begin.id, { type: 'vco.auth.code', code }, 15000);
  return !!r?.ok;
}

/**
 * 资料库“在原站接着生成”（F10.7-v2）：请插件打开原视频并自动开始接着生成这一份。
 * stopActive：说明框里写明会停止的那个没结束的任务（Q1），插件只停止这一个。
 * 返回 undefined：插件没装、停用或版本太旧（不认识这个请求）。
 */
export async function continueInExtension(versionId: string, ms: number, stopActive?: string): Promise<{ ok: boolean; reason?: string } | undefined> {
  const r = await first<{ ok: boolean; reason?: string }>({ type: 'vco.continue', versionId, ms, stopActive }, 20000);
  return r?.resp;
}
