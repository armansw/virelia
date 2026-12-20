import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AGENT_ENV, execOnServer, spawnOptionsForCliHome } from '../agents.mjs';
import { ensureMemberHome, isIsolatedHome, privateDirProblems, resolveMemberIsolation, setMemberIsolation } from '../isolation.mjs';
import { createVaultManager } from '../vault.mjs';
import { checkMemberIsolation, mayUseHostShell, memberIsolationWarning } from '../webapp-server.mjs';

const isRoot = process.getuid?.() === 0;
const OFF = { enabled: false, configured: false, reason: 'not configured', root: '/var/lib/virelia-members' };
const quiet = { log() {}, warn() {}, error() {} };

// A member root whose parent members can traverse (mkdtemp dirs are 0700).
function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'virelia-iso-'));
  chmodSync(dir, 0o755);
  return { dir, root: join(dir, 'members') };
}

function accountIds(name) {
  try {
    const opts = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] };
    return { name, uid: Number(execFileSync('id', ['-u', name], opts)), gid: Number(execFileSync('id', ['-g', name], opts)) };
  } catch {
    return null;
  }
}

test('isolation turns on only for a root hub with a non-root member account', () => {
  const asRoot = () => 0;
  assert.equal(resolveMemberIsolation({ env: {}, getuid: asRoot }).enabled, false);
  assert.equal(resolveMemberIsolation({ env: {}, getuid: asRoot }).configured, false);

  const notRoot = resolveMemberIsolation({ env: { VIRELIA_MEMBER_UID: '990', VIRELIA_MEMBER_GID: '990' }, getuid: () => 1000 });
  assert.equal(notRoot.enabled, false);
  assert.equal(notRoot.configured, true);
  assert.match(notRoot.reason, /not running as root/);

  const byId = resolveMemberIsolation({ env: { VIRELIA_MEMBER_UID: '990', VIRELIA_MEMBER_GID: '991', VIRELIA_MEMBER_ROOT: '/srv/m' }, getuid: asRoot });
  assert.deepEqual(byId, { enabled: true, configured: true, reason: '', uid: 990, gid: 991, user: '990', root: '/srv/m' });

  const byName = resolveMemberIsolation({ env: { VIRELIA_MEMBER_USER: 'virelia-member' }, getuid: asRoot, lookup: () => ({ uid: 995, gid: 995 }) });
  assert.equal(byName.enabled, true);
  assert.equal(byName.user, 'virelia-member');
  assert.equal(byName.root, '/var/lib/virelia-members');

  assert.equal(resolveMemberIsolation({ env: { VIRELIA_MEMBER_UID: '0', VIRELIA_MEMBER_GID: '0' }, getuid: asRoot }).enabled, false);
  assert.equal(resolveMemberIsolation({ env: { VIRELIA_MEMBER_UID: '990' }, getuid: asRoot }).enabled, false, 'both ids needed');
  assert.equal(resolveMemberIsolation({ env: { VIRELIA_MEMBER_USER: 'bad name;rm' }, getuid: asRoot }).enabled, false);
  const missing = resolveMemberIsolation({ env: { VIRELIA_MEMBER_USER: 'nosuchuser' }, getuid: asRoot, lookup: () => { throw new Error('no'); } });
  assert.equal(missing.enabled, false);
  assert.match(missing.reason, /does not exist/);
  assert.equal(resolveMemberIsolation({ env: { VIRELIA_MEMBER_UID: '990', VIRELIA_MEMBER_GID: '990', VIRELIA_MEMBER_ROOT: 'rel' }, getuid: asRoot }).enabled, false);
});

