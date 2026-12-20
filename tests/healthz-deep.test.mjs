// /healthz stays minimal and public; /healthz?deep=1 is for the owner (or a
// monitoring token) and checks the data dir, keys, vault and disk, lists
// connection status without calling providers, and probes only on request.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { bootServer } from './_server.mjs';

test('plain /healthz is unchanged; deep needs the owner or the health token', async () => {
  const prev = process.env.VIRELIA_HEALTH_TOKEN;
  process.env.VIRELIA_HEALTH_TOKEN = 'monitor-token-1234567890';
  const srv = await bootServer();
  try {
    const plain = await srv.call('/healthz');
    assert.deepEqual(Object.keys(plain.data).sort(), ['ok', 'version']);
    assert.equal((await srv.call('/healthz?deep=1')).status, 401);
    assert.equal((await srv.call('/healthz?deep=1', { headers: { 'X-Virelia-Health-Token': 'wrong' } })).status, 401);

    const { vault, auth } = srv.handle;
    const { user: member } = vault.registerOrUpdateUser({ id: 5151, first_name: 'Member' });
    vault.updateUser(member.id, { status: 'active' });
    assert.equal((await srv.call('/healthz?deep=1', { token: auth.issueSession(member.id).token })).status, 403);

    const token = await srv.login();
    await srv.call('/api/connections', { method: 'POST', token, json: { label: 'Paid', provider: 'openai', kind: 'openai_compat', baseUrl: 'https://api.example.com/v1', model: 'm', apiKey: 'sk-SECRETKEY-123' } });
    const deep = await srv.call('/healthz?deep=1', { token });
    assert.equal(deep.status, 200);
    assert.equal(deep.data.ok, true);
    for (const k of ['dataDir', 'keys', 'vault', 'disk']) assert.equal(deep.data.checks[k].ok, true, k);
    assert.ok(deep.data.checks.disk.freeMB > 0);
    assert.ok(deep.data.connections.some((c) => c.label === 'Paid' && 'breaker' in c && 'status' in c));
    assert.equal(deep.data.probe, undefined, 'no provider calls without probe=1');
    assert.doesNotMatch(JSON.stringify(deep.data), /SECRETKEY|api\.example\.com/);
    assert.equal(deep.headers.get('cache-control'), 'no-store');

    const byToken = await srv.call('/healthz?deep=1', { headers: { 'X-Virelia-Health-Token': 'monitor-token-1234567890' } });
    assert.equal(byToken.status, 200);
    assert.ok(byToken.data.connections.length > 0);
    assert.equal((await srv.call('/healthz?deep=1&probe=1', { headers: { 'X-Virelia-Health-Token': 'monitor-token-1234567890' } })).status, 403, 'the token cannot trigger provider calls');
  } finally {
    if (prev === undefined) delete process.env.VIRELIA_HEALTH_TOKEN;
    else process.env.VIRELIA_HEALTH_TOKEN = prev;
    await srv.close();
  }
});

test('deep health: a short token is ignored; a broken canary or keys file is a 503', async () => {
  const prev = process.env.VIRELIA_HEALTH_TOKEN;
  process.env.VIRELIA_HEALTH_TOKEN = 'short';
  const srv = await bootServer();
  try {
    assert.equal((await srv.call('/healthz?deep=1', { headers: { 'X-Virelia-Health-Token': 'short' } })).status, 401);
    const token = await srv.login();
    assert.equal((await srv.call('/healthz?deep=1', { token })).status, 200);

    const canary = join(srv.hubDir, '.virelia-canary.json');
    const good = readFileSync(canary, 'utf8');
    writeFileSync(canary, good.replace(/"data":"[A-Za-z0-9+/]{4}/, '"data":"AAAA'));
    const broken = await srv.call('/healthz?deep=1', { token });
    assert.equal(broken.status, 503);
    assert.equal(broken.data.checks.vault.ok, false);
    assert.doesNotMatch(JSON.stringify(broken.data), new RegExp(srv.hubDir.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')));
    writeFileSync(canary, good);

    const keysFile = join(srv.hubDir, '.virelia-keys.json');
    const keys = JSON.parse(readFileSync(keysFile, 'utf8'));
    writeFileSync(keysFile, JSON.stringify({ ...keys, vaultKey: 'a'.repeat(64) }));
    const mismatch = await srv.call('/healthz?deep=1', { token });
    assert.equal(mismatch.status, 503);
    assert.match(mismatch.data.checks.keys.error, /does not match/);
    assert.doesNotMatch(JSON.stringify(mismatch.data), /a{64}/);
    writeFileSync(keysFile, JSON.stringify(keys));
  } finally {
    if (prev === undefined) delete process.env.VIRELIA_HEALTH_TOKEN;
    else process.env.VIRELIA_HEALTH_TOKEN = prev;
    await srv.close();
  }
});

test('deep health: probe=1 tests the owner\'s API connections, at most once a minute', async () => {
  const hits = [];
  const mock = createServer((req, res) => {
    hits.push(req.url);
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'x', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
  });
  mock.listen(0, '127.0.0.1');
  await once(mock, 'listening');
  const srv = await bootServer();
  try {
    const token = await srv.login();
    const base = `http://127.0.0.1:${mock.address().port}`;
    const created = await srv.call('/api/connections', { method: 'POST', token, json: { enabled: true, category: 'local', role: 'general', provider: 'openai', kind: 'openai_compat', label: 'Mock', baseUrl: `${base}/v1`, model: 'probe-model', apiKey: 'sk-x' } });
    const id = created.data.connection.id;
    await srv.call('/healthz?deep=1', { token });
    assert.equal(hits.length, 0, 'deep alone never calls a provider');

    const p = await srv.call('/healthz?deep=1&probe=1', { token });
    assert.equal(p.status, 200);
    const mine = p.data.probe.find((x) => x.id === id);
    assert.equal(mine.ok, true);
    assert.ok(hits.length >= 1);

    const again = await srv.call('/healthz?deep=1&probe=1', { token });
    assert.equal(again.status, 429);
    assert.ok(Number(again.headers.get('retry-after')) > 0);
  } finally {
    mock.close();
    await srv.close();
  }
});
