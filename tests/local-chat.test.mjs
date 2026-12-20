// Talking to local runtimes: Ollama natively (num_ctx from metadata,
// keep_alive), a "loading model" status while a runtime loads, 503 "Loading
// model" waited out, and the relaxed end-of-stream rule for local runtimes
// only (cloud APIs stay strict). Fake runtimes on loopback.
import assert from 'node:assert/strict';
import test from 'node:test';
import { runApiProvider, testConnection, usesOllamaNative } from '../agents.mjs';
import { startRuntime } from './_runtimes.mjs';

process.env.VIRELIA_LOCAL_LOADING_NOTICE_MS = '150';
process.env.VIRELIA_LOCAL_LOADING_POLL_MS = '100';
process.env.VIRELIA_LOCAL_FIRST_BYTE_TIMEOUT_MS = '5000';
process.env.VIRELIA_LOCAL_IDLE_TIMEOUT_MS = '5000';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function ndjson(parts, { delayFirst = 0, done = true } = {}) {
  return async (body, req, res) => {
    if (delayFirst) await sleep(delayFirst);
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    for (const p of parts) res.write(JSON.stringify({ model: body.model, message: { role: 'assistant', content: p }, done: false }) + '\n');
    if (done) res.write(JSON.stringify({ model: body.model, message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop', prompt_eval_count: 42, eval_count: 7 }) + '\n');
    res.end();
    return 'handled';
  };
}

test('Ollama: native /api/chat with num_ctx from metadata and keep_alive', async () => {
  const rt = await startRuntime('ollama', { 'POST /api/chat': ndjson(['Hello ', 'world']) });
  try {
    const conn = { id: 'o', label: 'Ollama', provider: 'ollama', category: 'local', kind: 'openai_compat', baseUrl: `${rt.origin}/v1`, model: 'qwen3:8b', modelMeta: { 'qwen3:8b': { contextWindow: 16384, thinking: true } } };
    assert.equal(usesOllamaNative(conn), true);
    const r = await runApiProvider(conn, 'hi', { thinking: 'high' });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.output, 'Hello world');
    assert.deepEqual(r.tokens, { input: 42, output: 7, cached: 0 });
    const req = rt.requests.find((x) => x.path === '/api/chat');
    assert.equal(req.body.options.num_ctx, 16384);
    assert.equal(req.body.keep_alive, '30m');
    assert.equal(req.body.think, true);
    assert.equal(rt.requests.some((x) => x.path === '/v1/chat/completions'), false);
  } finally {
    await rt.close();
  }
});

test('Ollama: a connection saved without metadata learns the context from /api/show', async () => {
  const rt = await startRuntime('ollama', { 'POST /api/chat': ndjson(['ok']) });
  try {
    const conn = { id: 'o2', label: 'Ollama', provider: 'ollama', kind: 'openai_compat', baseUrl: `${rt.origin}/v1`, model: 'llama3.2:3b' };
    const r = await runApiProvider(conn, 'hi');
    assert.equal(r.ok, true);
    const req = rt.requests.find((x) => x.path === '/api/chat');
    assert.equal(req.body.options.num_ctx, 16384, 'capped model maximum (131072 -> VIRELIA_OLLAMA_NUM_CTX default)');
    assert.equal(req.body.think, undefined, 'no think flag for a model without thinking');
    // Test (1-token probe) uses the same native path.
    const t = await testConnection(conn);
    assert.equal(t.ok, true, t.error);
    assert.equal(rt.requests.filter((x) => x.path === '/api/chat').at(-1).body.options.num_predict, 1);
  } finally {
    await rt.close();
  }
});

test('Ollama errors are typed; an OpenAI-only proxy behind the Ollama preset still works', async () => {
  const rt = await startRuntime('ollama', {
    'POST /api/chat': (body) => ({ status: 404, body: { error: `model "${body.model}" not found, try pulling it first` } }),
  });
  try {
    const r = await runApiProvider({ id: 'o3', label: 'Ollama', provider: 'ollama', kind: 'openai_compat', baseUrl: `${rt.origin}/v1`, model: 'missing:1b' }, 'hi');
    assert.equal(r.ok, false);
    assert.equal(r.errorKind, 'not_found');
  } finally {
    await rt.close();
  }
  const proxy = await startRuntime('openai', {
    'POST /v1/chat/completions': async (body, req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'via proxy' }, finish_reason: 'stop' }] })}\n\n`);
      res.end('data: [DONE]\n\n');
      return 'handled';
    },
  });
  try {
    const r = await runApiProvider({ id: 'o4', label: 'Ollama', provider: 'ollama', kind: 'openai_compat', baseUrl: `${proxy.origin}/v1`, model: 'x' }, 'hi');
    assert.equal(r.ok, true, r.error);
    assert.equal(r.output, 'via proxy');
  } finally {
    await proxy.close();
  }
});

test('a slow first token shows "loading model", then the answer', async () => {
  const rt = await startRuntime('ollama', { 'POST /api/chat': ndjson(['loaded answer'], { delayFirst: 500 }) });
  try {
    const snaps = [];
    const conn = { id: 'o5', label: 'Ollama', provider: 'ollama', kind: 'openai_compat', baseUrl: `${rt.origin}/v1`, model: 'llama3.2:3b', modelMeta: { 'llama3.2:3b': { contextWindow: 8192 } } };
    const r = await runApiProvider(conn, 'hi', { onProgress: (_t, s) => snaps.push(s) });
    assert.equal(r.ok, true);
    assert.ok(snaps.some((s) => s.loading), 'loading shown while waiting');
    assert.ok(!snaps.at(-1).loading, 'cleared once text arrives');
  } finally {
    await rt.close();
  }
});

test('503 "Loading model" is waited out for a local runtime', async () => {
  let n = 0;
  const rt = await startRuntime('llamacpp', {
    'POST /v1/chat/completions': async (body, req, res) => {
      if (++n < 3) return { status: 503, body: { error: { code: 503, message: 'Loading model', type: 'unavailable_error' } } };
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'ready now' }, finish_reason: 'stop' }] })}\n\n`);
      res.end('data: [DONE]\n\n');
      return 'handled';
    },
  });
  try {
    const snaps = [];
    const r = await runApiProvider({ id: 'l', label: 'llama.cpp', provider: 'llamacpp', kind: 'openai_compat', baseUrl: `${rt.origin}/v1`, model: 'm' }, 'hi', { onProgress: (_t, s) => snaps.push(s) });
    assert.equal(r.ok, true, r.error);
    assert.equal(n, 3);
    assert.ok(snaps.some((s) => s.loading));
  } finally {
    await rt.close();
  }
});

test('no end-of-stream marker: accepted for local runtimes, still incomplete for cloud APIs', async () => {
  const noDone = async (body, req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'complete-looking text' } }] })}\n\n`);
    res.end();
    return 'handled';
  };
  const rt = await startRuntime('openai', { 'POST /v1/chat/completions': noDone });
  const warn = console.warn;
  const warned = [];
  console.warn = (m) => warned.push(String(m));
  try {
    const local = await runApiProvider({ id: 'a', label: 'LM', provider: 'lmstudio', kind: 'openai_compat', baseUrl: `${rt.origin}/v1`, model: 'm' }, 'hi');
    assert.equal(local.ok, true);
    assert.equal(local.output, 'complete-looking text');
    assert.ok(warned.some((w) => /without an end-of-reply marker/.test(w)), 'logged');
    const cloud = await runApiProvider({ id: 'b', label: 'Cloud', provider: 'openai', category: 'local', kind: 'openai_compat', baseUrl: `${rt.origin}/v1`, model: 'm', apiKey: 'k' }, 'hi');
    assert.equal(cloud.ok, false);
    assert.equal(cloud.errorKind, 'network');
  } finally {
    console.warn = warn;
    await rt.close();
  }
});
