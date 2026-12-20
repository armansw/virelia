import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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
  assert.ok(Number(pkg.devDependencies.electron.split('.')[0]) >= 45, 'supported Electron major');
  const lock = JSON.parse(readFileSync(new URL('../desktop/package-lock.json', import.meta.url), 'utf8'));
  for (const [name, v] of Object.entries(pkg.devDependencies)) {
    assert.equal(lock.packages[`node_modules/${name}`]?.version, v, `lockfile matches ${name}`);
  }
});

test('Electron picker page carries a CSP whose hashes match its inline script and style', () => {
  const html = readFileSync(new URL('../desktop/connect.html', import.meta.url), 'utf8');
  const csp = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)?.[1] || '';
  assert.match(csp, /default-src 'none'/);
  const hash = (body) => `'sha256-${createHash('sha256').update(body).digest('base64')}'`;
  assert.ok(csp.includes(`script-src ${hash(html.match(/<script>([\s\S]*?)<\/script>/)[1])}`), 'script hash is current');
  assert.ok(csp.includes(`style-src ${hash(html.match(/<style>([\s\S]*?)<\/style>/)[1])}`), 'style hash is current');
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
