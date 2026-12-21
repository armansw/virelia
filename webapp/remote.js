// Remote control, browser side: this browser's identity, pairing with a
// computer, and the encrypted channel to it through the hub.
//
// The signing key is made here and cannot be exported (IndexedDB holds a
// non-extractable CryptoKey). The computer's public key is pinned at pairing.
// Being signed in to the hub is not enough to open a computer: the computer
// also asks for a WebAuthn check (Face ID, fingerprint, screen lock).
import {
  approvalChallenge, b64u, checkComputerAnswer, deviceId, finishHandshake, generateIdentity, macControllerClaim, pairingKeys, randomId, startHandshake, unb64u, unlockChallenge, windowChallenge,
} from './remote-crypto.js';

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const oops = (message, code, status = 0) => Object.assign(new Error(message), { code, status });

// ---------------------------------------------------------------- storage
let dbPromise = null;
function db() {
  return (dbPromise ||= new Promise((ok, no) => {
    const r = indexedDB.open('virelia-remote', 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore('identity');
      r.result.createObjectStore('computers');
    };
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(oops('This browser does not allow storing the device key. Leave private browsing and try again.', 'STORAGE'));
  }));
}
async function idb(store, mode, fn) {
  const t = (await db()).transaction(store, mode);
  return new Promise((ok, no) => {
    const r = fn(t.objectStore(store));
    t.oncomplete = () => ok(r?.result);
    t.onerror = t.onabort = () => no(t.error || new Error('storage failed'));
  });
}
async function identityFor(account, create = false) {
  let me = await idb('identity', 'readonly', (s) => s.get(account));
  if (!me && create) {
    me = await generateIdentity({ extractable: false });
    await idb('identity', 'readwrite', (s) => s.put(me, account));
  }
  return me || null;
}
export const pairedComputer = (account, id) => idb('computers', 'readonly', (s) => s.get(`${account}:${id}`)).catch(() => null);
export async function forgetComputer(account, id) {
  await idb('computers', 'readwrite', (s) => s.delete(`${account}:${id}`)).catch(() => {});
}
/** Drops this browser's key and pairings for an account (sign out of all devices). */
export async function forgetAccount(account) {
  await idb('identity', 'readwrite', (s) => s.delete(account)).catch(() => {});
  await idb('computers', 'readwrite', (s) => s.delete(IDBKeyRange.bound(`${account}:`, `${account}:￿`))).catch(() => {});
}
export async function myDeviceId(account) {
  return (await identityFor(account).catch(() => null))?.id || '';
}

// ---------------------------------------------------------------- passkeys
export async function canCheckUser() {
  try {
    return Boolean(await window.PublicKeyCredential?.isUserVerifyingPlatformAuthenticatorAvailable?.());
  } catch {
    return false;
  }
}
async function createPasskey(computerName) {
  const cred = await navigator.credentials.create({
    publicKey: {
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      rp: { id: location.hostname, name: 'Virelia' },
      user: { id: crypto.getRandomValues(new Uint8Array(16)), name: `Virelia: ${computerName}`, displayName: `Virelia: ${computerName}` },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'preferred' },
      attestation: 'none',
      timeout: 120_000,
    },
  });
  const spki = cred?.response?.getPublicKey?.();
  if (!spki) throw oops('This browser cannot share the check with your computer. Update it, or pair without the check (chat only).', 'NO_PASSKEY');
  return { id: b64u(cred.rawId), spki: b64u(spki), alg: cred.response.getPublicKeyAlgorithm() };
}
async function assertUser(credentialId, challenge) {
  let cred;
  try {
    cred = await navigator.credentials.get({
      publicKey: { challenge, rpId: location.hostname, allowCredentials: [{ type: 'public-key', id: unb64u(credentialId) }], userVerification: 'required', timeout: 120_000 },
    });
  } catch (err) {
    throw oops(err?.name === 'NotAllowedError' ? 'The check was cancelled or timed out.' : 'This device could not do the check.', 'CHECK_CANCELLED');
  }
  const r = cred.response;
  return { id: b64u(cred.rawId), authData: b64u(r.authenticatorData), clientData: b64u(r.clientDataJSON), sig: b64u(r.signature) };
}

