import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  classifyTaskComplexity,
  compactApiHistory,
  compressHandoff,
  isStickyFollowUp,
  parseCodexJsonLine,
  parseDynamicPlan,
  parseGrokStreamLine,
  parsePlan,
  resolveTierModel,
  routeAutoAgent,
  shellQuote,
} from '../agents.mjs';
import { createVaultManager, decryptJson, encryptJson, LOCAL_MODEL_PRESETS, maskSecret } from '../vault.mjs';
import {
  issueAppToken,
  loadSessionsStore,
  saveSessionsStore,
  verifyAppToken,
  verifyTelegramInitData,
} from '../webapp-server.mjs';
import {
  esc,
  extractMediaPaths,
  formatPrettyTrace,
  getContext,
  isDangerousCommand,
  loadState,
  mdToTgHtml,
  pruneOldFiles,
  saveState,
} from '../telegram-bot.mjs';

test('routeAutoAgent routes research to grok and code tasks to codex', () => {
  assert.equal(routeAutoAgent('Research latest vertical drama trends on X'), 'grok');
  assert.equal(routeAutoAgent('Fix bug in src/lib/db.ts and run npm test'), 'codex');
});

test('mdToTgHtml converts headings, bullets, bold, inline code, and fenced code safely', () => {
  const html = mdToTgHtml('## Title\n- **Hello** <world> `x = 1`\n```js\nconst a = "<tag>";\n```');
  assert.match(html, /<b>Title<\/b>/);
  assert.match(html, /• <b>Hello<\/b> &lt;world&gt; <code>x = 1<\/code>/);
  assert.match(html, /<pre>const a = "&lt;tag&gt;";\n<\/pre>/);
  assert.equal(esc('a&b<c>'), 'a&amp;b&lt;c&gt;');
});

test('saveState writes atomically and loadState reads offset & contexts back', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-hub-test-'));
  try {
    const file = join(dir, 'state.json');
    const st = { offset: 42, contexts: {}, jobs: [], schedules: [], lastChatId: 123 };
    const ctx = getContext(st, 123, 99);
    ctx.mode = 'grok';
    ctx.readOnly = true;
    saveState(st, file);
    const loaded = loadState(file);
    assert.equal(loaded.offset, 42);
    assert.equal(getContext(loaded, 123, 99).mode, 'grok');
    assert.equal(getContext(loaded, 123, 99).readOnly, true);
    assert.equal(getContext(loaded, 123, 0).mode, 'auto'); // isolated per topic!
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseGrokStreamLine extracts sessionId, structured thinking/tool/tool_result blocks, and tokens', () => {
  const acc = { trace: '', text: '', final: '', sessionId: null };
  parseGrokStreamLine(JSON.stringify({ type: 'system', model: 'grok-4.7', session_id: 'sess-123' }), acc);
  parseGrokStreamLine(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'thinking' } } }), acc);
  parseGrokStreamLine(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'Checking...' } } }), acc);
  parseGrokStreamLine(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_stop' } }), acc);
  parseGrokStreamLine(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'tool_use', id: 'tu-1', name: 'web_search' } } }), acc);
  parseGrokStreamLine(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{"q":"test"}' } } }), acc);
  parseGrokStreamLine(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_stop' } }), acc);
  parseGrokStreamLine(
    JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'Found 3 matches', is_error: false }] },
    }),
    acc,
  );
  parseGrokStreamLine(JSON.stringify({ type: 'result', result: 'Done!', usage: { input_tokens: 1200, output_tokens: 45 } }), acc);
  assert.equal(acc.sessionId, 'sess-123');
  assert.equal(acc.model, 'grok-4.7');
  assert.equal(acc.blocks.length, 2);
  assert.equal(acc.blocks[0].type, 'thinking');
  assert.equal(acc.blocks[0].text, 'Checking...');
  assert.equal(acc.blocks[1].type, 'tool');
  assert.deepEqual(acc.blocks[1].input, { q: 'test' });
  assert.equal(acc.blocks[1].output, 'Found 3 matches');
  assert.equal(acc.blocks[1].status, 'done');
  assert.equal(acc.tokens.input, 1200);
  assert.equal(acc.final, 'Done!');
});

