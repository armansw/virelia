// Update endpoints: authentication, admin-only actions, the cross-site guard,
// passphrase re-authentication with backoff, and the server picking the
// target itself. GitHub is a mocked fetch.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createRateLimiter } from '../auth.mjs';
import { bootServer } from './_server.mjs';
import { fakeGitHub } from './_github.mjs';

const appDir = mkdtempSync(join(tmpdir(), 'virelia-app-'));
writeFileSync(join(appDir, 'package.json'), JSON.stringify({ version: '1.0.0' }));
test.after(() => rmSync(appDir, { recursive: true, force: true }));

const PASS = 'correct horse battery';

async function boot(extra = {}) {
  const gh = fakeGitHub({ tag: 'v1.1.0' });
  const srv = await bootServer({ updateAppDir: appDir, updateFetch: gh.fetchImpl, rateLimiter: createRateLimiter({ freeAttempts: 3 }), ...extra });
  const admin = await srv.login();
  const member = (await srv.call('/api/admin/sandbox-token', { method: 'POST', token: admin })).data.token;
  return { srv, admin, member, gh };
}

test('version and status need a session; members see no install details', async () => {
  const { srv, admin, member } = await boot();
  try {
    assert.equal((await srv.call('/api/version')).status, 401);
    assert.equal((await srv.call('/api/update')).status, 401);
    const v = await srv.call('/api/version', { token: admin });
    assert.deepEqual(v.data, { version: '1.0.0', installType: 'copy' });
    assert.deepEqual((await srv.call('/api/version', { token: member })).data, { version: '1.0.0' });
    const s = await srv.call('/api/update', { token: member });
    assert.equal(s.status, 200);
    assert.equal(s.data.current, '1.0.0');
    for (const k of ['available', 'instructions', 'installType', 'canInstall', 'lastResult']) assert.equal(s.data[k], undefined, k);
  } finally {
    await srv.close();
  }
});

test('members cannot check, configure or install', async () => {
  const { srv, member } = await boot();
  try {
    for (const [method, path] of [['POST', '/api/update/check'], ['PUT', '/api/update/settings'], ['POST', '/api/update/install']]) {
      const r = await srv.call(path, { method, token: member, json: { password: PASS, enabled: false } });
      assert.equal(r.status, 403, path);
    }
  } finally {
    await srv.close();
  }
});

test('cross-site guard: JSON only, no foreign Origin or cross-site fetch', async () => {
  const { srv, admin } = await boot();
  try {
    const form = await srv.call('/api/update/install', { method: 'POST', token: admin, body: `password=${PASS}`, headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
    assert.equal(form.status, 403);
    const evil = await srv.call('/api/update/install', { method: 'POST', token: admin, json: { password: PASS }, headers: { Origin: 'https://evil.example' } });
    assert.equal(evil.status, 403);
    assert.match(evil.data.error, /Cross-site/);
    const nullOrigin = await srv.call('/api/update/settings', { method: 'PUT', token: admin, json: { enabled: false }, headers: { Origin: 'null' } });
    assert.equal(nullOrigin.status, 403);
    const site = await srv.call('/api/update/dismiss', { method: 'POST', token: admin, json: { target: 'server', action: 'clear' }, headers: { 'Sec-Fetch-Site': 'cross-site' } });
    assert.equal(site.status, 403);
    const same = await srv.call('/api/update/settings', { method: 'PUT', token: admin, json: { enabled: false }, headers: { Origin: srv.base, 'Sec-Fetch-Site': 'same-origin' } });
    assert.equal(same.status, 200);
    assert.equal(same.data.settings.enabled, false);
  } finally {
    await srv.close();
  }
});

test('install needs the passphrase, backs off, and the server picks the target', async () => {
  const { srv, admin, gh } = await boot();
  try {
    const none = await srv.call('/api/update/install', { method: 'POST', token: admin, json: {} });
    assert.equal(none.status, 403);
    assert.equal(none.data.needsReauth, true);
    // Correct passphrase, but nothing fetched yet.
    const early = await srv.call('/api/update/install', { method: 'POST', token: admin, json: { password: PASS } });
    assert.equal(early.status, 409);

    const chk = await srv.call('/api/update/check', { method: 'POST', token: admin, json: {} });
    assert.equal(chk.status, 200);
    assert.equal(chk.data.latest.version, '1.1.0');
    assert.equal(chk.data.available, true);
    assert.ok(gh.calls.every((c) => c.url.startsWith('https://api.github.com/repos/armansw/virelia/')));
    assert.equal((await srv.call('/api/update/check', { method: 'POST', token: admin, json: {} })).status, 429, 'manual checks are rate-limited');

    // A client-supplied tag or URL is ignored: the refusal names the release the server fetched.
    const r = await srv.call('/api/update/install', {
      method: 'POST',
      token: admin,
      json: { password: PASS, tag: 'v9.9.9', ref: 'evil', url: 'https://evil.example/x.tgz' },
    });
    assert.equal(r.status, 409);
    assert.ok(r.data.instructions.some((l) => l.includes('git checkout v1.1.0')));
    assert.ok(!JSON.stringify(r.data).includes('9.9.9'));

    for (let i = 0; i < 3; i++) {
      assert.equal((await srv.call('/api/update/install', { method: 'POST', token: admin, json: { password: 'wrong' } })).status, 403);
    }
    const locked = await srv.call('/api/update/install', { method: 'POST', token: admin, json: { password: PASS } });
    assert.equal(locked.status, 429);
  } finally {
    await srv.close();
  }
});

test('snooze and skip are stored per user and survive a restart', async () => {
  const { srv, admin, member } = await boot();
  const hubDir = srv.hubDir;
  try {
    await srv.call('/api/update/check', { method: 'POST', token: admin, json: {} });
    const bad = await srv.call('/api/update/dismiss', { method: 'POST', token: admin, json: { target: 'server', action: 'skip', version: '2.0.0' } });
    assert.equal(bad.status, 400);
    const skip = await srv.call('/api/update/dismiss', { method: 'POST', token: admin, json: { target: 'server', action: 'skip', version: '1.1.0' } });
    assert.equal(skip.data.dismissals.server.skip, '1.1.0');
    const snooze = await srv.call('/api/update/dismiss', { method: 'POST', token: member, json: { target: 'desktop', action: 'snooze', version: '1.1.0' } });
    assert.ok(snooze.data.dismissals.desktop.snoozeUntil > Date.now());
  } finally {
    await srv.close({ keep: true });
  }
  const again = await bootServer({ hubDir, updateAppDir: appDir });
  try {
    const admin2 = await again.login();
    const s = await again.call('/api/update', { token: admin2 });
    assert.equal(s.data.dismissals.server.skip, '1.1.0');
    assert.equal(s.data.dismissals.desktop.snoozeUntil, 0);
    assert.equal(s.data.latest.version, '1.1.0');
  } finally {
    await again.close();
  }
});
