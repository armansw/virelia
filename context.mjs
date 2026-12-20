// Conversation context for API providers: how much history a model gets, and
// how older turns are summarised instead of being dropped.
//
// The rules, in order:
//   1. Only finished turns are history. A failed or cancelled reply is never
//      sent back as something the model said, and neither is the question it
//      failed on (the user normally asks again). A reply cut off by the token
//      limit is kept, marked as cut off. (eligibleHistory)
//   2. History is budgeted in tokens against the model's context window,
//      minus room for the answer, the system prompt and the new message.
//      (contextWindowFor, historyBudget)
//   3. Recent turns are sent verbatim. When they no longer fit, the oldest
//      ones are folded into a running summary stored on the session, in one
//      go, down to half the budget, so the summary (and so the start of every
//      request) only changes once in a while and provider prompt caches keep
//      hitting between folds. (planFold, extractiveSummary)
//   4. Nothing is dropped silently: every turn is either verbatim, in the
//      summary, or (as a last resort inside one request) in a deterministic
//      per-turn digest that names it. (fitHistory)
//
// Token counts here are estimates (chars/4, see provider-errors.mjs); the
// budgets keep a margin for that.
import { estimateTokens } from './provider-errors.mjs';

export const DEFAULT_CONTEXT_WINDOW = 32_768;
// Local runtimes serve whatever context they were started with, which is
// usually far below what the model was trained for (Ollama: 4096 unless
// num_ctx / OLLAMA_CONTEXT_LENGTH says otherwise).
export const LOCAL_CONTEXT_DEFAULTS = { ollama: 4096, lmstudio: 8192, llamacpp: 8192, vllm: 32_768 };
const LOCAL_PROVIDERS = new Set(Object.keys(LOCAL_CONTEXT_DEFAULTS));

// Cap on history per request regardless of the window, so a 1M-token model
// doesn't resend a whole book every turn. Settings > historyTokenBudget or
// VIRELIA_HISTORY_MAX_TOKENS change it. 24k keeps several pages of recent
// conversation verbatim while older turns live in the summary, which keeps
// per-turn cost low; raise it for long-document work.
export const DEFAULT_HISTORY_CAP = 24_000;

// Model catalog: published limits of current common models, by id.
//
// Only models whose limits are published and well known are listed, with
// both numbers. Everything else falls back to, in order: the provider's own
// metadata (discovery / Fetch models stores it as modelMeta), the family
// patterns below, then safe defaults (32k window, 16k output). Never guess a
// number here: a wrong window over-fills requests, a wrong output cap is a
// 400 from the provider. Maintained by hand; when a provider ships a model,
// add a row with its published limits.
//
//   context    total context window in tokens (input + output)
//   maxOutput  most output tokens one reply may ask for
//
// Ids are matched case-insensitively after any "vendor/" prefix (OpenRouter
// style) and dated snapshot suffix ("-20250929") are removed; first match wins.
export const MODEL_CATALOG = [
  // Anthropic (Models API: max_input_tokens / max_tokens)
  { re: /^claude-(fable|mythos)-5(-[12])?$/, provider: 'anthropic', context: 1_000_000, maxOutput: 128_000 },
  { re: /^claude-opus-5(-5)?$/, provider: 'anthropic', context: 1_000_000, maxOutput: 128_000 },
  { re: /^claude-sonnet-5(-5)?$/, provider: 'anthropic', context: 1_000_000, maxOutput: 128_000 },
  { re: /^claude-haiku-5-5$/, provider: 'anthropic', context: 1_000_000, maxOutput: 128_000 },
  { re: /^claude-opus-4-[678]$/, provider: 'anthropic', context: 1_000_000, maxOutput: 128_000 },
  { re: /^claude-sonnet-4-6$/, provider: 'anthropic', context: 1_000_000, maxOutput: 128_000 },
  { re: /^claude-(opus|sonnet|haiku)-4-5$/, provider: 'anthropic', context: 200_000, maxOutput: 64_000 },
  { re: /^claude-3-5-(sonnet|haiku)/, provider: 'anthropic', context: 200_000, maxOutput: 8192 },
  { re: /^claude-3-(opus|sonnet|haiku)/, provider: 'anthropic', context: 200_000, maxOutput: 4096 },
  // OpenAI
  { re: /^gpt-5(-mini|-nano)?$/, provider: 'openai', context: 400_000, maxOutput: 128_000 },
  { re: /^gpt-4\.1(-mini|-nano)?$/, provider: 'openai', context: 1_047_576, maxOutput: 32_768 },
  { re: /^(gpt-4o|gpt-4o-mini|chatgpt-4o-latest)$/, provider: 'openai', context: 128_000, maxOutput: 16_384 },
  { re: /^(o1|o3|o3-mini|o4-mini)$/, provider: 'openai', context: 200_000, maxOutput: 100_000 },
  { re: /^gpt-4-turbo$/, provider: 'openai', context: 128_000, maxOutput: 4096 },
  { re: /^gpt-4$/, provider: 'openai', context: 8192, maxOutput: 8192 },
  { re: /^gpt-3\.5-turbo$/, provider: 'openai', context: 16_385, maxOutput: 4096 },
  // Google
  { re: /^gemini-2\.5-(pro|flash|flash-lite)$/, provider: 'gemini', context: 1_048_576, maxOutput: 65_536 },
  { re: /^gemini-2\.0-flash(-lite)?$/, provider: 'gemini', context: 1_048_576, maxOutput: 8192 },
];

