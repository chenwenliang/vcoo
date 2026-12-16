/**
 * 说明书：docs/reference/modules.md 3.3（改这里时同步更新）。C5，P3；审查中-1、中-2：网页不知道名字，也能靠改写 String / RegExp 看到请求内容，
 * 所以先存好原版。其他通用函数仍在网页手里，不是绝对防住；插件重新加载后补注入的，存到的可能已是网页改写过的。
 */
import { REQ_EVENT, RES_EVENT } from '../detect/channel';

const listen = EventTarget.prototype.addEventListener;
const fire = EventTarget.prototype.dispatchEvent;
const Custom = CustomEvent;
const detailOf = Object.getOwnPropertyDescriptor(CustomEvent.prototype, 'detail')!.get!;
const parse = JSON.parse;
const stringify = JSON.stringify;
const text = String;
// 存 exec 而不存 test：原版 test 执行时会去查 RegExp.prototype.exec（网页可改写）再调用；原版 exec 直接调用不再查网页能改的东西（审查中-2）
const exec = RegExp.prototype.exec;

/** 核对请求内容用它，不用 re.test */
export function matches(re: RegExp, s: string): boolean {
  return exec.call(re, s) !== null;
}

export function emit(type: string, data: unknown): void {
  fire.call(document, new Custom(type, { detail: stringify(data) }));
}

export function onRequest(fn: (req: Record<string, unknown>) => void): void {
  listen.call(document, REQ_EVENT, (e) => {
    let req: unknown;
    try {
      req = parse(text(detailOf.call(e)));
    } catch {
      return;
    }
    if (req && typeof req === 'object') fn(req as Record<string, unknown>);
  });
}

export function respondTo(id: string, data: unknown): void {
  emit(RES_EVENT, { id, data });
}
