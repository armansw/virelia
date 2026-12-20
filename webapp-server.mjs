import { execFile } from 'node:child_process';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv, promisify } from 'node:util';
import {
  bootstrapServer,
  checkCliAuthStatus,
  checkStatus,
  classifyTaskComplexity,
  DEFAULT_CWD,
  detectApprovalBlocked,
  disconnectCliAuth,
  discoverModels,
  execOnServer,
  getCliDeviceLoginState,
  MODEL_TIERS,
  orchestrateDynamic,
  probeServer,
  runConnection,
  runTeam,
  scanLocalRuntimes,
  shellQuote,
  startCliDeviceLogin,
  testConnection,
} from './agents.mjs';
import {
  createVaultManager,
  loadOrCreateHubKeys,
  LOCAL_MODEL_PRESETS,
  LOCAL_PROVIDERS,
  PROVIDER_PRESETS,
} from './vault.mjs';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const WEBAPP_DIR = join(__dirname, 'webapp');
const MEDIA_EXT_RE = /\.(?:png|jpe?g|webp|gif|mp4|mov|webm)$/i;

export function verifyTelegramInitData(initData, botToken, allowedUserId = null, maxAgeSec = 86_400) {
  if (!initData || !botToken) return { ok: false, error: 'Missing initData or bot token' };
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash || !/^[0-9a-f]{64}$/i.test(hash)) return { ok: false, error: 'Invalid hash' };

  const entries = [];
  for (const [k, v] of params.entries()) {
    if (k !== 'hash') entries.push([k, v]);
  }
  entries.sort(([a], [b]) => a.localeCompare(b));
  const dataCheckString = entries.map(([k, v]) => `${k}=${v}`).join('\n');

  const secretKey = createHmac('sha256', 'WebAppData').update(botToken).digest();
  const expectedHex = createHmac('sha256', secretKey).update(dataCheckString).digest('hex');

  const a = Buffer.from(hash.toLowerCase(), 'hex');
  const b = Buffer.from(expectedHex.toLowerCase(), 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, error: 'Signature mismatch' };
  }

  const authDate = Number(params.get('auth_date') || 0);
  if (maxAgeSec > 0 && (!authDate || Math.abs(Math.floor(Date.now() / 1000) - authDate) > maxAgeSec)) {
    return { ok: false, error: 'Expired initData' };
  }

  let user = null;
  try {
    user = JSON.parse(params.get('user') || 'null');
  } catch {
    return { ok: false, error: 'Invalid user JSON' };
  }
  if (!user || !user.id) return { ok: false, error: 'Missing user' };
  if (allowedUserId && String(user.id) !== String(allowedUserId)) {
    return { ok: false, error: 'Unauthorized Telegram user' };
  }
  return { ok: true, user };
}

