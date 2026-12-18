#!/usr/bin/env bash
# Forward your local Ollama / LM Studio / vLLM server on your laptop/GPU PC
# securely to a remote VPS running Virelia over an encrypted SSH reverse tunnel.
#
# Usage:
#   ./local-bridge.sh user@your-vps-ip [local_port] [remote_port]
#
# Examples:
#   ./local-bridge.sh root@203.0.113.10 11434 11434   # Ollama
#   ./local-bridge.sh root@203.0.113.10 1234  1234    # LM Studio
set -euo pipefail

VPS_HOST="${1:?Usage: $0 user@your-vps-ip [local_port=11434] [remote_port=11434]}"
LOCAL_PORT="${2:-11434}"
REMOTE_PORT="${3:-$LOCAL_PORT}"

echo "Bridging local 127.0.0.1:${LOCAL_PORT} -> ${VPS_HOST} (127.0.0.1:${REMOTE_PORT})..."
echo "In Virelia -> Connections -> Local Models, set Base URL to: http://127.0.0.1:${REMOTE_PORT}/v1"
exec ssh -N -T \
  -o ExitOnForwardFailure=yes \
  -o ServerAliveInterval=30 \
  -o ServerAliveCountMax=3 \
  -R "127.0.0.1:${REMOTE_PORT}:127.0.0.1:${LOCAL_PORT}" \
  "$VPS_HOST"
