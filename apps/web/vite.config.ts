import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// 开发期网站与 API 同源：/api 代理到本机后端（Cookie 与 CSRF 按同源工作）
// 浏览器测试的独立服务（scripts/e2e-stack.sh）用 VCO_WEB_PORT / VCO_API_ORIGIN 改为 8810 → 8800
const port = Number(process.env.VCO_WEB_PORT ?? 8710);
const api = process.env.VCO_API_ORIGIN ?? 'http://127.0.0.1:8700';

export default defineConfig({
  plugins: [react()],
  // cors:false：开发服务器不自行回答插件的预检请求，交给后端按已登记的插件 ID 判断
  server: { host: '127.0.0.1', port, strictPort: true, cors: false, proxy: { '/api': { target: api, changeOrigin: false } } },
  preview: { host: '127.0.0.1', port, strictPort: true, proxy: { '/api': { target: api, changeOrigin: false } } },
});
