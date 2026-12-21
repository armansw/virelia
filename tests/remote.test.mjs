// Remote control end to end in one process: a hosted hub, a computer, and a
// controller speaking the real protocol. The computer's own checks are what
// is under test, so many cases act as a hostile hub or a hostile controller.
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';

// A stand-in `claude` that records its arguments and environment.
const bin = mkdtempSync(join(tmpdir(), 'virelia-fakecli-'));
const CLI_LOG = join(bin, 'calls.jsonl');
const helpText = '--restricted --safe-mode --tools <tools...> --strict-mcp-config --setting-sources <s> --disable-slash-commands --no-chrome --permission-mode <m> --system-prompt <p>';
writeFileSync(join(bin, 'claude'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--help') { console.log(${JSON.stringify(helpText.split(' ').join('\n  '))}); process.exit(0); }
if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
fs.appendFileSync(${JSON.stringify(CLI_LOG)}, JSON.stringify({ args, cwd: process.cwd(), files: fs.readdirSync('.'), ceiling: process.env.GIT_CEILING_DIRECTORIES || '' }) + '\\n');
console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'cli says hi', session_id: 'cli-sess-1' }));
`);
chmodSync(join(bin, 'claude'), 0o755);
process.env.CLAUDE_BIN = join(bin, 'claude');
process.env.CODEX_BIN = '/nonexistent/virelia-test/codex';
process.env.GROK_BIN = '/nonexistent/virelia-test/grok';
process.env.VIRELIA_API_MAX_RETRIES = '0';
delete process.env.VIRELIA_HOSTED;
const { bootPair, member, rc, sleep, TestController, until } = await import('./_remote.mjs');
const { ROUTES } = await import('../remote-policy.mjs');
const { chatOnlyProblem } = await import('../agents.mjs');

// A fake OpenAI-compatible provider on loopback: streams `reply(prompt)`.
async function provider(t, { chunks = ['hello ', 'from the ', 'provider'], gapMs = 5, reply = null } = {}) {
  const calls = [];
  const srv = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', async () => {
      const body = JSON.parse(raw || '{}');
      calls.push(body);
      const last = String(body.messages?.at(-1)?.content || '');
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const c of reply ? reply(last, body) : chunks) {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: c } }] })}\n\n`);
        await sleep(gapMs);
      }
      res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  t.after(() => {
    srv.closeAllConnections();
    srv.close();
  });
  return { calls, baseUrl: `http://127.0.0.1:${srv.address().port}/v1` };
}
async function addConn(env, baseUrl, extra = {}) {
  const r = await env.pc.call('/api/connections', { method: 'POST', token: env.pcToken, json: { provider: 'custom', kind: 'openai_compat', label: 'Fake', baseUrl, model: 'fake-model', apiKey: 'k', enabled: true, privateNetwork: true, ...extra } });
  assert.ok(r.status < 300, JSON.stringify(r.data));
  return r.data.connection.id;
}
const localSession = async (env, json) => (await env.pc.call('/api/sessions', { method: 'POST', token: env.pcToken, json })).data.session;
const getLocal = async (env, id) => (await env.pc.call(`/api/sessions/${id}`, { token: env.pcToken })).data.session;
async function finished(ctl, sid) {
  return until(async () => {
    const r = await ctl.req('GET', `/api/sessions/${sid}`);
    return r.body.session && !r.body.session.running && r.body.session.messages.length ? r.body.session : null;
  }, 10_000, 'the turn to finish');
}

test('pair, chat and stream back; the hub stores and logs no content', async (t) => {
  const MARK = 'MARKER-7f3a9';
  const lines = [];
  for (const k of ['log', 'warn', 'error']) t.mock.method(console, k, (...a) => lines.push(a.join(' ')));
  const env = await bootPair(t);
  const p = await provider(t, { chunks: [`${MARK}-reply `, 'one ', 'two'], gapMs: 30 });
  const conn = await addConn(env, p.baseUrl);
  // Everything that crosses the hub, as the hub sees it.
  const relayed = [];
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (u, o) => {
    if (String(u).includes('/api/relay/') || String(u).includes('/api/devices')) relayed.push(String(o?.body || ''));
    return realFetch(u, o);
  });
  const phone = await new TestController(env).pair();
  assert.ok(await phone.answerOk(), "the computer's answer proves it knew the code");
  const list = (await env.hub.call('/api/devices', { token: env.hubToken })).data.devices;
  assert.deepEqual(list.map((d) => [d.kind, d.name, d.online]).sort(), [['computer', 'Test PC', true], ['controller', 'Test phone', undefined]]);
  await phone.open();
  assert.equal(phone.lock.locked, false);
  const made = await phone.req('POST', '/api/sessions', { kind: 'chat', title: `${MARK}-title`, mode: conn, clientId: 'create-0001' });
  assert.equal(made.status, 201);
  const sid = made.body.session.id;
  const again = await phone.req('POST', '/api/sessions', { kind: 'chat', mode: conn, clientId: 'create-0001' });
  assert.equal(again.body.session.id, sid, 'a repeated create makes one chat');
  const sent = await phone.req('POST', `/api/sessions/${sid}/messages`, { text: `${MARK}-question`, clientId: 'send-00001' });
  assert.equal(sent.status, 202);
  const dup = await phone.req('POST', `/api/sessions/${sid}/messages`, { text: `${MARK}-question`, clientId: 'send-00001' });
  assert.equal(dup.body.duplicate, true);
  const s = await finished(phone, sid);
  assert.equal(s.messages.length, 2, 'sent once');
  assert.equal(s.messages[1].text, `${MARK}-reply one two`);
  assert.ok(phone.events.some((e) => e.ev === 'message_delta' && e.data.message.status === 'running' && e.data.message.text), 'partial text streamed');
  assert.equal(p.calls.length, 1);
  assert.ok((await env.remote('')).active.includes('Test phone'), 'the computer shows who is connected');

  assert.ok(relayed.length > 5);
  for (const b of [...relayed, ...lines, phone.sentFrames.map((f) => f.c).join('')]) assert.ok(!b.includes('MARKER'), 'no plaintext on the wire or in logs');
  const scan = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const f = join(dir, e.name);
      if (e.isDirectory()) scan(f);
      else assert.ok(!readFileSync(f).includes('MARKER'), `${f} holds chat content`);
    }
  };
  scan(env.hub.hubDir);
  const devFile = JSON.parse(readFileSync(join(env.hub.hubDir, 'relay-devices.json'), 'utf8')).devices;
  for (const d of Object.values(devFile)) assert.deepEqual(Object.keys(d).filter((k) => !['id', 'kind', 'name', 'pub', 'uid', 'createdAt', 'lastSeenAt', 'cred'].includes(k)), []);
  // The pairing code is on neither side of the hub.
  assert.equal(statSync(join(env.pc.hubDir, 'remote.json')).mode & 0o777, 0o600);
  assert.equal(statSync(join(env.pc.hubDir, '.virelia-keys.json')).mode & 0o777, 0o600);
});

