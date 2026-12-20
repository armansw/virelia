// Per-connection health for Auto: a small circuit breaker, in memory.
//
// Why: without it every Auto turn pays for the same failure again (a revoked
// key, an empty account, a model that was removed, a provider that is down)
// before falling back. With it, a connection that just failed that way is
// left out of later turns for a cool-down, then tried once more ("half-open"):
// success closes the breaker, another failure opens it for longer.
//
//   closed     healthy, used normally
//   open       left out until `until`
//   half_open  cool-down over; the next call is a trial
//
// Failures that say the connection itself is unusable (auth, quota,
// not_found) open the breaker at once. Transient ones (rate_limit, server,
// timeout, network, malformed, empty, unavailable) open it after
// TRANSIENT_THRESHOLD failures in a row. Everything else (the user's request
// was bad, the turn was cancelled, a token cap) says nothing about the
// connection and is ignored.
//
// Keys are `${scope}:${connectionId}`; the web app uses the user id as scope
// so one account's broken key never hides another account's connection.

export const HARD_KINDS = new Set(['auth', 'quota', 'not_found']);
const TRANSIENT_KINDS = new Set(['rate_limit', 'server', 'timeout', 'network', 'malformed', 'empty', 'unavailable', 'unknown']);
export const TRANSIENT_THRESHOLD = 3;

function envMs(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}
// Cool-downs: hard failures wait longer (a key does not fix itself in a
// minute); each failed trial doubles the wait, up to MAX.
const cooldowns = () => ({
  hard: envMs('VIRELIA_BREAKER_HARD_MS', 10 * 60_000),
  transient: envMs('VIRELIA_BREAKER_TRANSIENT_MS', 60_000),
  max: envMs('VIRELIA_BREAKER_MAX_MS', 60 * 60_000),
});

export function createHealthBook({ now = () => Date.now() } = {}) {
  const book = new Map(); // key -> {fails, openCount, until, kind, error, at, trial}

  const key = (scope, connId) => `${scope || ''}:${connId}`;

  function state(scope, connId) {
    const e = book.get(key(scope, connId));
    if (!e || !e.until) return 'closed';
    if (now() < e.until) return 'open';
    return 'half_open';
  }

  /** True when Auto may call this connection now. A half-open breaker lets one trial through at a time. */
  function available(scope, connId) {
    const s = state(scope, connId);
    if (s === 'closed') return true;
    if (s === 'open') return false;
    const e = book.get(key(scope, connId));
    return !e.trial;
  }

  /** Mark the start of a call (claims the half-open trial). */
  function begin(scope, connId) {
    const e = book.get(key(scope, connId));
    if (e && e.until && now() >= e.until) e.trial = true;
  }

  function success(scope, connId) {
    book.delete(key(scope, connId));
  }

  /** Record a failed call. Returns the entry when the breaker is (now) open. */
  function failure(scope, connId, kind, error = '') {
    const hard = HARD_KINDS.has(kind);
    if (!hard && !TRANSIENT_KINDS.has(kind)) return null;
    const k = key(scope, connId);
    const e = book.get(k) || { fails: 0, openCount: 0, until: 0, kind: '', error: '', at: 0, trial: false };
    const wasTrial = e.trial;
    e.trial = false;
    e.fails += 1;
    e.kind = kind;
    e.error = String(error || '').slice(0, 300);
    e.at = now();
    book.set(k, e);
    if (hard || wasTrial || e.fails >= TRANSIENT_THRESHOLD) {
      const c = cooldowns();
      const base = hard ? c.hard : c.transient;
      e.openCount += 1;
      e.until = now() + Math.min(c.max, base * 2 ** Math.max(0, e.openCount - 1));
      return { ...e };
    }
    return null;
  }

  /** What the UI shows for one connection. */
  function snapshot(scope, connId) {
    const e = book.get(key(scope, connId));
    const s = state(scope, connId);
    if (!e) return { state: 'closed' };
    return { state: s, kind: e.kind, error: e.error, failures: e.fails, until: e.until || 0 };
  }

  function reset(scope, connId) {
    if (connId === undefined) {
      for (const k of [...book.keys()]) if (k.startsWith(`${scope || ''}:`)) book.delete(k);
    } else book.delete(key(scope, connId));
  }

  return { state, available, begin, success, failure, snapshot, reset };
}

// The process-wide book used by Auto (web app and Telegram share it).
export const connectionHealth = createHealthBook();
