import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';
import { buildFromSource, checkRelease, checkSite, uncommitted } from './release-check.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

/** 复制核对用到的文件到临时目录，再按需改坏 */
const made = [];
afterAll(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); made.push(d); return d; };
function copy() {
  const d = tmp('vco-rel-');
  for (const rel of ['infra/extension-release.json', 'infra/releases', 'apps/extension/package.json']) {
    fs.mkdirSync(path.dirname(path.join(d, rel)), { recursive: true });
    fs.cpSync(path.join(ROOT, rel), path.join(d, rel), { recursive: true });
  }
  return d;
}
const ver = JSON.parse(fs.readFileSync(path.join(ROOT, 'apps/extension/package.json'), 'utf8')).version;
const DIRECT = `infra/releases/vco-extension-${ver}.zip`;
const STORE = `infra/releases/vco-extension-${ver}-store.zip`;
const release = (d) => path.join(d, 'infra/extension-release.json');
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
/** 改写包里的清单或某个文件后重新压回去（只改临时副本） */
function repack(d, zipRel, fn) {
  const x = tmp('vco-rel-x-');
  execFileSync('unzip', ['-q', path.join(d, zipRel), '-d', x]);
  fn(x);
  fs.rmSync(path.join(d, zipRel));
  execFileSync('zip', ['-qrX', path.join(d, zipRel), '.'], { cwd: x });
}
const manifest = (x, fn) => { const f = path.join(x, 'manifest.json'); const m = JSON.parse(fs.readFileSync(f, 'utf8')); fn(m); fs.writeFileSync(f, JSON.stringify(m)); };
const edit = (d, fn) => { const r = JSON.parse(fs.readFileSync(release(d), 'utf8')); fn(r); fs.writeFileSync(release(d), JSON.stringify(r)); };
/** 打包目录里的包改动后，让校验码文件与版本记录跟着改（只想测“与现在的代码比对”时用） */
function reseal(d) {
  for (const rel of [DIRECT, STORE]) {
    const name = path.basename(rel);
    fs.writeFileSync(path.join(d, `${rel}.sha256`), `${sha(fs.readFileSync(path.join(d, rel)))}  ${name}\n`);
  }
  const buf = fs.readFileSync(path.join(d, DIRECT));
  edit(d, (r) => { r.sha256 = sha(buf); r.size_bytes = buf.length; });
}
const zipDir = (dir, file) => { fs.rmSync(file, { force: true }); execFileSync('zip', ['-qrX', file, '.'], { cwd: dir }); };
/** 同一种构建只真的构建一次（审查低 7），每次给一份复制品（核对用完会删、测试会改坏） */
const builds = new Map();
function built({ origin, store }) {
  const k = `${origin}|${store}`;
  if (!builds.has(k)) { const out = buildFromSource({ origin, store }); made.push(out); builds.set(k, out); }
  const c = tmp('vco-built-');
  fs.cpSync(builds.get(k), c, { recursive: true });
  return c;
}
/** 用现在的代码打出两个包（与 package.mjs 同样的发布方式，不碰 apps/extension/dist）放进临时副本 */
function fresh(origin = 'http://127.0.0.1:8710') {
  const d = copy();
  for (const [rel, store] of [[DIRECT, false], [STORE, true]]) zipDir(built({ origin, store }), path.join(d, rel));
  edit(d, (r) => { r.server_origin = origin; });
  reseal(d);
  return d;
}
const SRC = { compareSource: true, dirty: () => [], build: built };
const EXT = path.join(ROOT, 'apps/extension');
const filesOf = (dir) => execFileSync('find', ['.', '-type', 'f'], { cwd: dir, encoding: 'utf8' }).split('\n').filter(Boolean).sort();
/** 像 package.mjs 那样在命令行里构建（不经核对脚本）；env 是在“干净的终端”之外另设的变量 */
function shellBuild(env) {
  const out = tmp('vco-sh-');
  const { NODE_ENV: _m, ...clean } = process.env;
  execFileSync('npm', ['run', 'build'], { cwd: EXT, stdio: 'pipe', env: { ...clean, VCO_EXT_OUT: path.relative(EXT, out), VCO_STORE_BUILD: '0', VCO_RELEASE_BUILD: '1', ...env } });
  return out;
}
const sameDirs = (a, b) => filesOf(a).join() === filesOf(b).join() && filesOf(a).every((f) => fs.readFileSync(path.join(a, f)).equals(fs.readFileSync(path.join(b, f))));

