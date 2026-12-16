// 从已确认原型 PROTO-001-v5 的语言包（以中文原文为键）取英日译文，输出到 build/<lang>.draft.json 与缺失清单。
import fs from 'node:fs';
import vm from 'node:vm';
const root = new URL('../../../', import.meta.url).pathname;
const zh = JSON.parse(fs.readFileSync(new URL('../src/zh.json', import.meta.url)));
const norm = s => s.replace(/\s+/g, ' ').trim();
fs.mkdirSync(new URL('../build/', import.meta.url), { recursive: true });
for (const lang of ['en', 'ja']) {
  let pack = { strings: {}, patterns: [] };
  const ctx = { window: {}, VCO_I18N: { register: p => { Object.assign(pack.strings, p.strings || {}); pack.patterns.push(...(p.patterns || [])); } } };
  ctx.window.VCO_I18N = ctx.VCO_I18N;
  vm.runInNewContext(fs.readFileSync(`${root}prototypes/PROTO-001-v5/i18n/${lang}.js`, 'utf8'), ctx);
  const out = {}, missing = {};
  for (const [k, v] of Object.entries(zh)) {
    const hit = pack.strings[norm(v)];
    if (hit) out[k] = hit; else missing[k] = v;
  }
  fs.writeFileSync(new URL(`../build/${lang}.draft.json`, import.meta.url), JSON.stringify(out, null, 2));
  fs.writeFileSync(new URL(`../build/${lang}.missing.json`, import.meta.url), JSON.stringify(missing, null, 2));
  console.log(lang, 'matched', Object.keys(out).length, 'missing', Object.keys(missing).length);
}

// 合并：原型译文 + 新增文案补充 → src/<lang>.json（按 zh.json 键顺序）
for (const lang of ['en', 'ja']) {
  const draft = JSON.parse(fs.readFileSync(new URL(`../build/${lang}.draft.json`, import.meta.url)));
  const sup = JSON.parse(fs.readFileSync(new URL(`./supplement.${lang}.json`, import.meta.url)));
  const out = {}, missing = [];
  for (const k of Object.keys(zh)) {
    const v = sup[k] ?? draft[k];
    if (v === undefined) missing.push(k); else out[k] = v;
  }
  if (missing.length) { console.error(lang, 'still missing', missing); process.exitCode = 1; }
  fs.writeFileSync(new URL(`../src/${lang}.json`, import.meta.url), JSON.stringify(out, null, 2) + '\n');
}
