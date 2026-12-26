// Real-time subscription quota reader for Claude, Codex, Grok, and Antigravity.
// Reads only non-sensitive rate-limit metadata from the CLI tools / session logs,
// cached briefly so orchestrator routing stays fast and zero-token.

import { execFile } from 'node:child_process';
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const CACHE_MS = 3 * 60_000;

export function parseClaudeUsage(text) {
  const t = String(text || '');
  const windows = [];
  const session = t.match(/Current session:\s*(\d+(?:\.\d+)?)%\s*used[^\n]*?resets\s+([^\n]+)/i);
  if (session) windows.push({ label: '5-hour session', pct: Number(session[1]), resets: session[2].trim() });
  for (const m of t.matchAll(/Current week \(([^)]+)\):\s*(\d+(?:\.\d+)?)%\s*used[^\n]*?resets\s+([^\n]+)/gi)) {
    windows.push({ label: `Week (${m[1].trim()})`, pct: Number(m[2]), resets: m[3].trim() });
  }
  const warn = t.match(/Warning:\s*(this sign-in can end[^.]*\.)/i);
  return {
    windows,
    warning: warn
      ? `${warn[1].replace(/^this sign-in/i, "Claude's sign-in on the server")} Run "claude auth login" there to renew it.`
      : null,
  };
}

function newestCodexFiles(dir, max = 6) {
  const out = [];
  const walk = (d, depth) => {
    let names = [];
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const n of names) {
      const p = join(d, n);
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory() && depth < 4) walk(p, depth + 1);
      else if (n.endsWith('.jsonl')) out.push({ p, m: st.mtimeMs });
    }
  };
  walk(dir, 0);
  return out.sort((a, b) => b.m - a.m).slice(0, max);
}

function tail(path, bytes = 400_000) {
  const size = statSync(path).size;
  const fd = openSync(path, 'r');
  try {
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, Math.max(0, size - len));
    return buf.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

function findKey(obj, key) {
  if (!obj || typeof obj !== 'object') return null;
  if (key in obj) return obj[key];
  for (const v of Object.values(obj)) {
    const hit = findKey(v, key);
    if (hit) return hit;
  }
  return null;
}

const windowLabel = (minutes) =>
  minutes === 300
    ? '5-hour window'
    : minutes === 10080
      ? 'Week'
      : minutes >= 1440
        ? `${Math.round(minutes / 1440)}-day window`
        : `${Math.round(minutes / 60)}-hour window`;

export function parseCodexRateLimits(rl, nowMs = Date.now()) {
  const windows = [];
  for (const w of [rl?.primary, rl?.secondary]) {
    if (!w || typeof w.used_percent !== 'number') continue;
    const resetsMs = w.resets_at ? w.resets_at * 1000 : null;
    const passed = resetsMs && resetsMs < nowMs;
    windows.push({
      label: windowLabel(Number(w.window_minutes) || 0),
      pct: passed ? 0 : Math.round(w.used_percent),
      resets:
        resetsMs && !passed
          ? `${new Date(resetsMs).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'UTC' })} (UTC)`
          : null,
    });
  }
  return windows;
}

export function readCodexLimits(cliHome, nowMs = Date.now()) {
  const sessDir = join(cliHome || '/root', '.codex', 'sessions');
  if (!existsSync(sessDir)) return { windows: [], note: 'No Codex session logs yet.' };
  for (const f of newestCodexFiles(sessDir)) {
    const lines = tail(f.p).split('\n').reverse();
    for (const line of lines) {
      if (!line.includes('"rate_limits"')) continue;
      try {
        const rl = findKey(JSON.parse(line), 'rate_limits');
        const windows = parseCodexRateLimits(rl, nowMs);
        if (windows.length) return { windows, asOf: new Date(f.m).toISOString() };
      } catch {
        // partial line
      }
    }
  }
  return { windows: [], note: 'No Codex rate-limit snapshot recorded yet.' };
}

async function readClaudeLimits(cliHome) {
  const home = cliHome || '/root';
  if (!existsSync(join(home, '.claude', '.credentials.json'))) {
    return { windows: [], note: 'Claude subscription not signed in.' };
  }
  try {
    const { stdout, stderr } = await execFileAsync('claude', ['-p', '/usage'], {
      cwd: '/tmp',
      env: { ...process.env, HOME: home },
      timeout: 10_000,
    });
    const parsed = parseClaudeUsage(`${stdout || ''}\n${stderr || ''}`);
    return {
      windows: parsed.windows,
      warning: parsed.warning,
      asOf: new Date().toISOString(),
      ...(!parsed.windows.length ? { note: 'Claude usage details unavailable.' } : {}),
    };
  } catch {
    return { windows: [], note: 'Claude usage check timed out or unavailable.' };
  }
}

const limitsCache = new Map(); // cliHome -> { at, data }

/**
 * Return current subscription quota snapshots keyed by connection/provider ID:
 * `{ claude, codex, grok, antigravity }` with `maxPct` convenience property.
 */
export async function getSubscriptionLimits(cliHome = '/root', { force = false } = {}) {
  const key = String(cliHome || '/root');
  const cached = limitsCache.get(key);
  if (!force && cached && Date.now() - cached.at < CACHE_MS) {
    return cached.data;
  }

  const codex = readCodexLimits(key);
  const claude = await readClaudeLimits(key);
  const grokConnected = existsSync(join(key, '.grok', 'auth.json'));
  const grok = {
    windows: [],
    note: grokConnected ? 'Connected (tracked via local token ledger).' : 'Grok subscription not signed in.',
  };

  const withMax = (entry) => ({
    ...entry,
    maxPct: entry.windows?.length ? Math.max(...entry.windows.map((w) => Number(w.pct || 0))) : null,
  });

  const data = {
    claude: withMax(claude),
    codex: withMax(codex),
    grok: withMax(grok),
    checkedAt: new Date().toISOString(),
  };
  limitsCache.set(key, { at: Date.now(), data });
  return data;
}

/**
 * Given a connection and the live limits + usage routingView, compute a
 * 0..100 health/headroom score for subscription-aware routing.
 * Higher = healthier & more quota remaining.
 */
export function scoreWorkerHeadroom(conn, { limits = {}, usageView = {} } = {}) {
  if (!conn || !conn.enabled) return -1;
  const u = usageView[conn.id] || {};
  if (u.cooldown) return 5; // strongly avoid rate-limited providers

  let quotaPct = null;
  if (conn.kind === 'cli' && conn.cliAgent && limits[conn.cliAgent]?.maxPct != null) {
    quotaPct = limits[conn.cliAgent].maxPct;
  } else if (u.pct != null) {
    quotaPct = u.pct;
  }

  let score = 100;
  if (quotaPct != null) {
    if (quotaPct >= 95) score -= 85;
    else if (quotaPct >= 85) score -= 55;
    else if (quotaPct >= 70) score -= 25;
    else score -= Math.round(quotaPct * 0.25);
  }
  // Light penalty for recent failures
  score -= Math.min(40, (u.recentFails || 0) * 18);
  // Slight load-balancing preference toward less-used workers today
  if (u.used5h > 120_000) score -= 12;
  else if (u.used5h > 40_000) score -= 5;
  return Math.max(1, score);
}
