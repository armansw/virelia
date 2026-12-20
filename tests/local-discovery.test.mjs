// Universal local model discovery: every runtime is identified by its own
// endpoints (not its port), per-model metadata is read, non-chat models are
// kept out of chat pickers, the scan is bounded, and only loopback/private
// hosts are scanned. Fake runtimes on ephemeral loopback ports only.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  candidateTargets,
  checkLocalRuntime,
  guessModelKind,
  identifyRuntime,
  ollamaContextFor,
  parseHostEntry,
  resolvePrivate,
  scanLocal,
} from '../local-discovery.mjs';
import { RUNTIME_ROUTES, startRuntime } from './_runtimes.mjs';

const KINDS = ['ollama', 'lmstudio', 'vllm', 'sglang', 'llamacpp', 'tgi', 'localai', 'koboldcpp', 'textgen', 'litellm', 'openai', 'violet', 'web'];
const running = {};

test.before(async () => {
  for (const k of KINDS) running[k] = await startRuntime(k);
});
test.after(async () => {
  for (const r of Object.values(running)) await r.close();
});

test('every runtime is identified by its own endpoints, in one bounded scan', async () => {
  const targets = KINDS.map((k) => ({ host: '127.0.0.1', port: running[k].port, source: 'test' }));
  // A closed port is part of a normal scan too.
  targets.push({ host: '127.0.0.1', port: 9, source: 'test' });
  const t0 = Date.now();
  const scan = await scanLocal({ targets, force: true });
  const ms = Date.now() - t0;
  assert.ok(ms < 3000, `scan took ${ms} ms`);
  const byPort = new Map(scan.runtimes.map((r) => [r.port, r]));
  for (const k of KINDS.filter((x) => x !== 'web')) {
    const rt = byPort.get(running[k].port);
    assert.ok(rt, `${k} found`);
    assert.equal(rt.runtime, k, `${k} identified as ${rt.runtime}`);
  }
  assert.equal(byPort.has(running.web.port), false, 'a web page is not a model server');
  assert.equal(byPort.has(9), false);
  assert.equal(scan.hosts.length, 1);
  assert.equal(scan.hosts[0].host, '127.0.0.1');
  // The scan is cached and can be forced.
  const again = await scanLocal({ targets });
  assert.equal(again.cached, true);
});

test('metadata: context, size, quantisation, loaded state and capabilities', async () => {
  const ollama = await checkLocalRuntime(`${running.ollama.origin}/v1`);
  assert.equal(ollama.runtime, 'ollama');
  assert.equal(ollama.version, '0.12.3');
  assert.deepEqual(ollama.models.map((m) => m.id), ['llama3.2:3b', 'qwen3:8b'], 'embedding model kept out of the chat list');
  assert.deepEqual(ollama.otherModels.map((m) => `${m.id}:${m.kind}`), ['nomic-embed-text:latest:embedding']);
  const llama = ollama.modelMeta['llama3.2:3b'];
  assert.equal(llama.maxContext, 131072);
  assert.equal(llama.contextWindow, 8192, 'a loaded model keeps the context it was loaded with');
  assert.equal(llama.loaded, true);
  assert.equal(llama.quant, 'Q4_K_M');
  assert.equal(llama.sizeBytes, 2019393189);
  const qwen = ollama.modelMeta['qwen3:8b'];
  assert.equal(qwen.contextWindow, ollamaContextFor(40960));
  assert.equal(qwen.thinking, true);
  assert.equal(qwen.tools, true);
  assert.equal(qwen.loaded, false);

  const lms = await checkLocalRuntime(`${running.lmstudio.origin}/v1`);
  assert.equal(lms.modelMeta['qwen2.5-7b-instruct'].contextWindow, 16384);
  assert.equal(lms.modelMeta['qwen2.5-7b-instruct'].maxContext, 32768);
  assert.equal(lms.modelMeta['gemma-3-4b-it'].vision, true);
  assert.equal(lms.modelMeta['text-embedding-nomic-embed-text-v1.5'].kind, 'embedding');

  assert.equal((await checkLocalRuntime(`${running.vllm.origin}/v1`)).modelMeta['Qwen/Qwen2.5-7B-Instruct'].contextWindow, 32768);
  assert.equal((await checkLocalRuntime(`${running.sglang.origin}/v1`)).version, '0.5.2');
  const lc = await checkLocalRuntime(`${running.llamacpp.origin}/v1`);
  assert.equal(lc.modelMeta['llama-3.2-3b-q4_k_m.gguf'].contextWindow, 8192);
  assert.equal(lc.modelMeta['llama-3.2-3b-q4_k_m.gguf'].maxContext, 131072);
  assert.equal((await checkLocalRuntime(`${running.tgi.origin}/v1`)).modelMeta.tgi.contextWindow, 8192);
  assert.equal((await checkLocalRuntime(`${running.koboldcpp.origin}/v1`)).modelMeta['koboldcpp/L3-8B-Stheno-v3.2'].contextWindow, 16384);
  const localai = await checkLocalRuntime(`${running.localai.origin}/v1`);
  assert.deepEqual(localai.models.map((m) => m.id), ['llama-3.2-1b-instruct:q4_k_m']);
  assert.deepEqual(localai.otherModels.map((m) => m.kind).sort(), ['embedding', 'rerank']);
  const lite = await checkLocalRuntime(`${running.litellm.origin}/v1`);
  assert.deepEqual(lite.models.map((m) => m.id), ['gpt-4o-proxy', 'local-llama']);
  assert.equal(lite.modelMeta['gpt-4o-proxy'].contextWindow, 128000);
  assert.equal(lite.modelMeta['gpt-4o-proxy'].maxOutput, 16384);
  const violet = await checkLocalRuntime(`${running.violet.origin}/v1`);
  assert.deepEqual(violet.models.map((m) => m.id), ['qwen4-35b'], 'only ready, listed VIOLET profiles');
});

