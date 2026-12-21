// Verifies WebAuthn assertions at the computer (remote control). The computer
// decides what counts: the expected origin and rpId come from the hub address
// it stored, the challenge from its own nonce and channel, the public key from
// the pairing. signCount is ignored on purpose: synced passkeys report 0.
import { createHash, createPublicKey, timingSafeEqual, verify as cryptoVerify } from 'node:crypto';

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
// COSE algorithms: ES256, RS256 (Windows Hello), EdDSA.
const ALGS = { '-7': 'ec', '-257': 'rsa', '-8': 'ed25519' };
const fromB64u = (s) => Buffer.from(String(s || ''), 'base64url');
const same = (a, b) => a.length === b.length && timingSafeEqual(a, b);

/** Checks and normalises a credential offered at pairing; throws when unusable. */
export function parsePasskey(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('no credential');
  const { id, spki, alg } = raw;
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{8,1400}$/.test(id) || typeof spki !== 'string' || spki.length > 1200) throw new Error('bad credential');
  const type = ALGS[String(alg)];
  if (!type) throw new Error('unsupported credential algorithm');
  const key = createPublicKey({ key: fromB64u(spki), format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== type) throw new Error('credential key does not match its algorithm');
  if (type === 'ec' && key.asymmetricKeyDetails.namedCurve !== 'prime256v1') throw new Error('unsupported curve');
  if (type === 'rsa' && key.asymmetricKeyDetails.modulusLength < 2048) throw new Error('RSA key too short');
  return { id, spki, alg: Number(alg) };
}

/**
 * Why an assertion is not acceptable, or '' when it is.
 * `assertion`: {id, authData, clientData, sig}, all base64url.
 */
export function assertionProblem({ passkey, assertion, challenge, origin }) {
  try {
    const a = assertion || {};
    if (!passkey) return 'no passkey';
    if (typeof a.id !== 'string' || a.id !== passkey.id) return 'other credential';
    const clientRaw = fromB64u(a.clientData);
    const authData = fromB64u(a.authData);
    const client = JSON.parse(clientRaw.toString('utf8'));
    if (client.type !== 'webauthn.get') return 'wrong type';
    if (!same(fromB64u(client.challenge), Buffer.from(challenge))) return 'wrong challenge';
    if (client.origin !== origin) return 'wrong origin';
    if (client.crossOrigin === true) return 'cross-origin frame';
    if (authData.length < 37) return 'short authenticator data';
    const rpIdHash = createHash('sha256').update(new URL(origin).hostname).digest();
    if (!same(authData.subarray(0, 32), rpIdHash)) return 'wrong rpId';
    if (!(authData[32] & FLAG_UP)) return 'user not present';
    if (!(authData[32] & FLAG_UV)) return 'user not verified';
    const key = createPublicKey({ key: fromB64u(passkey.spki), format: 'der', type: 'spki' });
    const signed = Buffer.concat([authData, createHash('sha256').update(clientRaw).digest()]);
    return cryptoVerify(passkey.alg === -8 ? null : 'sha256', signed, key, fromB64u(a.sig)) ? '' : 'bad signature';
  } catch {
    return 'malformed assertion';
  }
}
