import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { normalizeServerUrl, isAllowedInApp } = require('../desktop/url-policy.js');

test('Electron shell: https for remote servers, http only for this computer', () => {
  assert.equal(normalizeServerUrl('virelia.example.com').origin, 'https://virelia.example.com');
  assert.equal(normalizeServerUrl('http://127.0.0.1:8788/#login=abc').url, 'http://127.0.0.1:8788/#login=abc');
  assert.equal(normalizeServerUrl('http://localhost:8788').origin, 'http://localhost:8788');
  assert.throws(() => normalizeServerUrl('http://virelia.example.com'), /https/);
  assert.throws(() => normalizeServerUrl('file:///etc/passwd'), /http\(s\)/);
  assert.throws(() => normalizeServerUrl('https://u:p@x.example'), /username/);
  assert.equal(isAllowedInApp('https://virelia.example.com/api/x', 'https://virelia.example.com'), true);
  assert.equal(isAllowedInApp('https://virelia.example.com.evil.net/', 'https://virelia.example.com'), false);
  assert.equal(isAllowedInApp('https://evil.net/', ''), false);
});

test('Electron preload exposes the bridge only on the bundled picker', () => {
  const src = readFileSync(new URL('../desktop/preload.js', import.meta.url), 'utf8');
  assert.match(src, /if \(location\.protocol === 'file:'\)/);
  const main = readFileSync(new URL('../desktop/main.js', import.meta.url), 'utf8');
  assert.match(main, /fromConnectPage\(evt\)/);
  assert.match(main, /will-navigate/);
  assert.match(main, /sandbox: true/);
  const pkg = JSON.parse(readFileSync(new URL('../desktop/package.json', import.meta.url), 'utf8'));
  for (const v of Object.values(pkg.devDependencies)) assert.match(v, /^\d+\.\d+\.\d+$/, 'exact versions');
});

test('GTK shell compares the exact origin, not a prefix', (t) => {
  try {
    execFileSync('python3', ['--version']);
  } catch {
    t.skip('python3 not available');
    return;
  }
  const src = readFileSync(new URL('../virelia-desktop.py', import.meta.url), 'utf8');
  const fn = src.slice(src.indexOf('APP_ORIGIN ='), src.indexOf('def main()'));
  const script = `from urllib.parse import urlsplit\n${fn}\nimport sys\nprint(','.join(str(is_app_origin(u)) for u in sys.argv[1:]))`;
  const out = execFileSync('python3', ['-I', '-c', script, 'http://127.0.0.1:8788/', 'http://127.0.0.1:8788.evil/', 'http://127.0.0.1:8788@evil.com/', 'https://127.0.0.1:8788/'], { encoding: 'utf8' }).trim();
  assert.equal(out, 'True,False,False,False');
});
