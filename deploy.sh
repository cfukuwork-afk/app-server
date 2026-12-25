#!/bin/bash
# apps/*/app.conf を読んで、アプリごとに常駐サービスと https の住所を作る
set -euo pipefail
ROOT=/opt/app-server
IP=$(curl -fsS -4 https://api.ipify.org || hostname -I | awk '{print $1}')
DASHIP=${IP//./-}
CADDY=/etc/caddy/Caddyfile
TMP=$(mktemp)
echo "# このファイルは deploy.sh が自動で作ります。直接は編集しないでください" > "$TMP"
for conf in "$ROOT"/apps/*/app.conf; do
  [ -f "$conf" ] || continue
  dir=$(dirname "$conf")
  NAME=""; PORT=""; HOSTS=""; MAIL_PORT=""; NODE_HEAP=""; MEMORY_MAX=""
  # shellcheck disable=SC1090
  source "$conf"
  [ -n "$NAME" ] && [ -n "$PORT" ] || continue
  HOSTS=${HOSTS:-"$NAME.$DASHIP.sslip.io"}
  HOSTS=${HOSTS//\{ip\}/$DASHIP}
  mkdir -p "/srv/data/$NAME"
  chown -R apps:apps "/srv/data/$NAME"
  UNITF="/etc/systemd/system/app-$NAME.service"
  OLDUNIT=$(cat "$UNITF" 2>/dev/null || true)
  cat > "$UNITF" <<UNIT
[Unit]
Description=app $NAME
After=network.target

[Service]
User=apps
WorkingDirectory=$dir
Environment=PORT=$PORT
Environment=DATA_DIR=/srv/data/$NAME
Environment=NODE_ENV=production
${MAIL_PORT:+Environment=MAIL_PORT=$MAIL_PORT
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE}
ExecStart=/usr/bin/node ${NODE_HEAP:+--max-old-space-size=$NODE_HEAP }$dir/server.js
Restart=always
RestartSec=3
MemoryMax=${MEMORY_MAX:-300M}
NoNewPrivileges=true
ProtectSystem=full
ReadWritePaths=/srv/data/$NAME

[Install]
WantedBy=multi-user.target
UNIT
  # メールを受け取るアプリは、そのポートをファイアウォールで開ける
  if [ -n "$MAIL_PORT" ]; then ufw allow "$MAIL_PORT/tcp" >/dev/null 2>&1 || true; fi
  echo "$HOSTS {
	encode gzip
	request_body {
		max_size 25MB
	}
	reverse_proxy 127.0.0.1:$PORT
}" >> "$TMP"
  systemctl daemon-reload
  systemctl enable "app-$NAME" >/dev/null 2>&1 || true
  # 再起動は、そのアプリのファイル・deploy.sh・常駐の設定が変わったときだけ（ほかのアプリの更新で、遊んでいる部屋を止めない）
  # DEPLOY_FROM（update.sh が渡す、更新前の版）が無いときや、アプリが止まっているときは、これまでどおり再起動する
  if [ -n "${DEPLOY_FROM:-}" ] && [ "$OLDUNIT" = "$(cat "$UNITF")" ] && systemctl is-active -q "app-$NAME" \
     && git -C "$ROOT" diff --quiet "$DEPLOY_FROM" HEAD -- "apps/$NAME" deploy.sh 2>/dev/null; then
    echo "変更なし: $NAME"
  else
    systemctl restart "app-$NAME"
    echo "起動: $NAME → https://${HOSTS%% *}"
  fi
done
if ! cmp -s "$TMP" "$CADDY"; then
  cp "$TMP" "$CADDY"
  systemctl reload caddy || systemctl restart caddy
fi
rm -f "$TMP"
# 見張り：各アプリの /health を2分ごとに確かめ、2回続けて応答がなければ再起動する（watchdog.sh）
WD=/etc/cron.d/app-server-watchdog
WANT='*/2 * * * * root bash /opt/app-server/watchdog.sh >> /var/log/app-server-watchdog.log 2>&1'
if [ "$(cat "$WD" 2>/dev/null)" != "$WANT" ]; then echo "$WANT" > "$WD"; chmod 644 "$WD"; fi
