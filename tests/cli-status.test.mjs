// Subscription CLIs: "not installed" vs "installed but not signed in" vs
// "signed in", Auto routing only to signed-in ones, typed CLI failures, and
// fresh-session retries only for a stale session. Fake CLIs in a temp dir.
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'virelia-cli-'));
const home = join(dir, 'home');
mkdirSync(join(home, '.claude'), { recursive: true });
mkdirSync(join(dir, 'ws'), { recursive: true });
const callLog = join(dir, 'calls.log');
const modeFile = join(dir, 'mode');
// A claude that logs its arguments and fails according to `mode`.
const fakeClaude = join(dir, 'claude');
writeFileSync(
  fakeClaude,
  `#!/bin/sh
echo "$*" >> '${callLog}'
case "$(cat '${modeFile}' 2>/dev/null)" in
  stale) case "$*" in *" -r "*) echo "No conversation found with session ID: abc" >&2; exit 1;; esac ;;
  ratelimit) echo "Error: 429 rate limit exceeded, try again later" >&2; exit 1 ;;
  auth) echo "Error: 401 Unauthorized - your session expired, run 'claude login'" >&2; exit 1 ;;
esac
echo '{"type":"system","subtype":"init","session_id":"s-new","model":"fake"}'
echo '{"type":"result","subtype":"success","result":"hi from fake claude","session_id":"s-new"}'
`,
);
chmodSync(fakeClaude, 0o755);
const fakeGrok = join(dir, 'grok');
writeFileSync(fakeGrok, '#!/bin/sh\necho grok 1.0\n');
chmodSync(fakeGrok, 0o755);
process.env.CLAUDE_BIN = fakeClaude;
process.env.GROK_BIN = fakeGrok;
process.env.CODEX_BIN = join(dir, 'missing-codex');
writeFileSync(join(home, '.claude', '.credentials.json'), '{}');

const agents = await import('../agents.mjs');
const { cliConnectionStatus, checkStatus, classifyCliFailure, isStaleSessionError, orchestrateDynamic, runAgent } = agents;

test.after(() => rmSync(dir, { recursive: true, force: true }));

test('connection status separates not installed, signed out and signed in', async () => {
  const codex = cliConnectionStatus('codex', home, { fresh: true });
  assert.equal(codex.state, 'not_installed');
  assert.match(codex.detail, /isn't installed/);
  const grok = cliConnectionStatus('grok', home, { fresh: true });
  assert.equal(grok.state, 'signed_out');
  assert.equal(grok.installed, true);
  assert.match(grok.detail, /installed but not signed in/);
  const claude = cliConnectionStatus('claude', home, { fresh: true });
  assert.equal(claude.state, 'signed_in');
  assert.equal(claude.connected, true);

  const status = await checkStatus(home);
  assert.equal(status.codex.state, 'not_installed');
  assert.equal(status.codex.available, false);
  assert.equal(status.grok.state, 'signed_out');
  assert.equal(status.claude.signedIn, true);
});

test('Auto only routes to CLIs that are installed and signed in', async () => {
  const cli = (agent) => ({ id: `cli-${agent}`, label: agent, kind: 'cli', cliAgent: agent, provider: agent, enabled: true, role: 'general' });
  writeFileSync(modeFile, '');
  writeFileSync(callLog, '');
  const r = await orchestrateDynamic('What is a mutex?', join(dir, 'ws'), {
    connections: [cli('codex'), cli('grok'), cli('claude')],
    orchestrator: { workerIds: ['cli-codex', 'cli-grok', 'cli-claude'], plannerId: 'cli-codex', strategy: 'auto', fallbackIds: [] },
    cliHome: home,
  });
  assert.equal(r.final, 'hi from fake claude');
  assert.deepEqual(r.results.map((x) => x.connId), ['cli-claude']);

  const none = await orchestrateDynamic('hi', join(dir, 'ws'), { connections: [cli('codex'), cli('grok')], cliHome: home });
  assert.match(none.final, /No connected AI providers/);
});

test('runAgent retries fresh only when the session is stale', async () => {
  const opts = { cliHome: home, sessionId: 'abc', model: 'fake', effort: 'low' };
  const cwd = join(dir, 'ws');
  const runs = () => readFileSync(callLog, 'utf8').trim().split('\n').filter(Boolean);

  writeFileSync(modeFile, 'stale');
  writeFileSync(callLog, '');
  let r = await runAgent('claude', 'hello', cwd, opts);
  assert.equal(r.ok, true);
  assert.equal(runs().length, 2);
  assert.doesNotMatch(runs()[1], / -r /);

  writeFileSync(modeFile, 'ratelimit');
  writeFileSync(callLog, '');
  r = await runAgent('claude', 'hello', cwd, opts);
  assert.equal(r.ok, false);
  assert.equal(runs().length, 1);
  assert.equal(r.errorKind, 'rate_limit');

  writeFileSync(modeFile, 'auth');
  writeFileSync(callLog, '');
  r = await runAgent('claude', 'hello', cwd, opts);
  assert.equal(runs().length, 1);
  assert.equal(r.errorKind, 'auth');
});

test('CLI failure texts map to error kinds', () => {
  assert.equal(classifyCliFailure('spawn /x/codex ENOENT'), 'unavailable');
  assert.equal(classifyCliFailure("Error: 401 Unauthorized - your session expired, run 'grok login'"), 'auth');
  assert.equal(classifyCliFailure('Claude usage limit reached. Your limit will reset at 5pm'), 'quota');
  assert.equal(classifyCliFailure('Timed out after 120 min (AGENT_TIMEOUT_MS).'), 'timeout');
  assert.equal(classifyCliFailure('Exited with code 1'), 'unknown');
  assert.equal(isStaleSessionError('No conversation found with session ID: 123'), true);
  assert.equal(isStaleSessionError("your session expired, run 'grok login'"), false);
});
