import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import test from 'node:test';
import { trimSessionsStore } from '../webapp-server.mjs';
import { bootServer } from './_server.mjs';

const limits = { sessions: 3, messages: 5, textChars: 100, blockChars: 50, blocks: 10 };

test('stored history is bounded: sessions, messages, texts and tool output', () => {
  const sessions = [];
  for (let i = 0; i < 6; i++) {
    sessions.push({ id: `s${i}`, updatedAt: `2026-01-0${i + 1}T00:00:00Z`, messages: [] });
  }
  // The oldest session has a running turn: it must survive the session cap.
  sessions[0].messages.push({ role: 'assistant', status: 'running', text: 'working' });
  const big = sessions[5];
  for (let i = 0; i < 12; i++) big.messages.push({ id: `m${i}`, role: 'user', text: 'x'.repeat(500) });
  big.messages.push({ id: 'tool', role: 'assistant', blocks: [{ type: 'tool', output: 'y'.repeat(1000), input: { command: 'z'.repeat(1000) } }] });
  const store = trimSessionsStore({ sessions }, limits);
  const ids = store.sessions.map((s) => s.id).sort();
  assert.deepEqual(ids, ['s0', 's3', 's4', 's5']);
  const kept = store.sessions.find((s) => s.id === 's5');
  assert.equal(kept.messages.length, 5);
  assert.equal(kept.messages.at(-1).id, 'tool', 'newest messages are kept');
  assert.equal(kept.trimmedMessages, 8);
  assert.ok(kept.messages[0].text.length < 200);
  assert.ok(kept.messages.at(-1).blocks[0].output.length < 120);
  assert.ok(kept.messages.at(-1).blocks[0].input.command.length < 120);
});

test('history writes are coalesced, compact and private', async () => {
  const srv = await bootServer();
  try {
    const token = await srv.login();
    for (let i = 0; i < 5; i++) {
      const r = await srv.call('/api/sessions', { method: 'POST', token, json: { title: `t${i}` } });
      assert.equal(r.status, 201);
    }
    srv.handle.flushHistory();
    const file = srv.handle.vault.userSessionsFile('local-admin');
    const raw = readFileSync(file, 'utf8');
    assert.ok(!raw.includes('\n  '), 'not pretty-printed');
    assert.equal(JSON.parse(raw).sessions.length, 5);
    assert.equal(statSync(file).mode & 0o777, 0o600);
  } finally {
    await srv.close();
  }
});
