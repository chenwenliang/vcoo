/** 说明书：docs/reference/modules.md 第三节开头（改这里时同步更新）。C5，P3，Q4。排进来的只做本机读写、不联网；fn 里不能再调用 serial（会等自己）。 */
let chain: Promise<unknown> = Promise.resolve();

export function serial<T>(fn: () => Promise<T>): Promise<T> {
  const p = chain.then(fn, fn);
  chain = p.catch(() => undefined);
  return p;
}
