// Hosted mode (VIRELIA_HOSTED=1): Virelia as a shared web service for the
// owner and the people they invite, on a server that also runs other things.
//
// Everything that reaches the host itself is off for every account, the owner
// included: no shell, no file/shell tools for models, no CLI agents, no local
// models or private-network addresses, no SSH servers, no git, no self-update.
// Accounts are the owner (standalone passphrase) and members who joined with
// a single-use invite link and sign in with a username and password (scrypt).
// Per-account limits: daily tokens, concurrent turns, request size, storage.
//
// This module holds the policy (which connections are allowed, the limits)
// and the member credential store; webapp-server.mjs enforces it per request.
import { randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, lstatSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { dirname, join } from 'node:path';
import { classifyAddress } from './netguard.mjs';

/** True when this process runs in hosted mode. */
export function isHosted(env = process.env) {
  return String(env?.VIRELIA_HOSTED || '').trim() === '1';
}

/** errorKind used for every capability that hosted mode turns off. */
export const HOSTED_DISABLED = 'hosted_disabled';

/** An error for a refused capability: 403 with a plain sentence and errorKind. */
export function hostedRefusal(what) {
  return Object.assign(new Error(`${what} is turned off on this hosted server.`), { status: 403, code: 'HOSTED_DISABLED', errorKind: HOSTED_DISABLED });
}

// API-key providers and the only origin each may be pointed at. Custom
// (OpenAI-compatible) connections may use any public https URL.
export const HOSTED_PROVIDER_ORIGINS = Object.freeze({
  openai: 'https://api.openai.com',
  anthropic: 'https://api.anthropic.com',
  gemini: 'https://generativelanguage.googleapis.com',
  xai: 'https://api.x.ai',
  openrouter: 'https://openrouter.ai',
  deepseek: 'https://api.deepseek.com',
  groq: 'https://api.groq.com',
  mistral: 'https://api.mistral.ai',
});
const LOCAL_IDS = new Set(['violet', 'ollama', 'lmstudio', 'vllm', 'llamacpp', 'local_custom', 'local']);

/**
 * Why a URL may not be used by a hosted connection or search provider, or ''.
 * Shape checks only (https, no credentials, no loopback/private/link-local
 * literal or localhost name); names are checked again on the address actually
 * connected to (netguard.mjs refuses private addresses in hosted mode).
 */
export function hostedUrlProblem(raw) {
  let u;
  try {
    u = new URL(String(raw || ''));
  } catch {
    return 'The URL is not valid.';
  }
  if (u.protocol !== 'https:') return 'Only public https:// URLs are allowed on this hosted server.';
  if (u.username || u.password) return 'URLs must not contain credentials.';
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (isIP(host) && classifyAddress(host) !== 'public') return 'Private, loopback and link-local addresses are not allowed on this hosted server.';
  if (!host.includes('.') || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host === 'metadata') {
    return 'Private, loopback and link-local addresses are not allowed on this hosted server.';
  }
  return '';
}

/**
 * Why a connection may not be used in hosted mode, or '' when it may.
 * Allowed: the API-key providers above at their own origin, and Custom
 * (OpenAI-compatible or Anthropic-style) on a public https URL.
 */
export function hostedConnectionProblem(conn) {
  const c = conn || {};
  const provider = String(c.provider || '').trim();
  if (c.kind === 'cli' || c.cliAgent || ['claude', 'codex', 'grok'].includes(provider)) {
    return 'CLI subscriptions (Claude Code, Codex, Grok Build) are turned off on this hosted server. Add an API key instead.';
  }
  if (provider === 'antigravity' || c.id === 'antigravity-local') return 'Antigravity is turned off on this hosted server. Add an API key instead.';
  if (c.category === 'local' || LOCAL_IDS.has(provider)) return 'Local models are turned off on this hosted server. Add an API key instead.';
  if (c.category === 'subscription') return 'Subscriptions are turned off on this hosted server. Add an API key instead.';
  if (c.privateNetwork === true) return 'Private-network connections are turned off on this hosted server.';
  if (c.localTools === true) return 'Model tools (files and shell) are turned off on this hosted server.';
  const base = String(c.baseUrl || '').trim();
  const fixed = HOSTED_PROVIDER_ORIGINS[provider];
  if (fixed) {
    if (!base) return '';
    let origin = '';
    try {
      origin = new URL(base).origin;
    } catch {}
    return origin === fixed ? '' : `${provider} connections must use ${fixed} on this hosted server.`;
  }
  if (!base) return '';
  return hostedUrlProblem(base);
}

// ---------------------------------------------------------------- limits

const LIMIT_SPECS = {
  // Tokens per account per UTC day (0 = no hosted cap; the account's own cap still applies).
  dailyTokens: { env: 'VIRELIA_HOSTED_DAILY_TOKENS', def: 2_000_000, min: 0, max: 1_000_000_000 },
  // Turns running at once per account.
  maxRuns: { env: 'VIRELIA_HOSTED_MAX_RUNS', def: 1, min: 1, max: 8 },
  // Largest JSON request body, KB.
  maxBodyKb: { env: 'VIRELIA_HOSTED_MAX_BODY_KB', def: 1024, min: 16, max: 8192 },
  // Largest upload, MB.
  maxUploadMb: { env: 'VIRELIA_HOSTED_MAX_UPLOAD_MB', def: 10, min: 1, max: 25 },
  // Storage per account in the data directory (chats, usage, uploads), MB.
  quotaMb: { env: 'VIRELIA_HOSTED_QUOTA_MB', def: 100, min: 1, max: 100_000 },
  // Invited members (the owner is not counted).
  maxMembers: { env: 'VIRELIA_HOSTED_MAX_MEMBERS', def: 20, min: 0, max: 1000 },
};
export const HOSTED_LIMIT_KEYS = Object.freeze(Object.keys(LIMIT_SPECS));

function clampLimit(key, raw) {
  const s = LIMIT_SPECS[key];
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) return undefined;
  return Math.max(s.min, Math.min(s.max, Math.floor(n)));
}