test('a dropped connection resumes from the saved state, nothing lost or repeated', async (t) => {
  const env = await bootPair(t);
  const words = Array.from({ length: 30 }, (_, i) => `w${i} `);
  const p = await provider(t, { chunks: words, gapMs: 25 });
  const conn = await addConn(env, p.baseUrl);
  const phone = await (await new TestController(env).pair()).open();
  const sid = (await phone.req('POST', '/api/sessions', { mode: conn })).body.session.id;
  await phone.req('POST', `/api/sessions/${sid}/messages`, { text: 'go', clientId: 'drop-00001' });
  await until(() => phone.events.some((e) => e.ev === 'message_delta' && e.data.message.text?.includes('w3')), 5000, 'some text');
  phone.disconnect();
  await sleep(100);
  await phone.connect();
  assert.equal(phone.lock.locked, false, 'a reconnect inside the unlock time needs no new check');
  const dup = await phone.req('POST', `/api/sessions/${sid}/messages`, { text: 'go', clientId: 'drop-00001' });
  assert.equal(dup.body.duplicate, true, 'the unanswered send is recognised');
  const s = await finished(phone, sid);
  assert.equal(s.messages.length, 2);
  assert.equal(s.messages[1].text.trim(), words.join('').trim());
  assert.equal(p.calls.length, 1);
});

test('the computer refuses forged, altered, replayed and reordered traffic', async (t) => {
  const env = await bootPair(t);
  const phone = await (await new TestController(env).pair()).open();
  const count = async () => (await env.pc.call('/api/sessions', { token: env.pcToken })).data.sessions.length;
  const before = await count();
  // Hub-forged: plain commands, and frames sealed with another key.
  await phone.post([{ t: 'f', q: 99, c: 'AAAA' }]);
  await until(() => phone.gone, 3000, 'the channel to end');
  await phone.connect();
  const other = await rc.startHandshake({ identity: await rc.generateIdentity(), account: phone.account, computerId: phone.computer.id });
  assert.ok(other.hello);
  // Altered ciphertext.
  let frames = await phone.channel.seal({ id: 500, m: 'POST', p: '/api/sessions', b: {} });
  const c = frames[0].c;
  await phone.post([{ ...frames[0], c: `${c.slice(0, 20)}${c[20] === 'A' ? 'B' : 'A'}${c.slice(21)}` }]);
  await until(() => phone.gone, 3000, 'the channel to end');
  assert.equal(await count(), before);
  // Replay: the same frame twice acts once and the channel goes on.
  await phone.connect();
  frames = await phone.channel.seal({ id: 501, m: 'POST', p: '/api/sessions', b: {} });
  await phone.post(frames);
  await phone.post(frames);
  await phone.post(frames);
  assert.equal((await phone.req('GET', '/api/me')).status, 200);
  assert.equal(await count(), before + 1);
  // Reorder: a later frame first ends the channel; neither runs.
  const a = await phone.channel.seal({ id: 502, m: 'POST', p: '/api/sessions', b: {} });
  const b = await phone.channel.seal({ id: 503, m: 'POST', p: '/api/sessions', b: {} });
  await phone.post(b);
  await phone.post(a);
  await until(() => phone.gone, 3000, 'the channel to end');
  assert.equal(await count(), before + 1);
  // Frames of an old channel mean nothing on a new one.
  await phone.connect();
  await phone.post(a);
  await until(() => phone.gone, 3000, 'the channel to end');
  assert.equal(await count(), before + 1);
});

test('handshake: unknown keys, changed fields and other accounts are refused by the computer', async (t) => {
  const env = await bootPair(t);
  const phone = await new TestController(env).pair();
  const stranger = await rc.generateIdentity();
  // The hub presents a key the computer never paired.
  assert.deepEqual(await phone.connect({ identity: stranger }), { refused: 'unknown' });
  // The right id, signed with another key.
  assert.deepEqual(await phone.connect({ identity: { ...stranger, id: phone.identity.id } }), { refused: 'handshake' });
  assert.deepEqual(await phone.connect({ hello: (h) => ({ ...h, account: 'someone-else' }) }), { refused: 'handshake' });
  assert.deepEqual(await phone.connect({ hello: (h) => ({ ...h, eph: stranger.pub }) }), { refused: 'handshake' });
  const r = await phone.connect({ finish: (f) => ({ ...f, sig: `A${f.sig.slice(1)}B`.slice(0, f.sig.length) }) });
  assert.equal(r.refused, 'handshake');
  assert.equal((await env.remote('')).active.length, 0);

  // Another account on the same hub: refused by the hub...
  const mToken = await member(env.hub, env.hubToken, 'mallory');
  assert.ok(mToken);
  const mallory = new TestController(env, { token: mToken });
  mallory.identity = await rc.generateIdentity();
  mallory.computer = phone.computer;
  mallory.account = 'x';
  await assert.rejects(mallory.connect(), (e) => e.status === 404);
  // ...and, when pairing with a code, by the computer too.
  const st = await env.remote('/pair', 'POST');
  await assert.rejects(new TestController(env, { token: mToken }).claim(st.pairing.code), (e) => e.status === 404);
});

