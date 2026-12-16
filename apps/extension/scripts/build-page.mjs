// 内容脚本与页面环境脚本必须是单文件经典脚本（不能用模块分块），逐个打包为 IIFE。
// 三者之间的通道名字按代码内容算出、同时写进三个文件（C5，scripts/page-channel.mjs）。
import { build } from 'vite';
import { pageChannel } from './page-channel.mjs';
const here = new URL('../', import.meta.url).pathname;
const channel = pageChannel(here);
const entries = { content: 'src/content.ts', 'youtube-main': 'src/page/youtube-main.ts', 'x-main': 'src/page/x-main.ts' };
for (const [name, entry] of Object.entries(entries)) {
  await build({
    root: here,
    configFile: false,
    logLevel: 'warn',
    define: { __VCO_PAGE_REQ__: JSON.stringify(channel.req), __VCO_PAGE_RES__: JSON.stringify(channel.res) },
    build: {
      outDir: process.env.VCO_EXT_OUT ?? 'dist',
      emptyOutDir: false,
      target: 'chrome116',
      minify: true,
      lib: { entry, formats: ['iife'], name: `vco_${name.replace('-', '_')}`, fileName: () => `${name}.js` },
    },
  });
}
console.log('page scripts built');
