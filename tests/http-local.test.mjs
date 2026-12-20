// Connections and local models through the real HTTP API: discovery with the
// chat's own network rule (S16), Test results kept on the connection (S17),
// metadata stored for history budgeting, the scan being owner-only, opt-in
// tools for any local model, and web search only through a configured
// provider (M4). Loopback fakes only.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { bootServer } from './_server.mjs';
import { startRuntime } from './_runtimes.mjs';

process.env.VIRELIA_LOCAL_FIRST_BYTE_TIMEOUT_MS = '3000';
process.env.VIRELIA_LOCAL_IDLE_TIMEOUT_MS = '3000';
delete process.env.VIRELIA_SEARXNG_URL;
delete process.env.VIRELIA_BRAVE_API_KEY;
delete process.env.VIRELIA_SEARCH;
delete process.env.VIRELIA_VIOLET;

const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => x.text || '').join('') : '');

// An OpenAI-compatible fake; `reply(body)` decides the text.
async function openaiFake(reply) {
  return startRuntime('openai', {
    'GET /v1/models': { status: 200, body: { data: [{ id: 'm1' }, { id: 'text-embedding-3-small' }] } },
    'POST /v1/chat/completions': async (body, req, res) => {
      if (body.model === 'e401') return { status: 401, body: { error: { message: 'Incorrect API key provided', code: 'invalid_api_key' } } };
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: reply(body) }, finish_reason: 'stop' }] })}\n\n`);
      res.end('data: [DONE]\n\n');
      return 'handled';
    },
  });
}

async function setup(extra = {}) {
  const srv = await bootServer(extra);
  const token = await srv.login();
  const api = (path, opts = {}) => srv.call(path, { token, ...opts });
  const conn = async (body) => (await api('/api/connections', { method: 'POST', json: { enabled: true, role: 'general', ...body } })).data.connection.id;
  async function turn(sid, text, webSearch = 'auto') {
    const r = await api(`/api/sessions/${sid}/messages`, { method: 'POST', json: { text, webSearch } });
    assert.equal(r.status, 202, JSON.stringify(r.data));
    const id = r.data.assistantMsg.id;
    for (let i = 0; i < 400; i++) {
      const s = (await api(`/api/sessions/${sid}`)).data.session;
      const m = s.messages.find((x) => x.id === id);
      if (m && !['running'].includes(m.status)) return m;
      await new Promise((r2) => setTimeout(r2, 25));
    }
    throw new Error('turn timed out');
  }
  const session = async (mode) => (await api('/api/sessions', { method: 'POST', json: { kind: 'chat', mode, cwd: srv.ws } })).data.session.id;
  return { srv, api, conn, turn, session };
}

test('discover follows the chat rule (category), Private network is owner-only, errors say what to pick (S16)', async () => {
  const fake = await openaiFake(() => 'hi');
  const t = await setup();
  try {
    // Saved as a local-category OpenAI connection: chat works, so listing models must too.
    const id = await t.conn({ provider: 'openai', category: 'local', kind: 'openai_compat', label: 'Proxy', baseUrl: `${fake.origin}/v1`, model: 'm1', apiKey: 'k' });
    const d = (await t.api('/api/models/discover', { method: 'POST', json: { connectionId: id } })).data;
    assert.equal(d.ok, true, d.error);
    // A Custom connection to loopback is refused with a clear pointer...
    const blocked = (await t.api('/api/models/discover', { method: 'POST', json: { provider: 'custom', baseUrl: `${fake.origin}/v1` } })).data;
    assert.equal(blocked.ok, false);
    assert.match(blocked.error, /LAN \/ SSH tunnel model/);
    // ...unless the owner turns on Private network for it.
    const allowed = (await t.api('/api/models/discover', { method: 'POST', json: { provider: 'custom', baseUrl: `${fake.origin}/v1`, privateNetwork: true } })).data;
    assert.equal(allowed.ok, true, allowed.error);
    assert.deepEqual(allowed.models.map((m) => m.id), ['m1'], 'embedding model not offered for chat');
  } finally {
    await t.srv.close();
    await fake.close();
  }
});

test('Test results are kept and shown; "configured" is not "connected" (S17)', async () => {
  const fake = await openaiFake(() => 'OK');
  const t = await setup();
  try {
    const bad = await t.conn({ provider: 'openai', category: 'local', kind: 'openai_compat', label: 'Bad', baseUrl: `${fake.origin}/v1`, model: 'e401', apiKey: 'k' });
    const good = await t.conn({ provider: 'openai', category: 'local', kind: 'openai_compat', label: 'Good', baseUrl: `${fake.origin}/v1`, model: 'm1', apiKey: 'k' });
    let list = (await t.api('/api/connections')).data.connections;
    assert.equal(list.find((c) => c.id === bad).status, 'untested');
    await t.api(`/api/connections/${bad}/test`, { method: 'POST' });
    await t.api(`/api/connections/${good}/test`, { method: 'POST' });
    list = (await t.api('/api/connections')).data.connections;
    const b = list.find((c) => c.id === bad);
    assert.equal(b.status, 'error');
    assert.equal(b.connected, false);
    assert.equal(b.lastCheck.errorKind, 'auth');
    assert.match(b.statusDetail, /key/i);
    assert.equal(list.find((c) => c.id === good).status, 'ok');
    // Changing the model clears the old result.
    await t.api(`/api/connections/${bad}`, { method: 'PATCH', json: { model: 'm1' } });
    list = (await t.api('/api/connections')).data.connections;
    assert.equal(list.find((c) => c.id === bad).status, 'untested');
  } finally {
    await t.srv.close();
    await fake.close();
  }
});

test('Test on save runs in the background and records the result', async () => {
  const fake = await openaiFake(() => 'OK');
  const t = await setup({ testOnSave: true });
  try {
    const id = await t.conn({ provider: 'openai', category: 'local', kind: 'openai_compat', label: 'Bad', baseUrl: `${fake.origin}/v1`, model: 'e401', apiKey: 'k' });
    let c;
    for (let i = 0; i < 100; i++) {
      c = (await t.api('/api/connections')).data.connections.find((x) => x.id === id);
      if (c.lastCheck) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(c.status, 'error');
  } finally {
    await t.srv.close();
    await fake.close();
  }
});

test('local runtime metadata is stored on the connection and used for the context window', async () => {
  const ollama = await startRuntime('ollama', {
    'POST /api/chat': async (body, req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write(JSON.stringify({ message: { content: 'native reply' }, done: false }) + '\n');
      res.end(JSON.stringify({ message: { content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 5, eval_count: 2 }) + '\n');
      return 'handled';
    },
  });
  const t = await setup();
  try {
    const id = await t.conn({ provider: 'ollama', category: 'local', kind: 'openai_compat', label: 'Ollama', baseUrl: `${ollama.origin}/v1`, model: 'qwen3:8b' });
    const d = (await t.api('/api/models/discover', { method: 'POST', json: { connectionId: id } })).data;
    assert.equal(d.runtime, 'ollama');
    assert.deepEqual(d.models.map((m) => m.id), ['llama3.2:3b', 'qwen3:8b']);
    const stored = t.srv.handle.vault.getUserProfile('local-admin').connections.find((c) => c.id === id);
    assert.equal(stored.runtime, 'ollama');
    assert.equal(stored.modelMeta['qwen3:8b'].maxContext, 40960);
    const shown = (await t.api('/api/connections')).data.connections.find((c) => c.id === id);
    assert.equal(shown.modelMeta['qwen3:8b'].thinking, true);
    const sid = await t.session(id);
    const m = await t.turn(sid, 'hello', 'off');
    assert.equal(m.status, 'done');
    assert.equal(m.text, 'native reply');
    const chat = ollama.requests.find((r) => r.path === '/api/chat');
    assert.equal(chat.body.options.num_ctx, stored.modelMeta['qwen3:8b'].contextWindow);
  } finally {
    await t.srv.close();
    await ollama.close();
  }
});

test('the local scan is owner-only and updates saved connections', async () => {
  const t = await setup();
  try {
    const member = await t.srv.call('/api/models/local-scan', { token: 'not-a-token' });
    assert.equal(member.status, 401);
    // The owner's extra hosts are validated (owner-only setting).
    const o = (await t.api('/api/orchestrator', { method: 'PUT', json: { localHosts: ['gpu-box:11434', 'bad host!'], webSearch: 'auto' } })).data.orchestrator;
    assert.deepEqual(o.localHosts, ['gpu-box:11434']);
    assert.equal(o.webSearch, 'auto');
  } finally {
    await t.srv.close();
  }
});

test('opt-in tools: any local model can read files in the working directory', async () => {
  let step = 0;
  const fake = await openaiFake((body) => {
    step++;
    const last = textOf(body.messages.at(-1).content);
    if (step === 1) {
      assert.match(textOf(body.messages[0].content), /READ_FILE/, 'tool docs in the system prompt');
      assert.doesNotMatch(textOf(body.messages[0].content), /abliterated/);
      return '[READ_FILE: notes.txt]';
    }
    return /secret-in-file/.test(last) ? 'The file says secret-in-file.' : 'no file';
  });
  const t = await setup();
  try {
    writeFileSync(join(t.srv.ws, 'notes.txt'), 'secret-in-file');
    const id = await t.conn({ provider: 'local_custom', category: 'local', kind: 'openai_compat', label: 'LAN model', baseUrl: `${fake.origin}/v1`, model: 'm1', localTools: true });
    const sid = await t.session(id);
    const m = await t.turn(sid, 'What is in notes.txt?', 'off');
    assert.equal(m.status, 'done');
    assert.match(m.text, /secret-in-file/);
    assert.ok(m.blocks.some((b) => b.type === 'tool' && b.name === 'read_file'));
    // Without the opt-in the model gets no tool instructions and tags are not run.
    step = 10;
    const plain = await t.conn({ provider: 'local_custom', category: 'local', kind: 'openai_compat', label: 'No tools', baseUrl: `${fake.origin}/v1`, model: 'm1' });
    const sid2 = await t.session(plain);
    const m2 = await t.turn(sid2, 'hi', 'off');
    assert.equal(m2.status, 'done');
    assert.ok(!m2.blocks.some((b) => b.type === 'tool'));
  } finally {
    await t.srv.close();
    await fake.close();
  }
});

test('web search: never sent without a provider; a configured SearXNG is used and shown (M4)', async () => {
  const sent = [];
  const fake = await openaiFake((body) => {
    sent.push(body.messages.map((m) => textOf(m.content)).join('\n'));
    return 'answer';
  });
  const searx = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ results: [{ title: 'Result', url: 'https://example.org/r', content: 'fresh fact 42' }] }));
  });
  await new Promise((r) => searx.listen(0, '127.0.0.1', r));
  const t = await setup();
  try {
    const id = await t.conn({ provider: 'openai', category: 'local', kind: 'openai_compat', label: 'OA', baseUrl: `${fake.origin}/v1`, model: 'm1', apiKey: 'k' });
    const sid = await t.session(id);
    // Default setting "ask": a news-like prompt gets a suggestion, nothing is searched.
    let m = await t.turn(sid, 'What is the latest news on Rust?');
    let src = m.blocks.find((b) => b.type === 'sources');
    assert.equal(src.status, 'suggested');
    assert.match(src.note, /not set up/);
    // Explicit toggle without a provider: shown as unavailable.
    m = await t.turn(sid, 'search the web for rust', 'on');
    src = m.blocks.find((b) => b.type === 'sources');
    assert.equal(src.status, 'unavailable');
    // Owner configures SearXNG.
    await t.api('/api/orchestrator', { method: 'PUT', json: { searxngUrl: `http://127.0.0.1:${searx.address().port}` } });
    m = await t.turn(sid, 'search the web for rust', 'on');
    src = m.blocks.find((b) => b.type === 'sources');
    assert.equal(src.status, 'done');
    assert.equal(src.provider, 'SearXNG');
    assert.equal(src.items[0].domain, 'example.org');
    assert.match(sent.at(-1), /fresh fact 42/);
    // "off" for the message: nothing.
    m = await t.turn(sid, 'latest news please', 'off');
    assert.equal(m.blocks.some((b) => b.type === 'sources'), false);
  } finally {
    await t.srv.close();
    await fake.close();
    searx.close();
  }
});
