import assert from 'node:assert/strict';
import test from 'node:test';
import { bootServer } from './_server.mjs';

test('two turns can never run at once in one session', async () => {
  const srv = await bootServer();
  try {
    const token = await srv.login();
    const created = await srv.call('/api/sessions', { method: 'POST', token, json: { title: 'race' } });
    const id = created.data.session.id;
    const send = () => srv.call(`/api/sessions/${id}/messages`, { method: 'POST', token, json: { text: 'sleep 1', isShell: true } });
    const results = await Promise.all([send(), send(), send()]);
    const codes = results.map((r) => r.status).sort();
    assert.deepEqual(codes, [202, 409, 409]);
    // Once the run is over the session accepts a new turn again.
    for (let i = 0; i < 40; i++) {
      const s = await srv.call(`/api/sessions/${id}`, { token });
      if (!s.data.session.running) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const again = await srv.call(`/api/sessions/${id}/messages`, { method: 'POST', token, json: { text: 'true', isShell: true } });
    assert.equal(again.status, 202);
  } finally {
    await srv.close();
  }
});
