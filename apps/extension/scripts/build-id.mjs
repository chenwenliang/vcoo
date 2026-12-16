// 开发版插件构建编号（F16.5）：按构建出的全部文件内容（含相对路径）算指纹，取 8 位。
// 内容不变编号就不变，所以只是重新构建不会被当成“插件已更新”。清单本身（写入编号的地方）不计入。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function files(dir, base = dir) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name), base) : [path.relative(base, path.join(dir, e.name)).split(path.sep).join('/')]));
}

export function buildId(dir) {
  const hash = crypto.createHash('sha256');
  for (const rel of files(dir).filter((f) => f !== 'manifest.json').sort()) {
    hash.update(rel + '\0');
    hash.update(fs.readFileSync(path.join(dir, rel)));
    hash.update('\0');
  }
  return hash.digest('hex').slice(0, 8);
}