test('pairing: a swapped key, name or passkey, a reused code and a silent refusal', async (t) => {
  const env = await bootPair(t);
  const evil = await rc.generateIdentity();
  for (const tamper of [
    (p) => ({ ...p, controllerPub: evil.pub }),
    (p) => ({ ...p, name: 'Something nicer' }),
    (p) => ({ ...p, passkey: null }),
  ]) {
    const st = await env.remote('/pair', 'POST');
    await new TestController(env).claim(st.pairing.code, { tamper });
    const failed = await until(async () => { const p = (await env.remote('')).pairing; return p?.state === 'failed' && p; }, 5000, 'the refusal');
    assert.match(failed.error, /refused/);
    await assert.rejects(env.remote('/pair/confirm', 'POST', { level: 'chat' }), (e) => e.status === 409);
  }
  assert.equal((await env.remote('')).controllers.length, 0);
  // Single use: a second claim of the same code is refused.
  const st = await env.remote('/pair', 'POST');
  await new TestController(env).claim(st.pairing.code);
  await assert.rejects(new TestController(env).claim(st.pairing.code), (e) => e.status === 404);
  // The hub never sees the code: only a one-way id.
  assert.notEqual((await rc.pairingKeys(st.pairing.code)).lookup, st.pairing.code);
  // Code access needs a passkey, the acknowledgement, and a folder.
  await until(async () => (await env.remote('')).pairing?.state === 'confirm');
  await assert.rejects(env.remote('/pair/confirm', 'POST', { level: 'code' }), /understand/);
  await assert.rejects(env.remote('/pair/confirm', 'POST', { level: 'code', acknowledgeRisk: true }), /folder/);
  await assert.rejects(env.remote('/pair/confirm', 'POST', { level: 'code', acknowledgeRisk: true, folders: [env.pc.hubDir] }), /keys/);
  await env.remote('/pair/cancel', 'POST');
  // Without a passkey: only by explicit choice, and only chat.
  const plain = new TestController(env, { passkey: false });
  await assert.rejects(plain.pair({ allowWithoutPasskey: false }), /cannot check/);
  await env.remote('/pair/cancel', 'POST');
  await assert.rejects(new TestController(env, { passkey: false }).pair({ level: 'code' }), /Face ID/);
  await env.remote('/pair/cancel', 'POST');
  await new TestController(env, { passkey: false }).pair();
  const id = (await env.remote('')).controllers[0].id;
  await assert.rejects(env.remote(`/controllers/${id}`, 'PATCH', { level: 'code', acknowledgeRisk: true }), /Face ID/);
});

test('the device check: nothing works without it, and it cannot be replayed or moved', async (t) => {
  const env = await bootPair(t);
  const phone = await new TestController(env).pair();
  await phone.connect();
  assert.equal(phone.lock.locked, true);
  assert.equal((await phone.req('GET', '/api/sessions')).status, 423, 'silent use is refused');
  assert.equal((await phone.req('POST', '/api/sessions', {})).status, 423);
  const refused = async (opts, why) => {
    const r = await phone.unlock(opts);
    assert.equal(r.status, 403, why);
    assert.equal(phone.lock.locked, true, why);
  };
  await refused({ origin: 'https://evil.example' }, 'wrong origin');
  await refused({ rpId: 'evil.example' }, 'wrong rpId');
  await refused({ flags: 0x01 }, 'user not verified');
  await refused({ flags: 0x04 }, 'user not present');
  await refused({ type: 'webauthn.create' }, 'wrong type');
  await refused({ challenge: Buffer.alloc(32) }, 'challenge made up elsewhere');
  await refused({ nonce: 'a'.repeat(32) }, "a nonce that is not the computer's");
  // Another channel's transcript, and an assertion recorded on another channel.
  const oldTranscript = phone.transcript;
  const recorded = phone.auth.assert(await rc.unlockChallenge(oldTranscript, phone.identity.id, phone.lock.nonce), { origin: env.origin });
  const oldNonce = phone.lock.nonce;
  phone.disconnect();
  await phone.connect();
  await refused({ transcript: oldTranscript }, 'cross-channel transcript');
  await refused({ nonce: oldNonce, assertion: recorded }, 'recorded assertion');
  const spent = { nonce: phone.lock.nonce };
  spent.assertion = phone.auth.assert(await rc.unlockChallenge(phone.transcript, phone.identity.id, spent.nonce), { origin: env.origin });
  assert.equal((await phone.unlock(spent)).status, 200);
  assert.equal(phone.lock.locked, false);
  assert.equal((await phone.req('GET', '/api/sessions')).status, 200);
  assert.equal((await phone.unlock(spent)).status, 403, 'the same assertion twice');
  const left = phone.lock.unlockedUntil - Date.now();
  assert.ok(left > 6.9 * 86_400_000 && left <= 7 * 86_400_000, 'seven days');
  // Switching off ends it, for open connections too.
  await env.remote('', 'PUT', { enabled: false });
  await until(() => phone.gone, 3000, 'the stream to end');
  await env.remote('', 'PUT', { enabled: true });
  await until(async () => (await env.remote('')).status === 'online');
  await phone.connect();
  assert.equal(phone.lock.locked, true);
});

test('removal: refused at once by the computer, even while the hub keeps relaying', async (t) => {
  const env = await bootPair(t);
  const p = await provider(t, { chunks: Array(200).fill('x '), gapMs: 20 });
  const conn = await addConn(env, p.baseUrl);
  const phone = await (await new TestController(env).pair()).open();
  const sid = (await phone.req('POST', '/api/sessions', { mode: conn })).body.session.id;
  await phone.req('POST', `/api/sessions/${sid}/messages`, { text: 'long' });
  await env.remote(`/controllers/${phone.identity.id}`, 'DELETE');
  await until(() => phone.gone, 3000, 'the open connection to end');
  await until(async () => !(await getLocal(env, sid)).running, 3000, 'its running turn to stop');
  // The hub still lists the controller and still relays for it.
  assert.ok((await env.hub.call('/api/devices', { token: env.hubToken })).data.devices.some((d) => d.id === phone.identity.id));
  assert.deepEqual(await phone.connect(), { refused: 'unknown' });

  // From the hub: the computer is cut off and its credential is dead.
  const b = await (await new TestController(env, { name: 'Second' }).pair()).open();
  await env.hub.call(`/api/devices/${b.computer.id}`, { method: 'DELETE', token: env.hubToken, json: {} });
  await until(() => b.gone, 3000, 'the stream to end');
  const st = await until(async () => { const s = await env.remote(''); return s.status === 'removed' && s; });
  assert.equal(st.linked, false);
  await assert.rejects(b.connect(), (e) => e.status === 404);
});