describe('插件安装包核对（M4.9）', () => {
  it('仓库里现在的安装包与安装页记录一致，网站静态目录里没有安装包', () => {
    expect(checkRelease(ROOT)).toEqual([]);
  });
  it('打包目录里的包被换掉：报校验码与大小不一致', () => {
    const d = copy();
    fs.appendFileSync(path.join(d, DIRECT), 'x');
    const p = checkRelease(d);
    expect(p).toContain('打包目录里的包与安装页显示的校验码不一致');
    expect(p.some((x) => x.startsWith('安装页显示大小'))).toBe(true);
  });
  it('改了版本号没有重新打包：报版本不一致、缺少新包', () => {
    const d = copy();
    fs.writeFileSync(path.join(d, 'apps/extension/package.json'), JSON.stringify({ version: '9.9.9' }));
    const p = checkRelease(d);
    expect(p[0]).toContain('改了版本号没有重新打包');
    expect(p.some((x) => x.startsWith('缺少'))).toBe(true);
  });
  it('安装页记录的校验码被改：报不一致', () => {
    const d = copy();
    edit(d, (r) => { r.sha256 = '0'.repeat(64); });
    expect(checkRelease(d)).toContain('打包目录里的包与安装页显示的校验码不一致');
  });
  it('网站静态目录里放了安装包（含子目录）：报出来（B4：下载只走后台发布的版本）', () => {
    const d = copy();
    fs.mkdirSync(path.join(d, 'apps/web/public/downloads'), { recursive: true });
    fs.mkdirSync(path.join(d, 'apps/web/public/a/b'), { recursive: true });
    fs.writeFileSync(path.join(d, 'apps/web/public/downloads/vco-extension-0.1.0.zip'), 'old');
    fs.writeFileSync(path.join(d, 'apps/web/public/a/b/x.ZIP'), 'old');
    expect(checkRelease(d)).toContain('网站静态目录 apps/web/public 里不应有安装包（下载只走后台发布的版本）：a/b/x.ZIP、downloads/vco-extension-0.1.0.zip');
  });
  it('记录的网站地址与包不同、或发布时要求正式地址：报出来', () => {
    const d = copy();
    edit(d, (r) => { r.server_origin = 'https://vco.example'; });
    expect(checkRelease(d).some((x) => x.includes('版本记录写的是 https://vco.example'))).toBe(true);
    expect(checkRelease(ROOT, { expectOrigin: 'https://vco.example' }).some((x) => x.includes('不是要求的 https://vco.example'))).toBe(true);
    expect(checkRelease(ROOT, { expectOrigin: 'http://127.0.0.1:8710/' })).toEqual([]); // 末尾多打的“/”不算不同（复核低 1）
  });
  it('应用商店包带了固定编号、包里带开发版构建编号、允许连接多个网站：报出来', () => {
    const d = copy();
    const dev = fs.readFileSync(path.join(ROOT, 'apps/extension/dev-key.pub.b64'), 'utf8').trim();
    repack(d, STORE, (x) => manifest(x, (m) => { m.key = dev; m.version_name = `${ver} (1a2b3c4d)`; m.externally_connectable.matches.push('https://evil.example/*'); }));
    const p = checkRelease(d);
    expect(p).toContain('应用商店包不应带开发用的固定编号（key）');
    expect(p).toContain(`应用商店包带着开发版构建编号（${ver} (1a2b3c4d)）`);
    expect(p.some((x) => x.startsWith('应用商店包允许连接 2 个网站'))).toBe(true);
    expect(p).toContain('vco-extension-' + ver + '-store.zip.sha256 与文件不一致');
  });
  it('两个包里的代码不同：报出来', () => {
    const d = copy();
    repack(d, STORE, (x) => fs.appendFileSync(path.join(x, 'content.js'), '\n// changed'));
    expect(checkRelease(d)).toContain('两个包里的 content.js 不同');
  });
});

