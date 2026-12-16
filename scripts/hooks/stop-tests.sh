#!/bin/sh
# Claude Code 自动执行（Stop：每轮回复结束前）。
# 本轮改过代码时自动跑“快速测试”：前端/插件单元测试（vitest）与类型检查（npm run typecheck，B1）、后台测试（pytest）。
# 不包含浏览器端到端测试 scripts/e2e.sh（它会临时切换模拟模式，只在交付前手动运行）。
# 快速测试通过 ≠ 可以交付；交付前仍须跑全部测试并写进报告（见 docs/standards/testing.md 第 1 节）。
# 失败时阻止结束、把失败摘要交回 Claude 继续修复；连续 3 次仍失败则放行并提示用户，避免死循环。
ROOT="${CLAUDE_PROJECT_DIR:-$(cd "$(dirname "$0")/../.." && pwd)}"
STATE="$ROOT/.claude/hook-state"
CHANGED="$STATE/changed"
[ -s "$CHANGED" ] || exit 0

# 其他测试正在运行时不启动（2026-10-13 用户要求：自动快速测试不与其他测试同时运行；后端分 4 路后两组后端测试仍共用分路测试库和写死名字的自建库，也会互相抢 CPU，会互相干扰，PLAN-033 修订 1）。
# 保留“改过代码”标记，下一轮再跑。检查统一用 scripts/tests-busy.mjs（ISS-159：pgrep 接管道会把自己算进去）。
BUSY=$(node "$ROOT/scripts/tests-busy.mjs" 2>&1)
case $? in
  0) ;;
  1)
    jq -n --arg m "自动快速测试本轮未运行：其他测试正在运行（避免同时运行互相干扰）。改动标记已保留，下一轮自动补跑；不得宣称快速测试已通过。" '{systemMessage:$m}'
    exit 0 ;;
  *)
    jq -n --arg m "自动快速测试本轮未运行：无法确认是否有其他测试在运行（${BUSY}）。改动标记已保留，下一轮自动补跑；不得宣称快速测试已通过。" '{systemMessage:$m}'
    exit 0 ;;
esac

OUT="$STATE/last-run.log"
: > "$OUT"
FAIL=""
# Node 版本不符合 package.json 的 engines 时不跑测试（PLAN-015-v1-B2：在不支持的 Node 上测过不算数）
NODE_OK=1
node "$ROOT/scripts/check-node.mjs" >> "$OUT" 2>&1 || { NODE_OK=0; FAIL=" Node 版本不对（不跑测试）"; }
if [ "$NODE_OK" = 1 ] && grep -qx frontend "$CHANGED"; then
  echo "== 单元测试 npx vitest run ==" >> "$OUT"
  (cd "$ROOT" && npx vitest run >> "$OUT" 2>&1) || FAIL="$FAIL 单元测试"
  echo "== 类型检查 npm run typecheck ==" >> "$OUT"
  (cd "$ROOT" && npm run -s typecheck >> "$OUT" 2>&1) || FAIL="$FAIL 类型检查"
fi
if [ "$NODE_OK" = 1 ] && grep -qx backend "$CHANGED"; then
  echo "== 后台测试 pytest ==" >> "$OUT"
  (cd "$ROOT/services/backend" && .venv/bin/python -m pytest -q -n 4 --dist loadfile >> "$OUT" 2>&1) || FAIL="$FAIL 后台测试"
fi

if [ -z "$FAIL" ]; then
  rm -f "$CHANGED" "$STATE/fail-count"
  jq -n '{systemMessage:"自动快速测试通过（单元/类型检查/后台；不含浏览器端到端，交付前另跑全部测试）"}'
  exit 0
fi

COUNT=$(( $(cat "$STATE/fail-count" 2>/dev/null || echo 0) + 1 ))
echo "$COUNT" > "$STATE/fail-count"
TAIL=$(tail -40 "$OUT")
if [ "$COUNT" -le 3 ]; then
  jq -n --arg r "【自动快速测试未通过】失败项：${FAIL}（第 ${COUNT} 次）。完整输出：.claude/hook-state/last-run.log。请修复后再结束；若是环境问题（如数据库未启动）无法在本轮解决，向用户如实说明并记录。输出末尾：
$TAIL" '{decision:"block",reason:$r}'
else
  rm -f "$STATE/fail-count"
  jq -n --arg m "自动快速测试连续失败（${FAIL}），已停止自动重试；详见 .claude/hook-state/last-run.log。不得宣称测试通过。" '{systemMessage:$m}'
fi
exit 0
