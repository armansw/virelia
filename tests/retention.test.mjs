import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { bootServer } from './_server.mjs';

test('deleting a session removes its job logs, job records and uploads', async () => {
  const state = { jobs: [], schedules: [] };
  let jobsDir;
  const srv = await bootServer({
    state,
    saveJobLog: (jobId, content) => {
      mkdirSync(jobsDir, { recursive: true });
      const f = join(jobsDir, `${jobId}.log`);
      writeFileSync(f, content);
      return f;
    },
    recordJob: (j) => state.jobs.unshift(j),
  });
  jobsDir = join(srv.hubDir, 'jobs');
  try {
    const token = await srv.login();
    const up = await fetch(`${srv.base}/api/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'X-Filename': 'notes.txt' },
      body: 'secret notes',
    }).then((r) => r.json());
    assert.ok(existsSync(up.path));
    const created = await srv.call('/api/sessions', { method: 'POST', token, json: { title: 'gone' } });
    const id = created.data.session.id;
    const sent = await srv.call(`/api/sessions/${id}/messages`, {
      method: 'POST',
      token,
      json: { text: 'echo hello', isShell: true, attachments: [{ path: up.path, name: 'notes.txt' }] },
    });
    assert.equal(sent.status, 202);
    for (let i = 0; i < 50 && !state.jobs.length; i++) await new Promise((r) => setTimeout(r, 50));
    const job = state.jobs[0];
    assert.ok(job && existsSync(job.logFile));
    // An unrelated file outside the upload folder is never touched.
    const outside = join(srv.ws, 'keep.txt');
    writeFileSync(outside, 'keep');

    const del = await srv.call(`/api/sessions/${id}`, { method: 'DELETE', token });
    assert.equal(del.status, 200);
    assert.equal(existsSync(job.logFile), false, 'job log removed');
    assert.equal(existsSync(up.path), false, 'upload removed');
    assert.equal(state.jobs.some((j) => j.id === job.id), false, 'job record removed');
    assert.equal(existsSync(outside), true);
  } finally {
    await srv.close();
  }
});

test('VIRELIA_CHAT_RETENTION_DAYS drops old sessions at start-up', async () => {
  let srv = await bootServer();
  const hubDir = srv.hubDir;
  process.env.VIRELIA_CHAT_RETENTION_DAYS = '30';
  try {
    const token = await srv.login();
    await srv.call('/api/sessions', { method: 'POST', token, json: { title: 'fresh' } });
    srv.handle.flushHistory();
    const file = srv.handle.vault.userSessionsFile('local-admin');
    const current = JSON.parse(readFileSync(file, 'utf8'));
    const old = { id: 'abcdef', title: 'old', kind: 'chat', updatedAt: '2020-01-01T00:00:00Z', messages: [] };
    writeFileSync(file, JSON.stringify({ sessions: [...current.sessions, old] }));
    await srv.close({ keep: true });
    srv = await bootServer({ hubDir });
    srv.handle.flushHistory();
    const after = JSON.parse(readFileSync(file, 'utf8')).sessions.map((x) => x.title);
    assert.ok(after.includes('fresh'));
    assert.equal(after.includes('old'), false);
  } finally {
    delete process.env.VIRELIA_CHAT_RETENTION_DAYS;
    await srv.close();
  }
});
