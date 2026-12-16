#!/bin/sh
# M4.3 真实冒烟脚本的本机试跑（模拟，不是产品证据）：启动独立测试服务（scripts/e2e-stack.sh：vco_e2e、API 8800、网站 8810、模拟模型），
# 在本机 YouTube 测试页上依次跑 m2_9_smoke（第 1 次、第 2 次打开）与 m3_9_smoke（完整 / 部分字幕闭环），结束后停止测试服务。
# 不连真实 YouTube / X，不调用真实模型，不碰开发服务（8700 / 8710）。访问记录写到试跑目录，不进真实访问记录。X 用本机模拟的帖子页（dryrun.mjs routeDryX，只有 X 平台自动字幕，ISS-085 起）。
#   tests/real/m4_3_dryrun.sh <试跑目录>        （VCO_DRY_ONLY=m3_9 时只跑 m3_9_smoke；VCO_DRY_ONLY=m2_9 时只跑 m2_9_smoke）
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
DIR=${1:?用法：tests/real/m4_3_dryrun.sh <试跑目录>}
mkdir -p "$DIR"
STACK="$ROOT/scripts/e2e-stack.sh"
node "$ROOT/scripts/tests-busy.mjs" >/dev/null 2>&1 || { echo "有其他测试在运行，不试跑"; exit 1; }  # 统一检查（ISS-159）；无法确认也不试跑
trap '"$STACK" down; exit 130' INT TERM
"$STACK" up || { "$STACK" down; exit 1; }
export VCO_DRYRUN=1 VCO_ACCESS_LOG="$DIR/access-log.json" VCO_OUT="$DIR/out/real"
cd "$ROOT" || exit 1
SETUP=$(node tests/real/dryrun_setup.mjs "$DIR/profile") || { echo "试跑账户准备失败"; "$STACK" down; exit 1; }
echo "$SETUP"
VCO_TEST_EMAIL=$(echo "$SETUP" | node -e 'process.stdin.on("data", (d) => console.log(JSON.parse(d).email))')
export VCO_TEST_EMAIL VCO_TEST_PROFILE="$DIR/profile"
Y=https://www.youtube.com/watch?v=
X=https://x.com/DryBrief/status/
if [ "$VCO_DRY_ONLY" != m3_9 ]; then
node tests/real/m2_9_smoke.mjs --phase 1 --cell yt-human "${Y}VcoDryHuman" --cell yt-audio "${Y}VcoDryAudi1" --cell x-xauto "${X}2111150000000000101" > "$DIR/m2_9-p1.log" 2>&1; echo "m2_9 第 1 次：退出 $?"
node tests/real/m2_9_smoke.mjs --phase 2 --cell yt-human "${Y}VcoDryHuman" --cell yt-audio "${Y}VcoDryAudi1" --cell x-xauto "${X}2111150000000000101" > "$DIR/m2_9-p2.log" 2>&1; echo "m2_9 第 2 次：退出 $?"
fi
[ "$VCO_DRY_ONLY" = m2_9 ] || node tests/real/m3_9_smoke.mjs "${Y}VcoDr2Human|complete" "${Y}VcoDryAudi2|partial" > "$DIR/m3_9.log" 2>&1; echo "m3_9：退出 $?"
trap - INT TERM
"$STACK" down
ls "$DIR/out/real"
