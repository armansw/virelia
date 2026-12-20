// Conversation context (context.mjs) and usage/prices (usage.mjs): pure
// functions, no network.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  contextWindowFor,
  eligibleHistory,
  extractiveSummary,
  fitHistory,
  foldIntoSummary,
  historyBudget,
  historyTokens,
  planFold,
} from '../context.mjs';
import { costOf, createUsageLog, makeRecord, priceFor, summarizeUsage } from '../usage.mjs';
import { sanitizePrices } from '../vault.mjs';
import { lastExchange } from '../agents.mjs';

const turnItems = (n, size = 600) =>
  Array.from({ length: n }, (_, i) => [
    { id: `u${i + 1}`, role: 'user', text: `Turn ${i + 1} (marker MK${i + 1}X): ` + 'question words '.repeat(size / 15), turn: i + 1 },
    { id: `a${i + 1}`, role: 'assistant', text: `Answer ${i + 1} defines function helper${i + 1}() in src/mod${i + 1}.js. ` + 'answer words '.repeat(size / 13), turn: i + 1 },
  ]).flat();

test('context windows: metadata, built-in table, local runtimes, default', () => {
  assert.equal(contextWindowFor({ provider: 'openai', model: 'gpt-4.1-mini' }), 1_047_576);
  assert.equal(contextWindowFor({ provider: 'anthropic', model: 'claude-haiku-4-5' }), 200_000);
  assert.equal(contextWindowFor({ provider: 'anthropic', model: 'claude-sonnet-4-6' }), 1_000_000);
  assert.equal(contextWindowFor({ provider: 'openrouter', model: 'deepseek/deepseek-chat' }), 128_000);
  assert.equal(contextWindowFor({ provider: 'ollama', model: 'llama3.1:8b' }), 4096);
  assert.equal(contextWindowFor({ provider: 'ollama', model: 'llama3.1:8b', contextWindow: 32768 }), 32768);
  assert.equal(contextWindowFor({ provider: 'custom', model: 'mystery-model' }), 32_768);
});

test('history budget leaves room for the answer, system prompt and message', () => {
  const b = historyBudget(32_768, { systemTokens: 1000, promptTokens: 500 });
  assert.ok(b < 32_768 - 8192 - 1500);
  assert.ok(b <= 32_768 * 0.6);
  assert.equal(historyBudget(1_000_000), 24_000); // capped
  assert.equal(historyBudget(1_000_000, { cap: 8000 }), 8000);
  assert.ok(historyBudget(4096) > 256 && historyBudget(4096) < 2500);
});

test('failed, cancelled and empty turns never become history; cut-off replies are marked', () => {
  const msgs = [
    { id: '1', role: 'user', text: 'q1' },
    { id: '2', role: 'assistant', text: 'HTTP 401 invalid key', status: 'error', errorKind: 'auth' },
    { id: '3', role: 'user', text: 'q2' },
    { id: '4', role: 'assistant', text: 'partial', status: 'cancelled' },
    { id: '5', role: 'user', text: 'q3' },
    { id: '6', role: 'assistant', text: 'good answer', status: 'done' },
    { id: '7', role: 'user', text: 'q4' },
    { id: '8', role: 'assistant', text: 'long answer', status: 'done', incomplete: true },
    { id: '9', role: 'assistant', text: 'compacted', status: 'done', model: 'compactor', compaction: true },
  ];
  const h = eligibleHistory(msgs);
  assert.deepEqual(h.map((m) => m.text.split('\n')[0]), ['q3', 'good answer', 'q4', 'long answer']);
  assert.match(h[3].text, /cut off/);
  assert.deepEqual(h.map((m) => m.turn), [1, 1, 2, 2]);
});

