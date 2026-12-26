// The channel, the pairing MACs and the passkey check on their own.
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign as nodeSign } from 'node:crypto';
import test from 'node:test';
import { assertionProblem, parsePasskey } from '../remote-webauthn.mjs';
import * as rc from '../webapp/remote-crypto.js';
import { hubOrigin } from '../remote-computer.mjs';
import { isOrdinaryChat, sessionVisible } from '../remote-policy.mjs';

async function channelPair(account = 'acc') {
  const pc = await rc.generateIdentity();
  const phone = await rc.generateIdentity();
  const { hello, eph } = await rc.startHandshake({ identity: phone, account, computerId: pc.id });
  const a = await rc.answerHandshake({ identity: pc, account, hello, controllerPub: phone.pub });
  const f = await rc.finishHandshake({ identity: phone, hello, eph, welcome: a.welcome, computerPub: pc.pub });
  return { pc, phone, hello, eph, a, f };
}

test('both sides derive one channel; each direction and session has its own key', async () => {
  const { a, f } = await channelPair();
  assert.equal(a.transcript, f.transcript);
  assert.equal(await a.checkFinish(f.finish), true);
  assert.equal(await a.checkFinish({ sig: a.welcome.sig }), false);
  const big = { text: 'xé'.repeat(90_000) };
  const frames = await f.channel.seal(big);
  assert.ok(frames.length > 3 && frames.every((x) => x.c.length <= rc.MAX_FRAME_CHARS));
  let got;
  for (const x of frames) got = await a.channel.open(x);
  assert.deepEqual(got, big);
  // Reflected back to its sender: another key, so it does not open.
  await assert.rejects(f.channel.open(frames[0]), (e) => e.code === 'forged');
  const other = await channelPair();
  await assert.rejects(other.a.channel.open((await f.channel.seal({}))[0]), (e) => e.code === 'gap');
});

test('a frame opens once, in order, unaltered', async () => {
  const { a, f } = await channelPair();
  const [one] = await f.channel.seal({ n: 1 });
  const [two] = await f.channel.seal({ n: 2 });
  await assert.rejects(a.channel.open(two), (e) => e.code === 'gap');
  assert.deepEqual(await a.channel.open(one), { n: 1 });
  await assert.rejects(a.channel.open(one), (e) => e.code === 'replay');
  await assert.rejects(a.channel.open({ ...one, q: 2 }), (e) => e.code === 'forged', 'an old frame renumbered');
  await assert.rejects(a.channel.open({ t: 'f', q: 2, c: 'x' }), (e) => e.code === 'forged');
  assert.deepEqual(await a.channel.open(two), { n: 2 });
  const [long] = await f.channel.seal({ n: 'y'.repeat(5000) });
  await assert.rejects(a.channel.open(long, 1000), (e) => e.code === 'size');
});

test('the controller refuses a computer that is not the paired one', async () => {
  const { hello, eph, phone, a, pc } = await channelPair();
  const fake = await rc.generateIdentity();
  await assert.rejects(rc.finishHandshake({ identity: phone, hello, eph, welcome: a.welcome, computerPub: fake.pub }));
  await assert.rejects(rc.finishHandshake({ identity: phone, hello, eph, welcome: { ...a.welcome, eph: hello.eph }, computerPub: pc.pub }));
  // An id is the fingerprint of its key.
  assert.equal(await rc.deviceId(pc.pub), pc.id);
  await assert.rejects(rc.answerHandshake({ identity: pc, account: 'acc', hello, controllerPub: fake.pub }));
});

test('browser keys cannot be exported', async () => {
  const me = await rc.generateIdentity();
  await assert.rejects(crypto.subtle.exportKey('jwk', me.privateKey));
});

test('pairing codes: 100 bits, forgiving to type, and every field is covered by the MACs', async () => {
  const code = rc.newPairingCode();
  assert.match(code, /^([0-9A-HJKMNP-TV-Z]{4}-){4}[0-9A-HJKMNP-TV-Z]{4}$/);
  assert.equal(rc.normalizeCode(code.toLowerCase().replaceAll('-', ' ').replaceAll('0', 'o').replaceAll('1', 'l')), code.replaceAll('-', ''));
  assert.equal(rc.normalizeCode('too short'), '');
  const k = await rc.pairingKeys(code);
  const c = { lookup: k.lookup, account: 'a', computerPub: 'P', controllerPub: 'C', name: 'n', passkey: { id: 'i', spki: 's', alg: -7 } };
  const tag = await rc.macControllerClaim(k.macKey, c);
  assert.equal(await rc.checkControllerClaim(k.macKey, tag, c), true);
  for (const change of [{ account: 'b' }, { computerPub: 'X' }, { controllerPub: 'X' }, { name: 'm' }, { passkey: null }, { passkey: { id: 'i', spki: 'S', alg: -7 } }, { lookup: 'z' }]) {
    assert.equal(await rc.checkControllerClaim(k.macKey, tag, { ...c, ...change }), false, JSON.stringify(change));
  }
  const ans = { lookup: k.lookup, account: 'a', computerPub: 'P', controllerPub: 'C', name: 'pc', level: 'chat' };
  const tag2 = await rc.macComputerAnswer(k.macKey, ans);
  assert.equal(await rc.checkComputerAnswer(k.macKey, tag2, { ...ans, level: 'code' }), false);
  // One side's MAC is not the other side's.
  assert.equal(await rc.checkComputerAnswer(k.macKey, tag, ans), false);
  const wrong = await rc.pairingKeys(rc.newPairingCode());
  assert.equal(await rc.checkControllerClaim(wrong.macKey, tag, c), false);
});