// ---------------------------------------------------------------- pairing
/** What the code belongs to. `api` is the app's own hub API function. */
export async function lookupPairing(api, code) {
  const keys = await pairingKeys(code);
  const info = await api('/api/devices/pair/lookup', { method: 'POST', json: { lookup: keys.lookup } });
  if ((await deviceId(info.pub)) !== info.computer) throw oops('The hub sent a wrong key for this computer. Pairing stopped.', 'BAD_KEY');
  return { ...info, keys };
}
/** Pairs after lookupPairing(); waits for the click at the computer. */
export async function pair(api, info, { name, passkey = true, onWaiting = () => {} }) {
  const cred = passkey ? await createPasskey(info.name) : null;
  const me = await identityFor(info.account, true);
  const { lookup, macKey } = info.keys;
  const claim = { lookup, account: info.account, computerPub: info.pub, controllerPub: me.pub, name, passkey: cred };
  const mac = await macControllerClaim(macKey, claim);
  await api('/api/devices/pair/claim', { method: 'POST', json: { lookup, payload: { controllerPub: me.pub, name, passkey: cred, mac } } });
  onWaiting();
  const until = Date.now() + 5 * 60_000;
  while (Date.now() < until) {
    await sleep(1200);
    let st;
    try {
      st = await api('/api/devices/pair/status', { method: 'POST', json: { lookup } });
    } catch (err) {
      if (err.status) throw err;
      continue; // a network blip
    }
    if (st.state === 'claimed') continue;
    if (st.state !== 'done') throw oops('The computer did not accept this device. Make a new code there and try again.', 'REFUSED');
    const a = st.payload || {};
    const ok = await checkComputerAnswer(macKey, String(a.mac || ''), { lookup, account: info.account, computerPub: info.pub, controllerPub: me.pub, name: String(a.name), level: String(a.level) });
    if (!ok) throw oops('The answer did not come from your computer. Pairing stopped.', 'BAD_MAC');
    await idb('computers', 'readwrite', (s) => s.put({ id: info.computer, pub: info.pub, name: a.name }, `${info.account}:${info.computer}`));
    return { id: info.computer, name: a.name, level: a.level };
  }
  throw oops('Nobody confirmed at the computer in time.', 'TIMEOUT');
}

// ---------------------------------------------------------------- channel
/**
 * A lasting connection to one computer. onState(state, info) reports
 * connecting | locked | ready | reconnecting | offline | removed | expired |
 * off | not_paired | signed_out; onEvent(name, data) gets the computer's
 * live updates. request() waits through reconnects: every request is either
 * safe to repeat or carries a clientId the computer recognises.
 */
