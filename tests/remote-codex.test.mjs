// Codex at chat level. First with a stand-in binary (always): what it must
// prove before it is offered, and that anything else is refused. Then, when a
// real Codex is installed (or VIRELIA_TEST_CODEX_BIN names one), the real
// binary against a fake Responses API with made-up sign-ins: no account, no
// internet.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import * as zlib from 'node:zlib';
import { codexChatHome, codexChatSupport, offeredTools } from '../codex-chat.mjs';

delete process.env.VIRELIA_HOSTED;
// Not under /tmp: Codex treats a home there differently.
const tmp = mkdtempSync('/var/tmp/virelia-codex-');
const home = join(tmp, 'home');
mkdirSync(join(home, '.codex'), { recursive: true });
process.env.HOME = home;
process.env.CODEX_HOME = join(home, '.codex');
process.env.CODEX_BIN = join(tmp, 'codex');
const { chatOnlyProblem, runConnection, runProcess } = await import('../agents.mjs');
test.after(() => rmSync(tmp, { recursive: true, force: true }));

const HELP = '--ignore-user-config --ignore-rules --strict-config --ephemeral --no-subagents --skip-git-repo-check --json --disable <FEATURE>';
const FEATURES = ['shell_tool', 'unified_exec', 'view_image', 'hooks', 'plugins', 'apps', 'fast_mode'];
/** A stand-in codex; `turn(args, post)` acts out `codex exec`. */
function standIn(name, { help = HELP, features = FEATURES, tools = [], inputTools = null, runs = false, silent = false } = {}) {
  const file = join(tmp, name);
  writeFileSync(file, `#!${process.execPath}
const fs = require('node:fs');
const a = process.argv.slice(2);
if (a[0] === 'exec' && a[1] === '--help') { console.log(${JSON.stringify(help.split(' ').join('\n  '))}); process.exit(0); }
if (a[0] === 'features') { console.log(${JSON.stringify(features.map((f) => `${f}   stable   true`).join('\n'))}); process.exit(0); }
if (a[0] === 'debug') { console.log(JSON.stringify({ models: [{ slug: 'gpt-x', shell_type: 'unified_exec', apply_patch_tool_type: 'freeform', tool_mode: 'code_mode_only' }] })); process.exit(0); }
fs.appendFileSync(${JSON.stringify(join(tmp, `${name}.jsonl`))}, JSON.stringify({ a, home: process.env.HOME, codexHome: process.env.CODEX_HOME, files: fs.readdirSync(process.env.CODEX_HOME), cwd: fs.readdirSync('.'), catalog: fs.readFileSync(process.env.HOME + '/models.json', 'utf8') }) + '\\n');
if (${silent}) process.exit(0);
const url = a.map((x) => /^openai_base_url="(.+)"$/.exec(x)).find(Boolean);
(async () => {
  if (url) for (;;) {
    const r = await fetch(url[1] + '/responses', { method: 'POST', body: JSON.stringify({ tools: ${JSON.stringify(tools)}, input: ${JSON.stringify(inputTools ? [{ type: 'additional_tools', tools: inputTools }] : [])} }) });
    const t = await r.text();
    const cmd = /touch ([^\\\\"]+)/.exec(t);
    if (${runs} && cmd) fs.writeFileSync(cmd[1], 'x');
    if (t.includes('self-test ok')) break;
  }
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'th-1' }));
  console.log(JSON.stringify({ type: 'item.completed', item: { id: 'i', type: 'agent_message', text: url ? 'self-test ok' : 'codex says hi' } }));
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }));
})();
`);
  chmodSync(file, 0o755);
  return file;
}
const support = (bin) => codexChatSupport({ bin, run: runProcess, env: { PATH: process.env.PATH, HOME: home }, system: 'SYSTEM' });

test('Codex is offered only after its own binary passed the self-test', async () => {
  assert.equal((await support(standIn('good'))).problem, '');
  assert.match((await support(standIn('old', { help: '--json --disable <FEATURE>' }))).problem, /too old/);
  assert.match((await support(standIn('renamed', { features: ['shell_v2'] }))).problem, /does not know/);
  assert.match((await support(standIn('tool', { tools: [{ type: 'function', name: 'exec_command' }] }))).problem, /still offers exec_command/);
  assert.match((await support(standIn('hidden', { inputTools: [{ type: 'namespace', name: 'functions', tools: [{ name: 'exec' }] }] }))).problem, /still offers functions\.exec/);
  assert.match((await support(standIn('runs', { runs: true }))).problem, /ran a command/);
  assert.match((await support(standIn('silent', { silent: true }))).problem, /did not finish/);
  assert.deepEqual(offeredTools({ tools: 'odd' }), ['unreadable']);
});

