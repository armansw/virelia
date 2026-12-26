// Remote control: the cryptography shared by the computer (Node) and the
// controller (browser). Standard primitives through WebCrypto only: P-256
// ECDSA and ECDH, HKDF-SHA-256, HMAC-SHA-256, AES-256-GCM.
//
// The hub between them relays opaque frames and is not trusted. Every signed,
// hashed or MACed value is the SHA-256 of a JSON array of strings that starts
// with a purpose label and the protocol version, so a value made for one
// purpose is never valid for another.
export const PROTO = 'virelia-remote/1';
const { subtle } = globalThis.crypto;
const te = new TextEncoder();
const td = new TextDecoder('utf-8', { fatal: true });
const EC_SIGN = { name: 'ECDSA', namedCurve: 'P-256' };
const EC_DH = { name: 'ECDH', namedCurve: 'P-256' };
const SIG = { name: 'ECDSA', hash: 'SHA-256' };

export function b64u(bytes) {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function unb64u(str) {
  const s = String(str);
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error('bad base64url');
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
export const randomId = (n = 16) => b64u(globalThis.crypto.getRandomValues(new Uint8Array(n)));

/** SHA-256 over a labelled list of strings (unambiguous: JSON array). */
export async function digest(label, ...parts) {
  for (const p of parts) if (typeof p !== 'string') throw new Error(`digest(${label}): strings only`);
  return new Uint8Array(await subtle.digest('SHA-256', te.encode(JSON.stringify([label, PROTO, ...parts]))));
}

// ---------------------------------------------------------------- identities
/** A device's id is a fingerprint of its public key, so an id cannot be moved to another key. */
export async function deviceId(pub) {
  return b64u((await digest('device-id', pub)).subarray(0, 16));
}
export async function generateIdentity({ extractable = false } = {}) {
  const pair = await subtle.generateKey(EC_SIGN, extractable, ['sign', 'verify']);
  const pub = b64u(await subtle.exportKey('raw', pair.publicKey));
  return { privateKey: pair.privateKey, pub, id: await deviceId(pub) };
}
export async function importIdentity(jwk) {
  const privateKey = await subtle.importKey('jwk', jwk, EC_SIGN, false, ['sign']);
  const pub = b64u(new Uint8Array([4, ...unb64u(jwk.x), ...unb64u(jwk.y)]));
  return { privateKey, pub, id: await deviceId(pub) };
}
export async function sign(privateKey, label, ...parts) {
  return b64u(await subtle.sign(SIG, privateKey, await digest(label, ...parts)));
}
export async function verify(pub, sig, label, ...parts) {
  try {
    const key = await subtle.importKey('raw', unb64u(pub), EC_SIGN, false, ['verify']);
    return await subtle.verify(SIG, key, unb64u(sig), await digest(label, ...parts));
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- pairing
// The code is the shared secret itself: 20 Crockford base32 characters, 100
// random bits. It is only ever shown at the computer, typed, or carried in a
// URL fragment. The hub sees a one-way lookup id derived from it.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export function newPairingCode() {
  const r = globalThis.crypto.getRandomValues(new Uint8Array(20));
  return formatCode(Array.from(r, (b) => ALPHABET[b & 31]).join(''));
}
export function normalizeCode(raw) {
  const s = String(raw || '').toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  return s.length === 20 && [...s].every((c) => ALPHABET.includes(c)) ? s : '';
}
export const formatCode = (s) => String(s).replace(/(.{4})(?=.)/g, '$1-');

export async function pairingKeys(code) {
  const secret = normalizeCode(code);
  if (!secret) throw new Error('That is not a pairing code.');
  const ikm = await subtle.importKey('raw', te.encode(secret), 'HKDF', false, ['deriveBits', 'deriveKey']);
  const params = (info) => ({ name: 'HKDF', hash: 'SHA-256', salt: te.encode(PROTO), info: te.encode(info) });
  const lookup = b64u(await subtle.deriveBits(params('pairing lookup'), ikm, 128));
  const macKey = await subtle.deriveKey(params('pairing mac'), ikm, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign', 'verify']);
  return { lookup, macKey };
}
const passkeyParts = (k) => (k ? [String(k.id), String(k.spki), String(k.alg)] : ['', '', '']);
// Both MACs cover BOTH public keys, the hub account, and what the other side
// will show or enforce (names, the passkey, the level).
const controllerClaim = (c) => ['pair-controller', c.lookup, c.account, c.computerPub, c.controllerPub, c.name, ...passkeyParts(c.passkey)];
const computerAnswer = (c) => ['pair-computer', c.lookup, c.account, c.computerPub, c.controllerPub, c.name, c.level];
async function mac(key, parts) {
  return b64u(await subtle.sign('HMAC', key, await digest(...parts)));
}
async function macOk(key, tag, parts) {
  try {
    return await subtle.verify('HMAC', key, unb64u(tag), await digest(...parts));
  } catch {
    return false;
  }
}
export const macControllerClaim = (key, c) => mac(key, controllerClaim(c));
export const checkControllerClaim = (key, tag, c) => macOk(key, tag, controllerClaim(c));
export const macComputerAnswer = (key, c) => mac(key, computerAnswer(c));
export const checkComputerAnswer = (key, tag, c) => macOk(key, tag, computerAnswer(c));

// ---------------------------------------------------------------- handshake
// controller -> computer  hello   {account, controller, computer, eph, nonce, sig}
// computer   -> controller welcome {eph, nonce, sig over the transcript}
// controller -> computer  finish  {sig over the transcript}
// The transcript hash covers the protocol version, the account, both ids,
// both long-term keys, both ephemeral keys and both nonces.
async function ephemeral() {
  const pair = await subtle.generateKey(EC_DH, false, ['deriveBits']);
  return { privateKey: pair.privateKey, pub: b64u(await subtle.exportKey('raw', pair.publicKey)) };
}
const helloParts = (h) => ['hello', h.account, h.controller, h.computer, h.eph, h.nonce];
async function transcriptHash(x) {
  return b64u(await digest('transcript', x.account, x.controllerId, x.computerId, x.controllerPub, x.computerPub, x.ephC, x.nonceC, x.ephS, x.nonceS));
}

export async function startHandshake({ identity, account, computerId }) {
  const eph = await ephemeral();
  const hello = { t: 'hello', account: String(account), controller: identity.id, computer: computerId, eph: eph.pub, nonce: randomId(16) };
  hello.sig = await sign(identity.privateKey, ...helloParts(hello));
  return { hello, eph };
}

/** Computer side. The caller has already looked up `controllerPub` in its own list. */
export async function answerHandshake({ identity, account, hello, controllerPub }) {
  const h = hello || {};
  for (const k of ['account', 'controller', 'computer', 'eph', 'nonce', 'sig']) if (typeof h[k] !== 'string' || h[k].length > 200) throw new Error('bad hello');
  if (h.account !== String(account) || h.computer !== identity.id || (await deviceId(controllerPub)) !== h.controller) throw new Error('hello is for someone else');
  if (!(await verify(controllerPub, h.sig, ...helloParts(h)))) throw new Error('bad hello signature');
  const eph = await ephemeral();
  const nonce = randomId(16);
  const transcript = await transcriptHash({ account: h.account, controllerId: h.controller, computerId: h.computer, controllerPub, computerPub: identity.pub, ephC: h.eph, nonceC: h.nonce, ephS: eph.pub, nonceS: nonce });
  const welcome = { t: 'welcome', eph: eph.pub, nonce, sig: await sign(identity.privateKey, 'welcome', transcript) };
  const channel = await openChannel(eph.privateKey, h.eph, transcript, 'computer');
  return { welcome, transcript, channel, checkFinish: (m) => verify(controllerPub, String(m?.sig || ''), 'finish', transcript) };
}

export async function finishHandshake({ identity, hello, eph, welcome, computerPub }) {
  const w = welcome || {};
  const transcript = await transcriptHash({ account: hello.account, controllerId: hello.controller, computerId: hello.computer, controllerPub: identity.pub, computerPub, ephC: hello.eph, nonceC: hello.nonce, ephS: String(w.eph), nonceS: String(w.nonce) });
  if ((await deviceId(computerPub)) !== hello.computer || !(await verify(computerPub, String(w.sig || ''), 'welcome', transcript))) {
    throw new Error('The computer could not prove who it is.');
  }
  const channel = await openChannel(eph.privateKey, w.eph, transcript, 'controller');
  return { transcript, channel, finish: { t: 'finish', sig: await sign(identity.privateKey, 'finish', transcript) } };
}

// ---------------------------------------------------------------- channel
// One AES-256-GCM key per direction. The sequence number is the nonce and is
// authenticated; the receiver accepts exactly the next one. An application
// message is JSON, split into frames of at most CHUNK bytes; the first
// plaintext byte says whether more follow.
const CHUNK = 48 * 1024;
export const MAX_FRAME_CHARS = 70_000;

async function openChannel(ephPrivate, peerEph, transcript, role) {
  const peer = await subtle.importKey('raw', unb64u(peerEph), EC_DH, false, []);
  const shared = await subtle.deriveBits({ name: 'ECDH', public: peer }, ephPrivate, 256);
  const ikm = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const key = (dir, usage) =>
    subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: unb64u(transcript), info: te.encode(`${PROTO} ${dir}`) }, ikm, { name: 'AES-GCM', length: 256 }, false, [usage]);
  const [out, inn] = role === 'computer' ? ['computer>controller', 'controller>computer'] : ['controller>computer', 'computer>controller'];
  return makeChannel(await key(out, 'encrypt'), await key(inn, 'decrypt'), out, inn);
}

function gcm(dir, seq) {
  const iv = new Uint8Array(12);
  new DataView(iv.buffer).setBigUint64(4, BigInt(seq));
  return { name: 'AES-GCM', iv, additionalData: te.encode(`${PROTO}|${dir}|${seq}`), tagLength: 128 };
}

export class ChannelError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code; // 'replay' | 'gap' | 'forged' | 'size'
  }
}

