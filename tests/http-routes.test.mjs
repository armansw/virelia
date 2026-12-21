// HTTP-level checks of the main routes: authentication everywhere, per-user
// isolation between an admin and a member, and fail-closed vault errors.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { bootServer } from './_server.mjs';

const PUBLIC = new Set(['/api/auth', '/api/auth/mode', '/api/auth/invite']);

test('every API route except sign-in rejects unauthenticated requests', async () => {
  const src = readFileSync(new URL('../webapp-server.mjs', import.meta.url), 'utf8');
  const routes = [...new Set([...src.matchAll(/req\.method === '([A-Z]+)' && pathname === '(\/api\/[^']+)'/g)].map((m) => `${m[1]} ${m[2]}`))];
  assert.ok(routes.length > 25, `found ${routes.length} routes`);
  const srv = await bootServer();
  try {
    for (const r of routes) {
      const [method, path] = r.split(' ');
      if (PUBLIC.has(path)) continue;
      const res = await srv.call(path, { method, json: method === 'GET' ? undefined : {} });
      assert.equal(res.status, 401, `${r} -> ${res.status}`);
      const bad = await srv.call(path, { method, token: 'forged.token', json: method === 'GET' ? undefined : {} });
      assert.equal(bad.status, 401, `${r} with a forged token -> ${bad.status}`);
    }
    // Parameterised routes too.
    for (const [method, path] of [
      ['GET', '/api/sessions/abcdef'],
      ['DELETE', '/api/sessions/abcdef'],
      ['POST', '/api/sessions/abcdef/messages'],
      ['POST', '/api/sessions/abcdef/cancel'],
      ['POST', '/api/approvals/x/approve'],
      ['PATCH', '/api/connections/conn-x'],
    ]) {
      assert.equal((await srv.call(path, { method, json: method === 'GET' ? undefined : {} })).status, 401, `${method} ${path}`);
    }
  } finally {
    await srv.close();
  }
});

test("a member can't see or touch the admin's sessions, approvals, files or admin routes", async () => {
  const srv = await bootServer();
  try {
    const admin = await srv.login();
    const { vault, auth } = srv.handle;
    const { user: member } = vault.registerOrUpdateUser({ id: 4242, first_name: 'Member' });
    vault.updateUser(member.id, { status: 'active' });
    const mtok = auth.issueSession(member.id).token;

    const s = (await srv.call('/api/sessions', { method: 'POST', token: admin, json: { title: 'admin secret' } })).data.session;
    assert.equal((await srv.call(`/api/sessions/${s.id}`, { token: mtok })).status, 404);
    assert.equal((await srv.call(`/api/sessions/${s.id}`, { method: 'DELETE', token: mtok })).status, 404);
    assert.equal((await srv.call(`/api/sessions/${s.id}/messages`, { method: 'POST', token: mtok, json: { text: 'hi' } })).status, 404);
    const list = await srv.call('/api/sessions', { token: mtok });
    assert.equal(list.data.sessions.some((x) => x.id === s.id), false);
    assert.equal((await srv.call(`/api/sessions/${s.id}`, { token: admin })).status, 200, 'still there for its owner');

    assert.equal((await srv.call('/api/admin/overview', { token: mtok })).status, 403);
    assert.equal((await srv.call('/api/admin/invites', { method: 'POST', token: mtok, json: {} })).status, 403);
    assert.equal((await srv.call('/api/admin/policy', { method: 'PUT', token: mtok, json: { policy: 'open' } })).status, 403);

    // Host shell is refused for a member without allowShell.
    const ms = (await srv.call('/api/sessions', { method: 'POST', token: mtok, json: { title: 'mine' } })).data.session;
    const sh = await srv.call(`/api/sessions/${ms.id}/messages`, { method: 'POST', token: mtok, json: { text: 'id', isShell: true } });
    assert.equal(sh.status, 403);

    // Without member isolation a member's shell would run as the hub's own OS
    // user: it can't be granted, and a grant from an older version is refused.
    const grant = await srv.call(`/api/admin/users/${member.id}`, { method: 'PATCH', token: admin, json: { allowShell: true } });
    assert.equal(grant.status, 409);
    assert.match(grant.data.error, /member isolation/);
    vault.getUser(member.id).allowShell = true;
    const legacy = await srv.call(`/api/sessions/${ms.id}/messages`, { method: 'POST', token: mtok, json: { text: 'id', isShell: true } });
    assert.equal(legacy.status, 403);
    assert.match(legacy.data.error, /member isolation/);

    // Media tickets only for the member's own roots.
    const adminFile = join(srv.ws, 'private.png');
    writeFileSync(adminFile, 'x');
    const t = await srv.call('/api/tickets', { method: 'POST', token: mtok, json: { purpose: 'media', paths: [adminFile] } });
    assert.equal((t.data.tickets || []).length, 0);
  } finally {
    await srv.close();
  }
});

test('a profile that cannot be decrypted fails closed over HTTP and is never rewritten', async () => {
  const srv = await bootServer();
  try {
    const token = await srv.login();
    assert.equal((await srv.call('/api/connections', { token })).status, 200);
    const file = join(srv.hubDir, 'users', 'local-admin', 'profile.enc.json');
    const damaged = readFileSync(file, 'utf8').replace(/"data":"[A-Za-z0-9+/]{4}/, '"data":"AAAA');
    writeFileSync(file, damaged);
    const log = console.error;
    console.error = () => {};
    let r;
    try {
      r = await srv.call('/api/connections', { token });
      const w = await srv.call('/api/connections', { method: 'POST', token, json: { label: 'x', apiKey: 'y', baseUrl: 'https://api.example.com/v1' } });
      assert.equal(w.status, 503);
    } finally {
      console.error = log;
    }
    assert.equal(r.status, 503);
    assert.equal(r.data.code, 'VAULT_LOCKED');
    assert.equal(readFileSync(file, 'utf8'), damaged, 'file untouched');
  } finally {
    await srv.close();
  }
});
