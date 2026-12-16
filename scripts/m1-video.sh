#!/bin/sh
# 把端到端测试“操作录屏”截取的逐步画面合成 docs/m1/evidence/M1-walkthrough.mp4（每步 3 秒）
set -e
D="$(cd "$(dirname "$0")/.." && pwd)/docs/m1/evidence"
ffmpeg -loglevel error -y -framerate 1/3 -pattern_type glob -i "$D/video/*.png" -vf "fps=25,format=yuv420p" -c:v libx264 -crf 26 "$D/M1-walkthrough.mp4"
echo "$D/M1-walkthrough.mp4"
