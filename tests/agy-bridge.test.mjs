import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createBridgeServer, resolveBridgeToken } from '../agy-bridge.mjs';

test('bridge token comes from env, then the env file, else is generated privately', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-'));
  try {
    const file = join(dir, 'sub', 'agy-bridge.env');
    assert.equal(resolveBridgeToken({ env: { AGY_BRIDGE_TOKEN: 'from-env' }, file }).token, 'from-env');
    const gen = resolveBridgeToken({ env: {}, file });
    assert.equal(gen.created, true);
    assert.match(gen.token, /^[0-9a-f]{64}$/);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(resolveBridgeToken({ env: {}, file }).token, gen.token);
    assert.ok(readFileSync(file, 'utf8').includes(gen.token));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bridge requires the token and caps concurrent runs', async () => {
  assert.throws(() => createBridgeServer({ token: '' }), /requires a token/);
  const dir = mkdtempSync(join(tmpdir(), 'agy-'));
  const bin = join(dir, 'agy');
  writeFileSync(bin, '#!/bin/sh\nif [ "$1" = models ]; then echo "m-medium\tM"; exit 0; fi\nsleep 2\necho \'{"event":"result","result":{"response":"hi"}}\'\n');
  chmodSync(bin, 0o755);
  const server = createBridgeServer({ token: 'tok', agyBin: bin, cwd: dir, maxConcurrent: 1 });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(`${base}/v1/models`)).status, 401);
    assert.equal((await fetch(`${base}/v1/models`, { headers: { Authorization: 'Bearer wrong' } })).status, 401);
    assert.equal((await fetch(`${base}/v1/models`, { headers: { Authorization: 'Bearer tok' } })).status, 200);
    const body = JSON.stringify({ model: 'm-medium', messages: [{ role: 'user', content: 'hello' }] });
    const h = { Authorization: 'Bearer tok', 'Content-Type': 'application/json' };
    const first = fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: h, body });
    await new Promise((r) => setTimeout(r, 300));
    const second = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: h, body });
    assert.equal(second.status, 429);
    const r1 = await first;
    assert.equal(r1.status, 200);
    assert.equal((await r1.json()).choices[0].message.content, 'hi');
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
