import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { AGENT_ENV, checkStatus, DEFAULT_CWD, runAgent, runProcess, runTeam } from './agents.mjs';
import { startWebAppServer } from './webapp-server.mjs';
import { useJsonConsole } from './log.mjs';

// VIRELIA_LOG_FORMAT=json: every line on stdout/stderr is a JSON object.
useJsonConsole();

const execFileAsync = promisify(execFile);

// Hosted mode (VIRELIA_HOSTED=1, see hosted.mjs) never starts the Telegram bot.
const HOSTED = String(process.env.VIRELIA_HOSTED || '').trim() === '1';
const TOKEN = HOSTED ? '' : process.env.TELEGRAM_BOT_TOKEN || '';
const ALLOWED_ID = Number(process.env.TELEGRAM_ALLOWED_USER_ID || 0);
const WEBAPP_URL = process.env.WEBAPP_URL || `http://127.0.0.1:${process.env.WEBAPP_PORT || 8788}`;
const HUB_DIR =
  process.env.AGENT_HUB_DIR || (existsSync('/opt/agent-hub') ? '/opt/agent-hub' : resolve(process.cwd(), 'data'));
let webAppHandle = null;
const STATE_FILE = join(HUB_DIR, 'state.json');
const JOBS_DIR = join(HUB_DIR, 'jobs');
// Uploads and voice notes live in the private data directory, not in a
// predictable shared /tmp path.
const FILES_DIR = process.env.AGENT_HUB_FILES_DIR || join(HUB_DIR, 'files');
const VOICE_DIR = join(HUB_DIR, 'voice');
const TRANSCRIBE_BIN = existsSync('/opt/agent-hub/.venv/bin/python3')
  ? '/opt/agent-hub/.venv/bin/python3'
  : 'python3';
const TRANSCRIBE_SCRIPT = join(HUB_DIR, 'transcribe.py');

export const COMMANDS = [
  { command: 'app', description: 'Open Virelia Mini App (or browser link)' },
  { command: 'status', description: 'Check agents, queue, mode, safety, and sessions' },
  { command: 'jobs', description: 'List running, queued, and recent jobs' },
  { command: 'logs', description: 'Fetch full log file for a job (/logs <id>)' },
  { command: 'safety', description: 'Toggle Read-Only vs Write mode for agents' },
  { command: 'every', description: 'Schedule recurring task (/every 60 Check site)' },
  { command: 'schedules', description: 'List or remove scheduled tasks' },
  { command: 'repo', description: 'List or switch working directory for this chat/topic' },
  { command: 'mode', description: 'Switch mode: auto, grok, codex, claude, team' },
  { command: 'team', description: 'Run Grok -> Claude/Codex -> Review pipeline' },
  { command: 'grok', description: 'Ask Grok directly (resumes native session)' },
  { command: 'codex', description: 'Ask Codex directly (resumes native session)' },
  { command: 'claude', description: 'Ask Claude Code directly (resumes native session)' },
  { command: 'diff', description: 'Show git status and diff summary' },
  { command: 'sh', description: 'Run a shell command (destructive cmds ask approval)' },
  { command: 'clone', description: 'Clone a git repo into /root and switch to it' },
  { command: 'cancel', description: 'Cancel active or queued job (/cancel [id])' },
  { command: 'reset', description: 'Clear native sessions & chat memory for this topic' },
  { command: 'help', description: 'Show commands and interactive menu' },
];

export const AGENT_BADGE = {
  auto: '✨ Orchestrator',
  orchestrator: '✨ Orchestrator',
  codex: '🧠 Codex',
  grok: '⚡ Grok',
  claude: '🤖 Claude',
  team: '🤝 Team',
};

const DANGEROUS_PATTERNS = [
  /\brm\s+-[a-zA-Z]*[rf]/i,
  /\bsystemctl\s+(stop|restart|disable|mask)\b/i,
  /\b(reboot|shutdown|poweroff|halt|mkfs|fdisk|parted)\b/i,
  /\bdd\s+if=/i,
  /\b(kill|pkill|killall)\b/i,
  /\bgit\s+(push\s+.*--force|push\s+-f|reset\s+--hard|clean\s+-[a-zA-Z]*f)/i,
  /\b(drop\s+table|drop\s+database|truncate\s+table)\b/i,
];

export function isDangerousCommand(cmd) {
  return DANGEROUS_PATTERNS.some((rx) => rx.test(String(cmd || '')));
}

/** Validate a /clone argument: a single https://, ssh:// or git@host:path URL. */
export function parseCloneTarget(input, baseDir) {
  const url = String(input || '').trim();
  if (!url || /\s/.test(url) || url.startsWith('-')) return { ok: false, error: 'Usage: /clone <https://… | ssh://… | git@host:owner/repo.git>' };
  const okForm = /^https:\/\/[^\s/@-][^\s/]*\/\S+$/.test(url) || /^ssh:\/\/([A-Za-z0-9._-]+@)?[A-Za-z0-9.][A-Za-z0-9.-]*(:\d+)?\/\S+$/.test(url) || /^[A-Za-z0-9._][A-Za-z0-9._-]*@[A-Za-z0-9.][A-Za-z0-9.-]*:[A-Za-z0-9._][A-Za-z0-9._\/-]*$/.test(url);
  if (!okForm) return { ok: false, error: 'Only https://, ssh:// or git@host:path repository URLs are accepted.' };
  if (/^(ext|fd|file)::/i.test(url) || url.includes('::')) return { ok: false, error: 'Transport helpers are not allowed.' };
  const name = basename(url.replace(/\/+$/, '')).replace(/\.git$/, '');
  if (!/^[A-Za-z0-9._-]+$/.test(name) || name === '.' || name === '..' || name.startsWith('-')) {
    return { ok: false, error: 'Could not derive a safe folder name from that URL.' };
  }
  return { ok: true, url, dest: join(baseDir, name) };
}

