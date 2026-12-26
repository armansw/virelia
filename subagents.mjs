// First-class Subagent Execution Engine for Virelia.
// Supports spawning specialist subagents (researcher, coder, reviewer, tester,
// architect, general) in single or parallel fan-out, with live progress streaming,
// subscription-aware worker selection, local GPU serialization, cancellation,
// and automatic failover.

import { randomBytes } from 'node:crypto';
import { scoreWorkerHeadroom } from './limits.mjs';

export const SUBAGENT_ROLES = {
  researcher: {
    label: 'Researcher',
    readOnly: true,
    preferredDomains: ['research', 'general'],
    systemAddon:
      'You are a focused Researcher subagent. Gather exact facts, locate relevant files/symbols or web facts, and return a concise, structured brief with citations/paths. Do not edit files.',
  },
  coder: {
    label: 'Coder',
    readOnly: false,
    preferredDomains: ['coding', 'architecture'],
    systemAddon:
      'You are a focused Coder subagent. Implement the assigned change cleanly, verify syntax/tests, and report exact files changed and verification results.',
  },
  reviewer: {
    label: 'Reviewer',
    readOnly: true,
    preferredDomains: ['review', 'architecture', 'coding'],
    systemAddon:
      'You are a strict Code Reviewer subagent. Inspect diffs, bugs, edge cases, security issues, and missing tests. Return prioritized, actionable findings with file/line references.',
  },
  tester: {
    label: 'Tester',
    readOnly: false,
    preferredDomains: ['coding', 'review'],
    systemAddon:
      'You are a Verification & Testing subagent. Run tests, lint/typechecks, and reproduce bugs. Return exact command outputs, pass/fail status, and root cause of any failure.',
  },
  architect: {
    label: 'Architect',
    readOnly: true,
    preferredDomains: ['architecture', 'planner', 'coding'],
    systemAddon:
      'You are a Systems Architect subagent. Produce a crisp, concrete technical design with clear tradeoffs, interfaces, and step-by-step plan.',
  },
  general: {
    label: 'Subagent',
    readOnly: false,
    preferredDomains: ['general', 'coding', 'research'],
    systemAddon:
      'You are a focused specialist subagent executing a delegated subtask. Return a concise, directly usable result.',
  },
};

function isLocalConn(conn) {
  return Boolean(
    conn &&
      (conn.category === 'local' ||
        ['violet', 'ollama', 'lmstudio', 'vllm', 'llamacpp', 'local_custom', 'local'].includes(conn.provider)),
  );
}

/**
 * Pick the best enabled connection for a subagent given its role, optional
 * explicit hint, live subscription limits, and usage ledger.
 */
