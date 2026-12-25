// Smart token estimation, context-window budgeting, mid-loop tool pruning,
// and automatic session compaction (LLM-backed with deterministic fallback).

import { randomBytes } from 'node:crypto';

/** Rough, fast token estimator (~3.8 chars/token for mixed prose+code). */
export function estimateTokens(text) {
  const s = String(text || '');
  if (!s) return 0;
  return Math.ceil(s.length / 3.8);
}

export function estimateMessageTokens(msg) {
  if (!msg) return 0;
  let total = estimateTokens(msg.text || msg.content || '');
  if (Array.isArray(msg.blocks)) {
    for (const b of msg.blocks) {
      if (!b || b.type === 'thinking') continue; // thinking is never re-sent as history
      if (b.type === 'tool') {
        total += estimateTokens(b.name) + estimateTokens(b.output || '').slice?.(0) || estimateTokens(b.output || '');
        if (b.input) total += estimateTokens(typeof b.input === 'string' ? b.input : JSON.stringify(b.input));
      }
    }
  }
  return total;
}

export function estimateSessionContextTokens(session) {
  const msgs = Array.isArray(session?.messages) ? session.messages : [];
  let sum = 0;
  for (const m of msgs) {
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    sum += estimateTokens(m.text || '');
  }
  // Also factor in the latest reported prompt tokens from the provider if higher
  for (let i = msgs.length - 1; i >= 0; i--) {
    const inp = Number(msgs[i]?.tokens?.input || 0);
    if (inp > 0) return Math.max(sum, inp);
  }
  return sum;
}

/**
 * Context window size (tokens) used for auto-compaction thresholds.
 * Local models get practical working budgets where quality stays sharp
 * (even when theoretical KV context is 500k–1M, keeping working context
 * tidy avoids attention dilution, slow prefill, and repetition loops).
 */
export function modelContextBudget(conn = null, orchestrator = {}) {
  const explicit = Number(orchestrator?.autoCompactTokens || 0);
  if (explicit >= 4000) return explicit;

  const model = String(conn?.model || '').toLowerCase();
  const provider = String(conn?.provider || '').toLowerCase();

  if (provider === 'violet') {
    if (model.includes('deepseek')) return 96_000;
    if (model.includes('qwen')) return 64_000;
    if (model.includes('inkling')) return 48_000;
    return 64_000;
  }
  if (['ollama', 'lmstudio', 'llamacpp', 'vllm', 'local_custom', 'local'].includes(provider) || conn?.category === 'local') {
    return 32_000;
  }
  if (model.includes('claude') || model.includes('opus') || model.includes('sonnet') || model.includes('haiku')) return 150_000;
  if (model.includes('gemini') || provider === 'antigravity') return 200_000;
  if (model.includes('gpt-') || model.includes('codex') || model.includes('grok')) return 120_000;
  return 96_000;
}

/**
 * Decide whether a session should auto-compact before running the next turn.
 */
export function shouldAutoCompact(session, { conn = null, orchestrator = {} } = {}) {
  if (orchestrator?.autoCompactEnabled === false) return { needed: false, reason: 'disabled' };
  const msgs = Array.isArray(session?.messages) ? session.messages : [];
  if (msgs.length < 6) return { needed: false, reason: 'too_short' };

  const estimated = estimateSessionContextTokens(session);
  const budget = modelContextBudget(conn, orchestrator);
  const ratio = Math.min(0.95, Math.max(0.4, Number(orchestrator?.autoCompactRatio || 0.78)));
  const threshold = Math.floor(budget * ratio);

  const maxCap = Number(orchestrator?.maxSessionTokens || 0);
  const totalSessionTokens = msgs.reduce(
    (sum, m) => sum + Number(m.tokens?.input || 0) + Number(m.tokens?.output || 0),
    0,
  );
  if (maxCap > 0 && totalSessionTokens >= Math.floor(maxCap * 0.82)) {
    return { needed: true, reason: 'session_cap', estimated: totalSessionTokens, threshold: Math.floor(maxCap * 0.82), budget: maxCap };
  }
  if (estimated >= threshold) {
    return { needed: true, reason: 'context_budget', estimated, threshold, budget };
  }
  return { needed: false, reason: 'ok', estimated, threshold, budget };
}

/**
 * Deterministic, zero-token structured summary of older messages.
 * Preserves user goals, file paths, commands, decisions, and latest errors.
 */
