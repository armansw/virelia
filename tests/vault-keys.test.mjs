import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  createVaultManager,
  encryptJson,
  encryptWithKey,
  HUB_KEYS_FILE,
  loadOrCreateHubKeys,
  readHubKeys,
} from '../vault.mjs';

function tempHub() {
  return mkdtempSync(join(tmpdir(), 'virelia-vault-'));
}

function legacyProfile() {
  return {
    connections: [
      { id: 'conn-1', kind: 'openai_compat', provider: 'openrouter', label: 'Mine', apiKey: 'sk-or-keep-me', enabled: true },
    ],
    orchestrator: { plannerId: 'conn-1', workerIds: ['conn-1'], pipelineIds: [], fallbackIds: [] },
    servers: [{ id: 'srv-a', type: 'ssh', host: '203.0.113.5', username: 'ubuntu', privateKey: 'PRIVATE-KEY-DATA' }],
  };
}

function writeProfile(hub, uid, content) {
  mkdirSync(join(hub, 'users', uid), { recursive: true });
  const file = join(hub, 'users', uid, 'profile.enc.json');
  writeFileSync(file, content);
  return file;
}

test('hub keys are random, 0600, and a corrupt keys file is never regenerated', () => {
  const hub = tempHub();
  try {
    const a = loadOrCreateHubKeys(hub);
    assert.equal(a.created, true);
    assert.equal(a.vaultKey.length, 32);
    assert.match(a.signingKey, /^[0-9a-f]{64}$/);
    assert.equal(statSync(join(hub, HUB_KEYS_FILE)).mode & 0o777, 0o600);
    const b = loadOrCreateHubKeys(hub);
    assert.equal(b.created, false);
    assert.equal(b.signingKey, a.signingKey);
    assert.notEqual(a.signingKey, a.vaultKey.toString('hex'));

    writeFileSync(join(hub, HUB_KEYS_FILE), '{"vaultKey": "trunc');
    assert.throws(() => loadOrCreateHubKeys(hub), /Refusing to continue/);
    assert.equal(readFileSync(join(hub, HUB_KEYS_FILE), 'utf8'), '{"vaultKey": "trunc');
  } finally {
    rmSync(hub, { recursive: true, force: true });
  }
});

test('v1 profiles encrypted with the old bot token / standalone secret migrate without data loss', () => {
  const hub = tempHub();
  try {
    const oldSecret = '123456:OLD_BOT_TOKEN';
    const file = writeProfile(hub, '100', encryptJson(legacyProfile(), oldSecret));
    const vm = createVaultManager({ hubDir: hub, adminUserId: '100', legacySecrets: ['unrelated', oldSecret] });

    const summary = vm.migrateAllProfiles();
    assert.equal(summary.migrated, 1);
    assert.deepEqual(summary.locked, []);
    const stored = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(stored.v, 2);
    assert.ok(readdirSync(join(hub, 'users', '100')).some((n) => n.includes('.bak-v1-')), 'v1 backup kept');

    // A fresh manager with no legacy secrets reads the migrated data.
    const vm2 = createVaultManager({ hubDir: hub, adminUserId: '100' });
    const prof = vm2.getUserProfile('100');
    assert.equal(prof.connections.find((c) => c.id === 'conn-1').apiKey, 'sk-or-keep-me');
    assert.equal(prof.servers[0].privateKey, 'PRIVATE-KEY-DATA');
  } finally {
    rmSync(hub, { recursive: true, force: true });
  }
});

