import { setTimeout as delay } from 'node:timers/promises';

export const VIOLET_URL = 'http://127.0.0.1:8080/v1';
export const VIOLET_MODELS = [
  ['deepseek-v41-turbo', 'DeepSeek V4.1 Turbo', 1048576],
  ['deepseek-v41', 'DeepSeek V4.1', 1048576],
  ['inkling-2-mini', 'Inkling 2 Mini', 500000],
  ['qwen4-35b', 'Qwen4 35B', 500000],
];
export function violetConnections() {
  return VIOLET_MODELS.map(([model, label]) => ({
    id: 'violet-' + model, label, model, baseUrl: VIOLET_URL, provider: 'violet',
    enabled: true, category: 'local', kind: 'openai_compat', apiKey: '',
    role: model.startsWith('qwen') ? 'coding' : 'general', createdAt: new Date().toISOString(),
  }));
}
async function hub(path, signal, body) {
  const timeout = AbortSignal.timeout(5000);
  const res = await fetch(new URL('/api/hub/' + path, VIOLET_URL), {
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout, redirect: 'error',
    ...(body ? { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) throw Error('Model service returned HTTP ' + res.status);
  return res.json();
}
export async function violetCatalog(signal) {
  const state = await hub('models', signal);
  if (!Array.isArray(state.models) || !('switching' in state)) throw Error('Model service unavailable');
  return state.models.filter(m => m.ready && VIOLET_MODELS.some(([id]) => id === m.id))
    .map(m => ({id:m.id, label:m.short || m.name, ownedBy:'VIOLET'}));
}
let busy = false;
export async function withViolet(conn, signal, run) {
  if (busy) throw Error('The local model is busy. Wait for the current reply to finish.');
  if (conn.baseUrl !== VIOLET_URL || !VIOLET_MODELS.some(([id]) => conn.model === id))
    throw Error('Choose a listed model profile on the local hub.');
  busy = true;
  try {
    let state = await hub('models', signal);
    if (!state.models.some(m => m.ready && m.id === conn.model)) throw Error('Local profile unavailable');
    if (!state.switching && state.active !== conn.model) {
      if (state.busy !== false) throw Error('The local model is busy or needs the model-switch guard update.');
      await hub('switch', signal, {model_id:conn.model});
      state = await hub('models', signal);
    }
    const until = Date.now() + 260000;
    while (state.switching && state.target === conn.model && Date.now() < until) {
      await delay(750, undefined, {signal});
      state = await hub('models', signal);
    }
    if (state.switching || state.active !== conn.model) throw Error(state.error || 'The local model is switching models.');
    return await run();
  } finally { busy = false; }
}