test('spawn options: owner as the hub, members with their own env, and the member uid/gid when isolated', (t) => {
  const { dir, root } = scratch();
  try {
    assert.deepEqual(spawnOptionsForCliHome('/root', OFF), { env: AGENT_ENV });
    assert.deepEqual(spawnOptionsForCliHome(undefined, OFF), { env: AGENT_ENV });

    const legacyHome = join(dir, 'data', 'users', '42', 'home');
    const plain = spawnOptionsForCliHome(legacyHome, OFF);
    assert.equal(plain.uid, undefined, 'no isolation: same OS user as the hub');
    assert.equal(plain.env.HOME, legacyHome);
    assert.equal('ANTHROPIC_API_KEY' in plain.env, false);

    const iso = { enabled: true, configured: true, reason: '', uid: 65534, gid: 65534, user: 'nobody', root };
    const home = join(root, '42', 'home');
    assert.equal(isIsolatedHome(home, iso), true);
    assert.equal(isIsolatedHome(legacyHome, iso), false);
    assert.equal(isIsolatedHome(root, iso), false);
    if (!isRoot) {
      t.diagnostic('not root: ownership checks skipped');
      return;
    }
    const run = spawnOptionsForCliHome(home, iso);
    assert.equal(run.uid, 65534);
    assert.equal(run.gid, 65534);
    assert.equal(run.env.HOME, home);
    assert.equal(run.env.USER, 'nobody');
    assert.equal('TELEGRAM_BOT_TOKEN' in run.env, false);
    assert.equal('AGENT_HUB_DIR' in run.env, false);
    for (const d of [join(root, '42'), home, join(root, '42', 'workspace')]) {
      const st = statSync(d);
      assert.equal(st.uid, 65534, `${d} owned by the member`);
      assert.equal(st.mode & 0o777, 0o700, `${d} is 0700`);
    }
    const rootSt = statSync(root);
    assert.equal(rootSt.uid, 0);
    assert.equal(rootSt.mode & 0o777, 0o711, 'members can pass through the root but not list it');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a member cannot make the hub chown through a planted symlink', { skip: !isRoot && 'needs root' }, () => {
  const { dir, root } = scratch();
  try {
    const iso = { enabled: true, configured: true, reason: '', uid: 65534, gid: 65534, user: 'nobody', root };
    const target = join(dir, 'hub-secret-dir');
    mkdirSync(target, { mode: 0o700 });
    ensureMemberHome(join(root, '7', 'home'), iso);
    rmSync(join(root, '7', 'workspace'), { recursive: true });
    symlinkSync(target, join(root, '7', 'workspace'));
    assert.throws(() => ensureMemberHome(join(root, '7', 'home'), iso), /ELOOP|ENOTDIR/);
    assert.equal(statSync(target).uid, 0, 'symlink target untouched');
    assert.ok(lstatSync(join(root, '7', 'workspace')).isSymbolicLink());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('host shell for members only with isolation; the vault refuses to grant it otherwise', () => {
  const { dir, root } = scratch();
  try {
    const on = { enabled: true, configured: true, reason: '', uid: 65534, gid: 65534, user: 'nobody', root };
    assert.equal(mayUseHostShell({ role: 'admin' }, OFF), true);
    assert.equal(mayUseHostShell({ role: 'member', allowShell: true }, OFF), false);
    assert.equal(mayUseHostShell({ role: 'member', allowShell: true }, on), true);
    assert.equal(mayUseHostShell({ role: 'member', allowShell: false }, on), false);

    setMemberIsolation(OFF);
    const hubDir = join(dir, 'hub');
    mkdirSync(hubDir, { recursive: true });
    let vault = createVaultManager({ hubDir, adminUserId: '1', vaultKey: Buffer.alloc(32, 1) });
    vault.registerOrUpdateUser({ id: 2, first_name: 'M' }, { forcePending: false });
    assert.throws(() => vault.updateUser('2', { allowShell: true }), (err) => err.status === 409 && /member isolation/.test(err.message));
    assert.equal(vault.getUser('2').allowShell, false);
    assert.equal(vault.updateUser('2', { role: 'admin', allowShell: true }).allowShell, true, 'admins may get a shell');
    assert.equal(vault.updateUser('2', { role: 'member', allowShell: false }).allowShell, false);
    assert.ok(vault.getUser('2').cliHome.startsWith(hubDir), 'without isolation members keep data-dir homes');

    if (!isRoot) return;
    setMemberIsolation(on);
    vault = createVaultManager({ hubDir, adminUserId: '1', vaultKey: Buffer.alloc(32, 1) });
    const member = vault.getUser('2');
    assert.equal(member.cliHome, join(root, '2', 'home'), 'existing members move under the member root');
    assert.equal(member.workspaceDir, join(root, '2', 'workspace'));
    assert.equal(statSync(member.workspaceDir).uid, 65534);
    assert.equal(vault.updateUser('2', { allowShell: true }).allowShell, true);
    const { user: fresh } = vault.registerOrUpdateUser({ id: 3, first_name: 'N' });
    assert.equal(fresh.cliHome, join(root, '3', 'home'));
    assert.equal(vault.getUser('1').cliHome.startsWith(root), false, 'the owner is never moved');
  } finally {
    setMemberIsolation(null);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('start-up: a data dir members could read switches isolation off; multi-user hubs without it warn', () => {
  const { dir, root } = scratch();
  try {
    const data = join(dir, 'data');
    mkdirSync(data, { mode: 0o700 });
    assert.deepEqual(privateDirProblems(data, { iso: { root }, hubUid: process.getuid() }), []);
    chmodSync(data, 0o755);
    assert.match(privateDirProblems(data, { iso: { root }, hubUid: process.getuid() }).join(), /mode 755/);
    assert.match(privateDirProblems(dir, { iso: { root }, hubUid: process.getuid() }).join(), /overlaps/);

    setMemberIsolation({ enabled: true, configured: true, reason: '', uid: 65534, gid: 65534, user: 'nobody', root });
    const after = checkMemberIsolation({ dirs: [data], log: quiet });
    assert.equal(after.enabled, false);
    assert.equal(after.configured, true);
    assert.equal(mayUseHostShell({ role: 'member', allowShell: true }), false);

    assert.match(memberIsolationWarning({ multiUser: true, iso: OFF, hubUid: 0 }), /member isolation is OFF/);
    assert.equal(memberIsolationWarning({ multiUser: false, iso: OFF }), '');
  } finally {
    setMemberIsolation(null);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a member command really runs as the member account and cannot read the hub data', async (t) => {
  const account = isRoot && (accountIds(process.env.VIRELIA_TEST_MEMBER_USER || 'virelia-member') || accountIds('nobody'));
  if (!account || !account.uid) {
    t.skip('needs root and a member account (virelia-member or nobody)');
    return;
  }
  const { dir, root } = scratch();
  try {
    const data = join(dir, 'data');
    mkdirSync(data, { mode: 0o700 });
    writeFileSync(join(data, '.virelia-keys.json'), '{"secret":1}', { mode: 0o600 });
    setMemberIsolation({ enabled: true, configured: true, reason: '', uid: account.uid, gid: account.gid, user: account.name, root });
    const home = join(root, '9', 'home');
    const ws = join(root, '9', 'workspace');
    ensureMemberHome(home);
    const { stdout } = await execOnServer({ id: 'local', type: 'local' }, 'id -u; id -g; echo "$HOME"; pwd', ws, { cliHome: home, timeoutMs: 10_000 });
    assert.deepEqual(stdout.trim().split('\n'), [String(account.uid), String(account.gid), home, ws]);
    await assert.rejects(
      execOnServer({ id: 'local', type: 'local' }, `cat ${join(data, '.virelia-keys.json')}`, ws, { cliHome: home, timeoutMs: 10_000 }),
      (err) => /Permission denied/.test(err.stderr),
    );
    const owner = await execOnServer({ id: 'local', type: 'local' }, 'id -u', dir, { timeoutMs: 10_000 });
    assert.equal(owner.stdout.trim(), String(process.getuid()), 'owner commands still run as the hub');
    assert.ok(existsSync(ws));
  } finally {
    setMemberIsolation(null);
    rmSync(dir, { recursive: true, force: true });
  }
});
