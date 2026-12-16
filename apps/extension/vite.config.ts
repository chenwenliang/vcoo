import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// 默认服务（官方网站地址）在构建时写入；开发期为本机网站
const server = process.env.VCO_SERVER_ORIGIN ?? 'http://127.0.0.1:8710';
// 输出目录：浏览器测试的独立服务用 dist-e2e（scripts/e2e-stack.sh），不覆盖开发版 dist
const outDir = process.env.VCO_EXT_OUT ?? 'dist';

export default defineConfig({
  plugins: [react()],
  define: { __VCO_SERVER__: JSON.stringify(server) },
  build: {
    outDir,
    emptyOutDir: true,
    target: 'chrome116',
    modulePreload: false,
    rollupOptions: {
      // offscreen：插件隐藏页面，语音检测、切段、压缩（ISS-181 S3）
      input: { popup: 'popup.html', sw: 'src/sw.ts', offscreen: 'offscreen.html' },
      output: { entryFileNames: '[name].js', chunkFileNames: 'chunks/[name]-[hash].js', assetFileNames: 'assets/[name]-[hash][extname]' },
    },
  },
});
