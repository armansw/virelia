import assert from 'node:assert/strict';
import test from 'node:test';
import { parseLocalToolCall } from '../webapp-server.mjs';
import { detectApprovalBlocked, hasRepetitionLoop } from '../agents.mjs';

test('parseLocalToolCall handles multiline [BASH: ...] with Python heredoc and inner brackets', () => {
  const raw = `[BASH: python3 - <<'EOF'
addr="bc1qexjlaf7s857q9xlt3dhp64h9xsf6prjtdnr3m6"
GEN=[0x3b6e20c8, 0x26508e6d]
print(len(addr), GEN[0])
EOF]`;
  const call = parseLocalToolCall(raw, { allowWeb: true, allowWrite: true });
  assert.equal(call?.type, 'bash');
  assert.ok(call.command.includes('GEN=[0x3b6e20c8, 0x26508e6d]'));
  assert.ok(call.command.endsWith('EOF'));
});

test('parseLocalToolCall handles [BASH]...[/BASH], fenced blocks, and unclosed [BASH]', () => {
  const fenced = "```bash\n[BASH]\n```sh\nls -la\n```\n[/BASH]\n```";
  const c1 = parseLocalToolCall(fenced);
  assert.equal(c1?.type, 'bash');
  assert.equal(c1.command, 'ls -la');

  const unclosed = "[BASH]\npython3 -c 'print(42)'";
  const c2 = parseLocalToolCall(unclosed);
  assert.equal(c2?.type, 'bash');
  assert.equal(c2.command, "python3 -c 'print(42)'");
});

test('parseLocalToolCall handles [WRITE_FILE], [READ_FILE], [WEB_SEARCH], and respects permissions', () => {
  const w = parseLocalToolCall("[WRITE_FILE: `src/app.py`]\n```python\nprint('hi')\n```\n[/WRITE_FILE]");
  assert.deepEqual(w, { type: 'write', path: 'src/app.py', content: "print('hi')" });

  assert.equal(parseLocalToolCall(w ? "[WRITE_FILE: a.py]\nx\n[/WRITE_FILE]" : '', { allowWrite: false }), null);
  assert.equal(parseLocalToolCall('[BASH: ls]', { allowWrite: false }), null);

  assert.deepEqual(parseLocalToolCall('[READ_FILE: `README.md`]'), { type: 'read', path: 'README.md' });
  assert.deepEqual(parseLocalToolCall('[WEB_SEARCH: "rust async runtime"]'), { type: 'web', query: 'rust async runtime' });
  assert.equal(parseLocalToolCall('[WEB_SEARCH: test]', { allowWeb: false }), null);

  assert.equal(parseLocalToolCall('Here is a normal explanation with no tool tags.'), null);
});

test('detectApprovalBlocked catches headless Codex/Claude approval rejections', () => {
  assert.equal(detectApprovalBlocked('The website deployment is still blocked. Automatic approval rejected the production upload and server configuration change.'), true);
  assert.equal(detectApprovalBlocked('This action requires explicit user approval before modifying /etc/caddy/Caddyfile.'), true);
  assert.equal(detectApprovalBlocked('Retried. Automatic approval failed again before deployment could start.'), true);
  assert.equal(detectApprovalBlocked('Retried. The approval system rejected the deployment again. No production changes were made.'), true);
  assert.equal(detectApprovalBlocked('Deployment completed cleanly and all checks passed.'), false);
});

test('hasRepetitionLoop catches DeepSeek alternating think loops without false positives on normal text', () => {
  const thinkLoop = [
    "Wait I emitted `[BASH: python3 - <<'EOF']? Let's scroll:",
    "The transcript says I emitted `[BASH: python3 - <<'EOF']?",
    "Actually I emitted `[BASH: python3 - <<'EOF']? Let's scroll:",
    "Wait I emitted `[BASH: python3 - <<'EOF']? The transcript says:",
    "The transcript says I emitted `[BASH: python3 - <<'EOF']?",
    "Wait I emitted `[BASH: python3 - <<'EOF']? Let's scroll:",
  ].join(' ');
  assert.equal(hasRepetitionLoop(thinkLoop), true);

  const lineLoop = Array(6).fill('Let me double-check the exact file path before editing.').join('\n');
  assert.equal(hasRepetitionLoop(lineLoop), true);

  const normalCode = `
function fibonacci(n) {
  if (n <= 1) return n;
  let a = 0, b = 1;
  for (let i = 2; i <= n; i++) {
    const next = a + b;
    a = b;
    b = next;
  }
  return b;
}
console.log(fibonacci(10), fibonacci(15), fibonacci(20));
`.repeat(1);
  assert.equal(hasRepetitionLoop(normalCode), false);
});
