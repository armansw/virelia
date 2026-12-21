// Test helpers for remote control: a software authenticator and a controller
// that speaks the real protocol from Node, with hooks to misbehave.
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { bootServer } from './_server.mjs';
import * as rc from '../webapp/remote-crypto.js';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function until(fn, ms = 8000, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(15);
  }
}
const b64 = (b) => Buffer.from(b).toString('base64url');

export function softAuthenticator() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const id = b64(randomBytes(20));
  return {
    passkey: { id, spki: b64(publicKey.export({ type: 'spki', format: 'der' })), alg: -7 },
    assert(challenge, { origin, rpId = new URL(origin).hostname, flags = 0x05, type = 'webauthn.get', key = privateKey } = {}) {
      const clientData = Buffer.from(JSON.stringify({ type, challenge: b64(challenge), origin, crossOrigin: false }));
      const authData = Buffer.concat([createHash('sha256').update(rpId).digest(), Buffer.from([flags]), Buffer.alloc(4)]);
      const sig = sign('sha256', Buffer.concat([authData, createHash('sha256').update(clientData).digest()]), key);
      return { id, authData: b64(authData), clientData: b64(clientData), sig: b64(sig) };
    },
  };
}

/** A hosted hub and a computer in this process, remote control switched on. */
export async function bootPair(t, { computer = {}, hub = {} } = {}) {
  const hubSrv = await bootServer({ hosted: true, relayPingMs: 500, relayLimits: { requestBurst: 5000, requestsPerSec: 1000 }, ...hub });
  const pc = await bootServer({ remoteTiming: { minBackoffMs: 30, maxBackoffMs: 120, pollMs: 25, minDeltaMs: 20 }, ...computer });
  t.after(async () => {
    await pc.close();
    await hubSrv.close();
  });
  const hubToken = await hubSrv.login();
  const pcToken = await pc.login();
  // Browsers see the hub as localhost: WebAuthn needs a domain.
  const origin = hubSrv.base.replace('127.0.0.1', 'localhost');
  const remote = async (path, method = 'GET', json) => {
    const r = await pc.call(`/api/remote${path}`, { method, token: pcToken, ...(method === 'GET' ? {} : { json: json || {} }) });
    if (r.status >= 300) throw Object.assign(new Error(r.data.error || `HTTP ${r.status}`), { status: r.status, data: r.data });
    return r.data;
  };
  await remote('', 'PUT', { enabled: true, hubUrl: origin, name: 'Test PC' });
  return { hub: hubSrv, pc, hubToken, pcToken, origin, remote };
}

export async function member(hub, ownerToken, username) {
  const inv = await hub.call('/api/admin/invites', { method: 'POST', token: ownerToken, json: { ttlHours: 24 } });
  const r = await hub.call('/api/auth/invite', { method: 'POST', json: { code: inv.data.invite?.code || inv.data.code, username, password: 'a long enough password' } });
  if (!r.data.token) throw new Error(JSON.stringify([inv.data, r.data]));
  return r.data.token;
}

