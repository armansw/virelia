import { isValidSshName } from './agents.mjs';
import { violetConnections, VIOLET_URL } from './violet.mjs';
import { urlOrigin } from './netguard.mjs';
import { parseHostEntry, sanitizeModelMeta } from './local-discovery.mjs';
import { ensureMemberDirs, isIsolatedHome, memberDirs, memberIsolation } from './isolation.mjs';
import { generateVapidKeys, isValidVapidKeys, subscriptionError } from './webpush.mjs';
import { execFileSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, generateKeyPairSync, randomBytes, scryptSync } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const PROVIDER_PRESETS = [
  {
    provider: 'openai',
    kind: 'openai_compat',
    label: 'OpenAI API',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-5',
    role: 'coding',
    keyPlaceholder: 'sk-proj-...',
  },
  {
    provider: 'anthropic',
    kind: 'anthropic',
    label: 'Anthropic API',
    baseUrl: 'https://api.anthropic.com',
    defaultModel: 'claude-sonnet-5-5',
    role: 'architecture',
    keyPlaceholder: 'sk-ant-...',
  },
  {
    provider: 'xai',
    kind: 'openai_compat',
    label: 'xAI / Grok API',
    baseUrl: 'https://api.x.ai/v1',
    defaultModel: 'grok-4',
    role: 'research',
    keyPlaceholder: 'xai-...',
  },
  {
    provider: 'gemini',
    kind: 'openai_compat',
    label: 'Google Gemini API',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultModel: 'gemini-2.5-pro',
    role: 'general',
    keyPlaceholder: 'AIza...',
  },
  {
    provider: 'openrouter',
    kind: 'openai_compat',
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'anthropic/claude-sonnet-4.5',
    role: 'general',
    keyPlaceholder: 'sk-or-v1-...',
  },
  {
    provider: 'deepseek',
    kind: 'openai_compat',
    label: 'DeepSeek API',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-chat',
    role: 'coding',
    keyPlaceholder: 'sk-...',
  },
  {
    provider: 'groq',
    kind: 'openai_compat',
    label: 'Groq Cloud',
    baseUrl: 'https://api.groq.com/openai/v1',
    defaultModel: 'llama-3.3-70b-versatile',
    role: 'general',
    keyPlaceholder: 'gsk_...',
  },
  {
    provider: 'custom',
    kind: 'openai_compat',
    label: 'Custom OpenAI-Compatible',
    baseUrl: 'https://api.example.com/v1',
    defaultModel: '',
    role: 'general',
    keyPlaceholder: 'Optional API key',
  },
];

export const LOCAL_MODEL_PRESETS = [
  {provider:'violet', category:'local', kind:'openai_compat', label:'On this computer',
   baseUrl:VIOLET_URL, defaultModel:'deepseek-v41-turbo', role:'general', keyPlaceholder:'No key required'},
  {
    provider: 'ollama',
    category: 'local',
    kind: 'openai_compat',
    label: 'Ollama (Local)',
    baseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen2.5-coder:14b',
    role: 'coding',
    keyPlaceholder: 'No API key required (optional)',
  },
  {
    provider: 'lmstudio',
    category: 'local',
    kind: 'openai_compat',
    label: 'LM Studio (Local)',
    baseUrl: 'http://127.0.0.1:1234/v1',
    defaultModel: 'local-model',
    role: 'general',
    keyPlaceholder: 'No API key required (optional)',
  },
  {
    provider: 'vllm',
    category: 'local',
    kind: 'openai_compat',
    label: 'vLLM / SGLang',
    baseUrl: 'http://127.0.0.1:8000/v1',
    defaultModel: 'default',
    role: 'coding',
    keyPlaceholder: 'Optional bearer token',
  },
  {
    provider: 'llamacpp',
    category: 'local',
    kind: 'openai_compat',
    label: 'llama.cpp Server',
    baseUrl: 'http://127.0.0.1:8080/v1',
    defaultModel: 'local-model',
    role: 'general',
    keyPlaceholder: 'Optional API key',
  },
  {
    provider: 'local_custom',
    category: 'local',
    kind: 'openai_compat',
    label: 'LAN / SSH Tunnel Model',
    baseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'llama3.3',
    role: 'general',
    keyPlaceholder: 'Optional bearer token',
  },
];

export const LOCAL_PROVIDERS = new Set(['violet', 'ollama', 'lmstudio', 'vllm', 'llamacpp', 'local_custom', 'local']);

// Legacy (v1) key derivation, used only to read and migrate old profiles.
// scryptSync blocks the event loop for tens of ms, so each secret is derived
// once per process and reused.
const derivedKeys = new Map();
function deriveKey(secret) {
  // No built-in fallback: an empty secret is a configuration error, never a
  // well-known key. (The old default strings are tried explicitly, read-only,
  // as migration candidates in createVaultManager.)
  if (!secret) throw new Error('A vault secret is required');
  const s = String(secret);
  let k = derivedKeys.get(s);
  if (!k) {
    k = scryptSync(s, 'agent-hub-vault-salt-v1', 32);
    if (derivedKeys.size > 32) derivedKeys.clear();
    derivedKeys.set(s, k);
  }
  return k;
}

export function encryptJson(obj, secret) {
  const key = deriveKey(secret);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const plain = Buffer.from(JSON.stringify(obj), 'utf8');
  const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    v: 1,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: enc.toString('base64'),
  });
}

export function decryptJson(raw, secret) {
  const parsed = JSON.parse(raw);
  if (!parsed || parsed.v !== 1 || !parsed.iv || !parsed.tag || !parsed.data) {
    throw new Error('Invalid encrypted vault payload');
  }
  const key = deriveKey(secret);
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(parsed.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(parsed.tag, 'base64'));
  const plain = Buffer.concat([decipher.update(Buffer.from(parsed.data, 'base64')), decipher.final()]);
  return JSON.parse(plain.toString('utf8'));
}

// ---------------------------------------------------------------------------
// Dedicated hub keys. The vault key and the token signing key are random and
// live in <hubDir>/.virelia-keys.json (0600). They are never derived from the
// Telegram bot token or the standalone passphrase file, so rotating either of
// those can no longer wipe or unlock the vault, and an agent that can read the
// bot token from its environment can no longer forge session tokens.
// ---------------------------------------------------------------------------
export const HUB_KEYS_FILE = '.virelia-keys.json';
const HEX64 = /^[0-9a-f]{64}$/;

export function readHubKeys(hubDir) {
  const file = join(hubDir, HUB_KEYS_FILE);
  if (!existsSync(file)) return null;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(
      `${file} is unreadable (${err.message}). Refusing to continue: generating new keys would make the encrypted vault unreadable. Restore this file from a backup.`,
    );
  }
  if (!HEX64.test(String(parsed?.vaultKey || '')) || !HEX64.test(String(parsed?.signingKey || ''))) {
    throw new Error(`${file} is missing vaultKey/signingKey. Restore this file from a backup.`);
  }
  return { file, vaultKey: Buffer.from(parsed.vaultKey, 'hex'), signingKey: parsed.signingKey };
}

export function loadOrCreateHubKeys(hubDir) {
  const existing = readHubKeys(hubDir);
  if (existing) return { ...existing, created: false };
  mkdirSync(hubDir, { recursive: true, mode: 0o700 });
  const next = {
    v: 1,
    vaultKey: randomBytes(32).toString('hex'),
    signingKey: randomBytes(32).toString('hex'),
    createdAt: new Date().toISOString(),
  };
  writeAtomic(join(hubDir, HUB_KEYS_FILE), JSON.stringify(next, null, 2), { fsync: true });
  return { ...readHubKeys(hubDir), created: true };
}

