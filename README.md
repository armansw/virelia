# Virelia

**Mobile-first Multi-AI Orchestrator & Multi-Server Workspace** — run **AI Subscriptions** (Claude Code, Codex CLI, Grok Build, Antigravity), **Local Models** (Ollama, LM Studio, vLLM, llama.cpp), and **Cloud APIs** (OpenAI, Anthropic, xAI, Gemini, OpenRouter, DeepSeek, Groq) together in one place via a standalone Web/PWA app, Telegram Mini App, or interactive Telegram Bot.

---

## Key Features

- **Separate `Chat` & `Code` Workspaces**
  - **Chat**: calm conversational interface for research, writing, voice notes, and image/video generation.
  - **Code**: dedicated coding workspace with direct Code composer, target **Server** + **Repository** pills, 1-tap quick recipes, live tool & thinking timelines, `$_ Shell`, `Git diff` + **Stage & Commit**, and resumable native CLI session IDs.
  - **In-Thread Access Control**: toggle **Write access** vs **Read-Only** directly inside any Chat or Code session.
- **Mix Subscriptions + Local Models + Cloud APIs in One Orchestrator**
  - **AI Subscriptions**: OAuth device login for **Grok Build**, **Codex CLI**, **Claude Code**, plus **Antigravity** bridge.
  - **Local Models**: 1-click **Scan local runtimes** auto-detects **Ollama**, **LM Studio**, **vLLM**, and **llama.cpp** (including `host.docker.internal` in Docker) with zero API keys required. Use [`local-bridge.sh`](local-bridge.sh) to tunnel a home GPU/laptop to your remote VPS.
  - **Cloud APIs**: AES-256-GCM encrypted BYOK vault with live **Fetch models** discovery.
- **Universal Multi-Server Execution (`Local` + `SSH`)**
  - Add remote Linux/macOS servers inside the app with 1-click generated `ed25519` SSH keypairs, live `Test / Probe` (OS, RAM, Disk, installed CLIs), and 1-tap `Bootstrap CLIs`.
- **Standalone Web/PWA Mode (No Telegram Required)**
  - Run `npm start` or `docker compose up -d` and sign in immediately with a passphrase or 1-click terminal URL. Add a Telegram bot anytime for Mini App + push alerts.
- **Token-Efficient Complexity Router (`Eco / Fast / Deep`)**
  - Zero-token fast paths for simple tasks, automatic tier scaling, sticky follow-ups, rolling context compaction, and `↑ Retry Deep` escalation.

---

## Quick Start

### Option A: Local / VPS (2 commands, zero dependencies)
```bash
git clone https://github.com/armansw/virelia.git
cd virelia
npm run setup     # interactive wizard (Standalone Web/PWA or Telegram mode)
node --env-file=.env telegram-bot.mjs
```
Or run instantly with zero config (auto-generates a passphrase & 1-click login URL in `./data`):
```bash
npm start
```

### Option B: Docker Compose
```bash
git clone https://github.com/armansw/virelia.git
cd virelia
cp .env.example .env
docker compose up -d
```
Open `http://localhost:8788` and sign in with `VIRELIA_ADMIN_PASSWORD`. Host **Ollama** (`:11434`) and **LM Studio** (`:1234`) are auto-detected via `host.docker.internal`.

### Bridging a Home GPU / Laptop to a Remote VPS
Run Ollama or LM Studio on your laptop/desktop and expose it securely to your VPS over SSH:
```bash
./local-bridge.sh root@your-vps-ip 11434 11434   # Ollama
./local-bridge.sh root@your-vps-ip 1234  1234    # LM Studio
```
Then click **Connections → Local Models → Scan local runtimes** inside Virelia.

---

## Architecture

- [`telegram-bot.mjs`](telegram-bot.mjs) — Main entrypoint (runs Standalone Web/PWA mode automatically when `TELEGRAM_BOT_TOKEN` is unset, or full Telegram Bot + Mini App mode when configured).
- [`webapp-server.mjs`](webapp-server.mjs) — Zero-dependency Node HTTP/SSE server, passphrase + Telegram HMAC auth, model discovery, Git diff/commit, and REST API.
- [`agents.mjs`](agents.mjs) — CLI runners (`claude`, `codex`, `grok`), OpenAI/Anthropic/Local streaming, model discovery (`discoverModels`, `scanLocalRuntimes`), complexity router, and SSH wrapper.
- [`vault.mjs`](vault.mjs) — AES-256-GCM per-user encrypted vault, invite registry, and `ed25519` SSH keypair generator.
- [`setup.mjs`](setup.mjs) — Interactive CLI setup wizard (`npm run setup`).
- [`webapp/`](webapp/) — Vanilla ES module PWA & Telegram Mini App (`index.html`, `styles.css`, `app.js`).

---

## Security & Contributing

- See [SECURITY.md](SECURITY.md) for the encryption, SSH key, and isolation model.
- See [CONTRIBUTING.md](CONTRIBUTING.md) to run checks (`npm run check`) and unit tests (`npm test`).
- Licensed under the [MIT License](LICENSE).