test('assertions: ES256, RS256 and EdDSA keys; anything else is refused', () => {
  const origin = 'https://hub.example.com';
  const challenge = Buffer.alloc(32, 7);
  const make = (type, opts, alg, { flags = 5, client = {} } = {}) => {
    const { publicKey, privateKey } = generateKeyPairSync(type, opts);
    const passkey = parsePasskey({ id: 'credential-1', spki: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'), alg });
    const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: challenge.toString('base64url'), origin, ...client }));
    const authData = Buffer.concat([createHash('sha256').update('hub.example.com').digest(), Buffer.from([flags]), Buffer.alloc(4)]);
    const signed = Buffer.concat([authData, createHash('sha256').update(clientData).digest()]);
    return { passkey, origin, challenge, assertion: { id: 'credential-1', authData: authData.toString('base64url'), clientData: clientData.toString('base64url'), sig: nodeSign(alg === -8 ? null : 'sha256', signed, privateKey).toString('base64url') } };
  };
  assert.equal(assertionProblem(make('ec', { namedCurve: 'P-256' }, -7)), '');
  assert.equal(assertionProblem(make('rsa', { modulusLength: 2048 }, -257)), '');
  assert.equal(assertionProblem(make('ed25519', {}, -8)), '');
  const good = make('ec', { namedCurve: 'P-256' }, -7);
  assert.equal(assertionProblem({ ...good, assertion: { ...good.assertion, id: 'credential-2' } }), 'other credential');
  assert.equal(assertionProblem({ ...good, passkey: make('ec', { namedCurve: 'P-256' }, -7).passkey }), 'bad signature');
  assert.equal(assertionProblem({ ...good, assertion: null }), 'other credential');
  assert.equal(assertionProblem(make('ec', { namedCurve: 'P-256' }, -7, { client: { crossOrigin: true } })), 'cross-origin frame');
  assert.throws(() => parsePasskey({ id: 'credential-1', spki: good.passkey.spki, alg: -257 }));
  assert.throws(() => parsePasskey({ id: 'credential-1', spki: 'AAAA', alg: -7 }));
  const p384 = generateKeyPairSync('ec', { namedCurve: 'P-384' }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  assert.throws(() => parsePasskey({ id: 'credential-1', spki: p384, alg: -7 }));
});

test('hub addresses: https, or http on this machine only', () => {
  assert.equal(hubOrigin('hub.example.com/path'), 'https://hub.example.com');
  assert.equal(hubOrigin('http://localhost:8790'), 'http://localhost:8790');
  assert.throws(() => hubOrigin('http://192.168.1.4:8790'));
});

test('who sees which chat', () => {
  const ws = '/ws';
  const chat = { kind: 'chat', cwd: ws, messages: [{ role: 'user', text: 'hi' }] };
  assert.equal(isOrdinaryChat(chat, ws), true);
  for (const x of [{ kind: 'session' }, { cwd: '/proj' }, { serverId: 'ssh-1' }, { usedTools: true }, { mode: 'antigravity-local' }, { messages: [{ blocks: [{ type: 'tool' }] }] }, { messages: [{ isShell: true }] }, { messages: [{ attachments: [{}] }] }, { messages: [{ agent: 'Antigravity' }] }]) {
    assert.equal(isOrdinaryChat({ ...chat, ...x }, ws), false, JSON.stringify(x));
  }
  const see = (s, o) => sessionVisible(s, { level: 'chat', scope: 'all', ordinary: false, folderOk: false, ...o });
  assert.equal(see(chat, { ordinary: true }), true);
  assert.equal(see(chat, { ordinary: true, scope: 'shared' }), false);
  assert.equal(see({ remote: { shared: true } }, { scope: 'shared' }), true);
  assert.equal(see({ kind: 'session' }, { folderOk: true }), false, 'code stays hidden at chat level');
  assert.equal(see({ kind: 'session' }, { folderOk: true, level: 'code' }), true);
  assert.equal(see({ kind: 'session' }, { folderOk: false, level: 'code' }), false);
  assert.equal(see({ remote: { level: 'code' } }, { folderOk: true }), false);
});