/**
 * VAPID keys for Web Push, kept in the same keys file as the vault and
 * signing keys. Added to an existing file on first use (the previous file is
 * kept as a backup); the vault and signing keys are never touched.
 */
/**
 * Remote control keys, in the same private file: this computer's long-term
 * P-256 signing key (made on first use) and the revocable credential its hub
 * account issued. Neither ever leaves this process.
 */
export function remoteKeyStore(hubDir) {
  const file = join(hubDir, HUB_KEYS_FILE);
  const read = () => {
    loadOrCreateHubKeys(hubDir);
    return JSON.parse(readFileSync(file, 'utf8'));
  };
  const write = (remote) => writeAtomic(file, JSON.stringify({ ...read(), remote }, null, 2), { fsync: true });
  let cached = null;
  return {
    identity() {
      const cur = read().remote || {};
      if (cur.identity?.d && cur.identity.crv === 'P-256') return cur.identity;
      const { kty, crv, x, y, d } = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' });
      const identity = { kty, crv, x, y, d };
      write({ ...cur, identity, createdAt: new Date().toISOString() });
      return identity;
    },
    credential: () => (cached ??= String(read().remote?.credential || '')),
    setCredential(credential) {
      cached = credential;
      const cur = read().remote || {};
      if ((cur.credential || '') !== credential) write({ ...cur, credential });
    },
  };
}

