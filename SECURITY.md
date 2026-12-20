# Security Policy

## Security Model

Virelia is designed for self-hosted, multi-user, and multi-server operation:

- **Encrypted Credential Vault (`vault.mjs`)**: API keys, local bridge tokens, and SSH private keys are encrypted at rest with **AES-256-GCM** using a dedicated random vault key stored in `$AGENT_HUB_DIR/.virelia-keys.json` (mode `0600`, back it up with your data). Session tokens are signed with a separate random key from the same file, never with the Telegram bot token. If a profile cannot be decrypted, Virelia refuses to touch it and reports the error instead of resetting it; every re-save keeps timestamped backups. Profiles written by older versions are backed up and re-encrypted with the new key on first start (set `VIRELIA_LEGACY_VAULT_SECRETS` if the old secret has since changed). Secrets are never returned to the browser.
- **Ephemeral SSH Keys (`agents.mjs`)**: When executing on a remote SSH node, the decrypted private key is written to a `0600` temporary file and removed in a `finally` block immediately after the command completes.
- **Per-User Isolation**: Invite-only registration by default; members receive isolated workspaces, vaults, and session stores. Host VPS shell access is disabled for non-admin members unless explicitly granted. Agents receive an explicit environment allowlist (never the hub's secrets), members' SSH servers must use their own key (`IdentitiesOnly=yes`, `IdentityAgent=none`), host/username are validated, and approvals always run with the requesting user's profile. Member agents still run as the same OS user as the hub, so only invite people you would trust with that account; running members as separate OS users or containers is not implemented yet.
- **Access Controls & Destructive Gate**: Every Chat and Code session supports toggling **Write access** vs **Read-Only** mode, and destructive shell commands (`rm -rf`, `systemctl restart`, `git push --force`, etc.) require explicit approval.

## Reporting a Vulnerability

Please do not open a public GitHub issue for security vulnerabilities. Use GitHub Security Advisories on this repository to report issues privately.
