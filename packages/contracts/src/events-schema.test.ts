/// <reference types="node" />
// B1（ISS-140）：events.ts 与 events.schema.json 是同一份事件格式的两种写法，逐个事件比对字段、必填 / 可选与取值类型。
// 后端实际发出的事件与 events.schema.json 一致，由后端 test_contracts.py 跑三条真实处理路径核对。
import fs from 'node:fs';
import ts from 'typescript';
import { expect, it } from 'vitest';

interface Prop {
  const?: unknown;
  enum?: unknown[];
  type?: string | string[];
}
interface Def {
  required?: string[];
  properties: Record<string, Prop>;
}
const schema = JSON.parse(fs.readFileSync(new URL('./events.schema.json', import.meta.url), 'utf8')) as { 'x-event-map': Record<string, string>; $defs: Record<string, Def> };

const file = new URL('./events.ts', import.meta.url).pathname;
const program = ts.createProgram([file], { strict: true, noEmit: true, target: ts.ScriptTarget.ES2022 });
const checker = program.getTypeChecker();
const exports = checker.getExportsOfModule(checker.getSymbolAtLocation(program.getSourceFile(file)!)!);
const eventMap = checker.getDeclaredTypeOfSymbol(exports.find((s) => s.name === 'JobEventMap')!);

/** 把 TypeScript 类型写成和格式里一样的说法：字面量列表，或 string / integer / boolean / null / array / object 类型名 */
function describe(t: ts.Type): { literals: unknown[]; types: string[] } {
  const literals: unknown[] = [];
  const types = new Set<string>();
  for (const p of t.isUnion() ? t.types : [t]) {
    if (p.flags & ts.TypeFlags.Undefined) continue; // 可选字段带的 undefined，另按必填 / 可选比对
    if (p.isStringLiteral() || p.isNumberLiteral()) literals.push(p.value);
    else if (p.flags & (ts.TypeFlags.Boolean | ts.TypeFlags.BooleanLiteral)) types.add('boolean');
    else if (p.flags & ts.TypeFlags.String) types.add('string');
    else if (p.flags & ts.TypeFlags.Number) types.add('integer');
    else if (p.flags & ts.TypeFlags.Null) types.add('null');
    else if (checker.isArrayType(p) || checker.isTupleType(p)) types.add('array');
    else if (p.flags & ts.TypeFlags.Object) types.add('object');
    else types.add(checker.typeToString(p));
  }
  return { literals: literals.sort(), types: [...types].sort() };
}

function fromSchema(p: Prop): { literals: unknown[]; types: string[] } {
  if ('const' in p) return { literals: [p.const], types: [] };
  if (p.enum) return { literals: [...p.enum].sort(), types: [] };
  return { literals: [], types: [p.type ?? []].flat().sort() };
}

it('events.ts lists the same events as events.schema.json', () => {
  expect(eventMap.getProperties().map((s) => s.name).sort()).toEqual(Object.keys(schema['x-event-map']).sort());
});

it('every event has the same fields, optionality and value types in events.ts and events.schema.json', () => {
  for (const ev of eventMap.getProperties()) {
    const def = schema.$defs[schema['x-event-map'][ev.name]];
    const props = checker.getTypeOfSymbol(ev).getProperties();
    expect(props.map((p) => p.name).sort(), `${ev.name} 字段`).toEqual(Object.keys(def.properties).sort());
    const required = props.filter((p) => !(p.flags & ts.SymbolFlags.Optional)).map((p) => p.name);
    expect(required.sort(), `${ev.name} 必填字段`).toEqual([...(def.required ?? [])].sort());
    for (const p of props) expect(describe(checker.getTypeOfSymbol(p)), `${ev.name}.${p.name}`).toEqual(fromSchema(def.properties[p.name]));
  }
});
