// Restarts Virelia after an update and rolls back if it does not come up.
//
// Usage: node update-watchdog.mjs <plan.json>
//
// The updater copies this file into the data directory before it moves the
// checkout, so the watchdog that runs is the one from the version that started
// the update. It is self-contained (only Node built-ins) and runs git with
// argument arrays. The plan names the previous and target commits, how the
// service is supervised (systemd unit, or the desktop launcher's plain
// process) and where to report the result.
import { execFile, spawn } from 'node:child_process';
import { appendFileSync, closeSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function run(cmd, args, opts = {}) {
  return new Promise((resolveRun) => {
    execFile(cmd, args, { timeout: 60_000, ...opts }, (err, stdout, stderr) => {
      resolveRun({ ok: !err, stdout: String(stdout || '').trim(), stderr: String(stderr || '').trim() });
    });
  });
}

const git = (dir, args) => run('git', args, { cwd: dir, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' } });

function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

async function waitGone(pid, ms) {
  const end = Date.now() + ms;
  while (alive(pid) && Date.now() < end) await sleep(200);
  return !alive(pid);
}

function readBoot(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

async function healthy(url, timeoutMs = 2000) {
  if (!url) return true;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(t);
  }
}

/** Waits until the service reports `commit` as booted after `since` and /healthz answers. */
async function waitHealthy(plan, commit, since, { child } = {}) {
  const end = Date.now() + plan.timeoutMs;
  while (Date.now() < end) {
    if (child && child.exitCode !== null) return false;
    const boot = readBoot(plan.bootFile);
    if (boot && boot.commit === commit && Number(boot.at) >= since && (await healthy(plan.healthUrl))) return true;
    await sleep(300);
  }
  return false;
}

function killTree(child) {
  if (!child?.pid) return;
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    try {
      process.kill(child.pid, 'SIGTERM');
    } catch {}
  }
}

export async function runWatchdog(plan, { env = process.env, log = () => {} } = {}) {
  const audit = (event, fields = {}) => {
    const line = { at: new Date().toISOString(), event, to: plan.to?.tag, ...fields };
    try {
      appendFileSync(plan.logFile, `${JSON.stringify(line)}\n`, { mode: 0o600 });
    } catch {}
    log(line);
  };
  const sup = plan.supervisor || {};
  const systemctl = (verb) => run('systemctl', [...(sup.scope === 'user' ? ['--user'] : []), verb, sup.unit]);
  const children = [];

  function startProcess() {
    let fd = 'ignore';
    try {
      fd = openSync(plan.serviceLog, 'a', 0o600);
    } catch {}
    const child = spawn(plan.node, [join(plan.appDir, plan.entry)], { cwd: plan.appDir, env, detached: true, stdio: ['ignore', fd, fd] });
    if (typeof fd === 'number') closeSync(fd);
    child.unref();
    children.push(child);
    return child;
  }

  async function restart() {
    const since = Date.now();
    if (sup.kind === 'systemd') {
      const r = await systemctl('restart');
      if (!r.ok) audit('watchdog.restart-error', { error: r.stderr.slice(0, 200) });
      return { since, child: null };
    }
    if (!(await waitGone(plan.oldPid, 20_000))) {
      try {
        process.kill(plan.oldPid, 'SIGTERM');
      } catch {}
      if (!(await waitGone(plan.oldPid, 5000))) {
        try {
          process.kill(plan.oldPid, 'SIGKILL');
        } catch {}
        await waitGone(plan.oldPid, 2000);
      }
    }
    return { since, child: startProcess() };
  }

  const finish = (result) => {
    const out = { ...result, from: plan.from.version, to: plan.to.version, finishedAt: new Date().toISOString() };
    try {
      writeFileSync(plan.resultFile, JSON.stringify(out, null, 2), { mode: 0o600 });
    } catch {}
    try {
      unlinkSync(join(plan.hubDir, 'update-plan.json'));
    } catch {}
    audit(result.ok ? 'update.done' : 'update.failed', { rolledBack: Boolean(result.rolledBack), error: result.error || undefined });
    return { ...out, pids: children.map((c) => c.pid) };
  };

  audit('watchdog.start', { supervisor: sup.kind });
  if (sup.kind === 'systemd') await sleep(1000); // let the old server answer the request
  const first = await restart();
  if (await waitHealthy(plan, plan.to.commit, first.since, first)) return finish({ ok: true });

  audit('watchdog.unhealthy', { error: `${plan.to.tag} did not come up within ${Math.round(plan.timeoutMs / 1000)}s` });
  if (first.child) {
    killTree(first.child);
    await waitGone(first.child.pid, 5000);
  }
  const back = plan.from.branch
    ? await git(plan.appDir, ['reset', '--quiet', '--keep', plan.from.commit])
    : await git(plan.appDir, ['checkout', '--quiet', '--detach', plan.from.commit]);
  if (!back.ok) {
    return finish({ ok: false, rolledBack: false, error: `${plan.to.tag} did not start and returning to ${plan.from.commit.slice(0, 12)} failed: ${back.stderr.slice(0, 200)}` });
  }
  const second = await restart();
  const ok = await waitHealthy(plan, plan.from.commit, second.since, second);
  return finish({
    ok: false,
    rolledBack: true,
    error: ok
      ? `${plan.to.tag} did not start, so Virelia went back to ${plan.from.version}.`
      : `${plan.to.tag} did not start; the checkout is back on ${plan.from.version} but the service did not come up either. Check the service log.`,
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const plan = JSON.parse(readFileSync(process.argv[2], 'utf8'));
  runWatchdog(plan).then(
    () => process.exit(0),
    (err) => {
      try {
        appendFileSync(plan.logFile, `${JSON.stringify({ at: new Date().toISOString(), event: 'watchdog.crash', error: String(err?.message || err).slice(0, 200) })}\n`);
      } catch {}
      process.exit(1);
    },
  );
}
