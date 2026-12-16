/** 说明书：docs/reference/modules.md 第三节开头（改这里时同步更新）。C5，R-P2-23；生效与否由 tests/e2e/c5.spec.ts 实测。 */
type Restrictable = { setAccessLevel?: (o: { accessLevel: 'TRUSTED_CONTEXTS' }) => Promise<void> };

export async function restrictStorage(areas: Record<'local' | 'session', Restrictable>, log: (msg: string, e?: unknown) => void = console.error): Promise<void> {
  await Promise.all(
    Object.entries(areas).map(async ([name, area]) => {
      if (typeof area.setAccessLevel !== 'function') return log(`[VCO] storage.${name}.setAccessLevel 不可用：内容脚本可能读到登录凭据`);
      try {
        await area.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
      } catch (e) {
        log(`[VCO] storage.${name} 限制为仅插件自身可读失败：内容脚本可能读到登录凭据`, e);
      }
    }),
  );
}
