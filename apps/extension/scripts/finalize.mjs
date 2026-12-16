// 生成 dist/manifest.json 与图标。开发版写入固定公钥（ID 固定）；应用商店包由 package.mjs 去掉 key。
// 开发版另在“版本名称”写入构建编号（F16.5，如 0.1.0 (1a2b3c4d)）；发布用的两个包（package.mjs）不写。
import fs from 'node:fs';
import { buildId } from './build-id.mjs';
const here = new URL('../', import.meta.url).pathname;
const pkg = JSON.parse(fs.readFileSync(`${here}package.json`, 'utf8'));
const server = process.env.VCO_SERVER_ORIGIN ?? 'http://127.0.0.1:8710';
const out = `${here}${process.env.VCO_EXT_OUT ?? 'dist'}`;
export const SITES = ['https://www.youtube.com/*', 'https://x.com/*', 'https://twitter.com/*'];
const manifest = {
  manifest_version: 3,
  name: 'VCO',
  description: 'Bilingual subtitles for YouTube and X videos.',
  version: pkg.version,
  minimum_chrome_version: '116',
  action: { default_popup: 'popup.html', default_title: 'VCO', default_icon: { 16: 'icons/16.png', 32: 'icons/32.png', 48: 'icons/48.png', 128: 'icons/128.png' } },
  icons: { 16: 'icons/16.png', 32: 'icons/32.png', 48: 'icons/48.png', 128: 'icons/128.png' },
  background: { service_worker: 'sw.js', type: 'module' },
  // M1：登录桥接与本地存储。M2 F07.1：只访问 YouTube 与 X（含 twitter.com），识别视频；
  // scripting 用于插件安装/更新前已打开的标签页补注入识别脚本。
  // F07.3 只录视频本身的声音（视频元素 captureStream），不需要额外权限；整页录音（tabCapture）随 F07.4 加入。
  // ISS-181 S3：offscreen 建插件隐藏页面，在里面做语音检测、切段、压缩（不弹授权提示）
  permissions: ['storage', 'identity', 'scripting', 'offscreen'],
  host_permissions: SITES,
  content_scripts: [
    { matches: SITES, js: ['content.js'], run_at: 'document_idle' },
    // 页面环境脚本：X 需尽早运行才能旁听 X 自己的数据请求
    { matches: ['https://www.youtube.com/*'], js: ['youtube-main.js'], run_at: 'document_start', world: 'MAIN' },
    { matches: ['https://x.com/*', 'https://twitter.com/*'], js: ['x-main.js'], run_at: 'document_start', world: 'MAIN' },
  ],
  externally_connectable: { matches: [`${server}/*`] },
  // S2b（D5、N4）：不对网页开放任何插件文件（录音改用 MediaStreamTrackProcessor，不再需要 worklet.js）
  // ISS-181 S3：插件自己的页面允许运行 WebAssembly（语音检测的计算组件 onnxruntime-web）；其余同默认
  content_security_policy: { extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'" },
};
if (process.env.VCO_STORE_BUILD !== '1') manifest.key = fs.readFileSync(`${here}dev-key.pub.b64`, 'utf8').trim();
fs.mkdirSync(`${out}/icons`, { recursive: true });
for (const n of [16, 32, 48, 128]) fs.copyFileSync(`${here}public/icons/${n}.png`, `${out}/icons/${n}.png`);
// 语音检测（ISS-181 S3）：onnxruntime-web 单线程 WebAssembly 版原样复制（运行时加载，不经构建工具处理）与 Silero VAD 模型（MIT 许可）
const ortDir = new URL('./', import.meta.resolve('onnxruntime-web')).pathname;
fs.mkdirSync(`${out}/ort`, { recursive: true });
for (const f of ['ort.wasm.min.mjs', 'ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm']) fs.copyFileSync(`${ortDir}${f}`, `${out}/ort/${f}`);
fs.copyFileSync(`${here}assets/onnxruntime-web.LICENSE.txt`, `${out}/ort/LICENSE.txt`);
fs.mkdirSync(`${out}/vad`, { recursive: true });
for (const f of ['silero_vad.onnx', 'silero_vad.LICENSE.txt']) fs.copyFileSync(`${here}assets/${f}`, `${out}/vad/${f}`);
// 先放好其余文件再算编号；清单最后写（后台在清单缺失时视为正在构建）
if (process.env.VCO_RELEASE_BUILD !== '1') manifest.version_name = `${pkg.version} (${buildId(out)})`;
fs.writeFileSync(`${out}/manifest.json`, JSON.stringify(manifest, null, 2) + '\n');
console.log('manifest written', manifest.version_name ?? manifest.version, server);
