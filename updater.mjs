// Update checks and git-based self-update.
//
// The checker asks the public GitHub REST API (no credentials, fixed host
// api.github.com) for the latest release of armansw/virelia and, for git
// installs, how the running commit compares with that release. Requests carry
// no information about the user or this install beyond the commit being
// compared; responses are cached with their ETag and every field is validated
// before use. Installing is only done for a git checkout whose origin is the
// official repository, with a clean tree and a fast-forward to the release
// tag; the target always comes from the release data fetched here, never from
// a client. A watchdog (scripts/update-watchdog.mjs) restarts the service and
// rolls back if the new version does not come up healthy.
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CODE_DIR = dirname(fileURLToPath(import.meta.url));

export const REPO = Object.freeze({ owner: 'armansw', name: 'virelia' });
export const RELEASE_TAG_RE = /^v\d{1,6}\.\d{1,6}\.\d{1,6}$/;
export const DEFAULT_INTERVAL_HOURS = 6;
export const INTERVAL_CHOICES = [1, 6, 12, 24, 168];
export const SNOOZE_MS = 86_400_000;
const INSTALLS_PER_HOUR = 3;
const MAX_NOTES = 6000;
const MAX_BODY_BYTES = 2_000_000;

// ---------- Versions ----------

export function parseVersion(v) {
  const m = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/.exec(String(v ?? '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** -1, 0 or 1; null when either side is not a plain X.Y.Z version. */
export function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

export function isReleaseTag(tag) {
  return typeof tag === 'string' && RELEASE_TAG_RE.test(tag);
}

export function readPackageVersion(dir) {
  try {
    const v = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version;
    return parseVersion(v) ? String(v) : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

// ---------- GitHub response parsing ----------

// Remote text is kept as plain text: control characters (other than newline
// and tab) are removed and the length is capped. It is never rendered as HTML.
function cleanText(s, max) {
  if (typeof s !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return s.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f‪-‮⁦-⁩]/g, '').slice(0, max);
}

/** A release object from the GitHub API, reduced to validated fields, or null. */
export function parseRelease(data, repo = REPO) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  if (data.draft === true || data.prerelease === true) return null;
  const tag = data.tag_name;
  if (!isReleaseTag(tag)) return null;
  const base = `https://github.com/${repo.owner}/${repo.name}/releases`;
  const assets = [];
  for (const a of Array.isArray(data.assets) ? data.assets.slice(0, 50) : []) {
    if (!a || typeof a !== 'object') continue;
    const name = a.name;
    if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(name)) continue;
    const url = `${base}/download/${tag}/${name}`;
    if (a.browser_download_url !== url) continue;
    const size = Number.isSafeInteger(a.size) && a.size >= 0 ? a.size : null;
    assets.push({ name, url, size });
  }
  const published = typeof data.published_at === 'string' ? new Date(data.published_at) : null;
  return {
    tag,
    version: tag.slice(1),
    name: cleanText(data.name, 120) || `Virelia ${tag}`,
    notes: cleanText(data.body, MAX_NOTES),
    htmlUrl: `${base}/tag/${tag}`,
    publishedAt: published && !Number.isNaN(published.getTime()) ? published.toISOString() : null,
    assets,
  };
}

/** The newest valid release in a list (releases?per_page=N). */
export function parseReleaseList(data, repo = REPO) {
  if (!Array.isArray(data)) return null;
  let best = null;
  for (const item of data.slice(0, 100)) {
    const r = parseRelease(item, repo);
    if (r && (!best || compareVersions(r.version, best.version) > 0)) best = r;
  }
  return best;
}

/** compare/{base}...{head}: how head relates to base. */
export function parseCompare(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  if (!['ahead', 'behind', 'identical', 'diverged'].includes(data.status)) return null;
  const n = (x) => (Number.isSafeInteger(x) && x >= 0 ? x : 0);
  return { status: data.status, aheadBy: n(data.ahead_by), behindBy: n(data.behind_by) };
}

/** Download links for the native apps in a release. */
export function releaseAssets(release) {
  const find = (re) => release?.assets?.find((a) => re.test(a.name)) || null;
  return {
    macArm64: find(/^Virelia-macOS-arm64(-unsigned)?\.dmg$/),
    macX64: find(/^Virelia-macOS-x64(-unsigned)?\.dmg$/),
    android: find(/^Virelia-android\.apk$/),
  };
}

// ---------- GitHub client ----------

async function readCapped(res, maxBytes) {
  const declared = Number(res.headers.get('content-length') || 0);
  if (declared > maxBytes) throw new Error('GitHub response too large');
  if (!res.body?.getReader) {
    const t = await res.text();
    if (t.length > maxBytes) throw new Error('GitHub response too large');
    return t;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error('GitHub response too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

/**
 * GET https://api.github.com/repos/<owner>/<name>/<path> without credentials,
 * with a timeout, ETag revalidation and a size cap. `cache` maps a URL to
 * { etag, data }, where data is the already-parsed value.
 */
export function createGitHubClient({ fetchImpl = globalThis.fetch, repo = REPO, timeoutMs = 10_000, cache = new Map(), maxBytes = MAX_BODY_BYTES } = {}) {
  async function getJson(path, parse) {
    const url = `https://api.github.com/repos/${repo.owner}/${repo.name}/${path}`;
    const cached = cache.get(url);
    const headers = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'virelia-update-check',
    };
    if (cached?.etag) headers['If-None-Match'] = cached.etag;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      let res;
      try {
        res = await fetchImpl(url, { method: 'GET', headers, signal: ctrl.signal, redirect: 'error' });
      } catch (err) {
        throw new Error(ctrl.signal.aborted ? 'GitHub did not answer in time' : 'GitHub is unreachable (offline?)', { cause: err });
      }
      if (res.status === 304 && cached) return { data: cached.data, notModified: true };
      if (res.status === 404) return { data: null, notFound: true };
      if (res.status === 403 || res.status === 429) throw new Error('GitHub rate limit reached; will retry later');
      if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
      const text = await readCapped(res, maxBytes);
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        throw new Error('GitHub sent an unreadable response');
      }
      const data = parse(json);
      const etag = res.headers.get('etag');
      if (typeof etag === 'string' && etag.length <= 200 && /^[\x21-\x7e]+$/.test(etag) && data !== null) {
        cache.set(url, { etag, data });
      }
      return { data };
    } finally {
      clearTimeout(timer);
    }
  }
  return { getJson };
}

// ---------- Install detection ----------

export function detectSupervisor({ env = process.env, cgroupText = '' } = {}) {
  if (env.INVOCATION_ID) {
    const line = String(cgroupText).split('\n').map((l) => l.trim()).filter(Boolean).pop() || '';
    const path = line.split(':').slice(2).join(':');
    const leaf = path.split('/').pop() || '';
    if (/^[A-Za-z0-9@._-]{1,200}\.service$/.test(leaf)) {
      return { kind: 'systemd', unit: leaf, scope: path.includes('/user@') ? 'user' : 'system' };
    }
  }
  if (env.VIRELIA_VIOLET === '1') return { kind: 'desktop' };
  return { kind: 'manual' };
}

export function detectInstall({ appDir, env = process.env, exists = existsSync, cgroupText } = {}) {
  if (env.DOCKER_CONTAINER === '1' || exists('/.dockerenv')) return { type: 'docker' };
  if (exists(join(appDir, '.git'))) {
    let text = cgroupText;
    if (text === undefined) {
      try {
        text = readFileSync('/proc/self/cgroup', 'utf8');
      } catch {
        text = '';
      }
    }
    return { type: 'git', supervisor: detectSupervisor({ env, cgroupText: text }) };
  }
  return { type: 'copy' };
}

/** True for the official repository over https or ssh. */
export function isOfficialOrigin(url, repo = REPO) {
  const u = String(url || '').trim();
  const path = `${repo.owner}/${repo.name}`;
  const forms = [
    `https://github.com/${path}`,
    `https://github.com/${path}.git`,
    `git@github.com:${path}`,
    `git@github.com:${path}.git`,
    `ssh://git@github.com/${path}`,
    `ssh://git@github.com/${path}.git`,
  ];
  return forms.includes(u) || forms.includes(u.replace(/\/$/, ''));
}

// ---------- Git helpers (argument arrays, never a shell) ----------

export function runGit(cwd, args, { timeoutMs = 60_000 } = {}) {
  return new Promise((resolveRun) => {
    execFile(
      'git',
      args,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes', LC_ALL: 'C' },
      },
      (err, stdout, stderr) => {
        resolveRun({ ok: !err, code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout || '').trim(), stderr: String(stderr || '').trim() });
      },
    );
  });
}

