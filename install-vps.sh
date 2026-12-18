#!/usr/bin/env bash
set -euo pipefail

# Bootstrap Ubuntu 24.04 VPS for 24/7 Agent Hub (Claude + Codex + Grok + Tailscale + systemd)
apt-get update
apt-get install -y curl git tmux jq ca-certificates

if ! command -v node >/dev/null 2>&1; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi

if ! command -v tailscale >/dev/null 2>&1; then
  curl -fsSL https://tailscale.com/install.sh | sh
fi

# Install agent CLIs globally
npm install -g @anthropic-ai/claude-code @openai/codex

if ! command -v grok >/dev/null 2>&1; then
  echo "Install Grok CLI per xAI docs if not already present."
fi

mkdir -p /srv/agents/repos /opt/agent-hub

if [ ! -f /opt/agent-hub/.env ]; then
  cat > /opt/agent-hub/.env <<'EOF'
AGENT_HUB_CWD=/srv/agents/repos
AGENT_TIMEOUT_MS=600000
TELEGRAM_BOT_TOKEN=
TELEGRAM_ALLOWED_USER_ID=
EOF
fi

cat > /etc/systemd/system/agent-hub-telegram.service <<'EOF'
[Unit]
Description=Agent Hub Telegram Orchestrator
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/agent-hub
EnvironmentFile=/opt/agent-hub/.env
ExecStart=/usr/bin/node /opt/agent-hub/telegram-bot.mjs
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
echo "Done. Next:"
echo "1) tailscale up"
echo "2) Authenticate CLIs: claude login && codex login && grok --oauth"
echo "3) Fill /opt/agent-hub/.env and run: systemctl enable --now agent-hub-telegram"
