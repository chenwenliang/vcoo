// 插件安装包自动核对（M4.9 T5；B4 起比对现在的代码，ISS-147）：
//   不带参数：安装页显示的版本 / 大小 / 校验码（infra/extension-release.json）= 打包目录里的文件，检查包里的清单，
//            网站静态目录里没有安装包，并用现在的代码按发布方式重新构建一次、与直接下载包逐个文件比对（有没提交的改动时不通过）。
//   --site 网址：从这个网站读当前版本、下载它的安装包，核对校验码后同样与现在的代码比对（核对用户实际下载到的那个）。
// 用法：node scripts/release-check.mjs [--expect-origin https://正式网站] | --site https://正式网站   （有问题时列出并以 1 退出）
// 也被 scripts/release-check.test.mjs 放进单元测试一起跑（对仓库实际文件跑时不比对现在的代码）。
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from './is-main.mjs';

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT = path.join(SRC_ROOT, 'apps', 'extension');
// 会进插件安装包的代码、依赖与构建配置：有没提交的改动只看这些（tsconfig.base.json 被插件的 tsconfig 继承，审查低 5）
const SOURCE_PATHS = ['apps/extension', 'packages', 'package.json', 'package-lock.json', 'tsconfig.base.json'];
const WEB_PUBLIC = path.join('apps', 'web', 'public'); // 网站静态目录：不放安装包（F18.7 起下载只走后台发布的版本）

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const unzipList = (zip) => execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8', stdio: 'pipe' }).split('\n').filter((n) => n && !n.endsWith('/')).sort();
const unzipFile = (zip, name) => execFileSync('unzip', ['-p', zip, name], { maxBuffer: 64 * 1024 * 1024, stdio: 'pipe' });
const filesIn = (dir, base = dir) => fs.readdirSync(dir, { withFileTypes: true })
  .flatMap((e) => (e.isDirectory() ? filesIn(path.join(dir, e.name), base) : [path.relative(base, path.join(dir, e.name)).split(path.sep).join('/')]))
  .sort();
const originOf = (m) => m.externally_connectable?.matches?.[0]?.replace(/\/\*$/, '');
const errText = (e) => String(e.stderr?.toString().trim().split('\n').slice(-3).join(' ') || e.message);

/** 用现在的代码按发布方式（与 apps/extension/scripts/package.mjs 相同）构建到临时目录，返回目录（调用者删除）。不碰 apps/extension/dist。 */
export function buildFromSource({ origin, store }) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-src-'));
  // 不继承调用者的 NODE_ENV：设成 test / development 时会打出开发版 React，与干净终端里打包的结果不同（审查中 1）
  const { NODE_ENV: _mode, ...env } = process.env;
  try {
    execFileSync('npm', ['run', 'build'], {
      cwd: EXT,
      stdio: 'pipe',
      // finalize.mjs / build-page.mjs 按插件目录拼输出目录，所以传相对路径
      env: { ...env, VCO_EXT_OUT: path.relative(EXT, out), VCO_SERVER_ORIGIN: origin, VCO_STORE_BUILD: store ? '1' : '0', VCO_RELEASE_BUILD: '1' },
    });
  } catch (e) {
    fs.rmSync(out, { recursive: true, force: true });
    throw new Error(errText(e));
  }
  return out;
}

