import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { patchReleaseSigning } from '../scripts/android-release-signing.mjs';

const fixture = readFileSync(new URL('./fixtures/expo-app-build.gradle', import.meta.url), 'utf8');

test('release builds are signed with the release keystore, never the debug key', () => {
  const out = patchReleaseSigning(fixture);
  const release = out.slice(out.indexOf('        release {', out.indexOf('buildTypes')));
  assert.match(release, /signingConfig signingConfigs\.release/);
  assert.doesNotMatch(release.slice(0, release.indexOf('}')), /signingConfigs\.debug/);
  // debug builds keep the debug key
  const dbg = out.slice(out.indexOf('buildTypes'));
  assert.match(dbg.slice(0, dbg.indexOf('release {')), /signingConfig signingConfigs\.debug/);
  // the release config reads only environment variables, no secrets in the file
  assert.match(out, /storeFile file\(System\.getenv\("VIRELIA_RELEASE_STORE_FILE"\)\)/);
  assert.equal(patchReleaseSigning(out), out, 'idempotent');
});

test('the patch refuses a build file it does not understand', () => {
  assert.throws(() => patchReleaseSigning('android { buildTypes { release { } } }'), /signingConfigs/);
  assert.throws(() => patchReleaseSigning('android {\n    signingConfigs { debug { } }\n}'), /buildTypes/);
});

test('release workflow fails without signing secrets and never generates a throwaway key', () => {
  const wf = readFileSync(new URL('../.github/workflows/release-apps.yml', import.meta.url), 'utf8');
  assert.doesNotMatch(wf, /keytool -genkey/);
  assert.doesNotMatch(wf, /virelia123/);
  assert.match(wf, /ANDROID_KEYSTORE_BASE64/);
  assert.match(wf, /::error::/);
  assert.doesNotMatch(wf, /gh release delete/);
  for (const line of wf.split('\n').filter((l) => /^\s*-?\s*uses:/.test(l))) {
    assert.match(line, /@([0-9a-f]{40}|v\d+)\b/, line);
  }
});
