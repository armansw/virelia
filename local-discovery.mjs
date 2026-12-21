// Universal local model discovery.
//
// Finds model runtimes on this machine and on hosts the owner lists, works
// out WHAT each one is from its own endpoints (never from the port alone),
// and reads per-model metadata: chat vs embedding/rerank, context length,
// size and quantisation, loaded state, vision/tools/thinking support.
//
//   candidates  default ports on 127.0.0.1, OLLAMA_HOST / LLAMA_ARG_* /
//               VIRELIA_LOCAL_HOSTS, host.docker.internal and the default
//               gateway inside a container, and the owner's own entries
//               (LAN or Tailscale names; they must resolve to a private or
//               loopback address).
//   stage 1     TCP connect, short timeout, everything in parallel
//   stage 2     fingerprint GETs on the open ports, in parallel
//   stage 3     model metadata, inside what is left of the scan budget
// The whole scan is bounded (default 2.8 s) and cached for a short while.
import { lookup } from 'node:dns/promises';
import { existsSync, readFileSync } from 'node:fs';
import net from 'node:net';
import { classifyAddress } from './netguard.mjs';
import { VIOLET_MODELS, VIOLET_URL } from './violet.mjs';

export const RUNTIMES = {
  violet: { label: 'VIOLET hub', provider: 'violet' },
  ollama: { label: 'Ollama', provider: 'ollama' },
  lmstudio: { label: 'LM Studio', provider: 'lmstudio' },
  vllm: { label: 'vLLM', provider: 'vllm' },
  sglang: { label: 'SGLang', provider: 'vllm' },
  llamacpp: { label: 'llama.cpp server', provider: 'llamacpp' },
  tgi: { label: 'Text Generation Inference', provider: 'local_custom' },
  localai: { label: 'LocalAI', provider: 'local_custom' },
  koboldcpp: { label: 'KoboldCpp', provider: 'local_custom' },
  jan: { label: 'Jan', provider: 'local_custom' },
  gpt4all: { label: 'GPT4All', provider: 'local_custom' },
  textgen: { label: 'text-generation-webui', provider: 'local_custom' },
  litellm: { label: 'LiteLLM proxy', provider: 'local_custom' },
  openai: { label: 'OpenAI-compatible server', provider: 'local_custom' },
};

// Well-known ports. A port is only a place to look: what answers there is
// identified by its endpoints (Jan and GPT4All have nothing unique besides
// their port, so they are named "likely" and only when /v1/models answers).
export const DEFAULT_PORTS = [11434, 1234, 8000, 8080, 30000, 5000, 5001, 1337, 4891, 3000, 8081, 4000];
const PORT_HINT = { 1337: 'jan', 4891: 'gpt4all' };

const PROBES = [
  '/api/hub/models', // VIOLET
  '/api/version', // Ollama
  '/api/tags', // Ollama
  '/api/v0/models', // LM Studio
  '/api/extra/version', // KoboldCpp
  '/v1/internal/model/info', // text-generation-webui
  '/info', // TGI
  '/get_model_info', // SGLang
  '/get_server_info', // SGLang
  '/props', // llama.cpp
  '/health/liveliness', // LiteLLM
  '/readyz', // LocalAI
  '/version', // vLLM, LocalAI
  '/v1/models', // every OpenAI-compatible server
  '/health', // llama.cpp, vLLM, TGI
];

const EMBED_RE = /(^|[\/_:.-])(embed|embedding|embeddings|bge|e5|gte|minilm|mxbai-embed|nomic-embed|snowflake-arctic-embed|jina-embeddings|text-embedding)([\/_:.-]|$)|embed/i;
const RERANK_RE = /rerank|reranker/i;

/** chat | embedding | rerank, from a model's name and family when the runtime doesn't say. */
export function guessModelKind(id = '', family = '') {
  const s = `${id} ${family}`;
  if (RERANK_RE.test(s)) return 'rerank';
  if (EMBED_RE.test(s) || /\bbert\b|nomic-bert/i.test(family)) return 'embedding';
  return 'chat';
}

const envInt = (name, fallback) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 0 && process.env[name] !== '' && process.env[name] !== undefined ? n : fallback;
};