test('folding keeps every turn: verbatim or in the summary, never dropped', async () => {
  const items = turnItems(20);
  const budget = 3000;
  let summary = null;
  let live = [];
  // Simulate a 20-turn chat, folding when needed.
  for (let n = 1; n <= 20; n++) {
    const upTo = summary?.toTurn || 0;
    live = items.filter((m) => m.turn > upTo && m.turn <= n);
    const plan = planFold(summary?.text || '', live, budget);
    if (plan) {
      summary = await foldIntoSummary(summary, plan.fold, { budget });
      live = plan.keep;
    }
    assert.ok(historyTokens(live) + (summary ? Math.ceil(summary.text.length / 4) : 0) <= budget * 1.05, `turn ${n} fits`);
  }
  const all = `${summary.text}\n${live.map((m) => m.text).join('\n')}`;
  for (let i = 1; i <= 20; i++) assert.ok(all.includes(`MK${i}X`), `turn ${i} represented`);
  assert.equal(summary.method, 'extractive');
  assert.match(summary.text, /helper1/); // code names survive
});

test('summaries are append-stable between folds and fall back when the model fails', async () => {
  const items = turnItems(12);
  const first = await foldIntoSummary(null, items.filter((m) => m.turn <= 4), { budget: 20_000 });
  const second = await foldIntoSummary(first, items.filter((m) => m.turn > 4 && m.turn <= 8), { budget: 20_000 });
  assert.ok(second.text.startsWith(first.text), 'old summary text unchanged, new turns appended');
  assert.equal(second.fromTurn, 1);
  assert.equal(second.toTurn, 8);

  const failing = await foldIntoSummary(null, items.slice(0, 4), { budget: 20_000, summarise: async () => { throw new Error('boom'); } });
  assert.equal(failing.method, 'extractive');
  const empty = await foldIntoSummary(null, items.slice(0, 4), { budget: 20_000, summarise: async () => ({ ok: false, text: '' }) });
  assert.equal(empty.method, 'extractive');
  const good = await foldIntoSummary(null, items.slice(0, 4), {
    budget: 20_000,
    summarise: async (prompt) => {
      assert.match(prompt, /Summarise the earlier part of this conversation/);
      return { ok: true, text: 'Turns 1-2: user asked about helpers; assistant wrote helper1 and helper2.', model: 'cheap-1' };
    },
  });
  assert.equal(good.method, 'model');
  assert.equal(good.model, 'cheap-1');
});

test('fitHistory: summary first, recent turns verbatim, overflow digested in stable chunks', () => {
  const history = [{ role: 'summary', text: 'Earlier: MK0X facts', fromTurn: 1, toTurn: 3 }, ...turnItems(10).map((m) => ({ ...m, turn: m.turn + 3 }))];
  const all = fitHistory(history, Infinity);
  assert.equal(all.messages.length, 2 + 20);
  assert.match(all.messages[0].content, /Summary of earlier conversation, turns 1-3/);
  assert.equal(all.messages[1].role, 'assistant');

  const small = fitHistory(history, 2000);
  const text = small.messages.map((m) => m.content).join('\n');
  for (let i = 1; i <= 10; i++) assert.ok(text.includes(`MK${i}X`), `turn ${i} kept in some form`);
  assert.ok(small.verbatim < 10 && small.verbatim >= 1);
  assert.ok(historyTokens(small.messages.map((m) => ({ text: m.content }))) <= 2000 * 1.1);

  // Adding one turn rarely moves the cut: the first message (cache prefix)
  // stays identical across consecutive requests most of the time.
  let same = 0;
  let prev = null;
  const items = turnItems(24);
  for (let n = 4; n <= 24; n++) {
    const first = fitHistory(items.filter((m) => m.turn <= n), 2500).messages[0].content;
    if (prev !== null && first === prev) same++;
    prev = first;
  }
  assert.ok(same >= 12, `prefix stable on most turns (${same}/20)`);

  // A single huge message is trimmed in the middle, with a note.
  const huge = fitHistory([{ role: 'user', text: 'A'.repeat(50_000) + 'END' }, { role: 'assistant', text: 'ok' }], 2000);
  assert.match(huge.messages[0].content, /left out to fit the context window/);
  assert.ok(huge.messages[0].content.endsWith('END'));
});

