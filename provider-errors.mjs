// Provider error model, retry policy and token estimates for API connections.
//
// Every failed provider call is described by one `errorKind`. The kind decides
// three things, all in KINDS below:
//   retry     worth retrying the same provider (with backoff) before giving up
//   fallback  worth trying a different connection (Auto) with the same prompt
//   message   the plain sentence shown to the user
// The provider's own text (`providerMessage`) is kept separately for the job
// log / details view; it is never the headline.
//
// Kinds:
//   auth            key missing, rejected or not allowed (401/403)
//   quota           out of credit / billing limit (402, 429 insufficient_quota)
//   rate_limit      too many requests (429)
//   not_found       model or endpoint does not exist (404)
//   context_length  prompt longer than the model's context window
//   bad_request     the provider refused the request as invalid (400/422)
//   server          provider-side failure or overload (5xx, 529, in-stream overloaded)
//   timeout         no connection / first byte / data within the time limit
//   network         connection refused/reset, DNS failure, stream cut off
//   malformed       not a model response (HTML page, garbage, wrong format)
//   empty           a valid response with no content
//   blocked         Virelia's network policy refused the address
//   busy            the local model is serving another reply
//   unavailable     the local model service is not ready
//   loop            the loop guard stopped a repeating model
//   cancelled       the user stopped the turn
//   budget          Virelia's own session or daily token cap refused the call
//   unknown         anything else

export const KINDS = {
  auth: { retry: false, fallback: true, message: (p) => `The API key for ${p} was rejected or lacks access. Update it in Connections.` },
  quota: { retry: false, fallback: true, message: (p) => `${p} says the account is out of credit or over its spending limit.` },
  rate_limit: { retry: true, fallback: true, message: (p) => `${p} is rate-limiting requests. Try again in a moment.` },
  not_found: { retry: false, fallback: true, message: (p, m) => `${p} does not know the model${m ? ` "${m}"` : ''} (or the endpoint). Use Fetch models to pick one that exists.` },
  context_length: { retry: false, fallback: false, message: (p) => `The conversation is too long for this ${p} model. Start a new chat or compact the history.` },
  bad_request: { retry: false, fallback: false, message: (p) => `${p} rejected the request as invalid.` },
  server: { retry: true, fallback: true, message: (p) => `${p} had a server error or is overloaded.` },
  timeout: { retry: false, fallback: true, message: (p) => `${p} did not respond in time.` },
  network: { retry: true, fallback: true, message: (p) => `Could not reach ${p} (network error or connection closed early).` },
  malformed: { retry: false, fallback: true, message: (p) => `${p} sent something that is not a model response (check the base URL).` },
  empty: { retry: false, fallback: true, message: (p) => `${p} returned an empty response.` },
  blocked: { retry: false, fallback: false, message: (p) => `Virelia's network policy blocked the address for ${p}.` },
  busy: { retry: false, fallback: true, message: () => 'The local model is busy with another reply. Wait for it to finish.' },
  unavailable: { retry: false, fallback: true, message: (p) => `${p} is not ready right now.` },
  loop: { retry: false, fallback: false, message: () => 'The loop guard stopped this turn because the model began repeating itself.' },
  cancelled: { retry: false, fallback: false, message: () => 'Stopped.' },
  budget: { retry: false, fallback: false, message: () => 'The token cap in Settings was reached, so no more model calls were made.' },
  unknown: { retry: false, fallback: true, message: (p) => `${p} failed.` },
};

export const isRetryable = (kind) => Boolean(KINDS[kind]?.retry);
export const shouldFallback = (kind) => (KINDS[kind] ? KINDS[kind].fallback : true);
export function userMessage(kind, provider = 'The provider', model = '') {
  return (KINDS[kind] || KINDS.unknown).message(provider || 'The provider', model);
}

/** An error that already knows its kind. Thrown inside transports, turned into a result by the caller. */
export class ProviderError extends Error {
  constructor(kind, providerMessage = '', { status = 0, retryAfterMs = null, phase = '' } = {}) {
    super(providerMessage || kind);
    this.name = 'ProviderError';
    this.kind = KINDS[kind] ? kind : 'unknown';
    this.providerMessage = String(providerMessage || '');
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.phase = phase;
  }
}

const CONTEXT_RE = /context.?length|context.?window|maximum context|too many tokens|prompt is too long|input is too long|too long for|reduce the length|exceeds? (the )?(max|limit)|max_tokens.*too large|request too large/i;
const QUOTA_RE = /insufficient.?quota|quota|billing|credit balance|exceeded your current|payment required|spend(ing)? limit|out of credits/i;
const AUTH_RE = /invalid.?api.?key|incorrect api key|unauthori[sz]ed|authentication|permission|forbidden|api key not valid|invalid x-api-key/i;
const NOT_FOUND_RE = /model.{0,40}(not found|does not exist|not exist|unknown|is not supported|not available)|no such model|model_not_found|not_found_error|try pulling it/i;
const OVERLOAD_RE = /overloaded|server.?error|internal error|unavailable|bad gateway|upstream/i;
const RATE_RE = /rate.?limit|too many requests/i;