/** Ollama's context to ask for: the model's own maximum, capped (memory grows with it). */
export function ollamaContextFor(maxContext) {
  const cap = envInt('VIRELIA_OLLAMA_NUM_CTX', 16_384);
  const max = Number(maxContext) || 0;
  if (!max) return Math.min(cap, 8192);
  return Math.max(2048, Math.min(max, cap));
}

// ---------------------------------------------------------------- candidates

/** "host", "host:port", "http://host:port[/v1]" or "[v6]:port" -> {host, port|null}. */
export function parseHostEntry(raw) {
  let s = String(raw || '').trim();
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`;
  let u;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (!host || !/^[A-Za-z0-9.:_-]+$/.test(host)) return null;
  const port = u.port ? Number(u.port) : null;
  return { host: host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host, port };
}

function defaultGateway() {
  try {
    for (const line of readFileSync('/proc/net/route', 'utf8').split('\n').slice(1)) {
      const f = line.trim().split(/\s+/);
      if (f[1] === '00000000' && f[2] && f[2] !== '00000000') {
        const h = f[2];
        return [3, 2, 1, 0].map((i) => parseInt(h.slice(i * 2, i * 2 + 2), 16)).join('.');
      }
    }
  } catch {}
  return '';
}

export function inContainer() {
  return process.env.DOCKER_CONTAINER === '1' || existsSync('/.dockerenv') || existsSync('/run/.containerenv');
}

/**
 * Where to look: [{host, port, source}]. `extraHosts` are the owner's own
 * entries (a host alone means "all the usual ports on that host").
 */
export function candidateTargets({ extraHosts = [], env = process.env, container = inContainer(), ports = DEFAULT_PORTS } = {}) {
  const out = new Map();
  const add = (host, port, source) => {
    if (!host || !port) return;
    const key = `${host}:${port}`;
    if (!out.has(key)) out.set(key, { host, port: Number(port), source });
  };
  const addHost = (host, port, source) => {
    if (port) add(host, port, source);
    else for (const p of ports) add(host, p, source);
  };
  for (const p of ports) add('127.0.0.1', p, 'default');
  const fromEnv = [
    ['OLLAMA_HOST', 11434],
    ['LMSTUDIO_HOST', 1234],
    ['LLAMA_ARG_HOST', Number(env.LLAMA_ARG_PORT) || 8080],
  ];
  for (const [name, defPort] of fromEnv) {
    const e = parseHostEntry(env[name]);
    if (e) add(e.host, e.port || defPort, name);
  }
  if (env.LLAMA_ARG_PORT) add('127.0.0.1', Number(env.LLAMA_ARG_PORT), 'LLAMA_ARG_PORT');
  for (const raw of String(env.VIRELIA_LOCAL_HOSTS || '').split(/[,\s]+/).filter(Boolean)) {
    const e = parseHostEntry(raw);
    if (e) addHost(e.host, e.port, 'VIRELIA_LOCAL_HOSTS');
  }
  if (container) {
    for (const p of ports) add('host.docker.internal', p, 'docker-host');
    const gw = defaultGateway();
    if (gw) for (const p of ports) add(gw, p, 'gateway');
  }
  for (const raw of extraHosts || []) {
    const e = parseHostEntry(raw);
    if (e) addHost(e.host, e.port, 'added');
  }
  return [...out.values()];
}

/**
 * The address to probe for `host`, or a reason it may not be scanned: only
 * loopback and private/LAN/Tailscale addresses are scanned, never public or
 * link-local (metadata) ones.
 */
export async function resolvePrivate(host, { lookupImpl = lookup } = {}) {
  let addrs;
  if (net.isIP(host)) addrs = [{ address: host }];
  else if (host === 'localhost') addrs = [{ address: '127.0.0.1' }];
  else {
    try {
      addrs = await lookupImpl(host, { all: true, verbatim: true });
    } catch (err) {
      return { ok: false, error: `Could not resolve ${host} (${err.code || err.message})` };
    }
  }
  for (const a of addrs) {
    const cls = classifyAddress(a.address);
    if (cls !== 'private') return { ok: false, error: `${host} is not a local or private-network address; only this machine and your LAN/Tailscale hosts are scanned.` };
  }
  return { ok: true, address: addrs[0].address };
}

// ---------------------------------------------------------------- probing

function tcpOpen(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    const done = (v) => {
      sock.removeAllListeners();
      sock.destroy();
      resolve(v);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

async function readLimited(res, limit = 2 * 1024 * 1024) {
  const reader = res.body?.getReader?.();
  if (!reader) return '';
  const dec = new TextDecoder();
  let out = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out += dec.decode(value, { stream: true });
    if (out.length > limit) {
      reader.cancel().catch(() => {});
      break;
    }
  }
  return out;
}

/** One HTTP request: {status, text, json} or null when nothing answered in time. */
export async function httpJson(url, { method = 'GET', body, timeoutMs = 1200, headers = {}, fetchImpl = globalThis.fetch } = {}) {
  try {
    const res = await fetchImpl(url, {
      method,
      redirect: 'error',
      headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await readLimited(res);
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {}
    return { status: res.status, text: text.slice(0, 4000), json };
  } catch {
    return null;
  }
}

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const okJson = (r) => (r && r.status === 200 && r.json ? r.json : null);
const listOf = (j) => (Array.isArray(j?.data) ? j.data : Array.isArray(j?.models) ? j.models : []);

/**
 * What runtime answered at `origin`: {runtime, version, needsKey} or null.
 * `r` maps probe path -> response (see PROBES).
 */
export function identifyRuntime(r, port) {
  const hub = okJson(r['/api/hub/models']);
  if (hub && Array.isArray(hub.models) && 'switching' in hub) return { runtime: 'violet' };
  const ov = okJson(r['/api/version']);
  if (ov?.version && Array.isArray(okJson(r['/api/tags'])?.models)) return { runtime: 'ollama', version: String(ov.version) };
  const lms = okJson(r['/api/v0/models']);
  if (Array.isArray(lms?.data) && lms.data.some((m) => ['llm', 'vlm', 'embeddings'].includes(m?.type))) return { runtime: 'lmstudio' };
  const kob = okJson(r['/api/extra/version']);
  if (kob && /kobold/i.test(String(kob.result || ''))) return { runtime: 'koboldcpp', version: kob.version ? String(kob.version) : '' };
  const tg = okJson(r['/v1/internal/model/info']);
  if (isObj(tg) && 'model_name' in tg) return { runtime: 'textgen' };
  const info = okJson(r['/info']);
  if (isObj(info) && info.model_id && ('max_total_tokens' in info || 'max_input_tokens' in info || 'max_input_length' in info)) {
    return { runtime: 'tgi', version: info.version ? String(info.version) : '' };
  }
  const sg = okJson(r['/get_model_info']);
  if (isObj(sg) && 'model_path' in sg) return { runtime: 'sglang', version: String(okJson(r['/get_server_info'])?.version || '') };
  const props = okJson(r['/props']);
  if (isObj(props) && (isObj(props.default_generation_settings) || 'total_slots' in props)) {
    return { runtime: 'llamacpp', version: String(props.build_info || '') };
  }
  // llama.cpp answers 503 {"error":{"message":"Loading model"}} until its model is in memory.
  const health = r['/health'];
  if (health?.status === 503 && /loading model/i.test(health.text || '')) return { runtime: 'llamacpp', loading: true };
  if (r['/health/liveliness']?.status === 200 && /alive/i.test(r['/health/liveliness'].text || '')) return { runtime: 'litellm', needsKey: r['/v1/models']?.status === 401 };
  const models = okJson(r['/v1/models']);
  const hasModels = Array.isArray(models?.data);
  if (hasModels && r['/readyz']?.status === 200) return { runtime: 'localai', version: String(okJson(r['/version'])?.version || '') };
  if (hasModels && (models.data.some((m) => m?.max_model_len) || models.data.some((m) => m?.owned_by === 'vllm'))) {
    return { runtime: 'vllm', version: String(okJson(r['/version'])?.version || '') };
  }
  if (hasModels && PORT_HINT[port]) return { runtime: PORT_HINT[port], likely: true };
  if (hasModels) return { runtime: 'openai' };
  if ([401, 403].includes(r['/v1/models']?.status)) return { runtime: 'openai', needsKey: true };
  return null;
}

const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);

function baseModel(id, extra = {}) {
  const kind = extra.kind || guessModelKind(id, extra.family || '');
  return { id: String(id), ...extra, label: String(extra.label || id), kind };
}

// Per runtime: the models with their metadata. `get(path)` is the probe
// result; `call(path, opts)` makes another request inside the scan budget.
async function modelsFor(runtime, r, call) {
  const v1 = listOf(okJson(r['/v1/models']));
  switch (runtime) {
    case 'violet': {
      const hub = okJson(r['/api/hub/models']);
      return (hub.models || [])
        .filter((m) => m?.ready && VIOLET_MODELS.some(([id]) => id === m.id))
        .map((m) => {
          const [, label, ctx] = VIOLET_MODELS.find(([id]) => id === m.id);
          return baseModel(m.id, { label: m.short || m.name || label, ownedBy: 'VIOLET', contextWindow: ctx, maxContext: ctx, loaded: hub.active === m.id, tools: true, kind: 'chat' });
        });
    }
    case 'ollama': {
      const tags = okJson(r['/api/tags'])?.models || [];
      const [ps] = await Promise.all([call('/api/ps')]);
      const running = new Map((okJson(ps)?.models || []).map((m) => [m.name || m.model, m]));
      const list = tags.slice(0, 40);
      const shows = await Promise.all(list.map((m) => call('/api/show', { method: 'POST', body: { model: m.name || m.model } })));
      return list.map((m, i) => {
        const id = m.name || m.model;
        const show = okJson(shows[i]) || {};
        const info = show.model_info || {};
        const ctxKey = Object.keys(info).find((k) => k.endsWith('.context_length'));
        const maxContext = num(info[ctxKey]);
        const caps = Array.isArray(show.capabilities) ? show.capabilities : null;
        const family = m.details?.family || '';
        let kind = guessModelKind(id, family);
        if (caps) kind = caps.includes('embedding') && !caps.includes('completion') ? 'embedding' : caps.includes('completion') ? 'chat' : kind;
        const run = running.get(id);
        const loadedCtx = num(run?.context_length);
        return baseModel(id, {
          kind,
          family,
          sizeBytes: num(m.size),
          params: m.details?.parameter_size || '',
          quant: m.details?.quantization_level || '',
          maxContext,
          contextWindow: loadedCtx || ollamaContextFor(maxContext),
          loaded: Boolean(run),
          ...(caps ? { vision: caps.includes('vision'), tools: caps.includes('tools'), thinking: caps.includes('thinking') } : {}),
        });
      });
    }
    case 'lmstudio': {
      return listOf(okJson(r['/api/v0/models'])).map((m) => {
        const maxContext = num(m.max_context_length);
        const loadedCtx = num(m.loaded_context_length);
        return baseModel(m.id, {
          kind: m.type === 'embeddings' ? 'embedding' : 'chat',
          vision: m.type === 'vlm',
          ...(Array.isArray(m.capabilities) ? { tools: m.capabilities.includes('tool_use') } : {}),
          family: m.arch || '',
          publisher: m.publisher || '',
          quant: m.quantization || '',
          loaded: m.state === 'loaded',
          maxContext,
          // Not loaded yet: LM Studio loads it with its default context.
          contextWindow: loadedCtx || (maxContext ? Math.min(maxContext, 8192) : 0),
        });
      });
    }
    case 'vllm':
    case 'sglang': {
      const sg = runtime === 'sglang' ? okJson(r['/get_model_info']) : null;
      const srv = runtime === 'sglang' ? okJson(r['/get_server_info']) : null;
      return v1.map((m) =>
        baseModel(m.id, {
          ...(sg && sg.is_generation === false ? { kind: 'embedding' } : {}),
          maxContext: num(m.max_model_len) || num(srv?.context_length),
          contextWindow: num(m.max_model_len) || num(srv?.context_length),
          loaded: true,
        }),
      );
    }
    case 'llamacpp': {
      const props = okJson(r['/props']) || {};
      const slots = num(props.total_slots) || 1;
      const nCtx = num(props.default_generation_settings?.n_ctx) || num(props.n_ctx);
      const vision = Boolean(props.modalities?.vision);
      const ids = v1.length ? v1 : props.model_path ? [{ id: String(props.model_path).split('/').pop() }] : [];
      return ids.map((m) =>
        baseModel(m.id, {
          // n_ctx is per slot in recent builds; older ones report the total.
          contextWindow: nCtx ? (props.default_generation_settings ? nCtx : Math.floor(nCtx / slots)) : 0,
          maxContext: num(m.meta?.n_ctx_train),
          sizeBytes: num(m.meta?.size),
          params: m.meta?.n_params ? `${(m.meta.n_params / 1e9).toFixed(1)}B` : '',
          loaded: true,
          vision,
        }),
      );
    }
    case 'tgi': {
      const info = okJson(r['/info']) || {};
      const ctx = num(info.max_total_tokens) || num(info.max_input_tokens) || num(info.max_input_length);
      const ids = v1.length ? v1 : [{ id: info.model_id }];
      return ids.map((m) => baseModel(m.id, { contextWindow: ctx, maxContext: ctx, loaded: true, family: info.model_pipeline_tag || '' }));
    }
    case 'koboldcpp': {
      const ctx = num(okJson(await call('/api/extra/true_max_context_length'))?.value);
      const ids = v1.length ? v1 : [{ id: okJson(await call('/api/v1/model'))?.result || 'koboldcpp' }];
      return ids.map((m) => baseModel(m.id, { contextWindow: ctx, maxContext: ctx, loaded: true }));
    }
    case 'litellm': {
      const info = listOf(okJson(await call('/v1/model/info')));
      const meta = new Map(info.map((m) => [m.model_name, m.model_info || {}]));
      return v1.map((m) => {
        const mi = meta.get(m.id) || {};
        const mode = String(mi.mode || '');
        return baseModel(m.id, {
          ...(mode ? { kind: mode === 'embedding' ? 'embedding' : mode === 'rerank' ? 'rerank' : 'chat' } : {}),
          contextWindow: num(mi.max_input_tokens) || num(mi.max_tokens),
          maxOutput: num(mi.max_output_tokens),
          ...(mi.supports_vision !== undefined ? { vision: Boolean(mi.supports_vision) } : {}),
          ...(mi.supports_function_calling !== undefined ? { tools: Boolean(mi.supports_function_calling) } : {}),
        });
      });
    }
    default:
      return v1.map((m) =>
        baseModel(m.id, {
          contextWindow: num(m.context_length) || num(m.max_model_len) || num(m.meta?.n_ctx) || 0,
          maxContext: num(m.meta?.n_ctx_train) || num(m.context_length) || 0,
        }),
      );
  }
}

/** Compact per-model metadata to store on a connection (contextWindow feeds history budgeting). */
export function metaForStorage(models = []) {
  const out = {};
  for (const m of models.slice(0, 200)) {
    if (!m?.id) continue;
    const e = { kind: m.kind || 'chat' };
    for (const k of ['contextWindow', 'maxContext', 'maxOutput', 'sizeBytes']) if (num(m[k])) e[k] = num(m[k]);
    for (const k of ['params', 'quant', 'family']) if (m[k]) e[k] = String(m[k]).slice(0, 40);
    for (const k of ['loaded', 'vision', 'tools', 'thinking']) if (typeof m[k] === 'boolean') e[k] = m[k];
    out[String(m.id).slice(0, 200)] = e;
  }
  return out;
}

/** Validate metadata coming back from the client before it is stored. */
export function sanitizeModelMeta(raw) {
  if (!isObj(raw)) return undefined;
  return metaForStorage(Object.entries(raw).map(([id, m]) => ({ ...(isObj(m) ? m : {}), id })));
}

const sizeLabel = (b) => (b ? (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.round(b / 1e6)} MB`) : '');
const ctxLabel = (n) => (n ? (n >= 1024 ? `${Math.round(n / 1024)}k ctx` : `${n} ctx`) : '');

