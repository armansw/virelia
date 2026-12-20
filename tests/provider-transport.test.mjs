// Provider transport: timeouts, typed errors, retries, stream validation,
// usage and thinking parameters. Uses a loopback HTTP server (real sockets,
// no internet) and, where noted, a stubbed fetch.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { discoverModels, providerTimeouts, runApiProvider, testConnection, thinkingParams } from '../agents.mjs';
import {
  backoffDelay,
  classifyException,
  classifyProviderError,
  estimateTokens,
  isRetryable,
  parseRetryAfter,
  shouldFallback,
  userMessage,
} from '../provider-errors.mjs';

// Fast limits for the loopback "local" connections used below.
process.env.VIRELIA_LOCAL_FIRST_BYTE_TIMEOUT_MS = '400';
process.env.VIRELIA_LOCAL_IDLE_TIMEOUT_MS = '400';

const sse = (res, events) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const e of events) res.write(typeof e === 'string' ? e : `data: ${JSON.stringify(e)}\n\n`);
  res.end();
};
const oaChunk = (content) => ({ choices: [{ index: 0, delta: { content } }] });
const oaDone = [{ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }, 'data: [DONE]\n\n'];
const anEv = (name, obj) => `event: ${name}\ndata: ${JSON.stringify({ type: name, ...obj })}\n\n`;

let server;
let base;
const requests = [];
const counts = new Map();