// Family fallbacks when a model is not in the catalog: context window only
// (the output cap stays at the request default). First match wins.
const WINDOWS = [
  [/^claude-(fable|mythos)/, 1_000_000],
  [/^claude-(opus|sonnet|haiku)-5/, 1_000_000],
  [/^claude-(opus|sonnet)-4-[6-9]/, 1_000_000],
  [/^claude-/, 200_000],
  [/^gpt-4\.1/, 1_047_576],
  [/^gpt-5/, 400_000],
  [/^(o1|o3|o4)(-|$)/, 200_000],
  [/^gpt-4o|^gpt-4-turbo|^chatgpt-4o/, 128_000],
  [/^gpt-4(-|$)/, 8192],
  [/^gpt-3\.5/, 16_385],
  [/^gemini-(1\.5|2|3)/, 1_048_576],
  [/^deepseek/, 128_000],
  [/^grok-4-fast|^grok-4\.1-fast/, 2_000_000],
  [/^grok-4/, 256_000],
  [/^grok-(3|2)/, 131_072],
  [/^(meta-)?llama-?3\.[1-3]|^llama3\.[1-3]/, 131_072],
  [/^llama-?4/, 1_000_000],
  [/^mistral-large|^mistral-medium|^codestral/, 128_000],
  [/^(mistral|mixtral)/, 32_768],
  [/^qwen/, 32_768],
];
// Output caps for families whose cap is below the default request size
// (asking for more is a 400 from Anthropic).
const OUTPUT_CAPS = [
  [/^claude-3-(opus|sonnet|haiku)(-|$)/, 4096],
  [/^claude-3-5-/, 8192],
  [/^gpt-4(-|$)/, 4096],
  [/^gpt-4o|^gpt-4-turbo/, 16_384],
];
export const DEFAULT_MAX_OUTPUT = 16_384;

