// Auto orchestration (orchestrateDynamic): error-kind-aware fallback, no
// duplicate council members, circuit breaker across runs, context-length
// retry, pipelines without synthesis, planner history and fallbacks, step caps
// and the Thinking setting. Loopback mock provider only (no internet).
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { orchestrateDynamic, planStepCap } from '../agents.mjs';
import { historyDigest } from '../context.mjs';
import { createHealthBook } from '../health.mjs';

process.env.VIRELIA_API_MAX_RETRIES = '0';
process.env.VIRELIA_LOCAL_FIRST_BYTE_TIMEOUT_MS = '2000';

let server;
let base;
let calls = [];
let nextPlan = '';

const sse = (res, text) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
  res.end('data: [DONE]\n\n');
};
const anthSse = (res, text) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const ev = (n, o) => res.write(`event: ${n}\ndata: ${JSON.stringify({ type: n, ...o })}\n\n`);
  ev('message_start', { message: { usage: { input_tokens: 10, output_tokens: 1 } } });
  ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text } });
  ev('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } });
  ev('message_stop', {});
  res.end();
};
const lastUser = (msgs = []) => {
  for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].role === 'user') return typeof msgs[i].content === 'string' ? msgs[i].content : JSON.stringify(msgs[i].content);
  return '';
};

