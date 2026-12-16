#!/bin/sh
# Claude Code 自动执行（PostToolUse：Edit/Write 之后）。
# 1) 记录本轮改动涉及的部分，供每轮结束时的快速测试使用（stop-tests.sh）；
# 2) 改插件 → 提醒用户在 chrome://extensions 重新加载 VCO（ISS-011 教训）；
#    改后台 → 提醒重启 API 与处理程序，避免用户验收看到旧版本。
ROOT="${CLAUDE_PROJECT_DIR:-$(cd "$(dirname "$0")/../.." && pwd)}"
STATE="$ROOT/.claude/hook-state"
FILE=$(jq -r '.tool_input.file_path // .tool_response.filePath // empty')
[ -z "$FILE" ] && exit 0
REL=${FILE#"$ROOT"/}

AREA=""
MSG=""
case "$REL" in
  apps/extension/*)
    AREA="frontend"
    MSG="【自动提醒】本次修改了插件代码（${REL}）。交付或请用户检查前：先运行 npm run -w @vco/extension build，并明确提醒用户在 chrome://extensions 重新加载 VCO，否则用户看到的仍是旧版本。" ;;
  apps/web/*|apps/admin/*|packages/*)
    AREA="frontend" ;;
  services/backend/.venv/*) ;;
  services/backend/*.py)
    AREA="backend"
    MSG="【自动提醒】本次修改了后台代码（${REL}）。请用户检查前必须重启本机 API 与处理程序（按 scripts/dev.sh 中的命令，真实模型连接模式），否则用户看到的仍是旧版本。" ;;
esac
[ -z "$AREA" ] && exit 0

mkdir -p "$STATE"
grep -qx "$AREA" "$STATE/changed" 2>/dev/null || echo "$AREA" >> "$STATE/changed"

if [ -n "$MSG" ]; then
  jq -n --arg m "$MSG" '{hookSpecificOutput:{hookEventName:"PostToolUse",additionalContext:$m}}'
fi
exit 0
