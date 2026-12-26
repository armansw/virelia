import { VIOLET_URL, violetCatalog, withViolet } from './violet.mjs';
import { scoreWorkerHeadroom } from './limits.mjs';
import { assertOutboundAllowed, connAllowsPrivate, guardedLookup } from './netguard.mjs';
import { hostedRefusal, isHosted } from './hosted.mjs';
import { codexChatArgs, codexChatHome, codexChatSupport } from './codex-chat.mjs';
import {
  ProviderError,
  RETRY_DEFAULTS,
  backoffDelay,
  classifyException,
  classifyProviderError,
  estimateTokens,
  extractProviderMessage,
  isRetryable,
  parseRetryAfter,
  shouldFallback,
  sleepAbortable,
  userMessage,
} from './provider-errors.mjs';
import { HARD_KINDS, connectionHealth } from './health.mjs';
import { ensureMemberHome, isIsolatedHome, memberIsolation } from './isolation.mjs';
import { checkLocalRuntime, ollamaModelMeta, scanLocal } from './local-discovery.mjs';
import { contextWindowFor, fitHistory, maxOutputFor, historyBudget, historyDigest, historyTokens } from './context.mjs';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { accessSync, constants as fsConstants, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_CWD = process.env.AGENT_HUB_CWD || '/root';
// Hard cap on one agent run (default 2 hours) and on silence (default 30 min
// with no output at all). Long jobs keep checkpointing while they print; a
// hung CLI no longer holds memory and processes forever on a small box.
// Set either to 0 to disable that limit explicitly.
function envMs(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}
const TIMEOUT_MS = envMs('AGENT_TIMEOUT_MS', 2 * 60 * 60_000);
const IDLE_TIMEOUT_MS = envMs('AGENT_IDLE_TIMEOUT_MS', 30 * 60_000);
const MAX_BUFFER = 10 * 1024 * 1024;
// Per-stream cap for raw stdout/stderr kept in memory (the tail is kept).
const STREAM_CAP = 4 * 1024 * 1024;
const KILL_GRACE_MS = 5_000;

/** Append to a buffer and keep only its last `cap` characters. */
export function appendCapped(buf, chunk, cap = STREAM_CAP) {
  const next = buf + chunk;
  return next.length > cap ? next.slice(-cap) : next;
}

const liveGroups = new Set();
process.once('exit', () => {
  for (const pid of liveGroups) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {}
  }
});

/**
 * Kill a child spawned with `detached: true` together with everything it
 * started (its process group): SIGTERM first, SIGKILL after a grace period.
 */
export function killTree(child, graceMs = KILL_GRACE_MS) {
  if (!child || !child.pid) return;
  const send = (sig) => {
    try {
      process.kill(-child.pid, sig);
      return true;
    } catch {
      try {
        child.kill(sig);
      } catch {}
      return false;
    }
  };
  send('SIGTERM');
  const t = setTimeout(() => {
    send('SIGKILL');
    liveGroups.delete(child.pid);
  }, graceMs);
  t.unref?.();
}

function trackGroup(child) {
  if (!child?.pid) return;
  liveGroups.add(child.pid);
  child.once('close', () => {
    // The leader exited; make sure nothing it left behind keeps running.
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {}
    liveGroups.delete(child.pid);
  });
}

/**
 * execFile replacement: runs `bin args` in its own process group with a
 * timeout, output caps and abort support, and kills the whole group (not just
 * the direct child) on timeout or cancel. Resolves {stdout, stderr}; rejects
 * with an Error carrying stdout, stderr, code and killed like execFile does.
 */
export function runProcess(bin, args, { cwd, env, uid, gid, timeoutMs = 120_000, maxBuffer = 4 * 1024 * 1024, signal, graceMs = KILL_GRACE_MS } = {}) {
  // Hosted mode starts no processes at all (shell, SSH, CLIs, git); the
  // server refuses those features earlier, this is the last line.
  if (isHosted()) return Promise.reject(hostedRefusal('Running programs on this server'));
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      err.code = 'ABORT_ERR';
      return reject(err);
    }
    let child;
    try {
      child = spawn(bin, args, { cwd, env, ...idOptions({ uid, gid }), stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    } catch (err) {
      return reject(err);
    }
    trackGroup(child);
    let stdout = '';
    let stderr = '';
    let killedFor = null;
    let done = false;
    const stop = (why) => {
      if (killedFor) return;
      killedFor = why;
      killTree(child, graceMs);
    };
    child.stdout.on('data', (c) => {
      stdout += c.toString('utf8');
      if (stdout.length > maxBuffer) {
        stdout = stdout.slice(0, maxBuffer);
        stop('maxBuffer');
      }
    });
    child.stderr.on('data', (c) => {
      stderr += c.toString('utf8');
      if (stderr.length > maxBuffer) {
        stderr = stderr.slice(0, maxBuffer);
        stop('maxBuffer');
      }
    });
    const timer = timeoutMs > 0 ? setTimeout(() => stop('timeout'), timeoutMs) : null;
    const onAbort = () => stop('abort');
    signal?.addEventListener('abort', onAbort, { once: true });
    const settle = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
      } else resolve({ stdout, stderr });
    };
    child.on('error', (err) => settle(err));
    child.on('close', (code, sig) => {
      if (killedFor) {
        const msg =
          killedFor === 'timeout'
            ? `Command timed out after ${Math.round(timeoutMs / 1000)}s`
            : killedFor === 'maxBuffer'
              ? `Command output exceeded ${maxBuffer} bytes`
              : 'The operation was aborted';
        const err = new Error(msg);
        err.killed = true;
        err.signal = sig;
        err.code = killedFor === 'abort' ? 'ABORT_ERR' : killedFor === 'maxBuffer' ? 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' : 'ETIMEDOUT';
        if (killedFor === 'abort') err.name = 'AbortError';
        return settle(err);
      }
      if (code === 0) return settle(null);
      const err = new Error(`Command failed with exit code ${code}${sig ? ` (${sig})` : ''}`);
      err.code = code;
      err.signal = sig;
      settle(err);
    });
  });
}

const NATIVE_FETCH = globalThis.fetch;

/**
 * Streaming HTTP(S) POST with no undici 5-minute headersTimeout/bodyTimeout
 * (long generations are bounded by openTimedStream's limits instead).
 * Aborts when `signal` aborts (user stop or a timeout).
 * Falls back to `globalThis.fetch` when `fetch` is mocked (e.g. unit tests).
 */
// Literal-address checks always; DNS-resolved checks when the real network
// stack is in use (tests that stub fetch never resolve names).
function guardUrl(rawUrl, allowPrivate) {
  return assertOutboundAllowed(rawUrl, { allowPrivate, resolve: globalThis.fetch === NATIVE_FETCH });
}

function longStreamPost(rawUrl, { headers = {}, body = '', signal, allowPrivate = false, connectTimeoutMs = 0, label = 'Provider' } = {}) {
  if (globalThis.fetch !== NATIVE_FETCH) {
    return globalThis.fetch(rawUrl, {
      redirect: 'error',
      method: 'POST',
      headers,
      signal,
      body,
    });
  }
  return new Promise((resolve, reject) => {
    const u = new URL(rawUrl);
    const mod = u.protocol === 'https:' ? https : http;
    const abortErr = () => signal?.reason || Object.assign(new Error('Aborted'), { name: 'AbortError' });
    const req = mod.request(
      u,
      {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Length': Buffer.byteLength(body, 'utf8'),
        },
        timeout: 0,
        // Re-checks the address actually connected to (DNS rebinding).
        lookup: guardedLookup(allowPrivate),
      },
      (res) => {
        res.setTimeout(0);
        const status = res.statusCode || 0;
        const ok = status >= 200 && status < 300;
        resolve({
          ok,
          status,
          headers: { get: (name) => res.headers[String(name).toLowerCase()] ?? null },
          async text() {
            const chunks = [];
            for await (const chunk of res) chunks.push(chunk);
            return Buffer.concat(chunks).toString('utf8');
          },
          body: {
            getReader() {
              const iter = res[Symbol.asyncIterator]();
              return {
                async read() {
                  if (signal?.aborted) throw abortErr();
                  try {
                    const { value, done } = await iter.next();
                    return done ? { done: true, value: undefined } : { done: false, value };
                  } catch (err) {
                    if (signal?.aborted) throw abortErr();
                    throw err;
                  }
                },
                async cancel() {
                  res.destroy();
                },
              };
            },
          },
        });
      },
    );
    req.setTimeout(0);
    if (connectTimeoutMs) {
      // Bounded TCP/TLS connect; the first-byte and idle limits are applied by
      // the caller (openTimedStream) for both this and the fetch path.
      req.once('socket', (sock) => {
        if (!sock.connecting) return;
        const t = setTimeout(() => {
          req.destroy(new ProviderError('timeout', `${label}: could not connect within ${Math.round(connectTimeoutMs / 1000)} s`, { phase: 'connect' }));
        }, connectTimeoutMs);
        sock.once('connect', () => clearTimeout(t));
        req.once('close', () => clearTimeout(t));
      });
    }
    const onAbort = () => {
      req.destroy(abortErr());
    };
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
      req.on('close', () => signal.removeEventListener('abort', onAbort));
    }
    req.on('error', (err) => reject(signal?.aborted ? abortErr() : err));
    req.end(body);
  });
}
const EXTRA_PATHS = [
  ...(process.env.VIRELIA_VIOLET === '1' ? ['/usr/lib/chatgpt/resources'] : []),
  '/root/.npm-global/bin',
  '/root/.local/bin',
  '/root/.grok/bin',
  `${process.env.HOME || ''}/.npm-global/bin`,
  `${process.env.HOME || ''}/.local/bin`,
  `${process.env.HOME || ''}/.grok/bin`,
].filter(Boolean);
// Agents and model-driven commands get an explicit environment allowlist, never
// the hub's own process.env (bot token, vault secrets, bridge tokens, ...).
const BASE_ENV_KEYS = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LANGUAGE', 'TERM', 'COLORTERM', 'TZ', 'TMPDIR',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
];
// Only for the owner's own CLI runs (the owner's provider credentials and
// desktop session), never for members.
const OWNER_ENV_KEYS = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'XAI_API_KEY',
  'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS',
  'DISPLAY', 'WAYLAND_DISPLAY',
];
const OWNER_ENV_PREFIXES = ['CLAUDE_CODE_', 'CODEX_', 'GROK_'];

export function buildAgentEnv(source = process.env, { owner = true } = {}) {
  const env = {};
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined) continue;
    const allowed =
      BASE_ENV_KEYS.includes(k) ||
      k.startsWith('LC_') ||
      (owner && (OWNER_ENV_KEYS.includes(k) || OWNER_ENV_PREFIXES.some((p) => k.startsWith(p))));
    if (allowed) env[k] = v;
  }
  env.PATH = [...EXTRA_PATHS, source.PATH || ''].filter(Boolean).join(':');
  return env;
}

export const AGENT_ENV = buildAgentEnv(process.env, { owner: true });

export const MODEL_TIERS = {
  grok: {
    fast: { model: 'grok-4.7-build-fast', effort: 'low' },
    balanced: { model: 'grok-4.7-build-fast', effort: 'medium' },
    deep: { model: 'grok-4.7', effort: 'high' },
  },
  codex: {
    fast: { model: 'gpt-6-luna', effort: 'low' },
    balanced: { model: 'gpt-6.2-sol', effort: 'medium' },
    deep: { model: 'gpt-6.3-astra', effort: 'high' },
  },
  claude: {
    fast: { model: 'haiku', effort: 'low' },
    balanced: { model: 'sonnet', effort: 'medium' },
    deep: { model: 'opus', effort: 'high' },
  },
};