/** "llama3.2:3b · 3.2B Q4_K_M · 2.0 GB · 16k ctx" */
export function modelDescription(m) {
  return [m.params && m.quant ? `${m.params} ${m.quant}` : m.params || m.quant, sizeLabel(m.sizeBytes), ctxLabel(m.contextWindow), m.loaded ? 'loaded' : '']
    .filter(Boolean)
    .join(' · ');
}

/**
 * Fingerprint one host:port. Returns a runtime record or null.
 * `probeHost` is the address actually contacted (resolved), `host` the name
 * shown and saved.
 */
export async function fingerprint({ host, port, probeHost = host, source = '' }, { timeoutMs = 1200, deadline = Date.now() + 2500, fetchImpl, light = false } = {}) {
  const origin = `http://${probeHost.includes(':') ? `[${probeHost}]` : probeHost}:${port}`;
  const shownOrigin = `http://${host.includes(':') ? `[${host}]` : host}:${port}`;
  const left = () => Math.max(150, Math.min(timeoutMs, deadline - Date.now()));
  const results = await Promise.all(PROBES.map((p) => httpJson(origin + p, { timeoutMs: left(), fetchImpl })));
  const r = Object.fromEntries(PROBES.map((p, i) => [p, results[i]]));
  const id = identifyRuntime(r, port);
  if (!id) return null;
  // light: identify and list models only (health checks), no per-model requests.
  const call = light ? async () => null : (path, opts = {}) => httpJson(origin + path, { ...opts, timeoutMs: left(), fetchImpl });
  let models = [];
  try {
    models = id.needsKey ? [] : await modelsFor(id.runtime, r, call);
  } catch {
    models = [];
  }
  const spec = RUNTIMES[id.runtime];
  const isViolet = id.runtime === 'violet';
  const baseUrl = isViolet ? VIOLET_URL : `${shownOrigin}/v1`;
  const chat = models.filter((m) => m.kind === 'chat');
  for (const m of models) m.description = modelDescription(m);
  return {
    id: `${host}:${port}`,
    host,
    port,
    source,
    runtime: id.runtime,
    label: `${spec.label}${id.likely ? ' (likely)' : ''}`,
    version: id.version || '',
    provider: spec.provider,
    baseUrl,
    status: id.loading ? 'loading' : id.needsKey ? 'needs_key' : 'online',
    // VIOLET's model switching only works at its fixed address.
    addable: !isViolet || baseUrl === `${shownOrigin}/v1`,
    models: chat,
    otherModels: models.filter((m) => m.kind !== 'chat'),
    modelMeta: metaForStorage(models),
  };
}