export function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function mdToTgHtml(md) {
  const parts = String(md).split(/(```[\s\S]*?```)/g);
  return parts
    .map((part) => {
      if (part.startsWith('```') && part.endsWith('```')) {
        const inner = part.slice(3, -3).replace(/^[a-zA-Z0-9_-]+\n/, '');
        return `<pre>${esc(inner)}</pre>`;
      }
      return esc(part)
        .replace(/^#{1,6}\s+(.+)$/gm, '<b>$1</b>')
        .replace(/^\s*[-*]\s+/gm, '• ')
        .replace(/`([^`\n]+)`/g, '<code>$1</code>')
        .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
    })
    .join('');
}

export function formatPrettyTrace(rawTrace) {
  const lines = String(rawTrace || '').trim().split('\n');
  const out = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    if (t === '[thinking]' || t.startsWith('[tool:') || t.startsWith('[exec] ')) {
      if (out.length && out[out.length - 1] !== '') out.push('');
      out.push(t);
    } else {
      out.push(t);
    }
  }
  while (out.length > 1 && out.join('\n').length > 2500) {
    out.shift();
  }
  return `<pre>${esc(out.join('\n').slice(0, 2500))}</pre>`;
}

export function loadState(file = STATE_FILE) {
  try {
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      return {
        offset: Number(parsed.offset || 0),
        contexts: parsed.contexts || {},
        jobs: parsed.jobs || [],
        schedules: parsed.schedules || [],
        lastChatId: parsed.lastChatId || null,
        // Migrate legacy flat state if present
        _legacyCwd: parsed.cwd,
        _legacyMode: parsed.mode,
      };
    }
  } catch {
    // ignore corrupt state
  }
  return { offset: 0, contexts: {}, jobs: [], schedules: [], lastChatId: null };
}

export function saveState(nextState, file = STATE_FILE) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(nextState, null, 2));
  renameSync(tmp, file);
}

export function getContextKey(chatId, threadId = 0) {
  return `${chatId}:${threadId || 0}`;
}

export function getContext(store, chatId, threadId = 0) {
  const key = getContextKey(chatId, threadId);
  if (!store.contexts[key]) {
    store.contexts[key] = {
      cwd: store._legacyCwd || DEFAULT_CWD,
      mode: store._legacyMode || 'auto',
      readOnly: false,
      sessions: { grok: null, codex: null, claude: null },
      history: [],
    };
  }
  const ctx = store.contexts[key];
  if (!ctx.sessions) ctx.sessions = { grok: null, codex: null, claude: null };
  if (typeof ctx.readOnly !== 'boolean') ctx.readOnly = false;
  if (!Array.isArray(ctx.history)) ctx.history = [];
  return ctx;
}

/**
 * Keep only the newest `maxFiles` files in `dir`, and remove files older than `maxAgeDays` in temp dirs.
 */
export function pruneOldFiles(dir, { maxFiles = 50, maxAgeMs = 7 * 86400_000 } = {}) {
  if (!existsSync(dir)) return 0;
  const now = Date.now();
  const entries = readdirSync(dir)
    .map((name) => {
      const full = join(dir, name);
      try {
        const st = statSync(full);
        return st.isFile() ? { full, mtimeMs: st.mtimeMs } : null;
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  let removed = 0;
  for (let i = 0; i < entries.length; i++) {
    if (i >= maxFiles || now - entries[i].mtimeMs > maxAgeMs) {
      rmSync(entries[i].full, { force: true });
      removed++;
    }
  }
  return removed;
}

let state = loadState();
const queue = [];
const pendingApprovals = new Map();
let currentJob = null;
let shuttingDown = false;

const API = TOKEN ? `https://api.telegram.org/bot${TOKEN}` : '';

async function tg(method, body, timeoutMs = 15_000) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(`${API}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await res.json();
    if (data.ok) return data;
    if (data.error_code === 429 && data.parameters?.retry_after) {
      await new Promise((r) => setTimeout(r, (data.parameters.retry_after + 1) * 1000));
      continue;
    }
    return data;
  }
  return { ok: false };
}

function threadField(threadId) {
  return threadId ? { message_thread_id: threadId } : {};
}

async function sendHtml(chatId, html, replyMarkup = undefined, threadId = 0) {
  const payload = {
    chat_id: chatId,
    ...threadField(threadId),
    text: html,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  const r = await tg('sendMessage', payload);
  if (!r.ok) {
    return tg('sendMessage', {
      chat_id: chatId,
      ...threadField(threadId),
      text: html.replace(/<[^>]+>/g, '').slice(0, 4000),
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });
  }
  return r;
}

function mediaMimeType(filePath) {
  const ext = filePath.toLowerCase().split('.').pop();
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'png') return 'image/png';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'gif') return 'image/gif';
  if (ext === 'mp4') return 'video/mp4';
  if (ext === 'mov') return 'video/quicktime';
  if (ext === 'webm') return 'video/webm';
  return 'application/octet-stream';
}

async function sendMediaFile(chatId, endpoint, field, filePath, caption = '', threadId = 0) {
  const form = new FormData();
  form.append('chat_id', String(chatId));
  if (threadId) form.append('message_thread_id', String(threadId));
  if (caption) form.append('caption', caption.slice(0, 1000));
  form.append(field, new Blob([readFileSync(filePath)], { type: mediaMimeType(filePath) }), basename(filePath));
  const res = await fetch(`${API}/${endpoint}`, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(60_000),
  });
  return res.json();
}

function sendDocument(chatId, filePath, caption = '', threadId = 0) {
  return sendMediaFile(chatId, 'sendDocument', 'document', filePath, caption, threadId);
}

export function extractMediaPaths(text, opts = {}) {
  const {
    cwd = DEFAULT_CWD,
    sessionIds = [],
    startedAt = 0,
    grokHome = join(process.env.HOME || '/root', '.grok'),
  } = opts;
  const found = new Set();
  const str = String(text || '');

  // 1. Absolute paths in text/trace
  const absMatches = str.match(/\/[^\s"'`<>()[\],;]+\.(?:png|jpe?g|webp|gif|mp4|mov|webm)/gi) || [];
  for (const p of absMatches) {
    if (existsSync(p)) found.add(p);
  }

  // 2. Relative paths in text/trace (e.g. images/cat.jpg, ./out.png, videos/clip.mp4)
  const relMatches =
    str.match(/(?:^|[\s"'`([<:])((?:\.\/)?[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)*\.(?:png|jpe?g|webp|gif|mp4|mov|webm))/gi) ||
    [];
  const encodedCwd = encodeURIComponent(cwd);
  const searchRoots = [cwd];
  for (const sid of sessionIds.filter(Boolean)) {
    searchRoots.push(join(grokHome, 'sessions', encodedCwd, sid));
  }
  for (const raw of relMatches) {
    const clean = raw.replace(/^[\s"'`([<:]+/, '').replace(/^\.\//, '');
    if (!clean || clean.startsWith('/') || clean.includes('..') || /^https?:/i.test(clean)) continue;
    for (const root of searchRoots) {
      const candidate = join(root, clean);
      if (existsSync(candidate)) {
        found.add(candidate);
        break;
      }
    }
  }

  // 3. Scan Grok session media directories for files created/updated during this job
  if (startedAt > 0) {
    for (const sid of sessionIds.filter(Boolean)) {
      const sessionDir = join(grokHome, 'sessions', encodedCwd, sid);
      for (const sub of ['images', 'videos', 'media', '.']) {
        const dir = sub === '.' ? sessionDir : join(sessionDir, sub);
        if (!existsSync(dir)) continue;
        try {
          for (const entry of readdirSync(dir, { withFileTypes: true })) {
            if (!entry.isFile()) continue;
            if (!/\.(?:png|jpe?g|webp|gif|mp4|mov|webm)$/i.test(entry.name)) continue;
            const full = join(dir, entry.name);
            if (statSync(full).mtimeMs >= startedAt - 2000) found.add(full);
          }
        } catch {}
      }
    }
  }

  return [...found].slice(0, 6);
}

async function sendGeneratedMedia(chatId, mediaPaths, threadId = 0) {
  for (const mediaPath of mediaPaths) {
    const lower = mediaPath.toLowerCase();
    const caption = basename(mediaPath);
    try {
      let res;
      if (lower.endsWith('.mp4') || lower.endsWith('.mov') || lower.endsWith('.webm')) {
        res = await sendMediaFile(chatId, 'sendVideo', 'video', mediaPath, caption, threadId);
      } else if (lower.endsWith('.gif')) {
        res = await sendMediaFile(chatId, 'sendAnimation', 'animation', mediaPath, caption, threadId);
      } else {
        res = await sendMediaFile(chatId, 'sendPhoto', 'photo', mediaPath, caption, threadId);
      }
      if (!res?.ok) {
        console.error(`Media send failed for ${mediaPath}:`, res?.description || res);
        await sendDocument(chatId, mediaPath, caption, threadId).catch(() => {});
      }
    } catch (err) {
      console.error(`Media send error for ${mediaPath}:`, err.message);
      await sendDocument(chatId, mediaPath, caption, threadId).catch(() => {});
    }
  }
}

async function sendText(chatId, text, replyMarkup = undefined, threadId = 0) {
  const chunks = text.match(/[\s\S]{1,3800}/g) || ['(empty)'];
  for (let i = 0; i < chunks.length; i++) {
    const payload = { chat_id: chatId, ...threadField(threadId), text: chunks[i] };
    if (i === chunks.length - 1 && replyMarkup) payload.reply_markup = replyMarkup;
    await tg('sendMessage', payload);
  }
}

async function editHtml(chatId, messageId, html, replyMarkup = undefined) {
  const payload = {
    chat_id: chatId,
    message_id: messageId,
    text: html,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  return tg('editMessageText', payload).catch(() => null);
}

function mainMenu(ctx) {
  const safetyLabel = ctx.readOnly ? '🔒 Read-Only' : '✏️ Write Mode';
  const rows = [];
  if (WEBAPP_URL) {
    rows.push([{ text: '🚀 Open Virelia', web_app: { url: WEBAPP_URL } }]);
  }
  rows.push([
    { text: `🎛 ${AGENT_BADGE[ctx.mode] || ctx.mode}`, callback_data: 'menu:modes' },
    { text: safetyLabel, callback_data: 'cmd:safety' },
    { text: '📁 Dir', callback_data: 'menu:repos' },
  ]);
  rows.push([
    { text: '📋 Jobs', callback_data: 'cmd:jobs' },
    { text: '📊 Diff', callback_data: 'cmd:diff' },
    { text: '🟢 Status', callback_data: 'cmd:status' },
    { text: '🧹 Reset', callback_data: 'cmd:reset' },
  ]);
  return { inline_keyboard: rows };
}

function listProjects() {
  const desktop = process.env.VIRELIA_VIOLET === '1';
  const dirs = desktop ? [DEFAULT_CWD, process.cwd()] : ['/root'];
  const home = process.env.HOME || '/root';
  for (const base of desktop ? [home,join(home,'Documents'),join(home,'Projects')] : ['/srv/agents/repos', '/root']) {
    if (!existsSync(base)) continue;
    for (const entry of readdirSync(base, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const full = join(base, entry.name);
      if (existsSync(join(full, '.git')) || base === '/srv/agents/repos') dirs.push(full);
    }
  }
  return [...new Set(dirs)].slice(0, 14);
}

async function withTyping(chatId, threadId, fn) {
  const payload = { chat_id: chatId, ...threadField(threadId), action: 'typing' };
  await tg('sendChatAction', payload).catch(() => {});
  const timer = setInterval(() => {
    tg('sendChatAction', payload).catch(() => {});
  }, 4000);
  try {
    return await fn();
  } finally {
    clearInterval(timer);
  }
}

async function downloadTelegramFile(fileId, destPath) {
  const info = await tg('getFile', { file_id: fileId });
  const filePath = info?.result?.file_path;
  if (!filePath) throw new Error('Could not fetch Telegram file path');
  const dl = await fetch(`https://api.telegram.org/file/bot${TOKEN}/${filePath}`, {
    signal: AbortSignal.timeout(30_000),
  });
  if (!dl.ok) throw new Error(`Download failed (${dl.status})`);
  writeFileSync(destPath, Buffer.from(await dl.arrayBuffer()), { mode: 0o600 });
  return filePath;
}

async function transcribeVoice(fileId) {
  mkdirSync(VOICE_DIR, { recursive: true });
  const localAudio = join(VOICE_DIR, `${Date.now()}.ogg`);
  await downloadTelegramFile(fileId, localAudio);
  try {
    const { stdout } = await execFileAsync(TRANSCRIBE_BIN, [TRANSCRIBE_SCRIPT, localAudio], {
      timeout: 120_000,
    });
    return stdout.trim();
  } finally {
    rmSync(localAudio, { force: true });
  }
}

function pushHistory(ctx, role, text) {
  ctx.history = [...(ctx.history || []).slice(-11), { role, text: text.slice(0, 800) }];
  saveState(state);
}

function saveJobLog(jobId, content) {
  mkdirSync(JOBS_DIR, { recursive: true, mode: 0o700 });
  const file = join(JOBS_DIR, `${basename(String(jobId))}.log`);
  writeFileSync(file, content, { mode: 0o600 });
  return file;
}

// The data directory holds keys, vaults, chats and logs: owner-only.
function securePrivateDir(dir) {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  } catch (err) {
    console.error(`Could not restrict ${dir} to mode 0700: ${err.message}`);
  }
}

function recordJob(jobMeta) {
  state.jobs = [jobMeta, ...(state.jobs || [])].slice(0, 20);
  saveState(state);
}

function formatLiveCard(jobId, agent, cwd, readOnly, statusLine, rawTrace) {
  const badge = AGENT_BADGE[agent] || agent;
  const lockTag = readOnly ? ' • 🔒' : '';
  const pretty = rawTrace ? formatPrettyTrace(rawTrace) : '';
  const body = pretty ? `\n${pretty}` : '';
  return `<b>${esc(badge)}</b> • ${esc(statusLine)}${lockTag}\n<code>#${esc(jobId)}</code> • <code>${esc(cwd)}</code>${body}`;
}

async function executeJob(job) {
  currentJob = job;
  const { id: jobId, chatId, threadId, mode, rawText } = job;
  const ctx = getContext(state, chatId, threadId);
  const cwd = ctx.cwd;
  const readOnly = ctx.readOnly;
  const jobStartedAt = Date.now();
  const abortCtrl = new AbortController();
  job.abort = abortCtrl;

  if (mode === 'team') {
    const card = await sendHtml(
      chatId,
      formatLiveCard(jobId, 'team', cwd, readOnly, '⏳ Running Grok → Claude/Codex → Review...', ''),
      { inline_keyboard: [[{ text: '🛑 Cancel', callback_data: `cancel:${jobId}` }]] },
      threadId,
    );
    const msgId = card?.result?.message_id;
    let lastEdit = 0;
    let lastHtml = '';

    const results = await withTyping(chatId, threadId, () =>
      runTeam(rawText, cwd, {
        signal: abortCtrl.signal,
        readOnly,
        onStep: async (stepAgent, trace) => {
          const now = Date.now();
          if (msgId && now - lastEdit >= 2000) {
            lastEdit = now;
            const html = formatLiveCard(jobId, stepAgent, cwd, readOnly, '⏳ Team step running...', trace);
            if (html !== lastHtml) {
              lastHtml = html;
              await editHtml(chatId, msgId, html, { inline_keyboard: [[{ text: '🛑 Cancel', callback_data: `cancel:${jobId}` }]] });
            }
          }
        },
      }),
    );

    const logFile = saveJobLog(
      jobId,
      results.map((r) => `=== ${r.agent} (${r.ok ? 'ok' : 'err'}, ${r.elapsedSec}s) ===\n${r.trace || r.output}`).join('\n\n'),
    );
    const summary = results.map((r) => `${r.ok ? '✅' : '⚠️'} <b>${esc(r.agent)}</b> (${r.elapsedSec}s)`).join(' → ');
    if (msgId) await editHtml(chatId, msgId, `<b>🤝 Team Complete</b> <code>#${esc(jobId)}</code>\n${summary}`);

    for (const r of results) {
      const badge = AGENT_BADGE[r.agent] || r.agent;
      await sendText(chatId, `${badge} (${r.ok ? 'ok' : 'err'}, ${r.elapsedSec}s)\n\n${r.output}`, undefined, threadId);
    }
    const teamMedia = extractMediaPaths(results.map((r) => `${r.output}\n${r.trace || ''}`).join('\n'), {
      cwd,
      sessionIds: results.map((r) => r.sessionId).filter(Boolean),
      startedAt: jobStartedAt,
    });
    await sendGeneratedMedia(chatId, teamMedia, threadId);
    pushHistory(ctx, 'Orchestrator', results.map((r) => `${r.agent}: ${r.output.slice(0, 300)}`).join('\n'));
    recordJob({ id: jobId, agent: 'team', ok: results.every((r) => r.ok), cwd, at: new Date().toISOString(), logFile });
    return;
  }

  if (mode === 'auto') {
    // Same engine as the web app's Auto (webapp-server.mjs runTelegramAuto ->
    // orchestrateDynamic): every connection configured in the app (API keys,
    // local models, subscriptions), error-aware fallback, usage and caps.
    if (!webAppHandle?.runTelegramAuto) throw new Error('The Virelia app server is not running.');
    const card = await sendHtml(
      chatId,
      formatLiveCard(jobId, 'orchestrator', cwd, readOnly, '⏳ Planning strategy...', ''),
      { inline_keyboard: [[{ text: '🛑 Cancel', callback_data: `cancel:${jobId}` }]] },
      threadId,
    );
    const msgId = card?.result?.message_id;
    let lastHtml = '';
    let live = null;
    const timer = setInterval(async () => {
      if (!msgId || !live) return;
      const html = formatLiveCard(jobId, live.agent || 'orchestrator', cwd, readOnly, '⏳ Orchestrating...', String(live.text || '').slice(-1500));
      if (html === lastHtml) return;
      lastHtml = html;
      await editHtml(chatId, msgId, html, { inline_keyboard: [[{ text: '🛑 Cancel', callback_data: `cancel:${jobId}` }]] }).catch(() => {});
    }, 2500);
    let out;
    try {
      out = await withTyping(chatId, threadId, () =>
        webAppHandle.runTelegramAuto({
          sessionId: ctx.webSessionId || '',
          title: `Telegram ${threadId ? `${chatId}/${threadId}` : chatId}`,
          text: rawText,
          cwd,
          readOnly,
          signal: abortCtrl.signal,
          onStart: (m) => {
            live = m;
          },
        }),
      );
    } finally {
      clearInterval(timer);
    }
    const msg = out.message;
    ctx.webSessionId = out.sessionId;
    saveState(state);

    const final = String(msg.text || '');
    const plan = msg.plan || { strategy: 'single', reason: '' };
    const steps = (msg.blocks || []).filter((b) => b.type === 'step');
    const ok = msg.status === 'done';
    const logFile = saveJobLog(jobId, `Plan: ${JSON.stringify(plan)}\n\nSteps: ${JSON.stringify(steps)}\n\n=== FINAL ===\n${final}`);
    const stepBadges = steps
      .map((b) => (b.skipped ? `✕ <b>${esc(b.agent)}</b> skipped (${esc(b.errorKind || 'error')})` : `${b.ok ? '✅' : '⚠️'} ${b.role ? `${esc(b.role)}: ` : ''}<b>${esc(b.agent)}</b> (${esc(b.elapsedSec)}s)`))
      .join(' → ');
    if (msgId) {
      await editHtml(
        chatId,
        msgId,
        `<b>✨ Orchestrator</b> ${ok ? '✅' : msg.status === 'cancelled' ? '🛑' : '❌'} <code>#${esc(jobId)}</code> • ${esc(msg.agent || '')}\n<i>${esc(plan.strategy || '')}${plan.reason ? `: ${esc(plan.reason)}` : ''}</i>${stepBadges ? `\n${stepBadges}` : ''}`,
      );
    }

    pushHistory(ctx, 'Orchestrator', final);
    recordJob({ id: jobId, agent: msg.agent || 'orchestrator', ok, elapsedSec: msg.elapsedSec, cwd, at: new Date().toISOString(), logFile });

    const formatted = mdToTgHtml(final);
    if (formatted.length <= 3600) {
      await sendHtml(chatId, `<b>✨ Orchestrator</b>\n\n${formatted}`, mainMenu(ctx), threadId);
    } else {
      await sendText(chatId, final.slice(0, 3600) + '\n\n...(full output attached)', mainMenu(ctx), threadId);
      await sendDocument(chatId, logFile, `Full output for #${jobId}`, threadId);
    }
    const mediaPaths = (msg.media || []).map((m) => m.path).filter(Boolean);
    if (mediaPaths.length) await sendGeneratedMedia(chatId, mediaPaths, threadId);
    return;
  }

  let agent = mode;
  const card = await sendHtml(
    chatId,
    formatLiveCard(jobId, agent, cwd, readOnly, '⏳ Thinking...', ''),
    { inline_keyboard: [[{ text: '🛑 Cancel', callback_data: `cancel:${jobId}` }]] },
    threadId,
  );
  const msgId = card?.result?.message_id;

  let latestTrace = '';
  let lastEdit = 0;
  let lastHtml = '';
  let editing = false;

  const flushLive = async () => {
    if (!msgId || editing) return;
    const now = Date.now();
    if (now - lastEdit < 2000) return;
    const html = formatLiveCard(jobId, agent, cwd, readOnly, '⏳ Working (live)...', latestTrace);
    if (html === lastHtml) return;
    editing = true;
    lastEdit = now;
    lastHtml = html;
    await editHtml(chatId, msgId, html, { inline_keyboard: [[{ text: '🛑 Cancel', callback_data: `cancel:${jobId}` }]] });
    editing = false;
  };

  const res = await withTyping(chatId, threadId, () =>
    runAgent(agent, rawText, cwd, {
      signal: abortCtrl.signal,
      readOnly,
      sessionId: ctx.sessions[agent],
      onProgress: (trace) => {
        latestTrace = trace;
        flushLive();
      },
    }),
  );

  if (res.sessionId) {
    ctx.sessions[agent] = res.sessionId;
    saveState(state);
  }

  const logFile = saveJobLog(jobId, res.trace || res.output);
  const badge = AGENT_BADGE[res.agent] || res.agent;
  const statusIcon = res.ok ? '✅' : '❌';
  const traceBlock =
    res.trace && res.trace.trim() !== res.output
      ? `\n\n<b>🧠 Thinking &amp; Activity:</b>\n<blockquote expandable>${formatPrettyTrace(res.trace)}</blockquote>`
      : '';

  if (msgId) {
    await editHtml(
      chatId,
      msgId,
      `<b>${esc(badge)}</b> ${statusIcon} <i>(${res.elapsedSec}s)</i> • <code>#${esc(jobId)}</code>\n<code>${esc(cwd)}</code>${traceBlock}`,
    );
  }

  pushHistory(ctx, res.agent, res.output);
  recordJob({ id: jobId, agent: res.agent, ok: res.ok, elapsedSec: res.elapsedSec, cwd, at: new Date().toISOString(), logFile });

  const formatted = mdToTgHtml(res.output);
  if (formatted.length <= 3600) {
    await sendHtml(chatId, `<b>${esc(badge)}</b>\n\n${formatted}`, mainMenu(ctx), threadId);
  } else {
    await sendText(chatId, res.output.slice(0, 3600) + '\n\n...(full output attached)', mainMenu(ctx), threadId);
    await sendDocument(chatId, logFile, `Full output for #${jobId}`, threadId);
  }

  const mediaPaths = extractMediaPaths(`${res.output}\n${res.trace}`, {
    cwd,
    sessionIds: [res.sessionId, ctx.sessions?.grok].filter(Boolean),
    startedAt: jobStartedAt,
  });
  await sendGeneratedMedia(chatId, mediaPaths, threadId);
}

async function pumpQueue() {
  if (shuttingDown || currentJob || !queue.length) return;
  const job = queue.shift();
  try {
    await executeJob(job);
  } catch (err) {
    const ctx = getContext(state, job.chatId, job.threadId);
    await sendHtml(job.chatId, `❌ Job <code>#${esc(job.id)}</code> failed: <code>${esc(err.message)}</code>`, mainMenu(ctx), job.threadId);
  } finally {
    currentJob = null;
    if (queue.length && !shuttingDown) pumpQueue();
  }
}

function enqueueJob(chatId, threadId, mode, rawText) {
  const id = Math.random().toString(36).slice(2, 7);
  const job = { id, chatId, threadId: threadId || 0, mode, rawText };
  queue.push(job);
  if (currentJob) {
    sendHtml(
      chatId,
      `🕒 Queued <code>#${esc(id)}</code> (position ${queue.length}, running <code>#${esc(currentJob.id)}</code>)`,
      { inline_keyboard: [[{ text: `🛑 Cancel #${id}`, callback_data: `cancel:${id}` }]] },
      threadId,
    );
  }
  pumpQueue();
}

async function runShell(cmd, cwd) {
  try {
    const { stdout, stderr } = await runProcess('/bin/bash', ['-lc', cmd], {
      cwd,
      timeoutMs: 60_000,
      maxBuffer: 4 * 1024 * 1024,
      env: AGENT_ENV,
    });
    return (stdout || stderr || '(no output)').trim();
  } catch (err) {
    return [err.stdout, err.stderr, err.message].filter(Boolean).join('\n').trim();
  }
}

async function formatStatusHtml(ctx) {
  const status = await checkStatus();
  const lines = Object.entries(status).map(([k, v]) => {
    const badge = AGENT_BADGE[k] || k;
    const sess = ctx.sessions?.[k] ? ` (session <code>${esc(ctx.sessions[k].slice(0, 8))}</code>)` : '';
    if (!v.available) return `🔴 <b>${esc(badge)}</b> — not installed`;
    if (!v.signedIn) return `🟡 <b>${esc(badge)}</b> — <code>${esc(v.version)}</code>, not signed in${sess}`;
    return `🟢 <b>${esc(badge)}</b> — <code>${esc(v.version)}</code>${sess}`;
  });
  const activeLine = currentJob ? `<code>#${esc(currentJob.id)}</code> (${esc(currentJob.mode)})` : 'idle';
  return (
    `<b>🎛 AI Orchestrator Status</b>\n\n` +
    `<b>Mode:</b> <code>${esc(ctx.mode)}</code> | <b>Safety:</b> ${ctx.readOnly ? '🔒 Read-Only' : '✏️ Write'}\n` +
    `<b>Dir:</b> <code>${esc(ctx.cwd)}</code>\n` +
    `<b>Active Job:</b> ${activeLine} | <b>Queued:</b> ${queue.length}\n` +
    `<b>Schedules:</b> ${(state.schedules || []).length} | <b>Memory:</b> ${ctx.history.length} turns\n\n` +
    lines.join('\n')
  );
}

function formatJobsHtml() {
  const lines = [];
  if (currentJob) lines.push(`⏳ <code>#${esc(currentJob.id)}</code> <b>${esc(currentJob.mode)}</b> — running`);
  for (const q of queue) lines.push(`🕒 <code>#${esc(q.id)}</code> <b>${esc(q.mode)}</b> — queued`);
  for (const j of (state.jobs || []).slice(0, 8)) {
    lines.push(`${j.ok ? '✅' : '❌'} <code>#${esc(j.id)}</code> <b>${esc(j.agent)}</b> (${j.elapsedSec || '?'}s)`);
  }
  return `<b>📋 Jobs</b>\n\n${lines.join('\n') || 'No jobs yet.'}\n\nUse <code>/logs &lt;id&gt;</code> for full output.`;
}

async function handleCallback(cb) {
  if (cb.from?.id !== ALLOWED_ID) return;
  const chatId = cb.message.chat.id;
  const threadId = cb.message.message_thread_id || 0;
  const ctx = getContext(state, chatId, threadId);
  const data = cb.data || '';
  await tg('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});

  if (data === 'menu:modes') {
    await sendHtml(
      chatId,
      `<b>Choose Mode</b> (current: <code>${esc(ctx.mode)}</code>)`,
      {
        inline_keyboard: [
          [
            { text: '✨ Orchestrator', callback_data: 'setmode:auto' },
            { text: '⚡ Grok', callback_data: 'setmode:grok' },
            { text: '🧠 Codex', callback_data: 'setmode:codex' },
          ],
          [
            { text: '🤖 Claude', callback_data: 'setmode:claude' },
            { text: '🤝 Team', callback_data: 'setmode:team' },
          ],
        ],
      },
      threadId,
    );
  } else if (data.startsWith('setmode:')) {
    ctx.mode = data.slice('setmode:'.length);
    saveState(state);
    await sendHtml(chatId, `Mode set to <b>${esc(AGENT_BADGE[ctx.mode] || ctx.mode)}</b>`, mainMenu(ctx), threadId);
  } else if (data === 'cmd:safety') {
    ctx.readOnly = !ctx.readOnly;
    saveState(state);
    await sendHtml(
      chatId,
      ctx.readOnly ? '🔒 Switched to <b>Read-Only</b> mode (agents cannot edit files).' : '✏️ Switched to <b>Write</b> mode.',
      mainMenu(ctx),
      threadId,
    );
  } else if (data === 'menu:repos') {
    const projects = listProjects();
    const rows = projects.map((p) => [{ text: `📁 ${p.replace('/root/', '~/')}`, callback_data: `setrepo:${p}` }]);
    await sendHtml(chatId, `<b>Active Dir:</b> <code>${esc(ctx.cwd)}</code>\nPick a folder:`, { inline_keyboard: rows }, threadId);
  } else if (data.startsWith('setrepo:')) {
    const dir = data.slice('setrepo:'.length);
    if (existsSync(dir)) {
      ctx.cwd = dir;
      ctx.sessions = { grok: null, codex: null, claude: null };
      delete ctx.webSessionId;
      saveState(state);
      await sendHtml(chatId, `Active dir set to <code>${esc(dir)}</code> (sessions reset for new dir)`, mainMenu(ctx), threadId);
    }
  } else if (data === 'cmd:jobs') {
    await sendHtml(chatId, formatJobsHtml(), mainMenu(ctx), threadId);
  } else if (data === 'cmd:diff') {
    const out = await runShell('git status -sb && echo "---" && git diff --stat', ctx.cwd);
    await sendHtml(chatId, `<b>📊 Git Status</b>\n<pre>${esc(out.slice(0, 3500))}</pre>`, mainMenu(ctx), threadId);
  } else if (data === 'cmd:status') {
    await sendHtml(chatId, await formatStatusHtml(ctx), mainMenu(ctx), threadId);
  } else if (data === 'cmd:reset') {
    ctx.history = [];
    ctx.sessions = { grok: null, codex: null, claude: null };
    delete ctx.webSessionId;
    saveState(state);
    await sendHtml(chatId, '🧹 Native sessions & conversation memory cleared for this topic.', mainMenu(ctx), threadId);
  } else if (data.startsWith('approve:')) {
    const aid = data.slice('approve:'.length);
    const pending = pendingApprovals.get(aid);
    if (!pending || pending.source !== 'telegram') {
      await sendHtml(chatId, 'Approval expired or already handled.', undefined, threadId);
      return;
    }
    pendingApprovals.delete(aid);
    const out = await withTyping(chatId, threadId, () => runShell(pending.cmd, pending.cwd));
    await sendHtml(chatId, `<b>✅ Approved &amp; Ran:</b> <code>${esc(pending.cmd)}</code>\n<pre>${esc(out.slice(0, 3400))}</pre>`, mainMenu(ctx), threadId);
  } else if (data.startsWith('reject:')) {
    const aid = data.slice('reject:'.length);
    if (pendingApprovals.get(aid)?.source === 'telegram') pendingApprovals.delete(aid);
    await sendHtml(chatId, '❌ Shell command rejected.', mainMenu(ctx), threadId);
  } else if (data.startsWith('delsched:')) {
    const sid = data.slice('delsched:'.length);
    state.schedules = (state.schedules || []).filter((s) => s.id !== sid);
    saveState(state);
    await sendHtml(chatId, `🗑 Removed schedule <code>#${esc(sid)}</code>`, mainMenu(ctx), threadId);
  } else if (data.startsWith('cancel:')) {
    const targetId = data.slice('cancel:'.length);
    if (currentJob?.id === targetId && currentJob.abort) {
      currentJob.abort.abort();
      await sendHtml(chatId, `🛑 Cancelled <code>#${esc(targetId)}</code>`, mainMenu(ctx), threadId);
    } else {
      const idx = queue.findIndex((q) => q.id === targetId);
      if (idx >= 0) {
        queue.splice(idx, 1);
        await sendHtml(chatId, `🛑 Removed queued job <code>#${esc(targetId)}</code>`, mainMenu(ctx), threadId);
      }
    }
  }
}

async function handleMessage(msg) {
  if (!msg || !msg.from?.id) return;
  const chatId = msg.chat.id;
  const threadId = msg.message_thread_id || 0;

  if (msg.from.id !== ALLOWED_ID) {
    const rawText = (msg.text || '').trim();
    const invMatch = rawText.match(/^\/start\s+inv_([A-Za-z0-9]+)/i);
    const launchUrl = invMatch ? `${WEBAPP_URL}/#invite=${invMatch[1].toUpperCase()}` : WEBAPP_URL;
    if (rawText.startsWith('/start') || rawText === '/app' || rawText === '/help') {
      await sendHtml(
        chatId,
        `<b>🚀 Virelia</b>\n\nOpen Virelia to connect your own AI subscriptions (Grok, ChatGPT/Codex, Claude) or API keys (OpenAI, Anthropic, xAI, Gemini, OpenRouter, custom endpoints) and configure your orchestrator.`,
        { inline_keyboard: [[{ text: '🚀 Open Virelia', web_app: { url: launchUrl } }]] },
        threadId,
      );
    }
    return;
  }

  state.lastChatId = chatId;
  const ctx = getContext(state, chatId, threadId);

  const voice = msg.voice || msg.audio;
  if (voice?.file_id) {
    const notice = await sendHtml(chatId, '🎙 <i>Transcribing voice note...</i>', undefined, threadId);
    try {
      const transcript = await withTyping(chatId, threadId, () => transcribeVoice(voice.file_id));
      if (!transcript) {
        await sendHtml(chatId, 'Could not detect speech in that voice note.', undefined, threadId);
        return;
      }
      if (notice?.result?.message_id) {
        await editHtml(chatId, notice.result.message_id, `🎙 <b>Heard:</b> "${esc(transcript)}"`);
      } else {
        await sendHtml(chatId, `🎙 <b>Heard:</b> "${esc(transcript)}"`, undefined, threadId);
      }
      pushHistory(ctx, 'User', transcript);
      enqueueJob(chatId, threadId, ctx.mode, transcript);
    } catch (err) {
      await sendHtml(chatId, `❌ Voice error: <code>${esc(err.message)}</code>`, undefined, threadId);
    }
    return;
  }

  const photo = Array.isArray(msg.photo) && msg.photo.length ? msg.photo.at(-1) : null;
  const video = msg.video || msg.video_note;
  if (photo?.file_id || video?.file_id) {
    mkdirSync(FILES_DIR, { recursive: true, mode: 0o700 });
    const ext = photo ? 'jpg' : 'mp4';
    const dest = join(FILES_DIR, `media-${Date.now()}.${ext}`);
    try {
      await downloadTelegramFile(photo ? photo.file_id : video.file_id, dest);
      const caption = (msg.caption || `Inspect this ${photo ? 'image' : 'video'} and respond.`).trim();
      await sendHtml(chatId, `🖼 Saved <code>${esc(dest)}</code>`, undefined, threadId);
      const full = `${caption}\n\nUploaded media path: ${dest}`;
      pushHistory(ctx, 'User', full);
      enqueueJob(chatId, threadId, ctx.mode, full);
    } catch (err) {
      await sendHtml(chatId, `❌ Media error: <code>${esc(err.message)}</code>`, undefined, threadId);
    }
    return;
  }

  if (msg.document?.file_id) {
    mkdirSync(FILES_DIR, { recursive: true, mode: 0o700 });
    const name = basename(msg.document.file_name || `upload-${Date.now()}`);
    const dest = join(FILES_DIR, name);
    try {
      await downloadTelegramFile(msg.document.file_id, dest);
      const caption = (msg.caption || 'Inspect this uploaded file and summarize or act on it.').trim();
      await sendHtml(chatId, `📎 Saved <code>${esc(dest)}</code>`, undefined, threadId);
      const full = `${caption}\n\nUploaded file path: ${dest}`;
      pushHistory(ctx, 'User', full);
      enqueueJob(chatId, threadId, ctx.mode, full);
    } catch (err) {
      await sendHtml(chatId, `❌ File error: <code>${esc(err.message)}</code>`, undefined, threadId);
    }
    return;
  }

  if (!msg.text) return;
  const raw = msg.text.trim();

  if (raw === '/start' || raw === '/help') {
    await sendHtml(
      chatId,
      `<b>✨ Virelia</b>\n\nSend any <b>text</b>, <b>voice note</b>, <b>photo/video</b>, or <b>file</b> — I'll plan across every connection set up in the app (subscriptions, API keys, local models), keep one chat per topic, and stream live progress.\n\n<b>Mode:</b> <code>${esc(ctx.mode)}</code> | <b>Safety:</b> ${ctx.readOnly ? '🔒 Read-Only' : '✏️ Write'}\n<b>Dir:</b> <code>${esc(ctx.cwd)}</code>`,
      mainMenu(ctx),
      threadId,
    );
    return;
  }

  if (raw === '/safety') {
    ctx.readOnly = !ctx.readOnly;
    saveState(state);
    await sendHtml(
      chatId,
      ctx.readOnly ? '🔒 Switched to <b>Read-Only</b> mode.' : '✏️ Switched to <b>Write</b> mode.',
      mainMenu(ctx),
      threadId,
    );
    return;
  }

  if (raw === '/jobs') {
    await sendHtml(chatId, formatJobsHtml(), mainMenu(ctx), threadId);
    return;
  }

  if (raw.startsWith('/logs ')) {
    const id = raw.slice(6).trim().replace(/^#/, '');
    const file = join(JOBS_DIR, `${basename(id)}.log`);
    if (existsSync(file)) {
      await sendDocument(chatId, file, `Logs for #${id}`, threadId);
    } else {
      await sendHtml(chatId, `❌ No log found for <code>#${esc(id)}</code>`, undefined, threadId);
    }
    return;
  }

  if (raw === '/cancel' || raw.startsWith('/cancel ')) {
    const target = raw.slice(7).trim().replace(/^#/, '');
    if (!target && currentJob?.abort) {
      currentJob.abort.abort();
      await sendHtml(chatId, `🛑 Cancelled active job <code>#${esc(currentJob.id)}</code>`, mainMenu(ctx), threadId);
    } else if (target && currentJob?.id === target && currentJob.abort) {
      currentJob.abort.abort();
      await sendHtml(chatId, `🛑 Cancelled <code>#${esc(target)}</code>`, mainMenu(ctx), threadId);
    } else if (target) {
      const idx = queue.findIndex((q) => q.id === target);
      if (idx >= 0) {
        queue.splice(idx, 1);
        await sendHtml(chatId, `🛑 Removed queued job <code>#${esc(target)}</code>`, mainMenu(ctx), threadId);
      } else {
        await sendHtml(chatId, `No active/queued job matching <code>#${esc(target)}</code>`, undefined, threadId);
      }
    } else {
      await sendHtml(chatId, 'No task is currently running.', undefined, threadId);
    }
    return;
  }

  if (raw === '/app') {
    const loginLink = webAppHandle ? webAppHandle.issueLoginLink(WEBAPP_URL) : WEBAPP_URL;
    await sendHtml(
      chatId,
      `<b>🚀 Virelia</b>\n\nTap below to open inside Telegram, or open the link in Safari/Chrome and tap <b>Add to Home Screen</b> for a full-screen Virelia app. The link works once and expires in 15 minutes; send /app again for a new one.\n\n<a href="${esc(loginLink)}">Open Virelia in Browser / PWA</a>`,
      {
        inline_keyboard: [[{ text: '🚀 Open Virelia', web_app: { url: WEBAPP_URL } }]],
      },
      threadId,
    );
    return;
  }

  if (raw === '/status') {
    await sendHtml(chatId, await formatStatusHtml(ctx), mainMenu(ctx), threadId);
    return;
  }

  if (raw === '/reset') {
    ctx.history = [];
    ctx.sessions = { grok: null, codex: null, claude: null };
    delete ctx.webSessionId;
    saveState(state);
    await sendHtml(chatId, '🧹 Native sessions & conversation memory cleared for this topic.', mainMenu(ctx), threadId);
    return;
  }

  if (raw === '/diff') {
    const out = await runShell('git status -sb && echo "---" && git diff --stat', ctx.cwd);
    await sendHtml(chatId, `<b>📊 Git Status</b>\n<pre>${esc(out.slice(0, 3500))}</pre>`, mainMenu(ctx), threadId);
    return;
  }

  if (raw.startsWith('/sh ')) {
    const cmd = raw.slice(4).trim();
    if (isDangerousCommand(cmd)) {
      const aid = Math.random().toString(36).slice(2, 8);
      pendingApprovals.set(aid, { source: 'telegram', cmd, cwd: ctx.cwd, at: Date.now(), createdAt: Date.now() });
      await sendHtml(
        chatId,
        `⚠️ <b>Confirm Destructive Command</b>\n<code>${esc(cmd)}</code>\nDir: <code>${esc(ctx.cwd)}</code>`,
        {
          inline_keyboard: [
            [
              { text: '✅ Approve', callback_data: `approve:${aid}` },
              { text: '❌ Reject', callback_data: `reject:${aid}` },
            ],
          ],
        },
        threadId,
      );
      return;
    }
    const out = await withTyping(chatId, threadId, () => runShell(cmd, ctx.cwd));
    await sendHtml(chatId, `<b>$ ${esc(cmd)}</b>\n<pre>${esc(out.slice(0, 3500))}</pre>`, mainMenu(ctx), threadId);
    return;
  }

  if (raw.startsWith('/clone ')) {
    const target = parseCloneTarget(raw.slice(7), DEFAULT_CWD);
    if (!target.ok) {
      await sendHtml(chatId, `⚠️ ${esc(target.error)}`, mainMenu(ctx), threadId);
      return;
    }
    const { url, dest } = target;
    // argv, no shell: the URL can't inject commands or git options.
    const out = await withTyping(chatId, threadId, () =>
      runProcess('git', ['clone', '--', url, dest], { cwd: DEFAULT_CWD, env: AGENT_ENV, timeoutMs: 10 * 60_000 })
        .then(({ stdout, stderr }) => (stdout + stderr).trim() || 'Cloned.')
        .catch((err) => [err.stdout, err.stderr, err.message].filter(Boolean).join('\n').trim()),
    );
    if (existsSync(dest)) {
      ctx.cwd = dest;
      ctx.sessions = { grok: null, codex: null, claude: null };
      delete ctx.webSessionId;
      saveState(state);
    }
    await sendHtml(chatId, `<pre>${esc(out.slice(0, 3200))}</pre>\n<b>Active dir:</b> <code>${esc(ctx.cwd)}</code>`, mainMenu(ctx), threadId);
    return;
  }

  if (raw === '/schedules') {
    const list = state.schedules || [];
    if (!list.length) {
      await sendHtml(chatId, 'No active schedules. Create one with:\n<code>/every 60 Check reelruby.com health</code>', mainMenu(ctx), threadId);
      return;
    }
    const lines = list.map((s) => `⏰ <code>#${esc(s.id)}</code> every <b>${s.minutes}m</b> — ${esc(s.task)}`);
    const rows = list.map((s) => [{ text: `🗑 Delete #${s.id}`, callback_data: `delsched:${s.id}` }]);
    await sendHtml(chatId, `<b>⏰ Scheduled Tasks</b>\n\n${lines.join('\n')}`, { inline_keyboard: rows }, threadId);
    return;
  }

  if (raw.startsWith('/every ')) {
    const m = raw.match(/^\/every\s+(\d+)\s+([\s\S]+)$/);
    if (!m) {
      await sendHtml(chatId, 'Usage: <code>/every &lt;minutes&gt; &lt;task&gt;</code>', undefined, threadId);
      return;
    }
    const minutes = Math.max(1, Number(m[1]));
    const task = m[2].trim();
    const id = Math.random().toString(36).slice(2, 7);
    state.schedules = [...(state.schedules || []), { id, chatId, threadId, minutes, task, nextAt: Date.now() + minutes * 60_000 }];
    saveState(state);
    await sendHtml(chatId, `⏰ Scheduled <code>#${esc(id)}</code> every <b>${minutes}m</b>:\n${esc(task)}`, mainMenu(ctx), threadId);
    return;
  }

  if (raw === '/mode' || raw.startsWith('/mode ')) {
    const next = raw.slice(5).trim().toLowerCase();
    if (['auto', 'grok', 'codex', 'claude', 'team'].includes(next)) {
      ctx.mode = next;
      saveState(state);
      await sendHtml(chatId, `Mode set to <b>${esc(AGENT_BADGE[ctx.mode] || ctx.mode)}</b>`, mainMenu(ctx), threadId);
    } else {
      await sendHtml(chatId, 'Usage: <code>/mode auto | grok | codex | claude | team</code>', mainMenu(ctx), threadId);
    }
    return;
  }

  if (raw === '/repo' || raw.startsWith('/repo ')) {
    const dir = raw.slice(5).trim();
    if (!dir) {
      const projects = listProjects();
      const rows = projects.map((p) => [{ text: `📁 ${p.replace('/root/', '~/')}`, callback_data: `setrepo:${p}` }]);
      await sendHtml(chatId, `<b>Active Dir:</b> <code>${esc(ctx.cwd)}</code>\nPick a folder or send <code>/repo &lt;path&gt;</code>:`, {
        inline_keyboard: rows,
      }, threadId);
      return;
    }
    if (existsSync(dir)) {
      ctx.cwd = dir;
      ctx.sessions = { grok: null, codex: null, claude: null };
      delete ctx.webSessionId;
      saveState(state);
      await sendHtml(chatId, `Active dir set to <code>${esc(dir)}</code>`, mainMenu(ctx), threadId);
    } else {
      await sendHtml(chatId, `❌ Directory not found: <code>${esc(dir)}</code>`, undefined, threadId);
    }
    return;
  }

  const direct = raw.match(/^\/(claude|codex|grok|team)\s+([\s\S]+)$/);
  if (direct) {
    const [, cmd, prompt] = direct;
    enqueueJob(chatId, threadId, cmd, prompt);
    return;
  }

  if (raw.startsWith('/')) {
    await sendHtml(chatId, 'Unknown command. Use /help or just send a normal message.', mainMenu(ctx), threadId);
    return;
  }

  pushHistory(ctx, 'User', raw);
  enqueueJob(chatId, threadId, ctx.mode, raw);
}

function runCleanup() {
  pruneOldFiles(JOBS_DIR, { maxFiles: 50, maxAgeMs: 14 * 86400_000 });
  pruneOldFiles(FILES_DIR, { maxFiles: 30, maxAgeMs: 7 * 86400_000 });
  pruneOldFiles(VOICE_DIR, { maxFiles: 10, maxAgeMs: 86400_000 });
  const now = Date.now();
  // Telegram /sh confirmations expire after 10 minutes. Web app approvals
  // (they carry a uid) are saved and expired by the web app server, which
  // tells the user when one lapses.
  for (const [k, v] of pendingApprovals.entries()) {
    if (v.uid !== undefined && v.source !== 'telegram') continue;
    if (now - (v.createdAt || v.at || 0) > 600_000) pendingApprovals.delete(k);
  }
}

async function gracefulShutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${sig}, shutting down gracefully...`);
  if (webAppHandle) webAppHandle.close();
  if (currentJob?.abort) {
    currentJob.abort.abort();
    await sendHtml(currentJob.chatId, `⚠️ Orchestrator restarting (${sig}); cancelled <code>#${esc(currentJob.id)}</code>.`, undefined, currentJob.threadId).catch(() => {});
  }
  saveState(state);
  process.exit(0);
}

function loadOrCreateStandaloneSecrets() {
  mkdirSync(HUB_DIR, { recursive: true });
  const secFile = join(HUB_DIR, '.standalone-auth.json');
  if (existsSync(secFile)) {
    try {
      const parsed = JSON.parse(readFileSync(secFile, 'utf8'));
      if (parsed.authSecret && parsed.password) return parsed;
    } catch {
      // fall through: keep the damaged file for recovery, then regenerate
    }
    // The vault no longer depends on this file, but older vaults may still need
    // its authSecret for migration, so never discard it.
    const kept = `${secFile}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    renameSync(secFile, kept);
    console.error(`Standalone auth file was unreadable; kept it as ${kept} and generated a new passphrase.`);
  }
  const next = {
    authSecret: randomBytes(32).toString('hex'),
    password: randomBytes(9).toString('base64url'),
  };
  const tmp = `${secFile}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
  renameSync(tmp, secFile);
  return next;
}

async function poll() {
  if (HOSTED) {
    // A shared server: run as a dedicated unprivileged account (see
    // deploy/virelia-hosted.service), never as root.
    if (process.getuid?.() === 0 && process.env.VIRELIA_HOSTED_ALLOW_ROOT !== '1') {
      console.error('Hosted mode refuses to run as root. Run it as a dedicated unprivileged user (deploy/virelia-hosted.service).');
      process.exit(78);
    }
    if (process.env.TELEGRAM_BOT_TOKEN) console.warn('Hosted mode: TELEGRAM_BOT_TOKEN is ignored; the Telegram bot is not started.');
  }
  const hasTelegram = Boolean(TOKEN && ALLOWED_ID);
  const standalone = hasTelegram ? null : loadOrCreateStandaloneSecrets();
  const authSecret = TOKEN || process.env.HUB_VAULT_SECRET || standalone.authSecret;
  const adminPassword = process.env.VIRELIA_ADMIN_PASSWORD || (standalone ? standalone.password : '');

  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
  securePrivateDir(HUB_DIR);
  for (const d of [JOBS_DIR, FILES_DIR, VOICE_DIR]) securePrivateDir(d);

  runCleanup();
  setInterval(runCleanup, 6 * 3600_000);

  webAppHandle = startWebAppServer({
    botToken: TOKEN,
    authSecret,
    adminPassword,
    allowedUserId: hasTelegram ? ALLOWED_ID : 'local-admin',
    hubDir: HUB_DIR,
    filesDir: FILES_DIR,
    voiceDir: VOICE_DIR,
    transcribeBin: TRANSCRIBE_BIN,
    transcribeScript: TRANSCRIBE_SCRIPT,
    state,
    saveState,
    listProjects,
    isDangerousCommand,
    extractMediaPaths,
    saveJobLog,
    recordJob,
    pendingApprovals,
    onNotifyTelegram: hasTelegram
      ? (targetChatId, html) =>
          sendHtml(targetChatId, html, {
            inline_keyboard: [[{ text: '🚀 Open Virelia', web_app: { url: WEBAPP_URL } }]],
          })
      : null,
  });

  if (!hasTelegram) {
    const port = Number(process.env.WEBAPP_PORT || 8788);
    const baseUrl = process.env.WEBAPP_URL || `http://127.0.0.1:${port}`;
    console.log('');
    console.log('============================================================');
    console.log(HOSTED ? '  Virelia — Hosted mode (owner + invited members, API keys only)' : '  Virelia — Standalone Web/PWA Mode (No Telegram required)');
    console.log(`  App URL:        ${baseUrl}`);
    if (process.env.VIRELIA_VIOLET === '1') return;
    // Secrets never go to stdout: it ends up in journald / docker logs.
    if (process.env.VIRELIA_ADMIN_PASSWORD) console.log('  Passphrase:     the VIRELIA_ADMIN_PASSWORD you configured');
    else console.log(`  Passphrase:     stored in ${join(HUB_DIR, '.standalone-auth.json')} (chmod 600)`);
    console.log(`  One-time link:  node open-local.mjs --print ${HUB_DIR}   (run in a terminal)`);
    console.log('============================================================');
    console.log('');
    return;
  }

  await tg('setMyCommands', { commands: COMMANDS }).catch((err) => console.error('setMyCommands error:', err));
  if (WEBAPP_URL) {
    await tg('setChatMenuButton', {
      menu_button: { type: 'web_app', text: 'Open Virelia', web_app: { url: WEBAPP_URL } },
    }).catch((err) => console.error('setChatMenuButton error:', err));
  }

  setInterval(() => {
    const now = Date.now();
    let dirty = false;
    for (const s of state.schedules || []) {
      if (now >= s.nextAt) {
        s.nextAt = now + s.minutes * 60_000;
        dirty = true;
        enqueueJob(s.chatId, s.threadId || 0, 'auto', `[Scheduled #${s.id}] ${s.task}`);
      }
    }
    if (dirty) saveState(state);
  }, 30_000);

  console.log(`Production Telegram Agent Hub listening for user ${ALLOWED_ID} (offset=${state.offset})...`);
  while (!shuttingDown) {
    try {
      const data = await tg('getUpdates', { offset: state.offset, timeout: 30 }, 40_000);
      for (const upd of data.result || []) {
        state.offset = upd.update_id + 1;
        saveState(state);
        if (upd.callback_query) {
          handleCallback(upd.callback_query).catch((err) => console.error('Callback error:', err));
        } else if (upd.message) {
          handleMessage(upd.message).catch((err) => console.error('Handler error:', err));
        }
      }
    } catch (err) {
      if (shuttingDown) break;
      console.error('Poll error:', err.message);
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  poll();
}