/** Pull a human-readable message out of a provider error body (JSON or text). */
export function extractProviderMessage(body) {
  const raw = String(body ?? '').trim();
  if (!raw) return '';
  try {
    const j = JSON.parse(raw);
    const e = j?.error ?? j;
    const msg = typeof e === 'string' ? e : e?.message || j?.message || j?.detail || '';
    if (msg) return String(msg).slice(0, 500);
  } catch {}
  if (/^\s*</.test(raw)) {
    const title = raw.match(/<title>([^<]*)<\/title>/i)?.[1] || raw.match(/<h1>([^<]*)<\/h1>/i)?.[1] || 'HTML page';
    return `HTML response: ${title.trim()}`.slice(0, 200);
  }
  return raw.slice(0, 500);
}

/**
 * Classify a provider error from whatever we have: an HTTP status, an error
 * body, or an error object from inside a stream ({type, code, message}).
 */
export function classifyProviderError({ status = 0, body = '', error = null } = {}) {
  let text = '';
  let code = '';
  if (error && typeof error === 'object') {
    text = String(error.message || '');
    code = String(error.type || error.code || error.status || '');
  } else if (typeof error === 'string') {
    text = error;
  }
  if (!text) text = extractProviderMessage(body);
  if (!code) {
    try {
      const j = JSON.parse(String(body || ''));
      const e = j?.error;
      if (e && typeof e === 'object') code = String(e.type || e.code || e.status || '');
    } catch {}
  }
  const hay = `${code} ${text}`;
  const n = Number(status) || Number(code) || 0;
  if (CONTEXT_RE.test(hay) || n === 413) return 'context_length';
  if (n === 402 || /insufficient_quota|billing/i.test(code) || (n === 429 && QUOTA_RE.test(hay))) return 'quota';
  if (n === 401 || n === 403 || /authentication_error|permission_error|invalid_api_key/i.test(code)) return 'auth';
  if (n === 429 || /rate_limit/i.test(code) || RATE_RE.test(text)) return 'rate_limit';
  if (n === 404 || NOT_FOUND_RE.test(hay)) return 'not_found';
  if (n === 408) return 'timeout';
  if (n >= 500 || /overloaded_error|api_error|server_error/i.test(code) || OVERLOAD_RE.test(hay)) return 'server';
  if (AUTH_RE.test(hay)) return 'auth';
  if (QUOTA_RE.test(hay)) return 'quota';
  if (n === 400 || n === 422 || /invalid_request/i.test(code)) return 'bad_request';
  return 'unknown';
}

/** Kind for a thrown low-level error (socket, DNS, abort, netguard). */
export function classifyException(err, { aborted = false } = {}) {
  if (aborted || err?.name === 'AbortError') return 'cancelled';
  if (err instanceof ProviderError || err?.name === 'ProviderError') return err.kind;
  if (err?.name === 'TimeoutError') return 'timeout';
  const code = String(err?.code || err?.cause?.code || '');
  const msg = String(err?.message || '');
  if (code === 'OUTBOUND_BLOCKED' || err?.name === 'OutboundBlockedError') return /could not resolve/i.test(msg) ? 'network' : 'blocked';
  if (/ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT/.test(code)) return 'timeout';
  if (/ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EPIPE|UND_ERR_SOCKET|ERR_STREAM_PREMATURE_CLOSE/.test(code)) return 'network';
  if (/fetch failed|socket hang up|network|terminated|other side closed/i.test(msg)) return 'network';
  return 'unknown';
}

/** Retry-After header (seconds or HTTP date) to milliseconds, or null. */
export function parseRetryAfter(value, now = Date.now()) {
  if (value === undefined || value === null || value === '') return null;
  const s = String(value).trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(Number(s) * 1000);
  const t = Date.parse(s);
  return Number.isFinite(t) ? Math.max(0, t - now) : null;
}

export const RETRY_DEFAULTS = { maxRetries: 2, baseMs: 1000, capMs: 30_000, maxRetryAfterMs: 60_000 };

/**
 * Delay before retry number `attempt` (1-based): exponential backoff with full
 * jitter, or the provider's Retry-After when it gave one. Returns null when the
 * provider asks for a wait longer than `maxRetryAfterMs` (fail now so Auto can
 * move to another connection instead of holding the turn).
 */
export function backoffDelay(attempt, retryAfterMs = null, opts = {}, rand = Math.random) {
  const { baseMs, capMs, maxRetryAfterMs } = { ...RETRY_DEFAULTS, ...opts };
  if (retryAfterMs !== null && retryAfterMs !== undefined) {
    if (retryAfterMs > maxRetryAfterMs) return null;
    return Math.max(0, retryAfterMs) + Math.floor(rand() * 250);
  }
  const ceiling = Math.min(capMs, baseMs * 2 ** (attempt - 1));
  return Math.floor(ceiling / 2 + rand() * (ceiling / 2));
}

/** Sleep that rejects with an AbortError when `signal` aborts. */
export function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// Token estimate used when a provider reports no usage. Heuristic: about 4
// characters per token, which is what BPE tokenizers (OpenAI, Anthropic,
// Llama, Qwen) average on English prose and code. Off by up to ~30% for other
// languages; results using it are flagged `estimated: true`.
export const CHARS_PER_TOKEN = 4;
export function estimateTokens(text) {
  const n = typeof text === 'string' ? text.length : JSON.stringify(text ?? '').length;
  return n ? Math.ceil(n / CHARS_PER_TOKEN) : 0;
}