/** Limits from the environment (defaults above). */
export function hostedEnvLimits(env = process.env) {
  const out = {};
  for (const [k, s] of Object.entries(LIMIT_SPECS)) out[k] = clampLimit(k, env?.[s.env]) ?? s.def;
  return out;
}

/** Only known keys, clamped; anything else is dropped. */
export function sanitizeHostedLimits(input) {
  const out = {};
  for (const k of HOSTED_LIMIT_KEYS) {
    const v = clampLimit(k, input?.[k]);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

/**
 * The owner's limit overrides, saved in <hubDir>/hosted-settings.json on top
 * of the environment defaults.
 */
export function createHostedSettings({ hubDir, env = process.env }) {
  const file = join(hubDir, 'hosted-settings.json');
  let overrides = {};
  try {
    if (existsSync(file)) overrides = sanitizeHostedLimits(JSON.parse(readFileSync(file, 'utf8')).limits);
  } catch {
    overrides = {};
  }
  return {
    limits: () => ({ ...hostedEnvLimits(env), ...overrides }),
    envLimits: () => hostedEnvLimits(env),
    overrides: () => ({ ...overrides }),
    update(patch = {}) {
      const next = { ...overrides };
      for (const k of HOSTED_LIMIT_KEYS) {
        if (!(k in patch)) continue;
        if (patch[k] === null || patch[k] === '') delete next[k];
        else {
          const v = clampLimit(k, patch[k]);
          if (v === undefined) throw Object.assign(new Error(`${k} must be a number.`), { status: 400 });
          next[k] = v;
        }
      }
      overrides = next;
      writePrivate(file, JSON.stringify({ v: 1, limits: overrides }, null, 2));
      return { ...hostedEnvLimits(env), ...overrides };
    },
  };
}

function writePrivate(file, text) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, file);
}

/** Bytes used under these paths (regular files only; symlinks are not followed). */
export function diskUsage(paths, { maxEntries = 200_000 } = {}) {
  let total = 0;
  let seen = 0;
  const walk = (p) => {
    if (seen++ > maxEntries) return;
    let st;
    try {
      st = lstatSync(p);
    } catch {
      return;
    }
    if (st.isFile()) total += st.size;
    else if (st.isDirectory()) {
      let names = [];
      try {
        names = readdirSync(p);
      } catch {
        return;
      }
      for (const n of names) walk(join(p, n));
    }
  };
  for (const p of new Set(paths.filter(Boolean))) walk(p);
  return total;
}

// ---------------------------------------------------------------- member credentials

