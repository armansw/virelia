// Update checker: versions, GitHub response parsing (including hostile data),
// the GitHub client (ETag, timeouts, offline) and snooze/skip persistence.
// fetch is always mocked; nothing here reaches the network.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  compareVersions,
  createGitHubClient,
  createUpdater,
  detectInstall,
  detectSupervisor,
  isOfficialOrigin,
  isReleaseTag,
  parseCompare,
  parseRelease,
  parseReleaseList,
  parseVersion,
  releaseAssets,
} from '../updater.mjs';
import { jsonResponse, releaseJson } from './_github.mjs';

const DL = 'https://github.com/armansw/virelia/releases/download';

test('version parsing and comparison', () => {
  assert.deepEqual(parseVersion('1.2.3'), [1, 2, 3]);
  assert.deepEqual(parseVersion('v10.0.1'), [10, 0, 1]);
  for (const bad of ['', '1.2', '1.2.3.4', '1.2.3-rc1', 'v1.2.x', ' 1..3', null, undefined, {}, '1.2.3\n4', '9999999.0.0']) {
    assert.equal(parseVersion(bad), null, String(bad));
  }
  assert.equal(compareVersions('1.2.3', '1.2.3'), 0);
  assert.equal(compareVersions('1.2.10', '1.2.9'), 1); // numeric, not lexical
  assert.equal(compareVersions('1.9.0', '1.10.0'), -1);
  assert.equal(compareVersions('2.0.0', 'v1.99.99'), 1);
  assert.equal(compareVersions('1.0.0', 'nonsense'), null);
  assert.ok(isReleaseTag('v1.0.0'));
  for (const bad of ['1.0.0', 'v1.0', 'v1.0.0-beta', 'latest-apps', 'v1.0.0;rm -rf /', '--upload-pack=x', 'v1.0.0 ', 'refs/tags/v1.0.0', 42]) {
    assert.equal(isReleaseTag(bad), false, String(bad));
  }
});

test('parseRelease keeps only validated fields', () => {
  const r = parseRelease(releaseJson('v1.4.0'));
  assert.equal(r.version, '1.4.0');
  assert.equal(r.tag, 'v1.4.0');
  assert.equal(r.htmlUrl, 'https://github.com/armansw/virelia/releases/tag/v1.4.0');
  assert.equal(r.publishedAt, '2026-12-01T10:00:00.000Z');
  const a = releaseAssets(r);
  assert.equal(a.android.url, `${DL}/v1.4.0/Virelia-android.apk`);
  assert.equal(a.macArm64.url, `${DL}/v1.4.0/Virelia-macOS-arm64.dmg`);
  assert.equal(a.macX64.url, `${DL}/v1.4.0/Virelia-macOS-x64-unsigned.dmg`);
});

test('parseRelease rejects or neutralises hostile data', () => {
  for (const bad of [null, 'x', 42, [], {}, { tag_name: 'latest-apps' }, { tag_name: 'v1.0.0', draft: true }, { tag_name: 'v1.0.0', prerelease: true }, { tag_name: ['v1.0.0'] }]) {
    assert.equal(parseRelease(bad), null, JSON.stringify(bad));
  }
  const r = parseRelease(
    releaseJson('v2.0.0', {
      name: '<img src=x onerror=alert(1)>'.repeat(20),
      body: `<script>alert(1)</script>\u0000\u001b[31m‮evil\r\nline2${'x'.repeat(20_000)}`,
      html_url: 'https://evil.example/phish',
      published_at: 'not a date',
      assets: [
        { name: 'Virelia-android.apk', browser_download_url: 'https://evil.example/Virelia-android.apk' },
        { name: '../../etc/passwd', browser_download_url: `${DL}/v2.0.0/../../etc/passwd` },
        { name: 'Virelia-macOS-arm64.dmg', browser_download_url: `${DL}/v1.0.0/Virelia-macOS-arm64.dmg` }, // other tag
        { name: 'Virelia-macOS-x64.dmg', browser_download_url: `${DL}/v2.0.0/Virelia-macOS-x64.dmg`, size: -5 },
        null,
        'junk',
      ],
    }),
  );
  assert.ok(r);
  assert.equal(r.name.length, 120);
  assert.ok(!/[\u0000\u001b‮\r]/.test(r.notes));
  assert.ok(r.notes.includes('<script>'), 'kept as plain text; the client renders it with textContent');
  assert.ok(r.notes.length <= 6000);
  assert.equal(r.htmlUrl, 'https://github.com/armansw/virelia/releases/tag/v2.0.0');
  assert.equal(r.publishedAt, null);
  assert.deepEqual(r.assets.map((x) => x.name), ['Virelia-macOS-x64.dmg']);
  assert.equal(r.assets[0].size, null);
  const assets = releaseAssets(r);
  assert.equal(assets.android, null);
  assert.equal(assets.macArm64, null);
});

