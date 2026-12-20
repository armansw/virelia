// Test helper: boots the web app server on an ephemeral loopback port with a
// throwaway hub directory. Never touches real state or the network.
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { startWebAppServer } from '../webapp-server.mjs';

export async function bootServer(overrides = {}) {
  const hubDir = overrides.hubDir || mkdtempSync(join(tmpdir(), 'virelia-http-'));
  const ws = join(hubDir, 'workspace');
  mkdirSync(ws, { recursive: true });
  const prevCwd = process.env.AGENT_HUB_CWD;
  process.env.AGENT_HUB_CWD = ws;
  const pendingApprovals = overrides.pendingApprovals || new Map();
  const log = console.log;
  console.log = () => {};
  const handle = startWebAppServer({
    port: 0,
    host: '127.0.0.1',
    adminPassword: 'correct horse battery',
    allowedUserId: 'local-admin',
    hubDir,
    filesDir: join(hubDir, 'files'),
    voiceDir: join(hubDir, 'voice'),
    state: { jobs: [], schedules: [] },
    saveState: () => {},
    listProjects: () => [ws],
    isDangerousCommand: () => false,
    extractMediaPaths: () => [],
    saveJobLog: () => '',
    recordJob: () => {},
    pendingApprovals,
    // The update checker never reaches the network in tests, and looks at the
    // throwaway hub directory (not a git checkout) as the install.
    updateFetch: async () => {
      throw new Error('network disabled in tests');
    },
    updateAppDir: hubDir,
    updateAutoStart: false,
    // No background Test-after-save or local health sweeps unless a test asks.
    testOnSave: false,
    localHealthMs: 0,
    ...overrides,
  });
  if (!handle.server.listening) await once(handle.server, 'listening');
  console.log = log;
  const base = `http://127.0.0.1:${handle.server.address().port}`;
  async function call(path, { method = 'GET', token, json, headers = {}, body } = {}) {
    const h = { ...headers };
    if (token) h.Authorization = `Bearer ${token}`;
    if (json !== undefined) h['Content-Type'] = 'application/json';
    const res = await fetch(base + path, { method, headers: h, body: json !== undefined ? JSON.stringify(json) : body });
    const text = await res.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text };
    }
    return { status: res.status, data, headers: res.headers };
  }
  async function login(password = 'correct horse battery') {
    const r = await call('/api/auth', { method: 'POST', json: { password } });
    return r.data.token;
  }
  async function close({ keep = false } = {}) {
    handle.close();
    await new Promise((r) => setTimeout(r, 10));
    if (prevCwd === undefined) delete process.env.AGENT_HUB_CWD;
    else process.env.AGENT_HUB_CWD = prevCwd;
    if (!keep) rmSync(hubDir, { recursive: true, force: true });
  }
  return { handle, hubDir, ws, base, call, login, close, pendingApprovals };
}
