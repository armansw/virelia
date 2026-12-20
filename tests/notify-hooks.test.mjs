// ntfy and webhook notification hooks: address rules, payloads, delivery
// against a local mock, no retry storms, and the settings API.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { createLogger } from '../log.mjs';
import { createNotifier } from '../notify.mjs';
import { checkHookUrl, createHookSender, hookUrlError, ntfyRequest, postHook, publicHooks, webhookRequest } from '../notify-hooks.mjs';
import { bootServer } from './_server.mjs';

const quiet = createLogger({ sink: () => {} });
const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
const loopbackLookup = async () => [{ address: '127.0.0.1', family: 4 }];

/** A local mock receiver. `mode` picks the reply per request. */
async function mockReceiver(mode = () => 200) {
  const hits = [];
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      hits.push({ method: req.method, url: req.url, headers: req.headers, body });
      const m = mode(hits.length);
      if (m === 'hang') return; // never answers
      if (m === 302) {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest' });
        return res.end();
      }
      res.writeHead(m, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  return {
    hits,
    url: `http://127.0.0.1:${srv.address().port}`,
    close: () => {
      srv.closeAllConnections?.();
      srv.close();
    },
  };
}

test('hook URLs: public https only; private and http only when allowed; metadata never', async () => {
  assert.equal(hookUrlError('https://ntfy.sh/topic'), '');
  assert.match(hookUrlError('http://ntfy.sh/topic'), /https/);
  assert.equal(hookUrlError('http://192.168.1.5/topic', { allowPrivate: true }), '');
  assert.match(hookUrlError('https://user:pw@ntfy.sh/topic'), /credentials/i);
  assert.match(hookUrlError('ftp://x/y', { allowPrivate: true }), /http or https/);
  assert.match(hookUrlError('not a url'), /full URL/);

  await checkHookUrl('https://ntfy.sh/topic', { lookup: publicLookup });
  await assert.rejects(checkHookUrl('https://127.0.0.1/x'), /private network/);
  await assert.rejects(checkHookUrl('https://rebind.example/x', { lookup: loopbackLookup }), /private network/);
  await assert.rejects(checkHookUrl('https://10.0.0.2/x'), /Only the owner/);
  await checkHookUrl('http://10.0.0.2/x', { allowPrivate: true });
  await assert.rejects(checkHookUrl('http://169.254.169.254/latest', { allowPrivate: true }), /never allowed/);
});

test('ntfy and webhook payloads: headline and chat title only; token and signature', () => {
  const payload = { type: 'approval', title: 'Approval needed', body: 'Billing refactor', sessionId: 's1', tag: 't' };
  const n = ntfyRequest(payload, { url: 'https://ntfy.example.com/sub/path/my-topic', token: 'tk_abc' });
  assert.equal(n.url, 'https://ntfy.example.com/sub/path/');
  const nb = JSON.parse(n.body);
  assert.deepEqual(nb, { topic: 'my-topic', title: 'Virelia: Approval needed', message: 'Billing refactor', priority: 4, tags: ['warning'] });
  assert.equal(n.headers.Authorization, 'Bearer tk_abc');
  assert.equal(ntfyRequest(payload, { url: 'https://ntfy.sh/t' }).url, 'https://ntfy.sh/');
  assert.equal(ntfyRequest(payload, { url: 'https://ntfy.sh/t' }).headers.Authorization, undefined);

  const now = Date.UTC(2026, 11, 20);
  const w = webhookRequest(payload, { url: 'https://hooks.example.com/x', secret: 's3cret' }, now);
  const wb = JSON.parse(w.body);
  assert.deepEqual(Object.keys(wb).sort(), ['at', 'chatTitle', 'event', 'sessionId', 'source', 'title']);
  const expected = createHmac('sha256', 's3cret').update(`${w.headers['X-Virelia-Timestamp']}.${w.body}`).digest('hex');
  assert.equal(w.headers['X-Virelia-Signature'], `sha256=${expected}`);
  assert.doesNotMatch(JSON.stringify(w), /s3cret/);

  const pub = publicHooks({ ntfy: { url: 'https://ntfy.sh/t', token: 'tk_abc' }, webhook: { url: 'https://h/x', secret: 's3cret' } });
  assert.doesNotMatch(JSON.stringify(pub), /tk_abc|s3cret/);
  assert.equal(pub.ntfy.hasToken, true);
  assert.equal(pub.webhook.hasSecret, true);
});

test('postHook: delivers to a private mock only when allowed; no redirects; times out', async () => {
  const ok = await mockReceiver(() => 200);
  const redirect = await mockReceiver(() => 302);
  const hang = await mockReceiver(() => 'hang');
  try {
    const blocked = await postHook(`${ok.url}/t`, { body: '{}' });
    assert.equal(blocked.ok, false);
    assert.equal(ok.hits.length, 0, 'nothing reaches a private address without the owner allowing it');

    const r = await postHook(`${ok.url}/t`, { body: '{"a":1}', headers: { 'Content-Type': 'application/json' }, allowPrivate: true });
    assert.equal(r.ok, true);
    assert.equal(ok.hits[0].body, '{"a":1}');

    const rr = await postHook(`${redirect.url}/t`, { body: '{}', allowPrivate: true });
    assert.equal(rr.ok, false);
    assert.equal(rr.status, 302);
    assert.equal(redirect.hits.length, 1, 'the redirect is not followed');

    const t0 = Date.now();
    const rt = await postHook(`${hang.url}/t`, { body: '{}', allowPrivate: true, timeoutMs: 200 });
    assert.equal(rt.error, 'timeout');
    assert.ok(Date.now() - t0 < 2000);
  } finally {
    ok.close();
    redirect.close();
    hang.close();
  }
});

test('sender: no retries, rests after 3 failures in a row, a test send goes through', async () => {
  let t = 1_000_000;
  const calls = [];
  const sender = createHookSender({ now: () => t, post: async (url) => (calls.push(url), { ok: false, status: 500 }) });
  const hooks = { webhook: { url: 'https://h.example/x' } };
  const p = { type: 'done', title: 'Reply ready', body: 'c', sessionId: 's' };
  for (let i = 0; i < 3; i++) await sender.send('u1', hooks, p);
  assert.equal(calls.length, 3, 'one request per event, never retried');
  assert.equal((await sender.send('u1', hooks, p)).webhook.skipped, 'resting');
  assert.equal(calls.length, 3);
  assert.equal(sender.status('u1').webhook.resting, true);
  assert.equal(sender.status('u1').webhook.lastError, 'HTTP 500');
  await sender.send('u1', hooks, p, { force: true });
  assert.equal(calls.length, 4, 'a test send bypasses the rest');
  t += 6 * 60_000;
  await sender.send('u1', hooks, p);
  assert.equal(calls.length, 5, 'tried again after the rest');
  assert.equal((await sender.send('u2', hooks, p)).webhook.ok, false, 'other users are not affected');

  // In-flight cap: a slow hook does not pile up requests.
  let release;
  const gate = new Promise((r) => (release = r));
  const slow = createHookSender({ post: async () => (await gate, { ok: true, status: 200 }) });
  const pending = Array.from({ length: 5 }, () => slow.send('u', hooks, p));
  release();
  const results = await Promise.all(pending);
  assert.equal(results.filter((r) => r.webhook.skipped === 'busy').length, 2);
});

test('notifier: ntfy and webhook get done/failed/approval with the push payload only', async () => {
  const ntfy = await mockReceiver(() => 200);
  const hook = await mockReceiver(() => 204);
  try {
    const vault = {
      listPushSubscriptions: () => [],
      getNotifyHooks: () => ({ ntfy: { url: `${ntfy.url}/my-topic`, token: 'tk_1', allowPrivate: true }, webhook: { url: `${hook.url}/in`, allowPrivate: true } }),
    };
    const n = createNotifier({ vault, getVapid: () => ({}), log: quiet });
    const user = { id: 'local-admin' };
    const profile = { orchestrator: { notify: { minDoneSec: 15 } } };
    const short = await n.notify(user, profile, { type: 'done', elapsedSec: 3, sessionId: 's1', sessionTitle: 'Chat' });
    assert.deepEqual(short.hooks, {}, 'short replies do not go out');
    const out = await n.notify(user, profile, { type: 'approval', sessionId: 's1', sessionTitle: 'Deploy chat', telegramText: 'SECRET command rm -rf', answer: 'SECRET' });
    assert.equal(out.hooks.ntfy.ok, true);
    assert.equal(out.hooks.webhook.ok, true);
    assert.equal(ntfy.hits[0].url, '/');
    assert.equal(ntfy.hits[0].headers.authorization, 'Bearer tk_1');
    assert.equal(JSON.parse(ntfy.hits[0].body).topic, 'my-topic');
    const wb = JSON.parse(hook.hits[0].body);
    assert.equal(wb.event, 'approval');
    assert.equal(wb.chatTitle, 'Deploy chat');
    assert.doesNotMatch(ntfy.hits[0].body + hook.hits[0].body, /SECRET/);
  } finally {
    ntfy.close();
    hook.close();
  }
});

test('settings API: saved per user, secrets hidden, members cannot use private addresses', async () => {
  const mock = await mockReceiver(() => 200);
  const srv = await bootServer({ hookLookup: publicLookup });
  try {
    const token = await srv.login();
    const put = (json, tok = token) => srv.call('/api/notifications/hooks', { method: 'PUT', token: tok, json });

    assert.equal((await put({ ntfy: { url: 'http://ntfy.sh/t' } })).status, 400);
    const priv = await put({ webhook: { url: "https://127.0.0.1:9/in" } });
    assert.equal(priv.status, 400);
    assert.match(priv.data.error, /private network/);

    const saved = await put({ ntfy: { url: 'https://ntfy.sh/topic-x', token: 'tk_secret' }, webhook: { url: `${mock.url}/in`, allowPrivate: true, secret: 'whsec' } });
    assert.equal(saved.status, 200);
    assert.doesNotMatch(JSON.stringify(saved.data), /tk_secret|whsec/);
    assert.equal(saved.data.hooks.ntfy.hasToken, true);

    const g = await srv.call('/api/notifications', { token });
    assert.equal(g.data.hooks.webhook.url, `${mock.url}/in`);
    assert.equal(g.data.canAllowPrivateHooks, true);
    assert.doesNotMatch(JSON.stringify(g.data), /tk_secret|whsec/);

    // Saving the URL again without a token keeps the saved one.
    await put({ ntfy: { url: 'https://ntfy.sh/topic-y' } });
    assert.equal(srv.handle.vault.getNotifyHooks('local-admin').ntfy.token, 'tk_secret');

    // Test send reaches the private webhook the owner allowed (ntfy.sh is not contacted in tests: drop it first).
    await put({ ntfy: null });
    const t = await srv.call('/api/notifications/test', { method: 'POST', token });
    assert.deepEqual(t.data.hooks, { webhook: { ok: true } });
    assert.equal(mock.hits.length, 1);
    assert.ok(mock.hits[0].headers['x-virelia-signature'].startsWith('sha256='));

    const { vault, auth } = srv.handle;
    const { user: member } = vault.registerOrUpdateUser({ id: 4343, first_name: 'Member' });
    vault.updateUser(member.id, { status: 'active' });
    const mtok = auth.issueSession(member.id).token;
    const m = await put({ webhook: { url: `${mock.url}/in`, allowPrivate: true } }, mtok);
    assert.equal(m.status, 403);
    assert.equal((await srv.call('/api/notifications', { token: mtok })).data.canAllowPrivateHooks, false);
    assert.equal((await put({ webhook: { url: 'https://hooks.example.com/m' } }, mtok)).status, 200);
    assert.equal(vault.getNotifyHooks(member.id).webhook.url, 'https://hooks.example.com/m');
    assert.equal(vault.getNotifyHooks('local-admin').webhook.url, `${mock.url}/in`, 'per user');
  } finally {
    mock.close();
    await srv.close();
  }
});