// ---------------------------------------------------------------- scan

let cache = null; // { key, at, result }
let inflight = null;

/**
 * Scan for local runtimes. Options:
 *   extraHosts  the owner's own host / host:port entries
 *   targets     explicit [{host, port}] (tests; replaces the default list)
 *   totalMs     whole-scan budget (default VIRELIA_LOCAL_SCAN_MS or 2800)
 *   cacheMs     reuse a recent result (default 20 s); force: true rescans
 */
export async function scanLocal({ extraHosts = [], targets, totalMs = envInt('VIRELIA_LOCAL_SCAN_MS', 2800), cacheMs = 20_000, force = false, fetchImpl, lookupImpl } = {}) {
  if (process.env.VIRELIA_HOSTED === '1') throw Object.assign(new Error('Local model discovery is turned off on this hosted server.'), { status: 403, errorKind: 'hosted_disabled' });
  const key = JSON.stringify({ extraHosts, targets: targets || null });
  if (!force && cache && cache.key === key && Date.now() - cache.at < cacheMs) return { ...cache.result, cached: true };
  if (inflight?.key === key) return inflight.promise;
  const promise = (async () => {
    const t0 = Date.now();
    const deadline = t0 + totalMs;
    const list = targets || candidateTargets({ extraHosts });
    const errors = [];
    // Resolve every host once; anything that isn't loopback/private is skipped.
    const hosts = [...new Set(list.map((c) => c.host))];
    const resolved = new Map(
      await Promise.all(hosts.map(async (h) => [h, await Promise.race([resolvePrivate(h, { lookupImpl }), new Promise((r) => setTimeout(() => r({ ok: false, error: `${h}: name lookup timed out` }), 800).unref?.())])])),
    );
    for (const [h, v] of resolved) if (!v.ok && list.some((c) => c.host === h && c.source === 'added')) errors.push({ host: h, error: v.error });
    const reachable = list.filter((c) => resolved.get(c.host)?.ok);
    const tcpMs = (c) => (resolved.get(c.host).address.startsWith('127.') || resolved.get(c.host).address === '::1' ? 300 : 700);
    const open = (
      await Promise.all(reachable.map(async (c) => ((await tcpOpen(resolved.get(c.host).address, c.port, tcpMs(c))) ? c : null)))
    ).filter(Boolean);
    const found = (
      await Promise.all(
        open.map((c) => fingerprint({ ...c, probeHost: resolved.get(c.host).address }, { deadline, fetchImpl }).catch(() => null)),
      )
    ).filter(Boolean);
    const groups = new Map();
    for (const rt of found) {
      if (!groups.has(rt.host)) groups.set(rt.host, { host: rt.host, source: rt.source, runtimes: [] });
      groups.get(rt.host).runtimes.push(rt);
    }
    return { ok: true, scannedAt: new Date().toISOString(), ms: Date.now() - t0, probed: reachable.length, open: open.length, hosts: [...groups.values()], runtimes: found, errors };
  })();
  inflight = { key, promise };
  try {
    const result = await promise;
    cache = { key, at: Date.now(), result };
    return result;
  } finally {
    inflight = null;
  }
}

