import assert from 'node:assert/strict';
import { createECDH, randomBytes } from 'node:crypto';
import test from 'node:test';
import { createNotifier, pushPayload, shouldNotify } from '../notify.mjs';
import { createLogger } from '../log.mjs';
import { b64u, generateVapidKeys } from '../webpush.mjs';
import { NOTIFY_DEFAULTS, notifySettings } from '../vault.mjs';

function fakeVault(subs) {
  const removed = [];
  return {
    removed,
    listPushSubscriptions: () => subs,
    touchPushSubscription: () => {},
    removePushSubscription: (uid, { id }) => removed.push(id),
  };
}
function sub(id) {
  const ua = createECDH('prime256v1');
  ua.generateKeys();
  return { id, endpoint: `https://fcm.googleapis.com/fcm/send/${id}`, keys: { p256dh: b64u(ua.getPublicKey()), auth: b64u(randomBytes(16)) } };
}
const quiet = createLogger({ sink: () => {} });

test('settings: defaults, per-event switches and the duration threshold', () => {
  assert.deepEqual(notifySettings({}), { ...NOTIFY_DEFAULTS });
  assert.deepEqual(notifySettings({ notify: { done: false, minDoneSec: '30', junk: 1 } }), { done: false, failed: true, approval: true, minDoneSec: 30 });
  assert.equal(shouldNotify({}, { type: 'done', elapsedSec: 4 }, 'push'), false, 'short replies are not pushed');
  assert.equal(shouldNotify({}, { type: 'done', elapsedSec: 4 }, 'inapp'), true, 'the open tab decides by visibility');
  assert.equal(shouldNotify({}, { type: 'failed', elapsedSec: 20 }, 'push'), true);
  assert.equal(shouldNotify({ failed: false }, { type: 'failed', elapsedSec: 20 }, 'push'), false);
  assert.equal(shouldNotify({}, { type: 'approval', elapsedSec: 0 }, 'push'), true, 'approvals do not wait for the threshold');
  assert.equal(shouldNotify({ approval: false }, { type: 'approval_expired' }, 'push'), false);
  assert.equal(shouldNotify({ minDoneSec: 0 }, { type: 'done', elapsedSec: 1 }, 'push'), true);
});

test('push payloads carry a headline and the chat title, never prompt or answer text', () => {
  const p = pushPayload({ type: 'done', sessionId: 's1', sessionTitle: 'Refactor the billing module please, and also the invoices', telegramText: 'SECRET ANSWER', answer: 'SECRET' });
  assert.deepEqual(Object.keys(p).sort(), ['body', 'sessionId', 'tag', 'title', 'type']);
  assert.equal(p.title, 'Reply ready');
  assert.ok(p.body.length <= 60);
  assert.doesNotMatch(JSON.stringify(p), /SECRET/);
});

test('notifier: in-app always, push and Telegram per settings, dropped devices removed', async () => {
  const vapid = generateVapidKeys();
  const subs = [sub('a'), sub('b')];
  const vault = fakeVault(subs);
  const posted = [];
  const fetchImpl = async (url) => {
    posted.push(url);
    return new Response(null, { status: url.endsWith('/b') ? 410 : 201 });
  };
  const events = [];
  const tg = [];
  const n = createNotifier({
    vault,
    getVapid: () => vapid,
    broadcast: (uid, ev, data) => events.push({ uid, ev, data }),
    telegram: async (chat, text) => tg.push({ chat, text }),
    fetchImpl,
    log: quiet,
  });
  const profile = { orchestrator: { notify: { minDoneSec: 15 } } };
  // Short reply: in-app only.
  let out = await n.notify({ id: '42' }, profile, { type: 'done', sessionId: 's', sessionTitle: 'T', elapsedSec: 3, telegramText: 'x' });
  assert.equal(out.inapp, true);
  assert.equal(posted.length, 0);
  assert.equal(tg.length, 0);
  assert.equal(events[0].ev, 'notify');
  assert.equal(events[0].data.elapsedSec, 3);
  // Long reply: pushed to both devices, Telegram for a numeric (Telegram) id.
  out = await n.notify({ id: '42' }, profile, { type: 'done', sessionId: 's', sessionTitle: 'T', elapsedSec: 40, telegramText: 'done!' });
  assert.deepEqual(out.push, { sent: 1, failed: 1 });
  assert.deepEqual(vault.removed, ['b']);
  assert.deepEqual(tg, [{ chat: 42, text: 'done!' }]);
  // Standalone owner (local-admin): no Telegram, push still works.
  out = await n.notify({ id: 'local-admin' }, profile, { type: 'approval', sessionId: 's', sessionTitle: 'T', telegramText: 'appr' });
  assert.equal(out.telegram, false);
  assert.equal(out.push.sent, 1);
  // Turned off: nothing at all.
  out = await n.notify({ id: '42' }, { orchestrator: { notify: { approval: false } } }, { type: 'approval', sessionId: 's' });
  assert.equal(out.inapp, false);
});

test('JSON logs: one object per line, no content fields, secrets masked', () => {
  const lines = [];
  const log = createLogger({ sink: (level, line) => lines.push({ level, line }), format: 'json', now: () => new Date(0) });
  log.info('provider_call', { conn: 'c1', ok: true, ms: 12, prompt: 'my secret question', text: 'answer', apiKey: 'sk-abc', error: 'HTTP 401 Bearer sk-proj-abcdefghijkl rejected' });
  log.error('request_error', 'WebApp error [ab12]', { err: Object.assign(new Error('boom sk-ant-api03-xxxxxxxxxxxx'), { code: 'EX' }) });
  const a = JSON.parse(lines[0].line);
  assert.deepEqual(Object.keys(a).sort(), ['conn', 'error', 'event', 'level', 'ms', 'ok', 'ts']);
  assert.equal(a.ts, '1970-01-01T00:00:00.000Z');
  assert.doesNotMatch(lines[0].line, /secret question|answer|sk-abc|sk-proj/);
  const b = JSON.parse(lines[1].line);
  assert.equal(b.level, 'error');
  assert.equal(b.msg, 'WebApp error [ab12]');
  assert.doesNotMatch(lines[1].line, /sk-ant/);
  // Text format keeps the human sentence first.
  const t = [];
  createLogger({ sink: (l, line) => t.push(line), format: 'text' }).info('listening', 'Listening on http://127.0.0.1:1', { port: 1 });
  assert.equal(t[0], 'Listening on http://127.0.0.1:1 port=1');
});

test('JSON mode turns leftover console lines into JSON and drops banner rules', async () => {
  const { useJsonConsole } = await import('../log.mjs');
  const saved = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  const writes = [];
  const w = process.stdout.write;
  const we = process.stderr.write;
  process.stdout.write = (s) => (writes.push(String(s)), true);
  process.stderr.write = (s) => (writes.push(String(s)), true);
  try {
    assert.equal(useJsonConsole({ VIRELIA_LOG_FORMAT: 'text' }), false);
    assert.equal(useJsonConsole({ VIRELIA_LOG_FORMAT: 'json' }), true);
    console.log('============');
    console.log('');
    console.log('  App URL:', 'http://127.0.0.1:1');
    console.error('Bot error with key sk-proj-abcdefghijklmnop');
  } finally {
    Object.assign(console, saved);
    process.stdout.write = w;
    process.stderr.write = we;
  }
  assert.equal(writes.length, 2);
  const a = JSON.parse(writes[0]);
  assert.equal(a.event, 'console');
  assert.equal(a.msg, 'App URL: http://127.0.0.1:1');
  assert.doesNotMatch(writes[1], /sk-proj/);
});