export function openComputer({ token, account, computerId, onState, onEvent, fetchImpl = (...a) => fetch(...a) }) {
  let me = null;
  let pinned = null;
  let session = null; // {rid, channel, transcript, abort, ready}
  let lock = null; // latest {locked, nonce, credentialId, level, ...}
  let closed = false;
  let backoff = 500;
  let lastBytes = 0;
  let nextId = 1;
  let wake = null;
  const pending = new Map(); // id -> {req, ok, no, once, sentOn}
  const headers = () => ({ Authorization: `Bearer ${token()}` });

  const state = (s, info = {}) => !closed && onState(s, { ...(lock || {}), ...info });
  function stop(s, message) {
    closed = false;
    state(s, { message });
    closed = true;
    session?.abort.abort();
    for (const p of pending.values()) p.no(oops(message, s.toUpperCase()));
    pending.clear();
  }

  let sending = Promise.resolve();
  function sendFrames(s, build) {
    const run = async () => {
      if (session !== s) return;
      const frames = await build();
      for (let i = 0; i < frames.length; i += 6) {
        const body = JSON.stringify({ rid: s.rid, m: frames.slice(i, i + 6) });
        for (let attempt = 0; ; attempt++) {
          if (session !== s) return;
          try {
            const r = await fetchImpl('/api/relay/send', { method: 'POST', headers: { ...headers(), 'Content-Type': 'application/json' }, body, signal: s.abort.signal });
            if (r.ok) break;
            // The same frames are sent again; the computer drops repeats.
            if (r.status !== 429 && r.status < 500) return s.abort.abort();
          } catch {
            if (s.abort.signal.aborted) return;
          }
          if (attempt >= 5) return s.abort.abort();
          await sleep(250 * 2 ** attempt);
        }
      }
    };
    sending = sending.then(run, run);
    return sending;
  }
  function flush() {
    if (!session?.ready || lock?.locked !== false) return;
    for (const p of pending.values()) {
      if (p.sentOn === session) continue;
      p.sentOn = session;
      const s = session;
      sendFrames(s, () => s.channel.seal(p.req));
    }
  }
  function request(m, p, b, { bound = false } = {}) {
    if (closed) return Promise.reject(oops('Not connected to the computer.', 'CLOSED'));
    return new Promise((ok, no) => {
      const id = nextId++;
      // `bound` requests answer a challenge of this very channel: they are
      // never repeated on another one.
      const entry = { req: { id, m, p, ...(b === undefined ? {} : { b }) }, ok, no, bound, sentOn: null };
      pending.set(id, entry);
      if (bound) {
        const s = session;
        if (!s?.ready) {
          pending.delete(id);
          return no(oops('The connection dropped. Try again.', 'DROPPED'));
        }
        entry.sentOn = s;
        sendFrames(s, () => s.channel.seal(entry.req));
      } else flush();
    });
  }

  function onMessage(msg) {
    if (msg.ev === 'lock') {
      const was = lock?.locked;
      lock = msg.data;
      state(lock.locked ? 'locked' : 'ready', { resumed: was === false });
      if (!lock.locked) flush();
      return;
    }
    if (msg.ev) return onEvent(msg.ev, msg.data);
    const p = pending.get(msg.id);
    if (!p) return;
    if (msg.status === 423 && !p.bound) {
      p.sentOn = null; // sent again once unlocked
      return;
    }
    pending.delete(msg.id);
    if (msg.status >= 200 && msg.status < 300) p.ok(msg.body);
    else p.no(Object.assign(oops(msg.body?.error || `HTTP ${msg.status}`, msg.body?.code || '', msg.status), { data: msg.body || {} }));
  }

  async function connectOnce() {
    const s = { abort: new AbortController(), ready: false };
    session = s;
    lastBytes = Date.now();
    const res = await fetchImpl(`/api/relay/open?computer=${encodeURIComponent(computerId)}&controller=${encodeURIComponent(me.id)}`, { headers: headers(), signal: s.abort.signal, cache: 'no-store' });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      if (res.status === 401) return stop('signed_out', 'Sign in again.');
      if (data.code === 'REMOVED') return stop('removed', 'This computer was removed from your account.');
      if (data.code === 'NOT_PAIRED') return stop('removed', 'This device was signed out. Pair it again at the computer.');
      throw oops(data.error || 'The hub cannot be reached.', data.code || 'HUB', res.status);
    }
    const watchdog = setInterval(() => Date.now() - lastBytes > 40_000 && s.abort.abort(), 5000);
    try {
      const reader = res.body.getReader();
      const td = new TextDecoder();
      let buf = '';
      let hs = null;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        lastBytes = Date.now();
        buf += td.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (!line.startsWith('data: ')) continue;
          const ev = JSON.parse(line.slice(6));
          if (ev.t === 'ready') {
            s.rid = ev.rid;
            hs = await startHandshake({ identity: me, account, computerId });
            sendFrames(s, async () => [hs.hello]);
          } else if (ev.t === 'gone') {
            if (ev.reason === 'removed') return stop('removed', 'Access was removed. Pair this device again at the computer.');
            if (ev.reason === 'signed_out') return stop('signed_out', 'Sign in again.');
            if (ev.reason === 'offline') throw oops('The computer went offline.', 'OFFLINE');
            return;
          } else if (ev.t === 'm') {
            const m = ev.m;
            if (m.t === 'refused' && !s.ready) {
              const why = { unknown: 'removed', expired: 'expired', off: 'off' }[m.reason];
              if (why === 'removed') return stop('removed', 'This device was removed at the computer. Pair it again there.');
              if (why === 'expired') return stop('expired', 'This device was not used for a while, so the computer dropped it. Pair it again there.');
              if (why === 'off') throw oops('Remote control is turned off at the computer.', 'OFF');
              throw oops('The computer refused the connection.', 'REFUSED');
            }
            if (m.t === 'welcome' && hs && !s.channel) {
              const f = await finishHandshake({ identity: me, hello: hs.hello, eph: hs.eph, welcome: m, computerPub: pinned.pub });
              Object.assign(s, { channel: f.channel, transcript: f.transcript, ready: true });
              backoff = 500;
              lock = null;
              sendFrames(s, async () => [f.finish]);
            } else if (m.t === 'f' && s.ready) {
              let msg;
              try {
                msg = await s.channel.open(m);
              } catch (err) {
                if (err.code === 'replay') continue;
                throw oops('The connection was interrupted.', 'CHANNEL');
              }
              if (msg !== undefined) onMessage(msg);
            }
          }
        }
      }
    } finally {
      clearInterval(watchdog);
    }
  }

  async function run() {
    me = await identityFor(account);
    pinned = await pairedComputer(account, computerId);
    if (!me || !pinned) return stop('not_paired', 'This browser is not paired with the computer.');
    state('connecting');
    while (!closed) {
      let why = 'reconnecting';
      try {
        await connectOnce();
      } catch (err) {
        if (closed) return;
        why = err.code === 'OFFLINE' ? 'offline' : err.code === 'OFF' ? 'off' : 'reconnecting';
      }
      if (closed) return;
      const s = session;
      session = null;
      s?.abort.abort();
      for (const [id, p] of pending) {
        p.sentOn = null;
        if (p.bound) {
          pending.delete(id);
          p.no(oops('The connection dropped. Try again.', 'DROPPED'));
        }
      }
      state(why);
      await Promise.race([sleep(backoff * (0.6 + Math.random() * 0.8)), new Promise((ok) => (wake = ok))]);
      backoff = Math.min(20_000, backoff * 1.8);
    }
  }
  // Back in the foreground or online: do not wait for a timeout.
  const nudge = () => {
    if (document.visibilityState !== 'visible') return;
    backoff = 500;
    if (session && Date.now() - lastBytes > 20_000) session.abort.abort();
    wake?.();
  };
  document.addEventListener('visibilitychange', nudge);
  window.addEventListener('online', nudge);
  const wentOffline = () => session?.abort.abort();
  window.addEventListener('offline', wentOffline);
  run().catch((err) => stop('removed', err.message));

  return {
    request,
    /** Must be called from a tap or click: asks the device to check the person. */
    async unlock() {
      const s = session;
      const l = lock;
      if (!s?.ready || !l?.locked) return;
      const assertion = await assertUser(l.credentialId, await unlockChallenge(s.transcript, me.id, l.nonce));
      await request('POST', '/unlock', { nonce: l.nonce, assertion }, { bound: true });
    },
    challenge: (approvalId) => request('POST', `/api/approvals/${approvalId}/challenge`, undefined, { bound: true }).then((c) => ({ ...c, transcript: session?.transcript })),
    /** One check, then routine approvals on this connection need only a tap for a while. */
    async openWindow() {
      const t = session?.transcript;
      const { nonce } = await request('POST', '/api/approvals/window/challenge', undefined, { bound: true });
      const assertion = await assertUser(lock?.credentialId || '', await windowChallenge(t || '', me.id, nonce));
      return request('POST', '/api/approvals/window', { nonce, assertion }, { bound: true });
    },
    /** Approves exactly `c.action`, the one shown to the person. */
    async approve(approvalId, c, { exact = true } = {}) {
      if (!exact) return request('POST', `/api/approvals/${approvalId}/approve`, {}, { bound: true });
      const assertion = await assertUser(lock?.credentialId || '', await approvalChallenge(c.transcript, me.id, approvalId, c.action, c.nonce));
      return request('POST', `/api/approvals/${approvalId}/approve`, { nonce: c.nonce, assertion }, { bound: true });
    },
    info: () => lock,
    drop: () => session?.abort.abort(), // tests: a lost connection
    close() {
      closed = true;
      session?.abort.abort();
      session = null;
      wake?.();
      document.removeEventListener('visibilitychange', nudge);
      window.removeEventListener('online', nudge);
      window.removeEventListener('offline', wentOffline);
      for (const p of pending.values()) p.no(oops('Closed.', 'CLOSED'));
      pending.clear();
    },
  };
}
export { randomId };