test.before(async () => {
  server = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    const model = String(body.model || '');
    const prompt = lastUser(body.messages);
    calls.push({ model, bytes: raw.length, prompt, body });
    const json = (status, obj) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (model === 'e401') return json(401, { error: { message: 'Incorrect API key provided', code: 'invalid_api_key' } });
    if (model === 'e500') return json(500, { error: { message: 'internal error', code: 'server_error' } });
    if (model === 'e400') return json(400, { error: { message: 'bad field foo' } });
    if (model === 'ctxalways' || (model === 'ctxsmall' && raw.length > 8_000)) {
      return json(400, { error: { message: "This model's maximum context length is 8192 tokens", code: 'context_length_exceeded' } });
    }
    if (model === 'planner') return sse(res, nextPlan);
    if (req.url.endsWith('/v1/messages')) return anthSse(res, `answer from ${model}`);
    return sse(res, `answer from ${model}`);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => {
  server.closeAllConnections?.();
  server.close();
});

const oa = (model, extra = {}) => ({
  id: `c-${model}`,
  label: `C ${model}`,
  enabled: true,
  provider: 'custom',
  category: 'local',
  kind: 'openai_compat',
  role: 'general',
  baseUrl: `${base}/v1`,
  model,
  ...extra,
});
const models = () => calls.map((c) => c.model);
const fresh = () => {
  calls = [];
  return createHealthBook();
};

test('council: a failed member never falls back to another member, and is reported as skipped', async () => {
  const health = fresh();
  const connections = [oa('okA'), oa('okB'), oa('e500')];
  const r = await orchestrateDynamic('Compare Rust and Go for a CLI tool.', '/tmp', {
    connections,
    orchestrator: { workerIds: connections.map((c) => c.id), plannerId: 'c-okA', strategy: 'parallel', fallbackIds: [] },
    health,
  });
  // okA and okB once each (no duplicate), e500 once, plus one synthesis call.
  assert.deepEqual(models().sort(), ['e500', 'okA', 'okA', 'okB'].sort());
  assert.ok(calls.at(-1).prompt.startsWith('Synthesize'));
  assert.equal(r.results.length, 2);
  assert.ok(r.results.every((x) => x.ok));
  assert.equal(r.skipped.length, 1);
  assert.equal(r.skipped[0].label, 'C e500');
  assert.equal(r.skipped[0].errorKind, 'server');
  assert.equal(r.overhead.filter((o) => o.role === 'synthesis').length, 1);
});

test('council: a failed member falls back to a worker outside the council', async () => {
  const health = fresh();
  const connections = [oa('okA'), oa('e500'), oa('okC')];
  const r = await orchestrateDynamic('Compare Rust and Go for a CLI tool.', '/tmp', {
    connections,
    orchestrator: { workerIds: connections.map((c) => c.id), plannerId: 'c-okA', strategy: 'parallel', maxSteps: 2, budgetProfile: 'balanced', fallbackIds: [] },
    health,
  });
  assert.equal(r.plan.steps.length, 2);
  assert.deepEqual(r.results.map((x) => x.connId).sort(), ['c-okA', 'c-okC']);
  assert.match(r.plan.reason, /fell back: C e500 -> C okC \(server\)/);
  assert.equal(r.skipped[0].replacedBy, 'C okC');
});

test('auth errors: skipped for the rest of the run, then the breaker keeps later runs away until a half-open trial', async () => {
  let now = 1_000_000;
  const health = createHealthBook({ now: () => now });
  calls = [];
  nextPlan = JSON.stringify({ strategy: 'pipeline', reason: 'r', steps: [{ agent: 'c-e401', task: 'draft' }, { agent: 'c-e401', task: 'review' }] });
  const connections = [oa('planner'), oa('e401'), oa('okC')];
  const orchestrator = { workerIds: ['c-e401', 'c-okC'], plannerId: 'c-planner', strategy: 'auto', fallbackIds: [] };
  const goal = 'Research the latest market trends for vector databases and then implement a small benchmark script in python with tests';
  const r1 = await orchestrateDynamic(goal, '/tmp', { connections, orchestrator, health, healthScope: 'u1' });
  // e401 is called once; its second step goes straight to the fallback.
  assert.equal(models().filter((m) => m === 'e401').length, 1);
  assert.equal(r1.results.length, 2);
  assert.ok(r1.results.every((x) => x.ok && x.connId === 'c-okC'));
  assert.equal(health.state('u1', 'c-e401'), 'open');
  // Another account is not affected.
  assert.equal(health.state('u2', 'c-e401'), 'closed');

  // Next run: e401 is left out without being called.
  calls = [];
  const orch2 = { workerIds: ['c-e401', 'c-okC'], plannerId: 'c-e401', strategy: 'auto', fallbackIds: [] };
  const r2 = await orchestrateDynamic('What is a mutex?', '/tmp', { connections, orchestrator: orch2, health, healthScope: 'u1' });
  assert.deepEqual(models(), ['okC']);
  assert.equal(r2.final, 'answer from okC');

  // After the cool-down one trial call goes through; failing again reopens it for longer.
  now += 11 * 60_000;
  assert.equal(health.state('u1', 'c-e401'), 'half_open');
  calls = [];
  await orchestrateDynamic('What is a mutex?', '/tmp', { connections, orchestrator: { ...orch2, workerIds: ['c-e401'] }, health, healthScope: 'u1' });
  assert.deepEqual(models(), ['e401']);
  const snap = health.snapshot('u1', 'c-e401');
  assert.equal(snap.state, 'open');
  assert.ok(snap.until - now > 15 * 60_000);
});

test('bad requests do not fall back (the same request fails everywhere)', async () => {
  const health = fresh();
  const connections = [oa('e400'), oa('okB')];
  const r = await orchestrateDynamic('What is a mutex?', '/tmp', {
    connections,
    orchestrator: { workerIds: ['c-e400', 'c-okB'], plannerId: 'c-e400', strategy: 'auto', fallbackIds: [] },
    health,
  });
  assert.deepEqual(models(), ['e400']);
  assert.equal(r.results[0].errorKind, 'bad_request');
  assert.equal(health.state('', 'c-e400'), 'closed');
});

const longHistory = () => {
  const h = [];
  for (let t = 1; t <= 10; t++) {
    h.push({ role: 'user', text: `Question ${t} MK${t}X ${'q'.repeat(1500)}`, turn: t });
    h.push({ role: 'assistant', text: `Answer ${t} ${'a'.repeat(1500)}`, turn: t });
  }
  return h;
};

test('context_length: retries once with a shorter history on the same model', async () => {
  const health = fresh();
  const connections = [oa('ctxsmall', { contextWindow: 8000 }), oa('okB', { contextWindow: 200_000 })];
  const r = await orchestrateDynamic('What is a mutex?', '/tmp', {
    connections,
    orchestrator: { workerIds: ['c-ctxsmall', 'c-okB'], plannerId: 'c-ctxsmall', strategy: 'auto', fallbackIds: [] },
    history: longHistory(),
    health,
  });
  assert.deepEqual(models(), ['ctxsmall', 'ctxsmall']);
  assert.ok(calls[1].bytes < calls[0].bytes);
  assert.equal(r.final, 'answer from ctxsmall');
});

test('context_length: then falls back to a model with a larger context window only', async () => {
  const health = fresh();
  const connections = [oa('ctxalways', { contextWindow: 8000 }), oa('okSmall', { contextWindow: 4000 }), oa('okBig', { contextWindow: 200_000 })];
  const r = await orchestrateDynamic('What is a mutex?', '/tmp', {
    connections,
    orchestrator: { workerIds: connections.map((c) => c.id), plannerId: 'c-ctxalways', strategy: 'auto', fallbackIds: ['c-okSmall'] },
    history: longHistory(),
    health,
  });
  assert.deepEqual(models(), ['ctxalways', 'ctxalways', 'okBig']);
  assert.equal(r.final, 'answer from okBig');
});

test('pipeline: the last step is the answer, with no synthesis call', async () => {
  const health = fresh();
  const connections = [oa('okA'), oa('okB')];
  const r = await orchestrateDynamic('Write a haiku about caching.', '/tmp', {
    connections,
    orchestrator: { workerIds: ['c-okA', 'c-okB'], pipelineIds: ['c-okA', 'c-okB'], plannerId: 'c-okA', strategy: 'pipeline', fallbackIds: [] },
    health,
  });
  assert.deepEqual(models(), ['okA', 'okB']);
  assert.equal(r.final, 'answer from okB');
  assert.match(calls[1].prompt, /corrected, complete final answer/);
  assert.match(calls[1].prompt, /answer from okA/);
  assert.deepEqual(r.overhead, []);
  // The draft step is not forced to the fast tier any more.
  assert.equal(r.plan.steps[0].tier, r.plan.tier);
});

test('pipeline: a failed reviewer leaves the draft as the answer', async () => {
  const health = fresh();
  const connections = [oa('okA'), oa('e500')];
  const r = await orchestrateDynamic('Write a haiku about caching.', '/tmp', {
    connections,
    orchestrator: { workerIds: ['c-okA', 'c-e500'], pipelineIds: ['c-okA', 'c-e500'], plannerId: 'c-okA', strategy: 'pipeline', fallbackIds: [] },
    health,
  });
  assert.deepEqual(models(), ['okA', 'e500']);
  assert.equal(r.final, 'answer from okA');
  assert.equal(r.results.length, 1);
  assert.equal(r.skipped[0].label, 'C e500');
});

test('planner sees a history digest and is recorded as a planner call', async () => {
  const health = fresh();
  nextPlan = JSON.stringify({ strategy: 'single', reason: 'follow-up', steps: [{ agent: 'c-okB', task: 'add tests', tier: 'fast' }] });
  const connections = [oa('planner'), oa('okA'), oa('okB')];
  const usage = [];
  const history = [
    { role: 'summary', text: 'Earlier we designed the LRU cache module MK1X.', fromTurn: 1, toTurn: 3 },
    { role: 'user', text: 'Write the cache in cache.mjs MK4X', turn: 4 },
    { role: 'assistant', text: 'Here is function makeCache() in cache.mjs', turn: 4 },
  ];
  const r = await orchestrateDynamic('Research the latest benchmarks for this and then implement tests in python for the code above', '/tmp', {
    connections,
    orchestrator: { workerIds: ['c-okA', 'c-okB'], plannerId: 'c-planner', strategy: 'auto', fallbackIds: [] },
    history,
    lastWorkerId: 'c-okA',
    health,
    onUsage: (conn, res, meta) => usage.push(meta.role),
  });
  const plannerPrompt = calls[0].prompt;
  assert.match(plannerPrompt, /Conversation so far/);
  assert.match(plannerPrompt, /MK1X/);
  assert.match(plannerPrompt, /MK4X/);
  assert.match(plannerPrompt, /previous reply came from C okA/);
  assert.match(plannerPrompt, /at most 3 steps/);
  assert.deepEqual(usage, ['planner', 'worker']);
  assert.equal(r.overhead[0].role, 'planner');
  assert.equal(r.final, 'answer from okB');
});

test('planner: invalid JSON or unavailable workers give a deterministic plan; plans are capped', async () => {
  const goal = 'Research the latest market trends for vector databases and then implement a small benchmark script in python with tests';
  const connections = [oa('planner'), oa('okA'), oa('okB'), oa('okC'), oa('okD')];
  const orchestrator = { workerIds: ['c-okA', 'c-okB', 'c-okC', 'c-okD'], plannerId: 'c-planner', strategy: 'auto', fallbackIds: [] };

  let health = fresh();
  nextPlan = 'Sure! Here is my plan: use the best model.';
  let r = await orchestrateDynamic(goal, '/tmp', { connections, orchestrator, health });
  assert.equal(r.plan.strategy, 'single');
  assert.match(r.plan.reason, /not a usable plan; routed by rules/);
  assert.equal(r.results.length, 1);
  assert.ok(r.results[0].ok);

  health = fresh();
  nextPlan = JSON.stringify({ strategy: 'parallel', reason: 'x', steps: [{ agent: 'gpt-99', task: 'a' }, { agent: 'claude-x', task: 'b' }] });
  r = await orchestrateDynamic(goal, '/tmp', { connections, orchestrator, health });
  assert.equal(r.plan.strategy, 'single');
  assert.equal(models().length, 2); // planner + one worker

  health = fresh();
  nextPlan = JSON.stringify({
    strategy: 'parallel',
    reason: 'x',
    steps: ['c-okA', 'c-okA', 'c-okB', 'c-okC', 'c-okD'].map((agent) => ({ agent, task: 'go' })),
  });
  r = await orchestrateDynamic(goal, '/tmp', { connections, orchestrator, health });
  // eco caps plans at 3 steps; the duplicate okA is dropped.
  assert.deepEqual(r.plan.steps.map((s) => s.agent), ['c-okA', 'c-okB']);
  assert.equal(planStepCap({ maxSteps: 6 }, 'deep'), 6);
  assert.equal(planStepCap({ maxSteps: 6 }, 'always_fast'), 2);
  assert.equal(planStepCap({}, 'balanced'), 4);
});

test('planner failure is named in the plan reason and the turn still runs', async () => {
  const health = fresh();
  const goal = 'Research the latest market trends for vector databases and then implement a small benchmark script in python with tests';
  const connections = [oa('e500'), oa('okB')];
  const r = await orchestrateDynamic(goal, '/tmp', {
    connections,
    orchestrator: { workerIds: ['c-e500', 'c-okB'], plannerId: 'c-e500', strategy: 'auto', fallbackIds: [] },
    health,
  });
  assert.match(r.plan.reason, /Planner C e500 failed \(server\)/);
  // The rule-based plan does not send the work to the planner that just failed.
  assert.deepEqual(models(), ['e500', 'okB']);
  assert.equal(r.final, 'answer from okB');
  assert.ok(r.overhead[0].ok === false);
});

test('Thinking reaches every Auto worker that supports it, not the planner', async () => {
  const health = fresh();
  const an = { id: 'an', label: 'AN', enabled: true, provider: 'anthropic', category: 'local', kind: 'anthropic', role: 'general', baseUrl: base, apiKey: 'k', model: 'claude-sonnet-4-5' };
  const r = await orchestrateDynamic('What is a mutex?', '/tmp', {
    connections: [an],
    orchestrator: { workerIds: ['an'], plannerId: 'an', strategy: 'auto', fallbackIds: [] },
    thinking: 'high',
    health,
  });
  assert.ok(r.results[0].ok);
  assert.deepEqual(calls[0].body.thinking, { type: 'enabled', budget_tokens: 12000 });
});

test('historyDigest: summary first, recent turns, bounded', () => {
  assert.equal(historyDigest([]), '');
  const d = historyDigest(longHistory(), { chars: 800 });
  assert.ok(d.length <= 900, d.length);
  assert.match(d, /Turn 10/);
  assert.doesNotMatch(d, /Turn 4:/); // only the last 6 turns
  const s = historyDigest([{ role: 'summary', text: 'S'.repeat(5000) }, { role: 'user', text: 'hi' }, { role: 'assistant', text: 'yo' }], { chars: 600 });
  assert.match(s, /^Earlier \(summary\)/);
  assert.ok(s.length < 700);
});

test('health book: transient failures open the breaker only after repeats', () => {
  let now = 0;
  const h = createHealthBook({ now: () => now });
  assert.equal(h.failure('', 'x', 'server'), null);
  assert.equal(h.failure('', 'x', 'timeout'), null);
  assert.equal(h.available('', 'x'), true);
  assert.ok(h.failure('', 'x', 'rate_limit'));
  assert.equal(h.available('', 'x'), false);
  now += 61_000;
  assert.equal(h.available('', 'x'), true);
  h.begin('', 'x');
  assert.equal(h.available('', 'x'), false); // one trial at a time
  h.success('', 'x');
  assert.equal(h.state('', 'x'), 'closed');
  // Request-level kinds never count against the connection.
  for (let i = 0; i < 5; i++) assert.equal(h.failure('', 'y', 'bad_request'), null);
  assert.equal(h.state('', 'y'), 'closed');
});
