import {
  closeSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';

export function stripOuterFence(s) {
  const t = String(s || '').trim();
  const m = t.match(/^```[^\r\n]*\r?\n([\s\S]*?)\r?\n?```$/);
  return m ? m[1] : t;
}

function cleanArg(s) {
  return String(s || '').trim().replace(/^`+|`+$/g, '').replace(/^["']|["']$/g, '').trim();
}

export const TOOL_TAG_RE = /\[(?:BASH|WRITE_FILE|EDIT_FILE|READ_FILE|LIST_DIR|GREP|WEB_SEARCH|LOAD_SKILL|SUBAGENT|SUBAGENTS)\b/i;

/**
 * Strict classifier for genuinely no-risk, read-only shell commands that local
 * models should be able to execute automatically without blocking for approval.
 *
 * Security invariants:
 * - Rejects any command containing shell redirections (>, >>, <, <>), command
 *   substitution ($(), backticks), subshells, process substitution, newlines,
 *   backgrounding (&), eval/exec, or chained/piped mutating commands.
 * - Splits only on safe `|` or `&&` / `;` segments and verifies EVERY segment
 *   starts with an allowlisted read-only command and carries no dangerous flags
 *   (e.g. `find -exec` / `-delete`, `sed -i`, `git push`/`reset`/`clean`).
 * - Never auto-runs commands that print secrets/env (`env`, `printenv`, `set`).
 */
const SAFE_SIMPLE_BINS = new Set([
  'ls', 'll', 'la', 'pwd', 'cat', 'head', 'tail', 'wc', 'nl', 'tac', 'rev',
  'stat', 'file', 'tree', 'basename', 'dirname', 'realpath', 'readlink',
  'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'fd',
  'df', 'du', 'free', 'uptime', 'uname', 'hostname', 'date', 'whoami', 'id',
  'which', 'type', 'command', 'whereis', 'ps', 'pgrep', 'ss', 'lsof', 'lsblk', 'lscpu', 'nproc', 'nvidia-smi',
  'echo', 'printf', 'true', 'false', 'test', 'expr', 'seq',
  'sort', 'uniq', 'cut', 'tr', 'paste', 'column', 'fmt', 'fold', 'jq', 'yq',
  'diff', 'cmp', 'comm', 'md5sum', 'sha256sum', 'sha1sum', 'cksum',
]);

const SAFE_GIT_SUBCOMMANDS = new Set([
  'status', 'diff', 'log', 'show', 'branch', 'tag', 'rev-parse', 'describe',
  'ls-files', 'ls-tree', 'blame', 'shortlog', 'reflog', 'remote', 'config',
  'grep', 'cat-file', 'merge-base', 'rev-list', 'count-objects', 'check-ignore',
]);

const SAFE_SYSTEMCTL_SUBCOMMANDS = new Set([
  'status', 'is-active', 'is-enabled', 'is-failed', 'list-units', 'list-unit-files', 'list-timers', 'show', 'cat',
]);

const SAFE_DOCKER_SUBCOMMANDS = new Set(['ps', 'images', 'info', 'version', 'inspect', 'logs', 'stats', 'top', 'network', 'volume']);

const SAFE_PM_VERSION_BINS = new Set(['node', 'npm', 'npx', 'pnpm', 'yarn', 'bun', 'python', 'python3', 'pip', 'pip3', 'uv', 'cargo', 'rustc', 'go', 'java', 'javac', 'dotnet', 'ruby', 'php', 'gcc', 'g++', 'clang', 'make', 'cmake', 'sqlite3', 'ffmpeg', 'curl']);

// Unquoted metacharacters that can redirect, substitute, background, or run arbitrary code.
const UNSAFE_SHELL_META_RE = /[<>`]|(?:\$\()|\$\{|\n|\r|(?:^|[^&])&(?:[^&]|$)|\|\|/;

function hasUnquotedVarExpansion(cmd) {
  let quote = null;
  let escaped = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else if (quote === '"' && ch === '$' && /[A-Za-z_@*#?$!0-9{(]/.test(cmd[i + 1] || '')) return true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '$' && /[A-Za-z_@*#?$!0-9{(]/.test(cmd[i + 1] || '')) return true;
  }
  return false;
}

function splitShellSegments(cmd) {
  const segments = [];
  let cur = '';
  let quote = null;
  let escaped = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      cur += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '|' && cmd[i + 1] !== '|') {
      segments.push(cur.trim());
      cur = '';
      continue;
    }
    if (ch === '&' && cmd[i + 1] === '&') {
      segments.push(cur.trim());
      cur = '';
      i++;
      continue;
    }
    if (ch === ';') {
      segments.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (quote) return null; // unclosed quote -> reject
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

function tokenizeSegment(seg) {
  const tokens = [];
  let cur = '';
  let quote = null;
  let escaped = false;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (quote) return null;
  if (cur) tokens.push(cur);
  return tokens;
}

function isSafeSegment(seg) {
  const tokens = tokenizeSegment(seg);
  if (!tokens || !tokens.length) return false;
  // Reject leading env assignments (e.g. LD_PRELOAD=... ls)
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) return false;

  const bin = basename(tokens[0]);
  const args = tokens.slice(1);
  const argsLower = args.map((a) => a.toLowerCase());

  // Never allow reading sensitive private files via quick safe commands outside cwd
  const sensitivePathRe = /(?:^|\/)(?:\.ssh\/id_|id_rsa|id_ed25519|\.virelia-keys\.json|profile\.enc\.json|auth-sessions\.json|\.env(?:\.|$)|shadow|gshadow|credentials\.json|auth\.json)$/i;
  if (args.some((a) => sensitivePathRe.test(a))) return false;

  if (bin === 'find') {
    const badFind = new Set(['-exec', '-execdir', '-ok', '-okdir', '-delete', '-fprint', '-fprint0', '-fprintf', '-fls']);
    if (argsLower.some((a) => badFind.has(a))) return false;
    return true;
  }

  if (bin === 'sed') {
    // Only allow non-in-place sed without write/execute commands
    if (args.some((a) => /^-i|^--in-place/.test(a) || /^-[a-zA-Z]*i/.test(a))) return false;
    if (args.some((a) => /(?:^|[;\s])[wWe]\b/.test(a))) return false;
    return true;
  }

  if (bin === 'awk' || bin === 'gawk' || bin === 'mawk') {
    const joined = args.join(' ');
    if (/\bsystem\s*\(|\bgetline\b|\|\s*["']/.test(joined)) return false;
    return true;
  }

  if (bin === 'git') {
    // Strip leading global flags like -C <dir>, --no-pager, -P
    let i = 0;
    while (i < args.length && args[i].startsWith('-')) {
      const f = args[i];
      if (f === '-C' || f === '--git-dir' || f === '--work-tree' || f === '-c') i += 2;
      else i += 1;
    }
    const sub = args[i];
    if (!sub || !SAFE_GIT_SUBCOMMANDS.has(sub)) return false;
    const subArgs = args.slice(i + 1);
    if (sub === 'branch' && subArgs.some((a) => /^(-d|-D|-m|-M|-c|-C|--delete|--move|--copy)$/.test(a))) return false;
    if (sub === 'tag' && subArgs.some((a) => /^(-d|-a|-s|-f|--delete|--annotate)$/.test(a))) return false;
    if (sub === 'remote' && subArgs.length > 0 && !['-v', '--verbose', 'show', 'get-url'].includes(subArgs[0])) return false;
    if (sub === 'config' && !subArgs.some((a) => /^(--get|--get-all|--list|-l|--show-origin)$/.test(a))) return false;
    return true;
  }

  if (bin === 'systemctl') {
    const sub = args.find((a) => !a.startsWith('-'));
    return Boolean(sub && SAFE_SYSTEMCTL_SUBCOMMANDS.has(sub));
  }

  if (bin === 'journalctl') {
    return !args.some((a) => /^(--vacuum|--rotate|--flush|--relinquish-var)/.test(a));
  }

  if (bin === 'docker') {
    const sub = args.find((a) => !a.startsWith('-'));
    if (!sub || !SAFE_DOCKER_SUBCOMMANDS.has(sub)) return false;
    if ((sub === 'network' || sub === 'volume') && !['ls', 'inspect'].includes(args[args.indexOf(sub) + 1])) return false;
    return true;
  }

  if (SAFE_PM_VERSION_BINS.has(bin)) {
    // Allow version/check/read-only inspection invocations
    if (args.length === 1 && /^(-v|-V|--version|--help|-h)$/.test(args[0])) return true;
    if (bin === 'node' && args[0] === '--check' && args.length >= 2) return true;
    if (bin === 'npm' && ['list', 'ls', 'outdated', 'view', 'info', 'root', 'prefix', '--version'].includes(args[0])) return true;
    if ((bin === 'pip' || bin === 'pip3') && ['list', 'show', 'freeze', 'check', '--version'].includes(args[0])) return true;
    if (bin === 'cargo' && ['check', 'metadata', 'tree', '--version'].includes(args[0])) return true;
    if (bin === 'go' && ['version', 'env', 'list'].includes(args[0])) return true;
    return false;
  }

  if (bin === 'xargs') {
    // Only safe if the invoked command inside xargs is itself safe
    const rest = args.filter((a) => !a.startsWith('-'));
    if (!rest.length) return true; // default echo
    return isSafeSegment(rest.join(' '));
  }

  if (SAFE_SIMPLE_BINS.has(bin)) {
    if (bin === 'sort' && args.some((a) => a === '-o' || a.startsWith('--output'))) return false;
    if (bin === 'tee') return false;
    return true;
  }

  return false;
}

export function isSafeReadOnlyCommand(rawCmd) {
  const cmd = String(rawCmd || '').trim();
  if (!cmd || cmd.length > 1000) return false;
  if (UNSAFE_SHELL_META_RE.test(cmd)) return false;
  if (hasUnquotedVarExpansion(cmd)) return false;
  const segments = splitShellSegments(cmd);
  if (!segments || !segments.length || segments.length > 8) return false;
  return segments.every(isSafeSegment);
}

/**
 * Classify whether a command is safe to auto-run in `workspace_auto` mode
 * (safe read-only + local test/build/lint commands without destructive ops).
 */
const WORKSPACE_SAFE_TEST_RE = /^(?:npm\s+(?:test|run\s+(?:test|check|lint|build|typecheck))|npx\s+(?:tsc|vitest|jest|eslint|prettier)\b|node\s+--test\b|pytest\b|python3?\s+-m\s+(?:pytest|unittest|py_compile)\b|cargo\s+(?:test|check|clippy|build)\b|go\s+(?:test|vet|build)\b)/;

export function isSafeWorkspaceCommand(rawCmd, isDangerousFn = null) {
  const cmd = String(rawCmd || '').trim();
  if (!cmd) return false;
  if (isDangerousFn && isDangerousFn(cmd)) return false;
  if (isSafeReadOnlyCommand(cmd)) return true;
  if (UNSAFE_SHELL_META_RE.test(cmd)) return false;
  return WORKSPACE_SAFE_TEST_RE.test(cmd);
}

/**
 * Parse a local-model reply for a single tool invocation tag.
 * Supports:
 *   [READ_FILE: path]
 *   [LIST_DIR: path] (or [LIST_DIR])
 *   [GREP: pattern] or [GREP: pattern | path]
 *   [EDIT_FILE: path]\n<<<OLD\n...\n===\n...\n>>>\n[/EDIT_FILE]
 *   [WRITE_FILE: path]\n...\n[/WRITE_FILE]
 *   [BASH: cmd] / [BASH]\n...\n[/BASH]
 *   [WEB_SEARCH: query]
 *   [LOAD_SKILL: name]
 *   [SUBAGENT: role | task] or [SUBAGENT: role | model | task]
 */
export function parseLocalToolCall(rawOut, { allowWeb = true, allowWrite = true, allowSubagent = true } = {}) {
  const trimmed = String(rawOut || '').trim();
  if (!trimmed) return null;
  const rawText = stripOuterFence(trimmed).trim();

  // Only accept replies that ARE a single tool tag (or have a tiny benign 1-line
  // preamble separated by a blank line right before a standalone tag — never inline
  // tags embedded in prose or quoted from web results / files).
  let text = rawText;
  if (!/^\[(?:BASH|READ_FILE|WRITE_FILE|EDIT_FILE|LIST_DIR|GREP|WEB_SEARCH|LOAD_SKILL|SUBAGENT)/i.test(rawText)) {
    const trailing = rawText.match(
      /(?:^|\r?\n\s*\r?\n)(\[(?:BASH|READ_FILE|WRITE_FILE|EDIT_FILE|LIST_DIR|GREP|WEB_SEARCH|LOAD_SKILL|SUBAGENT)(?::\s*[\s\S]+?\]|\]\s*\r?\n[\s\S]+?\[\/(?:BASH|WRITE_FILE|EDIT_FILE)\]|\]))\s*$/i,
    );
    // Reject if the preamble itself quotes another tag or is long multi-paragraph prose
    if (trailing) {
      const preamble = rawText.slice(0, trailing.index).trim();
      if (preamble.length <= 160 && !TOOL_TAG_RE.test(preamble) && !/summary|page says|result\s*\[\d+\]/i.test(preamble)) {
        text = trailing[1].trim();
      }
    }
  }

  const bashCall = (command) => (command && !TOOL_TAG_RE.test(command) ? { type: 'bash', command } : null);

  if (allowWrite) {
    const mWrite = text.match(/^\[WRITE_FILE:\s*([^\r\n\]]+)\]\s*\r?\n([\s\S]*?)\r?\n?\[\/WRITE_FILE\]$/i);
    if (mWrite) {
      const path = cleanArg(mWrite[1]);
      return path ? { type: 'write', path, content: stripOuterFence(mWrite[2]) } : null;
    }

    const mEdit = text.match(/^\[EDIT_FILE:\s*([^\r\n\]]+)\]\s*\r?\n([\s\S]*?)\r?\n?\[\/EDIT_FILE\]$/i);
    if (mEdit) {
      const path = cleanArg(mEdit[1]);
      const body = stripOuterFence(mEdit[2]);
      const parts = body.match(/^<<<(?:OLD|SEARCH)?\r?\n([\s\S]*?)\r?\n===\r?\n([\s\S]*?)\r?\n>>>(?:NEW|REPLACE)?$/);
      if (path && parts) {
        return { type: 'edit', path, oldString: parts[1], newString: parts[2] };
      }
      return null;
    }

    const mBashClosed = text.match(/^\[BASH\]\s*\r?\n([\s\S]*?)\r?\n?\[\/BASH\]$/i);
    if (mBashClosed) return bashCall(stripOuterFence(mBashClosed[1]).trim());

    const mBashBracket = text.match(/^\[BASH:\s*([\s\S]+)\]$/i);
    if (mBashBracket) {
      const inner = mBashBracket[1];
      return bashCall(/[\r\n]/.test(inner) ? stripOuterFence(inner).trim() : cleanArg(inner));
    }

    const mBashOpen = text.match(/^\[BASH\]\s*\r?\n([\s\S]+)$/i);
    if (mBashOpen && !/\[\/BASH\]/i.test(mBashOpen[1])) return bashCall(stripOuterFence(mBashOpen[1]).trim());
  }

  const mRead = text.match(/^\[READ_FILE:\s*([^\r\n\]]+)\]$/i);
  if (mRead) {
    const raw = mRead[1].trim();
    // Optional range: [READ_FILE: src/app.js | 1-120]
    const [pPart, rangePart] = raw.split('|').map((s) => s.trim());
    const path = cleanArg(pPart);
    if (!path) return null;
    let startLine = null;
    let endLine = null;
    if (rangePart) {
      const rm = rangePart.match(/^(\d+)(?:\s*[-:]\s*(\d+))?$/);
      if (rm) {
        startLine = Math.max(1, Number(rm[1]));
        endLine = rm[2] ? Math.max(startLine, Number(rm[2])) : startLine + 200;
      }
    }
    return { type: 'read', path, ...(startLine ? { startLine, endLine } : {}) };
  }

  const mList = text.match(/^\[LIST_DIR(?::\s*([^\r\n\]]*))?\]$/i);
  if (mList) {
    const path = cleanArg(mList[1] || '.') || '.';
    return { type: 'list_dir', path };
  }

  const mGrep = text.match(/^\[GREP:\s*([^\r\n\]]+)\]$/i);
  if (mGrep) {
    const [pat, pathPart] = mGrep[1].split('|').map((s) => s.trim());
    const pattern = cleanArg(pat);
    if (!pattern) return null;
    return { type: 'grep', pattern, path: cleanArg(pathPart || '.') || '.' };
  }

  const mSkill = text.match(/^\[LOAD_SKILL:\s*([^\r\n\]]+)\]$/i);
  if (mSkill) {
    const name = cleanArg(mSkill[1]);
    return name ? { type: 'load_skill', name } : null;
  }

  if (allowSubagent) {
    const mSub = text.match(/^\[SUBAGENT:\s*([^\r\n\]]+)\]$/i);
    if (mSub) {
      const segs = mSub[1].split('|').map((s) => s.trim()).filter(Boolean);
      if (segs.length === 1) return { type: 'subagent', role: 'general', task: cleanArg(segs[0]) };
      if (segs.length === 2) return { type: 'subagent', role: cleanArg(segs[0]).toLowerCase() || 'general', task: cleanArg(segs[1]) };
      if (segs.length >= 3) {
        return {
          type: 'subagent',
          role: cleanArg(segs[0]).toLowerCase() || 'general',
          modelHint: cleanArg(segs[1]),
          task: cleanArg(segs.slice(2).join(' | ')),
        };
      }
    }
  }

  if (allowWeb) {
    const mWeb = text.match(/^\[WEB_SEARCH:\s*([^\r\n\]]+)\]$/i);
    if (mWeb) {
      const query = cleanArg(mWeb[1]);
      return query ? { type: 'web', query } : null;
    }
  }

  return null;
}

/**
 * Convert an OpenAI native tool_call ({ name, arguments }) into the same
 * structured call object returned by `parseLocalToolCall`.
 */
export function normalizeNativeToolCall(tc, { allowWeb = true, allowWrite = true, allowSubagent = true } = {}) {
  const name = String(tc?.name || tc?.function?.name || '').trim().toLowerCase();
  if (!name) return null;
  let args = tc?.arguments ?? tc?.function?.arguments ?? {};
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args || '{}');
    } catch {
      return null;
    }
  }
  if (!args || typeof args !== 'object') args = {};

  if (['bash', 'shell', 'run_command', 'run_shell_command'].includes(name)) {
    if (!allowWrite) return null;
    const command = String(args.command || args.cmd || '').trim();
    return command ? { type: 'bash', command } : null;
  }
  if (['read_file', 'read', 'view_file'].includes(name)) {
    const path = String(args.path || args.file_path || '').trim();
    if (!path) return null;
    const startLine = Number(args.start_line || args.startLine || 0) || undefined;
    const endLine = Number(args.end_line || args.endLine || 0) || undefined;
    return { type: 'read', path, ...(startLine ? { startLine, endLine } : {}) };
  }
  if (['write_file', 'write', 'create_file'].includes(name)) {
    if (!allowWrite) return null;
    const path = String(args.path || args.file_path || '').trim();
    if (!path || typeof args.content !== 'string') return null;
    return { type: 'write', path, content: args.content };
  }
  if (['edit_file', 'edit', 'str_replace'].includes(name)) {
    if (!allowWrite) return null;
    const path = String(args.path || args.file_path || '').trim();
    const oldString = args.old_string ?? args.oldString;
    const newString = args.new_string ?? args.newString;
    if (!path || typeof oldString !== 'string' || typeof newString !== 'string') return null;
    return { type: 'edit', path, oldString, newString, replaceAll: Boolean(args.replace_all || args.replaceAll) };
  }
  if (['list_dir', 'ls', 'list_files'].includes(name)) {
    return { type: 'list_dir', path: String(args.path || '.').trim() || '.' };
  }
  if (['grep', 'search_files', 'grep_search'].includes(name)) {
    const pattern = String(args.pattern || args.query || '').trim();
    if (!pattern) return null;
    return { type: 'grep', pattern, path: String(args.path || '.').trim() || '.' };
  }
  if (['web_search', 'search_web'].includes(name)) {
    if (!allowWeb) return null;
    const query = String(args.query || '').trim();
    return query ? { type: 'web', query } : null;
  }
  if (['load_skill', 'read_skill'].includes(name)) {
    const skillName = String(args.name || args.skill || '').trim();
    return skillName ? { type: 'load_skill', name: skillName } : null;
  }
  if (['spawn_subagent', 'subagent', 'delegate'].includes(name)) {
    if (!allowSubagent) return null;
    const task = String(args.task || args.prompt || '').trim();
    if (!task) return null;
    return {
      type: 'subagent',
      role: String(args.role || 'general').trim().toLowerCase() || 'general',
      modelHint: String(args.model || args.agent || '').trim() || undefined,
      task,
    };
  }
  return null;
}

// ---- Confined directory listing, grep, and surgical file edit helpers ----

function isInsideRoot(root, p) {
  const prefix = root.endsWith('/') ? root : `${root}/`;
  return p === root || p.startsWith(prefix);
}

export function confinePath(root, p, { forWrite = false } = {}) {
  const rootReal = realpathSync(String(root || '/'));
  const raw = String(p || '.').trim();
  if (!raw) throw new Error('Empty path');
  const abs = resolve(rootReal, raw);
  const outside = () => new Error(`Path ${raw} is outside the session folder ${rootReal}`);
  if (!isInsideRoot(rootReal, abs)) throw outside();
  let cur = abs;
  const rest = [];
  for (;;) {
    let exists = true;
    try {
      lstatSync(cur);
    } catch {
      exists = false;
    }
    if (exists) break;
    if (!forWrite) throw new Error(`No such path: ${raw}`);
    rest.unshift(basename(cur));
    cur = dirname(cur);
  }
  const real = realpathSync(cur);
  if (!isInsideRoot(rootReal, real)) throw outside();
  return rest.length ? join(real, ...rest) : real;
}

const SKIP_DIRS = new Set(['node_modules', '.git', '.venv', '__pycache__', 'dist', 'build', '.next', 'target']);

export function listConfinedDir(root, p = '.', { maxEntries = 120, maxDepth = 2 } = {}) {
  const target = confinePath(root, p);
  const rootReal = realpathSync(String(root || '/'));
  const st = statSync(target);
  if (!st.isDirectory()) throw new Error(`${p} is not a directory`);
  const entries = [];
  function walk(dir, depth) {
    if (entries.length >= maxEntries) return;
    let names;
    try {
      names = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (entries.length >= maxEntries) return;
      if (SKIP_DIRS.has(name)) {
        entries.push(`${relative(rootReal, join(dir, name))}/ (skipped)`);
        continue;
      }
      const full = join(dir, name);
      let lst;
      try {
        lst = lstatSync(full);
      } catch {
        continue;
      }
      const rel = relative(rootReal, full) || '.';
      if (lst.isSymbolicLink()) {
        entries.push(`${rel} -> [symlink]`);
      } else if (lst.isDirectory()) {
        entries.push(`${rel}/`);
        if (depth < maxDepth) walk(full, depth + 1);
      } else {
        const kb = lst.size >= 1024 ? `${(lst.size / 1024).toFixed(1)}KB` : `${lst.size}B`;
        entries.push(`${rel} (${kb})`);
      }
    }
  }
  walk(target, 1);
  return { path: target, entries, truncated: entries.length >= maxEntries };
}

export function grepConfinedFiles(root, pattern, p = '.', { maxMatches = 60, maxFileBytes = 256_000 } = {}) {
  const target = confinePath(root, p);
  const rootReal = realpathSync(String(root || '/'));
  let rx;
  try {
    rx = new RegExp(pattern, 'i');
  } catch {
    rx = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  }
  const matches = [];
  let scanned = 0;

  function scanFile(file) {
    if (matches.length >= maxMatches || scanned > 600) return;
    scanned++;
    let st;
    try {
      st = lstatSync(file);
    } catch {
      return;
    }
    if (!st.isFile() || st.isSymbolicLink() || st.size === 0 || st.size > maxFileBytes) return;
    let buf;
    try {
      buf = readFileSync(file);
    } catch {
      return;
    }
    if (buf.includes(0)) return; // skip binary
    const lines = buf.toString('utf8').split('\n');
    const rel = relative(rootReal, file);
    for (let i = 0; i < lines.length && matches.length < maxMatches; i++) {
      if (rx.test(lines[i])) {
        matches.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
      }
    }
  }

  function walk(dir, depth) {
    if (matches.length >= maxMatches || scanned > 600 || depth > 8) return;
    let names;
    try {
      names = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (SKIP_DIRS.has(name) || name.startsWith('.')) continue;
      const full = join(dir, name);
      let lst;
      try {
        lst = lstatSync(full);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) walk(full, depth + 1);
      else if (lst.isFile()) scanFile(full);
    }
  }

  const st = statSync(target);
  if (st.isFile()) scanFile(target);
  else if (st.isDirectory()) walk(target, 0);
  return { path: target, matches, scanned, truncated: matches.length >= maxMatches };
}

export function editConfinedFile(root, p, oldString, newString, { replaceAll = false } = {}) {
  const path = confinePath(root, p, { forWrite: true });
  if (!statSync(path).isFile()) throw new Error(`${p} is not a regular file`);
  const fdRead = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  let current = '';
  try {
    const chunks = [];
    const buf = Buffer.alloc(65536);
    for (;;) {
      const n = readSync(fdRead, buf, 0, buf.length, null);
      if (!n) break;
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    current = Buffer.concat(chunks).toString('utf8');
  } finally {
    closeSync(fdRead);
  }
  const count = current.split(oldString).length - 1;
  if (count === 0) throw new Error(`Target snippet not found in ${p}`);
  if (count > 1 && !replaceAll) {
    throw new Error(`Target snippet matched ${count} places in ${p}; provide more surrounding context`);
  }
  const next = replaceAll ? current.split(oldString).join(newString) : current.replace(oldString, () => newString);
  mkdirSync(dirname(path), { recursive: true });
  const fdWrite = openSync(path, fsConstants.O_WRONLY | fsConstants.O_TRUNC | fsConstants.O_NOFOLLOW, 0o644);
  try {
    writeSync(fdWrite, next);
  } finally {
    closeSync(fdWrite);
  }
  return { path, replacements: replaceAll ? count : 1, bytes: Buffer.byteLength(next) };
}

export function readConfinedFileSlice(root, p, { startLine = null, endLine = null, maxBytes = 24_000 } = {}) {
  const path = confinePath(root, p);
  if (!statSync(path).isFile()) throw new Error(`${p} is not a regular file`);
  const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    const cap = startLine ? 512_000 : maxBytes;
    const buf = Buffer.alloc(cap);
    const n = readSync(fd, buf, 0, cap, 0);
    const raw = buf.subarray(0, n).toString('utf8');
    if (!startLine) return { path, content: raw };
    const lines = raw.split('\n');
    const s = Math.max(1, startLine);
    const e = Math.min(lines.length, endLine || s + 200);
    const sliced = lines
      .slice(s - 1, e)
      .map((line, i) => `${s + i}: ${line}`)
      .join('\n')
      .slice(0, maxBytes);
    return { path, content: sliced, totalLines: lines.length, range: [s, e] };
  } finally {
    closeSync(fd);
  }
}

/**
 * OpenAI-compatible function tool definitions for local models that support
 * native tool calling (Qwen, DeepSeek, Llama, Ollama, vLLM, LM Studio).
 */
export function buildOpenAiToolSchemas({ allowWeb = true, allowWrite = true, allowSkills = false, allowSubagent = true } = {}) {
  const tools = [
    {
      type: 'function',
      function: {
        name: 'read_file',
        description: 'Read a file inside the current working directory (optionally a line range).',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative path inside the working directory' },
            start_line: { type: 'integer', description: 'Optional 1-based start line' },
            end_line: { type: 'integer', description: 'Optional 1-based end line' },
          },
          required: ['path'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'list_dir',
        description: 'List files and subdirectories inside the current working directory.',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string', description: 'Relative directory path (default ".")' } },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'grep',
        description: 'Search text or regex pattern across files in the working directory.',
        parameters: {
          type: 'object',
          properties: {
            pattern: { type: 'string', description: 'Text or regex pattern to search for' },
            path: { type: 'string', description: 'Optional relative file or subfolder (default ".")' },
          },
          required: ['pattern'],
        },
      },
    },
  ];
  if (allowWrite) {
    tools.push(
      {
        type: 'function',
        function: {
          name: 'bash',
          description: 'Run a shell command in the working directory. Read-only inspection commands execute immediately; mutating commands ask for approval.',
          parameters: {
            type: 'object',
            properties: { command: { type: 'string', description: 'Shell command to run' } },
            required: ['command'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'edit_file',
          description: 'Replace a specific unique text snippet in an existing file inside the working directory.',
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              old_string: { type: 'string' },
              new_string: { type: 'string' },
              replace_all: { type: 'boolean' },
            },
            required: ['path', 'old_string', 'new_string'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'write_file',
          description: 'Create or overwrite a file inside the working directory.',
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              content: { type: 'string' },
            },
            required: ['path', 'content'],
          },
        },
      },
    );
  }
  if (allowWeb) {
    tools.push({
      type: 'function',
      function: {
        name: 'web_search',
        description: 'Search the live web for current information and documentation.',
        parameters: {
          type: 'object',
          properties: { query: { type: 'string' } },
          required: ['query'],
        },
      },
    });
  }
  if (allowSkills) {
    tools.push({
      type: 'function',
      function: {
        name: 'load_skill',
        description: 'Load full instructions for one of the available user skills by name.',
        parameters: {
          type: 'object',
          properties: { name: { type: 'string' } },
          required: ['name'],
        },
      },
    });
  }
  if (allowSubagent) {
    tools.push({
      type: 'function',
      function: {
        name: 'spawn_subagent',
        description: 'Delegate a focused subtask to a specialist subagent (researcher, coder, reviewer, tester, architect).',
        parameters: {
          type: 'object',
          properties: {
            role: { type: 'string', enum: ['researcher', 'coder', 'reviewer', 'tester', 'architect', 'general'] },
            task: { type: 'string', description: 'Clear, self-contained instructions for the subagent' },
            model: { type: 'string', description: 'Optional preferred worker/model label or id' },
          },
          required: ['role', 'task'],
        },
      },
    });
  }
  return tools;
}
