// Sign-in detection against the real CLIs' outputs (tests/fixtures/cli-auth/).
// Signed-out samples were captured with a throwaway HOME; the signed-in
// Claude sample keeps only field names and boolean/enum values. The Codex and
// Grok signed-in lines are the literal strings in the released binaries (no
// account was signed in for them):
//   claude 2.1.327  `auth status --json` / `--text`, exit 1 when signed out
//   codex 0.179.0   (@openai/codex) `login status`, "Not logged in" on stderr, exit 1
//   grok 1.0.116    (@xai-official/grok, Grok Build) `whoami`, error on stderr, exit 1
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const fx = (name) => readFileSync(new URL(`./fixtures/cli-auth/${name}`, import.meta.url), 'utf8');

const dir = mkdtempSync(join(tmpdir(), 'virelia-auth-real-'));
const home = join(dir, 'home');
const ws = join(dir, 'ws');
for (const d of [home, ws]) mkdirSync(d, { recursive: true });
// Fake CLIs that replay a fixture on stdout or stderr with the real exit code.
function fake(name, file, { stream = 'stdout', code = 0 } = {}) {
  const p = join(dir, name);
  const sample = join(dir, `${name}.sample`);
  writeFileSync(sample, fx(file));
  writeFileSync(p, `#!/bin/sh\ncat '${sample}'${stream === 'stderr' ? ' >&2' : ''}\nexit ${code}\n`);
  chmodSync(p, 0o755);
  return p;
}
process.env.HOME = home;
process.env.AGENT_HUB_CWD = ws;
process.env.CLAUDE_BIN = fake('claude', 'claude-2.1.327-json-signed-out.txt', { code: 1 });
process.env.CODEX_BIN = fake('codex', 'codex-0.179.0-signed-out.stderr.txt', { stream: 'stderr', code: 1 });
process.env.GROK_BIN = fake('grok', 'grok-1.0.116-whoami-signed-out.stderr.txt', { stream: 'stderr', code: 1 });
const { cliConnectionStatus, parseCliAuthOutput, refreshCliAuthStatus } = await import('../agents.mjs');

test('parsers read the real signed-in / signed-out outputs', () => {
  assert.equal(parseCliAuthOutput('claude', 1, fx('claude-2.1.327-json-signed-out.txt')), false);
  assert.equal(parseCliAuthOutput('claude', 0, fx('claude-2.1.327-json-signed-in.redacted.txt')), true);
  assert.equal(parseCliAuthOutput('claude', 1, fx('claude-2.1.327-text-signed-out.txt')), false);
  assert.equal(parseCliAuthOutput('claude', 0, fx('claude-2.1.327-text-signed-in.redacted.txt')), true);
  assert.equal(parseCliAuthOutput('codex', 1, fx('codex-0.179.0-signed-out.stderr.txt')), false);
  assert.equal(parseCliAuthOutput('codex', 0, fx('codex-0.179.0-signed-in.from-binary.txt')), true);
  for (const line of ['Logged in using an API key - sk-proj-***', 'Logged in using access token', 'Logged in using Amazon Bedrock API key']) {
    assert.equal(parseCliAuthOutput('codex', 0, line), true, line);
  }
  assert.equal(parseCliAuthOutput('codex', 1, 'Error checking login status: permission denied'), null, 'unknown: the file check decides');
  assert.equal(parseCliAuthOutput('grok', 1, fx('grok-1.0.116-whoami-signed-out.stderr.txt')), false);
  for (const line of ['Signed in as <redacted>', '  Signed in with API key', 'Signed in (user_id: <redacted>)']) {
    assert.equal(parseCliAuthOutput('grok', 0, line), true, line);
  }
  assert.equal(parseCliAuthOutput('grok', 2, "error: unrecognized subcommand 'whoami'"), null);
  assert.equal(parseCliAuthOutput('claude', 2, "error: unknown command 'auth'"), null);
});

test('the real signed-out answers win over a leftover credentials file', async () => {
  mkdirSync(join(home, '.codex'), { recursive: true });
  writeFileSync(join(home, '.codex', 'auth.json'), '{}');
  mkdirSync(join(home, '.grok'), { recursive: true });
  writeFileSync(join(home, '.grok', 'auth.json'), '{}');
  for (const agent of ['claude', 'codex', 'grok']) {
    const r = await refreshCliAuthStatus(agent, ws, { force: true });
    assert.equal(r.connected, false, agent);
    assert.equal(r.via, 'cli', agent);
    assert.equal(cliConnectionStatus(agent, ws, { fresh: true }).state, 'signed_out', agent);
  }
});

test('signed in as the real CLIs report it', async () => {
  process.env.CLAUDE_BIN = fake('claude-in', 'claude-2.1.327-json-signed-in.redacted.txt');
  process.env.CODEX_BIN = fake('codex-in', 'codex-0.179.0-signed-in.from-binary.txt');
  const grokIn = join(dir, 'grok-in');
  writeFileSync(grokIn, '#!/bin/sh\necho "Signed in as someone"\n');
  chmodSync(grokIn, 0o755);
  process.env.GROK_BIN = grokIn;
  // RUNNERS read the *_BIN variables at import, so check through the parser
  // path used by refresh: a fresh module instance.
  const m = await import(`../agents.mjs?signed-in`);
  for (const agent of ['claude', 'codex', 'grok']) {
    const r = await m.refreshCliAuthStatus(agent, ws, { force: true });
    assert.equal(r.connected, true, agent);
    assert.equal(r.via, 'cli', agent);
  }
});
