#!/bin/bash
# 各アプリの /health を2分ごとに確かめる。2回続けて応答がなければ、そのアプリを再起動する
# 結果は /srv/data/watchdog.json（最後の確認）と /var/log/app-server-watchdog.log（異常と再起動だけ）に残す
set -uo pipefail
ROOT=/opt/app-server
STATE=/run/app-server-watchdog
mkdir -p "$STATE"
NOW=$(date '+%F %T')
JSON="{\"checked\":\"$(date -u +%FT%TZ)\",\"apps\":{"
first=1
for conf in "$ROOT"/apps/*/app.conf; do
  [ -f "$conf" ] || continue
  dir=$(dirname "$conf")
  grep -q "'/health'" "$dir/server.js" 2>/dev/null || continue
  NAME=""; PORT=""
  # shellcheck disable=SC1090
  source "$conf"
  [ -n "$NAME" ] && [ -n "$PORT" ] || continue
  if curl -fsS -m 5 "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
    ok=true; rm -f "$STATE/$NAME.fail"
  else
    ok=false
    n=$(( $(cat "$STATE/$NAME.fail" 2>/dev/null || echo 0) + 1 ))
    echo "$n" > "$STATE/$NAME.fail"
    echo "$NOW $NAME: /health に応答なし（${n}回目）"
    if [ "$n" -ge 2 ]; then
      systemctl restart "app-$NAME" && echo "$NOW $NAME: 再起動した"
      rm -f "$STATE/$NAME.fail"
    fi
  fi
  [ $first -eq 1 ] || JSON="$JSON,"
  JSON="$JSON\"$NAME\":$ok"; first=0
done
JSON="$JSON},\"disk_free_pct\":$(df --output=pcent / | tail -1 | tr -dc 0-9 | awk '{print 100-$1}')}"
echo "$JSON" > /srv/data/watchdog.json.tmp && mv /srv/data/watchdog.json.tmp /srv/data/watchdog.json
