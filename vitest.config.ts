import { defineConfig } from 'vitest/config';

export default defineConfig({
  // 内容脚本 ↔ 页面脚本的通道名字：打包时按代码内容算出（apps/extension/scripts/page-channel.mjs），单元测试里用固定的测试名字（C5）
  define: { __VCO_PAGE_REQ__: JSON.stringify('test-page-req'), __VCO_PAGE_RES__: JSON.stringify('test-page-res') },
  test: {
    include: ['packages/*/src/**/*.test.{ts,tsx}', 'apps/*/src/**/*.test.{ts,tsx}', 'tests/real/**/*.test.mjs', 'scripts/**/*.test.mjs'],
    environment: 'node',
  },
});
