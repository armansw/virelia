// Member isolation: run every member (non-admin) agent, shell and CLI process
// as a separate, unprivileged OS account instead of the hub's own user.
//
// Enabled when the hub runs as root and VIRELIA_MEMBER_UID + VIRELIA_MEMBER_GID
// (or VIRELIA_MEMBER_USER, resolved with `id`) name a non-root account. Member
// homes and workspaces then live under VIRELIA_MEMBER_ROOT (default
// /var/lib/virelia-members/<id>/{home,workspace}), owned by that account with
// mode 0700, outside the hub's private data directory.
//
// All members share the one member account: they are separated from the hub
// (its data directory, keys, vault, other processes' credentials) by the OS,
// and from each other only by the app.
import { execFileSync } from 'node:child_process';
import { closeSync, constants as fsc, existsSync, fchmodSync, fchownSync, fstatSync, mkdirSync, openSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';

export const DEFAULT_MEMBER_ROOT = '/var/lib/virelia-members';
const NAME_RE = /^[a-z_][a-z0-9_-]{0,31}\$?$/i;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function parseId(raw) {
  const s = String(raw ?? '').trim();
  if (!/^\d{1,10}$/.test(s)) return NaN;
  return Number(s);
}

function lookupAccount(name) {
  const opts = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000 };
  return {
    uid: parseId(execFileSync('id', ['-u', '--', name], opts)),
    gid: parseId(execFileSync('id', ['-g', '--', name], opts)),
  };
}

/**
 * Work out whether member isolation is on. Pure apart from `lookup`; the
 * result says why it is off so start-up can report it.
 */
export function resolveMemberIsolation({ env = process.env, getuid = process.getuid, lookup = lookupAccount } = {}) {
  const user = String(env.VIRELIA_MEMBER_USER || '').trim();
  const rawUid = String(env.VIRELIA_MEMBER_UID || '').trim();
  const rawGid = String(env.VIRELIA_MEMBER_GID || '').trim();
  const rootRaw = String(env.VIRELIA_MEMBER_ROOT || DEFAULT_MEMBER_ROOT).trim();
  const configured = Boolean(user || rawUid || rawGid);
  const root = resolve(rootRaw || DEFAULT_MEMBER_ROOT);
  const off = (reason) => ({ enabled: false, configured, reason, root });
  // Hosted mode starts no processes for anyone, so there is nothing to isolate
  // and member folders stay inside the data directory.
  if (String(env.VIRELIA_HOSTED || '').trim() === '1') return off('hosted mode runs no programs for members');
  if (!configured) return off('VIRELIA_MEMBER_USER (or VIRELIA_MEMBER_UID and VIRELIA_MEMBER_GID) is not set');
  if (!isAbsolute(rootRaw) || root === '/') return off('VIRELIA_MEMBER_ROOT must be an absolute directory other than /');
  const hubUid = typeof getuid === 'function' ? getuid() : -1;
  if (hubUid !== 0) return off('the hub is not running as root, so it cannot start processes as the member account');
  let uid;
  let gid;
  if (rawUid || rawGid) {
    uid = parseId(rawUid);
    gid = parseId(rawGid);
    if (!Number.isFinite(uid) || !Number.isFinite(gid)) return off('VIRELIA_MEMBER_UID and VIRELIA_MEMBER_GID must both be numeric ids');
  } else {
    if (!NAME_RE.test(user)) return off(`VIRELIA_MEMBER_USER "${user}" is not a valid account name`);
    try {
      ({ uid, gid } = lookup(user));
    } catch {
      return off(`the account "${user}" does not exist (create it with: useradd --system --home-dir /nonexistent --shell /usr/sbin/nologin ${user})`);
    }
    if (!Number.isFinite(uid) || !Number.isFinite(gid)) return off(`could not read the ids of "${user}"`);
  }
  if (uid === 0 || gid === 0) return off('the member account must not be root (uid/gid 0)');
  if (uid === hubUid) return off('the member account must differ from the hub account');
  return { enabled: true, configured, reason: '', uid, gid, user: user || String(uid), root };
}

let current = null;

