// 脚本是不是被直接运行（ISS-166，PLAN-022-v1）：把运行时写的路径（process.argv[1]）和脚本自己的路径都换成真实路径再比较。
// 经链接、相对路径、带 .. 或路径带空格中文运行时也认得出；按字面比较时经链接运行会被当成“被引用”，什么都不做、退出码 0。
// 读不到（没有 argv[1]、文件不存在）就当作不是直接运行，与被引用时一样不做事。
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

/** 用法：if (isMain(import.meta.url)) { … } */
export function isMain(importMetaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  try {
    return fs.realpathSync.native(argv1) === fs.realpathSync.native(fileURLToPath(importMetaUrl));
  } catch {
    return false;
  }
}