function npmBin() {
  const local = join(dirname(process.execPath), process.platform === 'win32' ? 'npm.cmd' : 'npm');
  return existsSync(local) ? local : 'npm';
}

export function runCheck(cwd, { timeoutMs = 180_000 } = {}) {
  return new Promise((resolveRun) => {
    execFile(npmBin(), ['run', '-s', 'check'], { cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolveRun({ ok: !err, output: `${stdout || ''}${stderr || ''}`.trim().slice(-2000) });
    });
  });
}

const refusal = (message, extra = {}) => Object.assign(new Error(message), { status: 409, ...extra });

/**
 * Checks that the checkout at appDir may be moved to `tag`, fetches the tag
 * from origin and returns the plan. Throws a 409 error with a reason when not.
 */
export async function preflightGit(appDir, tag, { isTrustedOrigin = (u) => isOfficialOrigin(u), git = runGit } = {}) {
  if (!isReleaseTag(tag)) throw refusal('The release tag is not a plain vX.Y.Z version.');
  const origin = await git(appDir, ['remote', 'get-url', 'origin']);
  if (!origin.ok || !isTrustedOrigin(origin.stdout)) {
    throw refusal('This checkout does not track github.com/armansw/virelia as origin, so Virelia will not update it automatically.', { reason: 'foreign-origin' });
  }
  const dirty = await git(appDir, ['status', '--porcelain', '--untracked-files=no']);
  if (!dirty.ok) throw refusal('Could not read the state of the working tree.');
  if (dirty.stdout) {
    throw refusal(`The working tree has local changes (${dirty.stdout.split('\n').length} file(s)). Commit or stash them first.`, { reason: 'dirty' });
  }
  const sym = await git(appDir, ['symbolic-ref', '-q', '--short', 'HEAD']);
  const branch = sym.ok ? sym.stdout : null;
  if (branch && branch !== 'main') {
    throw refusal(`The checkout is on branch "${branch}". Switch to main or a release tag to update automatically.`, { reason: 'branch' });
  }
  const head = await git(appDir, ['rev-parse', '--verify', 'HEAD']);
  if (!head.ok || !/^[0-9a-f]{40}$/.test(head.stdout)) throw refusal('Could not read the current commit.');
  // Fetch only this tag. Without "+" git refuses to move an existing local
  // tag that points somewhere else.
  const fetched = await git(appDir, ['fetch', '--no-tags', '--quiet', 'origin', `refs/tags/${tag}:refs/tags/${tag}`], { timeoutMs: 120_000 });
  if (!fetched.ok) {
    throw refusal(`Could not fetch ${tag} from origin${/clobber|rejected/.test(fetched.stderr) ? ' (a local tag with that name points elsewhere)' : ''}.`, { reason: 'fetch' });
  }
  const target = await git(appDir, ['rev-parse', '--verify', `refs/tags/${tag}^{commit}`]);
  if (!target.ok || !/^[0-9a-f]{40}$/.test(target.stdout)) throw refusal(`${tag} does not name a commit.`);
  if (target.stdout === head.stdout) throw refusal(`Already on ${tag}.`, { reason: 'current' });
  const ff = await git(appDir, ['merge-base', '--is-ancestor', head.stdout, target.stdout]);
  if (!ff.ok) {
    throw refusal(`Moving to ${tag} is not a fast-forward from the current commit (local commits or an older release). Update by hand.`, { reason: 'not-fast-forward' });
  }
  return { branch, prevCommit: head.stdout, targetCommit: target.stdout, tag };
}

