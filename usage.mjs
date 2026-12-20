// Per-call usage records, prices and spend.
//
// Every provider call (single-model turns, Auto workers, the planner, the
// synthesis step, history summaries, Test connection excluded) is recorded as
// one compact JSON line in <user dir>/usage.jsonl:
//   {t, s, c, p, k, m, r, i, o, ch, cw, e, ms, ek, ok, usd}
//   t   time (ms)            s  chat session id     c  connection id
//   p   provider             k  connection kind     m  model
//   r   role: single | worker | planner | synthesis | summary
//   i   prompt tokens (always including cached ones)   o  output tokens
//   ch  cached prompt tokens  cw cache-write tokens    e  1 when estimated
//   ms  latency               ek errorKind on failure ok 1/0
//   usd cost the provider reported (OpenRouter), if any
// The file rotates at 4 MB (one previous file kept), so the log stays bounded.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

// ---------------------------------------------------------------- prices

// List prices in USD per 1M tokens: input, output, cached input (cache read)
// and cache write. Only models whose public price we know; anything else is
// "price unknown" (tokens are still counted). Prices change: override or add
// models in Settings (orchestrator.prices). Checked 2026-12.
export const PRICES_AS_OF = '2026-12';
const P = (inp, out, cached = null, cacheWrite = null) => ({ in: inp, out, cached, cacheWrite });
// Anthropic cache writes (5-minute TTL) cost 1.25x input.
const A = (inp, out, cached) => P(inp, out, cached, +(inp * 1.25).toFixed(4));
const BUILTIN_PRICES = [
  // Anthropic
  [/^claude-fable-5-2|^claude-mythos-5-2/, A(8, 40, 0.2)],
  [/^claude-fable-5-1|^claude-mythos-5-1/, A(10, 50, 0.25)],
  [/^claude-fable-5|^claude-mythos-5/, A(10, 50, 1)],
  [/^claude-opus-5-5/, A(4, 20, 0.2)],
  [/^claude-opus-5|^claude-opus-4-[5-8]/, A(5, 25, 0.5)],
  [/^claude-opus-4|^claude-3-opus/, A(15, 75, 1.5)],
  [/^claude-sonnet-5-5/, A(2, 10, 0.1)],
  [/^claude-sonnet-5/, A(2, 10, 0.2)],
  [/^claude-sonnet-4|^claude-3-[57]-sonnet/, A(3, 15, 0.3)],
  [/^claude-haiku-5-5/, A(0.1, 0.5, 0.01)],
  [/^claude-haiku-4-5/, A(1, 5, 0.1)],
  [/^claude-3-5-haiku/, A(0.8, 4, 0.08)],
  // OpenAI (exact families; newer ids are "price unknown" until added)
  [/^gpt-4\.1(-\d{4}-\d\d-\d\d)?$/, P(2, 8, 0.5)],
  [/^gpt-4\.1-mini(-\d{4}-\d\d-\d\d)?$/, P(0.4, 1.6, 0.1)],
  [/^gpt-4\.1-nano(-\d{4}-\d\d-\d\d)?$/, P(0.1, 0.4, 0.025)],
  [/^gpt-4o(-\d{4}-\d\d-\d\d)?$/, P(2.5, 10, 1.25)],
  [/^gpt-4o-mini(-\d{4}-\d\d-\d\d)?$/, P(0.15, 0.6, 0.075)],
  [/^gpt-5(-\d{4}-\d\d-\d\d)?$/, P(1.25, 10, 0.125)],
  [/^gpt-5-mini(-\d{4}-\d\d-\d\d)?$/, P(0.25, 2, 0.025)],
  [/^gpt-5-nano(-\d{4}-\d\d-\d\d)?$/, P(0.05, 0.4, 0.005)],
  [/^o3(-\d{4}-\d\d-\d\d)?$/, P(2, 8, 0.5)],
  [/^o4-mini(-\d{4}-\d\d-\d\d)?$/, P(1.1, 4.4, 0.275)],
  // DeepSeek (V3.2 API pricing; cache hit = cached)
  [/^deepseek-(chat|reasoner)$/, P(0.28, 0.42, 0.028)],
  // xAI
  [/^grok-4(-\d{4})?$/, P(3, 15, 0.75)],
  [/^grok-3$/, P(3, 15, 0.75)],
  [/^grok-3-mini$/, P(0.3, 0.5, 0.075)],
  // Google (prompts up to 200k tokens)
  [/^gemini-2\.5-pro$/, P(1.25, 10)],
  [/^gemini-2\.5-flash$/, P(0.3, 2.5)],
  [/^gemini-2\.5-flash-lite$/, P(0.1, 0.4)],
];