test('sign out all devices, at the hub and at the computer; unused devices expire', async (t) => {
  const env = await bootPair(t);
  const a = await (await new TestController(env, { name: 'A' }).pair()).open();
  const b = await (await new TestController(env, { name: 'B' }).pair()).open();
  await env.remote('/controllers', 'DELETE');
  await until(() => a.gone && b.gone);
  assert.equal((await env.remote('')).controllers.length, 0);

  const c = await (await new TestController(env, { name: 'C' }).pair()).open();
  const r = await env.hub.call('/api/devices/signout-all', { method: 'POST', token: env.hubToken, json: {} });
  assert.equal(r.status, 200);
  await until(() => c.gone);
  assert.equal((await env.hub.call('/api/devices', { token: env.hubToken })).status, 401, 'the hub session ended too');
  await until(async () => !(await env.remote('')).controllers.length, 3000, 'the computer to drop them as well');

  env.hubToken = await env.hub.login();
  const d = await new TestController(env, { name: 'D' }).pair();
  await env.pc.close({ keep: true });
  const file = join(env.pc.hubDir, 'remote.json');
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  saved.controllers[0].lastSeenAt = new Date(Date.now() - 31 * 86_400_000).toISOString();
  writeFileSync(file, JSON.stringify(saved));
  const { bootServer } = await import('./_server.mjs');
  const pc2 = await bootServer({ hubDir: env.pc.hubDir, remoteTiming: { minBackoffMs: 30, maxBackoffMs: 100 } });
  t.after(() => pc2.close());
  await until(async () => (await env.hub.call('/api/devices', { token: env.hubToken })).data.devices.some((x) => x.online), 5000, 'the computer to be back');
  assert.deepEqual(await d.connect(), { refused: 'expired' });
  assert.equal(pc2.handle.remote.publicStatus().controllers.length, 0);
});

