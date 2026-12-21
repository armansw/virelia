// Remote control, computer side: links this Virelia to a hub account, pairs
// controllers, and answers them over end-to-end encrypted channels that run
// through the hub. All connections are outbound HTTPS.
//
// This side makes every decision: who a controller is (its key, from the
// pairing done here), whether the person was verified (a WebAuthn assertion
// checked here), and what it may do (remote-policy.mjs). The hub's word is
// only ever used to take access away. Settings change through localApi(),
// which webapp-server.mjs exposes to a local owner session and never to a
// controller.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { cleanName } from './remote-hub.mjs';
import { handleRemoteRequest, isOrdinaryChat, LEVELS, projectMessage, projectSummary, sessionVisible } from './remote-policy.mjs';
import { assertionProblem, parsePasskey } from './remote-webauthn.mjs';
import {
  answerHandshake, approvalChallenge, checkControllerClaim, deviceId, importIdentity, macComputerAnswer, newPairingCode, pairingKeys, randomId, sign, unlockChallenge, windowChallenge,
} from './webapp/remote-crypto.js';

const DAY = 86_400_000;
const MAX_CONTROLLERS = 20;
const MAX_CHANNELS = 16;
const MAX_REQUEST_BYTES = 256 * 1024;
const UNLOCK_HOURS = [12, 168, 720];
const WINDOW_MS = 15 * 60_000;
const DEFAULTS = { v: 1, enabled: false, hubUrl: '', name: '', account: '', accountName: '', chatScope: 'all', shareNewChats: false, askEveryTime: false, unlockHours: 168, expireDays: 30, folders: [], hiddenConnections: [], controllers: [] };
const fail = (status, message, code = '') => Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
const sleep = (ms, signal) => new Promise((ok) => {
  const t = setTimeout(ok, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); ok(); }, { once: true });
});

/** The hub's origin, or an error for people. https only; http just for this machine. */
export function hubOrigin(raw) {
  let u;
  try {
    u = new URL(/^[a-z]+:\/\//i.test(String(raw).trim()) ? String(raw).trim() : `https://${String(raw).trim()}`);
  } catch {
    throw fail(400, 'Enter the hub address, for example https://hub.example.com');
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) throw fail(400, 'The hub address must start with https://');
  if (u.username || u.password) throw fail(400, 'The hub address must not contain a user name or password.');
  return u.origin;
}

/** One request to the hub. Redirects are not followed and replies are bounded. */
function hubRequest(origin, path, { method = 'POST', credential = '', json, timeoutMs = 20_000, signal } = {}) {
  const u = new URL(path, origin);
  const body = json === undefined ? null : Buffer.from(JSON.stringify(json));
  return new Promise((ok, no) => {
    const req = (u.protocol === 'https:' ? httpsRequest : httpRequest)(u, {
      method, signal, timeout: timeoutMs,
      headers: { ...(credential ? { Authorization: `Bearer ${credential}` } : {}), ...(body ? { 'Content-Type': 'application/json', 'Content-Length': body.length } : {}) },
    }, (res) => {
      const chunks = [];
      let n = 0;
      res.on('data', (c) => {
        n += c.length;
        if (n > 64 * 1024) req.destroy(new Error('The hub sent too much data'));
        else chunks.push(c);
      });
      res.on('end', () => {
        let data = {};
        try {
          data = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        } catch {}
        if (res.statusCode >= 200 && res.statusCode < 300) return ok(data);
        no(Object.assign(new Error(String(data.error || `The hub answered HTTP ${res.statusCode}`).slice(0, 300)), { hubStatus: res.statusCode, code: String(data.code || '') }));
      });
      res.on('error', no);
    });
    req.on('timeout', () => req.destroy(new Error('The hub did not answer in time')));
    req.on('error', no);
    req.end(body);
  });
}

/** The hub's event stream; resolves when it ends. */
function hubStream(origin, path, { credential, signal, idleMs, onEvent }) {
  const u = new URL(path, origin);
  return new Promise((ok, no) => {
    const req = (u.protocol === 'https:' ? httpsRequest : httpRequest)(u, { method: 'GET', signal, timeout: idleMs, headers: { Authorization: `Bearer ${credential}`, Accept: 'text/event-stream' } }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return no(Object.assign(new Error(`The hub answered HTTP ${res.statusCode}`), { hubStatus: res.statusCode }));
      }
      res.setEncoding('utf8');
      let buf = '';
      res.on('data', (c) => {
        buf += c;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (!line.startsWith('data: ')) continue;
          let ev;
          try {
            ev = JSON.parse(line.slice(6));
          } catch {
            continue;
          }
          onEvent(ev);
        }
        if (buf.length > 1024 * 1024) req.destroy(new Error('The hub sent too much data'));
      });
      res.on('end', ok);
      res.on('error', no);
      res.on('close', ok);
    });
    // Pings arrive every 15 s; silence means the connection is dead.
    req.on('timeout', () => req.destroy(new Error('The hub went silent')));
    req.on('error', no);
    req.end();
  });
}

