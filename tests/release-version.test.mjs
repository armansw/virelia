// Release versioning: the app versions follow package.json, a tag must match
// it, and the release workflow stamps and publishes accordingly.
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { androidVersionCode, checkVersions, stampVersion } from '../scripts/stamp-version.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

test('every app version matches package.json', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert.deepEqual(checkVersions(root), []);
});

test('stamping rewrites only the version fields and checks the tag', () => {
  const dir = mkdtempSync(join(tmpdir(), 'virelia-stamp-'));
  try {
    for (const rel of ['package.json', 'desktop/package.json', 'desktop/package-lock.json', 'mobile/package.json', 'mobile/package-lock.json', 'mobile/app.json', 'mobile/src/version.ts']) {
      mkdirSync(join(dir, rel, '..'), { recursive: true });
      cpSync(join(root, rel), join(dir, rel));
    }
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...pkg, version: '1.4.2' }, null, 2));
    assert.throws(() => stampVersion(dir, 'v1.4.3'), /does not match/);
    assert.throws(() => stampVersion(dir, 'v1.4.2-rc1'), /vX\.Y\.Z/);
    const before = readFileSync(join(dir, 'desktop/package.json'), 'utf8');
    assert.equal(stampVersion(dir, 'v1.4.2'), '1.4.2');
    assert.deepEqual(checkVersions(dir), []);
    const after = readFileSync(join(dir, 'desktop/package.json'), 'utf8');
    assert.equal(after, before.replace(/"version": "[^"]*"/, '"version": "1.4.2"'));
    const app = JSON.parse(readFileSync(join(dir, 'mobile/app.json'), 'utf8'));
    assert.equal(app.expo.version, '1.4.2');
    assert.equal(app.expo.android.versionCode, 10402);
    const lock = JSON.parse(readFileSync(join(dir, 'desktop/package-lock.json'), 'utf8'));
    assert.equal(lock.version, '1.4.2');
    assert.equal(lock.packages[''].version, '1.4.2');
    assert.equal(lock.packages['node_modules/electron'].version, JSON.parse(readFileSync(join(root, 'desktop/package-lock.json'), 'utf8')).packages['node_modules/electron'].version);
    assert.match(readFileSync(join(dir, 'mobile/src/version.ts'), 'utf8'), /APP_VERSION = '1\.4\.2'/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.ok(androidVersionCode('2.0.0') > androidVersionCode('1.99.99'));
  assert.throws(() => androidVersionCode('1.100.0'));
});

test('release workflow: strict tags, stamped builds, release named after the tag', () => {
  const wf = readFileSync(join(root, '.github/workflows/release-apps.yml'), 'utf8');
  assert.match(wf, /tags:\n\s+- 'v\[0-9\]\+\.\[0-9\]\+\.\[0-9\]\+'/);
  assert.equal((wf.match(/node scripts\/stamp-version\.mjs "\$GITHUB_REF_NAME"/g) || []).length, 2, 'both builds stamp the tag');
  assert.match(wf, /--title "Virelia \$TAG"/);
  assert.match(wf, /gh release create "\$TAG" release-bundle\/\* --verify-tag --latest/);
  assert.match(wf, /TAG="latest-apps"[\s\S]*--prerelease --latest=false/);
});

test('desktop app names its version for the update notice', () => {
  const main = readFileSync(join(root, 'desktop/main.js'), 'utf8');
  assert.match(main, /VireliaDesktop\/\$\{app\.getVersion\(\)\} \(\$\{process\.platform\}; \$\{process\.arch\}\)/);
  assert.match(main, /Check for Updates/);
});