test('a health check reports offline and loading', async () => {
  const off = await checkLocalRuntime('http://127.0.0.1:9/v1');
  assert.equal(off.status, 'offline');
  const loading = await startRuntime('none', {
    'GET /health': { status: 503, body: { error: { code: 503, message: 'Loading model', type: 'unavailable_error' } } },
  });
  try {
    const st = await checkLocalRuntime(`${loading.origin}/v1`);
    assert.equal(st.status, 'loading');
    assert.equal(st.runtime, 'llamacpp');
  } finally {
    await loading.close();
  }
  const keyed = await startRuntime('none', { 'GET /v1/models': { status: 401, body: { error: 'unauthorized' } } });
  try {
    assert.equal((await checkLocalRuntime(`${keyed.origin}/v1`)).status, 'needs_key');
  } finally {
    await keyed.close();
  }
});

test('Jan and GPT4All are named only when an OpenAI API answers on their port', () => {
  const r = { '/v1/models': { status: 200, json: { data: [{ id: 'm' }] } } };
  assert.equal(identifyRuntime(r, 1337).runtime, 'jan');
  assert.equal(identifyRuntime(r, 4891).runtime, 'gpt4all');
  assert.equal(identifyRuntime(r, 1234).runtime, 'openai', 'port 1234 without LM Studio endpoints is generic');
  assert.equal(identifyRuntime({}, 11434), null, 'a port alone identifies nothing');
});

test('candidates: default ports, env hosts, container gateway and the owner\'s entries', () => {
  const c = candidateTargets({ env: { OLLAMA_HOST: '0.0.0.0:11500', VIRELIA_LOCAL_HOSTS: 'gpu-box:8000' }, extraHosts: ['192.168.1.20', 'lan-box:1234'], container: false });
  const keys = c.map((x) => `${x.host}:${x.port}`);
  for (const k of ['127.0.0.1:11434', '127.0.0.1:1234', '127.0.0.1:8080', '127.0.0.1:30000', '127.0.0.1:11500', 'gpu-box:8000', 'lan-box:1234', '192.168.1.20:11434', '192.168.1.20:4000']) {
    assert.ok(keys.includes(k), k);
  }
  const inDocker = candidateTargets({ env: {}, container: true }).map((x) => x.host);
  assert.ok(inDocker.includes('host.docker.internal'));
  assert.deepEqual(parseHostEntry('http://[::1]:8080/v1'), { host: '::1', port: 8080 });
  assert.equal(parseHostEntry('bad host!'), null);
});

test('only loopback and private addresses are scanned', async () => {
  assert.equal((await resolvePrivate('127.0.0.1')).ok, true);
  assert.equal((await resolvePrivate('100.101.102.103')).ok, true, 'Tailscale');
  assert.equal((await resolvePrivate('8.8.8.8')).ok, false);
  assert.equal((await resolvePrivate('169.254.169.254')).ok, false, 'metadata');
  const fakeLookup = async () => [{ address: '93.184.216.34' }];
  assert.equal((await resolvePrivate('public.example', { lookupImpl: fakeLookup })).ok, false);
  const scan = await scanLocal({ targets: [{ host: 'public.example', port: 80, source: 'added' }], force: true, lookupImpl: fakeLookup });
  assert.equal(scan.runtimes.length, 0);
  assert.match(scan.errors[0].error, /not a local or private-network address/);
});

test('model kinds from names when the runtime does not say', () => {
  assert.equal(guessModelKind('nomic-embed-text:latest'), 'embedding');
  assert.equal(guessModelKind('text-embedding-3-small'), 'embedding');
  assert.equal(guessModelKind('bge-reranker-v2-m3'), 'rerank');
  assert.equal(guessModelKind('qwen2.5:7b'), 'chat');
  assert.equal(guessModelKind('x', 'nomic-bert'), 'embedding');
  assert.ok(RUNTIME_ROUTES.ollama);
});
