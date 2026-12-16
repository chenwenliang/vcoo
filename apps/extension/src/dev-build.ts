/** 说明书：docs/reference/modules.md 3.1（改这里时同步更新）。 */

export function buildOf(versionName: string | undefined): string | null {
  return versionName?.match(/\(([0-9a-f]{8})\)\s*$/)?.[1] ?? null;
}

// 发布包（package.mjs）不写构建编号，不提示（M4.9 用户选 A）
export function devStale(installType: string, build: string | null, devBuild: string | null | undefined): boolean {
  return installType === 'development' && !!devBuild && !!build && build !== devBuild;
}
