#!/usr/bin/env node
// Remote control in a real browser: a hub and a computer as separate
// processes, the computer's settings in a desktop window, and a phone-width
// page on the hub with Chromium's virtual authenticator as its passkey.
// Pair, chat with a fake provider, drop the connection mid-reply and resume,
// approve a command with a device check, share, remove, go offline.
//
// Like csp-smoke it needs an installed Playwright and is skipped without it:
//   PLAYWRIGHT_PATH=/path/to/node_modules/playwright node scripts/remote-e2e.mjs
// REMOTE_E2E_SHOTS=<dir> saves screenshots of the screens in light and dark.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { connect, createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PASS = 'remote e2e owner passphrase';
const MARK = 'E2E-MARKER-51c2';
const shots = process.env.REMOTE_E2E_SHOTS || '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadPlaywright() {
  const p = process.env.PLAYWRIGHT_PATH;
  if (!p) return null;
  const require = createRequire(join(root, 'package.json'));
  for (const c of [p, join(p, 'playwright')]) {
    try {
      return require(c);
    } catch {}
  }
  return null;
}
const listen = (srv) => new Promise((ok) => srv.listen(0, '127.0.0.1', () => ok(srv.address().port)));
async function freePort() {
  const s = createServer();
  const port = await listen(s);
  await new Promise((ok) => s.close(ok));
  return port;
}
async function until(fn, what, ms = 15_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

async function main() {
  const playwright = loadPlaywright();
  if (!playwright) {
    console.log('remote-e2e: skipped (set PLAYWRIGHT_PATH to an installed playwright package with Chromium)');
    return 0;
  }
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'virelia-remote-e2e-')));
  const procs = [];
  const cleanup = [];
  let browser;
  let failed = 0;
  const problems = [];
  const step = async (name, fn) => {
    await fn();
    console.log(`ok - ${name}`);
  };

  // Fake provider: a slow story, or a command when asked to "run".
  const calls = [];
  const WORDS = Array.from({ length: 40 }, (_, i) => `word${i}`);
  const provider = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', async () => {
      if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) return res.writeHead(404).end('{}');
      const body = JSON.parse(raw || '{}');
      const last = String(body.messages?.at(-1)?.content || '');
      calls.push(last);
      const parts = /^run/.test(last) ? ['[BASH: touch made-by-phone]'] : /^Command/.test(last) ? ['Done.'] : [`${MARK} `, ...WORDS.map((w) => `${w} `)];
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const c of parts) {
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: c } }] })}\n\n`);
        await sleep(90);
      }
      res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  const providerPort = await listen(provider);

  function start(name, env) {
    const home = join(tmp, `${name}-home`);
    const data = join(tmp, `${name}-data`);
    mkdirSync(home, { recursive: true });
    mkdirSync(join(data, 'workspace'), { recursive: true });
    const p = spawn(process.execPath, [join(root, 'telegram-bot.mjs')], {
      cwd: tmp,
      env: { PATH: '/usr/bin:/bin', HOME: home, AGENT_HUB_DIR: data, AGENT_HUB_CWD: join(data, 'workspace'), WEBAPP_HOST: '127.0.0.1', VIRELIA_UPDATE_CHECK: '0', VIRELIA_ADMIN_PASSWORD: PASS, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const rec = { p, data, home, log: '' };
    p.stdout.on('data', (d) => (rec.log += d));
    p.stderr.on('data', (d) => (rec.log += d));
    procs.push(rec);
    return rec;
  }
  const healthy = (base) => until(() => fetch(`${base}/healthz`).then((r) => r.ok).catch(() => false), `${base} to start`, 30_000);

  try {
    const hubPort = await freePort();
    // The hub's public address: a TCP proxy that can cut the phone's
    // connections (told apart by their User-Agent) like a lost signal does.
    let phoneCut = false;
    const phoneSockets = new Set();
    const front = createTcpServer((sock) => {
      sock.on('error', () => {});
      sock.once('data', (first) => {
        const isPhone = first.includes('iPhone');
        if (isPhone && phoneCut) return sock.destroy();
        const up = connect(hubPort, '127.0.0.1');
        up.on('error', () => sock.destroy());
        up.write(first);
        sock.pipe(up).pipe(sock);
        sock.on('close', () => up.destroy());
        up.on('close', () => sock.destroy());
        if (isPhone) {
          phoneSockets.add(sock);
          sock.on('close', () => phoneSockets.delete(sock));
        }
      });
    });
    const frontPort = await listen(front);
    cleanup.push(() => front.close());
    // WebAuthn needs a domain name; localhost is one, and counts as secure.
    const hubUrl = `http://localhost:${frontPort}`;
    const hub = start('hub', { WEBAPP_PORT: String(hubPort), WEBAPP_URL: hubUrl, VIRELIA_HOSTED: '1', VIRELIA_HOSTED_ALLOW_ROOT: '1' });
    const pcPort = await freePort();
    const pcUrl = `http://127.0.0.1:${pcPort}`;
    const pcEnv = { WEBAPP_PORT: String(pcPort), WEBAPP_URL: pcUrl };
    let pc = start('pc', pcEnv);
    await healthy(hubUrl);
    await healthy(pcUrl);
    const project = join(tmp, 'project');
    mkdirSync(project);

    const pcToken = (await (await fetch(`${pcUrl}/api/auth`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: PASS }) })).json()).token;
    const pcApi = async (path, method = 'GET', json) => (await fetch(pcUrl + path, { method, headers: { Authorization: `Bearer ${pcToken}`, ...(json ? { 'Content-Type': 'application/json' } : {}) }, body: json ? JSON.stringify(json) : undefined })).json();
    const conn = (await pcApi('/api/connections', 'POST', { provider: 'local_custom', category: 'local', kind: 'openai_compat', label: 'Desk model', baseUrl: `http://127.0.0.1:${providerPort}/v1`, model: 'desk-1', enabled: true, localTools: true })).connection.id;
    await pcApi('/api/orchestrator', 'PUT', { workerIds: [conn] });
    const oldChat = (await pcApi('/api/sessions', 'POST', { kind: 'chat', title: 'Weekend plans', mode: conn })).session.id;
    const codeChat = (await pcApi('/api/sessions', 'POST', { kind: 'session', title: 'Private project', cwd: project, mode: conn })).session.id;

    browser = await playwright.chromium.launch({ headless: true, args: ['--disable-dev-shm-usage', '--disable-gpu'] });
    async function openContext(label, base, options) {
      const context = await browser.newContext(options);
      await context.route((u) => u.origin !== base, (r) => r.fulfill({ status: 200, contentType: r.request().resourceType() === 'stylesheet' ? 'text/css' : 'text/javascript', body: '' }));
      await context.addInitScript(() => document.addEventListener('securitypolicyviolation', (e) => console.error(`[csp-violation] ${e.violatedDirective} ${e.blockedURI}`)));
      const page = await context.newPage();
      page.on('pageerror', (e) => problems.push(`${label}: ${e.message}`));
      page.on('console', (m) => m.type() === 'error' && !/ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED|status of 4(04|09|10)|ERR_INCOMPLETE|ERR_FAILED|ERR_EMPTY_RESPONSE|ERR_CONNECTION/.test(m.text()) && problems.push(`${label}: ${m.text()}`));
      page.on('dialog', (d) => d.accept());
      return { context, page };
    }
    const shoot = async (page, name) => {
      if (!shots) return;
      mkdirSync(shots, { recursive: true });
      const was = await page.evaluate(() => document.documentElement.dataset.theme);
      for (const theme of ['dark', 'light']) {
        await page.evaluate((x) => (document.documentElement.dataset.theme = x), theme);
        await sleep(260);
        await page.screenshot({ path: join(shots, `${name}-${theme}.png`) });
      }
      await page.evaluate((x) => (document.documentElement.dataset.theme = x), was);
    };
    const noSideScroll = async (page, where) => {
      const over = await page.evaluate(() => {
        const w = document.documentElement.clientWidth;
        return [...document.querySelectorAll('.panel-header, .seg-tabs, #devices-panel *, #remote-panel *, #remote-bar, #remote-bar *, #remote-gate *, .remote-approve *')].filter((e) => e.getClientRects().length && e.getBoundingClientRect().right > w + 1).map((e) => `${e.tagName}.${e.className}`).slice(0, 3);
      });
      if (over.length) problems.push(`${where}: wider than the screen: ${over.join(', ')}`);
    };

    const desk = await openContext('computer', pcUrl, { viewport: { width: 1180, height: 900 } });
    await desk.page.goto(pcUrl);
    await desk.page.fill('#auth-password-input', PASS);
    await desk.page.click('#password-form button[type=submit]');
    await desk.page.locator('.session-item').first().waitFor();
    await sleep(800); // start-up ends by showing the last chat
    await desk.page.locator('.side-nav-item[data-view=settings]').click();
    let code = '';
    await step('the computer turns remote control on and shows a QR code', async () => {
      await desk.page.locator('.seg-tab[data-stab=remote]').click();
      await desk.page.locator('#remote-hub-url').fill(hubUrl);
      await desk.page.locator('#remote-name').fill('Desk PC');
      await desk.page.locator('#remote-panel .switch').first().click();
      await desk.page.getByRole('button', { name: 'Pair a device' }).click();
      code = (await desk.page.locator('.remote-code').textContent()).trim();
      await shoot(desk.page, 'computer-1-pairing-code');
    });

    const phone = await openContext('phone', hubUrl, { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1' });
    const cdp = await phone.context.newCDPSession(phone.page);
    await cdp.send('WebAuthn.enable');
    const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
    await step('the phone opens the QR link, signs in, and pairs with its passkey', async () => {
      await phone.page.goto(`${hubUrl}/#pair=${code}`);
      if (await phone.page.evaluate(() => location.hash)) problems.push('the code stayed in the address bar');
      await phone.page.fill('#auth-password-input', PASS);
      await phone.page.click('#password-form button[type=submit]');
      await phone.page.locator('#btn-pair', { hasText: 'Pair with Desk PC' }).waitFor();
      await phone.page.locator('#btn-pair').scrollIntoViewIfNeeded();
      await shoot(phone.page, 'phone-1-pair');
      await noSideScroll(phone.page, 'pairing');
      await phone.page.locator('#btn-pair').tap();
      await desk.page.locator('.remote-ask').waitFor();
      await desk.page.locator('.remote-ask').scrollIntoViewIfNeeded();
      await shoot(desk.page, 'computer-2-confirm');
      await desk.page.locator('input[name=remote-level][value=code]').check();
      await desk.page.locator('#remote-allow').scrollIntoViewIfNeeded();
      await shoot(desk.page, 'computer-3-confirm-code');
      await desk.page.locator('input[name=remote-level][value=chat]').check();
      await desk.page.locator('#remote-allow').click();
      await phone.page.locator('#btn-remote-unlock').waitFor();
      await shoot(phone.page, 'phone-2-locked');
      await noSideScroll(phone.page, 'lock screen');
    });
    const prompt = phone.page.locator('#prompt-input');
    await step('a refused check keeps it locked; a passed one opens the chats', async () => {
      await cdp.send('WebAuthn.setUserVerified', { authenticatorId, isUserVerified: false });
      await phone.page.locator('#btn-remote-unlock').tap();
      await phone.page.locator('#toast:not([hidden])').waitFor();
      if (!(await phone.page.locator('#btn-remote-unlock').isVisible())) problems.push('opened without user verification');
      await cdp.send('WebAuthn.setUserVerified', { authenticatorId, isUserVerified: true });
      await phone.page.locator('#btn-remote-unlock').tap();
      await phone.page.locator('#remote-gate').waitFor({ state: 'hidden' });
      await phone.page.locator('#remote-bar', { hasText: 'Running on Desk PC' }).waitFor();
      await phone.page.locator('#btn-sidebar').tap();
      await sleep(350);
      const list = await phone.page.locator('#session-list').textContent();
      if (!list.includes('Weekend plans')) problems.push('an ordinary chat is missing on the phone');
      if (list.includes('Private project')) problems.push('a code session is visible at chat level');
      await shoot(phone.page, 'phone-3-chat-list');
      await phone.page.locator(`[data-session-id="${oldChat}"]`).tap();
      await until(() => phone.page.locator('#session-title-input').inputValue().then((v) => v === 'Weekend plans'), 'the chat to open');
    });
    const answer = phone.page.locator('.turn-assistant .prose').last();
    const full = `${MARK} ${WORDS.join(' ')}`;
    await step('a message from the phone runs on the computer and streams back', async () => {
      await prompt.fill('tell me a story');
      await phone.page.locator('#btn-send').tap();
      await answer.filter({ hasText: 'word3' }).waitFor();
      if ((await answer.textContent()).includes('word39')) problems.push('the reply did not stream');
    });
    await step('the connection drops mid-reply and resumes with nothing lost or repeated', async () => {
      phoneCut = true;
      for (const x of phoneSockets) x.destroy();
      await phone.page.locator('#remote-bar[data-state=reconnecting]').waitFor({ timeout: 60_000 });
      await shoot(phone.page, 'phone-4-reconnecting');
      await sleep(1500);
      phoneCut = false;
      await phone.page.locator('#remote-bar[data-state=ready]').waitFor({ timeout: 30_000 });
      await answer.filter({ hasText: 'word39' }).waitFor({ timeout: 20_000 });
      const text = (await answer.textContent()).trim();
      if (text !== full) problems.push(`the resumed reply differs: ${text.slice(0, 200)}`);
      if ((await phone.page.locator('.turn').count()) !== 2) problems.push('messages were lost or repeated');
      const n = calls.filter((c) => c.includes('tell me a story')).length;
      if (n !== 1) problems.push(`the provider was called ${n} times`);
      await shoot(phone.page, 'phone-5-chat');
      await noSideScroll(phone.page, 'chat');
      const s = (await pcApi(`/api/sessions/${oldChat}`)).session;
      if (s.messages.length !== 2 || !s.messages[1].toolless) problems.push('the computer has a different conversation');
    });
    await step('the computer shows who is connected, and the owner shares a code session', async () => {
      await desk.page.locator('.sidebar .remote-active', { hasText: 'iPhone' }).waitFor();
      await desk.page.locator('.sidebar .remote-active').click();
      await desk.page.locator('.remote-device-name', { hasText: 'Connected' }).waitFor();
      await sleep(600); // the panel loads its state
      await desk.page.locator('#remote-folders').scrollIntoViewIfNeeded();
      await shoot(desk.page, 'computer-4-devices');
      await desk.page.setViewportSize({ width: 390, height: 844 });
      await noSideScroll(desk.page, 'computer settings at phone width');
      await desk.page.locator('.remote-device-name').scrollIntoViewIfNeeded();
      await shoot(desk.page, 'computer-6-narrow');
      await desk.page.setViewportSize({ width: 1180, height: 900 });
      await desk.page.evaluate((id) => document.querySelector(`[data-session-id="${id}"]`)?.scrollIntoView(), codeChat);
      await pcApi('/api/remote/share', 'POST', { sessionId: codeChat, shared: true });
      await until(() => phone.page.evaluate(() => document.querySelector('#nav-sessions-badge')?.textContent === '1'), 'the shared session to appear');
      await pcApi('/api/remote/share', 'POST', { sessionId: codeChat, shared: false });
      await desk.page.locator('.side-nav-item[data-view=chat]').click();
      await desk.page.locator('#btn-session-info').click();
      await desk.page.locator('.remote-share').waitFor();
      await shoot(desk.page, 'computer-5-continue-remotely');
      await desk.page.locator('#picker-close').click();
    });
    await step('the same settings through a proxy: look and take away, nothing else', async () => {
      const away = await openContext('elsewhere', pcUrl, { viewport: { width: 390, height: 844 }, extraHTTPHeaders: { 'X-Forwarded-For': '203.0.113.7' } });
      await away.page.goto(pcUrl);
      await away.page.fill('#auth-password-input', PASS);
      await away.page.click('#password-form button[type=submit]');
      await away.page.locator('#auth-gate').waitFor({ state: 'hidden' });
      await sleep(1000);
      const skip = away.page.locator('[data-fr-skip]'); // the fake model answers no health checks
      if (await skip.isVisible()) await skip.click();
      await away.page.locator('.dock-btn[data-view=settings]').click();
      await away.page.locator('.seg-tab[data-stab=remote]').click();
      await away.page.locator('.remote-away', { hasText: 'Do this at the computer' }).waitFor();
      if (await away.page.locator('#remote-panel').getByRole('button', { name: /Pair a device|Save|Allow code/ }).count()) problems.push('a proxied session is offered more than removal');
      if (!(await away.page.locator('#remote-panel').getByRole('button', { name: 'Remove' }).count())) problems.push('a proxied session cannot remove a device');
      await away.page.locator('.remote-away').scrollIntoViewIfNeeded();
      await shoot(away.page, 'computer-7-from-elsewhere');
      await noSideScroll(away.page, 'settings from elsewhere');
      await away.context.close();
    });
    await step('with code access, a command waits for a device check on the phone', async () => {
      await pcApi('/api/remote', 'PUT', { folders: [project] });
      const id = (await pcApi('/api/remote')).controllers[0].id;
      await pcApi(`/api/remote/controllers/${id}`, 'PATCH', { level: 'code', acknowledgeRisk: true });
      await phone.page.locator('.dock-btn[data-view=code]').tap();
      await phone.page.locator(`[data-open-session="${codeChat}"]`).first().tap();
      await until(() => phone.page.locator('#session-title-input').inputValue().then((v) => v === 'Private project'), 'the code session');
      await prompt.fill('run it');
      await phone.page.locator('#btn-send').tap();
      await phone.page.locator('[data-approve]').tap();
      await phone.page.locator('#btn-remote-approve').waitFor();
      await shoot(phone.page, 'phone-6-approve');
      await noSideScroll(phone.page, 'approval');
      if (existsSync(join(project, 'made-by-phone'))) problems.push('the command ran before the check');
      await phone.page.locator('#btn-remote-approve').tap();
      await until(() => existsSync(join(project, 'made-by-phone')), 'the command to run');
      await until(async () => (await phone.page.locator('.turn-assistant').last().textContent()).includes('Done.'), 'the answer');
      await shoot(phone.page, 'phone-7-code');
    });
    await step('reloading the page asks for nothing while the check is fresh', async () => {
      await phone.page.reload();
      await phone.page.locator('.dock-btn[data-view=devices]').tap();
      await phone.page.locator('#devices-panel').getByRole('button', { name: 'Open' }).waitFor();
      await shoot(phone.page, 'phone-8-my-devices');
      await noSideScroll(phone.page, 'my devices');
      await phone.page.locator('#devices-panel').getByRole('button', { name: 'Open' }).tap();
      await phone.page.locator('#remote-gate').waitFor({ state: 'hidden' });
    });
    await step('the computer goes offline and comes back', async () => {
      pc.p.kill('SIGTERM');
      await new Promise((ok) => (pc.p.exitCode !== null ? ok() : pc.p.once('exit', ok)));
      await phone.page.locator('#remote-bar[data-state=offline]').waitFor({ timeout: 30_000 });
      await shoot(phone.page, 'phone-9-offline');
      pc = start('pc', pcEnv);
      await healthy(pcUrl);
      await phone.page.locator('#remote-bar[data-state=ready]').waitFor({ timeout: 60_000 });
    });
    await step('removed at the computer: the phone is out at once', async () => {
      await desk.page.reload();
      await desk.page.locator('.session-item').first().waitFor();
      await sleep(800);
      await desk.page.locator('.side-nav-item[data-view=settings]').click();
      await desk.page.locator('.seg-tab[data-stab=remote]').click();
      await desk.page.locator('#remote-panel').getByRole('button', { name: 'Remove' }).click();
      await phone.page.locator('#remote-gate', { hasText: 'no access' }).waitFor({ timeout: 15_000 });
      await shoot(phone.page, 'phone-10-removed');
      await noSideScroll(phone.page, 'removed');
      const st = await pcApi('/api/remote');
      if (st.controllers.length) problems.push('the device is still listed');
    });
    await step('the hub kept no chat content, in files or logs', async () => {
      const scan = (dir) => {
        for (const e of readdirSync(dir, { withFileTypes: true })) {
          const f = join(dir, e.name);
          if (e.isDirectory()) scan(f);
          else if (e.isFile() && /E2E-MARKER|tell me a story|word39|made-by-phone/.test(readFileSync(f, 'latin1'))) problems.push(`chat content in ${f}`);
        }
      };
      scan(hub.data);
      scan(hub.home);
      if (/E2E-MARKER|tell me a story|made-by-phone/.test(hub.log + procs.filter((x) => x !== hub).map((x) => x.log).join(''))) problems.push('chat content in a log');
      if (hub.log.includes(code) || hub.log.includes(code.replaceAll('-', ''))) problems.push('the pairing code is in the hub log');
    });
  } catch (err) {
    failed = 1;
    console.error(`not ok - ${err.stack || err}`);
    if (shots) {
      let n = 0;
      for (const c of browser?.contexts() || []) for (const p of c.pages()) await p.screenshot({ path: join(shots, `failure-${n++}.png`) }).catch(() => {});
    }
    for (const x of procs) console.error(x.log.split('\n').slice(-12).join('\n'));
  } finally {
    await browser?.close().catch(() => {});
    for (const x of procs) if (x.p.exitCode === null) x.p.kill('SIGTERM');
    await Promise.all(procs.map((x) => (x.p.exitCode !== null ? null : new Promise((ok) => x.p.once('exit', ok)))));
    provider.closeAllConnections();
    provider.close();
    for (const f of cleanup) f();
    rmSync(tmp, { recursive: true, force: true });
  }
  for (const p of problems) console.error(`problem: ${p}`);
  if (!failed && !problems.length) console.log('remote-e2e: passed');
  return failed || problems.length ? 1 : 0;
}
process.exitCode = await main();
