#!/usr/bin/env bash
set -euo pipefail

# Bootstrap Ubuntu 24.04 VPS for 24/7 Agent Hub (Claude + Codex + Grok + Tailscale + systemd)
apt-get update
apt-get install -y curl git tmux jq ca-certificates gnupg

# Third-party packages come from their signed apt repositories. The signing
# key is downloaded to a file, its fingerprint is checked against the expected
# value, and apt only trusts it for that one repository. Nothing downloaded is
# piped into a shell. Confirm the fingerprints against the vendors' docs and
# override them here if a vendor rotates its key.
NODESOURCE_KEY_FPR="${NODESOURCE_KEY_FPR:-6F71F525282841EEDAF851B42F59B5F99B1BE0B4}"
TAILSCALE_KEY_FPR="${TAILSCALE_KEY_FPR:-2596A99EAAB33821893C0A79458CA832957F5868}"

install -d -m 0755 /etc/apt/keyrings

# fetch_key <url> <expected fingerprint> <keyring path>
fetch_key() {
  local url="$1" want="$2" out="$3" tmp
  tmp="$(mktemp)"
  curl -fsSL --proto '=https' --tlsv1.2 "$url" -o "$tmp"
  if grep -q 'BEGIN PGP PUBLIC KEY BLOCK' "$tmp"; then
    gpg --batch --yes --dearmor -o "$out.new" "$tmp"
  else
    cp "$tmp" "$out.new"
  fi
  rm -f "$tmp"
  local got
  got="$(gpg --batch --with-colons --show-keys "$out.new" | awk -F: '/^fpr:/ {print $10; exit}')"
  if [ "$got" != "$want" ]; then
    rm -f "$out.new"
    echo "ERROR: $url has fingerprint '$got', expected '$want'. Refusing to trust it." >&2
    exit 1
  fi
  mv "$out.new" "$out"
  chmod 0644 "$out"
}

. /etc/os-release
ARCH="$(dpkg --print-architecture)"

if ! command -v node >/dev/null 2>&1; then
  fetch_key https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key "$NODESOURCE_KEY_FPR" /etc/apt/keyrings/nodesource.gpg
  echo "deb [arch=$ARCH signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main" \
    > /etc/apt/sources.list.d/nodesource.list
  apt-get update
  apt-get install -y nodejs
fi

if ! command -v tailscale >/dev/null 2>&1; then
  fetch_key "https://pkgs.tailscale.com/stable/${ID}/${VERSION_CODENAME}.noarmor.gpg" "$TAILSCALE_KEY_FPR" /usr/share/keyrings/tailscale-archive-keyring.gpg
  echo "deb [signed-by=/usr/share/keyrings/tailscale-archive-keyring.gpg] https://pkgs.tailscale.com/stable/${ID} ${VERSION_CODENAME} main" \
    > /etc/apt/sources.list.d/tailscale.list
  apt-get update
  apt-get install -y tailscale
fi

# Install agent CLIs globally
npm install -g @anthropic-ai/claude-code @openai/codex

if ! command -v grok >/dev/null 2>&1; then
  echo "Install Grok CLI per xAI docs if not already present."
fi

mkdir -p /srv/agents/repos /opt/agent-hub
# The hub's data (keys, vault, chats) is private to the service user.
chmod 0700 /opt/agent-hub

# Member isolation: invited members' agents, shells and CLIs run as this
# unprivileged account, in homes under /var/lib/virelia-members that it owns,
# and cannot read /opt/agent-hub. See SECURITY.md.
MEMBER_USER="${VIRELIA_MEMBER_USER:-virelia-member}"
if ! id -u "$MEMBER_USER" >/dev/null 2>&1; then
  useradd --system --user-group --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin "$MEMBER_USER"
fi
install -d -o root -g root -m 0711 /var/lib/virelia-members

if [ ! -f /opt/agent-hub/.env ]; then
  cat > /opt/agent-hub/.env <<EOF
AGENT_HUB_CWD=/srv/agents/repos
AGENT_TIMEOUT_MS=600000
TELEGRAM_BOT_TOKEN=
TELEGRAM_ALLOWED_USER_ID=
VIRELIA_MEMBER_USER=$MEMBER_USER
VIRELIA_MEMBER_ROOT=/var/lib/virelia-members
EOF
  chmod 0600 /opt/agent-hub/.env
elif ! grep -q '^VIRELIA_MEMBER_' /opt/agent-hub/.env; then
  printf '\n# Member isolation (see SECURITY.md)\nVIRELIA_MEMBER_USER=%s\nVIRELIA_MEMBER_ROOT=/var/lib/virelia-members\n' "$MEMBER_USER" >> /opt/agent-hub/.env
  echo "Added member isolation settings to /opt/agent-hub/.env (restart the service to apply)."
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