export const SUBSCRIPTION_MODELS = {
  claude: [
    { id: 'sonnet', label: 'Claude Sonnet (Default)' },
    { id: 'opus', label: 'Claude Opus (Deep)' },
    { id: 'haiku', label: 'Claude Haiku (Fast)' },
    { id: 'claude-sonnet-4-5', label: 'claude-sonnet-4-5' },
    { id: 'claude-opus-4-5', label: 'claude-opus-4-5' },
  ],
  codex: [
    { id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra (Deep)' },
    { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol (Balanced)' },
    { id: 'gpt-6-luna', label: 'GPT-6 Luna (Fast)' },
    { id: 'o4-mini', label: 'o4-mini' },
    { id: 'codex-mini-latest', label: 'codex-mini-latest' },
  ],
  grok: [
    { id: 'grok-4.7', label: 'Grok 4.7 (Deep)' },
    { id: 'grok-4.7-build-fast', label: 'Grok 4.7 Build Fast' },
    { id: 'grok-3', label: 'grok-3' },
  ],
  antigravity: [
    { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
    { id: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon (Medium)' },
    { id: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low)' },
    { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
    { id: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium)' },
  ],
};

if (process.env.VIRELIA_VIOLET === '1') {
  for (const cli of ['codex','grok'])
    for (const spec of Object.values(MODEL_TIERS[cli])) spec.model = 'CLI default';
}

export function resolveTierModel(cliAgent, tier = 'balanced', budgetProfile = 'eco') {
  const table = MODEL_TIERS[cliAgent];
  if (!table) return { model: null, effort: null, tier };
  let effectiveTier = tier;
  if (budgetProfile === 'always_fast') effectiveTier = 'fast';
  else if (budgetProfile === 'balanced' && effectiveTier === 'fast') effectiveTier = 'balanced';
  else if (budgetProfile === 'deep') effectiveTier = 'deep';
  const spec = table[effectiveTier] || table.balanced;
  return { ...spec, tier: effectiveTier };
}

export function classifyTaskComplexity(goal, { budgetProfile = 'eco', skipPlannerEnabled = true } = {}) {
  const text = String(goal || '').trim();
  const lower = text.toLowerCase();
  const len = text.length;

  const isMedia = /\b(generate|create|draw|render|make|edit)\b[\s\S]{0,40}\b(photo|image|picture|poster|cover|illustration|video|clip|animation)\b/.test(lower);
  const isDeep =
    /\b(architect|architecture|security audit|vulnerabilit|penetration|race condition|deadlock|refactor entire|full refactor|migration plan|root cause|bottleneck|deep dive|thorough audit|production outage|distributed system|cryptograph|zero-downtime|from scratch)\b/.test(lower) ||
    /\b(use deep|deep mode|think hard|maximum effort|thoroughly audit)\b/.test(lower) ||
    (len > 650 && /\b(backend|frontend|database|api|security|deploy|architecture)\b/.test(lower));

  const isCode = /\b(file|repo|git|commit|fix|bug|refactor|test|npm|node|cargo|python|deploy|systemd|script|code|css|html|typescript|ts|js|sql|docker|nginx|caddy|api|endpoint|component|function|class|diff|branch)\b/.test(lower);
  const isResearch = /\b(research|news|twitter|x\.com|market|price|compare|trends|latest|competitor|valuation|search|web|online|who is|what is|why does)\b/.test(lower);
  const isOps = /\b(disk|ram|memory|cpu|uptime|status|logs|journalctl|df -h|free -m|ps aux|service|port|health)\b/.test(lower);
  const isMultiPart =
    (isResearch && isCode) ||
    /\b(and also|then implement|then build|then fix|step by step plan and|research .* and (build|implement|code|fix))\b/.test(lower);

  let tier = 'balanced';
  let domain = 'general';
  let skipPlanner = false;
  let reason = 'Standard task -> balanced tier';

  if (isMedia && !isCode) {
    tier = 'fast';
    domain = 'media';
    skipPlanner = skipPlannerEnabled;
    reason = 'Media generation -> fast tier (no planner needed)';
  } else if (isDeep) {
    tier = 'deep';
    domain = isMultiPart ? 'multi' : isCode ? 'code' : isResearch ? 'research' : 'general';
    skipPlanner = skipPlannerEnabled && !isMultiPart && (isCode || isResearch);
    reason = 'Complex architecture/audit -> escalated to deep tier';
  } else if (isMultiPart) {
    tier = 'balanced';
    domain = 'multi';
    skipPlanner = false;
    reason = 'Multi-domain request -> fast planner + balanced workers';
  } else if (isOps && len < 180) {
    tier = 'fast';
    domain = 'ops';
    skipPlanner = skipPlannerEnabled;
    reason = 'Quick server/status check -> fast tier (0-token route)';
  } else if (len < 130 && !isCode && !/\b(analyze|design|plan|write a full|build)\b/.test(lower)) {
    tier = 'fast';
    domain = isResearch ? 'research' : 'general';
    skipPlanner = skipPlannerEnabled;
    reason = 'Short/simple prompt -> fast tier (0-token route)';
  } else if (isCode && !isResearch) {
    tier = len < 110 && /\b(rename|typo|format|status|diff|lint|check)\b/.test(lower) ? 'fast' : 'balanced';
    domain = 'code';
    skipPlanner = skipPlannerEnabled;
    reason = `Focused coding task -> ${tier} tier (0-token route)`;
  } else if (isResearch && !isCode) {
    tier = len < 140 ? 'fast' : 'balanced';
    domain = 'research';
    skipPlanner = skipPlannerEnabled;
    reason = `Focused research task -> ${tier} tier (0-token route)`;
  } else {
    tier = len < 180 ? 'fast' : 'balanced';
    domain = 'general';
    skipPlanner = skipPlannerEnabled && len < 260;
    reason = `General request -> ${tier} tier`;
  }

  if (budgetProfile === 'always_fast') {
    tier = 'fast';
    reason = 'Budget profile: Always Fast';
  } else if (budgetProfile === 'balanced' && tier === 'fast') {
    tier = 'balanced';
  } else if (budgetProfile === 'deep') {
    tier = 'deep';
    reason = 'Budget profile: Deep';
  }

  return { tier, domain, skipPlanner, reason };
}

/**
 * Provider messages for stored history, fitted to `budgetTokens` (see
 * context.mjs: a session summary first when there is one, recent turns
 * verbatim, older turns folded into a digest that names them, nothing
 * dropped silently). Kept under this name for older callers.
 */
export function compactApiHistory(history = [], { budgetTokens = Infinity } = {}) {
  return fitHistory(history, budgetTokens).messages.map(({ role, content }) => ({ role, content }));
}

export function compressHandoff(text, maxChars = 4200) {
  const s = String(text || '').trim();
  if (s.length <= maxChars) return s;
  const head = Math.floor(maxChars * 0.65);
  const tail = maxChars - head - 40;
  return `${s.slice(0, head)}\n\n[...middle trimmed for token efficiency...]\n\n${s.slice(-tail)}`;
}

const CHAT_ONLY_SYSTEM =
  'You are a helpful assistant in a chat. You have no tools here: you cannot read or change files, run commands or browse. ' +
  'If asked to do such a thing, say it needs to be done at the computer.';
const RUNNERS = {
  claude: {
    bin: process.env.CLAUDE_BIN || 'claude',
    args: (prompt, _cwd, { sessionId, readOnly, model, effort, dangerFullAccess } = {}) => [
      ...(model ? ['--model', model] : []),
      ...(effort ? ['--effort', effort] : []),
      ...(sessionId ? ['-r', sessionId] : []),
      ...(readOnly
        ? ['--permission-mode', 'plan']
        : dangerFullAccess
          ? ['--dangerously-skip-permissions']
          : ['--permission-mode', 'acceptEdits']),
      '-p',
      prompt,
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
    ],
    parser: 'claude',
    // A turn with no way to reach this computer (remote control's chat level).
    // `--tools ""` alone is not enough: Claude Code still expands @file
    // mentions typed in the prompt and runs the user's hooks. --restricted and
    // --safe-mode stop both, and leave subscription sign-in working (--bare
    // would not). tests/remote-cli.test.mjs runs the real CLI against a fake API.
    chatFlags: ['--restricted', '--safe-mode', '--tools', '--strict-mcp-config', '--setting-sources', '--disable-slash-commands', '--no-chrome', '--permission-mode', '--system-prompt'],
    chatArgs: (prompt, { sessionId, model, effort } = {}) => [
      ...(model ? ['--model', model] : []),
      ...(effort ? ['--effort', effort] : []),
      ...(sessionId ? ['-r', sessionId] : []),
      '--restricted',
      '--safe-mode',
      '--tools',
      '',
      '--strict-mcp-config',
      '--setting-sources',
      '',
      '--disable-slash-commands',
      '--no-chrome',
      '--permission-mode',
      'dontAsk',
      '--system-prompt',
      CHAT_ONLY_SYSTEM,
      '-p',
      prompt,
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
    ],
  },
  codex: {
    bin: process.env.CODEX_BIN || 'codex',
    args: (prompt, cwd, { sessionId, readOnly, model, effort, dangerFullAccess } = {}) => {
      const globalFlags = [
        '-s', readOnly ? 'read-only' : dangerFullAccess ? 'danger-full-access' : 'workspace-write',
        ...(model ? ['-m', model] : []),
        ...(effort ? ['-c', `model_reasoning_effort=${effort}`] : []),
      ];
      return sessionId
        ? [
            ...globalFlags,
            'exec',
            'resume',
            sessionId,
            prompt,
            '--json',
            '--skip-git-repo-check',
          ]
        : [
            ...globalFlags,
            'exec',
            prompt,
            '-C',
            cwd,
            '--json',
            '--skip-git-repo-check',
          ];
    },
    parser: 'codex',
  },
  grok: {
    bin: process.env.GROK_BIN || 'grok',
    args: (prompt, cwd, { sessionId, readOnly, model, effort, dangerFullAccess } = {}) => [
      ...(model ? ['-m', model] : []),
      ...(effort ? ['--reasoning-effort', effort] : []),
      ...(sessionId ? ['-r', sessionId] : []),
      '--permission-mode',
      readOnly ? 'plan' : dangerFullAccess ? 'bypassPermissions' : 'acceptEdits',
      '-p',
      prompt,
      '--cwd',
      cwd,
      '--output-format',
      'streaming-messages-json',
      '--include-partial-messages',
    ],
    parser: 'claude',
  },
};

export function routeAutoAgent(prompt) {
  const p = prompt.toLowerCase();
  if (
    /\b(research|news|twitter|x\.com|market|price|compare|what is|who is|why does|explain|summarize)\b/.test(p) &&
    !/\b(file|repo|git|commit|fix|bug|refactor|test|npm|cargo|python|deploy|systemd|script|code)\b/.test(p)
  ) {
    return 'grok';
  }
  return 'codex';
}

function ensureAcc(acc) {
  if (!Array.isArray(acc.blocks)) acc.blocks = [];
  if (!acc.tokens) acc.tokens = { input: 0, output: 0, cached: 0 };
  if (acc.model === undefined) acc.model = null;
  if (acc._activeIdx === undefined) acc._activeIdx = -1;
  if (!Array.isArray(acc.denials)) acc.denials = [];
  return acc;
}

function formatToolResultContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => (typeof c === 'string' ? c : c?.text || (c?.type === 'image' ? '[image]' : JSON.stringify(c))))
      .join('\n');
  }
  if (content && typeof content === 'object') return JSON.stringify(content, null, 2);
  return '';
}

export function parseGrokStreamLine(line, acc) {
  ensureAcc(acc);
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return;
  }
  if (obj.session_id) acc.sessionId = obj.session_id;
  if (obj.type === 'system' && obj.model) {
    acc.model = obj.model;
    acc.trace += `[model: ${obj.model}]\n`;
  } else if (obj.type === 'stream_event' && obj.event) {
    const ev = obj.event;
    if (ev.type === 'content_block_start' && ev.content_block) {
      const b = ev.content_block;
      if (b.type === 'thinking') {
        acc.trace += '\n[thinking]\n';
        acc.blocks.push({ type: 'thinking', text: '', status: 'running', startedAt: Date.now(), durationMs: 0 });
        acc._activeIdx = acc.blocks.length - 1;
      } else if (b.type === 'tool_use') {
        acc.trace += `\n[tool: ${b.name}] `;
        acc.blocks.push({
          type: 'tool',
          id: b.id || `tool-${acc.blocks.length}`,
          name: b.name || 'tool',
          inputJson: '',
          input: b.input && Object.keys(b.input).length ? b.input : null,
          output: '',
          isError: false,
          status: 'running',
        });
        acc._activeIdx = acc.blocks.length - 1;
      } else if (b.type === 'text') {
        acc.trace += '\n';
        acc.blocks.push({ type: 'text', text: '' });
        acc._activeIdx = acc.blocks.length - 1;
      }
    } else if (ev.type === 'content_block_delta' && ev.delta) {
      const d = ev.delta;
      const cur = acc._activeIdx >= 0 ? acc.blocks[acc._activeIdx] : null;
      if (d.type === 'thinking_delta' && d.thinking) {
        acc.trace += d.thinking;
        if (cur?.type === 'thinking') cur.text += d.thinking;
      } else if (d.type === 'input_json_delta' && d.partial_json) {
        acc.trace += d.partial_json;
        if (cur?.type === 'tool') cur.inputJson += d.partial_json;
      } else if (d.type === 'text_delta' && d.text) {
        acc.trace += d.text;
        acc.text += d.text;
        if (cur?.type === 'text') cur.text += d.text;
      }
    } else if (ev.type === 'content_block_stop') {
      const cur = acc._activeIdx >= 0 ? acc.blocks[acc._activeIdx] : null;
      if (cur?.type === 'thinking') {
        cur.status = 'done';
        cur.durationMs = Math.max(0, Date.now() - (cur.startedAt || Date.now()));
      } else if (cur?.type === 'tool' && cur.inputJson) {
        try {
          cur.input = JSON.parse(cur.inputJson);
        } catch {
          // keep raw inputJson
        }
      }
      acc._activeIdx = -1;
    }
  } else if (obj.type === 'user' && Array.isArray(obj.message?.content)) {
    for (const part of obj.message.content) {
      if (part?.type === 'tool_result') {
        const target =
          acc.blocks.find((b) => b.type === 'tool' && b.id === part.tool_use_id) ||
          [...acc.blocks].reverse().find((b) => b.type === 'tool' && b.status === 'running');
        if (target) {
          target.output = formatToolResultContent(part.content).slice(0, 16_000);
          target.isError = Boolean(part.is_error);
          target.status = part.is_error ? 'error' : 'done';
        }
      }
    }
  } else if (obj.type === 'result') {
    if (typeof obj.result === 'string' && obj.result.trim()) acc.final = obj.result.trim();
    // Structured record from the CLI harness of tool calls it refused to run.
    if (Array.isArray(obj.permission_denials)) {
      for (const d of obj.permission_denials) {
        if (d && typeof d.tool_name === 'string') acc.denials.push({ tool: d.tool_name, input: d.tool_input || {} });
      }
    }
    const u = obj.usage || {};
    if (u.input_tokens || u.output_tokens) {
      acc.tokens = {
        input: Number(u.input_tokens || 0),
        output: Number(u.output_tokens || 0),
        cached: Number(u.cache_read_input_tokens || 0),
      };
      acc.trace += `\n[tokens: in=${acc.tokens.input}, out=${acc.tokens.output}]\n`;
    }
    for (const b of acc.blocks) {
      if (b.status === 'running') b.status = 'done';
    }
  }
}

export function parseCodexJsonLine(line, acc) {
  ensureAcc(acc);
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return;
  }
  if (!acc.model) acc.model = 'codex';
  if (obj.type === 'thread.started' && obj.thread_id) {
    acc.sessionId = obj.thread_id;
  } else if ((obj.type === 'item.started' || obj.type === 'item.completed') && obj.item) {
    const it = obj.item;
    if (it.type === 'reasoning' && it.text) {
      acc.trace += `\n[thinking]\n${it.text}\n`;
      const existing = it.id ? acc.blocks.find((b) => b.type === 'thinking' && b.id === it.id) : null;
      if (existing) {
        existing.text = it.text;
        existing.status = obj.type === 'item.completed' ? 'done' : 'running';
      } else {
        acc.blocks.push({
          type: 'thinking',
          id: it.id || `think-${acc.blocks.length}`,
          text: it.text,
          status: obj.type === 'item.completed' ? 'done' : 'running',
        });
      }
    } else if (it.type === 'command_execution') {
      const id = it.id || `cmd-${it.command || acc.blocks.length}`;
      let block = acc.blocks.find((b) => b.type === 'tool' && b.id === id);
      if (obj.type === 'item.started') {
        if (it.command) acc.trace += `\n[exec] ${it.command}\n`;
        if (!block) {
          block = {
            type: 'tool',
            id,
            name: 'bash',
            input: { command: it.command || '' },
            inputJson: '',
            output: '',
            isError: false,
            status: 'running',
          };
          acc.blocks.push(block);
        }
      } else if (obj.type === 'item.completed') {
        const out = (it.aggregated_output || '').trim();
        if (out) acc.trace += `${out.slice(0, 1200)}\n`;
        if (!block) {
          block = {
            type: 'tool',
            id,
            name: 'bash',
            input: { command: it.command || '' },
            inputJson: '',
            output: '',
            isError: false,
            status: 'done',
          };
          acc.blocks.push(block);
        }
        block.output = out.slice(0, 16_000);
        block.isError = typeof it.exit_code === 'number' && it.exit_code !== 0;
        block.status = block.isError ? 'error' : 'done';
        if (it.status === 'declined' && it.command) {
          acc.denials.push({ tool: 'bash', input: { command: it.command } });
          block.isError = true;
          block.status = 'error';
        }
      }
    } else if (it.type === 'file_change' || it.type === 'mcp_tool_call' || it.type === 'web_search') {
      const id = it.id || `${it.type}-${acc.blocks.length}`;
      let block = acc.blocks.find((b) => b.type === 'tool' && b.id === id);
      if (!block) {
        block = {
          type: 'tool',
          id,
          name: it.name || it.type,
          input: it.changes ? { changes: it.changes } : it.arguments || { query: it.query || '' },
          inputJson: '',
          output: '',
          isError: false,
          status: obj.type === 'item.completed' ? 'done' : 'running',
        };
        acc.blocks.push(block);
      } else {
        block.status = obj.type === 'item.completed' ? 'done' : 'running';
      }
      if (it.output) block.output = String(it.output).slice(0, 16_000);
    } else if (it.type === 'agent_message' && it.text) {
      acc.trace += `\n${it.text}\n`;
      acc.text = it.text;
      acc.final = it.text;
      const existing = it.id ? acc.blocks.find((b) => b.type === 'text' && b.id === it.id) : null;
      if (existing) existing.text = it.text;
      else acc.blocks.push({ type: 'text', id: it.id || `txt-${acc.blocks.length}`, text: it.text });
    } else if (it.type === 'error' && it.message) {
      acc.trace += `\n[error] ${it.message}\n`;
      acc.blocks.push({ type: 'tool', id: `err-${acc.blocks.length}`, name: 'error', input: null, output: it.message, isError: true, status: 'error' });
    }
  } else if (obj.type === 'turn.completed' && obj.usage) {
    const u = obj.usage;
    acc.tokens = {
      input: Number(u.input_tokens || 0),
      output: Number(u.output_tokens || 0),
      cached: Number(u.cached_input_tokens || 0),
    };
    acc.trace += `\n[tokens: in=${acc.tokens.input}, out=${acc.tokens.output}]\n`;
    for (const b of acc.blocks) {
      if (b.status === 'running') b.status = 'done';
    }
  }
}

const SSH_KEY_TMP_DIR = '/tmp/virelia-keys';
const REMOTE_PATH_EXPORT =
  'export PATH="$HOME/.npm-global/bin:$HOME/.grok/bin:$HOME/.local/bin:/root/.npm-global/bin:/root/.grok/bin:/root/.local/bin:/usr/local/bin:$PATH"';

export function shellQuote(s) {
  return `'${String(s ?? '').replace(/'/g, `'\\''`)}'`;
}

function createTempSshKey(privateKey) {
  if (!privateKey || !String(privateKey).trim()) return null;
  mkdirSync(SSH_KEY_TMP_DIR, { recursive: true, mode: 0o700 });
  const keyPath = join(SSH_KEY_TMP_DIR, `k_${process.pid}_${randomBytes(6).toString('hex')}`);
  writeFileSync(keyPath, `${String(privateKey).trim()}\n`, { mode: 0o600 });
  return keyPath;
}

const SSH_NAME_RE = /^[A-Za-z0-9._-]+$/;
const SSH_IPV6_RE = /^[0-9A-Fa-f:]+$/;

export function isValidSshName(value, { host = false } = {}) {
  const v = String(value || '');
  if (!v || v.startsWith('-') || v.length > 253) return false;
  return SSH_NAME_RE.test(v) || (host && v.includes(':') && SSH_IPV6_RE.test(v));
}

// `server.requireKey` is set for servers owned by members: they must bring
// their own key and may never fall back to the service user's ~/.ssh
// identities or ssh-agent.
export function assertSshTarget(server, hasKey) {
  const username = String(server.username || 'root');
  const host = String(server.host || '');
  const port = Number(server.port || 22);
  if (!isValidSshName(username)) throw new Error(`Invalid SSH username: ${JSON.stringify(username)}`);
  if (!isValidSshName(host, { host: true })) throw new Error(`Invalid SSH host: ${JSON.stringify(host)}`);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid SSH port: ${server.port}`);
  if (!hasKey && server.requireKey) {
    throw new Error('This server has no SSH key. Generate or paste a key for it in Connections → Servers.');
  }
  return { username, host, port };
}

const hasPrivateKey = (server) => Boolean(server?.privateKey && String(server.privateKey).trim());

export function buildSshArgs(server, keyPath) {
  const { username, host, port } = assertSshTarget(server, Boolean(keyPath));
  return [
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=accept-new',
    '-o',
    'ConnectTimeout=10',
    '-o',
    'ServerAliveInterval=20',
    '-p',
    String(port),
    ...(keyPath ? ['-i', keyPath, '-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none'] : []),
    '--',
    `${username}@${host}`,
  ];
}

// `cliHome` names whose process this is (see spawnOptionsForCliHome): pass the
// requesting user's cliHome for every local command, so a member's command
// runs with the member environment and, with isolation, as the member account.
export async function execOnServer(server, bashCmd, cwd = DEFAULT_CWD, { timeoutMs = 120_000, signal, cliHome } = {}) {
  if (isHosted()) throw hostedRefusal('Running commands on a server');
  const isRemote = server && server.type === 'ssh' && server.host;
  if (!isRemote) {
    const run = spawnOptionsForCliHome(cliHome);
    const fallbackCwd = run.uid !== undefined ? cliHome : DEFAULT_CWD;
    return runProcess('bash', ['-lc', bashCmd], {
      cwd: cwd && existsSync(cwd) ? cwd : fallbackCwd,
      ...run,
      timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      signal,
    });
  }
  assertSshTarget(server, hasPrivateKey(server)); // before a key file is written
  const keyPath = createTempSshKey(server.privateKey);
  try {
    const remoteScript = `${REMOTE_PATH_EXPORT}; cd ${shellQuote(cwd || server.defaultCwd || '/root')} 2>/dev/null || cd ~; ${bashCmd}`;
    return await runProcess('ssh', [...buildSshArgs(server, keyPath), remoteScript], {
      timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      signal,
    });
  } finally {
    if (keyPath) rmSync(keyPath, { force: true });
  }
}

