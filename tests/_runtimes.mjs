// Test helper: fake local model runtimes on ephemeral loopback ports, each
// answering only its own fingerprint endpoints (shapes taken from the real
// servers' APIs). Used by the discovery and local-chat tests; never binds a
// well-known port.
import { createServer } from 'node:http';

const j = (body, status = 200) => ({ status, body });
const models = (...ids) => j({ object: 'list', data: ids.map((id) => (typeof id === 'string' ? { id, object: 'model' } : { object: 'model', ...id })) });

export const RUNTIME_ROUTES = {
  ollama: {
    'GET /api/version': j({ version: '0.12.3' }),
    'GET /api/tags': j({
      models: [
        { name: 'llama3.2:3b', model: 'llama3.2:3b', size: 2019393189, details: { family: 'llama', parameter_size: '3.2B', quantization_level: 'Q4_K_M' } },
        { name: 'qwen3:8b', model: 'qwen3:8b', size: 5225387923, details: { family: 'qwen3', parameter_size: '8.2B', quantization_level: 'Q4_K_M' } },
        { name: 'nomic-embed-text:latest', model: 'nomic-embed-text:latest', size: 274302450, details: { family: 'nomic-bert', parameter_size: '137M', quantization_level: 'F16' } },
      ],
    }),
    'GET /api/ps': j({ models: [{ name: 'llama3.2:3b', model: 'llama3.2:3b', size_vram: 3e9, context_length: 8192 }] }),
    'POST /api/show': (body) =>
      body.model === 'nomic-embed-text:latest'
        ? j({ capabilities: ['embedding'], model_info: { 'nomic-bert.context_length': 2048 } })
        : body.model === 'qwen3:8b'
          ? j({ capabilities: ['completion', 'tools', 'thinking'], model_info: { 'qwen3.context_length': 40960 } })
          : j({ capabilities: ['completion', 'tools'], model_info: { 'llama.context_length': 131072 } }),
    'GET /v1/models': models('llama3.2:3b', 'qwen3:8b', 'nomic-embed-text:latest'),
  },
  lmstudio: {
    'GET /api/v0/models': j({
      object: 'list',
      data: [
        { id: 'qwen2.5-7b-instruct', object: 'model', type: 'llm', publisher: 'lmstudio-community', arch: 'qwen2', quantization: 'Q4_K_M', state: 'loaded', max_context_length: 32768, loaded_context_length: 16384 },
        { id: 'gemma-3-4b-it', object: 'model', type: 'vlm', arch: 'gemma3', quantization: 'Q4_K_M', state: 'not-loaded', max_context_length: 131072 },
        { id: 'text-embedding-nomic-embed-text-v1.5', object: 'model', type: 'embeddings', state: 'not-loaded', max_context_length: 2048 },
      ],
    }),
    'GET /v1/models': models('qwen2.5-7b-instruct', 'gemma-3-4b-it', 'text-embedding-nomic-embed-text-v1.5'),
  },
  vllm: {
    'GET /version': j({ version: '0.11.0' }),
    'GET /health': j({}),
    'GET /v1/models': models({ id: 'Qwen/Qwen2.5-7B-Instruct', owned_by: 'vllm', max_model_len: 32768 }),
  },
  sglang: {
    'GET /get_model_info': j({ model_path: 'meta-llama/Llama-3.1-8B-Instruct', is_generation: true }),
    'GET /get_server_info': j({ version: '0.5.2', context_length: 131072 }),
    'GET /v1/models': models({ id: 'meta-llama/Llama-3.1-8B-Instruct', owned_by: 'sglang', max_model_len: 131072 }),
  },
  llamacpp: {
    'GET /props': j({ default_generation_settings: { n_ctx: 8192 }, total_slots: 1, model_path: '/models/llama-3.2-3b-q4_k_m.gguf', build_info: 'b6500-abc', modalities: { vision: false } }),
    'GET /health': j({ status: 'ok' }),
    'GET /v1/models': models({ id: 'llama-3.2-3b-q4_k_m.gguf', owned_by: 'llamacpp', meta: { n_ctx_train: 131072, n_params: 3212749888, size: 2019373056 } }),
  },
  tgi: {
    'GET /info': j({ model_id: 'mistralai/Mistral-7B-Instruct-v0.3', max_total_tokens: 8192, max_input_tokens: 8191, version: '3.3.4', router: 'text-generation-router' }),
    'GET /health': j({}),
    'GET /v1/models': models('tgi'),
  },
  localai: {
    'GET /readyz': { status: 200, body: 'OK', text: true },
    'GET /version': j({ version: 'v3.5.0' }),
    'GET /v1/models': models('llama-3.2-1b-instruct:q4_k_m', 'bert-embeddings', 'jina-reranker-v1-base-en'),
  },
  koboldcpp: {
    'GET /api/extra/version': j({ result: 'KoboldCpp', version: '1.98' }),
    'GET /api/extra/true_max_context_length': j({ value: 16384 }),
    'GET /v1/models': models('koboldcpp/L3-8B-Stheno-v3.2'),
  },
  textgen: {
    'GET /v1/internal/model/info': j({ model_name: 'Qwen2.5-14B-Instruct-Q4_K_M.gguf', lora_names: [] }),
    'GET /v1/models': models('Qwen2.5-14B-Instruct-Q4_K_M.gguf'),
  },
  litellm: {
    'GET /health/liveliness': { status: 200, body: "I'm alive!", text: true },
    'GET /v1/models': models('gpt-4o-proxy', 'local-llama', 'embed-small'),
    'GET /v1/model/info': j({
      data: [
        { model_name: 'gpt-4o-proxy', model_info: { mode: 'chat', max_input_tokens: 128000, max_output_tokens: 16384, supports_vision: true } },
        { model_name: 'local-llama', model_info: { mode: 'chat', max_input_tokens: 8192 } },
        { model_name: 'embed-small', model_info: { mode: 'embedding', max_input_tokens: 8191 } },
      ],
    }),
  },
  openai: {
    'GET /v1/models': models('some-model', 'text-embedding-3-small'),
  },
  violet: {
    'GET /api/hub/models': j({ models: [{ id: 'qwen4-35b', ready: true, short: 'Qwen4 35B' }, { id: 'deepseek-v41', ready: false }], switching: false, active: 'qwen4-35b', busy: false }),
    'GET /v1/models': models('qwen4-35b'),
  },
  // Something that is not a model server at all.
  web: {
    'GET /': { status: 200, body: '<html>hello</html>', text: true },
  },
};

/**
 * Start a fake runtime. Extra `routes` override or add endpoints; a route
 * value may be a function of the parsed JSON body. Every request is recorded.
 */
export async function startRuntime(kind, routes = {}) {
  const table = { ...(RUNTIME_ROUTES[kind] || {}), ...routes };
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    let body = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {}
    const path = new URL(req.url, 'http://x').pathname;
    requests.push({ method: req.method, path, body });
    let r = table[`${req.method} ${path}`];
    if (typeof r === 'function') r = await r(body, req, res);
    if (r === 'handled') return;
    if (!r) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end('{"error":"not found"}');
    }
    res.writeHead(r.status, { 'Content-Type': r.text ? 'text/plain' : 'application/json' });
    res.end(r.text ? String(r.body) : JSON.stringify(r.body));
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const port = server.address().port;
  return { port, origin: `http://127.0.0.1:${port}`, requests, close: () => new Promise((ok) => server.close(ok)) };
}
