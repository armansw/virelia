// Outbound notification hooks: an ntfy topic and a generic JSON webhook.
//
// Each user may set (Settings > Notifications):
//   ntfy     a topic URL (https://ntfy.sh/<topic> or a self-hosted server),
//            with an optional access token (sent as a Bearer token)
//   webhook  any URL that accepts a JSON POST, with an optional secret that
//            signs the body (X-Virelia-Signature: sha256=HMAC(secret, "<ts>.<body>"))
//
// Same events and payload rules as Web Push (notify.mjs): a fixed headline,
// the chat's title (60 characters) and the chat id, never the prompt, the
// answer or a command.
//
// Where they may go (netguard.mjs):
// - https and a public address only, checked again on the address actually
//   connected to (DNS rebinding);
// - a private/loopback address (a self-hosted ntfy on the LAN) and plain
//   http only when the owner turned on "private network" for that hook;
//   members cannot; link-local/metadata addresses never.
// Redirects are not followed, each request times out (8 s), the reply is
// read up to 4 KB and dropped.
//
// No retries: a failed delivery is logged and counted. After 3 failures in a
// row the hook rests (5 min, doubling up to 1 h); a success, a test send or
// saving the hook again clears that. At most 3 requests per hook are in
// flight; more are dropped rather than queued.
import { createHmac } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { assertOutboundAllowed, guardedLookup, OutboundBlockedError } from './netguard.mjs';

export const HOOK_KINDS = ['ntfy', 'webhook'];
export const HOOK_TIMEOUT_MS = 8000;
const MAX_INFLIGHT = 3;
const FAIL_THRESHOLD = 3;
const REST_MS = 5 * 60_000;
const MAX_REST_MS = 60 * 60_000;

const NTFY_TAGS = { done: ['white_check_mark'], failed: ['x'], approval: ['warning'], approval_expired: ['hourglass'], test: ['bell'] };

/** Throws unless `raw` is a usable hook URL (shape only; addresses are checked at save and send). */
export function hookUrlError(raw, { allowPrivate = false } = {}) {
  let u;
  try {
    u = new URL(String(raw || ''));
  } catch {
    return 'Enter a full URL, like https://ntfy.sh/my-topic.';
  }
  if (String(raw).length > 500) return 'The URL is too long.';
  if (u.protocol !== 'https:' && !(allowPrivate && u.protocol === 'http:')) {
    return allowPrivate ? 'The URL must use http or https.' : 'The URL must use https (plain http only for a private-network hook set up by the owner).';
  }
  if (u.username || u.password) return 'Put credentials in the token field, not in the URL.';
  return '';
}

/** Full check before saving: shape, then the resolved addresses. */
export async function checkHookUrl(raw, { allowPrivate = false, lookup } = {}) {
  const err = hookUrlError(raw, { allowPrivate });
  if (err) throw new OutboundBlockedError(err);
  try {
    return await assertOutboundAllowed(raw, { allowPrivate, ...(lookup ? { lookup } : {}) });
  } catch (e) {
    if (/private and loopback/.test(e.message)) {
      throw new OutboundBlockedError('That address is on this machine or a private network. Only the owner can allow that, by turning on "Private network" for this hook.');
    }
    throw e;
  }
}

/** What the client sees: never the token or secret. */
export function publicHooks(hooks = {}, status = {}) {
  const out = {};
  for (const kind of HOOK_KINDS) {
    const h = hooks?.[kind];
    out[kind] = h?.url
      ? {
          url: h.url,
          allowPrivate: Boolean(h.allowPrivate),
          ...(kind === 'ntfy' ? { hasToken: Boolean(h.token) } : { hasSecret: Boolean(h.secret) }),
          ...(status[kind] || {}),
        }
      : null;
  }
  return out;
}

/** ntfy JSON publish: POST to the server root with the topic in the body (keeps non-ASCII titles intact). */
export function ntfyRequest(payload, hook) {
  const u = new URL(hook.url);
  const parts = u.pathname.split('/').filter(Boolean);
  const topic = parts.pop() || '';
  const base = `${u.origin}/${parts.join('/')}${parts.length ? '/' : ''}`;
  const body = JSON.stringify({
    topic,
    title: `Virelia: ${payload.title}`,
    message: payload.body || payload.title,
    priority: payload.type === 'approval' ? 4 : 3,
    tags: NTFY_TAGS[payload.type] || [],
  });
  const headers = { 'Content-Type': 'application/json' };
  if (hook.token) headers.Authorization = `Bearer ${hook.token}`;
  return { url: base, headers, body };
}

