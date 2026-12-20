import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { bootServer } from './_server.mjs';

test('the app shell is served with a CSP and anti-framing policy', async () => {
  const srv = await bootServer();
  try {
    const page = await srv.call('/');
    assert.equal(page.status, 200);
    const csp = page.headers.get('content-security-policy');
    assert.ok(csp, 'CSP present');
    assert.match(csp, /script-src 'self' https:\/\/telegram\.org(;|$)/);
    assert.doesNotMatch(csp.match(/script-src[^;]*/)[0], /unsafe-inline|unsafe-eval/);
    assert.match(csp, /frame-ancestors 'self' https:\/\/web\.telegram\.org/);
    assert.match(csp, /object-src 'none'/);
    assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(page.headers.get('referrer-policy'), 'no-referrer');

    const frame = await srv.call('/artifact-frame.html');
    assert.equal(frame.status, 200);
    assert.match(frame.headers.get('content-security-policy'), /frame-ancestors 'self'/);

    const api = await srv.call('/api/auth/mode');
    assert.equal(api.headers.get('x-content-type-options'), 'nosniff');
  } finally {
    await srv.close();
  }
});

test('the app shell has no inline scripts or inline event handlers (CSP-safe)', () => {
  const html = readFileSync(new URL('../webapp/index.html', import.meta.url), 'utf8');
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  for (const [, attrs, body] of scripts) {
    assert.match(attrs, /\bsrc=/, 'every <script> is external');
    assert.equal(body.trim(), '');
  }
  assert.doesNotMatch(html, /\son[a-z]+\s*=\s*["']/i, 'no inline handlers');
  assert.doesNotMatch(html, /javascript:/i);
  const app = readFileSync(new URL('../webapp/app.js', import.meta.url), 'utf8');
  assert.doesNotMatch(app, /\son(click|load|error|input|change|submit|mouse\w+|key\w+)\s*=\s*\\?["']/i, 'no handlers in generated HTML');
  assert.doesNotMatch(app, /\beval\(|new Function\(/);
  assert.doesNotMatch(app, /\.srcdoc\s*=/, 'artifact previews use the sandboxed frame page');
});
