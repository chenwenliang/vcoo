/** 后台接口调用（F18.1；接口见 docs/reference/api.md 第六节、api-admin-ops.md 第七节）：CSRF 读后台自己的 Cookie；错误码按后台语言包显示。 */
import { ApiError, createClient, readCookie, type ApiArgs, type ApiBodyArgs, type ApiMethod, type ApiPath, type ApiResponse } from '@vco/contracts';

export { ApiError };

export const api = createClient({ baseUrl: '', csrf: () => readCookie('vco_admin_csrf') });
/** 定时自动请求：服务器不把它算作“操作”（ISS-181 S4 修订 4） */
const bgApi = createClient({ baseUrl: '', csrf: () => readCookie('vco_admin_csrf'), fetchImpl: (url, init) => fetch(url, { ...init, headers: { ...(init?.headers as Record<string, string>), 'x-vco-background': '1' } }) });

/** 每次后台请求后通知（用于 30 分钟不操作的计时：服务器按最后一次请求算）。background：定时自动请求，不算操作。 */
const listeners = new Set<(e: ApiError | null, background: boolean) => void>();
export function onRequest(fn: (e: ApiError | null, background: boolean) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export async function call<T>(p: Promise<T>, background = false): Promise<T> {
  try {
    const r = await p;
    listeners.forEach((f) => f(null, background));
    return r;
  } catch (e) {
    const err = e instanceof ApiError ? e : new ApiError('network', 0, true);
    listeners.forEach((f) => f(err, background));
    throw err;
  }
}

// 后台接口的路径不带 /admin（运行时加上前缀交给 api）；路径、请求内容、返回内容按接口清单核对（B1，ISS-140）
type Admin<P extends string> = `/admin${P}`;
export type AdminPath<M extends ApiMethod> = ApiPath<M> extends infer X ? (X extends `/admin${infer R}` ? R : never) : never;
/** 给包装了 get 等的函数用：对不上具体后台接口的路径要求多传一个 never 参数（类型检查时报错） */
export type AdminArgs<P extends string, M extends ApiMethod, Rest extends unknown[]> = ApiArgs<Admin<P>, M, Rest>;
/** 后台接口成功时的返回内容 */
export type AdminResponse<P extends string, M extends ApiMethod> = ApiResponse<Admin<P>, M>;
type Raw = Record<'get' | 'post' | 'put' | 'del' | 'upload', (p: string, b?: unknown) => Promise<unknown>>;

export const get = ((path: string) => call((api as unknown as Raw).get(`/admin${path}`))) as <P extends AdminPath<'get'>>(path: P, ...args: ApiArgs<Admin<P>, 'get', []>) => Promise<ApiResponse<Admin<P>, 'get'>>;
/** 定时自动请求用的 get（不算操作） */
export const bgGet = ((path: string) => call((bgApi as unknown as Raw).get(`/admin${path}`), true)) as <P extends AdminPath<'get'>>(path: P, ...args: ApiArgs<Admin<P>, 'get', []>) => Promise<ApiResponse<Admin<P>, 'get'>>;
export const post = ((path: string, body?: unknown) => call((api as unknown as Raw).post(`/admin${path}`, body ?? {}))) as <P extends AdminPath<'post'>>(path: P, ...args: ApiArgs<Admin<P>, 'post', ApiBodyArgs<Admin<P>, 'post'>>) => Promise<ApiResponse<Admin<P>, 'post'>>;
export const put = ((path: string, body: unknown) => call((api as unknown as Raw).put(`/admin${path}`, body))) as <P extends AdminPath<'put'>>(path: P, ...args: ApiArgs<Admin<P>, 'put', ApiBodyArgs<Admin<P>, 'put'>>) => Promise<ApiResponse<Admin<P>, 'put'>>;
export const del = ((path: string) => call((api as unknown as Raw).del(`/admin${path}`))) as <P extends AdminPath<'delete'>>(path: P, ...args: ApiArgs<Admin<P>, 'delete', []>) => Promise<ApiResponse<Admin<P>, 'delete'>>;
export const upload = ((path: string, file: Blob) => call((api as unknown as Raw).upload(`/admin${path}`, file))) as <P extends AdminPath<'post'>>(path: P, ...args: ApiArgs<Admin<P>, 'post', [file: Blob]>) => Promise<ApiResponse<Admin<P>, 'post'>>;

/** 错误码 → 后台语言包键；网络失败用“网络连接失败…已填的内容还在”。 */
export function errorKey(e: unknown): string {
  const code = e instanceof ApiError ? e.code : 'network';
  if (code === 'network' || code === 'request.network') return 'common.network';
  return `error.${code}`;
}