export class TestController {
  constructor(env, { token = env.hubToken, name = 'Test phone', passkey = true } = {}) {
    Object.assign(this, { env, token, name, auth: passkey ? softAuthenticator() : null, events: [], waiting: new Map(), nextId: 1, sentFrames: [] });
  }
  async hubCall(path, json, method = 'POST') {
    const r = await this.env.hub.call(path, { method, token: this.token, ...(method === 'GET' ? {} : { json: json || {} }) });
    if (r.status >= 300) throw Object.assign(new Error(r.data.error || `HTTP ${r.status}`), { status: r.status, data: r.data });
    return r.data;
  }
  /** Claims a pairing. `tamper(payload)` changes it after the MAC was made. */
  async claim(code, { tamper = (p) => p } = {}) {
    this.identity ||= await rc.generateIdentity();
    const keys = await rc.pairingKeys(code);
    const info = await this.hubCall('/api/devices/pair/lookup', { lookup: keys.lookup });
    this.computer = { id: info.computer, pub: info.pub };
    this.account = info.account;
    const claim = { lookup: keys.lookup, account: info.account, computerPub: info.pub, controllerPub: this.identity.pub, name: this.name, passkey: this.auth?.passkey || null };
    const mac = await rc.macControllerClaim(keys.macKey, claim);
    this.keys = keys;
    await this.hubCall('/api/devices/pair/claim', { lookup: keys.lookup, payload: tamper({ controllerPub: claim.controllerPub, name: claim.name, passkey: claim.passkey, mac }) });
  }
  async pair({ level = 'chat', folders, ...confirm } = {}) {
    const st = await this.env.remote('/pair', 'POST');
    await this.claim(st.pairing.code);
    await until(async () => (await this.env.remote('')).pairing?.state === 'confirm', 5000, 'the claim to reach the computer');
    await this.env.remote('/pair/confirm', 'POST', { level, acknowledgeRisk: level === 'code', allowWithoutPasskey: !this.auth, ...(folders ? { folders } : {}), ...confirm });
    const done = await this.hubCall('/api/devices/pair/status', { lookup: this.keys.lookup });
    this.answer = done.payload;
    await until(async () => (await this.env.remote('')).status === 'online', 5000, 'the computer to be online');
    return this;
  }
  answerOk() {
    return rc.checkComputerAnswer(this.keys.macKey, this.answer.mac, { lookup: this.keys.lookup, account: this.account, computerPub: this.computer.pub, controllerPub: this.identity.pub, name: this.answer.name, level: this.answer.level });
  }
  /** Opens the relay stream and does the handshake; resolves with the lock state or {refused}/{gone}. */
  async connect({ hello = (h) => h, finish = (f) => f, identity = this.identity } = {}) {
    const mine = (this.abort = new AbortController());
    this.gone = null;
    this.lock = null;
    this.refused = null;
    this.channel = null;
    const res = await fetch(`${this.env.hub.base}/api/relay/open?computer=${this.computer.id}&controller=${this.identity.id}`, { headers: { Authorization: `Bearer ${this.token}` }, signal: this.abort.signal });
    if (!res.ok) throw Object.assign(new Error('open refused'), { status: res.status, data: await res.json() });
    let hs;
    const loop = async () => {
      const td = new TextDecoder();
      let buf = '';
      for await (const chunk of res.body) {
        buf += td.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const ev = JSON.parse(buf.slice(6, i));
          buf = buf.slice(i + 2);
          if (ev.t === 'ready') {
            this.rid = ev.rid;
            hs = await rc.startHandshake({ identity, account: this.account, computerId: this.computer.id });
            await this.post([hello(hs.hello)]);
          } else if (ev.t === 'gone') this.gone = ev.reason;
          else if (ev.t === 'm' && ev.m.t === 'refused') this.refused = ev.m.reason;
          else if (ev.t === 'm' && ev.m.t === 'welcome') {
            const f = await rc.finishHandshake({ identity, hello: hs.hello, eph: hs.eph, welcome: ev.m, computerPub: this.computer.pub });
            this.channel = f.channel;
            this.transcript = f.transcript;
            await this.post([finish(f.finish)]);
          } else if (ev.t === 'm') {
            const msg = await this.channel.open(ev.m);
            if (msg === undefined) continue;
            if (msg.ev === 'lock') this.lock = msg.data;
            else if (msg.ev) this.events.push(msg);
            else this.waiting.get(msg.id)?.(msg);
          }
        }
      }
    };
    loop().catch(() => {}).finally(() => this.abort === mine && (this.gone ||= 'closed'));
    await until(() => this.lock || this.refused || this.gone, 5000, 'the handshake');
    return this.refused ? { refused: this.refused } : this.gone ? { gone: this.gone } : this.lock;
  }
  post(m, rid = this.rid) {
    return this.env.hub.call('/api/relay/send', { method: 'POST', token: this.token, json: { rid, m } });
  }
  async req(m, p, b, { timeout = 5000 } = {}) {
    const id = this.nextId++;
    const reply = new Promise((ok) => this.waiting.set(id, ok));
    const frames = await this.channel.seal({ id, m, p, ...(b === undefined ? {} : { b }) });
    this.sentFrames.push(...frames);
    await this.post(frames);
    return Promise.race([reply, sleep(timeout).then(() => ({ status: 0, body: {} }))]);
  }
  async unlock(opts = {}) {
    const nonce = this.lock.nonce;
    this.lock = null;
    const challenge = opts.challenge || (await rc.unlockChallenge(opts.transcript || this.transcript, this.identity.id, opts.nonce || nonce));
    const r = await this.req('POST', '/unlock', { nonce: opts.nonce || nonce, assertion: opts.assertion || this.auth.assert(challenge, { origin: this.env.origin, ...opts }) });
    await until(() => this.lock, 3000, 'the lock state');
    return r;
  }
  async open() {
    await this.connect();
    if (this.lock?.locked) await this.unlock();
    return this;
  }
  disconnect() {
    this.abort?.abort();
  }
}
export { rc };
