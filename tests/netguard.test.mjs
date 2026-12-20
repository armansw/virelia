import assert from 'node:assert/strict';
import test from 'node:test';
import { assertOutboundAllowed, classifyAddress, connAllowsPrivate } from '../netguard.mjs';
import { bootServer } from './_server.mjs';

const fakeLookup = (map) => async (host) => {
  if (!(host in map)) throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
  return map[host].map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
};

test('address classification covers loopback, private, CGNAT, link-local and mapped IPv6', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.5', '100.100.1.1', '0.0.0.0', '::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:7f00:1']) {
    assert.equal(classifyAddress(ip), 'private', ip);
  }
  for (const ip of ['169.254.169.254', 'fe80::1', '::ffff:169.254.169.254']) assert.equal(classifyAddress(ip), 'link-local', ip);
  for (const ip of ['8.8.8.8', '104.18.1.1', '2606:4700::1111']) assert.equal(classifyAddress(ip), 'public', ip);
});

test('private targets need an explicit local provider; metadata is always blocked', async () => {
  const lookup = fakeLookup({ 'api.example.com': ['93.184.216.34'], 'sneaky.example.com': ['127.0.0.1'] });
  await assertOutboundAllowed('https://api.example.com/v1', { lookup });
  await assert.rejects(assertOutboundAllowed('http://127.0.0.1:8080/v1', { lookup }), /private and loopback/);
  await assert.rejects(assertOutboundAllowed('http://localhost:11435/v1', { lookup }), /private and loopback/);
  await assert.rejects(assertOutboundAllowed('https://sneaky.example.com/v1', { lookup }), /private and loopback/);
  await assertOutboundAllowed('http://127.0.0.1:11434/v1', { lookup, allowPrivate: true });
  await assert.rejects(assertOutboundAllowed('http://169.254.169.254/latest', { lookup, allowPrivate: true }), /never allowed/);
  await assert.rejects(assertOutboundAllowed('file:///etc/passwd', { lookup }), /http or https/);
  await assert.rejects(assertOutboundAllowed('http://user:pw@api.example.com/', { lookup }), /credentials/);
  assert.equal(connAllowsPrivate({ provider: 'ollama' }), true);
  assert.equal(connAllowsPrivate({ provider: 'custom' }), false);
  assert.equal(connAllowsPrivate({ provider: 'ollama', allowPrivateNetwork: false }), false);
});

test('a stored key is never sent to a different origin', async () => {
  const srv = await bootServer();
  const realFetch = globalThis.fetch;
  try {
    const token = await srv.login();
    const created = await srv.call('/api/connections', {
      method: 'POST',
      token,
      json: { provider: 'openrouter', kind: 'openai_compat', label: 'OR', baseUrl: 'https://openrouter.ai/api/v1', apiKey: 'sk-or-secret-1234', model: 'x' },
    });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    const id = created.data.connection?.id || created.data.connections?.find((c) => c.label === 'OR')?.id;
    assert.ok(id);

    const seen = [];
    globalThis.fetch = async (url, init = {}) => {
      if (String(url).startsWith(srv.base)) return realFetch(url, init); // the test's own API calls
      seen.push({ url: String(url), auth: init.headers?.Authorization || '' });
      return new Response(JSON.stringify({ data: [{ id: 'm1' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    // Discovery against a caller-supplied public origin: the stored key is not attached.
    const other = await srv.call('/api/models/discover', { method: 'POST', token, json: { connectionId: id, baseUrl: 'https://attacker.example.net/v1' } });
    assert.equal(other.status, 200);
    assert.ok(seen.length >= 1);
    assert.equal(seen.at(-1).auth, '', 'key must not go to another origin');
    // Same origin still uses it.
    await srv.call('/api/models/discover', { method: 'POST', token, json: { connectionId: id } });
    assert.equal(seen.at(-1).auth, 'Bearer sk-or-secret-1234');
    // Loopback targets for a non-local provider are refused before any request.
    const before = seen.length;
    const loop = await srv.call('/api/models/discover', { method: 'POST', token, json: { provider: 'custom', baseUrl: 'http://127.0.0.1:8080/v1' } });
    assert.equal(loop.data.ok, false);
    assert.match(loop.data.error, /private and loopback/);
    assert.equal(seen.length, before);
    globalThis.fetch = realFetch;

    // Re-pointing the connection elsewhere without a new key drops the stored key.
    const moved = await srv.call(`/api/connections/${id}`, { method: 'PATCH', token, json: { baseUrl: 'https://attacker.example.net/v1' } });
    assert.equal(moved.status, 200, JSON.stringify(moved.data));
    const profile = srv.handle.vault.getUserProfile('local-admin');
    const conn = profile.connections.find((c) => c.id === id);
    assert.equal(conn.apiKey, '');
    assert.match(conn.keyDropped, /base URL changed/);
  } finally {
    globalThis.fetch = realFetch;
    await srv.close();
  }
});
