import assert from 'node:assert/strict';
import test from 'node:test';
import { clientError } from '../webapp-server.mjs';
import { bootServer } from './_server.mjs';

test('internal error details never reach the client', () => {
  const log = console.error;
  console.error = () => {};
  try {
    const fsErr = Object.assign(new Error("ENOENT: no such file or directory, open '/root/.secret/x'"), { code: 'ENOENT' });
    const out = clientError(fsErr);
    assert.equal(out.status, 500);
    assert.match(out.body.error, /^Internal error \(ref [0-9a-f]{8}\)$/);
    assert.equal(out.body.code, undefined);
    const locked = clientError(Object.assign(new Error('could not be opened: kept at /data/users/1/profile.enc.json'), { code: 'VAULT_LOCKED', status: 503 }));
    assert.equal(locked.status, 503);
    assert.doesNotMatch(locked.body.error, /\/data\//);
    const user = clientError(Object.assign(new Error('Session is already running a turn'), { status: 409 }));
    assert.deepEqual(user, { status: 409, body: { error: 'Session is already running a turn' } });
  } finally {
    console.error = log;
  }
});

test('malformed JSON gets a clean 400', async () => {
  const srv = await bootServer();
  try {
    const token = await srv.login();
    const r = await srv.call('/api/sessions', { method: 'POST', token, headers: { 'Content-Type': 'application/json' }, body: '{nope' });
    assert.equal(r.status, 400);
    assert.equal(r.data.error, 'Invalid JSON body');
  } finally {
    await srv.close();
  }
});
