/** 说明书：docs/reference/modules.md 3.1（改这里时同步更新）。 */
import type { ExtensionTokens } from '@vco/contracts';

export interface KeepDeps {
  gen: () => number;
  currentRefresh: () => Promise<string | undefined>;
  currentAccess: () => Promise<string | null>;
  store: (t: ExtensionTokens) => Promise<void>;
  drop: () => Promise<void>;
}

// 期间重新登录了：返回新登录的访问令牌，不能返回 null（会被当成没登录、把新登录清掉）
export async function keepRefreshed(t: ExtensionTokens, genAtStart: number, usedRefresh: string, deps: KeepDeps): Promise<string | null> {
  if (deps.gen() !== genAtStart) return null;
  if ((await deps.currentRefresh()) !== usedRefresh) return deps.currentAccess();
  await deps.store(t);
  if (deps.gen() !== genAtStart) {
    await deps.drop();
    return null;
  }
  return t.access_token;
}