export async function applyGit(appDir, plan, git = runGit) {
  const r = plan.branch
    ? await git(appDir, ['merge', '--ff-only', '--quiet', plan.targetCommit])
    : await git(appDir, ['checkout', '--quiet', '--detach', plan.targetCommit]);
  if (!r.ok) throw Object.assign(new Error(`Could not move the checkout to ${plan.tag}.`), { status: 500 });
}

export async function rollbackGit(appDir, plan, git = runGit) {
  const r = plan.branch
    ? await git(appDir, ['reset', '--quiet', '--keep', plan.prevCommit])
    : await git(appDir, ['checkout', '--quiet', '--detach', plan.prevCommit]);
  return r.ok;
}

// ---------- Updater service ----------

function manualCommands(install, tag, appDir) {
  const t = tag || 'vX.Y.Z';
  if (install.type === 'docker') {
    return [`cd <your virelia checkout>`, `git fetch --tags origin && git checkout ${t}`, 'docker compose up -d --build'];
  }
  if (install.type === 'hosted') {
    return [`# Hosted mode: as the operator, in the checkout the service runs from:`, `git fetch --tags origin && git checkout ${t} && npm run check`, 'sudo systemctl restart virelia-hosted'];
  }
  if (install.type === 'copy') {
    return [
      `# This install is not a git checkout. In the checkout you deploy from:`,
      `git fetch --tags origin && git checkout ${t} && npm run check`,
      '# then deploy it again, for example: VPS_HOST=… WEBAPP_DOMAIN=… ./deploy.sh',
    ];
  }
  const sup = install.supervisor || { kind: 'manual' };
  const restart =
    sup.kind === 'systemd'
      ? `${sup.scope === 'user' ? 'systemctl --user' : 'sudo systemctl'} restart ${sup.unit}`
      : sup.kind === 'desktop'
        ? 'pkill -f "node telegram-bot.mjs"; npm run desktop'
        : '# restart Virelia the way you started it (e.g. npm start)';
  return [`cd ${appDir}`, `git fetch --tags origin && git checkout ${t}`, 'npm run check', restart];
}

