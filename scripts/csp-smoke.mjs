#!/usr/bin/env node
// Real-browser check of the web app's Content-Security-Policy.
//
// Boots the hub in standalone mode (throwaway HOME and data directory, bound
// to 127.0.0.1 on a free port), signs in with a one-time link, opens the main
// screens, renders HTML and SVG artifact previews in the sandboxed
// /artifact-frame.html, and loads the Electron server picker. It fails if the
// browser reports any CSP violation, console error or page error.
//
// Playwright is not a dependency of this repo. Point PLAYWRIGHT_PATH at an
// installed copy (the package directory, or a node_modules that contains it)
// with a Chromium build; without it the check is skipped:
//
//   PLAYWRIGHT_PATH=/path/to/node_modules/playwright node scripts/csp-smoke.mjs
//
// Requests to other origins (Telegram's script, Google Fonts) are answered
// locally with empty bodies, so the check needs no network.
//
// A second run starts the hub in hosted mode (VIRELIA_HOSTED=1) and goes
// through the owner's passphrase sign-in, creating an invite link in
// Settings > Access, joining with it as a new member, and signing that member
// in with a username and password.
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function loadPlaywright() {
  const p = process.env.PLAYWRIGHT_PATH;
  if (!p) return null;
  const require = createRequire(join(root, 'package.json'));
  for (const candidate of [p, join(p, 'playwright')]) {
    try {
      return require(candidate);
    } catch {
      // try the next form
    }
  }
  return null;
}

function freePort() {
  return new Promise((ok, fail) => {
    const s = createServer();
    s.unref();
    s.on('error', fail);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => ok(port));
    });
  });
}

async function waitForHealth(base, child, ms = 20_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (child.exitCode !== null) throw new Error(`server exited early (code ${child.exitCode})`);
    try {
      const r = await fetch(`${base}/healthz`);
      if (r.ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('server did not become healthy');
}

const ARTIFACT_HTML = [
  '<!doctype html><html><head><style>body{background:#fff;color:#123}</style></head>',
  '<body><h1 id="title" style="font-weight:600">Artifact</h1>',
  '<script>document.body.dataset.ran = "yes"; document.getElementById("title").textContent = "Artifact ran";</script>',
  '</body></html>',
].join('\n');
const ARTIFACT_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><circle cx="20" cy="20" r="18" fill="#7c5cff"/></svg>';

function seedChat(dataDir) {
  const now = new Date().toISOString();
  const session = {
    id: 'c5f00d5e0001',
    kind: 'chat',
    title: 'CSP smoke',
    serverId: 'local',
    cwd: join(dataDir, 'workspace'),
    mode: 'auto',
    readOnly: false,
    agentSessions: {},
    createdAt: now,
    updatedAt: now,
    messages: [
      { id: 'u1', role: 'user', text: 'Make a page', createdAt: now },
      {
        id: 'a1',
        role: 'assistant',
        agent: 'shell',
        model: 'bash',
        text: `Here it is:\n\`\`\`html\n${ARTIFACT_HTML}\n\`\`\`\nAnd an icon:\n\`\`\`svg\n${ARTIFACT_SVG}\n\`\`\``,
        blocks: [],
        media: [],
        status: 'done',
        createdAt: now,
      },
      { id: 'u2', role: 'user', text: 'And now?', createdAt: now },
      {
        // A failed turn: the error card with Details and its actions.
        id: 'a2',
        role: 'assistant',
        agent: 'OpenAI',
        model: 'gpt-4.1',
        text: 'The API key for OpenAI was rejected or lacks access. Update it in Connections.',
        errorKind: 'auth',
        error: 'The API key for OpenAI was rejected or lacks access. Update it in Connections.',
        providerMessage: 'HTTP 401: Incorrect API key provided <b>not html</b>',
        blocks: [],
        media: [],
        status: 'error',
        createdAt: now,
      },
    ],
  };
  const dir = join(dataDir, 'users', 'local-admin');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, 'sessions.json'), JSON.stringify({ sessions: [session] }), { mode: 0o600 });
  return session.id;
}