export function loadOrCreateVapidKeys(hubDir) {
  const base = loadOrCreateHubKeys(hubDir);
  const file = join(hubDir, HUB_KEYS_FILE);
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  if (isValidVapidKeys(parsed.vapid)) return { publicKey: parsed.vapid.publicKey, privateKey: parsed.vapid.privateKey };
  const vapid = { ...generateVapidKeys(), createdAt: new Date().toISOString() };
  // Same vault/signing keys, plus vapid: re-check before writing.
  if (parsed.vaultKey !== base.vaultKey.toString('hex') || parsed.signingKey !== base.signingKey) throw new Error(`${file} changed while adding push keys`);
  try {
    copyFileSync(file, `${file}.bak-vapid-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  } catch {}
  writeAtomic(file, JSON.stringify({ ...parsed, vapid }, null, 2), { fsync: true });
  return { publicKey: vapid.publicKey, privateKey: vapid.privateKey };
}

export function vaultKeyId(key) {
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

export function encryptWithKey(obj, key) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(obj), 'utf8')), cipher.final()]);
  return JSON.stringify({
    v: 2,
    kid: vaultKeyId(key),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: enc.toString('base64'),
  });
}

export function decryptWithKey(raw, key) {
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!parsed || parsed.v !== 2 || !parsed.iv || !parsed.tag || !parsed.data) {
    throw new Error('Invalid encrypted vault payload');
  }
  if (parsed.kid && parsed.kid !== vaultKeyId(key)) {
    throw new Error('Encrypted with a different vault key');
  }
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(parsed.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(parsed.tag, 'base64'));
  const plain = Buffer.concat([decipher.update(Buffer.from(parsed.data, 'base64')), decipher.final()]);
  return JSON.parse(plain.toString('utf8'));
}

export class VaultLockedError extends Error {
  constructor(message, file) {
    super(message);
    this.name = 'VaultLockedError';
    this.code = 'VAULT_LOCKED';
    this.status = 503;
    this.file = file;
  }
}

function backupStamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

// Copy `file` to `<file>.bak-<tag>-<timestamp>` (0600). With `keep`, only the
// newest `keep` backups for that tag are retained.
export function backupFile(file, tag, keep = 0) {
  const dest = `${file}.bak-${tag}-${backupStamp()}-${randomBytes(2).toString('hex')}`;
  copyFileSync(file, dest);
  if (keep > 0) {
    const dir = dirname(file);
    const prefix = `${file.slice(dir.length + 1)}.bak-${tag}-`;
    const olds = readdirSync(dir).filter((n) => n.startsWith(prefix)).sort();
    for (const name of olds.slice(0, Math.max(0, olds.length - keep))) rmSync(join(dir, name), { force: true });
  }
  return dest;
}

export function maskSecret(key) {
  const s = String(key || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '••••••••';
  return `${s.slice(0, 5)}••••${s.slice(-4)}`;
}

function writeAtomic(filePath, content, { fsync = false } = {}) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(3).toString('hex')}.tmp`;
  if (fsync) {
    const fd = openSync(tmp, 'w', 0o600);
    try {
      writeFileSync(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } else {
    writeFileSync(tmp, content, { mode: 0o600 });
  }
  renameSync(tmp, filePath);
}

export function generateVireliaKeypair(comment = 'virelia-orchestrator') {
  const dir = mkdtempSync(join(tmpdir(), 'virelia-ssh-'));
  try {
    const keyPath = join(dir, 'id_ed25519');
    execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-C', comment, '-f', keyPath], { stdio: 'ignore' });
    return {
      privateKey: readFileSync(keyPath, 'utf8'),
      publicKey: readFileSync(`${keyPath}.pub`, 'utf8').trim(),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function defaultServersForUser(user) {
  const isAdmin = user?.role === 'admin';
  return [
    {
      id: 'local',
      type: 'local',
      label: process.env.VIRELIA_VIOLET === '1' ? 'This computer' : isAdmin ? 'Primary VPS (Local)' : 'Workspace (Local)',
      host: 'localhost',
      port: 22,
      username: isAdmin ? 'root' : 'member',
      defaultCwd: user?.workspaceDir || '/root',
      privateKey: '',
      publicKey: '',
      builtIn: true,
      enabled: true,
      lastProbe: null,
      createdAt: new Date().toISOString(),
    },
  ];
}

export function defaultConnectionsForRole(isAdmin) {
  const now = new Date().toISOString();
  return [
    {
      id: 'cli-grok',
      category: 'subscription',
      kind: 'cli',
      provider: 'grok',
      cliAgent: 'grok',
      label: 'Grok Build (Subscription)',
      enabled: isAdmin,
      role: 'research',
      model: 'grok-4.7-build-fast',
      baseUrl: '',
      apiKey: '',
      createdAt: now,
    },
    {
      id: 'cli-codex',
      category: 'subscription',
      kind: 'cli',
      provider: 'codex',
      cliAgent: 'codex',
      label: 'Codex CLI (ChatGPT Sub)',
      enabled: isAdmin,
      role: 'coding',
      model: 'gpt-6.2-sol',
      baseUrl: '',
      apiKey: '',
      createdAt: now,
    },
    {
      id: 'cli-claude',
      category: 'subscription',
      kind: 'cli',
      provider: 'claude',
      cliAgent: 'claude',
      label: 'Claude Code (Subscription)',
      enabled: isAdmin,
      role: 'architecture',
      model: 'sonnet',
      baseUrl: '',
      apiKey: '',
      createdAt: now,
    },
    {
      id: 'antigravity-local',
      category: 'subscription',
      kind: 'openai_compat',
      provider: 'antigravity',
      cliAgent: null,
      label: 'Antigravity (Subscription)',
      enabled: false,
      role: 'architecture',
      model: 'gemini-4-carbon-medium',
      fastModel: 'gemini-4-hydrogen-low',
      deepModel: 'gemini-4-neon-high',
      baseUrl: 'http://127.0.0.1:11435/v1',
      apiKey: '',
      createdAt: now,
    },
  ];
}

// Price overrides from Settings: at most 200 models, numbers only.
export function sanitizePrices(input) {
  const out = {};
  const num = (v) => (v === null || v === undefined || v === '' ? null : Number.isFinite(Number(v)) && Number(v) >= 0 && Number(v) < 100_000 ? Number(v) : undefined);
  for (const [rawKey, v] of Object.entries(input || {}).slice(0, 200)) {
    const key = String(rawKey).trim().slice(0, 120);
    if (!key || !v || typeof v !== 'object') continue;
    const entry = { in: num(v.in), out: num(v.out), cached: num(v.cached), cacheWrite: num(v.cacheWrite) };
    if (entry.in === null || entry.in === undefined || entry.out === null || entry.out === undefined) continue;
    if (entry.cached === undefined || entry.cacheWrite === undefined) continue;
    out[key] = Object.fromEntries(Object.entries(entry).filter(([, x]) => x !== null));
  }
  return out;
}

export const NOTIFY_DEFAULTS = Object.freeze({ done: true, failed: true, approval: true, minDoneSec: 15 });
/** Notification settings with defaults filled in. */
export function notifySettings(orchestrator = {}) {
  const n = orchestrator?.notify && typeof orchestrator.notify === 'object' ? orchestrator.notify : {};
  const out = { ...NOTIFY_DEFAULTS };
  for (const k of ['done', 'failed', 'approval']) if (typeof n[k] === 'boolean') out[k] = n[k];
  if (Number.isFinite(Number(n.minDoneSec)) && n.minDoneSec !== null && n.minDoneSec !== '') out.minDoneSec = Math.max(0, Math.min(3600, Math.round(Number(n.minDoneSec))));
  return out;
}

export function defaultOrchestratorConfig(connections) {
  const enabledIds = connections.filter((c) => c.enabled).map((c) => c.id);
  return {
    plannerId: enabledIds[0] || connections[0]?.id || 'cli-grok',
    strategy: 'auto',
    budgetProfile: 'eco',
    skipPlannerOnSimple: true,
    autoCompactEnabled: true,
    autoCompactRatio: 0.78,
    autoCompactTokens: 0,
    localApprovalMode: 'safe_auto',
    localMaxTokens: 32768,
    localMaxSteps: 40,
    subscriptionAwareRouting: true,
    subagentsEnabled: true,
    // Most steps (workers) one Auto plan may use, 1-6; cheaper budget
    // profiles lower it further (eco 3, always fast 2).
    maxSteps: 4,
    // Optional tier per custom pipeline step ('fast' | 'balanced' | 'deep' | '' = the task's tier).
    pipelineTiers: [],
    maxSessionTokens: 0,
    // Tokens per day across all chats (UTC day); 0 = no daily cap.
    maxDailyTokens: 0,
    // History tokens per request; 0 = automatic from the model's context window.
    historyTokenBudget: 0,
    // Connection used to summarise older turns: '' = the chat's own API
    // connection (its fast model if set), 'off' = extractive summaries only.
    summaryConnId: '',
    // Price overrides, USD per 1M tokens: { "<model id or prefix*>": {in, out, cached?, cacheWrite?} }
    prices: {},
    notifyTelegramLongJobs: true,
    // Which events notify (browser, Web Push, desktop, Telegram). Finished
    // and failed replies only when they took at least minDoneSec; approvals
    // always.
    notify: { ...NOTIFY_DEFAULTS },
    // Web search: 'off' | 'ask' (offer it when a message looks like it needs
    // current information) | 'auto' (search those automatically). A provider
    // must be set up either way (websearch.mjs).
    webSearch: process.env.VIRELIA_VIOLET === '1' ? 'auto' : 'ask',
    // Owner only: a SearXNG instance for web search ('' = none / env).
    searxngUrl: '',
    // Owner only: extra hosts for the local model scan ("gpu-box", "192.168.1.20:11434").
    localHosts: [],
    workerIds: enabledIds,
    pipelineIds: enabledIds.slice(0, 3),
    fallbackIds: enabledIds.slice(1).concat(enabledIds.slice(0, 1)),
    systemPrompt: '',
  };
}

// `vaultKey` is the dedicated 32-byte key (defaults to <hubDir>/.virelia-keys.json).
// `secret` and `legacySecrets` are only used to read profiles written by older
// versions (v1, scrypt of the bot token / standalone secret); those profiles
// are backed up and re-encrypted with the vault key on first read.
// `hosted` (hosted.mjs): every account's workspace and home are kept inside
// the data directory, including the owner's.
export function createVaultManager({ hubDir, adminUserId, vaultKey = null, secret = '', legacySecrets = [], hosted = false }) {
  const usersFile = join(hubDir, 'users.json');
  const usersDir = join(hubDir, 'users');
  const workspacesDir = join(hubDir, 'workspaces');
  const adminId = String(adminUserId || '');
  const key = vaultKey ? Buffer.from(vaultKey) : loadOrCreateHubKeys(hubDir).vaultKey;
  if (key.length !== 32) throw new Error('Vault key must be 32 bytes');
  const kid = vaultKeyId(key);
  const legacy = [
    ...new Set(
      [
        secret,
        ...legacySecrets,
        ...String(process.env.VIRELIA_LEGACY_VAULT_SECRETS || '').split(','),
        // Defaults of older releases: only ever used to decrypt and migrate
        // a v1 profile that was written with them, never to encrypt.
        'agent-hub-default-secret',
        'virelia-local-secret',
      ]
        .map((x) => String(x || '').trim())
        .filter(Boolean),
    ),
  ];

  function loadRegistry() {
    let reg = { policy: 'invite', invites: [], users: {} };
    try {
      if (existsSync(usersFile)) {
        const parsed = JSON.parse(readFileSync(usersFile, 'utf8'));
        reg = {
          policy: parsed.policy === 'open' ? 'open' : 'invite',
          invites: Array.isArray(parsed.invites) ? parsed.invites : [],
          users: parsed.users && typeof parsed.users === 'object' ? parsed.users : {},
        };
      }
    } catch {
      // ignore corrupt
    }

    if (adminId && !reg.users[adminId]) {
      reg.users[adminId] = {
        id: adminId,
        firstName: 'Owner',
        username: 'admin',
        role: 'admin',
        status: 'active',
        workspaceDir: process.env.AGENT_HUB_CWD || '/root',
        cliHome: process.env.AGENT_HUB_CWD || '/root',
        allowShell: true,
        createdAt: new Date().toISOString(),
      };
      writeAtomic(usersFile, JSON.stringify(reg, null, 2));
    }
    return reg;
  }

  // With member isolation on, a member's home and workspace live under the
  // member root, owned by the member account (see isolation.mjs). Earlier
  // files in the data directory are left where they are and reported once.
  function placeMember(u) {
    const iso = memberIsolation();
    if (!iso.enabled || u.role === 'admin' || String(u.id) === adminId) return false;
    let dirs;
    try {
      dirs = memberDirs(u.id, iso);
    } catch (err) {
      console.error(`Member isolation: ${err.message}; this account keeps its old folders.`);
      return false;
    }
    if (u.cliHome === dirs.cliHome && u.workspaceDir === dirs.workspaceDir) return false;
    const old = [u.workspaceDir, u.cliHome].filter((d) => d && existsSync(d));
    if (old.length) {
      console.warn(
        `Member isolation: account ${u.id} now uses ${dirs.base}. Its earlier files stay in ${old.join(' and ')}; ` +
          `to keep them, move them into ${dirs.workspaceDir} / ${dirs.cliHome} and chown -R ${iso.uid}:${iso.gid}.`,
      );
    }
    u.cliHome = dirs.cliHome;
    u.workspaceDir = dirs.workspaceDir;
    return true;
  }

  let registry = loadRegistry();
  const saveRegistry = () => writeAtomic(usersFile, JSON.stringify(registry, null, 2));
  if (Object.values(registry.users).map(placeMember).some(Boolean)) saveRegistry();

  function ensureUserDirs(user) {
    const uDir = join(usersDir, String(user.id));
    mkdirSync(uDir, { recursive: true, mode: 0o700 });
    if (isIsolatedHome(user.cliHome)) {
      ensureMemberDirs(user.id);
      return uDir;
    }
    if (user.workspaceDir && !existsSync(user.workspaceDir)) mkdirSync(user.workspaceDir, { recursive: true });
    if (user.cliHome && !existsSync(user.cliHome)) mkdirSync(user.cliHome, { recursive: true });
    return uDir;
  }

  // Hosted mode: the owner works inside the data directory too (a view, not
  // saved, so switching hosted mode off restores the owner's own folders).
  function hostedView(u) {
    if (!hosted || !u || (u.role !== 'admin' && String(u.id) !== adminId)) return u;
    return { ...u, workspaceDir: join(workspacesDir, String(u.id)), cliHome: join(usersDir, String(u.id), 'home'), allowShell: false };
  }

  function getUser(userId) {
    const u = hostedView(registry.users[String(userId)] || null);
    if (u) ensureUserDirs(u);
    if (u?.role === 'admin' && u.id === 'local-admin' && process.env.VIRELIA_VIOLET === '1' && process.env.HOME)
      return {...u, cliHome: process.env.HOME};
    return u;
  }

  function registerOrUpdateUser(tgUser, { inviteCode = '', forcePending = false } = {}) {
    const uid = String(tgUser.id);
    const existing = registry.users[uid];
    if (existing) {
      if (tgUser.first_name) existing.firstName = tgUser.first_name;
      if (tgUser.username) existing.username = tgUser.username;
      if (existing.status === 'pending' && inviteCode) {
        if (consumeInvite(inviteCode)) existing.status = 'active';
      }
      saveRegistry();
      ensureUserDirs(existing);
      return { user: existing, created: false };
    }

    const isAdmin = uid === adminId;
    let status = 'pending';
    if (isAdmin) status = 'active';
    else if (!forcePending && registry.policy === 'open') status = 'active';
    else if (inviteCode && consumeInvite(inviteCode)) status = 'active';

    const user = {
      id: uid,
      firstName: tgUser.first_name || 'User',
      username: tgUser.username || '',
      role: isAdmin ? 'admin' : 'member',
      status,
      workspaceDir: isAdmin ? '/root' : join(workspacesDir, uid),
      cliHome: isAdmin ? '/root' : join(usersDir, uid, 'home'),
      allowShell: isAdmin,
      createdAt: new Date().toISOString(),
    };
    placeMember(user);
    registry.users[uid] = user;
    saveRegistry();
    ensureUserDirs(user);
    return { user, created: true };
  }

  function consumeInvite(code) {
    const clean = String(code || '').trim().toUpperCase();
    if (!clean) return false;
    const now = Date.now();
    const inv = registry.invites.find((i) => i.code.toUpperCase() === clean);
    if (!inv) return false;
    if (inv.expiresAt && now > inv.expiresAt) return false;
    if (inv.maxUses && inv.uses >= inv.maxUses) return false;
    inv.uses = (inv.uses || 0) + 1;
    saveRegistry();
    return true;
  }

  function createInvite({ maxUses = 5, ttlHours = 168, note = '' } = {}) {
    // 128-bit codes. Shorter codes issued by older versions keep working until
    // they expire (consumeInvite compares whole codes).
    const code = randomBytes(16).toString('hex').toUpperCase();
    const invite = {
      code,
      maxUses: Math.max(1, Math.min(100, Math.floor(Number(maxUses || 5)) || 1)),
      uses: 0,
      createdAt: Date.now(),
      expiresAt: Date.now() + Math.max(1, Math.min(24 * 90, Number(ttlHours || 168) || 168)) * 3600_000,
      ...(String(note || '').trim() ? { note: String(note).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80) } : {}),
    };
    registry.invites = [invite, ...registry.invites].slice(0, 30);
    saveRegistry();
    return invite;
  }

  /** The invite if it can still be used (not expired, uses left), else null. */
  function peekInvite(code) {
    const clean = String(code || '').trim().toUpperCase();
    if (!clean) return null;
    const inv = registry.invites.find((i) => i.code.toUpperCase() === clean);
    if (!inv || (inv.expiresAt && Date.now() > inv.expiresAt) || (inv.maxUses && inv.uses >= inv.maxUses)) return null;
    return { ...inv };
  }

  /**
   * A member account created from an invite (hosted mode: username and
   * password, no Telegram). Consumes the invite; null when it can't be used.
   */
  function createMemberFromInvite({ username, inviteCode }) {
    const inv = peekInvite(inviteCode);
    if (!inv || !consumeInvite(inviteCode)) return null;
    let uid;
    do uid = `m-${randomBytes(6).toString('hex')}`;
    while (registry.users[uid]);
    const user = {
      id: uid,
      firstName: String(username),
      username: String(username),
      role: 'member',
      status: 'active',
      auth: 'password',
      workspaceDir: join(workspacesDir, uid),
      cliHome: join(usersDir, uid, 'home'),
      allowShell: false,
      ...(inv.note ? { inviteNote: inv.note } : {}),
      createdAt: new Date().toISOString(),
    };
    placeMember(user);
    registry.users[uid] = user;
    saveRegistry();
    ensureUserDirs(user);
    return user;
  }

  /**
   * Delete a member and everything Virelia keeps for them in the data
   * directory (profile and vault, chats, usage, workspace, home). The owner
   * cannot be deleted. Returns the removed record or null.
   */
  function deleteUser(userId) {
    const uid = String(userId);
    const u = registry.users[uid];
    if (!u || uid === adminId || u.role === 'admin') return null;
    delete registry.users[uid];
    saveRegistry();
    const inside = (p) => {
      const r = resolve(String(p || ''));
      return r.startsWith(`${resolve(hubDir)}/`) && r !== resolve(hubDir);
    };
    const dirs = [join(usersDir, uid), join(workspacesDir, uid), u.workspaceDir, u.cliHome];
    if (isIsolatedHome(u.cliHome)) {
      try {
        dirs.push(memberDirs(uid).base);
      } catch {}
    }
    for (const d of new Set(dirs)) {
      if (!d) continue;
      if (inside(d) || isIsolatedHome(d)) rmSync(d, { recursive: true, force: true });
    }
    for (const f of [...profileCache.keys()]) if (f.startsWith(`${join(usersDir, uid)}/`)) profileCache.delete(f);
    return u;
  }

  function deleteInvite(code) {
    registry.invites = registry.invites.filter((i) => i.code !== code);
    saveRegistry();
  }

  function setPolicy(policy) {
    registry.policy = policy === 'open' ? 'open' : 'invite';
    saveRegistry();
    return registry.policy;
  }

  function updateUser(userId, patch = {}) {
    const u = registry.users[String(userId)];
    if (!u) return null;
    if (String(userId) !== adminId) {
      const role = ['admin', 'member'].includes(patch.role) ? patch.role : u.role;
      // Without member isolation a member's shell would run as the hub's own
      // OS user, so it can only be granted once isolation is on.
      if (patch.allowShell === true && role !== 'admin' && !memberIsolation().enabled) {
        throw Object.assign(
          new Error('Host shell access for members needs member isolation (VIRELIA_MEMBER_USER, see SECURITY.md). Members can still use their own SSH servers.'),
          { status: 409 },
        );
      }
      if (['active', 'pending', 'blocked'].includes(patch.status)) u.status = patch.status;
      if (role !== u.role) {
        u.role = role;
        placeMember(u);
      }
      if (typeof patch.allowShell === 'boolean') u.allowShell = patch.allowShell;
    }
    saveRegistry();
    return u;
  }

  function listUsers() {
    return Object.values(registry.users).map(hostedView).sort((a, b) => (a.role === 'admin' ? -1 : b.role === 'admin' ? 1 : (b.createdAt || '').localeCompare(a.createdAt || '')));
  }

  // Per-user encrypted profile (connections + orchestrator config)
  function profileFile(userId) {
    return join(usersDir, String(userId), 'profile.enc.json');
  }

  function lockedError(file, reason) {
    const msg =
      `Encrypted settings for this account could not be opened (${reason}). ` +
      `Nothing was overwritten: the file is kept at ${file}. ` +
      `Restore ${join(hubDir, HUB_KEYS_FILE)} or set VIRELIA_LEGACY_VAULT_SECRETS to the previous secret, then restart.`;
    return new VaultLockedError(msg, file);
  }

  // Returns the decrypted profile payload. v1 payloads are migrated to the
  // dedicated vault key after a backup. Throws VaultLockedError, never writes,
  // when the file cannot be decrypted.
  // Decrypted profiles are cached per file and revalidated by mtime/size, so
  // the several profile reads one request makes don't each read, parse and
  // decrypt the file (and a locked legacy file doesn't re-run scrypt for every
  // candidate secret on every request).
  const profileCache = new Map(); // file -> { mtimeMs, size, dec } | { mtimeMs, size, error }
  function fileStamp(file) {
    try {
      const st = statSync(file);
      return { mtimeMs: st.mtimeMs, size: st.size };
    } catch {
      return null;
    }
  }
  function openProfileFile(file) {
    const stamp = fileStamp(file);
    const hit = stamp && profileCache.get(file);
    if (hit && hit.mtimeMs === stamp.mtimeMs && hit.size === stamp.size) {
      if (hit.error) throw hit.error;
      return { dec: structuredClone(hit.dec), migrated: false };
    }
    try {
      const out = openProfileFileUncached(file);
      const after = fileStamp(file);
      if (after) profileCache.set(file, { ...after, dec: structuredClone(out.dec) });
      return out;
    } catch (err) {
      if (stamp && err instanceof VaultLockedError) profileCache.set(file, { ...stamp, error: err });
      throw err;
    }
  }
  function openProfileFileUncached(file) {
    let raw;
    let parsed;
    try {
      raw = readFileSync(file, 'utf8');
      parsed = JSON.parse(raw);
    } catch (err) {
      throw lockedError(file, `unreadable or truncated: ${err.message}`);
    }
    if (parsed?.v === 2) {
      try {
        const dec = decryptWithKey(parsed, key);
        return { dec, migrated: false };
      } catch (err) {
        throw lockedError(file, err.message);
      }
    }
    if (parsed?.v === 1) {
      for (const candidate of legacy) {
        let dec;
        try {
          dec = decryptJson(raw, candidate);
        } catch {
          continue;
        }
        backupFile(file, 'v1');
        writeAtomic(file, encryptWithKey(dec, key), { fsync: true });
        return { dec, migrated: true };
      }
      throw lockedError(file, 'written with a previous key that is no longer configured');
    }
    throw lockedError(file, 'unknown vault format');
  }

  function getUserProfile(userId) {
    const user = getUser(userId);
    const isAdmin = user?.role === 'admin';
    const file = profileFile(userId);
    if (existsSync(file)) {
      const { dec } = openProfileFile(file);
      if (Array.isArray(dec?.connections) && dec.orchestrator) {
        const normalizedConns = dec.connections.map((c) => ({
          ...c,
          category:
            c.category ||
            (c.kind === 'cli' || c.provider === 'antigravity' || c.id === 'antigravity-local'
              ? 'subscription'
              : LOCAL_PROVIDERS.has(c.provider)
                ? 'local'
                : 'api'),
        }));
        // Ensure built-in Antigravity subscription slot exists for every user
        if (!normalizedConns.some((c) => c.id === 'antigravity-local' || c.provider === 'antigravity')) {
          const agyDefault = defaultConnectionsForRole(isAdmin).find((c) => c.id === 'antigravity-local');
          if (agyDefault) normalizedConns.push(agyDefault);
        }
        const servers =
          Array.isArray(dec.servers) && dec.servers.length ? dec.servers : defaultServersForUser(user);
        return {
          connections: normalizedConns,
          orchestrator: { ...defaultOrchestratorConfig(normalizedConns), ...dec.orchestrator },
          servers,
          pushSubscriptions: Array.isArray(dec.pushSubscriptions) ? dec.pushSubscriptions : [],
          ...(dec.notifyHooks && typeof dec.notifyHooks === 'object' ? { notifyHooks: dec.notifyHooks } : {}),
        };
      }
      // Decrypted but structurally unusable: keep a copy before resetting.
      backupFile(file, 'invalid');
    }
    const local = isAdmin && process.env.VIRELIA_VIOLET === '1';
    const connections = local ? [...violetConnections(), ...defaultConnectionsForRole(false)] : defaultConnectionsForRole(isAdmin);
    const profile = {
      connections,
      orchestrator: defaultOrchestratorConfig(connections),
      servers: defaultServersForUser(user),
    };
    saveUserProfile(userId, profile);
    return profile;
  }

  function saveUserProfile(userId, profile) {
    const file = profileFile(userId);
    if (existsSync(file)) {
      // Never replace a file we cannot read with the current key.
      let current = null;
      try {
        current = JSON.parse(readFileSync(file, 'utf8'));
      } catch {
        current = null;
      }
      if (current?.v !== 2 || current.kid !== kid) openProfileFile(file);
      backupFile(file, 'save', 5);
    }
    writeAtomic(file, encryptWithKey(profile, key), { fsync: true });
    const after = fileStamp(file);
    if (after) profileCache.set(file, { ...after, dec: structuredClone(profile) });
    else profileCache.delete(file);
    return profile;
  }

  // Migrate every v1 profile at start-up and report what could not be opened.
  function migrateAllProfiles() {
    const summary = { migrated: 0, ok: 0, locked: [] };
    if (!existsSync(usersDir)) return summary;
    for (const uid of readdirSync(usersDir)) {
      const file = profileFile(uid);
      if (!existsSync(file)) continue;
      try {
        const { migrated } = openProfileFile(file);
        if (migrated) summary.migrated += 1;
        else summary.ok += 1;
      } catch (err) {
        summary.locked.push({ uid, error: err.message });
      }
    }
    return summary;
  }

  function profileStatus(userId) {
    const file = profileFile(userId);
    if (!existsSync(file)) return { ok: true };
    try {
      openProfileFile(file);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  function sanitizeConnectionForClient(conn) {
    return {
      id: conn.id,
      category:
        conn.category ||
        (conn.kind === 'cli' || conn.provider === 'antigravity' || conn.id === 'antigravity-local' ? 'subscription' : 'api'),
      kind: conn.kind,
      provider: conn.provider,
      cliAgent: conn.cliAgent || null,
      label: conn.label,
      enabled: Boolean(conn.enabled),
      role: conn.role || 'general',
      model: conn.model || '',
      fastModel: conn.fastModel || '',
      deepModel: conn.deepModel || '',
      baseUrl: conn.baseUrl || '',
      hasApiKey: Boolean(conn.apiKey),
      apiKeyMasked: maskSecret(conn.apiKey),
      localTools: Boolean(conn.localTools),
      privateNetwork: Boolean(conn.privateNetwork),
      runtime: conn.runtime || '',
      runtimeVersion: conn.runtimeVersion || '',
      modelMeta: conn.modelMeta || null,
      lastCheck: conn.lastCheck || null,
      createdAt: conn.createdAt,
    };
  }

  function sanitizeServerForClient(srv) {
    return {
      id: srv.id,
      type: srv.type || 'ssh',
      label: srv.label,
      host: srv.host || '',
      port: Number(srv.port || 22),
      username: srv.username || 'root',
      defaultCwd: srv.defaultCwd || '/root',
      hasPrivateKey: Boolean(srv.privateKey),
      publicKey: srv.publicKey || '',
      builtIn: Boolean(srv.builtIn),
      enabled: srv.enabled !== false,
      lastProbe: srv.lastProbe || null,
      createdAt: srv.createdAt,
    };
  }

  function upsertServer(userId, input) {
    const profile = getUserProfile(userId);
    const id = input.id && typeof input.id === 'string' ? input.id.trim() : `srv-${randomBytes(4).toString('hex')}`;
    const existingIdx = profile.servers.findIndex((s) => s.id === id);
    const existing = existingIdx >= 0 ? profile.servers[existingIdx] : null;
    if (existing?.builtIn) {
      existing.label = String(input.label || existing.label).trim().slice(0, 64);
      existing.defaultCwd = String(input.defaultCwd || existing.defaultCwd).trim().slice(0, 200);
      saveUserProfile(userId, profile);
      return { server: existing, profile };
    }

    let privateKey =
      typeof input.privateKey === 'string' && input.privateKey.trim()
        ? input.privateKey.trim() + '\n'
        : existing?.privateKey || '';
    let publicKey =
      typeof input.publicKey === 'string' && input.publicKey.trim()
        ? input.publicKey.trim()
        : existing?.publicKey || '';

    if (input.generateKey && !privateKey) {
      const pair = generateVireliaKeypair(`virelia-${id}`);
      privateKey = pair.privateKey;
      publicKey = pair.publicKey;
    }

    const next = {
      id,
      type: 'ssh',
      label: String(input.label || existing?.label || 'Remote Server').trim().slice(0, 64),
      host: String(input.host || existing?.host || '').trim().slice(0, 160),
      port: Math.max(1, Math.min(65535, Number(input.port || existing?.port || 22))),
      username: String(input.username || existing?.username || 'root').trim().slice(0, 64),
      defaultCwd: String(input.defaultCwd || existing?.defaultCwd || '/root').trim().slice(0, 200),
      privateKey,
      publicKey,
      builtIn: false,
      enabled: typeof input.enabled === 'boolean' ? input.enabled : existing ? existing.enabled : true,
      lastProbe: existing?.lastProbe || null,
      createdAt: existing?.createdAt || new Date().toISOString(),
    };

    const badRequest = (msg) => Object.assign(new Error(msg), { status: 400 });
    if (!isValidSshName(next.username)) throw badRequest('SSH username may only contain letters, digits, ".", "_" and "-", and may not start with "-".');
    if (!isValidSshName(next.host, { host: true })) throw badRequest('Server host must be a hostname or IP address (letters, digits, ".", "_", "-").');
    if (getUser(userId)?.role !== 'admin' && !privateKey) {
      throw badRequest('Servers added by members need their own SSH key: choose "Generate key" or paste a private key.');
    }

    if (existingIdx >= 0) profile.servers[existingIdx] = next;
    else profile.servers.push(next);
    saveUserProfile(userId, profile);
    return { server: next, profile };
  }

  function updateServerProbe(userId, serverId, probe) {
    const profile = getUserProfile(userId);
    const srv = profile.servers.find((s) => s.id === serverId);
    if (!srv) return null;
    srv.lastProbe = { ...probe, checkedAt: new Date().toISOString() };
    saveUserProfile(userId, profile);
    return srv;
  }

  function deleteServer(userId, serverId) {
    const profile = getUserProfile(userId);
    const target = profile.servers.find((s) => s.id === serverId);
    if (!target) return { ok: false, error: 'Server not found' };
    if (target.builtIn) return { ok: false, error: 'The built-in local server cannot be deleted' };
    profile.servers = profile.servers.filter((s) => s.id !== serverId);
    saveUserProfile(userId, profile);
    return { ok: true, profile };
  }

  // `validate(next)` may throw to refuse the result before anything is saved
  // (hosted mode: only public API-key providers).
  function upsertConnection(userId, input, { validate } = {}) {
    const profile = getUserProfile(userId);
    const id = input.id && typeof input.id === 'string' ? input.id.trim() : `conn-${randomBytes(4).toString('hex')}`;
    const existingIdx = profile.connections.findIndex((c) => c.id === id);
    const existing = existingIdx >= 0 ? profile.connections[existingIdx] : null;

    const kind = existing?.kind === 'cli' ? 'cli' : ['openai_compat', 'anthropic', 'cli'].includes(input.kind) ? input.kind : 'openai_compat';
    const next = {
      id,
      category:
        input.category ||
        existing?.category ||
        (kind === 'cli' || input.provider === 'antigravity' || id === 'antigravity-local'
          ? 'subscription'
          : LOCAL_PROVIDERS.has(input.provider || existing?.provider)
            ? 'local'
            : 'api'),
      kind,
      provider: String(input.provider || existing?.provider || 'custom').trim().slice(0, 40),
      cliAgent: kind === 'cli' ? existing?.cliAgent || input.cliAgent || null : null,
      label: String(input.label || existing?.label || 'Custom Provider').trim().slice(0, 64),
      enabled: typeof input.enabled === 'boolean' ? input.enabled : existing ? existing.enabled : true,
      role: ['planner', 'research', 'coding', 'architecture', 'review', 'general'].includes(input.role)
        ? input.role
        : existing?.role || 'general',
      model: String(input.model ?? existing?.model ?? '').trim().slice(0, 120),
      fastModel: String(input.fastModel ?? existing?.fastModel ?? '').trim().slice(0, 120),
      deepModel: String(input.deepModel ?? existing?.deepModel ?? '').trim().slice(0, 120),
      baseUrl: String(input.baseUrl ?? existing?.baseUrl ?? '').trim().replace(/\/+$/, '').slice(0, 240),
      apiKey:
        typeof input.apiKey === 'string' && input.apiKey.trim()
          ? input.apiKey.trim()
          : input.clearApiKey
            ? ''
            : existing?.apiKey || '',
      ...(existing?.keyDropped && !(typeof input.apiKey === 'string' && input.apiKey.trim()) ? { keyDropped: existing.keyDropped } : {}),
      // Local models: let this model use Virelia's file/shell/web tools (with approvals).
      localTools: typeof input.localTools === 'boolean' ? input.localTools : Boolean(existing?.localTools),
      // Owner only (enforced by the server): a Custom/OpenAI connection to a
      // proxy on this machine or the LAN (LiteLLM, one-api, a gateway).
      privateNetwork: typeof input.privateNetwork === 'boolean' ? input.privateNetwork : Boolean(existing?.privateNetwork),
      // What local discovery found: runtime, version and per-model metadata
      // (context window used for history budgeting, size, chat vs embedding).
      runtime: String(input.runtime ?? existing?.runtime ?? '').slice(0, 20),
      runtimeVersion: String(input.runtimeVersion ?? existing?.runtimeVersion ?? '').slice(0, 40),
      ...((input.modelMeta !== undefined ? sanitizeModelMeta(input.modelMeta) : existing?.modelMeta) ? { modelMeta: input.modelMeta !== undefined ? sanitizeModelMeta(input.modelMeta) : existing.modelMeta } : {}),
      ...(existing?.lastCheck ? { lastCheck: existing.lastCheck } : {}),
      createdAt: existing?.createdAt || new Date().toISOString(),
    };
    // A new URL, key or model makes the last check meaningless.
    if (existing?.lastCheck && (existing.baseUrl !== next.baseUrl || existing.model !== next.model || existing.apiKey !== next.apiKey)) delete next.lastCheck;

    // A stored key belongs to the host it was saved for. Pointing the
    // connection at another origin without supplying a new key drops the old
    // one, so it can never be forwarded to an arbitrary URL.
    if (
      existing?.apiKey &&
      next.apiKey === existing.apiKey &&
      urlOrigin(existing.baseUrl) !== urlOrigin(next.baseUrl)
    ) {
      next.apiKey = '';
      next.keyDropped = `Key removed because the base URL changed from ${urlOrigin(existing.baseUrl) || '(none)'}; enter it again.`;
    }
    if (next.apiKey) delete next.keyDropped;
    if (validate) validate(next);

    if (existingIdx >= 0) profile.connections[existingIdx] = next;
    else profile.connections.push(next);

    // Auto-add newly enabled connection to orchestrator workers if none selected or newly created
    if (!existing && next.enabled) {
      if (!profile.orchestrator.workerIds.includes(next.id)) {
        profile.orchestrator.workerIds.push(next.id);
      }
      if (!profile.orchestrator.plannerId || !profile.connections.find((c) => c.id === profile.orchestrator.plannerId && c.enabled)) {
        profile.orchestrator.plannerId = next.id;
      }
    }

    saveUserProfile(userId, profile);
    return { connection: next, profile };
  }

  /**
   * Server-side state of a connection (not settable by clients): the last
   * Test result ({ok, at, errorKind, error, latencyMs}) and what discovery
   * found (runtime, runtimeVersion, modelMeta). Saves only on a change.
   */
  function setConnectionState(userId, connId, patch = {}) {
    const profile = getUserProfile(userId);
    const c = profile.connections.find((x) => x.id === connId);
    if (!c) return null;
    let changed = false;
    if (patch.lastCheck !== undefined) {
      c.lastCheck = patch.lastCheck;
      changed = true;
    }
    for (const k of ['runtime', 'runtimeVersion']) {
      if (typeof patch[k] === 'string' && patch[k] !== (c[k] || '')) {
        c[k] = patch[k].slice(0, 40);
        changed = true;
      }
    }
    if (patch.modelMeta !== undefined) {
      const m = sanitizeModelMeta(patch.modelMeta);
      if (JSON.stringify(m) !== JSON.stringify(c.modelMeta)) {
        c.modelMeta = m;
        changed = true;
      }
    }
    if (changed) saveUserProfile(userId, profile);
    return c;
  }

  function deleteConnection(userId, connId) {
    const profile = getUserProfile(userId);
    const target = profile.connections.find((c) => c.id === connId);
    if (!target) return { ok: false, error: 'Connection not found' };
    if (target.kind === 'cli') return { ok: false, error: 'Built-in CLI slots can be disabled/disconnected, not deleted' };
    profile.connections = profile.connections.filter((c) => c.id !== connId);
    profile.orchestrator.workerIds = profile.orchestrator.workerIds.filter((id) => id !== connId);
    profile.orchestrator.pipelineIds = profile.orchestrator.pipelineIds.filter((id) => id !== connId);
    profile.orchestrator.fallbackIds = profile.orchestrator.fallbackIds.filter((id) => id !== connId);
    if (profile.orchestrator.plannerId === connId) {
      profile.orchestrator.plannerId = profile.connections.find((c) => c.enabled)?.id || '';
    }
    saveUserProfile(userId, profile);
    return { ok: true, profile };
  }

  function updateOrchestrator(userId, patch = {}) {
    const profile = getUserProfile(userId);
    const validIds = new Set(profile.connections.map((c) => c.id));
    const o = profile.orchestrator;
    if (typeof patch.plannerId === 'string' && validIds.has(patch.plannerId)) o.plannerId = patch.plannerId;
    if (['auto', 'parallel', 'pipeline', 'team'].includes(patch.strategy)) o.strategy = patch.strategy;
    if (['eco', 'always_fast', 'balanced', 'deep'].includes(patch.budgetProfile)) o.budgetProfile = patch.budgetProfile;
    if (typeof patch.skipPlannerOnSimple === 'boolean') o.skipPlannerOnSimple = patch.skipPlannerOnSimple;
    if (typeof patch.autoCompactEnabled === 'boolean') o.autoCompactEnabled = patch.autoCompactEnabled;
    if (typeof patch.autoCompactRatio === 'number' && Number.isFinite(patch.autoCompactRatio)) {
      o.autoCompactRatio = Math.min(0.95, Math.max(0.4, patch.autoCompactRatio));
    }
    if (typeof patch.autoCompactTokens === 'number' && Number.isFinite(patch.autoCompactTokens)) {
      o.autoCompactTokens = Math.max(0, Math.min(1_000_000, Math.floor(patch.autoCompactTokens)));
    }
    if (['safe_auto', 'strict', 'workspace_auto'].includes(patch.localApprovalMode)) o.localApprovalMode = patch.localApprovalMode;
    if (typeof patch.localMaxTokens === 'number' && Number.isFinite(patch.localMaxTokens)) {
      o.localMaxTokens = Math.max(2048, Math.min(131072, Math.floor(patch.localMaxTokens)));
    }
    if (typeof patch.localMaxSteps === 'number' && Number.isFinite(patch.localMaxSteps)) {
      o.localMaxSteps = Math.max(4, Math.min(80, Math.floor(patch.localMaxSteps)));
    }
    if (typeof patch.subscriptionAwareRouting === 'boolean') o.subscriptionAwareRouting = patch.subscriptionAwareRouting;
    if (typeof patch.subagentsEnabled === 'boolean') o.subagentsEnabled = patch.subagentsEnabled;
    if (typeof patch.maxSteps === 'number' && Number.isFinite(patch.maxSteps)) o.maxSteps = Math.max(1, Math.min(6, Math.round(patch.maxSteps)));
    if (Array.isArray(patch.pipelineTiers)) {
      o.pipelineTiers = patch.pipelineTiers.slice(0, 6).map((t) => (['fast', 'balanced', 'deep'].includes(t) ? t : ''));
    }
    if (typeof patch.maxSessionTokens === 'number' && Number.isFinite(patch.maxSessionTokens)) {
      o.maxSessionTokens = Math.max(0, Math.min(10_000_000, Math.floor(patch.maxSessionTokens)));
    }
    if (typeof patch.maxDailyTokens === 'number' && Number.isFinite(patch.maxDailyTokens)) {
      o.maxDailyTokens = Math.max(0, Math.min(1_000_000_000, Math.floor(patch.maxDailyTokens)));
    }
    if (typeof patch.historyTokenBudget === 'number' && Number.isFinite(patch.historyTokenBudget)) {
      o.historyTokenBudget = Math.max(0, Math.min(2_000_000, Math.floor(patch.historyTokenBudget)));
    }
    if (typeof patch.summaryConnId === 'string' && (patch.summaryConnId === '' || patch.summaryConnId === 'off' || validIds.has(patch.summaryConnId))) {
      o.summaryConnId = patch.summaryConnId;
    }
    if (patch.prices && typeof patch.prices === 'object' && !Array.isArray(patch.prices)) o.prices = sanitizePrices(patch.prices);
    if (typeof patch.notifyTelegramLongJobs === 'boolean') o.notifyTelegramLongJobs = patch.notifyTelegramLongJobs;
    if (patch.notify && typeof patch.notify === 'object' && !Array.isArray(patch.notify)) o.notify = notifySettings({ notify: { ...notifySettings(o), ...patch.notify } });
    if (['off', 'ask', 'auto'].includes(patch.webSearch)) o.webSearch = patch.webSearch;
    const isOwner = getUser(userId)?.role === 'admin';
    if (isOwner && typeof patch.searxngUrl === 'string') {
      const url = patch.searxngUrl.trim().replace(/\/+$/, '');
      if (url && !/^https?:\/\/[^\s/]+/i.test(url)) throw Object.assign(new Error('SearXNG URL must start with http:// or https://'), { status: 400 });
      o.searxngUrl = url.slice(0, 240);
    }
    if (isOwner && Array.isArray(patch.localHosts)) {
      o.localHosts = [...new Set(patch.localHosts.map((h) => String(h || '').trim()).filter((h) => h && parseHostEntry(h)))].slice(0, 20).map((h) => h.slice(0, 120));
    }
    if (Array.isArray(patch.workerIds)) o.workerIds = [...new Set(patch.workerIds.filter((id) => validIds.has(id)))];
    if (Array.isArray(patch.pipelineIds)) o.pipelineIds = patch.pipelineIds.filter((id) => validIds.has(id)).slice(0, 6);
    if (Array.isArray(patch.fallbackIds)) o.fallbackIds = [...new Set(patch.fallbackIds.filter((id) => validIds.has(id)))];
    if (typeof patch.systemPrompt === 'string') o.systemPrompt = patch.systemPrompt.slice(0, 4000);
    saveUserProfile(userId, profile);
    return o;
  }

  function userSessionsFile(userId) {
    return join(usersDir, String(userId), 'sessions.json');
  }

  // ---- Web Push subscriptions: one per browser/device, stored encrypted
  // with the profile. Clients only ever see id, label, service host and dates.
  const MAX_PUSH_SUBSCRIPTIONS = 10;
  function pushHost(endpoint) {
    try {
      return new URL(endpoint).hostname;
    } catch {
      return '';
    }
  }
  function listPushSubscriptions(userId, { withKeys = false } = {}) {
    const subs = getUserProfile(userId).pushSubscriptions || [];
    return withKeys ? subs : subs.map((s) => ({ id: s.id, label: s.label || '', service: pushHost(s.endpoint), createdAt: s.createdAt || '', lastOkAt: s.lastOkAt || '' }));
  }
  function addPushSubscription(userId, sub, label = '') {
    const err = subscriptionError(sub);
    if (err) throw Object.assign(new Error(err), { status: 400 });
    const profile = getUserProfile(userId);
    const list = (profile.pushSubscriptions || []).filter((s) => s.endpoint !== sub.endpoint);
    const entry = {
      id: randomBytes(6).toString('hex'),
      endpoint: String(sub.endpoint),
      keys: { p256dh: String(sub.keys.p256dh), auth: String(sub.keys.auth) },
      label: String(label || '').replace(/[\u0000-\u001f]/g, ' ').slice(0, 60),
      createdAt: new Date().toISOString(),
    };
    profile.pushSubscriptions = [...list, entry].slice(-MAX_PUSH_SUBSCRIPTIONS);
    saveUserProfile(userId, profile);
    return { id: entry.id, label: entry.label, service: pushHost(entry.endpoint), createdAt: entry.createdAt };
  }
  /** Remove by id or endpoint. Returns true when something was removed. */
  function removePushSubscription(userId, { id = '', endpoint = '' } = {}) {
    const profile = getUserProfile(userId);
    const before = (profile.pushSubscriptions || []).length;
    profile.pushSubscriptions = (profile.pushSubscriptions || []).filter((s) => !((id && s.id === id) || (endpoint && s.endpoint === endpoint)));
    if (profile.pushSubscriptions.length === before) return false;
    saveUserProfile(userId, profile);
    return true;
  }
  function touchPushSubscription(userId, id) {
    const profile = getUserProfile(userId);
    const s = (profile.pushSubscriptions || []).find((x) => x.id === id);
    if (!s) return;
    // At most one write per hour per device.
    if (s.lastOkAt && Date.now() - Date.parse(s.lastOkAt) < 3600_000) return;
    s.lastOkAt = new Date().toISOString();
    saveUserProfile(userId, profile);
  }

  // ---- deep health (/healthz?deep=1): the keys file still matches the key
  // in use, and data encrypted with it can be read back. A small canary file
  // is written once and decrypted on every check, plus the owner's profile
  // (read only; never migrated or rewritten here). Errors carry no secrets.
  const CANARY_FILE = '.virelia-canary.json';
  function selfCheck() {
    const out = { keys: { ok: true }, vault: { ok: true } };
    try {
      const k = readHubKeys(hubDir);
      if (!k) out.keys = vaultKey ? { ok: true, note: 'key supplied by the host' } : { ok: false, error: 'keys file missing' };
      else if (vaultKeyId(k.vaultKey) !== kid) out.keys = { ok: false, error: 'keys file does not match the key in use' };
    } catch (err) {
      out.keys = { ok: false, error: String(err.message).replace(hubDir, '<data>').slice(0, 200) };
    }
    try {
      const file = join(hubDir, CANARY_FILE);
      if (!existsSync(file)) writeAtomic(file, encryptWithKey({ canary: 'virelia' }, key), { fsync: true });
      if (decryptWithKey(readFileSync(file, 'utf8'), key)?.canary !== 'virelia') throw new Error('canary mismatch');
      const pf = adminId ? profileFile(adminId) : '';
      if (pf && existsSync(pf)) {
        const parsed = JSON.parse(readFileSync(pf, 'utf8'));
        if (parsed?.v === 2) decryptWithKey(parsed, key);
      }
    } catch (err) {
      out.vault = { ok: false, error: String(err.message).replace(hubDir, '<data>').slice(0, 200) };
    }
    return out;
  }

  // ---- ntfy / webhook notification hooks (notify-hooks.mjs), stored with
  // the encrypted profile. Tokens and secrets never leave the server.
  function getNotifyHooks(userId) {
    const h = getUserProfile(userId).notifyHooks;
    return h && typeof h === 'object' ? h : {};
  }
  /**
   * patch: {ntfy?: {url, token?, allowPrivate?} | null, webhook?: {url, secret?, allowPrivate?} | null}.
   * An empty url or null removes the hook; an omitted token/secret keeps the
   * saved one, '' clears it. URL checks are the caller's (they need DNS).
   */
  function setNotifyHooks(userId, patch = {}) {
    const profile = getUserProfile(userId);
    const hooks = { ...(profile.notifyHooks || {}) };
    for (const kind of ['ntfy', 'webhook']) {
      if (!(kind in patch)) continue;
      const p = patch[kind];
      if (!p || !String(p.url || '').trim()) {
        delete hooks[kind];
        continue;
      }
      const prev = hooks[kind] || {};
      const secretKey = kind === 'ntfy' ? 'token' : 'secret';
      const next = { url: String(p.url).trim().slice(0, 500), allowPrivate: p.allowPrivate === true };
      const secret = typeof p[secretKey] === 'string' ? p[secretKey].trim() : prev.url ? prev[secretKey] || '' : '';
      if (/[\r\n]/.test(secret)) throw Object.assign(new Error('The token must be one line.'), { status: 400 });
      if (secret) next[secretKey] = secret.slice(0, 300);
      hooks[kind] = next;
    }
    profile.notifyHooks = hooks;
    saveUserProfile(userId, profile);
    return hooks;
  }

  return {
    listPushSubscriptions,
    getNotifyHooks,
    setNotifyHooks,
    selfCheck,
    addPushSubscription,
    removePushSubscription,
    touchPushSubscription,
    getRegistry: () => ({ policy: registry.policy, invites: registry.invites, users: listUsers() }),
    getUser,
    registerOrUpdateUser,
    createInvite,
    peekInvite,
    createMemberFromInvite,
    deleteUser,
    deleteInvite,
    setPolicy,
    updateUser,
    getUserProfile,
    saveUserProfile,
    migrateAllProfiles,
    profileStatus,
    sanitizeConnectionForClient,
    sanitizeServerForClient,
    upsertConnection,
    setConnectionState,
    deleteConnection,
    upsertServer,
    updateServerProbe,
    deleteServer,
    updateOrchestrator,
    userSessionsFile,
  };
}
