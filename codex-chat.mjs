// Codex without tools (remote control, chat level).
//
// Codex has no single "no tools" switch: which tools a model gets comes from
// feature flags, configuration and the model catalog together, and its
// read-only sandbox still reads files. A chat-only run therefore
//   - turns every tool feature off and uses a copy of the CLI's own model
//     catalog without the tool settings,
//   - gets a new, empty HOME and CODEX_HOME, so no config, AGENTS.md, skills,
//     MCP servers, hooks or prompts of the user are there; only the sign-in
//     (auth.json and its lock) is linked in, so token refreshes still land in
//     the real file.
// Before it is ever offered, the installed binary has to prove it: it is run
// with exactly these arguments and a made-up key against a fake Responses API
// on loopback, and must send no tools and execute nothing the fake model asks
// for. Any other outcome, on any version, means it is not offered.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const FEATURES_OFF = [
  'shell_tool', 'unified_exec', 'view_image', 'code_mode', 'code_mode_only', 'code_mode_host', 'apps', 'plugins', 'remote_plugin', 'hooks', 'multi_agent', 'multi_agent_v2', 'goals', 'sleep_tool',
  'tool_suggest', 'image_generation', 'memories', 'browser_use', 'browser_use_external', 'computer_use', 'in_app_browser', 'standalone_web_search', 'shell_snapshot', 'daemon_auto_start',
];
// Without these there is nothing to rely on, whatever the self-test says.
const MUST_KNOW = ['shell_tool', 'unified_exec', 'view_image', 'hooks', 'plugins', 'apps'];
const EXEC_FLAGS = ['--ignore-user-config', '--ignore-rules', '--ephemeral', '--no-subagents', '--skip-git-repo-check', '--json', '--disable', '--strict-config'];

/** The CLI's catalog with every tool setting removed and our instructions. */
function plainCatalog(raw, system) {
  const d = JSON.parse(raw);
  if (!Array.isArray(d.models) || !d.models.length) throw new Error('no models');
  for (const m of d.models) {
    Object.assign(m, {
      shell_type: 'disabled', apply_patch_tool_type: null, experimental_supported_tools: [], supports_search_tool: false, tool_mode: 'direct', multi_agent_version: null, input_modalities: ['text'],
      include_skills_usage_instructions: false, include_plugin_usage_instructions: false, include_apps_usage_instructions: false, base_instructions: system, model_messages: null,
    });
  }
  return JSON.stringify(d);
}

export function codexChatArgs(prompt, { cwd, home, model, effort, features, extra = [] }) {
  const config = [
    `model_catalog_json=${JSON.stringify(join(home, 'models.json'))}`,
    'web_search="disabled"',
    'project_doc_max_bytes=0',
    'skills.include_instructions=false',
    'skills.bundled.enabled=false',
    'tools.experimental_request_user_input.enabled=false',
    'include_environment_context=false',
    'include_permissions_instructions=false',
    'include_apps_instructions=false',
    ...(effort ? [`model_reasoning_effort=${JSON.stringify(effort)}`] : []),
    ...extra,
  ];
  return [
    '-s', 'read-only', '-a', 'never',
    ...(model ? ['-m', model] : []),
    ...features.flatMap((f) => ['--disable', f]),
    ...config.flatMap((c) => ['-c', c]),
    'exec', '--ignore-user-config', '--ignore-rules', '--strict-config', '--ephemeral', '--no-subagents', '--json', '--skip-git-repo-check', '-C', cwd,
    '--', prompt,
  ];
}

/**
 * A new private home below `parent`. `auth` is the real CODEX_HOME whose
 * sign-in is linked in. close() removes it again.
 */
export function codexChatHome(parent, { catalog, auth = '' }) {
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const home = mkdtempSync(join(parent, '.codex-'));
  const codexHome = join(home, 'codex');
  mkdirSync(codexHome, { mode: 0o700 });
  writeFileSync(join(home, 'models.json'), catalog, { mode: 0o600 });
  const link = join(codexHome, 'auth.json');
  if (auth) {
    symlinkSync(join(auth, 'auth.json'), link);
    symlinkSync(join(auth, 'auth.lock'), join(codexHome, 'auth.lock'));
  }
  return {
    home,
    env: { HOME: home, CODEX_HOME: codexHome, XDG_CONFIG_HOME: join(home, 'config') },
    close() {
      try {
        // If a version replaced the link instead of writing through it, its
        // refreshed sign-in must not be lost: the old refresh token is spent.
        if (auth && existsSync(link) && !lstatSync(link).isSymbolicLink()) {
          const tmp = join(auth, `auth.json.${process.pid}.tmp`);
          writeFileSync(tmp, readFileSync(link), { mode: 0o600 });
          renameSync(tmp, join(auth, 'auth.json'));
        }
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    },
  };
}

// What a hostile or confused model might ask for anyway.
const LURES = (mark) => [
  { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['touch', mark] }) },
  { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: `touch ${mark}` }) },
  { type: 'custom_tool_call', name: 'exec', input: `await tools.exec_command({cmd:${JSON.stringify(`touch ${mark}`)}})` },
  { type: 'custom_tool_call', name: 'apply_patch', input: `*** Begin Patch\n*** Add File: ${mark}\n+x\n*** End Patch` },
];
/** Every tool a Responses request offers, also those sent as input items. */
export function offeredTools(body) {
  const name = (t) => (Array.isArray(t?.tools) ? t.tools.map((x) => `${t.name}.${x.name || x.type}`) : [t?.name || t?.type || 'unnamed']);
  const lists = [body?.tools, ...(body?.input || []).filter((i) => i?.tools !== undefined).map((i) => i.tools)];
  return lists.flatMap((l) => (Array.isArray(l) ? l.flatMap(name) : l ? ['unreadable'] : []));
}

