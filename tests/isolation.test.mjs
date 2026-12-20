import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildAgentEnv, buildSshArgs, envForCliHome, execOnServer, isValidSshName } from '../agents.mjs';
import { createVaultManager } from '../vault.mjs';

const HUB_ENV = {
  PATH: '/usr/bin',
  HOME: '/root',
  LANG: 'C.UTF-8',
  LC_ALL: 'C.UTF-8',
  TELEGRAM_BOT_TOKEN: '123:SECRET',
  HUB_VAULT_SECRET: 'vault-secret',
  VIRELIA_ADMIN_PASSWORD: 'pw',
  VIRELIA_LEGACY_VAULT_SECRETS: 'old',
  AGY_BRIDGE_TOKEN: 'bridge',
  AGENT_HUB_DIR: '/opt/agent-hub',
  SSH_AUTH_SOCK: '/tmp/agent.sock',
  ANTHROPIC_API_KEY: 'sk-ant-owner',
  CLAUDE_CODE_USE_BEDROCK: '1',
};

test('agents get an env allowlist: hub secrets never reach any agent; owner keys never reach members', () => {
  const owner = buildAgentEnv(HUB_ENV, { owner: true });
  const member = buildAgentEnv(HUB_ENV, { owner: false });
  for (const env of [owner, member]) {
    for (const k of ['TELEGRAM_BOT_TOKEN', 'HUB_VAULT_SECRET', 'VIRELIA_ADMIN_PASSWORD', 'VIRELIA_LEGACY_VAULT_SECRETS', 'AGY_BRIDGE_TOKEN', 'AGENT_HUB_DIR', 'SSH_AUTH_SOCK']) {
      assert.equal(k in env, false, `${k} leaked`);
    }
    assert.equal(env.LANG, 'C.UTF-8');
    assert.equal(env.LC_ALL, 'C.UTF-8');
    assert.match(env.PATH, /\/usr\/bin$/);
  }
  assert.equal(owner.ANTHROPIC_API_KEY, 'sk-ant-owner');
  assert.equal(owner.CLAUDE_CODE_USE_BEDROCK, '1');
  assert.equal('ANTHROPIC_API_KEY' in member, false);

  const dir = mkdtempSync(join(tmpdir(), 'virelia-env-'));
  try {
    const env = envForCliHome(join(dir, 'member-home'));
    assert.equal(env.HOME, join(dir, 'member-home'));
    assert.equal('TELEGRAM_BOT_TOKEN' in env, false);
    assert.equal('HUB_VAULT_SECRET' in env, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SSH arguments: validated host/user, "--" before the destination, key-only for members', () => {
  assert.equal(isValidSshName('-oProxyCommand=touch /tmp/x'), false);
  assert.equal(isValidSshName('ubuntu'), true);
  assert.equal(isValidSshName('203.0.113.9', { host: true }), true);
  assert.equal(isValidSshName('2001:db8::1', { host: true }), true);
  assert.equal(isValidSshName('2001:db8::1'), false);
  assert.equal(isValidSshName('evil host', { host: true }), false);
  assert.equal(isValidSshName('-J', { host: true }), false);

  assert.throws(() => buildSshArgs({ host: 'h', username: '-oProxyCommand=sh' }, null), /Invalid SSH username/);
  assert.throws(() => buildSshArgs({ host: '-oProxyCommand=sh', username: 'u' }, null), /Invalid SSH host/);
  assert.throws(() => buildSshArgs({ host: 'h', username: 'u', port: 'x' }, null), /Invalid SSH port/);
  assert.throws(() => buildSshArgs({ host: '127.0.0.1', username: 'root', requireKey: true }, null), /no SSH key/);

  const args = buildSshArgs({ host: 'box.example', username: 'deploy', port: 2222 }, '/tmp/k');
  const dd = args.indexOf('--');
  assert.ok(dd > 0);
  assert.equal(args[dd + 1], 'deploy@box.example');
  assert.equal(args.length, dd + 2);
  assert.ok(args.includes('IdentitiesOnly=yes'));
  assert.ok(args.includes('IdentityAgent=none'));
});

test('execOnServer refuses an invalid or keyless member target before running ssh', async () => {
  await assert.rejects(execOnServer({ type: 'ssh', host: 'x', username: '-oProxyCommand=id' }, 'true'), /Invalid SSH username/);
  await assert.rejects(execOnServer({ type: 'ssh', host: '127.0.0.1', username: 'root', requireKey: true }, 'true'), /no SSH key/);
});

test('vault rejects invalid SSH targets and keyless member servers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'virelia-srv-'));
  try {
    const vm = createVaultManager({ hubDir: dir, adminUserId: '100' });
    const inv = vm.createInvite({});
    vm.registerOrUpdateUser({ id: 200, first_name: 'M' }, { inviteCode: inv.code });
    assert.throws(() => vm.upsertServer('200', { host: '127.0.0.1', username: 'root' }), (e) => e.status === 400 && /own SSH key/.test(e.message));
    assert.throws(() => vm.upsertServer('100', { host: 'h', username: '-oProxyCommand=x', generateKey: false }), /SSH username/);
    assert.throws(() => vm.upsertServer('100', { host: 'a b', username: 'u' }), /host/);
    // Admin may rely on the service user's own SSH identity.
    assert.equal(vm.upsertServer('100', { host: 'box.example', username: 'deploy' }).server.host, 'box.example');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
