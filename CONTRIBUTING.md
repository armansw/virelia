# Contributing to Virelia

Contributions are welcome! Virelia intentionally uses **zero runtime npm dependencies** (pure Node.js 20+ ES modules + vanilla frontend JS/CSS) to stay fast, auditable, and easy to self-host.

## Development Workflow

```bash
git clone https://github.com/armansw/virelia.git
cd virelia
npm run setup     # creates .env (Standalone Web/PWA or Telegram mode)
npm run check     # syntax-check all .mjs/.js files
npm test          # run built-in node:test unit tests
PLAYWRIGHT_PATH=/path/to/node_modules/playwright npm run csp-smoke   # optional: real-browser CSP check
npm start         # launch Virelia locally on http://127.0.0.1:8788
```

## Guidelines
- Keep runtime dependencies at zero unless there is a strong reason.
- Never commit `.env`, API keys, server IPs, or personal IDs.
- Add or update tests in `tests/hub.test.mjs` for new backend or vault behavior.
- Ensure `npm run check && npm test` passes before opening a pull request.
- For remote control changes, also run `npm run remote-e2e` the same way: a hub, a computer and a phone-width browser with a virtual passkey.
- For web UI changes, also run `npm run csp-smoke` (needs a local Playwright with Chromium; it skips without one).