test('release lists and compare responses', () => {
  const best = parseReleaseList([releaseJson('v1.2.0'), { tag_name: 'latest-apps' }, releaseJson('v1.10.0'), releaseJson('v3.0.0', { prerelease: true }), 'x']);
  assert.equal(best.version, '1.10.0');
  assert.equal(parseReleaseList({ not: 'a list' }), null);
  assert.equal(parseReleaseList([]), null);
  assert.deepEqual(parseCompare({ status: 'behind', ahead_by: 0, behind_by: 4 }), { status: 'behind', aheadBy: 0, behindBy: 4 });
  assert.deepEqual(parseCompare({ status: 'ahead', ahead_by: 'lots', behind_by: -1 }), { status: 'ahead', aheadBy: 0, behindBy: 0 });
  assert.equal(parseCompare({ status: 'weird' }), null);
  assert.equal(parseCompare([]), null);
});

test('GitHub client: fixed host, no credentials, ETag revalidation', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (init.headers['If-None-Match'] === '"abc"') return new Response(null, { status: 304 });
    return jsonResponse(200, releaseJson('v1.1.0'), { etag: '"abc"' });
  };
  const gh = createGitHubClient({ fetchImpl });
  const a = await gh.getJson('releases/latest', parseRelease);
  const b = await gh.getJson('releases/latest', parseRelease);
  assert.equal(a.data.version, '1.1.0');
  assert.equal(b.notModified, true);
  assert.equal(b.data.version, '1.1.0');
  assert.equal(calls[0].url, 'https://api.github.com/repos/armansw/virelia/releases/latest');
  const h = calls[0].init.headers;
  assert.equal(h.Authorization, undefined);
  assert.equal(h.Cookie, undefined);
  assert.equal(h['User-Agent'], 'virelia-update-check');
  assert.equal(calls[0].init.redirect, 'error');
  assert.equal(calls[1].init.headers['If-None-Match'], '"abc"');
});

test('GitHub client fails gracefully: offline, timeout, rate limit, junk, oversized', async () => {
  const offline = createGitHubClient({ fetchImpl: async () => Promise.reject(new TypeError('fetch failed')) });
  await assert.rejects(offline.getJson('releases/latest', parseRelease), /unreachable/);

  const slow = createGitHubClient({
    timeoutMs: 50,
    fetchImpl: (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))),
  });
  await assert.rejects(slow.getJson('releases/latest', parseRelease), /in time/);

  const limited = createGitHubClient({ fetchImpl: async () => jsonResponse(403, { message: 'API rate limit exceeded' }) });
  await assert.rejects(limited.getJson('releases/latest', parseRelease), /rate limit/);

  const junk = createGitHubClient({ fetchImpl: async () => new Response('<html>nope', { status: 200 }) });
  await assert.rejects(junk.getJson('releases/latest', parseRelease), /unreadable/);

  const huge = createGitHubClient({ maxBytes: 1000, fetchImpl: async () => new Response('x'.repeat(5000), { status: 200 }) });
  await assert.rejects(huge.getJson('releases/latest', parseRelease), /too large/);

  const missing = createGitHubClient({ fetchImpl: async () => jsonResponse(404, { message: 'Not Found' }) });
  assert.deepEqual(await missing.getJson('releases/latest', parseRelease), { data: null, notFound: true });
});

test('install type and supervisor detection', () => {
  assert.deepEqual(detectInstall({ appDir: '/x', env: { DOCKER_CONTAINER: '1' }, exists: () => true }), { type: 'docker' });
  assert.deepEqual(detectInstall({ appDir: '/x', env: {}, exists: (p) => p === '/.dockerenv' }), { type: 'docker' });
  assert.deepEqual(detectInstall({ appDir: '/x', env: {}, exists: () => false }), { type: 'copy' });
  const git = detectInstall({ appDir: '/x', env: { VIRELIA_VIOLET: '1' }, exists: (p) => p === '/x/.git', cgroupText: '' });
  assert.deepEqual(git, { type: 'git', supervisor: { kind: 'desktop' } });
  assert.deepEqual(detectSupervisor({ env: { INVOCATION_ID: 'x' }, cgroupText: '0::/system.slice/agent-hub-telegram.service\n' }), {
    kind: 'systemd',
    unit: 'agent-hub-telegram.service',
    scope: 'system',
  });
  assert.equal(detectSupervisor({ env: { INVOCATION_ID: 'x' }, cgroupText: '0::/user.slice/user-1000.slice/user@1000.service/app.slice/virelia.service' }).scope, 'user');
  // A desktop app scope is not a service we can restart.
  assert.deepEqual(detectSupervisor({ env: { INVOCATION_ID: 'x', VIRELIA_VIOLET: '1' }, cgroupText: '0::/user.slice/user@1000.service/app.slice/app-gnome-virelia-42.scope' }), { kind: 'desktop' });
  assert.deepEqual(detectSupervisor({ env: { INVOCATION_ID: 'x' }, cgroupText: '0::/system.slice/evil;rm.service' }), { kind: 'manual' });
  assert.deepEqual(detectSupervisor({ env: {} }), { kind: 'manual' });
});