export async function probeServer(server, { cliHome } = {}) {
  const t0 = Date.now();
  const script = [
    'echo "HOST=$(hostname 2>/dev/null || echo unknown)"',
    'echo "OS=$(uname -sr 2>/dev/null || echo unknown)"',
    'echo "MEM=$(free -h 2>/dev/null | awk \'/Mem:/{print $3\"/\"$2}\' || echo n/a)"',
    'echo "DISK=$(df -h / 2>/dev/null | awk \'NR==2{print $4\" free (\"$5\" used)\"}\' || echo n/a)"',
    'for b in grok codex claude agy git node python3 docker; do command -v $b >/dev/null 2>&1 && echo "CLI_$b=1" || echo "CLI_$b=0"; done',
  ].join('; ');
  try {
    const { stdout } = await execOnServer(server, script, server?.defaultCwd || '/root', { timeoutMs: 15_000, cliHome });
    const kv = {};
    for (const line of stdout.split('\n')) {
      const idx = line.indexOf('=');
      if (idx > 0) kv[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
    const clis = {};
    for (const b of ['grok', 'codex', 'claude', 'agy', 'git', 'node', 'python3', 'docker']) {
      clis[b] = kv[`CLI_${b}`] === '1';
    }
    return {
      ok: true,
      latencyMs: Date.now() - t0,
      hostname: kv.HOST || server?.host || 'localhost',
      os: kv.OS || '',
      mem: kv.MEM || '',
      disk: kv.DISK || '',
      clis,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - t0,
      error: (err.stderr || err.message || 'SSH connection failed').trim().slice(0, 300),
      clis: {},
    };
  }
}

export async function bootstrapServer(server, { cliHome } = {}) {
  const script = [
    'set -e',
    'echo "=== Checking Node/npm ==="',
    'if ! command -v npm >/dev/null 2>&1; then echo "npm not found on remote server. Install Node.js 20+ first."; exit 1; fi',
    'mkdir -p "$HOME/.npm-global"',
    'npm config set prefix "$HOME/.npm-global" >/dev/null 2>&1 || true',
    'if ! command -v claude >/dev/null 2>&1; then echo "Installing Claude Code CLI..."; npm install -g @anthropic-ai/claude-code --silent; fi',
    'if ! command -v codex >/dev/null 2>&1; then echo "Installing Codex CLI..."; npm install -g @openai/codex --silent; fi',
    'echo "=== Bootstrap complete ==="',
  ].join('\n');
  try {
    const { stdout, stderr } = await execOnServer(server, script, server?.defaultCwd || '/root', { timeoutMs: 180_000, cliHome });
    const probe = await probeServer(server, { cliHome });
    return { ok: true, output: [stdout, stderr].filter(Boolean).join('\n').trim(), probe };
  } catch (err) {
    return { ok: false, error: [err.stdout, err.stderr, err.message].filter(Boolean).join('\n').trim().slice(0, 1200) };
  }
}

// The owner's CLI home is /root, the desktop user's HOME or AGENT_HUB_CWD.
// Members get their own home (<hubDir>/users/<id>/home, or with isolation
// <VIRELIA_MEMBER_ROOT>/<id>/home) and a reduced environment.
export function isOwnerHome(cliHome) {
  return !cliHome || cliHome === '/root' || cliHome === process.env.HOME || cliHome === DEFAULT_CWD;
}

function memberEnv(cliHome) {
  return {
    ...buildAgentEnv(process.env, { owner: false }),
    HOME: cliHome,
    CODEX_HOME: join(cliHome, '.codex'),
    XDG_CONFIG_HOME: join(cliHome, '.config'),
  };
}

// A member's own CLI runs start in their home: the hub's working directory
// may not be readable by the member account.
function homeCwd(cliHome) {
  return isOwnerHome(cliHome) ? undefined : cliHome;
}

function idOptions({ uid, gid } = {}) {
  return uid === undefined ? {} : { uid, gid };
}

/**
 * child_process options for a process run on behalf of `cliHome`'s user:
 * the owner gets AGENT_ENV as the hub user; a member gets the reduced
 * environment and, when member isolation is on, the member account's uid/gid
 * with a home it owns (mode 0700) outside the hub's data directory.
 */
export function spawnOptionsForCliHome(cliHome, iso = memberIsolation()) {
  if (isOwnerHome(cliHome)) return { env: AGENT_ENV };
  if (isIsolatedHome(cliHome, iso)) {
    ensureMemberHome(cliHome, iso);
    return { env: { ...memberEnv(cliHome), USER: iso.user, LOGNAME: iso.user }, uid: iso.uid, gid: iso.gid };
  }
  mkdirSync(cliHome, { recursive: true });
  return { env: memberEnv(cliHome) };
}

export function envForCliHome(cliHome) {
  return spawnOptionsForCliHome(cliHome).env;
}

// Create a folder for a run. An isolated member's folder is created by the
// member account itself, so the hub never writes into a tree the member owns.
function ensureRunDir(dir, run) {
  if (existsSync(dir)) return;
  if (run.uid === undefined) {
    mkdirSync(dir, { recursive: true });
    return;
  }
  execFileSync('mkdir', ['-p', '--', dir], { env: run.env, uid: run.uid, gid: run.gid, stdio: 'ignore', timeout: 10_000 });
}

export function hasRepetitionLoop(text) {
  const s = String(text || '');
  if (s.length < 320) return false;
  const tail = s.slice(-1600).replace(/\s+/g, ' ').trim();
  if (tail.length < 260) return false;

  // Catch genuine degenerate exact or alternating loops without false-positiving
  // on code imports, JSON keys, markdown tables, or deep math.
  const win = 32;
  const counts = new Map();
  for (let i = 0; i <= tail.length - win; i += 1) {
    const chunk = tail.slice(i, i + win);
    if (/^[\s\-=_#*`|.:,;(){}\[\]]+$/.test(chunk)) continue;
    if (/^\s*(?:import |export |const |let |var |from |return |\|[^|]+\|)/.test(chunk)) continue;
    const n = (counts.get(chunk) || 0) + 1;
    if (n >= 5) return true;
    counts.set(chunk, n);
  }

  const parts = s
    .slice(-2200)
    .split(/[\n]+/)
    .map((p) => p.trim())
    .filter((p) => p.length >= 24 && !/^[\s\-=_#*`|.:,;(){}\[\]\/]+$/.test(p));
  if (parts.length >= 5) {
    const lineCounts = new Map();
    for (const p of parts.slice(-24)) {
      const n = (lineCounts.get(p) || 0) + 1;
      if (n >= 5) return true;
      lineCounts.set(p, n);
    }
  }
  return false;
}

// Turn the CLI's structured denial records into the concrete actions Virelia
// can perform once on the user's behalf. Agent prose is never consulted, so
// text in a file or web page cannot raise an elevation request.
export function extractBlockedActions(res) {
  const out = [];
  for (const d of res?.denials || []) {
    const tool = String(d.tool || '').toLowerCase();
    const input = d.input && typeof d.input === 'object' ? d.input : {};
    const path = String(input.file_path || input.path || '');
    if (['bash', 'shell', 'run_shell_command', 'run_command'].includes(tool) && typeof (input.command ?? input.cmd) === 'string') {
      const command = String(input.command ?? input.cmd).trim();
      if (command) out.push({ type: 'bash', command });
    } else if (['write', 'write_file', 'create_file'].includes(tool) && path && typeof input.content === 'string') {
      out.push({ type: 'write', path, content: input.content });
    } else if (['edit', 'edit_file', 'str_replace'].includes(tool) && path && typeof input.old_string === 'string' && typeof input.new_string === 'string') {
      out.push({ type: 'edit', path, oldString: input.old_string, newString: input.new_string, replaceAll: Boolean(input.replace_all) });
    }
  }
  return out;
}

// ---------------------------------------------------------------- chat only
// Which CLIs can run a turn with every tool off. Decided from the installed
// binary's own --help, so an older or changed CLI is not offered rather than
// run with tools (fail closed). Codex additionally has to pass a self-test
// (codex-chat.mjs). Grok Build is not offered: with every tool removed it still
// inserts files named with @path in the prompt.
const chatOnlyCache = new Map(); // binary identity -> reason ('' = supported)
/** Why this connection cannot run without tools, or '' when it can. */
export async function chatOnlyProblem(conn) {
  const label = conn?.label || 'This connection';
  if (conn?.provider === 'antigravity') return 'Antigravity can still read files in its plan mode, and has no setting to turn its tools off.';
  if (conn?.kind !== 'cli') {
    // A custom connection to the Antigravity bridge is Antigravity.
    const bridge = String(process.env.AGY_BRIDGE_PORT || 11435);
    try {
      const u = new URL(conn?.baseUrl || '');
      if (u.port === bridge && /^(127\.|localhost$|\[::1\]$)/.test(u.hostname)) return 'This connection points at the Antigravity bridge, whose tools cannot be turned off.';
    } catch {}
    return '';
  }
  const runner = RUNNERS[conn.cliAgent];
  if (conn.cliAgent === 'grok') return `${label} still reads files named with @ in a message, even with all its tools off.`;
  if (conn.cliAgent !== 'codex' && !runner?.chatFlags) return `${label} has no documented way to turn all its tools off (its read-only mode still reads files).`;
  const bin = resolveExecutable(runner.bin);
  if (!bin) return `${label} is not installed on this computer.`;
  let id;
  try {
    const st = statSync(bin);
    id = `${bin}:${st.mtimeMs}:${st.size}`;
  } catch {
    return `${label} is not installed on this computer.`;
  }
  if (conn.cliAgent === 'codex') {
    // The private home links to this file; a sign-in kept in the system
    // keyring is not visible there.
    if (!existsSync(join(codexAuthHome(), 'auth.json'))) return `${label} is not signed in with a sign-in file (${join('.codex', 'auth.json')}), which a chat without tools needs.`;
    const s = await codexChat(bin, id);
    return s.problem ? `The installed ${label} ${s.problem}.` : '';
  }
  if (!chatOnlyCache.has(id)) {
    const check = runProcess(bin, ['--help'], { env: buildAgentEnv(process.env, { owner: false }), timeoutMs: 20_000, maxBuffer: 512 * 1024 })
      .then((r) => {
        const missing = runner.chatFlags.filter((f) => !new RegExp(`(^|[\\s,])${f}(?![\\w-])`, 'm').test(String(r.stdout || '')));
        return missing.length ? `The installed ${label} is too old to turn its tools off (missing ${missing.join(', ')}). Update it.` : '';
      })
      .catch(() => {
        chatOnlyCache.delete(id); // try again next time
        return `${label} could not be checked for a tools-off mode.`;
      });
    chatOnlyCache.set(id, check);
  }
  return chatOnlyCache.get(id);
}
const codexAuthHome = () => AGENT_ENV.CODEX_HOME || join(AGENT_ENV.HOME || homedir(), '.codex');
function codexChat(bin, id) {
  if (!chatOnlyCache.has(id)) {
    const check = codexChatSupport({ bin, run: runProcess, env: buildAgentEnv(process.env, { owner: false }), system: CHAT_ONLY_SYSTEM }).catch(() => {
      chatOnlyCache.delete(id); // try again next time
      return { problem: 'could not be checked for a tools-off mode' };
    });
    chatOnlyCache.set(id, check);
  }
  return chatOnlyCache.get(id);
}
/** An existing, empty, private folder for a chat-only run. */
export const CHAT_DIRS = 'remote-chats';
function emptyRunDir(dir) {
  // It deletes what is there, so it only ever touches the hub's own chat folders.
  if (basename(dirname(dir)) !== CHAT_DIRS) throw new Error('not a chat folder');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

async function spawnAgentOnce(name, prompt, cwd, opts = {}) {
  if (!opts.chatOnly) return spawnAgent(name, prompt, cwd, opts);
  const refuse = (output) => ({ ok: false, agent: name, model: name, cwd: '', output, error: output, trace: output, blocks: [], tokens: { input: 0, output: 0, cached: 0 }, elapsedSec: '0.0', sessionId: null, denials: [] });
  // Never fall back to a run with tools.
  const problem = await chatOnlyProblem({ kind: 'cli', cliAgent: name, label: name });
  if (problem) return refuse(problem);
  if (!cwd || (opts.server && opts.server.type === 'ssh')) return refuse('A chat without tools only runs on this computer.');
  try {
    emptyRunDir(cwd);
  } catch (err) {
    return refuse(`Could not prepare an empty folder: ${err.code || 'failed'}`);
  }
  let chat = null;
  try {
    if (name === 'codex') {
      const bin = resolveExecutable(RUNNERS.codex.bin);
      const st = statSync(bin);
      const { features, catalog } = await codexChat(bin, `${bin}:${st.mtimeMs}:${st.size}`);
      if (!features) return refuse('Codex could not be prepared for a chat without tools.');
      chat = { features, home: codexChatHome(dirname(cwd), { catalog, auth: codexAuthHome() }) };
    }
    const res = await spawnAgent(name, prompt, cwd, { ...opts, chat });
    // Nothing was runnable, so there is nothing to offer an approval for.
    // Codex keeps no session of such a run: it gets the conversation each time.
    return { ...res, denials: [], ...(chat ? { sessionId: null } : {}) };
  } catch (err) {
    return refuse(`Could not start ${name}: ${err.code || 'failed'}`);
  } finally {
    chat?.home.close();
  }
}

function spawnAgent(name, prompt, cwd, { signal, onProgress, sessionId, readOnly, cliHome, model, effort, tier, server, dangerFullAccess, chatOnly, chat } = {}) {
  const runner = RUNNERS[name];
  if (!runner) return Promise.reject(new Error(`Unknown agent: ${name}`));
  if (isHosted()) {
    const output = hostedRefusal('CLI agents').message;
    return Promise.resolve({ ok: false, agent: name, model: name, cwd, output, error: output, errorKind: 'hosted_disabled', trace: output, blocks: [], tokens: { input: 0, output: 0, cached: 0 }, elapsedSec: '0.0', sessionId: null, denials: [] });
  }
  const isRemote = server && server.type === 'ssh' && server.host;
  let run = null;
  if (!isRemote) {
    try {
      run = spawnOptionsForCliHome(cliHome);
      ensureRunDir(cwd, run);
    } catch (err) {
      const output = `Could not prepare ${cwd}: ${err.message}`;
      return Promise.resolve({ ok: false, agent: name, model: name, cwd, output, trace: output, blocks: [], tokens: { input: 0, output: 0, cached: 0 }, elapsedSec: '0.0', sessionId: null, denials: [] });
    }
  }

  const resolved = !model && !effort ? resolveTierModel(name, tier || 'balanced', 'eco') : { model, effort, tier: tier || 'balanced' };
  if (resolved.model === 'CLI default') resolved.model = undefined;
  const safePrompt = prompt.startsWith('-') ? ' ' + prompt : prompt;
  const cliArgs = chat
    ? codexChatArgs(prompt, { cwd, home: chat.home.home, model: resolved.model, effort: resolved.effort, features: chat.features })
    : chatOnly
    ? runner.chatArgs(safePrompt, { sessionId, model: resolved.model, effort: resolved.effort })
    : runner.args(safePrompt, cwd, { sessionId, readOnly, model: resolved.model, effort: resolved.effort, dangerFullAccess });
  // Do not let the CLI report on a git checkout above the empty folder.
  if (chatOnly) run = { ...run, env: { ...run.env, GIT_CEILING_DIRECTORIES: dirname(cwd), ...(chat ? chat.home.env : {}) } };

  if (isRemote) {
    try {
      assertSshTarget(server, hasPrivateKey(server));
    } catch (err) {
      return Promise.reject(err);
    }
  }
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const keyPath = isRemote ? createTempSshKey(server.privateKey) : null;
    const cleanupKey = () => {
      if (keyPath) rmSync(keyPath, { force: true });
    };

    const child = isRemote
      ? spawn(
          'ssh',
          [
            ...buildSshArgs(server, keyPath),
            `${REMOTE_PATH_EXPORT}; mkdir -p ${shellQuote(cwd)} && cd ${shellQuote(cwd)} && ${runner.bin} ${cliArgs.map(shellQuote).join(' ')}`,
          ],
          // Only the local ssh client runs here; it forwards no environment.
          { stdio: ['ignore', 'pipe', 'pipe'], detached: true },
        )
      : spawn(runner.bin, cliArgs, {
          cwd,
          ...run,
          stdio: ['ignore', 'pipe', 'pipe'],
          // Own process group so cancel/timeout also stops whatever the CLI started.
          detached: true,
        });
    trackGroup(child);

    let stdout = '';
    let stderr = '';
    let combined = '';
    let lineBuf = '';
    const streamAcc = {
      trace: '',
      text: '',
      final: '',
      sessionId: sessionId || null,
      model: null,
      blocks: [],
      tokens: { input: 0, output: 0, cached: 0 },
      _activeIdx: -1,
      denials: [],
    };
    const lineParser = runner.parser === 'codex' ? parseCodexJsonLine : runner.parser === 'claude' ? parseGrokStreamLine : null;
    let settled = false;

    const snapshot = () => ({
      agent: name,
      model: streamAcc.model || name,
      sessionId: streamAcc.sessionId,
      text: streamAcc.final || streamAcc.text,
      blocks: streamAcc.blocks.map((b) => ({ ...b })),
      tokens: { ...streamAcc.tokens },
    });

    const finish = (ok, extra = '', aborted = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(idleTimer);
      cleanupKey();
      if (signal) signal.removeEventListener('abort', onAbort);
      const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
      if (lineParser) {
        if (lineBuf.trim()) lineParser(lineBuf.trim(), streamAcc);
        for (const b of streamAcc.blocks) {
          if (b.status === 'running') {
            b.status = ok || aborted ? 'done' : 'error';
            if (b.type === 'thinking' && b.startedAt && !b.durationMs) {
              b.durationMs = Math.max(0, Date.now() - b.startedAt);
            }
          }
        }
        const partial = (streamAcc.final || streamAcc.text || '').trim();
        const hasThinking = streamAcc.blocks.some((b) => b.type === 'thinking' && String(b.text || '').trim());
        const output = aborted
          ? (partial || (hasThinking ? '' : 'Stopped before output.'))
          : (partial || extra || '(no output)').trim();
        const trace = (streamAcc.trace || stderr || output).trim();
        resolve({
          ok,
          agent: name,
          model: streamAcc.model || name,
          cwd,
          output,
          trace,
          blocks: streamAcc.blocks,
          tokens: streamAcc.tokens,
          elapsedSec,
          sessionId: streamAcc.sessionId,
          denials: streamAcc.denials,
        });
        return;
      }
      const partial = (stdout || combined || '').trim();
      const output = aborted
        ? (partial || 'Stopped before output.')
        : (partial || extra || '(no output)').trim();
      const trace = combined.trim();
      resolve({
        ok,
        agent: name,
        model: name,
        cwd,
        output,
        trace,
        blocks: output ? [{ type: 'text', text: output }] : [],
        tokens: { input: 0, output: 0, cached: 0 },
        elapsedSec,
        sessionId: null,
      });
    };

    const append = (chunk, isErr) => {
      const s = chunk.toString('utf8');
      armIdle();
      if (isErr) stderr = appendCapped(stderr, s);
      else stdout = appendCapped(stdout, s);

      if (lineParser && !isErr) {
        lineBuf += s;
        const lines = lineBuf.split('\n');
        lineBuf = lines.pop() ?? '';
        // A single unterminated line can't grow without bound either.
        if (lineBuf.length > MAX_BUFFER) lineBuf = '';
        if (streamAcc.trace.length > MAX_BUFFER) streamAcc.trace = streamAcc.trace.slice(-MAX_BUFFER);
        for (const line of lines) {
          if (line.trim()) lineParser(line.trim(), streamAcc);
        }
        if (onProgress) onProgress(streamAcc.trace || stderr, snapshot());
        return;
      }

      combined += s;
      if (combined.length > MAX_BUFFER) combined = combined.slice(-MAX_BUFFER);
      if (onProgress) onProgress(combined, snapshot());
    };

    child.stdout.on('data', (c) => append(c, false));
    child.stderr.on('data', (c) => append(c, true));

    const timer = TIMEOUT_MS > 0
      ? setTimeout(() => {
          killTree(child);
          finish(false, `Timed out after ${Math.round(TIMEOUT_MS / 60_000)} min (AGENT_TIMEOUT_MS).`);
        }, TIMEOUT_MS)
      : null;
    let idleTimer = null;
    function armIdle() {
      if (!(IDLE_TIMEOUT_MS > 0) || settled) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        killTree(child);
        finish(false, `Stopped: no output for ${Math.round(IDLE_TIMEOUT_MS / 60_000)} min (AGENT_IDLE_TIMEOUT_MS).`);
      }, IDLE_TIMEOUT_MS);
    }
    armIdle();

    const onAbort = () => {
      killTree(child);
      finish(false, '', true);
    };
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }

    child.on('error', (err) => finish(false, err.message));
    child.on('close', (code) => {
      const ok = code === 0;
      const errText = !ok ? [stdout, stderr, `Exited with code ${code}`].filter(Boolean).join('\n') : '';
      finish(ok, errText);
    });
  });
}

/**
 * Run a single CLI agent headlessly with native session resume and safe retry on expired session.
 * Accepts either `(name, prompt, cwd, optsObject)` or legacy `(name, prompt, cwd, signal, onProgress)`.
 */
export async function runAgent(name, prompt, cwd = DEFAULT_CWD, optsOrSignal = undefined, legacyOnProgress = undefined) {
  const opts =
    optsOrSignal && typeof optsOrSignal === 'object' && !('aborted' in optsOrSignal)
      ? optsOrSignal
      : { signal: optsOrSignal, onProgress: legacyOnProgress };

  let res = await spawnAgentOnce(name, prompt, cwd, opts);
  // Only a session the CLI no longer knows is worth a fresh retry. Any other
  // failure (rate limit, sign-in, crash) would fail again, cost a second run
  // and throw away the warm session.
  if (!res.ok && opts.sessionId && !opts.signal?.aborted && isStaleSessionError(`${res.output}\n${res.trace}`)) {
    res = await spawnAgentOnce(name, opts.freshPrompt || prompt, cwd, { ...opts, sessionId: null });
  }
  if (!res.ok) res.errorKind = opts.signal?.aborted ? 'cancelled' : classifyCliFailure(`${res.output}\n${res.trace}`);
  return res;
}

const STALE_SESSION_RE = /(session|conversation|thread|rollout)[^\n]{0,60}(not found|no longer exists|does not exist|doesn't exist|invalid|expired|unknown|could not be (found|loaded|resumed))|no (conversation|session|thread|rollout) found|(could not|cannot|can't|failed to|unable to) (find|load|resume)[^\n]{0,40}(session|conversation|thread|rollout)/i;
// "session expired, run grok login" is a sign-in problem, not a stale chat session.
export const isStaleSessionError = (text) => STALE_SESSION_RE.test(String(text || '')) && !/log ?in|sign ?in|unauthori[sz]ed|\b401\b|credential/i.test(String(text || ''));

/** errorKind (provider-errors.mjs) for a failed CLI run, from its output. */
export function classifyCliFailure(text) {
  const t = String(text || '');
  if (/\bENOENT\b|command not found|not installed/i.test(t)) return 'unavailable';
  if (/usage limit|quota|credit balance|billing|out of credits|plan limit|limit reached.*(upgrade|reset)/i.test(t)) return 'quota';
  if (/rate.?limit|too many requests|\b429\b/i.test(t)) return 'rate_limit';
  if (/not (logged|signed) in|please (log|sign) ?in|run [`'"]?\w+ (auth )?login|\blogin required|unauthori[sz]ed|\b401\b|invalid api key|authentication (failed|error)|session expired|token (has )?expired|oauth/i.test(t)) return 'auth';
  if (/model[^\n]{0,40}(not found|does not exist|not available|not supported)/i.test(t)) return 'not_found';
  if (/context.?(length|window)|prompt is too long|too many tokens/i.test(t)) return 'context_length';
  if (/timed out|no output for \d+ min/i.test(t)) return 'timeout';
  if (/overloaded|\b5\d\d\b|internal server error|service unavailable/i.test(t)) return 'server';
  if (/ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|network error|fetch failed/i.test(t)) return 'network';
  return 'unknown';
}

export async function ensureWorktree(repoDir, agentName, branchName) {
  const wtRoot = join(repoDir, '.worktrees');
  mkdirSync(wtRoot, { recursive: true });
  const wtDir = join(wtRoot, agentName);
  if (existsSync(wtDir)) return wtDir;

  const branch = branchName || `agent/${agentName}`;
  await execFileAsync('git', ['-C', repoDir, 'worktree', 'add', '-B', branch, wtDir], {
    timeout: 30_000,
  });
  return wtDir;
}

export async function runTeam(goal, cwd = DEFAULT_CWD, optsOrSignal = undefined, legacyOnStep = undefined) {
  const opts =
    optsOrSignal && typeof optsOrSignal === 'object' && !('aborted' in optsOrSignal)
      ? optsOrSignal
      : { signal: optsOrSignal, onStep: legacyOnStep };
  const { signal, onStep, readOnly } = opts;
  const results = [];

  if (onStep) await onStep('grok', 'Researching context & plan...');
  const grokRes = await runAgent(
    'grok',
    `Research context, constraints, and edge cases for this task (concise bullets):\n\n${goal}`,
    cwd,
    { signal, readOnly, onProgress: (t) => onStep && onStep('grok', t) },
  );
  results.push(grokRes);
  if (signal?.aborted) return results;

  const implPrompt = grokRes.ok
    ? `Implement this task in ${cwd}.\n\nGoal:\n${goal}\n\nResearch notes:\n${grokRes.output}`
    : `Implement this task in ${cwd}.\n\nGoal:\n${goal}`;

  if (onStep) await onStep('claude', 'Implementing...');
  let implRes = await runAgent('claude', implPrompt, cwd, {
    signal,
    readOnly,
    onProgress: (t) => onStep && onStep('claude', t),
  });
  let reviewer = 'codex';
  if (!implRes.ok && !signal?.aborted) {
    results.push({ ...implRes, output: `(Skipped/fallback to codex) ${implRes.output}` });
    if (onStep) await onStep('codex', 'Claude unavailable, implementing with Codex...');
    implRes = await runAgent('codex', implPrompt, cwd, {
      signal,
      readOnly,
      onProgress: (t) => onStep && onStep('codex', t),
    });
    reviewer = 'grok';
  }
  results.push(implRes);
  if (signal?.aborted) return results;

  if (onStep) await onStep(reviewer, 'Reviewing & running checks...');
  const reviewRes = await runAgent(
    reviewer,
    `Review recent changes in ${cwd}, run tests/checks, and report any bugs or gaps.\n\nOriginal goal:\n${goal}`,
    cwd,
    { signal, readOnly, onProgress: (t) => onStep && onStep(reviewer, t) },
  );
  results.push(reviewRes);

  return results;
}

export function parsePlan(raw) {
  const match = String(raw).match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const obj = JSON.parse(match[0]);
    if (!['single', 'parallel', 'pipeline'].includes(obj.strategy)) return null;
    if (!Array.isArray(obj.steps) || !obj.steps.length) return null;
    const steps = obj.steps
      .filter((s) => ['grok', 'codex', 'claude'].includes(s?.agent) && typeof s?.task === 'string' && s.task.trim())
      .slice(0, 4);
    if (!steps.length) return null;
    return { strategy: obj.strategy, reason: String(obj.reason || ''), steps };
  } catch {
    return null;
  }
}

/**
 * Per CLI: installed (`available`, with its version) and signed in, as one
 * `state`: not_installed | signed_out | signed_in (see cliConnectionStatus).
 */
export async function checkStatus(cliHome = homedir()) {
  const status = {};
  await Promise.all(
    Object.entries(RUNNERS).map(async ([name, runner]) => {
      let version = null;
      try {
        const { stdout } = await execFileAsync(runner.bin, ['--version'], { timeout: 5_000, env: AGENT_ENV });
        version = stdout.trim().split('\n')[0];
      } catch {}
      if (version) await refreshCliAuthStatus(name, cliHome, { force: true }).catch(() => {});
      const st = version ? cliConnectionStatus(name, cliHome, { fresh: true }) : { state: 'not_installed', signedIn: false, detail: `${CLI_NAMES[name]} isn't installed on this server.` };
      status[name] = { available: Boolean(version), version, signedIn: st.signedIn, state: st.state, detail: st.detail };
    }),
  );
  return status;
}

// ---------------------------------------------------------------- CLI status
// A subscription connection is usable when its CLI is installed on this
// server AND signed in. The two are separate questions with separate answers
// in the UI ("not installed" needs an install, "not signed in" needs Connect
// subscription), and Auto only routes to connections that pass both.
//   installed: the binary resolves on the agents' PATH (cached briefly; no spawn)
//   signed in: checkCliAuthStatus() below. Where and how sign-in is detected
//              (which HOME, asking the CLI itself) is its business alone, so
//              it can change without touching this logic.

const CLI_NAMES = { claude: 'Claude Code', codex: 'Codex CLI', grok: 'Grok Build', antigravity: 'Antigravity (agy)' };
const installCache = new Map(); // bin -> {at, path}
const INSTALL_CACHE_MS = 60_000;

/** Absolute path of `bin` if it is an executable on `pathList`, else ''. */
export function resolveExecutable(bin, pathList = AGENT_ENV.PATH || '') {
  if (!bin) return '';
  const isExec = (f) => {
    try {
      accessSync(f, fsConstants.X_OK);
      return statSync(f).isFile();
    } catch {
      return false;
    }
  };
  if (bin.includes('/')) return isExec(bin) ? bin : '';
  for (const dir of String(pathList).split(':').filter(Boolean)) {
    const f = join(dir, bin);
    if (isExec(f)) return f;
  }
  return '';
}

function cliBinary(cliAgent) {
  if (cliAgent === 'antigravity') {
    const local = join(homedir(), '.local', 'bin', 'agy');
    return process.env.AGY_BIN || (resolveExecutable(local) ? local : 'agy');
  }
  return RUNNERS[cliAgent]?.bin || '';
}

/** {installed, path} for a CLI agent; cached for a minute. */
export function cliInstalled(cliAgent, { fresh = false } = {}) {
  const bin = cliBinary(cliAgent);
  if (!bin) return { installed: false, path: '' };
  const hit = installCache.get(bin);
  if (!fresh && hit && Date.now() - hit.at < INSTALL_CACHE_MS) return { installed: Boolean(hit.path), path: hit.path };
  const path = resolveExecutable(bin);
  installCache.set(bin, { at: Date.now(), path });
  return { installed: Boolean(path), path };
}

/**
 * One of three states for a subscription connection, with a sentence for the UI:
 *   not_installed  the CLI is missing on this server
 *   signed_out     installed but not signed in
 *   signed_in      ready (connected)
 * `conn` is only needed for Antigravity, which runs through the local agy
 * bridge: "signed in" there means the bridge token is configured.
 */
export function cliConnectionStatus(cliAgent, cliHome, { conn = null, fresh = false } = {}) {
  const name = CLI_NAMES[cliAgent] || cliAgent;
  const inst = cliInstalled(cliAgent, { fresh });
  if (!inst.installed) {
    return { state: 'not_installed', installed: false, signedIn: false, connected: false, detail: `${name} isn't installed on this server.` };
  }
  if (cliAgent === 'antigravity') {
    const ok = Boolean(conn?.apiKey);
    return {
      state: ok ? 'signed_in' : 'signed_out',
      installed: true,
      signedIn: ok,
      connected: ok,
      detail: ok ? 'Antigravity bridge configured' : 'agy is installed; start the Antigravity bridge and sign in (see README).',
    };
  }
  const auth = checkCliAuthStatus(cliAgent, cliHome);
  return {
    state: auth.connected ? 'signed_in' : 'signed_out',
    installed: true,
    signedIn: Boolean(auth.connected),
    connected: Boolean(auth.connected),
    detail: auth.connected ? auth.detail : `${name} is installed but not signed in. Click Connect subscription.`,
  };
}

/** Subscription connections that need the installed/signed-in check (local runs only). */
export const isSubscriptionConn = (c) => c?.kind === 'cli' || c?.provider === 'antigravity';

/** Whether Auto may route to this connection (enabled, and for subscriptions: installed and signed in). */
export function autoEligible(c, { cliHome, remote = false } = {}) {
  if (!c?.enabled) return false;
  if (c.kind === 'cli') return remote || cliConnectionStatus(c.cliAgent, cliHome).state === 'signed_in';
  if (c.provider === 'antigravity' && /^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(String(c.baseUrl || ''))) {
    return cliConnectionStatus('antigravity', cliHome, { conn: c }).state === 'signed_in';
  }
  return true;
}

// ---------------------------------------------------------------- sign-in
// Where a CLI keeps its sign-in depends on whose process it is: the owner's
// CLIs run with the hub user's real HOME (AGENT_ENV, plus CLAUDE_CONFIG_DIR /
// CODEX_HOME when set), a member's with their own cliHome (memberEnv). The
// owner's stored cliHome is a sentinel (the workspace, /root or HOME), never
// the place to look for credentials.

/** The HOME a CLI run for `cliHome` actually uses. */
export function cliUserHome(cliHome) {
  return isOwnerHome(cliHome) ? AGENT_ENV.HOME || homedir() : String(cliHome);
}

/** Files that hold (or prove) a CLI's sign-in, for the file fallback. */
export function cliAuthFiles(cliAgent, cliHome) {
  const owner = isOwnerHome(cliHome);
  const home = cliUserHome(cliHome);
  if (cliAgent === 'claude') {
    const dir = (owner && AGENT_ENV.CLAUDE_CONFIG_DIR) || join(home, '.claude');
    // .credentials.json on Linux; on macOS the token is in the Keychain and
    // only the account record in .claude.json is on disk.
    return { credentials: [join(dir, '.credentials.json')], accountJson: [join(dir, '.claude.json'), join(home, '.claude.json')] };
  }
  if (cliAgent === 'codex') return { credentials: [join((owner && AGENT_ENV.CODEX_HOME) || join(home, '.codex'), 'auth.json')], accountJson: [] };
  if (cliAgent === 'grok') return { credentials: [join(home, '.grok', 'auth.json')], accountJson: [] };
  return { credentials: [], accountJson: [] };
}

function fileSignIn(cliAgent, cliHome) {
  const f = cliAuthFiles(cliAgent, cliHome);
  if (f.credentials.some((x) => existsSync(x))) return true;
  for (const j of f.accountJson) {
    try {
      if (JSON.parse(readFileSync(j, 'utf8'))?.oauthAccount?.accountUuid) return true;
    } catch {}
  }
  return false;
}

// Each CLI's own status command. `parse(code, out)` returns true / false, or
// null when the answer is not recognisable (old CLI, unknown command, a fake
// in tests): then the file check decides. Checked against the real tools
// (tests/fixtures/cli-auth/):
//   claude 2.1  `auth status --json` prints JSON with a boolean `loggedIn`
//               (exit 1 when signed out); `--text` says "Not logged in. ..."
//   codex 0.179 `login status`: "Logged in using ChatGPT|an API key|..." on
//               success, "Not logged in" on stderr with exit 1 otherwise
//   grok 1.0    (`@xai-official/grok`, Grok Build) `whoami`: "Signed in as
//               ...", "Signed in with API key" or "Signed in (user_id: ...)";
//               "Error: Not signed in. ..." with exit 1 otherwise
const AUTH_STATUS = {
  claude: {
    args: ['auth', 'status', '--json'],
    parse(code, out) {
      const m = out.match(/\{[\s\S]*\}/);
      if (m) {
        try {
          const j = JSON.parse(m[0]);
          if (typeof j.loggedIn === 'boolean') return j.loggedIn;
        } catch {}
      }
      if (/not logged in|not signed in/i.test(out)) return false;
      // The text form (`--text`, or an older CLI without --json).
      if (code === 0 && /^\s*login method:/im.test(out)) return true;
      return null;
    },
  },
  codex: {
    args: ['login', 'status'],
    parse(code, out) {
      if (/not logged in|not signed in/i.test(out)) return false;
      if (/logged in (using|as|with)/i.test(out)) return true;
      return null;
    },
  },
  grok: {
    args: ['whoami'],
    parse(code, out) {
      if (/not (logged|signed) in|please (log|sign) in|run [`'"]?grok login/i.test(out)) return false;
      if (code === 0 && (/^\s*signed in\b/im.test(out) || /(logged|signed) in as|email:|account:/i.test(out))) return true;
      return null;
    },
  },
};
/** The parser for one CLI's status output (true / false / null = unknown). */
export function parseCliAuthOutput(cliAgent, code, out) {
  const spec = AUTH_STATUS[cliAgent];
  return spec ? spec.parse(code, stripAnsi(String(out || '')).slice(0, 8000)) : null;
}
const authCache = new Map(); // `${agent}|${home}` -> { at, signedIn, via }
const AUTH_TTL_MS = envMs('VIRELIA_CLI_AUTH_TTL_MS', 60_000);
const authInflight = new Map();

/**
 * Ask the CLI itself whether it is signed in (short timeout, cached). Runs as
 * the user the CLI would run as (owner: real HOME; member: their home and,
 * with isolation, their account). Falls back to the credential files when
 * the CLI gives no recognisable answer. Returns {connected, detail, via}.
 */
export async function refreshCliAuthStatus(cliAgent, cliHome, { force = false, timeoutMs = 6_000 } = {}) {
  const spec = AUTH_STATUS[cliAgent];
  if (!spec) return checkCliAuthStatus(cliAgent, cliHome);
  const key = `${cliAgent}|${cliUserHome(cliHome)}`;
  const hit = authCache.get(key);
  if (!force && hit && Date.now() - hit.at < AUTH_TTL_MS) return checkCliAuthStatus(cliAgent, cliHome);
  if (!cliInstalled(cliAgent).installed) return checkCliAuthStatus(cliAgent, cliHome);
  if (!authInflight.has(key)) {
    const job = (async () => {
      let code = 0;
      let out = '';
      try {
        const run = spawnOptionsForCliHome(cliHome);
        const r = await runProcess(RUNNERS[cliAgent].bin, spec.args, { cwd: homeCwd(cliHome), env: run.env, uid: run.uid, gid: run.gid, timeoutMs, maxBuffer: 64 * 1024, graceMs: 500 });
        out = `${r.stdout}\n${r.stderr}`;
      } catch (err) {
        if (err.killed || typeof err.code !== 'number') {
          authCache.set(key, { at: Date.now(), signedIn: null, via: 'file' });
          return;
        }
        code = err.code;
        out = `${err.stdout || ''}\n${err.stderr || ''}`;
      }
      const v = spec.parse(code, stripAnsi(out).slice(0, 8000));
      authCache.set(key, { at: Date.now(), signedIn: v, via: v === null ? 'file' : 'cli' });
    })().finally(() => authInflight.delete(key));
    authInflight.set(key, job);
  }
  await authInflight.get(key);
  return checkCliAuthStatus(cliAgent, cliHome);
}

/** Forget cached sign-in answers (after a login or logout). */
export function forgetCliAuth(cliAgent, cliHome) {
  authCache.delete(`${cliAgent}|${cliUserHome(cliHome)}`);
}

/**
 * Signed in or not, without spawning anything: the CLI's own last answer
 * (refreshCliAuthStatus) while it is fresh, otherwise the credential files
 * in the HOME the CLI really uses.
 */
export function checkCliAuthStatus(cliAgent, cliHome = '/root') {
  const names = { grok: 'Grok', codex: 'ChatGPT / Codex', claude: 'Claude' };
  if (!names[cliAgent]) return { connected: false, detail: 'Unknown CLI agent' };
  const hit = authCache.get(`${cliAgent}|${cliUserHome(cliHome)}`);
  if (hit && hit.signedIn !== null && Date.now() - hit.at < AUTH_TTL_MS * 10) {
    return {
      connected: hit.signedIn,
      via: 'cli',
      detail: hit.signedIn ? `${names[cliAgent]} subscription signed in (reported by the CLI)` : 'Not signed in (reported by the CLI)',
    };
  }
  const ok = fileSignIn(cliAgent, cliHome);
  return { connected: ok, via: 'file', detail: ok ? `${names[cliAgent]} subscription sign-in found` : 'Not signed in' };
}

export function disconnectCliAuth(cliAgent, cliHome) {
  if (!cliHome || cliHome === '/root' || cliHome === process.env.HOME) {
    return { ok: false, error: 'Refusing to clear root server credentials from UI; disable the connection toggle instead.' };
  }
  forgetCliAuth(cliAgent, cliHome);
  const file = cliAuthFiles(cliAgent, cliHome).credentials[0] || null;
  if (!file) return { ok: true };
  const run = spawnOptionsForCliHome(cliHome);
  // An isolated member's files are removed by the member account, so a link
  // planted in that home cannot point the hub at another file.
  if (run.uid !== undefined) execFileSync('rm', ['-f', '--', file], { ...run, stdio: 'ignore', timeout: 10_000 });
  else rmSync(file, { force: true });
  return { ok: true };
}

const activeLogins = new Map(); // `${userId}:${cliAgent}` -> state

function stripAnsi(s) {
  return String(s || '').replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
}

export function startCliDeviceLogin(userId, cliAgent, cliHome) {
  if (isHosted()) throw hostedRefusal('Subscription sign-in');
  const key = `${userId}:${cliAgent}`;
  const prev = activeLogins.get(key);
  if (prev?.child && prev.status === 'pending') {
    try {
      prev.child.kill('SIGTERM');
    } catch {}
  }

  let bin;
  let args;
  if (cliAgent === 'grok') {
    bin = RUNNERS.grok.bin;
    args = ['login', '--device-auth'];
  } else if (cliAgent === 'codex') {
    bin = RUNNERS.codex.bin;
    args = ['login', '--device-auth'];
  } else if (cliAgent === 'claude') {
    bin = RUNNERS.claude.bin;
    args = ['auth', 'login', '--claudeai'];
  } else {
    throw new Error(`Unsupported CLI agent: ${cliAgent}`);
  }

  const child = spawn(bin, args, { cwd: homeCwd(cliHome), ...spawnOptionsForCliHome(cliHome), stdio: ['ignore', 'pipe', 'pipe'] });
  const state = {
    cliAgent,
    status: 'pending',
    url: null,
    code: null,
    output: '',
    startedAt: Date.now(),
    child,
  };
  activeLogins.set(key, state);

  const onChunk = (buf) => {
    const clean = stripAnsi(buf.toString('utf8'));
    state.output = (state.output + clean).slice(-4000);
    const urlMatch = state.output.match(/https?:\/\/[^\s"'<>]+/i);
    if (urlMatch) state.url = urlMatch[0];
    const codeMatch =
      state.output.match(/\b([A-Z0-9]{4}-[A-Z0-9]{4,5})\b/) ||
      state.output.match(/code[:\s]+([A-Z0-9-]{6,12})/i);
    if (codeMatch) state.code = codeMatch[1];
  };

  child.stdout.on('data', onChunk);
  child.stderr.on('data', onChunk);

  const timer = setTimeout(() => {
    if (state.status === 'pending') {
      state.status = 'timeout';
      try {
        child.kill('SIGTERM');
      } catch {}
    }
  }, 5 * 60_000);

  child.on('close', (exitCode) => {
    clearTimeout(timer);
    forgetCliAuth(cliAgent, cliHome);
    if (state.status === 'pending') {
      const authNow = checkCliAuthStatus(cliAgent, cliHome);
      state.status = exitCode === 0 || authNow.connected ? 'connected' : 'error';
    }
    state.child = null;
  });

  child.on('error', (err) => {
    clearTimeout(timer);
    state.status = 'error';
    state.output += `\n${err.message}`;
    state.child = null;
  });

  return getCliDeviceLoginState(userId, cliAgent, cliHome);
}

export function getCliDeviceLoginState(userId, cliAgent, cliHome) {
  const key = `${userId}:${cliAgent}`;
  const st = activeLogins.get(key);
  const auth = checkCliAuthStatus(cliAgent, cliHome);
  if (!st) {
    return { status: auth.connected ? 'connected' : 'idle', connected: auth.connected, url: null, code: null, output: '' };
  }
  return {
    status: auth.connected ? 'connected' : st.status,
    connected: auth.connected,
    url: st.url,
    code: st.code,
    output: st.output.trim(),
  };
}

// ---------------------------------------------------------------------------
// API provider transport: timeouts, retries, stream validation, usage.
// Error kinds and the retry policy live in provider-errors.mjs.

const DEEP_THINKING = new Set(['high', 'xhigh', 'max']);

/**
 * Time limits for one API call, by connection kind. `0` disables a limit.
 *   connectMs    TCP/TLS connect (real network stack only)
 *   firstByteMs  request sent -> first body byte (covers queueing, model load, thinking)
 *   idleMs       longest silence between two chunks once the stream started
 *   totalMs      the whole call (AGENT_TIMEOUT_MS)
 * Local runtimes load models on the first request, so they get more patience.
 * Env overrides: VIRELIA_{API,LOCAL}_{CONNECT,FIRST_BYTE,IDLE}_TIMEOUT_MS.
 */
export function providerTimeouts(conn, { thinking = '', probe = false } = {}) {
  const local = connAllowsPrivate(conn);
  const p = local ? 'VIRELIA_LOCAL' : 'VIRELIA_API';
  const t = {
    connectMs: envMs(`${p}_CONNECT_TIMEOUT_MS`, local ? 10_000 : 15_000),
    firstByteMs: envMs(`${p}_FIRST_BYTE_TIMEOUT_MS`, local ? 300_000 : 90_000),
    idleMs: envMs(`${p}_IDLE_TIMEOUT_MS`, local ? 300_000 : 120_000),
    totalMs: envMs('AGENT_TIMEOUT_MS', 2 * 60 * 60_000),
  };
  if (DEEP_THINKING.has(String(thinking).toLowerCase()) && !local) {
    // Reasoning models can think for minutes before the first visible chunk.
    if (t.firstByteMs) t.firstByteMs *= 3;
    if (t.idleMs) t.idleMs *= 2;
  }
  if (probe) {
    const cap = (v, max) => (v ? Math.min(v, max) : max);
    t.firstByteMs = cap(t.firstByteMs, local ? 60_000 : 20_000);
    t.idleMs = cap(t.idleMs, local ? 60_000 : 20_000);
    t.totalMs = cap(t.totalMs, local ? 120_000 : 45_000);
  }
  return t;
}

function anthropicModelInfo(model) {
  const id = String(model || '').toLowerCase();
  if (/claude-3-7/.test(id)) return { version: 3.7, family: 'sonnet' };
  const m = id.match(/claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:[-.](\d{1,2})(?!\d))?/);
  if (!m) return null;
  return { family: m[1], version: Number(m[2]) + (m[3] ? Number(m[3]) / 10 : 0) };
}

const BUDGETS = { low: 2048, medium: 6000, high: 12000, xhigh: 16000, max: 20000 };

/**
 * Request fields that carry the Thinking selector to an API provider. Only
 * sent where the model is known to accept them; 'auto' and 'none' send
 * nothing (the provider's default), so unknown models are never broken.
 *   Anthropic 3.7 - 4.5:  thinking {type:'enabled', budget_tokens}
 *   Anthropic 4.6+:       thinking {type:'adaptive'} + output_config.effort
 *   OpenAI o-series / gpt-5+: reasoning_effort
 *   xAI grok-3-mini:      reasoning_effort low|high
 *   Gemini 2.5+ (OpenAI-compatible endpoint): reasoning_effort
 *   OpenRouter:           reasoning {effort} (ignored by non-reasoning models)
 * VIOLET and Antigravity keep their own mapping in streamProvider.
 */
export function thinkingParams(conn, model, thinking) {
  const t = String(thinking || '').toLowerCase();
  if (!['low', 'medium', 'high', 'xhigh', 'max'].includes(t)) return {};
  const id = String(model || '').toLowerCase();
  const three = t === 'xhigh' || t === 'max' ? 'high' : t;
  if (conn.kind === 'anthropic') {
    const info = anthropicModelInfo(id);
    if (!info) return {};
    const adaptive = ['fable', 'mythos'].includes(info.family) || info.version >= 4.6;
    if (adaptive) {
      let effort = t;
      if (effort === 'xhigh' && info.version < 4.7 && !['fable', 'mythos'].includes(info.family)) effort = 'high';
      return { thinking: { type: 'adaptive' }, output_config: { effort } };
    }
    if (info.version >= 3.7) {
      // Stay inside the model's published output cap (catalog / metadata):
      // budget_tokens must be below max_tokens, and max_tokens within the cap.
      const cap = maxOutputFor(conn, model, Number.MAX_SAFE_INTEGER);
      const maxTokens = Math.min(cap, Math.max(16384, BUDGETS[t] + 8192));
      const budget = Math.max(1024, Math.min(BUDGETS[t], maxTokens - 4096));
      return { thinking: { type: 'enabled', budget_tokens: budget }, max_tokens: maxTokens };
    }
    return {};
  }
  const provider = String(conn.provider || '');
  const bare = id.split('/').pop();
  if (provider === 'openrouter') return { reasoning: { effort: three } };
  if (provider === 'xai' || /api\.x\.ai/.test(conn.baseUrl || '')) {
    return /^grok-3-mini/.test(bare) ? { reasoning_effort: t === 'low' ? 'low' : 'high' } : {};
  }
  if (provider === 'gemini' || /generativelanguage\.googleapis\.com/.test(conn.baseUrl || '')) {
    return /^gemini-(2\.5|[3-9])/.test(bare) ? { reasoning_effort: three } : {};
  }
  if (['openai', 'custom'].includes(provider) && /^(o[1-9]|gpt-[5-9])/.test(bare)) return { reasoning_effort: three };
  return {};
}

/** Race a promise against an AbortSignal (for transports that ignore it). */
function raceAbort(promise, sig) {
  return new Promise((resolve, reject) => {
    // A timeout rejects at once. A user stop is normally delivered by the
    // transport itself (it honours the signal, and a chunk that already
    // arrived is still read); the race is only a backstop for one that doesn't.
    const on = () => setTimeout(() => reject(sig.reason), sig.reason instanceof ProviderError ? 0 : 1000).unref?.();
    if (sig.aborted) on();
    else sig.addEventListener('abort', on, { once: true });
    promise.then(
      (v) => {
        sig.removeEventListener('abort', on);
        resolve(v);
      },
      (e) => {
        sig.removeEventListener('abort', on);
        reject(e);
      },
    );
  });
}

const abortError = () => Object.assign(new Error('Aborted'), { name: 'AbortError' });

/**
 * One timed request: opens the stream and yields decoded text chunks. Every
 * wait is bounded by the connection's time limits; a timeout aborts the
 * socket and throws ProviderError('timeout').
 */
async function openTimedStream(url, { headers, body, signal, allowPrivate, timeouts, label }) {
  const ctl = new AbortController();
  const timers = new Set();
  const arm = (ms, phase, what) => {
    if (!ms) return null;
    const h = setTimeout(() => {
      ctl.abort(new ProviderError('timeout', `${label}: no ${what} within ${Math.round(ms / 1000)} s`, { phase }));
    }, ms);
    timers.add(h);
    return h;
  };
  const disarm = (h) => {
    if (h) {
      clearTimeout(h);
      timers.delete(h);
    }
  };
  const onUser = () => ctl.abort(abortError());
  if (signal?.aborted) onUser();
  signal?.addEventListener('abort', onUser, { once: true });
  const cleanup = () => {
    for (const h of timers) clearTimeout(h);
    timers.clear();
    signal?.removeEventListener('abort', onUser);
  };
  arm(timeouts.totalMs, 'total', 'complete reply');
  let firstByte = arm(timeouts.firstByteMs, 'first_byte', 'response');
  let res;
  try {
    res = await raceAbort(
      longStreamPost(url, { headers, body, signal: ctl.signal, allowPrivate, connectTimeoutMs: timeouts.connectMs, label }),
      ctl.signal,
    );
  } catch (err) {
    cleanup();
    throw ctl.signal.aborted ? ctl.signal.reason : err;
  }
  const reader = res.body?.getReader ? res.body.getReader() : null;
  let idle = null;
  const dec = new TextDecoder();
  return {
    res,
    contentType: String(res.headers?.get?.('content-type') || '').toLowerCase(),
    retryAfterMs: parseRetryAfter(res.headers?.get?.('retry-after-ms') ? Number(res.headers.get('retry-after-ms')) / 1000 : res.headers?.get?.('retry-after')),
    /** Next decoded chunk, or null at end of stream. */
    async next() {
      if (!reader) return null;
      try {
        const { done, value } = await raceAbort(reader.read(), ctl.signal);
        if (done) return null;
        if (firstByte) {
          disarm(firstByte);
          firstByte = null;
        }
        disarm(idle);
        idle = arm(timeouts.idleMs, 'idle', 'data');
        return typeof value === 'string' ? value : dec.decode(value, { stream: true });
      } catch (err) {
        throw ctl.signal.aborted ? ctl.signal.reason : err;
      }
    },
    async text(limit = 64 * 1024) {
      let out = '';
      for (;;) {
        const c = await this.next();
        if (c === null) break;
        out += c;
        if (out.length > limit) break;
      }
      return out;
    },
    close() {
      cleanup();
      try {
        reader?.cancel?.().catch?.(() => {});
      } catch {}
      if (!ctl.signal.aborted) ctl.abort(abortError());
    },
  };
}

export async function runApiProvider(conn, prompt, options = {}) {
  if (conn.provider !== 'violet') return streamProvider(conn, prompt, options);
  try {
    return await withViolet(conn, options.signal, () => streamProvider(conn, prompt, options));
  } catch (err) {
    // The hub lock and model switch throw before streamProvider runs; turn
    // that into a normal failed result so Auto falls back and a council keeps
    // the other members' answers.
    const aborted = err?.name === 'AbortError' || Boolean(options.signal?.aborted);
    const msg = String(err?.message || err);
    const kind = aborted ? 'cancelled' : /busy/i.test(msg) ? 'busy' : /listed model profile/i.test(msg) ? 'bad_request' : 'unavailable';
    return failedResult(conn, conn.model, kind, msg, { startedAt: Date.now() });
  }
}

function failedResult(conn, model, kind, providerMessage, { startedAt, status = 0, blocks = [], tokens = { input: 0, output: 0, cached: 0 }, partial = '', retries = 0 } = {}) {
  const label = conn.label || conn.id || 'The provider';
  const error = kind === 'cancelled' ? 'Stopped.' : userMessage(kind, label, model);
  const detail = [status ? `HTTP ${status}` : '', providerMessage].filter(Boolean).join(': ');
  let output;
  if (kind === 'cancelled') {
    const hasThinking = blocks.some((b) => b.type === 'thinking' && String(b.text || '').trim());
    output = partial || (hasThinking ? '' : 'Stopped before output.');
  } else {
    output = partial ? `${partial}\n\n[stopped: ${error}]` : error;
  }
  return {
    ok: false,
    agent: conn.id,
    label: conn.label,
    model,
    cwd: '',
    output,
    trace: `${partial ? `${partial}\n\n` : ''}[${kind}] ${error}${detail ? `\n${label} said: ${detail}` : ''}`,
    blocks,
    tokens,
    elapsedSec: ((Date.now() - startedAt) / 1000).toFixed(1),
    sessionId: null,
    errorKind: kind,
    error,
    providerMessage: detail,
    status,
    incomplete: Boolean(partial),
    retries,
  };
}

/**
 * A model server on this machine or the LAN (Ollama, LM Studio, vLLM,
 * llama.cpp, a LAN/tunnel model, VIOLET), as opposed to a cloud API.
 * Antigravity is a local bridge to a cloud model and counts as cloud.
 */
export function isLocalRuntimeConn(conn) {
  return ['violet', 'ollama', 'lmstudio', 'vllm', 'llamacpp', 'local_custom', 'local'].includes(String(conn?.provider || '')) && conn?.kind !== 'anthropic';
}

/** Talk to Ollama natively (/api/chat): context size (num_ctx) and keep_alive can be set there. */
export function usesOllamaNative(conn) {
  if (process.env.VIRELIA_OLLAMA_NATIVE === '0' || conn?.kind === 'anthropic') return false;
  if (conn?.runtime) return conn.runtime === 'ollama';
  return conn?.provider === 'ollama';
}

async function streamProvider(conn, prompt, { signal, onProgress, history = [], systemPrompt = '', thinking = '', initialBlocks = [], probe = false, maxRetries, historyTokenBudget = 0, historyShare = 1, cacheKey = '', maxTokens = 0, orchestrator = null } = {}) {
  const startedAt = Date.now();
  const baseUrl = String(conn.baseUrl || '').replace(/\/+$/, '');
  const model = conn.model || 'gpt-4.1';
  const anthropic = conn.kind === 'anthropic';
  const violet = conn.provider === 'violet';
  const allowPrivate = connAllowsPrivate(conn);
  const label = conn.label || conn.provider || 'Provider';
  const timeouts = providerTimeouts(conn, { thinking, probe });
  const retryLimit = probe ? 0 : maxRetries ?? envMs('VIRELIA_API_MAX_RETRIES', RETRY_DEFAULTS.maxRetries);
  const localRuntime = isLocalRuntimeConn(conn);
  let ollama = usesOllamaNative(conn);
  const ollamaRoot = baseUrl.replace(/\/v1$/i, '');
  if (ollama && !conn.modelMeta?.[model]?.contextWindow && allowPrivate) {
    // Saved before discovery knew this model: learn its context once (cached).
    const meta = await ollamaModelMeta(ollamaRoot, model).catch(() => null);
    if (meta) conn = { ...conn, modelMeta: { ...(conn.modelMeta || {}), [model]: meta } };
  }

  // ---- request
  // History is budgeted against this model's context window (context.mjs).
  // The order is fixed and append-only between summary folds: system prompt,
  // session summary, older turns, newest turns, then the new message, so
  // provider prefix caches (OpenAI, DeepSeek, Gemini automatic; Anthropic via
  // cache_control below) match on everything but the tail.
  const budget = Math.floor(
    historyBudget(contextWindowFor(conn, model), {
      systemTokens: estimateTokens(systemPrompt),
      promptTokens: estimateTokens(prompt),
      cap: historyTokenBudget,
    }) * Math.min(1, Math.max(0.1, Number(historyShare) || 1)),
  );
  const fitted = probe ? { messages: [] } : fitHistory(history, violet ? Infinity : budget);
  const historyMessages = fitted.messages.map(({ role, content }) => ({ role, content }));
  let url;
  let messages;
  const headers = { 'Content-Type': 'application/json', Accept: 'text/event-stream' };
  let makeBody;
  if (anthropic) {
    url = baseUrl.endsWith('/v1') ? `${baseUrl}/messages` : `${baseUrl}/v1/messages`;
    messages = probe ? [{ role: 'user', content: 'Reply OK' }] : [...historyMessages, { role: 'user', content: prompt }];
    headers['anthropic-version'] = '2023-06-01';
    if (conn.apiKey) headers['x-api-key'] = conn.apiKey;
    const think = probe ? {} : thinkingParams(conn, model, thinking);
    // Prompt caching: breakpoints on the system prompt, the session summary
    // and the new message. The next turn re-sends this request's messages
    // unchanged as its prefix, so it reads them from the cache (0.1x input
    // or less) instead of paying full price. Too-short prefixes are simply
    // not cached by the API. VIRELIA_ANTHROPIC_CACHE=0 turns it off.
    const cache = !probe && process.env.VIRELIA_ANTHROPIC_CACHE !== '0';
    const mark = (text) => [{ type: 'text', text, cache_control: { type: 'ephemeral' } }];
    const sendMessages = cache
      ? messages.map((m, i) =>
          (i === messages.length - 1 || fitted.messages[i]?.summary) && typeof m.content === 'string' && m.content
            ? { role: m.role, content: mark(m.content) }
            : m,
        )
      : messages;
    const system = systemPrompt && !probe ? (cache ? mark(systemPrompt) : systemPrompt) : null;
    makeBody = () =>
      JSON.stringify({
        model,
        max_tokens: probe ? 1 : maxOutputFor(conn, model),
        stream: true,
        ...(system ? { system } : {}),
        ...think,
        messages: sendMessages,
      });
  } else {
    // OpenAI-compatible streaming (OpenAI, xAI, Gemini OpenAI endpoint, OpenRouter, DeepSeek, Ollama, Custom)
    url = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;
    messages = [];
    if (probe) {
      messages.push({ role: 'user', content: 'Reply OK' });
    } else {
      if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
      messages.push(...historyMessages);
      messages.push({ role: 'user', content: prompt });
    }
    if (conn.apiKey) headers.Authorization = `Bearer ${conn.apiKey}`;
    if (conn.provider === 'openrouter') {
      headers['HTTP-Referer'] = process.env.WEBAPP_URL || 'https://virelia.local';
      headers['X-Title'] = 'Virelia';
    }
    if (violet) headers['X-Violet-Model'] = model;
    const tLower = String(thinking || 'auto').toLowerCase();
    const violetEffort = (() => {
      if (!violet) return undefined;
      if (model.startsWith('deepseek')) {
        // Never throttle auto to 35; allow full reasoning on auto/high/max while keeping explicit levels exact
        const map = { none: 0, off: 0, low: 25, medium: 60, high: 95, xhigh: 100, max: 100 };
        return tLower in map ? map[tLower] : undefined;
      }
      if (tLower === 'auto' || tLower === '') return undefined;
      if (tLower === 'off') return 'none';
      if (['xhigh', 'max'].includes(tLower)) return 'high';
      return ['none', 'low', 'medium', 'high'].includes(tLower) ? tLower : undefined;
    })();
    const configuredLocalMax = Number(maxTokens || orchestrator?.localMaxTokens || 32768);
    const effectiveVioletMax =
      tLower === 'none' || tLower === 'off'
        ? Math.min(configuredLocalMax, 16384)
        : ['high', 'xhigh', 'max'].includes(tLower)
          ? Math.max(configuredLocalMax, 49152)
          : configuredLocalMax;
    const isAgy = conn.provider === 'antigravity';
    const agyEffort = isAgy && ['low', 'medium', 'high', 'xhigh', 'max'].includes(tLower)
      ? tLower
      : undefined;
    const think = probe || violet || isAgy ? {} : thinkingParams(conn, model, thinking);
    const probeLimit = probe
      ? conn.provider === 'openai' ? { max_completion_tokens: 1 } : { max_tokens: 1 }
      : {};
    makeBody = (includeUsage) =>
      JSON.stringify({
        model,
        stream: true,
        // Most OpenAI-compatible servers only report usage in a stream when
        // asked; a server that rejects the field is retried once without it.
        ...(includeUsage ? { stream_options: { include_usage: true } } : {}),
        ...(violet
          ? {
              max_tokens: effectiveVioletMax,
              violet_compact: true,
              ...(violetEffort !== undefined ? { reasoning_effort: violetEffort } : {}),
            }
          : agyEffort
            ? { reasoning_effort: agyEffort }
            : {}),
        ...think,
        ...probeLimit,
        // OpenAI routes requests with the same key to the same cache.
        ...(cacheKey && conn.provider === 'openai' && !probe ? { prompt_cache_key: cacheKey } : {}),
        messages,
      });
  }
  // Ollama's own API: the context it allocates (num_ctx, from the model's
  // metadata, so long prompts aren't silently cut at Ollama's small default)
  // and how long it keeps the model loaded.
  const openaiUrl = url;
  const openaiBody = makeBody;
  const meta = conn.modelMeta?.[model] || {};
  const ollamaBody = () =>
    JSON.stringify({
      model,
      messages,
      stream: true,
      keep_alive: process.env.VIRELIA_OLLAMA_KEEP_ALIVE || '30m',
      options: { num_ctx: contextWindowFor(conn, model), ...(probe ? { num_predict: 1 } : {}) },
      ...(meta.thinking && !probe && ['low', 'medium', 'high', 'xhigh', 'max'].includes(String(thinking).toLowerCase()) ? { think: true } : {}),
      ...(meta.thinking && ['none', 'off'].includes(String(thinking).toLowerCase()) ? { think: false } : {}),
    });
  const useMode = () => {
    url = ollama ? `${ollamaRoot}/api/chat` : openaiUrl;
    makeBody = ollama ? ollamaBody : openaiBody;
  };
  useMode();

  // ---- state shared across attempts (reset while nothing was shown yet)
  const blocks = Array.isArray(initialBlocks) ? initialBlocks.map((b) => ({ ...b })) : [];
  const baseBlockCount = blocks.length;
  let tokens = { input: 0, output: 0, cached: 0 };
  let fullText = '';
  let thinkingIdx = -1;
  let textIdx = -1;
  let emitted = false;
  let finished = false;
  let stopReason = '';
  let sawEvent = false;
  let garbage = 0;
  let toolCalls = 0;
  const tcByIndex = new Map();
  let inInlineThink = false;
  let inlinePending = '';
  let loopStopped = false;
  let lastLoopCheckLen = 0;

  const resetState = () => {
    blocks.length = baseBlockCount;
    tokens = { input: 0, output: 0, cached: 0 };
    fullText = '';
    thinkingIdx = -1;
    textIdx = -1;
    finished = false;
    stopReason = '';
    sawEvent = false;
    garbage = 0;
    toolCalls = 0;
    tcByIndex.clear();
    inInlineThink = false;
    inlinePending = '';
  };

  const pushSnap = (extra = null) => {
    if (!onProgress) return;
    const snap = {
      agent: conn.id,
      model,
      sessionId: null,
      text: fullText,
      blocks: blocks.map((b) => ({ ...b })),
      tokens: { ...tokens },
      ...(extra || {}),
    };
    onProgress(fullText, snap);
  };
  const closeThinking = () => {
    if (thinkingIdx >= 0 && blocks[thinkingIdx].status === 'running') {
      blocks[thinkingIdx].status = 'done';
      blocks[thinkingIdx].durationMs = Math.max(0, Date.now() - (blocks[thinkingIdx].startedAt || Date.now()));
    }
  };
  const addThinking = (t) => {
    if (thinkingIdx < 0) thinkingIdx = blocks.push({ type: 'thinking', text: '', status: 'running', startedAt: Date.now(), durationMs: 0 }) - 1;
    blocks[thinkingIdx].text += t;
    emitted = true;
    pushSnap();
  };
  const addText = (t) => {
    closeThinking();
    if (textIdx < 0) textIdx = blocks.push({ type: 'text', text: '' }) - 1;
    blocks[textIdx].text += t;
    fullText += t;
    emitted = true;
    pushSnap();
  };

  const onAnthropicEvent = (ev) => {
    if (ev.type === 'error' || ev.error) {
      const e = ev.error || {};
      throw new ProviderError(classifyProviderError({ error: e }), e.message || e.type || 'stream error', { phase: 'stream' });
    }
    if (ev.type === 'message_start' && ev.message?.usage) {
      const u = ev.message.usage;
      const read = Number(u.cache_read_input_tokens || 0);
      const write = Number(u.cache_creation_input_tokens || 0);
      // input = the whole prompt (fresh + cache reads + cache writes), like OpenAI's prompt_tokens.
      tokens.input = Number(u.input_tokens || 0) + read + write;
      tokens.cached = read;
      if (write) tokens.cacheWrite = write;
      if (u.output_tokens) tokens.output = Number(u.output_tokens);
    } else if (ev.type === 'content_block_start' && ev.content_block?.type === 'thinking') {
      if (thinkingIdx < 0 || blocks[thinkingIdx].status !== 'running') {
        thinkingIdx = blocks.push({ type: 'thinking', text: '', status: 'running', startedAt: Date.now(), durationMs: 0 }) - 1;
      }
    } else if (ev.type === 'content_block_start' && ev.content_block?.type === 'tool_use') {
      toolCalls++;
    } else if (ev.type === 'content_block_delta' && ev.delta) {
      if (ev.delta.type === 'thinking_delta' && ev.delta.thinking) addThinking(ev.delta.thinking);
      else if (ev.delta.type === 'text_delta' && ev.delta.text) addText(ev.delta.text);
    } else if (ev.type === 'message_delta') {
      if (ev.usage?.output_tokens !== undefined) tokens.output = Number(ev.usage.output_tokens || 0);
      if (ev.delta?.stop_reason) {
        stopReason = ev.delta.stop_reason;
        finished = true;
      }
    } else if (ev.type === 'message_stop') {
      finished = true;
    }
  };

  const onOpenAIEvent = (ev) => {
    if (ev.error) {
      const e = typeof ev.error === 'object' ? ev.error : { message: String(ev.error) };
      throw new ProviderError(classifyProviderError({ error: e }), e.message || e.type || 'stream error', { phase: 'stream' });
    }
    const usage = ev.usage || ev.x_groq?.usage;
    if (usage) {
      tokens.cached = Number(usage.prompt_tokens_details?.cached_tokens || usage.prompt_cache_hit_tokens || 0);
      if (usage.compacted_turns) tokens.compactedTurns = usage.compacted_turns;
      tokens.input = Number(usage.prompt_tokens || tokens.input);
      tokens.output = Number(usage.completion_tokens || tokens.output);
      const reasoningTok = Number(usage.completion_tokens_details?.reasoning_tokens || 0);
      if (reasoningTok) tokens.reasoning = reasoningTok;
      // OpenRouter reports the exact charge in credits (USD).
      if (usage.cost !== undefined && Number.isFinite(Number(usage.cost))) tokens.cost = Number(usage.cost);
    }
    const choice = ev.choices?.[0];
    if (choice?.finish_reason) {
      stopReason = choice.finish_reason;
      finished = true;
    }
    const delta = choice?.delta;
    if (!delta) return;
    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) {
      toolCalls++;
      for (const tc of delta.tool_calls) {
        const idx = Number.isInteger(tc?.index) ? tc.index : 0;
        const entry = tcByIndex.get(idx) || { id: tc?.id || `tc-${idx}`, name: '', arguments: '' };
        if (tc?.id) entry.id = tc.id;
        const fn = tc?.function || {};
        if (fn.name) entry.name += fn.name;
        if (fn.arguments) entry.arguments += fn.arguments;
        tcByIndex.set(idx, entry);
      }
    }
    const reasoning = delta.reasoning_content || delta.reasoning;
    if (reasoning && typeof reasoning === 'string') addThinking(reasoning);
    if (delta.content) {
      if (!localRuntime && !violet) {
        addText(delta.content);
      } else {
        // Parse inline <think>...</think> or <thought>...</thought> emitted by local runtimes
        inlinePending += delta.content;
        while (inlinePending.length) {
          if (!inInlineThink) {
            const openIdx = inlinePending.search(/<(?:think|thought)>/i);
            if (openIdx >= 0) {
              const before = inlinePending.slice(0, openIdx);
              if (before) addText(before);
              const tagLen = inlinePending.slice(openIdx).match(/^<(?:think|thought)>/i)[0].length;
              inlinePending = inlinePending.slice(openIdx + tagLen);
              inInlineThink = true;
              continue;
            }
            const partialIdx = inlinePending.lastIndexOf('<');
            if (partialIdx >= 0 && inlinePending.length - partialIdx < 10 && '<thought>'.startsWith(inlinePending.slice(partialIdx).toLowerCase())) {
              const safe = inlinePending.slice(0, partialIdx);
              if (safe) addText(safe);
              inlinePending = inlinePending.slice(partialIdx);
              break;
            }
            addText(inlinePending);
            inlinePending = '';
          } else {
            const closeIdx = inlinePending.search(/<\/(?:think|thought)>/i);
            if (closeIdx >= 0) {
              const thinkPart = inlinePending.slice(0, closeIdx);
              if (thinkPart) addThinking(thinkPart);
              const tagLen = inlinePending.slice(closeIdx).match(/^<\/(?:think|thought)>/i)[0].length;
              inlinePending = inlinePending.slice(closeIdx + tagLen);
              inInlineThink = false;
              closeThinking();
              continue;
            }
            const partialIdx = inlinePending.lastIndexOf('<');
            if (partialIdx >= 0 && inlinePending.length - partialIdx < 11 && '</thought>'.startsWith(inlinePending.slice(partialIdx).toLowerCase())) {
              const safe = inlinePending.slice(0, partialIdx);
              if (safe) addThinking(safe);
              inlinePending = inlinePending.slice(partialIdx);
              break;
            }
            addThinking(inlinePending);
            inlinePending = '';
          }
        }
      }
    }
    const curLen = fullText.length + (thinkingIdx >= 0 ? blocks[thinkingIdx].text.length : 0);
    if ((violet || localRuntime) && curLen - lastLoopCheckLen >= 160) {
      lastLoopCheckLen = curLen;
      const thinkLoop = thinkingIdx >= 0 && hasRepetitionLoop(blocks[thinkingIdx].text);
      const textLoop = hasRepetitionLoop(fullText);
      if (thinkLoop || textLoop) {
        loopStopped = true;
        const note = '\n\n[Loop guard paused degenerate repetition so you can continue cleanly.]';
        fullText = (fullText.trimEnd() + note).trimStart();
        if (textIdx >= 0) blocks[textIdx].text = fullText;
        else textIdx = blocks.push({ type: 'text', text: fullText }) - 1;
        closeThinking();
        pushSnap();
      }
    }
  };

  const onEvent = anthropic ? onAnthropicEvent : onOpenAIEvent;

  // Parse a complete (non-streamed) JSON reply: some servers ignore stream:true.
  const onJsonReply = (raw) => {
    let j;
    try {
      j = JSON.parse(raw);
    } catch {
      throw new ProviderError('malformed', `Not JSON: ${raw.slice(0, 120)}`, { phase: 'body' });
    }
    if (j?.error || j?.type === 'error') {
      const e = typeof j.error === 'object' ? j.error : { message: String(j.error || 'error') };
      throw new ProviderError(classifyProviderError({ error: e }), e.message || 'error', { phase: 'body' });
    }
    sawEvent = true;
    finished = true;
    if (anthropic && Array.isArray(j?.content)) {
      for (const c of j.content) {
        if (c.type === 'thinking' && c.thinking) addThinking(c.thinking);
        if (c.type === 'text' && c.text) addText(c.text);
        if (c.type === 'tool_use') toolCalls++;
      }
      if (j.usage) onAnthropicEvent({ type: 'message_start', message: { usage: j.usage } });
      stopReason = j.stop_reason || '';
      return;
    }
    const msg = j?.choices?.[0]?.message;
    if (!msg && !j?.choices) throw new ProviderError('malformed', `Unexpected JSON: ${raw.slice(0, 120)}`, { phase: 'body' });
    if (msg?.reasoning_content) addThinking(String(msg.reasoning_content));
    if (Array.isArray(msg?.tool_calls) && msg.tool_calls.length) toolCalls++;
    if (msg?.content) addText(String(msg.content));
    stopReason = j.choices?.[0]?.finish_reason || '';
    if (j.usage) onOpenAIEvent({ usage: j.usage });
  };

  // Ollama's NDJSON stream: {message:{content,thinking}, done, done_reason, prompt_eval_count, eval_count}
  const onOllamaLine = (line) => {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      garbage++;
      return;
    }
    if (!ev || typeof ev !== 'object') {
      garbage++;
      return;
    }
    if (ev.error) {
      const e = { message: String(ev.error) };
      throw new ProviderError(classifyProviderError({ error: e }), e.message, { phase: 'stream' });
    }
    sawEvent = true;
    const msg = ev.message || {};
    if (msg.thinking) addThinking(String(msg.thinking));
    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) toolCalls++;
    if (msg.content) addText(String(msg.content));
    if (ev.prompt_eval_count !== undefined) tokens.input = Number(ev.prompt_eval_count || 0);
    if (ev.eval_count !== undefined) tokens.output = Number(ev.eval_count || 0);
    if (ev.done) {
      finished = true;
      stopReason = ev.done_reason || 'stop';
    }
  };

  const attempt = async (includeUsage) => {
    await guardUrl(url, allowPrivate);
    // A local runtime that is still loading the model sends nothing for a
    // while: say so instead of looking stuck.
    let loadingShown = false;
    const loadingTimer = localRuntime && !probe
      ? setTimeout(() => {
          loadingShown = true;
          pushSnap({ loading: { since: Date.now() } });
        }, envMs('VIRELIA_LOCAL_LOADING_NOTICE_MS', 2500))
      : null;
    loadingTimer?.unref?.();
    let s;
    try {
      s = await openTimedStream(url, { headers, body: makeBody(includeUsage), signal, allowPrivate, timeouts, label });
    } catch (err) {
      clearTimeout(loadingTimer);
      throw err;
    }
    try {
      if (!s.res.ok) clearTimeout(loadingTimer);
      if (!s.res.ok) {
        const text = await s.text(16 * 1024).catch(() => '');
        const kind = classifyProviderError({ status: s.res.status, body: text });
        throw new ProviderError(kind, extractProviderMessage(text) || `HTTP ${s.res.status}`, { status: s.res.status, retryAfterMs: s.retryAfterMs, phase: 'status' });
      }
      if (s.contentType.includes('text/html')) {
        const text = await s.text(4096).catch(() => '');
        throw new ProviderError('malformed', extractProviderMessage(text) || 'HTML page instead of a model stream', { status: s.res.status, phase: 'body' });
      }
      if (ollama) {
        let line = '';
        for (;;) {
          const chunk = await s.next();
          if (chunk === null) break;
          if (loadingTimer) clearTimeout(loadingTimer);
          if (loadingShown) {
            loadingShown = false;
            pushSnap();
          }
          line += chunk;
          const parts = line.split('\n');
          line = parts.pop() ?? '';
          for (const l of parts) if (l.trim()) onOllamaLine(l.trim());
        }
        if (line.trim()) onOllamaLine(line.trim());
        if (!sawEvent) throw new ProviderError(garbage ? 'malformed' : 'empty', garbage ? 'Not an Ollama stream' : 'The stream had no events', { phase: 'body' });
        return;
      }
      if (s.contentType.includes('application/json') && !s.contentType.includes('event-stream')) {
        onJsonReply(await s.text(8 * 1024 * 1024));
        return;
      }
      let buf = '';
      let firstBytes = '';
      const handleLine = (rawLine) => {
        const line = rawLine.trim();
        if (!line || line.startsWith(':') || line.startsWith('event:') || line.startsWith('id:') || line.startsWith('retry:')) return;
        if (!line.startsWith('data:')) {
          garbage++;
          return;
        }
        const payload = line.slice(5).trim();
        if (!payload) return;
        if (payload === '[DONE]') {
          finished = true;
          return;
        }
        let ev;
        try {
          ev = JSON.parse(payload);
        } catch {
          garbage++;
          return;
        }
        if (!ev || typeof ev !== 'object') {
          garbage++;
          return;
        }
        sawEvent = true;
        onEvent(ev);
      };
      while (!loopStopped) {
        const chunk = await s.next();
        if (chunk === null) break;
        if (loadingTimer) clearTimeout(loadingTimer);
        if (loadingShown) {
          loadingShown = false;
          pushSnap();
        }
        if (firstBytes.length < 200) firstBytes += chunk.slice(0, 200 - firstBytes.length);
        buf += chunk;
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const l of lines) {
          handleLine(l);
          if (loopStopped) break;
        }
      }
      if (!loopStopped && buf.trim()) handleLine(buf);
      if (loopStopped) return;
      if (!sawEvent) {
        const head = firstBytes.trim();
        if (garbage || (head && head !== 'data: [DONE]')) {
          throw new ProviderError('malformed', `Not a model stream: ${extractProviderMessage(head).slice(0, 160) || '(unreadable)'}`, { phase: 'body' });
        }
        throw new ProviderError('empty', 'The stream had no events', { phase: 'body' });
      }
    } finally {
      clearTimeout(loadingTimer);
      s.close();
    }
  };

  // ---- attempts with retry
  let includeUsage = !anthropic;
  let retries = 0;
  for (;;) {
    try {
      await attempt(includeUsage);
      break;
    } catch (err) {
      const aborted = err?.name === 'AbortError' || Boolean(signal?.aborted);
      const kind = classifyException(err, { aborted });
      const providerMessage = err instanceof ProviderError ? err.providerMessage : String(err?.message || err);
      // A local runtime answering 503 "Loading model" (llama.cpp, LocalAI):
      // wait for it instead of failing, within the first-byte limit.
      if (localRuntime && !probe && !emitted && !aborted && err?.status === 503 && /load/i.test(providerMessage) && Date.now() - startedAt < (timeouts.firstByteMs || 300_000)) {
        pushSnap({ loading: { since: startedAt } });
        try {
          await sleepAbortable(envMs('VIRELIA_LOCAL_LOADING_POLL_MS', 3000), signal);
        } catch {
          return failedResult(conn, model, 'cancelled', '', { startedAt, blocks, tokens, retries });
        }
        resetState();
        continue;
      }
      // "Ollama" that only speaks the OpenAI API (a proxy): fall back once.
      if (ollama && !emitted && kind === 'not_found' && !/model/i.test(providerMessage)) {
        ollama = false;
        useMode();
        resetState();
        continue;
      }
      // A server that refuses stream_options: retry once without it (free).
      if (kind === 'bad_request' && includeUsage && !emitted && /stream_options|include_usage/i.test(providerMessage)) {
        includeUsage = false;
        resetState();
        continue;
      }
      const canRetry = !aborted && !emitted && retries < retryLimit && isRetryable(kind);
      const delay = canRetry ? backoffDelay(retries + 1, err?.retryAfterMs ?? null) : null;
      if (delay === null) {
        closeThinking();
        if (kind !== 'cancelled' && fullText) {
          const note = `\n\n[stopped: ${userMessage(kind, label, model)}]`;
          if (textIdx >= 0) blocks[textIdx].text += note;
        }
        estimateUsage();
        return failedResult(conn, model, kind, providerMessage, {
          startedAt,
          status: err instanceof ProviderError ? err.status : 0,
          blocks,
          tokens,
          partial: fullText.trim(),
          retries,
        });
      }
      retries++;
      resetState();
      pushSnap({ retry: { attempt: retries, delayMs: delay, errorKind: kind } });
      try {
        await sleepAbortable(delay, signal);
      } catch {
        return failedResult(conn, model, 'cancelled', '', { startedAt, blocks, tokens, retries });
      }
    }
  }

  function estimateUsage() {
    if (tokens.input && tokens.output) return;
    const produced = fullText + blocks.slice(baseBlockCount).filter((b) => b.type === 'thinking').map((b) => b.text || '').join('');
    if (!tokens.input && (fullText || tokens.output)) {
      tokens.input = estimateTokens(JSON.stringify(messages)) + (anthropic && systemPrompt ? estimateTokens(systemPrompt) : 0);
      tokens.estimated = true;
    }
    if (!tokens.output && produced) {
      tokens.output = estimateTokens(produced);
      tokens.estimated = true;
    }
  }

  if (inlinePending) {
    if (inInlineThink) addThinking(inlinePending);
    else addText(inlinePending);
    inlinePending = '';
  }
  const nativeToolCalls = [...tcByIndex.entries()]
    .sort((a, b) => a[0] - b[0])
    .map((x) => x[1])
    .filter((x) => x.name);
  closeThinking();
  if (loopStopped) {
    estimateUsage();
    return {
      ok: false,
      loopStopped: true,
      errorKind: 'loop',
      error: userMessage('loop', label, model),
      agent: conn.label,
      model,
      output: fullText,
      trace: fullText,
      blocks,
      tokens,
      toolCalls: nativeToolCalls,
      elapsedSec: ((Date.now() - startedAt) / 1000).toFixed(1),
      sessionId: null,
    };
  }
  const hasThinking = thinkingIdx >= 0 && String(blocks[thinkingIdx].text || '').trim();
  if (!probe && !fullText.trim() && !toolCalls) {
    estimateUsage();
    return failedResult(conn, model, 'empty', hasThinking ? 'The model only produced thinking, no answer' : `No content (stop reason: ${stopReason || 'none'})`, {
      startedAt,
      blocks,
      tokens,
      retries,
    });
  }
  if (!probe && !finished && localRuntime && (fullText.trim() || nativeToolCalls.length)) {
    // Local runtimes (older llama.cpp, some proxies) may close the stream
    // cleanly without [DONE] or a finish_reason. Text arrived and nothing
    // failed, so take it as complete, but leave a trace. Cloud APIs stay strict.
    console.warn(`[local] ${label} (${model}): stream closed without an end-of-reply marker; treating the reply as complete.`);
    finished = true;
  }
  if (!probe && !finished) {
    // The connection closed without the provider's end-of-reply marker:
    // keep what arrived, but say it is incomplete.
    const note = `\n\n[stopped: ${userMessage('network', label, model)}]`;
    if (textIdx >= 0) blocks[textIdx].text += note;
    estimateUsage();
    return failedResult(conn, model, 'network', 'The stream ended before the reply finished', { startedAt, blocks, tokens, partial: fullText.trim(), retries });
  }
  estimateUsage();
  const output = fullText.trim() || (nativeToolCalls.length ? '' : '(no output)');
  return {
    ok: true,
    agent: conn.id,
    label: conn.label,
    model,
    cwd: '',
    output,
    trace: output,
    blocks,
    tokens,
    toolCalls: nativeToolCalls,
    elapsedSec: ((Date.now() - startedAt) / 1000).toFixed(1),
    sessionId: null,
    ...(stopReason ? { stopReason } : {}),
    ...(['length', 'max_tokens'].includes(stopReason) ? { incomplete: true } : {}),
    ...(retries ? { retries } : {}),
  };
}

/**
 * Run one call on a connection. Besides the provider options:
 *   beforeCall(conn)  return a message to refuse the call (token caps); the
 *                     result is then a failure with errorKind "budget"
 *   onUsage(conn, res, {role, ms})  called after every call, for usage records
 *   usageRole         single | worker | planner | synthesis | summary
 */
export async function runConnection(conn, prompt, cwd = DEFAULT_CWD, opts = {}) {
  if (!conn) throw new Error('Connection not found');
  const refused = opts.beforeCall ? opts.beforeCall(conn) : '';
  if (refused) {
    return {
      ok: false,
      agent: conn.id,
      connId: conn.id,
      label: conn.label,
      model: conn.model || '',
      cwd: '',
      output: refused,
      trace: `[budget] ${refused}`,
      blocks: Array.isArray(opts.initialBlocks) ? opts.initialBlocks : [],
      tokens: { input: 0, output: 0, cached: 0 },
      elapsedSec: '0.0',
      sessionId: null,
      errorKind: 'budget',
      error: refused,
    };
  }
  const t0 = Date.now();
  const res = await runConnectionOnce(conn, prompt, cwd, opts);
  if (opts.onUsage) {
    try {
      opts.onUsage(conn, res, { role: opts.usageRole || 'single', ms: Date.now() - t0 });
    } catch {}
  }
  return res;
}

function chatTranscript(history = [], maxChars = 24_000) {
  const lines = (history || []).map((h) => `${h.role === 'user' ? 'User' : h.role === 'summary' ? 'Summary of earlier turns' : 'Assistant'}: ${h.text}`);
  let out = '';
  for (let i = lines.length - 1; i >= 0 && out.length + lines[i].length < maxChars; i--) out = `${lines[i]}\n\n${out}`;
  return out ? `[Conversation so far]\n${out}[New message]\n` : '';
}

async function runConnectionOnce(conn, prompt, cwd, opts) {
  const tier = opts.tier || 'balanced';
  const budgetProfile = opts.budgetProfile || 'eco';
  if (conn.kind === 'cli') {
    const withSystem = (p) => (opts.systemPrompt ? `[Instructions]\n${opts.systemPrompt}\n\n[User Request]\n${p}` : p);
    // The connection itself can carry the restriction, so planner, fallback
    // and summary calls made from it are covered too.
    const chatOnly = Boolean(opts.chatOnly || conn.chatOnly);
    // A CLI without tools gets the conversation as text when it has no
    // session of its own to resume.
    const freshPrompt = withSystem(chatOnly ? `${chatTranscript(opts.history)}${prompt}` : prompt);
    const fullPrompt = chatOnly && !opts.sessionId ? freshPrompt : withSystem(prompt);
    const spec = resolveTierModel(conn.cliAgent, tier, budgetProfile);
    const cliEffort = ['low', 'medium', 'high'].includes(String(opts.thinking || '').toLowerCase())
      ? String(opts.thinking).toLowerCase()
      : (opts.effort || spec.effort);
    const chosenModel = opts.model || (conn.model && conn.model !== 'CLI default' ? conn.model : null) || spec.model;
    const res = await runAgent(conn.cliAgent, fullPrompt, chatOnly ? conn.chatDir || opts.chatDir : cwd, {
      signal: opts.signal,
      readOnly: opts.readOnly,
      dangerFullAccess: Boolean(opts.dangerFullAccess) && !chatOnly,
      chatOnly,
      ...(chatOnly ? { freshPrompt } : {}),
      sessionId: opts.sessionId,
      cliHome: opts.cliHome,
      server: opts.server,
      model: chosenModel,
      effort: cliEffort,
      tier: spec.tier,
      onProgress: opts.onProgress,
    });
    return { ...res, connId: conn.id, label: conn.label, tier: spec.tier, effort: cliEffort, model: res.model || chosenModel };
  }
  const effectiveConn = opts.model
    ? { ...conn, model: opts.model }
    : tier === 'fast' && conn.fastModel
      ? { ...conn, model: conn.fastModel }
      : tier === 'deep' && conn.deepModel
        ? { ...conn, model: conn.deepModel }
        : conn;
  const res = await runApiProvider(effectiveConn, prompt, opts);
  return { ...res, connId: conn.id, label: conn.label, tier, effort: tier };
}

async function discoverSubscriptionModels(cliKey, cliHome = null) {
  const home = cliUserHome(cliHome);
  const safeReadJson = (p) => {
    try {
      return JSON.parse(readFileSync(p, 'utf8'));
    } catch {
      return null;
    }
  };
  const run = spawnOptionsForCliHome(cliHome);
  const env = {
    ...run.env,
    PATH: `${join(home, '.local', 'bin')}:${process.env.PATH || ''}`,
  };
  const ids = { cwd: homeCwd(cliHome), ...idOptions(run) };

  if (cliKey === 'codex') {
    const cache = safeReadJson(join(home, '.codex', 'models_cache.json'));
    const list = Array.isArray(cache?.models) ? cache.models : [];
    const models = list
      .filter((m) => m?.slug)
      .map((m) => {
        const efforts = Array.isArray(m.supported_reasoning_levels)
          ? m.supported_reasoning_levels.map((r) => String(r.effort || r)).filter(Boolean)
          : ['low', 'medium', 'high'];
        return {
          id: String(m.slug),
          label: String(m.display_name || m.slug),
          ownedBy: 'openai',
          efforts,
        };
      });
    if (models.length) {
      return { ok: true, models, endpoint: 'cache:codex', source: 'live-cache' };
    }
  }

  if (cliKey === 'claude') {
    try {
      const catDir = join(home, '.claude', 'cache', 'model-catalog');
      const files = readdirSync(catDir)
        .filter((f) => /-ccd?\.json$/.test(f))
        .map((f) => ({ f, data: safeReadJson(join(catDir, f)) }))
        .filter((x) => Array.isArray(x.data?.catalog?.config?.models) && x.data.catalog.config.models.length)
        .sort((a, b) => Number(b.data?.fetchedAt || 0) - Number(a.data?.fetchedAt || 0));
      if (files.length) {
        const models = files[0].data.catalog.config.models
          .filter((m) => m?.id)
          .map((m) => {
            const efforts = Array.isArray(m.runtime?.effort_levels)
              ? m.runtime.effort_levels.map(String)
              : Array.isArray(m.thinking?.effort_options)
                ? m.thinking.effort_options.map((o) => String(o.id))
                : ['low', 'medium', 'high'];
            return {
              id: String(m.id),
              label: String(m.name || m.id),
              ownedBy: 'anthropic',
              efforts,
            };
          });
        if (models.length) {
          return { ok: true, models, endpoint: 'cache:claude', source: 'live-cache' };
        }
      }
    } catch {
      // ignore and fall back
    }
  }

  if (cliKey === 'grok') {
    try {
      const bin = existsSync(join(home, '.local', 'bin', 'grok')) ? join(home, '.local', 'bin', 'grok') : 'grok';
      const { stdout } = await execFileAsync(bin, ['models'], { timeout: 6_000, env, ...ids });
      const models = [];
      for (const rawLine of String(stdout || '').split('\n')) {
        const m = rawLine.match(/^\s*[*•-]\s+([A-Za-z0-9._:-]+)/);
        if (m) {
          models.push({
            id: m[1],
            label: m[1],
            ownedBy: 'xai',
            efforts: ['low', 'medium', 'high'],
          });
        }
      }
      if (models.length) {
        return { ok: true, models, endpoint: 'cli:grok', source: 'live-cli' };
      }
    } catch {
      // ignore and fall back
    }
  }

  if (cliKey === 'antigravity') {
    try {
      const bin = existsSync(join(home, '.local', 'bin', 'agy')) ? join(home, '.local', 'bin', 'agy') : 'agy';
      const { stdout } = await execFileAsync(bin, ['models'], { timeout: 10_000, env, ...ids });
      const grouped = new Map();
      const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];
      for (const rawLine of String(stdout || '').split('\n')) {
        const line = rawLine.trim();
        if (!line || line.startsWith('Fetching')) continue;
        const parts = line.split('\t');
        const id = parts[0]?.trim();
        const rawLabel = parts[1]?.trim() || id;
        if (!id || !/^[A-Za-z0-9._:-]+$/.test(id)) continue;
        const em = id.match(/^(.+)-(low|medium|high|xhigh|max)$/);
        if (em) {
          const baseId = em[1];
          const eff = em[2];
          const cleanLabel = rawLabel.replace(/\s*\((?:Low|Medium|High|XHigh|Max)\)\s*$/i, '').trim();
          const entry = grouped.get(baseId) || { id: baseId, label: cleanLabel, ownedBy: 'antigravity', efforts: [] };
          if (!entry.efforts.includes(eff)) entry.efforts.push(eff);
          grouped.set(baseId, entry);
        } else {
          grouped.set(id, { id, label: rawLabel, ownedBy: 'antigravity', efforts: [] });
        }
      }
      const models = Array.from(grouped.values()).map((m) => ({
        ...m,
        efforts: m.efforts.sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b)),
      }));
      if (models.length) {
        return { ok: true, models, endpoint: 'cli:agy', source: 'live-cli' };
      }
    } catch {
      // fall through to bridge HTTP /v1/models or fallback list
    }
  }

  if (SUBSCRIPTION_MODELS[cliKey]) {
    return {
      ok: true,
      models: SUBSCRIPTION_MODELS[cliKey].map((m) => ({ id: m.id, label: m.label, ownedBy: cliKey })),
      endpoint: `fallback:${cliKey}`,
      source: 'fallback',
    };
  }
  return null;
}

export async function discoverModels({ baseUrl, apiKey = '', provider = '', kind = '', cliAgent = '', cliHome = null, allowPrivate } = {}) {
  const t0 = Date.now();
  const cliKey = String(cliAgent || provider || '').toLowerCase();
  if ((!baseUrl && ['codex', 'claude', 'grok', 'antigravity'].includes(cliKey)) || cliKey === 'antigravity') {
    const live = await discoverSubscriptionModels(cliKey, cliHome);
    if (live && live.source !== 'fallback') {
      return { ...live, latencyMs: Date.now() - t0 };
    }
    if (!baseUrl && live) {
      return { ...live, latencyMs: Date.now() - t0 };
    }
  }
  const raw = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!raw) return { ok: false, models: [], error: 'Base URL is required' };
  const headers = {};
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  if (raw === VIOLET_URL && ['violet', 'llamacpp'].includes(provider)) {
    try {
      const models = await violetCatalog();
      return {ok:true, models, endpoint:raw, latencyMs:Date.now()-t0};
    } catch (err) {
      if (provider === 'violet') return {ok:false, models:[], error:err.message};
    }
  }
  try {
    await guardUrl(raw, typeof allowPrivate === 'boolean' ? allowPrivate : connAllowsPrivate({ provider }));
  } catch (err) {
    return { ok: false, models: [], error: err.message, latencyMs: Date.now() - t0 };
  }
  if (kind === 'anthropic' || provider === 'anthropic') return discoverAnthropicModels(raw, apiKey, t0);
  // A local runtime: identify it and read per-model metadata (context, size,
  // chat vs embedding). Embedding/rerank models are returned separately so
  // chat pickers don't offer them.
  if (typeof allowPrivate === 'boolean' ? allowPrivate : connAllowsPrivate({ provider })) {
    const rt = await checkLocalRuntime(raw).catch(() => null);
    if (rt && rt.status !== 'offline' && (rt.models?.length || rt.status !== 'online')) {
      const label = (m) => (m.description ? `${m.id} (${m.description})` : m.id);
      return {
        ok: rt.models.length > 0,
        models: rt.models.map((m) => ({ id: m.id, label: label(m), ownedBy: rt.runtime, contextWindow: m.contextWindow || 0 })),
        otherModels: Object.entries(rt.modelMeta || {})
          .filter(([, m]) => m.kind !== 'chat')
          .map(([id, m]) => ({ id, kind: m.kind })),
        modelMeta: rt.modelMeta,
        runtime: rt.runtime,
        runtimeLabel: rt.label,
        version: rt.version,
        status: rt.status,
        endpoint: raw,
        latencyMs: Date.now() - t0,
        ...(rt.models.length ? {} : { error: rt.status === 'needs_key' ? `${rt.label} needs an API key to list its models.` : rt.status === 'loading' ? `${rt.label} is still loading its model; try again in a moment.` : `${rt.label} has no chat models (only embedding/rerank models were found).` }),
      };
    }
  }
  // 1) Try standard OpenAI-compatible /models endpoint
  const modelsUrl = raw.endsWith('/models') ? raw : `${raw}/models`;
  try {
    const res = await fetch(modelsUrl, { redirect:"error", headers, signal: AbortSignal.timeout(3000) });
    if (res.ok) {
      const data = await res.json().catch(() => ({}));
      const list = Array.isArray(data.data) ? data.data : Array.isArray(data.models) ? data.models : [];
      const models = list
        .map((m) => ({
          id: String(m.id || m.name || '').trim(),
          label: String(m.id || m.name || '').trim(),
          ownedBy: m.owned_by || '',
        }))
        .filter((m) => m.id)
        .slice(0, 120);
      if (models.length) {
        return { ok: true, models, endpoint: modelsUrl, latencyMs: Date.now() - t0 };
      }
    }
  } catch {
    // Fall through to Ollama native tags
  }

  // 2) Fallback: Ollama native /api/tags endpoint
  const rootUrl = raw.replace(/\/v1$/i, '');
  const tagsUrl = `${rootUrl}/api/tags`;
  if (provider === 'ollama' || /:11434\b/.test(raw) || /ollama/i.test(raw)) {
    try {
      const res = await fetch(tagsUrl, { redirect: 'error', headers, signal: AbortSignal.timeout(3000) });
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        const models = (data.models || [])
          .map((m) => ({
            id: String(m.name || m.model || '').trim(),
            label: m.size ? `${m.name} (${(m.size / 1e9).toFixed(1)} GB)` : String(m.name || ''),
          }))
          .filter((m) => m.id);
        return { ok: true, models, endpoint: tagsUrl, latencyMs: Date.now() - t0 };
      }
    } catch {
      // ignore
    }
  }

  return {
    ok: false,
    models: [],
    endpoint: modelsUrl,
    latencyMs: Date.now() - t0,
    error: `Could not list models from ${modelsUrl}`,
  };
}

// Anthropic's catalog: GET /v1/models with x-api-key + anthropic-version (not
// Bearer), paginated with after_id. The preset base URL has no /v1.
async function discoverAnthropicModels(raw, apiKey, t0) {
  const root = raw.replace(/\/models$/, '').replace(/\/v1$/, '');
  const endpoint = `${root}/v1/models`;
  const headers = { 'anthropic-version': '2023-06-01', ...(apiKey ? { 'x-api-key': apiKey } : {}) };
  const models = [];
  let after = '';
  try {
    for (let page = 0; page < 5; page++) {
      const res = await fetch(`${endpoint}?limit=100${after ? `&after_id=${encodeURIComponent(after)}` : ''}`, {
        redirect: 'error',
        headers,
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => '');
        const errorKind = classifyProviderError({ status: res.status, body });
        return { ok: false, models: [], endpoint, errorKind, latencyMs: Date.now() - t0, error: `${userMessage(errorKind, 'Anthropic')} (HTTP ${res.status}: ${extractProviderMessage(body).slice(0, 200)})` };
      }
      const data = await res.json().catch(() => ({}));
      for (const m of Array.isArray(data.data) ? data.data : []) {
        if (m?.id) models.push({ id: String(m.id), label: String(m.display_name || m.id), ownedBy: 'anthropic' });
      }
      if (!data.has_more || !data.last_id) break;
      after = data.last_id;
    }
  } catch (err) {
    const errorKind = classifyException(err);
    return { ok: false, models: [], endpoint, errorKind, latencyMs: Date.now() - t0, error: `${userMessage(errorKind, 'Anthropic')} (${err.message})` };
  }
  if (!models.length) return { ok: false, models: [], endpoint, errorKind: 'empty', latencyMs: Date.now() - t0, error: `No models listed at ${endpoint}` };
  return { ok: true, models, endpoint, latencyMs: Date.now() - t0 };
}

/**
 * Find model runtimes on this machine (and the owner's extra hosts) and what
 * they serve: see local-discovery.mjs. `runtimes` keeps the old flat shape
 * (provider, label, baseUrl, models) for existing callers.
 */
export async function scanLocalRuntimes(opts = {}) {
  if (isHosted()) throw hostedRefusal('Local model discovery');
  return scanLocal(opts);
}

export async function testConnection(conn, cliHome = '/root') {
  const t0 = Date.now();
  if (!conn) return { ok: false, error: 'Connection not found' };
  if (conn.provider === 'antigravity') {
    // Test the authenticated bridge itself. The picker groups effort variants under a base ID.
    const result = await discoverModels({baseUrl:conn.baseUrl, apiKey:conn.apiKey});
    const ok = result.ok && result.models.some(m => m.id === conn.model ||
      m.id.replace(/-(low|medium|high|xhigh|max)$/, '') === conn.model);
    return {ok, latencyMs:Date.now()-t0, ...(ok ? {detail:'Subscription model listed'} : {error:result.error || 'Model unavailable'})};
  }
  if (conn.provider === 'violet') {
    const result = await discoverModels(conn);
    const ok = result.ok && result.models.some(m => m.id === conn.model);
    return {ok, latencyMs:Date.now()-t0, ...(ok ? {detail:'Local profile available'} : {error:result.error || 'Profile unavailable'})};
  }
  if (conn.kind === 'cli') {
    if (cliInstalled(conn.cliAgent, { fresh: true }).installed) await refreshCliAuthStatus(conn.cliAgent, cliHome, { force: true }).catch(() => {});
    const st = cliConnectionStatus(conn.cliAgent, cliHome, { fresh: true });
    if (st.state === 'not_installed') return { ok: false, latencyMs: Date.now() - t0, errorKind: 'unavailable', state: st.state, error: st.detail };
    if (st.state !== 'signed_in') {
      return { ok: false, latencyMs: Date.now() - t0, errorKind: 'auth', state: st.state, error: `${conn.label}: not signed in yet. Click Connect subscription.` };
    }
    const auth = { detail: st.detail };
    try {
      const runner = RUNNERS[conn.cliAgent];
      const { stdout } = await execFileAsync(runner.bin, ['--version'], { timeout: 5_000, cwd: homeCwd(cliHome), ...spawnOptionsForCliHome(cliHome) });
      return { ok: true, latencyMs: Date.now() - t0, detail: `${auth.detail} (${stdout.trim().split('\n')[0]})` };
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - t0, error: err.message };
    }
  }

  // A real 1-token streamed call through the same transport as chat, so Test
  // fails exactly when chat would (bad key, unknown model, HTML from a proxy,
  // a hung server) and says which kind of failure it was.
  const r = await streamProvider(conn, '', { probe: true });
  const latencyMs = Date.now() - t0;
  if (r.ok) return { ok: true, latencyMs, detail: `Connected (${r.model})` };
  return {
    ok: false,
    latencyMs,
    errorKind: r.errorKind,
    error: r.providerMessage ? `${r.error} (${r.providerMessage.slice(0, 200)})` : r.error,
    providerMessage: r.providerMessage,
  };
}

export function parseDynamicPlan(raw, validIds) {
  const match = String(raw || '').match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const obj = JSON.parse(match[0]);
    if (!['single', 'parallel', 'pipeline'].includes(obj.strategy)) return null;
    if (!Array.isArray(obj.steps) || !obj.steps.length) return null;
    const steps = obj.steps
      .filter((s) => validIds.has(s?.agent) && typeof s?.task === 'string' && s.task.trim())
      .slice(0, 4)
      .map((s) => ({
        agent: s.agent,
        task: s.task.trim(),
        tier: ['fast', 'balanced', 'deep'].includes(s.tier) ? s.tier : null,
      }));
    if (!steps.length) return null;
    return { strategy: obj.strategy, reason: String(obj.reason || ''), steps };
  } catch {
    return null;
  }
}

function pickBestWorkerForDomain(activeWorkers, domain, { limits = {}, usageView = {}, subscriptionAware = true, tier = 'balanced' } = {}) {
  const hasQuotaSignal =
    subscriptionAware &&
    activeWorkers.some((w) => {
      const u = usageView[w.id];
      const q = w.kind === 'cli' && w.cliAgent ? limits[w.cliAgent] : null;
      return Boolean(u?.cooldown || u?.pct != null || (u?.recentFails || 0) > 0 || q?.maxPct != null);
    });
  if (!hasQuotaSignal) {
    const matchers = {
      media: [(w) => w.cliAgent === 'grok', (w) => w.provider === 'xai'],
      research: [(w) => w.role === 'research', (w) => w.cliAgent === 'grok'],
      ops: [(w) => w.cliAgent === 'codex', (w) => w.role === 'coding', (w) => w.cliAgent === 'grok'],
      code: [(w) => w.cliAgent === 'codex', (w) => w.role === 'coding', (w) => w.role === 'architecture', (w) => w.cliAgent === 'claude'],
      general: [(w) => w.cliAgent === 'grok', (w) => w.role === 'general', (w) => w.role === 'research'],
    };
    for (const fn of matchers[domain] || matchers.general) {
      const hit = activeWorkers.find(fn);
      if (hit) return hit;
    }
    return activeWorkers[0];
  }
  const affinity = (w) => {
    const model = String(w.model || '').toLowerCase();
    let s = 0;
    if (domain === 'media' && (w.cliAgent === 'grok' || w.provider === 'xai')) s += 40;
    else if (domain === 'research' && (w.role === 'research' || w.cliAgent === 'grok')) s += 38;
    else if (domain === 'ops' && (w.cliAgent === 'codex' || w.role === 'coding')) s += 34;
    else if (domain === 'code') {
      if (w.cliAgent === 'codex' || w.role === 'coding') s += 38;
      if (w.cliAgent === 'claude' || w.role === 'architecture') s += 34;
      if (model.includes('qwen') || model.includes('deepseek')) s += 28;
    } else if (w.cliAgent === 'grok' || w.role === 'general' || w.role === 'research') {
      s += 28;
    }
    if (tier === 'deep' && (w.cliAgent === 'claude' || w.provider === 'antigravity' || model.includes('deepseek'))) s += 14;
    return s;
  };
  return (
    activeWorkers
      .map((w) => ({ w, score: scoreWorkerHeadroom(w, { limits, usageView }) + affinity(w) }))
      .sort((a, b) => b.score - a.score)[0]?.w || activeWorkers[0]
  );
}

// The session summary (if any) and the last user/assistant exchange: enough
// for a reviewer step to resolve "it" / "that" without the whole history.
export function lastExchange(history = []) {
  const items = Array.isArray(history) ? history : [];
  const summary = items.filter((m) => m.role === 'summary');
  const live = items.filter((m) => m.role === 'user' || m.role === 'assistant');
  let i = live.length - 1;
  while (i >= 0 && live[i].role !== 'user') i--;
  return [...summary, ...(i >= 0 ? live.slice(i) : [])];
}

export function isStickyFollowUp(goal) {
  const text = String(goal || '').trim();
  if (!text || text.length > 170) return false;
  const lower = text.toLowerCase();
  if (/\b(generate|create|draw)\b[\s\S]{0,30}\b(photo|image|video)\b/.test(lower)) return false;
  return /^(and |now |also |ok |okay |yes|no|great|nice|thanks|why|how|wait|make it|fix it|fix that|do it|do that|try again|continue|go ahead|explain|update it|shorter|longer|darker|lighter|more |less |add |change |remove |push |commit |test |run it)/i.test(
    lower,
  ) || /\b(it|that|this|above|previous|same)\b/.test(lower);
}

// Steps a plan may have: Settings > maxSteps (default 4, 1-6), lower on
// cheaper budget profiles. Applies to planner plans and councils alike.
export function planStepCap(orchestrator = {}, budgetProfile = 'eco') {
  const n = Math.round(Number(orchestrator.maxSteps) || 4);
  const set = Math.max(1, Math.min(6, n));
  if (budgetProfile === 'always_fast') return Math.min(set, 2);
  if (budgetProfile === 'eco') return Math.min(set, 3);
  return set;
}

const NO_FALLBACK = new Set(['budget', 'cancelled', 'loop']);
const brief = (res) => String(res?.error || res?.output || '').replace(/\s+/g, ' ').trim().slice(0, 200);

/**
 * Auto: plan, run and combine one turn across the user's connections.
 *
 * Routing only uses connections that are enabled and (for subscriptions)
 * installed and signed in, and leaves out connections whose circuit breaker
 * is open (health.mjs) unless nothing else is left.
 *
 * Failures are handled by kind (provider-errors.mjs):
 *   auth / quota / not_found   the connection is skipped for the rest of the
 *                              run and cools down for later runs; next candidate
 *   rate_limit / server / timeout / network / ...   next candidate
 *   context_length             retry once with a smaller history share, then a
 *                              connection with a larger context window
 *   bad_request / blocked      no fallback: the same request fails anywhere
 *   budget / cancelled / loop  stop
 * A fallback is never a connection that is already part of this plan, so a
 * council never has the same model answering twice.
 *
 * Pipelines return the last successful step's answer; only parallel plans
 * with two or more answers (or a plan with "synthesize": true) pay for a
 * synthesis call. Returns {plan, results, final, sessions, lastWorkerId,
 * skipped, overhead}: `skipped` lists failed or left-out members with the
 * reason, `overhead` the planner and synthesis calls (for token totals).
 */
export async function orchestrateDynamic(
  goal,
  cwd,
  {
    connections = [],
    orchestrator = {},
    history = [],
    sessions = {},
    lastWorkerId = null,
    forceTier = null,
    thinking = '',
    server = null,
    readOnly = false,
    cliHome = '/root',
    signal,
    onPlan,
    onStep,
    onUsage,
    beforeCall,
    limits = {},
    usageView = {},
    skillsPromptFor = null,
    cacheKey = '',
    healthScope = '',
    health = connectionHealth,
  } = {},
) {
  // Every call below (workers, fallbacks, planner, synthesis) is counted in
  // usage and checked against the token caps before it is made.
  const accounting = (role) => ({ onUsage, beforeCall, usageRole: role, historyTokenBudget: orchestrator.historyTokenBudget || 0 });
  const isRemoteServer = Boolean(server && server.type === 'ssh' && server.host);
  const enabled = connections.filter((c) => autoEligible(c, { cliHome, remote: isRemoteServer }));
  if (!enabled.length) {
    return {
      plan: { strategy: 'single', tier: 'fast', reason: 'No active connections', steps: [] },
      results: [],
      final: 'No connected AI providers or subscriptions yet. Open the **Connections** tab to sign in with a subscription or add an API key.',
      sessions: { ...sessions },
      lastWorkerId: null,
      skipped: [],
      overhead: [],
    };
  }

  const byId = new Map(enabled.map((c) => [c.id, c]));
  const workers = (orchestrator.workerIds || []).map((id) => byId.get(id)).filter(Boolean);
  if (Array.isArray(orchestrator.workerIds) && !workers.length)
    throw Error('Select at least one available worker in Settings to use Auto.');
  const activeWorkers = workers.length ? workers : enabled;
  const systemPrompt = orchestrator.systemPrompt || '';
  const budgetProfile = forceTier === 'fast' ? 'always_fast' : forceTier === 'deep' ? 'deep' : orchestrator.budgetProfile || 'eco';
  const skipPlannerEnabled = orchestrator.skipPlannerOnSimple !== false;
  const nextSessions = { ...sessions };
  const stepCap = planStepCap(orchestrator, budgetProfile);

  // ---- health
  const runSkip = new Map(); // connId -> {kind, error}: unusable for the rest of this run
  const usable = (c) => Boolean(c) && !runSkip.has(c.id) && health.available(healthScope, c.id);
  const skipped = [];
  const fallbacks = [];
  const overhead = [];
  const coolingNote = (c) => {
    const h = health.snapshot(healthScope, c.id);
    return `cooling down after ${h.kind || 'repeated'} errors`;
  };
  // Workers Auto routes to: the healthy ones, or all of them if none is.
  const healthyWorkers = activeWorkers.filter(usable);
  const routable = healthyWorkers.length ? healthyWorkers : activeWorkers;
  // Shown as skipped when they would have been council / pipeline members.
  const cooling = healthyWorkers.length
    ? activeWorkers
        .filter((w) => !healthyWorkers.includes(w))
        .map((w) => ({ connId: w.id, label: w.label, errorKind: health.snapshot(healthScope, w.id).kind || 'unknown', error: `skipped: ${coolingNote(w)}`, replacedBy: null }))
    : [];
  const workerById = new Map(routable.map((c) => [c.id, c]));
  const configuredPlanner = byId.get(orchestrator.plannerId);
  const planner = usable(configuredPlanner) ? configuredPlanner : routable[0];
  const configuredFallbacks = (orchestrator.fallbackIds || []).map((id) => byId.get(id)).filter(Boolean);
  // Configured fallbacks first, then any other active worker.
  const fallbackPool = [...configuredFallbacks, ...activeWorkers.filter((w) => !configuredFallbacks.some((f) => f.id === w.id))];

  const classification = classifyTaskComplexity(goal, { budgetProfile, skipPlannerEnabled });
  if (forceTier && ['fast', 'balanced', 'deep'].includes(forceTier)) {
    classification.tier = forceTier;
  }

  const call = async (conn, taskPrompt, tier, ctx, share, historyCap = 0) => {
    health.begin(healthScope, conn.id);
    const sessKey = conn.kind === 'cli' ? conn.cliAgent : conn.id;
    const skillText = typeof skillsPromptFor === 'function' ? skillsPromptFor(conn, taskPrompt) : '';
    const effectiveSys = [systemPrompt, skillText].filter(Boolean).join('\n\n');
    const res = await runConnection(conn, taskPrompt, cwd, {
      ...accounting('worker'),
      ...(historyCap ? { historyTokenBudget: historyCap } : {}),
      historyShare: share,
      cacheKey,
      signal,
      readOnly: typeof ctx.readOnly === 'boolean' ? ctx.readOnly : readOnly,
      cliHome,
      server,
      history: ctx.history || history,
      systemPrompt: effectiveSys,
      orchestrator,
      tier,
      budgetProfile,
      thinking,
      sessionId: nextSessions[sessKey] || null,
      onProgress: (t, snap) => onStep && onStep(conn.label, t, snap),
    });
    if (res.sessionId) nextSessions[sessKey] = res.sessionId;
    if (res.ok) health.success(healthScope, conn.id);
    else if (!signal?.aborted) health.failure(healthScope, conn.id, res.errorKind || 'unknown', brief(res));
    return res;
  };

  const leftOut = (conn, kind, error) => ({
    ok: false,
    agent: conn.id,
    connId: conn.id,
    label: conn.label,
    model: conn.model || '',
    output: error,
    trace: `[skipped] ${error}`,
    blocks: [],
    tokens: { input: 0, output: 0, cached: 0 },
    elapsedSec: '0.0',
    sessionId: null,
    errorKind: kind,
    error,
  });

  // `ctx` narrows what a step sees (S13): council members take a share of
  // the history budget, later pipeline steps only the last exchange.
  // `ctx.exclude` holds the plan's other members: never used as fallbacks.
  const runWithFallback = async (conn, taskPrompt, stepTier, ctx = {}) => {
    const tier = forceTier || stepTier || classification.tier;
    const exclude = ctx.exclude || new Set();
    const baseShare = ctx.historyShare || 1;
    const tried = new Set();
    let minWindow = 0;
    const nextCandidate = (current) =>
      fallbackPool.find(
        (fb) =>
          fb.id !== current.id &&
          !tried.has(fb.id) &&
          !exclude.has(fb.id) &&
          usable(fb) &&
          (!minWindow || (fb.kind !== 'cli' && contextWindowFor(fb) > minWindow)),
      );
    const switchTo = async (from, kind, why, next) => {
      skipped.push({ connId: from.id, label: from.label, errorKind: kind, error: why, replacedBy: next.label });
      fallbacks.push(`${from.label} -> ${next.label} (${kind})`);
      if (onStep) await onStep(next.label, `${from.label} unavailable (${kind}), failing over to ${next.label}...`, null);
    };

    let current = conn;
    let res;
    if (!usable(current)) {
      // Known bad: failed hard earlier in this run, or its breaker is open.
      tried.add(current.id);
      const kind = runSkip.get(current.id)?.kind || health.snapshot(healthScope, current.id).kind || 'unknown';
      const why = runSkip.has(current.id) ? `skipped: ${runSkip.get(current.id).error || kind} earlier in this turn` : `skipped: ${coolingNote(current)}`;
      const next = nextCandidate(current);
      if (next) {
        await switchTo(current, kind, why, next);
        current = next;
      } else if (runSkip.has(current.id)) {
        return leftOut(current, kind, why);
      }
    }
    const share = baseShare;
    let shrunk = false;
    res = await call(current, taskPrompt, tier, ctx, share);
    for (;;) {
      if (res.ok || signal?.aborted) break;
      const kind = res.errorKind || 'unknown';
      if (NO_FALLBACK.has(kind)) break;
      if (HARD_KINDS.has(kind)) runSkip.set(current.id, { kind, error: brief(res) });
      const sentHistory = historyTokens(ctx.history || history);
      if (kind === 'context_length' && !shrunk && current.kind !== 'cli' && sentHistory > 512) {
        // Same model, much less history (older turns folded into a digest):
        // usually enough, and keeps the plan. Pointless when the request is
        // long without any history.
        shrunk = true;
        const had = historyBudget(contextWindowFor(current), {
          systemTokens: estimateTokens(systemPrompt),
          promptTokens: estimateTokens(taskPrompt),
          cap: orchestrator.historyTokenBudget || 0,
        }) * share;
        // streamProvider applies the share again, so the cap is per full share.
        const cap = Math.max(256, Math.floor((Math.min(sentHistory, had) * 0.4) / share));
        if (onStep) await onStep(current.label, `${current.label}: conversation too long, retrying with a shorter history...`, null);
        res = await call(current, taskPrompt, tier, ctx, share, cap);
        continue;
      }
      if (kind === 'context_length') minWindow = Math.max(minWindow, contextWindowFor(current));
      else if (!shouldFallback(kind)) break;
      tried.add(current.id);
      const next = nextCandidate(current);
      if (!next) break;
      await switchTo(current, kind, brief(res), next);
      current = next;
      shrunk = false;
      res = await call(current, taskPrompt, tier, ctx, share);
    }
    return res;
  };

  // ---- plan
  let plan;
  const stickyConn = lastWorkerId ? workerById.get(lastWorkerId) : null;
  const subscriptionAware = orchestrator.subscriptionAwareRouting !== false;
  const deterministic = (why = '', avoidId = '') => {
    // Healthy workers first, and not the planner that just failed.
    const pool = routable.filter((c) => usable(c) && c.id !== avoidId);
    const chosen = pickBestWorkerForDomain(pool.length ? pool : routable, classification.domain, {
      limits,
      usageView,
      subscriptionAware,
      tier: classification.tier,
    });
    return {
      strategy: 'single',
      tier: classification.tier,
      reason: `${why}${classification.reason} -> ${chosen.label}`,
      steps: [{ agent: chosen.id, label: chosen.label, tier: classification.tier, task: goal }],
    };
  };

  if (orchestrator.strategy === 'team' && routable.length >= 2) {
    const researcher = pickBestWorkerForDomain(routable, 'research', { limits, usageView, subscriptionAware, tier: 'fast' });
    const builder = pickBestWorkerForDomain(routable, 'code', { limits, usageView, subscriptionAware, tier: classification.tier });
    const revPool = routable.filter((w) => w.id !== builder.id);
    const reviewer = pickBestWorkerForDomain(revPool.length ? revPool : routable, 'general', { limits, usageView, subscriptionAware, tier: 'balanced' });
    plan = {
      strategy: 'pipeline',
      teamMode: true,
      tier: classification.tier,
      reason: `Multi-agent subscription team: ${researcher.label} (research) -> ${builder.label} (build) -> ${reviewer.label} (review)`,
      steps: [
        {
          agent: researcher.id,
          label: `${researcher.label} · Research`,
          tier: 'fast',
          readOnly: true,
          task: `Gather concise technical context, key files, constraints, and edge cases for this goal (bullet points, no file edits):\n\n${goal}`,
        },
        {
          agent: builder.id,
          label: `${builder.label} · Build`,
          tier: classification.tier,
          readOnly,
          task: `Implement or solve this goal completely and cleanly in ${cwd}:\n\n${goal}`,
        },
        {
          agent: reviewer.id,
          label: `${reviewer.label} · Review`,
          tier: 'balanced',
          readOnly: true,
          task: `Review the previous step's work for bugs, edge cases, or gaps and produce the verified final answer for this goal:\n\n${goal}`,
        },
      ],
    };
  } else if (orchestrator.strategy === 'parallel' && routable.length > 1) {
    const members = routable.slice(0, stepCap);
    skipped.push(...cooling);
    plan = {
      strategy: 'parallel',
      tier: classification.tier,
      reason: `Parallel council (${classification.tier} tier) across ${members.map((w) => w.label).join(', ')}`,
      steps: members.map((w) => ({ agent: w.id, label: w.label, tier: classification.tier, task: goal })),
    };
  } else if (orchestrator.strategy === 'pipeline') {
    const pipeWorkers = (orchestrator.pipelineIds || []).map((id) => workerById.get(id)).filter(Boolean);
    const chosen = (pipeWorkers.length ? pipeWorkers : routable.slice(0, 2)).slice(0, stepCap);
    skipped.push(...cooling.filter((c) => (orchestrator.pipelineIds || []).includes(c.connId)));
    // Per-step tiers from Settings (pipelineTiers), else the task's tier.
    const tiers = Array.isArray(orchestrator.pipelineTiers) ? orchestrator.pipelineTiers : [];
    plan = {
      strategy: 'pipeline',
      tier: classification.tier,
      reason: `Custom pipeline (${classification.tier} tier): ${chosen.map((w) => w.label).join(' -> ')}`,
      steps: chosen.map((w, idx) => ({
        agent: w.id,
        label: w.label,
        tier: ['fast', 'balanced', 'deep'].includes(tiers[idx]) ? tiers[idx] : classification.tier,
        task: idx === 0 ? goal : `Review the previous step's answer to this request. Fix mistakes, fill gaps, and reply with the corrected, complete final answer only (no review notes).\n\nRequest:\n${goal}`,
      })),
    };
  } else if (routable.length === 1) {
    plan = {
      strategy: 'single',
      tier: classification.tier,
      fastPath: true,
      reason: `${classification.reason} -> ${routable[0].label}`,
      steps: [{ agent: routable[0].id, label: routable[0].label, tier: classification.tier, task: goal }],
    };
  } else if (stickyConn && skipPlannerEnabled && classification.domain !== 'multi' && isStickyFollowUp(goal)) {
    // Sticky follow-up: preserve warm CLI session & prompt cache!
    plan = {
      strategy: 'single',
      tier: classification.tier,
      fastPath: true,
      sticky: true,
      reason: `Sticky follow-up on warm ${stickyConn.label} session (${classification.tier} tier)`,
      steps: [{ agent: stickyConn.id, label: stickyConn.label, tier: classification.tier, task: goal }],
    };
  } else if (classification.skipPlanner) {
    plan = { ...deterministic(), fastPath: true };
  } else {
    if (onStep) await onStep(planner.label, `Planning (${classification.tier} task) with fast planner...`, null);
    const workerDesc = routable.map((w) => `- ${w.id} (${w.label}, kind=${w.kind}, role=${w.role})`).join('\n');
    const digest = historyDigest(history, { chars: 1500 });
    const lastLabel = lastWorkerId ? byId.get(lastWorkerId)?.label : '';
    const plannerPrompt =
      `You are the Token-Efficient AI Orchestrator. Pick the cheapest sufficient plan using ONLY these worker IDs.\n` +
      `Tier rules: use "fast" for simple lookups/research/summaries, "balanced" for normal coding/features, and "deep" ONLY for hard architecture/security/multi-system bugs.\n` +
      `Use at most ${stepCap} steps. "pipeline" runs steps in order and the LAST step's reply is the answer; "parallel" asks several workers and merges their answers.\n` +
      `Available workers:\n${workerDesc}\n\n` +
      (digest ? `Conversation so far (digest; the request may refer to it):\n${digest}\n${lastLabel ? `The previous reply came from ${lastLabel}.\n` : ''}\n` : '') +
      `Reply ONLY with valid JSON (no markdown):\n` +
      `{"strategy":"single"|"parallel"|"pipeline","reason":"short reason","steps":[{"agent":"<worker_id>","tier":"fast"|"balanced"|"deep","task":"concise sub-prompt"}]}\n\n` +
      `User request:\n${goal}`;
    health.begin(healthScope, planner.id);
    const planRes = await runConnection(planner, plannerPrompt, cwd, {
      ...accounting('planner'),
      signal,
      readOnly: true,
      cliHome,
      tier: 'fast',
      budgetProfile: 'always_fast',
    });
    overhead.push({ role: 'planner', connId: planner.id, label: planner.label, model: planRes.model, ok: planRes.ok, tokens: planRes.tokens, elapsedSec: planRes.elapsedSec, errorKind: planRes.errorKind });
    if (planRes.ok) health.success(healthScope, planner.id);
    else if (!signal?.aborted) {
      health.failure(healthScope, planner.id, planRes.errorKind || 'unknown', brief(planRes));
      if (HARD_KINDS.has(planRes.errorKind)) runSkip.set(planner.id, { kind: planRes.errorKind, error: brief(planRes) });
    }
    const parsed = planRes.ok ? parseDynamicPlan(planRes.output, new Set(routable.filter(usable).map((w) => w.id))) : null;
    if (parsed) {
      let steps = parsed.steps.slice(0, stepCap);
      // A council of the same worker twice is one answer paid for twice.
      if (parsed.strategy === 'parallel') steps = steps.filter((s, i) => steps.findIndex((x) => x.agent === s.agent) === i);
      plan = {
        ...parsed,
        strategy: steps.length > 1 ? parsed.strategy : 'single',
        tier: classification.tier,
        steps: steps.map((s) => ({
          ...s,
          tier: forceTier || s.tier || classification.tier,
          label: byId.get(s.agent)?.label || s.agent,
        })),
      };
    } else {
      // Planner failed or answered with something unusable: plan by rules.
      const why = !planRes.ok
        ? `Planner ${planner.label} failed (${planRes.errorKind || 'error'}); routed by rules: `
        : 'Planner reply was not a usable plan; routed by rules: ';
      plan = deterministic(why, planRes.ok ? '' : planner.id);
    }
  }

  if (onPlan) await onPlan(plan);
  const done = (extra) => {
    if (fallbacks.length) {
      plan = { ...plan, reason: `${plan.reason} · fell back: ${fallbacks.join(', ')}`, fallbacks: [...fallbacks] };
    }
    return { plan, sessions: nextSessions, skipped, overhead, ...extra };
  };
  if (signal?.aborted) return done({ results: [], final: 'Cancelled.', lastWorkerId });

  const members = new Set(plan.steps.map((s) => s.agent));
  let results = [];
  if (plan.strategy === 'parallel' && plan.steps.length > 1) {
    let gpu = Promise.resolve();
    const exclude = members;
    results = await Promise.all(
      plan.steps.map((s) => {
        const conn = byId.get(s.agent) || routable[0];
        // Members share one turn's budget: each gets half the history room.
        const run = () => runWithFallback(conn, s.task, s.tier, { historyShare: 0.5, exclude });
        if (conn.provider !== 'violet') return run();
        gpu = gpu.then(run);
        return gpu;
      }),
    );
  } else {
    let prev = '';
    const multi = plan.steps.length > 1;
    for (let i = 0; i < plan.steps.length; i++) {
      if (signal?.aborted) break;
      const step = plan.steps[i];
      const conn = byId.get(step.agent) || routable[0];
      const last = multi && i === plan.steps.length - 1;
      const finalNote = last && plan.strategy !== 'pipeline' ? `\n\nYour reply is the final answer shown to the user: give the complete answer, not notes about earlier steps.` : '';
      // Without a previous answer (first step, or it failed), a later step
      // works from the original request.
      const stepPrompt = prev
        ? `${step.task}${finalNote}\n\nPrevious step's answer:\n${compressHandoff(prev, 24_000)}`
        : i > 0
          ? goal
          : step.task;
      const r = await runWithFallback(conn, stepPrompt, step.tier, { exclude: members, ...(i > 0 && prev ? { history: lastExchange(history) } : {}) });
      results.push(r);
      if (r.ok) prev = r.output;
      if (!r.ok && NO_FALLBACK.has(r.errorKind)) break;
    }
  }

  // Failed members whose turn others covered are reported as skipped, not
  // as the answer.
  const succeeded = results.filter((r) => r.ok);
  if (succeeded.length && succeeded.length < results.length) {
    for (const r of results) {
      if (!r.ok) skipped.push({ connId: r.connId, label: r.label, errorKind: r.errorKind || 'unknown', error: brief(r), replacedBy: null });
    }
    results = succeeded;
  }
  const lastOk = succeeded[succeeded.length - 1];
  const finalWorkerId = lastOk?.connId || results[results.length - 1]?.connId || lastWorkerId || null;

  const wantsSynthesis = plan.strategy === 'parallel' ? plan.synthesize !== false : plan.synthesize === true;
  if (succeeded.length < 2 || !wantsSynthesis) {
    // A pipeline's answer is its last step; a lone survivor is used as is.
    const final = lastOk ? lastOk.output : results[results.length - 1]?.output || '';
    return done({ results, final, lastWorkerId: finalWorkerId });
  }

  const combined = results.map((r) => `## ${r.label || r.agent}\n${compressHandoff(r.output, 3200)}`).join('\n\n');
  const synthConn = usable(planner) ? planner : succeeded.find(usable) || planner;
  if (onStep) await onStep(synthConn.label, `Synthesizing final answer (fast tier)...`, null);
  const synth = await runConnection(
    synthConn,
    `Synthesize these outputs into one clear, accurate final answer.\n\nOriginal request:\n${goal}\n\nOutputs:\n${combined}`,
    cwd,
    { ...accounting('synthesis'), signal, readOnly: true, cliHome, systemPrompt, tier: 'fast', budgetProfile: 'always_fast' },
  );
  overhead.push({ role: 'synthesis', connId: synthConn.id, label: synthConn.label, model: synth.model, ok: synth.ok, tokens: synth.tokens, elapsedSec: synth.elapsedSec, errorKind: synth.errorKind });
  if (!synth.ok && !signal?.aborted) health.failure(healthScope, synthConn.id, synth.errorKind || 'unknown', brief(synth));
  return done({ results, final: synth.ok ? synth.output : combined, lastWorkerId: finalWorkerId });
}
