// Git-based self-update against a temporary repository with a local bare
// remote: refusals (dirty tree, other branch, not a fast-forward, foreign
// origin, moved tag), a failed check that rolls back, the restart hand-off,
// and the watchdog's rollback when the new version does not come up.
// No network: GitHub is a mocked fetch and "origin" is a local directory.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createUpdater } from '../updater.mjs';
import { runWatchdog } from '../scripts/update-watchdog.mjs';
import { fakeGitHub } from './_github.mjs';

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
};
const git = (cwd, ...args) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();

// A tiny stand-in for telegram-bot.mjs: serves /healthz and writes the boot
// marker the real server writes, then exits on its own after a while.
const GOOD_SERVER = `import http from 'node:http';
import { writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
http.createServer((q, r) => r.end('ok')).listen(Number(process.env.WEBAPP_PORT), '127.0.0.1', () =>
  writeFileSync(process.env.VIRELIA_TEST_BOOT, JSON.stringify({ commit, pid: process.pid, at: Date.now() })));
setTimeout(() => process.exit(0), 15000).unref?.();
setInterval(() => {}, 1000);
`;
const BROKEN_SERVER = `throw new Error('this release is broken');\n`;

function makeRemote() {
  const root = mkdtempSync(join(tmpdir(), 'virelia-git-'));
  const bare = join(root, 'remote.git');
  git(root, 'init', '--quiet', '--bare', '-b', 'main', bare);
  const pub = join(root, 'publisher');
  git(root, 'clone', '--quiet', bare, pub);
  git(pub, 'checkout', '--quiet', '-B', 'main');
  const release = (version, server) => {
    writeFileSync(join(pub, 'package.json'), JSON.stringify({ name: 't', version, scripts: { check: 'node -e "process.exit(0)"' } }));
    writeFileSync(join(pub, 'telegram-bot.mjs'), server);
    git(pub, 'add', '-A');
    git(pub, 'commit', '--quiet', '-m', `release ${version}`);
    git(pub, 'tag', `v${version}`);
    git(pub, 'push', '--quiet', 'origin', 'main', `v${version}`);
    return git(pub, 'rev-parse', 'HEAD');
  };
  const v100 = release('1.0.0', GOOD_SERVER);
  const v110 = release('1.1.0', GOOD_SERVER);
  return { root, bare, pub, v100, v110, release };
}

function cloneAt(remote, ref, { detach = true } = {}) {
  const dir = mkdtempSync(join(remote.root, 'install-'));
  rmSync(dir, { recursive: true, force: true });
  git(remote.root, 'clone', '--quiet', remote.bare, dir);
  if (detach) git(dir, 'checkout', '--quiet', '--detach', ref);
  else git(dir, 'reset', '--quiet', '--hard', ref);
  return dir;
}

function makeUpdater(remote, appDir, opts = {}) {
  const hubDir = mkdtempSync(join(remote.root, 'hub-'));
  const spawned = [];
  let exits = 0;
  const gh = fakeGitHub({ tag: opts.tag || 'v1.1.0', compare: opts.compare || null });
  const u = createUpdater({
    hubDir,
    appDir,
    env: {},
    fetchImpl: gh.fetchImpl,
    isTrustedOrigin: (url) => url === remote.bare,
    install: { type: 'git', supervisor: opts.supervisor || { kind: 'desktop' } },
    spawnImpl: (cmd, args, o) => {
      spawned.push({ cmd, args, o });
      const fake = {
        on: (evt, cb) => {
          if (evt === 'exit') setImmediate(() => cb(0));
          return fake;
        },
        unref: () => {},
      };
      return fake;
    },
    requestExit: () => {
      exits += 1;
    },
    check: opts.check || (async () => ({ ok: true, output: '' })),
    log: {},
    healthUrl: 'http://127.0.0.1:1/healthz',
    systemdRun: '/usr/bin/systemd-run',
  });
  return { u, hubDir, spawned, exits: () => exits, gh };
}

const head = (dir) => git(dir, 'rev-parse', 'HEAD');
let remote;
test.before(() => {
  remote = makeRemote();
});
test.after(() => rmSync(remote.root, { recursive: true, force: true }));