/** The process-wide isolation setting (read from the environment once). */
export function memberIsolation() {
  if (!current) current = resolveMemberIsolation();
  return current;
}

/** Replace the setting (start-up checks and tests). */
export function setMemberIsolation(next) {
  current = next || null;
  return memberIsolation();
}

function isUnder(p, root) {
  if (!p || !root) return false;
  const r = resolve(String(p));
  return r === root || r.startsWith(root.endsWith(sep) ? root : root + sep);
}

/** True when `cliHome` belongs to a member that runs as the member account. */
export function isIsolatedHome(cliHome, iso = memberIsolation()) {
  return Boolean(iso?.enabled) && isUnder(cliHome, iso.root) && resolve(String(cliHome)) !== iso.root;
}

/** Where a member's home and workspace live while isolation is on. */
export function memberDirs(userId, iso = memberIsolation()) {
  const id = String(userId);
  if (!ID_RE.test(id)) throw new Error(`Invalid member id: ${id}`);
  const base = join(iso.root, id);
  return { base, cliHome: join(base, 'home'), workspaceDir: join(base, 'workspace') };
}

// Open a directory without following a symlink in its last component, so a
// member who swaps a folder for a link cannot make the hub chown elsewhere.
// Only <root>/<id> and its direct children are touched: <root> is root-owned,
// so the member cannot replace <id> itself, and the child is opened with
// O_NOFOLLOW. Nothing deeper is created by the hub.
function withDir(dir, fn) {
  const fd = openSync(dir, fsc.O_RDONLY | fsc.O_DIRECTORY | fsc.O_NOFOLLOW);
  try {
    return fn(fd);
  } finally {
    closeSync(fd);
  }
}

function ensureDir(dir, { uid, gid, mode }) {
  try {
    mkdirSync(dir, { mode });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
  withDir(dir, (fd) => {
    const st = fstatSync(fd);
    if (st.uid !== uid || st.gid !== gid) fchownSync(fd, uid, gid);
    if ((st.mode & 0o7777) !== mode) fchmodSync(fd, mode);
  });
}

/** Create the member root (root-owned, 0711: members can pass, not list). */
export function ensureMemberRoot(iso = memberIsolation()) {
  if (!iso.enabled) return;
  mkdirSync(dirname(iso.root), { recursive: true, mode: 0o755 });
  ensureDir(iso.root, { uid: 0, gid: 0, mode: 0o711 });
}

/**
 * Make sure a member's base, home and workspace exist, are real directories
 * owned by the member account and are mode 0700. Returns the paths.
 */
export function ensureMemberDirs(userId, iso = memberIsolation()) {
  const dirs = memberDirs(userId, iso);
  ensureMemberRoot(iso);
  const owner = { uid: iso.uid, gid: iso.gid, mode: 0o700 };
  ensureDir(dirs.base, owner);
  ensureDir(dirs.cliHome, owner);
  ensureDir(dirs.workspaceDir, owner);
  return dirs;
}

/** Prepare the member tree for a member home path (…/<id>/home). */
export function ensureMemberHome(cliHome, iso = memberIsolation()) {
  const base = dirname(resolve(String(cliHome)));
  if (dirname(base) !== iso.root) throw new Error(`Member home ${cliHome} is not directly under ${iso.root}`);
  return ensureMemberDirs(base.slice(iso.root.length + 1), iso);
}

/**
 * Problems that would let the member account into a hub directory: it must
 * be owned by the hub user, have no group/other access, and not overlap the
 * member root.
 */
export function privateDirProblems(dir, { iso = memberIsolation(), hubUid = process.getuid?.() } = {}) {
  if (!dir || !existsSync(dir)) return [];
  const problems = [];
  const st = statSync(dir);
  if (hubUid !== undefined && st.uid !== hubUid) problems.push(`${dir} is owned by uid ${st.uid}, not the hub (uid ${hubUid})`);
  if (st.mode & 0o077) problems.push(`${dir} has mode ${(st.mode & 0o777).toString(8)}; it must be 0700`);
  if (iso?.root && (isUnder(dir, iso.root) || isUnder(iso.root, dir))) problems.push(`${dir} overlaps the member root ${iso.root}`);
  return problems;
}