export function createRemoteComputer({ hubDir, keys, ops, log, notifyLocal = () => {}, now = () => Date.now(), timing = {} }) {
  const T = { minBackoffMs: 1000, maxBackoffMs: 60_000, idleMs: 45_000, pollMs: 1500, minDeltaMs: 250, handshakeMs: 20_000, ...timing };
  const file = join(hubDir, 'remote.json');
  let state = { ...DEFAULTS };
  try {
    if (existsSync(file)) state = { ...DEFAULTS, ...JSON.parse(readFileSync(file, 'utf8')) };
  } catch (err) {
    // Unreadable settings mean remote control stays off.
    log.error('remote_settings_unreadable', { error: err.message });
  }
  let identity = null;
  const getIdentity = async () => (identity ||= await importIdentity(keys.identity()));
  const channels = new Map(); // rid -> channel entry
  const inflight = new Map(); // `${controller}:${clientId}` -> promise
  let pairing = null;
  let link = null; // {abort} of the running hub loop
  let status = 'off'; // off | unlinked | connecting | online | offline | removed
  let statusNote = '';
  let closed = false;

  function save() {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    renameSync(tmp, file);
  }
  const controllerById = (id) => state.controllers.find((c) => c.id === id) || null;
  const expired = (c) => state.expireDays > 0 && now() - Date.parse(c.lastSeenAt || c.createdAt) > state.expireDays * DAY;
  /** The level that applies right now: `code` needs a passkey, whatever the file says. */
  const levelOf = (c) => (c?.level === 'code' && c.passkey ? 'code' : 'chat');
  const isUnlocked = (c) => (c.passkey ? (c.unlockedUntil || 0) > now() : c.allowWithoutPasskey === true);

  function setStatus(s, note = '') {
    if (status === s && statusNote === note) return;
    status = s;
    statusNote = note;
    changed();
  }
  let changeTimer = null;
  function changed() {
    clearTimeout(changeTimer);
    changeTimer = setTimeout(notifyLocal, 30);
    changeTimer.unref?.();
  }
  const activeIds = () => new Set([...channels.values()].filter((c) => c.ready && isUnlocked(c.controller)).map((c) => c.controller.id));

  function publicStatus() {
    const active = activeIds();
    return {
      enabled: state.enabled, hubUrl: state.hubUrl, name: state.name || cleanName(hostname(), 'My computer'), linked: Boolean(state.account && keys.credential()),
      accountName: state.accountName, status: state.enabled ? status : 'off', statusNote,
      chatScope: state.chatScope, askEveryTime: state.askEveryTime, shareNewChats: state.shareNewChats, suggestedFolders: pairing?.state === 'confirm' ? suggestedFolders() : [], unlockHours: state.unlockHours, expireDays: state.expireDays, folders: state.folders, hiddenConnections: state.hiddenConnections,
      controllers: state.controllers.map((c) => ({ id: c.id, name: c.name, level: levelOf(c), passkey: Boolean(c.passkey), createdAt: c.createdAt, lastSeenAt: c.lastSeenAt, active: active.has(c.id), unlocked: Boolean(c.passkey) && isUnlocked(c) })),
      active: state.controllers.filter((c) => active.has(c.id)).map((c) => c.name),
      pairing: pairing ? { state: pairing.state, code: pairing.code, url: pairing.url, expiresAt: pairing.expiresAt, error: pairing.error || '', controller: pairing.claim ? { name: pairing.claim.name, passkey: Boolean(pairing.claim.passkey), accountName: pairing.accountName } : null } : null,
    };
  }

  // ---------------------------------------------------------------- folders
  function realFolder(p) {
    try {
      const r = realpathSync(resolve(String(p)));
      return statSync(r).isDirectory() ? r : '';
    } catch {
      return '';
    }
  }
  const inside = (root, p) => p === root || p.startsWith(root.endsWith('/') ? root : `${root}/`);
  function folderProblem(p) {
    const r = realFolder(p);
    if (!r) return `${p} is not a folder on this computer.`;
    const data = realFolder(hubDir);
    // A session in such a folder could rewrite the remote control settings.
    if (inside(r, data) || inside(data, r)) return `${p} contains Virelia's own data and keys. Choose a project folder instead.`;
    return '';
  }
  const folderAllowed = (cwd) => {
    const r = typeof cwd === 'string' && cwd.startsWith('/') ? realFolder(cwd) : '';
    return Boolean(r) && state.folders.some((f) => {
      const root = realFolder(f);
      return root && !folderProblem(root) && inside(root, r);
    });
  };
  const suggestedFolders = () => [...new Set(ops.recentFolders().map(realFolder).filter((f) => f && !folderProblem(f)))].slice(0, 8);
  /** May this device see this chat right now? */
  const visibleTo = (c, s) => Boolean(s) && sessionVisible(s, { level: levelOf(c), scope: state.chatScope, ordinary: isOrdinaryChat(s, ops.workspace()), folderOk: ops.isLocal(s) && folderAllowed(s.cwd) });
  // A command that names something outside the listed folders. Text cannot be
  // judged reliably, so anything that might (an absolute path, ~, .., a
  // variable or a substitution) counts.
  const reachesOut = (command) =>
    /[$`~]|(^|[\s/"'=:(<>])\.\.([\s/"')<>;|&]|$)|\bcd\b/.test(command) ||
    (command.match(/(?<![\w.:/-])\/[^\s"';|&()<>]*/g) || []).some((p) => p !== '/dev/null' && !state.folders.some((f) => inside(f, resolve(p))));
  /** Does a turn in this session keep its real tools for this controller? */
  const toolsFor = (c, session) => levelOf(c) === 'code' && ops.isLocal(session) && folderAllowed(session.cwd);

  // ---------------------------------------------------------------- channels
  function closeChannel(rid, { tellHub = true } = {}) {
    const ch = channels.get(rid);
    if (!ch) return;
    channels.delete(rid);
    ch.closed = true;
    clearTimeout(ch.timer);
    ch.wake?.();
    if (tellHub && ch.sent) post({ rid, close: true }).catch(() => {});
    changed();
  }
  const post = (json) => hubRequest(state.hubUrl, '/api/relay/computer/send', { credential: keys.credential(), json, signal: link?.abort.signal });

  function openChannelEntry(rid) {
    if (typeof rid !== 'string' || !/^[A-Za-z0-9_-]{10,64}$/.test(rid) || channels.has(rid)) return;
    if (channels.size >= MAX_CHANNELS) {
      const oldest = [...channels].find(([, c]) => !c.ready) || [...channels][0];
      closeChannel(oldest[0]);
    }
    const ch = { rid, ready: false, controller: null, queue: new Map(), seen: new Set(), nonce: '', approvals: new Map(), work: Promise.resolve(), waiting: 0, sent: false, closed: false };
    ch.timer = setTimeout(() => !ch.ready && closeChannel(rid), T.handshakeMs);
    ch.timer.unref?.();
    channels.set(rid, ch);
    pump(ch).catch((err) => {
      if (!ch.closed) log.warn('remote_channel_error', { error: err.message });
      closeChannel(rid);
    });
  }

  // Sends whatever is queued, one hub request at a time. Live updates are
  // kept by key and read when sent, so a slow link gets the latest state
  // instead of a growing backlog.
  async function pump(ch) {
    while (!ch.closed) {
      const next = ch.queue.entries().next();
      if (next.done) {
        await new Promise((ok) => (ch.wake = ok));
        continue;
      }
      const [key, item] = next.value;
      if (item.at > now()) {
        // Paced updates wait their turn, but never hold up a reply.
        const due = [...ch.queue].find(([, i]) => i.at <= now());
        if (!due) {
          await Promise.race([new Promise((ok) => (ch.wake = ok)), sleep(Math.max(5, Math.min(...[...ch.queue.values()].map((i) => i.at)) - now()))]);
          continue;
        }
        ch.queue.delete(due[0]);
        await transmit(ch, due[1]);
        continue;
      }
      ch.queue.delete(key);
      await transmit(ch, item);
    }
  }
  async function transmit(ch, item) {
    const obj = item.make();
    if (!obj) return;
    let frames;
    if (item.raw) frames = [obj];
    else {
      frames = await ch.channel.seal(obj);
      if (item.pace) ch.paceMs = Math.max(T.minDeltaMs, (frames.reduce((n, f) => n + f.c.length, 0) / 150_000) * 1000);
    }
    for (let i = 0; i < frames.length; i += 6) {
      const m = frames.slice(i, i + 6);
      for (let attempt = 0; ; attempt++) {
        if (ch.closed) return;
        try {
          ch.sent = true;
          const r = await post({ rid: ch.rid, m });
          if (r.gone) return closeChannel(ch.rid, { tellHub: false });
          if (r.wait) await sleep(400);
          break;
        } catch (err) {
          // The same frames again: the other side ignores what it already has.
          if (attempt >= 4 || [400, 401, 413].includes(err.hubStatus)) return closeChannel(ch.rid, { tellHub: false });
          await sleep(300 * 2 ** attempt);
        }
      }
    }
  }
  let counter = 0;
  function enqueue(ch, make, { key = `#${++counter}`, pace = false, raw = false } = {}) {
    if (ch.closed) return;
    if (ch.queue.size > 500) return closeChannel(ch.rid);
    if (ch.queue.has(key)) Object.assign(ch.queue.get(key), { make, ...(pace ? {} : { at: 0 }) });
    else ch.queue.set(key, { make, pace, raw, at: pace ? Math.max(now(), (ch.lastPaced || 0) + (ch.paceMs || T.minDeltaMs)) : 0 });
    if (pace) ch.lastPaced = ch.queue.get(key).at;
    ch.wake?.();
  }
  const refuse = (ch, reason) => {
    const make = () => ({ t: 'refused', reason });
    enqueue(ch, make, { raw: true });
    log.info('remote_refused', { reason });
    clearTimeout(ch.timer);
    ch.timer = setTimeout(() => closeChannel(ch.rid), 1500);
    ch.timer.unref?.();
    ch.refused = true;
  };

  const windowOpen = (ch) => !state.askEveryTime && ch.windowFor === ch.controller.id && (ch.windowUntil || 0) > now();
  const lockState = (ch) => ({ locked: !isUnlocked(ch.controller), nonce: ch.nonce, credentialId: ch.controller.passkey?.id || '', unlockHours: state.unlockHours, ...info(ch.controller) });
  const info = (c) => ({ name: state.name || cleanName(hostname(), 'My computer'), level: levelOf(c), folders: levelOf(c) === 'code' ? state.folders.filter((f) => folderAllowed(f)) : [], unlockedUntil: c.passkey ? c.unlockedUntil || 0 : 0, askEveryTime: state.askEveryTime });
  function sendLock(ch) {
    ch.nonce = randomId(24);
    ch.wasLocked = !isUnlocked(ch.controller);
    enqueue(ch, () => ({ ev: 'lock', data: lockState(ch) }), { key: 'lock' });
  }

  async function onFrame(ch, m) {
    if (ch.closed || ch.refused || !m || typeof m !== 'object') return;
    if (m.t === 'hello' && !ch.controller) {
      const c = controllerById(typeof m.controller === 'string' ? m.controller : '');
      if (!state.enabled) return refuse(ch, 'off');
      if (!c) return refuse(ch, 'unknown');
      if (expired(c)) {
        dropControllers((x) => x.id === c.id, 'expired');
        return refuse(ch, 'expired');
      }
      try {
        const h = await answerHandshake({ identity: await getIdentity(), account: state.account, hello: m, controllerPub: c.pub });
        if (controllerById(c.id) !== c) return refuse(ch, 'unknown'); // removed meanwhile
        ch.controller = c;
        ch.channel = h.channel;
        ch.transcript = h.transcript;
        ch.checkFinish = h.checkFinish;
        enqueue(ch, () => h.welcome, { raw: true });
      } catch {
        refuse(ch, 'handshake');
      }
      return;
    }
    if (m.t === 'finish' && ch.controller && !ch.ready) {
      if (!(await ch.checkFinish(m)) || controllerById(ch.controller.id) !== ch.controller) return refuse(ch, 'handshake');
      ch.ready = true;
      clearTimeout(ch.timer);
      ch.controller.lastSeenAt = new Date(now()).toISOString();
      save();
      sendLock(ch);
      changed();
      log.info('remote_connected', { controller: ch.controller.id, level: levelOf(ch.controller) });
      return;
    }
    if (m.t !== 'f' || !ch.ready) return;
    let req;
    try {
      req = await ch.channel.open(m, MAX_REQUEST_BYTES);
    } catch (err) {
      log.warn('remote_frame_rejected', { reason: err.code || 'malformed', controller: ch.controller.id });
      // A repeated frame is dropped. Anything else means the channel can no
      // longer be trusted to be complete, so it ends and is set up again.
      if (err.code !== 'replay') closeChannel(ch.rid);
      return;
    }
    if (req === undefined) return;
    // Requests run side by side: a slow one must not block Stop.
    if (++ch.waiting > 20) {
      ch.waiting--;
      return enqueue(ch, () => ({ id: req.id, status: 429, body: { error: 'Too many requests at once.' } }));
    }
    answer(ch, req).finally(() => ch.waiting--);
  }

  async function answer(ch, req) {
    const id = Number.isSafeInteger(req?.id) ? req.id : 0;
    let out;
    try {
      out = await runRequest(ch, req);
    } catch (err) {
      out = err.status >= 400 && err.status < 500
        ? { status: err.status, body: { error: err.message, code: err.code || '', errorKind: err.errorKind || '', ...(err.extra || {}) } }
        : { status: 500, body: { error: 'Something went wrong on the computer.' } };
      if (out.status === 500) log.error('remote_request_failed', { error: err.message });
    }
    // A controller removed while its request ran gets no answer.
    if (controllerById(ch.controller.id) === ch.controller) enqueue(ch, () => ({ id, ...out }));
  }

  async function runRequest(ch, req) {
    const c = ch.controller;
    if (!state.enabled || controllerById(c.id) !== c) throw fail(403, 'This device was removed at the computer.', 'REMOVED');
    if (req?.m === 'POST' && req.p === '/unlock') return unlock(ch, req.b);
    if (!isUnlocked(c)) {
      if (!ch.wasLocked) sendLock(ch);
      throw Object.assign(fail(423, 'Confirm it is you to open this computer.', 'LOCKED'));
    }
    const level = levelOf(c);
    const ctx = {
      ops, level, controller: c, folderAllowed,
      info: () => info(c),
      tools: (s) => toolsFor(c, s),
      visible: (s) => visibleTo(c, s),
      list: () => ops.sessions().filter((s) => visibleTo(c, s)).map((s) => {
        ch.seen.add(s.id);
        return projectSummary(ops.summarize(s), { tools: toolsFor(c, s) });
      }),
      stillAllowed: (s, tools) => controllerById(c.id) === c && isUnlocked(c) && visibleTo(c, s) && toolsFor(c, s) === tools,
      approvals: () => approvalsFor(c),
      approvalNonce(id) {
        const nonce = randomId(24);
        if (ch.approvals.size > 50) ch.approvals.clear();
        ch.approvals.set(id, { nonce, exp: now() + 2 * 60_000 });
        return nonce;
      },
      windowUntil: () => (windowOpen(ch) ? ch.windowUntil : 0),
      // Always checked on its own: what the app calls dangerous, and what
      // reaches outside the listed folders. "Ask every time" adds the rest.
      needsExactCheck: (item, action) => state.askEveryTime || item.kind !== 'local_tool' || (action.type === 'bash' && (ops.isDangerous(action.target) || reachesOut(action.target))) || !folderAllowed(action.cwd),
      async openWindow(body) {
        if (state.askEveryTime) throw fail(403, 'The computer asks for every action.', 'CHECK_REQUIRED');
        const n = ch.approvals.get('window');
        ch.approvals.delete('window');
        const bad = !n || n.exp < now() || n.nonce !== body.nonce
          ? 'expired'
          : assertionProblem({ passkey: c.passkey, assertion: body.assertion, origin: state.hubUrl, challenge: await windowChallenge(ch.transcript, c.id, n.nonce) });
        if (bad || levelOf(c) !== 'code' || controllerById(c.id) !== c) {
          log.warn('remote_approval_refused', { reason: bad || 'level', controller: c.id });
          throw fail(403, 'The device check did not pass, so nothing was approved.', 'CHECK_FAILED');
        }
        ch.windowFor = c.id;
        ch.windowUntil = now() + WINDOW_MS;
        log.info('remote_approval_window', { controller: c.id });
        return { ok: true, windowUntil: ch.windowUntil };
      },
      async checkApproval(id, item, action, body) {
        if (!body.assertion) {
          if (windowOpen(ch) && !ctx.needsExactCheck(item, action)) return;
          throw fail(428, 'This needs a device check first.', 'CHECK_REQUIRED');
        }
        const n = ch.approvals.get(id);
        ch.approvals.delete(id); // one attempt per nonce
        const bad = !n || n.exp < now() || n.nonce !== body.nonce
          ? 'expired'
          : assertionProblem({ passkey: c.passkey, assertion: body.assertion, origin: state.hubUrl, challenge: await approvalChallenge(ch.transcript, c.id, id, action, n.nonce) });
        if (!bad) return;
        log.warn('remote_approval_refused', { reason: bad, controller: c.id });
        throw fail(403, 'The device check did not match this action, so nothing was run.', 'CHECK_FAILED');
      },
    };
    const clientId = typeof req?.b?.clientId === 'string' ? req.b.clientId : '';
    if (!clientId) return handleRemoteRequest(ctx, req);
    // The same send arriving twice (a reconnect) shares one run.
    const key = `${c.id}:${req.p}:${clientId}`;
    if (!inflight.has(key)) {
      const p = handleRemoteRequest(ctx, req);
      inflight.set(key, p);
      p.catch(() => {}).finally(() => inflight.delete(key));
    }
    return inflight.get(key);
  }

  async function unlock(ch, b) {
    const c = ch.controller;
    const nonce = ch.nonce;
    ch.nonce = randomId(24); // single use, right or wrong
    const bad = !c.passkey || !b || typeof b !== 'object' || b.nonce !== nonce || !nonce
      ? 'expired'
      : assertionProblem({ passkey: c.passkey, assertion: b.assertion, origin: state.hubUrl, challenge: await unlockChallenge(ch.transcript, c.id, nonce) });
    if (bad || controllerById(c.id) !== c) {
      log.warn('remote_unlock_refused', { reason: bad || 'removed', controller: c.id });
      sendLock(ch);
      throw fail(403, 'The device check did not pass. Try again.', 'CHECK_FAILED');
    }
    c.unlockedUntil = now() + state.unlockHours * 3600_000;
    save();
    for (const x of channels.values()) if (x.ready && x.controller.id === c.id) sendLock(x);
    changed();
    log.info('remote_unlocked', { controller: c.id });
    return { status: 200, body: { ok: true } };
  }

  const approvalsFor = (c) => ops.approvals().filter((a) => {
    const s = a.sessionId && ops.session(a.sessionId);
    return s && visibleTo(c, s) && toolsFor(c, s);
  });

  /** The app's own live updates, for the controllers that may see them. */
  function onBroadcast(event, data) {
    if (!channels.size) return;
    for (const ch of channels.values()) {
      if (!ch.ready) continue;
      const c = ch.controller;
      // Checked again when the update is actually sent.
      const allowed = () => controllerById(c.id) === c && isUnlocked(c);
      if (!allowed()) {
        if (!ch.wasLocked && controllerById(c.id) === c) sendLock(ch);
        continue;
      }
      const seen = (id) => {
        const s = ops.session(id);
        return s && visibleTo(c, s) ? s : null;
      };
      if (event === 'session_updated') {
        const id = data.id;
        if (seen(id)) {
          ch.seen.add(id);
          enqueue(ch, () => (allowed() && seen(id) ? { ev: event, data: projectSummary(ops.summarize(seen(id)), { tools: toolsFor(c, seen(id)) }) } : null), { key: `s:${id}` });
        } else if (ch.seen.delete(id)) enqueue(ch, () => ({ ev: 'session_deleted', data: { id } }));
      } else if (event === 'session_deleted') {
        if (ch.seen.delete(data.id)) enqueue(ch, () => ({ ev: event, data: { id: data.id } }));
      } else if (event === 'message_delta') {
        const { sessionId, message } = data;
        if (!seen(sessionId)) continue;
        enqueue(ch, () => (allowed() && seen(sessionId) ? { ev: event, data: { sessionId, message: projectMessage(message, { tools: toolsFor(c, seen(sessionId)) }) } } : null), { key: `m:${message.id}`, pace: message.status === 'running' });
      } else if (event === 'approvals_updated' && levelOf(c) === 'code') {
        enqueue(ch, () => (allowed() && levelOf(c) === 'code' ? { ev: event, data: approvalsFor(c) } : null), { key: 'approvals' });
      }
    }
  }

  // ---------------------------------------------------------------- hub link
  function onHubEvent(ev) {
    if (!ev || typeof ev !== 'object') return;
    if (ev.t === 'ready') setStatus('online');
    else if (ev.t === 'open') openChannelEntry(ev.rid);
    else if (ev.t === 'm') {
      const ch = channels.get(ev.rid);
      if (ch) ch.work = ch.work.then(() => onFrame(ch, ev.m)).catch((err) => {
        log.warn('remote_channel_error', { error: err.message });
        closeChannel(ch.rid);
      });
    } else if (ev.t === 'close') closeChannel(ev.rid, { tellHub: false });
    else if (ev.t === 'forget' && Array.isArray(ev.controllers)) dropControllers((c) => ev.controllers.includes(c.id), 'hub');
    else if (ev.t === 'gone' && ev.reason === 'removed') unlinked('This computer was removed in the hub account. Pair it again to use it remotely.');
  }
  function lockAll() {
    if (!state.controllers.some((c) => c.unlockedUntil)) return;
    for (const c of state.controllers) delete c.unlockedUntil;
    save();
  }
  function unlinked(note) {
    keys.setCredential('');
    lockAll();
    stopLink();
    setStatus('removed', note);
  }
  function stopLink() {
    link?.abort.abort();
    link = null;
    for (const rid of [...channels.keys()]) closeChannel(rid, { tellHub: false });
  }
  async function runLink(me) {
    let backoff = T.minBackoffMs;
    while (link === me && !closed) {
      const started = now();
      setStatus('connecting');
      try {
        await hubStream(state.hubUrl, '/api/relay/computer/stream', { credential: keys.credential(), signal: me.abort.signal, idleMs: T.idleMs, onEvent: (ev) => link === me && onHubEvent(ev) });
      } catch (err) {
        if (link !== me || closed) return;
        if (err.hubStatus === 401) return unlinked('This computer is no longer linked to the hub account. Pair it again to use it remotely.');
        log.warn('remote_hub_unreachable', { error: err.message });
      }
      if (link !== me || closed) return;
      for (const rid of [...channels.keys()]) closeChannel(rid, { tellHub: false });
      setStatus('offline', 'The hub cannot be reached. Trying again.');
      if (now() - started > 30_000) backoff = T.minBackoffMs;
      await sleep(backoff * (0.5 + Math.random()), me.abort.signal);
      backoff = Math.min(T.maxBackoffMs, backoff * 2);
    }
  }
  function sync() {
    if (!state.enabled || closed) {
      stopLink();
      cancelPairing();
      if (!closed) lockAll();
      setStatus('off');
      return;
    }
    if (!keys.credential() || !state.account) {
      stopLink();
      if (status !== 'removed') setStatus('unlinked');
      return;
    }
    if (link) return;
    link = { abort: new AbortController() };
    runLink(link).catch((err) => log.error('remote_link_failed', { error: err.message }));
  }

  // ---------------------------------------------------------------- controllers
  function dropControllers(match, why) {
    const gone = state.controllers.filter(match);
    if (!gone.length) return 0;
    state.controllers = state.controllers.filter((c) => !gone.includes(c));
    save();
    for (const c of gone) {
      c.unlockedUntil = 0;
      for (const ch of [...channels.values()]) if (ch.controller === c) closeChannel(ch.rid);
      ops.stopRunsOf(c.id);
      log.info('remote_controller_removed', { controller: c.id, why });
    }
    changed();
    return gone.length;
  }
  const expiry = setInterval(() => dropControllers(expired, 'expired'), 3600_000);
  expiry.unref?.();

  // ---------------------------------------------------------------- pairing
  function cancelPairing(note = '') {
    if (!pairing) return;
    const p = pairing;
    pairing = null;
    p.abort.abort();
    if (p.poll) hubRequest(p.hubUrl, '/api/relay/pair/finish', { json: { poll: p.poll, accept: false } }).catch(() => {});
    if (note) statusNote = note;
    changed();
  }
  async function startPairing() {
    if (!state.enabled) throw fail(409, 'Turn on remote control first.');
    if (!state.hubUrl) throw fail(400, 'Enter the hub address first.');
    if (state.controllers.length >= MAX_CONTROLLERS) throw fail(409, `At most ${MAX_CONTROLLERS} devices can be paired. Remove one first.`);
    cancelPairing();
    const me = await getIdentity();
    const code = newPairingCode();
    const { lookup, macKey } = await pairingKeys(code);
    const at = String(now());
    const body = { lookup, pub: me.pub, name: state.name || cleanName(hostname(), 'My computer'), at, sig: await sign(me.privateKey, 'pair-start', lookup, at) };
    let r;
    try {
      r = await hubRequest(state.hubUrl, '/api/relay/pair/start', { credential: keys.credential(), json: body });
    } catch (err) {
      if (err.code === 'UNLINKED') {
        unlinked('This computer is no longer linked to the hub account.');
        return startPairing();
      }
      throw fail(502 === err.hubStatus ? 409 : 409, err.hubStatus === 404 ? 'That address is not a Virelia hub (hosted mode with remote control).' : `Could not start pairing: ${err.message}`);
    }
    pairing = { state: 'waiting', code, url: `${state.hubUrl}/#pair=${code}`, hubUrl: state.hubUrl, lookup, macKey, poll: String(r.poll || ''), expiresAt: new Date(now() + 5 * 60_000).toISOString(), abort: new AbortController() };
    changed();
    watchPairing(pairing).catch(() => {});
    return publicStatus();
  }
  const failPairing = (p, message) => {
    if (pairing !== p) return;
    p.abort.abort();
    p.state = 'failed';
    p.error = message;
    hubRequest(p.hubUrl, '/api/relay/pair/finish', { json: { poll: p.poll, accept: false } }).catch(() => {});
    changed();
  };
  async function watchPairing(p) {
    while (pairing === p && p.state === 'waiting') {
      await sleep(T.pollMs, p.abort.signal);
      if (pairing !== p) return;
      if (Date.parse(p.expiresAt) < now()) return failPairing(p, 'The code expired. Make a new one.');
      let r;
      try {
        r = await hubRequest(p.hubUrl, '/api/relay/pair/poll', { json: { poll: p.poll }, signal: p.abort.signal });
      } catch (err) {
        if (err.hubStatus === 404) return failPairing(p, 'The code expired. Make a new one.');
        continue;
      }
      if (r.state !== 'claimed' || pairing !== p) continue;
      const me = await getIdentity();
      const x = r.payload || {};
      const name = String(x.name || '');
      const claim = { lookup: p.lookup, account: String(r.account || ''), computerPub: me.pub, controllerPub: String(x.controllerPub || ''), name, passkey: x.passkey || null };
      // Proves the browser knows the code and saw THIS key, and that the hub
      // changed neither key, nor the account, name or passkey.
      if (!claim.account || !(await checkControllerClaim(p.macKey, String(x.mac || ''), claim))) {
        log.warn('remote_pairing_refused', { reason: 'mac' });
        return failPairing(p, 'Pairing was refused: the device did not prove it had the code, or something on the way changed the keys.');
      }
      if (state.account && keys.credential() && claim.account !== state.account) return failPairing(p, 'That device is signed in to a different hub account.');
      if (claim.passkey) {
        try {
          claim.passkey = parsePasskey(claim.passkey);
        } catch {
          return failPairing(p, 'The device sent a passkey this computer cannot check.');
        }
      }
      p.claim = { ...claim, name: cleanName(name) };
      p.accountName = cleanName(r.accountName, 'hub account');
      p.state = 'confirm';
      changed();
    }
  }
  function checkLevel(level, passkey, acknowledged) {
    if (!LEVELS.includes(level)) throw fail(400, 'Unknown access level.');
    if (level !== 'code') return;
    if (!passkey) throw fail(400, 'Code access needs a device that can check it is you (Face ID, fingerprint or screen lock).');
    if (acknowledged !== true) throw fail(400, 'Confirm that you understand what code access allows.');
  }
  async function confirmPairing({ level = 'chat', acknowledgeRisk = false, allowWithoutPasskey = false, folders }) {
    const p = pairing;
    if (!p || p.state !== 'confirm') throw fail(409, 'No device is waiting to be confirmed.');
    const c = p.claim;
    checkLevel(level, c.passkey, acknowledgeRisk);
    if (!c.passkey && allowWithoutPasskey !== true) throw fail(400, 'This device cannot check who is using it. Allow it explicitly, for chat only, or refuse.');
    // Choosing code access and its folders is one step.
    const nextFolders = level === 'code' && Array.isArray(folders) ? cleanFolders([...state.folders, ...folders]) : state.folders;
    if (level === 'code' && !nextFolders.length) throw fail(400, 'Choose at least one folder for code access.');
    p.state = 'finishing';
    const me = await getIdentity();
    const name = state.name || cleanName(hostname(), 'My computer');
    const mac = await macComputerAnswer(p.macKey, { lookup: p.lookup, account: c.account, computerPub: me.pub, controllerPub: c.controllerPub, name, level });
    let r;
    try {
      r = await hubRequest(p.hubUrl, '/api/relay/pair/finish', { json: { poll: p.poll, accept: true, payload: { name, level, mac } } });
    } catch (err) {
      failPairing(p, err.message);
      throw fail(409, `Pairing failed: ${err.message}`);
    }
    if (pairing !== p) throw fail(409, 'Pairing was cancelled.');
    // Moving to another account: devices of the old one lose access.
    if (state.account && state.account !== c.account) dropControllers(() => true, 'account changed');
    if (r.credential) keys.setCredential(String(r.credential));
    state.folders = nextFolders;
    state.account = c.account;
    state.accountName = p.accountName;
    const id = await deviceId(c.controllerPub);
    dropControllers((x) => x.id === id, 'paired again');
    const at = new Date(now()).toISOString();
    state.controllers.push({ id, pub: c.controllerPub, name: c.name, level, passkey: c.passkey, allowWithoutPasskey: !c.passkey, createdAt: at, lastSeenAt: at });
    save();
    pairing = null;
    status = status === 'removed' ? 'unlinked' : status;
    log.info('remote_controller_added', { controller: id, level });
    sync();
    changed();
    return publicStatus();
  }

  // ---------------------------------------------------------------- local API
  // Only for the owner's session, and what gives access only for one opened
  // directly at this computer (webapp-server.mjs
  // checks that); there is no path from a channel to these functions.
  async function localApi(method, path, body = {}) {
    if (method === 'GET' && path === '') return publicStatus();
    if (method === 'PUT' && path === '') return updateSettings(body);
    if (method === 'POST' && path === '/pair') return startPairing();
    if (method === 'POST' && path === '/pair/confirm') return confirmPairing(body);
    if (method === 'POST' && path === '/pair/cancel') {
      cancelPairing();
      return publicStatus();
    }
    if (method === 'DELETE' && path === '/controllers') {
      dropControllers(() => true, 'owner, all');
      return publicStatus();
    }
    const m = /^\/controllers\/([A-Za-z0-9_-]{22})$/.exec(path);
    if (m) {
      const c = controllerById(m[1]);
      if (!c) throw fail(404, 'No such device.');
      if (method === 'DELETE') {
        dropControllers((x) => x === c, 'owner');
        return publicStatus();
      }
      if (method === 'PATCH') {
        if (body.level !== undefined) {
          checkLevel(body.level, c.passkey, body.acknowledgeRisk);
          c.level = body.level;
        }
        if (typeof body.name === 'string') c.name = cleanName(body.name, c.name);
        save();
        // New rules apply from the next message; open screens refresh.
        for (const ch of channels.values()) {
          if (ch.controller !== c || !ch.ready) continue;
          ch.windowUntil = 0;
          sendLock(ch);
        }
        changed();
        return publicStatus();
      }
    }
    throw fail(404, 'Not found');
  }
  function cleanFolders(raw) {
    const list = [...new Set(raw.map((f) => String(f).trim()).filter(Boolean))].slice(0, 30);
    for (const f of list) {
      const why = f.startsWith('/') ? folderProblem(f) : `${f} must be a full path.`;
      if (why) throw fail(400, why);
    }
    return [...new Set(list.map(realFolder))];
  }
  function updateSettings(b) {
    const next = { ...state };
    if (['all', 'shared'].includes(b.chatScope)) next.chatScope = b.chatScope;
    if (typeof b.askEveryTime === 'boolean') next.askEveryTime = b.askEveryTime;
    if (b.name !== undefined) next.name = cleanName(b.name, '');
    if (typeof b.shareNewChats === 'boolean') next.shareNewChats = b.shareNewChats;
    if (UNLOCK_HOURS.includes(Number(b.unlockHours))) next.unlockHours = Number(b.unlockHours);
    if (b.expireDays !== undefined) next.expireDays = Math.max(1, Math.min(365, Math.round(Number(b.expireDays)) || 30));
    if (Array.isArray(b.folders)) next.folders = cleanFolders(b.folders);
    if (Array.isArray(b.hiddenConnections)) next.hiddenConnections = b.hiddenConnections.map(String).slice(0, 200);
    const hubUrl = b.hubUrl !== undefined && String(b.hubUrl).trim() ? hubOrigin(b.hubUrl) : state.hubUrl;
    if (typeof b.enabled === 'boolean') next.enabled = b.enabled;
    if (next.enabled && !hubUrl) throw fail(400, 'Enter the hub address first.');
    if (hubUrl !== state.hubUrl) {
      // Another hub: passkeys and the link belong to the old address.
      stopLink();
      cancelPairing();
      dropControllers(() => true, 'hub changed');
      keys.setCredential('');
      Object.assign(next, { hubUrl, account: '', accountName: '', controllers: [] });
      status = 'unlinked';
      statusNote = '';
    } else next.controllers = state.controllers;
    if (next.unlockHours < state.unlockHours) for (const c of next.controllers) c.unlockedUntil = Math.min(c.unlockedUntil || 0, now() + next.unlockHours * 3600_000);
    // What devices may see changed: they load it again.
    const relist = next.chatScope !== state.chatScope || next.folders !== state.folders;
    state = next;
    save();
    if (relist) for (const ch of channels.values()) if (ch.ready) sendLock(ch);
    if (!state.enabled) for (const c of state.controllers) ops.stopRunsOf(c.id);
    sync();
    changed();
    return publicStatus();
  }

  if (state.enabled) {
    status = 'connecting';
    setTimeout(() => !closed && sync(), 0).unref?.();
  }
  return {
    localApi,
    publicStatus,
    onBroadcast,
    enabled: () => state.enabled,
    shareNewChats: () => state.enabled && state.shareNewChats,
    hidden: (id) => state.hiddenConnections.includes(id),
    folderAllowed,
    close() {
      closed = true;
      clearInterval(expiry);
      clearTimeout(changeTimer);
      if (pairing) cancelPairing();
      stopLink();
    },
  };
}