test('parseCodexJsonLine extracts thread_id, reasoning, exec commands, and agent_message', () => {
  const acc = { trace: '', text: '', final: '', sessionId: null };
  parseCodexJsonLine(JSON.stringify({ type: 'thread.started', thread_id: 'thr-999' }), acc);
  parseCodexJsonLine(JSON.stringify({ type: 'item.completed', item: { type: 'reasoning', text: 'Checking repo' } }), acc);
  parseCodexJsonLine(JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: 'git status' } }), acc);
  parseCodexJsonLine(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'All clean.' } }), acc);
  assert.equal(acc.sessionId, 'thr-999');
  assert.match(acc.trace, /\[thinking\]\nChecking repo/);
  assert.match(acc.trace, /\[exec\] git status/);
  assert.equal(acc.final, 'All clean.');
});

test('parsePlan validates orchestrator JSON plans and rejects invalid input', () => {
  const plan = parsePlan('Here:\n{"strategy":"parallel","reason":"research + code","steps":[{"agent":"grok","task":"check docs"},{"agent":"codex","task":"check repo"}]}');
  assert.equal(plan.strategy, 'parallel');
  assert.equal(plan.steps.length, 2);
  assert.equal(parsePlan('not json'), null);
});

test('formatPrettyTrace formats a clean spaced <pre> block', () => {
  const html = formatPrettyTrace('[thinking]\nChecking repo\n[tool: read_file] {"target_file":"/root/reelruby/README.md"}');
  assert.match(html, /^<pre>\[thinking\]\nChecking repo\n\n\[tool: read_file\]/);
  assert.match(html, /<\/pre>$/);
});

test('isDangerousCommand flags destructive shell commands and allows safe ones', () => {
  assert.equal(isDangerousCommand('rm -rf /root/foo'), true);
  assert.equal(isDangerousCommand('systemctl restart reelruby'), true);
  assert.equal(isDangerousCommand('git push --force'), true);
  assert.equal(isDangerousCommand('git status -sb'), false);
  assert.equal(isDangerousCommand('ls -la /root'), false);
});

test('pruneOldFiles enforces maxFiles and maxAgeMs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-hub-prune-'));
  try {
    for (let i = 0; i < 5; i++) {
      const f = join(dir, `job-${i}.log`);
      writeFileSync(f, 'x');
      const t = new Date(Date.now() - i * 3600_000);
      utimesSync(f, t, t);
    }
    const removed = pruneOldFiles(dir, { maxFiles: 3, maxAgeMs: 86400_000 });
    assert.equal(removed, 2);
    assert.equal(readdirSync(dir).length, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('extractMediaPaths resolves absolute, cwd-relative, and Grok session media files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-hub-media-'));
  try {
    const cwd = join(dir, 'work');
    const grokHome = join(dir, '.grok');
    const sid = 'sess-abc';
    const sessionImages = join(grokHome, 'sessions', encodeURIComponent(cwd), sid, 'images');
    const sessionVideos = join(grokHome, 'sessions', encodeURIComponent(cwd), sid, 'videos');
    mkdirSync(join(cwd, 'out'), { recursive: true });
    mkdirSync(sessionImages, { recursive: true });
    mkdirSync(sessionVideos, { recursive: true });

    const catImg = join(sessionImages, 'cat.jpg');
    const clipVid = join(sessionVideos, 'clip.mp4');
    const cwdImg = join(cwd, 'out', 'chart.png');
    writeFileSync(catImg, 'jpg');
    writeFileSync(clipVid, 'mp4');
    writeFileSync(cwdImg, 'png');

    const paths = extractMediaPaths('The cat photo is saved at `images/cat.jpg` and chart at out/chart.png.', {
      cwd,
      sessionIds: [sid],
      startedAt: Date.now() - 1000,
      grokHome,
    });
    assert.ok(paths.includes(catImg), 'should resolve Grok session-relative images/cat.jpg');
    assert.ok(paths.includes(cwdImg), 'should resolve cwd-relative out/chart.png');
    assert.ok(paths.includes(clipVid), 'should detect newly created Grok session video');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyTelegramInitData validates authentic HMAC-SHA256 signatures and rejects wrong users', () => {
  const botToken = '123456:TEST_BOT_TOKEN';
  const authDate = String(Math.floor(Date.now() / 1000));
  const userJson = JSON.stringify({ id: 100000001, first_name: 'TestUser' });
  const dataCheck = `auth_date=${authDate}\nuser=${userJson}`;
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
  const hash = createHmac('sha256', secret).update(dataCheck).digest('hex');
  const initData = new URLSearchParams({ auth_date: authDate, user: userJson, hash }).toString();

  assert.equal(verifyTelegramInitData(initData, botToken, 100000001).ok, true);
  assert.equal(verifyTelegramInitData(initData, botToken, 999999).ok, false);
  const badHash = (hash.startsWith('0') ? 'f' : '0') + hash.slice(1);
  const badInitData = new URLSearchParams({ auth_date: authDate, user: userJson, hash: badHash }).toString();
  assert.equal(verifyTelegramInitData(badInitData, botToken, 100000001).ok, false);

  const tok = issueAppToken(100000001, botToken);
  assert.equal(verifyAppToken(tok, botToken, 100000001)?.uid, '100000001');
  assert.equal(verifyAppToken(tok, botToken, 999999), null);
});