export function clearScanCache() {
  cache = null;
}

/**
 * Health of one saved local connection: online | loading | offline, plus the
 * model list (with metadata) when it answered. Cheap: one fingerprint.
 */
export async function checkLocalRuntime(baseUrl, { timeoutMs = 2500, fetchImpl, lookupImpl, light = false } = {}) {
  // Hosted mode never probes private addresses (see hosted.mjs).
  if (process.env.VIRELIA_HOSTED === '1') return { status: 'offline', error: 'Local models are turned off on this hosted server.', checkedAt: new Date().toISOString() };
  let u;
  try {
    u = new URL(String(baseUrl || ''));
  } catch {
    return { status: 'offline', error: 'Invalid base URL', checkedAt: new Date().toISOString() };
  }
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
  const res = await resolvePrivate(host, { lookupImpl });
  if (!res.ok) return { status: 'offline', error: res.error, checkedAt: new Date().toISOString() };
  if (!(await tcpOpen(res.address, port, 800))) return { status: 'offline', error: `Nothing is listening on ${host}:${port}`, checkedAt: new Date().toISOString() };
  const rt = await fingerprint({ host, port, probeHost: res.address }, { timeoutMs: Math.min(timeoutMs, 1500), deadline: Date.now() + timeoutMs, fetchImpl, light }).catch(() => null);
  if (!rt) return { status: 'offline', error: `${host}:${port} answered, but not like a model server`, checkedAt: new Date().toISOString() };
  return { status: rt.status, runtime: rt.runtime, label: rt.label, version: rt.version, models: rt.models, otherModels: rt.otherModels, modelMeta: light ? null : rt.modelMeta, checkedAt: new Date().toISOString() };
}

const ollamaMetaCache = new Map(); // `${root}|${model}` -> { at, meta }
/**
 * Context window and capabilities of one Ollama model (POST /api/show),
 * for a connection saved before discovery knew it. Cached for 10 minutes.
 */
export async function ollamaModelMeta(root, model, { timeoutMs = 2000, fetchImpl } = {}) {
  const key = `${root}|${model}`;
  const hit = ollamaMetaCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.meta;
  const show = okJson(await httpJson(`${root}/api/show`, { method: 'POST', body: { model }, timeoutMs, fetchImpl }));
  let meta = null;
  if (show) {
    const info = show.model_info || {};
    const ctxKey = Object.keys(info).find((k) => k.endsWith('.context_length'));
    const caps = Array.isArray(show.capabilities) ? show.capabilities : [];
    const maxContext = num(info[ctxKey]);
    meta = { kind: caps.includes('embedding') && !caps.includes('completion') ? 'embedding' : 'chat', maxContext, contextWindow: ollamaContextFor(maxContext), thinking: caps.includes('thinking'), tools: caps.includes('tools'), vision: caps.includes('vision') };
  }
  ollamaMetaCache.set(key, { at: Date.now(), meta });
  return meta;
}
