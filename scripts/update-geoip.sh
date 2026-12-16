#!/bin/sh
# 下载 / 更新国家地址库（F18.1b，PLAN-010-v1-F18.1b；METRICS Q1）：DB-IP 免费国家库（每月更新，使用条件：注明出处“IP Geolocation by DB-IP”，https://db-ip.com）。
# 放到 services/backend/var/geoip/（不进 Git），位置与配置 VCO_GEOIP_DB_PATH 的默认值一致。没有这个文件时国家一律记“未知”，其他功能不受影响。
# 用法：scripts/update-geoip.sh [年-月]（默认本月；本月的还没发布时自动退回上个月）。更新后重启 API 生效。
set -e
ROOT=$(cd "$(dirname "$0")/.." && pwd)
DIR="$ROOT/services/backend/var/geoip"
mkdir -p "$DIR"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
try() {
  curl -fsS -o "$TMP/db.mmdb.gz" "https://download.db-ip.com/free/dbip-country-lite-$1.mmdb.gz"
}
MONTH=${1:-$(date +%Y-%m)}
if ! try "$MONTH"; then
  [ -n "$1" ] && { echo "没有找到 ${MONTH} 的地址库"; exit 1; }
  MONTH=$(date -v-1m +%Y-%m 2>/dev/null || date -d "1 month ago" +%Y-%m)
  try "$MONTH" || { echo "下载失败"; exit 1; }
fi
gunzip "$TMP/db.mmdb.gz"
# 换上前先确认能读、能查出一个已知地址（8.8.8.8 → US）
"$ROOT/services/backend/.venv/bin/python" -I -c "
import sys, maxminddb
r = maxminddb.open_database(sys.argv[1])
assert (r.get('8.8.8.8') or {}).get('country', {}).get('iso_code') == 'US'
" "$TMP/db.mmdb" || { echo "下载的文件检查不通过，未替换"; exit 1; }
mv "$TMP/db.mmdb" "$DIR/dbip-country-lite.mmdb"
echo "已更新：$DIR/dbip-country-lite.mmdb（${MONTH}）。重启 API 后生效。"
