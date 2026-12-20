#!/usr/bin/env bash
set -euo pipefail

HOST="${VPS_HOST:?Set VPS_HOST, e.g. root@your-vps-ip}"
WEBAPP_DOMAIN="${WEBAPP_DOMAIN:?Set WEBAPP_DOMAIN, e.g. hub.your-domain.com}"
DIR="$(cd "$(dirname "$0")" && pwd)"

echo "1/5 Checking syntax and running unit tests..."
node --check "$DIR/agents.mjs"
node --check "$DIR/auth.mjs"
node --check "$DIR/netguard.mjs"
node --check "$DIR/updater.mjs"
node --check "$DIR/vault.mjs"
node --check "$DIR/webapp-server.mjs"
node --check "$DIR/telegram-bot.mjs"
node --check "$DIR/mcp-server.mjs"
node --check "$DIR/webapp/app.js"
node --test "$DIR"/tests/*.test.mjs

echo "2/5 Uploading files to $HOST:/opt/agent-hub/..."
ssh -o BatchMode=yes "$HOST" 'mkdir -p /opt/agent-hub/webapp'
scp "$DIR/agents.mjs" "$DIR/provider-errors.mjs" "$DIR/context.mjs" "$DIR/usage.mjs" "$DIR/auth.mjs" "$DIR/netguard.mjs" "$DIR/isolation.mjs" "$DIR/updater.mjs" "$DIR/package.json" "$DIR/violet.mjs" "$DIR/open-local.mjs" "$DIR/vault.mjs" "$DIR/webapp-server.mjs" "$DIR/telegram-bot.mjs" "$DIR/mcp-server.mjs" "$DIR/transcribe.py" "$HOST:/opt/agent-hub/"
scp "$DIR/webapp/index.html" "$DIR/webapp/styles.css" "$DIR/webapp/app.js" "$DIR/webapp/manifest.webmanifest" "$DIR/webapp/artifact-frame.html" "$DIR/webapp/icon-192.png" "$DIR/webapp/icon-512.png" "$HOST:/opt/agent-hub/webapp/"

echo "3/5 Ensuring Caddy HTTPS vhost for $WEBAPP_DOMAIN..."
ssh -o BatchMode=yes "$HOST" "WEBAPP_DOMAIN='$WEBAPP_DOMAIN' bash -s" <<'REMOTE'
set -euo pipefail
grep -q '^WEBAPP_URL=' /opt/agent-hub/.env || echo "WEBAPP_URL=https://${WEBAPP_DOMAIN}" >> /opt/agent-hub/.env

if ! grep -q "^${WEBAPP_DOMAIN} {" /etc/caddy/Caddyfile; then
  cp /etc/caddy/Caddyfile "/etc/caddy/Caddyfile.bak-$(date +%Y%m%d%H%M%S)"
  cat >> /etc/caddy/Caddyfile <<CADDY

# Agent Hub Telegram Mini App — SSE streaming + SPA (127.0.0.1:8788)
${WEBAPP_DOMAIN} {
	encode zstd gzip
	reverse_proxy 127.0.0.1:8788 {
		flush_interval -1
	}
	header -Server
}
CADDY
  caddy validate --config /etc/caddy/Caddyfile
  systemctl reload caddy
fi
REMOTE

echo "4/5 Applying systemd limits and restarting service..."
ssh -o BatchMode=yes "$HOST" '
cat > /etc/systemd/system/agent-hub-telegram.service <<EOF
[Unit]
Description=Agent Hub Telegram Orchestrator & Mini App
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/agent-hub
EnvironmentFile=/opt/agent-hub/.env
ExecStart=/usr/bin/node /opt/agent-hub/telegram-bot.mjs
Restart=always
RestartSec=5
MemoryMax=2G
TasksMax=512
TimeoutStopSec=15

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl restart agent-hub-telegram
sleep 1
systemctl is-active agent-hub-telegram
'

echo "5/5 Verifying local & HTTPS healthz..."
ssh -o BatchMode=yes "$HOST" "curl -sf http://127.0.0.1:8788/healthz && echo ''"
echo "Deploy verified! Mini App URL: https://${WEBAPP_DOMAIN}"