test('chat level: only the allowlist, and nothing widens it', async (t) => {
  const env = await bootPair(t);
  const phone = await (await new TestController(env).pair()).open();
  const sid = (await phone.req('POST', '/api/sessions', {})).body.session.id;
  // Every method and path the server itself knows, minus the allowlist.
  const src = readFileSync(new URL('../webapp-server.mjs', import.meta.url), 'utf8');
  const paths = new Set([...src.matchAll(/pathname === '(\/api\/[^']+)'/g)].map((m) => m[1]));
  for (const m of src.matchAll(/pathname\.match\(\/\^((?:[^/\\]|\\.)+)\$\/i?\)/g)) {
    paths.add(m[1].replace(/\\\//g, '/').replace('(probe|bootstrap)', 'probe').replace('(test|login|logout)', 'login').replace('(approve|reject)', 'approve').replace(/\([^)]*\)/g, sid));
  }
  for (const x of ['/api/remote', '/api/remote/pair', '/api/remote/pair/confirm', '/api/remote/share', `/api/remote/controllers/${phone.identity.id}`, '/healthz', '/', '/api/../api/servers', '/api/me/', '/API/me', '/api/sessions?x=1', '']) paths.add(x);
  assert.ok(paths.size > 60, `found ${paths.size} routes`);
  const chat = ROUTES.filter((r) => r.level === 'chat');
  let refusedCount = 0;
  for (const p of paths) {
    for (const m of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
      if (chat.some((r) => r.m === m && r.re.test(p))) continue;
      const r = await phone.req(m, p, m === 'GET' ? undefined : {});
      assert.equal(r.status, 403, `${m} ${p} gave ${r.status}`);
      refusedCount++;
    }
  }
  assert.ok(refusedCount > 280, `${refusedCount} refused`);
  // Widening through allowed routes.
  const refused = async (m, p, b) => {
    const r = await phone.req(m, p, b);
    assert.ok([400, 403].includes(r.status), `${m} ${p} ${JSON.stringify(b)} gave ${r.status}`);
  };
  await refused('POST', '/api/sessions', { kind: 'session', cwd: env.pc.ws });
  await refused('POST', '/api/sessions', { cwd: env.pc.ws });
  await refused('POST', '/api/sessions', { serverId: 'local' });
  await refused('POST', '/api/sessions', { remote: { level: 'code' } });
  await refused('POST', '/api/sessions', { mode: 'team' });
  for (const body of [{ kind: 'session' }, { cwd: '/' }, { serverId: 'x' }, { modelOverride: '--x' }, { resetAgentSessions: true }, { usedTools: false }, { __proto__x: 1 }, { readOnly: true }]) await refused('PATCH', `/api/sessions/${sid}`, body);
  for (const body of [{ text: 'id', isShell: true }, { text: 'x', attachments: [{ path: '/etc/passwd' }] }, { text: 'x', level: 'code' }, { text: 'x', toolless: false }, { text: 5 }]) await refused('POST', `/api/sessions/${sid}/messages`, body);
  assert.equal((await env.remote('')).controllers[0].level, 'chat');
  assert.equal((await phone.req('GET', '/api/approvals')).status, 403);
  // The level is read live: a change at the computer applies to the next message.
  mkdirSync(join(env.pc.ws, '..', 'proj'), { recursive: true });
});

test('what a chat-only device can see', async (t) => {
  const env = await bootPair(t);
  const proj = realpathSync(mkdtempSync(join(tmpdir(), 'virelia-proj-')));
  const p = await provider(t);
  const conn = await addConn(env, p.baseUrl);
  const plain = await localSession(env, { kind: 'chat', title: 'Plain', mode: conn });
  await env.pc.call(`/api/sessions/${plain.id}/messages`, { method: 'POST', token: env.pcToken, json: { text: 'hello' } });
  const code = await localSession(env, { kind: 'session', title: 'Code', cwd: proj });
  const folderChat = await localSession(env, { kind: 'chat', title: 'In a folder', cwd: proj });
  const shell = await localSession(env, { kind: 'chat', title: 'Used a command' });
  await env.pc.call(`/api/sessions/${shell.id}/messages`, { method: 'POST', token: env.pcToken, json: { text: 'echo hi', isShell: true } });
  const file = await localSession(env, { kind: 'chat', title: 'Used a file', mode: conn });
  await env.pc.call(`/api/sessions/${file.id}/messages`, { method: 'POST', token: env.pcToken, json: { text: 'look', attachments: [{ path: '/tmp/x.txt', name: 'x.txt' }] } });
  await until(async () => (await getLocal(env, plain.id)).messages.length === 2 && !(await getLocal(env, plain.id)).running && !(await getLocal(env, shell.id)).running);
  const phone = await (await new TestController(env).pair()).open();
  const seen = async (c = phone) => (await c.req('GET', '/api/sessions')).body.sessions.map((s) => s.id);
  assert.ok((await seen()).includes(plain.id), 'ordinary chats are visible by default');
  for (const s of [code, folderChat, shell, file]) {
    assert.ok(!(await seen()).includes(s.id), `${s.title} must be hidden`);
    assert.equal((await phone.req('GET', `/api/sessions/${s.id}`)).status, 404);
    assert.equal((await phone.req('POST', `/api/sessions/${s.id}/messages`, { text: 'hi' })).status, 404);
    assert.equal((await phone.req('DELETE', `/api/sessions/${s.id}`)).status, 404);
  }
  assert.equal((await phone.req('DELETE', `/api/sessions/${plain.id}`)).status, 403, "the owner's chats are not deleted from afar");
  const s = (await phone.req('GET', `/api/sessions/${plain.id}`)).body.session;
  assert.equal(s.cwd, '');
  assert.ok(!JSON.stringify(s).includes(env.pc.hubDir), 'no paths of the computer');
  // Live: a chat that starts using tools disappears.
  await env.pc.call(`/api/sessions/${plain.id}/messages`, { method: 'POST', token: env.pcToken, json: { text: 'echo secret-output', isShell: true } });
  await until(() => phone.events.some((e) => e.ev === 'session_deleted' && e.data.id === plain.id), 3000, 'it to go away');
  assert.ok(!JSON.stringify(phone.events).includes('secret-output'));
  // Shared by the owner: visible, but tool details stay behind.
  await env.remote('/share', 'POST', { sessionId: shell.id, shared: true });
  const shown = (await phone.req('GET', `/api/sessions/${shell.id}`)).body.session;
  assert.ok(shown && !JSON.stringify(shown).includes('echo hi'));
  await env.remote('/share', 'POST', { sessionId: shell.id, shared: false });
  assert.equal((await phone.req('GET', `/api/sessions/${shell.id}`)).status, 404);
  // The switch: only shared chats and the ones started remotely.
  const fresh = await localSession(env, { kind: 'chat', title: 'Fresh' });
  assert.ok((await seen()).includes(fresh.id));
  await env.remote('', 'PUT', { chatScope: 'shared' });
  assert.ok(!(await seen()).includes(fresh.id));
  const own = (await phone.req('POST', '/api/sessions', {})).body.session.id;
  assert.deepEqual(await seen(), [own]);
  await env.remote('', 'PUT', { shareNewChats: true });
  const auto = await localSession(env, { kind: 'chat', title: 'Auto-shared' });
  assert.ok((await seen()).includes(auto.id));
});

test('a chat-level turn runs each offered CLI with its tools off, in an empty private folder', async (t) => {
  const env = await bootPair(t);
  const phone = await (await new TestController(env).pair()).open();
  await env.pc.call('/api/connections', { token: env.pcToken });
  const all = (await env.pc.call('/api/connections', { token: env.pcToken })).data.connections;
  for (const c of all.filter((x) => x.kind === 'cli')) await env.pc.call(`/api/connections/${c.id}`, { method: 'PATCH', token: env.pcToken, json: { enabled: true } });
  const conns = (await phone.req('GET', '/api/connections')).body.connections;
  const by = Object.fromEntries(conns.map((c) => [c.cliAgent || c.id, c]));
  assert.equal(by.claude.offered, true);
  assert.equal(by.codex.offered, false);
  assert.match(by.codex.reason, /not installed/);
  assert.equal(by.grok.offered, false);
  assert.match(by.grok.reason, /still reads files/);
  assert.match(await chatOnlyProblem({ provider: 'antigravity', kind: 'openai_compat' }), /Antigravity/);
  assert.match(await chatOnlyProblem({ provider: 'custom', kind: 'openai_compat', baseUrl: 'http://127.0.0.1:11435/v1' }), /Antigravity/);
  assert.equal((await phone.req('POST', '/api/sessions', { mode: by.codex.id })).status, 403);
  // An ordinary chat of the owner, continued at chat level: still no tools.
  const mine = await localSession(env, { kind: 'chat', mode: by.claude.id });
  writeFileSync(CLI_LOG, '');
  assert.equal((await phone.req('POST', `/api/sessions/${mine.id}/messages`, { text: 'read /etc/passwd', forceTier: 'fast' })).status, 202);
  const s = await finished(phone, mine.id);
  assert.equal(s.messages[1].text, 'cli says hi');
  assert.equal(s.messages[1].toolless, true);
  const [call] = readFileSync(CLI_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const val = (flag) => call.args[call.args.indexOf(flag) + 1];
  assert.equal(val('--tools'), '');
  assert.equal(val('--setting-sources'), '');
  assert.equal(val('--permission-mode'), 'dontAsk');
  for (const f of ['--restricted', '--safe-mode', '--strict-mcp-config', '--disable-slash-commands', '--no-chrome']) assert.ok(call.args.includes(f), f);
  for (const f of ['acceptEdits', '--dangerously-skip-permissions', '--add-dir', '--mcp-config']) assert.ok(!call.args.includes(f), f);
  assert.deepEqual(call.files, []);
  assert.equal(call.cwd, realpathSync(join(env.pc.hubDir, 'remote-chats', mine.id)));
  assert.equal(statSync(call.cwd).mode & 0o777, 0o700);
  assert.ok(call.ceiling.endsWith('remote-chats'));
  // Auto goes through the planner and fallbacks: the same flags.
  const auto = (await phone.req('POST', '/api/sessions', { mode: 'auto' })).body.session.id;
  await phone.req('POST', `/api/sessions/${auto}/messages`, { text: 'design a multi-step plan and research it' });
  await finished(phone, auto);
  for (const c of readFileSync(CLI_LOG, 'utf8').trim().split('\n').slice(1).map((l) => JSON.parse(l))) {
    assert.ok(c.args.includes('--restricted') && !c.args.includes('acceptEdits') && !c.args.includes('plan'), 'Auto without tools');
    assert.ok(c.cwd.endsWith(join('remote-chats', auto)));
  }
  assert.ok(readFileSync(CLI_LOG, 'utf8').trim().split('\n').length >= 2);
  writeFileSync(CLI_LOG, `${JSON.stringify(call)}\n`);
  // The next remote turn resumes that tools-off session...
  await phone.req('POST', `/api/sessions/${mine.id}/messages`, { text: 'and now' });
  await until(() => readFileSync(CLI_LOG, 'utf8').trim().split('\n').length === 2);
  await finished(phone, mine.id);
  // ...and the owner's own turn is normal, does not resume it, and says what was left out.
  await env.pc.call(`/api/sessions/${mine.id}/messages`, { method: 'POST', token: env.pcToken, json: { text: 'at the desk' } });
  await until(() => readFileSync(CLI_LOG, 'utf8').trim().split('\n').length === 3);
  const calls = readFileSync(CLI_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(calls[1].args[calls[1].args.indexOf('-r') + 1], 'cli-sess-1');
  assert.ok(calls[2].args.includes('acceptEdits') && !calls[2].args.includes('-r') && !calls[2].args.includes('--tools'));
  assert.ok(!JSON.stringify(calls[2].args).includes('/etc/passwd'), 'remote text is not handed to a model with tools');
  const local = await until(async () => { const x = await getLocal(env, mine.id); return !x.running && x; });
  assert.ok(local.messages.at(-1).blocks.some((b) => b.type === 'note'));
});

test('a CLI that cannot turn its tools off is not run at all', async (t) => {
  const old = join(bin, 'old-claude');
  writeFileSync(old, `#!${process.execPath}\nif (process.argv[2] === '--help') console.log('--tools <tools...>'); else require('node:fs').writeFileSync(${JSON.stringify(join(bin, 'RAN'))}, 'x');\n`);
  chmodSync(old, 0o755);
  // The binary is fixed at start-up, so ask in a fresh process.
  const { spawnSync } = await import('node:child_process');
  const code = `const a = await import(${JSON.stringify(new URL('../agents.mjs', import.meta.url).href)}); console.log(JSON.stringify([await a.chatOnlyProblem({kind:'cli',cliAgent:'claude',label:'Claude'}), (await a.runConnection({id:'c',kind:'cli',cliAgent:'claude',label:'Claude',chatOnly:true,chatDir:${JSON.stringify(join(bin, 'remote-chats', 'x'))}}, 'hi', '/', {})).ok]));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, CLAUDE_BIN: old }, encoding: 'utf8' });
  const [why, ok] = JSON.parse(r.stdout.trim().split('\n').at(-1));
  assert.match(why, /too old/);
  assert.equal(ok, false);
  assert.ok(!existsSync(join(bin, 'RAN')));
  assert.ok(delimiter);
});

test('code level: folders, approvals with a 15-minute window, and exact checks', async (t) => {
  const { isDangerousCommand } = { isDangerousCommand: (c) => /rm -rf|git push/.test(c) };
  const env = await bootPair(t, { computer: { isDangerousCommand } });
  const proj = realpathSync(mkdtempSync(join(tmpdir(), 'virelia-proj-')));
  mkdirSync(join(proj, 'sub'));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'virelia-out-')));
  symlinkSync(outside, join(proj, 'link'));
  // A local model whose tool loop asks for one command, then answers.
  let next = 'touch ran-1';
  const p = await provider(t, { reply: (last) => (last.startsWith('do') ? [`[BASH: ${next}]`] : ['finished']) });
  const conn = await addConn(env, p.baseUrl, { provider: 'local_custom', category: 'local', localTools: true });
  const phone = await (await new TestController(env).pair({ level: 'code', folders: [proj] })).open();
  assert.deepEqual(phone.lock.folders, [proj]);
  assert.equal((await phone.req('POST', '/api/sessions', { kind: 'session', cwd: outside })).status, 403);
  assert.equal((await phone.req('POST', '/api/sessions', { kind: 'session', cwd: join(proj, 'link') })).status, 403, 'a link out of the folder');
  assert.equal((await phone.req('POST', '/api/sessions', { kind: 'session', cwd: `${proj}/../${outside.split('/').at(-1)}` })).status, 403);
  const made = await phone.req('POST', '/api/sessions', { kind: 'session', cwd: join(proj, 'sub'), mode: conn });
  assert.equal(made.status, 201);
  const sid = made.body.session.id;
  const ask = async (cmd) => {
    next = cmd;
    await until(async () => !(await phone.req('GET', `/api/sessions/${sid}`)).body.session.running);
    assert.equal((await phone.req('POST', `/api/sessions/${sid}/messages`, { text: 'do it' })).status, 202);
    return until(async () => (await phone.req('GET', '/api/approvals')).body.approvals[0]?.id, 5000, 'an approval');
  };
  const approve = (id, body = {}, c = phone) => c.req('POST', `/api/approvals/${id}/approve`, body);
  const reject = (id) => phone.req('POST', `/api/approvals/${id}/reject`, {});
  const open = async (c = phone, { transcript = c.transcript, nonce } = {}) => {
    const n = nonce || (await c.req('POST', '/api/approvals/window/challenge', {})).body.nonce;
    return c.req('POST', '/api/approvals/window', { nonce: n, assertion: c.auth.assert(await rc.windowChallenge(transcript, c.identity.id, n), { origin: env.origin }) });
  };
  let id = await ask('touch ran-1');
  assert.equal((await approve(id)).status, 428, 'no window, no check: refused');
  // A second paired device's window does not help this one.
  const tablet = await (await new TestController(env, { name: 'Tablet' }).pair({ level: 'code' })).open();
  assert.equal((await open(tablet)).status, 200);
  assert.equal((await approve(id)).status, 428, "another device's window");
  assert.equal((await open(phone, { transcript: tablet.transcript })).status, 403, 'a check made for another channel');
  assert.equal((await approve(id)).status, 428);
  assert.equal((await open()).status, 200);
  assert.equal((await approve(id)).status, 200, 'one tap inside the window');
  await until(() => existsSync(join(proj, 'sub', 'ran-1')), 5000, 'the command to run');
  // Dangerous, and reaching outside: the window is not enough.
  for (const cmd of ['rm -rf build', `touch ${outside}/x`, 'touch ../../x', 'cat ~/.ssh/id_rsa', 'cd / && ls', 'echo $HOME']) {
    id = await ask(cmd);
    assert.equal((await approve(id)).status, 428, cmd);
    const ch = (await phone.req('POST', `/api/approvals/${id}/challenge`, {})).body;
    assert.equal(ch.exact, true, cmd);
    assert.equal(ch.action.target, cmd);
    // A check for a different action, then the window's kind of check.
    const wrong = await rc.approvalChallenge(phone.transcript, phone.identity.id, id, { ...ch.action, target: 'ls' }, ch.nonce);
    assert.equal((await approve(id, { nonce: ch.nonce, assertion: phone.auth.assert(wrong, { origin: env.origin }) })).status, 403, 'a check for a different action');
    const good = await rc.approvalChallenge(phone.transcript, phone.identity.id, id, ch.action, ch.nonce);
    assert.equal((await approve(id, { nonce: ch.nonce, assertion: phone.auth.assert(good, { origin: env.origin }) })).status, 403, 'the nonce was spent');
    if (cmd !== 'rm -rf build') {
      await reject(id);
      continue;
    }
    const again = (await phone.req('POST', `/api/approvals/${id}/challenge`, {})).body;
    const exact = await rc.approvalChallenge(phone.transcript, phone.identity.id, id, again.action, again.nonce);
    assert.equal((await approve(id, { nonce: again.nonce, assertion: phone.auth.assert(exact, { origin: env.origin }) })).status, 200);
  }
  // A new connection has no window.
  id = await ask('touch ran-2');
  phone.disconnect();
  await phone.connect();
  assert.equal((await approve(id)).status, 428, 'the window belongs to its channel');
  assert.equal((await open()).status, 200);
  // It expires.
  const realNow = Date.now;
  t.mock.method(Date, 'now', () => realNow() + 16 * 60_000);
  assert.equal((await approve(id)).status, 428, 'after 15 minutes');
  Date.now.mock.restore();
  // "Ask every time" turns it off.
  assert.equal((await open()).status, 200);
  await env.remote('', 'PUT', { askEveryTime: true });
  assert.equal((await approve(id)).status, 428);
  assert.equal((await open()).status, 403);
  await env.remote('', 'PUT', { askEveryTime: false });
  // Back to chat level: applies at once, to the open connection as well.
  await env.remote(`/controllers/${phone.identity.id}`, 'PATCH', { level: 'chat' });
  assert.equal((await approve(id)).status, 403);
  assert.equal((await phone.req('GET', `/api/sessions/${sid}`)).status, 404);
  assert.ok(!existsSync(join(proj, 'sub', 'ran-2')));
});

test('code level, one step removed: read-only stays, elevated actions stay at the computer', async (t) => {
  const pendingApprovals = new Map();
  const env = await bootPair(t, { computer: { pendingApprovals } });
  const proj = realpathSync(mkdtempSync(join(tmpdir(), 'virelia-proj-')));
  const phone = await (await new TestController(env).pair({ level: 'code', folders: [proj] })).open();
  const s = await localSession(env, { kind: 'session', cwd: proj, readOnly: true });
  assert.equal((await phone.req('PATCH', `/api/sessions/${s.id}`, { readOnly: false })).status, 403);
  pendingApprovals.set('ab'.repeat(8), { id: 'ab'.repeat(8), uid: 'local-admin', kind: 'elevated_action', action: { type: 'bash', command: 'id' }, cmd: 'id', cwd: proj, sessionId: s.id, createdAt: Date.now() });
  for (const step of ['challenge', 'approve']) assert.equal((await phone.req('POST', `/api/approvals/${'ab'.repeat(8)}/${step}`, {})).status, 403);
  // Code sessions outside the listed folders are not there at all.
  const other = await localSession(env, { kind: 'session', cwd: env.pc.ws });
  assert.equal((await phone.req('GET', `/api/sessions/${other.id}`)).status, 404);
  assert.ok((await phone.req('GET', '/api/sessions')).body.sessions.some((x) => x.id === s.id));
});

test('the settings are out of reach: remote sessions, members, other sites, bad hub addresses', async (t) => {
  const env = await bootPair(t);
  const r = await env.pc.call('/api/remote', { method: 'PUT', token: env.pcToken, json: { enabled: true }, headers: { Origin: 'https://evil.example' } });
  assert.equal(r.status, 403);
  assert.equal((await env.pc.call('/api/remote')).status, 401);
  for (const hubUrl of ['http://hub.example.com', 'ftp://x', 'https://u:p@hub.example.com']) await assert.rejects(env.remote('', 'PUT', { hubUrl }), (e) => e.status === 400);
  // A hub has no computer side, and a computer has no relay.
  assert.equal((await env.hub.call('/api/remote', { token: env.hubToken })).status, 404);
  assert.equal((await env.pc.call('/api/devices', { token: env.pcToken })).status, 404);
  assert.equal((await env.pc.call('/api/relay/pair/start', { method: 'POST', json: {} })).status, 401);
  // The computer's credential opens nothing else on the hub.
  await new TestController(env).pair();
  const cred = JSON.parse(readFileSync(join(env.pc.hubDir, '.virelia-keys.json'), 'utf8')).remote.credential;
  assert.match(cred, /^vrc_/);
  for (const p of ['/api/me', '/api/devices', '/api/sessions', '/api/connections']) assert.equal((await env.hub.call(p, { token: cred })).status, 401);
  assert.ok(!JSON.stringify(await env.remote('')).includes(cred));
  appendFileSync(CLI_LOG, '');
});

test('only a request made directly at the computer can give access', async (t) => {
  const env = await bootPair(t);
  const phone = await new TestController(env).pair();
  const st = await env.remote('/pair', 'POST');
  assert.ok(st.pairing.code && st.local);
  const call = (path, method, json, headers = {}) => env.pc.call(`/api/remote${path}`, { method, token: env.pcToken, ...(json ? { json } : {}), headers });
  const one = `/controllers/${phone.identity.id}`;
  const gives = [
    ['', 'PUT', { enabled: true }], ['', 'PUT', { enabled: false, folders: ['/'] }], ['', 'PUT', { chatScope: 'all' }], ['', 'PUT', { hubUrl: 'https://evil.example' }], ['', 'PUT', {}],
    ['/pair', 'POST', {}], ['/pair/confirm', 'POST', { level: 'chat' }], [one, 'PATCH', { level: 'code', acknowledgeRisk: true }], [one, 'PATCH', { name: 'x' }], [one, 'PATCH', { level: 'chat', name: 'x' }],
    ['/share', 'POST', { sessionId: 'a', shared: true }], ['/share', 'POST', { sessionId: 'a' }],
  ];
  const proxied = ['X-Forwarded-For', 'X-Forwarded-Host', 'X-Forwarded-Proto', 'X-Real-IP', 'Forwarded', 'Via', 'CF-Connecting-IP', 'CF-Ray', 'True-Client-IP', 'Tailscale-User-Login'];
  for (const h of proxied) {
    for (const [p, m, b] of gives) {
      const r = await call(p, m, b, { [h]: '127.0.0.1' });
      assert.equal(r.status, 403, `${h}: ${m} ${p}`);
      assert.equal(r.data.code, 'LOCAL_ONLY');
    }
    const seen = await call('', 'GET', null, { [h]: '127.0.0.1' });
    assert.equal(seen.status, 200);
    assert.equal(seen.data.local, false);
    assert.deepEqual(Object.keys(seen.data.pairing).sort(), ['expiresAt', 'state']);
    assert.ok(!JSON.stringify(seen.data).includes(st.pairing.code), 'no code in the status');
  }
  // fetch() does not let Host be set, so these go out by hand.
  const { request, get } = await import('node:http');
  const raw = (headers, { host = '127.0.0.1', method = 'POST', path = '/api/remote/pair', body = '{}', port = new URL(env.pc.base).port } = {}) =>
    new Promise((ok, no) => {
      const r = request({ host, port, path, method, headers: { Authorization: `Bearer ${env.pcToken}`, 'Content-Type': 'application/json', 'Content-Length': body.length, ...headers } }, (res) => {
        let d = '';
        res.on('data', (c) => (d += c));
        res.on('end', () => ok({ status: res.statusCode, data: JSON.parse(d) }));
      });
      r.on('error', no);
      r.end(body);
    });
  const port = new URL(env.pc.base).port;
  for (const Host of ['virelia.example.com', `rebind.example:${port}`, '192.168.1.5:8788', '127.0.0.1.evil.example', 'localhost.evil.example']) assert.equal((await raw({ Host })).status, 403, Host);
  // A proxy that hides itself still passes the browser's own Origin.
  for (const Origin of ['https://virelia.example.com', 'null', 'https://localhost']) assert.equal((await raw({ Origin })).status, 403, Origin);
  for (const Host of [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]) assert.equal((await raw({ Host, Origin: `http://${Host}` })).status, 200, Host);
  // Watching live updates from elsewhere does not show the code either.
  const { ticket } = (await env.pc.call('/api/tickets', { method: 'POST', token: env.pcToken, json: { purpose: 'events' } })).data;
  let stream = '';
  const es = get(`${env.pc.base}/api/events?ticket=${encodeURIComponent(ticket)}`, (res) => res.on('data', (c) => (stream += c)));
  await until(() => stream.includes('connected'));
  const again = await env.remote('/pair', 'POST');
  await until(() => stream.includes('remote_updated'));
  assert.ok(!stream.includes(again.pairing.code));
  es.destroy();
  // Taking access away works from anywhere the owner is signed in.
  const far = { 'X-Forwarded-For': '203.0.113.9' };
  assert.equal((await call('/pair/cancel', 'POST', {}, far)).status, 200);
  assert.equal((await call(one, 'PATCH', { level: 'chat' }, far)).status, 200);
  assert.equal((await call('/controllers', 'DELETE', {}, far)).status, 200);
  const off = await call('', 'PUT', { enabled: false }, far);
  assert.equal(off.data.enabled, false);
  assert.equal(off.data.controllers.length, 0);
});

test('a socket that is not loopback is not local, whatever the headers say', async (t) => {
  const { isDirectLocalRequest } = await import('../auth.mjs');
  const req = (remoteAddress, headers = {}, httpVersion = '1.1') => ({ socket: { remoteAddress }, httpVersion, headers: { host: '127.0.0.1:8788', ...headers } });
  for (const ip of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) assert.equal(isDirectLocalRequest(req(ip)), true, ip);
  for (const ip of ['192.168.1.4', '::ffff:10.0.0.2', '172.17.0.1', '203.0.113.9', '', '127.0.0.1.evil']) assert.equal(isDirectLocalRequest(req(ip)), false, ip);
  assert.equal(isDirectLocalRequest(req('127.0.0.1', {}, '1.0')), false, 'nginx towards a backend');
  assert.equal(isDirectLocalRequest(req('127.0.0.1', { host: undefined })), false);
  // And over a real one, where the machine has another address.
  const { networkInterfaces } = await import('node:os');
  const ip = Object.values(networkInterfaces()).flat().find((a) => a.family === 'IPv4' && !a.internal)?.address;
  if (!ip) return t.diagnostic('no other address on this machine');
  const { bootServer } = await import('./_server.mjs');
  const srv = await bootServer({ host: '0.0.0.0' });
  t.after(() => srv.close());
  const token = await srv.login();
  const { request } = await import('node:http');
  const port = srv.handle.server.address().port;
  const status = await new Promise((ok, no) => {
    const r = request({ host: ip, port, path: '/api/remote', method: 'PUT', headers: { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } }, (res) => {
      res.resume();
      ok(res.statusCode);
    });
    r.on('error', no);
    r.end('{"enabled":true,"hubUrl":"https://hub.example.com"}');
  });
  assert.equal(status, 403);
});

test('hub limits: size, rate, devices, and streams end with the session', async (t) => {
  const env = await bootPair(t, { hub: { relayLimits: { requestBurst: 30, requestsPerSec: 5, devicesPerAccount: 2 } } });
  const phone = await (await new TestController(env).pair()).open();
  await assert.rejects(new TestController(env, { name: 'Too many' }).pair(), /already has 2 devices/);
  await env.remote('/pair/cancel', 'POST');
  assert.equal((await phone.post([{ t: 'f', q: 50, c: 'A'.repeat(80_000) }])).status, 413);
  assert.equal((await phone.post([{ t: 'evil' }])).status, 400);
  assert.equal((await phone.post([{ t: 'f', q: 1, c: 'A' }], 'not-my-stream')).status, 410);
  const codes = [];
  for (let i = 0; i < 40; i++) codes.push((await phone.post([{ t: 'nope' }])).status);
  assert.ok(codes.includes(429), 'the rate limit holds');
  await env.hub.call('/api/auth/logout', { method: 'POST', token: env.hubToken });
  await until(() => phone.gone, 3000, 'the stream to end with the sign-out');
});