// A known newer release with hostile notes, so the update notice renders
// (and must show the markup as text). Update checks stay off: no network.
const HOSTILE_NOTES = '<img src=x onerror="window.__updXss=1"> **bold** <script>window.__updXss=1</script>';
function seedUpdate(dataDir) {
  const latest = {
    tag: 'v9.9.9',
    version: '9.9.9',
    name: 'Virelia v9.9.9',
    notes: HOSTILE_NOTES,
    htmlUrl: 'https://github.com/armansw/virelia/releases/tag/v9.9.9',
    publishedAt: '2026-12-01T10:00:00.000Z',
    assets: [],
  };
  const state = { settings: { enabled: true, intervalHours: 6 }, dismissals: {}, cache: {}, lastCheck: { at: new Date().toISOString(), ok: true, error: null, latest, compare: null, commit: '' } };
  writeFileSync(join(dataDir, 'update-state.json'), JSON.stringify(state), { mode: 0o600 });
}

let hostedServer = null;
const HOSTED_PASSPHRASE = 'csp smoke hosted owner passphrase';

// A context that answers other origins locally and reports CSP violations,
// console errors, page errors and HTTP errors as problems.
async function watchedPage(browser, base, problems, label) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
  await context.route(
    (url) => url.protocol !== 'file:' && url.origin !== base,
    (route) => {
      const type = route.request().resourceType();
      const contentType = type === 'script' ? 'text/javascript' : type === 'stylesheet' ? 'text/css' : 'text/plain';
      return route.fulfill({ status: 200, contentType, body: '' });
    },
  );
  await context.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      console.error(`[csp-violation] ${e.violatedDirective} blocked ${e.blockedURI || '(inline)'} at ${e.sourceFile || location.href}:${e.lineNumber}`);
    });
  });
  const page = await context.newPage();
  page.on('console', (msg) => {
    if (msg.type() === 'error' || /Content Security Policy|csp-violation/i.test(msg.text())) problems.push(`console ${msg.type()} (${label}): ${msg.text()}`);
  });
  page.on('pageerror', (err) => problems.push(`page error (${label}): ${err.message}`));
  page.on('response', (res) => {
    if (res.status() >= 400) problems.push(`HTTP ${res.status()} (${label}) for ${res.url().replace(/[?#].*$/, '')}`);
  });
  return { context, page };
}

