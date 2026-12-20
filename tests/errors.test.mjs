import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { clientError } from '../webapp-server.mjs';
import { bootServer } from './_server.mjs';

test('internal error details never reach the client', () => {
  const log = console.error;
  console.error = () => {};
  try {
    const fsErr = Object.assign(new Error("ENOENT: no such file or directory, open '/root/.secret/x'"), { code: 'ENOENT' });
    const out = clientError(fsErr);
    assert.equal(out.status, 500);
    assert.match(out.body.error, /^Internal error \(ref [0-9a-f]{8}\)$/);
    assert.equal(out.body.code, undefined);
    const locked = clientError(Object.assign(new Error('could not be opened: kept at /data/users/1/profile.enc.json'), { code: 'VAULT_LOCKED', status: 503 }));
    assert.equal(locked.status, 503);
    assert.doesNotMatch(locked.body.error, /\/data\//);
    const user = clientError(Object.assign(new Error('Session is already running a turn'), { status: 409 }));
    assert.deepEqual(user, { status: 409, body: { error: 'Session is already running a turn' } });
  } finally {
    console.error = log;
  }
});

test('malformed JSON gets a clean 400', async () => {
  const srv = await bootServer();
  try {
    const token = await srv.login();
    const r = await srv.call('/api/sessions', { method: 'POST', token, headers: { 'Content-Type': 'application/json' }, body: '{nope' });
    assert.equal(r.status, 400);
    assert.equal(r.data.error, 'Invalid JSON body');
  } finally {
    await srv.close();
  }
});

test('Telegram notifications escape user and model text', async () => {
  const { tgEsc } = await import('../webapp-server.mjs');
  assert.equal(tgEsc('if a < b && c > d'), 'if a &lt; b &amp;&amp; c &gt; d');
  // Every interpolation in a notification template goes through tgEsc.
  const src = readFileSync(new URL('../webapp-server.mjs', import.meta.url), 'utf8');
  // Telegram texts are built where the notification is raised (notify.mjs sends them).
  const calls = [...src.matchAll(/(?:telegramText:\s*|notifyApproval\(\s*user,\s*session,\s*)(`[^`]*`)/g)].map((m) => m[1]);
  assert.ok(calls.length >= 4);
  for (const tpl of calls) {
    for (const [, expr] of tpl.matchAll(/\$\{([^}]*)\}/g)) {
      if (expr.trim() === "failed ? '❌' : '✅'") continue;
      assert.match(expr, /^tgEsc\(/, `unescaped interpolation: ${expr}`);
    }
  }
});

test('the chat has an error card for every provider error kind', async () => {
  const { KINDS } = await import('../provider-errors.mjs');
  const src = readFileSync(new URL('../webapp/app.js', import.meta.url), 'utf8');
  const block = src.match(/const ERROR_KIND_UI = \{([\s\S]*?)\n\};/)[1];
  const covered = new Set([...block.matchAll(/^\s+(\w+): \{ title:/gm)].map((m) => m[1]));
  for (const kind of Object.keys(KINDS)) {
    if (kind === 'cancelled') continue; // a stop is not an error
    assert.ok(covered.has(kind), `no error card for ${kind}`);
  }
  // Actions are the four the UI knows (plus New chat).
  for (const [, actions] of block.matchAll(/actions: \[([^\]]*)\]/g)) {
    for (const a of actions.match(/'(\w+)'/g)) assert.ok(["'retry'", "'other'", "'connections'", "'cap'", "'newchat'"].includes(a), a);
  }
});
