// 说明书检查读的说明书（PLAN-028-v2-R10）。单独放这里：提交前检查判断“这次改没改说明书”时只读这份清单，
// 只改别的文档时不加载说明书检查（和改前一样什么都不跑；R10 独立审查低-3）。
export const DOC_FILES = {
  api: 'docs/reference/api.md',
  ops: 'docs/reference/api-admin-ops.md',
  events: 'docs/reference/events.md',
  errors: 'docs/reference/errors.md',
  modules: 'docs/reference/modules.md',
};