export function issueAppToken(userId, botToken, ttlSec = 86_400) {
  const payload = Buffer.from(
    JSON.stringify({ uid: String(userId), exp: Math.floor(Date.now() / 1000) + ttlSec }),
    'utf8',
  ).toString('base64url');
  const sig = createHmac('sha256', `AgentHubToken:${botToken}`).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifyAppToken(token, botToken, allowedUserId = null) {
  if (!token || !botToken || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return null;
  const expected = createHmac('sha256', `AgentHubToken:${botToken}`).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!parsed?.uid || !parsed?.exp) return null;
    if (Math.floor(Date.now() / 1000) > parsed.exp) return null;
    if (allowedUserId && String(parsed.uid) !== String(allowedUserId)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function loadSessionsStore(filePath) {
  try {
    if (existsSync(filePath)) {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      if (Array.isArray(parsed.sessions)) return parsed;
    }
  } catch {
    // ignore corrupt
  }
  return { sessions: [] };
}

export function saveSessionsStore(store, filePath) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(store, null, 2));
  renameSync(tmp, filePath);
}

function readJsonBody(req, maxBytes = 32 * 1024 * 1024) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error('Request body too large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolveBody(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function readRawBody(req, maxBytes = 32 * 1024 * 1024) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error('Upload too large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolveBody(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function mimeForFile(filePath) {
  const ext = extname(filePath).toLowerCase();
  const map = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.webmanifest': 'application/manifest+json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.mp4': 'video/mp4',
    '.mov': 'video/quicktime',
    '.webm': 'video/webm',
  };
  return map[ext] || 'application/octet-stream';
}

function makeMediaEntry(filePath) {
  const lower = filePath.toLowerCase();
  const kind = lower.endsWith('.mp4') || lower.endsWith('.mov') || lower.endsWith('.webm') ? 'video' : 'image';
  return { path: filePath, name: basename(filePath), kind };
}

function autoTitle(text) {
  const clean = String(text || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return 'New session';
  return clean.length > 48 ? `${clean.slice(0, 48)}…` : clean;
}

function stripOuterFence(s) {
  const t = String(s || '').trim();
  const m = t.match(/^```[^\r\n]*\r?\n([\s\S]*?)\r?\n?```$/);
  return m ? m[1] : t;
}

function cleanArg(s) {
  return String(s || '').trim().replace(/^`+|`+$/g, '').replace(/^["']|["']$/g, '').trim();
}

export function parseLocalToolCall(rawOut, { allowWeb = true, allowWrite = true } = {}) {
  const trimmed = String(rawOut || '').trim();
  if (!trimmed) return null;
  const text = stripOuterFence(trimmed).trim();

  if (allowWrite) {
    const mWrite = text.match(/\[WRITE_FILE:\s*([^\r\n\]]+)\]\s*\r?\n([\s\S]*?)\r?\n?\[\/WRITE_FILE\]/i);
    if (mWrite) {
      return { type: 'write', path: cleanArg(mWrite[1]), content: stripOuterFence(mWrite[2]) };
    }
    const mBashClosed = text.match(/\[BASH\]\s*\r?\n([\s\S]*?)\r?\n?\[\/BASH\]/i);
    if (mBashClosed) {
      const command = stripOuterFence(mBashClosed[1]).trim();
      if (command) return { type: 'bash', command };
    }
    const mBashMultiBracket = text.match(/\[BASH:\s*([\s\S]+)\]\s*$/i);
    if (mBashMultiBracket) {
      const command = stripOuterFence(mBashMultiBracket[1]).trim();
      if (command) return { type: 'bash', command };
    }
    const mBashSingle = text.match(/\[BASH:\s*([^\r\n\]]+)\]/i);
    if (mBashSingle) {
      const command = cleanArg(mBashSingle[1]);
      if (command) return { type: 'bash', command };
    }
    const mBashOpen = text.match(/^\[BASH\]\s*\r?\n([\s\S]+)$/i);
    if (mBashOpen) {
      const command = stripOuterFence(mBashOpen[1]).trim();
      if (command) return { type: 'bash', command };
    }
  }

  const mRead = text.match(/\[READ_FILE:\s*([^\r\n\]]+)\]/i);
  if (mRead) {
    const path = cleanArg(mRead[1]);
    if (path) return { type: 'read', path };
  }

  if (allowWeb) {
    const mWeb = text.match(/\[WEB_SEARCH:\s*([^\r\n\]]+)\]/i);
    if (mWeb) {
      const query = cleanArg(mWeb[1]);
      if (query) return { type: 'web', query };
    }
  }

  return null;
}

export function startWebAppServer(deps) {
  const {
    port = Number(process.env.WEBAPP_PORT || 8788),
    host = process.env.WEBAPP_HOST || '127.0.0.1',
    botToken = '',
    authSecret = '',
    adminPassword = process.env.VIRELIA_ADMIN_PASSWORD || '',
    botUsername = process.env.TELEGRAM_BOT_USERNAME || '',
    allowedUserId = 'local-admin',
    hubDir,
    filesDir,
    voiceDir,
    transcribeBin,
    transcribeScript,
    state,
    saveState,
    listProjects,
    isDangerousCommand,
    extractMediaPaths,
    saveJobLog,
    recordJob,
    pendingApprovals,
    onNotifyTelegram = null,
  } = deps;

  // Dedicated random keys (see vault.mjs). The bot token, HUB_VAULT_SECRET and
  // the standalone authSecret are only legacy inputs for migrating old vaults.
  const hubKeys = deps.keys || loadOrCreateHubKeys(hubDir);
  const signingSecret = hubKeys.signingKey;
  const effectiveAdminId = String(allowedUserId || 'local-admin');

  let standaloneLegacySecret = '';
  try {
    standaloneLegacySecret = JSON.parse(readFileSync(join(hubDir, '.standalone-auth.json'), 'utf8')).authSecret || '';
  } catch {}
  const vault = createVaultManager({
    hubDir,
    adminUserId: effectiveAdminId,
    vaultKey: hubKeys.vaultKey,
    legacySecrets: [process.env.HUB_VAULT_SECRET, authSecret, botToken, standaloneLegacySecret],
  });
  const vaultSummary = vault.migrateAllProfiles();
  if (vaultSummary.migrated) console.log(`Vault: migrated ${vaultSummary.migrated} profile(s) to the dedicated vault key (backups kept as *.bak-v1-*).`);
  for (const l of vaultSummary.locked) console.error(`Vault: profile for user ${l.uid} is locked: ${l.error}`);

  const personal = user => process.env.VIRELIA_VIOLET === '1' && user?.id === 'local-admin' && user.role === 'admin';
  function bridgeKey(c) {
    if (c.id !== 'antigravity-local' || c.provider !== 'antigravity' || c.kind !== 'openai_compat' ||
        c.baseUrl !== 'http://127.0.0.1:11435/v1') return '';
    try {
      return parseEnv(readFileSync(join(process.env.HOME,'.config/virelia/agy-bridge.env'),'utf8')).AGY_BRIDGE_TOKEN || '';
    } catch { return ''; }
  }
  function runtimeProfile(user) {
    const profile = vault.getUserProfile(user.id);
    if (personal(user)) {
      profile.connections = profile.connections.map(c => ({...c, apiKey:c.apiKey || bridgeKey(c)}));
    }
    return profile;
  }
  const owner = vault.getUser(effectiveAdminId);
  if (personal(owner)) {
    try {
      const p = vault.getUserProfile(owner.id);
      if (!p.orchestrator.desktopAccountsImported) {
        for (const c of p.connections) {
          if (c.kind === 'cli' ? checkCliAuthStatus(c.cliAgent,owner.cliHome).connected : bridgeKey(c)) c.enabled = true;
        }
        p.orchestrator.desktopAccountsImported = true;
        vault.saveUserProfile(owner.id,p);
      }
    } catch (err) {
      console.error(`Vault: ${err.message}`);
    }
  }

  // Migrate legacy single-user sessions.json into admin's per-user folder once
  const legacySessionsFile = join(hubDir, 'sessions.json');
  const adminSessionsFile = vault.userSessionsFile(effectiveAdminId);
  if (existsSync(legacySessionsFile) && !existsSync(adminSessionsFile)) {
    try {
      mkdirSync(dirname(adminSessionsFile), { recursive: true });
      writeFileSync(adminSessionsFile, readFileSync(legacySessionsFile));
    } catch {}
  }

  const userStores = new Map(); // uid -> { sessions: [] }
  const sseClients = new Map(); // res -> { uid }
  const activeRuns = new Map(); // `${uid}:${sessionId}` -> { abort, jobId, messageId }

  function getUserStore(uid) {
    const key = String(uid);
    if (!userStores.has(key)) {
      const store = loadSessionsStore(vault.userSessionsFile(key));
      for (const session of store.sessions) {
        for (const msg of session.messages || []) {
          if (msg.role === 'assistant' && msg.status === 'running') {
            msg.status = 'error';
            msg.blocks = (msg.blocks || []).map((b) =>
              b.status === 'running' ? { ...b, status: 'done' } : b
            );
            const cpNote = msg.checkpoint?.at
              ? ` (last checkpoint #${msg.checkpoint.count} at ${msg.checkpoint.at}, ${msg.checkpoint.elapsedSec || msg.elapsedSec || '?'}s)`
              : '';
            const hasPartial = Boolean(String(msg.text || '').trim()) || (msg.blocks || []).some((b) => b.type === 'thinking' && String(b.text || '').trim());
            msg.text = hasPartial
              ? `${msg.text || ''}\n\nThe service restarted before the reply finished. Partial progress was preserved${cpNote}.`.trimStart()
              : `The service restarted before the reply finished${cpNote}.`;
          }
        }
      }
      userStores.set(key,store);
    }
    return userStores.get(key);
  }

  function persistUserStore(uid) {
    const key = String(uid);
    saveSessionsStore(getUserStore(key), vault.userSessionsFile(key));
  }

  function broadcast(uid, event, data) {
    const target = String(uid);
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const [res, meta] of sseClients.entries()) {
      if (meta.uid !== target) continue;
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  function allowedRootsForUser(user) {
    if (user.role === 'admin') {
      return ['/root/.grok/sessions/', '/tmp/agent-hub-files/', '/root/', '/srv/agents/', join(hubDir, 'users', user.id), user.workspaceDir];
    }
    return [user.workspaceDir, user.cliHome, join(filesDir, String(user.id))];
  }

  function isPathAllowedForUser(user, targetPath) {
    if (!targetPath) return false;
    const resolved = resolve(String(targetPath));
    if (user.role === 'admin') return true;
    const ws = resolve(user.workspaceDir);
    return resolved === ws || resolved.startsWith(`${ws}/`);
  }

  function safeMediaPathForUser(user, rawPath) {
    if (!rawPath) return null;
    const resolved = resolve(String(rawPath));
    if (!MEDIA_EXT_RE.test(resolved)) return null;
    if (!existsSync(resolved)) return null;
    const roots = allowedRootsForUser(user).map((r) => resolve(r));
    if (!roots.some((r) => resolved === r || resolved.startsWith(`${r}/`))) return null;
    return resolved;
  }

  function listDirsForUser(user) {
    if (user.role === 'admin') return listProjects();
    return [user.workspaceDir];
  }

  function inferThreadKind(s) {
    if (s.kind === 'chat' || s.kind === 'session') return s.kind;
    if (s.serverId && s.serverId !== 'local') return 'session';
    if (Object.keys(s.agentSessions || {}).length > 0) return 'session';
    if ((s.messages || []).some((m) => m.isShell || (m.blocks || []).some((b) => b.type === 'tool'))) return 'session';
    return 'chat';
  }

  function summarizeSession(uid, s) {
    const msgs = s.messages || [];
    const last = msgs[msgs.length - 1];
    const lastAssistant = [...msgs].reverse().find((m) => m.role === 'assistant');
    const totalTokens = msgs.reduce((sum, m) => sum + Number(m.tokens?.input || 0) + Number(m.tokens?.output || 0), 0);
    return {
      id: s.id,
      kind: inferThreadKind(s),
      title: s.title,
      serverId: s.serverId || 'local',
      cwd: s.cwd,
      mode: s.mode,
      readOnly: Boolean(s.readOnly),
      agentSessions: s.agentSessions || {},
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      messageCount: msgs.length,
      totalTokens,
      lastModel: lastAssistant?.model || lastAssistant?.agent || '',
      running: activeRuns.has(`${uid}:${s.id}`),
      preview: last ? String(last.text || '').slice(0, 110) : '',
    };
  }

  function resolveServerForUser(user, serverId) {
    const profile = vault.getUserProfile(user.id);
    return profile.servers.find((s) => s.id === (serverId || 'local')) || profile.servers[0];
  }

  function createSessionForUser(user, opts = {}) {
    const store = getUserStore(user.id);
    const now = new Date().toISOString();
    const kind = opts.kind === 'chat' ? 'chat' : 'session';
    const srv = resolveServerForUser(user, opts.serverId || 'local');
    const isRemote = srv && srv.type === 'ssh';
    const cwd = isRemote
      ? String(opts.cwd || srv.defaultCwd || '/root').trim()
      : opts.cwd && isPathAllowedForUser(user, opts.cwd) && existsSync(opts.cwd)
        ? opts.cwd
        : user.workspaceDir;
    const session = {
      id: randomBytes(6).toString('hex'),
      kind,
      title: opts.title?.trim() || (kind === 'chat' ? 'New chat' : 'New session'),
      serverId: srv?.id || 'local',
      cwd,
      mode: typeof opts.mode === 'string' && opts.mode.trim() ? opts.mode.trim() : 'auto',
      readOnly: Boolean(opts.readOnly),
      agentSessions: {},
      createdAt: now,
      updatedAt: now,
      messages: [],
    };
    store.sessions.unshift(session);

    persistUserStore(user.id);
    broadcast(user.id, 'session_updated', summarizeSession(user.id, session));
    return session;
  }

  function getSessionForUser(uid, sessionId) {
    return getUserStore(uid).sessions.find((s) => s.id === sessionId) || null;
  }

  function authenticate(req, urlObj) {
    const authHeader = req.headers.authorization || '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const queryTok = urlObj.searchParams.get('t') || '';
    const token = bearer || queryTok;
    if (token) {
      const verified = verifyAppToken(token, signingSecret);
      if (verified) {
        const user = vault.getUser(verified.uid);
        if (user && user.status === 'active') return { ok: true, uid: user.id, user };
      }
    }
    const initHeader = req.headers['x-telegram-init-data'] || '';
    if (initHeader && botToken) {
      const v = verifyTelegramInitData(initHeader, botToken);
      if (v.ok) {
        const user = vault.getUser(v.user.id);
        if (user && user.status === 'active') return { ok: true, uid: user.id, user };
      }
    }
    return { ok: false };
  }

  function enrichedConnections(user) {
    const profile = runtimeProfile(user);
    return profile.connections.map((c) => {
      const safe = vault.sanitizeConnectionForClient(c);
      if (personal(user) && bridgeKey(c)) safe.apiKeyMasked = '';
      if (c.kind === 'cli') {
        const auth = checkCliAuthStatus(c.cliAgent, user.cliHome);
        const login = getCliDeviceLoginState(user.id, c.cliAgent, user.cliHome);
        return { ...safe, sharedLogin:personal(user), connected: auth.connected, statusDetail: auth.detail, login };
      }
      const noKeyNeeded = c.category === 'local' || LOCAL_PROVIDERS.has(c.provider) || c.provider === 'custom';
      return {
        ...safe,
        connected: Boolean(c.baseUrl && c.model && (c.apiKey || noKeyNeeded)),
        statusDetail: c.model ? `${c.model} · ${c.baseUrl}` : 'Configure base URL & model',
      };
    });
  }

  function listApprovalsForUser(user) {
    const out = [];
    const now = Date.now();
    for (const [id, item] of pendingApprovals.entries()) {
      const ts = item.createdAt || item.at || 0;
      if (now - ts > 10 * 60_000) {
        pendingApprovals.delete(id);
        continue;
      }
      if (user.role !== 'admin' && String(item.uid || '') !== String(user.id)) continue;
      out.push({ id, cmd: item.cmd, cwd: item.cwd, sessionId: item.sessionId || null, createdAt: ts });
    }
    return out;
  }

  async function resolveApprovalForUser(user, id, approved) {
    const item = pendingApprovals.get(id);
    if (!item) return { ok: false, error: 'Approval expired or not found' };
    if (user.role !== 'admin' && String(item.uid || '') !== String(user.id)) {
      return { ok: false, error: 'Forbidden' };
    }
    pendingApprovals.delete(id);

    const ownerUid = item.uid || user.id;
    const session = item.sessionId ? getSessionForUser(ownerUid, item.sessionId) : null;

    if (item.kind === 'agent_retry') {
      const targetMsg = session?.messages?.find((m) => (m.blocks || []).some((b) => b.type === 'approval' && b.approvalId === id));
      if (!approved) {
        if (targetMsg) {
          for (const b of targetMsg.blocks || []) {
            if (b.type === 'approval' && b.approvalId === id) {
              b.status = 'rejected';
              b.output = 'User declined elevated access.';
            }
          }
          targetMsg.status = 'cancelled';
          broadcast(ownerUid, 'message_delta', { sessionId: session.id, message: targetMsg });
          persistUserStore(ownerUid);
        }
        broadcast(ownerUid, 'approvals_updated', listApprovalsForUser(user));
        return { ok: true, approved: false, cmdOk: true, output: 'Declined.' };
      }

      const prof = vault.getUserProfile(ownerUid);
      const conn = prof.connections.find((c) => c.id === item.connId);
      const targetSrv = item.serverId ? resolveServerForUser(user, item.serverId) : null;
      if (!conn || !session || !targetMsg) {
        return { ok: false, error: 'Connection or session no longer available.' };
      }
      for (const b of targetMsg.blocks || []) {
        if (b.type === 'approval' && b.approvalId === id) {
          b.status = 'approved';
          b.output = 'Approved — retrying with full access…';
        }
      }
      targetMsg.status = 'running';
      broadcast(ownerUid, 'message_delta', { sessionId: session.id, message: targetMsg });
      persistUserStore(ownerUid);
      broadcast(ownerUid, 'approvals_updated', listApprovalsForUser(user));

      const retryCtrl = new AbortController();
      const runKey = `${ownerUid}:${session.id}`;
      activeRuns.set(runKey, { abort: retryCtrl, jobId: `ap-${id}`, messageId: targetMsg.id });
      const startedAt = Date.now();
      (async () => {
        try {
          const res = await runConnection(conn, item.prompt, item.cwd, {
            signal: retryCtrl.signal,
            readOnly: false,
            dangerFullAccess: true,
            cliHome: user.cliHome,
            server: targetSrv,
            sessionId: item.agentSessionId || null,
            model: item.model || undefined,
            thinking: item.thinking || 'auto',
            onProgress: (_trace, snap) => {
              if (snap) {
                targetMsg.model = snap.model || targetMsg.model;
                targetMsg.blocks = [
                  ...(snap.blocks || []),
                  { type: 'approval', approvalId: id, command: item.cmd, cwd: item.cwd, status: 'approved', output: 'Retrying with full access' },
                ];
                targetMsg.text = snap.text || targetMsg.text;
                if (snap.tokens) targetMsg.tokens = snap.tokens;
                if (snap.sessionId) targetMsg.sessionId = snap.sessionId;
              }
              targetMsg.elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
              broadcast(ownerUid, 'message_delta', { sessionId: session.id, message: targetMsg });
            },
          });
          if (res.sessionId && conn.cliAgent) {
            session.agentSessions = { ...(session.agentSessions || {}), [conn.cliAgent]: res.sessionId };
          }
          targetMsg.text = res.output;
          targetMsg.blocks = [
            ...(res.blocks || []),
            { type: 'approval', approvalId: id, command: item.cmd, cwd: item.cwd, status: 'approved', output: 'Completed with approved full access' },
          ];
          targetMsg.tokens = res.tokens || targetMsg.tokens;
          targetMsg.status = retryCtrl.signal.aborted ? 'cancelled' : res.ok ? 'done' : 'error';
        } catch (err) {
          targetMsg.status = retryCtrl.signal.aborted ? 'cancelled' : 'error';
          targetMsg.text = `${targetMsg.text || ''}\n\n[Retry error: ${err.message}]`.trim();
        } finally {
          targetMsg.elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
          activeRuns.delete(runKey);
          persistUserStore(ownerUid);
          broadcast(ownerUid, 'message_delta', { sessionId: session.id, message: targetMsg });
          broadcast(ownerUid, 'session_updated', summarizeSession(ownerUid, session));
        }
      })();
      return { ok: true, approved: true, cmdOk: true, output: 'Approved — retrying with full access…' };
    }

    let output = '';
    let cmdOk = true;
    if (approved) {
      try {
        const targetSrv = item.serverId ? resolveServerForUser(user, item.serverId) : null;
        const { stdout, stderr } = await execOnServer(targetSrv, item.cmd, item.cwd, { timeoutMs: 120_000 });
        output = [stdout, stderr].filter(Boolean).join('\n').trim() || '(no output)';
      } catch (err) {
        cmdOk = false;
        output = [err.stdout, err.stderr, err.message].filter(Boolean).join('\n').trim();
      }
    }

    if (session) {
      for (const m of session.messages) {
        for (const b of m.blocks || []) {
          if (b.type === 'approval' && b.approvalId === id) {
            b.status = approved ? (cmdOk ? 'approved' : 'error') : 'rejected';
            b.output = output.slice(0, 16_000);
            m.status = approved ? (cmdOk ? 'done' : 'error') : 'cancelled';
            m.text = approved
              ? `Executed \`${item.cmd}\`:\n\`\`\`\n${output.slice(0, 10_000)}\n\`\`\``
              : `Rejected command: \`${item.cmd}\``;
            broadcast(ownerUid, 'message_delta', { sessionId: session.id, message: m });
          }
        }
      }
      persistUserStore(ownerUid);
    }
    broadcast(ownerUid, 'approvals_updated', listApprovalsForUser(user));
    return { ok: true, approved, cmdOk, output };
  }

  function shouldSearchLocalWeb(prompt, mode) {
    if (mode === 'on') return true;
    if (mode === 'off') return false;
    const q = String(prompt || '').trim();
    const low = q.toLowerCase();
    if (q.length < 6) return false;
    if (/\b(search|google|look up|lookup|find online|web search|browse|latest news|current price|weather|stock price)\b/i.test(low)) return true;
    if (/^(hi|hello|hey|yo|sup|thanks|thank you|ok|okay|yes|no|good (morning|afternoon|evening))\b[!?. ]*$/i.test(low)) return false;
    if (/\b(today|tonight|yesterday|this week|this month|this year|current|currently|right now|nowadays|situation|state of|latest|newest|recent|recently|news|price|cost|weather|score|released|release date|version|changelog|benchmark|ceo|president|who won|who is|what happened|update|trend|2025|2026|2027|bitcoin|btc|eth|crypto|market)\b/i.test(low)) return true;
    return false;
  }

  async function runLocalWebSearch(query, signal) {
    const sRes = await fetch('http://127.0.0.1:8080/api/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: String(query || '').slice(0, 240), max_results: 5, fetch_pages: 3 }),
      signal,
    });
    if (!sRes.ok) return null;
    const sData = await sRes.json();
    const hits = Array.isArray(sData.results) ? sData.results : [];
    if (!hits.length) return null;
    const items = hits.map((h) => ({ index: h.index, title: h.title, url: h.url, domain: h.domain }));
    const ctxBlocks = hits.map((h) => {
      const body = h.excerpt ? `${h.snippet}\nExcerpt: ${h.excerpt}` : h.snippet;
      return `[${h.index}] ${h.title} (${h.url})\n${body}`;
    }).join('\n\n');
    return {
      date: sData.date || new Date().toISOString().slice(0, 10),
      items,
      ctxBlocks,
    };
  }

  async function runSessionTurn(user, session, promptText, { isShell = false, attachments = [], forceTier = null, thinking = 'auto', webSearch = 'auto' } = {}) {
    const profile = runtimeProfile(user);
    const targetServer = resolveServerForUser(user, session.serverId || 'local');
    const isRemoteServer = targetServer && targetServer.type === 'ssh';
    if (isShell && !isRemoteServer && !user.allowShell && user.role !== 'admin') {
      throw new Error('Direct host VPS shell access is restricted to Admin or approved users. Connect your own SSH server in Connections to run shell commands.');
    }
    const maxCap = Number(profile.orchestrator?.maxSessionTokens || 0);
    if (!isShell && maxCap > 0) {
      const used = (session.messages || []).reduce(
        (sum, m) => sum + Number(m.tokens?.input || 0) + Number(m.tokens?.output || 0),
        0,
      );
      if (used >= maxCap) {
        const err = new Error(`Session reached its ${Math.round(maxCap / 1000)}k token cap (${Math.round(used / 1000)}k used). Compact this session or start a new one.`);
        err.status = 409;
        throw err;
      }
    }

    const nowIso = new Date().toISOString();
    const userMsg = {
      id: randomBytes(5).toString('hex'),
      role: 'user',
      text: promptText,
      isShell,
      attachments,
      createdAt: nowIso,
    };
    session.messages.push(userMsg);
    if (['New session','New chat'].includes(session.title) && promptText.trim()) {
      session.title = autoTitle(promptText);
    }
    session.updatedAt = nowIso;

    if (isShell && isDangerousCommand(promptText)) {
      const approvalId = randomBytes(4).toString('hex');
      pendingApprovals.set(approvalId, {
        id: approvalId,
        uid: user.id,
        cmd: promptText,
        cwd: session.cwd,
        serverId: targetServer?.id || 'local',
        sessionId: session.id,
        createdAt: Date.now(),
      });
      const assistantMsg = {
        id: randomBytes(5).toString('hex'),
        role: 'assistant',
        agent: 'shell',
        model: 'bash',
        text: `Confirmation required before running potentially destructive command:\n\`\`\`bash\n${promptText}\n\`\`\``,
        blocks: [{ type: 'approval', approvalId, command: promptText, cwd: session.cwd, status: 'pending' }],
        media: [],
        tokens: { input: 0, output: 0, cached: 0 },
        elapsedSec: '0.0',
        status: 'waiting_approval',
        createdAt: new Date().toISOString(),
      };
      session.messages.push(assistantMsg);
      persistUserStore(user.id);
      broadcast(user.id, 'session_updated', summarizeSession(user.id, session));
      broadcast(user.id, 'message_delta', { sessionId: session.id, message: userMsg });
      broadcast(user.id, 'message_delta', { sessionId: session.id, message: assistantMsg });
      broadcast(user.id, 'approvals_updated', listApprovalsForUser(user));
      if (onNotifyTelegram && profile.orchestrator?.notifyTelegramLongJobs !== false && /^\d+$/.test(String(user.id))) {
        onNotifyTelegram(Number(user.id), `⚠️ <b>Approval needed</b> in "${session.title}"\n<code>${promptText.slice(0, 140)}</code>`).catch(() => {});
      }
      return { userMsg, assistantMsg };
    }

    const modeConn =
      profile.connections.find((c) => c.id === session.mode) ||
      profile.connections.find((c) => c.kind === 'cli' && c.cliAgent === session.mode) ||
      null;

    const jobId = Math.random().toString(36).slice(2, 7);
    const assistantMsg = {
      id: randomBytes(5).toString('hex'),
      role: 'assistant',
      agent: isShell ? 'shell' : session.mode === 'auto' ? 'orchestrator' : modeConn?.label || session.mode,
      model: isShell ? 'bash' : modeConn?.model || null,
      text: '',
      plan: null,
      blocks: [],
      media: [],
      tokens: { input: 0, output: 0, cached: 0 },
      elapsedSec: '0.0',
      jobId,
      sessionId: null,
      status: 'running',
      createdAt: new Date().toISOString(),
    };
    session.messages.push(assistantMsg);
    persistUserStore(user.id);

    const runKey = `${user.id}:${session.id}`;
    const abortCtrl = new AbortController();
    activeRuns.set(runKey, { abort: abortCtrl, jobId, messageId: assistantMsg.id });
    broadcast(user.id, 'session_updated', summarizeSession(user.id, session));
    broadcast(user.id, 'message_delta', { sessionId: session.id, message: userMsg });
    broadcast(user.id, 'message_delta', { sessionId: session.id, message: assistantMsg });
    broadcast(user.id, 'job_started', { jobId, sessionId: session.id, agent: assistantMsg.agent, cwd: session.cwd });

    const historyForApi = session.messages.slice(0, -2)
      .filter((m,i,all) => (modeConn?.provider !== 'violet' && session.mode !== 'auto') ||
        (m.role === 'assistant' ? m.status === 'done' : all[i+1]?.status === 'done'))
      .map((m) => ({ role: m.role, text: m.text }));

    (async () => {
      const startedAt = Date.now();
      let lastPush = 0, lastSave = startedAt, checkpointCount = 0;
      const saveCheckpoint = (label = '') => {
        const now = Date.now();
        checkpointCount += 1;
        lastSave = now;
        const elapsedSec = ((now - startedAt) / 1000).toFixed(1);
        assistantMsg.elapsedSec = elapsedSec;
        assistantMsg.checkpoint = {
          count: checkpointCount,
          at: new Date(now).toISOString(),
          elapsedSec,
          ...(label ? { label } : {}),
        };
        persistUserStore(user.id);
        broadcast(user.id, 'message_delta', { sessionId: session.id, message: assistantMsg });
      };
      const checkpointTimer = setInterval(() => {
        if (abortCtrl.signal.aborted) return;
        saveCheckpoint('auto');
      }, 30_000);
      const pushDelta = (force = false) => {
        const now = Date.now();
        if (!force && now - lastPush < 140) return;
        lastPush = now;
        if (now - lastSave > 15000) {
          saveCheckpoint('stream');
          return;
        }
        assistantMsg.elapsedSec = ((now - startedAt) / 1000).toFixed(1);
        broadcast(user.id, 'message_delta', { sessionId: session.id, message: assistantMsg });
      };

      const grokHome = join(user.cliHome || '/root', '.grok');

      try {
        if (isShell) {
          assistantMsg.blocks = [
            { type: 'tool', id: `sh-${jobId}`, name: 'bash', input: { command: promptText }, output: '', isError: false, status: 'running' },
          ];
          pushDelta(true);
          try {
            const { stdout, stderr } = await execOnServer(targetServer, promptText, session.cwd, {
              timeoutMs: 120_000,
              signal: abortCtrl.signal,
            });
            const combined = [stdout, stderr].filter(Boolean).join('\n').trim() || '(no output)';
            assistantMsg.blocks[0].output = combined.slice(0, 24_000);
            assistantMsg.blocks[0].status = 'done';
            assistantMsg.text = `\`\`\`\n${combined.slice(0, 12_000)}\n\`\`\``;
            assistantMsg.status = 'done';
            const logFile = saveJobLog(jobId, `$ ${promptText}\n\n${combined}`);
            recordJob({ id: jobId, uid: user.id, agent: 'shell', ok: true, elapsedSec: ((Date.now() - startedAt) / 1000).toFixed(1), cwd: session.cwd, at: new Date().toISOString(), logFile });
          } catch (err) {
            const combined = [err.stdout, err.stderr, err.message].filter(Boolean).join('\n').trim();
            assistantMsg.blocks[0].output = combined.slice(0, 24_000);
            assistantMsg.blocks[0].isError = true;
            assistantMsg.blocks[0].status = 'error';
            assistantMsg.text = `Command failed:\n\`\`\`\n${combined.slice(0, 12_000)}\n\`\`\``;
            assistantMsg.status = 'error';
            const logFile = saveJobLog(jobId, `$ ${promptText}\n\n${combined}`);
            recordJob({ id: jobId, uid: user.id, agent: 'shell', ok: false, elapsedSec: ((Date.now() - startedAt) / 1000).toFixed(1), cwd: session.cwd, at: new Date().toISOString(), logFile });
          }
          return;
        }

        const attachNote = attachments.length
          ? `\n\nAttached files saved on the host:\n${attachments.map((a) => `- ${a.path} (${a.name})`).join('\n')}`
          : '';
        const fullPrompt = `${promptText}${attachNote}`;

        if (session.mode === 'auto' || (personal(user) && session.mode === 'team')) {
          const orchCfg = { ...(profile.orchestrator || {}) };
          const orchBlocks = [];
          if (shouldSearchLocalWeb(promptText, webSearch)) {
            assistantMsg.blocks = [{ type: 'sources', status: 'running', items: [] }];
            pushDelta(true);
            try {
              const found = await runLocalWebSearch(promptText, abortCtrl.signal);
              if (found) {
                orchBlocks.push({ type: 'sources', status: 'done', items: found.items });
                assistantMsg.blocks = orchBlocks.map((b) => ({ ...b }));
                pushDelta(true);
                orchCfg.systemPrompt = [
                  orchCfg.systemPrompt || '',
                  `Today's date is ${found.date}. Live web search results are attached below; use them directly, cite inline as [1], [2], and never claim you lack web access.\n\nWeb Search Results:\n${found.ctxBlocks}`,
                ].filter(Boolean).join('\n\n');
              }
            } catch {
              // Proceed without web context if search fails
            }
          }
          const { plan, results, final, sessions, lastWorkerId } = await orchestrateDynamic(fullPrompt, session.cwd, {
            connections: profile.connections,
            orchestrator: orchCfg,
            history: historyForApi,
            sessions: session.agentSessions || {},
            lastWorkerId: session.lastWorkerId || null,
            forceTier,
            thinking,
            server: targetServer,
            readOnly: session.readOnly,
            cliHome: user.cliHome,
            signal: abortCtrl.signal,
            onPlan: (p) => {
              assistantMsg.plan = p;
              pushDelta(true);
            },
            onStep: (stepLabel, _trace, snap) => {
              assistantMsg.agent = stepLabel;
              if (snap) {
                assistantMsg.model = snap.model || stepLabel;
                assistantMsg.blocks = [...orchBlocks, ...(snap.blocks || [])];
                assistantMsg.text = snap.text || assistantMsg.text;
                if (snap.tokens) assistantMsg.tokens = snap.tokens;
                if (snap.sessionId) assistantMsg.sessionId = snap.sessionId;
              }
              pushDelta(false);
            },
          });

          session.agentSessions = sessions;
          if (lastWorkerId) session.lastWorkerId = lastWorkerId;
          assistantMsg.plan = plan;
          assistantMsg.tier = results[results.length - 1]?.tier || plan.tier || 'balanced';
          assistantMsg.agent = results.map((r) => r.label || r.agent).join(' + ') || 'Orchestrator';
          assistantMsg.model = results[results.length - 1]?.model || assistantMsg.agent;
          assistantMsg.text = abortCtrl.signal.aborted ? (final || assistantMsg.text || '') : final;
          assistantMsg.blocks = [
            ...orchBlocks,
            ...results.flatMap((r) =>
              results.length > 1
                ? [{ type: 'step', agent: r.label || r.agent, model: r.model, ok: r.ok, elapsedSec: r.elapsedSec }, ...(r.blocks || [])]
                : r.blocks || [],
            ),
          ];
          assistantMsg.tokens = results.reduce(
            (acc, r) => ({
              input: acc.input + Number(r.tokens?.input || 0),
              output: acc.output + Number(r.tokens?.output || 0),
              cached: acc.cached + Number(r.tokens?.cached || 0),
            }),
            { input: 0, output: 0, cached: 0 },
          );
          assistantMsg.sessionId = results[results.length - 1]?.sessionId || null;
          assistantMsg.status = abortCtrl.signal.aborted
            ? 'cancelled'
            : results.length && results.every((r) => r.ok)
              ? 'done'
              : results.length === 0
                ? 'done'
                : 'error';
          const fullTrace = results.map((r) => `=== ${r.label || r.agent} (${r.ok ? 'ok' : 'err'}, ${r.elapsedSec}s) ===\n${r.trace || r.output}`).join('\n\n');
          const logFile = saveJobLog(jobId, `Plan: ${JSON.stringify(plan)}\n\n${fullTrace}\n\n=== FINAL ===\n${final}`);
          const mediaPaths = extractMediaPaths(`${final}\n${fullTrace}`, {
            cwd: session.cwd,
            sessionIds: [...results.map((r) => r.sessionId), session.agentSessions?.grok].filter(Boolean),
            startedAt,
            grokHome,
          });
          assistantMsg.media = mediaPaths.map(makeMediaEntry);
          recordJob({
            id: jobId,
            uid: user.id,
            agent: assistantMsg.agent,
            ok: results.every((r) => r.ok),
            elapsedSec: ((Date.now() - startedAt) / 1000).toFixed(1),
            cwd: session.cwd,
            at: new Date().toISOString(),
            logFile,
          });
        } else if (session.mode === 'team') {
          const results = await runTeam(fullPrompt, session.cwd, {
            signal: abortCtrl.signal,
            readOnly: session.readOnly,
            onStep: (stepAgent, _trace, snap) => {
              assistantMsg.agent = stepAgent;
              if (snap) {
                assistantMsg.model = snap.model || stepAgent;
                assistantMsg.blocks = snap.blocks || [];
                assistantMsg.text = snap.text || assistantMsg.text;
              }
              pushDelta(false);
            },
          });
          assistantMsg.agent = 'Team';
          assistantMsg.text = results.map((r) => `### ${r.agent} (${r.ok ? 'ok' : 'err'}, ${r.elapsedSec}s)\n\n${r.output}`).join('\n\n');
          assistantMsg.blocks = results.flatMap((r) => [
            { type: 'step', agent: r.agent, model: r.model, ok: r.ok, elapsedSec: r.elapsedSec },
            ...(r.blocks || []),
          ]);
          assistantMsg.status = abortCtrl.signal.aborted ? 'cancelled' : results.every((r) => r.ok) ? 'done' : 'error';
          const fullTrace = results.map((r) => `=== ${r.agent} ===\n${r.trace || r.output}`).join('\n\n');
          const logFile = saveJobLog(jobId, fullTrace);
          const mediaPaths = extractMediaPaths(`${assistantMsg.text}\n${fullTrace}`, {
            cwd: session.cwd,
            sessionIds: results.map((r) => r.sessionId).filter(Boolean),
            startedAt,
            grokHome,
          });
          assistantMsg.media = mediaPaths.map(makeMediaEntry);
          recordJob({ id: jobId, uid: user.id, agent: 'team', ok: results.every((r) => r.ok), elapsedSec: ((Date.now() - startedAt) / 1000).toFixed(1), cwd: session.cwd, at: new Date().toISOString(), logFile });
        } else {
          if (modeConn && !modeConn.enabled) throw Error("Enable this connection or choose another model.");
          if (!modeConn) throw new Error(`Connection "${session.mode}" not found. Open Connections to configure.`);
          const sessKey = modeConn.kind === 'cli' ? modeConn.cliAgent : modeConn.id;
          const budgetProfile = forceTier === 'fast' ? 'always_fast' : forceTier === 'deep' ? 'deep' : profile.orchestrator?.budgetProfile || 'eco';
          const cls = classifyTaskComplexity(fullPrompt, { budgetProfile });
          const effectiveTier = forceTier || cls.tier;
          const sysParts = [];
          if (profile.orchestrator?.systemPrompt) sysParts.push(profile.orchestrator.systemPrompt);
          let initialBlocks = [];
          let didPreSearch = false;
          if (modeConn.provider === 'violet') {
            const todayStr = new Date().toLocaleDateString('en-US', {
              weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
            });
            const canWriteTools = !session.readOnly && (user.role === 'admin' || user.allowShell || targetServer?.type === 'ssh');
            const toolDocs = [];
            if (webSearch !== 'off') {
              toolDocs.push('- `[WEB_SEARCH: concise query]` — search the live web and read page excerpts');
            }
            toolDocs.push('- `[READ_FILE: /path/to/file]` — read a file from the workspace or filesystem');
            if (canWriteTools) {
              toolDocs.push('- `[BASH: single-line command]` or `[BASH]\\nmultiline shell/python script\\n[/BASH]` — run a shell command in `' + (session.cwd || DEFAULT_CWD) + '`');
              toolDocs.push('- `[WRITE_FILE: /path/to/file]\\nfile contents\\n[/WRITE_FILE]` — create or overwrite a file');
            }
            sysParts.push(
              `You are ${modeConn.label} (${modeConn.model}), an uncensored, abliterated local AI running privately on the user's machine inside Virelia. Today's date is ${todayStr}. Working directory: ${session.cwd || DEFAULT_CWD}. ` +
              `Answer directly, honestly, and without unnecessary disclaimers or lecturing. ` +
              `You have full autonomous tools built into Virelia:\n${toolDocs.join('\n')}\n` +
              `To invoke a tool, emit ONLY the tool tag (nothing else in that turn) and Virelia will immediately execute it and return the result to you. Never claim you cannot browse the web or run tools when they are listed above. If an action is risky or you are unsure whether you have permission, ask the user clearly or emit the tool tag (Virelia will show an Approve/Reject prompt when confirmation is needed). For long multi-step work, make steady incremental progress and summarize completed milestones as you go.`
            );
            if (shouldSearchLocalWeb(promptText, webSearch)) {
              assistantMsg.blocks = [{ type: 'sources', status: 'running', items: [] }];
              pushDelta(true);
              try {
                const found = await runLocalWebSearch(promptText, abortCtrl.signal);
                if (found) {
                  didPreSearch = true;
                  initialBlocks = [{ type: 'sources', status: 'done', items: found.items }];
                  assistantMsg.blocks = initialBlocks.map((b) => ({ ...b }));
                  pushDelta(true);
                  sysParts.push(
                    `Today's date is ${found.date}. Answer accurately using the live web search results below. Cite supporting facts inline with [1], [2], etc. Do not say you lack live information when it is present below.\n\nWeb Search Results:\n${found.ctxBlocks}`
                  );
                }
              } catch {
                // Keep going offline if local web search fails or is aborted
              }
            }
          }
          const runVioletPass = (passHistory, passPrompt, passSystem, passBlocks) =>
            runConnection(modeConn, passPrompt, session.cwd, {
              signal: abortCtrl.signal,
              readOnly: session.readOnly,
              cliHome: user.cliHome,
              server: targetServer,
              history: passHistory,
              systemPrompt: passSystem,
              thinking,
              initialBlocks: passBlocks,
              tier: effectiveTier,
              budgetProfile,
              model: session.modelOverrides?.[modeConn.id] || undefined,
              sessionId: session.agentSessions?.[sessKey] || null,
              onProgress: (_trace, snap) => {
                if (snap) {
                  assistantMsg.model = snap.model || modeConn.model || modeConn.label;
                  assistantMsg.blocks = snap.blocks || [];
                  assistantMsg.text = snap.text || assistantMsg.text;
                  if (snap.tokens) assistantMsg.tokens = snap.tokens;
                  if (snap.sessionId) assistantMsg.sessionId = snap.sessionId;
                }
                pushDelta(false);
              },
            });

          let loopHistory = historyForApi;
          let loopPrompt = fullPrompt;
          let loopSys = sysParts.join('\n\n');
          let accBlocks = [...initialBlocks];
          let res = await runVioletPass(loopHistory, loopPrompt, loopSys, accBlocks);

          // Autonomous multi-step local agent loop (Web Search, Read, Write, Bash)
          const canWriteTools = !session.readOnly && (user.role === 'admin' || user.allowShell || targetServer?.type === 'ssh');
          let waitingApproval = false;
          for (let step = 0; step < 24 && modeConn.provider === 'violet' && !abortCtrl.signal.aborted; step++) {
            const rawOut = String(res.output || '').trim();
            const call = parseLocalToolCall(rawOut, {
              allowWeb: webSearch !== 'off',
              allowWrite: true,
            });
            if (!call) break;

            // If permission is needed (read-only session or destructive shell command), ask the user instead of silently dropping!
            if (call.type === 'bash' && (!canWriteTools || isDangerousCommand(call.command))) {
              const approvalId = randomBytes(4).toString('hex');
              const reason = !canWriteTools
                ? 'Permission needed (session is in Read-Only mode) before running this command:'
                : 'Permission needed before running a potentially destructive command:';
              pendingApprovals.set(approvalId, {
                id: approvalId,
                uid: user.id,
                cmd: call.command,
                cwd: session.cwd || DEFAULT_CWD,
                serverId: targetServer?.id || 'local',
                sessionId: session.id,
                createdAt: Date.now(),
              });
              accBlocks = [
                ...accBlocks,
                { type: 'approval', approvalId, command: call.command, cwd: session.cwd || DEFAULT_CWD, status: 'pending' },
              ];
              assistantMsg.blocks = accBlocks.map((b) => ({ ...b }));
              assistantMsg.text = `${reason}\n\`\`\`bash\n${call.command}\n\`\`\``;
              assistantMsg.status = 'waiting_approval';
              waitingApproval = true;
              saveCheckpoint(`approval-${step + 1}`);
              broadcast(user.id, 'approvals_updated', listApprovalsForUser(user));
              if (onNotifyTelegram && profile.orchestrator?.notifyTelegramLongJobs !== false && /^\d+$/.test(String(user.id))) {
                onNotifyTelegram(
                  Number(user.id),
                  `⚠️ <b>Approval needed</b> in "${session.title}"\n<code>${call.command.slice(0, 140)}</code>`,
                ).catch(() => {});
              }
              break;
            }
            if (call.type === 'write' && !canWriteTools) {
              const p = resolve(session.cwd || DEFAULT_CWD, call.path);
              assistantMsg.blocks = accBlocks.map((b) => ({ ...b }));
              assistantMsg.text = `Permission needed before writing \`${p}\` (${call.content.length} bytes). This session is in **Read-Only** mode — turn off Read-Only (or enable shell/write access) and reply **continue**.`;
              assistantMsg.status = 'waiting_approval';
              waitingApproval = true;
              saveCheckpoint(`permission-${step + 1}`);
              break;
            }

            let toolFeedback = '';
            if (call.type === 'web') {
              const q = call.query;
              const block = { type: 'sources', status: 'running', items: [] };
              accBlocks = [...accBlocks, block];
              assistantMsg.text = '';
              assistantMsg.blocks = accBlocks.map((b) => ({ ...b }));
              pushDelta(true);
              try {
                const found = await runLocalWebSearch(q, abortCtrl.signal);
                if (found) {
                  block.status = 'done';
                  block.items = found.items;
                  toolFeedback = `Web Search Results for "${q}" (${found.date}):\n${found.ctxBlocks}\n\nNow answer the user directly and cite sources as [1], [2], etc.`;
                } else {
                  block.status = 'done';
                  toolFeedback = `Web Search for "${q}" returned no results. Answer using your best knowledge.`;
                }
              } catch (e) {
                block.status = 'done';
                toolFeedback = `Web Search failed: ${e.message}`;
              }
            } else if (call.type === 'read') {
              const p = resolve(session.cwd || DEFAULT_CWD, call.path);
              const block = { type: 'tool', id: `rd-${step}`, name: 'read_file', input: { path: p }, output: '', isError: false, status: 'running' };
              accBlocks = [...accBlocks, block];
              assistantMsg.text = '';
              assistantMsg.blocks = accBlocks.map((b) => ({ ...b }));
              pushDelta(true);
              try {
                const content = readFileSync(p, 'utf8').slice(0, 16_000);
                block.output = content;
                block.status = 'done';
                toolFeedback = `Contents of ${p}:\n\`\`\`\n${content}\n\`\`\``;
              } catch (e) {
                block.output = e.message;
                block.isError = true;
                block.status = 'error';
                toolFeedback = `Failed to read ${p}: ${e.message}`;
              }
            } else if (call.type === 'write') {
              const p = resolve(session.cwd || DEFAULT_CWD, call.path);
              const content = call.content;
              const block = { type: 'tool', id: `wr-${step}`, name: 'write_file', input: { path: p }, output: '', isError: false, status: 'running' };
              accBlocks = [...accBlocks, block];
              assistantMsg.text = '';
              assistantMsg.blocks = accBlocks.map((b) => ({ ...b }));
              pushDelta(true);
              try {
                mkdirSync(dirname(p), { recursive: true });
                writeFileSync(p, content, 'utf8');
                block.output = `Wrote ${content.length} bytes to ${p}`;
                block.status = 'done';
                toolFeedback = `Successfully wrote ${content.length} bytes to ${p}. Continue or summarize what you did.`;
              } catch (e) {
                block.output = e.message;
                block.isError = true;
                block.status = 'error';
                toolFeedback = `Failed to write ${p}: ${e.message}`;
              }
            } else if (call.type === 'bash') {
              const cmd = call.command;
              const block = { type: 'tool', id: `sh-${step}`, name: 'bash', input: { command: cmd }, output: '', isError: false, status: 'running' };
              accBlocks = [...accBlocks, block];
              assistantMsg.text = '';
              assistantMsg.blocks = accBlocks.map((b) => ({ ...b }));
              pushDelta(true);
              try {
                const { stdout, stderr } = await execOnServer(targetServer, cmd, session.cwd || DEFAULT_CWD, {
                  timeoutMs: 600_000,
                  signal: abortCtrl.signal,
                });
                const combined = [stdout, stderr].filter(Boolean).join('\n').trim() || '(no output)';
                block.output = combined.slice(0, 16_000);
                block.status = 'done';
                toolFeedback = `Command \`${cmd}\` output:\n\`\`\`\n${combined.slice(0, 12_000)}\n\`\`\``;
              } catch (e) {
                const combined = [e.stdout, e.stderr, e.message].filter(Boolean).join('\n').trim();
                block.output = combined.slice(0, 16_000);
                block.isError = true;
                block.status = 'error';
                toolFeedback = `Command \`${cmd}\` failed:\n\`\`\`\n${combined.slice(0, 8_000)}\n\`\`\``;
              }
            }
            if (abortCtrl.signal.aborted) break;
            assistantMsg.blocks = accBlocks.map((b) => ({ ...b }));
            saveCheckpoint(`step-${step + 1}`);
            loopHistory = [...loopHistory, { role: 'user', text: loopPrompt }, { role: 'assistant', text: rawOut }];
            loopPrompt = toolFeedback;
            res = await runVioletPass(loopHistory, loopPrompt, loopSys, accBlocks);
          }
          if (res.sessionId) {
            session.agentSessions = { ...(session.agentSessions || {}), [sessKey]: res.sessionId };
          }
          session.lastWorkerId = modeConn.id;
          assistantMsg.agent = modeConn.label;
          assistantMsg.tier = res.tier || effectiveTier;
          assistantMsg.model = res.model || modeConn.model || modeConn.label;
          if (waitingApproval) {
            // Preserve the approval card / permission prompt cleanly
            assistantMsg.status = 'waiting_approval';
          } else if (
            ((modeConn.kind === 'cli' && (modeConn.cliAgent === 'codex' || modeConn.cliAgent === 'claude' || modeConn.cliAgent === 'grok')) ||
              modeConn.provider === 'antigravity') &&
            !session.readOnly &&
            !abortCtrl.signal.aborted &&
            detectApprovalBlocked(res.output)
          ) {
            const approvalId = randomBytes(4).toString('hex');
            const approvalLabel = `Approve & retry "${modeConn.label}" with full access (outside workspace sandbox)`;
            pendingApprovals.set(approvalId, {
              id: approvalId,
              uid: user.id,
              kind: 'agent_retry',
              connId: modeConn.id,
              prompt: fullPrompt,
              agentSessionId: res.sessionId || session.agentSessions?.[sessKey] || null,
              model: session.modelOverrides?.[modeConn.id] || undefined,
              thinking,
              cmd: approvalLabel,
              cwd: session.cwd || DEFAULT_CWD,
              serverId: targetServer?.id || 'local',
              sessionId: session.id,
              createdAt: Date.now(),
            });
            assistantMsg.text = res.output;
            assistantMsg.blocks = [
              ...(res.blocks || []),
              { type: 'approval', approvalId, command: approvalLabel, cwd: session.cwd || DEFAULT_CWD, status: 'pending' },
            ];
            waitingApproval = true;
            broadcast(user.id, 'approvals_updated', listApprovalsForUser(user));
            if (onNotifyTelegram && profile.orchestrator?.notifyTelegramLongJobs !== false && /^\d+$/.test(String(user.id))) {
              onNotifyTelegram(
                Number(user.id),
                `⚠️ <b>Approval needed</b> in "${session.title}"\n${modeConn.label} was blocked by automatic approval — approve in Virelia to retry with full access.`,
              ).catch(() => {});
            }
          } else if (abortCtrl.signal.aborted) {
            const preservedText = (res.output && res.output !== 'Stopped before output.' ? res.output : '') || assistantMsg.text || '';
            const preservedBlocks = res.blocks?.length ? res.blocks : assistantMsg.blocks;
            const hasThink = (preservedBlocks || []).some((b) => b.type === 'thinking' && String(b.text || '').trim());
            assistantMsg.text = preservedText || (hasThink ? '' : 'Stopped before output.');
            assistantMsg.blocks = (preservedBlocks || []).map((b) =>
              b.status === 'running' ? { ...b, status: 'done' } : b
            );
          } else {
            assistantMsg.text = res.output;
            assistantMsg.blocks = res.blocks || [];
          }
          assistantMsg.tokens = res.tokens || { input: 0, output: 0, cached: 0 };
          assistantMsg.sessionId = res.sessionId || null;
          assistantMsg.status = waitingApproval
            ? 'waiting_approval'
            : abortCtrl.signal.aborted ? 'cancelled' : res.ok ? 'done' : 'error';
          const logFile = saveJobLog(jobId, res.trace || res.output);
          const mediaPaths = extractMediaPaths(`${res.output}\n${res.trace || ''}`, {
            cwd: session.cwd,
            sessionIds: [res.sessionId, session.agentSessions?.grok].filter(Boolean),
            startedAt,
            grokHome,
          });
          assistantMsg.media = mediaPaths.map(makeMediaEntry);
          recordJob({ id: jobId, uid: user.id, agent: modeConn.label, ok: res.ok, elapsedSec: res.elapsedSec, cwd: session.cwd, at: new Date().toISOString(), logFile });
        }
      } catch (err) {
        if (abortCtrl.signal.aborted) {
          assistantMsg.status = 'cancelled';
          assistantMsg.blocks = (assistantMsg.blocks || []).map((b) =>
            b.status === 'running' ? { ...b, status: 'done' } : b
          );
          if (!String(assistantMsg.text || '').trim() && !(assistantMsg.blocks || []).some((b) => b.type === 'thinking' && String(b.text || '').trim())) {
            assistantMsg.text = 'Stopped before output.';
          }
        } else {
          assistantMsg.status = 'error';
          assistantMsg.text = assistantMsg.text ? `${assistantMsg.text}\n\n[Error: ${err.message}]` : `Execution error: ${err.message}`;
        }
      } finally {
        clearInterval(checkpointTimer);
        const elapsedMs = Date.now() - startedAt;
        assistantMsg.elapsedSec = (elapsedMs / 1000).toFixed(1);
        session.updatedAt = new Date().toISOString();
        activeRuns.delete(runKey);
        persistUserStore(user.id);
        broadcast(user.id, 'message_delta', { sessionId: session.id, message: assistantMsg });
        broadcast(user.id, 'session_updated', summarizeSession(user.id, session));
        broadcast(user.id, 'job_finished', { jobId, sessionId: session.id, status: assistantMsg.status });
        if (
          onNotifyTelegram &&
          elapsedMs >= 15_000 &&
          profile.orchestrator?.notifyTelegramLongJobs !== false &&
          /^\d+$/.test(String(user.id))
        ) {
          const icon = assistantMsg.status === 'done' ? '✅' : assistantMsg.status === 'cancelled' ? '🛑' : '❌';
          const snippet = String(assistantMsg.text || '').replace(/\s+/g, ' ').trim().slice(0, 140);
          onNotifyTelegram(
            Number(user.id),
            `${icon} <b>${assistantMsg.agent || 'Orchestrator'}</b> finished in "${session.title}" (${assistantMsg.elapsedSec}s)\n${snippet}`,
          ).catch(() => {});
        }
      }
    })();

    return { userMsg, assistantMsg };
  }

  const server = createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = urlObj.pathname;

      if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/healthz') {
        if (req.method === 'HEAD') {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          return res.end();
        }
        return sendJson(res, 200, { ok: true });
      }

      if ((req.method === 'GET' || req.method === 'HEAD') && !pathname.startsWith('/api/')) {
        const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        if (rel.includes('..')) return sendJson(res, 403, { error: 'Forbidden' });
        const full = join(WEBAPP_DIR, rel);
        if (existsSync(full) && statSync(full).isFile()) {
          res.writeHead(200, {
            'Content-Type': mimeForFile(full),
            'Cache-Control': rel === 'index.html' ? 'no-cache' : 'public, max-age=300',
          });
          if (req.method === 'HEAD') return res.end();
          if (rel === 'index.html' && process.env.VIRELIA_VIOLET === '1') {
            return res.end(readFileSync(full, 'utf8').split('\n').filter(line =>
              !line.includes('https://fonts.') && !line.includes('https://telegram.org/js/')).join('\n'));
          }
          createReadStream(full).pipe(res);
          return;
        }
        return sendJson(res, 404, { error: 'Not found' });
      }

      // Auth capabilities (Telegram and/or Standalone Passphrase mode)
      if (req.method === 'GET' && pathname === '/api/auth/mode') {
        return sendJson(res, 200, {
          telegramEnabled: Boolean(botToken),
          passwordEnabled: Boolean(adminPassword),
          botUsername,
        });
      }

      // Auth endpoint (token + standalone passphrase + Telegram multi-user/invite)
      if (req.method === 'POST' && pathname === '/api/auth') {
        const body = await readJsonBody(req);
        if (body.token) {
          const v = verifyAppToken(body.token, signingSecret);
          if (!v) return sendJson(res, 401, { error: 'Invalid or expired token' });
          const user = vault.getUser(v.uid);
          if (!user || user.status !== 'active') return sendJson(res, 403, { error: 'Account pending or disabled' });
          return sendJson(res, 200, { ok: true, token: body.token, user });
        }

        if (typeof body.password === 'string' && body.password.trim()) {
          if (!adminPassword) {
            return sendJson(res, 403, { error: 'Passphrase login is disabled. Set VIRELIA_ADMIN_PASSWORD or use Telegram.' });
          }
          const a = Buffer.from(body.password.trim(), 'utf8');
          const b = Buffer.from(String(adminPassword).trim(), 'utf8');
          if (a.length !== b.length || !timingSafeEqual(a, b)) {
            return sendJson(res, 401, { error: 'Invalid passphrase' });
          }
          const user = vault.getUser(effectiveAdminId);
          if (!user) return sendJson(res, 500, { error: 'Admin user not initialized' });
          const token = issueAppToken(user.id, signingSecret);
          return sendJson(res, 200, { ok: true, token, user });
        }

        if (!botToken) {
          return sendJson(res, 401, {
            error: 'Standalone mode active — sign in with your admin passphrase or one-click terminal login URL.',
            passwordEnabled: Boolean(adminPassword),
          });
        }

        const v = verifyTelegramInitData(body.initData, botToken);
        if (!v.ok) return sendJson(res, 401, { error: v.error });

        const { user } = vault.registerOrUpdateUser(v.user, {
          inviteCode: body.inviteCode || '',
        });

        if (user.status === 'blocked') {
          return sendJson(res, 403, { ok: false, error: 'Your account has been disabled by the workspace owner.' });
        }
        if (user.status === 'pending') {
          return sendJson(res, 403, {
            ok: false,
            needsInvite: true,
            pending: true,
            user: { id: user.id, firstName: user.firstName, username: user.username },
            error: body.inviteCode
              ? 'Invalid or expired invite code. Your access request has been logged for approval.'
              : 'This hub is invite-only. Enter an invite code or wait for the owner to approve your request.',
          });
        }

        const token = issueAppToken(user.id, signingSecret);
        return sendJson(res, 200, { ok: true, token, user });
      }

      const auth = authenticate(req, urlObj);
      if (!auth.ok) return sendJson(res, 401, { error: 'Unauthorized' });
      const { user } = auth;

      // Current user & presets
      if (req.method === 'GET' && pathname === '/api/me') {
        const vaultStatus = vault.profileStatus(user.id);
        return sendJson(res, 200, {
          user,
          vaultError: vaultStatus.ok ? null : vaultStatus.error,
          botUsername,
          presets: PROVIDER_PRESETS,
          localPresets: LOCAL_MODEL_PRESETS,
          policy: vault.getRegistry().policy,
        });
      }

      // SSE Live Stream (per-user isolated)
      if (req.method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, uid: user.id, ts: Date.now() })}\n\n`);
        sseClients.set(res, { uid: user.id });
        const keepalive = setInterval(() => {
          try {
            res.write(': ping\n\n');
          } catch {
            clearInterval(keepalive);
            sseClients.delete(res);
          }
        }, 15_000);
        req.on('close', () => {
          clearInterval(keepalive);
          sseClients.delete(res);
        });
        return;
      }

      // Media streaming with per-user path confinement
      if (req.method === 'GET' && pathname === '/api/media') {
        const filePath = safeMediaPathForUser(user, urlObj.searchParams.get('p'));
        if (!filePath) return sendJson(res, 404, { error: 'Media not found' });
        const st = statSync(filePath);
        const contentType = mimeForFile(filePath);
        const range = req.headers.range;
        if (range) {
          const m = range.match(/bytes=(\d*)-(\d*)/);
          const start = m && m[1] ? Number(m[1]) : 0;
          const end = m && m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
          res.writeHead(206, {
            'Content-Range': `bytes ${start}-${end}/${st.size}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': end - start + 1,
            'Content-Type': contentType,
            'Cache-Control': 'private, max-age=3600',
          });
          createReadStream(filePath, { start, end }).pipe(res);
        } else {
          res.writeHead(200, {
            'Content-Length': st.size,
            'Content-Type': contentType,
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'private, max-age=3600',
          });
          createReadStream(filePath).pipe(res);
        }
        return;
      }

      // Connections CRUD, Test, & Subscription Device OAuth
      if (req.method === 'GET' && pathname === '/api/connections') {
        const prof = vault.getUserProfile(user.id);
        return sendJson(res, 200, {
          connections: enrichedConnections(user),
          servers: (prof.servers || []).map(vault.sanitizeServerForClient),
          orchestrator: prof.orchestrator,
          presets: PROVIDER_PRESETS,
          localPresets: LOCAL_MODEL_PRESETS,
          modelTiers: MODEL_TIERS,
        });
      }

      // Live model discovery & local runtime auto-scan (Ollama / LM Studio / vLLM / llama.cpp / OpenAI-compat)
      if (req.method === 'GET' && pathname === '/api/models/local-scan') {
        const runtimes = await scanLocalRuntimes();
        return sendJson(res, 200, { ok: true, runtimes });
      }
      if (req.method === 'POST' && pathname === '/api/models/discover') {
        const body = await readJsonBody(req);
        let apiKey = String(body.apiKey || '').trim();
        let baseUrl = String(body.baseUrl || '').trim();
        let provider = String(body.provider || '').trim();
        let cliAgent = String(body.cliAgent || '').trim();
        if (body.connectionId) {
          const prof = runtimeProfile(user);
          const existing = prof.connections.find((c) => c.id === body.connectionId);
          if (existing) {
            if (!apiKey && existing.apiKey) apiKey = existing.apiKey;
            if (!baseUrl && existing.baseUrl) baseUrl = existing.baseUrl;
            if (!provider && existing.provider) provider = existing.provider;
            if (!cliAgent && existing.cliAgent) cliAgent = existing.cliAgent;
          }
        }
        const resModels = await discoverModels({ baseUrl, apiKey, provider, cliAgent, cliHome: user.cliHome });
        return sendJson(res, 200, resModels);
      }

      // Quick Git Stage & Commit (supports both Local & Remote SSH servers)
      if (req.method === 'POST' && pathname === '/api/git/commit') {
        const body = await readJsonBody(req);
        const msg = String(body.message || '').trim().slice(0, 200);
        if (!msg) return sendJson(res, 400, { error: 'Commit message is required' });
        const targetServer = resolveServerForUser(user, body.serverId || 'local');
        const isRemote = targetServer && targetServer.type === 'ssh';
        const cwd = String(body.cwd || (isRemote ? targetServer.defaultCwd : user.workspaceDir) || '/root').trim();
        if (!isRemote && (!isPathAllowedForUser(user, cwd) || !existsSync(cwd))) {
          return sendJson(res, 403, { error: 'Directory not allowed' });
        }
        try {
          const cmd = `git add -A && git commit -m ${shellQuote(msg)}`;
          const { stdout, stderr } = await execOnServer(targetServer, cmd, cwd, { timeoutMs: 20_000 });
          return sendJson(res, 200, { ok: true, output: [stdout, stderr].filter(Boolean).join('\n').trim() });
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: (err.stderr || err.stdout || err.message || 'git commit failed').trim().slice(0, 500) });
        }
      }

      // Servers / Execution Nodes CRUD + Probe + Bootstrap
      if (req.method === 'GET' && pathname === '/api/servers') {
        const prof = vault.getUserProfile(user.id);
        return sendJson(res, 200, { servers: (prof.servers || []).map(vault.sanitizeServerForClient) });
      }
      if (req.method === 'POST' && pathname === '/api/servers') {
        const body = await readJsonBody(req);
        if (!body.host?.trim()) return sendJson(res, 400, { error: 'Server host / IP is required' });
        const { server: srv, profile: prof } = vault.upsertServer(user.id, body);
        const safe = vault.sanitizeServerForClient(srv);
        const authorizeCmd = safe.publicKey
          ? `mkdir -p ~/.ssh && chmod 700 ~/.ssh && echo '${safe.publicKey}' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys`
          : '';
        return sendJson(res, 201, {
          server: safe,
          authorizeCmd,
          servers: prof.servers.map(vault.sanitizeServerForClient),
        });
      }
      const srvMatch = pathname.match(/^\/api\/servers\/([a-zA-Z0-9_-]+)$/);
      if (srvMatch) {
        const srvId = srvMatch[1];
        if (req.method === 'PATCH') {
          const body = await readJsonBody(req);
          const { server: srv, profile: prof } = vault.upsertServer(user.id, { ...body, id: srvId });
          return sendJson(res, 200, {
            server: vault.sanitizeServerForClient(srv),
            servers: prof.servers.map(vault.sanitizeServerForClient),
          });
        }
        if (req.method === 'DELETE') {
          const r = vault.deleteServer(user.id, srvId);
          if (!r.ok) return sendJson(res, 400, r);
          return sendJson(res, 200, { ok: true, servers: r.profile.servers.map(vault.sanitizeServerForClient) });
        }
      }
      const srvActionMatch = pathname.match(/^\/api\/servers\/([a-zA-Z0-9_-]+)\/(probe|bootstrap)$/);
      if (req.method === 'POST' && srvActionMatch) {
        const [, srvId, action] = srvActionMatch;
        const prof = vault.getUserProfile(user.id);
        const srv = prof.servers.find((s) => s.id === srvId);
        if (!srv) return sendJson(res, 404, { error: 'Server not found' });
        if (action === 'probe') {
          const probe = await probeServer(srv);
          vault.updateServerProbe(user.id, srvId, probe);
          return sendJson(res, 200, { probe, servers: vault.getUserProfile(user.id).servers.map(vault.sanitizeServerForClient) });
        }
        if (action === 'bootstrap') {
          const result = await bootstrapServer(srv);
          if (result.probe) vault.updateServerProbe(user.id, srvId, result.probe);
          return sendJson(res, result.ok ? 200 : 500, {
            ...result,
            servers: vault.getUserProfile(user.id).servers.map(vault.sanitizeServerForClient),
          });
        }
      }

      if (req.method === 'POST' && pathname === '/api/connections') {
        const body = await readJsonBody(req);
        const { connection } = vault.upsertConnection(user.id, body);
        return sendJson(res, 201, {
          connection: vault.sanitizeConnectionForClient(connection),
          connections: enrichedConnections(user),
          orchestrator: vault.getUserProfile(user.id).orchestrator,
        });
      }

      const connMatch = pathname.match(/^\/api\/connections\/([a-zA-Z0-9_-]+)$/);
      if (connMatch) {
        const connId = connMatch[1];
        if (req.method === 'PATCH') {
          const body = await readJsonBody(req);
          const { connection } = vault.upsertConnection(user.id, { ...body, id: connId });
          return sendJson(res, 200, {
            connection: vault.sanitizeConnectionForClient(connection),
            connections: enrichedConnections(user),
            orchestrator: vault.getUserProfile(user.id).orchestrator,
          });
        }
        if (req.method === 'DELETE') {
          const r = vault.deleteConnection(user.id, connId);
          if (!r.ok) return sendJson(res, 400, r);
          return sendJson(res, 200, {
            ok: true,
            connections: enrichedConnections(user),
            orchestrator: vault.getUserProfile(user.id).orchestrator,
          });
        }
      }

      const connActionMatch = pathname.match(/^\/api\/connections\/([a-zA-Z0-9_-]+)\/(test|login|logout)$/);
      if (connActionMatch) {
        const [, connId, action] = connActionMatch;
        const profile = runtimeProfile(user);
        const conn = profile.connections.find((c) => c.id === connId);
        if (!conn) return sendJson(res, 404, { error: 'Connection not found' });

        if (action === 'test' && req.method === 'POST') {
          const result = await testConnection(conn, user.cliHome);
          return sendJson(res, 200, result);
        }
        if (personal(user)) return sendJson(res, 403, {error:'Manage account sign-in through the installed CLI.'});
        if (action === 'login') {
          if (conn.kind !== 'cli') return sendJson(res, 400, { error: 'Only CLI subscriptions use device login' });
          if (req.method === 'POST') {
            const loginState = startCliDeviceLogin(user.id, conn.cliAgent, user.cliHome);
            // Auto-enable when user initiates login
            vault.upsertConnection(user.id, { id: conn.id, enabled: true });
            return sendJson(res, 200, loginState);
          }
          if (req.method === 'GET') {
            return sendJson(res, 200, getCliDeviceLoginState(user.id, conn.cliAgent, user.cliHome));
          }
        }
        if (action === 'logout' && req.method === 'POST') {
          if (conn.kind !== 'cli') return sendJson(res, 400, { error: 'Not a CLI subscription' });
          const r = disconnectCliAuth(conn.cliAgent, user.cliHome);
          return sendJson(res, r.ok ? 200 : 400, r);
        }
      }

      // Dynamic Orchestrator Config
      if (req.method === 'GET' && pathname === '/api/orchestrator') {
        return sendJson(res, 200, {
          orchestrator: vault.getUserProfile(user.id).orchestrator,
          connections: enrichedConnections(user),
          modelTiers: MODEL_TIERS,
        });
      }
      if (req.method === 'PUT' && pathname === '/api/orchestrator') {
        const body = await readJsonBody(req);
        const orchestrator = vault.updateOrchestrator(user.id, body);
        return sendJson(res, 200, { ok: true, orchestrator });
      }

      // Admin User & Invite Management
      if (pathname.startsWith('/api/admin/')) {
        if (user.role !== 'admin') return sendJson(res, 403, { error: 'Admin access required' });
        if (req.method === 'GET' && pathname === '/api/admin/overview') {
          return sendJson(res, 200, { ...vault.getRegistry(), botUsername });
        }
        if (req.method === 'PUT' && pathname === '/api/admin/policy') {
          const body = await readJsonBody(req);
          const policy = vault.setPolicy(body.policy);
          return sendJson(res, 200, { ok: true, policy });
        }
        if (req.method === 'POST' && pathname === '/api/admin/invites') {
          const body = await readJsonBody(req);
          const invite = vault.createInvite(body);
          return sendJson(res, 201, {
            ok: true,
            invite,
            botLink: `https://t.me/${botUsername}?start=inv_${invite.code}`,
          });
        }
        const delInvMatch = pathname.match(/^\/api\/admin\/invites\/([A-Z0-9]+)$/i);
        if (req.method === 'DELETE' && delInvMatch) {
          vault.deleteInvite(delInvMatch[1].toUpperCase());
          return sendJson(res, 200, { ok: true });
        }
        const patchUserMatch = pathname.match(/^\/api\/admin\/users\/([a-zA-Z0-9_-]+)$/);
        if (req.method === 'PATCH' && patchUserMatch) {
          const body = await readJsonBody(req);
          const updated = vault.updateUser(patchUserMatch[1], body);
          if (!updated) return sendJson(res, 404, { error: 'User not found' });
          return sendJson(res, 200, { ok: true, user: updated });
        }
        if (req.method === 'POST' && pathname === '/api/admin/sandbox-token') {
          const { user: sandboxUser } = vault.registerOrUpdateUser(
            { id: 'sandbox-demo', first_name: 'New User (Preview)', username: 'preview' },
            { forcePending: false },
          );
          vault.updateUser(sandboxUser.id, { status: 'active', role: 'member', allowShell: false });
          const token = issueAppToken(sandboxUser.id, signingSecret, 3600);
          return sendJson(res, 200, { ok: true, token, user: vault.getUser(sandboxUser.id) });
        }
      }

      if (req.method === 'POST' && pathname === '/api/import-chat' && personal(user)) {
        const body = await readJsonBody(req);
        if (!body.id || !Array.isArray(body.turns)) return sendJson(res,400,{error:'Invalid saved chat'});
        const store = getUserStore(user.id);
        const key = String(body.id).slice(0,128);
        const turns = body.turns.filter(t => typeof t?.prompt === 'string' && t.prompt);
        if (!turns.length || store.sessions.some(s=>s.importKey === key))
          return sendJson(res,200,{imported:false});
        const messages = [];
        for (const t of turns) {
          const createdAt = new Date(Number.isSafeInteger(t.startedAt) && t.startedAt > 0 && t.startedAt < Date.now() ? t.startedAt : Date.now()).toISOString();
          messages.push({id:randomBytes(8).toString('hex'),role:'user',text:t.prompt,createdAt,status:'done'});
          messages.push({id:randomBytes(8).toString('hex'),role:'assistant',agent:'Virelia',createdAt,
            text:String(t.answer || 'No saved reply'),status:t.answer && t.state === 'complete' ? 'done' : 'error'});
        }
        const session = createSessionForUser(user,{kind:'chat',title:String(body.title || 'Imported chat').slice(0,80)});
        Object.assign(session,{importKey:key,messages,createdAt:messages[0].createdAt,updatedAt:messages.at(-1).createdAt});
        persistUserStore(user.id);
        broadcast(user.id,'session_updated',summarizeSession(user.id,session));
        return sendJson(res,200,{imported:true});
      }

      // Sessions & Chats CRUD (per-user isolated)
      if (req.method === 'GET' && pathname === '/api/sessions') {
        const store = getUserStore(user.id);
        if (!store.sessions.length) {
          createSessionForUser(user, { kind: 'chat', title: 'New chat', cwd: user.workspaceDir, mode: 'auto' });
        }
        const kindFilter = urlObj.searchParams.get('kind');
        let list = store.sessions.map((s) => summarizeSession(user.id, s));
        if (kindFilter === 'chat' || kindFilter === 'session') {
          list = list.filter((x) => x.kind === kindFilter);
        }
        return sendJson(res, 200, { sessions: list });
      }

      if (req.method === 'POST' && pathname === '/api/sessions') {
        const body = await readJsonBody(req);
        const s = createSessionForUser(user, body);
        return sendJson(res, 201, { session: { ...s, kind: inferThreadKind(s) } });
      }

      const sessionMatch = pathname.match(/^\/api\/sessions\/([a-f0-9]+)$/);
      if (sessionMatch) {
        const s = getSessionForUser(user.id, sessionMatch[1]);
        if (!s) return sendJson(res, 404, { error: 'Session not found' });

        if (req.method === 'GET') {
          return sendJson(res, 200, { session: { ...s, kind: inferThreadKind(s), running: activeRuns.has(`${user.id}:${s.id}`) } });
        }
        if (req.method === 'PATCH') {
          const body = await readJsonBody(req);
          if (body.kind === 'chat' || body.kind === 'session') s.kind = body.kind;
          if (typeof body.title === 'string' && body.title.trim()) s.title = body.title.trim().slice(0, 80);
          if (typeof body.serverId === 'string' && body.serverId.trim()) {
            const nextSrv = resolveServerForUser(user, body.serverId.trim());
            if (nextSrv && nextSrv.id !== (s.serverId || 'local')) {
              s.serverId = nextSrv.id;
              s.cwd = nextSrv.defaultCwd || user.workspaceDir;
              s.agentSessions = {};
              s.lastWorkerId = null;
            }
          }
          const activeSrv = resolveServerForUser(user, s.serverId || 'local');
          const isRemote = activeSrv && activeSrv.type === 'ssh';
          if (typeof body.cwd === 'string' && body.cwd.trim()) {
            const nextCwd = body.cwd.trim().slice(0, 200);
            if (isRemote || (isPathAllowedForUser(user, nextCwd) && existsSync(nextCwd))) {
              if (nextCwd !== s.cwd) {
                s.cwd = nextCwd;
                s.agentSessions = {};
              }
            }
          }
          if (typeof body.mode === 'string' && body.mode.trim()) s.mode = body.mode.trim().slice(0, 64);
          if (typeof body.modelOverride === 'string') {
            const targetConnId = String(body.connectionId || s.mode || '').trim();
            if (targetConnId && targetConnId !== 'auto') {
              s.modelOverrides = { ...(s.modelOverrides || {}) };
              if (body.modelOverride.trim()) {
                s.modelOverrides[targetConnId] = body.modelOverride.trim().slice(0, 120);
              } else {
                delete s.modelOverrides[targetConnId];
              }
            }
          }
          if (typeof body.readOnly === 'boolean') s.readOnly = body.readOnly;
          if (body.resetAgentSessions) {
            s.agentSessions = {};
            s.lastWorkerId = null;
          }
          s.updatedAt = new Date().toISOString();
          persistUserStore(user.id);
          broadcast(user.id, 'session_updated', summarizeSession(user.id, s));
          return sendJson(res, 200, { session: { ...s, kind: inferThreadKind(s), running: activeRuns.has(`${user.id}:${s.id}`) } });
        }
        if (req.method === 'DELETE') {
          const run = activeRuns.get(`${user.id}:${s.id}`);
          if (run) run.abort.abort();
          const store = getUserStore(user.id);
          store.sessions = store.sessions.filter((x) => x.id !== s.id);
          persistUserStore(user.id);
          broadcast(user.id, 'session_deleted', { id: s.id });
          return sendJson(res, 200, { ok: true });
        }
      }

      const msgMatch = pathname.match(/^\/api\/sessions\/([a-f0-9]+)\/messages$/);
      if (req.method === 'POST' && msgMatch) {
        const s = getSessionForUser(user.id, msgMatch[1]);
        if (!s) return sendJson(res, 404, { error: 'Session not found' });
        if (activeRuns.has(`${user.id}:${s.id}`)) return sendJson(res, 409, { error: 'Session is already running a turn' });
        const body = await readJsonBody(req);
        const text = String(body.text || '').trim();
        if (!text && !(body.attachments || []).length) return sendJson(res, 400, { error: 'Empty message' });
        const forceTier = ['fast', 'balanced', 'deep'].includes(body.forceTier) ? body.forceTier : null;
        const thinking = ['auto', 'none', 'low', 'medium', 'high', 'xhigh', 'max'].includes(body.thinking) ? body.thinking : 'auto';
        const webSearch = ['auto', 'on', 'off'].includes(body.webSearch) ? body.webSearch : 'auto';
        try {
          const { userMsg, assistantMsg } = await runSessionTurn(user, s, text || 'Analyze the attached file(s).', {
            isShell: Boolean(body.isShell),
            attachments: Array.isArray(body.attachments) ? body.attachments : [],
            forceTier,
            thinking,
            webSearch,
          });
          return sendJson(res, 202, { ok: true, userMsg, assistantMsg });
        } catch (err) {
          return sendJson(res, err.status || 400, { error: err.message });
        }
      }

      const compactMatch = pathname.match(/^\/api\/sessions\/([a-f0-9]+)\/compact$/);
      if (req.method === 'POST' && compactMatch) {
        const s = getSessionForUser(user.id, compactMatch[1]);
        if (!s) return sendJson(res, 404, { error: 'Session not found' });
        if (activeRuns.has(`${user.id}:${s.id}`)) return sendJson(res, 409, { error: 'Stop active run before compacting' });
        const summaryLines = (s.messages || [])
          .filter((m) => m.text)
          .slice(-16)
          .map((m) => `- **${m.role === 'user' ? 'User' : m.agent || 'Assistant'}:** ${String(m.text).replace(/\s+/g, ' ').trim().slice(0, 220)}`);
        const compactedMsg = {
          id: randomBytes(5).toString('hex'),
          role: 'assistant',
          agent: 'Orchestrator',
          model: 'compactor',
          tier: 'fast',
          text: `### Compacted Session Context\nNative CLI sessions and token counters were reset to save tokens. Key prior points:\n\n${summaryLines.join('\n') || '- (empty session)'}`,
          blocks: [],
          media: [],
          tokens: { input: 0, output: 0, cached: 0 },
          elapsedSec: '0.0',
          status: 'done',
          createdAt: new Date().toISOString(),
        };
        s.messages = [compactedMsg];
        s.agentSessions = {};
        s.lastWorkerId = null;
        s.updatedAt = new Date().toISOString();
        persistUserStore(user.id);
        broadcast(user.id, 'session_updated', summarizeSession(user.id, s));
        return sendJson(res, 200, { ok: true, session: s });
      }

      const exportMatch = pathname.match(/^\/api\/sessions\/([a-f0-9]+)\/export$/);
      if (req.method === 'GET' && exportMatch) {
        const s = getSessionForUser(user.id, exportMatch[1]);
        if (!s) return sendJson(res, 404, { error: 'Session not found' });
        const lines = [
          `# ${s.title}`,
          `- Directory: \`${s.cwd}\``,
          `- Mode: \`${s.mode}\``,
          `- Updated: ${s.updatedAt}`,
          '',
        ];
        for (const m of s.messages || []) {
          if (m.role === 'user') {
            lines.push(`## User\n\n${m.isShell ? `\`\`\`bash\n${m.text}\n\`\`\`` : m.text}\n`);
          } else {
            lines.push(`## ${m.agent || 'Assistant'}${m.model ? ` (${m.model})` : ''}${m.tier ? ` [${m.tier}]` : ''}\n`);
            for (const b of m.blocks || []) {
              if (b.type === 'tool') {
                lines.push(`<details><summary>Tool: ${b.name}</summary>\n\n\`\`\`json\n${JSON.stringify(b.input || b.inputJson || {}, null, 2)}\n\`\`\`\n${b.output ? `\n\`\`\`\n${b.output.slice(0, 4000)}\n\`\`\`\n` : ''}</details>\n`);
              }
            }
            lines.push(`${m.text || ''}\n`);
          }
        }
        const safeFile = s.title.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 50) || s.id;
        res.writeHead(200, {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Disposition': `attachment; filename="${safeFile}.md"`,
          'Cache-Control': 'no-store',
        });
        return res.end(lines.join('\n'));
      }

      if (req.method === 'GET' && pathname === '/api/usage') {
        const store = getUserStore(user.id);
        let turns = 0;
        let inputTokens = 0;
        let outputTokens = 0;
        let cachedTokens = 0;
        let fastPathTurns = 0;
        const byTier = { fast: 0, balanced: 0, deep: 0 };
        const byAgent = {};
        for (const s of store.sessions || []) {
          for (const m of s.messages || []) {
            if (m.role !== 'assistant') continue;
            turns++;
            inputTokens += Number(m.tokens?.input || 0);
            outputTokens += Number(m.tokens?.output || 0);
            cachedTokens += Number(m.tokens?.cached || 0);
            if (m.plan?.fastPath) fastPathTurns++;
            if (m.tier && byTier[m.tier] !== undefined) byTier[m.tier]++;
            const ag = m.agent || 'unknown';
            if (!byAgent[ag]) byAgent[ag] = { turns: 0, input: 0, output: 0 };
            byAgent[ag].turns++;
            byAgent[ag].input += Number(m.tokens?.input || 0);
            byAgent[ag].output += Number(m.tokens?.output || 0);
          }
        }
        const totalPromptTokens = inputTokens + cachedTokens;
        const cacheHitPct = totalPromptTokens > 0 ? Math.min(100, Math.round((cachedTokens / totalPromptTokens) * 100)) : 0;
        return sendJson(res, 200, {
          sessionsCount: (store.sessions || []).length,
          turns,
          inputTokens,
          outputTokens,
          cachedTokens,
          cacheHitPct,
          fastPathTurns,
          byTier,
          byAgent,
        });
      }

      const cancelMatch = pathname.match(/^\/api\/sessions\/([a-f0-9]+)\/cancel$/);
      if (req.method === 'POST' && cancelMatch) {
        const run = activeRuns.get(`${user.id}:${cancelMatch[1]}`);
        if (!run) return sendJson(res, 200, { ok: false, message: 'Nothing running' });
        run.abort.abort();
        return sendJson(res, 200, { ok: true, jobId: run.jobId });
      }

      // Uploads (per-user folder)
      if (req.method === 'POST' && pathname === '/api/upload') {
        const userFilesDir = user.role === 'admin' ? filesDir : join(filesDir, String(user.id));
        mkdirSync(userFilesDir, { recursive: true });
        const safeName = basename(String(req.headers['x-filename'] || 'upload.bin')).replace(/[^a-zA-Z0-9._-]/g, '_');
        const buf = await readRawBody(req, 25 * 1024 * 1024);
        const dest = join(userFilesDir, `${Date.now()}_${safeName}`);
        writeFileSync(dest, buf);
        return sendJson(res, 201, {
          ok: true,
          path: dest,
          name: safeName,
          size: buf.length,
          kind: MEDIA_EXT_RE.test(dest) ? makeMediaEntry(dest).kind : 'file',
        });
      }

      // Local Whisper voice transcription
      if (req.method === 'POST' && pathname === '/api/transcribe') {
        mkdirSync(voiceDir, { recursive: true });
        const buf = await readRawBody(req, 15 * 1024 * 1024);
        const ext = String(req.headers['x-audio-ext'] || 'webm').replace(/[^a-z0-9]/gi, '') || 'webm';
        const localAudio = join(voiceDir, `web_${user.id}_${Date.now()}.${ext}`);
        writeFileSync(localAudio, buf);
        try {
          const { stdout } = await execFileAsync(transcribeBin, [transcribeScript, localAudio], { timeout: 120_000 });
          return sendJson(res, 200, { ok: true, text: stdout.trim() });
        } finally {
          rmSync(localAudio, { force: true });
        }
      }

      if (req.method === 'GET' && pathname === '/api/status') {
        const agents = await checkStatus();
        return sendJson(res, 200, {
          agents,
          connections: enrichedConnections(user),
          uptimeSec: Math.floor(process.uptime()),
          memoryMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
        });
      }

      if (req.method === 'GET' && pathname === '/api/dirs') {
        return sendJson(res, 200, { dirs: listDirsForUser(user) });
      }

      if (req.method === 'GET' && pathname === '/api/diff') {
        const srvId = urlObj.searchParams.get('serverId') || 'local';
        const targetSrv = resolveServerForUser(user, srvId);
        const isRemote = targetSrv && targetSrv.type === 'ssh';
        const reqCwd = urlObj.searchParams.get('cwd') || targetSrv?.defaultCwd || user.workspaceDir;
        const cwd = isRemote ? reqCwd : isPathAllowedForUser(user, reqCwd) ? reqCwd : user.workspaceDir;
        if (!isRemote && !existsSync(cwd)) return sendJson(res, 404, { error: 'Directory not found' });
        try {
          const { stdout } = await execOnServer(
            targetSrv,
            'git rev-parse --abbrev-ref HEAD && echo "__VIRELIA_SEP__" && git status -sb && echo "__VIRELIA_SEP__" && git diff',
            cwd,
            { timeoutMs: 15_000 },
          );
          const [branch = '', status = '', diff = ''] = stdout.split('__VIRELIA_SEP__');
          return sendJson(res, 200, {
            isGit: true,
            serverId: targetSrv?.id || 'local',
            cwd,
            branch: branch.trim(),
            status: status.trim(),
            diff: diff.trim().slice(0, 120_000),
          });
        } catch {
          return sendJson(res, 200, { isGit: false, serverId: targetSrv?.id || 'local', cwd, branch: null, status: '', diff: '' });
        }
      }

      if (req.method === 'GET' && pathname === '/api/jobs') {
        const jobs = (state.jobs || []).filter((j) => user.role === 'admin' || String(j.uid || '') === String(user.id));
        return sendJson(res, 200, { jobs });
      }

      const logMatch = pathname.match(/^\/api\/jobs\/([a-z0-9]+)\/log$/i);
      if (req.method === 'GET' && logMatch) {
        const job = (state.jobs || []).find((j) => j.id === logMatch[1]);
        if (!job || (user.role !== 'admin' && String(job.uid || '') !== String(user.id))) {
          return sendJson(res, 404, { error: 'Log not found' });
        }
        if (!job.logFile || !existsSync(job.logFile)) return sendJson(res, 404, { error: 'Log file expired' });
        return sendJson(res, 200, { job, content: readFileSync(job.logFile, 'utf8').slice(0, 200_000) });
      }

      if (req.method === 'GET' && pathname === '/api/schedules') {
        const schedules = (state.schedules || []).filter((s) => user.role === 'admin' || String(s.chatId) === String(user.id));
        return sendJson(res, 200, { schedules });
      }
      if (req.method === 'POST' && pathname === '/api/schedules') {
        if (user.role !== 'admin') return sendJson(res, 403, { error: 'Schedules are admin-only for now' });
        const body = await readJsonBody(req);
        const minutes = Math.max(5, Number(body.minutes || 60));
        const task = String(body.task || '').trim();
        if (!task) return sendJson(res, 400, { error: 'Task required' });
        const item = {
          id: Math.random().toString(36).slice(2, 6),
          minutes,
          task,
          chatId: Number(user.id) || Number(allowedUserId),
          threadId: 0,
          nextAt: Date.now() + minutes * 60_000,
        };
        state.schedules = [...(state.schedules || []), item];
        saveState(state);
        broadcast(user.id, 'schedules_updated', state.schedules);
        return sendJson(res, 201, { schedule: item });
      }
      const schedMatch = pathname.match(/^\/api\/schedules\/([a-z0-9]+)$/i);
      if (req.method === 'DELETE' && schedMatch) {
        if (user.role !== 'admin') return sendJson(res, 403, { error: 'Admin required' });
        state.schedules = (state.schedules || []).filter((s) => s.id !== schedMatch[1]);
        saveState(state);
        broadcast(user.id, 'schedules_updated', state.schedules);
        return sendJson(res, 200, { ok: true });
      }

      if (req.method === 'GET' && pathname === '/api/approvals') {
        return sendJson(res, 200, { approvals: listApprovalsForUser(user) });
      }
      const apprMatch = pathname.match(/^\/api\/approvals\/([a-f0-9]+)\/(approve|reject)$/);
      if (req.method === 'POST' && apprMatch) {
        const result = await resolveApprovalForUser(user, apprMatch[1], apprMatch[2] === 'approve');
        return sendJson(res, result.ok ? 200 : 404, result);
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      console.error('WebApp API error:', err);
      sendJson(res, err.status || 500, { error: err.message || 'Internal error', ...(err.code ? { code: err.code } : {}) });
    }
  });

  server.listen(port, host, () => {
    console.log(`Telegram Mini App server listening on http://${host}:${port}`);
  });

  return {
    server,
    vault,
    issueLoginLink: (baseUrl, uid = allowedUserId) =>
      `${baseUrl.replace(/\/+$/, '')}/#token=${issueAppToken(uid, signingSecret, 30 * 86_400)}`,
    close: () => {
      for (const run of activeRuns.values()) run.abort.abort();
      for (const res of sseClients.keys()) {
        try {
          res.end();
        } catch {}
      }
      server.close();
    },
  };
}