test.before(async () => {
  server = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = raw ? JSON.parse(raw) : {};
    const url = new URL(req.url, 'http://x');
    requests.push({ path: url.pathname, query: url.search, headers: req.headers, body });
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      if (req.headers['x-api-key'] !== 'sk-ant' || !req.headers['anthropic-version']) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end('{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}');
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const page2 = url.searchParams.get('after_id') === 'claude-b';
      return res.end(JSON.stringify(page2
        ? { data: [{ id: 'claude-c', display_name: 'C' }], has_more: false }
        : { data: [{ id: 'claude-a', display_name: 'A' }, { id: 'claude-b', display_name: 'B' }], has_more: true, last_id: 'claude-b' }));
    }
    const model = String(body.model || '');
    const n = (counts.get(model) || 0) + 1;
    counts.set(model, n);
    const anth = url.pathname.endsWith('/v1/messages');
    const json = (status, obj, headers = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      res.end(JSON.stringify(obj));
    };
    switch (model) {
      case 'ok':
        if (anth) {
          return sse(res, [
            anEv('message_start', { message: { usage: { input_tokens: 10, cache_read_input_tokens: 90, cache_creation_input_tokens: 5, output_tokens: 1 } } }),
            anEv('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Hello' } }),
            anEv('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } }),
            anEv('message_stop', {}),
          ]);
        }
        return sse(res, [oaChunk('Hello'), ...(body.stream_options?.include_usage ? [{ choices: [], usage: { prompt_tokens: 12, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 4 } } }] : []), ...oaDone]);
      case 'nousage':
        return sse(res, [oaChunk('x'.repeat(40)), ...oaDone]);
      case 'nostreamopts':
        if (body.stream_options) return json(400, { error: { message: 'Unrecognized request argument: stream_options' } });
        return sse(res, [oaChunk('fine'), ...oaDone]);
      case 'e401':
        return json(401, { error: { message: 'Incorrect API key provided', code: 'invalid_api_key' } });
      case 'e400ctx':
        return json(400, { error: { message: "This model's maximum context length is 8192 tokens", code: 'context_length_exceeded' } });
      case 'e404':
        return json(404, { error: { message: 'The model `e404` does not exist', code: 'model_not_found' } });
      case 'quota':
        return json(429, { error: { message: 'You exceeded your current quota', code: 'insufficient_quota' } });
      case 'e429':
        return json(429, { error: { message: 'Rate limit reached' } }, { 'Retry-After': '0' });
      case 'e429long':
        return json(429, { error: { message: 'Rate limit reached' } }, { 'Retry-After': '3600' });
      case 'flaky':
        if (n <= 2) return json(503, { error: { message: 'overloaded' } });
        return sse(res, [oaChunk('recovered'), ...oaDone]);
      case 'html':
        res.writeHead(200, { 'Content-Type': 'text/html' });
        return res.end('<html><head><title>502 Bad Gateway</title></head></html>');
      case 'badjson':
        return sse(res, ['data: {not json\n\n', 'data: <<<x>>>\n\n', 'data: [DONE]\n\n']);
      case 'empty':
        return sse(res, ['data: [DONE]\n\n']);
      case 'streamerr':
        if (anth) return sse(res, [anEv('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Partial ' } }), anEv('error', { error: { type: 'overloaded_error', message: 'Overloaded' } })]);
        return sse(res, [oaChunk('Partial '), { error: { message: 'upstream error mid-stream', code: 502 } }]);
      case 'cutoff':
        return sse(res, [oaChunk('Half an ans')]);
      case 'jsonreply':
        return json(200, { choices: [{ message: { role: 'assistant', content: 'non-streamed' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2 } });
      case 'hang':
        return; // never answers
      case 'stall':
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify(oaChunk('Started'))}\n\n`);
        return; // then silence
      default:
        return json(404, { error: { message: 'unknown mock model' } });
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => {
  server.closeAllConnections?.();
  server.close();
});

// A generic OpenAI-compatible server on loopback (category local): local time limits, cloud-strict stream rules.
const oa = (model, extra = {}) => ({ id: `c-${model}`, label: 'Mock', provider: 'custom', category: 'local', kind: 'openai_compat', baseUrl: `${base}/v1`, model, ...extra });
const an = (model) => ({ id: `a-${model}`, label: 'MockAN', provider: 'anthropic', category: 'local', kind: 'anthropic', baseUrl: base, apiKey: 'sk-ant', model });
const lastBody = () => requests[requests.length - 1].body;

test('error model classifies HTTP status, bodies and in-stream errors', () => {
  assert.equal(classifyProviderError({ status: 401 }), 'auth');
  assert.equal(classifyProviderError({ status: 403 }), 'auth');
  assert.equal(classifyProviderError({ status: 429, body: '{"error":{"code":"insufficient_quota","message":"quota"}}' }), 'quota');
  assert.equal(classifyProviderError({ status: 429 }), 'rate_limit');
  assert.equal(classifyProviderError({ status: 404 }), 'not_found');
  assert.equal(classifyProviderError({ status: 400, body: '{"error":{"message":"prompt is too long: 250000 tokens > 200000 maximum"}}' }), 'context_length');
  assert.equal(classifyProviderError({ status: 400, body: '{"error":{"message":"bad field"}}' }), 'bad_request');
  assert.equal(classifyProviderError({ status: 529 }), 'server');
  assert.equal(classifyProviderError({ error: { type: 'overloaded_error', message: 'Overloaded' } }), 'server');
  assert.equal(classifyProviderError({ status: 404, body: '{"error":"model \\"x\\" not found, try pulling it first"}' }), 'not_found');
  assert.equal(classifyException(Object.assign(new Error('x'), { code: 'ECONNREFUSED' })), 'network');
  assert.equal(classifyException(Object.assign(new Error('x'), { name: 'AbortError' })), 'cancelled');
  assert.equal(classifyException(Object.assign(new Error('only allowed'), { name: 'OutboundBlockedError', code: 'OUTBOUND_BLOCKED' })), 'blocked');
  for (const k of ['rate_limit', 'server', 'network']) assert.equal(isRetryable(k), true, k);
  for (const k of ['auth', 'quota', 'not_found', 'bad_request', 'context_length', 'timeout', 'malformed', 'cancelled']) assert.equal(isRetryable(k), false, k);
  assert.equal(shouldFallback('context_length'), false);
  assert.equal(shouldFallback('auth'), true);
  assert.match(userMessage('auth', 'OpenAI'), /API key for OpenAI/);
});

test('backoff: exponential with jitter, honours Retry-After, gives up on long waits', () => {
  assert.equal(parseRetryAfter('2'), 2000);
  assert.equal(parseRetryAfter(new Date(Date.now() + 5000).toUTCString()) > 3000, true);
  assert.equal(parseRetryAfter('soon'), null);
  for (let a = 1; a <= 6; a++) {
    const d = backoffDelay(a, null, {}, () => 0.999);
    assert.ok(d <= Math.min(30_000, 1000 * 2 ** (a - 1)));
    assert.ok(backoffDelay(a, null, {}, () => 0) >= Math.min(30_000, 1000 * 2 ** (a - 1)) / 2);
  }
  assert.equal(backoffDelay(1, 2000, {}, () => 0), 2000);
  assert.equal(backoffDelay(1, 3_600_000), null);
  assert.equal(estimateTokens('abcdefgh'), 2);
});

test('timeouts depend on the connection kind and env', () => {
  const cloud = providerTimeouts({ provider: 'openai', baseUrl: 'https://api.openai.com/v1' });
  assert.equal(cloud.firstByteMs, 90_000);
  assert.equal(cloud.idleMs, 120_000);
  assert.equal(providerTimeouts({ provider: 'openai' }, { thinking: 'high' }).firstByteMs, 270_000);
  assert.equal(providerTimeouts({ provider: 'ollama' }).firstByteMs, 400); // env override above
  assert.ok(providerTimeouts({ provider: 'openai' }, { probe: true }).firstByteMs <= 20_000);
});

test('a hung provider times out with errorKind timeout and frees the call', async () => {
  const t0 = Date.now();
  const r = await runApiProvider(oa('hang'), 'hi');
  assert.equal(r.ok, false);
  assert.equal(r.errorKind, 'timeout');
  assert.ok(Date.now() - t0 < 3000);
});

test('a stalled stream keeps the partial text, marked incomplete', async () => {
  const r = await runApiProvider(oa('stall'), 'hi');
  assert.equal(r.ok, false);
  assert.equal(r.errorKind, 'timeout');
  assert.equal(r.incomplete, true);
  assert.match(r.output, /^Started\n\n\[stopped: /);
});

test('auth, context and not-found errors are typed and never retried', async () => {
  for (const [model, kind] of [['e401', 'auth'], ['e400ctx', 'context_length'], ['e404', 'not_found'], ['quota', 'quota']]) {
    counts.delete(model);
    const r = await runApiProvider(oa(model), 'hi');
    assert.equal(r.ok, false, model);
    assert.equal(r.errorKind, kind, model);
    assert.equal(counts.get(model), 1, `${model} called once`);
    assert.doesNotMatch(r.output, /\{"error"/, 'user text is not raw JSON');
    assert.ok(r.providerMessage.length > 0);
  }
});

test('5xx and 429 are retried with backoff, then succeed', async () => {
  counts.delete('flaky');
  const progress = [];
  const r = await runApiProvider(oa('flaky'), 'hi', { onProgress: (_t, snap) => snap?.retry && progress.push(snap.retry) });
  assert.equal(r.ok, true);
  assert.equal(r.output, 'recovered');
  assert.equal(counts.get('flaky'), 3);
  assert.equal(r.retries, 2);
  assert.deepEqual(progress.map((p) => p.errorKind), ['server', 'server']);
  counts.delete('e429');
  const rl = await runApiProvider(oa('e429'), 'hi');
  assert.equal(rl.errorKind, 'rate_limit');
  assert.equal(counts.get('e429'), 3, 'one call + 2 retries');
  counts.delete('e429long');
  const long = await runApiProvider(oa('e429long'), 'hi');
  assert.equal(long.errorKind, 'rate_limit');
  assert.equal(counts.get('e429long'), 1, 'a Retry-After of an hour fails now so Auto can fall back');
});

test('a retry wait is cancellable', async () => {
  counts.delete('flaky');
  const ac = new AbortController();
  const r = await runApiProvider(oa('flaky'), 'hi', {
    signal: ac.signal,
    onProgress: (_t, snap) => snap?.retry && ac.abort(),
  });
  assert.equal(r.ok, false);
  assert.equal(r.errorKind, 'cancelled');
  assert.equal(counts.get('flaky'), 1);
});

test('HTML, garbage and empty streams are failures, not answers', async () => {
  for (const [model, kind] of [['html', 'malformed'], ['badjson', 'malformed'], ['empty', 'empty']]) {
    const r = await runApiProvider(oa(model), 'hi');
    assert.equal(r.ok, false, model);
    assert.equal(r.errorKind, kind, model);
    assert.notEqual(r.output, '(no output)');
  }
  const ah = await runApiProvider(an('html'), 'hi');
  assert.equal(ah.errorKind, 'malformed');
});

test('in-stream errors fail the call, keep partial text and are not retried after output', async () => {
  counts.delete('streamerr');
  const r = await runApiProvider(oa('streamerr'), 'hi');
  assert.equal(r.ok, false);
  assert.equal(r.errorKind, 'server');
  assert.equal(r.incomplete, true);
  assert.match(r.output, /^Partial\n\n\[stopped:/);
  assert.equal(counts.get('streamerr'), 1);
  const a = await runApiProvider(an('streamerr'), 'hi');
  assert.equal(a.ok, false);
  assert.equal(a.errorKind, 'server');
  assert.match(a.output, /^Partial/);
  const cut = await runApiProvider(oa('cutoff'), 'hi');
  assert.equal(cut.ok, false);
  assert.equal(cut.errorKind, 'network');
  assert.match(cut.output, /^Half an ans/);
});

test('usage: include_usage always sent, Anthropic cache tokens, estimates flagged', async () => {
  const r = await runApiProvider(oa('ok'), 'hi');
  assert.deepEqual(lastBody().stream_options, { include_usage: true });
  assert.equal(r.tokens.input, 12);
  assert.equal(r.tokens.output, 3);
  assert.equal(r.tokens.cached, 4);
  assert.equal(r.tokens.estimated, undefined);
  const a = await runApiProvider(an('ok'), 'hi');
  assert.equal(a.ok, true);
  assert.equal(a.tokens.input, 105);
  assert.equal(a.tokens.cached, 90);
  assert.equal(a.tokens.cacheWrite, 5);
  assert.equal(a.tokens.output, 7);
  const e = await runApiProvider(oa('nousage'), 'hi');
  assert.equal(e.tokens.estimated, true);
  assert.equal(e.tokens.output, 10);
  assert.ok(e.tokens.input > 0);
  const n = await runApiProvider(oa('nostreamopts'), 'hi');
  assert.equal(n.ok, true, 'a server that rejects stream_options is retried without it');
  assert.equal(lastBody().stream_options, undefined);
  const j = await runApiProvider(oa('jsonreply'), 'hi');
  assert.equal(j.ok, true);
  assert.equal(j.output, 'non-streamed');
});

test('thinking parameters per provider and model', () => {
  const A = { kind: 'anthropic', provider: 'anthropic' };
  assert.deepEqual(thinkingParams(A, 'claude-sonnet-4-5', 'high'), { thinking: { type: 'enabled', budget_tokens: 12000 }, max_tokens: 20192 });
  assert.deepEqual(thinkingParams(A, 'claude-3-7-sonnet-latest', 'low').thinking, { type: 'enabled', budget_tokens: 2048 });
  assert.deepEqual(thinkingParams(A, 'claude-opus-4-6', 'xhigh'), { thinking: { type: 'adaptive' }, output_config: { effort: 'high' } });
  assert.deepEqual(thinkingParams(A, 'claude-opus-5-5', 'max'), { thinking: { type: 'adaptive' }, output_config: { effort: 'max' } });
  assert.deepEqual(thinkingParams(A, 'claude-sonnet-4-5-20250929', 'auto'), {});
  assert.deepEqual(thinkingParams(A, 'claude-3-5-haiku', 'high'), {});
  assert.deepEqual(thinkingParams({ kind: 'openai_compat', provider: 'openai' }, 'o3', 'max'), { reasoning_effort: 'high' });
  assert.deepEqual(thinkingParams({ kind: 'openai_compat', provider: 'openai' }, 'gpt-4.1', 'high'), {});
  assert.deepEqual(thinkingParams({ kind: 'openai_compat', provider: 'xai' }, 'grok-4', 'high'), {});
  assert.deepEqual(thinkingParams({ kind: 'openai_compat', provider: 'xai' }, 'grok-3-mini', 'medium'), { reasoning_effort: 'high' });
  assert.deepEqual(thinkingParams({ kind: 'openai_compat', provider: 'gemini' }, 'gemini-2.5-pro', 'low'), { reasoning_effort: 'low' });
  assert.deepEqual(thinkingParams({ kind: 'openai_compat', provider: 'gemini' }, 'gemini-2.0-flash', 'low'), {});
  assert.deepEqual(thinkingParams({ kind: 'openai_compat', provider: 'openrouter' }, 'x/y', 'medium'), { reasoning: { effort: 'medium' } });
  assert.deepEqual(thinkingParams({ kind: 'openai_compat', provider: 'ollama' }, 'qwen3', 'high'), {});
});

test('thinking reaches the Anthropic request body', async () => {
  await runApiProvider(an('ok'), 'hi', { thinking: 'medium' });
  assert.equal(lastBody().model, 'ok'); // unknown model id: nothing added
  const conn = { ...an('ok') };
  const r = await runApiProvider({ ...conn, model: 'claude-sonnet-4-5' }, 'hi', { thinking: 'medium' });
  assert.equal(r.ok, false); // mock does not know this model
  assert.deepEqual(lastBody().thinking, { type: 'enabled', budget_tokens: 6000 });
  assert.ok(lastBody().max_tokens > 6000);
});

test('Test connection does a 1-token streamed call and reports the error kind', async () => {
  const ok = await testConnection(oa('ok'));
  assert.equal(ok.ok, true);
  assert.equal(lastBody().max_tokens, 1);
  assert.equal(lastBody().stream, true);
  const bad = await testConnection(oa('e401'));
  assert.equal(bad.ok, false);
  assert.equal(bad.errorKind, 'auth');
  const html = await testConnection(oa('html'));
  assert.equal(html.errorKind, 'malformed');
  const anOk = await testConnection(an('ok'));
  assert.equal(anOk.ok, true);
});

test('Anthropic Fetch models uses /v1/models, x-api-key and pagination', async () => {
  const r = await discoverModels({ baseUrl: base, apiKey: 'sk-ant', provider: 'anthropic', allowPrivate: true });
  assert.equal(r.ok, true);
  assert.deepEqual(r.models.map((m) => m.id), ['claude-a', 'claude-b', 'claude-c']);
  const req = requests.filter((x) => x.path === '/v1/models').pop();
  assert.equal(req.headers['x-api-key'], 'sk-ant');
  assert.equal(req.headers.authorization, undefined);
  const bad = await discoverModels({ baseUrl: `${base}/v1`, apiKey: 'nope', kind: 'anthropic', allowPrivate: true });
  assert.equal(bad.ok, false);
  assert.equal(bad.errorKind, 'auth');
});

test('loop guard result is a typed failure (no undefined tier)', async (t) => {
  const { violetConnections } = await import('../violet.mjs');
  const conn = violetConnections()[0];
  const models = violetConnections().map((c) => ({ id: c.model, ready: true }));
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (new URL(url).pathname === '/api/hub/models') return Response.json({ active: conn.model, switching: false, busy: false, models });
    const line = 'The same sentence again and again. ';
    const chunks = Array.from({ length: 60 }, () => `data: ${JSON.stringify(oaChunk(line))}\n\n`).join('');
    return new Response(chunks, { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const r = await runApiProvider(conn, 'hi');
  assert.equal(r.ok, false);
  assert.equal(r.loopStopped, true);
  assert.equal(r.errorKind, 'loop');
});
