import assert from 'node:assert/strict';
import test from 'node:test';
import { appendCapped, execOnServer, runProcess } from '../agents.mjs';

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('a timed-out command is killed together with the processes it started', async () => {
  const err = await runProcess('bash', ['-c', 'sleep 30 & echo $!; wait'], { timeoutMs: 300, graceMs: 200 }).catch((e) => e);
  assert.ok(err instanceof Error);
  assert.equal(err.code, 'ETIMEDOUT');
  assert.equal(err.killed, true);
  const grandchild = Number(String(err.stdout).trim());
  assert.ok(grandchild > 0, 'grandchild pid printed');
  await wait(400);
  assert.equal(alive(grandchild), false, 'background sleep must not survive');
});

test('cancel (abort) kills the whole process group', async () => {
  const ac = new AbortController();
  const p = runProcess('bash', ['-c', 'sleep 30 & echo $!; wait'], { timeoutMs: 0, signal: ac.signal, graceMs: 200 });
  await wait(200);
  ac.abort();
  const err = await p.catch((e) => e);
  assert.equal(err.name, 'AbortError');
  const grandchild = Number(String(err.stdout).trim());
  await wait(400);
  assert.equal(alive(grandchild), false);
});

test('command output is capped instead of growing without bound', async () => {
  const err = await runProcess('bash', ['-c', 'yes x'], { timeoutMs: 5000, maxBuffer: 64 * 1024, graceMs: 200 }).catch((e) => e);
  assert.equal(err.code, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
  assert.ok(err.stdout.length <= 64 * 1024);
});

test('execOnServer still behaves like execFile for normal and failing commands', async () => {
  const ok = await execOnServer(null, 'echo hi; echo oops 1>&2', process.cwd(), { timeoutMs: 5000 });
  assert.equal(ok.stdout.trim(), 'hi');
  assert.equal(ok.stderr.trim(), 'oops');
  const bad = await execOnServer(null, 'echo partial; exit 3', process.cwd(), { timeoutMs: 5000 }).catch((e) => e);
  assert.equal(bad.code, 3);
  assert.equal(bad.stdout.trim(), 'partial');
});

test('appendCapped keeps only the tail', () => {
  assert.equal(appendCapped('abc', 'def', 4), 'cdef');
  assert.equal(appendCapped('', 'ab', 4), 'ab');
});
