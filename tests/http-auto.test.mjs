// Auto through the real HTTP API and the Telegram entry point: skipped
// members and planner/synthesis steps on the message, their tokens counted,
// circuit-breaker state on connections (reset by an edit), CLI install/sign-in
// status, and Telegram's Auto running on the same engine. Loopback only.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';

process.env.VIRELIA_API_MAX_RETRIES = '0';
process.env.VIRELIA_LOCAL_FIRST_BYTE_TIMEOUT_MS = '2000';
process.env.CLAUDE_BIN = '/nonexistent/virelia-test/claude';
process.env.CODEX_BIN = '/nonexistent/virelia-test/codex';
process.env.GROK_BIN = '/nonexistent/virelia-test/grok';
const { bootServer } = await import('./_server.mjs');

const requests = [];
let mock;
let base;
const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => x.text || '').join('') : '');

test.before(async () => {
  mock = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    const model = String(body.model || '');
    const msgs = body.messages || [];
    const last = textOf(msgs[msgs.length - 1]?.content);
    requests.push({ model, last, raw });
    if (model === 'e401') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end('{"error":{"message":"Incorrect API key provided","code":"invalid_api_key"}}');
    }
    const text = `answer from ${model}: ${last.slice(0, 30)}`;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 10 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${mock.address().port}`;
});
test.after(() => mock.close());

async function setup() {
  const srv = await bootServer();
  const token = await srv.login();
  const conn = async (label, model) =>
    (await srv.call('/api/connections', { method: 'POST', token, json: { enabled: true, category: 'local', role: 'general', provider: 'openai', kind: 'openai_compat', label, baseUrl: `${base}/v1`, model, apiKey: 'sk-x' } })).data.connection.id;
  const ids = { a: await conn('A', 'okA'), b: await conn('B', 'okB'), bad: await conn('Bad', 'e401') };
  const orch = (o) => srv.call('/api/orchestrator', { method: 'PUT', token, json: o });
  const session = async () => (await srv.call('/api/sessions', { method: 'POST', token, json: { kind: 'chat', mode: 'auto', cwd: srv.ws } })).data.session.id;
  async function turn(sid, text) {
    const r = await srv.call(`/api/sessions/${sid}/messages`, { method: 'POST', token, json: { text, webSearch: 'off' } });
    assert.equal(r.status, 202, JSON.stringify(r.data));
    const id = r.data.assistantMsg.id;
    for (let i = 0; i < 300; i++) {
      const s = (await srv.call(`/api/sessions/${sid}`, { token })).data.session;
      const m = s.messages.find((x) => x.id === id);
      if (m && m.status !== 'running') return m;
      await new Promise((r2) => setTimeout(r2, 20));
    }
    throw new Error('turn timed out');
  }
  return { srv, token, ids, orch, session, turn };
}

test('council turn: skipped member and synthesis step shown, synthesis tokens counted, breaker visible and reset by an edit', async () => {
  const t = await setup();
  try {
    await t.orch({ workerIds: [t.ids.a, t.ids.b, t.ids.bad], plannerId: t.ids.a, strategy: 'parallel', fallbackIds: [] });
    const m = await t.turn(await t.session(), 'Compare Rust and Go for a CLI tool.');
    assert.equal(m.status, 'done');
    const steps = m.blocks.filter((b) => b.type === 'step');
    const skipped = steps.find((b) => b.skipped);
    assert.equal(skipped.agent, 'Bad');
    assert.equal(skipped.errorKind, 'auth');
    assert.ok(steps.some((b) => b.role === 'synthesis'));
    // two members + synthesis, 110 tokens each (the auth failure reported none)
    assert.equal(m.tokens.input + m.tokens.output, 330);
    assert.match(m.text, /^answer from okA: Synthesize/);

    const list = (await t.srv.call('/api/connections', { token: t.token })).data.connections;
    assert.equal(list.find((c) => c.id === t.ids.bad).health.state, 'open');
    await t.srv.call(`/api/connections/${t.ids.bad}`, { method: 'PATCH', token: t.token, json: { apiKey: 'sk-new' } });
    const after = (await t.srv.call('/api/connections', { token: t.token })).data.connections;
    assert.equal(after.find((c) => c.id === t.ids.bad).health.state, 'closed');

    // CLI connections say whether the CLI is installed, separately from sign-in.
    const cli = after.filter((c) => c.kind === 'cli');
    assert.ok(cli.length >= 3);
    for (const c of cli) {
      assert.equal(c.status, 'not_installed');
      assert.equal(c.connected, false);
      assert.match(c.statusDetail, /isn't installed on this server/);
    }
    const status = (await t.srv.call('/api/status', { token: t.token })).data.agents;
    assert.equal(status.claude.state, 'not_installed');
  } finally {
    await t.srv.close();
  }
});

test('Telegram Auto runs on the web engine: one chat per Telegram chat, history, usage', async () => {
  const t = await setup();
  try {
    await t.orch({ workerIds: [t.ids.bad, t.ids.b], plannerId: t.ids.bad, strategy: 'auto', fallbackIds: [] });
    requests.length = 0;
    let live = null;
    const first = await t.srv.handle.runTelegramAuto({ title: 'Telegram 42', text: 'What is a mutex? MK1X', cwd: t.srv.ws, onStart: (m) => (live = m) });
    assert.ok(live);
    assert.equal(first.message.status, 'done');
    assert.match(first.message.text, /answer from okB/);
    // The auth failure fell back to B, and is shown as skipped.
    assert.ok(first.message.blocks.some((b) => b.type === 'step' && b.skipped && b.agent === 'Bad'));

    requests.length = 0;
    const second = await t.srv.handle.runTelegramAuto({ sessionId: first.sessionId, text: 'And a semaphore?', cwd: t.srv.ws });
    assert.equal(second.sessionId, first.sessionId);
    // The breaker keeps the bad key out of the second turn, and the
    // earlier turn is in the history sent to the model.
    assert.deepEqual(requests.map((r) => r.model), ['okB']);
    assert.match(requests[0].raw, /MK1X/);

    const sessions = (await t.srv.call('/api/sessions', { token: t.token })).data.sessions;
    assert.ok(sessions.some((s) => s.id === first.sessionId && s.title === 'Telegram 42'));
    const usage = (await t.srv.call('/api/usage', { token: t.token })).data;
    assert.ok(usage.calls >= 3);

    // Cancelling from Telegram stops the web run.
    const ctrl = new AbortController();
    ctrl.abort();
    const cancelled = await t.srv.handle.runTelegramAuto({ sessionId: first.sessionId, text: 'stop', cwd: t.srv.ws, signal: ctrl.signal });
    assert.equal(cancelled.message.status, 'cancelled');
  } finally {
    await t.srv.close();
  }
});
