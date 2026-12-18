# Virelia

**Mobile-first Multi-AI Orchestrator & Multi-Server Workspace** — run **Claude Code**, **Codex CLI**, **Grok Build**, **Antigravity**, and **BYOK APIs** (OpenAI, Anthropic, xAI, Gemini, OpenRouter, DeepSeek, Ollama) from your phone or desktop via a Telegram Mini App, installable PWA, and interactive Telegram Bot.

---

## Key Features

- **Separate `Chat` & `Code` Workspaces**
  - **Chat**: calm conversational interface for research, writing, voice notes, and image/video generation.
  - **Code**: dedicated coding workspace with direct Code composer, target **Server** + **Repository** pills, live tool & thinking timelines, `$_ Shell`, `Git diff`, and resumable native CLI session IDs.
  - **In-Thread Access Control**: toggle **Write access** vs **Read-Only** directly inside any Chat or Code session.
- **Unified AI Subscriptions + Encrypted BYOK Vault**
  - Connect CLI subscriptions via OAuth device flow (**Grok Build**, **Codex CLI**, **Claude Code**) plus **Antigravity** bridge, or add pay-per-token API keys encrypted at rest with **AES-256-GCM**.
- **Universal Multi-Server Execution (`Local` + `SSH`)**
  - Add remote Linux/macOS servers inside the app with 1-click generated `ed25519` SSH keypairs, live `Test / Probe` (OS, RAM, Disk, installed CLIs), and 1-tap `Bootstrap CLIs`.
  - Agents, `$_ Shell`, approvals, and `Git diff` execute transparently on the selected server.
- **Token-Efficient Complexity Router (`Eco / Fast / Deep`)**
  - Automatically classifies prompts and routes simple tasks via zero-token fast paths to lightweight models, reserving deep models for architecture/audits (with `↑ Retry Deep` escalation on any response).
- **Multi-User & Voice**
  - Invite-only or open registration, isolated per-user workspaces, destructive command approval gates, recurring schedules, and local `faster-whisper` voice transcription.

---

## Architecture

- [`telegram-bot.mjs`](telegram-bot.mjs) — Telegram bot runtime, topic-isolated contexts, live streaming cards, schedules, and approvals.
- [`webapp-server.mjs`](webapp-server.mjs) — Zero-dependency Node HTTP/SSE server, Telegram `initData` HMAC auth, 30-day PWA tokens, and REST API.
- [`agents.mjs`](agents.mjs) — CLI runners (`claude`, `codex`, `grok`), OpenAI/Anthropic API streaming, complexity router, dynamic orchestrator, and SSH execution wrapper.
- [`vault.mjs`](vault.mjs) — AES-256-GCM per-user encrypted profiles, invite registry, and SSH keypair manager.
- [`agy-bridge.mjs`](agy-bridge.mjs) — Optional OpenAI-compatible local bridge for Antigravity (`agy`).
- [`webapp/`](webapp/) — Vanilla ES module PWA + Telegram Mini App (`index.html`, `styles.css`, `app.js`).

---

## Quick Start

### 1. Prerequisites
- **Node.js 20+**
- Optional CLI subscriptions installed and authenticated: `claude`, `codex`, `grok`
- Optional for voice transcription: Python 3 + `ffmpeg` + `faster-whisper`

### 2. Configure Environment
```bash
cp .env.example .env
# Edit .env with your TELEGRAM_BOT_TOKEN, TELEGRAM_ALLOWED_USER_ID, and WEBAPP_URL
```

### 3. Run Tests & Start
```bash
npm run check
npm test
npm start
```

Put a reverse proxy (e.g. Caddy or Nginx with SSE buffering disabled / `flush_interval -1`) in front of `127.0.0.1:8788` for HTTPS Mini App & PWA access.

---

## License

[MIT](LICENSE)