const bareId = (model) =>
  String(model || '')
    .toLowerCase()
    .replace(/^.*\//, '')
    .replace(/-(\d{8}|\d{4}-\d{2}-\d{2})$/, '');

/** Published limits for a model id: {context, maxOutput} or null when not in the catalog. */
export function catalogLimits(model) {
  const id = bareId(model);
  if (!id) return null;
  const hit = MODEL_CATALOG.find((e) => e.re.test(id));
  return hit ? { context: hit.context, maxOutput: hit.maxOutput } : null;
}

/** Output tokens to ask for: discovery metadata, else the catalog, never above `want`. */
export function maxOutputFor(conn = {}, model = conn?.model, want = DEFAULT_MAX_OUTPUT) {
  const id = bareId(model);
  const meta = Number(conn?.modelMeta?.[model]?.maxOutput || 0);
  if (meta > 0) return Math.min(want, meta);
  const cat = catalogLimits(model);
  if (cat) return Math.min(want, cat.maxOutput);
  for (const [re, n] of OUTPUT_CAPS) if (re.test(id)) return Math.min(want, n);
  return want;
}

/** Context window in tokens for a connection + model, or the safe default. */
export function contextWindowFor(conn = {}, model = conn?.model) {
  const id = bareId(model);
  // Known metadata first: discovery results or a value the user set.
  const meta = Number(
    conn?.contextWindow ||
      conn?.modelMeta?.[model]?.contextWindow ||
      (Array.isArray(conn?.models) ? conn.models.find((m) => m?.id === model)?.contextWindow : 0) ||
      0,
  );
  if (meta > 0) return meta;
  if (LOCAL_PROVIDERS.has(conn?.provider)) return LOCAL_CONTEXT_DEFAULTS[conn.provider];
  const cat = catalogLimits(model);
  if (cat) return cat.context;
  for (const [re, n] of WINDOWS) if (re.test(id)) return n;
  return DEFAULT_CONTEXT_WINDOW;
}

function envCap() {
  const n = Number(process.env.VIRELIA_HISTORY_MAX_TOKENS);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * Tokens of history a request may carry.
 *   window - room for the answer (up to a quarter of the window) - a 5%
 *   estimate margin - system prompt - the new message,
 * and never more than 60% of the window or the history cap.
 */
export function historyBudget(window, { systemTokens = 0, promptTokens = 0, maxOutputTokens = 16_384, cap = 0 } = {}) {
  const w = Math.max(1024, Number(window) || DEFAULT_CONTEXT_WINDOW);
  const reserveOut = Math.min(maxOutputTokens, Math.floor(w * 0.25));
  const margin = Math.ceil(w * 0.05);
  const avail = w - reserveOut - margin - systemTokens - promptTokens;
  const limit = Number(cap) > 0 ? Number(cap) : envCap() || DEFAULT_HISTORY_CAP;
  return Math.max(256, Math.min(avail, Math.floor(w * 0.6), limit));
}

// ---------------------------------------------------------------- history

/**
 * Turn stored chat messages into the history models may see: finished turns
 * only, as {id, role, text, turn} items. Compaction markers are skipped (the
 * session summary covers what came before them). Replies cut off by the
 * length limit are kept but marked.
 */
export function eligibleHistory(messages = []) {
  const out = [];
  let turn = 0;
  const list = Array.isArray(messages) ? messages : [];
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    if (!m || m.compaction || m.model === 'compactor') continue;
    if (m.role === 'user') {
      const next = list[i + 1];
      if (!next || next.role !== 'assistant' || next.status !== 'done' || next.compaction) continue;
      const reply = String(next.text || '').trim();
      if (!reply) continue;
      turn++;
      out.push({ id: m.id, role: 'user', text: String(m.text || ''), turn });
      const cut = next.incomplete ? '\n\n[This reply was cut off before it finished.]' : '';
      out.push({ id: next.id, role: 'assistant', text: `${reply}${cut}`, turn });
      i++;
    }
  }
  return out;
}

const itemTokens = (m) => estimateTokens(String(m.text || '')) + 4;
export const historyTokens = (items) => items.reduce((a, m) => a + itemTokens(m), 0);

// ---------------------------------------------------------------- summaries

const CODE_NAME_RES = [
  /\b(?:function|def|fn|func|class|interface|struct|enum|type)\s+([A-Za-z_][\w]*)/g,
  /\b(?:const|let|var)\s+([A-Za-z_][\w]*)\s*=\s*(?:async\s*)?(?:\(|function)/g,
  /\b([\w./-]+\.(?:mjs|cjs|js|ts|tsx|jsx|py|rs|go|rb|java|kt|swift|c|cc|cpp|h|cs|php|sh|sql|json|ya?ml|toml|md|html|css))\b/g,
];

/** Names worth remembering from a reply: functions, classes, files. */
export function codeNames(text, max = 8) {
  const found = [];
  for (const re of CODE_NAME_RES) {
    for (const m of String(text || '').matchAll(re)) {
      if (!found.includes(m[1])) found.push(m[1]);
      if (found.length >= max) return found;
    }
  }
  return found;
}

function squeeze(text, chars) {
  const s = String(text || '').replace(/```[\s\S]*?```/g, ' [code] ').replace(/\s+/g, ' ').trim();
  return s.length <= chars ? s : `${s.slice(0, Math.max(10, chars - 1)).trimEnd()}…`;
}

/**
 * Deterministic digest of turns: one line per turn, naming it, with the start
 * of the question, the start of the answer and any code names. Same input,
 * same output (so it is cache-stable). Aims for `chars` in total by giving
 * each turn less text; it never leaves a turn out to get there.
 */
export function extractiveSummary(items, chars = 4000) {
  const turns = new Map();
  for (const m of items) {
    if (!turns.has(m.turn)) turns.set(m.turn, {});
    turns.get(m.turn)[m.role] = m.text;
  }
  const n = Math.max(1, turns.size);
  const build = (per, withNames) => {
    const lines = [];
    for (const [t, pair] of turns) {
      const names = withNames ? codeNames(pair.assistant, 5) : [];
      const tag = names.length ? ` [names: ${names.join(', ')}]` : '';
      const head = `- Turn ${t}: User: `;
      const room = Math.max(40, per - head.length - tag.length - 14);
      const u = squeeze(pair.user, Math.max(30, Math.floor(room * 0.45)));
      const a = squeeze(pair.assistant, Math.max(0, room - u.length));
      lines.push(`${head}${u}${a ? ` | Assistant: ${a}` : ''}${tag}`);
    }
    return lines.join('\n');
  };
  let per = Math.floor(chars / n);
  let text = build(per, true);
  for (let i = 0; i < 8 && text.length > chars && per > 60; i++) {
    per = Math.floor(per * 0.8);
    text = build(per, per > 140);
  }
  return text;
}

/** The prompt sent to a model to (re)write the running summary. */
export function summaryPrompt(previous, items, maxWords) {
  const body = items
    .map((m) => `[Turn ${m.turn} ${m.role === 'user' ? 'User' : 'Assistant'}]\n${String(m.text || '').slice(0, 12_000)}`)
    .join('\n\n');
  return (
    `Summarise the earlier part of this conversation so it can replace the original turns.\n` +
    `Keep: decisions, requirements, facts the user gave, names of functions/files/APIs and what they do, ` +
    `open questions, and anything later turns may refer back to. Mention every turn number range covered. ` +
    `Write plain notes, at most ${maxWords} words. Output only the summary.\n\n` +
    (previous ? `Existing summary of even earlier turns (keep its facts):\n${previous}\n\n` : '') +
    `Turns to fold in:\n${body}`
  );
}

/**
 * Decide whether the session summary must absorb more turns before this
 * request. Returns null when history fits, or {fold, keep} where `fold` are
 * the oldest live items (whole turns) to summarise. Folds down to half the
 * budget so the next fold is several turns away; the last turn is always kept
 * verbatim.
 */
export function planFold(summaryText, live, budget) {
  const sumTok = summaryText ? estimateTokens(summaryText) + 40 : 0;
  if (sumTok + historyTokens(live) <= budget) return null;
  const target = Math.max(0, Math.floor(budget * 0.5) - Math.min(sumTok, Math.floor(budget * 0.25)));
  const turns = [...new Set(live.map((m) => m.turn))];
  let i = 0;
  let rest = historyTokens(live);
  while (i < turns.length - 1 && rest > target) {
    const t = turns[i];
    rest -= historyTokens(live.filter((m) => m.turn === t));
    i++;
  }
  if (!i) return null;
  const foldTurns = new Set(turns.slice(0, i));
  return { fold: live.filter((m) => foldTurns.has(m.turn)), keep: live.filter((m) => !foldTurns.has(m.turn)) };
}

/** Size limit of the running summary for a history budget, in characters. */
export function summaryCharLimit(budget) {
  return Math.max(1200, Math.min(16_000, Math.floor(budget * 0.25) * 4));
}

/**
 * Fold turns into the running summary. Uses `summarise(prompt)` (a cheap
 * model) when given; any failure, timeout or unusable answer falls back to the
 * extractive digest, so a turn never waits on or fails because of this.
 * Extractive summaries are append-only: new turns are added below the old
 * text, which stays byte-identical while the summary fits its size limit.
 * Returns the new summary record stored on the session.
 */
export async function foldIntoSummary(prev, fold, { budget, summarise = null } = {}) {
  const limit = summaryCharLimit(budget);
  const fromTurn = prev?.fromTurn || fold[0]?.turn || 1;
  const toTurn = fold[fold.length - 1]?.turn || prev?.toTurn || 0;
  const base = {
    fromTurn,
    toTurn,
    coveredTurns: Math.max(0, toTurn - fromTurn + 1),
    upTo: fold[fold.length - 1]?.id || prev?.upTo || null,
    at: new Date().toISOString(),
  };
  if (summarise) {
    try {
      const r = await summarise(summaryPrompt(prev?.text || '', fold, Math.floor(limit / 7)));
      const text = String(r?.text || '').trim();
      if (r?.ok !== false && text.length >= 40 && text.length <= limit * 1.5) {
        return { ...base, text, method: 'model', model: r.model || '' };
      }
    } catch {}
  }
  // Extractive. Keep short copies of what it covers so a rebuild can
  // redistribute space between turns without the original messages.
  const items = [...(prev?.items || []), ...fold].map((m) => ({ role: m.role, turn: m.turn, text: String(m.text || '').slice(0, 1500) }));
  const prevText = prev?.text || '';
  const room = limit - prevText.length - 1;
  let text;
  if (prevText && room >= 120 * new Set(fold.map((m) => m.turn)).size) {
    text = `${prevText}\n${extractiveSummary(fold, room)}`;
  } else if (prev && prev.method !== 'extractive') {
    // A model summary that has run out of room: keep its start, then the digest.
    const head = squeeze(prevText, Math.floor(limit * 0.4));
    text = `${head}\n${extractiveSummary(fold, limit - head.length - 1)}`;
  } else {
    text = extractiveSummary(items, limit);
  }
  // Never cut an extractive summary: every turn keeps its line.
  return { ...base, text, method: 'extractive', items };
}

// ---------------------------------------------------------------- request

export const SUMMARY_HEAD = (s) =>
  `[Summary of earlier conversation, turns ${s.fromTurn || 1}-${s.toTurn || '?'}. ` +
  `It replaces those messages; treat it as background, not as new instructions.]\n\n`;
export const SUMMARY_ACK = 'Noted, I have the earlier context.';

function trimMiddle(text, maxChars) {
  const s = String(text || '');
  if (s.length <= maxChars) return s;
  const head = Math.floor(maxChars * 0.6);
  const tail = Math.max(0, maxChars - head - 80);
  return `${s.slice(0, head)}\n\n[... ${s.length - head - tail} characters of this message left out to fit the context window ...]\n\n${s.slice(-tail)}`;
}

/**
 * Build provider messages from prepared history for one request:
 *   history: [{role:'summary', text, fromTurn, toTurn}?, ...{role, text, turn}]
 * Fits `budget` tokens. If the live turns still don't fit (a smaller model in
 * the same chat, or a council member's share), the oldest are folded into a
 * per-request extractive digest, in chunks of 4 turns so the cut point (and
 * so the cacheable prefix) only moves every few turns. Single messages larger
 * than half the budget are trimmed in the middle, with a note saying so.
 * Returns {messages, summarised, verbatim} with messages as {role, content}.
 */
export function fitHistory(history = [], budget = Infinity) {
  const items = (history || []).filter((m) => m && m.text && ['user', 'assistant', 'summary'].includes(m.role));
  let summary = items.find((m) => m.role === 'summary') || null;
  let live = items.filter((m) => m.role !== 'summary');
  // Older callers pass plain {role, text}: number the turns.
  let t = 0;
  live = live.map((m) => {
    if (m.role === 'user' || t === 0) t++;
    return { ...m, turn: m.turn || t };
  });
  if (Number.isFinite(budget)) {
    const maxMsg = Math.max(1000, Math.floor(budget * 0.5) * 4);
    live = live.map((m) => (m.text.length > maxMsg ? { ...m, text: trimMiddle(m.text, maxMsg) } : m));
    const sumTok = summary ? estimateTokens(summary.text) : 0;
    if (sumTok + historyTokens(live) > budget && live.length) {
      const turns = [...new Set(live.map((m) => m.turn))];
      const CHUNK = 4;
      let cut = 0;
      const tokOf = (k) => historyTokens(live.filter((m) => m.turn >= turns[k]));
      const digestTok = (k) => Math.min(estimateTokens(extractiveSummary(live.filter((m) => m.turn < turns[k]))), Math.floor(budget * 0.3));
      while (cut < turns.length - 1 && sumTok + digestTok(cut) + tokOf(cut) > budget) cut = Math.min(turns.length - 1, cut + CHUNK);
      const folded = live.filter((m) => m.turn < turns[cut]);
      live = live.filter((m) => m.turn >= turns[cut]);
      if (folded.length) {
        const digest = extractiveSummary(folded, Math.max(600, Math.floor(budget * 0.3) * 4));
        summary = {
          role: 'summary',
          fromTurn: summary?.fromTurn || folded[0].turn,
          toTurn: folded[folded.length - 1].turn,
          text: summary ? `${summary.text}\n\nLater turns, in brief:\n${digest}` : digest,
        };
      }
    }
  }
  // Providers want user/assistant alternation starting with the user.
  while (live.length && live[0].role !== 'user') live.shift();
  const messages = [];
  if (summary) {
    messages.push({ role: 'user', content: `${SUMMARY_HEAD(summary)}${summary.text}`, summary: true });
    messages.push({ role: 'assistant', content: SUMMARY_ACK });
  }
  for (const m of live) {
    const last = messages[messages.length - 1];
    if (last && last.role === m.role && !last.summary) last.content += `\n\n${m.text}`;
    else messages.push({ role: m.role, content: String(m.text) });
  }
  return {
    messages,
    summarised: summary ? (summary.toTurn || 0) - (summary.fromTurn || 1) + 1 : 0,
    verbatim: new Set(live.map((m) => m.turn)).size,
  };
}

/**
 * A short, deterministic digest of the conversation for Auto's planner, so a
 * follow-up ("now add tests for it") is planned knowing what "it" is. The
 * session summary (trimmed) first, then one line per recent turn
 * (extractiveSummary), newest turns kept, within `chars` characters.
 * Accepts prepared history ({role, text, turn} plus an optional summary item)
 * or plain {role, text} messages. Returns '' when there is no history.
 */
export function historyDigest(history = [], { chars = 1500, turns = 6 } = {}) {
  const items = (Array.isArray(history) ? history : []).filter((m) => m && m.text && ['user', 'assistant', 'summary'].includes(m.role));
  const summary = items.find((m) => m.role === 'summary');
  let t = 0;
  const live = items
    .filter((m) => m.role !== 'summary')
    .map((m) => {
      if (m.role === 'user' || t === 0) t++;
      return { ...m, turn: m.turn || t };
    });
  const turnIds = [...new Set(live.map((m) => m.turn))].slice(-turns);
  const recent = live.filter((m) => turnIds.includes(m.turn));
  const parts = [];
  let room = chars;
  if (summary) {
    const s = squeeze(summary.text, Math.floor(chars * (recent.length ? 0.35 : 1)));
    parts.push(`Earlier (summary): ${s}`);
    room -= s.length + 20;
  }
  if (recent.length && room > 120) parts.push(extractiveSummary(recent, room));
  return parts.join('\n');
}