function makeChannel(outKey, inKey, outDir, inDir) {
  let sent = 0;
  let received = 0;
  let parts = [];
  let partBytes = 0;
  let sealing = Promise.resolve();
  let opening = Promise.resolve();
  const serial = (prev, fn) => prev.then(fn, fn);

  async function sealNow(obj) {
    const bytes = te.encode(JSON.stringify(obj));
    const frames = [];
    for (let at = 0; at === 0 || at < bytes.length; at += CHUNK) {
      const last = at + CHUNK >= bytes.length;
      const plain = new Uint8Array(1 + Math.min(CHUNK, bytes.length - at));
      plain[0] = last ? 1 : 0;
      plain.set(bytes.subarray(at, at + CHUNK), 1);
      const seq = ++sent;
      frames.push({ t: 'f', q: seq, c: b64u(await subtle.encrypt(gcm(outDir, seq), outKey, plain)) });
    }
    return frames;
  }
  async function openNow(frame, maxBytes) {
    const seq = frame?.q;
    if (!Number.isSafeInteger(seq) || seq < 1 || typeof frame.c !== 'string') throw new ChannelError('forged', 'bad frame');
    if (seq <= received) throw new ChannelError('replay', 'frame already received');
    if (seq !== received + 1) throw new ChannelError('gap', 'a frame is missing');
    let plain;
    try {
      plain = new Uint8Array(await subtle.decrypt(gcm(inDir, seq), inKey, unb64u(frame.c)));
    } catch {
      throw new ChannelError('forged', 'frame does not authenticate');
    }
    received = seq;
    partBytes += plain.length;
    if (partBytes > maxBytes) throw new ChannelError('size', 'message too large');
    parts.push(plain.subarray(1));
    if (plain[0] !== 1) return undefined;
    const whole = new Uint8Array(partBytes - parts.length);
    let at = 0;
    for (const p of parts) {
      whole.set(p, at);
      at += p.length;
    }
    parts = [];
    partBytes = 0;
    return JSON.parse(td.decode(whole));
  }
  return {
    /** The message as frames, in order. */
    seal: (obj) => (sealing = serial(sealing, () => sealNow(obj))),
    /** The message when this frame completes one, undefined when more follow; throws ChannelError. */
    open: (frame, maxBytes = 8 * 1024 * 1024) => (opening = serial(opening, () => openNow(frame, maxBytes))),
  };
}

// ---------------------------------------------------------------- device checks
// WebAuthn challenges. Both cover the channel transcript and a nonce made by
// the computer, so an assertion cannot be replayed or moved to another channel.
export const unlockChallenge = (transcript, controllerId, nonce) => digest('unlock', transcript, controllerId, nonce);
/** Opens a short window in which routine approvals need no further check. */
export const windowChallenge = (transcript, controllerId, nonce) => digest('approve-window', transcript, controllerId, nonce);
/** One action, exactly: for commands that always need their own check. */
export async function approvalChallenge(transcript, controllerId, approvalId, action, nonce) {
  return digest('approve', transcript, controllerId, approvalId, await actionHash(action), nonce);
}
/** Hash of exactly what will run: {kind, type, target, content, cwd}. */
export async function actionHash(a) {
  return b64u(await digest('action', String(a.kind), String(a.type), String(a.target), String(a.content || ''), String(a.cwd || '')));
}
