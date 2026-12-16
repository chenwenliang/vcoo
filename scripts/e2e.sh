#!/bin/sh
# 浏览器端到端测试：在独立的测试服务上运行（scripts/e2e-stack.sh：数据库 vco_e2e、API 8800、网站 8810、插件 dist-e2e，模拟模型），
# 结束（含失败、中断）后停止测试服务。不停止、不切换开发服务（8700 / 8710），用户体验期间也可以运行。
ROOT=$(cd "$(dirname "$0")/.." && pwd)
STACK="$ROOT/scripts/e2e-stack.sh"
node "$ROOT/scripts/check-node.mjs" || exit 1  # Node 版本不对不跑（PLAN-015-v1-B2）
# 证据目录：没有指定时写到临时目录，绝不写进已验收的证据目录（ISS-038：曾覆盖 docs/m1/evidence 与 docs/m2/F08.1/e2e）
export VCO_EVIDENCE_DIR="${VCO_EVIDENCE_DIR:-.dev-logs/e2e/evidence}"
export VCO_F081_EVIDENCE="${VCO_F081_EVIDENCE:-$VCO_EVIDENCE_DIR/f08_1}"
cleanup_profiles() {
  # 每个用例都会在系统临时目录新建一次性的测试浏览器资料（vco-<测试>-xxxxxx），从不复用：结束（含中断）时删除。
  # 2026-10-12 累积约 13.6 GB 导致磁盘满、数据库写入失败。素材目录（vco-s2b-media 等）不删
  TMP=$(node -e "console.log(require('os').tmpdir())")
  for d in "$TMP"/vco-f073-* "$TMP"/vco-f091-* "$TMP"/vco-e2e-* "$TMP"/vco-f081-* "$TMP"/vco-s2b-* "$TMP"/vco-samples-*; do
    case "$d" in *-media|*-ted) continue ;; esac
    [ -d "$d/Default" ] || [ -f "$d/Local State" ] && rm -rf "$d"
  done
}
trap '"$STACK" down; cleanup_profiles; exit 130' INT TERM
"$STACK" up || { "$STACK" down; exit 1; }
cd "$ROOT" && npx playwright test -c tests/e2e/playwright.config.ts "$@"
STATUS=$?
trap - INT TERM
"$STACK" down
cleanup_profiles
exit $STATUS
