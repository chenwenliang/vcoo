/** 说明书：docs/reference/modules.md 3.8（改这里时同步更新）。只报编号、版本、浏览器语言，不含个人信息（隐私说明第 7 段）。 */

export interface InstallState {
  id: string;
  kind: 'install' | 'update';
  reported?: boolean;
  linked?: boolean;
}

export function onInstalledState(reason: string, cur: InstallState | undefined, newId: () => string): InstallState | undefined {
  if (cur) return cur;
  if (reason === 'install') return { id: newId(), kind: 'install' };
  if (reason === 'update') return { id: newId(), kind: 'update' };
  return undefined;
}

export function needsReport(st: InstallState | undefined, loggedIn: boolean): boolean {
  return !!st && (!st.reported || (loggedIn && !st.linked));
}

export function afterReport(st: InstallState, loggedIn: boolean, status: 'ok' | 'rejected' | 'retry'): InstallState {
  if (status === 'retry') return st;
  return { ...st, reported: true, linked: st.linked || loggedIn };
}
