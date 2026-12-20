// Web search for chats: only through a provider the owner set up.
//
// Providers (pick with VIRELIA_SEARCH, or the first one configured wins):
//   searxng  a SearXNG instance (JSON API enabled): VIRELIA_SEARXNG_URL or
//            Settings > Web search. May be on this machine or the LAN.
//   brave    Brave Search API: VIRELIA_BRAVE_API_KEY.
//   violet   the VIOLET hub's /api/search, used only after the hub at
//            127.0.0.1:8080 has been identified by its /api/hub/models
//            contract (VIRELIA_VIOLET=1 installs or a saved VIOLET connection).
//   off      never search.
// Nothing is ever posted to an address that wasn't identified or configured.
//
// When to search (Settings > Web search, per account):
//   off   never, unless the message's own globe toggle is "on"
//   ask   default: a message that looks like it needs current information
//         gets a note offering a search, nothing is sent
//   auto  such messages are searched automatically
// The composer's per-message toggle ("on") always searches explicitly.
import { assertOutboundAllowed } from './netguard.mjs';
import { VIOLET_URL } from './violet.mjs';

export const SEARCH_TIMEOUT_MS = 10_000;

export function looksLikeSearch(prompt) {
  const q = String(prompt || '').trim();
  const low = q.toLowerCase();
  if (q.length < 6) return false;
  if (/\b(search|google|look up|lookup|find online|web search|browse|latest news|current price|weather|stock price)\b/i.test(low)) return true;
  if (/^(hi|hello|hey|yo|sup|thanks|thank you|ok|okay|yes|no|good (morning|afternoon|evening))\b[!?. ]*$/i.test(low)) return false;
  return /\b(today|tonight|yesterday|this week|this month|this year|right now|nowadays|latest|newest|recent|recently|news|price|weather|score|released|release date|changelog|who won|what happened|bitcoin|btc|crypto|market)\b/i.test(low);
}

/**
 * Should this turn search? Returns 'search' | 'suggest' | 'none'.
 *   turn   the message's own toggle: 'on' | 'off' | 'auto'
 *   mode   the account setting: 'off' | 'ask' | 'auto'
 */
export function searchDecision(prompt, turn = 'auto', mode = 'ask') {
  if (turn === 'on') return 'search';
  if (turn === 'off' || mode === 'off') return 'none';
  if (!looksLikeSearch(prompt)) return 'none';
  return mode === 'auto' ? 'search' : 'suggest';
}

let violetSeen = { at: 0, ok: false };
/** True when 127.0.0.1:8080 is a VIOLET hub (its /api/hub/models contract); cached 5 min. */
export async function violetHubIdentified({ fetchImpl = globalThis.fetch, force = false } = {}) {
  if (!force && Date.now() - violetSeen.at < 5 * 60_000) return violetSeen.ok;
  let ok = false;
  try {
    const res = await fetchImpl(new URL('/api/hub/models', VIOLET_URL), { redirect: 'error', signal: AbortSignal.timeout(1500) });
    const j = res.ok ? await res.json() : null;
    ok = Boolean(j && Array.isArray(j.models) && 'switching' in j);
  } catch {}
  violetSeen = { at: Date.now(), ok };
  return ok;
}

/**
 * The configured provider: {type, label, url?} or null.
 * `settings.searxngUrl` comes from the owner's settings; `violetAllowed`
 * says whether this install may look for a VIOLET hub at all.
 */
export async function resolveSearchProvider({ env = process.env, settings = {}, violetAllowed = false, fetchImpl } = {}) {
  const pick = String(env.VIRELIA_SEARCH || '').toLowerCase();
  if (pick === 'off') return null;
  const searxng = String(settings.searxngUrl || env.VIRELIA_SEARXNG_URL || '').trim();
  const brave = String(env.VIRELIA_BRAVE_API_KEY || '').trim();
  const options = {
    searxng: () => (searxng ? { type: 'searxng', label: 'SearXNG', url: searxng.replace(/\/+$/, '') } : null),
    brave: () => (brave ? { type: 'brave', label: 'Brave Search', key: brave } : null),
    violet: async () => ((violetAllowed || pick === 'violet') && (await violetHubIdentified({ fetchImpl })) ? { type: 'violet', label: 'VIOLET hub' } : null),
  };
  if (pick && options[pick]) return options[pick]();
  return options.searxng() || options.brave() || (await options.violet());
}

const domainOf = (u) => {
  try {
    return new URL(u).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
};
const clean = (s, n) => String(s || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().slice(0, n);

/**
 * Run one search. Returns {provider, query, date, items, ctxBlocks} or null
 * when nothing was found. Throws on a provider failure (the caller shows it).
 */
export async function webSearch(provider, query, { signal, timeoutMs = SEARCH_TIMEOUT_MS, fetchImpl = globalThis.fetch, allowPrivate = true } = {}) {
  if (!provider) return null;
  const q = String(query || '').slice(0, 240);
  const sig = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
  let hits = [];
  let date = new Date().toISOString().slice(0, 10);
  if (provider.type === 'searxng') {
    const url = `${provider.url}/search?format=json&q=${encodeURIComponent(q)}`;
    await assertOutboundAllowed(url, { allowPrivate });
    const res = await fetchImpl(url, { redirect: 'error', signal: sig, headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`SearXNG returned HTTP ${res.status}${res.status === 403 ? ' (enable the json format in its settings.yml)' : ''}`);
    const j = await res.json();
    hits = (Array.isArray(j.results) ? j.results : []).slice(0, 5).map((r) => ({ title: r.title, url: r.url, snippet: r.content }));
  } else if (provider.type === 'brave') {
    const res = await fetchImpl(`https://api.search.brave.com/res/v1/web/search?count=5&q=${encodeURIComponent(q)}`, {
      redirect: 'error',
      signal: sig,
      headers: { Accept: 'application/json', 'X-Subscription-Token': provider.key },
    });
    if (!res.ok) throw new Error(`Brave Search returned HTTP ${res.status}`);
    const j = await res.json();
    hits = (j.web?.results || []).slice(0, 5).map((r) => ({ title: r.title, url: r.url, snippet: r.description }));
  } else if (provider.type === 'violet') {
    const res = await fetchImpl(new URL('/api/search', VIOLET_URL), {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: q, max_results: 5, fetch_pages: 3 }),
      signal: sig,
    });
    if (!res.ok) throw new Error(`The VIOLET hub's search returned HTTP ${res.status}`);
    const j = await res.json();
    if (j.date) date = String(j.date).slice(0, 10);
    hits = (Array.isArray(j.results) ? j.results : []).map((h) => ({ title: h.title, url: h.url, snippet: h.snippet, excerpt: h.excerpt }));
  } else {
    return null;
  }
  hits = hits.filter((h) => /^https?:\/\//i.test(String(h.url || '')));
  if (!hits.length) return null;
  const items = hits.map((h, i) => ({ index: i + 1, title: clean(h.title, 200), url: String(h.url), domain: domainOf(h.url) }));
  const ctxBlocks = hits
    .map((h, i) => {
      const body = h.excerpt ? `${clean(h.snippet, 600)}\nExcerpt: ${clean(h.excerpt, 2400)}` : clean(h.snippet, 600);
      return `[${i + 1}] ${clean(h.title, 200)} (${h.url})\n${body}`;
    })
    .join('\n\n');
  return { provider: provider.label, query: q, date, items, ctxBlocks };
}
