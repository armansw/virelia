# Virelia

**Claude-Desktop-Style Multi-AI Orchestrator & Native Frameless Desktop App** — run **Uncensored Local Models** (DeepSeek-V4.1 749B, Qwen4-35B, Inkling-2-Mini via [frontier-6gb-uncensored](https://github.com/armansw/frontier-6gb-uncensored), plus Ollama, LM Studio, vLLM, llama.cpp), **AI Subscriptions** (Claude Code, Codex CLI, Grok Build, Antigravity), and **Cloud APIs** together in one unified deep-purple desktop app, standalone Web/PWA, or Telegram Mini App.

---

## Key Features

- **Native Frameless Desktop App (`virelia-desktop.py`)**
  - Edge-to-edge Claude-Desktop layout in deep purple with integrated window controls (`—`, `□`, `×`), native Wayland/X11 window drag & resize, official Virelia dock icon, and zero browser titlebar chrome.
  - Built-in **Artifacts & Live HTML/SVG Preview** side panel, **Extended Thinking** (`Auto / Off / Low / Medium / High`), **Web Search** (`Auto / Always on / Off`), and **Stop preserves partial output & thinking traces** (never deletes what the model already wrote).
- **Local Model Tools (opt-in)**
  - VIOLET models, and any local model whose connection has **Let this model use tools** turned on, get a tool loop (up to 24 steps) with `[WEB_SEARCH]`, `[READ_FILE]`, `[WRITE_FILE]` and `[BASH]`, shown as collapsible tool & source cards. Writes and commands wait for your approval; other local models get plain chat (see [Local models](#local-models)).
- **Separate `Chat` & `Code` Workspaces**
  - **Chat**: centered welcome screen, starter prompts, Newsreader editorial typography, voice notes, and image/video generation.
  - **Code**: direct Code composer, target **Server** + **Repository** pills, 1-tap quick recipes, live tool & thinking timelines, `$_ Shell`, `Git diff` + **Stage & Commit**, and resumable native CLI session IDs.
- **Mix Subscriptions + Local Models + Cloud APIs in One Orchestrator**
  - **AI Subscriptions**: OAuth device login for **Grok Build**, **Codex CLI**, **Claude Code**, plus **Antigravity** bridge.
  - **Local Models**: Native integration with [`armansw/frontier-6gb-uncensored`](https://github.com/armansw/frontier-6gb-uncensored) (`http://127.0.0.1:8080`) plus 1-click **Scan local runtimes**, which finds and identifies **Ollama**, **LM Studio**, **vLLM**, **SGLang**, **llama.cpp**, **TGI**, **LocalAI**, **KoboldCpp**, **Jan**, **GPT4All**, **text-generation-webui**, **LiteLLM** and any OpenAI-compatible server (see [Local models](#local-models)).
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
Open `http://localhost:8788` and sign in with `VIRELIA_ADMIN_PASSWORD`. Model runtimes on the host (Ollama, LM Studio, vLLM, …) are found through `host.docker.internal` and the container's default gateway; make them listen on more than 127.0.0.1, because both Ollama and LM Studio listen only on the host's loopback by default and the container cannot reach that: for Ollama set `OLLAMA_HOST=0.0.0.0` in its service environment and restart it; in LM Studio turn on **Serve on Local Network** in the Developer tab. Then use **Scan local runtimes**. The container's home (`/home/virelia`, where Claude Code, Codex and Grok keep their sign-ins) is on the `virelia-home` volume, so sign-ins survive updates.

The port is published on `127.0.0.1` only. To reach it from other machines, put a TLS reverse proxy (Caddy, nginx) in front; set `WEBAPP_BIND=0.0.0.0` only on a trusted private network. Upgrading from an image that ran as root: run the `chown` above once on your existing `data` folder. The agent working folder inside the container is `/data/workspace`.

### Native apps (Android APK, macOS DMG)
Built by GitHub Actions for each `vX.Y.Z` release tag (see [RELEASING.md](RELEASING.md) for how to cut a release). Release builds must be signed with the project's own Android key (and optionally an Apple Developer ID); see [RELEASING.md](RELEASING.md) for the secrets to add and how to create the keystore.

### Bridging a Home GPU / Laptop to a Remote VPS
Run Ollama or LM Studio on your laptop/desktop and expose it securely to your VPS over SSH:
```bash
./local-bridge.sh root@your-vps-ip 11434 11434   # Ollama
./local-bridge.sh root@your-vps-ip 1234  1234    # LM Studio
```
Then click **Connections → Local Models → Scan local runtimes** inside Virelia.

---

## Hosted mode

`VIRELIA_HOSTED=1` runs Virelia as an always-on web service for you and the people you invite, on a server that also runs other things (for example behind Caddy at `https://hub.example.com`). Everyone brings their own API keys. Because the server is shared, everything that could reach the machine itself is turned off **for every account, the owner included**, and refused by the server (HTTP 403 with `errorKind: "hosted_disabled"`), not only hidden in the app:

| Off in hosted mode | Why |
| --- | --- |
| Host shell, `!command`, the local-model tool loop (BASH / READ_FILE / WRITE_FILE), voice transcription (a local Whisper process) | They run programs on the server. Virelia starts no processes at all in hosted mode. |
| CLI agents (Claude Code, Codex, Grok Build), their sign-in, Team mode, Antigravity and `agy-bridge`; Auto never plans with them | Same: they are programs on the server with access to its files. |
| Local model discovery and scans, local model connections, health sweeps, custom endpoints and hooks on loopback, LAN, private or metadata addresses (the owner's **Private network** switch too) | Requests to private addresses could reach the other services on the machine. Outbound requests are public-only (netguard ignores every private-address override). |
| SSH servers (adding, probing, using any server) and git (diff, commit) | Remote and local command execution. Chats run "nowhere": API calls only, files stay in the data directory. |
| Installing updates from the app | It runs git and restarts the service; update checks still notify the owner. |
| VIOLET, the Telegram bot, the MCP server, scheduled tasks, preview accounts and open sign-up | They depend on the above or on Telegram. `mcp-server.mjs` and `agy-bridge.mjs` refuse to start. |

What stays: chats and Auto with **API-key providers at their own public hosts** (OpenAI, Anthropic, Google Gemini, xAI, OpenRouter, DeepSeek, Groq) and **Custom (OpenAI-compatible)** on a public `https://` URL; web search only through a public provider you configure (`VIRELIA_BRAVE_API_KEY`, or a SearXNG on a public `https://` URL); uploads (kept in the data directory); usage, caps, notifications (Web Push, public ntfy/webhooks); `/healthz` and `/healthz?deep=1`. The service refuses to start as root.

**Accounts.** You (the owner) sign in with the standalone passphrase (`VIRELIA_ADMIN_PASSWORD`, or the one generated in `.standalone-auth.json` in the data directory). To add someone, open **Settings → Access**, write an optional note, pick an expiry (1 to 30 days) and **Create invite link**; the link (`https://<your host>/#invite=…`) is copied. It works once; you can revoke it until it is used. The person opens it, chooses a username and a password (10+ characters, stored as an scrypt hash in `member-credentials.json`, never in the registry) and lands in their own workspace with their own encrypted vault for API keys, chats and usage; members can't see each other's or your data. Members sign in on the same page with username and password and can change their password under **Settings → Account** (other devices are signed out). In **Settings → Access** you see each member's tokens today and storage, and can **Disable** (signs them out at once), **Enable** or **Delete** them (deleting removes their chats, usage, uploads, workspace and saved keys). Failed sign-ins and invite guesses back off per address and per username like the passphrase.

**Limits per account** (the owner's too), set in the environment and changeable by the owner in **Settings → Access** (saved in `hosted-settings.json`; empty fields return to the environment value):

| Setting | Default | Variable |
| --- | --- | --- |
| Tokens per day (UTC), counted like the daily cap; 0 = no hosted cap | 2,000,000 | `VIRELIA_HOSTED_DAILY_TOKENS` |
| Replies running at once | 1 | `VIRELIA_HOSTED_MAX_RUNS` |
| Largest JSON request | 1024 KB | `VIRELIA_HOSTED_MAX_BODY_KB` |
| Largest upload | 10 MB | `VIRELIA_HOSTED_MAX_UPLOAD_MB` |
| Storage in the data directory (chats, usage, uploads, workspace); over it, uploads, new chats and new turns are refused with `errorKind: "quota"` | 100 MB | `VIRELIA_HOSTED_QUOTA_MB` |
| Invited members | 20 | `VIRELIA_HOSTED_MAX_MEMBERS` |

The existing history caps (`VIRELIA_MAX_SESSIONS`, `VIRELIA_MAX_SESSION_MESSAGES`, …) still apply, and each account's own session and daily caps can only lower these.

**Running it.** [`deploy/virelia-hosted.service`](deploy/virelia-hosted.service) is a systemd unit that runs the checkout in `/opt/virelia` as a throwaway unprivileged user (`DynamicUser`) on `127.0.0.1:8790`, with its data in `/var/lib/virelia` (`StateDirectory`), the passphrase in a root-only `/etc/virelia/hosted.env`, and a tight sandbox: read-only system, no home directories, private `/tmp` and devices, no capabilities or privilege changes, `@system-service` system calls only, IPv4/IPv6/Unix sockets only, private and link-local address ranges dropped by the kernel, 350 MB memory, 60% of a CPU and 64 tasks. Copy [`deploy/virelia-hosted.service.d/secrets.conf.example`](deploy/virelia-hosted.service.d/secrets.conf.example) to `/etc/systemd/system/virelia-hosted.service.d/secrets.conf` and list the other services' directories so they are invisible to Virelia. The steps are at the top of the unit file. Put Caddy in front (`reverse_proxy 127.0.0.1:8790`); it adds the visitor's address to `X-Forwarded-For`, which the sign-in backoff uses. For monitoring, `GET /healthz` needs nothing and `/healthz?deep=1` takes `X-Virelia-Health-Token` (`VIRELIA_HEALTH_TOKEN` in `hosted.env`).

**Updating** (the app only tells you): `git -C /opt/virelia fetch --tags && git -C /opt/virelia checkout vX.Y.Z && systemctl restart virelia-hosted`.

**Backups.** Everything is in the data directory: back up `/var/lib/private/virelia` (with `DynamicUser`; `/var/lib/virelia` otherwise) as a whole, for example with the service stopped or from a filesystem snapshot. It must include `.virelia-keys.json`: without it the encrypted API keys of every account cannot be opened. `member-credentials.json` holds the members' password hashes, `users.json` the accounts and invites, `users/<id>/` each account's vault, chats and usage. Keep the backup as private as the server.

## Remote control

Use the Virelia on your own computer from your phone or any browser, without an SSH tunnel, an open port or router setup. The computer connects out to a hub (a Virelia server in [hosted mode](#hosted-mode)); your chats, keys and agents stay on the computer.

1. At the computer: **Settings > Remote control**, enter the hub's address, switch it on, choose **Pair a device**.
2. On the phone: sign in to the hub, scan the QR code (or type the code under **My devices > Add a computer**) and confirm with Face ID, fingerprint or screen lock.
3. At the computer: allow the device as **Chat only** (reads and continues your ordinary chats, with every tool off) or **Chat and code** (also code sessions and approvals, in folders you list).

- **At the computer** means just that: turning it on, pairing and changing access work only in Virelia opened on that machine (the desktop app or `http://127.0.0.1:8788`), not through a public address. On a server without a screen, run `ssh -L 8788:127.0.0.1:8788 your-server` and open that address. Turning it off and removing devices works from anywhere you are signed in as the owner.
- **Models.** Chat only offers API and local models, and your Claude Code and Codex (ChatGPT) subscriptions with every tool off; Codex needs its usual sign-in file (`~/.codex/auth.json`). Grok Build and Antigravity can still read files that way, so they need code access; the model menu gives the reason.
- **Continue remotely** in a chat's details shares that chat with your devices, including one that used tools. Both sides see it live and can write. At chat level it runs without tools.
- **Checks.** A device checks that it is you every 7 days (12 hours and 30 days are the other choices). One check allows routine approvals for 15 minutes; dangerous commands and anything that may reach outside the listed folders always need their own, and **Ask every time** asks for each one. Actions outside an agent's sandbox can only be allowed at the computer.
- **Offline.** The hub only passes encrypted messages along and keeps no copy, unlike services that store transcripts on their servers. While the computer is off, asleep or offline, its chats are not available remotely. After a lost connection the page reconnects and shows the computer's saved state.
- **Ending access.** Remove one device or sign out all of them, at the computer or under **My devices** on the hub. Unused devices are removed after 30 days.

The hub needs `https` and a domain name (passkeys do not work on an IP address); behind a reverse proxy, streaming must not be buffered (Caddy: `flush_interval -1`). What encryption does and does not protect here is in [SECURITY.md](SECURITY.md#remote-control): in short, the page on your phone comes from the hub, so give code access only through a hub you trust.

## Updating

Virelia asks GitHub for the latest release when it starts and every 6 hours. When a newer version exists, admins see a notice at the top of the app with the release notes and **Update now** (or **How to update**), **Later** (hides it for a day) and **Skip this version**. Members don't see it. **Settings → About** shows your version, the last check and the last update, and lets an admin check now, change the interval or turn checks off (`VIRELIA_UPDATE_CHECK=0` turns them off for good, `VIRELIA_UPDATE_INTERVAL_HOURS` changes the default). What the check sends is described in [SECURITY.md](SECURITY.md).

What **Update now** does depends on how Virelia is installed:

| Install | Update |
| --- | --- |
| Git checkout started with `npm run desktop` (Linux desktop) | One click, after you confirm with your passphrase (desktop installs keep it in `.standalone-auth.json` in the data folder). |
| Git checkout run by a systemd service | One click as well; the restart runs through `systemd-run` and `systemctl restart <unit>`, so the service must run as root or as a user service. |
| Git checkout started any other way (`npm start`, tmux, pm2) | The notice shows the commands; restart Virelia yourself afterwards. |
| Docker Compose | `git fetch --tags && git checkout vX.Y.Z && docker compose up -d --build` in your checkout. |
| Copied with `deploy.sh` | Update the checkout you deploy from (`git fetch --tags && git checkout vX.Y.Z`) and run `deploy.sh` again. |
| macOS app | The app shows a notice with a download link for your Mac's DMG (or use **Virelia → Check for Updates…**); drag the new app to Applications. |
| Android app | On start the app offers the new APK; Android asks you to confirm the install. |

One-click updates are deliberately strict. The checkout's `origin` must be `github.com/armansw/virelia`, it must have no local changes, it must be on `main` or a detached release tag, and the release must be a fast-forward of what you run. Otherwise you get the commands instead. Virelia then fetches only that release tag, fast-forwards `main` to it (or checks out the tag when the checkout is detached), runs `npm run check`, and restarts. If the checks fail, or the new version does not answer within a minute, it returns to the previous commit, restarts that, and tells you. Every step is logged to `update.log` in the data directory. Installs that follow `main` ahead of the latest release see no notice.

Versions older than the update checker can't update themselves: update once by hand (`git pull`, then restart). To get one-click updates on a VPS, run Virelia from a git clone (for example `git clone https://github.com/armansw/virelia.git /opt/virelia`, with `WorkingDirectory` and `ExecStart` pointing there and `AGENT_HUB_DIR=/opt/agent-hub` kept for the data) instead of files copied by `deploy.sh`.

## Errors, retries and notifications

- **Failed replies** show as a red (or amber, for waits and caps) card with a plain sentence, a **Details** disclosure holding the provider's own message, and the actions that fit: **Retry** (same model and tier), **Try another model**, **Open connection settings** (rejected key, unknown model, wrong URL) or **Raise cap** (token cap). Every finished reply has **Retry** next to **Regenerate (deep)**, which re-runs at the Deep tier.
- **Restarts.** A streaming reply is saved every 2.5 s (`VIRELIA_CHECKPOINT_MS`), so a crash or restart loses at most a few seconds; the interrupted turn keeps its text and offers **Retry**. Pending approvals are saved with the chats and survive restarts; they are listed in **Settings → Schedules**, and expire after 24 hours (`VIRELIA_APPROVAL_TTL_MIN`) with a note in the chat and a notification.
- **Notifications** for a finished reply, a failed reply and an approval that waits for you (**Settings → Notifications**: which events, and how long a reply must take before it notifies, default 15 s; approvals always notify):
  - in the browser while Virelia is open in a background tab, and as native notifications in the desktop apps (Electron; on Linux the GTK window uses libnotify or `notify-send` while it is not focused);
  - as **Web Push** on devices where you turned it on (Chrome, Edge, Firefox, Safari 16 on macOS, and on iPhone/iPad 16.4+ when Virelia is added to the home screen; push needs `https://` or `localhost`). The server signs and encrypts each message itself (VAPID keys are generated into `.virelia-keys.json`) and sends it to the browser's own push service; no other service is involved. Each device can be revoked there;
  - in Telegram, as before, for Telegram accounts (**Telegram alerts** in Settings).
  - to an **ntfy** topic (`https://ntfy.sh/<topic>` or your own ntfy server, optional access token) and/or a **webhook** (any URL that takes a JSON POST of `{source, event, title, chatTitle, sessionId, at}`; with a signing secret each request carries `X-Virelia-Timestamp` and `X-Virelia-Signature: sha256=<HMAC-SHA256(secret, "<timestamp>.<body>")>`). Set them per account under **ntfy and webhooks**. They must be public `https` addresses; the owner may turn on **Private network** for a hook to reach a server on this machine or the LAN (plain `http` allowed then). Each request times out after 8 s and is not retried; after 3 failures in a row the hook pauses for 5 minutes (doubling up to an hour) until it works again, you save it again or **Send a test**;
  Browser permission is asked only when you turn notifications on (a prompt appears after a long reply or an approval, or use the Settings tab), never on load. Push messages contain only what happened and the chat's title, never your prompt or the answer.
- **First run.** With nothing connected, a guided picker offers a subscription CLI (with its real sign-in state), an API key (saved and tested in one step) or a discovered local model, then sends a test message. **Connections → Guided setup** opens it again.

## Health and logs

- `GET /healthz` (no sign-in) answers `{"ok":true,"version":"…"}` for load balancers and the updater; nothing else is exposed there.
- `GET /healthz?deep=1` is for the owner (signed in) or a monitor that sends `X-Virelia-Health-Token: $VIRELIA_HEALTH_TOKEN` (16+ characters, set in `.env`). It checks that the data directory is writable, the keys file is readable and matches the key in use, the vault can decrypt a canary (`.virelia-canary.json`) and the owner's profile, and that at least `VIRELIA_HEALTH_MIN_FREE_MB` (200) MB of disk are free; it answers 503 when any of those fail. It also lists each of the owner's connections with its last status and breaker state, without calling any provider. `&probe=1` (owner's session only, once a minute) also runs Test on each enabled API connection.
- **Connections → Provider health** (signed in, your own connections) shows each connection's status, Auto's circuit breaker, the last error kind, median latency and today's calls, errors, tokens and cost (`GET /api/providers/health`).
- **Logs.** `VIRELIA_LOG_FORMAT=json` writes one JSON object per line (`ts`, `level`, `event`, fields) instead of plain text, e.g. a `provider_call` line per model call with the account, chat and turn ids, connection, model, role, error kind, tokens and milliseconds. Logs never contain prompts, answers, commands or keys: such fields are dropped and key-like strings masked.

## How provider calls behave

- **Timeouts.** Every API call has a connect, first-byte and idle (stall) limit; local runtimes get more patience than cloud APIs. A hung or stalled provider fails with a clear message instead of keeping the session busy. Limits are set in `.env` (see [`.env.example`](.env.example)); CLI subscriptions keep `AGENT_TIMEOUT_MS` / `AGENT_IDLE_TIMEOUT_MS`.
- **Retries.** Rate limits (429), server errors (5xx, overloaded) and network errors are retried up to twice with exponential backoff and jitter, honouring `Retry-After` (a wait over 60 s fails at once so Auto can move on). Nothing is retried once text has started streaming, and Stop cancels a pending retry. Bad keys, unknown models, invalid requests and over-long prompts are never retried.
- **Validation.** An HTML page, garbage, an empty stream or an in-stream error event is a failure, not an answer. Text that arrived before a failure is kept and marked `[stopped: …]`.
- **Usage.** Usage is requested from every OpenAI-compatible provider (`stream_options.include_usage`, dropped automatically for a server that refuses it), and Anthropic cache reads and writes are recorded. When a provider reports nothing, tokens are estimated at about 4 characters per token and flagged as estimated.
- **Thinking.** The Thinking selector is sent where the model supports it: Anthropic extended thinking (budget on Claude 3.7–4.5, adaptive + effort on 4.6 and later), `reasoning_effort` for OpenAI o-series / GPT-5+, xAI grok-3-mini and Gemini 2.5+, and `reasoning.effort` on OpenRouter. Other models get no extra fields.
- **Model limits.** Context windows and output caps come from the provider's own metadata when discovery has it, then from a small maintained catalog of current Anthropic, OpenAI and Google models (published limits only, `context.mjs`), then family defaults and safe fallbacks (32k context, 16k output); `max_tokens` never exceeds the model's cap.
- **Test connection** makes a real 1-token streamed call and reports the kind of failure (key rejected, model not found, not a model response, timed out…).

## Local models

- **Scan local runtimes** (owner only) looks at the usual ports on this machine (11434, 1234, 8000, 8080, 30000, 5000, 5001, 1337, 4891, 3000, 8081, 4000), `OLLAMA_HOST` / `LLAMA_ARG_HOST` / `VIRELIA_LOCAL_HOSTS`, `host.docker.internal` and the default gateway inside a container, and the LAN or Tailscale hosts you list in **Settings → Extra hosts for the local model scan**. Only addresses that resolve to this machine or a private network are scanned. The scan takes under ~3 s and is cached for 20 s; the button always rescans.
- **What is running is identified by its own API**, never by the port: Ollama (`/api/version`, `/api/tags`), LM Studio (`/api/v0/models`), vLLM (`/version`, `max_model_len`), SGLang (`/get_model_info`), llama.cpp (`/props`), TGI (`/info`), LocalAI (`/readyz`), KoboldCpp (`/api/extra/version`), text-generation-webui (`/v1/internal/model/info`), LiteLLM (`/health/liveliness`), VIOLET (`/api/hub/models`). Jan and GPT4All have no unique endpoint and are shown as "likely" when an OpenAI API answers on their port; anything else answering `/v1/models` is a generic OpenAI-compatible server.
- **Per model** Virelia reads chat vs embedding/rerank (embedding and rerank models are never offered for chat), context length (Ollama `/api/show` and `/api/ps`, LM Studio's loaded/max context, vLLM `max_model_len`, llama.cpp `n_ctx`, TGI, KoboldCpp, LiteLLM model info), size, quantisation, whether it is loaded, and vision/tools/thinking support. This is saved on the connection and used to size the conversation history for that model.
- **Ollama** is used through its own `/api/chat`, with `num_ctx` set from the model's context (capped by `VIRELIA_OLLAMA_NUM_CTX`, default 16k, since memory grows with it) and `keep_alive` (`VIRELIA_OLLAMA_KEEP_ALIVE`, default 30m), so long prompts are no longer cut at Ollama's small default. Other runtimes use their OpenAI-compatible API.
- **Loading.** While a runtime loads a model the answer shows "Loading model…"; a `503 Loading model` is waited out within the first-byte limit. A local runtime that closes its stream cleanly without an end marker is accepted (and logged); cloud APIs stay strict.
- **Health.** Saved local connections are checked every minute (`VIRELIA_LOCAL_HEALTH_MS`, 0 = off) and show Connected, Loading model or Offline (with the reason, e.g. the model is no longer on the runtime); their model metadata is refreshed every 15 minutes, on Test and on a scan.
- **Tools.** VIOLET always has Virelia's text-tag tools (READ_FILE, WRITE_FILE, BASH, WEB_SEARCH). Any other local model gets them when its connection has **Let this model use tools** turned on; the same rules apply: writes and commands need your approval, files stay inside the chat's working folder.
- **A proxy on this machine or the LAN** (LiteLLM, one-api, a company gateway): use **LAN / SSH tunnel model**, or add it as a Custom API with **Private network** turned on (owner only).

## Web search

Web search only runs through a provider you set up, and every answer that involved it says so ("Searched the web (SearXNG) · 3 sources", or why it didn't run):
- **SearXNG**: the owner's **Settings → Search provider** URL or `VIRELIA_SEARXNG_URL` (enable `json` in its `search.formats`).
- **Brave Search API**: `VIRELIA_BRAVE_API_KEY`.
- **VIOLET**: its hub's search, used only after the hub on 127.0.0.1:8080 is identified by its `/api/hub/models` contract (VIOLET installs or accounts with a VIOLET connection).
- `VIRELIA_SEARCH=searxng|brave|violet|off` picks one or turns search off.

When to search is per account (**Settings → Web search**): **Ask** (default) offers a search when a message looks like it needs current information and sends nothing; **Auto** searches those messages; **Off** never. The globe toggle on a message ("on") always searches that message. Searches time out after 10 s. A local model's own WEB_SEARCH tool call needs approval in Ask mode.

## Connections and sign-in

- **Subscriptions** (Claude Code, Codex, Grok Build) are checked where their CLI really runs: the owner's CLIs use the server account's own home (`HOME`, plus `CLAUDE_CONFIG_DIR` / `CODEX_HOME`), not the workspace; members use their own home. Virelia asks the CLI itself (`claude auth status`, `codex login status`, `grok whoami`, cached for a minute) and falls back to the credential files, so Keychain sign-ins on macOS and expired tokens are reported correctly. **Antigravity** runs through the agy bridge, which you start next to Virelia: install and sign in to `agy` (it is looked up in `~/.local/bin/agy`, or set `AGY_BIN`), then run `npm run agy-bridge` (listens on `127.0.0.1:11435`; `AGY_BRIDGE_PORT` / `AGY_BRIDGE_HOST` change it). On first start it generates a token in `~/.config/virelia/agy-bridge.env`; the desktop app reads it from there, otherwise paste it into **Connections → Antigravity → Configure**. Keep the bridge running with your service manager (a second systemd unit, or `pm2`). Antigravity has no sign-in status command: it counts as connected when the bridge token is configured; agy's own sign-in shows up when the bridge runs a prompt.
- **API and local connections** show what is known, not just whether they are filled in: Connected, Not tested yet, Error (with the reason from the last Test or call), Offline or Loading model. Saving a connection runs Test in the background.

## How Auto orchestrates

- **Who it routes to.** Auto uses the workers selected in **Settings** that are enabled and usable: API connections, and subscriptions whose CLI is **installed and signed in** (Connections shows "isn't installed on this server", "installed but not signed in" or signed in for Claude Code, Codex, Grok Build and Antigravity).
- **Plans.** Simple prompts and follow-ups go straight to one worker. Otherwise the planner picks a single model, a council (parallel) or a pipeline, given a short digest of the conversation so far so follow-ups are planned in context. A planner reply that isn't valid JSON, or names workers that aren't available, falls back to a rule-based plan instead of failing. A plan has at most **Settings → Most workers per turn** steps (default 4; Eco uses at most 3, Always Fast 2).
- **Pipelines** (draft → review) return the last step's answer: the reviewer is asked for the corrected, complete answer, and there is no extra synthesis call. If the reviewer fails, the draft is the answer. Councils with two or more answers are merged by one synthesis call.
- **Fallback by error kind.** A rejected key, empty account or unknown model skips that connection for the rest of the turn and moves to the next candidate; rate limits, server errors and timeouts move to the next candidate; "conversation too long" retries once on the same model with a shorter history, then moves to a model with a larger context window; an invalid request or a token cap stops (the same request would fail anywhere). A fallback is never a model that is already part of the same council or pipeline. Failed members appear in the reply as "skipped" with the reason, and the plan line names the fallbacks.
- **Circuit breaker.** A connection that failed with a bad key, no credit or an unknown model is left out of Auto for 10 minutes; one with three transient failures in a row for a minute. Then one trial call is let through: success restores it, failure doubles the wait (up to an hour). Editing the connection or a successful **Test** resets it. The state is per account, in memory, and shown on each connection (`health`). Tune with `VIRELIA_BREAKER_*` in `.env`.
- **Thinking** from the chat's selector reaches every Auto worker that supports it (the planner and synthesis stay fast).
- **Accounting.** Planner and synthesis calls are recorded with their roles, shown as steps, and their tokens count towards the turn.
- **Telegram** "Orchestrator" mode runs the same engine: each Telegram chat (or topic) is an Auto chat of the owner, also visible in the web app, with the same connections, history, fallback, usage and caps. `/reset` or changing the folder starts a new one.
- CLI subscriptions retry a turn as a fresh session only when the CLI says its saved session is gone, not on rate limits or sign-in errors.

## Conversation history, caching and cost

- **History is budgeted per model.** API models get as much of the conversation as fits their context window (known from discovery metadata or a built-in table of common models; 32k for unknown models, 4k–8k for local runtimes unless they report more), minus room for the answer, the system prompt and the new message, and at most 24k tokens per request by default (older turns are summarised, not dropped) (**Settings → History sent per request**, or `VIRELIA_HISTORY_MAX_TOKENS`).
- **Older turns are summarised, never silently dropped.** Recent turns go verbatim. When they no longer fit, the oldest are folded into a running summary stored with the chat (by a model: the connection chosen in **Settings → Summaries of older turns**, or else the chat's own API connection, using its fast model when one is set, so the conversation never goes to a provider the chat doesn't already use; if that fails or the chat runs on a CLI subscription, by a deterministic per-turn digest that names every turn, with no model call). The summary only changes when another fold is needed, so the start of each request stays identical and provider prompt caches keep hitting. A line in the reply shows which turns were summarised. **Compact** in a chat uses the same summariser, keeps the messages visible, starts CLI sessions fresh and resets the chat's token counter.
- **Only finished turns are history.** Failed, cancelled and empty replies (and the question they failed on) are never sent back to a model; a reply cut off by the length limit is sent marked as cut off.
- **Prompt caching.** Anthropic requests mark the system prompt, the summary and the newest message with `cache_control`, so the next turn reads the earlier conversation from the cache (`VIRELIA_ANTHROPIC_CACHE=0` turns it off). OpenAI, DeepSeek and Gemini cache automatically because history is append-only with a stable order; OpenAI also gets a per-chat `prompt_cache_key`.
- **Auto is lighter.** Council members each get half the history budget, later pipeline steps get the previous step's output and the last exchange instead of the whole history, pipelines don't pay for a synthesis call, and a council where at most one member succeeded skips it too.
- **Usage and spend.** Every model call (single, Auto workers and fallbacks, planner, synthesis, summaries) is recorded in `users/<id>/usage.jsonl` with connection, provider, model, role, input/output/cached tokens, whether they were estimated, latency and error kind. **Settings → Usage** shows totals, cache hit rate, spend today and per day, provider and model; `GET /api/usage?days=30&session=<id>` returns the same data. Prices come from a built-in table of list prices for common Anthropic, OpenAI, DeepSeek, xAI and Gemini models (`usage.mjs`, dated) or your overrides in **Settings → Model prices**; OpenRouter's reported cost is used when present; local runtimes cost nothing, subscriptions are not priced per token, and any other model shows its tokens with "price unknown" rather than a guess.
- **Token caps.** **Per-session** and **daily** (UTC day, all chats) caps count real or estimated tokens of every call and are checked before the turn and before each model call inside it; when one is reached, the turn is refused with a message saying which cap and how to reset it.

---

## Architecture

- [`telegram-bot.mjs`](telegram-bot.mjs) — Main entrypoint (runs Standalone Web/PWA mode automatically when `TELEGRAM_BOT_TOKEN` is unset, or full Telegram Bot + Mini App mode when configured).
- [`webapp-server.mjs`](webapp-server.mjs) — Zero-dependency Node HTTP/SSE server, passphrase + Telegram HMAC auth, model discovery, Git diff/commit, and REST API.
- [`provider-errors.mjs`](provider-errors.mjs) — The provider error model: one `errorKind` per failure (auth, quota, rate_limit, not_found, context_length, bad_request, server, timeout, network, malformed, empty, blocked, busy, unavailable, loop, cancelled, budget), whether it is retried or worth a fallback, the plain message shown to users, backoff with `Retry-After`, and the token estimate used when a provider reports no usage.
- [`context.mjs`](context.mjs) — Conversation history for API models: context windows, per-model token budgets, which turns count as history, the running summary (model or extractive) and fitting history into one request.
- [`usage.mjs`](usage.mjs) — Per-call usage records, the price table, cost and the `/api/usage` aggregation.
- [`health.mjs`](health.mjs) — Auto's per-connection circuit breaker (closed / open / half-open).
- [`notify.mjs`](notify.mjs) / [`notify-hooks.mjs`](notify-hooks.mjs) / [`webpush.mjs`](webpush.mjs) / [`webapp/sw.js`](webapp/sw.js) — Notifications (in-app, Web Push with VAPID + aes128gcm on `node:crypto`, Telegram, ntfy and webhooks) and the push-only service worker.
- [`log.mjs`](log.mjs) — Text or JSON logs (`VIRELIA_LOG_FORMAT=json`) that drop content and secrets.
- [`agents.mjs`](agents.mjs) — CLI runners (`claude`, `codex`, `grok`), OpenAI/Anthropic/Local streaming, model discovery (`discoverModels`, `scanLocalRuntimes`), complexity router, and SSH wrapper.
- [`vault.mjs`](vault.mjs) — AES-256-GCM per-user encrypted vault, invite registry, and `ed25519` SSH keypair generator.
- [`hosted.mjs`](hosted.mjs) — Hosted mode policy (which connections are allowed, per-account limits) and the members' scrypt password store.
- [`remote-computer.mjs`](remote-computer.mjs) / [`remote-policy.mjs`](remote-policy.mjs) / [`remote-webauthn.mjs`](remote-webauthn.mjs) — Remote control at the computer: the link to a hub, pairing, encrypted channels, the per-level allowlist and device checks.
- [`codex-chat.mjs`](codex-chat.mjs) — Codex with every tool off for chat-only turns, and the self-test an installed version has to pass first.
- [`remote-hub.mjs`](remote-hub.mjs) — Remote control at the hub: the device list and the blind relay.
- [`setup.mjs`](setup.mjs) — Interactive CLI setup wizard (`npm run setup`).
- [`webapp/`](webapp/) — Vanilla ES module PWA & Telegram Mini App (`index.html`, `styles.css`, `app.js`).

---

## Security & Contributing

- See [SECURITY.md](SECURITY.md) for the encryption, SSH key, and isolation model.
- See [CONTRIBUTING.md](CONTRIBUTING.md) to run checks (`npm run check`) and unit tests (`npm test`).
- Licensed under the [MIT License](LICENSE).
