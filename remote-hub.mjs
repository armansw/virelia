// Remote control, hub side (hosted mode): which devices belong to which
// account, and a blind relay between a computer and the browsers of the same
// account. Everything relayed after the handshake is ciphertext; the hub
// never sees a pairing code, a chat or a command, and logs only ids, counts
// and states. The computer does not trust any of this (see SECURITY.md).
//
// Stored per device: id, kind, name, public key, account, created/last seen,
// and for computers the SHA-256 of their revocable credential.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { deviceId, MAX_FRAME_CHARS, verify } from './webapp/remote-crypto.js';

export const RELAY_LIMITS = {
  devicesPerAccount: 20,
  streamsPerAccount: 8,
  streamsTotal: 200,
  pairings: 200,
  pairingTtlMs: 5 * 60_000,
  bodyBytes: 600 * 1024,
  framesPerPost: 8,
  requestsPerSec: 40,
  requestBurst: 200,
  bytesPerSec: 2 * 1024 * 1024,
  byteBurst: 16 * 1024 * 1024,
  softBuffer: 512 * 1024, // ask the sender to wait
  hardBuffer: 2 * 1024 * 1024, // drop the stream
  controllerTtlMs: 90 * 86_400_000,
};

const ID = /^[A-Za-z0-9_-]{22}$/;
const PUB = /^[A-Za-z0-9_-]{87}$/;
const fail = (status, message, code = '') => Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
const sha = (s) => createHash('sha256').update(String(s)).digest('base64url');
const sameText = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};
export const cleanName = (s, fallback = 'Device') =>
  String(s || '').replace(/[\p{C}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || fallback;

export function createRemoteHub({ file, accountOf, log, limiter, limits: overrides = {}, pingMs = 15_000, now = () => Date.now() }) {
  const L = { ...RELAY_LIMITS, ...overrides };
  let devices = {}; // id -> record
  try {
    if (existsSync(file)) devices = JSON.parse(readFileSync(file, 'utf8')).devices || {};
  } catch {
    devices = {}; // a damaged file only means pairing again
  }
  const pairings = new Map(); // lookup -> pending pairing (memory only)
  const computers = new Map(); // computer id -> its open stream {res}
  const conns = new Map(); // rid -> {res, uid, sid, computer, controller}
  const buckets = new Map(); // uid -> token bucket

  function save() {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
    writeFileSync(tmp, JSON.stringify({ v: 1, devices }, null, 2), { mode: 0o600 });
    renameSync(tmp, file);
  }
  const iso = () => new Date(now()).toISOString();
  function touch(d) {
    if (now() - Date.parse(d.lastSeenAt || 0) < 60_000) return;
    d.lastSeenAt = iso();
    save();
  }
  const mine = (uid, kind) => Object.values(devices).filter((d) => d.uid === String(uid) && (!kind || d.kind === kind));

  function spend(uid, bytes) {
    const t = now();
    const b = buckets.get(uid) || { at: t, req: L.requestBurst, bytes: L.byteBurst };
    const dt = Math.max(0, (t - b.at) / 1000);
    b.at = t;
    b.req = Math.min(L.requestBurst, b.req + dt * L.requestsPerSec) - 1;
    b.bytes = Math.min(L.byteBurst, b.bytes + dt * L.bytesPerSec) - bytes;
    buckets.set(uid, b);
    if (b.req < 0 || b.bytes < 0) {
      b.req = Math.max(b.req, 0);
      b.bytes = Math.max(b.bytes, -L.bytesPerSec);
      throw fail(429, 'Too much remote traffic from this account. It continues in a moment.', 'BUSY');
    }
  }
  function sweep() {
    const t = now();
    for (const [k, p] of pairings) if (p.exp <= t) pairings.delete(k);
    for (const [k, b] of buckets) if (t - b.at > 600_000) buckets.delete(k);
    const old = Object.values(devices).filter((d) => d.kind === 'controller' && t - Date.parse(d.lastSeenAt) > L.controllerTtlMs);
    if (old.length) {
      for (const d of old) delete devices[d.id];
      save();
    }
  }

  // ---- streams (server-sent events: one JSON object per event)
  function push(res, obj) {
    if (res.writableEnded || res.destroyed) return false;
    res.write(`data: ${JSON.stringify(obj)}\n\n`);
    return true;
  }
  function openStream(res, onClose) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.on('close', onClose);
    res.on('error', () => {});
  }
  function end(res, reason) {
    push(res, { t: 'gone', reason });
    res.end();
  }
  function dropConn(rid, reason, { tellComputer = true } = {}) {
    const c = conns.get(rid);
    if (!c) return;
    conns.delete(rid);
    end(c.res, reason);
    if (tellComputer) {
      const pc = computers.get(c.computer);
      if (pc) push(pc.res, { t: 'close', rid });
    }
  }
  function dropComputer(id, reason) {
    const pc = computers.get(id);
    if (pc) {
      computers.delete(id);
      end(pc.res, reason);
    }
    for (const [rid, c] of conns) if (c.computer === id) dropConn(rid, reason === 'removed' ? 'removed' : 'offline', { tellComputer: false });
  }
  const pings = setInterval(() => {
    sweep();
    for (const [id, pc] of computers) {
      if (!devices[id] || !accountOf(devices[id].uid)) dropComputer(id, 'removed');
      else if (pc.res.writableLength > L.hardBuffer) dropComputer(id, 'slow');
      else push(pc.res, { t: 'ping' });
    }
    for (const [rid, c] of conns) {
      if (!c.live()) dropConn(rid, 'signed_out');
      else push(c.res, { t: 'ping' });
    }
  }, pingMs);
  pings.unref?.();

  // ---- pairing (memory only; nothing here is secret or trusted)
  /** Called by a computer. `credential` is present once it is linked to an account. */
  async function startPairing({ body, credential, ip }) {
    sweep();
    const gate = limiter.check([`relay-pair:${ip}`], { global: false });
    if (!gate.ok) throw fail(429, `Too many pairing attempts. Try again in ${gate.retryAfterSec}s.`);
    limiter.fail([`relay-pair:${ip}`]); // every start counts; a finished pairing clears it
    const { lookup, pub, name, at, sig } = body || {};
    if (!ID.test(lookup || '') || !PUB.test(pub || '') || typeof sig !== 'string') throw fail(400, 'Bad pairing request.');
    // Proof that the caller holds the key, so nobody can re-link another computer's id.
    if (Math.abs(now() - Number(at)) > 10 * 60_000) throw fail(400, "This computer's clock is more than 10 minutes off. Correct it and try again.");
    if (!(await verify(pub, sig, 'pair-start', lookup, String(at)))) throw fail(400, 'Bad pairing request.');
    if (pairings.size >= L.pairings || pairings.has(lookup)) throw fail(429, 'Too many pairings are open. Try again in a few minutes.');
    const linked = credential ? computerByCredential(credential) : null;
    if (credential && !linked) throw fail(401, 'This computer is no longer linked to an account here.', 'UNLINKED');
    const poll = randomBytes(32).toString('base64url');
    const id = await deviceId(pub);
    if (linked && linked.id !== id) throw fail(400, 'Bad pairing request.');
    for (const [k, p] of pairings) if (p.id === id) pairings.delete(k); // one at a time per computer
    pairings.set(lookup, { lookup, id, pub, name: cleanName(name, 'Computer'), uid: linked?.uid || '', poll, state: 'waiting', exp: now() + L.pairingTtlMs, ip });
    return { poll, expiresInSec: Math.round(L.pairingTtlMs / 1000) };
  }
  function pairingByPoll(poll) {
    sweep();
    for (const p of pairings.values()) if (sameText(p.poll, poll)) return p;
    throw fail(404, 'This pairing has ended.', 'PAIRING_ENDED');
  }
  function pollPairing(poll) {
    const p = pairingByPoll(poll);
    return { state: p.state, ...(p.claim ? { account: p.claim.uid, accountName: p.claim.accountName, payload: p.claim.payload } : {}) };
  }
  /** The computer accepted (after its own checks and the owner's click) or refused. */
  async function finishPairing(poll, { accept, payload }) {
    const p = pairingByPoll(poll);
    if (!accept || p.state !== 'claimed') {
      p.state = 'refused';
      p.exp = Math.min(p.exp, now() + 30_000);
      return { ok: true };
    }
    const { uid, controllerPub, controllerName } = p.claim;
    const cid = await deviceId(controllerPub);
    if (devices[cid] && devices[cid].uid !== uid) throw fail(409, 'That browser belongs to another account.');
    const extra = [p.id, cid].filter((x) => devices[x]?.uid !== uid).length;
    if (mine(uid).length + extra > L.devicesPerAccount) throw fail(409, `This account already has ${L.devicesPerAccount} devices. Remove one first.`);
    let credential = '';
    if (!p.uid) {
      // First link, or a computer moving to another account (it proved its key).
      if (devices[p.id] && devices[p.id].uid !== uid) dropComputer(p.id, 'removed');
      credential = `vrc_${p.id}_${randomBytes(32).toString('base64url')}`;
      devices[p.id] = { id: p.id, kind: 'computer', name: p.name, pub: p.pub, uid, createdAt: iso(), lastSeenAt: iso(), cred: sha(credential) };
    }
    devices[cid] = { id: cid, kind: 'controller', name: controllerName, pub: controllerPub, uid, createdAt: devices[cid]?.createdAt || iso(), lastSeenAt: iso() };
    save();
    p.state = 'done';
    p.answer = payload;
    p.exp = Math.min(p.exp, now() + 60_000);
    limiter.succeed([`relay-pair:${p.ip}`]);
    log.info('relay_paired', { uid, computer: p.id, controller: cid });
    return { ok: true, account: uid, ...(credential ? { credential } : {}) };
  }
  function lookupPairing(uid, lookup) {
    sweep();
    const gate = limiter.check([`relay-claim:${uid}`], { global: false });
    if (!gate.ok) throw fail(429, `Too many attempts. Try again in ${gate.retryAfterSec}s.`);
    const p = pairings.get(String(lookup || ''));
    if (!p || p.state !== 'waiting' || (p.uid && p.uid !== String(uid))) {
      limiter.fail([`relay-claim:${uid}`]);
      throw fail(404, 'That code is not valid any more. Codes work once and for 5 minutes; make a new one at the computer.', 'PAIRING_ENDED');
    }
    return p;
  }
  function describePairing(uid, lookup) {
    const p = lookupPairing(uid, lookup);
    return { computer: p.id, pub: p.pub, name: p.name };
  }
  function claimPairing(uid, accountName, { lookup, payload }) {
    const p = lookupPairing(uid, lookup);
    if (!payload || typeof payload !== 'object' || !PUB.test(payload.controllerPub || '') || JSON.stringify(payload).length > 6000) throw fail(400, 'Bad pairing request.');
    p.state = 'claimed'; // single use: nobody can claim it again
    p.claim = { uid: String(uid), accountName, payload, controllerPub: payload.controllerPub, controllerName: cleanName(payload.name) };
    return { ok: true };
  }
  function pairingStatus(uid, lookup) {
    sweep();
    const p = pairings.get(String(lookup || ''));
    if (!p || p.claim?.uid !== String(uid)) return { state: 'ended' };
    return { state: p.state, ...(p.answer ? { payload: p.answer } : {}) };
  }

  // ---- the computer's credential: only good for the endpoints below
  function computerByCredential(raw) {
    const m = /^vrc_([A-Za-z0-9_-]{22})_([A-Za-z0-9_-]{43})$/.exec(String(raw || ''));
    const d = m && devices[m[1]];
    if (!d || d.kind !== 'computer' || !d.cred || !sameText(sha(raw), d.cred) || !accountOf(d.uid)) return null;
    return d;
  }
  function requireComputer(raw) {
    const d = computerByCredential(raw);
    if (!d) throw fail(401, 'This computer is no longer linked to an account here.', 'UNLINKED');
    return d;
  }
  function computerStream(d, res) {
    const prev = computers.get(d.id);
    if (prev) dropComputer(d.id, 'replaced');
    const entry = { res };
    computers.set(d.id, entry);
    touch(d);
    openStream(res, () => {
      if (computers.get(d.id) === entry) {
        computers.delete(d.id);
        for (const [rid, c] of conns) if (c.computer === d.id) dropConn(rid, 'offline', { tellComputer: false });
        log.info('relay_computer_offline', { computer: d.id });
      }
    });
    push(res, { t: 'ready', account: d.uid });
    log.info('relay_computer_online', { computer: d.id });
  }
  function checkFrames(list) {
    if (!Array.isArray(list) || !list.length || list.length > L.framesPerPost) throw fail(400, 'Bad relay message.');
    for (const m of list) {
      // Handshake messages and sealed frames only; strings are bounded.
      if (!m || typeof m !== 'object' || !['hello', 'welcome', 'finish', 'refused', 'f'].includes(m.t)) throw fail(400, 'Bad relay message.');
      if (typeof m.c === 'string' ? m.c.length > MAX_FRAME_CHARS : JSON.stringify(m).length > 4096) throw fail(413, 'Relay message too large.');
    }
  }
  /** {rid, m:[...]} from the computer. `wait` asks it to pause this stream. */
  function fromComputer(d, body, bytes) {
    spend(d.uid, bytes);
    const c = conns.get(String(body?.rid || ''));
    // A computer can only answer connections that were opened to it.
    if (!c || c.computer !== d.id) return { ok: false, gone: true };
    if (body.close) {
      dropConn(body.rid, 'closed', { tellComputer: false });
      return { ok: true };
    }
    checkFrames(body.m);
    if (c.res.writableLength > L.hardBuffer) {
      dropConn(body.rid, 'slow', { tellComputer: false });
      return { ok: false, gone: true };
    }
    for (const m of body.m) push(c.res, { t: 'm', m });
    return { ok: true, wait: c.res.writableLength > L.softBuffer };
  }
  function unlinkComputer(d) {
    delete devices[d.id];
    save();
    dropComputer(d.id, 'removed');
  }

  // ---- controllers (a signed-in browser session of the same account)
  function open({ uid, sid, live, computer, controller, res }) {
    spend(String(uid), 0);
    const pc = devices[String(computer)];
    const ctl = devices[String(controller)];
    if (!pc || pc.kind !== 'computer' || pc.uid !== String(uid)) throw fail(404, 'This computer is not linked to your account.', 'REMOVED');
    if (!ctl || ctl.kind !== 'controller' || ctl.uid !== String(uid)) throw fail(403, 'This browser is not paired. Pair it at the computer.', 'NOT_PAIRED');
    if (!computers.has(pc.id)) throw fail(409, 'The computer is offline.', 'OFFLINE');
    const own = [...conns].filter(([, c]) => c.uid === String(uid));
    if (conns.size >= L.streamsTotal) throw fail(503, 'Too many remote connections on this server.');
    if (own.length >= L.streamsPerAccount) dropConn(own[0][0], 'replaced');
    const rid = randomBytes(16).toString('base64url');
    conns.set(rid, { res, uid: String(uid), sid, live, computer: pc.id, controller: ctl.id });
    touch(ctl);
    openStream(res, () => {
      if (conns.has(rid)) dropConn(rid, 'closed');
    });
    push(res, { t: 'ready', rid });
    push(computers.get(pc.id).res, { t: 'open', rid });
  }
  function fromController(uid, sid, body, bytes) {
    spend(String(uid), bytes);
    const c = conns.get(String(body?.rid || ''));
    if (!c || c.uid !== String(uid) || c.sid !== sid) throw fail(410, 'This remote connection has ended.', 'GONE');
    checkFrames(body.m);
    const pc = computers.get(c.computer);
    if (!pc) throw fail(410, 'The computer is offline.', 'GONE');
    if (pc.res.writableLength > L.softBuffer) throw fail(429, 'The computer is busy.', 'BUSY');
    for (const m of body.m) push(pc.res, { t: 'm', rid: body.rid, m });
    return { ok: true };
  }

  // ---- "My devices"
  const view = (d) => ({ id: d.id, kind: d.kind, name: d.name, pub: d.pub, createdAt: d.createdAt, lastSeenAt: d.lastSeenAt, ...(d.kind === 'computer' ? { online: computers.has(d.id) } : {}) });
  function owned(uid, id) {
    const d = devices[String(id)];
    if (!d || d.uid !== String(uid)) throw fail(404, 'No such device.');
    return d;
  }
  function removeDevice(uid, id) {
    const d = owned(uid, id);
    if (d.kind === 'computer') return unlinkComputer(d);
    delete devices[d.id];
    save();
    for (const [rid, c] of conns) if (c.controller === d.id) dropConn(rid, 'removed');
    // The computers drop it too when they hear about it; they never add one.
    for (const pc of mine(uid, 'computer')) if (computers.has(pc.id)) push(computers.get(pc.id).res, { t: 'forget', controllers: [d.id] });
  }

  return {
    startPairing, pollPairing, finishPairing, describePairing, claimPairing, pairingStatus,
    requireComputer, computerStream, fromComputer, unlinkComputer,
    open, fromController,
    list: (uid) => mine(uid).map(view),
    rename(uid, id, name) {
      const d = owned(uid, id);
      d.name = cleanName(name, d.name);
      save();
      return view(d);
    },
    remove: removeDevice,
    /** "Sign out all devices": every browser of the account, not the computers. */
    removeControllers(uid) {
      const ids = mine(uid, 'controller').map((d) => d.id);
      for (const id of ids) removeDevice(uid, id);
      return ids.length;
    },
    removeAccount(uid) {
      for (const d of mine(uid)) removeDevice(uid, d.id);
    },
    /** Sign-outs: `match` gets {uid, sid}, like the live-update streams. */
    closeWhere(match) {
      for (const [rid, c] of conns) if (match({ uid: c.uid, sid: c.sid })) dropConn(rid, 'signed_out');
    },
    close() {
      clearInterval(pings);
      for (const rid of [...conns.keys()]) dropConn(rid, 'offline', { tellComputer: false });
      for (const id of [...computers.keys()]) dropComputer(id, 'restart');
    },
  };
}
