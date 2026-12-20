import assert from 'node:assert/strict';
import test from 'node:test';
import { readHubKeys } from '../vault.mjs';
import { issueAppToken } from '../webapp-server.mjs';
import { bootServer } from './_server.mjs';

test('session tokens are signed with the dedicated hub key, never the bot token', async () => {
  const botToken = '123456:BOT_TOKEN_AGENTS_CAN_SEE';
  const srv = await bootServer({ botToken });
  try {
    const forged = issueAppToken('local-admin', botToken);
    assert.equal((await srv.call('/api/me', { token: forged })).status, 401);
    const token = await srv.login();
    assert.ok(token);
    assert.equal((await srv.call('/api/me', { token })).status, 200);
    assert.notEqual(readHubKeys(srv.hubDir).signingKey, botToken);
  } finally {
    await srv.close();
  }
});

test('?t= no longer authenticates and URL tickets are path- and purpose-scoped', async () => {
  const srv = await bootServer();
  try {
    const { writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const a = join(srv.ws, 'a.png');
    const b = join(srv.ws, 'b.png');
    writeFileSync(a, 'PNGA');
    writeFileSync(b, 'PNGB');
    const token = await srv.login();
    assert.equal((await srv.call(`/api/me?t=${encodeURIComponent(token)}`)).status, 401);
    assert.equal((await srv.call(`/api/media?p=${encodeURIComponent(a)}&t=${encodeURIComponent(token)}`)).status, 401);

    const { data } = await srv.call('/api/tickets', { method: 'POST', token, json: { purpose: 'media', paths: [a, '/etc/passwd'] } });
    assert.equal(data.tickets.length, 1, 'no ticket for a path outside the allowed roots');
    const mt = encodeURIComponent(data.tickets[0].ticket);
    const ok = await fetch(`${srv.base}/api/media?p=${encodeURIComponent(a)}&ticket=${mt}`);
    assert.equal(await ok.text(), 'PNGA');
    // Same ticket, twice (range requests), but never for another file or route.
    assert.equal((await fetch(`${srv.base}/api/media?p=${encodeURIComponent(a)}&ticket=${mt}`)).status, 200);
    assert.equal((await srv.call(`/api/media?p=${encodeURIComponent(b)}&ticket=${mt}`)).status, 401);
    assert.equal((await srv.call(`/api/me?ticket=${mt}`)).status, 401);
    assert.equal((await srv.call('/api/me', { token: data.tickets[0].ticket })).status, 401, 'a ticket is not a bearer token');
    assert.equal((await srv.call(`/api/events?ticket=${mt}`)).status, 401);

    // Event-stream tickets work exactly once.
    const ev = (await srv.call('/api/tickets', { method: 'POST', token, json: { purpose: 'events' } })).data.ticket;
    const ctrl = new AbortController();
    const stream = await fetch(`${srv.base}/api/events?ticket=${encodeURIComponent(ev)}`, { signal: ctrl.signal });
    assert.equal(stream.status, 200);
    const reader = stream.body.getReader();
    assert.match(new TextDecoder().decode((await reader.read()).value), /event: connected/);
    ctrl.abort();
    assert.equal((await srv.call(`/api/events?ticket=${encodeURIComponent(ev)}`)).status, 401);
    assert.equal((await srv.call(`/api/media?p=${encodeURIComponent(a)}&ticket=${encodeURIComponent(ev)}`)).status, 401);
  } finally {
    await srv.close();
  }
});

test('logout, sign out everywhere and blocking revoke tokens and their tickets', async () => {
  const srv = await bootServer();
  try {
    const t1 = await srv.login();
    const t2 = await srv.login();
    const media = (await srv.call('/api/tickets', { method: 'POST', token: t2, json: { purpose: 'events' } })).data.ticket;
    assert.equal((await srv.call('/api/auth/sessions', { token: t1 })).data.sessions.length, 2);
    assert.equal((await srv.call('/api/auth/logout', { method: 'POST', token: t1 })).status, 200);
    assert.equal((await srv.call('/api/me', { token: t1 })).status, 401);
    assert.equal((await srv.call('/api/auth', { method: 'POST', json: { token: t1 } })).status, 401);
    assert.equal((await srv.call('/api/me', { token: t2 })).status, 200);

    const t3 = await srv.login();
    await srv.call('/api/auth/logout-all', { method: 'POST', token: t3 });
    for (const t of [t2, t3]) assert.equal((await srv.call('/api/me', { token: t })).status, 401);
    assert.equal((await srv.call(`/api/events?ticket=${encodeURIComponent(media)}`)).status, 401, 'tickets die with the session');
  } finally {
    await srv.close();
  }
});

test('one-time login links create a session once', async () => {
  const srv = await bootServer();
  try {
    const link = srv.handle.issueLoginLink('http://127.0.0.1:8788');
    const ticket = decodeURIComponent(link.split('#login=')[1]);
    const r1 = await srv.call('/api/auth', { method: 'POST', json: { loginTicket: ticket } });
    assert.equal(r1.status, 200);
    assert.equal((await srv.call('/api/me', { token: r1.data.token })).status, 200);
    assert.equal((await srv.call('/api/auth', { method: 'POST', json: { loginTicket: ticket } })).status, 401);
    assert.equal((await srv.call('/api/me', { token: ticket })).status, 401);
  } finally {
    await srv.close();
  }
});
