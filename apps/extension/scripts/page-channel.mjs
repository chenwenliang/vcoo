// 内容脚本 ↔ 页面脚本的通道名字（C5，P3；用户 2026-11-03 选“按代码内容算出”）：按插件代码内容（src 下会打包的代码文件与 package.json，含相对路径；测试文件不算）
// 算指纹，派生出请求、回传两个名字。同样的代码打出同样的名字（发布核对 ISS-147 要求同一代码重新打包逐文件一致、开发版编号 F16.5 代码不变就不变），
// 代码一改名字就变；不是固定的名字，网页猜不到。build-page.mjs 把它写进内容脚本与两个页面脚本。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const CODE = /\.(ts|tsx|mts|mjs|json|css|html)$/; // 只算代码文件：系统自动生成的文件（如 .DS_Store）不影响名字
const TEST = /\.test\./; // 测试文件不进插件：只改测试时名字不变（浏览器测试按代码算名字时，与已构建的插件一致）

function files(dir, base) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name), base) : CODE.test(e.name) && !TEST.test(e.name) ? [path.relative(base, path.join(dir, e.name)).split(path.sep).join('/')] : []));
}

export function pageChannel(extDir) {
  const hash = crypto.createHash('sha256');
  for (const rel of ['package.json', ...files(path.join(extDir, 'src'), extDir).sort()]) {
    hash.update(rel + '\0');
    hash.update(fs.readFileSync(path.join(extDir, rel)));
    hash.update('\0');
  }
  const seed = hash.digest('hex');
  const name = (role) => crypto.createHash('sha256').update(`${seed}:${role}`).digest('hex').slice(0, 16);
  return { req: name('req'), res: name('res') };
}