/** Generic webhook: the push payload as JSON, optionally signed. */
export function webhookRequest(payload, hook, now = Date.now()) {
  const body = JSON.stringify({
    source: 'virelia',
    event: payload.type,
    title: payload.title,
    chatTitle: payload.body,
    sessionId: payload.sessionId,
    at: new Date(now).toISOString(),
  });
  const headers = { 'Content-Type': 'application/json', 'User-Agent': 'Virelia-Webhook/1' };
  if (hook.secret) {
    const ts = String(Math.floor(now / 1000));
    headers['X-Virelia-Timestamp'] = ts;
    headers['X-Virelia-Signature'] = `sha256=${createHmac('sha256', hook.secret).update(`${ts}.${body}`).digest('hex')}`;
  }
  return { url: hook.url, headers, body };
}

/** One POST: guarded address, no redirects, a timeout, a small reply read. */
export async function postHook(rawUrl, { headers = {}, body = '', allowPrivate = false, timeoutMs = HOOK_TIMEOUT_MS } = {}) {
  const shape = hookUrlError(rawUrl, { allowPrivate });
  if (shape) return { ok: false, status: 0, error: shape };
  try {
    await assertOutboundAllowed(rawUrl, { allowPrivate, resolve: false });
  } catch (err) {
    return { ok: false, status: 0, error: /private and loopback/.test(err.message) ? 'blocked: private address' : err.message };
  }
  const u = new URL(rawUrl);
  const mod = u.protocol === 'https:' ? https : http;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (r) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(r);
      }
    };
    const req = mod.request(
      u,
      {
        method: 'POST',
        headers: { ...headers, 'Content-Length': Buffer.byteLength(body, 'utf8') },
        lookup: guardedLookup(allowPrivate),
      },
      (res) => {
        const status = res.statusCode || 0;
        let seen = 0;
        res.on('data', (c) => {
          seen += c.length;
          if (seen > 4096) res.destroy();
        });
        res.on('error', () => {});
        res.on('close', () => finish({ ok: status >= 200 && status < 300, status, ...(status >= 300 && status < 400 ? { error: 'redirect not followed' } : {}) }));
      },
    );
    const timer = setTimeout(() => {
      req.destroy();
      finish({ ok: false, status: 0, error: 'timeout' });
    }, timeoutMs);
    req.on('error', (err) => finish({ ok: false, status: 0, error: err instanceof OutboundBlockedError ? (/private and loopback/.test(err.message) ? 'blocked: private address' : err.message) : err.code || 'network' }));
    req.end(body);
  });
}

/** Per user and hook: in-flight cap, failure rest, last result (memory only). */
export function createHookSender({ now = () => Date.now(), post = postHook, timeoutMs = HOOK_TIMEOUT_MS } = {}) {
  const state = new Map(); // `${uid}:${kind}` -> {inflight, fails, rests, until, lastOkAt, lastError, lastAt}

  const get = (uid, kind) => {
    const k = `${uid}:${kind}`;
    if (!state.has(k)) state.set(k, { inflight: 0, fails: 0, rests: 0, until: 0, lastOkAt: '', lastError: '', lastAt: '' });
    return state.get(k);
  };

  async function sendOne(uid, kind, hook, payload, { force = false } = {}) {
    const s = get(uid, kind);
    if (!force && s.until && now() < s.until) return { ok: false, skipped: 'resting' };
    if (s.inflight >= MAX_INFLIGHT) return { ok: false, skipped: 'busy' };
    const reqSpec = kind === 'ntfy' ? ntfyRequest(payload, hook) : webhookRequest(payload, hook, now());
    s.inflight++;
    let r;
    try {
      r = await post(reqSpec.url, { headers: reqSpec.headers, body: reqSpec.body, allowPrivate: Boolean(hook.allowPrivate), timeoutMs });
    } catch (err) {
      r = { ok: false, status: 0, error: err?.message || 'network' };
    } finally {
      s.inflight--;
    }
    s.lastAt = new Date(now()).toISOString();
    if (r.ok) {
      Object.assign(s, { fails: 0, rests: 0, until: 0, lastOkAt: s.lastAt, lastError: '' });
    } else {
      s.fails++;
      s.lastError = r.status ? `HTTP ${r.status}` : String(r.error || 'failed').slice(0, 200);
      if (s.fails >= FAIL_THRESHOLD) {
        s.until = now() + Math.min(MAX_REST_MS, REST_MS * 2 ** s.rests);
        s.rests++;
        s.fails = 0;
      }
    }
    return r;
  }

  /** Send `payload` to every configured hook. Returns {ntfy, webhook} results. */
  async function send(uid, hooks, payload, opts = {}) {
    const out = {};
    await Promise.all(
      HOOK_KINDS.filter((k) => hooks?.[k]?.url).map(async (k) => {
        out[k] = await sendOne(String(uid), k, hooks[k], payload, opts);
      }),
    );
    return out;
  }

  function status(uid) {
    const out = {};
    for (const kind of HOOK_KINDS) {
      const s = state.get(`${uid}:${kind}`);
      if (s) out[kind] = { lastOkAt: s.lastOkAt, lastError: s.lastError, resting: Boolean(s.until && now() < s.until) };
    }
    return out;
  }

  function reset(uid, kind) {
    state.delete(`${uid}:${kind}`);
  }

  return { send, status, reset };
}
