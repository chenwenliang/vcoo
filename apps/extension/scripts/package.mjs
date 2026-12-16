// F16.4：每个版本同时产出两个包（A29）
//   - 直接下载包 vco-extension-<ver>.zip：解压后“加载已解压的扩展程序”，附 SHA-256 校验码
//   - 应用商店包 vco-extension-<ver>-store.zip：不含开发用 key，由商店分配 ID
//   两个包都不写开发版构建编号（F16.5，VCO_RELEASE_BUILD=1）
// 并更新 infra/extension-release.json（版本、日期、大小、校验码、下载地址）。下载地址前缀由 VCO_DOWNLOAD_BASE 指定。
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const here = new URL('../', import.meta.url).pathname;
const root = path.resolve(here, '../..');
const pkg = JSON.parse(fs.readFileSync(`${here}package.json`, 'utf8'));
const ver = pkg.version;
const out = path.join(root, 'infra', 'releases');
fs.mkdirSync(out, { recursive: true });

function build(store) {
  execFileSync('npm', ['run', 'build'], { cwd: here, stdio: 'inherit', env: { ...process.env, VCO_STORE_BUILD: store ? '1' : '0', VCO_RELEASE_BUILD: '1' } });
  const name = `vco-extension-${ver}${store ? '-store' : ''}.zip`;
  const file = path.join(out, name);
  fs.rmSync(file, { force: true });
  // -X：不写入额外文件属性；固定内容 → 可复现的校验码（同一构建输出）
  execFileSync('zip', ['-qrX', file, '.'], { cwd: path.join(here, 'dist') });
  const buf = fs.readFileSync(file);
  return { name, size: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') };
}

const localDate = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

const store = build(true);
const direct = build(false); // 最后构建直接下载版，dist 保持为开发可加载的版本
const base = process.env.VCO_DOWNLOAD_BASE ?? '/downloads';
const releaseFile = path.join(root, 'infra', 'extension-release.json');
const release = JSON.parse(fs.readFileSync(releaseFile, 'utf8'));
Object.assign(release, {
  version: ver,
  date: localDate(new Date()), // 本机日期（toISOString 是世界时，本机时间早于世界时 0 点时会写成前一天）
  size_bytes: direct.size,
  download_url: `${base}/${direct.name}`,
  sha256: direct.sha256,
  // 包连接的网站（M4.9）：取自刚构建的直接下载包清单，供 scripts/release-check.mjs 核对
  server_origin: JSON.parse(fs.readFileSync(path.join(here, 'dist', 'manifest.json'), 'utf8')).externally_connectable.matches[0].replace(/\/\*$/, ''),
});
fs.writeFileSync(releaseFile, JSON.stringify(release, null, 2) + '\n');
fs.writeFileSync(path.join(out, `${direct.name}.sha256`), `${direct.sha256}  ${direct.name}\n`);
fs.writeFileSync(path.join(out, `${store.name}.sha256`), `${store.sha256}  ${store.name}\n`);
// 不再复制到网站静态目录（B4）：F18.7 起下载只走后台“发布管理”发布的版本，直接下载包由人上传
console.log(JSON.stringify({ direct, store }, null, 2));