describe('安装包与现在的代码比对（B4，ISS-147）', () => {
  // 真的重新构建一次：ISS-181 S3 起包里多了语音检测程序与模型（onnxruntime-web、Silero，S3-Q8 已确认），整套并行跑时约 5–6 秒，超过默认 5 秒时限
  it('用现在的代码打的包：一致（核对时真的重新构建一次）', () => {
    expect(checkRelease(fresh(), { compareSource: true, dirty: () => [] })).toEqual([]);
  }, 60_000);
  it('核对的构建 = 干净终端里按打包脚本方式的构建，不受调用者 NODE_ENV 影响；开发模式打的包会被发现（审查中 1）', () => {
    expect(process.env.NODE_ENV).toBe('test'); // vitest 里就是“调用者设了 NODE_ENV”的情况
    const mine = built({ origin: 'http://127.0.0.1:8710', store: false });
    expect(sameDirs(mine, shellBuild({}))).toBe(true);
    expect(sameDirs(mine, shellBuild({ NODE_ENV: 'development' }))).toBe(false);
  });
  it('包里的文件与现在的代码不同 / 多了 / 少了 / 清单不同：逐个报出来，并提示重新打包', () => {
    const d = fresh();
    repack(d, DIRECT, (x) => {
      fs.appendFileSync(path.join(x, 'content.js'), '\n// old');
      fs.writeFileSync(path.join(x, 'old.js'), '1');
      fs.rmSync(path.join(x, 'sw.js'));
      manifest(x, (m) => { m.description = 'old'; });
    });
    reseal(d);
    const p = checkRelease(d, SRC);
    expect(p).toEqual(expect.arrayContaining([
      '直接下载包里的 content.js 与现在的代码打出来的不同',
      '直接下载包里多了 old.js（现在的代码打不出这个文件）',
      '直接下载包里少了 sw.js',
      '直接下载包里的 manifest.json 与现在的代码打出来的不同',
      '直接下载包不是用现在的代码打的：请先提交改动，再重新打包（npm run -w @vco/extension package）；如果刚换过依赖，先按锁定文件安装（npm ci）再比',
    ]));
  });
  // 比对源码时也真的重新构建：单独跑约 3.7 秒，整套并行跑时会到 5–6 秒（ISS-234，2026-11-23 用户同意按上面那一项放宽）
  it('只差一个文件也报出来；不比对源码时（单元测试对仓库实际文件跑的那种）不报', () => {
    const d = fresh();
    repack(d, DIRECT, (x) => fs.appendFileSync(path.join(x, 'popup.html'), ' '));
    repack(d, STORE, (x) => fs.appendFileSync(path.join(x, 'popup.html'), ' '));
    reseal(d);
    expect(checkRelease(d, SRC)).toContain('直接下载包里的 popup.html 与现在的代码打出来的不同');
    expect(checkRelease(d)).toEqual([]);
  }, 60_000);
  it('插件 / 共用包 / 锁定文件有没提交的改动：不通过，列出文件', () => {
    const p = checkRelease(fresh(), { compareSource: true, dirty: () => ['apps/extension/src/sw.ts', 'package-lock.json'] });
    expect(p).toContain('有没提交的改动：apps/extension/src/sw.ts、package-lock.json（先提交再打包，包才能对上某一次提交）');
  });
  it('确认不了有没提交的改动、或用现在的代码构建失败：不通过，不当作一致', () => {
    const p = checkRelease(fresh(), { compareSource: true, dirty: () => { throw new Error('not a git repository'); }, build: () => { throw new Error('vite 出错'); } });
    expect(p).toContain('确认不了有没提交的改动：not a git repository');
    expect(p).toContain('用现在的代码构建失败：vite 出错');
  });
  it('真实的 Git 仓库：只认插件、共用包、根目录 package.json、锁定文件与 tsconfig.base.json 的改动（含新文件、改名）', () => {
    const g = tmp('vco-git-');
    const git = (...a) => execFileSync('git', a, { cwd: g, stdio: 'pipe' });
    git('init', '-q');
    git('config', 'user.email', 't@example.com');
    git('config', 'user.name', 't');
    for (const f of ['apps/extension/src/a.ts', 'packages/contracts/b.ts', 'package-lock.json', 'package.json', 'docs/c.md', 'apps/web/d.ts']) {
      fs.mkdirSync(path.dirname(path.join(g, f)), { recursive: true });
      fs.writeFileSync(path.join(g, f), '1');
    }
    git('add', '.');
    git('commit', '-qm', 'x');
    expect(uncommitted(g)).toEqual([]);
    fs.writeFileSync(path.join(g, 'docs/c.md'), '2');
    fs.writeFileSync(path.join(g, 'apps/web/d.ts'), '2');
    expect(uncommitted(g)).toEqual([]);
    fs.writeFileSync(path.join(g, 'apps/extension/src/a.ts'), '2');
    fs.writeFileSync(path.join(g, 'packages/contracts/new.ts'), '1');
    fs.writeFileSync(path.join(g, 'package-lock.json'), '2');
    expect(uncommitted(g)).toEqual(['apps/extension/src/a.ts', 'package-lock.json', 'packages/contracts/new.ts']);
    git('add', '.');
    git('commit', '-qm', 'y');
    expect(uncommitted(g)).toEqual([]);
    // 插件继承的构建配置也算（审查低 5）；中文、空格的文件名原样列出；改名时新旧路径都列出（审查低 1）
    fs.writeFileSync(path.join(g, 'tsconfig.base.json'), '{}');
    fs.writeFileSync(path.join(g, 'apps/extension/src/中 文.ts'), '1');
    git('mv', 'apps/extension/src/a.ts', 'apps/extension/src/renamed.ts'); // 插件目录里改名：新旧路径都列出
    git('mv', 'packages/contracts/b.ts', 'docs/moved.ts'); // 移出检查范围：列出原来的路径
    expect(uncommitted(g)).toEqual(['apps/extension/src/a.ts', 'apps/extension/src/renamed.ts', 'apps/extension/src/中 文.ts', 'packages/contracts/b.ts', 'tsconfig.base.json']);
    expect(() => uncommitted(tmp('vco-nogit-'))).toThrow();
  });
});

