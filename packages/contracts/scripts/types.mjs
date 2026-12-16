// 从接口清单 openapi.json 生成 api.d.ts 的内容：build.mjs 生成时与 api-types.test.ts 比对时共用这一处
import openapiTS, { astToString } from 'openapi-typescript';

/** 某个位置（请求内容或返回内容）直接或间接用到的格式名 */
function used(schema, part) {
  const all = schema.components.schemas;
  const seen = new Set();
  const walk = (o) => {
    if (Array.isArray(o)) return o.forEach(walk);
    if (!o || typeof o !== 'object') return;
    const ref = typeof o.$ref === 'string' && o.$ref.startsWith('#/components/schemas/') ? o.$ref.slice(21) : null;
    if (ref && !seen.has(ref)) {
      seen.add(ref);
      walk(all[ref]);
    }
    Object.values(o).forEach(walk);
  };
  for (const ops of Object.values(schema.paths)) for (const op of Object.values(ops)) walk(op[part]);
  return seen;
}

export async function renderTypes(schema) {
  // openapi-typescript 把带默认值的字段一律当成必有：对返回内容是对的（后端总会带上），对请求内容不对（可以不填）。
  // 所以只在请求里用到的格式，生成前去掉字段的默认值，让它们按“可以不填”生成（B1）。openapi.json 本身不动。
  const copy = structuredClone(schema);
  const responses = used(copy, 'responses');
  for (const name of used(copy, 'requestBody')) {
    if (responses.has(name)) continue;
    for (const p of Object.values(copy.components.schemas[name].properties ?? {})) delete p.default;
  }
  return '// 由 scripts/build.mjs 生成，请勿手改。\n' + astToString(await openapiTS(copy));
}
