// 生成：src/openapi.json、src/error-codes.json（后端导出）→ src/api.d.ts（openapi-typescript）
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { renderTypes } from './types.mjs';
const here = new URL('../', import.meta.url).pathname;
const backend = new URL('../../../services/backend/', import.meta.url).pathname;
execFileSync(`${backend}.venv/bin/python`, [`${here}scripts/export.py`, `${here}src`], { cwd: backend, stdio: 'inherit', env: { ...process.env, VCO_ENV: 'test' } });
const schema = JSON.parse(fs.readFileSync(`${here}src/openapi.json`, 'utf8'));
fs.writeFileSync(`${here}src/api.d.ts`, await renderTypes(schema));
console.log('contracts generated');