test('sessions store persists and reloads messages cleanly', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-hub-sess-'));
  try {
    const file = join(dir, 'sessions.json');
    saveSessionsStore({ sessions: [{ id: 'abc', title: 'Test', messages: [{ id: 'm1', role: 'user', text: 'hi' }] }] }, file);
    const loaded = loadSessionsStore(file);
    assert.equal(loaded.sessions.length, 1);
    assert.equal(loaded.sessions[0].messages[0].text, 'hi');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('vault encrypts API keys with AES-256-GCM and isolates multi-user profiles & invites', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-hub-vault-'));
  try {
    const secret = 'test-vault-secret-123';
    const enc = encryptJson({ apiKey: 'sk-super-secret-9999' }, secret);
    assert.ok(!enc.includes('sk-super-secret-9999'), 'plaintext key must not appear in ciphertext');
    assert.equal(decryptJson(enc, secret).apiKey, 'sk-super-secret-9999');
    assert.equal(maskSecret('sk-proj-1234567890abcd'), 'sk-pr••••abcd');

    const vm = createVaultManager({ hubDir: dir, adminUserId: '100', secret });
    assert.equal(vm.getUser('100').role, 'admin');

    // Invite-only policy blocks uninvited user into pending state
    const pendingReg = vm.registerOrUpdateUser({ id: 200, first_name: 'Alice' });
    assert.equal(pendingReg.user.status, 'pending');

    // Valid invite activates new user
    const inv = vm.createInvite({ maxUses: 2 });
    const activeReg = vm.registerOrUpdateUser({ id: 200, first_name: 'Alice' }, { inviteCode: inv.code });
    assert.equal(activeReg.user.status, 'active');

    // User 200 adds encrypted OpenRouter key; Admin 100 does not see it
    vm.upsertConnection('200', {
      label: 'Alice OpenRouter',
      kind: 'openai_compat',
      provider: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      model: 'openai/gpt-4.1',
      apiKey: 'sk-or-alice-secret-key',
    });
    const aliceProfile = vm.getUserProfile('200');
    const adminProfile = vm.getUserProfile('100');
    assert.ok(aliceProfile.connections.some((c) => c.label === 'Alice OpenRouter'));
    assert.ok(!adminProfile.connections.some((c) => c.label === 'Alice OpenRouter'));

    // Dynamic plan parser validates custom connection IDs
    const customId = aliceProfile.connections.find((c) => c.label === 'Alice OpenRouter').id;
    const plan = parseDynamicPlan(
      JSON.stringify({ strategy: 'single', reason: 'best match', steps: [{ agent: customId, task: 'hello' }] }),
      new Set([customId]),
    );
    assert.equal(plan?.steps[0].agent, customId);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('classifyTaskComplexity and resolveTierModel optimize model selection and avoid fable by default', () => {
  const simple = classifyTaskComplexity('Check disk space and ram');
  assert.equal(simple.tier, 'fast');
  assert.equal(simple.skipPlanner, true);

  const coding = classifyTaskComplexity('Fix the pagination bug in src/api/episodes.ts and update unit tests');
  assert.equal(coding.tier, 'balanced');
  assert.equal(coding.skipPlanner, true);

  const deep = classifyTaskComplexity('Perform a thorough security audit and architecture review for race conditions in checkout');
  assert.equal(deep.tier, 'deep');

  const multi = classifyTaskComplexity('Research Stripe vs Paddle pricing online and also implement the webhook handler in src/billing.ts');
  assert.equal(multi.skipPlanner, false);

  assert.equal(resolveTierModel('claude', 'fast').model, 'haiku');
  assert.equal(resolveTierModel('claude', 'balanced').model, 'sonnet');
  assert.equal(resolveTierModel('claude', 'deep').model, 'opus');
  assert.notEqual(resolveTierModel('claude', 'deep').model, 'fable');
  assert.equal(resolveTierModel('grok', 'fast').model, 'grok-4.7-build-fast');
  assert.equal(resolveTierModel('grok', 'fast').effort, 'low');
  assert.equal(resolveTierModel('codex', 'fast').model, 'gpt-6-luna');
  assert.equal(resolveTierModel('codex', 'balanced').model, 'gpt-6.2-sol');

  const compacted = compactApiHistory(
    Array.from({ length: 8 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: `Turn ${i} content` })),
  );
  // History that fits is sent whole (budgeting is covered in context.test.mjs).
  assert.equal(compacted.length, 8);
  assert.equal(compacted[7].content, 'Turn 7 content');
  assert.ok(compressHandoff('x'.repeat(8000), 1000).length <= 1020);
  assert.equal(isStickyFollowUp('now add tests for it'), true);
  assert.equal(isStickyFollowUp('make it darker'), true);
  assert.equal(isStickyFollowUp('generate a photo of a red sports car'), false);
});

test('unified subscriptions include all 4 slots and servers vault generates encrypted SSH keypairs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-hub-srv-'));
  try {
    const vm = createVaultManager({ hubDir: dir, adminUserId: '100', secret: 'srv-secret-xyz' });
    const prof = vm.getUserProfile('100');
    const subs = prof.connections.filter((c) => c.category === 'subscription');
    assert.deepEqual(
      subs.map((c) => c.id),
      ['cli-grok', 'cli-codex', 'cli-claude', 'antigravity-local'],
    );
    assert.equal(prof.servers.length, 1);
    assert.equal(prof.servers[0].id, 'local');

    // Add remote SSH server with auto-generated Ed25519 keypair
    const { server } = vm.upsertServer('100', {
      label: 'Prod Box',
      host: '203.0.113.10',
      username: 'ubuntu',
      port: 2222,
      defaultCwd: '/srv/app',
      generateKey: true,
    });
    assert.match(server.publicKey, /^ssh-ed25519 /);
    assert.match(server.privateKey, /BEGIN OPENSSH PRIVATE KEY/);

    const safe = vm.sanitizeServerForClient(server);
    assert.equal('privateKey' in safe, false, 'privateKey must never leak to client');
    assert.equal(safe.hasPrivateKey, true);
    assert.equal(safe.publicKey, server.publicKey);

    // Built-in local server cannot be deleted; custom server can
    assert.equal(vm.deleteServer('100', 'local').ok, false);
    assert.equal(vm.deleteServer('100', server.id).ok, true);
    assert.equal(vm.getUserProfile('100').servers.length, 1);

    // shellQuote safely neutralizes single quotes
    assert.equal(shellQuote("it's $(rm -rf /)"), "'it'\\''s $(rm -rf /)'");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('local models integrate alongside subscriptions in vault and orchestrator without requiring API keys', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-hub-local-'));
  try {
    assert.ok(LOCAL_MODEL_PRESETS.some((p) => p.provider === 'ollama'));
    assert.ok(LOCAL_MODEL_PRESETS.some((p) => p.provider === 'lmstudio'));

    const vm = createVaultManager({ hubDir: dir, adminUserId: 'local-admin', secret: 'local-secret-123' });
    const { connection, profile } = vm.upsertConnection('local-admin', {
      provider: 'ollama',
      kind: 'openai_compat',
      label: 'Ollama · qwen2.5-coder:14b',
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: 'qwen2.5-coder:14b',
      role: 'coding',
      enabled: true,
    });
    assert.equal(connection.category, 'local');
    assert.equal(connection.apiKey, '');
    assert.ok(profile.orchestrator.workerIds.includes(connection.id), 'local model should auto-join orchestrator workers');
    assert.ok(profile.connections.some((c) => c.id === 'cli-grok' && c.category === 'subscription'));
    assert.ok(profile.connections.some((c) => c.id === connection.id && c.category === 'local'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
