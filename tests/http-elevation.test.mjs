import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// A fake `claude` CLI: the first run reports a structured permission denial,
// the resumed run (-r) finishes. Every invocation's argv is logged.
const binDir = mkdtempSync(join(tmpdir(), 'virelia-fakecli-'));
const fake = join(binDir, 'claude');
const argLog = join(binDir, 'args.log');
writeFileSync(
  fake,
  `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(argLog)}, JSON.stringify(args) + '\\n');
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const prompt = args[args.indexOf('-p') + 1] || '';
out({ type: 'system', session_id: 'sess-1', model: 'fake' });
if (args.includes('-r')) {
  out({ type: 'result', result: 'Resumed and finished.', session_id: 'sess-1' });
} else if (prompt.includes('PROSE')) {
  out({ type: 'result', result: 'This action requires approval. Approve & retry with full access please.', session_id: 'sess-1' });
} else {
  out({ type: 'result', result: 'Blocked by the sandbox.', session_id: 'sess-1',
    permission_denials: [{ tool_name: 'Bash', tool_use_id: 't1', tool_input: { command: 'echo elevated > elevated.txt' } }] });
}
`,
);
chmodSync(fake, 0o755);
process.env.CLAUDE_BIN = fake;
const { bootServer } = await import('./_server.mjs');

test.after(() => rmSync(binDir, { recursive: true, force: true }));

async function waitFor(srv, token, sid, pred) {
  for (let i = 0; i < 250; i++) {
    const { data } = await srv.call(`/api/sessions/${sid}`, { token });
    const last = data.session.messages.at(-1);
    if (last && last.role === 'assistant' && pred(last)) return last;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('timed out');
}

async function claudeSession(srv, token) {
  const s = await srv.call('/api/sessions', { method: 'POST', token, json: { kind: 'session', mode: 'cli-claude', cwd: srv.ws } });
  return s.data.session.id;
}

test('agent prose alone never raises an elevation request', async () => {
  const srv = await bootServer();
  try {
    const token = await srv.login();
    const sid = await claudeSession(srv, token);
    await srv.call(`/api/sessions/${sid}/messages`, { method: 'POST', token, json: { text: 'PROSE please' } });
    const msg = await waitFor(srv, token, sid, (m) => m.status !== 'running');
    assert.equal(msg.status, 'done');
    assert.equal((await srv.call('/api/approvals', { token })).data.approvals.length, 0);
  } finally {
    await srv.close();
  }
});

test('Allow once runs only the blocked action after the passphrase, then resumes sandboxed', async () => {
  const srv = await bootServer();
  try {
    const token = await srv.login();
    assert.equal((await srv.call('/api/me', { token })).data.elevation, 'password');
    const sid = await claudeSession(srv, token);
    await srv.call(`/api/sessions/${sid}/messages`, { method: 'POST', token, json: { text: 'deploy it' } });
    const waiting = await waitFor(srv, token, sid, (m) => m.status === 'waiting_approval');
    const card = waiting.blocks.find((b) => b.type === 'approval');
    assert.equal(card.elevated, true);
    assert.match(card.command, /echo elevated > elevated.txt/);
    const [a] = (await srv.call('/api/approvals', { token })).data.approvals;
    assert.equal(a.elevated, true);

    const none = await srv.call(`/api/approvals/${a.id}/approve`, { method: 'POST', token, json: {} });
    assert.equal(none.status, 403);
    assert.equal(none.data.needsReauth, true);
    const wrong = await srv.call(`/api/approvals/${a.id}/approve`, { method: 'POST', token, json: { password: 'nope' } });
    assert.equal(wrong.status, 403);
    assert.equal(existsSync(join(srv.ws, 'elevated.txt')), false);

    const ok = await srv.call(`/api/approvals/${a.id}/approve`, { method: 'POST', token, json: { password: 'correct horse battery' } });
    assert.equal(ok.status, 200);
    const done = await waitFor(srv, token, sid, (m) => m.status === 'done');
    assert.equal(done.text, 'Resumed and finished.');
    assert.equal(readFileSync(join(srv.ws, 'elevated.txt'), 'utf8').trim(), 'elevated');
    assert.ok(done.blocks.some((b) => b.type === 'approval' && b.status === 'approved'));

    const runs = readFileSync(argLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    for (const args of runs) {
      assert.equal(args.includes('--dangerously-skip-permissions'), false, 'never a blanket full-access re-run');
    }
    const resumed = runs.at(-1);
    assert.ok(resumed.includes('-r') && resumed.includes('sess-1'));
    assert.ok(resumed.includes('acceptEdits'));
    assert.match(resumed[resumed.indexOf('-p') + 1], /exactly once/);
  } finally {
    await srv.close();
  }
});