test('only the official repository counts as a trusted origin', () => {
  for (const ok of ['https://github.com/armansw/virelia', 'https://github.com/armansw/virelia.git', 'git@github.com:armansw/virelia.git', 'ssh://git@github.com/armansw/virelia', 'https://github.com/armansw/virelia/']) {
    assert.ok(isOfficialOrigin(ok), ok);
  }
  for (const bad of ['https://github.com/someone/virelia', 'https://github.com.evil.io/armansw/virelia', 'https://user:pw@github.com/armansw/virelia', 'http://github.com/armansw/virelia', '/tmp/virelia.git', 'https://gitlab.com/armansw/virelia', '']) {
    assert.equal(isOfficialOrigin(bad), false, bad);
  }
});

test('updater: checks, availability, settings and snooze/skip persist', async () => {
  const hubDir = mkdtempSync(join(tmpdir(), 'virelia-upd-'));
  const appDir = mkdtempSync(join(tmpdir(), 'virelia-app-'));
  writeFileSync(join(appDir, 'package.json'), JSON.stringify({ version: '1.0.0' }));
  let latestTag = 'v1.1.0';
  let calls = 0;
  const fetchImpl = async (url) => {
    calls += 1;
    if (url.endsWith('/releases/latest')) return jsonResponse(200, releaseJson(latestTag), { etag: `"${latestTag}"` });
    return jsonResponse(404, {});
  };
  let t = 1_000_000;
  const mk = () => createUpdater({ hubDir, appDir, fetchImpl, env: {}, now: () => t, log: {}, install: { type: 'copy' } });
  try {
    let u = mk();
    const admin = { id: 'a', role: 'admin' };
    const member = { id: 'm', role: 'member' };
    assert.equal(u.status(admin).available, false);
    await u.checkNow();
    let s = u.status(admin);
    assert.equal(s.current, '1.0.0');
    assert.equal(s.latest.version, '1.1.0');
    assert.equal(s.available, true);
    assert.equal(s.canInstall, false); // not a git checkout
    assert.ok(s.instructions.some((l) => l.includes('git checkout v1.1.0')));
    const m = u.status(member);
    assert.equal(m.available, undefined, 'members get no install details');
    assert.equal(m.instructions, undefined);

    assert.throws(() => u.dismiss('a', { target: 'server', action: 'skip', version: '9.9.9' }), /latest/);
    assert.throws(() => u.dismiss('a', { target: 'nope', action: 'skip', version: '1.1.0' }), /target/);
    u.dismiss('a', { target: 'server', action: 'snooze', version: '1.1.0' });
    u.dismiss('a', { target: 'desktop', action: 'skip', version: '1.1.0' });
    assert.equal(u.setSettings({ enabled: false, intervalHours: 24 }).enabled, false);
    assert.throws(() => u.setSettings({ intervalHours: 0.001 }), /intervalHours/);
    u.stop();

    // A new process reads the same file.
    u = mk();
    s = u.status(admin);
    assert.equal(s.dismissals.server.snoozeUntil, 1_000_000 + 86_400_000);
    assert.equal(s.dismissals.desktop.skip, '1.1.0');
    assert.equal(s.dismissals.server.skip, '');
    assert.equal(s.enabled, false);
    assert.equal(s.intervalHours, 24);
    assert.equal(u.status(member).dismissals.server.snoozeUntil, 0, 'per user');
    const stored = JSON.parse(readFileSync(join(hubDir, 'update-state.json'), 'utf8'));
    assert.ok(stored.cache['https://api.github.com/repos/armansw/virelia/releases/latest'].etag);

    // Offline later: the last known release stays, the error is reported.
    u = createUpdater({ hubDir, appDir, fetchImpl: async () => Promise.reject(new Error('offline')), env: {}, log: {}, install: { type: 'copy' } });
    await u.checkNow();
    s = u.status(admin);
    assert.equal(s.latest.version, '1.1.0');
    assert.match(s.lastError, /unreachable/);

    // Environment switch wins over the setting.
    u = createUpdater({ hubDir, appDir, fetchImpl, env: { VIRELIA_UPDATE_CHECK: '0' }, log: {}, install: { type: 'copy' } });
    u.setSettings({ enabled: true });
    assert.equal(u.status(admin).enabled, false);
    assert.equal(u.status(admin).envDisabled, true);
    await assert.rejects(u.checkNow(), /VIRELIA_UPDATE_CHECK=0/);

    // An invalid "latest" (e.g. the rolling latest-apps release) falls back to the list.
    latestTag = 'latest-apps';
    const listFetch = async (url) => {
      if (url.endsWith('/releases/latest')) return jsonResponse(200, { tag_name: 'latest-apps' });
      if (url.includes('/releases?per_page=')) return jsonResponse(200, [releaseJson('v1.0.0'), releaseJson('v1.2.0')]);
      return jsonResponse(404, {});
    };
    u = createUpdater({ hubDir, appDir, fetchImpl: listFetch, env: {}, log: {}, install: { type: 'docker' } });
    await u.checkNow();
    s = u.status(admin);
    assert.equal(s.latest.version, '1.2.0');
    assert.ok(s.instructions.includes('docker compose up -d --build'));
    assert.ok(calls > 0);
  } finally {
    rmSync(hubDir, { recursive: true, force: true });
    rmSync(appDir, { recursive: true, force: true });
  }
});
