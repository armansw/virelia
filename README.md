# Virelia

**Claude-Desktop-Style Multi-AI Orchestrator & Native Frameless Desktop App** — run **Uncensored Local Models** (DeepSeek-V4.1 749B, Qwen4-35B, Inkling-2-Mini via [frontier-6gb-uncensored](https://github.com/armansw/frontier-6gb-uncensored), plus Ollama, LM Studio, vLLM, llama.cpp), **AI Subscriptions** (Claude Code, Codex CLI, Grok Build, Antigravity), and **Cloud APIs** together in one unified deep-purple desktop app, standalone Web/PWA, or Telegram Mini App.

---

## Key Features

- **Native Frameless Desktop App (`virelia-desktop.py`)**
  - Edge-to-edge Claude-Desktop layout in deep purple with integrated window controls (`—`, `□`, `×`), native Wayland/X11 window drag & resize, official Virelia dock icon, and zero browser titlebar chrome.
  - Built-in **Artifacts & Live HTML/SVG Preview** side panel, **Extended Thinking** (`Auto / Off / Low / Medium / High`), **Web Search** (`Auto / Always on / Off`), and **Stop preserves partial output & thinking traces** (never deletes what the model already wrote).
- **Autonomous Local Model Tools (Full Freedom)**
  - Local models automatically get a 6-step autonomous agent loop with `[WEB_SEARCH]`, `[READ_FILE]`, `[WRITE_FILE]`, and `[BASH]` rendered as Claude-style collapsible tool & source cards (`Write` mode on by default).
- **Separate `Chat` & `Code` Workspaces**
  - **Chat**: centered welcome screen, starter prompts, Newsreader editorial typography, voice notes, and image/video generation.
  - **Code**: direct Code composer, target **Server** + **Repository** pills, 1-tap quick recipes, live tool & thinking timelines, `$_ Shell`, `Git diff` + **Stage & Commit**, and resumable native CLI session IDs.
- **Mix Subscriptions + Local Models + Cloud APIs in One Orchestrator**
  - **AI Subscriptions**: OAuth device login for **Grok Build**, **Codex CLI**, **Claude Code**, plus **Antigravity** bridge.
  - **Local Models**: Native integration with [`armansw/frontier-6gb-uncensored`](https://github.com/armansw/frontier-6gb-uncensored) (`http://127.0.0.1:8080`) plus 1-click **Scan local runtimes** for **Ollama**, **LM Studio**, **vLLM**, and **llama.cpp**.
  - **Cloud APIs**: AES-256-GCM encrypted BYOK vault with live **Fetch models** discovery.
- **Universal Multi-Server Execution (`Local` + `SSH`)**
  - Add remote Linux/macOS servers inside the app with 1-click generated `ed25519` SSH keypairs, live `Test / Probe` (OS, RAM, Disk, installed CLIs), and 1-tap `Bootstrap CLIs`.
- **Standalone Web/PWA + Optional Telegram Remote Control**
  - Run `npm run desktop` locally with zero Telegram setup, or deploy to a VPS with Telegram Mini App + [`local-bridge.sh`](local-bridge.sh) to control your local GPU models from your phone.

---

## Quick Start

### Option A: Native Frameless Desktop App (Linux / macOS) & Android APK
- **Pre-built Downloads:** Grab **`Virelia-android.apk`** (React Native / Expo) and **`Virelia-*.dmg`** (macOS Apple Silicon + Intel) directly from **[GitHub Releases](https://github.com/armansw/virelia/releases)**.
- **Linux Frameless Desktop (1 command):**
```bash
git clone https://github.com/armansw/virelia.git
cd virelia
npm run desktop          # starts local server + opens frameless Virelia Desktop App
npm run install-desktop  # optional: adds Virelia + official icon to your Linux app menu/dock
```
- **Develop Mobile App locally (`mobile/`):**
```bash
cd mobile && npm install && npx expo start
```

### Option B: Server / VPS / Telegram Mini App
```bash
git clone https://github.com/armansw/virelia.git
cd virelia
npm run setup            # interactive wizard (Standalone Web/PWA or Telegram mode)
node --env-file=.env telegram-bot.mjs
```
Or run instantly with zero config (auto-generates a passphrase in `./data/.standalone-auth.json`; `node open-local.mjs --print ./data` prints a one-time sign-in link):
```bash
npm start
```

### Option B: Docker Compose
```bash
git clone https://github.com/armansw/virelia.git
cd virelia
cp .env.example .env
mkdir -p data && sudo chown -R 10001:10001 data   # the container runs as UID 10001, not root
docker compose up -d
```
Open `http://localhost:8788` and sign in with `VIRELIA_ADMIN_PASSWORD`. Host **Ollama** (`:11434`) and **LM Studio** (`:1234`) are auto-detected via `host.docker.internal`.

The port is published on `127.0.0.1` only. To reach it from other machines, put a TLS reverse proxy (Caddy, nginx) in front; set `WEBAPP_BIND=0.0.0.0` only on a trusted private network. Upgrading from an image that ran as root: run the `chown` above once on your existing `data` folder. The agent working folder inside the container is `/data/workspace`.

### Native apps (Android APK, macOS DMG)
Built by GitHub Actions on version tags. Release builds must be signed with the project's own Android key (and optionally an Apple Developer ID); see [RELEASING.md](RELEASING.md) for the secrets to add and how to create the keystore.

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