export function createUpdater({
  hubDir,
  appDir = CODE_DIR,
  env = process.env,
  fetchImpl = globalThis.fetch,
  repo = REPO,
  isTrustedOrigin = (u) => isOfficialOrigin(u, repo),
  install: installOverride = null,
  requestExit = () => process.kill(process.pid, 'SIGTERM'),
  spawnImpl = spawn,
  git = runGit,
  check = runCheck,
  now = () => Date.now(),
  log = console,
  initialDelayMs = 15_000,
  healthUrl = '',
  watchdogSource = join(CODE_DIR, 'scripts', 'update-watchdog.mjs'),
  systemdRun = ['/usr/bin/systemd-run', '/bin/systemd-run'].find((p) => existsSync(p)) || '',
} = {}) {
  const stateFile = join(hubDir, 'update-state.json');
  const resultFile = join(hubDir, 'update-result.json');
  const planFile = join(hubDir, 'update-plan.json');
  const bootFile = join(hubDir, 'update-boot.json');
  const logFile = join(hubDir, 'update.log');
  const envDisabled = env.VIRELIA_UPDATE_CHECK === '0';
  const envInterval = Number(env.VIRELIA_UPDATE_INTERVAL_HOURS);
  const defaultInterval = envInterval > 0 && envInterval <= 24 * 30 ? envInterval : DEFAULT_INTERVAL_HOURS;

  const currentVersion = readPackageVersion(appDir);
  // Hosted mode never runs git or restarts itself: checks only notify.
  const install = installOverride || (String(env.VIRELIA_HOSTED || '').trim() === '1' ? { type: 'hosted' } : detectInstall({ appDir, env }));
  let currentCommit = '';

  let state = { settings: { enabled: true, intervalHours: defaultInterval }, dismissals: {}, cache: {}, lastCheck: null };
  try {
    const parsed = JSON.parse(readFileSync(stateFile, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      state = {
        settings: { ...state.settings, ...(parsed.settings && typeof parsed.settings === 'object' ? parsed.settings : {}) },
        dismissals: parsed.dismissals && typeof parsed.dismissals === 'object' ? parsed.dismissals : {},
        cache: parsed.cache && typeof parsed.cache === 'object' ? parsed.cache : {},
        lastCheck: parsed.lastCheck && typeof parsed.lastCheck === 'object' ? parsed.lastCheck : null,
      };
    }
  } catch {
    // Missing or damaged: start fresh; it only holds preferences and a cache.
  }

  function save() {
    try {
      mkdirSync(hubDir, { recursive: true });
      const tmp = `${stateFile}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
      writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
      renameSync(tmp, stateFile);
    } catch (err) {
      log.error?.('Update state could not be saved:', err.message);
    }
  }

  function audit(event, fields = {}) {
    const line = { at: new Date(now()).toISOString(), event, ...fields };
    try {
      mkdirSync(hubDir, { recursive: true });
      appendFileSync(logFile, `${JSON.stringify(line)}\n`, { mode: 0o600 });
    } catch {}
    log.log?.(`[update] ${event}${fields.to ? ` ${fields.to}` : ''}${fields.error ? `: ${fields.error}` : ''}`);
  }

  const cache = {
    get: (url) => state.cache[url],
    set: (url, v) => {
      state.cache[url] = v;
    },
  };
  const gh = createGitHubClient({ fetchImpl, repo, cache });

  const enabled = () => !envDisabled && state.settings.enabled !== false;
  const intervalHours = () => (INTERVAL_CHOICES.includes(state.settings.intervalHours) || state.settings.intervalHours === defaultInterval ? state.settings.intervalHours : defaultInterval);

  async function resolveCommit() {
    if (install.type !== 'git') return '';
    const r = await git(appDir, ['rev-parse', '--verify', 'HEAD']);
    return r.ok && /^[0-9a-f]{40}$/.test(r.stdout) ? r.stdout : '';
  }

  let checking = null;
  function checkNow() {
    // VIRELIA_UPDATE_CHECK=0 means no requests at all, not even on demand.
    if (envDisabled) return Promise.reject(refusal('Update checks are turned off on the server (VIRELIA_UPDATE_CHECK=0).'));
    if (checking) return checking;
    checking = (async () => {
      const prev = state.lastCheck || {};
      try {
        if (!currentCommit) currentCommit = await resolveCommit();
        let { data: latest } = await gh.getJson('releases/latest', (d) => parseRelease(d, repo));
        if (!latest) ({ data: latest } = await gh.getJson('releases?per_page=20', (d) => parseReleaseList(d, repo)));
        let compare = null;
        if (latest && install.type === 'git' && currentCommit) {
          try {
            ({ data: compare } = await gh.getJson(`compare/${latest.tag}...${currentCommit}?per_page=1`, parseCompare));
          } catch {
            compare = null; // e.g. a local commit GitHub does not know
          }
        }
        state.lastCheck = { at: new Date(now()).toISOString(), ok: true, error: null, latest: latest || null, compare: compare || null, commit: currentCommit };
      } catch (err) {
        state.lastCheck = { ...prev, at: new Date(now()).toISOString(), ok: false, error: String(err.message || 'Update check failed').slice(0, 200) };
      }
      save();
      return state.lastCheck;
    })().finally(() => {
      checking = null;
    });
    return checking;
  }

  function availability() {
    const lc = state.lastCheck;
    const latest = lc?.latest;
    if (!latest) return { available: false };
    const newer = compareVersions(latest.version, currentVersion) > 0;
    const cmp = lc.commit && lc.commit === currentCommit ? lc.compare : null;
    if (cmp) {
      if (cmp.status === 'behind') return { available: true, fastForward: true };
      if (cmp.status === 'diverged') return { available: newer, fastForward: false };
      return { available: false };
    }
    return { available: newer, fastForward: null };
  }

  function installability() {
    if (install.type === 'docker') return { canInstall: false, reason: 'Docker installs are updated by rebuilding the image.' };
    if (install.type === 'copy') return { canInstall: false, reason: 'This install is not a git checkout.' };
    if (install.type === 'hosted') return { canInstall: false, reason: 'Hosted mode: the operator installs updates on the server (README, Hosted mode).' };
    const sup = install.supervisor || { kind: 'manual' };
    if (sup.kind === 'systemd' && !systemdRun) return { canInstall: false, reason: 'systemd-run is not available, so Virelia cannot restart its own service.' };
    if (sup.kind === 'manual') return { canInstall: false, reason: 'Virelia does not know how it was started, so it cannot restart itself.' };
    return { canInstall: true, reason: '' };
  }

  function readResult() {
    try {
      const r = JSON.parse(readFileSync(resultFile, 'utf8'));
      return r && typeof r === 'object' ? r : null;
    } catch {
      return null;
    }
  }

  function dismissalsFor(uid) {
    const d = state.dismissals[String(uid)] || {};
    const pick = (x) => (x && typeof x === 'object' ? { skip: typeof x.skip === 'string' ? x.skip : '', snoozeUntil: Number(x.snoozeUntil) || 0 } : { skip: '', snoozeUntil: 0 });
    return { server: pick(d.server), desktop: pick(d.desktop) };
  }

  function publicLatest(latest) {
    if (!latest) return null;
    const a = releaseAssets(latest);
    return {
      version: latest.version,
      tag: latest.tag,
      name: latest.name,
      notes: latest.notes,
      htmlUrl: latest.htmlUrl,
      publishedAt: latest.publishedAt,
      assets: { macArm64: a.macArm64?.url || null, macX64: a.macX64?.url || null, android: a.android?.url || null },
    };
  }

  function status(user) {
    const latest = state.lastCheck?.latest || null;
    const out = {
      current: currentVersion,
      enabled: enabled(),
      checkedAt: state.lastCheck?.at || null,
      latest: publicLatest(latest),
      dismissals: dismissalsFor(user.id),
    };
    if (user.role !== 'admin') return out;
    const av = availability();
    const inst = installability();
    let { canInstall, reason } = inst;
    if (av.fastForward === false) {
      canInstall = false;
      reason = 'This checkout has commits that are not in the release (not a fast-forward).';
    }
    return {
      ...out,
      available: av.available,
      commit: currentCommit ? currentCommit.slice(0, 12) : null,
      installType: install.type,
      supervisor: install.supervisor?.kind || null,
      canInstall: av.available && canInstall,
      reason,
      instructions: latest ? manualCommands(install, latest.tag, appDir) : [],
      lastError: state.lastCheck?.ok === false ? state.lastCheck.error : null,
      envDisabled,
      intervalHours: intervalHours(),
      installing: Boolean(installing),
      lastResult: readResult(),
    };
  }

  function setSettings({ enabled: en, intervalHours: hours } = {}) {
    if (en !== undefined) {
      if (typeof en !== 'boolean') throw Object.assign(new Error('enabled must be true or false'), { status: 400 });
      state.settings.enabled = en;
    }
    if (hours !== undefined) {
      if (!INTERVAL_CHOICES.includes(hours)) throw Object.assign(new Error(`intervalHours must be one of ${INTERVAL_CHOICES.join(', ')}`), { status: 400 });
      state.settings.intervalHours = hours;
    }
    save();
    schedule();
    return { enabled: enabled(), intervalHours: intervalHours(), envDisabled };
  }

  function dismiss(uid, { target, action, version } = {}) {
    if (!['server', 'desktop'].includes(target)) throw Object.assign(new Error('Unknown update target'), { status: 400 });
    if (!['snooze', 'skip', 'clear'].includes(action)) throw Object.assign(new Error('Unknown action'), { status: 400 });
    const key = String(uid);
    const entry = { ...(state.dismissals[key] || {}) };
    if (action === 'clear') entry[target] = { skip: '', snoozeUntil: 0 };
    else {
      const latest = state.lastCheck?.latest;
      if (!parseVersion(version) || !latest || version !== latest.version) throw Object.assign(new Error('That is not the latest release'), { status: 400 });
      const cur = entry[target] || {};
      entry[target] = action === 'skip' ? { ...cur, skip: version } : { ...cur, snoozeUntil: now() + SNOOZE_MS };
    }
    state.dismissals[key] = entry;
    const keys = Object.keys(state.dismissals);
    if (keys.length > 1000) for (const k of keys.slice(0, keys.length - 1000)) delete state.dismissals[k];
    save();
    return dismissalsFor(uid);
  }

  // ---- Installing ----
  let installing = null;
  let installLog = [];

  async function installLatest({ actor = 'unknown' } = {}) {
    if (installing) throw refusal('An update is already in progress.');
    const lc = state.lastCheck;
    const latest = lc?.latest;
    if (!latest || !isReleaseTag(latest.tag)) throw refusal('No release is known yet. Check for updates first.');
    const tag = latest.tag;
    if (!availability().available) throw refusal(`Virelia ${currentVersion} is already up to date.`);
    if (install.type !== 'git') throw refusal(installability().reason, { instructions: manualCommands(install, tag, appDir) });
    const t = now();
    installLog = installLog.filter((x) => t - x < 3600_000);
    if (installLog.length >= INSTALLS_PER_HOUR) throw Object.assign(new Error('Too many update attempts this hour.'), { status: 429 });
    const inst = installability();
    if (!inst.canInstall) throw refusal(inst.reason, { instructions: manualCommands(install, tag, appDir) });
    installLog.push(t);
    installing = { tag, startedAt: t };
    let keepLock = false;
    try {
      audit('update.start', { actor, from: currentVersion, to: tag });
      let plan;
      try {
        plan = await preflightGit(appDir, tag, { isTrustedOrigin, git });
      } catch (err) {
        audit('update.refused', { actor, to: tag, reason: err.reason || 'error', error: err.message });
        if (err.status === 409) err.instructions = manualCommands(install, tag, appDir);
        throw err;
      }
      const watchdogText = readFileSync(watchdogSource, 'utf8'); // from the running version
      await applyGit(appDir, plan, git);
      audit('update.checked-out', { to: tag, commit: plan.targetCommit.slice(0, 12), from: plan.prevCommit.slice(0, 12) });
      const checked = await check(appDir);
      if (!checked.ok) {
        const back = await rollbackGit(appDir, plan, git);
        audit('update.check-failed', { to: tag, rolledBack: back, error: 'npm run check failed' });
        writeResult({ ok: false, rolledBack: back, from: currentVersion, to: latest.version, error: `The checks of ${tag} failed${back ? '; stayed on the current version' : ' and returning to the previous commit failed'}.` });
        throw Object.assign(new Error(`The checks of ${tag} failed, so it was not installed${back ? '' : ' (and the rollback failed: run git checkout ' + plan.prevCommit.slice(0, 12) + ')'}.`), { status: back ? 409 : 500 });
      }
      const sup = install.supervisor;
      const runPlan = {
        id: randomBytes(4).toString('hex'),
        startedAt: now(),
        appDir,
        hubDir,
        supervisor: sup,
        oldPid: process.pid,
        node: process.execPath,
        entry: 'telegram-bot.mjs',
        from: { version: currentVersion, commit: plan.prevCommit, branch: plan.branch },
        to: { version: latest.version, tag, commit: plan.targetCommit },
        healthUrl: typeof healthUrl === 'function' ? healthUrl() : healthUrl,
        bootFile,
        resultFile,
        logFile,
        serviceLog: join(hubDir, 'virelia.log'),
        timeoutMs: 60_000,
      };
      const watchdogPath = join(hubDir, 'update-watchdog.mjs');
      writeFileSync(watchdogPath, watchdogText, { mode: 0o600 });
      writeFileSync(planFile, JSON.stringify(runPlan, null, 2), { mode: 0o600 });
      try {
        unlinkSync(resultFile);
      } catch {}
      try {
        await startWatchdog(sup, watchdogPath);
      } catch (err) {
        const back = await rollbackGit(appDir, plan, git);
        audit('update.restart-failed', { to: tag, rolledBack: back, error: err.message });
        throw Object.assign(new Error(`Could not schedule the restart (${err.message}); ${back ? 'stayed on the current version' : 'the rollback failed'}.`), { status: 500 });
      }
      audit('update.restarting', { to: tag, supervisor: sup.kind });
      keepLock = true;
      if (sup.kind === 'desktop') setTimeout(() => requestExit(), 500).unref?.();
      return { ok: true, status: 'restarting', from: currentVersion, to: latest.version, message: `Installing Virelia ${latest.version}. The app restarts in a moment.` };
    } finally {
      if (!keepLock) installing = null;
    }
  }

  function writeResult(r) {
    try {
      writeFileSync(resultFile, JSON.stringify({ ...r, finishedAt: new Date(now()).toISOString() }, null, 2), { mode: 0o600 });
    } catch {}
  }

  function startWatchdog(sup, watchdogPath) {
    return new Promise((resolveStart, reject) => {
      let child;
      if (sup.kind === 'systemd') {
        // A transient unit outside this service, so it survives the restart.
        const args = [
          ...(sup.scope === 'user' ? ['--user'] : []),
          '--collect',
          '--quiet',
          `--unit=virelia-update-${randomBytes(3).toString('hex')}`,
          `--setenv=PATH=${process.env.PATH || '/usr/local/bin:/usr/bin:/bin'}`,
          process.execPath,
          watchdogPath,
          planFile,
        ];
        child = spawnImpl(systemdRun, args, { stdio: 'ignore' });
        child.on('error', reject);
        child.on('exit', (code) => (code === 0 ? resolveStart() : reject(new Error(`systemd-run exited with ${code}`))));
        return;
      }
      child = spawnImpl(process.execPath, [watchdogPath, planFile], { cwd: appDir, detached: true, stdio: 'ignore', env: process.env });
      child.on('error', reject);
      child.unref?.();
      setTimeout(resolveStart, 50);
    });
  }

  // Written once the server listens, so the watchdog knows which code is up.
  async function markBooted() {
    currentCommit = await resolveCommit();
    if (install.type !== 'git') return;
    try {
      writeFileSync(bootFile, JSON.stringify({ pid: process.pid, commit: currentCommit, version: currentVersion, at: now() }), { mode: 0o600 });
    } catch {}
  }

  // ---- Scheduling ----
  let firstTimer = null;
  let intervalTimer = null;
  function schedule() {
    clearTimeout(firstTimer);
    clearInterval(intervalTimer);
    firstTimer = intervalTimer = null;
    if (!enabled()) return;
    firstTimer = setTimeout(() => checkNow().catch(() => {}), initialDelayMs);
    firstTimer.unref?.();
    intervalTimer = setInterval(() => checkNow().catch(() => {}), intervalHours() * 3600_000);
    intervalTimer.unref?.();
  }

  return {
    start: schedule,
    stop() {
      clearTimeout(firstTimer);
      clearInterval(intervalTimer);
    },
    checkNow,
    status,
    setSettings,
    dismiss,
    installLatest,
    markBooted,
    get version() {
      return currentVersion;
    },
    get install() {
      return install;
    },
  };
}
