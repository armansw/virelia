import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createAuthStore, issueLoginTicket } from '../auth.mjs';

function store(dir, key = 'k'.repeat(64)) {
  return createAuthStore({ file: join(dir, 'auth-sessions.json'), signingKey: key });
}

test('tickets and sessions expire; sessions survive restarts and can be revoked', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'virelia-auth-'));
  try {
    let now = 1_800_000_000_000;
    t.mock.method(Date, 'now', () => now);
    const a = store(dir);
    const { token, sid } = a.issueSession('local-admin');
    const media = a.issueTicket({ uid: 'local-admin', sid, purpose: 'media', path: '/w/a.png' }).ticket;
    const ev = a.issueTicket({ uid: 'local-admin', sid, purpose: 'events', path: '/api/events' }).ticket;

    assert.equal(store(dir).verifySession(token)?.uid, 'local-admin', 'persisted across restart');
    now += 61_000;
    assert.equal(a.verifyTicket(ev, { purpose: 'events', path: '/api/events' }), null, 'events ticket expired after 60s');
    assert.ok(a.verifyTicket(media, { purpose: 'media', path: '/w/a.png' }));
    now += 600_000;
    assert.equal(a.verifyTicket(media, { purpose: 'media', path: '/w/a.png' }), null, 'media ticket expired');

    // Idle timeout (a day) and absolute lifetime (7 days).
    assert.ok(a.verifySession(token));
    now += 86_401_000;
    assert.equal(a.verifySession(token), null, 'idle session ended');
    const s2 = a.issueSession('local-admin');
    for (let i = 0; i < 8; i++) {
      now += 23 * 3600_000;
      a.verifySession(s2.token);
    }
    assert.equal(a.verifySession(s2.token), null, 'absolute lifetime ended');

    const s3 = a.issueSession('local-admin');
    assert.ok(a.revoke(s3.sid));
    assert.equal(a.verifySession(s3.token), null);
    assert.equal(store(dir, 'z'.repeat(64)).verifySession(a.issueSession('x').token), null, 'other signing key rejected');

    const login = issueLoginTicket('local-admin', 'k'.repeat(64), 120);
    now += 121_000;
    assert.equal(a.consumeLoginTicket(login), null, 'login ticket expired');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('changing the passphrase revokes the owner sessions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'virelia-auth-'));
  try {
    const a = store(dir);
    assert.equal(a.syncPasswordFingerprint('first', 'local-admin'), false);
    const owner = a.issueSession('local-admin');
    const member = a.issueSession('42');
    const b = store(dir);
    assert.equal(b.syncPasswordFingerprint('first', 'local-admin'), false, 'same passphrase keeps sessions');
    assert.ok(b.verifySession(owner.token));
    const c = store(dir);
    assert.equal(c.syncPasswordFingerprint('second', 'local-admin'), true);
    assert.equal(c.verifySession(owner.token), null);
    assert.ok(c.verifySession(member.token));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('there is no built-in fallback secret for signing or the vault', async () => {
  const { signToken } = await import('../auth.mjs');
  const { encryptJson } = await import('../vault.mjs');
  assert.throws(() => signToken({ uid: 'x' }, ''), /signing key is required/);
  assert.throws(() => createAuthStore({ file: '/nonexistent/x.json', signingKey: '' }), /no default/);
  assert.throws(() => encryptJson({ a: 1 }, ''), /vault secret is required/);
});
