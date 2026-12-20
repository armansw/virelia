import assert from 'node:assert/strict';
import { symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parseRange } from '../webapp-server.mjs';
import { bootServer } from './_server.mjs';

test('Range parsing follows RFC 9110 for a single range', () => {
  assert.deepEqual(parseRange('bytes=0-3', 10), { start: 0, end: 3 });
  assert.deepEqual(parseRange('bytes=5-', 10), { start: 5, end: 9 });
  assert.deepEqual(parseRange('bytes=5-100', 10), { start: 5, end: 9 });
  assert.deepEqual(parseRange('bytes=-4', 10), { start: 6, end: 9 });
  assert.deepEqual(parseRange('bytes=-40', 10), { start: 0, end: 9 });
  assert.deepEqual(parseRange('bytes=10-', 10), { unsatisfiable: true });
  assert.deepEqual(parseRange('bytes=-0', 10), { unsatisfiable: true });
  for (const bad of ['bytes=7-3', 'bytes=-', 'bytes=0-1,4-5', 'items=0-1', 'bytes=abc', 'bytes=99999999999999999999-']) {
    assert.equal(parseRange(bad, 10), null, bad);
  }
});

test('media range responses are correct and symlinks cannot escape the allowed folders', async () => {
  const srv = await bootServer();
  try {
    const file = join(srv.ws, 'clip.mp4');
    writeFileSync(file, '0123456789');
    const link = join(srv.ws, 'escape.png');
    symlinkSync('/etc/hostname', link);
    const token = await srv.login();
    const { data } = await srv.call('/api/tickets', { method: 'POST', token, json: { purpose: 'media', paths: [file, link] } });
    const byPath = Object.fromEntries(data.tickets.map((t) => [t.path, t.ticket]));
    const url = (p) => `${srv.base}/api/media?p=${encodeURIComponent(p)}&ticket=${encodeURIComponent(byPath[p])}`;

    let r = await fetch(url(file), { headers: { Range: 'bytes=2-5' } });
    assert.equal(r.status, 206);
    assert.equal(r.headers.get('content-range'), 'bytes 2-5/10');
    assert.equal(await r.text(), '2345');
    r = await fetch(url(file), { headers: { Range: 'bytes=-3' } });
    assert.equal(await r.text(), '789');
    r = await fetch(url(file), { headers: { Range: 'bytes=50-' } });
    assert.equal(r.status, 416);
    assert.equal(r.headers.get('content-range'), 'bytes */10');
    await r.text();
    r = await fetch(url(file), { headers: { Range: 'bytes=7-3' } });
    assert.equal(r.status, 200, 'malformed range falls back to the whole file');
    assert.equal(await r.text(), '0123456789');

    assert.equal(byPath[link], undefined, 'no ticket for a symlink that points outside the allowed folders');
  } finally {
    await srv.close();
  }
});
