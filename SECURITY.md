# Security Policy

## Security Model

Virelia is designed for self-hosted, multi-user, and multi-server operation:

- **Encrypted Credential Vault (`vault.mjs`)**: API keys, local bridge tokens, and SSH private keys are encrypted at rest with **AES-256-GCM** using a key derived via `scrypt` from `HUB_VAULT_SECRET` (or `TELEGRAM_BOT_TOKEN`). Secrets are never returned to the browser.
- **Ephemeral SSH Keys (`agents.mjs`)**: When executing on a remote SSH node, the decrypted private key is written to a `0600` temporary file and removed in a `finally` block immediately after the command completes.
- **Per-User Isolation**: Invite-only registration by default; members receive isolated workspaces, vaults, and session stores. Host VPS shell access is disabled for non-admin members unless explicitly granted.
- **Access Controls & Destructive Gate**: Every Chat and Code session supports toggling **Write access** vs **Read-Only** mode, and destructive shell commands (`rm -rf`, `systemctl restart`, `git push --force`, etc.) require explicit approval.

## Reporting a Vulnerability

Please do not open a public GitHub issue for security vulnerabilities. Use GitHub Security Advisories on this repository to report issues privately.
