import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createRateLimiter } from '../auth.mjs';
import { createVaultManager } from '../vault.mjs';
import { bootServer } from './_server.mjs';

function rawPost(base, path, { headers = {}, chunks = [] } = {}) {
  return new Promise((resolve) => {
    const u = new URL(base + path);
    const req = request({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', (err) => resolve({ status: 0, error: err.code }));
    for (const c of chunks) req.write(c);
    req.end();
  });
}

function initData(botToken, id) {
  const authDate = String(Math.floor(Date.now() / 1000));
  const user = JSON.stringify({ id, first_name: 'Guesser' });
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
  const hash = createHmac('sha256', secret).update(`auth_date=${authDate}\nuser=${user}`).digest('hex');
  return new URLSearchParams({ auth_date: authDate, user, hash }).toString();
}

test('oversized pre-auth bodies are rejected before they are buffered', async () => {
  const srv = await bootServer();
  try {
    const big = 'x'.repeat(200 * 1024);
    const declared = await rawPost(srv.base, '/api/auth', {
      headers: { 'Content-Type': 'application/json', 'Content-Length': String(big.length + 15) },
      chunks: [`{"password":"${big}"}`],
    });
    assert.ok([413, 0].includes(declared.status), `got ${declared.status}`); // 0 = connection closed by the server
    const chunked = await rawPost(srv.base, '/api/auth', {
      headers: { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' },
      chunks: ['{"password":"', big, '"}'],
    });
    assert.ok([413, 0].includes(chunked.status), `got ${chunked.status}`);
    // The server is still healthy and a normal sign-in works.
    assert.ok(await srv.login());
  } finally {
    await srv.close();
  }
});

test('passphrase guessing is throttled per client address (X-Forwarded-For from the local proxy)', async () => {
  const srv = await bootServer();
  try {
    const attacker = { 'X-Forwarded-For': '198.51.100.7' };
    for (let i = 0; i < 5; i++) {
      const r = await srv.call('/api/auth', { method: 'POST', headers: attacker, json: { password: `guess-${i}` } });
      assert.equal(r.status, 401);
    }
    const locked = await srv.call('/api/auth', { method: 'POST', headers: attacker, json: { password: 'correct horse battery' } });
    assert.equal(locked.status, 429);
    assert.ok(Number(locked.headers.get('retry-after')) >= 1);
    // The owner on another address is unaffected.
    const owner = await srv.call('/api/auth', { method: 'POST', headers: { 'X-Forwarded-For': '203.0.113.20' }, json: { password: 'correct horse battery' } });
    assert.equal(owner.status, 200);
  } finally {
    await srv.close();
  }
});

test('invite codes are 128-bit, guesses are throttled, and older short codes still work until expiry', async () => {
  const botToken = '123456:TEST_TOKEN';
  const srv = await bootServer({ botToken, allowedUserId: '1' });
  try {
    const inv = srv.handle.vault.createInvite({});
    assert.match(inv.code, /^[0-9A-F]{32}$/);
    const h = { 'X-Forwarded-For': '198.51.100.9' };
    for (let i = 0; i < 5; i++) {
      const r = await srv.call('/api/auth', { method: 'POST', headers: h, json: { initData: initData(botToken, 777), inviteCode: `BAD${i}` } });
      assert.equal(r.status, 403);
    }
    const r = await srv.call('/api/auth', { method: 'POST', headers: { 'X-Forwarded-For': '198.51.100.10' }, json: { initData: initData(botToken, 777), inviteCode: inv.code } });
    assert.equal(r.status, 429, 'same Telegram account is throttled from a new address');
  } finally {
    await srv.close();
  }

  const dir = mkdtempSync(join(tmpdir(), 'virelia-inv-'));
  try {
    writeFileSync(join(dir, 'users.json'), JSON.stringify({ policy: 'invite', users: {}, invites: [{ code: 'A1B2C3D4', maxUses: 5, uses: 0, createdAt: Date.now(), expiresAt: Date.now() + 3600_000 }] }));
    const vm = createVaultManager({ hubDir: dir, adminUserId: '1' });
    assert.equal(vm.registerOrUpdateUser({ id: 5, first_name: 'Old' }, { inviteCode: 'a1b2c3d4' }).user.status, 'active');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rate limiter backs off exponentially and a global cap can be bypassed only by exempt checks', (t) => {
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const rl = createRateLimiter({ freeAttempts: 2, baseDelayMs: 1000, globalMaxFailures: 5 });
  rl.fail('a');
  assert.equal(rl.check('a').ok, true);
  rl.fail('a');
  assert.equal(rl.check('a').retryAfterSec, 1);
  rl.fail('a');
  assert.equal(rl.check('a').retryAfterSec, 2);
  now += 2000;
  assert.equal(rl.check('a').ok, true);
  rl.fail('b');
  rl.fail('c');
  assert.equal(rl.check('z').ok, false, 'global cap reached');
  assert.equal(rl.check('z', { global: false }).ok, true);
  rl.succeed('a');
  assert.equal(rl.check('a', { global: false }).ok, true);
});