describe('--site：核对网站上用户实际下载到的安装包（B4）', () => {
  /** 本机小网站：/api/v1/extension/latest 与安装包；routes 可覆盖 */
  async function site(routes) {
    const srv = http.createServer((req, res) => {
      const r = routes[req.url];
      if (!r) { res.writeHead(404); res.end(); return; }
      res.writeHead(r.status ?? 200, { 'content-type': r.type ?? 'application/json' });
      res.end(r.body);
    });
    await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
    servers.push(srv);
    return { origin: `http://127.0.0.1:${srv.address().port}`, srv };
  }
  const servers = [];
  afterAll(() => { for (const s of servers) s.close(() => {}); });
  /** 用现在的代码按 origin 打一个直接下载包；fn 可改坏 */
  function pkg(origin, fn) {
    const out = buildFromSource({ origin, store: false });
    made.push(out);
    if (fn) fn(out);
    const f = path.join(tmp('vco-site-'), 'p.zip');
    zipDir(out, f);
    return fs.readFileSync(f);
  }
  async function serve(make, latestPatch = {}) {
    const routes = {};
    const s = await site(routes);
    const zip = make(s.origin);
    const url = `/api/v1/extension/files/vco-extension-${ver}.zip`;
    routes['/api/v1/extension/latest'] = { body: JSON.stringify({ version: ver, size_bytes: zip.length, sha256: sha(zip), download_url: url, ...latestPatch }) };
    routes[url] = { body: zip, type: 'application/zip' };
    return { s, routes, url };
  }

  it('网站给的包是现在的代码打的：一致', async () => {
    const { s } = await serve((o) => pkg(o));
    expect(await checkSite(s.origin, { dirty: () => [] })).toEqual([]);
  });
  it('网站给的包与现在的代码不同：报出是哪个文件', async () => {
    const { s } = await serve((o) => pkg(o, (out) => fs.appendFileSync(path.join(out, 'sw.js'), '\n// old')));
    expect(await checkSite(s.origin, { dirty: () => [] })).toContain('网站上的安装包里的 sw.js 与现在的代码打出来的不同');
  });
  it('下载到的文件与网站显示的校验码 / 大小不符：报出来', async () => {
    const { s } = await serve((o) => pkg(o), { sha256: '0'.repeat(64), size_bytes: 1 });
    const p = await checkSite(s.origin, { dirty: () => [] });
    expect(p).toContain('下载到的安装包与网站显示的校验码不一致');
    expect(p.some((x) => x.startsWith('网站显示大小 1'))).toBe(true);
  });
  it('包连接的不是这个网站、或带着开发版构建编号：报出来', async () => {
    const { s } = await serve(() => pkg('https://other.example', (out) => manifest(out, (m) => { m.version_name = `${ver} (1a2b3c4d)`; })));
    const p = await checkSite(s.origin, { dirty: () => [] });
    expect(p.some((x) => x.startsWith('网站上的安装包连接 https://other.example，不是这个网站'))).toBe(true);
    expect(p).toContain(`网站上的安装包带着开发版构建编号（${ver} (1a2b3c4d)）`);
  });
  it('读不到当前版本 / 下载失败 / 连不上网站：不通过，说明哪一步', async () => {
    const a = await site({ '/api/v1/extension/latest': { status: 503, body: '{}' } });
    expect(await checkSite(a.origin, { dirty: () => [] })).toEqual(['读不到网站的当前版本：/api/v1/extension/latest 返回 503']);
    const { s, routes, url } = await serve((o) => pkg(o));
    routes[url] = { status: 503, body: '' };
    expect(await checkSite(s.origin, { dirty: () => [] })).toEqual([`下载安装包失败：${url} 返回 503`]);
    routes['/api/v1/extension/latest'] = { body: '<!doctype html>', type: 'text/html' };
    expect(await checkSite(s.origin, { dirty: () => [] })).toEqual(['读不到网站的当前版本：/api/v1/extension/latest 返回的不是版本信息']);
    routes['/api/v1/extension/latest'] = { body: 'null' };
    expect(await checkSite(s.origin, { dirty: () => [] })).toEqual(['读不到网站的当前版本：/api/v1/extension/latest 返回的不是版本信息']);
    routes['/api/v1/extension/latest'] = { body: JSON.stringify({ version: ver, size_bytes: 15, sha256: sha(Buffer.from('<!doctype html>')), download_url: url }) };
    routes[url] = { body: '<!doctype html>', type: 'text/html' };
    expect(await checkSite(s.origin, { dirty: () => [] })).toEqual(['下载到的文件不是能打开的安装包（读不出 manifest.json）']);
    s.srv.close(() => {});
    await new Promise((ok) => setTimeout(ok, 50));
    const p = await checkSite(s.origin, { dirty: () => [] });
    expect(p.length).toBe(1);
    expect(p[0].startsWith(`连不上网站 ${s.origin}`)).toBe(true);
  });
});

describe('命令行参数（审查低 3）', () => {
  const cli = (...a) => { try { execFileSync('node', [path.join(ROOT, 'scripts/release-check.mjs'), ...a], { stdio: 'pipe', encoding: 'utf8' }); return { code: 0 }; } catch (e) { return { code: e.status, err: e.stderr }; } };
  it.each([
    [['--site'], '--site 后面要写网址'],
    [['--site', '--expect-origin', 'https://a.example'], '--site 后面要写网址'],
    [['--sites', 'https://a.example'], '不认识的参数 --sites'],
    [['--site', 'vco'], '不是网址'],
    [['--site', 'localhost:8710'], '不是网址（要以 http:// 或 https:// 开头）'],
    [['--site', 'https://a.example', '--expect-origin', 'https://a.example'], '不能一起用'],
  ])('%j：报用法、退出码 2，不改跑本机核对', (args, msg) => {
    const r = cli(...args);
    expect(r.code).toBe(2);
    expect(r.err).toContain(msg);
    expect(r.err).not.toContain('✓');
  });
});
