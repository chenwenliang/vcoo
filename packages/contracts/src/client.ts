/** 说明书：docs/reference/modules.md 2.1；出错时的 ApiError 见 errors.md 第二节（改这里时同步更新）。 */
import type { paths } from './api';

// ---- 按接口清单核对调用（B1，ISS-140）：只是类型，运行时不变 ----
export type ApiMethod = 'get' | 'post' | 'patch' | 'put' | 'delete';
type Method = ApiMethod;
type Short<K> = K extends `/api/v1${infer R}` ? R : never;
type Tpl<S extends string> = S extends `${infer A}{${string}}${infer B}` ? `${A}${string}${Tpl<B>}` : S;
type Seg<S extends string> = S extends `${infer A}/${infer B}` ? [A, ...Seg<B>] : [S];
type NoQuery<P extends string> = P extends `${infer A}?${string}` ? A : P;
type With<M extends Method> = { [K in keyof paths]: paths[K] extends Record<M, object> ? K : never }[keyof paths] & string;
/** 这种请求方法能用的路径 */
export type ApiPath<M extends Method> = Tpl<Short<With<M>>> | `${Tpl<Short<With<M>>>}?${string}`;
// 段数相同才比较，免得 `${string}` 跨过 “/” 把 /jobs/{id} 和 /jobs/{id}/cancel 混为一谈；
// 固定路径优先（/prices/rates 不当成 /prices/{price_id}）
type Exact<P extends string, M extends Method> = { [K in With<M>]: NoQuery<P> extends Short<K> ? K : never }[With<M>];
type ByTemplate<P extends string, M extends Method> = {
  [K in With<M>]: Seg<NoQuery<P>>['length'] extends Seg<Short<K>>['length'] ? (NoQuery<P> extends Tpl<Short<K>> ? K : never) : never;
}[With<M>];
type Key<P extends string, M extends Method> = [Exact<P, M>] extends [never] ? ByTemplate<P, M> : Exact<P, M>;
type Op<P extends string, M extends Method> = paths[Key<P, M>][M];
type Json<C> = C extends { content: { 'application/json': infer J } } ? J : undefined;
/** 成功时的返回内容（204 没有内容）；万一对不上具体接口就是 unknown（用到时报错），不会变成什么都能通过的 never */
export type ApiResponse<P extends string, M extends Method> = [Key<P, M>] extends [never] ? unknown : Op<P, M> extends { responses: infer R } ? (R extends { 200: infer C } ? Json<C> : R extends { 201: infer C } ? Json<C> : undefined) : never;
type Body<P extends string, M extends Method> = Op<P, M> extends { requestBody?: infer R } ? Exclude<R, undefined> : never;
/** 请求内容：接口要求必须有时不能省略；接口不收请求内容时只能不传或传 {} */
export type ApiBodyArgs<P extends string, M extends Method> = [Body<P, M>] extends [never]
  ? [body?: Record<string, never>]
  : Body<P, M> extends { content: { 'application/json': infer B } }
    ? Op<P, M> extends { requestBody: object }
      ? [body: B]
      : [body?: B]
    : [body?: Record<string, never>];
/** 对不上具体接口的路径（如编号后面那段写错）：要求多传一个 never 参数，从而在类型检查时报错 */
export type ApiArgs<P extends string, M extends Method, Rest extends unknown[]> = [Key<P, M>] extends [never] ? [unknown_path: never] : Rest;


export class ApiError extends Error {
  constructor(
    public code: string,
    public status: number,
    public retryable = false,
    public details: Record<string, unknown> = {},
  ) {
    super(code);
  }
}

export interface ClientOptions {
  baseUrl: string;
  getToken?: () => Promise<string | null> | string | null;
  csrf?: () => string | null;
  fetchImpl?: typeof fetch;
}

export function readCookie(name: string): string | null {
  if (typeof document === 'undefined') return null;
  const m = document.cookie.split('; ').find((c) => c.startsWith(`${name}=`));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : null;
}

export function createClient(opts: ClientOptions): ApiClient {
  const f = opts.fetchImpl ?? fetch.bind(globalThis);
  async function request<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
    const h: Record<string, string> = { accept: 'application/json', ...headers };
    const raw = body instanceof Blob; // 直接上传文件内容（F18.7 后台上传插件安装包）
    if (body !== undefined) h['content-type'] = raw ? body.type || 'application/octet-stream' : 'application/json';
    const token = opts.getToken ? await opts.getToken() : null;
    if (token) h.authorization = `Bearer ${token}`;
    if (method !== 'GET' && opts.csrf) {
      const c = opts.csrf();
      if (c) h['x-vco-csrf'] = c;
    }
    let res: Response;
    try {
      res = await f(`${opts.baseUrl}/api/v1${path}`, {
        method,
        headers: h,
        body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
        credentials: opts.getToken ? 'omit' : 'same-origin',
      });
    } catch {
      throw new ApiError('network', 0, true);
    }
    if (res.status === 204) return undefined as T;
    let data: unknown = null;
    try {
      data = await res.json();
    } catch {
      if (!res.ok) throw new ApiError(res.status >= 500 ? 'service.unavailable' : 'internal', res.status, res.status >= 500);
    }
    if (!res.ok) {
      const e = (data ?? {}) as { code?: string; retryable?: boolean; details?: Record<string, unknown> };
      throw new ApiError(e.code ?? 'internal', res.status, !!e.retryable, e.details ?? {});
    }
    return data as T;
  }
  // 这里只是收发，不知道每个接口的格式；对外的类型由 ApiClient 按接口清单规定
  return {
    get: (p: string) => request('GET', p),
    post: (p: string, b?: unknown, h?: Record<string, string>) => request('POST', p, b ?? {}, h),
    patch: (p: string, b: unknown) => request('PATCH', p, b),
    put: (p: string, b: unknown) => request('PUT', p, b),
    del: (p: string, b?: unknown) => request('DELETE', p, b),
    upload: (p: string, file: Blob) => request('POST', p, file),
  } as unknown as ApiClient;
}

export interface ApiClient {
  get<P extends ApiPath<'get'>>(p: P, ...args: ApiArgs<P, 'get', []>): Promise<ApiResponse<P, 'get'>>;
  post<P extends ApiPath<'post'>>(p: P, ...args: ApiArgs<P, 'post', [...ApiBodyArgs<P, 'post'>, headers?: Record<string, string>]>): Promise<ApiResponse<P, 'post'>>;
  patch<P extends ApiPath<'patch'>>(p: P, ...args: ApiArgs<P, 'patch', ApiBodyArgs<P, 'patch'>>): Promise<ApiResponse<P, 'patch'>>;
  put<P extends ApiPath<'put'>>(p: P, ...args: ApiArgs<P, 'put', ApiBodyArgs<P, 'put'>>): Promise<ApiResponse<P, 'put'>>;
  del<P extends ApiPath<'delete'>>(p: P, ...args: ApiArgs<P, 'delete', ApiBodyArgs<P, 'delete'>>): Promise<ApiResponse<P, 'delete'>>;
  upload<P extends ApiPath<'post'>>(p: P, ...args: ApiArgs<P, 'post', [file: Blob]>): Promise<ApiResponse<P, 'post'>>;
}