async function hostedPhase({ browser, problems, tmp, step }) {
  const home = join(tmp, 'hosted-home');
  const dataDir = join(tmp, 'hosted-data');
  mkdirSync(home, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    AGENT_HUB_DIR: dataDir,
    WEBAPP_PORT: String(port),
    WEBAPP_HOST: '127.0.0.1',
    WEBAPP_URL: base,
    VIRELIA_UPDATE_CHECK: '0',
    VIRELIA_HOSTED: '1',
    VIRELIA_ADMIN_PASSWORD: HOSTED_PASSPHRASE,
    // The check itself may run as root (CI containers); the service never should.
    ...(process.getuid?.() === 0 ? { VIRELIA_HOSTED_ALLOW_ROOT: '1' } : {}),
  };
  hostedServer = spawn(process.execPath, [join(root, 'telegram-bot.mjs')], { cwd: tmp, env, stdio: ['ignore', 'ignore', 'ignore'] });
  await waitForHealth(base, hostedServer);

  const owner = await watchedPage(browser, base, problems, 'hosted owner');
  let inviteLink = '';
  const shots = process.env.CSP_SMOKE_SHOTS || '';
  const shoot = async (page, name) => {
    if (!shots) return;
    mkdirSync(shots, { recursive: true });
    for (const theme of ['dark', 'light']) {
      await page.evaluate((t) => (document.documentElement.dataset.theme = t), theme);
      await page.screenshot({ path: join(shots, `${name}-${theme}.png`) });
    }
  };
  await step('hosted: owner signs in with the passphrase; host features hidden', async () => {
    await owner.page.goto(base);
    await owner.page.locator('#member-form').waitFor({ state: 'visible', timeout: 15_000 });
    await shoot(owner.page, 'hosted-sign-in');
    await owner.page.locator('#auth-password-input').fill(HOSTED_PASSPHRASE);
    await owner.page.locator('#password-form button[type="submit"]').click();
    await owner.page.locator('#picker-dialog .first-run').waitFor({ state: 'visible', timeout: 15_000 });
    const choices = await owner.page.locator('[data-fr-choose]').evaluateAll((els) => els.map((e) => e.dataset.frChoose));
    if (choices.includes('cli') || choices.includes('local')) problems.push(`hosted first-run offers ${choices.join(', ')}`);
    await owner.page.locator('[data-fr-skip]').click();
    if (await owner.page.locator('.side-nav-item[data-view="code"]').isVisible()) problems.push('hosted: the Code view is offered');
  });
  await step('hosted: Settings > Access creates an invite link', async () => {
    await owner.page.locator('.side-nav-item[data-view="settings"]').click();
    await owner.page.locator('#stab-admin').click();
    await owner.page.locator('#hosted-access').waitFor({ state: 'visible', timeout: 10_000 });
    await owner.page.locator('#hosted-limits-form [data-hosted-limit="dailyTokens"]').waitFor();
    await owner.page.locator('#hosted-invite-note').fill('csp smoke member');
    await owner.page.locator('#hosted-invite-form button[type="submit"]').click();
    const linkEl = owner.page.locator('#hosted-invites-list .mono').first();
    await linkEl.waitFor({ timeout: 10_000 });
    inviteLink = (await linkEl.textContent()).trim();
    if (!inviteLink.startsWith(`${base}/#invite=`)) problems.push(`unexpected invite link: ${inviteLink}`);
    await shoot(owner.page, 'hosted-access');
  });

  const member = await watchedPage(browser, base, problems, 'hosted member');
  await step('hosted: the invite link creates a member account', async () => {
    await member.page.goto(inviteLink);
    await member.page.locator('#join-form').waitFor({ state: 'visible', timeout: 15_000 });
    await shoot(member.page, 'hosted-join');
    await member.page.locator('#join-username-input').fill('smoke-member');
    await member.page.locator('#join-password-input').fill('member password 123');
    await member.page.locator('#join-password2-input').fill('member password 123');
    await member.page.locator('#join-form button[type="submit"]').click();
    await member.page.locator('#picker-dialog .first-run').waitFor({ state: 'visible', timeout: 15_000 });
    await member.page.locator('[data-fr-skip]').click();
  });
  await step('hosted: the member signs in with username and password', async () => {
    await member.page.evaluate(() => localStorage.clear());
    await member.page.reload();
    await member.page.locator('#member-form').waitFor({ state: 'visible', timeout: 15_000 });
    await member.page.locator('#member-username-input').fill('smoke-member');
    await member.page.locator('#member-password-input').fill('member password 123');
    await member.page.locator('#member-form button[type="submit"]').click();
    await member.page.locator('#picker-dialog .first-run').waitFor({ state: 'visible', timeout: 15_000 });
    await member.page.locator('[data-fr-skip]').click();
    await member.page.locator('.side-nav-item[data-view="settings"]').click();
    await member.page.locator('.seg-tab[data-stab="account"]').click();
    await member.page.locator('#account-password-form').waitFor({ state: 'visible', timeout: 10_000 });
    await member.page.locator('#hosted-usage').filter({ hasText: 'tokens used today' }).waitFor({ timeout: 10_000 });
  });
  await step('hosted: the owner sees the member', async () => {
    await owner.page.locator('.seg-tab[data-stab="account"]').click();
    await owner.page.locator('#stab-admin').click();
    await owner.page.locator('#users-list').filter({ hasText: 'smoke-member' }).waitFor({ timeout: 10_000 });
    await owner.page.locator('#users-list').scrollIntoViewIfNeeded();
    await shoot(owner.page, 'hosted-members');
  });
  await owner.context.close();
  await member.context.close();
  hostedServer.kill('SIGTERM');
  await new Promise((r) => (hostedServer.exitCode !== null ? r() : hostedServer.once('exit', r)));
}