// scrypt N=2^15, r=8, p=1: ~32 MB and tens of ms per hash. Hashes run one at
// a time so a burst of sign-ins cannot exhaust a memory-capped service.
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, keylen: 32, maxmem: 64 * 1024 * 1024 };
let hashQueue = Promise.resolve();
function scryptHash(password, salt, params = SCRYPT) {
  const run = () =>
    new Promise((ok, fail) => {
      scryptCb(String(password).normalize('NFKC'), salt, params.keylen, { N: params.N, r: params.r, p: params.p, maxmem: SCRYPT.maxmem }, (err, key) => (err ? fail(err) : ok(key)));
    });
  const p = hashQueue.then(run, run);
  hashQueue = p.catch(() => {});
  return p;
}

export const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,31}$/;
export function normalizeUsername(raw) {
  return String(raw || '').trim().toLowerCase();
}
export function usernameProblem(raw) {
  const u = normalizeUsername(raw);
  if (!USERNAME_RE.test(u)) return 'Usernames are 3-32 characters: letters, digits, dot, dash or underscore, starting with a letter or digit.';
  if (['admin', 'owner', 'root', 'local-admin', 'system', 'virelia'].includes(u)) return 'That username is reserved. Choose another.';
  return '';
}
export function passwordProblem(raw) {
  const p = String(raw || '');
  if (p.length < 10) return 'Passwords need at least 10 characters.';
  if (p.length > 256) return 'Passwords can be at most 256 characters.';
  return '';
}

/**
 * Usernames and password hashes of members, in <hubDir>/member-credentials.json
 * (0600, separate from users.json so the registry handed to the owner's
 * browser never contains a hash).
 */
export function createCredentialStore({ file }) {
  let state = { v: 1, accounts: {} };
  try {
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (parsed?.accounts && typeof parsed.accounts === 'object') state = { v: 1, accounts: parsed.accounts };
    }
  } catch {
    // A damaged file only means members must be re-invited; it is kept on the next save's tmp+rename.
  }
  const save = () => writePrivate(file, JSON.stringify(state, null, 2));
  const uidFor = (username) => {
    const u = normalizeUsername(username);
    return Object.keys(state.accounts).find((id) => state.accounts[id].username === u) || '';
  };
  // A fixed dummy record: unknown usernames cost the same as wrong passwords.
  const dummySalt = randomBytes(16);

  return {
    usernameTaken: (username) => Boolean(uidFor(username)),
    usernameOf: (uid) => state.accounts[String(uid)]?.username || '',
    /** Hash a password (slow, async); store the result with put(). */
    async prepare(password) {
      const salt = randomBytes(16);
      const hash = await scryptHash(password, salt);
      return { salt: salt.toString('base64'), hash: hash.toString('base64'), params: { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, keylen: SCRYPT.keylen } };
    },
    /** Save a prepared hash for an account (sync, so callers can check-and-set). */
    put(uid, username, rec) {
      const prev = state.accounts[String(uid)];
      state.accounts[String(uid)] = {
        username: normalizeUsername(username),
        ...rec,
        createdAt: prev?.createdAt || new Date().toISOString(),
        changedAt: new Date().toISOString(),
      };
      save();
    },
    async setPassword(uid, username, password) {
      this.put(uid, username, await this.prepare(password));
    },
    /** The uid for a correct username/password, else ''. */
    async verify(username, password) {
      const uid = uidFor(username);
      const rec = uid ? state.accounts[uid] : null;
      if (!rec) {
        await scryptHash(password, dummySalt).catch(() => {});
        return '';
      }
      const want = Buffer.from(rec.hash, 'base64');
      const got = await scryptHash(password, Buffer.from(rec.salt, 'base64'), { ...SCRYPT, ...(rec.params || {}) });
      return got.length === want.length && timingSafeEqual(got, want) ? uid : '';
    },
    async checkPassword(uid, password) {
      const rec = state.accounts[String(uid)];
      if (!rec) return false;
      const got = await scryptHash(password, Buffer.from(rec.salt, 'base64'), { ...SCRYPT, ...(rec.params || {}) });
      const want = Buffer.from(rec.hash, 'base64');
      return got.length === want.length && timingSafeEqual(got, want);
    },
    remove(uid) {
      if (!state.accounts[String(uid)]) return false;
      delete state.accounts[String(uid)];
      save();
      return true;
    },
  };
}
