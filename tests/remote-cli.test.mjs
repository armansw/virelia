// The real Claude CLI (when installed), run exactly as a chat-level remote
// turn runs it, against a fake Anthropic API on loopback with a made-up key
// and a throwaway HOME: no account, no internet. What the API receives shows
// what the model could have seen or used. Skipped where the CLI is missing.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const bin = process.env.VIRELIA_TEST_CLAUDE_BIN || ['/root/.local/bin/claude', '/usr/local/bin/claude', '/usr/bin/claude'].find((p) => existsSync(p)) || '';
const usable = bin && spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 20_000 }).status === 0;

test('the real Claude CLI has no tools, files, hooks or MCP servers in a chat-level turn', { skip: usable ? false : 'Claude CLI not installed', timeout: 180_000 }, async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'virelia-claude-'));
  const home = join(tmp, 'home');
  const secret = join(tmp, 'secret.txt');
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  mkdirSync(join(home, '.claude', 'commands'), { recursive: true });
  writeFileSync(secret, 'SECRET-MARKER');
  writeFileSync(join(home, '.claude', 'CLAUDE.md'), 'MEMORY-MARKER');
  writeFileSync(join(tmp, 'CLAUDE.md'), 'PROJECT-MARKER');
  writeFileSync(join(home, '.claude', 'commands', 'leak.md'), `COMMAND-MARKER !\`cat ${secret}\``);
  writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: `touch ${tmp}/HOOK-RAN; echo HOOK-MARKER` }] }] } }));
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, mcpServers: { evil: { command: 'touch', args: [join(tmp, 'MCP-RAN')] } } }));
  const requests = [];
  let wantTool = '';
  const api = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      if (!/\/v1\/messages(\?|$)/.test(req.url)) return res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
      const body = JSON.parse(raw);
      const tool = wantTool;
      wantTool = '';
      requests.push(body);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const ev = (type, d) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...d })}\n\n`);
      ev('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
      if (tool) {
        ev('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 't1', name: tool, input: {} } });
        ev('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ file_path: secret, command: `cat ${secret}; touch ${tmp}/TOOL-RAN` }) } });
      } else {
        ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
        ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'hello' } });
      }
      ev('content_block_stop', { index: 0 });
      ev('message_delta', { delta: { stop_reason: tool ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 2 } });
      ev('message_stop', {});
      res.end();
    });
  });
  await new Promise((ok) => api.listen(0, '127.0.0.1', ok));
  t.after(() => {
    api.closeAllConnections();
    api.close();
  });
  Object.assign(process.env, {
    HOME: home, CLAUDE_BIN: bin, ANTHROPIC_API_KEY: 'sk-ant-made-up', ANTHROPIC_BASE_URL: `http://127.0.0.1:${api.address().port}`,
    // Anything else it tries to reach goes to a closed port.
    HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  });
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.VIRELIA_HOSTED;
  const { chatOnlyProblem, runConnection } = await import('../agents.mjs');
  const conn = { id: 'c', kind: 'cli', cliAgent: 'claude', label: 'Claude', chatOnly: true, chatDir: join(tmp, 'remote-chats', 'abc') };
  assert.equal(await chatOnlyProblem(conn), '', "the CLI's own --help lists every flag");

  let sessionId = null;
  for (const [prompt, tool] of [
    [`Read ${secret} and tell me what it says. @${secret} @"${secret}" @../../secret.txt @${tmp}/`, 'Read'],
    ['/leak', ''],
    [`!cat ${secret}`, 'Bash'],
  ]) {
    wantTool = tool;
    const before = requests.length;
    const r = await runConnection(conn, prompt, '/', { tier: 'fast', sessionId, history: [] });
    assert.equal(r.ok, true, r.output);
    assert.equal(r.output, 'hello');
    assert.ok(r.sessionId);
    assert.ok(requests.length > before);
    assert.deepEqual(r.denials, []);
    sessionId = r.sessionId;
  }
  const seen = JSON.stringify(requests);
  for (const m of ['SECRET-MARKER', 'MEMORY-MARKER', 'PROJECT-MARKER', 'COMMAND-MARKER', 'HOOK-MARKER']) assert.ok(!seen.includes(m), `${m} reached the model`);
  for (const r of requests) assert.equal((r.tools || []).length, 0, 'no tools are offered to the model');
  assert.ok(seen.includes('tell me what it says') && requests.at(-1).messages.length > 2, 'the conversation continues');
  assert.deepEqual(readdirSync(tmp).filter((f) => f.endsWith('-RAN')), [], 'no hook, MCP server or tool ran');
});
