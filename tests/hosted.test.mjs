// Hosted mode (VIRELIA_HOSTED=1): every capability that reaches the host is
// refused by the server itself, for the owner too; members join with
// single-use invite links and sign in with a username and password; per
// account limits (daily tokens, concurrent turns, request size, storage,
// members) hold. Providers are mocked through fetch: nothing leaves loopback.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

process.env.VIRELIA_HOSTED = '1';
process.env.VIRELIA_API_MAX_RETRIES = '0';
process.env.CLAUDE_BIN = '/nonexistent/virelia-test/claude';
process.env.CODEX_BIN = '/nonexistent/virelia-test/codex';
process.env.GROK_BIN = '/nonexistent/virelia-test/grok';
const { bootServer } = await import('./_server.mjs');
const { assertOutboundAllowed, guardedLookup } = await import('../netguard.mjs');
const { createCredentialStore, hostedConnectionProblem, hostedUrlProblem, hostedEnvLimits } = await import('../hosted.mjs');
const { runProcess, execOnServer, scanLocalRuntimes } = await import('../agents.mjs');
const { resolveMemberIsolation } = await import('../isolation.mjs');

const OPENAI = 'https://api.openai.com/v1';
const root = new URL('..', import.meta.url).pathname;

// Fake api.openai.com: a short streamed answer with usage, or a reply held
// until released ("hold" in the prompt). Everything else is the real fetch
// (the test's own calls to the loopback server).
function mockOpenAI(t, { usage = { prompt_tokens: 100, completion_tokens: 10 } } = {}) {
  const realFetch = globalThis.fetch;
  const held = [];
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, opts = {}) => {
    const u = String(url);
    if (!u.startsWith('https://api.openai.com/')) return realFetch(url, opts);
    const body = opts.body ? JSON.parse(opts.body) : {};
    calls.push(body);
    const last = JSON.stringify(body.messages?.at(-1)?.content || '');
    const enc = new TextEncoder();
    const chunk = (o) => enc.encode(`data: ${JSON.stringify(o)}\n\n`);
    const stream = new ReadableStream({
      async start(ctrl) {
        if (last.includes('hold')) {
          await new Promise((resolve) => {
            held.push(resolve);
            opts.signal?.addEventListener('abort', resolve, { once: true });
          });
        }
        ctrl.enqueue(chunk({ choices: [{ index: 0, delta: { content: 'hello from the mock' } }] }));
        ctrl.enqueue(chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }));
        ctrl.enqueue(chunk({ choices: [], usage }));
        ctrl.enqueue(enc.encode('data: [DONE]\n\n'));
        ctrl.close();
      },
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  });
  return { held, calls, release: () => held.splice(0).forEach((r) => r()) };
}

async function setup(overrides = {}) {
  const srv = await bootServer(overrides);
  const owner = await srv.login();
  assert.ok(owner, 'owner passphrase sign-in works in hosted mode');
  return { srv, owner };
}

