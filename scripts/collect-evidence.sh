#!/bin/sh
# 交付前收集证据（报告防错，2026-10-10 用户选 C）：把全部测试结果写进证据目录，报告中的测试结果再由
# scripts/report-evidence.mjs 从这里生成。用法：scripts/collect-evidence.sh <证据目录（相对仓库）> [浏览器测试参数…]
# 真实测试的结果文件（四种状态之一）另放 <证据目录>/real/。
ROOT=$(cd "$(dirname "$0")/.." && pwd)
DIR=$1
[ -n "$DIR" ] || { echo "用法：$0 <证据目录> [浏览器测试参数…]"; exit 2; }
shift
node "$ROOT/scripts/check-node.mjs" || exit 1  # Node 版本不对不跑（PLAN-015-v1-B2）
mkdir -p "$ROOT/$DIR"
ST=$(mktemp -d)
{ (cd "$ROOT/services/backend" && .venv/bin/python -m pytest -q -rf -n 4 --dist loadfile --junitxml="$ROOT/$DIR/backend.xml"); echo $? > "$ST/backend"; } | tail -3
{ (cd "$ROOT" && npx vitest run --reporter=default --reporter=json --outputFile.json="$ROOT/$DIR/unit.json"); echo $? > "$ST/unit"; } | tail -4
# 类型检查（B1）：输出与退出码写进 typecheck.txt（最后一行 exit=退出码），报告里的“类型检查”一行由它生成
(cd "$ROOT" && npm run -s typecheck > "$ROOT/$DIR/typecheck.txt" 2>&1); echo "exit=$?" >> "$ROOT/$DIR/typecheck.txt"
echo "类型检查：$(tail -1 "$ROOT/$DIR/typecheck.txt")"
# 后台、单元测试与类型检查都通过 → 清掉“改过代码”标记，免得每轮结束的自动快速测试重复跑（2026-10-21 用户要求）
if [ "$(cat "$ST/backend")" = 0 ] && [ "$(cat "$ST/unit")" = 0 ] && [ "$(tail -1 "$ROOT/$DIR/typecheck.txt")" = exit=0 ]; then
  rm -f "$ROOT/.claude/hook-state/changed" "$ROOT/.claude/hook-state/fail-count"
  echo "后台、单元测试与类型检查通过，已清掉“改过代码”标记"
fi
rm -rf "$ST"
(cd "$ROOT" && VCO_EVIDENCE_DIR="$DIR" sh scripts/e2e.sh "$@" | tail -6)
curl -sf http://127.0.0.1:8700/api/v1/health > "$ROOT/$DIR/health.json" || echo '{"error":"开发服务未运行"}' > "$ROOT/$DIR/health.json"
echo "证据已写入 $DIR"
