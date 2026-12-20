#!/usr/bin/env node
// Stamps the release version into the desktop and mobile builds.
//
//   node scripts/stamp-version.mjs v1.2.3   # CI, for a pushed tag
//   node scripts/stamp-version.mjs          # use package.json's version
//   node scripts/stamp-version.mjs --check  # fail if any app is out of sync
//
// The root package.json is the source of truth: a tag must match it, so a
// release cannot be cut without bumping the version first (see RELEASING.md).
// Only the version fields are rewritten; the rest of each file is untouched.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const TAG_RE = /^v(\d{1,4})\.(\d{1,2})\.(\d{1,2})$/;

/** Android versionCode: must grow with every release (1.2.3 -> 10203). */
export function androidVersionCode(version) {
  const m = TAG_RE.exec(`v${version}`);
  if (!m) throw new Error(`Version ${version} must be X.Y.Z with minor and patch below 100`);
  return Number(m[1]) * 10000 + Number(m[2]) * 100 + Number(m[3]);
}

function replaceVersions(text, count, version) {
  let n = 0;
  const out = text.replace(/("version":\s*")[^"]*(")/g, (all, a, b) => (n++ < count ? `${a}${version}${b}` : all));
  if (n < count) throw new Error('version field not found');
  return out;
}

const targets = (root) => [
  { file: join(root, 'desktop', 'package.json'), read: (j) => j.version, write: (t, v) => replaceVersions(t, 1, v) },
  { file: join(root, 'desktop', 'package-lock.json'), read: (j) => j.version === j.packages?.['']?.version && j.version, write: (t, v) => replaceVersions(t, 2, v) },
  { file: join(root, 'mobile', 'package.json'), read: (j) => j.version, write: (t, v) => replaceVersions(t, 1, v) },
  { file: join(root, 'mobile', 'package-lock.json'), read: (j) => j.version === j.packages?.['']?.version && j.version, write: (t, v) => replaceVersions(t, 2, v) },
  {
    file: join(root, 'mobile', 'app.json'),
    read: (j) => j.expo?.android?.versionCode === androidVersionCode(j.expo?.version) && j.expo.version,
    write: (t, v) => replaceVersions(t, 1, v).replace(/("versionCode":\s*)\d+/, `$1${androidVersionCode(v)}`),
  },
  {
    file: join(root, 'mobile', 'src', 'version.ts'),
    text: true,
    read: (t) => /APP_VERSION = '([^']*)'/.exec(t)?.[1],
    write: (t, v) => t.replace(/APP_VERSION = '[^']*'/, `APP_VERSION = '${v}'`),
  },
];

function current(target) {
  const text = readFileSync(target.file, 'utf8');
  return { text, version: target.read(target.text ? text : JSON.parse(text)) };
}

/** Returns the files whose version differs from the root package.json. */
export function checkVersions(root) {
  const want = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
  return targets(root)
    .filter((t) => current(t).version !== want)
    .map((t) => t.file);
}

export function stampVersion(root, tag) {
  const want = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
  androidVersionCode(want);
  if (tag !== undefined) {
    if (!TAG_RE.test(tag)) throw new Error(`Tag ${tag} is not vX.Y.Z`);
    if (tag !== `v${want}`) throw new Error(`Tag ${tag} does not match package.json version ${want}. Bump the version, commit, then tag.`);
  }
  for (const t of targets(root)) {
    const { text } = current(t);
    const next = t.write(text, want);
    writeFileSync(t.file, next);
    if (current(t).version !== want) throw new Error(`Could not stamp ${t.file}`);
  }
  return want;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const arg = process.argv[2];
  try {
    if (arg === '--check') {
      const stale = checkVersions(root);
      if (stale.length) {
        console.error(`Out of sync with package.json: ${stale.join(', ')}. Run: node scripts/stamp-version.mjs`);
        process.exit(1);
      }
      console.log('All app versions match package.json.');
    } else {
      console.log(`Stamped version ${stampVersion(root, arg)}`);
    }
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
