import { violetConnections, VIOLET_URL } from './violet.mjs';
import { execFileSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export const PROVIDER_PRESETS = [
  {
    provider: 'openai',
    kind: 'openai_compat',
    label: 'OpenAI API',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4.1',
    role: 'coding',
    keyPlaceholder: 'sk-proj-...',
  },
  {
    provider: 'anthropic',
    kind: 'anthropic',
    label: 'Anthropic API',
    baseUrl: 'https://api.anthropic.com',
    defaultModel: 'claude-sonnet-4-5',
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
    defaultModel: 'gpt-4.1',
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

function deriveKey(secret) {
  return scryptSync(String(secret || 'agent-hub-default-secret'), 'agent-hub-vault-salt-v1', 32);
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

export function maskSecret(key) {
  const s = String(key || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '••••••••';
  return `${s.slice(0, 5)}••••${s.slice(-4)}`;
}

function writeAtomic(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600 });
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

export function defaultOrchestratorConfig(connections) {
  const enabledIds = connections.filter((c) => c.enabled).map((c) => c.id);
  return {
    plannerId: enabledIds[0] || connections[0]?.id || 'cli-grok',
    strategy: 'auto',
    budgetProfile: 'eco',
    skipPlannerOnSimple: true,
    maxSessionTokens: 0,
    notifyTelegramLongJobs: true,
    workerIds: enabledIds,
    pipelineIds: enabledIds.slice(0, 3),
    fallbackIds: enabledIds.slice(1).concat(enabledIds.slice(0, 1)),
    systemPrompt: '',
  };
}

export function createVaultManager({ hubDir, adminUserId, secret }) {
  const usersFile = join(hubDir, 'users.json');
  const usersDir = join(hubDir, 'users');
  const workspacesDir = join(hubDir, 'workspaces');
  const adminId = String(adminUserId || '');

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

  let registry = loadRegistry();
  const saveRegistry = () => writeAtomic(usersFile, JSON.stringify(registry, null, 2));

  function ensureUserDirs(user) {
    const uDir = join(usersDir, String(user.id));
    mkdirSync(uDir, { recursive: true });
    if (user.workspaceDir && !existsSync(user.workspaceDir)) mkdirSync(user.workspaceDir, { recursive: true });
    if (user.cliHome && !existsSync(user.cliHome)) mkdirSync(user.cliHome, { recursive: true });
    return uDir;
  }

  function getUser(userId) {
    const u = registry.users[String(userId)] || null;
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

  function createInvite({ maxUses = 5, ttlHours = 168 } = {}) {
    const code = randomBytes(4).toString('hex').toUpperCase();
    const invite = {
      code,
      maxUses: Math.max(1, Number(maxUses || 5)),
      uses: 0,
      createdAt: Date.now(),
      expiresAt: Date.now() + Math.max(1, Number(ttlHours || 168)) * 3600_000,
    };
    registry.invites = [invite, ...registry.invites].slice(0, 30);
    saveRegistry();
    return invite;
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
      if (['active', 'pending', 'blocked'].includes(patch.status)) u.status = patch.status;
      if (['admin', 'member'].includes(patch.role)) u.role = patch.role;
      if (typeof patch.allowShell === 'boolean') u.allowShell = patch.allowShell;
    }
    saveRegistry();
    return u;
  }

  function listUsers() {
    return Object.values(registry.users).sort((a, b) => (a.role === 'admin' ? -1 : b.role === 'admin' ? 1 : (b.createdAt || '').localeCompare(a.createdAt || '')));
  }

  // Per-user encrypted profile (connections + orchestrator config)
  function profileFile(userId) {
    return join(usersDir, String(userId), 'profile.enc.json');
  }

  function getUserProfile(userId) {
    const user = getUser(userId);
    const isAdmin = user?.role === 'admin';
    const file = profileFile(userId);
    if (existsSync(file)) {
      try {
        const dec = decryptJson(readFileSync(file, 'utf8'), secret);
        if (Array.isArray(dec.connections) && dec.orchestrator) {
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
          };
        }
      } catch {
        // fall back to fresh defaults
      }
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
    const enc = encryptJson(profile, secret);
    writeAtomic(profileFile(userId), enc);
    return profile;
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

  function upsertConnection(userId, input) {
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
      createdAt: existing?.createdAt || new Date().toISOString(),
    };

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
    if (['auto', 'parallel', 'pipeline'].includes(patch.strategy)) o.strategy = patch.strategy;
    if (['eco', 'always_fast', 'balanced', 'deep'].includes(patch.budgetProfile)) o.budgetProfile = patch.budgetProfile;
    if (typeof patch.skipPlannerOnSimple === 'boolean') o.skipPlannerOnSimple = patch.skipPlannerOnSimple;
    if (typeof patch.maxSessionTokens === 'number' && Number.isFinite(patch.maxSessionTokens)) {
      o.maxSessionTokens = Math.max(0, Math.min(10_000_000, Math.floor(patch.maxSessionTokens)));
    }
    if (typeof patch.notifyTelegramLongJobs === 'boolean') o.notifyTelegramLongJobs = patch.notifyTelegramLongJobs;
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

  return {
    getRegistry: () => ({ policy: registry.policy, invites: registry.invites, users: listUsers() }),
    getUser,
    registerOrUpdateUser,
    createInvite,
    deleteInvite,
    setPolicy,
    updateUser,
    getUserProfile,
    saveUserProfile,
    sanitizeConnectionForClient,
    sanitizeServerForClient,
    upsertConnection,
    deleteConnection,
    upsertServer,
    updateServerProbe,
    deleteServer,
    updateOrchestrator,
    userSessionsFile,
  };
}