test('lastExchange keeps the summary and the final question/answer only', () => {
  const h = [{ role: 'summary', text: 's' }, ...turnItems(3)];
  const r = lastExchange(h);
  assert.equal(r.length, 3);
  assert.equal(r[0].role, 'summary');
  assert.match(r[1].text, /^Turn 3/);
});

test('extractive digest names every turn and stays within its size', () => {
  const d = extractiveSummary(turnItems(30), 3000);
  assert.ok(d.length <= 3000 + 30 * 40);
  for (let i = 1; i <= 30; i++) assert.match(d, new RegExp(`Turn ${i}:`));
});

test('prices: built-in, override, local free, subscription, unknown', () => {
  assert.equal(priceFor({ provider: 'openai', model: 'gpt-4.1' }).in, 2);
  assert.equal(priceFor({ provider: 'openrouter', model: 'openai/gpt-4.1-mini' }).out, 1.6);
  assert.equal(priceFor({ provider: 'anthropic', model: 'claude-opus-5-5' }).cached, 0.2);
  assert.equal(priceFor({ provider: 'openai', model: 'gpt-9-future' }), null);
  assert.equal(priceFor({ provider: 'ollama', model: 'llama3.2' }).source, 'local');
  assert.equal(priceFor({ provider: 'cli:claude', kind: 'cli', model: 'sonnet' }).source, 'subscription');
  assert.equal(priceFor({ provider: 'openai', model: 'gpt-9-future' }, { 'gpt-9*': { in: 1, out: 2 } }).source, 'override');
  // 1M fresh input + 1M output on gpt-4.1 = $2 + $8; cached at $0.5.
  assert.equal(costOf({ p: 'openai', m: 'gpt-4.1', i: 1_000_000, o: 1_000_000 }), 10);
  assert.equal(costOf({ p: 'openai', m: 'gpt-4.1', i: 1_000_000, ch: 1_000_000, o: 0 }), 0.5);
  assert.equal(costOf({ p: 'openai', m: 'gpt-9-future', i: 10, o: 10 }), null);
  assert.equal(costOf({ p: 'openrouter', m: 'x', i: 10, o: 10, usd: 0.0123 }), 0.0123);
  assert.deepEqual(sanitizePrices({ a: { in: 1, out: 2 }, b: { in: 'x', out: 1 }, c: { in: 1 }, d: { in: 1, out: 1, cached: -1 } }), { a: { in: 1, out: 2 } });
});

