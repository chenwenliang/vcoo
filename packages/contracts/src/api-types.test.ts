/// <reference types="node" />
// B1（ISS-140）：api.d.ts 必须是由当前 openapi.json 生成的（后端测试 test_openapi_export_up_to_date 保证 openapi.json 与后端代码一致）
import fs from 'node:fs';
import { expect, it } from 'vitest';
import { renderTypes } from '../scripts/types.mjs';

it('api.d.ts matches openapi.json', async () => {
  const schema = JSON.parse(fs.readFileSync(new URL('./openapi.json', import.meta.url), 'utf8'));
  const same = fs.readFileSync(new URL('./api.d.ts', import.meta.url), 'utf8') === (await renderTypes(schema));
  expect(same, 'api.d.ts 与 openapi.json 不一致：运行 npm run contracts 重新生成').toBe(true);
});