// Runtimes on the user's own machine cost nothing per token.
const LOCAL_FREE = new Set(['ollama', 'lmstudio', 'vllm', 'llamacpp', 'violet']);

function cleanId(model) {
  return String(model || '').toLowerCase().trim().replace(/^.*\//, '');
}

/**
 * Price for a call. `overrides` is { "<model id>": {in, out, cached?, cacheWrite?} }
 * where a key ending in "*" matches a prefix. Returns
 *   {in, out, cached, cacheWrite, source: 'override'|'builtin'|'local'} or
 *   {source: 'subscription'} for CLI subscriptions, or null when unknown.
 */
export function priceFor({ provider = '', kind = '', model = '' } = {}, overrides = {}) {
  const full = String(model || '').toLowerCase().trim();
  const id = cleanId(model);
  for (const [k, v] of Object.entries(overrides || {})) {
    const key = String(k).toLowerCase().trim();
    const hit = key.endsWith('*') ? full.startsWith(key.slice(0, -1)) || id.startsWith(key.slice(0, -1)) : key === full || key === id;
    if (hit && v && Number.isFinite(Number(v.in)) && Number.isFinite(Number(v.out))) {
      return {
        in: Number(v.in),
        out: Number(v.out),
        cached: Number.isFinite(Number(v.cached)) && v.cached !== null && v.cached !== '' ? Number(v.cached) : null,
        cacheWrite: Number.isFinite(Number(v.cacheWrite)) && v.cacheWrite !== null && v.cacheWrite !== '' ? Number(v.cacheWrite) : null,
        source: 'override',
      };
    }
  }
  if (kind === 'cli') return { source: 'subscription' };
  if (LOCAL_FREE.has(provider)) return { in: 0, out: 0, cached: 0, cacheWrite: 0, source: 'local' };
  for (const [re, p] of BUILTIN_PRICES) if (re.test(id)) return { ...p, source: 'builtin' };
  return null;
}

/**
 * USD for one record, or null when the price is unknown (never a guess).
 * Cached tokens without a cached price are charged at the input price, which
 * is an upper bound.
 */
export function costOf(rec, overrides = {}) {
  if (Number.isFinite(rec.usd)) return rec.usd;
  const price = priceFor({ provider: rec.p, kind: rec.k, model: rec.m }, overrides);
  if (!price || price.source === 'subscription') return null;
  const cached = Math.min(rec.ch || 0, rec.i || 0);
  const write = Math.min(rec.cw || 0, Math.max(0, (rec.i || 0) - cached));
  const fresh = Math.max(0, (rec.i || 0) - cached - write);
  const usd =
    (fresh * price.in + cached * (price.cached ?? price.in) + write * (price.cacheWrite ?? price.in) + (rec.o || 0) * price.out) / 1e6;
  return Math.round(usd * 1e6) / 1e6;
}

// ---------------------------------------------------------------- records

/**
 * Normalise a provider result into a usage record. Claude Code reports
 * input_tokens without its cache reads, so those are added back to keep
 * `i` = the whole prompt for every provider.
 */
export function makeRecord({ conn = {}, res = {}, role = 'single', sessionId = '', ms = 0, at = Date.now() } = {}) {
  const t = res.tokens || {};
  const cached = Number(t.cached || 0);
  const write = Number(t.cacheWrite || 0);
  let input = Number(t.input || 0);
  if (conn.kind === 'cli' && conn.cliAgent === 'claude') input += cached + write;
  const rec = {
    t: at,
    s: sessionId || '',
    c: conn.id || res.connId || '',
    p: conn.kind === 'cli' ? `cli:${conn.cliAgent || ''}` : conn.provider || '',
    k: conn.kind || '',
    m: String(res.model || conn.model || ''),
    r: role,
    i: input,
    o: Number(t.output || 0),
    ok: res.ok ? 1 : 0,
    ms: Math.max(0, Math.round(ms || Number(res.elapsedSec || 0) * 1000)),
  };
  if (cached) rec.ch = cached;
  if (write) rec.cw = write;
  if (t.estimated) rec.e = 1;
  if (!res.ok && res.errorKind) rec.ek = res.errorKind;
  if (Number.isFinite(Number(t.cost)) && t.cost !== undefined && t.cost !== null) rec.usd = Number(t.cost);
  return rec;
}

const ROTATE_BYTES = 4 * 1024 * 1024;
export const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * Usage log for all users. `fileFor(uid)` gives the jsonl path of a user.
 * Keeps today's token total per user in memory for the daily cap.
 */
export function createUsageLog(fileFor) {
  const today = new Map(); // uid -> {day, tokens}

  function readRecords(uid) {
    const file = fileFor(uid);
    const out = [];
    for (const f of [`${file}.1`, file]) {
      if (!existsSync(f)) continue;
      let raw = '';
      try {
        raw = readFileSync(f, 'utf8');
      } catch {
        continue;
      }
      for (const line of raw.split('\n')) {
        if (!line) continue;
        try {
          out.push(JSON.parse(line));
        } catch {}
      }
    }
    return out;
  }

  function todayEntry(uid) {
    const key = String(uid);
    const d = dayOf(Date.now());
    let e = today.get(key);
    if (!e || e.day !== d) {
      e = { day: d, tokens: 0 };
      for (const r of readRecords(key)) if (dayOf(r.t) === d) e.tokens += (r.i || 0) + (r.o || 0);
      today.set(key, e);
    }
    return e;
  }

  function record(uid, rec) {
    const key = String(uid);
    const file = fileFor(key);
    const e = todayEntry(key); // load today's total before this record is on disk
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      try {
        if (statSync(file).size > ROTATE_BYTES) renameSync(file, `${file}.1`);
      } catch {}
      appendFileSync(file, `${JSON.stringify(rec)}\n`, { mode: 0o600 });
    } catch (err) {
      console.error(`Usage: could not record a call for ${key}: ${err.message}`);
    }
    if (dayOf(rec.t) === e.day) e.tokens += (rec.i || 0) + (rec.o || 0);
  }

  return {
    record,
    readRecords,
    todayTokens: (uid) => todayEntry(uid).tokens,
  };
}

