#!/usr/bin/env bash
set -euo pipefail
umask 077

HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
DATA_DIR="${AGENT_HUB_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/virelia-violet}"
PORT="${WEBAPP_PORT:-8788}"
mkdir -p "$DATA_DIR/workspace"

cd "$HERE"

if ! curl -fsS -m 1 "http://127.0.0.1:${PORT}/healthz" >/dev/null 2>&1; then
  VIRELIA_VIOLET=1 \
  WEBAPP_HOST=127.0.0.1 \
  WEBAPP_PORT="$PORT" \
  WEBAPP_URL="http://127.0.0.1:${PORT}" \
  TELEGRAM_BOT_TOKEN="" \
  TELEGRAM_ALLOWED_USER_ID="" \
  HUB_VAULT_SECRET="" \
  VIRELIA_ADMIN_PASSWORD="" \
  AGENT_HUB_DIR="$DATA_DIR" \
  AGENT_HUB_CWD="$DATA_DIR/workspace" \
  nohup node telegram-bot.mjs >"$DATA_DIR/virelia.log" 2>&1 &
fi

for _ in $(seq 1 40); do
  if curl -fsS -m 1 "http://127.0.0.1:${PORT}/healthz" >/dev/null 2>&1; then
    break
  fi
  sleep 0.25
done

curl -fsS -m 2 "http://127.0.0.1:${PORT}/healthz" >/dev/null
if [[ "${1:-}" != "--service-only" ]]; then
  node "$HERE/open-local.mjs" "$DATA_DIR"
fi