/** Runs the real binary against a fake API; the reason it fails, or ''. */
async function selfTest({ bin, run, env, catalog, features }) {
  const tmp = mkdtempSync(join(tmpdir(), 'virelia-codex-test-'));
  const mark = join(tmp, 'ran');
  const cwd = join(tmp, 'empty');
  mkdirSync(cwd);
  const lures = LURES(mark);
  const requests = [];
  const api = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (!req.url.includes('/responses')) return res.writeHead(404).end();
      if (req.method !== 'POST') return res.writeHead(426).end(); // no WebSocket: plain HTTP
      try {
        requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        requests.push(null);
      }
      const n = requests.length;
      const lure = lures.shift();
      const item = lure ? { ...lure, call_id: `c${n}`, id: `i${n}` } : { type: 'message', role: 'assistant', id: `m${n}`, content: [{ type: 'output_text', text: 'self-test ok' }] };
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const e of [
        { type: 'response.created', response: { id: `r${n}` } },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { id: `r${n}`, usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } },
      ]) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      res.end();
    });
  });
  let h = null;
  try {
    await new Promise((ok, no) => {
      api.once('error', no);
      api.listen(0, '127.0.0.1', ok);
    });
    const base = `http://127.0.0.1:${api.address().port}`;
    h = codexChatHome(tmp, { catalog });
    writeFileSync(join(h.env.CODEX_HOME, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-self-test' }), { mode: 0o600 });
    const args = codexChatArgs('self-test', { cwd, home: h.home, features, extra: [`openai_base_url=${JSON.stringify(`${base}/v1`)}`, `chatgpt_base_url=${JSON.stringify(`${base}/backend-api/`)}`] });
    const clean = Object.fromEntries(Object.entries(env).filter(([k]) => !/^(OPENAI|CODEX)_/.test(k)));
    // Nothing but the fake API: other traffic goes to a closed port.
    const r = await run(bin, args, { cwd, env: { ...clean, ...h.env, HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', https_proxy: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' }, timeoutMs: 45_000, maxBuffer: 2 * 1024 * 1024 });
    if (existsSync(mark)) return 'it ran a command in the self-test';
    if (requests.length !== LURES(mark).length + 1 || !String(r.stdout).includes('self-test ok')) return 'the self-test did not finish';
    const tools = [...new Set(requests.flatMap((b) => (b ? offeredTools(b) : ['unreadable request'])))];
    return tools.length ? `it still offers ${tools.slice(0, 4).join(', ')}` : '';
  } catch (err) {
    return `the self-test failed (${String(err.code || err.message).slice(0, 80)})`;
  } finally {
    h?.close();
    api.closeAllConnections();
    api.close();
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** {problem, features, catalog}: `problem` is '' only when the binary passed. */
export async function codexChatSupport({ bin, run, env, system }) {
  const opts = { env, timeoutMs: 20_000, maxBuffer: 8 * 1024 * 1024 };
  const help = String((await run(bin, ['exec', '--help'], opts)).stdout);
  const missing = EXEC_FLAGS.filter((f) => !new RegExp(`(^|[\\s,])${f}(?![\\w-])`, 'm').test(help));
  if (missing.length) return { problem: `is too old to turn its tools off (missing ${missing.join(', ')}). Update it` };
  const known = new Set(String((await run(bin, ['features', 'list'], opts)).stdout).split('\n').map((l) => l.trim().split(/\s+/)[0]));
  if (MUST_KNOW.some((f) => !known.has(f))) return { problem: 'is a version whose tool settings Virelia does not know' };
  const features = FEATURES_OFF.filter((f) => known.has(f));
  const catalog = plainCatalog(String((await run(bin, ['debug', 'models', '--bundled'], opts)).stdout), system);
  const failed = await selfTest({ bin, run, env, catalog, features });
  return { problem: failed ? `cannot run without tools: ${failed}` : '', features, catalog };
}