export function selectSubagentWorker(
  connections = [],
  { role = 'general', modelHint = '', tier = 'balanced', limits = {}, usageView = {}, excludeIds = new Set(), preferSubscriptions = true } = {},
) {
  const pool = connections.filter((c) => c && c.enabled && !excludeIds.has(c.id));
  if (!pool.length) return null;

  const hint = String(modelHint || '').trim().toLowerCase();
  if (hint) {
    const exact =
      pool.find((c) => c.id.toLowerCase() === hint || (c.model || '').toLowerCase() === hint) ||
      pool.find(
        (c) =>
          (c.label || '').toLowerCase().includes(hint) ||
          (c.cliAgent || '').toLowerCase() === hint ||
          (c.provider || '').toLowerCase() === hint ||
          (c.model || '').toLowerCase().includes(hint),
      );
    if (exact) return exact;
  }

  const spec = SUBAGENT_ROLES[role] || SUBAGENT_ROLES.general;
  const scored = pool.map((c) => {
    let score = scoreWorkerHeadroom(c, { limits, usageView });

    // Role / domain affinity bonus
    if (spec.preferredDomains.includes(c.role)) score += 28;
    if (role === 'researcher' && (c.cliAgent === 'grok' || c.provider === 'xai' || c.provider === 'antigravity')) score += 20;
    if ((role === 'coder' || role === 'tester') && (c.cliAgent === 'codex' || c.cliAgent === 'claude' || (c.model || '').toLowerCase().includes('qwen'))) score += 20;
    if ((role === 'architect' || role === 'reviewer') && (c.cliAgent === 'claude' || c.provider === 'antigravity' || (c.model || '').toLowerCase().includes('deepseek'))) score += 22;

    // Subscriptions excel at autonomous tool-using subagents; local models are great fallback/eco
    if (preferSubscriptions && (c.kind === 'cli' || c.category === 'subscription')) score += 14;
    if (tier === 'fast' && isLocalConn(c)) score += 10;

    return { conn: c, score };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored[0]?.conn || pool[0];
}

export function createSubagentManager({ runConnection, recordUsage = null, onUpdate = null }) {
  const active = new Map(); // id -> { record, abort }
  const bySession = new Map(); // `${uid}:${sessionId}` -> [record]
  let violetChain = Promise.resolve();

  function listForSession(uid, sessionId) {
    return (bySession.get(`${uid}:${sessionId}`) || []).map((r) => ({ ...r }));
  }

  function getSubagent(id) {
    return active.get(id)?.record || null;
  }

  function cancelSubagent(id, uid = null) {
    const entry = active.get(id);
    if (!entry) return false;
    if (uid && String(entry.record.uid) !== String(uid)) return false;
    entry.abort.abort();
    return true;
  }

  function cancelSessionSubagents(uid, sessionId) {
    let count = 0;
    for (const [id, entry] of active.entries()) {
      if (String(entry.record.uid) === String(uid) && entry.record.sessionId === sessionId) {
        entry.abort.abort();
        count++;
      }
    }
    return count;
  }

  function emit(rec) {
    if (onUpdate) {
      try {
        onUpdate({ ...rec });
      } catch {}
    }
  }

  async function spawnSubagent({
    uid,
    sessionId,
    role = 'general',
    task,
    cwd,
    connections = [],
    modelHint = '',
    tier = 'balanced',
    budgetProfile = 'eco',
    readOnly = null,
    server = null,
    cliHome = '/root',
    systemPrompt = '',
    skillsContext = '',
    limits = {},
    usageView = {},
    parentSignal = null,
    timeoutMs = 10 * 60_000,
    onProgress = null,
  }) {
    const roleKey = SUBAGENT_ROLES[role] ? role : 'general';
    const roleSpec = SUBAGENT_ROLES[roleKey];
    const effectiveReadOnly = typeof readOnly === 'boolean' ? readOnly : roleSpec.readOnly;
    const chosen = selectSubagentWorker(connections, { role: roleKey, modelHint, tier, limits, usageView });
    if (!chosen) {
      throw new Error('No enabled AI worker available to run this subagent.');
    }

    const id = `sub-${randomBytes(4).toString('hex')}`;
    const abortCtrl = new AbortController();
    const startedAt = Date.now();

    const record = {
      id,
      uid: String(uid),
      sessionId,
      role: roleKey,
      roleLabel: roleSpec.label,
      task: String(task || '').trim(),
      connId: chosen.id,
      agent: chosen.label,
      model: chosen.model || chosen.cliAgent || chosen.label,
      tier,
      readOnly: effectiveReadOnly,
      status: 'running',
      output: '',
      blocks: [],
      tokens: { input: 0, output: 0, cached: 0 },
      elapsedSec: '0.0',
      startedAt: new Date(startedAt).toISOString(),
      finishedAt: null,
    };

    const sessKey = `${uid}:${sessionId}`;
    const list = bySession.get(sessKey) || [];
    list.push(record);
    if (list.length > 40) list.splice(0, list.length - 40);
    bySession.set(sessKey, list);
    active.set(id, { record, abort: abortCtrl });
    emit(record);

    const onParentAbort = () => abortCtrl.abort();
    if (parentSignal) {
      if (parentSignal.aborted) abortCtrl.abort();
      else parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
    const timer = timeoutMs > 0 ? setTimeout(() => abortCtrl.abort(), timeoutMs) : null;

    const fullSystem = [roleSpec.systemAddon, systemPrompt, skillsContext].filter(Boolean).join('\n\n');

    const executeOne = async (conn) => {
      record.connId = conn.id;
      record.agent = conn.label;
      record.model = conn.model || conn.cliAgent || conn.label;
      emit(record);
      return runConnection(conn, record.task, cwd, {
        signal: abortCtrl.signal,
        readOnly: effectiveReadOnly,
        cliHome,
        server,
        history: [],
        systemPrompt: fullSystem,
        tier,
        budgetProfile,
        onProgress: (_trace, snap) => {
          record.elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
          if (snap) {
            record.model = snap.model || record.model;
            record.output = snap.text || record.output;
            record.blocks = (snap.blocks || []).map((b) => ({ ...b }));
            if (snap.tokens) record.tokens = { ...snap.tokens };
          }
          emit(record);
          if (onProgress) onProgress({ ...record });
        },
      });
    };

    try {
      const runWithGpuLock = (conn) => {
        if (conn.provider !== 'violet') return executeOne(conn);
        const next = violetChain.then(() => executeOne(conn));
        violetChain = next.catch(() => {});
        return next;
      };

      let res = await runWithGpuLock(chosen);
      if (recordUsage) {
        recordUsage(uid, chosen.id, {
          input: res.tokens?.input,
          output: res.tokens?.output,
          cached: res.tokens?.cached,
          ok: res.ok,
          errorText: res.ok ? '' : res.output,
        });
      }

      // Automatic failover to next-best worker if the chosen subscription failed / rate-limited
      if (!res.ok && !abortCtrl.signal.aborted) {
        const tried = new Set([chosen.id]);
        const fallback = selectSubagentWorker(connections, {
          role: roleKey,
          tier,
          limits,
          usageView,
          excludeIds: tried,
        });
        if (fallback) {
          res = await runWithGpuLock(fallback);
          if (recordUsage) {
            recordUsage(uid, fallback.id, {
              input: res.tokens?.input,
              output: res.tokens?.output,
              cached: res.tokens?.cached,
              ok: res.ok,
              errorText: res.ok ? '' : res.output,
            });
          }
        }
      }

      record.elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
      record.output = String(res.output || '').trim();
      record.blocks = (res.blocks || []).map((b) => ({ ...b }));
      record.tokens = res.tokens || record.tokens;
      record.model = res.model || record.model;
      record.status = abortCtrl.signal.aborted ? 'cancelled' : res.ok ? 'done' : 'error';
      record.finishedAt = new Date().toISOString();
      emit(record);
      return { ...record, ok: res.ok };
    } catch (err) {
      record.elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
      record.status = abortCtrl.signal.aborted ? 'cancelled' : 'error';
      record.output = record.output || err.message;
      record.finishedAt = new Date().toISOString();
      emit(record);
      return { ...record, ok: false };
    } finally {
      if (timer) clearTimeout(timer);
      if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
      active.delete(id);
    }
  }

  async function spawnSubagentsParallel(tasks = [], sharedOpts = {}) {
    return Promise.all(
      tasks.slice(0, 6).map((t) =>
        spawnSubagent({
          ...sharedOpts,
          role: t.role || 'general',
          task: t.task,
          modelHint: t.modelHint || t.agent || '',
          tier: t.tier || sharedOpts.tier || 'balanced',
          readOnly: typeof t.readOnly === 'boolean' ? t.readOnly : sharedOpts.readOnly,
        }),
      ),
    );
  }

  return {
    spawnSubagent,
    spawnSubagentsParallel,
    listForSession,
    getSubagent,
    cancelSubagent,
    cancelSessionSubagents,
  };
}