async function main() {
  const playwright = loadPlaywright();
  if (!playwright) {
    console.log('csp-smoke: skipped (set PLAYWRIGHT_PATH to an installed playwright package with Chromium)');
    return 0;
  }

  const tmp = mkdtempSync(join(tmpdir(), 'virelia-csp-'));
  const home = join(tmp, 'home');
  const dataDir = join(tmp, 'data');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(dataDir, 'workspace'), { recursive: true });
  const sessionId = seedChat(dataDir);
  seedUpdate(dataDir);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    AGENT_HUB_DIR: dataDir,
    AGENT_HUB_CWD: join(dataDir, 'workspace'),
    WEBAPP_PORT: String(port),
    WEBAPP_HOST: '127.0.0.1',
    WEBAPP_URL: base,
    VIRELIA_UPDATE_CHECK: '0',
  };
  const server = spawn(process.execPath, [join(root, 'telegram-bot.mjs')], { cwd: tmp, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let serverLog = '';
  server.stdout.on('data', (d) => (serverLog += d));
  server.stderr.on('data', (d) => (serverLog += d));

  const problems = [];
  let browser;
  try {
    await waitForHealth(base, server);
    const { password: passphrase } = JSON.parse(readFileSync(join(dataDir, '.standalone-auth.json'), 'utf8'));
    const link = execFileSync(process.execPath, [join(root, 'open-local.mjs'), '--print', dataDir], { env, encoding: 'utf8' }).trim();

    browser = await playwright.chromium.launch({ headless: true, args: ['--disable-dev-shm-usage', '--disable-gpu'] });
    const context = await browser.newContext({ viewport: { width: 1360, height: 880 } });
    const stubbed = new Set();
    await context.route(
      (url) => url.protocol !== 'file:' && url.origin !== base,
      (route) => {
        stubbed.add(new URL(route.request().url()).origin);
        const type = route.request().resourceType();
        const contentType = type === 'script' ? 'text/javascript' : type === 'stylesheet' ? 'text/css' : 'text/plain';
        return route.fulfill({ status: 200, contentType, body: '' });
      },
    );
    // Record violations in every frame, including the sandboxed preview.
    await context.addInitScript(() => {
      document.addEventListener('securitypolicyviolation', (e) => {
        console.error(`[csp-violation] ${e.violatedDirective} blocked ${e.blockedURI || '(inline)'} at ${e.sourceFile || location.href}:${e.lineNumber}`);
      });
    });
    const page = await context.newPage();
    const where = () => page.url().replace(/#.*$/, '');
    page.on('console', (msg) => {
      if (msg.type() === 'error' || /Content Security Policy|csp-violation/i.test(msg.text())) {
        problems.push(`console ${msg.type()} (${where()}): ${msg.text()}`);
      }
    });
    page.on('pageerror', (err) => problems.push(`page error (${where()}): ${err.message}`));
    page.on('response', (res) => {
      if (res.status() >= 400) problems.push(`HTTP ${res.status()} for ${res.url().replace(/[?#].*$/, '')}`);
    });

    // CSP_SMOKE_SHOTS=<dir>: also save screenshots (dark and light) of the new screens.
    const shots = process.env.CSP_SMOKE_SHOTS || '';
    const shoot = async (name) => {
      if (!shots) return;
      mkdirSync(shots, { recursive: true });
      for (const theme of ['dark', 'light']) {
        await page.evaluate((t) => (document.documentElement.dataset.theme = t), theme);
        await page.screenshot({ path: join(shots, `${name}-${theme}.png`) });
      }
      await page.evaluate(() => (document.documentElement.dataset.theme = 'dark'));
    };
    const step = async (name, fn) => {
      const before = problems.length;
      await fn();
      await page.waitForTimeout(300);
      console.log(`  ${problems.length === before ? 'ok  ' : 'FAIL'} ${name}`);
    };

    // The first-run picker's local scan is answered here: the real scan
    // probes loopback ports this check must not touch.
    await page.route('**/api/models/local-scan*', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ hosts: [], runtimes: [{ label: 'Ollama', provider: 'ollama', runtime: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', addable: true, models: [{ id: 'llama3.2:3b' }] }], ms: 1 }),
      }),
    );
    await step('sign in with a one-time link', async () => {
      await page.goto(link);
      await page.locator('.side-nav-item[data-view="chat"]').waitFor({ state: 'visible', timeout: 15_000 });
    });
    await step('first-run picker: subscription, API key and local model screens', async () => {
      const dlg = page.locator('#picker-dialog .first-run');
      await dlg.waitFor({ state: 'visible', timeout: 10_000 });
      await shoot('first-run');
      for (const choice of ['cli', 'api', 'local']) {
        await page.locator(`[data-fr-choose="${choice}"]`).click();
        await page.locator(`.first-run[data-first-run="${choice}"]`).waitFor({ timeout: 10_000 });
        if (choice === 'cli') await page.locator('.first-run .health-pill').first().waitFor({ timeout: 5000 }).catch(() => {});
        if (choice === 'api') await page.locator('#fr-api-key').waitFor();
        if (choice === 'local') await page.locator('[data-fr-local]').first().waitFor({ timeout: 10_000 });
        await page.locator('.first-run [data-fr-choose="choose"]').click();
      }
      await page.locator('[data-fr-skip]').click();
      await page.locator('#picker-dialog').waitFor({ state: 'hidden', timeout: 5000 });
    });
    // Make sure a violation would be noticed: an injected inline script must
    // be blocked and reported, then that expected report is dropped.
    {
      const before = problems.length;
      await page.evaluate(() => {
        const s = document.createElement('script');
        s.textContent = 'window.__cspSmokeInline = 1';
        document.body.append(s);
      });
      await page.waitForTimeout(300);
      const caught = problems.splice(before).filter((p) => /csp-violation|Content Security Policy/i.test(p));
      const ran = await page.evaluate(() => window.__cspSmokeInline === 1);
      if (!caught.length || ran) problems.push('self-test: an injected inline script was not blocked and reported');
      console.log(`  ${caught.length && !ran ? 'ok  ' : 'FAIL'} violation detector (inline script blocked)`);
    }
    await step('update notice shows release notes as text', async () => {
      const card = page.locator('#update-banner .update-card').first();
      await card.waitFor({ state: 'visible', timeout: 10_000 });
      const title = await card.locator('.update-title').textContent();
      if (title !== 'Virelia 9.9.9 is available') problems.push(`update notice title: ${title}`);
      await card.locator('summary').click();
      const notes = await card.locator('.update-pre').first().textContent();
      if (notes !== HOSTILE_NOTES) problems.push('update notes were not shown verbatim as text');
      if ((await page.locator('#update-banner img, #update-banner script').count()) || (await page.evaluate(() => window.__updXss))) {
        problems.push('update notes were rendered as HTML');
      }
      await card.getByRole('button', { name: 'How to update' }).click();
      await card.locator('.update-howto .update-pre').waitFor({ state: 'visible' });
      await card.getByRole('button', { name: 'Later' }).click();
      await page.locator('#update-banner').waitFor({ state: 'hidden', timeout: 5000 });
    });
    for (const view of ['code', 'connections', 'settings', 'chat']) {
      await step(`open ${view}`, async () => {
        await page.locator(`.side-nav-item[data-view="${view}"]`).click();
      });
    }
    await step('provider health panel', async () => {
      await page.locator('.side-nav-item[data-view="connections"]').click();
      await page.locator('#provider-health .health-table, #provider-health .empty-inline').first().waitFor({ timeout: 10_000 });
      await page.locator('#btn-refresh-health').click();
      await shoot('provider-health');
    });
    await step('Settings > Notifications', async () => {
      await page.locator('.side-nav-item[data-view="settings"]').click();
      await page.locator('.seg-tab[data-stab="notifications"]').click();
      await page.locator('#notify-panel [data-notify-key="approval"]').waitFor({ state: 'attached', timeout: 10_000 });
      await page.locator('#notify-device-state').waitFor();
      await shoot('notifications');
    });
    await step('open Settings > About', async () => {
      await page.locator('.side-nav-item[data-view="settings"]').click();
      await page.locator('.seg-tab[data-stab="about"]').click();
      await page.locator('#about-version').filter({ hasText: 'Version 1.' }).waitFor({ timeout: 5000 });
      await page.locator('#about-update-settings').waitFor({ state: 'visible' });
      await page.locator('.side-nav-item[data-view="chat"]').click();
    });
    await step('open the seeded chat', async () => {
      await page.locator(`[data-session-id="${sessionId}"]`).first().click();
    });
    await step('error card: plain message, Details, actions, Retry next to Regenerate', async () => {
      const card = page.locator('.err-card[data-error-kind="auth"]');
      await card.waitFor({ state: 'visible', timeout: 10_000 });
      await card.locator('summary').click();
      await card.scrollIntoViewIfNeeded();
      await shoot('error-card');
      const details = await card.locator('.err-details pre').textContent();
      if (!details.includes('<b>not html</b>')) problems.push('error details were not shown as text');
      if (!(await card.locator('[data-err-action="connections"]').count())) problems.push('auth error has no "Open connection settings" action');
      const turn = page.locator('article[data-msg-id="a2"]');
      if (!(await turn.locator('[data-retry-same]').count()) || !(await turn.locator('[data-retry-deep]').count())) problems.push('Retry / Regenerate buttons missing');
    });
    await step('render the HTML artifact preview', async () => {
      await page.locator('#btn-artifacts').click();
      await page.locator('#art-preview-btn').click();
      const frame = page.frameLocator('#artifact-frame');
      await frame.locator('body[data-ran="yes"]').waitFor({ timeout: 10_000 });
      const text = await frame.locator('#title').textContent();
      if (text !== 'Artifact ran') problems.push(`artifact script did not run (title: ${text})`);
    });
    await step('render the SVG artifact preview', async () => {
      await page.locator('[data-art-idx="1"]').click();
      await page.frameLocator('#artifact-frame').locator('svg circle').waitFor({ timeout: 10_000 });
    });
    await step('reload with the saved session', async () => {
      await page.reload();
      await page.locator('.side-nav-item[data-view="chat"]').waitFor({ state: 'visible', timeout: 15_000 });
    });

    await step('sign in with the passphrase', async () => {
      await page.evaluate(() => localStorage.clear());
      await page.reload();
      await page.locator('#auth-password-input').fill(passphrase);
      await page.locator('#password-form button[type="submit"]').click();
      await page.locator('.side-nav-item[data-view="chat"]').waitFor({ state: 'visible', timeout: 15_000 });
      // Storage was cleared, so the first-run picker shows again.
      await page.locator('#picker-dialog .first-run').waitFor({ state: 'visible', timeout: 10_000 });
      await page.locator('[data-fr-skip]').click();
    });

    const picker = await context.newPage();
    picker.on('console', (msg) => {
      if (msg.type() === 'error') problems.push(`console error (desktop picker): ${msg.text()}`);
    });
    picker.on('pageerror', (err) => problems.push(`page error (desktop picker): ${err.message}`));
    await picker.addInitScript(() => {
      window.vireliaDesktop = { getConfig: async () => ({ serverUrl: 'http://127.0.0.1:8788' }), connect: async () => ({ ok: true }) };
    });
    const before = problems.length;
    await picker.goto(pathToFileURL(join(root, 'desktop', 'connect.html')).toString());
    await picker.waitForFunction(() => document.getElementById('url').value !== '');
    await picker.waitForTimeout(300);
    console.log(`  ${problems.length === before ? 'ok  ' : 'FAIL'} desktop server picker`);

    // ---------------- hosted mode: sign-in, invite link, member account
    await context.close();
    server.kill('SIGTERM');
    await new Promise((r) => (server.exitCode !== null ? r() : server.once('exit', r)));
    await hostedPhase({ browser, problems, tmp, step: async (name, fn) => {
      const before = problems.length;
      await fn();
      console.log(`  ${problems.length === before ? 'ok  ' : 'FAIL'} ${name}`);
    } });

    if (stubbed.size) console.log(`  (answered locally, not fetched: ${[...stubbed].join(', ')})`);
  } catch (err) {
    problems.push(`check aborted: ${err.message}`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (server.exitCode === null) server.kill('SIGTERM');
    await new Promise((r) => (server.exitCode !== null ? r() : server.once('exit', r)));
    if (hostedServer && hostedServer.exitCode === null) {
      hostedServer.kill('SIGTERM');
      await new Promise((r) => (hostedServer.exitCode !== null ? r() : hostedServer.once('exit', r)));
    }
    rmSync(tmp, { recursive: true, force: true });
  }

  if (problems.length) {
    console.error(`csp-smoke: ${problems.length} problem(s):`);
    for (const p of problems) console.error(`  - ${p}`);
    if (process.env.CSP_SMOKE_VERBOSE) console.error(serverLog);
    return 1;
  }
  console.log('csp-smoke: no CSP violations or console errors');
  return 0;
}

process.exitCode = await main();
