// Server logs: plain text by default, one JSON object per line with
// VIRELIA_LOG_FORMAT=json (for journald/Docker log shippers).
//
//   log.info('provider_call', { conn: 'c1', model: 'gpt-4.1', ok: true, ms: 812 })
//   -> {"ts":"…","level":"info","event":"provider_call","conn":"c1",…}
//
// Logs never carry what users or models wrote, or secrets:
//   - fields whose name says content or credential (prompt, text, answer,
//     body, apiKey, token, password, …) are dropped, not clipped;
//   - strings that look like an API key or bearer token are masked;
//   - every string is capped at 300 characters.
// Callers pass ids, kinds, counts and timings; the filter is the safety net.

const CONTENT_OR_SECRET = /^(prompt|text|answer|output|input|content|body|messages?|history|system|summary|snippet|cmd|command|key|apikey|api_key|token|accesstoken|refreshtoken|secret|password|passphrase|authorization|cookie|privatekey|p256dh|auth|endpoint)$/i;
const SECRETISH = /\b(sk-[A-Za-z0-9_-]{8,}|sk-ant-[A-Za-z0-9_-]{8,}|xai-[A-Za-z0-9_-]{8,}|gsk_[A-Za-z0-9]{8,}|AIza[0-9A-Za-z_-]{20,}|ghp_[A-Za-z0-9]{20,}|[0-9]{6,}:[A-Za-z0-9_-]{30,})\b|Bearer\s+[^\s"']+/g;
const MAX_STR = 300;

export function scrubString(s) {
  const out = String(s).replace(SECRETISH, '[redacted]');
  return out.length > MAX_STR ? `${out.slice(0, MAX_STR)}…` : out;
}

/** Safe copy of log fields (see the rules above). */
export function scrubFields(fields = {}, depth = 0) {
  const out = {};
  for (const [k, v] of Object.entries(fields || {})) {
    if (CONTENT_OR_SECRET.test(k)) continue;
    if (v === undefined || typeof v === 'function') continue;
    if (v instanceof Error) {
      out[k] = { name: v.name, ...(v.code ? { code: String(v.code) } : {}), message: scrubString(v.message || '') };
    } else if (typeof v === 'string') out[k] = scrubString(v);
    else if (v && typeof v === 'object') out[k] = depth < 2 && !Array.isArray(v) ? scrubFields(v, depth + 1) : scrubString(JSON.stringify(v));
    else out[k] = v;
  }
  return out;
}

export function logFormat(env = process.env) {
  return String(env.VIRELIA_LOG_FORMAT || '').toLowerCase() === 'json' ? 'json' : 'text';
}

/**
 * A logger. `sink` receives (level, line) and defaults to console; `format`
 * defaults to VIRELIA_LOG_FORMAT, read at each call so tests and restarts
 * agree.
 */
export function createLogger({ sink = null, format = null, now = () => new Date() } = {}) {
  const write =
    sink ||
    ((level, line) => {
      if (level === 'error') console.error(line);
      else if (level === 'warn') console.warn(line);
      else console.log(line);
    });
  function emit(level, event, msg, fields) {
    const safe = scrubFields(fields);
    if ((format || logFormat()) === 'json') {
      write(level, JSON.stringify({ ts: now().toISOString(), level, event, ...(msg ? { msg: scrubString(msg) } : {}), ...safe }));
      return;
    }
    const extras = Object.entries(safe)
      .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`)
      .join(' ');
    write(level, [msg ? scrubString(msg) : event, extras].filter(Boolean).join(' '));
  }
  // log.info(event, fields) or log.info(event, 'Human sentence', fields)
  const fn = (level) => (event, msgOrFields, maybeFields) =>
    typeof msgOrFields === 'string' ? emit(level, event, msgOrFields, maybeFields) : emit(level, event, '', msgOrFields);
  return { info: fn('info'), warn: fn('warn'), error: fn('error') };
}

export const log = createLogger();
