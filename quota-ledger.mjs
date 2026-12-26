// Per-user, per-connection usage & rate-limit cooldown ledger.
// Drives subscription-aware multi-agent routing and optimal token budgets.
// File: <hubDir>/users/<uid>/usage.json

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const KEEP_DAYS = 60;
const DAY_MS = 86_400_000;
const WINDOW_5H_MS = 5 * 3600_000;

export const dayKey = (ms) => new Date(ms).toISOString().slice(0, 10);

export function createUsageLedger(hubDir, now = () => Date.now()) {
  const cache = new Map();
  const cooldowns = new Map(); // `${uid}:${connId}` -> { until, reason }
  const rolling5h = new Map(); // `${uid}:${connId}` -> [{ at, tokens, ok }]
  const fileFor = (uid) => join(hubDir, 'users', String(uid), 'usage.json');

  function load(uid) {
    const key = String(uid);
    if (cache.has(key)) return cache.get(key);
    let data = { days: {} };
    try {
      if (existsSync(fileFor(key))) data = JSON.parse(readFileSync(fileFor(key), 'utf8'));
    } catch {
      data = { days: {} };
    }
    if (!data.days || typeof data.days !== 'object') data.days = {};
    cache.set(key, data);
    return data;
  }

  function save(uid) {
    const file = fileFor(uid);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(load(uid)), { mode: 0o600 });
    renameSync(tmp, file);
  }

  function prune5h(uid, connId) {
    const k = `${uid}:${connId}`;
    const cutoff = now() - WINDOW_5H_MS;
    const arr = (rolling5h.get(k) || []).filter((e) => e.at >= cutoff);
    rolling5h.set(k, arr);
    return arr;
  }

  function markCooldown(uid, connId, durationMs = 15 * 60_000, reason = 'rate_limit') {
    if (!connId) return;
    cooldowns.set(`${uid}:${connId}`, { until: now() + durationMs, reason });
  }

  function getCooldown(uid, connId) {
    const k = `${uid}:${connId}`;
    const entry = cooldowns.get(k);
    if (!entry) return null;
    if (entry.until <= now()) {
      cooldowns.delete(k);
      return null;
    }
    return {
      remainingSec: Math.ceil((entry.until - now()) / 1000),
      until: new Date(entry.until).toISOString(),
      reason: entry.reason,
    };
  }

  function record(uid, connId, { input = 0, output = 0, cached = 0, ok = true, errorText = '' } = {}) {
    if (!connId) return;
    const data = load(uid);
    const ts = now();
    const day = dayKey(ts);
    const row = ((data.days[day] ||= {})[connId] ||= { in: 0, out: 0, cached: 0, runs: 0, fails: 0 });
    const inN = Number(input) || 0;
    const outN = Number(output) || 0;
    const cacheN = Number(cached) || 0;
    row.in += inN;
    row.out += outN;
    row.cached += cacheN;
    row.runs += 1;
    if (!ok) row.fails += 1;

    const arr = prune5h(uid, connId);
    arr.push({ at: ts, tokens: inN + outN, ok });

    // Auto-detect rate limits / quota exhaustion and place provider in cooldown
    if (!ok && /rate.?limit|429|quota|too many requests|usage limit|cap reached|try again in/i.test(String(errorText || ''))) {
      markCooldown(uid, connId, 15 * 60_000, 'rate_limited');
    } else if (ok) {
      cooldowns.delete(`${uid}:${connId}`);
    }

    const oldest = dayKey(ts - KEEP_DAYS * DAY_MS);
    for (const d of Object.keys(data.days)) if (d < oldest) delete data.days[d];
    try {
      save(uid);
    } catch {
      // non-fatal
    }
  }

  function totals(uid, days = 7) {
    const data = load(uid);
    const from = dayKey(now() - (days - 1) * DAY_MS);
    const out = {};
    for (const [d, rows] of Object.entries(data.days)) {
      if (d < from) continue;
      for (const [id, r] of Object.entries(rows)) {
        const t = (out[id] ||= { in: 0, out: 0, cached: 0, runs: 0, fails: 0 });
        for (const k of Object.keys(t)) t[k] += Number(r[k]) || 0;
      }
    }
    return out;
  }

  function routingView(uid, connections = []) {
    const week = totals(uid, 7);
    const today = totals(uid, 1);
    const view = {};
    for (const c of connections) {
      const w = week[c.id] || { in: 0, out: 0, cached: 0, runs: 0, fails: 0 };
      const d = today[c.id] || { in: 0, out: 0, cached: 0, runs: 0, fails: 0 };
      const recent = prune5h(uid, c.id);
      const used5h = recent.reduce((sum, e) => sum + e.tokens, 0);
      const recentFails = recent.slice(-3).filter((e) => !e.ok).length;
      const used7d = w.in + w.out;
      const used1d = d.in + d.out;
      const budget = Number(c.weeklyBudget || 0);
      const cooldown = getCooldown(uid, c.id);
      view[c.id] = {
        used5h,
        used1d,
        used7d,
        cached7d: w.cached,
        runs7d: w.runs,
        fails7d: w.fails,
        recentFails,
        budget,
        pct: budget > 0 ? Math.min(100, Math.round((used7d / budget) * 100)) : null,
        cooldown,
      };
    }
    return view;
  }

  function series(uid, days = 14) {
    const data = load(uid);
    const rows = [];
    for (let i = days - 1; i >= 0; i--) {
      const d = dayKey(now() - i * DAY_MS);
      const r = { day: d };
      for (const [id, v] of Object.entries(data.days[d] || {})) r[id] = (v.in || 0) + (v.out || 0);
      rows.push(r);
    }
    return rows;
  }

  return { record, totals, routingView, series, markCooldown, getCooldown };
}