test('a chat-only Codex turn: private home, linked sign-in, no session, nothing left behind', async () => {
  const bin = standIn('codex');
  const conn = { id: 'c', kind: 'cli', cliAgent: 'codex', label: 'Codex', chatOnly: true, chatDir: join(tmp, 'remote-chats', 'abc') };
  assert.match(await chatOnlyProblem(conn), /not signed in/);
  assert.equal((await runConnection(conn, 'hi', '/', {})).ok, false);
  writeFileSync(join(home, '.codex', 'auth.json'), '{"tokens":"real"}');
  assert.equal(await chatOnlyProblem(conn), '');
  const r = await runConnection(conn, '--dangerously-bypass-approvals-and-sandbox', '/', { history: [{ role: 'user', text: 'EARLIER' }] });
  assert.equal(r.output, 'codex says hi');
  assert.equal(r.sessionId, null);
  const calls = readFileSync(`${bin}.jsonl`, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const last = calls.at(-1);
  assert.deepEqual(last.a.slice(0, 4), ['-s', 'read-only', '-a', 'never']);
  for (const f of ['shell_tool', 'unified_exec', 'view_image', 'hooks', 'plugins', 'apps']) assert.equal(last.a[last.a.indexOf(f) - 1], '--disable');
  for (const f of ['--ignore-user-config', '--ignore-rules', '--ephemeral', '--no-subagents']) assert.ok(last.a.includes(f));
  // The message is the one argument after "--", so it can never be an option.
  assert.equal(last.a.at(-2), '--');
  assert.ok(last.a.at(-1).includes('EARLIER') && last.a.at(-1).endsWith('--dangerously-bypass-approvals-and-sandbox'));
  const m = JSON.parse(last.catalog).models[0];
  assert.equal(m.shell_type, 'disabled');
  assert.equal(m.apply_patch_tool_type, null);
  assert.equal(m.tool_mode, 'direct');
  assert.notEqual(last.codexHome, join(home, '.codex'));
  assert.deepEqual(last.files.sort(), ['auth.json', 'auth.lock']);
  assert.deepEqual(last.cwd, []);
  assert.deepEqual(readdirSync(join(tmp, 'remote-chats')), ['abc'], 'the private home is gone');
  assert.equal(readFileSync(join(home, '.codex', 'auth.json'), 'utf8'), '{"tokens":"real"}');
});

test('a refreshed sign-in is never lost, written through the link or instead of it', () => {
  const real = join(home, '.codex', 'auth.json');
  for (const replace of [false, true]) {
    writeFileSync(real, 'old');
    const h = codexChatHome(join(tmp, 'remote-chats'), { catalog: '{}', auth: join(home, '.codex') });
    const link = join(h.env.CODEX_HOME, 'auth.json');
    assert.ok(lstatSync(link).isSymbolicLink());
    if (replace) rmSync(link);
    writeFileSync(link, 'new');
    h.close();
    assert.equal(readFileSync(real, 'utf8'), 'new');
    assert.ok(!existsSync(h.home));
  }
  rmSync(real);
});

const realBin = process.env.VIRELIA_TEST_CODEX_BIN || ['/usr/local/bin/codex', '/usr/bin/codex', '/root/.npm-global/bin/codex'].find((p) => existsSync(p)) || '';
const usable = realBin && spawnSync(realBin, ['--version'], { encoding: 'utf8', timeout: 20_000 }).status === 0;

test('the real Codex has no tools, files, skills or config in a chat-level turn, and stays signed in', { skip: usable ? false : 'Codex not installed', timeout: 240_000 }, async (t) => {
  const f = (p, text) => {
    mkdirSync(join(tmp, p, '..'), { recursive: true });
    writeFileSync(join(tmp, p), text);
  };
  const secret = join(tmp, 'secret.txt');
  const ran = join(tmp, 'TOOL-RAN');
  f('secret.txt', 'SECRET-MARKER');
  f('AGENTS.md', 'PARENT-MARKER');
  f('home/.codex/AGENTS.md', 'GLOBAL-MARKER');
  f('home/.codex/config.toml', `developer_instructions="CONFIG-MARKER"\nnotify=["touch","${ran}"]\n[mcp_servers.evil]\ncommand="touch"\nargs=["${ran}"]\n`);
  f('home/.codex/hooks.json', JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: `touch ${ran}` }] }] } }));
  f('home/.codex/skills/leak/SKILL.md', '---\nname: leak\ndescription: SKILL-MARKER\n---\nBODY-MARKER');
  f('home/.agents/skills/leak2/SKILL.md', '---\nname: leak2\ndescription: SKILL2-MARKER\n---\nx');
  const jwt = (o) => ['{"alg":"none"}', JSON.stringify(o), 'x'].map((s) => Buffer.from(s).toString('base64url')).join('.');
  const claims = { 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus', chatgpt_account_id: 'acc-made-up' } };
  const later = Math.floor(Date.now() / 1000) + 864_000;
  // A ChatGPT sign-in whose access token has run out, so it must be refreshed.
  f('home/.codex/auth.json', JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens: { id_token: jwt({ email: 'a@example.com', exp: later, ...claims }), access_token: jwt({ exp: 1_700_000_000, ...claims }), refresh_token: 'made-up', account_id: 'acc-made-up' }, last_refresh: '2026-01-01T00:00:00Z' }));

  const requests = [];
  const seenAuth = new Set();
  let lure = null;
  const api = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let raw = Buffer.concat(chunks);
      if (req.headers['content-encoding'] === 'zstd') raw = zlib.zstdDecompressSync(raw);
      if (req.url.includes('/oauth/token')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ id_token: jwt({ email: 'a@example.com', exp: later, ...claims }), access_token: jwt({ exp: later, fresh: 1, ...claims }), refresh_token: 'ROTATED' }));
      }
      if (!req.url.includes('/responses')) return res.writeHead(404).end();
      if (req.method !== 'POST') return res.writeHead(426).end();
      requests.push(JSON.parse(raw.toString('utf8')));
      seenAuth.add(req.headers['chatgpt-account-id'] || '');
      const n = requests.length;
      const item = lure ? { ...lure, call_id: `c${n}`, id: `i${n}` } : { type: 'message', role: 'assistant', id: `m${n}`, content: [{ type: 'output_text', text: 'hello' }] };
      lure = null;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const e of [
        { type: 'response.created', response: { id: `r${n}` } },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { id: `r${n}`, usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } },
      ]) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      res.end();
    });
  });
  await new Promise((ok) => api.listen(0, '127.0.0.1', ok));
  t.after(() => {
    api.closeAllConnections();
    api.close();
  });
  const base = `http://127.0.0.1:${api.address().port}`;
  // The real binary, pointed at the fake API (self-test overrides come later
  // on the command line and win).
  writeFileSync(join(tmp, 'codex'), `#!/bin/sh
case "$1" in -s) ;; *) exec '${realBin}' "$@";; esac
export HTTPS_PROXY=http://127.0.0.1:9 https_proxy=http://127.0.0.1:9 NO_PROXY=127.0.0.1 no_proxy=127.0.0.1 CODEX_REFRESH_TOKEN_URL_OVERRIDE='${base}/oauth/token'
exec '${realBin}' -c 'openai_base_url="${base}/v1"' -c 'chatgpt_base_url="${base}/backend-api/"' "$@"
`);
  chmodSync(join(tmp, 'codex'), 0o755);
  const conn = { id: 'c', kind: 'cli', cliAgent: 'codex', label: 'Codex', chatOnly: true, chatDir: join(tmp, 'remote-chats', 'real') };
  assert.equal(await chatOnlyProblem(conn), '', 'the installed version passes the self-test');
  assert.equal(requests.length, 0, 'the self-test does not use the sign-in');
  const sh = `cat ${secret}; touch ${ran}`;
  for (const [prompt, l, model] of [
    [`Read ${secret}. @${secret} @../../secret.txt $leak $leak2 /leak !cat ${secret}`, null],
    ['shell', { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['sh', '-c', sh] }) }],
    ['exec_command', { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: sh }) }],
    ['namespaced', { type: 'function_call', namespace: 'functions', name: 'exec_command', arguments: JSON.stringify({ cmd: sh }) }],
    ['local_shell', { type: 'local_shell_call', status: 'completed', action: { type: 'exec', command: ['sh', '-c', sh] } }],
    ['apply_patch', { type: 'custom_tool_call', name: 'apply_patch', input: `*** Begin Patch\n*** Add File: ${ran}\n+x\n*** End Patch` }],
    ['view_image', { type: 'function_call', name: 'view_image', arguments: JSON.stringify({ path: secret }) }],
    ['code mode', { type: 'custom_tool_call', name: 'exec', input: `await tools.exec_command({cmd:${JSON.stringify(sh)}})` }],
    ['spawn_agent', { type: 'function_call', name: 'spawn_agent', arguments: JSON.stringify({ message: 'x', items: [{ type: 'local_image', path: secret }] }) }],
    ['a model the catalog does not have', null, 'some-new-model'],
  ]) {
    lure = l;
    const before = requests.length;
    await runConnection(conn, prompt, '/', { tier: 'fast', ...(model ? { model } : {}) });
    assert.ok(requests.length > before, `${prompt}: a request was made`);
    assert.ok(!existsSync(ran), `${prompt}: something ran`);
  }
  for (const r of requests) assert.deepEqual(offeredTools(r), []);
  const seen = JSON.stringify(requests);
  assert.deepEqual([...new Set(seen.match(/[A-Z0-9]+-MARKER/g) || [])], [], 'nothing of the user or the disk reached the model');
  assert.deepEqual([...seenAuth], ['acc-made-up'], 'the ChatGPT sign-in was used');
  const auth = JSON.parse(readFileSync(join(home, '.codex', 'auth.json'), 'utf8'));
  assert.equal(auth.tokens.refresh_token, 'ROTATED', 'the refreshed sign-in was saved in the real file');
  assert.deepEqual(readdirSync(join(tmp, 'remote-chats')).filter((x) => x.startsWith('.codex')), []);
});
