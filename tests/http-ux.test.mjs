// Batch E: health, provider health panel, notifications (Web Push devices,
// settings), approvals that survive restarts, interrupted turns.
import assert from 'node:assert/strict';
import { createECDH, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { bootServer } from './_server.mjs';
import { HUB_KEYS_FILE } from '../vault.mjs';
import { b64u, fromB64u } from '../webpush.mjs';

function browserSub(id = 'dev1') {
  const ua = createECDH('prime256v1');
  ua.generateKeys();
  return { endpoint: `https://fcm.googleapis.com/fcm/send/${id}`, keys: { p256dh: b64u(ua.getPublicKey()), auth: b64u(randomBytes(16)) } };
}

test('/healthz is public and minimal: ok and version only', async () => {
  const srv = await bootServer();
  try {
    const r = await srv.call('/healthz');
    assert.equal(r.status, 200);
    assert.deepEqual(Object.keys(r.data).sort(), ['ok', 'version']);
    assert.equal(r.data.ok, true);
  } finally {
    await srv.close();
  }
});

test('provider health panel: per connection status, breaker, last error, latency, today', async () => {
  const srv = await bootServer();
  try {
    const token = await srv.login();
    assert.equal((await srv.call('/api/providers/health')).status, 401);
    const c = await srv.call('/api/connections', {
      method: 'POST',
      token,
      json: { kind: 'openai_compat', provider: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1', apiKey: 'sk-test-key-123456', enabled: true },
    });
    assert.equal(c.status, 201);
    const r = await srv.call('/api/providers/health', { token });
    assert.equal(r.status, 200);
    const row = r.data.connections.find((x) => x.id === c.data.connection.id);
    assert.ok(row);
    for (const k of ['status', 'breaker', 'lastErrorKind', 'latencyMs', 'today']) assert.ok(k in row, k);
    assert.equal(row.breaker.state, 'closed');
    assert.deepEqual(Object.keys(row.today).sort(), ['calls', 'errorKinds', 'errors', 'tokensIn', 'tokensOut', 'usd']);
    assert.doesNotMatch(JSON.stringify(r.data), /sk-test-key/);
  } finally {
    await srv.close();
  }
});

test('notifications: VAPID keys kept with the hub keys, devices per user, revocable, test push', async () => {
  const pushes = [];
  const srv = await bootServer({
    pushFetch: async (url, init) => {
      pushes.push({ url, headers: init.headers });
      return new Response(null, { status: 201 });
    },
  });
  try {
    const token = await srv.login();
    const keysBefore = JSON.parse(readFileSync(join(srv.hubDir, HUB_KEYS_FILE), 'utf8'));
    const g = await srv.call('/api/notifications', { token });
    assert.equal(g.status, 200);
    assert.equal(fromB64u(g.data.vapidPublicKey).length, 65);
    assert.deepEqual(g.data.settings, { done: true, failed: true, approval: true, minDoneSec: 15 });
    const keysAfter = JSON.parse(readFileSync(join(srv.hubDir, HUB_KEYS_FILE), 'utf8'));
    assert.equal(keysAfter.vaultKey, keysBefore.vaultKey);
    assert.equal(keysAfter.signingKey, keysBefore.signingKey);
    assert.equal(keysAfter.vapid.publicKey, g.data.vapidPublicKey);
    // Same key on the next read.
    assert.equal((await srv.call('/api/notifications', { token })).data.vapidPublicKey, g.data.vapidPublicKey);

    // Only browser push services; nothing internal.
    const bad = await srv.call('/api/notifications/subscribe', { method: 'POST', token, json: { subscription: { ...browserSub(), endpoint: 'https://127.0.0.1:8080/x' } } });
    assert.equal(bad.status, 400);
    const s1 = await srv.call('/api/notifications/subscribe', { method: 'POST', token, json: { subscription: browserSub('one'), label: 'Chrome on Android' } });
    assert.equal(s1.status, 201);
    await srv.call('/api/notifications/subscribe', { method: 'POST', token, json: { subscription: browserSub('two'), label: 'Firefox' } });
    const list = (await srv.call('/api/notifications', { token })).data.devices;
    assert.equal(list.length, 2);
    assert.deepEqual(Object.keys(list[0]).sort(), ['createdAt', 'id', 'label', 'lastOkAt', 'service']);
    assert.doesNotMatch(JSON.stringify(list), /p256dh|auth|fcm\/send/);

    const t = await srv.call('/api/notifications/test', { method: 'POST', token });
    assert.equal(t.data.sent, 2);
    assert.equal(pushes.length, 2);
    assert.match(pushes[0].headers.Authorization, /^vapid t=/);

    const un = await srv.call('/api/notifications/unsubscribe', { method: 'POST', token, json: { id: s1.data.device.id } });
    assert.equal(un.data.removed, true);
    assert.equal(un.data.devices.length, 1);

    const put = await srv.call('/api/orchestrator', { method: 'PUT', token, json: { notify: { done: false, minDoneSec: 60 } } });
    assert.deepEqual(put.data.orchestrator.notify, { done: false, failed: true, approval: true, minDoneSec: 60 });
  } finally {
    await srv.close();
  }
});

test('pending approvals survive a restart, then expire with a notice', async () => {
  const first = await bootServer({ isDangerousCommand: () => true });
  const hubDir = first.hubDir;
  let sessionId;
  try {
    const token = await first.login();
    sessionId = (await first.call('/api/sessions', { method: 'POST', token, json: { title: 'Cleanup' } })).data.session.id;
    const r = await first.call(`/api/sessions/${sessionId}/messages`, { method: 'POST', token, json: { text: 'rm -rf build', isShell: true } });
    assert.equal(r.status, 202);
    assert.equal((await first.call('/api/approvals', { token })).data.approvals.length, 1);
  } finally {
    await first.close({ keep: true });
  }
  // New process: empty in-memory map, same data directory.
  const second = await bootServer({ hubDir, isDangerousCommand: () => true });
  try {
    const token = await second.login();
    const list = (await second.call('/api/approvals', { token })).data.approvals;
    assert.equal(list.length, 1);
    assert.equal(list[0].cmd, 'rm -rf build');
    assert.equal(list[0].restored, true);
    assert.equal(list[0].sessionTitle, 'Cleanup');
    assert.ok(list[0].expiresAt > Date.now());

    // Past the TTL: removed, the message says so, nothing ran.
    second.handle.sweepApprovals(Date.now() + 25 * 3600_000);
    assert.equal((await second.call('/api/approvals', { token })).data.approvals.length, 0);
    const s = (await second.call(`/api/sessions/${sessionId}`, { token })).data.session;
    const msg = s.messages.at(-1);
    assert.equal(msg.blocks[0].status, 'expired');
    assert.equal(msg.status, 'cancelled');
    assert.match(msg.text, /expired/);
  } finally {
    await second.close({ keep: true });
  }
  // And it stays gone after another restart.
  const third = await bootServer({ hubDir });
  try {
    const token = await third.login();
    assert.equal((await third.call('/api/approvals', { token })).data.approvals.length, 0);
  } finally {
    await third.close();
  }
});

test('a turn cut off by a restart becomes a typed "interrupted" error with its partial text', async () => {
  const srv0 = await bootServer();
  const hubDir = srv0.hubDir;
  await srv0.close({ keep: true });
  const now = new Date().toISOString();
  const dir = join(hubDir, 'users', 'local-admin');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'sessions.json'),
    JSON.stringify({
      sessions: [
        {
          id: 'abc123def456',
          kind: 'chat',
          title: 'Long one',
          mode: 'auto',
          cwd: hubDir,
          serverId: 'local',
          createdAt: now,
          updatedAt: now,
          messages: [
            { id: 'u1', role: 'user', text: 'Write a lot', createdAt: now },
            { id: 'a1', role: 'assistant', text: 'tick 0 tick 1 tick 2', status: 'running', checkpoint: { count: 3, at: now, elapsedSec: '7.5' }, createdAt: now },
          ],
        },
      ],
    }),
  );
  const srv = await bootServer({ hubDir });
  try {
    const token = await srv.login();
    const s = (await srv.call('/api/sessions/abc123def456', { token })).data.session;
    const m = s.messages.at(-1);
    assert.equal(m.status, 'error');
    assert.equal(m.errorKind, 'interrupted');
    assert.equal(m.text, 'tick 0 tick 1 tick 2');
    assert.match(m.error, /restarted.*checkpoint #3/);
  } finally {
    await srv.close();
  }
});
