import { execFileSync } from 'node:child_process';

// 只针对浏览器测试的独立数据库 vco_e2e：清空限流计数，避免多次运行端到端测试触发按来源的次数限制
export default function globalSetup() {
  execFileSync('psql', ['postgresql://vco:vco-dev-only@127.0.0.1:5432/vco_e2e', '-c', 'delete from rate_limits'], { stdio: 'ignore' });
}
