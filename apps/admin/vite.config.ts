import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// 管理后台（F18.1）：单独的网站，开发时 8720；/api 代理到本机后端（与用户网站同一个后端进程）
// 浏览器测试的独立服务（scripts/e2e-stack.sh）用 VCO_ADMIN_PORT / VCO_API_ORIGIN 改为 8820 → 8800
const port = Number(process.env.VCO_ADMIN_PORT ?? 8720);
const api = process.env.VCO_API_ORIGIN ?? 'http://127.0.0.1:8700';

export default defineConfig({
  plugins: [react()],
  server: { host: '127.0.0.1', port, strictPort: true, proxy: { '/api': { target: api, changeOrigin: false } } },
  preview: { host: '127.0.0.1', port, strictPort: true, proxy: { '/api': { target: api, changeOrigin: false } } },
});
