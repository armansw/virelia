// Web Push without a third-party service: the server signs (VAPID, RFC 8292)
// and encrypts (aes128gcm, RFC 8291) each message itself and posts it to the
// push service of the subscriber's own browser (Google FCM for Chrome/Edge,
// Mozilla autopush for Firefox, Apple for Safari, WNS for legacy Edge). The
// push service only sees ciphertext.
//
// Only node:crypto is used; there is no dependency.
import { createECDH, createPrivateKey, hkdfSync, createCipheriv, randomBytes, sign } from 'node:crypto';

export const b64u = (buf) => Buffer.from(buf).toString('base64url');
export const fromB64u = (s) => Buffer.from(String(s || ''), 'base64url');

/** A new VAPID key pair: P-256, public key uncompressed (65 bytes), both base64url. */
export function generateVapidKeys() {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return { publicKey: b64u(ecdh.getPublicKey()), privateKey: b64u(ecdh.getPrivateKey()) };
}

export function isValidVapidKeys(k) {
  return Boolean(k) && fromB64u(k.publicKey).length === 65 && fromB64u(k.privateKey).length === 32;
}

// Push services of the major browsers. A subscription endpoint must be
// https on one of these (or a subdomain), so a stored subscription can never
// make the server post to an internal or arbitrary address.
export const PUSH_HOSTS = ['fcm.googleapis.com', 'android.googleapis.com', 'push.services.mozilla.com', 'push.apple.com', 'notify.windows.com'];

export function pushEndpointError(endpoint, extraHosts = []) {
  let u;
  try {
    u = new URL(String(endpoint || ''));
  } catch {
    return 'The push endpoint is not a URL.';
  }
  if (u.protocol !== 'https:') return 'The push endpoint must be https.';
  if (u.username || u.password) return 'The push endpoint must not carry credentials.';
  if (u.port && u.port !== '443') return 'The push endpoint must use the default https port.';
  const host = u.hostname.toLowerCase();
  const ok = [...PUSH_HOSTS, ...extraHosts].some((h) => host === h || host.endsWith(`.${h}`));
  return ok ? '' : `Push service ${host} is not a known browser push service.`;
}

/** Validate a browser PushSubscription JSON ({endpoint, keys:{p256dh, auth}}). */
export function subscriptionError(sub, extraHosts = []) {
  if (!sub || typeof sub !== 'object') return 'Missing subscription.';
  const endErr = pushEndpointError(sub.endpoint, extraHosts);
  if (endErr) return endErr;
  if (String(sub.endpoint).length > 1024) return 'The push endpoint is too long.';
  if (fromB64u(sub.keys?.p256dh).length !== 65) return 'The subscription key (p256dh) is invalid.';
  const auth = fromB64u(sub.keys?.auth);
  if (auth.length < 16 || auth.length > 32) return 'The subscription secret (auth) is invalid.';
  return '';
}

/**
 * Encrypt one payload for one subscription (RFC 8291, aes128gcm, one record).
 * `salt` and `serverKeys` are only passed by tests.
 */
export function encryptPayload(plaintext, { p256dh, auth }, { salt = randomBytes(16), serverKeys = null } = {}) {
  const uaPublic = fromB64u(p256dh);
  const authSecret = fromB64u(auth);
  const as = createECDH('prime256v1');
  if (serverKeys) as.setPrivateKey(serverKeys);
  else as.generateKeys();
  const asPublic = as.getPublicKey();
  const shared = as.computeSecret(uaPublic);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync('sha256', shared, authSecret, keyInfo, 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  // 0x02: padding delimiter of the last (only) record.
  const body = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(plaintext), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body]);
}

/** VAPID Authorization header for an endpoint (ES256 JWT, 12 h). */
export function vapidAuthorization(endpoint, vapid, { subject = 'https://github.com/armansw/virelia', now = Date.now() } = {}) {
  const pub = fromB64u(vapid.publicKey);
  const key = createPrivateKey({
    key: { kty: 'EC', crv: 'P-256', d: vapid.privateKey, x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) },
    format: 'jwk',
  });
  const header = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const claims = b64u(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject }));
  const sig = sign('sha256', Buffer.from(`${header}.${claims}`), { key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${header}.${claims}.${b64u(sig)}, k=${vapid.publicKey}`;
}

/**
 * Send one push. Resolves {ok, status, gone}: `gone` means the browser
 * dropped the subscription (404/410) and it should be deleted.
 */
export async function sendPush(sub, payload, vapid, { fetchImpl = fetch, ttl = 24 * 3600, urgency = 'normal', subject, timeoutMs = 10_000, extraHosts = [] } = {}) {
  const err = subscriptionError(sub, extraHosts);
  if (err) return { ok: false, status: 0, gone: true, error: err };
  const body = encryptPayload(Buffer.from(JSON.stringify(payload)), sub.keys);
  try {
    const res = await fetchImpl(sub.endpoint, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        Authorization: vapidAuthorization(sub.endpoint, vapid, subject ? { subject } : {}),
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: String(ttl),
        Urgency: urgency,
      },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const status = res.status;
    try {
      await res.arrayBuffer();
    } catch {}
    return { ok: status >= 200 && status < 300, status, gone: status === 404 || status === 410 };
  } catch (e) {
    return { ok: false, status: 0, gone: false, error: e?.name === 'TimeoutError' ? 'timeout' : 'network' };
  }
}
