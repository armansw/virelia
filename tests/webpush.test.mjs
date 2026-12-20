import assert from 'node:assert/strict';
import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from 'node:crypto';
import test from 'node:test';
import {
  b64u,
  encryptPayload,
  fromB64u,
  generateVapidKeys,
  pushEndpointError,
  sendPush,
  subscriptionError,
  vapidAuthorization,
} from '../webpush.mjs';

// A browser's side of a subscription: its key pair and auth secret.
function browserSubscription(endpoint = 'https://fcm.googleapis.com/fcm/send/abc123') {
  const ua = createECDH('prime256v1');
  ua.generateKeys();
  const auth = randomBytes(16);
  return { ua, auth, sub: { endpoint, keys: { p256dh: b64u(ua.getPublicKey()), auth: b64u(auth) } } };
}

// RFC 8291 decryption, as the browser does it.
function decrypt(body, ua, auth) {
  const salt = body.subarray(0, 16);
  const idlen = body[20];
  const asPublic = body.subarray(21, 21 + idlen);
  const ct = body.subarray(21 + idlen);
  const shared = ua.computeSecret(asPublic);
  const info = Buffer.concat([Buffer.from('WebPush: info\0'), ua.getPublicKey(), asPublic]);
  const ikm = Buffer.from(hkdfSync('sha256', shared, auth, info, 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const d = createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  assert.equal(plain.at(-1), 2, 'last-record padding delimiter');
  return plain.subarray(0, -1).toString('utf8');
}

test('payloads are encrypted for the subscribing browser only (RFC 8291 aes128gcm)', () => {
  const { ua, auth, sub } = browserSubscription();
  const body = encryptPayload(Buffer.from('{"type":"done"}'), sub.keys);
  assert.equal(body.readUInt32BE(16), 4096);
  assert.equal(decrypt(body, ua, auth), '{"type":"done"}');
  // Another browser's keys cannot open it.
  const other = browserSubscription();
  assert.throws(() => decrypt(body, other.ua, other.auth));
});

test('VAPID header is an ES256 JWT for the push service origin, verifiable with the public key', () => {
  const vapid = generateVapidKeys();
  assert.equal(fromB64u(vapid.publicKey).length, 65);
  const h = vapidAuthorization('https://fcm.googleapis.com/fcm/send/x', vapid, { subject: 'mailto:ops@example.com', now: 1_700_000_000_000 });
  const m = h.match(/^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/);
  assert.ok(m, h);
  assert.equal(m[4], vapid.publicKey);
  const claims = JSON.parse(fromB64u(m[2]).toString());
  assert.deepEqual(claims, { aud: 'https://fcm.googleapis.com', exp: 1_700_000_000 + 12 * 3600, sub: 'mailto:ops@example.com' });
  const pub = fromB64u(vapid.publicKey);
  const key = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33)) }, format: 'jwk' });
  assert.ok(verify('sha256', Buffer.from(`${m[1]}.${m[2]}`), { key, dsaEncoding: 'ieee-p1363' }, fromB64u(m[3])));
});

test('only https endpoints of browser push services are accepted', () => {
  assert.equal(pushEndpointError('https://fcm.googleapis.com/fcm/send/x'), '');
  assert.equal(pushEndpointError('https://updates.push.services.mozilla.com/wpush/v2/x'), '');
  assert.equal(pushEndpointError('https://web.push.apple.com/abc'), '');
  assert.match(pushEndpointError('http://fcm.googleapis.com/x'), /https/);
  assert.match(pushEndpointError('https://127.0.0.1/x'), /not a known/);
  assert.match(pushEndpointError('https://fcm.googleapis.com.evil.net/x'), /not a known/);
  assert.match(pushEndpointError('https://fcm.googleapis.com:8443/x'), /port/);
  assert.match(pushEndpointError('https://u:p@fcm.googleapis.com/x'), /credentials/);
  const { sub } = browserSubscription();
  assert.equal(subscriptionError(sub), '');
  assert.match(subscriptionError({ ...sub, keys: { ...sub.keys, p256dh: 'short' } }), /p256dh/);
  assert.match(subscriptionError({ ...sub, keys: { ...sub.keys, auth: '' } }), /auth/);
});

test('sendPush posts encrypted, signed bodies and reports dropped subscriptions', async () => {
  const vapid = generateVapidKeys();
  const { ua, auth, sub } = browserSubscription();
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, init });
    return new Response(null, { status: seen.length === 1 ? 201 : 410 });
  };
  const ok = await sendPush(sub, { type: 'done', title: 'Reply ready' }, vapid, { fetchImpl });
  assert.deepEqual(ok, { ok: true, status: 201, gone: false });
  assert.equal(seen[0].url, sub.endpoint);
  assert.equal(seen[0].init.headers['Content-Encoding'], 'aes128gcm');
  assert.match(seen[0].init.headers.Authorization, /^vapid t=/);
  assert.equal(seen[0].init.redirect, 'manual');
  assert.deepEqual(JSON.parse(decrypt(seen[0].init.body, ua, auth)), { type: 'done', title: 'Reply ready' });
  const gone = await sendPush(sub, { type: 'done' }, vapid, { fetchImpl });
  assert.equal(gone.gone, true);
  // A stored subscription to a non-push host is never contacted.
  const bad = await sendPush({ ...sub, endpoint: 'https://10.0.0.5/x' }, {}, vapid, { fetchImpl });
  assert.equal(bad.ok, false);
  assert.equal(seen.length, 2);
});