export function buildDeterministicSummary(messages = [], maxChars = 4200) {
  const goals = [];
  const files = new Set();
  const commands = [];
  const decisions = [];

  for (const m of messages) {
    const text = String(m.text || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    if (!text) continue;
    for (const fm of text.matchAll(/(?:^|[\s`'"])([A-Za-z0-9._/-]+\.(?:mjs|js|ts|tsx|jsx|py|rs|go|json|md|html|css|yml|yaml|sh|sql|toml))\b/g)) {
      if (files.size < 25) files.add(fm[1]);
    }
    if (m.role === 'user') {
      if (m.isShell) commands.push(`$ ${text.slice(0, 140)}`);
      else goals.push(text.replace(/\s+/g, ' ').slice(0, 220));
    } else if (m.role === 'assistant') {
      const firstLine = text
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('```'))
        .slice(0, 2)
        .join(' ')
        .slice(0, 240);
      if (firstLine) decisions.push(`${m.agent || 'Assistant'}: ${firstLine}`);
      for (const b of m.blocks || []) {
        if (b.type === 'tool' && b.name === 'bash' && b.input?.command) {
          commands.push(`$ ${String(b.input.command).slice(0, 120)} (${b.isError ? 'err' : 'ok'})`);
        }
      }
    }
  }

  const sections = [];
  if (goals.length) sections.push(`**User requests & goals:**\n${goals.slice(-10).map((g) => `- ${g}`).join('\n')}`);
  if (files.size) sections.push(`**Files referenced:** ${[...files].map((f) => `\`${f}\``).join(', ')}`);
  if (commands.length) sections.push(`**Commands run:**\n${commands.slice(-8).map((c) => `- \`${c}\``).join('\n')}`);
  if (decisions.length) sections.push(`**Key results & decisions:**\n${decisions.slice(-10).map((d) => `- ${d}`).join('\n')}`);

  return (sections.join('\n\n') || '- Previous conversation context compacted.').slice(0, maxChars);
}

/**
 * Compact a session in place: summarize older messages (keeping the most recent
 * `keepRecent` messages verbatim), optionally using a fast LLM summarizer, and
 * reset stale native CLI session IDs so the next turn starts cleanly with the
 * compacted checkpoint.
 */
export async function compactSession(
  session,
  { keepRecent = 4, reason = 'manual', summarizer = null, signal = null } = {},
) {
  const msgs = Array.isArray(session.messages) ? session.messages : [];
  if (!msgs.length) {
    return { compacted: false, droppedCount: 0, beforeTokens: 0, afterTokens: 0 };
  }

  const beforeTokens = estimateSessionContextTokens(session);
  const keep = Math.max(0, Math.min(keepRecent, msgs.length - 1));
  const older = keep > 0 ? msgs.slice(0, -keep) : msgs;
  const recent = keep > 0 ? msgs.slice(-keep) : [];

  let summaryText = '';
  if (typeof summarizer === 'function' && older.length >= 2) {
    try {
      const transcript = older
        .map((m) => {
          const role = m.role === 'user' ? 'User' : m.agent || 'Assistant';
          const clean = String(m.text || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim().slice(0, 1400);
          return clean ? `[${role}]\n${clean}` : '';
        })
        .filter(Boolean)
        .join('\n\n')
        .slice(-18_000);
      if (transcript) {
        const prompt =
          'Compact this earlier conversation into a tight, high-signal working memory brief (<= 350 words). ' +
          'Preserve: (1) main goal & constraints, (2) exact file paths, symbols, commands, and changes already made, ' +
          '(3) errors/blockers resolved or still open, (4) next steps. Use crisp bullet points, no fluff.\n\n' +
          transcript;
        const out = await summarizer(prompt, signal);
        if (out && String(out).trim().length > 40) summaryText = String(out).trim().slice(0, 4800);
      }
    } catch {
      // Fall back to deterministic summary cleanly
    }
  }

  if (!summaryText) summaryText = buildDeterministicSummary(older);

  const label = reason === 'manual' ? 'Compacted Session Context' : 'Auto-Compacted Session Context';
  const checkpointMsg = {
    id: randomBytes(5).toString('hex'),
    role: 'assistant',
    agent: 'Orchestrator',
    model: 'compactor',
    tier: 'fast',
    compacted: true,
    text: `### ${label}\nCompacted ${older.length} earlier message${older.length === 1 ? '' : 's'} (~${Math.round(beforeTokens / 1000)}k tokens) to keep context sharp and save tokens:\n\n${summaryText}`,
    blocks: [
      {
        type: 'compaction',
        reason,
        droppedCount: older.length,
        beforeTokens,
        afterTokens: estimateTokens(summaryText),
        summary: summaryText,
      },
    ],
    media: [],
    tokens: { input: 0, output: 0, cached: 0 },
    elapsedSec: '0.0',
    status: 'done',
    createdAt: new Date().toISOString(),
  };

  // Preserve compacted context as clean session state
  session.messages = [checkpointMsg, ...recent];
  session.agentSessions = {};
  session.lastWorkerId = null;
  session.compactionCount = (session.compactionCount || 0) + 1;
  session.lastCompactedAt = new Date().toISOString();
  session.compactedBrief = summaryText;
  session.updatedAt = new Date().toISOString();

  const afterTokens = estimateSessionContextTokens(session);
  return {
    compacted: true,
    droppedCount: older.length,
    keptCount: recent.length,
    beforeTokens,
    afterTokens,
    checkpointMsg,
  };
}

/**
 * Prune bulky older tool outputs inside a multi-step local tool loop while
 * keeping the most recent `keepFullToolTurns` tool feedback messages intact.
 * Dramatically reduces token burn and prevents local models from looping on
 * stale command output.
 */
export function pruneToolLoopHistory(history = [], { keepFullTail = 6, maxBudgetTokens = 28_000 } = {}) {
  if (!Array.isArray(history) || history.length <= keepFullTail) return history;
  const totalTok = history.reduce((sum, m) => sum + estimateTokens(m.text || m.content || ''), 0);
  if (totalTok <= maxBudgetTokens) return history;

  const cut = history.length - keepFullTail;
  return history.map((m, idx) => {
    if (idx >= cut) return m;
    const raw = String(m.text || m.content || '');
    if (raw.length <= 700) return m;
    // Compact large older tool outputs/file dumps while keeping header + tail
    const head = raw.slice(0, 320).trimEnd();
    const tail = raw.slice(-220).trimStart();
    const compacted = `${head}\n[... ${raw.length - 540} chars pruned from earlier tool step to preserve context ...]\n${tail}`;
    return m.text !== undefined ? { ...m, text: compacted } : { ...m, content: compacted };
  });
}

/**
 * Token-aware API history compactor:
 * - Preserves full recent history when total tokens fit comfortably within budget
 *   (no more lobotomizing 6-message chats into 220-char stubs!).
 * - When over budget, keeps the most recent turns verbatim and summarizes older
 *   turns cleanly into a structured context block.
 */
export function smartCompactHistory(
  history = [],
  { maxTokens = 24_000, keepRecent = 8, maxPerMsgChars = 12_000, maxSummaryChars = 3200, sanitizeFn = null } = {},
) {
  const valid = (history || [])
    .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.text)
    .map((m) => {
      const text = sanitizeFn && m.role === 'assistant' ? sanitizeFn(m.text) : String(m.text);
      return { role: m.role, content: text.slice(0, maxPerMsgChars) };
    })
    .filter((m) => m.content.trim());

  const totalTokens = valid.reduce((sum, m) => sum + estimateTokens(m.content), 0);
  if (totalTokens <= maxTokens || valid.length <= Math.min(keepRecent, 4)) {
    return valid;
  }

  // Keep as many recent messages as fit within 65% of maxTokens (at least 2)
  const recentBudget = Math.floor(maxTokens * 0.65);
  let used = 0;
  let splitIdx = valid.length;
  for (let i = valid.length - 1; i >= 0; i--) {
    const t = estimateTokens(valid[i].content);
    if (valid.length - i > 2 && (used + t > recentBudget || valid.length - i > keepRecent)) break;
    used += t;
    splitIdx = i;
  }

  if (splitIdx <= 0) return valid;
  const older = valid.slice(0, splitIdx);
  const recent = valid.slice(splitIdx);
  const summaryLines = older.map((m) => {
    const clean = m.content.replace(/\s+/g, ' ').trim().slice(0, 260);
    return `- ${m.role === 'user' ? 'User' : 'Assistant'}: ${clean}`;
  });
  const summary = `Earlier conversation summary (auto-compacted to preserve context & save tokens):\n${summaryLines.join('\n').slice(0, maxSummaryChars)}`;
  return [
    { role: 'user', content: summary },
    { role: 'assistant', content: 'Understood, continuing with that compacted context.' },
    ...recent,
  ];
}