test('usage records: normalised, logged, aggregated per day/provider/model/role/session', () => {
  const dir = mkdtempSync(join(tmpdir(), 'virelia-usage-'));
  try {
    const log = createUsageLog((uid) => join(dir, String(uid), 'usage.jsonl'));
    const claude = makeRecord({ conn: { id: 'cli-claude', kind: 'cli', cliAgent: 'claude' }, res: { ok: true, model: 'sonnet', tokens: { input: 12, output: 5, cached: 3000 } }, sessionId: 's1' });
    assert.equal(claude.i, 3012); // cache reads added back: i is the whole prompt
    assert.equal(claude.p, 'cli:claude');
    log.record('u', claude);
    log.record('u', makeRecord({ conn: { id: 'oa', provider: 'openai', kind: 'openai_compat' }, res: { ok: true, model: 'gpt-4.1', tokens: { input: 1000, output: 500, cached: 200 } }, role: 'worker', sessionId: 's1' }));
    log.record('u', makeRecord({ conn: { id: 'oa', provider: 'openai', kind: 'openai_compat' }, res: { ok: true, model: 'gpt-4.1', tokens: { input: 100, output: 50, estimated: true } }, role: 'synthesis', sessionId: 's2' }));
    log.record('u', makeRecord({ conn: { id: 'x', provider: 'custom', kind: 'openai_compat' }, res: { ok: false, errorKind: 'timeout', model: 'mystery', tokens: {} }, role: 'planner', sessionId: 's2' }));
    const recs = log.readRecords('u');
    assert.equal(recs.length, 4);
    assert.equal(log.todayTokens('u'), 3012 + 5 + 1500 + 150);
    const sum = summarizeUsage(recs, {});
    assert.equal(sum.calls, 4);
    assert.equal(sum.errors, 1);
    assert.equal(sum.estimatedCalls, 1);
    assert.equal(sum.priceUnknownCalls, 2); // subscription + unknown model
    assert.deepEqual(Object.keys(sum.byRole).sort(), ['planner', 'single', 'synthesis', 'worker']);
    assert.equal(sum.bySession.s1.calls, 2);
    assert.ok(sum.byModel['openai:gpt-4.1'].usd > 0);
    assert.equal(summarizeUsage(recs, { sessionId: 's2' }).calls, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a call refused by the token caps never reaches the provider and is not counted', async () => {
  const { runConnection } = await import('../agents.mjs');
  let counted = 0;
  const r = await runConnection(
    { id: 'x', kind: 'openai_compat', provider: 'openai', baseUrl: 'http://127.0.0.1:9/v1', model: 'gpt-4.1' },
    'hi',
    '/tmp',
    { beforeCall: () => 'The daily token cap is used up.', onUsage: () => counted++ },
  );
  assert.equal(r.ok, false);
  assert.equal(r.errorKind, 'budget');
  assert.equal(r.output, 'The daily token cap is used up.');
  assert.equal(counted, 0);
});

test('model catalog: published limits for known models, metadata first, safe defaults otherwise', async () => {
  const { catalogLimits, maxOutputFor, contextWindowFor, DEFAULT_MAX_OUTPUT } = await import('../context.mjs');
  assert.deepEqual(catalogLimits('claude-haiku-4-5-20251001'), { context: 200_000, maxOutput: 64_000 });
  assert.deepEqual(catalogLimits('claude-opus-5-5'), { context: 1_000_000, maxOutput: 128_000 });
  assert.deepEqual(catalogLimits('openrouter/openai/gpt-4.1-mini'.replace(/^openrouter\//, '')), { context: 1_047_576, maxOutput: 32_768 });
  assert.deepEqual(catalogLimits('gemini-2.5-pro'), { context: 1_048_576, maxOutput: 65_536 });
  assert.equal(catalogLimits('some-new-model'), null);
  // max_tokens: never above the model's cap, never above what we ask for.
  assert.equal(maxOutputFor({ provider: 'anthropic' }, 'claude-3-5-haiku-20241022'), 8192);
  assert.equal(maxOutputFor({ provider: 'openai' }, 'gpt-4-turbo'), 4096);
  assert.equal(maxOutputFor({ provider: 'anthropic' }, 'claude-sonnet-5-5'), DEFAULT_MAX_OUTPUT);
  // Provider metadata beats the catalog; unknown models get the defaults.
  assert.equal(maxOutputFor({ modelMeta: { 'claude-sonnet-5-5': { maxOutput: 2000 } } }, 'claude-sonnet-5-5'), 2000);
  assert.equal(contextWindowFor({ provider: 'openai', model: 'gpt-4o', modelMeta: { 'gpt-4o': { contextWindow: 64_000 } } }), 64_000);
  assert.equal(contextWindowFor({ provider: 'custom', model: 'some-new-model' }), 32_768);
  assert.equal(maxOutputFor({ provider: 'custom' }, 'some-new-model'), DEFAULT_MAX_OUTPUT);
});

test('Anthropic thinking budgets stay inside the model output cap', async () => {
  const { thinkingParams } = await import('../agents.mjs');
  const p = thinkingParams({ kind: 'anthropic', provider: 'anthropic' }, 'claude-haiku-4-5', 'max');
  assert.ok(p.max_tokens <= 64_000);
  assert.ok(p.thinking.budget_tokens < p.max_tokens);
});
