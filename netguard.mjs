// Outbound request guard for model-provider URLs (SSRF protection).
//
// Rules:
// - Only http(s) URLs.
// - Link-local and metadata addresses (169.254.0.0/16, fe80::/10, ...) are
//   never allowed: no model server lives there, cloud credentials do.
// - Loopback and private ranges are allowed only when the caller says so
//   (`allowPrivate`), i.e. for a local-model provider configured by the owner.
// - In hosted mode (VIRELIA_HOSTED=1) private and loopback addresses are
//   refused for every caller; `allowPrivate` is ignored.
// - Hostnames are resolved and every address is checked, so a public-looking
//   name that points at 127.0.0.1 is treated as loopback.
import { lookup as dnsLookup } from 'node:dns';
import { isIP } from 'node:net';
import { promisify } from 'node:util';

const lookupAll = promisify(dnsLookup);

export class OutboundBlockedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'OutboundBlockedError';
    this.code = 'OUTBOUND_BLOCKED';
    this.status = 400;
  }
}

function v4ToInt(ip) {
  return ip.split('.').reduce((acc, p) => (acc << 8) + Number(p), 0) >>> 0;
}
function inV4(ip, cidr) {
  const [base, bits] = cidr.split('/');
  const mask = bits === '0' ? 0 : (~0 << (32 - Number(bits))) >>> 0;
  return (v4ToInt(ip) & mask) === (v4ToInt(base) & mask);
}

const V4_LINK_LOCAL = ['169.254.0.0/16'];
const V4_PRIVATE = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10', // CGNAT / Tailscale
  '127.0.0.0/8',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '224.0.0.0/4',
  '240.0.0.0/4',
];

/** Classify an IP literal: 'public' | 'private' | 'link-local'. */
export function classifyAddress(ip) {
  const fam = isIP(ip);
  if (fam === 4) {
    if (V4_LINK_LOCAL.some((c) => inV4(ip, c))) return 'link-local';
    if (V4_PRIVATE.some((c) => inV4(ip, c))) return 'private';
    return 'public';
  }
  if (fam === 6) {
    const a = ip.toLowerCase().replace(/^\[|\]$/g, '');
    const mapped = a.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return classifyAddress(mapped[1]);
    const mappedHex = a.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      const lo = parseInt(mappedHex[2], 16);
      return classifyAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    if (/^fe[89ab]/.test(a)) return 'link-local';
    if (a === '::1' || a === '::' || /^f[cd]/.test(a) || /^ff/.test(a)) return 'private';
    if (a.startsWith('64:ff9b:')) return 'private';
    return 'public';
  }
  return 'private'; // not an IP: treat conservatively
}

// Hosted mode (VIRELIA_HOSTED=1, see hosted.mjs) is public-only: no caller
// can allow private or loopback addresses, whatever it asks for.
const hostedMode = () => String(process.env.VIRELIA_HOSTED || '').trim() === '1';

function checkAddress(ip, allowPrivate, host) {
  const cls = classifyAddress(ip);
  if (cls === 'link-local') {
    throw new OutboundBlockedError(`Blocked request to ${host}: link-local/metadata addresses are never allowed.`);
  }
  if (cls === 'private' && hostedMode()) {
    throw new OutboundBlockedError(`Blocked request to ${host}: this hosted server only connects to public addresses (no loopback, LAN or private networks).`);
  }
  if (cls === 'private' && !allowPrivate) {
    throw new OutboundBlockedError(
      `Blocked request to ${host}: private and loopback addresses (this machine, your LAN) are only allowed for local models set up by the owner. ` +
        `Use "LAN / SSH tunnel model" under Local models for a server on this machine or your LAN (LiteLLM, vLLM, a gateway), ` +
        `or turn on "Private network" on a Custom connection. Members need the operator to set VIRELIA_MEMBER_LOCAL_MODELS=1.`,
    );
  }
}

/**
 * Throws OutboundBlockedError unless `rawUrl` may be fetched.
 * `lookup` is injectable for tests.
 */
export async function assertOutboundAllowed(rawUrl, { allowPrivate = false, lookup = lookupAll, resolve = true } = {}) {
  let u;
  try {
    u = new URL(String(rawUrl || ''));
  } catch {
    throw new OutboundBlockedError('Invalid provider URL.');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new OutboundBlockedError('Provider URLs must use http or https.');
  }
  if (u.username || u.password) throw new OutboundBlockedError('Provider URLs must not contain credentials.');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) {
    checkAddress(host, allowPrivate, host);
    return u;
  }
  const lower = host.toLowerCase();
  if (lower === 'localhost' || lower.endsWith('.localhost')) {
    checkAddress('127.0.0.1', allowPrivate, host);
    return u;
  }
  if (lower === 'metadata.google.internal' || lower === 'metadata') {
    throw new OutboundBlockedError(`Blocked request to ${host}: metadata endpoints are never allowed.`);
  }
  if (!resolve) return u; // caller enforces resolved addresses at connect time (guardedLookup)
  let addrs;
  try {
    addrs = await lookup(host, { all: true, verbatim: true });
  } catch (err) {
    throw new OutboundBlockedError(`Could not resolve ${host}: ${err.code || err.message}`);
  }
  for (const a of Array.isArray(addrs) ? addrs : [addrs]) checkAddress(a.address || a, allowPrivate, host);
  return u;
}

/**
 * A `lookup` for http.request that applies the same rules to the address
 * actually connected to (closes the DNS-rebinding gap for that request).
 */
export function guardedLookup(allowPrivate) {
  return (hostname, options, cb) => {
    dnsLookup(hostname, { ...options, all: true, verbatim: true }, (err, addrs) => {
      if (err) return cb(err);
      try {
        for (const a of addrs) checkAddress(a.address, allowPrivate, hostname);
      } catch (e) {
        return cb(e);
      }
      if (options && options.all) return cb(null, addrs);
      cb(null, addrs[0].address, addrs[0].family);
    });
  };
}

// Providers whose whole point is a model server on this machine or the LAN.
export const LOCAL_PROVIDER_IDS = new Set(['violet', 'ollama', 'lmstudio', 'vllm', 'llamacpp', 'local_custom', 'local', 'antigravity']);

/** Default policy when the caller didn't decide: only local-model providers may use private addresses. */
export function connAllowsPrivate(conn) {
  if (typeof conn?.allowPrivateNetwork === 'boolean') return conn.allowPrivateNetwork;
  return LOCAL_PROVIDER_IDS.has(String(conn?.provider || '')) || conn?.category === 'local';
}

/** Origin of a URL string, or '' when it does not parse. */
export function urlOrigin(raw) {
  try {
    return new URL(String(raw || '')).origin;
  } catch {
    return '';
  }
}
