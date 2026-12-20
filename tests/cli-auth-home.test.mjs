// Subscription sign-in is looked up where the CLI really keeps it: the owner's
// CLIs run with the server's HOME (not the workspace), a member's with their
// own home. The CLI's own status command wins over the file check.
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'virelia-auth-'));
const home = join(dir, 'home');
const ws = join(dir, 'workspace');
const member = join(dir, 'member-home');
const answerFile = join(dir, 'answer');
for (const d of [home, ws, member]) mkdirSync(d, { recursive: true });
// claude: answers `auth status --json` with whatever is in answerFile.
const fakeClaude = join(dir, 'claude');
writeFileSync(
  fakeClaude,
  `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  a="$(cat '${answerFile}' 2>/dev/null)"
  case "$a" in
    in) echo '{"loggedIn": true, "authMethod": "claude.ai"}'; exit 0 ;;
    out) echo '{"loggedIn": false, "authMethod": "none"}'; exit 1 ;;
    hang) sleep 30 ;;
    *) echo "error: unknown command 'auth'" >&2; exit 2 ;;
  esac
fi
echo ok
`,
);
chmodSync(fakeClaude, 0o755);
const fakeCodex = join(dir, 'codex');
writeFileSync(fakeCodex, `#!/bin/sh\n[ "$1" = "login" ] && { echo "Logged in using ChatGPT"; exit 0; }\necho codex 1.0\n`);
chmodSync(fakeCodex, 0o755);
process.env.HOME = home;
process.env.AGENT_HUB_CWD = ws;
process.env.CLAUDE_BIN = fakeClaude;
process.env.CODEX_BIN = fakeCodex;
process.env.GROK_BIN = join(dir, 'missing-grok');
delete process.env.CLAUDE_CONFIG_DIR;
delete process.env.CODEX_HOME;

const { checkCliAuthStatus, cliConnectionStatus, cliUserHome, forgetCliAuth, refreshCliAuthStatus } = await import('../agents.mjs');

test.after(() => rmSync(dir, { recursive: true, force: true }));

test('the owner (workspace as cliHome) is checked in the real HOME', async () => {
  assert.equal(cliUserHome(ws), home);
  assert.equal(cliUserHome(member), member);
  writeFileSync(answerFile, 'unknown');
  assert.equal(checkCliAuthStatus('claude', ws).connected, false);
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(join(home, '.claude', '.credentials.json'), '{}');
  // The CLI gives no usable answer: the file in HOME decides.
  await refreshCliAuthStatus('claude', ws, { force: true });
  const st = cliConnectionStatus('claude', ws, { fresh: true });
  assert.equal(st.state, 'signed_in');
  // A member's own home is separate.
  forgetCliAuth('claude', member);
  assert.equal(checkCliAuthStatus('claude', member).connected, false);
  rmSync(join(home, '.claude', '.credentials.json'));
  forgetCliAuth('claude', ws);
});

test('the CLI status command wins over the files (Keychain, expired tokens)', async () => {
  writeFileSync(answerFile, 'in');
  let r = await refreshCliAuthStatus('claude', ws, { force: true });
  assert.equal(r.connected, true);
  assert.equal(r.via, 'cli');
  writeFileSync(join(dir, 'unused'), '');
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(join(home, '.claude', '.credentials.json'), '{}');
  writeFileSync(answerFile, 'out');
  r = await refreshCliAuthStatus('claude', ws, { force: true });
  assert.equal(r.connected, false);
  assert.match(r.detail, /reported by the CLI/);
  rmSync(join(home, '.claude', '.credentials.json'));
  // codex login status
  r = await refreshCliAuthStatus('codex', ws, { force: true });
  assert.equal(r.connected, true);
});

test('a hanging status command falls back to the file check quickly', async () => {
  writeFileSync(answerFile, 'hang');
  const t0 = Date.now();
  const r = await refreshCliAuthStatus('claude', ws, { force: true, timeoutMs: 400 });
  assert.ok(Date.now() - t0 < 3000);
  assert.equal(r.via, 'file');
  assert.equal(r.connected, false);
});

test('CLAUDE_CONFIG_DIR / CODEX_HOME are honoured for the owner only', async () => {
  const { cliAuthFiles } = await import('../agents.mjs');
  const f = cliAuthFiles('claude', ws);
  assert.equal(f.credentials[0], join(home, '.claude', '.credentials.json'));
  assert.equal(cliAuthFiles('codex', member).credentials[0], join(member, '.codex', 'auth.json'));
});
