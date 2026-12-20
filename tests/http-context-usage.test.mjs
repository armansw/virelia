// Conversation context, prompt caching, usage records and token caps through
// the real HTTP API, against a loopback fake provider (no internet).
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { bootServer } from './_server.mjs';

process.env.VIRELIA_LOCAL_FIRST_BYTE_TIMEOUT_MS = '2000';
process.env.VIRELIA_LOCAL_IDLE_TIMEOUT_MS = '2000';

const requests = [];
let mock;
let base;

const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => x.text || '').join('') : '');

test.before(async () => {
  mock = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    const anth = req.url.endsWith('/v1/messages');
    requests.push({ anth, body, raw });
    const model = String(body.model || '');
    const msgs = body.messages || [];
    const last = textOf(msgs[msgs.length - 1]?.content);
    if (model === 'e401') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end('{"error":{"message":"Incorrect API key provided","type":"invalid_api_key","code":"invalid_api_key"}}');
    }
    let text = `Reply to: ${last.slice(0, 40)} ` + 'filler words here. '.repeat(20);
    if (/Summarise the earlier part of this conversation/.test(last)) text = `Model summary keeping ${[...new Set(raw.match(/MK\d+X/g) || [])].join(' ')} and more notes about the design.`;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (anth) {
      const ev = (name, obj) => res.write(`event: ${name}\ndata: ${JSON.stringify({ type: name, ...obj })}\n\n`);
      ev('message_start', { message: { usage: { input_tokens: 50, cache_read_input_tokens: 100, cache_creation_input_tokens: 10, output_tokens: 1 } } });
      ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text } });
      ev('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 40 } });
      ev('message_stop', {});
      return res.end();
    }
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: Math.ceil(raw.length / 4), completion_tokens: 40, prompt_tokens_details: { cached_tokens: 0 } } })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${mock.address().port}`;
});
test.after(() => mock.close());

async function setup() {
  const srv = await bootServer();
  const token = await srv.login();
  const conn = async (body) =>
    (await srv.call('/api/connections', { method: 'POST', token, json: { enabled: true, category: 'local', role: 'general', ...body } })).data.connection.id;
  const oa = await conn({ provider: 'openai', kind: 'openai_compat', label: 'OA', baseUrl: `${base}/v1`, model: 'gpt-4.1', apiKey: 'sk-x' });
  const an = await conn({ provider: 'anthropic', kind: 'anthropic', label: 'AN', baseUrl: base, model: 'claude-sonnet-4-6', apiKey: 'sk-ant' });
  const bad = await conn({ provider: 'openai', kind: 'openai_compat', label: 'Bad', baseUrl: `${base}/v1`, model: 'e401', apiKey: 'sk-x' });
  const bad2 = await conn({ provider: 'openai', kind: 'openai_compat', label: 'Bad2', baseUrl: `${base}/v1`, model: 'e401', apiKey: 'sk-y' });
  const session = async (mode) => (await srv.call('/api/sessions', { method: 'POST', token, json: { kind: 'chat', mode, cwd: srv.ws } })).data.session.id;
  const orch = (o) => srv.call('/api/orchestrator', { method: 'PUT', token, json: o });
  async function turn(sid, text) {
    const r = await srv.call(`/api/sessions/${sid}/messages`, { method: 'POST', token, json: { text, webSearch: 'off' } });
    if (r.status !== 202) return { status: r.status, error: r.data.error, code: r.data.code };
    const id = r.data.assistantMsg.id;
    for (let i = 0; i < 300; i++) {
      const s = (await srv.call(`/api/sessions/${sid}`, { token })).data.session;
      const m = s.messages.find((x) => x.id === id);
      if (m && m.status !== 'running') return { status: 202, msg: m, session: s };
      await new Promise((r2) => setTimeout(r2, 20));
    }
    throw new Error('turn timed out');
  }
  return { srv, token, ids: { oa, an, bad, bad2 }, session, orch, turn };
}

test('a failed turn is never sent back as assistant history, in any mode (M7)', async () => {
  const t = await setup();
  try {
    const sid = await t.session(t.ids.bad);
    const first = await t.turn(sid, 'First question');
    assert.equal(first.msg.status, 'error');
    await t.srv.call(`/api/sessions/${sid}`, { method: 'PATCH', token: t.token, json: { mode: t.ids.oa } });
    const n = requests.length;
    await t.turn(sid, 'Second question');
    const sent = requests.slice(n).find((r) => !r.anth);
    assert.deepEqual(sent.body.messages.map((m) => m.role), ['user']);
    assert.doesNotMatch(sent.raw, /API key|First question/);
  } finally {
    await t.srv.close();
  }
});

test('Anthropic requests mark the system prompt and the newest message for caching (S11)', async () => {
  const t = await setup();
  try {
    await t.orch({ systemPrompt: 'You are terse.' });
    const sid = await t.session(t.ids.an);
    await t.turn(sid, 'one MK1X');
    const n = requests.length;
    await t.turn(sid, 'two MK2X');
    const sent = requests.slice(n).find((r) => r.anth).body;
    assert.deepEqual(sent.system, [{ type: 'text', text: 'You are terse.', cache_control: { type: 'ephemeral' } }]);
    const last = sent.messages[sent.messages.length - 1];
    assert.equal(last.content[0].cache_control.type, 'ephemeral');
    // The previous turn is sent unchanged (append-only prefix).
    assert.equal(textOf(sent.messages[0].content), 'one MK1X');
    // OpenAI-compatible: stable order, system first, and a per-chat cache key.
    const sid2 = await t.session(t.ids.oa);
    const n2 = requests.length;
    await t.turn(sid2, 'hello');
    const oaBody = requests.slice(n2).find((r) => !r.anth).body;
    assert.equal(oaBody.messages[0].role, 'system');
    assert.match(oaBody.prompt_cache_key, /^virelia-[0-9a-f]{24}$/);
  } finally {
    await t.srv.close();
  }
});

test('over the budget, older turns are summarised, stored, shown, and every turn stays represented (M6)', async () => {
  const t = await setup();
  try {
    await t.orch({ historyTokenBudget: 600, summaryConnId: 'off' });
    const sid = await t.session(t.ids.oa);
    let last;
    for (let i = 1; i <= 10; i++) last = await t.turn(sid, `Turn ${i} MK${i}X ` + 'detail '.repeat(40));
    const s = last.session;
    assert.ok(s.contextSummary, 'summary stored on the session');
    assert.equal(s.contextSummary.method, 'extractive');
    const block = last.msg.blocks.find((b) => b.type === 'context');
    assert.ok(block && block.summarisedTurns >= 1, 'the turn shows that earlier turns were summarised');
    const sent = requests[requests.length - 1];
    for (let i = 1; i <= 9; i++) assert.ok(sent.raw.includes(`MK${i}X`), `turn ${i} represented in turn 10`);
    assert.ok(sent.body.messages.some((m) => /Summary of earlier conversation/.test(textOf(m.content))));

    // With a model available, summaries come from it (counted as a "summary" call).
    await t.orch({ historyTokenBudget: 600, summaryConnId: '' });
    const sid2 = await t.session(t.ids.oa);
    for (let i = 1; i <= 8; i++) last = await t.turn(sid2, `Turn ${i} MK${i}X ` + 'detail '.repeat(40));
    assert.equal(last.session.contextSummary.method, 'model');
    const usage = (await t.srv.call(`/api/usage?session=${sid2}`, { token: t.token })).data;
    assert.ok(usage.byRole.summary.calls >= 1);
  } finally {
    await t.srv.close();
  }
});

test('usage: every call recorded with role, provider, model and price; council counts synthesis (S12, S13)', async () => {
  const t = await setup();
  try {
    await t.orch({ workerIds: [t.ids.oa, t.ids.an], plannerId: t.ids.oa, strategy: 'parallel', fallbackIds: [] });
    const sid = await t.session('auto');
    const n = requests.length;
    const r = await t.turn(sid, 'Compare two options');
    assert.equal(r.msg.status, 'done');
    const calls = requests.length - n;
    const u = (await t.srv.call(`/api/usage?session=${sid}`, { token: t.token })).data;
    assert.equal(u.calls, calls);
    assert.equal(u.byRole.worker.calls, 2);
    assert.equal(u.byRole.synthesis.calls, 1);
    assert.ok(u.byModel['openai:gpt-4.1'] && u.byModel['anthropic:claude-sonnet-4-6']);
    assert.ok(u.costUsd > 0);
    assert.equal(u.byProvider.anthropic.cached, 100);
    assert.equal(u.prices['openai:gpt-4.1'].source, 'builtin');

    // When no more than one member succeeds there is nothing to reconcile:
    // no synthesis call.
    await t.orch({ workerIds: [t.ids.bad, t.ids.bad2], plannerId: t.ids.oa, strategy: 'parallel', fallbackIds: [] });
    const sid2 = await t.session('auto');
    await t.turn(sid2, 'Compare again');
    const u2 = (await t.srv.call(`/api/usage?session=${sid2}`, { token: t.token })).data;
    assert.equal(u2.byRole.synthesis, undefined);
    assert.equal(u2.errors, u2.calls);
    assert.ok(u2.byRole.worker.calls >= 2);
  } finally {
    await t.srv.close();
  }
});

test('session and daily token caps block OpenAI-compatible chats before the call', async () => {
  const t = await setup();
  try {
    await t.orch({ maxSessionTokens: 50 });
    const sid = await t.session(t.ids.oa);
    const a = await t.turn(sid, 'one');
    assert.equal(a.msg.status, 'done');
    assert.ok(a.session.usage.tokens > 50, 'tokens of OpenAI-compatible calls are counted');
    const n = requests.length;
    const b = await t.turn(sid, 'two');
    assert.equal(b.status, 409);
    assert.equal(b.code, 'TOKEN_CAP');
    assert.match(b.error, /token cap/);
    assert.equal(requests.length, n, 'no provider call was made');

    await t.orch({ maxSessionTokens: 0, maxDailyTokens: 1 });
    const c = await t.turn(await t.session(t.ids.oa), 'three');
    assert.equal(c.status, 409);
    assert.match(c.error, /daily token cap/);
    await t.orch({ maxDailyTokens: 0 });
  } finally {
    await t.srv.close();
  }
});

test('manual Compact uses the same summariser, keeps messages and resets the counter (N4)', async () => {
  const t = await setup();
  try {
    await t.orch({ summaryConnId: 'off' });
    const sid = await t.session(t.ids.oa);
    for (let i = 1; i <= 3; i++) await t.turn(sid, `Turn ${i} MK${i}X`);
    const c = await t.srv.call(`/api/sessions/${sid}/compact`, { method: 'POST', token: t.token });
    assert.equal(c.status, 200);
    const s = c.data.session;
    assert.equal(s.messages.length, 7);
    assert.equal(s.messages[6].compaction, true);
    assert.equal(s.contextSummary.toTurn, 3);
    assert.deepEqual(s.usage, { tokens: 0, calls: 0 });
    const n = requests.length;
    await t.turn(sid, 'Turn 4 MK4X');
    const sent = requests.slice(n)[0];
    assert.equal(sent.body.messages.length, 3); // summary, ack, new message
    for (let i = 1; i <= 4; i++) assert.ok(sent.raw.includes(`MK${i}X`));
  } finally {
    await t.srv.close();
  }
});
