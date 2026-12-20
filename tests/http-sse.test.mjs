import assert from 'node:assert/strict';
import { get } from 'node:http';
import test from 'node:test';
import { bootServer } from './_server.mjs';

function openStream(base, ticket) {
  return new Promise((resolve, reject) => {
    const req = get(`${base}/api/events?ticket=${encodeURIComponent(ticket)}`, (res) => {
      const s = { status: res.statusCode, data: '', ended: false, req };
      s.done = new Promise((r) => res.on('end', () => ((s.ended = true), r())));
      res.on('data', (c) => (s.data += c));
      res.on('error', () => {});
      resolve(s);
    });
    req.on('error', reject);
  });
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('live streams are capped per account and end with their session', async () => {
  const srv = await bootServer({ sseMaxPerUser: 2, ssePingMs: 100 });
  try {
    const token = await srv.login();
    const ticket = async () => (await srv.call('/api/tickets', { method: 'POST', token, json: { purpose: 'events' } })).data.ticket;
    const a = await openStream(srv.base, await ticket());
    const b = await openStream(srv.base, await ticket());
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    const c = await openStream(srv.base, await ticket());
    assert.equal(c.status, 200);
    await wait(50);
    assert.equal(a.ended, true, 'oldest stream closed when the cap is reached');
    assert.equal(b.ended, false);

    // Revoke the session behind the streams without going through logout:
    // the next keepalive notices and closes them.
    const sid = srv.handle.auth.listSessions('local-admin')[0]?.sid;
    assert.ok(sid);
    srv.handle.auth.revoke(sid);
    await Promise.race([Promise.all([b.done, c.done]), wait(1500)]);
    assert.equal(b.ended && c.ended, true, 'streams end when the session is gone');
    assert.match(c.data, /event: session_expired/);
  } finally {
    await srv.close();
  }
});
