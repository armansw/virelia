// Server-side sessions and short-lived tickets.
//
// Every bearer token names a session record kept in <hubDir>/auth-sessions.json,
// so logout, "sign out everywhere", blocking a user and changing the passphrase
// revoke tokens immediately. URLs never carry a session token: EventSource and
// media elements use tickets that are bound to one purpose and one path, expire
// within minutes and die with their session. Login links carry a one-time login
// ticket that is exchanged for a session.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const SESSION_TTL_SEC = 7 * 86_400; // absolute lifetime
export const SESSION_IDLE_SEC = 86_400; // revoked after a day without use
export const TICKET_TTL_SEC = { events: 60, media: 600 };
export const LOGIN_TICKET_TTL_SEC = 120;

const nowSec = () => Math.floor(Date.now() / 1000);

export function signToken(claims, key) {
  if (!key) throw new Error('A signing key is required');
  const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const sig = createHmac('sha256', `AgentHubToken:${key}`).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function readSignedToken(token, key) {
  if (!token || !key || typeof token !== 'string' || !token.includes('.')) return null;
  const [payload, sig, extra] = token.split('.');
  if (!payload || !sig || extra !== undefined) return null;
  const expected = createHmac('sha256', `AgentHubToken:${key}`).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!parsed?.uid || !parsed?.exp || nowSec() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

// A one-time login ticket. Needs only the signing key, so the desktop launcher
// can mint one without talking to the server.
export function issueLoginTicket(uid, key, ttlSec = LOGIN_TICKET_TTL_SEC) {
  return signToken({ typ: 'l', uid: String(uid), n: randomBytes(12).toString('hex'), exp: nowSec() + ttlSec }, key);
}

export function createAuthStore({ file, signingKey }) {
  if (!signingKey || String(signingKey).length < 32) throw new Error('createAuthStore needs a random signing key (no default).');
  let state = { v: 1, sessions: {}, usedNonces: {}, passwordFingerprint: '' };
  try {
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      state = {
        v: 1,
        sessions: parsed.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {},
        usedNonces: parsed.usedNonces && typeof parsed.usedNonces === 'object' ? parsed.usedNonces : {},
        passwordFingerprint: String(parsed.passwordFingerprint || ''),
      };
    }
  } catch {
    // A damaged session file only signs everyone out; it holds no secrets.
  }

  function prune() {
    const t = nowSec();
    for (const [sid, s] of Object.entries(state.sessions)) {
      if (s.exp <= t || s.lastSeenAt + SESSION_IDLE_SEC <= t) delete state.sessions[sid];
    }
    for (const [n, exp] of Object.entries(state.usedNonces)) if (exp <= t) delete state.usedNonces[n];
  }

  function save() {
    prune();
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    renameSync(tmp, file);
  }

  function liveSession(sid, uid) {
    const s = state.sessions[sid];
    const t = nowSec();
    if (!s || String(s.uid) !== String(uid) || s.exp <= t || s.lastSeenAt + SESSION_IDLE_SEC <= t) return null;
    return s;
  }

  function consumeNonce(n, exp) {
    if (!n || state.usedNonces[n]) return false;
    state.usedNonces[n] = exp;
    save();
    return true;
  }

  function issueSession(uid, { method = 'password', ttlSec = SESSION_TTL_SEC, ua = '' } = {}) {
    const sid = randomBytes(16).toString('hex');
    const t = nowSec();
    const exp = t + ttlSec;
    state.sessions[sid] = { uid: String(uid), method, createdAt: t, lastSeenAt: t, exp, ua: String(ua).slice(0, 160) };
    save();
    return { token: signToken({ typ: 's', uid: String(uid), sid, exp }, signingKey), sid, exp };
  }

  function verifySession(token) {
    const claims = readSignedToken(token, signingKey);
    if (!claims || claims.typ !== 's' || !claims.sid) return null;
    const s = liveSession(claims.sid, claims.uid);
    if (!s) return null;
    const t = nowSec();
    if (t - s.lastSeenAt > 300) {
      s.lastSeenAt = t;
      save();
    }
    return { uid: String(claims.uid), sid: claims.sid };
  }

  // For long-lived streams: is this session still valid (not revoked,
  // expired or idle)? Doesn't extend it.
  function isSessionLive(sid, uid) {
    return Boolean(liveSession(sid, uid));
  }

  function revoke(sid) {
    if (!state.sessions[sid]) return false;
    delete state.sessions[sid];
    save();
    return true;
  }

  function revokeAll(uid) {
    let n = 0;
    for (const [sid, s] of Object.entries(state.sessions)) {
      if (String(s.uid) === String(uid)) {
        delete state.sessions[sid];
        n += 1;
      }
    }
    save();
    return n;
  }

  function listSessions(uid) {
    prune();
    return Object.entries(state.sessions)
      .filter(([, s]) => String(s.uid) === String(uid))
      .map(([sid, s]) => ({ sid, method: s.method, createdAt: s.createdAt, lastSeenAt: s.lastSeenAt, ua: s.ua }));
  }

  // Tickets are tied to a live session, one purpose and one exact path.
  function issueTicket({ uid, sid, purpose, path }) {
    const ttl = TICKET_TTL_SEC[purpose];
    if (!ttl) throw new Error(`Unknown ticket purpose: ${purpose}`);
    const exp = nowSec() + ttl;
    const ticket = signToken({ typ: 't', uid: String(uid), sid: sid || '', p: purpose, path: String(path), n: randomBytes(9).toString('hex'), exp }, signingKey);
    return { ticket, exp };
  }

  function verifyTicket(ticket, { purpose, path }) {
    const c = readSignedToken(ticket, signingKey);
    if (!c || c.typ !== 't' || c.p !== purpose || c.path !== String(path)) return null;
    if (c.sid && !liveSession(c.sid, c.uid)) return null;
    // Event-stream tickets work once; media tickets cover the range requests
    // a <video> element makes for one file.
    if (purpose === 'events' && !consumeNonce(c.n, c.exp)) return null;
    return { uid: String(c.uid), sid: c.sid || null };
  }

  function consumeLoginTicket(ticket) {
    const c = readSignedToken(ticket, signingKey);
    if (!c || c.typ !== 'l' || !c.n) return null;
    if (!consumeNonce(c.n, c.exp)) return null;
    return String(c.uid);
  }

  // Changing the passphrase signs the owner out everywhere.
  function syncPasswordFingerprint(password, ownerUid) {
    if (!password) return false;
    const fp = createHmac('sha256', `pw-fingerprint:${signingKey}`).update(String(password).trim()).digest('hex');
    if (state.passwordFingerprint === fp) return false;
    const changed = Boolean(state.passwordFingerprint);
    state.passwordFingerprint = fp;
    if (changed) revokeAll(ownerUid);
    else save();
    return changed;
  }

  return {
    issueSession,
    verifySession,
    isSessionLive,
    revoke,
    revokeAll,
    listSessions,
    issueTicket,
    verifyTicket,
    issueLoginTicket: (uid, ttlSec) => issueLoginTicket(uid, signingKey, ttlSec),
    consumeLoginTicket,
    syncPasswordFingerprint,
  };
}

// Per-key exponential backoff for credential checks (passphrase, invite codes,
// login links, elevation). After `freeAttempts` failures each further failure
// doubles the wait, up to `maxDelayMs`. A global window caps total failures so
// a distributed guesser is slowed down too; callers may exempt unguessable
// credentials (login tickets) from the global cap so the owner keeps a way in.
export function createRateLimiter({
  freeAttempts = 5,
  baseDelayMs = 2000,
  maxDelayMs = 15 * 60_000,
  forgetAfterMs = 60 * 60_000,
  globalWindowMs = 10 * 60_000,
  globalMaxFailures = 200,
} = {}) {
  const entries = new Map(); // key -> { failures, lockedUntil, lastAt }
  let globalFailures = [];

  function sweep(now) {
    if (entries.size > 10_000) {
      for (const [k, e] of entries) if (now - e.lastAt > forgetAfterMs) entries.delete(k);
    }
    globalFailures = globalFailures.filter((t) => now - t < globalWindowMs);
  }

  function check(keys, { global = true } = {}) {
    const now = Date.now();
    sweep(now);
    let wait = 0;
    for (const key of [].concat(keys).filter(Boolean)) {
      const e = entries.get(key);
      if (e && now - e.lastAt > forgetAfterMs) entries.delete(key);
      else if (e && e.lockedUntil > now) wait = Math.max(wait, e.lockedUntil - now);
    }
    if (global && globalFailures.length >= globalMaxFailures) {
      wait = Math.max(wait, globalWindowMs - (now - globalFailures[0]));
    }
    return wait > 0 ? { ok: false, retryAfterSec: Math.ceil(wait / 1000) } : { ok: true };
  }

  function fail(keys) {
    const now = Date.now();
    globalFailures.push(now);
    for (const key of [].concat(keys).filter(Boolean)) {
      const e = entries.get(key) || { failures: 0, lockedUntil: 0, lastAt: now };
      e.failures += 1;
      e.lastAt = now;
      if (e.failures >= freeAttempts) {
        e.lockedUntil = now + Math.min(maxDelayMs, baseDelayMs * 2 ** (e.failures - freeAttempts));
      }
      entries.set(key, e);
    }
  }

  function succeed(keys) {
    for (const key of [].concat(keys).filter(Boolean)) entries.delete(key);
  }

  return { check, fail, succeed };
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

// The client address for rate limiting. Behind the local reverse proxy / SSH
// tunnel every request comes from loopback, so only then is the right-most
// X-Forwarded-For entry (the one the proxy appended) trusted.
export function clientIp(req, { trustProxy = process.env.VIRELIA_TRUST_PROXY !== '0' } = {}) {
  const remote = String(req.socket?.remoteAddress || '');
  const xff = String(req.headers?.['x-forwarded-for'] || '');
  if (trustProxy && LOOPBACK.has(remote) && xff) {
    const last = xff.split(',').map((s) => s.trim()).filter(Boolean).pop();
    if (last) return last;
  }
  return remote || 'unknown';
}

// What a reverse proxy or CDN adds on the way: any of these means the request
// did not start on this machine.
const FORWARDED = /^(x-forwarded(-.+)?|x-real-ip|x-client-ip|x-cluster-client-ip|x-original-.+|true-client-ip|forwarded|via|cf-.+|cdn-loop|fly-.+|fastly-.+|tailscale-.+|x-envoy-.+|x-amzn-.+|x-tunnel-.+)$/i;

/**
 * True for a request made directly on this machine: a loopback socket, a
 * loopback Host (which also stops DNS rebinding), a loopback Origin when the
 * browser sends one, and no trace of a proxy. The desktop shells open
 * http://127.0.0.1:<port>, and so does `ssh -L`, which is therefore as good as
 * sitting at the computer. A proxy on this machine that rewrites Host and
 * Origin and adds no header cannot be told apart.
 */
export function isDirectLocalRequest(req) {
  const remote = String(req.socket?.remoteAddress || '');
  if (!/^(::1|(::ffff:)?127(\.\d{1,3}){3})$/.test(remote)) return false;
  // Browsers speak HTTP/1.1 here; HTTP/1.0 is what nginx uses towards a backend.
  if (req.httpVersion !== '1.1') return false;
  if (Object.keys(req.headers || {}).some((h) => FORWARDED.test(h))) return false;
  const loopbackHost = (h) => /^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/i.test(h);
  if (!loopbackHost(String(req.headers?.host || ''))) return false;
  const origin = req.headers?.origin;
  return origin === undefined || (/^http:\/\//i.test(origin) && loopbackHost(origin.slice(7)));
}
