# Security Policy

## Security Model

Virelia is designed for self-hosted, multi-user, and multi-server operation:

- **Encrypted Credential Vault (`vault.mjs`)**: API keys, local bridge tokens, and SSH private keys are encrypted at rest with **AES-256-GCM** using a dedicated random vault key stored in `$AGENT_HUB_DIR/.virelia-keys.json` (mode `0600`, back it up with your data). Session tokens are signed with a separate random key from the same file, never with the Telegram bot token. If a profile cannot be decrypted, Virelia refuses to touch it and reports the error instead of resetting it; every re-save keeps timestamped backups. Profiles written by older versions are backed up and re-encrypted with the new key on first start (set `VIRELIA_LEGACY_VAULT_SECRETS` if the old secret has since changed). Secrets are never returned to the browser.
- **Ephemeral SSH Keys (`agents.mjs`)**: When executing on a remote SSH node, the decrypted private key is written to a `0600` temporary file and removed in a `finally` block immediately after the command completes.
- **Per-User Isolation**: Invite-only registration by default; members receive isolated workspaces, vaults, and session stores. Host VPS shell access is disabled for non-admin members unless explicitly granted. Agents receive an explicit environment allowlist (never the hub's secrets), members' SSH servers must use their own key (`IdentitiesOnly=yes`, `IdentityAgent=none`), host/username are validated, and approvals always run with the requesting user's profile. Member agents still run as the same OS user as the hub, so only invite people you would trust with that account; running members as separate OS users or containers is not implemented yet.
- **Access Controls & Destructive Gate**: Every Chat and Code session supports toggling **Write access** vs **Read-Only** mode, and destructive shell commands you type (`rm -rf`, `systemctl restart`, `git push --force`, etc.) require explicit approval.
- **Local-model tools**: a tool call runs only when the model's whole reply is a single tool tag. Every `BASH` and `WRITE_FILE` call waits for your approval, `READ_FILE`/`WRITE_FILE` are confined to the session folder, and fetched web pages are passed as untrusted user-turn data, never as system instructions.
- **Sessions**: sign-in creates a server-side session (ends after a day idle or 7 days). Settings → Account lists devices and offers *Sign out* and *Sign out everywhere*; changing the admin passphrase signs every device out. Session tokens never appear in URLs: live updates and media use short-lived tickets bound to one purpose and path. Sign-in links are one-time and expire within minutes. The service never prints the passphrase or tokens to its logs; use `node open-local.mjs --print <dataDir>` in a terminal for a one-time link.
- **Sign-in limits**: unauthenticated request bodies are capped at 16 KB, and failed passphrase, invite and link attempts back off per client address (the right-most `X-Forwarded-For` entry when the request comes from a local reverse proxy; set `VIRELIA_TRUST_PROXY=0` to disable).
- **Blocked agent actions**: when a CLI agent's sandbox refuses a specific action (reported in its structured events), Virelia can run exactly that action once after you confirm with your passphrase (or fresh Telegram sign-in), then resumes the agent in its sandbox. There is no full-access re-run.

## Upgrading to the hardened release

- On first start the vault is migrated to a dedicated key in `$AGENT_HUB_DIR/.virelia-keys.json`; each old profile is kept as `profile.enc.json.bak-v1-*`. Back up the keys file together with your data. If a profile was encrypted with a secret you have since changed, start once with `VIRELIA_LEGACY_VAULT_SECRETS=<old secret>`; until then that profile is reported as locked and left untouched.
- Existing sign-ins and old `#token=` links stop working. Sign in again with the passphrase (standalone: `.standalone-auth.json` in the data directory), the desktop launcher, `/app` in Telegram, or `node open-local.mjs --print <dataDir>` (set `WEBAPP_URL` to print a link for your public URL).

## Reporting a Vulnerability

Please do not open a public GitHub issue for security vulnerabilities. Use GitHub Security Advisories on this repository to report issues privately.