function bucket() {
  return { calls: 0, errors: 0, input: 0, output: 0, cached: 0, cacheWrite: 0, estimatedCalls: 0, usd: 0, priceUnknownCalls: 0, ms: 0 };
}
function add(b, r, usd) {
  b.calls++;
  if (!r.ok) b.errors++;
  b.input += r.i || 0;
  b.output += r.o || 0;
  b.cached += r.ch || 0;
  b.cacheWrite += r.cw || 0;
  if (r.e) b.estimatedCalls++;
  if (usd === null) b.priceUnknownCalls++;
  else b.usd += usd;
  b.ms += r.ms || 0;
}
function finish(b) {
  const out = { ...b, usd: Math.round(b.usd * 1e6) / 1e6, avgMs: b.calls ? Math.round(b.ms / b.calls) : 0 };
  delete out.ms;
  return out;
}

/**
 * Aggregate records: totals plus breakdowns per day, provider, model,
 * connection, role and session. `days` limits to the last N days (0 = all),
 * `sessionId` to one chat.
 */
export function summarizeUsage(records, { days = 30, sessionId = '', overrides = {}, now = Date.now() } = {}) {
  const since = days > 0 ? now - days * 86_400_000 : 0;
  const total = bucket();
  const groups = { byDay: {}, byProvider: {}, byModel: {}, byConnection: {}, byRole: {}, bySession: {} };
  for (const r of records) {
    if (r.t < since) continue;
    if (sessionId && r.s !== sessionId) continue;
    const usd = costOf(r, overrides);
    add(total, r, usd);
    const keys = { byDay: dayOf(r.t), byProvider: r.p || 'unknown', byModel: `${r.p || '?'}:${r.m || '?'}`, byConnection: r.c || 'unknown', byRole: r.r || 'single', bySession: r.s || '-' };
    for (const [g, k] of Object.entries(keys)) {
      if (!groups[g][k]) groups[g][k] = bucket();
      add(groups[g][k], r, usd);
    }
  }
  const sorted = (obj, by = (a, b) => b[1].calls - a[1].calls) => Object.fromEntries(Object.entries(obj).sort(by).map(([k, v]) => [k, finish(v)]));
  return {
    ...finish(total),
    byDay: sorted(groups.byDay, (a, b) => a[0].localeCompare(b[0])),
    byProvider: sorted(groups.byProvider),
    byModel: sorted(groups.byModel),
    byConnection: sorted(groups.byConnection),
    byRole: sorted(groups.byRole),
    bySession: Object.fromEntries(Object.entries(sorted(groups.bySession)).slice(0, 50)),
  };
}