test('detached tag install: fetches the tag, checks, hands off to the watchdog', async () => {
  const dir = cloneAt(remote, 'v1.0.0');
  git(dir, 'tag', '-d', 'v1.1.0'); // as if installed before v1.1.0 existed
  const { u, hubDir, spawned, exits } = makeUpdater(remote, dir);
  await u.markBooted();
  await u.checkNow();
  const st = u.status({ id: 'a', role: 'admin' });
  assert.equal(st.available, true);
  assert.equal(st.canInstall, true);
  const out = await u.installLatest({ actor: 'a' });
  assert.equal(out.status, 'restarting');
  assert.equal(head(dir), remote.v110);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].cmd, process.execPath);
  assert.deepEqual(spawned[0].args, [join(hubDir, 'update-watchdog.mjs'), join(hubDir, 'update-plan.json')]);
  assert.equal(spawned[0].o.shell, undefined);
  const plan = JSON.parse(readFileSync(join(hubDir, 'update-plan.json'), 'utf8'));
  assert.equal(plan.from.commit, remote.v100);
  assert.equal(plan.to.commit, remote.v110);
  assert.equal(plan.to.tag, 'v1.1.0');
  assert.equal(plan.from.branch, null);
  assert.ok(readFileSync(join(hubDir, 'update-watchdog.mjs'), 'utf8').includes('runWatchdog'));
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(exits(), 1, 'the desktop server exits so the watchdog can restart it');
  await assert.rejects(u.installLatest({ actor: 'a' }), /already in progress/);
  const log = readFileSync(join(hubDir, 'update.log'), 'utf8');
  assert.match(log, /update\.start/);
  assert.match(log, /update\.restarting/);
  assert.doesNotMatch(log, /password|token/i);
});

test('main branch install fast-forwards main; systemd restarts via systemd-run', async () => {
  const dir = cloneAt(remote, remote.v100, { detach: false });
  const { u, spawned } = makeUpdater(remote, dir, { supervisor: { kind: 'systemd', unit: 'agent-hub-telegram.service', scope: 'system' } });
  await u.markBooted();
  await u.checkNow();
  await u.installLatest({ actor: 'a' });
  assert.equal(git(dir, 'symbolic-ref', '--short', 'HEAD'), 'main');
  assert.equal(head(dir), remote.v110);
  assert.equal(spawned[0].cmd, '/usr/bin/systemd-run');
  assert.ok(spawned[0].args.includes('--collect'));
  assert.ok(spawned[0].args.some((a) => /^--unit=virelia-update-[0-9a-f]+$/.test(a)));
});

test('refuses a dirty working tree', async () => {
  const dir = cloneAt(remote, 'v1.0.0');
  writeFileSync(join(dir, 'telegram-bot.mjs'), '// local edit\n');
  const { u, spawned } = makeUpdater(remote, dir);
  await u.markBooted();
  await u.checkNow();
  await assert.rejects(u.installLatest({ actor: 'a' }), (err) => err.status === 409 && err.reason === 'dirty' && err.instructions.length > 0);
  assert.equal(head(dir), remote.v100);
  assert.equal(spawned.length, 0);
});

test('refuses another branch, a non-fast-forward and a foreign origin', async () => {
  const onBranch = cloneAt(remote, remote.v100, { detach: false });
  git(onBranch, 'checkout', '--quiet', '-b', 'feature');
  let { u } = makeUpdater(remote, onBranch);
  await u.markBooted();
  await u.checkNow();
  await assert.rejects(u.installLatest({ actor: 'a' }), (err) => err.reason === 'branch');

  const diverged = cloneAt(remote, remote.v100, { detach: false });
  writeFileSync(join(diverged, 'local.txt'), 'mine\n');
  git(diverged, 'add', 'local.txt');
  git(diverged, 'commit', '--quiet', '-m', 'local commit');
  const before = head(diverged);
  ({ u } = makeUpdater(remote, diverged));
  await u.markBooted();
  await u.checkNow();
  await assert.rejects(u.installLatest({ actor: 'a' }), (err) => err.reason === 'not-fast-forward');
  assert.equal(head(diverged), before);

  // GitHub says "diverged": no install button at all.
  ({ u } = makeUpdater(remote, diverged, { compare: { status: 'diverged', ahead_by: 1, behind_by: 1 } }));
  await u.markBooted();
  await u.checkNow();
  const st = u.status({ id: 'a', role: 'admin' });
  assert.equal(st.canInstall, false);
  assert.match(st.reason, /fast-forward/);

  const foreign = cloneAt(remote, 'v1.0.0');
  git(foreign, 'remote', 'set-url', 'origin', join(remote.root, 'someone-else.git'));
  ({ u } = makeUpdater(remote, foreign));
  await u.markBooted();
  await u.checkNow();
  await assert.rejects(u.installLatest({ actor: 'a' }), (err) => err.reason === 'foreign-origin' && err.instructions.some((l) => l.includes('git checkout v1.1.0')));
  assert.equal(head(foreign), remote.v100);
});

test('a local tag that points elsewhere is never moved', async () => {
  const dir = cloneAt(remote, 'v1.0.0');
  git(dir, 'tag', '-f', 'v1.1.0', remote.v100);
  const { u } = makeUpdater(remote, dir);
  await u.markBooted();
  await u.checkNow();
  await assert.rejects(u.installLatest({ actor: 'a' }), (err) => err.status === 409);
  assert.equal(head(dir), remote.v100);
  assert.equal(git(dir, 'rev-parse', 'v1.1.0^{commit}'), remote.v100);
});

