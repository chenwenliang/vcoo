import path from 'node:path';
import { defineConfig } from '@playwright/test';

// 证据目录：默认 M1；后续回归运行用 VCO_EVIDENCE_DIR 指向各自目录，避免覆盖已验收的 M1 证据
const evidence = process.env.VCO_EVIDENCE_DIR ?? 'docs/m1/evidence';

// 依赖独立的测试服务（scripts/e2e.sh 自动启动、结束后停止：网站 8810、API 8800、数据库 vco_e2e、插件 dist-e2e，模拟模型）
export default defineConfig({
  testDir: '.',
  globalSetup: './global-setup.ts',
  timeout: 60_000,
  workers: 1,
  // 证据目录可以是绝对路径（ISS-031 ③：绝对路径照用，不拼进项目目录）
  reporter: [['list'], ['json', { outputFile: path.isAbsolute(evidence) ? path.join(evidence, 'e2e-results.json') : `../../${evidence}/e2e-results.json` }]],
  use: { baseURL: 'http://127.0.0.1:8810', trace: 'retain-on-failure' },
});