test('a profile that cannot be decrypted is never overwritten and the error is surfaced', () => {
  const hub = tempHub();
  try {
    const foreignKey = Buffer.alloc(32, 7);
    const v2File = writeProfile(hub, '100', encryptWithKey(legacyProfile(), foreignKey));
    const v1File = writeProfile(hub, '200', encryptJson(legacyProfile(), 'rotated-away-secret'));
    const truncFile = writeProfile(hub, '300', '{"v":2,"iv":"abc');
    const before = [v2File, v1File, truncFile].map((f) => readFileSync(f, 'utf8'));

    const vm = createVaultManager({ hubDir: hub, adminUserId: '100', legacySecrets: ['new-bot-token'] });
    const summary = vm.migrateAllProfiles();
    assert.equal(summary.locked.length, 3);

    assert.throws(() => vm.getUserProfile('100'), (err) => err.code === 'VAULT_LOCKED' && err.status === 503);
    assert.throws(() => vm.getUserProfile('200'), /previous key/);
    assert.throws(() => vm.getUserProfile('300'), /unreadable or truncated/);
    assert.throws(() => vm.upsertConnection('100', { label: 'x', apiKey: 'y' }), /could not be opened/);
    assert.throws(() => vm.saveUserProfile('200', { connections: [], orchestrator: {}, servers: [] }), /could not be opened/);
    assert.equal(vm.profileStatus('100').ok, false);

    assert.deepEqual([v2File, v1File, truncFile].map((f) => readFileSync(f, 'utf8')), before, 'files untouched');

    // Supplying the old secret later (recovery path) migrates the v1 profile intact.
    process.env.VIRELIA_LEGACY_VAULT_SECRETS = 'rotated-away-secret';
    try {
      const vm2 = createVaultManager({ hubDir: hub, adminUserId: '100' });
      assert.equal(vm2.getUserProfile('200').connections[0].apiKey, 'sk-or-keep-me');
    } finally {
      delete process.env.VIRELIA_LEGACY_VAULT_SECRETS;
    }
  } finally {
    rmSync(hub, { recursive: true, force: true });
  }
});

test('every re-save keeps a timestamped backup (bounded) of the previous file', () => {
  const hub = tempHub();
  try {
    const vm = createVaultManager({ hubDir: hub, adminUserId: '100' });
    vm.getUserProfile('100');
    for (let i = 0; i < 8; i++) vm.updateOrchestrator('100', { systemPrompt: `v${i}` });
    const backups = readdirSync(join(hub, 'users', '100')).filter((n) => n.includes('.bak-save-'));
    assert.equal(backups.length, 5);
    assert.equal(vm.getUserProfile('100').orchestrator.systemPrompt, 'v7');
    assert.ok(readHubKeys(hub));
  } finally {
    rmSync(hub, { recursive: true, force: true });
  }
});

test('profiles are decrypted once and served from a cache that follows file changes', async () => {
  const hub = tempHub();
  try {
    const vault = createVaultManager({ hubDir: hub, adminUserId: '1' });
    const p = vault.getUserProfile('1');
    p.connections[0].label = 'Changed in memory';
    // Callers get copies: mutating one doesn't leak into the cache.
    assert.notEqual(vault.getUserProfile('1').connections[0].label, 'Changed in memory');
    vault.saveUserProfile('1', p);
    assert.equal(vault.getUserProfile('1').connections[0].label, 'Changed in memory');

    // A locked legacy file is reported repeatedly without re-deriving keys each
    // time. Checked by identity, not by timing: a cache hit rethrows the very
    // error object the first (expensive, scrypt-per-candidate) attempt built,
    // while a miss would build a new one. Timing comparisons flaked under a CPU cap.
    const file = writeProfile(hub, '300', encryptJson(legacyProfile(), 'unknown-secret'));
    let first;
    try {
      vault.getUserProfile('300');
    } catch (err) {
      first = err;
    }
    assert.match(String(first?.message), /could not be opened/);
    for (let i = 0; i < 5; i++) {
      assert.throws(() => vault.getUserProfile('300'), (err) => err === first, 'cached failure must be served from the cache');
    }
    // The cache follows the file: rewriting it is a miss (a new error object).
    // (Longer content, so the size differs even if the mtime does not.)
    writeFileSync(file, encryptJson({ ...legacyProfile(), note: 'x'.repeat(64) }, 'another-unknown-secret'));
    assert.throws(() => vault.getUserProfile('300'), (err) => err !== first && /could not be opened/.test(err.message));
    assert.ok(readFileSync(file, 'utf8').includes('"v":1'));
  } finally {
    rmSync(hub, { recursive: true, force: true });
  }
});