/** SOURCE_PATHS 里没提交的改动（含没加进 Git 的新文件；改名的新旧路径都列出）。不是 Git 仓库时抛错。 */
export function uncommitted(dir) {
  // -z：路径原样输出（中文、空格不加引号转义），改名时新路径后紧跟旧路径（审查低 1）
  const parts = execFileSync('git', ['status', '--porcelain', '-z', '--untracked-files=all', '--', ...SOURCE_PATHS], { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).split('\0');
  const files = new Set();
  for (let i = 0; i < parts.length; i++) {
    if (!parts[i]) continue;
    files.add(parts[i].slice(3));
    if (/[RC]/.test(parts[i].slice(0, 2))) files.add(parts[++i]);
  }
  return [...files].sort();
}

/** 包（zip 文件）解开后与现在的代码打出来的逐个文件比对；label 用在说明里。 */
function compareWithSource(zip, label, { build = buildFromSource, dirty = () => uncommitted(SRC_ROOT) } = {}) {
  const problems = [];
  try {
    const files = dirty();
    if (files.length) problems.push(`有没提交的改动：${files.join('、')}（先提交再打包，包才能对上某一次提交）`);
  } catch (e) {
    problems.push(`确认不了有没提交的改动：${errText(e)}`);
  }
  const m = JSON.parse(unzipFile(zip, 'manifest.json'));
  let out;
  try {
    out = build({ origin: originOf(m), store: !m.key });
  } catch (e) {
    problems.push(`用现在的代码构建失败：${errText(e)}`);
    return problems;
  }
  try {
    const have = unzipList(zip);
    const want = filesIn(out);
    const diff = [];
    for (const n of have.filter((x) => !want.includes(x))) diff.push(`${label}里多了 ${n}（现在的代码打不出这个文件）`);
    for (const n of want.filter((x) => !have.includes(x))) diff.push(`${label}里少了 ${n}`);
    for (const n of have.filter((x) => want.includes(x))) {
      const a = unzipFile(zip, n);
      const b = fs.readFileSync(path.join(out, n));
      const same = n === 'manifest.json' ? JSON.stringify(JSON.parse(a)) === JSON.stringify(JSON.parse(b)) : a.equals(b);
      if (!same) diff.push(`${label}里的 ${n} 与现在的代码打出来的不同`);
    }
    if (diff.length) problems.push(...diff, `${label}不是用现在的代码打的：请先提交改动，再重新打包（npm run -w @vco/extension package）；如果刚换过依赖，先按锁定文件安装（npm ci）再比`);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
  return problems;
}

/** 返回发现的问题（中文说明）；空数组表示全部一致。root 为仓库根目录；compareSource 时另与现在的代码比对（build / dirty 供测试替换）。 */
export function checkRelease(root, { expectOrigin, compareSource = false, build, dirty } = {}) {
  const problems = [];
  const releaseFile = path.join(root, 'infra', 'extension-release.json');
  const release = JSON.parse(fs.readFileSync(releaseFile, 'utf8'));
  const ver = JSON.parse(fs.readFileSync(path.join(root, 'apps', 'extension', 'package.json'), 'utf8')).version;
  const direct = `vco-extension-${ver}.zip`;
  const store = `vco-extension-${ver}-store.zip`;
  const relDir = path.join(root, 'infra', 'releases');
  const webDir = path.join(root, WEB_PUBLIC);
  const want = expectOrigin && new URL(expectOrigin).origin; // 末尾多打的“/”不算不同（复核低 1）

  if (release.version !== ver) problems.push(`版本记录是 ${release.version}，插件代码是 ${ver}（改了版本号没有重新打包）`);
  if (path.posix.basename(release.download_url ?? '') !== direct) problems.push(`下载地址 ${release.download_url} 不是 ${direct}`);
  const zips = fs.existsSync(webDir) ? filesIn(webDir).filter((n) => n.toLowerCase().endsWith('.zip')) : [];
  if (zips.length) problems.push(`网站静态目录 ${WEB_PUBLIC.split(path.sep).join('/')} 里不应有安装包（下载只走后台发布的版本）：${zips.join('、')}`);
  for (const name of [direct, store]) {
    if (!fs.existsSync(path.join(relDir, name))) problems.push(`缺少 ${path.relative(root, path.join(relDir, name))}`);
  }
  if (problems.some((p) => p.startsWith('缺少'))) return problems;

  const relBuf = fs.readFileSync(path.join(relDir, direct));
  if (sha(relBuf) !== release.sha256) problems.push('打包目录里的包与安装页显示的校验码不一致');
  if (relBuf.length !== release.size_bytes) problems.push(`安装页显示大小 ${release.size_bytes}，打包目录里的文件是 ${relBuf.length}`);
  for (const name of [direct, store]) {
    const f = path.join(relDir, `${name}.sha256`);
    const want = `${sha(fs.readFileSync(path.join(relDir, name)))}  ${name}\n`;
    if (!fs.existsSync(f) || fs.readFileSync(f, 'utf8') !== want) problems.push(`${name}.sha256 与文件不一致`);
  }

  const dm = JSON.parse(unzipFile(path.join(relDir, direct), 'manifest.json'));
  const sm = JSON.parse(unzipFile(path.join(relDir, store), 'manifest.json'));
  for (const [label, m] of [['直接下载包', dm], ['应用商店包', sm]]) {
    if (m.version !== ver) problems.push(`${label}里的版本是 ${m.version}`);
    if (m.version_name !== undefined) problems.push(`${label}带着开发版构建编号（${m.version_name}）`);
    const matches = m.externally_connectable?.matches ?? [];
    if (matches.length !== 1) problems.push(`${label}允许连接 ${matches.length} 个网站（应只有 1 个）：${matches.join('、')}`);
    const origin = originOf(m);
    if (origin !== release.server_origin) problems.push(`${label}连接 ${origin}，版本记录写的是 ${release.server_origin}`);
    if (want && origin !== want) problems.push(`${label}连接 ${origin}，不是要求的 ${want}`);
  }
  if (!dm.key) problems.push('直接下载包缺少固定编号（key），装上后网站认不出插件');
  if (sm.key) problems.push('应用商店包不应带开发用的固定编号（key）');

  // 两个包除清单外内容相同
  const dl = unzipList(path.join(relDir, direct));
  const sl = unzipList(path.join(relDir, store));
  if (dl.join('\n') !== sl.join('\n')) problems.push('两个包的文件列表不同');
  else for (const n of dl.filter((x) => x !== 'manifest.json')) {
    if (sha(unzipFile(path.join(relDir, direct), n)) !== sha(unzipFile(path.join(relDir, store), n))) problems.push(`两个包里的 ${n} 不同`);
  }
  const { key: _k, ...dRest } = dm;
  if (JSON.stringify(dRest) !== JSON.stringify(sm)) problems.push('两个包的清单除固定编号外不同');

  // 包里的代码是不是现在的代码（B4）：两个包除清单外相同，所以只比直接下载包
  if (compareSource) problems.push(...compareWithSource(path.join(relDir, direct), '直接下载包', { build, dirty }));
  return problems;
}

/** --site：网站当前版本的安装包（用户实际下载到的）与现在的代码比对。fetchImpl / build / dirty 供测试替换。 */
export async function checkSite(site, { build, dirty, fetchImpl = fetch } = {}) {
  const origin = new URL(site).origin;
  const get = async (p) => {
    try {
      return await fetchImpl(origin + p, { redirect: 'manual' });
    } catch (e) {
      throw new Error(`连不上网站 ${origin}：${e.cause?.code ?? e.message}`);
    }
  };
  let latest;
  let zip;
  try {
    const r = await get('/api/v1/extension/latest');
    if (!r.ok) return [`读不到网站的当前版本：/api/v1/extension/latest 返回 ${r.status}`];
    latest = await r.json().catch(() => null);
    if (typeof latest?.download_url !== 'string' || !latest.download_url.startsWith('/')) return ['读不到网站的当前版本：/api/v1/extension/latest 返回的不是版本信息'];
    const f = await get(latest.download_url);
    if (!f.ok) return [`下载安装包失败：${latest.download_url} 返回 ${f.status}`];
    zip = Buffer.from(await f.arrayBuffer());
  } catch (e) {
    return [e.message];
  }
  const problems = [];
  if (sha(zip) !== latest.sha256) problems.push('下载到的安装包与网站显示的校验码不一致');
  if (zip.length !== latest.size_bytes) problems.push(`网站显示大小 ${latest.size_bytes}，下载到的文件是 ${zip.length}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vco-site-'));
  try {
    const file = path.join(dir, path.posix.basename(latest.download_url));
    fs.writeFileSync(file, zip);
    let m;
    try {
      m = JSON.parse(unzipFile(file, 'manifest.json'));
    } catch {
      return [...problems, '下载到的文件不是能打开的安装包（读不出 manifest.json）'];
    }
    if (m.version !== latest.version) problems.push(`网站显示版本 ${latest.version}，安装包里的是 ${m.version}`);
    if (m.version_name !== undefined) problems.push(`网站上的安装包带着开发版构建编号（${m.version_name}）`);
    if (originOf(m) !== origin) problems.push(`网站上的安装包连接 ${originOf(m)}，不是这个网站 ${origin}`);
    if (!m.key) problems.push('网站上的安装包缺少固定编号（key），装上后网站认不出插件');
    problems.push(...compareWithSource(file, '网站上的安装包', { build, dirty }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return problems;
}

// 直接运行时（路径含空格、经链接运行也能正确判断，审查低 5、ISS-166）
if (isMain(import.meta.url)) {
  const usage = (why) => { console.error(`✗ ${why}\n用法：node scripts/release-check.mjs [--expect-origin https://正式网站] | --site https://正式网站`); process.exit(2); };
  const args = process.argv.slice(2);
  const opts = {};
  for (let i = 0; i < args.length; i += 2) {
    if (args[i] !== '--site' && args[i] !== '--expect-origin') usage(`不认识的参数 ${args[i]}`);
    if (!args[i + 1] || args[i + 1].startsWith('--')) usage(`${args[i]} 后面要写网址`);
    // 没写 http(s):// 时（如 localhost:8710）会被当成别的协议，按“不是网址”报（复核低 2）
    if (!/^https?:$/.test(URL.parse(args[i + 1])?.protocol ?? '')) usage(`${args[i]} 后面的 ${args[i + 1]} 不是网址（要以 http:// 或 https:// 开头）`);
    opts[args[i]] = args[i + 1];
  }
  if (opts['--site'] && opts['--expect-origin']) usage('--site 与 --expect-origin 不能一起用（--site 本来就要求包连接这个网站）');
  const site = opts['--site'];
  const problems = site ? await checkSite(site) : checkRelease(SRC_ROOT, { expectOrigin: opts['--expect-origin'], compareSource: true });
  if (problems.length) { console.error(problems.map((p) => `✗ ${p}`).join('\n')); process.exit(1); }
  console.log(site ? `✓ 网站 ${new URL(site).origin} 当前版本的安装包与现在的代码打出来的相同` : '✓ 安装包与安装页记录一致，且与现在的代码打出来的相同');
}