test('failed checks roll back to the previous commit', async () => {
  const dir = cloneAt(remote, remote.v100, { detach: false });
  const { u, hubDir, spawned } = makeUpdater(remote, dir, { check: async () => ({ ok: false, output: 'SyntaxError' }) });
  await u.markBooted();
  await u.checkNow();
  await assert.rejects(u.installLatest({ actor: 'a' }), /checks of v1\.1\.0 failed/);
  assert.equal(head(dir), remote.v100);
  assert.equal(git(dir, 'symbolic-ref', '--short', 'HEAD'), 'main');
  assert.equal(spawned.length, 0);
  const result = JSON.parse(readFileSync(join(hubDir, 'update-result.json'), 'utf8'));
  assert.equal(result.ok, false);
  assert.equal(result.rolledBack, true);
  assert.equal(u.status({ id: 'a', role: 'admin' }).lastResult.rolledBack, true);
});

async function freePort() {
  const srv = createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}

function deadPid() {
  const c = spawn(process.execPath, ['-e', '']);
  return new Promise((r) => c.on('exit', () => r(c.pid)));
}

function watchdogPlan(dir, hubDir, port, from, to) {
  return {
    id: 't',
    startedAt: Date.now(),
    appDir: dir,
    hubDir,
    supervisor: { kind: 'desktop' },
    oldPid: 0,
    node: process.execPath,
    entry: 'telegram-bot.mjs',
    from,
    to,
    healthUrl: `http://127.0.0.1:${port}/healthz`,
    bootFile: join(hubDir, 'boot.json'),
    resultFile: join(hubDir, 'update-result.json'),
    logFile: join(hubDir, 'update.log'),
    serviceLog: join(hubDir, 'virelia.log'),
    timeoutMs: 8000,
  };
}

test('watchdog: a healthy new version is kept', async () => {
  const dir = cloneAt(remote, 'v1.1.0');
  const hubDir = mkdtempSync(join(remote.root, 'hub-'));
  const port = await freePort();
  const plan = watchdogPlan(dir, hubDir, port, { version: '1.0.0', commit: remote.v100, branch: null }, { version: '1.1.0', tag: 'v1.1.0', commit: remote.v110 });
  plan.oldPid = await deadPid();
  const env = { ...process.env, WEBAPP_PORT: String(port), VIRELIA_TEST_BOOT: plan.bootFile };
  const out = await runWatchdog(plan, { env });
  try {
    assert.equal(out.ok, true);
    assert.equal(head(dir), remote.v110);
    assert.equal(JSON.parse(readFileSync(plan.resultFile, 'utf8')).ok, true);
  } finally {
    for (const pid of out.pids) try { process.kill(pid); } catch {}
  }
});

test('watchdog: a version that does not come up is rolled back and restarted', async () => {
  const brokenCommit = remote.release('1.2.0', BROKEN_SERVER);
  const dir = cloneAt(remote, remote.v110, { detach: false });
  git(dir, 'fetch', '--quiet', 'origin', 'main');
  git(dir, 'merge', '--quiet', '--ff-only', brokenCommit); // what applyGit did
  const hubDir = mkdtempSync(join(remote.root, 'hub-'));
  const port = await freePort();
  const plan = watchdogPlan(dir, hubDir, port, { version: '1.1.0', commit: remote.v110, branch: 'main' }, { version: '1.2.0', tag: 'v1.2.0', commit: brokenCommit });
  plan.oldPid = await deadPid();
  writeFileSync(join(hubDir, 'update-plan.json'), JSON.stringify(plan));
  const env = { ...process.env, WEBAPP_PORT: String(port), VIRELIA_TEST_BOOT: plan.bootFile };
  const out = await runWatchdog(plan, { env });
  try {
    assert.equal(out.ok, false);
    assert.equal(out.rolledBack, true);
    assert.match(out.error, /went back to 1\.1\.0/);
    assert.equal(head(dir), remote.v110, 'checkout is back on the previous commit');
    assert.equal(git(dir, 'symbolic-ref', '--short', 'HEAD'), 'main');
    const boot = JSON.parse(readFileSync(plan.bootFile, 'utf8'));
    assert.equal(boot.commit, remote.v110, 'the previous version is running again');
    assert.equal(existsSync(join(hubDir, 'update-plan.json')), false);
    const log = readFileSync(plan.logFile, 'utf8');
    assert.match(log, /watchdog\.unhealthy/);
    assert.match(log, /update\.failed/);
  } finally {
    for (const pid of out.pids) try { process.kill(pid); } catch {}
  }
});

