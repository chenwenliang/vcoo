import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { CaptureError, LIST_KEEP, build, checkCapture, emptyLists, groupOf, main, operations, pickExamples, renderCoverage, routeDiff, trimLists } from './reference-examples.mjs';

// PLAN-028-v2-R1 T2：示例整理脚本
const OPENAPI = { paths: { '/api/v1/jobs': { get: {}, post: {} }, '/api/v1/jobs/{job_id}': { get: {}, parameters: [] }, '/api/v1/auth/google': { get: {} }, '/api/v1/health': { get: {} } } };
const OPS = operations(OPENAPI);
const row = (over) => ({ test: 'tests/test_a.py::test_x', method: 'GET', template: '/api/v1/jobs', path: '/api/v1/jobs', query: {}, request: null, status: 200, stream: false, response: { items: [] }, ...over });

const made = [];
afterAll(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});
function tmp() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-examples-'));
  made.push(d);
  return d;
}

describe('整理示例', () => {
  it('接口清单只算五种方法，按“方法 路径”排序', () => {
    expect(OPS).toEqual(['GET /api/v1/auth/google', 'GET /api/v1/health', 'GET /api/v1/jobs', 'GET /api/v1/jobs/{job_id}', 'POST /api/v1/jobs']);
    expect(groupOf('GET /api/v1/jobs/{job_id}')).toBe('jobs');
  });

  it('优先选有内容的：空列表最少的排前面，再取最短的，一样时按测试名字；结果不随记录顺序变', () => {
    const rows = [
      row({ test: 'tests/test_e.py::t', response: { items: [{ id: 1, tags: ['a'] }, { id: 2, tags: ['b'] }], next: null } }),
      row({ test: 'tests/test_d.py::t', response: { items: [{ id: 1, tags: ['a'] }], next: null } }),
      row({ test: 'tests/test_b.py::t', response: { items: [{ id: 1, tags: ['a'] }], next: null } }),
      row({ test: 'tests/test_c.py::t', response: { items: [{ id: 1, tags: [] }], next: null } }),
      row({ test: 'tests/test_a.py::t', response: { items: [], next: null } }),
    ];
    const a = pickExamples(rows, OPS);
    const b = pickExamples([...rows].reverse(), OPS);
    expect(a.examples['GET /api/v1/jobs'].成功.来自测试).toBe('tests/test_b.py::t');
    expect(a).toEqual(b);
    expect(a.emptySuccess).toEqual([]);
  });

  it('都只有空列表时取最短的，并列进“回答是空的”清单；长短按列表截短后算', () => {
    const picked = pickExamples([row({ test: 'tests/test_b.py::t', response: { items: [], next: null, note: 'longer' } }), row({ test: 'tests/test_a.py::t', response: { items: [] } })], OPS);
    expect(picked.examples['GET /api/v1/jobs'].成功.来自测试).toBe('tests/test_a.py::t');
    expect(picked.emptySuccess).toEqual(['GET /api/v1/jobs']);
    const long = row({ test: 'tests/test_long.py::t', response: { items: [1, 2, 3, 4, 5, 6, 7, 8, 9] } });
    const short = row({ test: 'tests/test_short.py::t', response: { items: [100, 200, 300] } });
    expect(pickExamples([short, long], OPS).examples['GET /api/v1/jobs'].成功.来自测试).toBe('tests/test_long.py::t');
    expect([emptyLists({ a: [], b: [{ c: [] }, { c: [1] }, { c: [] }] }), emptyLists(null), emptyLists([])]).toEqual([2, 0, 1]);
  });

  it('每种错误码各一个；没有错误码的按状态码归类；成功和错误分开', () => {
    const rows = [
      row({ method: 'POST', status: 409, response: { code: 'job.active_exists', message: 'x' } }),
      row({ method: 'POST', status: 409, response: { code: 'job.active_exists', message: 'longer' }, test: 'tests/test_0.py::t' }),
      row({ method: 'POST', status: 422, response: { detail: [] } }),
      row({ method: 'POST', status: 401, response: { code: 'auth.required' } }),
    ];
    const { examples } = pickExamples(rows, OPS);
    const e = examples['POST /api/v1/jobs'];
    expect(e.成功).toBeNull();
    expect(Object.keys(e.错误)).toEqual(['HTTP 422', 'auth.required', 'job.active_exists']);
    expect(e.错误['job.active_exists'].回答.message).toBe('x');
    expect(e.错误['job.active_exists'].环境).toBe('模拟');
  });

  it('没有 2xx 时用 3xx 并标出；有 2xx 时不用 3xx', () => {
    const redirect = row({ template: '/api/v1/auth/google', path: '/api/v1/auth/google', status: 302, response: null });
    const picked = pickExamples([redirect, row({ status: 302, response: null }), row({})], OPS);
    expect(picked.redirectOnly).toEqual(['GET /api/v1/auth/google']);
    expect(picked.examples['GET /api/v1/auth/google'].成功.状态码).toBe(302);
    expect(picked.examples['GET /api/v1/jobs'].成功.状态码).toBe(200);
  });

  it('推送只标“推送”，不带回答；采集出错的记录只计数', () => {
    const picked = pickExamples([row({ stream: true, response: null }), { capture_error: 'X', test: 't', method: 'GET' }], OPS);
    expect(picked.examples['GET /api/v1/jobs'].成功).toMatchObject({ 推送: true });
    expect(picked.examples['GET /api/v1/jobs'].成功).not.toHaveProperty('回答');
    expect(picked.emptySuccess).toEqual([]);
    expect(picked.captureErrors).toBe(1);
  });

  it('对不上接口的请求（地址不存在、方法不支持）不进示例库', () => {
    const picked = pickExamples([row({ template: null, path: '/api/v1/none', status: 404 }), row({ method: 'DELETE', status: 405 }), row({ method: 'DELETE', status: 405 })], OPS);
    expect(picked.unmatched).toEqual([
      ['DELETE /api/v1/jobs（状态码 405）', 2],
      ['GET /api/v1/none（状态码 404）', 1],
    ]);
    expect(Object.values(picked.examples).every((e) => e.成功 === null)).toBe(true);
  });

  it(`列表只留前 ${LIST_KEEP} 项并注明原来有几项，嵌套的也一样`, () => {
    const notes = [];
    const out = trimLists({ items: [{ cues: [1, 2, 3] }, 2, 3, 4], ok: [1] }, notes, '回答');
    expect(out).toEqual({ items: [{ cues: [1, 2] }, 2], ok: [1] });
    expect(notes).toEqual(['回答.items 共 4 项，只列 2 项', '回答.items[0].cues 共 3 项，只列 2 项']);
  });

  it('实际路由和接口定义对照', () => {
    const routes = [
      { method: 'GET', path: '/api/v1/jobs', in_schema: true },
      { method: 'GET', path: '/api/v1/extra', in_schema: true },
      { method: 'GET', path: '/api/v1/openapi.json', in_schema: false },
    ];
    expect(routeDiff(routes, ['GET /api/v1/jobs', 'POST /api/v1/jobs'])).toEqual({ hidden: ['GET /api/v1/openapi.json'], onlyInCode: ['GET /api/v1/extra'], onlyInContract: ['POST /api/v1/jobs'] });
  });

  it('覆盖清单的数字来自整理结果', () => {
    const picked = pickExamples([row({}), row({ method: 'POST', status: 409, response: { code: 'job.active_exists' } })], OPS);
    const md = renderCoverage({ ops: OPS, picked, diff: routeDiff([], OPS), summary: { records: 2, capture_errors: 0, secrets_checked: 5, secrets_found_in_output: 0 } });
    expect(md).toContain('| 接口定义里的接口 | 5 |');
    expect(md).toContain('| 有成功示例 | 1 |');
    expect(md).toContain('| 没有成功示例（没有测试跑到成功的情况） | 4 |');
    expect(md).toContain('| 有示例的错误码（种） | 1 |');
    expect(md).toContain('- `GET /api/v1/health`');
  });

  const SUMMARY = { records: 2, capture_errors: 0, secrets_checked: 1, secrets_found_in_output: 0 };
  function capture(summary = SUMMARY, rows = [row({}), row({ template: '/api/v1/health', path: '/api/v1/health', response: { status: 'ok' } })]) {
    const cap = tmp();
    fs.writeFileSync(path.join(cap, 'capture-raw.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    fs.writeFileSync(path.join(cap, 'routes.json'), '[]');
    if (summary) fs.writeFileSync(path.join(cap, 'capture-summary.json'), JSON.stringify(summary));
    return cap;
  }

  it('整份重写：以前生成的分组文件被清掉，别的文件不动；同样的输入得到同样的文件', () => {
    const cap = capture();
    const out = tmp();
    fs.writeFileSync(path.join(out, 'old-group.json'), JSON.stringify({ 说明: '脚本生成，不手改；见 coverage.md', 示例: {} }, null, 2));
    fs.writeFileSync(path.join(out, 'README.md'), 'keep');
    expect(build(cap, out, OPENAPI)).toEqual({ operations: 5, withSuccess: 2, records: 2 });
    expect(fs.readdirSync(out).sort()).toEqual(['README.md', 'auth.json', 'coverage.md', 'health.json', 'jobs.json']);
    const first = fs.readFileSync(path.join(out, 'jobs.json'), 'utf8');
    build(cap, out, OPENAPI);
    expect(fs.readFileSync(path.join(out, 'jobs.json'), 'utf8')).toBe(first);
    expect(JSON.parse(first).示例['GET /api/v1/jobs'].成功.回答).toEqual({ items: [] });
  });

  it('输出文件夹里有不是本脚本生成的 .json：停下，一个文件都不删不写', () => {
    const cap = capture();
    const out = tmp();
    fs.writeFileSync(path.join(out, 'my-notes.json'), '{"mine": true}');
    fs.writeFileSync(path.join(out, 'jobs.json'), JSON.stringify({ 说明: '脚本生成，不手改；见 coverage.md', 示例: {} }, null, 2));
    expect(() => build(cap, out, OPENAPI)).toThrow(/my-notes\.json 不是本脚本生成的/);
    expect(fs.readdirSync(out).sort()).toEqual(['jobs.json', 'my-notes.json']);
    expect(() => build(cap, cap, OPENAPI)).toThrow(CaptureError);
    expect(fs.readdirSync(cap).sort()).toEqual(['capture-raw.jsonl', 'capture-summary.json', 'routes.json']);
  });

  it.each([
    ['搜到秘密原值', { ...SUMMARY, secrets_found_in_output: 3 }, /搜到 3 个秘密原值/],
    ['汇总是空的', {}, /采集汇总缺少数字：records、capture_errors、secrets_checked、secrets_found_in_output/],
    ['没有汇总文件', null, /采集汇总缺少数字/],
    ['记录数对不上', { ...SUMMARY, records: 3 }, /对不上：汇总 3 条、出错 0 条，实际 2 条、出错 0 条/],
    ['数字写成了文字', { ...SUMMARY, secrets_found_in_output: '0' }, /采集汇总缺少数字：secrets_found_in_output/],
  ])('采集结果不能用（%s）：先检查，不写任何文件，退出码 1', (_name, summary, message) => {
    const cap = capture(summary);
    const out = path.join(tmp(), 'examples');
    expect(() => build(cap, out, OPENAPI)).toThrow(message);
    expect(fs.existsSync(out)).toBe(false);
    const { log, error } = console;
    console.log = console.error = () => {};
    try {
      expect(main([cap, out])).toBe(1);
      expect(main([])).toBe(2);
    } finally {
      Object.assign(console, { log, error });
    }
    expect(fs.existsSync(out)).toBe(false);
  });

  it('采集出错、一条都没采到：不能用', () => {
    expect(() => checkCapture([row({}), { capture_error: 'X', test: 't', method: 'GET' }], { ...SUMMARY, records: 1, capture_errors: 1 })).toThrow(/采集出错 1 条/);
    expect(() => checkCapture([], { ...SUMMARY, records: 0 })).toThrow(/一条记录都没有采集到/);
    expect(() => checkCapture([row({}), row({})], SUMMARY)).not.toThrow();
  });
});