async function invite(srv, owner, body = {}) {
  const r = await srv.call('/api/admin/invites', { method: 'POST', token: owner, json: { ttlHours: 24, ...body } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data;
}

async function join_(srv, code, username, password = 'a long enough password') {
  return srv.call('/api/auth/invite', { method: 'POST', json: { code, username, password } });
}

async function addOpenAI(srv, token, extra = {}) {
  const r = await srv.call('/api/connections', { method: 'POST', token, json: { provider: 'openai', kind: 'openai_compat', label: 'OpenAI', baseUrl: OPENAI, model: 'gpt-test', apiKey: 'sk-test', enabled: true, ...extra } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data.connection.id;
}

async function waitDone(srv, token, sid, msgId) {
  for (let i = 0; i < 200; i++) {
    const s = (await srv.call(`/api/sessions/${sid}`, { token })).data.session;
    const m = s?.messages.find((x) => x.id === msgId);
    if (m && m.status !== 'running') return m;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('turn did not finish');
}

const refused = (r, label) => {
  assert.equal(r.status, 403, `${label}: ${r.status} ${JSON.stringify(r.data)}`);
  assert.equal(r.data.errorKind, 'hosted_disabled', `${label}: errorKind ${JSON.stringify(r.data)}`);
  assert.ok(r.data.error && !/Internal error/.test(r.data.error), `${label}: a clear message`);
};

// ---------------------------------------------------------------- policy units

test('hosted policy: only public API-key providers at their own hosts', () => {
  const ok = [
    { provider: 'openai', baseUrl: OPENAI },
    { provider: 'anthropic', kind: 'anthropic', baseUrl: 'https://api.anthropic.com' },
    { provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' },
    { provider: 'xai', baseUrl: 'https://api.x.ai/v1' },
    { provider: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1' },
    { provider: 'deepseek', baseUrl: 'https://api.deepseek.com/v1' },
    { provider: 'groq', baseUrl: 'https://api.groq.com/openai/v1' },
    { provider: 'custom', baseUrl: 'https://llm.example.com/v1' },
  ];
  for (const c of ok) assert.equal(hostedConnectionProblem({ kind: 'openai_compat', category: 'api', ...c }), '', JSON.stringify(c));
  const bad = [
    { kind: 'cli', provider: 'claude', cliAgent: 'claude' },
    { provider: 'antigravity', baseUrl: 'http://127.0.0.1:11435/v1' },
    { provider: 'ollama', category: 'local', baseUrl: 'http://127.0.0.1:11434/v1' },
    { provider: 'violet', baseUrl: 'http://127.0.0.1:8080/v1' },
    { provider: 'openai', baseUrl: 'https://evil.example/v1' },
    { provider: 'custom', baseUrl: 'http://llm.example.com/v1' },
    { provider: 'custom', baseUrl: 'https://127.0.0.1/v1' },
    { provider: 'custom', baseUrl: 'https://10.1.2.3/v1' },
    { provider: 'custom', baseUrl: 'https://169.254.169.254/latest' },
    { provider: 'custom', baseUrl: 'https://[::1]/v1' },
    { provider: 'custom', baseUrl: 'https://localhost/v1' },
    { provider: 'custom', baseUrl: 'https://intranet/v1' },
    { provider: 'custom', baseUrl: 'https://llm.example.com/v1', privateNetwork: true },
    { provider: 'custom', baseUrl: 'https://llm.example.com/v1', localTools: true },
  ];
  for (const c of bad) assert.notEqual(hostedConnectionProblem({ kind: 'openai_compat', ...c }), '', JSON.stringify(c));
  assert.equal(hostedUrlProblem('https://search.example.org'), '');
  assert.match(hostedUrlProblem('http://search.example.org'), /https/);
});

test('hosted netguard is public-only: allowPrivate and the owner override are ignored', async () => {
  for (const url of ['http://127.0.0.1:11434/v1', 'https://10.0.0.8/v1', 'http://localhost:8080', 'http://[::1]:1234', 'http://192.168.1.9']) {
    await assert.rejects(assertOutboundAllowed(url, { allowPrivate: true }), /public addresses/, url);
  }
  await assert.rejects(assertOutboundAllowed('http://169.254.169.254/', { allowPrivate: true }), /link-local/);
  // A public name that resolves to loopback is refused too (checked on the resolved address).
  await assert.rejects(
    assertOutboundAllowed('https://rebind.example.com/v1', { allowPrivate: true, lookup: async () => [{ address: '127.0.0.1', family: 4 }] }),
    /public addresses/,
  );
  await assertOutboundAllowed('https://8.8.8.8/', { allowPrivate: true });
  // And on the address actually connected to.
  const lookup = guardedLookup(true);
  const err = await new Promise((resolve) => lookup('localhost', {}, (e) => resolve(e)));
  assert.match(String(err?.message), /public addresses/);
});

test('hosted mode starts no processes: shell, SSH, CLIs and the local scan are refused at the source', async () => {
  await assert.rejects(runProcess('true', []), (e) => e.errorKind === 'hosted_disabled');
  await assert.rejects(execOnServer({ type: 'local' }, 'echo hi', tmpdir()), (e) => e.errorKind === 'hosted_disabled');
  await assert.rejects(execOnServer({ type: 'ssh', host: 'example.com', username: 'x', privateKey: 'k' }, 'echo hi', '/'), () => true);
  await assert.rejects(scanLocalRuntimes({ force: true }), (e) => e.errorKind === 'hosted_disabled');
  assert.equal(resolveMemberIsolation({ env: { VIRELIA_HOSTED: '1', VIRELIA_MEMBER_USER: 'nobody' }, getuid: () => 0 }).enabled, false);
});

test('the MCP server, the Antigravity bridge and a root hosted service refuse to start', () => {
  const env = { PATH: process.env.PATH, HOME: tmpdir(), VIRELIA_HOSTED: '1' };
  for (const script of ['mcp-server.mjs', 'agy-bridge.mjs']) {
    const r = spawnSync(process.execPath, [join(root, script)], { env, encoding: 'utf8', timeout: 10_000, input: '' });
    assert.equal(r.status, 78, `${script}: ${r.stderr}`);
    assert.match(r.stderr, /hosted mode/);
  }
  if (process.getuid?.() === 0) {
    const dataDir = mkdtempSync(join(tmpdir(), 'virelia-hosted-root-'));
    try {
      const r = spawnSync(process.execPath, [join(root, 'telegram-bot.mjs')], { env: { ...env, AGENT_HUB_DIR: dataDir, WEBAPP_PORT: '1' }, encoding: 'utf8', timeout: 10_000 });
      assert.equal(r.status, 78, r.stderr);
      assert.match(r.stderr, /refuses to run as root/);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  }
});

test('member passwords are scrypt hashes in their own 0600 file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'virelia-cred-'));
  try {
    const file = join(dir, 'member-credentials.json');
    const store = createCredentialStore({ file });
    await store.setPassword('m-1', 'Alice', 'correct horse battery');
    assert.equal(await store.verify('alice', 'correct horse battery'), 'm-1');
    assert.equal(await store.verify('alice', 'wrong password!!'), '');
    assert.equal(await store.verify('nobody', 'correct horse battery'), '');
    const raw = readFileSync(file, 'utf8');
    assert.ok(!raw.includes('correct horse'), 'no plaintext');
    assert.match(raw, /"N": 32768/);
    assert.equal((await import('node:fs')).statSync(file).mode & 0o777, 0o600);
    // A second store reads it back.
    assert.equal(await createCredentialStore({ file }).verify('ALICE', 'correct horse battery'), 'm-1');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- API refusals

test('every host capability is refused over the API in hosted mode, for the owner too', async (t) => {
  const { srv, owner } = await setup();
  try {
    const mode = (await srv.call('/api/auth/mode')).data;
    assert.equal(mode.hosted, true);
    assert.equal(mode.telegramEnabled, false);
    const me = (await srv.call('/api/me', { token: owner })).data;
    assert.ok(me.hosted?.limits, 'limits are shown to the account');
    assert.ok(me.user.workspaceDir.startsWith(srv.hubDir), `owner workspace in the data dir: ${me.user.workspaceDir}`);
    assert.deepEqual(me.localPresets, []);
    assert.ok(!me.presets.some((p) => p.provider === 'antigravity'));
    assert.deepEqual((await srv.call('/api/dirs', { token: owner })).data.dirs, [me.user.workspaceDir]);

    // CLI slots, Antigravity and local models don't exist as far as clients see.
    const conns = (await srv.call('/api/connections', { token: owner })).data.connections;
    assert.equal(conns.filter((c) => c.kind === 'cli' || c.provider === 'antigravity' || c.category === 'local').length, 0);

    // Shell and CLI/team modes.
    const sid = (await srv.call('/api/sessions', { method: 'POST', token: owner, json: { kind: 'chat', mode: 'auto' } })).data.session.id;
    refused(await srv.call(`/api/sessions/${sid}/messages`, { method: 'POST', token: owner, json: { text: 'ls /', isShell: true } }), 'host shell');
    for (const m of ['team', 'claude', 'cli-claude', 'cli-codex', 'cli-grok', 'antigravity-local']) {
      await srv.call(`/api/sessions/${sid}`, { method: 'PATCH', token: owner, json: { mode: m } });
      refused(await srv.call(`/api/sessions/${sid}/messages`, { method: 'POST', token: owner, json: { text: 'hi' } }), `mode ${m}`);
    }

    // Connections that are not public API keys can't be saved or enabled.
    for (const body of [
      { kind: 'cli', provider: 'claude', cliAgent: 'claude', label: 'x' },
      { provider: 'ollama', category: 'local', baseUrl: 'http://127.0.0.1:11434/v1', model: 'm' },
      { provider: 'violet', baseUrl: 'http://127.0.0.1:8080/v1', model: 'm' },
      { provider: 'antigravity', baseUrl: 'http://127.0.0.1:11435/v1', model: 'm' },
      { provider: 'custom', baseUrl: 'http://llm.example.com/v1', model: 'm' },
      { provider: 'custom', baseUrl: 'https://192.168.0.10/v1', model: 'm' },
      { provider: 'custom', baseUrl: 'https://llm.example.com/v1', model: 'm', privateNetwork: true },
      { provider: 'custom', baseUrl: 'https://llm.example.com/v1', model: 'm', localTools: true },
      { provider: 'openai', baseUrl: 'https://proxy.example.com/v1', model: 'm' },
    ]) {
      refused(await srv.call('/api/connections', { method: 'POST', token: owner, json: { kind: 'openai_compat', ...body } }), `save ${JSON.stringify(body)}`);
    }
    const before = (await srv.call('/api/connections', { token: owner })).data.connections.length;
    assert.equal(before, 0, 'nothing refused was saved');
    refused(await srv.call('/api/connections/cli-claude', { method: 'PATCH', token: owner, json: { enabled: true } }), 'enable a CLI slot');
    refused(await srv.call('/api/connections/cli-claude/login', { method: 'POST', token: owner }), 'CLI device login');
    refused(await srv.call('/api/connections/cli-claude/test', { method: 'POST', token: owner }), 'test a CLI slot');
    const id = await addOpenAI(srv, owner);
    refused(await srv.call(`/api/connections/${id}`, { method: 'PATCH', token: owner, json: { baseUrl: 'http://127.0.0.1:9/v1' } }), 'repoint to loopback');
    assert.equal((await srv.call('/api/connections', { method: 'POST', token: owner, json: { provider: 'custom', kind: 'openai_compat', baseUrl: 'https://llm.example.com/v1', model: 'm' } })).status, 201);

    // Discovery, scan, servers, git, transcription, schedules, updates.
    refused(await srv.call('/api/models/local-scan?force=1', { token: owner }), 'local scan');
    refused(await srv.call('/api/models/discover', { method: 'POST', token: owner, json: { provider: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1' } }), 'discover local');
    refused(await srv.call('/api/models/discover', { method: 'POST', token: owner, json: { provider: 'custom', baseUrl: 'https://10.0.0.5/v1' } }), 'discover private');
    refused(await srv.call('/api/servers', { method: 'POST', token: owner, json: { host: 'example.com', username: 'root' } }), 'add SSH server');
    refused(await srv.call('/api/servers/local', { method: 'PATCH', token: owner, json: { defaultCwd: '/etc' } }), 'edit server');
    refused(await srv.call('/api/servers/local/probe', { method: 'POST', token: owner }), 'probe');
    refused(await srv.call('/api/servers/local/bootstrap', { method: 'POST', token: owner }), 'bootstrap');
    assert.deepEqual((await srv.call('/api/servers', { token: owner })).data.servers.map((s) => s.type), ['local']);
    refused(await srv.call('/api/git/commit', { method: 'POST', token: owner, json: { message: 'x', cwd: srv.ws } }), 'git commit');
    refused(await srv.call(`/api/diff?cwd=${encodeURIComponent(srv.ws)}`, { token: owner }), 'git diff');
    refused(await srv.call('/api/transcribe', { method: 'POST', token: owner, body: 'abc' }), 'transcribe');
    refused(await srv.call('/api/schedules', { method: 'POST', token: owner, json: { task: 'x', minutes: 60 } }), 'schedules');
    refused(await srv.call('/api/update/install', { method: 'POST', token: owner, json: { password: 'correct horse battery' } }), 'update install');
    assert.equal((await srv.call('/api/update', { token: owner })).data.canInstall, false, 'update checks only notify');
    assert.deepEqual((await srv.call('/api/status', { token: owner })).data.agents, {});

    // Private-network hooks, private search providers, open sign-up, preview accounts.
    refused(await srv.call('/api/notifications/hooks', { method: 'PUT', token: owner, json: { webhook: { url: 'http://127.0.0.1:9/hook', allowPrivate: true } } }), 'private hook');
    const sx = await srv.call('/api/orchestrator', { method: 'PUT', token: owner, json: { searxngUrl: 'http://127.0.0.1:8888' } });
    assert.equal(sx.status, 400);
    assert.equal(sx.data.errorKind, 'hosted_disabled');
    assert.equal((await srv.call('/api/orchestrator', { method: 'PUT', token: owner, json: { searxngUrl: 'https://search.example.org' } })).status, 200);
    refused(await srv.call('/api/admin/policy', { method: 'PUT', token: owner, json: { policy: 'open' } }), 'open sign-up');
    refused(await srv.call('/api/admin/sandbox-token', { method: 'POST', token: owner }), 'preview account');

    // Media is confined to the data directory, even for the owner.
    writeFileSync(join(tmpdir(), 'virelia-hosted-outside.png'), 'x');
    const tk = (await srv.call('/api/tickets', { method: 'POST', token: owner, json: { purpose: 'media', paths: [join(tmpdir(), 'virelia-hosted-outside.png')] } })).data;
    assert.equal(tk.tickets.length, 0);
    rmSync(join(tmpdir(), 'virelia-hosted-outside.png'), { force: true });
  } finally {
    await srv.close();
  }
});

test('Auto only plans with public API connections and web search never uses VIOLET', async (t) => {
  process.env.VIRELIA_SEARCH = 'violet';
  const mock = mockOpenAI(t);
  const { srv, owner } = await setup();
  try {
    await addOpenAI(srv, owner);
    // The owner's default worker list still names the CLI slots; they are ignored.
    const o = (await srv.call('/api/orchestrator', { token: owner })).data;
    assert.ok(o.connections.every((c) => c.kind !== 'cli'));
    const sid = (await srv.call('/api/sessions', { method: 'POST', token: owner, json: { kind: 'chat', mode: 'auto' } })).data.session.id;
    const r = await srv.call(`/api/sessions/${sid}/messages`, { method: 'POST', token: owner, json: { text: 'hello there', webSearch: 'on' } });
    assert.equal(r.status, 202, JSON.stringify(r.data));
    const m = await waitDone(srv, owner, sid, r.data.assistantMsg.id);
    assert.equal(m.status, 'done', JSON.stringify(m));
    assert.match(m.text, /hello from the mock/);
    const src = (m.blocks || []).find((b) => b.type === 'sources');
    assert.equal(src?.status, 'unavailable', 'no VIOLET search in hosted mode');
    assert.ok(mock.calls.length >= 1);
  } finally {
    delete process.env.VIRELIA_SEARCH;
    await srv.close();
  }
});

// ---------------------------------------------------------------- accounts

test('invites: create with note and expiry, join, single use, revoke, expiry, listing', async () => {
  const { srv, owner } = await setup();
  try {
    const a = await invite(srv, owner, { note: 'for Alice', ttlHours: 48, maxUses: 9 });
    assert.equal(a.invite.maxUses, 1, 'single use whatever the client asks');
    assert.equal(a.invite.note, 'for Alice');
    assert.equal(a.path, `/#invite=${a.invite.code}`);
    assert.ok(Math.abs(a.invite.expiresAt - Date.now() - 48 * 3600_000) < 60_000);
    const listed = (await srv.call('/api/admin/overview', { token: owner })).data;
    assert.ok(listed.invites.some((i) => i.code === a.invite.code && i.note === 'for Alice'));

    assert.equal((await srv.call('/api/auth/invite', { method: 'POST', json: { code: a.invite.code, check: true } })).status, 200);
    let r = await join_(srv, a.invite.code, 'alice', 'short');
    assert.equal(r.status, 400, 'weak password refused');
    r = await join_(srv, a.invite.code, 'admin');
    assert.equal(r.status, 400, 'reserved username refused');
    r = await join_(srv, a.invite.code, 'Alice');
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const alice = r.data.token;
    assert.equal(r.data.user.role, 'member');
    assert.ok(!JSON.stringify(r.data).includes('hash'), 'no credential material in the response');
    const me = (await srv.call('/api/me', { token: alice })).data;
    assert.equal(me.user.memberUsername, 'alice');
    assert.ok(me.user.workspaceDir.startsWith(srv.hubDir));

    // Single use.
    r = await join_(srv, a.invite.code, 'mallory');
    assert.equal(r.status, 410);
    assert.equal(r.data.errorKind, 'invite_invalid');

    // Username taken.
    const b = await invite(srv, owner);
    assert.equal((await join_(srv, b.invite.code, 'ALICE')).status, 409);

    // Revoke.
    assert.equal((await srv.call(`/api/admin/invites/${b.invite.code}`, { method: 'DELETE', token: owner })).status, 200);
    assert.equal((await join_(srv, b.invite.code, 'bob')).status, 410);

    // Expiry.
    const c = await invite(srv, owner, { ttlHours: 1 });
    srv.handle.vault.getRegistry().invites.find((i) => i.code === c.invite.code).expiresAt = Date.now() - 1;
    assert.equal((await join_(srv, c.invite.code, 'carol')).status, 410);
    assert.equal((await srv.call('/api/auth/invite', { method: 'POST', json: { code: c.invite.code, check: true } })).status, 410);

    // Members can't manage invites or reach the owner's data.
    assert.equal((await srv.call('/api/admin/invites', { method: 'POST', token: alice, json: {} })).status, 403);
    assert.equal((await srv.call('/api/admin/overview', { token: alice })).status, 403);
  } finally {
    await srv.close();
  }
});

test('members sign in with username and password, can be disabled and deleted', async () => {
  const { srv, owner } = await setup();
  try {
    const inv = await invite(srv, owner, { note: 'Bea' });
    const joined = await join_(srv, inv.invite.code, 'bea', 'bea password 123');
    assert.equal(joined.status, 201);
    const uid = joined.data.user.id;
    const signIn = (password = 'bea password 123', username = 'bea') => srv.call('/api/auth', { method: 'POST', json: { username, password } });
    let r = await signIn();
    assert.equal(r.status, 200);
    let token = r.data.token;
    assert.equal(r.data.user.id, uid);
    assert.equal((await signIn('nope nope nope')).status, 401);
    assert.equal((await signIn('bea password 123', 'nobody')).status, 401);

    // Her own vault: an API key saved by her is hers only.
    await addOpenAI(srv, token);
    assert.equal((await srv.call('/api/connections', { token: owner })).data.connections.length, 0);
    const sid = (await srv.call('/api/sessions', { method: 'POST', token, json: { kind: 'chat' } })).data.session.id;
    assert.equal((await srv.call(`/api/sessions/${sid}`, { token: owner })).status, 404);

    // Password change signs other devices out.
    const other = (await signIn()).data.token;
    assert.equal((await srv.call('/api/account/password', { method: 'POST', token, json: { current: 'wrong wrong wrong', next: 'new password 456' } })).status, 403);
    assert.equal((await srv.call('/api/account/password', { method: 'POST', token, json: { current: 'bea password 123', next: 'new password 456' } })).status, 200);
    assert.equal((await srv.call('/api/me', { token: other })).status, 401);
    assert.equal((await srv.call('/api/me', { token })).status, 200);
    assert.equal((await signIn('new password 456')).status, 200);

    // Listed for the owner, with usage.
    const users = (await srv.call('/api/admin/overview', { token: owner })).data.users;
    const row = users.find((u) => u.id === uid);
    assert.equal(row.memberUsername, 'bea');
    assert.ok(row.storageBytes > 0);
    assert.equal(typeof row.todayTokens, 'number');
    assert.ok(!JSON.stringify(users).includes('"hash"'));

    // Hosted members can't be promoted or given a shell.
    assert.equal((await srv.call(`/api/admin/users/${uid}`, { method: 'PATCH', token: owner, json: { role: 'admin' } })).status, 403);
    assert.equal((await srv.call(`/api/admin/users/${uid}`, { method: 'PATCH', token: owner, json: { allowShell: true } })).status, 403);

    // Disable: sessions end, sign-in refused; enable again.
    assert.equal((await srv.call(`/api/admin/users/${uid}`, { method: 'PATCH', token: owner, json: { status: 'blocked' } })).status, 200);
    assert.equal((await srv.call('/api/me', { token })).status, 401);
    assert.equal((await signIn('new password 456')).status, 403);
    await srv.call(`/api/admin/users/${uid}`, { method: 'PATCH', token: owner, json: { status: 'active' } });
    token = (await signIn('new password 456')).data.token;
    assert.ok(token);

    // Delete: everything of hers goes.
    const up = await srv.call('/api/upload', { method: 'POST', token, headers: { 'X-Filename': 'n.txt' }, body: 'note' });
    assert.equal(up.status, 201);
    assert.ok(existsSync(up.data.path));
    assert.ok(existsSync(join(srv.hubDir, 'users', uid)));
    assert.equal((await srv.call(`/api/admin/users/local-admin`, { method: 'DELETE', token: owner })).status, 400, 'the owner cannot be deleted');
    assert.equal((await srv.call(`/api/admin/users/${uid}`, { method: 'DELETE', token: owner })).status, 200);
    assert.equal((await srv.call('/api/me', { token })).status, 401);
    assert.equal((await signIn('new password 456')).status, 401);
    await new Promise((r) => setTimeout(r, 600)); // past the coalesced history write
    for (const p of [join(srv.hubDir, 'users', uid), join(srv.hubDir, 'workspaces', uid), join(srv.hubDir, 'files', uid), up.data.path]) {
      assert.ok(!existsSync(p), `removed: ${p}`);
    }
    assert.ok(!readFileSync(join(srv.hubDir, 'member-credentials.json'), 'utf8').includes(uid));
    assert.ok(!(await srv.call('/api/admin/overview', { token: owner })).data.users.some((u) => u.id === uid));
  } finally {
    await srv.close();
  }
});

test('failed member sign-ins and invite guesses back off', async () => {
  const { srv, owner } = await setup();
  try {
    const inv = await invite(srv, owner);
    assert.equal((await join_(srv, inv.invite.code, 'dan', 'dan password 123')).status, 201);
    let last;
    for (let i = 0; i < 6; i++) last = await srv.call('/api/auth', { method: 'POST', json: { username: 'dan', password: `wrong guess ${i}` } });
    assert.equal(last.status, 429);
    assert.ok(Number(last.headers.get('retry-after')) > 0);
    // Invite guessing shares the per-address backoff.
    const guess = await srv.call('/api/auth/invite', { method: 'POST', json: { code: 'A'.repeat(32), username: 'eve', password: 'eve password 1' } });
    assert.equal(guess.status, 429);
  } finally {
    await srv.close();
  }
});

// ---------------------------------------------------------------- limits

test('limits: maximum members, configurable by the owner', async () => {
  const { srv, owner } = await setup();
  try {
    const lim = await srv.call('/api/admin/hosted', { method: 'PUT', token: owner, json: { limits: { maxMembers: 1 } } });
    assert.equal(lim.status, 200);
    assert.equal(lim.data.limits.maxMembers, 1);
    const a = await invite(srv, owner);
    const b = await invite(srv, owner);
    assert.equal((await join_(srv, a.invite.code, 'first')).status, 201);
    const second = await join_(srv, b.invite.code, 'second');
    assert.equal(second.status, 403);
    assert.equal(second.data.errorKind, 'limit');
    assert.equal((await srv.call('/api/admin/invites', { method: 'POST', token: owner, json: {} })).status, 403);
    // Saved for the next start; the environment default is still reported.
    const saved = JSON.parse(readFileSync(join(srv.hubDir, 'hosted-settings.json'), 'utf8'));
    assert.equal(saved.limits.maxMembers, 1);
    assert.equal((await srv.call('/api/admin/overview', { token: owner })).data.hosted.envLimits.maxMembers, hostedEnvLimits().maxMembers);
    assert.equal((await srv.call('/api/admin/hosted', { method: 'PUT', token: owner, json: { limits: { maxMembers: null } } })).data.limits.maxMembers, 20);
  } finally {
    await srv.close();
  }
});

test('limits: environment defaults', () => {
  assert.deepEqual(hostedEnvLimits({}), { dailyTokens: 2_000_000, maxRuns: 1, maxBodyKb: 1024, maxUploadMb: 10, quotaMb: 100, maxMembers: 20 });
  const e = hostedEnvLimits({ VIRELIA_HOSTED_DAILY_TOKENS: '500000', VIRELIA_HOSTED_MAX_RUNS: '0', VIRELIA_HOSTED_QUOTA_MB: 'x', VIRELIA_HOSTED_MAX_UPLOAD_MB: '999' });
  assert.equal(e.dailyTokens, 500_000);
  assert.equal(e.maxRuns, 1, 'clamped to at least one');
  assert.equal(e.quotaMb, 100, 'garbage falls back to the default');
  assert.equal(e.maxUploadMb, 25, 'clamped to the hard cap');
});

test('limits: storage quota refuses uploads, new chats and turns; upload and body size', async (t) => {
  mockOpenAI(t);
  const { srv, owner } = await setup();
  try {
    const inv = await invite(srv, owner);
    const j = await join_(srv, inv.invite.code, 'quota');
    const token = j.data.token;
    const uid = j.data.user.id;
    await addOpenAI(srv, token);
    const sid = (await srv.call('/api/sessions', { method: 'POST', token, json: { kind: 'chat', mode: 'auto' } })).data.session.id;
    await srv.call('/api/admin/hosted', { method: 'PUT', token: owner, json: { limits: { quotaMb: 1, maxUploadMb: 2, maxBodyKb: 16 } } });

    // Bigger than the upload limit: 413 before anything is written.
    const big = await srv.call('/api/upload', { method: 'POST', token, headers: { 'X-Filename': 'big.bin' }, body: Buffer.alloc(2 * 1048576 + 10) });
    assert.equal(big.status, 413);
    // Within the upload limit, over the quota: 507 quota.
    const over = await srv.call('/api/upload', { method: 'POST', token, headers: { 'X-Filename': 'q.bin' }, body: Buffer.alloc(1048576 + 10) });
    assert.equal(over.status, 507);
    assert.equal(over.data.errorKind, 'quota');
    assert.ok(!existsSync(join(srv.hubDir, 'files', uid, 'q.bin')));
    const ok = await srv.call('/api/upload', { method: 'POST', token, headers: { 'X-Filename': 'ok.bin' }, body: Buffer.alloc(600 * 1024) });
    assert.equal(ok.status, 201);
    // Now over quota (another 600 KB lands directly): no new chats or turns.
    mkdirSync(join(srv.hubDir, 'files', uid), { recursive: true });
    writeFileSync(join(srv.hubDir, 'files', uid, 'filler.bin'), Buffer.alloc(600 * 1024));
    await srv.call('/api/admin/hosted', { method: 'PUT', token: owner, json: { limits: { quotaMb: 1 } } }); // also clears the usage cache
    const ns = await srv.call('/api/sessions', { method: 'POST', token, json: { kind: 'chat' } });
    assert.equal(ns.status, 507);
    assert.equal(ns.data.errorKind, 'quota');
    const turn = await srv.call(`/api/sessions/${sid}/messages`, { method: 'POST', token, json: { text: 'hi' } });
    assert.equal(turn.status, 507);
    assert.match(turn.data.error, /storage/);
    // The owner's account is unaffected (its own quota).
    assert.equal((await srv.call('/api/sessions', { method: 'POST', token: owner, json: { kind: 'chat' } })).status, 201);
    // Request size: JSON bodies over maxBodyKb are refused.
    const huge = await srv.call('/api/orchestrator', { method: 'PUT', token: owner, json: { systemPrompt: 'x'.repeat(20 * 1024) } });
    assert.equal(huge.status, 413);
  } finally {
    await srv.close();
  }
});

test('limits: one running turn per account, and the daily token allowance', async (t) => {
  const mock = mockOpenAI(t, { usage: { prompt_tokens: 600, completion_tokens: 50 } });
  const { srv, owner } = await setup();
  try {
    const inv = await invite(srv, owner);
    const j = await join_(srv, inv.invite.code, 'busy');
    const token = j.data.token;
    await addOpenAI(srv, token);
    const s1 = (await srv.call('/api/sessions', { method: 'POST', token, json: { kind: 'chat', mode: 'auto' } })).data.session.id;
    const s2 = (await srv.call('/api/sessions', { method: 'POST', token, json: { kind: 'chat', mode: 'auto' } })).data.session.id;
    const first = await srv.call(`/api/sessions/${s1}/messages`, { method: 'POST', token, json: { text: 'please hold on', webSearch: 'off' } });
    assert.equal(first.status, 202);
    for (let i = 0; i < 100 && !mock.held.length; i++) await new Promise((r) => setTimeout(r, 20));
    const second = await srv.call(`/api/sessions/${s2}/messages`, { method: 'POST', token, json: { text: 'hi', webSearch: 'off' } });
    assert.equal(second.status, 429);
    assert.equal(second.data.errorKind, 'busy');
    // Another account is not held up by it.
    await addOpenAI(srv, owner);
    const os = (await srv.call('/api/sessions', { method: 'POST', token: owner, json: { kind: 'chat', mode: 'auto' } })).data.session.id;
    const ot = await srv.call(`/api/sessions/${os}/messages`, { method: 'POST', token: owner, json: { text: 'hi', webSearch: 'off' } });
    assert.equal(ot.status, 202);
    await waitDone(srv, owner, os, ot.data.assistantMsg.id);
    mock.release();
    await waitDone(srv, token, s1, first.data.assistantMsg.id);

    // Daily allowance: 650 tokens used by the turn above; a cap of 500 stops the next one.
    await srv.call('/api/admin/hosted', { method: 'PUT', token: owner, json: { limits: { dailyTokens: 500 } } });
    const capped = await srv.call(`/api/sessions/${s2}/messages`, { method: 'POST', token, json: { text: 'hi again', webSearch: 'off' } });
    assert.equal(capped.status, 409);
    assert.equal(capped.data.code, 'TOKEN_CAP');
    assert.match(capped.data.error, /daily allowance/);
    const me = (await srv.call('/api/me', { token })).data;
    assert.equal(me.hosted.limits.dailyTokens, 500);
    assert.ok(me.hosted.todayTokens >= 650);
  } finally {
    mock.release();
    await srv.close();
  }
});

test('a hosted server ignores Telegram and serves /healthz and the deep check', async () => {
  const botToken = '123456:HOSTED_IGNORES_THIS';
  let sent = 0;
  const { srv, owner } = await setup({ botToken, onNotifyTelegram: () => sent++ });
  try {
    assert.equal((await srv.call('/api/auth/mode')).data.telegramEnabled, false);
    const tg = await srv.call('/api/auth', { method: 'POST', json: { initData: 'user=%7B%22id%22%3A1%7D&hash=' + 'a'.repeat(64) } });
    assert.equal(tg.status, 401);
    const h = await srv.call('/healthz');
    assert.equal(h.data.ok, true);
    const deep = await srv.call('/healthz?deep=1', { token: owner });
    assert.equal(deep.status, 200, JSON.stringify(deep.data));
    assert.equal(deep.data.checks.dataDir.ok, true);
    assert.equal(sent, 0);
  } finally {
    await srv.close();
  }
});

test('usage files written for a deleted account are not recreated', async () => {
  const { srv, owner } = await setup();
  try {
    const inv = await invite(srv, owner);
    const j = await join_(srv, inv.invite.code, 'gone');
    const uid = j.data.user.id;
    appendFileSync(join(srv.hubDir, 'users', uid, 'usage.jsonl'), '');
    assert.equal((await srv.call(`/api/admin/users/${uid}`, { method: 'DELETE', token: owner })).status, 200);
    await new Promise((r) => setTimeout(r, 600));
    assert.ok(!existsSync(join(srv.hubDir, 'users', uid)));
  } finally {
    await srv.close();
  }
});
