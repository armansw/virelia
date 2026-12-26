import { createRemoteUi } from './remote-ui.js';

const tg = window.Telegram?.WebApp || null;

const AGENT_META = {
  auto: { label: 'Orchestrator', dot: 'is-grok' },
  orchestrator: { label: 'Orchestrator', dot: 'is-grok' },
  grok: { label: 'Grok', dot: 'is-grok' },
  codex: { label: 'Codex', dot: 'is-codex' },
  claude: { label: 'Claude', dot: 'is-claude' },
  team: { label: 'Team', dot: 'is-grok' },
  shell: { label: 'Shell', dot: 'is-shell' },
};

const appState = {
  token: null,
  adminSavedToken: null,
  user: null,
  botUsername: '',
  presets: [],
  localPresets: [],
  modelTiers: null,
  usageStats: null,
  limitsData: null,
  skills: [],
  sessionSubagents: [],
  tierOverride: null, // null = Eco auto, 'fast', or 'deep'
  connections: [],
  servers: [],
  lastCreatedServerAuth: null, // { id, cmd }
  orchestrator: null,
  adminData: null,
  view: 'chat',
  sideFilter: 'chat', // 'chat' | 'session'
  sessionsFilter: 'all', // 'all' | 'running' | serverId
  sessionsPageQuery: '',
  codeServerId: 'local',
  codeCwd: null,
  codeMode: 'auto',
  codeReadOnly: false,
  pickerTarget: 'active', // 'active' | 'code'
  settingsTab: 'orchestrator',
  sessions: [],
  activeSessionId: null,
  activeSession: null,
  dirs: ['/root'],
  jobs: [],
  selectedJobId: null,
  schedules: [],
  approvals: [],
  attachments: [],
  shellMode: false,
  recording: false,
  mediaRecorder: null,
  audioChunks: [],
  eventSource: null,
  oauthTimers: new Map(),
  openDetails: new Set(),
  searchQuery: '',
};

const $ = (id) => document.getElementById(id);

function haptic(type = 'light') {
  try {
    tg?.HapticFeedback?.impactOccurred?.(type);
  } catch {}
}

let toastTimer = null;
function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 2600);
}

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function relTime(iso) {
  if (!iso) return '';
  const diff = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (diff < 60) return 'now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  return `${Math.floor(diff / 86400)}d`;
}

function fmtBytes(n) {
  const b = Number(n) || 0;
  if (b >= 1073741824) return `${(b / 1073741824).toFixed(1)} GB`;
  if (b >= 1048576) return `${(b / 1048576).toFixed(1)} MB`;
  if (b >= 1024) return `${Math.round(b / 1024)} KB`;
  return `${b} B`;
}
function fmtCount(n) {
  const v = Number(n) || 0;
  return v >= 1_000_000 ? `${(v / 1_000_000).toFixed(v % 1_000_000 ? 1 : 0)}M` : v >= 1000 ? `${(v / 1000).toFixed(v % 1000 ? 1 : 0)}k` : String(v);
}

function fmtTokens(t) {
  if (!t || (!t.input && !t.output)) return '';
  const fmt = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
  return [`${fmt(t.input)} in · ${fmt(t.output)} out`,
    t.cached ? `${fmt(t.cached)} reused` : '',
    t.compactedTurns ? `${t.compactedTurns} turns compacted` : ''].filter(Boolean).join(' · ');
}

function shortDir(p) {
  if (!p || p === '/root') return '/root';
  const parts = p.split('/').filter(Boolean);
  return parts[parts.length - 1] || p;
}

// Session tokens never go into URLs. <img>/<video> get a short-lived ticket
// that is valid for one file only; elements render with data-media-path and
// receive their URL once the ticket arrives.
const mediaTickets = new Map(); // path -> { url, exp(ms) }
const mediaWanted = new Set();
let mediaHydrating = null;

function cachedMediaUrl(filePath) {
  const t = mediaTickets.get(filePath);
  return t && t.exp - Date.now() > 60_000 ? t.url : '';
}

function mediaUrl(filePath) {
  const url = cachedMediaUrl(filePath);
  if (!url) mediaWanted.add(filePath);
  return url;
}

function applyMediaUrls() {
  document.querySelectorAll('[data-media-path]').forEach((el) => {
    const url = cachedMediaUrl(el.dataset.mediaPath);
    if (!url) return;
    if (el.tagName === 'A') {
      if (el.getAttribute('href') !== url) el.setAttribute('href', url);
    } else if (el.getAttribute('src') !== url) {
      el.setAttribute('src', url);
    }
    if ('lightboxSrc' in el.dataset) el.dataset.lightboxSrc = url;
  });
}

function hydrateMedia() {
  if (!mediaWanted.size || mediaHydrating || !appState.token) return;
  const paths = [...mediaWanted];
  mediaWanted.clear();
  mediaHydrating = api('/api/tickets', { method: 'POST', json: { purpose: 'media', paths } })
    .then(({ tickets }) => {
      for (const t of tickets || []) {
        mediaTickets.set(t.path, {
          url: `/api/media?p=${encodeURIComponent(t.path)}&ticket=${encodeURIComponent(t.ticket)}`,
          exp: t.exp * 1000,
        });
      }
      applyMediaUrls();
    })
    .catch(() => {})
    .finally(() => {
      mediaHydrating = null;
    });
}

async function exportSession(id) {
  try {
    const res = await fetch(`/api/sessions/${encodeURIComponent(id)}/export`, {
      headers: { Authorization: `Bearer ${appState.token}` },
    });
    if (!res.ok) throw new Error(`Export failed (HTTP ${res.status})`);
    const name = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') || '')?.[1] || `${id}.md`;
    const href = URL.createObjectURL(await res.blob());
    const a = Object.assign(document.createElement('a'), { href, download: name });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(href), 10_000);
  } catch (err) {
    showToast(err.message);
  }
}

async function api(path, opts = {}) {
  // A computer opened through the hub answers the app's calls itself; only
  // the hub's own account and device calls still go to this server.
  if (appState.remote && !/^\/api\/(auth|devices|relay)(\/|$)/.test(path)) return remoteUi.remoteApi(path, opts);
  const headers = { ...(opts.headers || {}) };
  if (appState.token) headers.Authorization = `Bearer ${appState.token}`;
  if (opts.json !== undefined) {
    headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(opts.json);
    delete opts.json;
  }
  const res = await fetch(path, { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && appState.token && path !== '/api/auth') {
    // Revoked elsewhere (logout everywhere, passphrase change, user blocked).
    handleSessionEnded();
  }
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.data = data;
    err.status = res.status;
    throw err;
  }
  return data;
}

function modeDisplayLabel(modeId) {
  if (!modeId || modeId === 'auto') return 'Auto';
  if (modeId === 'team') return 'Team';
  const conn = appState.connections.find((c) => c.id === modeId || (c.kind === 'cli' && c.cliAgent === modeId));
  if (conn?.provider === 'violet') return conn.label;
  if (conn) return conn.label.replace(/\s*\(.*?\)\s*/g, '').slice(0, 18);
  return modeId;
}

function isSubscriptionConn(c) {
  return Boolean(c && (c.category === 'subscription' || c.kind === 'cli' || c.provider === 'antigravity' || c.id === 'antigravity-local'));
}

function isLocalConn(c) {
  return Boolean(c && !isSubscriptionConn(c) && (c.category === 'local' || ['violet', 'ollama', 'vllm', 'llamacpp', 'local_custom', 'local'].includes(c.provider)));
}

function getServerById(id) {
  const sid = id || 'local';
  return appState.servers.find((s) => s.id === sid) || appState.servers[0] || { id: 'local', type: 'local', label: 'This computer', defaultCwd: '/root' };
}

function serverAuthorizeCmd(srv) {
  if (!srv?.publicKey) return '';
  return `mkdir -p ~/.ssh && chmod 700 ~/.ssh && echo '${srv.publicKey}' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys`;
}

// ---------- Markdown Renderer (XSS-safe) ----------
function renderInline(raw) {
  let s = esc(raw);
  const codeSpans = [];
  s = s.replace(/`([^`\n]+)`/g, (_m, c) => {
    const idx = codeSpans.push(`<code>${c}</code>`) - 1;
    return `\u0000C${idx}\u0000`;
  });
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, '$1<em>$2</em>');
  s = s.replace(/\u0000C(\d+)\u0000/g, (_m, i) => codeSpans[Number(i)]);
  return s;
}

function highlightCode(rawCode, lang) {
  const escaped = esc(rawCode);
  const l = String(lang || '').toLowerCase();
  if (!l || l === 'text' || l === 'txt' || l === 'plain') return escaped;
  const tokens = [];
  const stash = (cls, text) => {
    const idx = tokens.push(`<span class="${cls}">${text}</span>`) - 1;
    return `\u0001S${idx}\u0001`;
  };
  let s = escaped;
  // Comments (//..., #..., /*...*/)
  s = s.replace(/(\/\*[\s\S]*?\*\/|\/\/[^\n]*|#[^\n]*)/g, (m) => stash('syn-com', m));
  // Strings
  s = s.replace(/(&quot;(?:\\.|[^&\n]|&(?!quot;))*?&quot;|'(?:\\.|[^'\n])*?'|`(?:\\.|[^`])*?`)/g, (m) => stash('syn-str', m));
  // Keywords
  s = s.replace(
    /\b(const|let|var|function|return|async|await|import|export|from|default|if|else|for|while|try|catch|finally|throw|new|class|extends|interface|type|def|elif|pass|with|as|in|not|and|or|true|false|null|undefined|None|True|False|SELECT|FROM|WHERE|INSERT|UPDATE|DELETE|CREATE|TABLE|echo|fi|then|do|done)\b/g,
    '<span class="syn-kw">$1</span>',
  );
  // Numbers
  s = s.replace(/\b(\d+(?:\.\d+)?)\b/g, '<span class="syn-num">$1</span>');
  // Restore stashed comments & strings
  s = s.replace(/\u0001S(\d+)\u0001/g, (_m, idx) => tokens[Number(idx)]);
  return s;
}

function renderMarkdown(md) {
  const src = String(md || '').replace(/\r\n/g, '\n');
  if (!src.trim()) return '';
  const blocks = [];
  const fenced = src.replace(/```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g, (_m, lang, code) => {
    const id = blocks.length;
    const cleanLang = (lang || 'text').trim();
    const raw = code.replace(/\n$/, '');
    const highlighted = highlightCode(raw, cleanLang);
    blocks.push(
      `<div class="code-card">` +
        `<div class="code-card-head"><span class="mono">${esc(cleanLang)}</span>` +
        `<div class="code-card-actions">` +
          `<button class="copy-mini" type="button" data-open-artifact="${esc(cleanLang)}">Open Artifact</button>` +
          `<button class="copy-mini" type="button" data-copy-code="${id}">Copy</button>` +
        `</div></div>` +
        `<pre><code data-raw-code="${id}">${highlighted}</code></pre></div>`,
    );
    return `\n\u0000B${id}\u0000\n`;
  });

  const lines = fenced.split('\n');
  const out = [];
  let inUl = false;
  let inOl = false;
  let i = 0;

  const closeLists = () => {
    if (inUl) { out.push('</ul>'); inUl = false; }
    if (inOl) { out.push('</ol>'); inOl = false; }
  };

  while (i < lines.length) {
    const line = lines[i];
    const trim = line.trim();

    if (/^\u0000B(\d+)\u0000$/.test(trim)) {
      closeLists();
      out.push(blocks[Number(trim.slice(2, -1))]);
      i++;
      continue;
    }
    if (!trim) {
      closeLists();
      i++;
      continue;
    }

    if (trim.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
      closeLists();
      const splitRow = (r) => r.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const headers = splitRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        rows.push(splitRow(lines[i]));
        i++;
      }
      out.push(
        `<table><thead><tr>${headers.map((h) => `<th>${renderInline(h)}</th>`).join('')}</tr></thead>` +
          `<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${renderInline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`,
      );
      continue;
    }

    const hMatch = trim.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      closeLists();
      out.push(`<h${hMatch[1].length}>${renderInline(hMatch[2])}</h${hMatch[1].length}>`);
      i++;
      continue;
    }

    if (trim.startsWith('> ')) {
      closeLists();
      const quoteLines = [];
      while (i < lines.length && lines[i].trim().startsWith('> ')) {
        quoteLines.push(renderInline(lines[i].trim().slice(2)));
        i++;
      }
      out.push(`<blockquote>${quoteLines.join('<br />')}</blockquote>`);
      continue;
    }

    const ulMatch = line.match(/^\s*[-*•]\s+(.+)$/);
    if (ulMatch) {
      if (inOl) { out.push('</ol>'); inOl = false; }
      if (!inUl) { out.push('<ul>'); inUl = true; }
      out.push(`<li>${renderInline(ulMatch[1])}</li>`);
      i++;
      continue;
    }

    const olMatch = line.match(/^\s*\d+[.)]\s+(.+)$/);
    if (olMatch) {
      if (inUl) { out.push('</ul>'); inUl = false; }
      if (!inOl) { out.push('<ol>'); inOl = true; }
      out.push(`<li>${renderInline(olMatch[1])}</li>`);
      i++;
      continue;
    }

    closeLists();
    const para = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\u0000B\d+\u0000$/.test(lines[i].trim()) &&
      !/^#{1,4}\s+/.test(lines[i].trim()) &&
      !/^\s*[-*•]\s+/.test(lines[i]) &&
      !/^\s*\d+[.)]\s+/.test(lines[i]) &&
      !lines[i].trim().startsWith('> ')
    ) {
      para.push(renderInline(lines[i]));
      i++;
    }
    out.push(`<p>${para.join('<br />')}</p>`);
  }

  closeLists();
  return out.join('\n');
}

// ---------- Claude-Style Tool Formatting ----------
function summarizeTool(block) {
  const rawName = String(block.name || 'tool');
  const inp = block.input || {};
  const map = {
    read_file: 'Read', Read: 'Read',
    write_file: 'Write', Write: 'Write',
    edit_file: 'Edit', Edit: 'Edit',
    run_terminal_command: 'Bash', bash: 'Bash', Bash: 'Bash', shell: 'Bash',
    web_search: 'Web Search', WebSearch: 'Web Search',
    grep: 'Grep', Grep: 'Grep', glob: 'Glob', Glob: 'Glob',
    image_gen: 'Image Gen', image_edit: 'Image Edit', reference_to_video: 'Video Gen',
    file_change: 'File Change',
  };
  const label = map[rawName] || rawName;
  const target =
    inp.command || inp.target_file || inp.file_path || inp.path || inp.query ||
    inp.pattern || inp.prompt || inp.filename || inp.url ||
    (block.inputJson ? block.inputJson.slice(0, 120) : '');
  return { label, target: String(target || '').replace(/\s+/g, ' ').trim() };
}

function renderToolIcon(label) {
  if (label === 'Bash') return '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M3 5l3.5 3L3 11M8 11h5"/></svg>';
  if (label === 'Read' || label === 'Write' || label === 'Edit' || label === 'File Change') {
    return '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M4 2.5h5.5L13 6v7.5H4v-11Z"/><path d="M9.5 2.5V6H13"/></svg>';
  }
  if (label === 'Image Gen' || label === 'Image Edit' || label === 'Video Gen') {
    return '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="2.2" y="3" width="11.6" height="10" rx="1.6"/><circle cx="5.8" cy="6.4" r="1.1"/><path d="M2.5 11.2 6 8.2l2.6 2.2 2-1.6 2.8 2.4"/></svg>';
  }
  return '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="7" cy="7" r="4.3"/><path d="m10.4 10.4 3.1 3.1"/></svg>';
}

function renderBlockHtml(msgId, idx, b) {
  const detailKey = `${msgId}:${idx}`;
  const isOpen = appState.openDetails.has(detailKey) ? ' open' : '';

  if (b.type === 'context') {
    // Earlier turns were summarised for the models (see context.mjs).
    if (!b.summarisedTurns && !b.toTurn) return '';
    const how = b.method === 'model' ? `by ${esc(b.model || 'a model')}` : b.method === 'legacy' ? 'by an earlier compaction' : 'by extraction';
    const range = b.fromTurn && b.toTurn ? `Turns ${b.fromTurn}–${b.toTurn}` : 'Earlier turns';
    return `<div class="step-divider" title="Models get a summary of these turns instead of the full messages."><span>${range} summarised ${how} · ${b.verbatimTurns || 0} recent turn${b.verbatimTurns === 1 ? '' : 's'} sent in full</span></div>`;
  }
  if (b.type === 'note') return `<div class="step-divider"><span>${esc(b.text)}</span></div>`;
  if (b.type === 'step') {
    // Auto: a member that failed or was left out, with the reason.
    if (b.skipped) {
      const then = b.replacedBy ? ` → ${esc(b.replacedBy)}` : '';
      return `<div class="step-divider" title="${esc(b.reason || '')}"><span>✕ ${esc(b.agent)} skipped (${esc(b.errorKind || 'error')})${then}</span></div>`;
    }
    const role = b.role ? `${esc(b.role)}: ` : '';
    const tok = b.role && b.tokens ? ` · ${Number(b.tokens.input || 0) + Number(b.tokens.output || 0)} tokens` : '';
    return `<div class="step-divider"><span>${b.ok ? '✓' : '!'} ${role}${esc(b.agent)}${b.model && b.model !== b.agent ? ` (${esc(b.model)})` : ''} · ${esc(b.elapsedSec)}s${tok}</span></div>`;
  }
  if (b.type === 'sources') {
    const isRunning = b.status === 'running';
    const items = Array.isArray(b.items) ? b.items : [];
    const via = b.provider ? ` (${esc(b.provider)})` : '';
    if (isRunning) {
      return (
        `<div class="sources-block">` +
          `<div class="sources-summary"><span class="pulse-dot"></span><span>Searching the web${via}…</span></div>` +
        `</div>`
      );
    }
    // Suggested / unavailable / failed / nothing found: always say so.
    if (!items.length) {
      return b.note ? `<div class="sources-block"><div class="sources-summary"><span>🌐 ${esc(b.note)}</span></div></div>` : '';
    }
    return (
      `<details class="sources-block" data-detail-key="${esc(detailKey)}"${isOpen}>` +
        `<summary class="sources-summary">` +
          `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>` +
          `<span>Searched the web${via} · ${items.length} source${items.length === 1 ? '' : 's'}</span>` +
        `</summary>` +
        `<div class="sources-grid">${items
          .map((h) => `<a class="source-pill" href="${esc(h.url)}" target="_blank" rel="noopener noreferrer" title="${esc(h.title || h.domain)}"><span class="source-idx">${esc(h.index)}</span><span class="truncate">${esc(h.domain || h.title)}</span></a>`)
          .join('')}</div>` +
      `</details>`
    );
  }
  if (b.type === 'thinking') {
    const isRunning = b.status === 'running';
    const sec = b.durationMs ? `${(b.durationMs / 1000).toFixed(1)}s` : '';
    const title = isRunning ? 'Thinking...' : sec ? `Thought for ${sec}` : 'Thought process';
    const preview = String(b.text || '').replace(/\s+/g, ' ').trim().slice(0, 90);
    return (
      `<details class="thinking-block" data-detail-key="${esc(detailKey)}"${isOpen}>` +
        `<summary class="thinking-summary">` +
          `<svg class="chevron" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M6 4l4 4-4 4"/></svg>` +
          (isRunning ? '<span class="spin-ring"></span>' : '') +
          `<span style="font-weight:500">${esc(title)}</span>` +
          (preview ? `<span class="thinking-preview">${esc(preview)}</span>` : '') +
        `</summary>` +
        `<div class="thinking-body">${esc(b.text || '')}</div>` +
      `</details>`
    );
  }
  if (b.type === 'tool') {
    const { label, target } = summarizeTool(b);
    const statusClass = b.status === 'running' ? 'is-running' : b.status === 'error' || b.isError ? 'is-error' : 'is-done';
    const statusText =
      b.status === 'running'
        ? '<span class="spin-ring"></span>'
        : statusClass === 'is-error'
          ? 'Failed'
          : '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 8.5 6.5 11.5 12.5 5"/></svg>';
    const inputText = b.input ? JSON.stringify(b.input, null, 2) : b.inputJson || '';
    return (
      `<details class="tool-block" data-detail-key="${esc(detailKey)}"${isOpen}>` +
        `<summary class="tool-summary">` +
          `<svg class="chevron" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M6 4l4 4-4 4"/></svg>` +
          `<span class="tool-icon">${renderToolIcon(label)}</span>` +
          `<span class="tool-name">${esc(label)}</span>` +
          `<span class="tool-target">${esc(target)}</span>` +
          `<span class="tool-status ${statusClass}">${statusText}</span>` +
        `</summary>` +
        `<div class="tool-detail">` +
          (inputText ? `<div class="tool-detail-section"><div class="tool-detail-label"><span>Input</span></div><pre class="tool-pre">${esc(inputText)}</pre></div>` : '') +
          (b.output ? `<div class="tool-detail-section"><div class="tool-detail-label"><span>Output</span></div><pre class="tool-pre">${esc(b.output)}</pre></div>` : '') +
        `</div>` +
      `</details>`
    );
  }
  if (b.type === 'compaction') {
    const beforeK = b.beforeTokens ? `${(b.beforeTokens / 1000).toFixed(1)}k` : '';
    const afterK = b.afterTokens ? `${(b.afterTokens / 1000).toFixed(1)}k` : '';
    const saved = beforeK && afterK ? ` · ${beforeK} → ${afterK} tok` : '';
    const label = b.reason === 'manual' ? 'Compacted context' : 'Auto-compacted context';
    return (
      `<details class="compaction-banner" data-detail-key="${esc(detailKey)}"${isOpen}>` +
        `<summary>` +
          `<svg class="chevron" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M6 4l4 4-4 4"/></svg>` +
          `<span>${esc(label)} · ${esc(b.droppedCount || 0)} messages summarized${esc(saved)}</span>` +
        `</summary>` +
        (b.summary ? `<div class="prose" style="margin-top:8px">${renderMarkdown(b.summary)}</div>` : '') +
      `</details>`
    );
  }
  if (b.type === 'subagent') {
    const isRunning = b.status === 'running';
    const isErr = b.status === 'error';
    const statusCls = isRunning ? ' is-running' : isErr ? ' is-error' : '';
    const tok = fmtTokens(b.tokens);
    const meta = [b.model || b.agent || '', b.elapsedSec ? `${b.elapsedSec}s` : '', tok].filter(Boolean).join(' · ');
    return (
      `<details class="subagent-block${statusCls}" data-detail-key="${esc(detailKey)}"${isRunning ? ' open' : isOpen}>` +
        `<summary class="subagent-summary">` +
          `<svg class="chevron" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M6 4l4 4-4 4"/></svg>` +
          (isRunning ? '<span class="spin-ring"></span>' : '') +
          `<span class="subagent-role-badge">${esc(b.role || 'subagent')}</span>` +
          `<span class="truncate" style="font-weight:500">${esc(b.agent || 'Subagent')}</span>` +
          `<span class="subagent-meta">` +
            (meta ? `<span class="mono">${esc(meta)}</span>` : '') +
            (isRunning && b.subagentId ? `<button class="btn btn-secondary btn-sm" type="button" data-cancel-subagent="${esc(b.subagentId)}">Stop</button>` : '') +
          `</span>` +
        `</summary>` +
        `<div class="subagent-body">` +
          (b.task ? `<div class="subagent-task-line"><strong>Task:</strong> ${esc(b.task)}</div>` : '') +
          (b.output ? `<div class="prose">${renderMarkdown(b.output)}</div>` : isRunning ? `<div class="picker-option-sub">Running subagent…</div>` : '') +
        `</div>` +
      `</details>`
    );
  }
  if (b.type === 'approval') {
    const pending = b.status === 'pending';
    const elevated = Boolean(b.elevated);
    const statusCls = b.status === 'approved' ? ' is-approved' : b.status === 'rejected' ? ' is-rejected' : '';
    const statusLabel = b.status === 'approved' ? (elevated ? 'Allowed once' : 'Approved') : b.status === 'rejected' ? 'Declined' : pending ? 'Pending' : b.status;
    return (
      `<div class="approval-card${statusCls}">` +
        `<div class="approval-head"><span>${elevated ? 'Allow one blocked action' : 'Permission requested'}</span><span class="approval-status">${esc(statusLabel)}</span></div>` +
        `<pre class="approval-cmd"><code>${esc(b.command)}</code></pre>` +
        (pending && elevated
          ? `<p class="approval-note">The agent's sandbox blocked this. Allowing it runs only this action, once, then the agent continues inside its sandbox.</p>`
          : '') +
        (pending
          ? `<div class="approval-actions">` +
              (elevated ? elevationFieldHtml(b.approvalId) : '') +
              `<button class="btn btn-primary" type="button" data-approve="${esc(b.approvalId)}"${elevated && appState.elevation === 'unavailable' ? ' disabled' : ''}>${elevated ? 'Allow once' : 'Approve &amp; continue'}</button>` +
              `<button class="btn btn-secondary" type="button" data-reject="${esc(b.approvalId)}">Decline</button>` +
            `</div>`
          : b.output ? `<pre class="tool-pre">${esc(b.output)}</pre>` : '') +
      `</div>`
    );
  }
  return '';
}

// ---------- Failed turns: one card per errorKind (provider-errors.mjs) ----------
// title: short headline; actions: what fits the kind, in order.
//   retry        same prompt, same tier, same model/mode
//   other        pick another model or Auto, then the prompt is re-sent
//   connections  open Connections (keys, models, base URLs)
//   cap          open Settings where the token caps are
//   newchat      start a new chat (context too long)
const ERROR_KIND_UI = {
  auth: { title: 'API key rejected', actions: ['connections', 'other'] },
  quota: { title: 'Out of credit', actions: ['connections', 'other'] },
  rate_limit: { title: 'Rate-limited', actions: ['retry', 'other'] },
  not_found: { title: 'Model not found', actions: ['connections', 'other'] },
  context_length: { title: 'Conversation too long for this model', actions: ['other', 'newchat'] },
  bad_request: { title: 'Request rejected', actions: ['other', 'retry'] },
  server: { title: 'Provider error', actions: ['retry', 'other'] },
  timeout: { title: 'No answer in time', actions: ['retry', 'other'] },
  network: { title: 'Could not reach the provider', actions: ['retry', 'other', 'connections'] },
  malformed: { title: 'Not a model response', actions: ['connections', 'other'] },
  empty: { title: 'Empty reply', actions: ['retry', 'other'] },
  blocked: { title: 'Blocked by the network policy', actions: ['connections', 'other'] },
  busy: { title: 'Local model busy', actions: ['retry', 'other'] },
  unavailable: { title: 'Not ready', actions: ['retry', 'other', 'connections'] },
  loop: { title: 'Stopped a repeating reply', actions: ['retry', 'other'] },
  budget: { title: 'Token cap reached', actions: ['cap'] },
  interrupted: { title: 'Interrupted by a restart', actions: ['retry'] },
  not_installed: { title: 'CLI not installed', actions: ['connections', 'other'] },
  signed_out: { title: 'Not signed in', actions: ['connections', 'other'] },
  unknown: { title: 'Something went wrong', actions: ['retry', 'other'] },
};
const ERROR_ACTION_LABEL = {
  retry: 'Retry',
  other: 'Try another model',
  connections: 'Open connection settings',
  cap: 'Raise cap',
  newchat: 'New chat',
};

function errorInfo(msg) {
  if (msg.role !== 'assistant' || msg.status === 'running') return null;
  if (msg.status !== 'error' && !msg.errorKind) return null;
  if (msg.errorKind === 'cancelled') return null;
  const kind = ERROR_KIND_UI[msg.errorKind] ? msg.errorKind : 'unknown';
  const text = String(msg.text || '');
  // The plain sentence: the typed message, else the first line of the text.
  const plain = msg.error || text.split('\n').find((l) => l.trim()) || 'The reply failed.';
  // Partial output kept before the failure is shown as the answer; the
  // "[stopped: …]" note and a text that is only the error are not.
  let partial = text;
  if (msg.error && partial.endsWith(`[stopped: ${msg.error}]`)) partial = partial.slice(0, -`[stopped: ${msg.error}]`.length).trim();
  if (partial.trim() === String(plain).trim() || (!msg.errorKind && partial.trim().startsWith(String(plain).trim()) && partial.trim().split('\n').length < 2)) partial = '';
  return { kind, ui: ERROR_KIND_UI[kind], plain, partial, details: msg.providerMessage || (!msg.errorKind ? text : '') };
}

function errorCardHtml(msg, info) {
  const actions = info.ui.actions
    .map((a) => `<button class="err-action${a === info.ui.actions[0] ? ' is-primary' : ''}" type="button" data-err-action="${a}" data-msg-id="${esc(msg.id)}">${esc(ERROR_ACTION_LABEL[a])}</button>`)
    .join('');
  const details = info.details && info.details.trim() !== info.plain.trim()
    ? `<details class="err-details"><summary>Details</summary><pre class="mono">${esc(String(info.details).slice(0, 2000))}</pre></details>`
    : '';
  return (
    `<div class="err-card" role="alert" data-error-kind="${esc(info.kind)}">` +
      `<div class="err-head"><span class="err-dot" aria-hidden="true"></span><span class="err-title">${esc(info.ui.title)}</span>` +
        (msg.incomplete ? `<span class="err-tag">reply cut off</span>` : '') +
      `</div>` +
      `<p class="err-msg">${esc(info.plain)}</p>` +
      details +
      `<div class="err-actions">${actions}</div>` +
    `</div>`
  );
}

function renderMessageHtml(msg) {
  if (msg.role === 'user') {
    const attachHtml = (msg.attachments || []).length
      ? `<div class="user-attachments">${msg.attachments.map((a) => `<span class="attach-chip">${esc(a.name)}</span>`).join('')}</div>`
      : '';
    return (
      `<article class="turn turn-user" data-msg-id="${esc(msg.id)}">` +
        `<div class="user-bubble${msg.isShell ? ' is-shell' : ''}">` +
          (msg.isShell ? '<span class="shell-prefix">$</span>' : '') +
          `${esc(msg.text)}${attachHtml}` +
        `</div>` +
        (msg.remoteFrom ? `<div class="turn-origin">From ${esc(msg.remoteFrom)}${msg.toolless ? ' · without tools' : ''}</div>` : '') +
      `</article>`
    );
  }

  const baseAgent = String(msg.agent || 'orchestrator').toLowerCase().split('+')[0].trim();
  const meta = AGENT_META[baseAgent] || { label: msg.agent || 'Agent', dot: 'is-grok' };
  const isRunning = msg.status === 'running';
  const themeKey = (() => {
    const s = `${msg.agent || ''} ${msg.model || ''}`.toLowerCase();
    if (s.includes('claude') || s.includes('anthropic') || s.includes('opus') || s.includes('sonnet') || s.includes('haiku')) return 'claude';
    if (s.includes('codex') || s.includes('openai') || s.includes('gpt-')) return 'openai';
    if (s.includes('grok') || s.includes('xai')) return 'grok';
    if (s.includes('antigravity') || s.includes('gemini')) return 'gemini';
    if (s.includes('deepseek')) return 'deepseek';
    if (s.includes('qwen')) return 'qwen';
    if (s.includes('inkling')) return 'inkling';
    return 'default';
  })();

  const planHtml = msg.plan && msg.plan.steps?.length
    ? `<div class="plan-bar">` +
        `<span class="plan-strategy">${esc(msg.plan.strategy)}${msg.plan.tier ? ` · ${esc(msg.plan.tier)}` : ''}</span>` +
        `<span class="plan-reason">${esc(msg.plan.reason || '')}</span>` +
        `<span class="plan-steps">${msg.plan.steps.map((s) => `<span class="step-chip">${esc(s.label || s.agent)}</span>`).join('')}</span>` +
      `</div>`
    : '';

  const nonTextBlocks = (msg.blocks || []).filter((b) => b.type !== 'text');
  // A local runtime loading its model, or a retry wait, before any output.
  const waitNote = isRunning && msg.loading
    ? `<div class="sources-block"><div class="sources-summary"><span class="pulse-dot"></span><span>Loading model… (the local runtime is loading it into memory)</span></div></div>`
    : isRunning && msg.retrying
      ? `<div class="sources-block"><div class="sources-summary"><span class="pulse-dot"></span><span>Provider busy (${esc(msg.retrying.errorKind || 'error')}), retrying…</span></div></div>`
      : '';
  const blocksHtml = nonTextBlocks.length || waitNote
    ? `<div class="blocks-stack">${nonTextBlocks.map((b, idx) => renderBlockHtml(msg.id, idx, b)).join('')}${waitNote}</div>`
    : '';

  const errInfo = errorInfo(msg);
  const displayText = errInfo ? errInfo.partial : msg.text || (msg.blocks || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n\n');
  const proseHtml = (displayText ? `<div class="prose">${renderMarkdown(displayText)}</div>` : '') + (errInfo ? errorCardHtml(msg, errInfo) : '');

  const mediaHtml = (msg.media || []).length
    ? `<div class="media-grid">${msg.media
        .map((m) => {
          const url = mediaUrl(m.path);
          if (m.kind === 'video') {
            return (
              `<div class="media-card">` +
                `<video controls playsinline preload="metadata" data-media-path="${esc(m.path)}"${url ? ` src="${esc(url)}"` : ''}></video>` +
                `<div class="media-caption"><span class="mono">${esc(m.name)}</span><a data-media-path="${esc(m.path)}"${url ? ` href="${esc(url)}"` : ''} download="${esc(m.name)}">Download</a></div>` +
              `</div>`
            );
          }
          return (
            `<div class="media-card">` +
              `<img data-media-path="${esc(m.path)}"${url ? ` src="${esc(url)}"` : ''} alt="${esc(m.name)}" loading="lazy" data-lightbox-src="${esc(url)}" data-lightbox-name="${esc(m.name)}" />` +
              `<div class="media-caption"><span class="mono">${esc(m.name)}</span><a data-media-path="${esc(m.path)}"${url ? ` href="${esc(url)}"` : ''} download="${esc(m.name)}">Download</a></div>` +
            `</div>`
          );
        })
        .join('')}</div>`
    : '';

  const tokStr = fmtTokens(msg.tokens);
  const isStopped = msg.status === 'cancelled';
  const footerParts = [];
  if (isStopped) footerParts.push(`<span class="stopped-badge">Stopped</span>`);
  if (!isRunning && msg.elapsedSec && Number(msg.elapsedSec) > 0) footerParts.push(`<span>${esc(msg.elapsedSec)}s</span>`);
  if (!isRunning && tokStr) footerParts.push(`<span class="mono">${esc(tokStr)}</span>`);
  if (!isRunning && displayText) footerParts.push(`<button class="meta-btn" type="button" data-copy-msg="${esc(msg.id)}">Copy</button>`);
  if (!isRunning && msg.agent !== 'shell' && msg.status !== 'waiting_approval' && !msg.compaction) {
    // Retry: the same prompt at the same tier. Regenerate: at the Deep tier.
    footerParts.push(`<button class="meta-btn" type="button" data-retry-same="${esc(msg.id)}" title="Re-run this prompt with the same model and tier">Retry</button>`);
    if (msg.tier !== 'deep') {
      footerParts.push(`<button class="meta-btn" type="button" data-retry-deep="${esc(msg.id)}" title="Re-run this prompt using the Deep model tier">Regenerate (deep)</button>`);
    }
  }
  if (!isRunning && msg.jobId) footerParts.push(`<button class="meta-btn" type="button" data-open-job="${esc(msg.jobId)}" title="Inspect raw execution log">Log</button>`);
  if (!isRunning && msg.sessionId) {
    footerParts.push(`<button class="meta-btn" type="button" data-copy-text="${esc(msg.sessionId)}" title="Copy native CLI session ID">sess ${esc(msg.sessionId.slice(0, 8))}</button>`);
  }

  return (
    `<article class="turn turn-assistant${errInfo ? ' is-error' : ''}" data-msg-id="${esc(msg.id)}" data-provider-theme="${themeKey}">` +
      `<div class="turn-head">` +
        `<span class="agent-tag provider-tag"><span class="agent-badge-dot ${meta.dot} provider-dot"></span>${esc(msg.agent || meta.label)}</span>` +
        (msg.model && msg.model !== msg.agent ? `<span class="model-sub">${esc(msg.model)}</span>` : '') +
        (isRunning ? `<span class="live-badge"><span class="pulse-dot"></span>Thinking &amp; streaming</span>` : '') +
      `</div>` +
      planHtml +
      blocksHtml +
      proseHtml +
      mediaHtml +
      (footerParts.length ? `<div class="turn-footer">${footerParts.join('')}</div>` : '') +
    `</article>`
  );
}

// ---------- Rendering Core Shell ----------
function renderUserFooter() {
  const u = appState.user;
  if (!u) return;
  $('user-badge').textContent = `${u.memberUsername || u.firstName}${u.role === 'admin' ? ' · Admin' : ''}`;
  const avatar = $('user-avatar');
  if (avatar) avatar.textContent = (u.firstName || 'U').slice(0, 1).toUpperCase();
  if ($('stab-admin')) $('stab-admin').hidden = u.role !== 'admin';
  document.querySelectorAll('[data-admin-only]').forEach((el) => (el.hidden = u.role !== 'admin'));
  $('btn-exit-sandbox').hidden = !appState.adminSavedToken;
  // Bash quick-toggle button removed from composer bar to keep layout spacious (use !cmd or ask AI directly)
  if ($('btn-shell-toggle')) $('btn-shell-toggle').hidden = true;

  if (appState.remote) $('user-badge').textContent = appState.remote.name;
  const footerSrv = getServerById(currentServerId());
  const activeConns = appState.connections.filter((c) => isConnAvailableOnServer(c, footerSrv));
  const badge = $('nav-conns-badge');
  if (badge) badge.textContent = String(activeConns.length);
  const remoteCount = appState.servers.filter((s) => s.type === 'ssh').length;
  $('agent-health-row').textContent = activeConns.length
    ? `${activeConns.length} active · ${remoteCount + 1} server${remoteCount ? 's' : ''}`
    : 'No providers connected';
  if (appState.remote) $('agent-health-row').textContent = `${activeConns.length} model${activeConns.length === 1 ? '' : 's'} available here`;
  renderSidebarServerSwitcher();
}

function isConnAvailableOnServer(c, srv) {
  if (!c || !c.enabled || !c.connected) return false;
  const isRemote = srv?.type === 'ssh';
  if (isRemote) {
    // Local GPU/loopback models only exist on "This computer", not remote SSH servers.
    if (isLocalConn(c)) return false;
    if (isSubscriptionConn(c)) {
      const clis = srv?.lastProbe?.clis;
      if (clis) {
        const key = String(c.cliAgent || c.provider || '').toLowerCase();
        if (key === 'grok') return Boolean(clis.grok);
        if (key === 'codex') return Boolean(clis.codex);
        if (key === 'claude') return Boolean(clis.claude);
        if (key === 'antigravity' || key === 'agy') return Boolean(clis.agy);
      }
    }
    return true;
  }
  return true;
}

function currentServerId() {
  const servers = (appState.servers || []).filter((s) => s.enabled !== false);
  const saved = appState.preferredServerId || localStorage.getItem('virelia_active_server') || 'local';
  if (!servers.length) return saved || 'local';
  return servers.some((s) => s.id === saved) ? saved : servers[0].id;
}

function renderSidebarServerSwitcher() {
  const sel = $('sidebar-server-select');
  const dot = $('sidebar-server-dot');
  if (!sel) return;
  const servers = (appState.servers || []).filter((s) => s.enabled !== false);
  const effectiveId = currentServerId();
  const activeSrv = servers.find((s) => s.id === effectiveId) || servers[0] || null;

  const sig = servers.map((s) => `${s.id}:${s.label}`).join('|');
  if (sel.dataset.sig !== sig) {
    sel.dataset.sig = sig;
    sel.innerHTML = servers
      .map((s) => `<option value="${esc(s.id)}">${esc(s.label)}</option>`)
      .join('');
  }
  if (sel.value !== effectiveId) sel.value = effectiveId;

  if (dot) {
    dot.classList.toggle('is-ssh', activeSrv?.type === 'ssh' && activeSrv?.lastProbe?.ok !== false);
    dot.classList.toggle('is-warn', activeSrv?.type === 'ssh' && activeSrv?.lastProbe?.ok === false);
  }

  if (!sel.dataset.bound) {
    sel.dataset.bound = '1';
    sel.addEventListener('change', async () => {
      const nextId = sel.value || 'local';
      appState.preferredServerId = nextId;
      try { localStorage.setItem('virelia_active_server', nextId); } catch {}
      const srv = getServerById(nextId);
      if (dot) {
        dot.classList.toggle('is-ssh', srv?.type === 'ssh' && srv?.lastProbe?.ok !== false);
        dot.classList.toggle('is-warn', srv?.type === 'ssh' && srv?.lastProbe?.ok === false);
      }
      // Strict per-server isolation: never move/mix chats or code sessions between servers.
      appState.codeServerId = nextId;
      appState.codeCwd = srv?.defaultCwd || appState.codeCwd;
      const kind = appState.sideFilter === 'session' ? 'session' : 'chat';
      const scoped = (appState.sessions || []).filter((s) => (s.serverId || 'local') === nextId);
      const nextThread =
        scoped.find((s) => threadKind(s) === kind) ||
        scoped[0] ||
        null;
      renderUserFooter();
      renderSidebar();
      if (appState.view === 'code') renderSessionsDashboard();
      if (nextThread) {
        await selectSession(nextThread.id);
      } else {
        await createNewSession(kind, { serverId: nextId, forceNew: true });
      }
      renderTopbar();
      showToast(`Switched to ${srv?.label || nextId} (isolated workspace)`);
    });
  }
}

function threadKind(s) {
  return s?.kind === 'session' ? 'session' : 'chat';
}

function timeGreeting() {
  const h = new Date().getHours();
  if (h < 5) return 'Hello, night owl';
  const rawName = (appState.user?.firstName || '').trim();
  const name = rawName && rawName !== 'Owner' && rawName !== 'User' ? rawName : '';
  if (h < 12) return name ? `Good morning, ${name}` : 'Good morning';
  if (h < 18) return name ? `Good afternoon, ${name}` : 'Good afternoon';
  return name ? `Good evening, ${name}` : 'Good evening';
}

function syncNavAndKind() {
  const kind = threadKind(appState.activeSession);
  const isEmpty = !(appState.activeSession?.messages || []).length;
  const appEl = $('app');
  if (appEl) {
    appEl.dataset.threadKind = kind;
    appEl.dataset.view = appState.view;
    appEl.dataset.emptyThread = isEmpty ? '1' : '0';
  }
  if (kind === 'chat' && appState.shellMode) {
    appState.shellMode = false;
    $('btn-shell-toggle')?.classList.remove('is-active');
  }
  const promptInput = $('prompt-input');
  if (promptInput && !appState.shellMode) {
    promptInput.placeholder = kind === 'session' ? 'Message session' : 'Message Virelia or type /help';
  }
  const activeNav = appState.view === 'chat' && kind === 'session' ? 'code' : appState.view;
  document.querySelectorAll('.side-nav-item, .dock-btn').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.view === activeNav);
  });
  document.querySelectorAll('.side-filter-tab').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.sideKind === appState.sideFilter);
  });
  const searchEl = $('session-search');
  if (searchEl) {
    searchEl.placeholder = appState.sideFilter === 'session' ? 'Search code sessions...' : 'Search chats...';
  }
}

function renderSidebar() {
  const list = $('session-list');
  const q = appState.searchQuery.toLowerCase().trim();
  const srvId = currentServerId();
  const scopedSessions = appState.sessions.filter((s) => (s.serverId || 'local') === srvId);
  const allSessions = scopedSessions.filter((s) => threadKind(s) === 'session');
  const runningCount = allSessions.filter((s) => s.running).length;
  const navSessBadge = $('nav-sessions-badge');
  if (navSessBadge) {
    navSessBadge.textContent = runningCount ? `${runningCount}●` : String(allSessions.length);
  }
  const dockDot = $('dock-sessions-dot');
  if (dockDot) {
    dockDot.hidden = runningCount === 0 && allSessions.length === 0;
  }

  const byKind = scopedSessions.filter((s) => threadKind(s) === appState.sideFilter);
  const filtered = byKind.filter(
    (s) => !q || s.title.toLowerCase().includes(q) || s.cwd.toLowerCase().includes(q) || (s.preview || '').toLowerCase().includes(q),
  );
  if (!filtered.length) {
    list.innerHTML = `<div class="empty-inline">No ${appState.sideFilter === 'session' ? 'sessions' : 'chats'} yet.</div>`;
    return;
  }
  list.innerHTML = filtered
    .map((s) => {
      const active = s.id === appState.activeSessionId ? ' is-active' : '';
      const isSess = threadKind(s) === 'session';
      return (
        `<div class="session-item${active}" role="listitem" data-session-id="${esc(s.id)}">` +
          `<div class="session-item-top">` +
            (s.running ? '<span class="pulse-dot" style="color:var(--primary)"></span>' : '') +
            `<span class="session-item-title">${esc(s.title)}</span>` +
            `<button class="session-del-btn" type="button" data-del-session="${esc(s.id)}" title="Delete" aria-label="Delete">×</button>` +
          `</div>` +
          `<div class="session-item-meta">` +
            `<span>${esc(modeDisplayLabel(s.mode))}</span>` +
            (isSess && s.serverId && s.serverId !== 'local' ? `<span>·</span><span>${esc(getServerById(s.serverId).label.slice(0, 14))}</span>` : '') +
            (isSess ? `<span>·</span><code>${esc(shortDir(s.cwd))}</code>` : '') +
            `<span style="margin-left:auto">${esc(relTime(s.updatedAt))}</span>` +
          `</div>` +
        `</div>`
      );
    })
    .join('');
}

function activeTierLabel() {
  const t = appState.tierOverride;
  const budget = appState.orchestrator?.budgetProfile || 'eco';
  return t === 'fast'
    ? 'Fast'
    : t === 'deep'
      ? 'Deep'
      : budget === 'always_fast'
        ? 'Fast'
        : budget === 'balanced'
          ? 'Medium'
          : budget === 'deep'
            ? 'Deep'
            : 'Eco';
}

function renderCodeComposerControls() {
  const srv = getServerById(appState.codeServerId);
  const cwd = appState.codeCwd || srv.defaultCwd || appState.user?.workspaceDir || '/root';
  const srvBtn = $('btn-code-server');
  if (srvBtn) {
    srvBtn.classList.toggle('is-remote', srv.type === 'ssh');
    $('code-server-label').textContent = srv.type === 'ssh' ? srv.label : 'This computer';
  }
  if ($('code-dir-label')) $('code-dir-label').textContent = shortDir(cwd);
  if ($('code-mode-label')) $('code-mode-label').textContent = modeDisplayLabel(appState.codeMode);
  if ($('code-tier-label')) $('code-tier-label').textContent = activeTierLabel();
  const safetyBtn = $('btn-code-safety');
  if (safetyBtn) {
    safetyBtn.classList.toggle('is-readonly', Boolean(appState.codeReadOnly));
    $('code-safety-label').textContent = appState.codeReadOnly ? 'Read-Only' : 'Write';
  }
}

function renderCodeView() {
  renderCodeComposerControls();
  const filterBar = $('sessions-filter-bar');
  const listEl = $('sessions-dashboard-list');
  if (!listEl) return;

  const srvId = currentServerId();
  const allWorkspace = appState.sessions.filter((s) => threadKind(s) === 'session' && (s.serverId || 'local') === srvId);
  const runningCount = allWorkspace.filter((s) => s.running).length;

  if (filterBar) {
    const chips = [
      { id: 'all', label: `All (${allWorkspace.length})` },
      ...(runningCount ? [{ id: 'running', label: `Running (${runningCount})` }] : []),
      ...(appState.servers.length > 1
        ? appState.servers.map((srv) => ({
            id: srv.id,
            label: `${srv.label} (${allWorkspace.filter((x) => (x.serverId || 'local') === srv.id).length})`,
          }))
        : []),
    ];
    filterBar.innerHTML = chips
      .map(
        (ch) =>
          `<button class="preset-chip${appState.sessionsFilter === ch.id ? ' is-active' : ''}" type="button" data-sess-filter="${esc(ch.id)}">${esc(ch.label)}</button>`,
      )
      .join('');
  }

  const q = appState.sessionsPageQuery.toLowerCase().trim();
  const list = allWorkspace.filter((s) => {
    if (appState.sessionsFilter === 'running' && !s.running) return false;
    if (appState.sessionsFilter !== 'all' && appState.sessionsFilter !== 'running' && (s.serverId || 'local') !== appState.sessionsFilter) {
      return false;
    }
    if (!q) return true;
    const srv = getServerById(s.serverId);
    const cliIds = Object.values(s.agentSessions || {}).join(' ');
    return (
      s.title.toLowerCase().includes(q) ||
      (s.cwd || '').toLowerCase().includes(q) ||
      (srv.label || '').toLowerCase().includes(q) ||
      (s.preview || '').toLowerCase().includes(q) ||
      cliIds.toLowerCase().includes(q)
    );
  });

  if (!list.length) {
    listEl.innerHTML =
      `<div style="padding:36px 20px;text-align:center">` +
        `<div style="font-weight:600;margin-bottom:6px">No code sessions yet</div>` +
        `<div class="panel-sub">Type any coding or server task above and press send to launch your first persistent session.</div>` +
      `</div>`;
    return;
  }

  listEl.innerHTML = list
    .map((s) => {
      const srv = getServerById(s.serverId);
      const isRemote = srv.type === 'ssh';
      const cliEntries = Object.entries(s.agentSessions || {}).filter(([, v]) => Boolean(v));
      const tok = s.totalTokens || 0;
      const tokTxt = tok >= 1000 ? `${(tok / 1000).toFixed(1)}k tok` : `${tok} tok`;
      const cleanPrev = s.preview ? String(s.preview).replace(/[*_`#]+/g, '').replace(/\s+/g, ' ').trim() : '';
      return (
        `<article class="code-session-row${s.running ? ' is-running' : ''}" data-open-session="${esc(s.id)}">` +
          `<div class="code-session-top">` +
            `<div class="code-session-title">${esc(s.title)}</div>` +
            (s.running
              ? `<span class="live-badge"><span class="pulse-dot"></span>Running</span>`
              : `<span class="mono" style="font-size:0.78rem;color:var(--muted);flex-shrink:0">${esc(relTime(s.updatedAt))}</span>`) +
          `</div>` +
          (cleanPrev ? `<div class="code-session-preview">${esc(cleanPrev)}</div>` : '') +
          `<div class="code-session-meta">` +
            `<div class="session-card-pills">` +
              `<span class="step-chip" style="${isRemote ? 'border-color:var(--primary);color:var(--primary)' : ''}">${esc(isRemote ? srv.label : 'This computer')}</span>` +
              `<span class="step-chip">${esc(s.cwd || '/root')}</span>` +
              `<span class="step-chip">${esc(modeDisplayLabel(s.mode))}</span>` +
              (s.readOnly ? `<span class="step-chip" style="color:var(--accent);border-color:var(--accent)">Read-Only</span>` : '') +
              cliEntries
                .map(
                  ([ag, sid]) =>
                    `<button class="meta-btn" type="button" data-copy-text="${esc(sid)}" title="Copy native ${esc(ag)} session ID">${esc(ag)}: ${esc(String(sid).slice(0, 8))}</button>`,
                )
                .join('') +
              `<span class="mono" style="font-size:0.76rem;color:var(--muted)">${s.messageCount || 0} msg · ${esc(tokTxt)}</span>` +
            `</div>` +
            `<div class="conn-card-actions">` +
              `<button class="btn btn-secondary btn-sm" type="button" data-diff-session="${esc(s.id)}">Git diff</button>` +
              `<button class="btn btn-secondary btn-sm" type="button" data-export-session="${esc(s.id)}" data-no-open="1">Export</button>` +
              `<button class="btn btn-secondary btn-sm" type="button" data-del-session-card="${esc(s.id)}">Delete</button>` +
            `</div>` +
          `</div>` +
        `</article>`
      );
    })
    .join('');
}

function renderTopbar() {
  const s = appState.activeSession;
  syncNavAndKind();
  if (!s) return;
  const titleInput = $('session-title-input');
  if (document.activeElement !== titleInput) titleInput.value = s.title;

  const totalTok = (s.messages || []).reduce((sum, m) => sum + Number(m.tokens?.input || 0) + Number(m.tokens?.output || 0), 0);
  $('session-meta-sub').textContent = totalTok > 0
    ? `${totalTok >= 1000 ? `${(totalTok / 1000).toFixed(1)}k` : totalTok} tok`
    : `${s.messages?.length || 0} msg`;

  $('mode-label').textContent = (() => {
    const base = modeDisplayLabel(s.mode);
    const ov = s.modelOverrides?.[s.mode];
    if (!ov) return base;
    const shortOv = ov.replace(/^claude-/, '').replace(/^gemini-/, 'g-');
    return `${base.replace(/\s*\(.*?\)\s*/g, '').trim()} · ${shortOv}`;
  })();
  $('dir-label').textContent = shortDir(s.cwd);

  const srv = getServerById(s.serverId);
  const srvBtn = $('btn-server');
  if (srvBtn) {
    const isRemote = srv.type === 'ssh';
    srvBtn.classList.toggle('is-remote', isRemote);
    $('server-label').textContent = isRemote ? srv.label : 'This computer';
    srvBtn.title = isRemote ? `Remote SSH: ${srv.username}@${srv.host}:${srv.port}` : 'This computer';
  }
  if (appState.user) {
    $('btn-shell-toggle').hidden = appState.user.role !== 'admin' && !appState.user.allowShell && srv.type !== 'ssh';
  }

  const safetyBtn = $('btn-safety');
  safetyBtn.classList.toggle('is-readonly', Boolean(s.readOnly));
  $('safety-label').textContent = s.readOnly ? 'Read-Only' : 'Write';

  const tierLbl = $('tier-label');
  if (tierLbl) tierLbl.textContent = activeTierLabel();
  if (appState.view === 'code') renderCodeComposerControls();

  const sendBtn = $('btn-send');
  const running = Boolean(s.running);
  sendBtn.classList.toggle('is-stop', running);
  sendBtn.setAttribute('aria-label', running ? 'Stop running task' : 'Send message');
  $('icon-send').hidden = running;
  $('icon-stop').hidden = !running;
}

function renderMessages(forceScroll = false) {
  const container = $('messages-inner');
  const scrollEl = $('messages-scroll');
  const nearBottom = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight < 140;
  const s = appState.activeSession;
  const activeCount = appState.connections.filter((c) => c.enabled && c.connected).length;

  const viewChat = $('view-chat');
  const startersEl = $('welcome-starters');
  const isEmpty = !s || !(s.messages || []).length;
  if (viewChat) viewChat.classList.toggle('is-empty', isEmpty);
  if (startersEl) startersEl.hidden = !isEmpty || !activeCount || threadKind(s) === 'session';

  if (isEmpty) {
    const emblem = `<span class="empty-mark" aria-hidden="true"></span>`;
    if (!activeCount) {
      container.innerHTML =
        `<div class="empty-session">` +
          emblem +
          `<h1>Connect your AI subscriptions</h1>` +
          `<p>Sign into Grok, Codex, Claude, or Antigravity to get started.</p>` +
          `<button class="btn btn-primary" type="button" data-go-view="connections">Set up connections</button>` +
        `</div>`;
      return;
    }

    const isSess = threadKind(s) === 'session';
    const srv = getServerById(s?.serverId);
    const activeLabel = $('mode-label')?.textContent || 'Virelia Auto';
    container.innerHTML = isSess
      ? `<div class="empty-session">` +
          emblem +
          `<h1>Session ready</h1>` +
          `<p class="empty-sub">${esc(srv.type === 'ssh' ? srv.label : 'This computer')} · <code class="mono">${esc(s?.cwd || '/root')}</code></p>` +
        `</div>`
      : `<div class="empty-session">` +
          emblem +
          `<h1>${esc(timeGreeting())}</h1>` +
          `<p class="empty-sub">${esc(activeLabel)} · ${activeCount} local &amp; cloud models ready</p>` +
        `</div>`;
    return;
  }

  const typed = [...container.querySelectorAll('[data-approval-pass]')].filter((el) => el.value);
  const hadFocus = document.activeElement?.dataset?.approvalPass;
  container.innerHTML = s.messages.map(renderMessageHtml).join('');
  for (const el of typed) {
    const fresh = container.querySelector(`[data-approval-pass="${CSS.escape(el.dataset.approvalPass)}"]`);
    if (fresh) fresh.value = el.value;
  }
  if (hadFocus) container.querySelector(`[data-approval-pass="${CSS.escape(hadFocus)}"]`)?.focus();
  hydrateMedia();
  if (typeof refreshArtifactsFromSession === 'function') refreshArtifactsFromSession();
  if (forceScroll || nearBottom) {
    requestAnimationFrame(() => {
      scrollEl.scrollTop = scrollEl.scrollHeight;
    });
  }
}

function renderAttachments() {
  const bar = $('attachments-bar');
  if (!appState.attachments.length) {
    bar.hidden = true;
    bar.innerHTML = '';
    return;
  }
  bar.hidden = false;
  bar.innerHTML = appState.attachments
    .map((a, idx) => `<span class="attach-chip">${esc(a.name)} <button type="button" class="copy-mini" data-rm-attach="${idx}">×</button></span>`)
    .join('');
}

// ---------- Connections & Servers View ----------
function renderServersSection() {
  const listEl = $('servers-list');
  if (!listEl) return;
  const servers = appState.servers || [];
  if (!servers.length) {
    listEl.innerHTML = `<div class="empty-inline">No execution servers configured yet.</div>`;
    return;
  }

  const activeSrvId = appState.activeSession?.serverId || 'local';
  const cliKeys = ['grok', 'codex', 'claude', 'agy', 'git', 'node', 'docker'];

  listEl.innerHTML = servers
    .map((s) => {
      const isRemote = s.type === 'ssh';
      const isCurrent = s.id === activeSrvId;
      const p = s.lastProbe;
      const statusCls = p ? (p.ok ? 'is-ok' : 'is-off') : isRemote ? 'is-off' : 'is-ok';
      const statusTxt = p
        ? p.ok
          ? `Online · ${p.latencyMs ?? 0}ms`
          : 'Unreachable'
        : isRemote
          ? 'Not tested'
          : 'Ready';

      const metaParts = [
        isRemote ? `<code class="mono">${esc(s.username)}@${esc(s.host)}:${esc(s.port)}</code>` : '<span>This computer</span>',
        `<span>·</span><span>Dir: <code class="mono">${esc(s.defaultCwd)}</code></span>`,
      ];
      if (p?.ok && p.os) metaParts.push(`<span>·</span><span>${esc(p.os)}</span>`);
      if (p?.ok && p.mem) metaParts.push(`<span>·</span><span>RAM ${esc(p.mem)}</span>`);
      if (p?.ok && p.disk) metaParts.push(`<span>·</span><span>Disk ${esc(p.disk)}</span>`);
      if (p && !p.ok && p.error) metaParts.push(`<span>·</span><span style="color:var(--err)">${esc(p.error.slice(0, 120))}</span>`);

      const cliHtml =
        p?.ok && p.clis
          ? `<div class="cli-badges">${cliKeys
              .map((k) => `<span class="cli-badge${p.clis[k] ? ' is-ok' : ''}">${p.clis[k] ? '✓' : '·'} ${esc(k)}</span>`)
              .join('')}</div>`
          : '';

      return (
        `<div class="conn-card">` +
          `<div class="conn-card-top">` +
            `<div class="conn-card-title">` +
              `<span>${esc(s.label)}</span>` +
              `<span class="step-chip">${isRemote ? 'SSH' : 'Local'}</span>` +
              `<span class="conn-status-pill ${statusCls}">${esc(statusTxt)}</span>` +
              (isCurrent && threadKind(appState.activeSession) === 'session' ? `<span class="step-chip" style="border-color:var(--primary);color:var(--primary)">Active session</span>` : '') +
            `</div>` +
          `</div>` +
          `<div class="conn-card-meta">${metaParts.join('')}</div>` +
          cliHtml +
          `<div class="conn-card-actions">` +
            `<button class="btn btn-secondary btn-sm" type="button" data-probe-server="${esc(s.id)}">Test / Probe</button>` +
            (isRemote ? `<button class="btn btn-secondary btn-sm" type="button" data-bootstrap-server="${esc(s.id)}">Bootstrap CLIs</button>` : '') +
            (isRemote && s.publicKey ? `<button class="btn btn-secondary btn-sm" type="button" data-copy-srv-auth="${esc(s.id)}">Copy SSH setup</button>` : '') +
            `<button class="btn btn-primary btn-sm" type="button" data-use-server="${esc(s.id)}">Open session</button>` +
            (!s.builtIn ? `<button class="btn btn-secondary btn-sm" type="button" data-del-server="${esc(s.id)}">Delete</button>` : '') +
          `</div>` +
        `</div>`
      );
    })
    .join('');
}

const fmtCtx = (n) => (n ? (n >= 1024 ? `${Math.round(n / 1024)}k ctx` : `${n} ctx`) : '');
const fmtSize = (b) => (b ? (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.round(b / 1e6)} MB`) : '');

// Discovered runtimes, grouped by host: what each one is, its version, and
// its chat models with context/size/loaded state; one click adds a model.
function renderLocalScan(res) {
  const hosts = res?.hosts || [];
  const errors = (res?.errors || []).map((e) => `<div class="picker-option-sub">⚠ ${esc(e.host)}: ${esc(e.error)}</div>`).join('');
  const took = res?.ms !== undefined ? ` <span class="picker-option-sub">(${res.probed || 0} places checked in ${res.ms} ms)</span>` : '';
  if (!hosts.length) {
    return (
      `<div><strong>No local model runtimes found.</strong>${took} Start Ollama (<code>ollama serve</code>), LM Studio's server, vLLM, llama.cpp, LocalAI, KoboldCpp, Jan, GPT4All or LiteLLM, ` +
      `or add LAN/Tailscale hosts under Settings &gt; Orchestrator, then rescan.</div>${errors}`
    );
  }
  const statusText = { online: 'online', loading: 'loading a model', needs_key: 'needs an API key' };
  const body = hosts
    .map((h) => {
      const rts = h.runtimes
        .map((rt) => {
          const idx = res.runtimes.indexOf(rt);
          const models = rt.models
            .slice(0, 24)
            .map((m) => {
              const meta = [m.params && m.quant ? `${m.params} ${m.quant}` : m.params || m.quant, fmtSize(m.sizeBytes), fmtCtx(m.contextWindow), m.loaded ? 'loaded' : '', m.vision ? 'vision' : '', m.tools ? 'tools' : '']
                .filter(Boolean)
                .join(' · ');
              return rt.addable
                ? `<button class="preset-chip" type="button" title="${esc(meta)}" data-quick-add-local="${idx}|${esc(m.id)}">+ ${esc(m.id)}${meta ? ` <span class="picker-option-sub">${esc(meta)}</span>` : ''}</button>`
                : `<span class="preset-chip">${esc(m.id)}</span>`;
            })
            .join('');
          const hidden = rt.otherModels?.length ? `<div class="picker-option-sub">${rt.otherModels.length} embedding/rerank model${rt.otherModels.length === 1 ? '' : 's'} not offered for chat</div>` : '';
          return (
            `<div style="margin:6px 0 10px">` +
              `<div><strong>${esc(rt.label)}</strong>${rt.version ? ` <span class="picker-option-sub">v${esc(String(rt.version).replace(/^v/, ''))}</span>` : ''} · <code class="mono">:${esc(rt.port)}</code> · ${esc(statusText[rt.status] || rt.status)}</div>` +
              (rt.models.length ? `<div class="preset-chips" style="margin-top:6px">${models}</div>` : `<div class="picker-option-sub">No chat models listed.</div>`) +
              hidden +
            `</div>`
          );
        })
        .join('');
      return `<div style="margin-bottom:8px"><div class="picker-option-title">${esc(h.host === '127.0.0.1' ? 'This machine' : h.host)}</div>${rts}</div>`;
    })
    .join('');
  return `<div><strong>Local runtimes found — click a model to connect it:</strong>${took}</div>${body}${errors}`;
}

// "16k ctx · 2.0 GB · loaded · tools on" for a local connection's model.
function localMetaHtml(c) {
  const m = c.modelMeta?.[c.model] || {};
  const bits = [fmtCtx(m.contextWindow), fmtSize(m.sizeBytes), m.quant, c.localStatus?.loaded ? 'loaded' : '', c.localTools ? 'tools on' : ''].filter(Boolean);
  const err = ['offline', 'error'].includes(c.status) ? ` · ${c.statusDetail || ''}` : '';
  return bits.length || err ? `<span class="picker-option-sub">${esc(bits.join(' · ') + err)}</span>` : '';
}

// Pill for an API or local connection from what is actually known (S17).
function connPill(c) {
  const map = {
    ok: ['is-ok', 'Connected'],
    untested: ['is-off', 'Not tested yet'],
    error: ['is-off', 'Error'],
    offline: ['is-off', 'Offline'],
    loading: ['is-ok', 'Loading model'],
    not_configured: ['is-off', 'Incomplete'],
  };
  const [cls, text] = map[c.status] || [c.connected ? 'is-ok' : 'is-off', c.connected ? 'Ready' : 'Incomplete'];
  return `<span class="conn-status-pill ${cls}" title="${esc(c.statusDetail || '')}">${text}</span>`;
}

function renderConnectionsView() {
  const cliList = $('cli-conns-list');
  const localList = $('local-conns-list');
  const localPresetEl = $('local-preset-chips');
  const apiList = $('api-conns-list');
  const presetEl = $('preset-chips');

  if (localPresetEl) {
    localPresetEl.innerHTML = (appState.localPresets || [])
      .map((p) => `<button class="preset-chip" type="button" data-local-preset="${esc(p.provider)}">+ ${esc(p.label)}</button>`)
      .join('');
  }

  presetEl.innerHTML = appState.presets
    .map((p) => `<button class="preset-chip" type="button" data-preset="${esc(p.provider)}">+ ${esc(p.label)}</button>`)
    .join('');

  const subConns = appState.connections.filter(isSubscriptionConn);
  const localConns = appState.connections.filter(isLocalConn);
  const apiConns = appState.connections.filter((c) => !isSubscriptionConn(c) && !isLocalConn(c));

  cliList.innerHTML = subConns
    .map((c) => {
      if (c.kind === 'cli') {
        const login = c.login || {};
        const showOAuth = login.status === 'pending' && (login.url || login.code || login.output);
        return (
          `<div class="conn-card">` +
            `<div class="conn-card-top">` +
              `<div class="conn-card-title">` +
                `<span>${esc(c.label)}</span>` +
                `<span class="conn-status-pill ${c.connected ? 'is-ok' : 'is-off'}">${c.connected ? 'Connected' : 'Not signed in'}</span>` +
              `</div>` +
              `<label class="switch">` +
                `<input type="checkbox" data-toggle-conn="${esc(c.id)}" ${c.enabled ? 'checked' : ''} />` +
                `<span class="switch-track"></span>` +
                `<span>${c.enabled ? 'On' : 'Off'}</span>` +
              `</label>` +
            `</div>` +
            `<div class="conn-card-meta"><span>Role: <b>${esc(c.role)}</b></span><span>·</span><span>${esc(c.statusDetail || '')}</span></div>` +
            (showOAuth
              ? `<div class="oauth-box">` +
                  `<div><strong>Finish subscription sign-in:</strong> open the link below in your browser and enter the code.</div>` +
                  `<div class="oauth-code-row">` +
                    (login.url ? `<a class="btn btn-primary btn-sm" href="${esc(login.url)}" target="_blank" rel="noopener noreferrer">Open sign-in page</a>` : '') +
                    (login.code ? `<span class="oauth-code">${esc(login.code)}</span><button class="btn btn-secondary btn-sm" type="button" data-copy-text="${esc(login.code)}">Copy code</button>` : '') +
                  `</div>` +
                  (!login.url && login.output ? `<pre class="tool-pre">${esc(login.output.slice(-400))}</pre>` : '') +
                `</div>`
              : '') +
            `<div class="conn-card-actions">` +
              (c.sharedLogin ? `<span>Managed by installed CLI</span>` : `<button class="btn btn-primary btn-sm" type="button" data-cli-login="${esc(c.id)}">${c.connected ? 'Reconnect OAuth' : 'Connect subscription'}</button>`) +
              `<button class="btn btn-secondary btn-sm" type="button" data-test-conn="${esc(c.id)}">Test</button>` +
              (c.connected && !c.sharedLogin && !appState.user?.ownerCliHome
                ? `<button class="btn btn-secondary btn-sm" type="button" data-cli-logout="${esc(c.id)}">Disconnect</button>`
                : '') +
            `</div>` +
          `</div>`
        );
      }

      // Antigravity (or any non-CLI subscription bridge) rendered uniformly alongside the other 3
      return (
        `<div class="conn-card">` +
          `<div class="conn-card-top">` +
            `<div class="conn-card-title">` +
              `<span>${esc(c.label)}</span>` +
              `<span class="conn-status-pill ${c.connected ? 'is-ok' : 'is-off'}">${c.connected ? 'Connected' : 'Bridge setup needed'}</span>` +
            `</div>` +
            `<label class="switch">` +
              `<input type="checkbox" data-toggle-conn="${esc(c.id)}" ${c.enabled ? 'checked' : ''} />` +
              `<span class="switch-track"></span>` +
              `<span>${c.enabled ? 'On' : 'Off'}</span>` +
            `</label>` +
          `</div>` +
          `<div class="conn-card-meta">` +
            `<span>Role: <b>${esc(c.role)}</b></span>` +
            (c.model ? `<span>·</span><code class="mono">${esc(c.model)}</code>` : '') +
            (c.baseUrl ? `<span>·</span><code class="mono">${esc(c.baseUrl)}</code>` : '') +
          `</div>` +
          `<div class="conn-card-actions">` +
            `<button class="btn btn-primary btn-sm" type="button" data-config-agy="${esc(c.id)}">${c.connected ? 'Configure bridge' : 'Connect Antigravity'}</button>` +
            `<button class="btn btn-secondary btn-sm" type="button" data-test-conn="${esc(c.id)}">Test</button>` +
          `</div>` +
        `</div>`
      );
    })
    .join('');

  if (localList) {
    if (!localConns.length) {
      localList.innerHTML = `<div class="empty-inline">No local models connected yet. Click <strong>Scan local runtimes</strong> to auto-detect Ollama / LM Studio / vLLM, or click any preset above.</div>`;
    } else {
      localList.innerHTML = localConns
        .map(
          (c) =>
            `<div class="conn-card">` +
              `<div class="conn-card-top">` +
                `<div class="conn-card-title">` +
                  `<span>${esc(c.label)}</span>` +
                  `<span class="step-chip">${esc(c.localStatus?.label || c.runtime || 'Local')}</span>` +
                  connPill(c) +
                  localMetaHtml(c) +
                `</div>` +
                `<label class="switch">` +
                  `<input type="checkbox" data-toggle-conn="${esc(c.id)}" ${c.enabled ? 'checked' : ''} />` +
                  `<span class="switch-track"></span>` +
                  `<span>${c.enabled ? 'On' : 'Off'}</span>` +
                `</label>` +
              `</div>` +
              `<div class="conn-card-meta">` +
                `<code class="mono">${esc(c.model)}</code>` +
                `<span>·</span><span>Role: <b>${esc(c.role)}</b></span>` +
                `<span>·</span><code class="mono">${esc(c.baseUrl)}</code>` +
              `</div>` +
              `<div class="conn-card-actions">` +
                `<button class="btn btn-secondary btn-sm" type="button" data-test-conn="${esc(c.id)}">Test</button>` +
                `<button class="btn btn-secondary btn-sm" type="button" data-edit-local="${esc(c.id)}">Edit</button>` +
                `<button class="btn btn-secondary btn-sm" type="button" data-del-conn="${esc(c.id)}">Delete</button>` +
              `</div>` +
            `</div>`,
        )
        .join('');
    }
  }

  renderServersSection();

  if (!apiConns.length) {
    apiList.innerHTML = `<div class="empty-inline">No API providers added yet. Click any preset above to add OpenAI, Anthropic, xAI, Gemini, OpenRouter, DeepSeek, or a custom endpoint.</div>`;
  } else {
    apiList.innerHTML = apiConns
      .map(
        (c) =>
          `<div class="conn-card">` +
            `<div class="conn-card-top">` +
              `<div class="conn-card-title">` +
                `<span>${esc(c.label)}</span>` +
                connPill(c) +
              `</div>` +
              `<label class="switch">` +
                `<input type="checkbox" data-toggle-conn="${esc(c.id)}" ${c.enabled ? 'checked' : ''} />` +
                `<span class="switch-track"></span>` +
                `<span>${c.enabled ? 'On' : 'Off'}</span>` +
              `</label>` +
            `</div>` +
            `<div class="conn-card-meta">` +
              `<code class="mono">${esc(c.model)}</code>` +
              `<span>·</span><span>Role: <b>${esc(c.role)}</b></span>` +
              (c.apiKeyMasked ? `<span>·</span><code class="mono">${esc(c.apiKeyMasked)}</code>` : '') +
            `</div>` +
            `<div class="conn-card-meta"><code class="mono">${esc(c.baseUrl)}</code></div>` +
            (c.status === 'error' ? `<div class="conn-card-meta"><span>⚠ ${esc(c.statusDetail || 'The last call failed')}</span></div>` : '') +
            `<div class="conn-card-actions">` +
              `<button class="btn btn-secondary btn-sm" type="button" data-test-conn="${esc(c.id)}">Test connection</button>` +
              `<button class="btn btn-secondary btn-sm" type="button" data-edit-conn="${esc(c.id)}">Edit</button>` +
              `<button class="btn btn-secondary btn-sm" type="button" data-del-conn="${esc(c.id)}">Delete</button>` +
            `</div>` +
          `</div>`,
      )
      .join('');
  }
}

function pollCliLogin(connId) {
  if (appState.oauthTimers.has(connId)) clearInterval(appState.oauthTimers.get(connId));
  let ticks = 0;
  const timer = setInterval(async () => {
    ticks++;
    try {
      const st = await api(`/api/connections/${encodeURIComponent(connId)}/login`);
      const target = appState.connections.find((c) => c.id === connId);
      if (target) {
        target.login = st;
        target.connected = Boolean(st.connected);
        if (appState.view === 'connections') renderConnectionsView();
      }
      if (st.connected || st.status === 'error' || st.status === 'timeout' || ticks > 120) {
        clearInterval(timer);
        appState.oauthTimers.delete(connId);
        if (st.connected) {
          showToast('Subscription connected');
          await refreshConnections();
        }
      }
    } catch {
      clearInterval(timer);
      appState.oauthTimers.delete(connId);
    }
  }, 2000);
  appState.oauthTimers.set(connId, timer);
}

// ---------- Orchestrator View ----------
function renderOrchestratorView() {
  const orch = appState.orchestrator;
  if (!orch) return;
  document.querySelectorAll('input[name="orch-strategy"]').forEach((r) => {
    r.checked = r.value === (orch.strategy || 'auto');
  });

  if ($('orch-budget')) $('orch-budget').value = orch.budgetProfile || 'eco';
  if ($('orch-max-steps')) $('orch-max-steps').value = String(orch.maxSteps || 4);
  // Selects with preset values: keep a value set elsewhere (API, older UI).
  const setSelect = (id, value, label) => {
    const el = $(id);
    if (!el) return;
    const v = String(value);
    if (![...el.options].some((o) => o.value === v)) el.add(new Option(label(v), v));
    el.value = v;
  };
  setSelect('orch-token-cap', orch.maxSessionTokens || 0, (v) => `${Number(v).toLocaleString()} tokens`);
  setSelect('orch-daily-cap', orch.maxDailyTokens || 0, (v) => `${Number(v).toLocaleString()} tokens`);
  setSelect('orch-history-budget', orch.historyTokenBudget || 0, (v) => `${Number(v).toLocaleString()} tokens`);
  if ($('orch-summary-conn')) {
    const apiConns = (appState.connections || []).filter((c) => c.kind !== 'cli');
    $('orch-summary-conn').innerHTML =
      `<option value="">Automatic (the chat's own API model)</option><option value="off">No model: extract key lines</option>` +
      apiConns.map((c) => `<option value="${esc(c.id)}">${esc(c.label)}${c.fastModel ? ` (${esc(c.fastModel)})` : ''}</option>`).join('');
    $('orch-summary-conn').value = orch.summaryConnId || '';
  }
  if ($('orch-prices') && document.activeElement !== $('orch-prices')) {
    $('orch-prices').value = orch.prices && Object.keys(orch.prices).length ? JSON.stringify(orch.prices, null, 2) : '';
  }
  if ($('orch-web-search')) $('orch-web-search').value = ['off', 'ask', 'auto'].includes(orch.webSearch) ? orch.webSearch : 'ask';
  if ($('orch-searxng') && document.activeElement !== $('orch-searxng')) $('orch-searxng').value = orch.searxngUrl || '';
  if ($('orch-local-hosts') && document.activeElement !== $('orch-local-hosts')) $('orch-local-hosts').value = (orch.localHosts || []).join('\n');
  const isOwner = appState.user?.role === 'admin';
  for (const el of document.querySelectorAll('[data-owner-only]')) el.hidden = !isOwner;
  if ($('orch-local-approval')) $('orch-local-approval').value = orch.localApprovalMode || 'safe_auto';
  if ($('orch-local-max-tokens')) $('orch-local-max-tokens').value = String(orch.localMaxTokens || 32768);
  if ($('orch-local-max-steps')) $('orch-local-max-steps').value = String(orch.localMaxSteps || 40);
  if ($('orch-sub-routing')) $('orch-sub-routing').checked = orch.subscriptionAwareRouting !== false;
  if ($('orch-subagents-enabled')) $('orch-subagents-enabled').checked = orch.subagentsEnabled !== false;
  if ($('orch-skip-planner')) $('orch-skip-planner').checked = orch.skipPlannerOnSimple !== false;
  if ($('orch-notify-tg')) $('orch-notify-tg').checked = orch.notifyTelegramLongJobs !== false;

  const limitsEl = $('orch-limits-list');
  if (limitsEl) {
    const workers = appState.limitsData?.workers || [];
    if (!workers.length) {
      limitsEl.innerHTML = `<div class="empty-inline">Click Refresh limits to inspect live subscription quotas and headroom.</div>`;
    } else {
      const fmtTok = (n) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n || 0));
      limitsEl.innerHTML =
        workers
          .filter((w) => w.enabled)
          .map((w) => {
            const wins = w.quota?.windows || [];
            const maxPct = w.quota?.maxPct ?? w.usage?.pct ?? null;
            const barCls = maxPct >= 85 ? ' is-crit' : maxPct >= 65 ? ' is-warn' : '';
            const cool = w.usage?.cooldown ? `<span class="step-chip" style="color:var(--danger)">Cooldown ${w.usage.cooldown.remainingSec}s</span>` : '';
            const winLine = wins.length
              ? wins.map((x) => `${esc(x.label)}: <strong>${esc(x.pct)}%</strong>${x.resets ? ` (resets ${esc(x.resets)})` : ''}`).join(' · ')
              : esc(w.quota?.note || `5h: ${fmtTok(w.usage?.used5h)} · 7d: ${fmtTok(w.usage?.used7d)} tok`);
            return (
              `<div class="list-card" style="flex-direction:column;align-items:stretch;gap:6px">` +
                `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">` +
                  `<div><span style="font-weight:600">${esc(w.label)}</span> <span class="picker-option-sub">(${esc(w.role)})</span></div>` +
                  `<div class="conn-card-meta">${cool}<span class="step-chip">Headroom ${esc(w.headroom)}/100</span></div>` +
                `</div>` +
                `<div class="picker-option-sub">${winLine}</div>` +
                (maxPct != null ? `<div class="quota-bar-wrap"><div class="quota-bar-fill${barCls}" style="width:${Math.min(100, Math.max(0, maxPct))}%"></div></div>` : '') +
              `</div>`
            );
          })
          .join('') || `<div class="empty-inline">No enabled connections.</div>`;
    }
  }

  const usageEl = $('orch-usage-stats');
  if (usageEl) {
    const u = appState.usageStats;
    if (!u || (!u.turns && !u.calls)) {
      usageEl.innerHTML = `<div class="empty-inline">Usage metrics appear here after your first turn.</div>`;
    } else {
      const fmt = (n) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n || 0));
      const usd = (b) => (b.calls && b.priceUnknownCalls === b.calls ? 'price unknown' : `$${Number(b.usd ?? b.costUsd ?? 0).toFixed(Number(b.usd ?? b.costUsd ?? 0) < 1 ? 4 : 2)}${b.priceUnknownCalls ? ' + unknown' : ''}`);
      const fpPct = u.turns ? Math.round((u.fastPathTurns / u.turns) * 100) : 0;
      const t = u.today || { calls: 0, input: 0, output: 0, usd: 0, priceUnknownCalls: 0 };
      const rows = (obj, limit = 8) =>
        Object.entries(obj || {})
          .slice(0, limit)
          .map(([k, b]) => `<div class="conn-card-meta"><span><code class="mono">${esc(k)}</code></span><span>·</span><span>${b.calls} call${b.calls === 1 ? '' : 's'}${b.errors ? ` (${b.errors} failed)` : ''}</span><span>·</span><span>${fmt(b.input)} in / ${fmt(b.output)} out${b.cached ? ` / ${fmt(b.cached)} cached` : ''}</span><span>·</span><span>${esc(usd(b))}</span></div>`)
          .join('');
      const days = Object.entries(u.byDay || {}).slice(-7).reverse();
      usageEl.innerHTML =
        `<div class="list-card">` +
          `<div><div style="font-weight:600">${u.calls || 0} model calls · ${u.turns} turns across ${u.sessionsCount} chat${u.sessionsCount === 1 ? '' : 's'} (last ${u.days || 'all'} days)</div>` +
          `<div class="conn-card-meta"><span>Input: <code class="mono">${fmt(u.inputTokens)}</code></span><span>·</span>` +
          `<span>Output: <code class="mono">${fmt(u.outputTokens)}</code></span><span>·</span>` +
          `<span>Cache hit: <code class="mono">${u.cacheHitPct}%</code></span><span>·</span>` +
          `<span>Spend: <code class="mono">${esc(usd({ calls: u.calls, usd: u.costUsd, priceUnknownCalls: u.priceUnknownCalls }))}</code></span><span>·</span>` +
          `<span>Fast-path skips: <code class="mono">${fpPct}%</code></span></div>` +
          `<div class="conn-card-meta"><span>Today: <code class="mono">${fmt((t.input || 0) + (t.output || 0))}</code> tokens${u.caps?.maxDailyTokens ? ` of ${fmt(u.caps.maxDailyTokens)} cap` : ''}, <code class="mono">${esc(usd(t))}</code></span>` +
          `${u.estimatedCalls ? `<span>·</span><span>${u.estimatedCalls} call${u.estimatedCalls === 1 ? '' : 's'} with estimated tokens</span>` : ''}</div></div>` +
          `<div class="conn-card-meta"><span class="step-chip">fast ${u.byTier?.fast || 0}</span><span class="step-chip">bal ${u.byTier?.balanced || 0}</span><span class="step-chip">deep ${u.byTier?.deep || 0}</span>` +
          Object.entries(u.byRole || {}).map(([r, b]) => `<span class="step-chip">${esc(r)} ${b.calls}</span>`).join('') + `</div>` +
          (days.length ? `<div style="font-weight:600;margin-top:8px">By day</div>${rows(Object.fromEntries(days), 7)}` : '') +
          (Object.keys(u.byProvider || {}).length ? `<div style="font-weight:600;margin-top:8px">By provider</div>${rows(u.byProvider)}` : '') +
          (Object.keys(u.byModel || {}).length ? `<div style="font-weight:600;margin-top:8px">By model</div>${rows(u.byModel)}` : '') +
          `<div class="picker-option-sub">Prices: built-in list prices (${esc(u.pricesAsOf || '')}) or your overrides; local runtimes are free, subscriptions are not priced per token.</div>` +
        `</div>`;
    }
  }

  const tiers = appState.modelTiers || {};
  const tierEl = $('orch-tier-table');
  if (tierEl && Object.keys(tiers).length) {
    tierEl.innerHTML = Object.entries(tiers)
      .map(
        ([agent, t]) =>
          `<div class="list-card">` +
            `<div style="font-weight:600;text-transform:capitalize">${esc(agent)}</div>` +
            `<div class="conn-card-meta">` +
              `<span>Fast: <code class="mono">${esc(t.fast.model)} (${esc(t.fast.effort)})</code></span>` +
              `<span>·</span>` +
              `<span>Balanced: <code class="mono">${esc(t.balanced.model)} (${esc(t.balanced.effort)})</code></span>` +
              `<span>·</span>` +
              `<span>Deep: <code class="mono">${esc(t.deep.model)} (${esc(t.deep.effort)})</code></span>` +
            `</div>` +
          `</div>`,
      )
      .join('');
  }

  const conns = appState.connections;
  const optionsHtml = conns
    .map((c) => `<option value="${esc(c.id)}">${esc(c.label)}${c.connected ? '' : ' (not connected)'}</option>`)
    .join('');

  $('orch-planner').innerHTML = optionsHtml;
  $('orch-planner').value = orch.plannerId || conns[0]?.id || '';

  $('orch-fallback').innerHTML = `<option value="">None</option>${optionsHtml}`;
  $('orch-fallback').value = (orch.fallbackIds || [])[0] || '';

  const workerSet = new Set(orch.workerIds || []);
  $('orch-workers-list').innerHTML = conns
    .map(
      (c) =>
        `<label class="worker-check">` +
          `<div class="worker-check-left">` +
            `<input type="checkbox" name="orch-worker" value="${esc(c.id)}" ${workerSet.has(c.id) ? 'checked' : ''} />` +
            `<div><div style="font-weight:600;font-size:0.84rem">${esc(c.label)}</div><div class="picker-option-sub">${esc(c.role)} · ${esc(c.model || c.cliAgent || '')}</div></div>` +
          `</div>` +
          `<span class="conn-status-pill ${c.enabled && c.connected ? 'is-ok' : 'is-off'}">${c.enabled && c.connected ? 'Active' : 'Inactive'}</span>` +
        `</label>`,
    )
    .join('');

  $('orch-system').value = orch.systemPrompt || '';
}

// ---------- Admin View ----------
// Hosted mode: invite links (single use, expiry, note), members with their
// usage (disable, enable, delete) and the per-account limits.
const HOSTED_LIMIT_FIELDS = [
  ['dailyTokens', 'Tokens per day', 'per account, UTC day; 0 = no hosted cap'],
  ['maxRuns', 'Replies at once', 'per account'],
  ['quotaMb', 'Storage (MB)', 'chats, usage and uploads per account'],
  ['maxUploadMb', 'Largest upload (MB)', ''],
  ['maxBodyKb', 'Largest request (KB)', ''],
  ['maxMembers', 'Members', 'invited accounts'],
];
function renderHostedAdmin(data) {
  const h = data.hosted || {};
  $('hosted-access').hidden = false;
  $('hosted-limits').hidden = false;
  const now = Date.now();
  const invites = data.invites || [];
  $('hosted-invites-list').innerHTML = invites.length
    ? invites
        .map((inv) => {
          const used = (inv.uses || 0) >= (inv.maxUses || 1);
          const expired = inv.expiresAt && now > inv.expiresAt;
          const link = `${location.origin}/#invite=${inv.code}`;
          const state = used ? 'Used' : expired ? 'Expired' : `Open until ${new Date(inv.expiresAt).toLocaleString()}`;
          return (
            `<div class="list-card">` +
              `<div class="invite-meta"><div style="font-weight:600">${esc(inv.note || 'Invite')}</div>` +
              `<div class="picker-option-sub">${esc(state)} · created ${esc(new Date(inv.createdAt).toLocaleString())}</div>` +
              (used || expired ? '' : `<div class="picker-option-sub mono">${esc(link)}</div>`) +
              `</div>` +
              `<div class="conn-card-actions">` +
                (used || expired ? '' : `<button class="btn btn-secondary btn-sm" type="button" data-copy-text="${esc(link)}">Copy link</button>`) +
                `<button class="btn btn-secondary btn-sm" type="button" data-del-invite="${esc(inv.code)}">${used || expired ? 'Remove' : 'Revoke'}</button>` +
              `</div>` +
            `</div>`
          );
        })
        .join('')
    : `<div class="empty-inline">No invite links yet.</div>`;

  const lim = h.limits || {};
  const envLim = h.envLimits || {};
  const over = h.overrides || {};
  $('hosted-limits-form').innerHTML =
    HOSTED_LIMIT_FIELDS.map(
      ([k, label, sub]) =>
        `<label class="field"><span>${esc(label)}</span>` +
        `<input type="number" min="0" step="1" data-hosted-limit="${k}" value="${k in over ? esc(String(over[k])) : ''}" placeholder="${esc(String(envLim[k] ?? lim[k] ?? ''))}" />` +
        (sub ? `<small class="picker-option-sub">${esc(sub)}</small>` : '') +
        `</label>`,
    ).join('') +
    `<div class="form-actions"><button class="btn btn-primary" type="submit">Save limits</button><span class="picker-option-sub">${esc(`${h.members ?? 0} of ${lim.maxMembers ?? '?'} members`)}</span></div>`;

  $('users-list').innerHTML = (data.users || [])
    .map((u) => {
      const name = u.memberUsername || u.username || u.firstName;
      const usage = `${fmtCount(u.todayTokens || 0)} tokens today · ${fmtBytes(u.storageBytes || 0)} of ${lim.quotaMb ?? '?'} MB`;
      return (
        `<div class="list-card">` +
          `<div><div style="font-weight:600">${esc(name)}${u.inviteNote ? ` <span class="picker-option-sub">(${esc(u.inviteNote)})</span>` : ''}</div>` +
          `<div class="picker-option-sub">${esc(u.role === 'admin' ? 'Owner' : u.status === 'active' ? 'Active' : 'Disabled')} · ${esc(usage)}</div></div>` +
          (u.role === 'admin'
            ? `<span class="conn-status-pill is-ok">Owner</span>`
            : `<div class="conn-card-actions">` +
                (u.status === 'active'
                  ? `<button class="btn btn-secondary btn-sm" type="button" data-user-status="${esc(u.id)}:blocked">Disable</button>`
                  : `<button class="btn btn-primary btn-sm" type="button" data-user-status="${esc(u.id)}:active">Enable</button>`) +
                `<button class="btn btn-danger btn-sm" type="button" data-delete-user="${esc(u.id)}" data-user-name="${esc(name)}">Delete</button>` +
              `</div>`) +
        `</div>`
      );
    })
    .join('');
}

function renderAdminView() {
  const data = appState.adminData;
  if (!data) return;
  if (appState.hosted) return renderHostedAdmin(data);
  $('btn-policy-invite').classList.toggle('is-selected', data.policy === 'invite');
  $('btn-policy-open').classList.toggle('is-selected', data.policy === 'open');

  const invEl = $('invites-list');
  if (!(data.invites || []).length) {
    invEl.innerHTML = `<div class="empty-inline">No active invite codes yet. Click Generate invite above.</div>`;
  } else {
    invEl.innerHTML = data.invites
      .map((inv) => {
        const link = `https://t.me/${data.botUsername || appState.botUsername}?start=inv_${inv.code}`;
        return (
          `<div class="list-card">` +
            `<div><div class="mono" style="font-weight:600">${esc(inv.code)}</div><div class="picker-option-sub">Uses: ${inv.uses || 0}/${inv.maxUses || 5} · ${esc(link)}</div></div>` +
            `<div class="conn-card-actions">` +
              `<button class="btn btn-secondary btn-sm" type="button" data-copy-text="${esc(link)}">Copy link</button>` +
              `<button class="btn btn-secondary btn-sm" type="button" data-copy-text="${esc(inv.code)}">Copy code</button>` +
              `<button class="btn btn-secondary btn-sm" type="button" data-del-invite="${esc(inv.code)}">Revoke</button>` +
            `</div>` +
          `</div>`
        );
      })
      .join('');
  }

  const usersEl = $('users-list');
  usersEl.innerHTML = (data.users || [])
    .map(
      (u) =>
        `<div class="list-card">` +
          `<div>` +
            `<div style="font-weight:600">${esc(u.firstName)} ${u.username ? `<span class="mono" style="color:var(--muted)">@${esc(u.username)}</span>` : ''}</div>` +
            `<div class="picker-option-sub">ID: ${esc(u.id)} · ${esc(u.role)} · <b>${esc(u.status)}</b> · Shell: ${u.allowShell ? 'yes' : 'no'}</div>` +
          `</div>` +
          (u.role === 'admin'
            ? `<span class="conn-status-pill is-ok">Owner</span>`
            : `<div class="conn-card-actions">` +
                (u.status !== 'active'
                  ? `<button class="btn btn-primary btn-sm" type="button" data-user-status="${esc(u.id)}:active">Approve</button>`
                  : `<button class="btn btn-secondary btn-sm" type="button" data-user-status="${esc(u.id)}:blocked">Block</button>`) +
                `<button class="btn btn-secondary btn-sm" type="button" data-user-shell="${esc(u.id)}:${u.allowShell ? '0' : '1'}">${u.allowShell ? 'Disable shell' : 'Allow shell'}</button>` +
              `</div>`) +
        `</div>`,
    )
    .join('');
}

async function openJobLogModal(jobId) {
  openPicker(`Job Log #${jobId}`, `<div class="empty-inline">Loading raw log...</div>`);
  try {
    const data = await api(`/api/jobs/${encodeURIComponent(jobId)}/log`);
    $('picker-body').innerHTML = `<pre class="tool-pre" style="max-height:66dvh">${esc(data.content || '(empty)')}</pre>`;
  } catch (err) {
    $('picker-body').innerHTML = `<div class="empty-inline">${esc(err.message)}</div>`;
  }
}

async function openGitDiffModal(overrideCwd = null, overrideServerId = null) {
  const cwd = overrideCwd || appState.activeSession?.cwd || appState.user?.workspaceDir || '/root';
  const serverId = overrideServerId || appState.activeSession?.serverId || 'local';
  const srv = getServerById(serverId);
  openPicker(`Git Diff · ${srv.type === 'ssh' ? `${srv.label} · ` : ''}${shortDir(cwd)}`, `<div class="empty-inline">Loading git status &amp; diff...</div>`);
  try {
    const data = await api(`/api/diff?cwd=${encodeURIComponent(cwd)}&serverId=${encodeURIComponent(serverId)}`);
    if (!data.isGit) {
      $('picker-body').innerHTML = `<div class="empty-inline"><code>${esc(cwd)}</code> is not a git repository.</div>`;
      return;
    }
    const diffHtml = data.diff
      ? data.diff
          .split('\n')
          .map((line) => {
            const cls = line.startsWith('+') && !line.startsWith('+++') ? ' is-add' : line.startsWith('-') && !line.startsWith('---') ? ' is-del' : line.startsWith('@@') ? ' is-hunk' : '';
            return `<span class="diff-line${cls}">${esc(line)}</span>`;
          })
          .join('')
      : '<span class="diff-line">Working tree clean — no unstaged diff.</span>';
    const commitFormHtml =
      data.status && data.status.trim()
        ? `<form id="git-commit-form" data-commit-cwd="${esc(cwd)}" data-commit-server="${esc(serverId)}" style="display:flex;gap:8px;margin-top:6px">` +
            `<input id="git-commit-msg" class="search-input" style="height:40px;flex:1" type="text" placeholder="Commit message (stages all changes)..." required />` +
            `<button class="btn btn-primary btn-sm" style="height:40px" type="submit">Stage &amp; Commit</button>` +
          `</form>`
        : '';
    $('picker-body').innerHTML =
      `<div style="font-size:0.84rem;color:var(--muted)">Branch: <code class="mono">${esc(data.branch)}</code></div>` +
      `<pre class="diff-lines"><span class="diff-line">${esc(data.status || 'Clean')}</span></pre>` +
      `<pre class="diff-lines" style="max-height:46dvh">${diffHtml}</pre>` +
      commitFormHtml;
  } catch (err) {
    $('picker-body').innerHTML = `<div class="empty-inline">${esc(err.message)}</div>`;
  }
}

function renderSchedulesAndApprovals() {
  const apprEl = $('approvals-list');
  if (!apprEl) return;
  apprEl.innerHTML = !appState.approvals.length
    ? `<div class="empty-inline">No pending command confirmations.</div>`
    : appState.approvals
        .map(
          (a) =>
            `<div class="list-card">` +
              `<div><div class="mono" style="font-size:0.84rem;white-space:pre-wrap">${esc(a.cmd)}</div>` +
                `<div class="picker-option-sub">${a.sessionTitle ? `${esc(a.sessionTitle)} · ` : ''}${esc(a.cwd)} · asked ${esc(relTime(new Date(a.createdAt).toISOString()))}` +
                `${a.expiresAt ? ` · expires ${esc(new Date(a.expiresAt).toLocaleString())}` : ''}${a.restored ? ' · kept across a restart' : ''}</div></div>` +
              `<div class="approval-actions">${a.elevated ? elevationFieldHtml(a.id) : ''}<button class="btn btn-danger btn-sm" type="button" data-approve="${esc(a.id)}">${a.elevated ? 'Allow once' : 'Approve'}</button><button class="btn btn-secondary btn-sm" type="button" data-reject="${esc(a.id)}">Reject</button></div>` +
            `</div>`,
        )
        .join('');

  const schedEl = $('schedules-list');
  if (!schedEl) return;
  schedEl.innerHTML = !appState.schedules.length
    ? `<div class="empty-inline">No recurring schedules yet.</div>`
    : appState.schedules
        .map(
          (s) =>
            `<div class="list-card">` +
              `<div><div style="font-weight:500">${esc(s.task)}</div><div class="picker-option-sub">Every ${esc(s.minutes)}m · #${esc(s.id)}</div></div>` +
              `<button class="btn btn-secondary btn-sm" type="button" data-del-sched="${esc(s.id)}">Delete</button>` +
            `</div>`,
        )
        .join('');
}

async function refreshLimits(force = false) {
  try {
    appState.limitsData = await api(`/api/limits${force ? '?refresh=1' : ''}`);
  } catch {}
}

async function refreshSkills() {
  try {
    const data = await api('/api/skills');
    appState.skills = data.skills || [];
    renderSkillsView();
  } catch (err) {
    showToast(err.message);
  }
}

function renderSkillsView() {
  const localEl = $('local-skills-list');
  const globalEl = $('global-skills-list');
  if (!localEl || !globalEl) return;

  const modelSel = $('skill-model-bind');
  if (modelSel) {
    const prevVal = modelSel.value;
    const localConns = (appState.connections || []).filter(
      (c) => c.category === 'local' || ['violet', 'ollama', 'lmstudio', 'vllm', 'llamacpp', 'local_custom'].includes(c.provider),
    );
    modelSel.innerHTML =
      `<option value="">All models in selected scope</option>` +
      localConns.map((c) => `<option value="${esc(c.id)}">${esc(c.label)} (${esc(c.model || c.id)})</option>`).join('');
    if (prevVal) modelSel.value = prevVal;
  }

  const renderCard = (s) => {
    const kb = s.bytes >= 1024 ? `${(s.bytes / 1024).toFixed(1)} KB` : `${s.bytes || 0} B`;
    const scopeLabel = s.scope === 'local' ? 'Local only' : s.scope === 'subscription' ? 'Subscriptions' : 'All models';
    const trig = (s.triggers || []).length ? ` · triggers: ${s.triggers.join(', ')}` : '';
    const bound = (s.modelIds || []).length ? ` · bound: ${s.modelIds.join(', ')}` : '';
    return (
      `<div class="list-card" style="flex-direction:column;align-items:stretch;gap:8px">` +
        `<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;flex-wrap:wrap">` +
          `<div>` +
            `<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">` +
              `<span style="font-weight:600">${esc(s.name)}</span>` +
              `<span class="skill-scope-pill${s.scope === 'local' ? ' is-local' : ''}">${esc(scopeLabel)}</span>` +
              (s.alwaysOn ? `<span class="step-chip">Always on</span>` : `<span class="step-chip">On-demand</span>`) +
              `<span class="mono picker-option-sub">${esc(kb)}</span>` +
            `</div>` +
            `<div class="picker-option-sub" style="margin-top:3px">${esc(s.description || s.filename || '')}${esc(trig)}${esc(bound)}</div>` +
          `</div>` +
          `<div class="conn-card-actions">` +
            `<button class="btn btn-secondary btn-sm" type="button" data-toggle-skill="${esc(s.id)}">${s.enabled ? 'Disable' : 'Enable'}</button>` +
            `<button class="btn btn-secondary btn-sm" type="button" data-edit-skill="${esc(s.id)}">Edit</button>` +
            `<button class="btn btn-secondary btn-sm" type="button" data-del-skill="${esc(s.id)}">Delete</button>` +
          `</div>` +
        `</div>` +
      `</div>`
    );
  };

  const localSkills = appState.skills.filter((s) => s.scope === 'local');
  const globalSkills = appState.skills.filter((s) => s.scope !== 'local');
  localEl.innerHTML = localSkills.length
    ? localSkills.map(renderCard).join('')
    : `<div class="empty-inline">No Local Model skills uploaded yet. Upload a <code>SKILL.md</code> / <code>.md</code> file or click <strong>+ New local skill</strong>.</div>`;
  globalEl.innerHTML = globalSkills.length
    ? globalSkills.map(renderCard).join('')
    : `<div class="empty-inline">No Subscription or Shared skills yet.</div>`;
}

function openSkillEditor(skill = null, defaultScope = 'local') {
  const form = $('skill-editor-form');
  if (!form) return;
  form.hidden = false;
  $('skill-form-title').textContent = skill ? `Edit skill: ${skill.name}` : defaultScope === 'local' ? 'New Local Model skill' : 'New Subscription / Shared skill';
  $('skill-edit-id').value = skill?.id || '';
  $('skill-name').value = skill?.name || '';
  $('skill-scope').value = skill?.scope || defaultScope;
  $('skill-desc').value = skill?.description || '';
  $('skill-triggers').value = (skill?.triggers || []).join(', ');
  $('skill-always-on').checked = Boolean(skill?.alwaysOn);
  $('skill-content').value = skill?.content || '';
  if ($('skill-model-bind')) $('skill-model-bind').value = skill?.modelIds?.[0] || '';
  form.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  $('skill-name').focus();
}

async function openSubagentsModal() {
  if (!appState.activeSession) return;
  try {
    const data = await api(`/api/sessions/${appState.activeSession.id}/subagents`);
    appState.sessionSubagents = data.subagents || [];
  } catch {
    appState.sessionSubagents = [];
  }
  const conns = (appState.connections || []).filter((c) => c.enabled);
  const connOpts =
    `<option value="">Auto (best subscription/local for role)</option>` +
    conns.map((c) => `<option value="${esc(c.id)}">${esc(c.label)} (${esc(c.role)})</option>`).join('');
  const listHtml = appState.sessionSubagents.length
    ? appState.sessionSubagents
        .slice()
        .reverse()
        .map(
          (s) =>
            `<div class="list-card" style="flex-direction:column;align-items:stretch;gap:6px">` +
              `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px">` +
                `<div><span class="subagent-role-badge">${esc(s.role)}</span> <strong>${esc(s.agent)}</strong> <span class="picker-option-sub">${esc(s.status)} · ${esc(s.elapsedSec)}s</span></div>` +
                (s.status === 'running' ? `<button class="btn btn-danger btn-sm" type="button" data-cancel-subagent="${esc(s.id)}">Stop</button>` : '') +
              `</div>` +
              `<div class="picker-option-sub">${esc(s.task)}</div>` +
              (s.output ? `<pre class="tool-pre" style="max-height:140px">${esc(s.output.slice(0, 1200))}</pre>` : '') +
            `</div>`,
        )
        .join('')
    : `<div class="empty-inline">No subagents launched in this session yet. Spawn one below or type <code>/subagent reviewer check auth.mjs</code> in chat.</div>`;
  const body =
    `<form id="spawn-subagent-form" class="conn-form" style="margin-bottom:14px">` +
      `<div class="form-grid">` +
        `<label class="field"><span>Role</span>` +
          `<select id="sub-role">` +
            `<option value="researcher">Researcher (read-only)</option>` +
            `<option value="coder">Coder</option>` +
            `<option value="reviewer">Reviewer (read-only)</option>` +
            `<option value="tester">Tester / Verifier</option>` +
            `<option value="architect">Architect (read-only)</option>` +
            `<option value="general">General</option>` +
          `</select>` +
        `</label>` +
        `<label class="field"><span>Worker / Model</span><select id="sub-model">${connOpts}</select></label>` +
        `<label class="field field-span-2"><span>Subagent task</span>` +
          `<textarea id="sub-task" class="text-area-field" rows="3" placeholder="e.g. Inspect auth.mjs and list any edge cases or missing tests" required></textarea>` +
        `</label>` +
      `</div>` +
      `<div class="form-actions"><button class="btn btn-primary" type="submit">Launch subagent</button></div>` +
    `</form>` +
    `<div class="stack-list">${listHtml}</div>`;
  openPicker('Subagents', body);
}

function switchSettingsTab(tab) {
  appState.settingsTab = tab;
  document.querySelectorAll('.seg-tab').forEach((btn) => btn.classList.toggle('is-active', btn.dataset.stab === tab));
  for (const t of ['orchestrator', 'skills', 'schedules', 'notifications', 'remote', 'admin', 'account', 'about']) {
    const el = $(`spanel-${t}`);
    if (el) el.hidden = t !== tab;
  }
  if (tab === 'account') refreshAccountSessions();
  if (tab === 'notifications') refreshNotificationsPanel();
  if (tab === 'about') refreshUpdateStatus();
  if (tab === 'remote') remoteUi.refreshPanel().catch((err) => showToast(err.message));
  if (tab === 'orchestrator') Promise.all([refreshConnections(), refreshUsage(), refreshLimits()]).then(renderOrchestratorView);
  if (tab === 'skills') Promise.all([refreshConnections(), refreshSkills()]).then(renderSkillsView);
  if (tab === 'schedules') refreshSchedulesAndApprovals();
  if (tab === 'admin') refreshAdmin();
}

const VIEWS = ['chat', 'code', 'connections', 'settings', 'devices'];
async function switchView(view, opts = {}) {
  // Backward-compatible mapping
  if (view === 'sessions') view = 'code';
  if (['orchestrator', 'schedules', 'admin'].includes(view)) {
    appState.settingsTab = view;
    view = 'settings';
  }
  // An open computer has chats (and code), not this server's settings.
  if (appState.remote && !['chat', 'code'].includes(view)) view = 'chat';
  appState.view = view;
  for (const v of VIEWS) {
    const el = $(`view-${v}`);
    if (el) el.hidden = v !== view;
  }
  closeDrawer();
  if (view === 'chat' && !opts.keepActiveThread) {
    appState.sideFilter = 'chat';
    if (!appState.activeSession || threadKind(appState.activeSession) !== 'chat') {
      const latestChat = appState.sessions.find((s) => threadKind(s) === 'chat');
      if (latestChat) {
        await selectSession(latestChat.id, { openView: false });
      } else {
        await createNewSession('chat');
      }
    }
  }
  if (view === 'code') {
    appState.sideFilter = 'session';
    renderCodeView();
  }
  if (view === 'connections') {
    refreshConnections();
    refreshProviderHealth();
  }
  if (view === 'devices') remoteUi.refreshDevices().catch((err) => showToast(err.message));
  if (view === 'settings') switchSettingsTab(appState.settingsTab || 'orchestrator');
  syncNavAndKind();
  renderSidebar();
}

function openDrawer() {
  $('sidebar').classList.remove('is-collapsed');
  if ($('btn-expand-sidebar')) $('btn-expand-sidebar').hidden = true;
  $('sidebar').classList.add('is-open');
  $('drawer-backdrop').hidden = false;
}

function closeDrawer() {
  $('sidebar').classList.remove('is-open');
  $('drawer-backdrop').hidden = true;
}

// ---------- Data Loading & SSE ----------
async function importChats() {
  const frame = document.createElement('iframe');
  const origin = 'http://127.0.0.1:8080';
  frame.hidden = true;
  frame.src = origin + '/?import';
  const controller = new AbortController();
  const button = $('import-chats');
  button.disabled = true;
  let count = 0;
  let timer;
  try {
    const chats = await new Promise((resolve,reject) => {
      timer = setTimeout(() => reject(Error('Could not read saved chats')),15000);
      window.addEventListener('message', e => {
        if (e.origin !== origin || e.source !== frame.contentWindow) return;
        if (!Array.isArray(e.data?.chats)) reject(Error('Browser storage unavailable'));
        else resolve(e.data.chats);
      },{signal:controller.signal});
      frame.onload = () => frame.contentWindow.postMessage('import-chats',origin);
      document.body.append(frame);
    });
    for (const chat of chats) {
      const result = await api('/api/import-chat',{method:'POST',json:chat});
      if (result.imported) count++;
    }
    showToast(count ? `Imported ${count} chats` : 'No new chats found in this browser');
  } catch (err) { showToast(err.message); }
  finally {
    clearTimeout(timer);
    controller.abort();
    frame.remove();
    button.disabled = false;
    await refreshSessions(false);
  }
}

async function refreshConnections() {
  const data = await api('/api/connections');
  appState.connections = data.connections || [];
  if (location.origin === 'http://127.0.0.1:8788' && appState.user?.id === 'local-admin') {
    $('import-chats').hidden = false;
    $('import-chats').onclick = importChats;
  }
  if (Array.isArray(data.servers)) appState.servers = data.servers;
  appState.orchestrator = data.orchestrator || null;
  if (data.presets) appState.presets = data.presets;
  if (data.localPresets) appState.localPresets = data.localPresets;
  if (data.modelTiers) appState.modelTiers = data.modelTiers;
  renderUserFooter();
  renderTopbar();
  renderSidebar();
  if (appState.view === 'connections') renderConnectionsView();
  if (appState.view === 'settings' && appState.settingsTab === 'orchestrator') renderOrchestratorView();
  if (appState.view === 'chat' && !(appState.activeSession?.messages || []).length) renderMessages(false);
}

async function refreshUsage() {
  try {
    appState.usageStats = await api('/api/usage');
  } catch {}
}

async function refreshAdmin() {
  if (appState.user?.role !== 'admin') return;
  appState.adminData = await api('/api/admin/overview');
  renderAdminView();
}

async function refreshSessions(selectFirstIfEmpty = false) {
  const data = await api('/api/sessions');
  appState.sessions = data.sessions || [];
  renderSidebar();
  if ((selectFirstIfEmpty || !appState.activeSessionId) && appState.sessions.length) {
    const last = sessionStorage.getItem('virelia-active-session');
    await selectSession(appState.sessions.find(s => s.id === last)?.id || appState.sessions[0].id);
  }
}

async function selectSession(id, { openView = true } = {}) {
  appState.activeSessionId = id;
  sessionStorage.setItem("virelia-active-session", id);
  const data = await api(`/api/sessions/${encodeURIComponent(id)}`);
  if (appState.activeSessionId !== id) return;
  appState.activeSession = data.session;
  appState.sideFilter = threadKind(data.session);
  renderSidebar();
  renderTopbar();
  renderMessages(true);
  if (openView) {
    appState.view = 'chat';
    for (const v of VIEWS) {
      const el = $(`view-${v}`);
      if (el) el.hidden = v !== 'chat';
    }
    syncNavAndKind();
  }
  closeDrawer();
}

// Elevated actions (a step the agent's sandbox blocked) need a fresh
// confirmation: the admin passphrase, or freshly signed Telegram data.
function elevationFieldHtml(id) {
  if (appState.elevation === 'password') {
    return `<input class="approval-pass mono" type="password" data-approval-pass="${esc(id)}" placeholder="Virelia passphrase" autocomplete="current-password" aria-label="Virelia passphrase" />`;
  }
  if (appState.elevation === 'unavailable') {
    return `<span class="approval-note">Set VIRELIA_ADMIN_PASSWORD to allow actions outside the sandbox.</span>`;
  }
  return '';
}

async function resolveApproval(id, approve, scope = document) {
  if (appState.remote && approve) return remoteUi.approve(id).catch((err) => showToast(err.message));
  const body = {};
  if (approve) {
    const pass = scope.querySelector(`[data-approval-pass="${CSS.escape(id)}"]`);
    if (pass) {
      if (!pass.value.trim()) {
        pass.focus();
        showToast('Enter your Virelia passphrase to allow this action.');
        return false;
      }
      body.password = pass.value;
    }
    if (appState.elevation === 'telegram' && tg?.initData) body.initData = tg.initData;
  }
  try {
    await api(`/api/approvals/${encodeURIComponent(id)}/${approve ? 'approve' : 'reject'}`, { method: 'POST', json: body });
    showToast(approve ? 'Approved' : 'Declined');
    return true;
  } catch (err) {
    showToast(err.message);
    return false;
  }
}

async function refreshAccountSessions() {
  const el = $('account-sessions');
  if (!el) return;
  const usage = $('hosted-usage');
  if (usage) {
    usage.hidden = !appState.hosted;
    if (appState.hosted) {
      api('/api/me')
        .then((me) => {
          const h = me.hosted;
          if (!h) return;
          const cap = h.limits.dailyTokens ? ` of ${fmtCount(h.limits.dailyTokens)}` : '';
          usage.textContent = `This hosted server: ${fmtCount(h.todayTokens)}${cap} tokens used today (resets 00:00 UTC) · storage ${fmtBytes(h.storageBytes)} of ${h.limits.quotaMb} MB · ${h.limits.maxRuns} reply at a time.`;
        })
        .catch(() => {});
    }
  }
  try {
    const { sessions } = await api('/api/auth/sessions');
    const fmt = (sec) => new Date(sec * 1000).toLocaleString();
    el.innerHTML = (sessions || []).length
      ? sessions
          .map(
            (x) =>
              `<div class="list-card"><div>` +
                `<div style="font-weight:600">${esc(x.method)}${x.current ? ' · this device' : ''}</div>` +
                `<div class="picker-option-sub">Signed in ${esc(fmt(x.createdAt))} · last used ${esc(fmt(x.lastSeenAt))}</div>` +
                `<div class="picker-option-sub mono">${esc(x.ua || '')}</div>` +
              `</div></div>`,
          )
          .join('')
      : `<div class="empty-inline">No active sessions.</div>`;
  } catch (err) {
    el.innerHTML = `<div class="empty-inline">${esc(err.message)}</div>`;
  }
}

async function refreshSchedulesAndApprovals() {
  const [sData, aData] = await Promise.all([api('/api/schedules'), api('/api/approvals')]);
  appState.schedules = sData.schedules || [];
  appState.approvals = aData.approvals || [];
  renderSchedulesAndApprovals();
}

// Live updates, from this server's event stream or from a computer opened
// through the hub (same names and data).
const SERVER_EVENTS = {
  session_updated(ev) {
    const summary = JSON.parse(ev.data);
    const idx = appState.sessions.findIndex((s) => s.id === summary.id);
    if (idx >= 0) appState.sessions[idx] = summary;
    else appState.sessions.unshift(summary);
    appState.sessions.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
    if (appState.activeSession && appState.activeSession.id === summary.id) {
      Object.assign(appState.activeSession, {
        kind: summary.kind || appState.activeSession.kind,
        title: summary.title,
        serverId: summary.serverId || 'local',
        cwd: summary.cwd,
        mode: summary.mode,
        readOnly: summary.readOnly,
        agentSessions: summary.agentSessions,
        running: summary.running,
        remote: summary.remote,
        ...(summary.tools !== undefined ? { tools: summary.tools } : {}),
      });
      renderTopbar();
    }
    renderSidebar();
    if (appState.view === 'code') renderCodeView();
  },
  session_deleted(ev) {
    const { id } = JSON.parse(ev.data);
    appState.sessions = appState.sessions.filter((s) => s.id !== id);
    renderSidebar();
    if (appState.view === 'code') renderCodeView();
    if (appState.activeSessionId === id && appState.sessions.length) selectSession(appState.sessions[0].id);
  },
  notify(ev) {
    let p = {};
    try {
      p = JSON.parse(ev.data);
    } catch {
      return;
    }
    showLocalNotification(p);
    if (!appHidden()) maybeNudgeNotifications(p);
  },
  message_delta(ev) {
    const { sessionId, message } = JSON.parse(ev.data);
    if (!appState.activeSession || appState.activeSession.id !== sessionId) return;
    const msgs = appState.activeSession.messages || [];
    const idx = msgs.findIndex((m) => m.id === message.id);
    if (idx >= 0) msgs[idx] = message;
    else msgs.push(message);
    appState.activeSession.messages = msgs;
    renderTopbar();
    renderMessages(false);
  },
  schedules_updated(ev) {
    appState.schedules = JSON.parse(ev.data);
    if (appState.view === 'settings' && appState.settingsTab === 'schedules') renderSchedulesAndApprovals();
  },
  // Test-after-save results and local runtimes going online/offline.
  connections_updated(ev) {
    try {
      appState.connections = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (appState.view === 'connections') renderConnectionsView();
  },
  remote_updated() {
    remoteUi.loadStatus();
  },
  approvals_updated(ev) {
    appState.approvals = JSON.parse(ev.data);
    if (appState.view === 'settings' && appState.settingsTab === 'schedules') renderSchedulesAndApprovals();
  },
  subagent_updated(ev) {
    const rec = JSON.parse(ev.data);
    if (!appState.activeSession || rec.sessionId !== appState.activeSession.id) return;
    const idx = appState.sessionSubagents.findIndex((x) => x.id === rec.id);
    if (idx >= 0) appState.sessionSubagents[idx] = rec;
    else appState.sessionSubagents.push(rec);
  },
};

// EventSource cannot send headers, so each (re)connect fetches a fresh
// single-use ticket that is only valid for /api/events for 60 seconds.
let sseRetryTimer = null;
let sseBackoff = 1500;
async function connectSSE() {
  clearTimeout(sseRetryTimer);
  if (appState.eventSource) appState.eventSource.close();
  appState.eventSource = null;
  const pill = $('conn-pill');
  const retry = () => {
    pill.classList.add('is-offline');
    pill.querySelector('.conn-label').textContent = 'Reconnecting';
    clearTimeout(sseRetryTimer);
    sseRetryTimer = setTimeout(() => connectSSE(), sseBackoff);
    sseBackoff = Math.min(sseBackoff * 1.6, 15_000);
  };
  if (!appState.token || appState.remote) return;
  let ticket;
  try {
    ({ ticket } = await api('/api/tickets', { method: 'POST', json: { purpose: 'events' } }));
  } catch (err) {
    if (err.status === 401) return; // api() already returned to the sign-in screen
    return retry();
  }
  const es = new EventSource(`/api/events?ticket=${encodeURIComponent(ticket)}`);
  appState.eventSource = es;

  es.addEventListener('connected', () => {
    sseBackoff = 1500;
    const reconnect = pill.classList.contains('is-offline');
    if (reconnect) refreshConnections().catch(err => showToast(err.message));
    if ((reconnect || appState.activeSession?.running) && appState.activeSessionId)
      selectSession(appState.activeSessionId,{openView:false}).catch(err => showToast(err.message));
    pill.classList.remove('is-offline');
    pill.querySelector('.conn-label').textContent = 'Live';
  });
  es.onerror = () => {
    // The ticket was single-use: reconnect with a new one instead of letting
    // EventSource retry the old URL.
    es.close();
    if (appState.eventSource === es) retry();
  };
  for (const [name, handler] of Object.entries(SERVER_EVENTS)) es.addEventListener(name, handler);
}

// ---------- Actions ----------
function handleCommand(input, target) {
  const actions = new Map([
    ['/model', () => openModePicker(target)],
    ['/agents', () => switchView('connections')],
    ['/skills', () => { appState.settingsTab = 'skills'; return switchView('settings'); }],
    ['/limits', () => { appState.settingsTab = 'orchestrator'; return switchView('settings'); }],
    ['/subagents', () => openSubagentsModal()],
    ['/compact', async () => {
      if (!appState.activeSession) return;
      const res = await api(`/api/sessions/${appState.activeSession.id}/compact`, { method: 'POST' });
      appState.activeSession = res.session;
      renderTopbar();
      renderMessages(true);
      showToast('Session compacted');
    }],
    ['/settings', () => {appState.settingsTab = 'orchestrator'; return switchView('settings');}],
    ['/code', () => switchView('code')],
    ['/project', () => openDirPicker(target)],
    ['/diff', () => target === 'code' ? openGitDiffModal(appState.codeCwd,appState.codeServerId) : openGitDiffModal()],
    ['/new', async () => {await createNewSession('chat'); await switchView('chat',{keepActiveThread:true});}],
    ['/help', () => openPicker('Virelia commands', [
      ...Array.from(actions.keys()),
      '/subagent <role> <task> — Run a specialist subagent (researcher|coder|reviewer|tester|architect)',
      '/team <goal> — Run a multi-agent subscription team (Research -> Build -> Review)',
    ].map((x) => `<div class="list-card"><code>${esc(x)}</code></div>`).join(''))],
  ]);
  const action = actions.get(input.value.trim());
  if (!action) return false;
  input.value = '';
  Promise.resolve().then(action).catch(err => showToast(err.message));
  return true;
}

// The user prompt a reply answered (the closest user message before it).
function promptFor(msgId) {
  const msgs = appState.activeSession?.messages || [];
  const idx = msgs.findIndex((m) => m.id === msgId);
  for (let k = idx - 1; k >= 0; k--) {
    if (msgs[k].role === 'user' && !msgs[k].isShell) return msgs[k];
  }
  return null;
}

// Re-run the prompt behind a reply: same tier (Retry) or Deep (Regenerate).
async function retryMessage(msgId, { deep = false } = {}) {
  const session = appState.activeSession;
  if (!session || session.running) return;
  const msg = (session.messages || []).find((m) => m.id === msgId);
  const user = promptFor(msgId);
  if (!user) return showToast('No prompt to re-run for this reply.');
  haptic('medium');
  showToast(deep ? 'Re-running at the Deep tier…' : 'Retrying…');
  const forceTier = deep ? 'deep' : ['fast', 'balanced', 'deep'].includes(msg?.tier) ? msg.tier : null;
  const thinking = localStorage.getItem('virelia_thinking') || 'auto';
  const webSearch = localStorage.getItem('virelia_web_search') || 'auto';
  await api(`/api/sessions/${session.id}/messages`, {
    method: 'POST',
    json: { text: user.text, forceTier, thinking, webSearch, attachments: user.attachments || [] },
  }).catch((err) => showToast(err.message));
}

async function runErrorAction(action, msgId) {
  if (action === 'retry') return retryMessage(msgId);
  if (action === 'other') {
    appState.retryAfterPick = msgId;
    openModePicker('active');
    showToast('Pick a model; the prompt is sent again with it.');
    return;
  }
  if (action === 'connections') return switchView('connections');
  if (action === 'cap') {
    await switchView('settings');
    switchSettingsTab('orchestrator');
    setTimeout(() => $('orch-token-cap')?.focus?.(), 300);
    return;
  }
  if (action === 'newchat') return createNewSession('chat');
}

async function sendPrompt() {
  if (!appState.activeSession) return;
  if (appState.activeSession.running) {
    haptic('medium');
    await api(`/api/sessions/${appState.activeSession.id}/cancel`, { method: 'POST' });
    showToast('Stopping active run...');
    return;
  }
  const input = $('prompt-input');
  const text = input.value.trim();
  if (!appState.shellMode && !appState.attachments.length && handleCommand(input,'active')) return;
  if (!text && !appState.attachments.length) return;

  haptic('light');
  const attachments = [...appState.attachments];
  const isShell = appState.shellMode;
  const forceTier = appState.tierOverride;
  input.value = '';
  autoResizeTextarea();
  appState.attachments = [];
  renderAttachments();
  if (appState.tierOverride) {
    appState.tierOverride = null;
    renderTopbar();
  }

  const thinking = localStorage.getItem('virelia_thinking') || 'auto';
  const webSearch = localStorage.getItem('virelia_web_search') || 'auto';
  try {
    await api(`/api/sessions/${appState.activeSession.id}/messages`, {
      method: 'POST',
      json: { text, isShell, attachments, forceTier, thinking, webSearch },
    });
  } catch (err) {
    showToast(err.message);
    if (!input.value) input.value = text;
    appState.attachments.push(...attachments);
    renderAttachments();
  }
}

async function createNewSession(kind = 'chat', customOpts = {}) {
  haptic('light');
  const isSess = kind === 'session';
  const targetKind = isSess ? 'session' : 'chat';
  const preferredSrv = appState.preferredServerId || localStorage.getItem('virelia_active_server') || 'local';
  const serverId = customOpts.serverId || (isSess ? (appState.activeSession?.serverId || preferredSrv) : preferredSrv);
  const srv = getServerById(serverId);
  const cwd = customOpts.cwd || srv.defaultCwd || appState.user?.workspaceDir || '/root';
  const mode = customOpts.mode || 'auto';
  const readOnly = Boolean(customOpts.readOnly);
  const title = customOpts.title || (isSess ? `Session · ${shortDir(cwd)}` : 'New chat');

  // Reuse an existing empty chat/session instead of spawning duplicate blank rows
  if (!customOpts.forceNew && !customOpts.title) {
    const active = appState.activeSession;
    const activeIsEmpty =
      active &&
      (active.kind || 'chat') === targetKind &&
      (active.messages?.length || 0) === 0 &&
      (active.serverId || 'local') === serverId &&
      (!isSess || active.cwd === cwd);
    if (activeIsEmpty) {
      if (appState.view !== 'chat') await switchView('chat', { keepActiveThread: true });
      $('prompt-input').focus();
      return active;
    }
    const existingEmpty = (appState.sessions || []).find(
      (s) =>
        (s.kind || 'chat') === targetKind &&
        Number(s.messageCount || 0) === 0 &&
        (s.serverId || 'local') === serverId &&
        (!isSess || s.cwd === cwd)
    );
    if (existingEmpty) {
      await selectSession(existingEmpty.id);
      $('prompt-input').focus();
      return existingEmpty;
    }
  }

  const { session } = await api('/api/sessions', {
    method: 'POST',
    json: { kind: targetKind, serverId, cwd, mode, readOnly, title },
  });
  await refreshSessions(false);
  await selectSession(session.id);
  $('prompt-input').focus();
  return session;
}

function openPicker(title, htmlContent) {
  $('picker-title').textContent = title;
  $('picker-body').innerHTML = htmlContent;
  $('picker-dialog').showModal();
}

function openModePicker(target = 'active') {
  appState.pickerTarget = target;
  const cur = target === 'code' ? appState.codeMode || 'auto' : appState.activeSession?.mode || 'auto';
  const curTier = appState.tierOverride || 'eco';
  const curReadOnly = target === 'code' ? Boolean(appState.codeReadOnly) : Boolean(appState.activeSession?.readOnly);
  const accessBar =
    `<div style="margin-bottom:6px">` +
      `<div style="font-size:0.78rem;color:var(--muted);margin-bottom:6px">Access &amp; permissions</div>` +
      `<div class="seg-tabs" style="width:100%;display:grid;grid-template-columns:repeat(2,1fr)">` +
        `<button class="seg-tab${!curReadOnly ? ' is-active' : ''}" type="button" data-pick-access="write">Write access</button>` +
        `<button class="seg-tab${curReadOnly ? ' is-active' : ''}" type="button" data-pick-access="readonly">Read-Only</button>` +
      `</div>` +
    `</div>`;
  const tierBar =
    `<div style="margin-bottom:6px">` +
      `<div style="font-size:0.78rem;color:var(--muted);margin-bottom:6px">Model tier for next message</div>` +
      `<div class="seg-tabs" style="width:100%;display:grid;grid-template-columns:repeat(3,1fr)">` +
        `<button class="seg-tab${curTier === 'eco' ? ' is-active' : ''}" type="button" data-pick-tier="eco">Auto Eco</button>` +
        `<button class="seg-tab${curTier === 'fast' ? ' is-active' : ''}" type="button" data-pick-tier="fast">Fast</button>` +
        `<button class="seg-tab${curTier === 'deep' ? ' is-active' : ''}" type="button" data-pick-tier="deep">Deep</button>` +
      `</div>` +
    `</div>`;

  const pickerSrv = getServerById(target === 'code' ? (appState.codeServerId || currentServerId()) : (appState.activeSession?.serverId || currentServerId()));
  const available = appState.connections.filter((c) => isConnAvailableOnServer(c, pickerSrv));
  const workers = appState.orchestrator?.workerIds || [];
  const items = [{id:'auto', label:'Virelia · Auto',
    desc: available.filter(c => workers.includes(c.id)).map(c => c.label).join(' · ') || 'Choose workers in Settings'}];
  for (const [group, matches] of [
    ['Local models', c => isLocalConn(c)],
    ['Subscriptions', isSubscriptionConn],
    ['API connections', c => !isLocalConn(c) && !isSubscriptionConn(c)]
  ]) {
    available.filter(matches).forEach((c,i) => items.push({
      group:i === 0 ? group : '', id:c.id, label:c.label.replace(' (Subscription)',''),
      desc:c.provider === 'violet'
        ? `${c.model.startsWith('deepseek') ? '1M' : '500K'} context (experimental) · Text only`
        : c.kind === 'cli' ? 'Coding agent · Uses your signed-in account' : c.model
    }));
  }

  const html =
    accessBar +
    tierBar +
    items
      .map(
        (m) =>
          (m.group ? `<h4 style="margin:12px 0 4px">${esc(m.group)}</h4>` : '') +
          `<button class="picker-option${m.id === cur ? ' is-selected' : ''}" type="button" data-pick-mode="${esc(m.id)}">` +
            `<div><div class="picker-option-title">${esc(m.label)}</div><div class="picker-option-sub">${esc(m.desc)}</div></div>` +
            `<span class="mono">${m.id === cur ? 'Active' : ''}</span>` +
          `</button>`,
      )
      .join('') +
    `<button class="btn btn-secondary btn-full" type="button" id="btn-picker-manage-conns">Manage connections &amp; servers</button>`;
  openPicker('Model, tier & access', html);
}

function openDirPicker(target = 'active') {
  appState.pickerTarget = target;
  const srv = getServerById(target === 'code' ? appState.codeServerId : appState.activeSession?.serverId);
  const cur = target === 'code'
    ? (appState.codeCwd || srv.defaultCwd || appState.user?.workspaceDir || '/root')
    : (appState.activeSession?.cwd || appState.user?.workspaceDir || '/root');
  const isRemote = srv.type === 'ssh';
  const isAdmin = appState.user?.role === 'admin';
  const html =
    (isAdmin || isRemote
      ? `<form id="custom-dir-form" style="display:flex;gap:8px;margin-bottom:6px">` +
          `<input id="custom-dir-input" class="search-input mono" style="height:40px" type="text" value="${esc(cur)}" placeholder="${isRemote ? '/path/on/remote/server' : '/path/on/vps'}" />` +
          `<button class="btn btn-primary btn-sm" style="height:40px" type="submit">Use</button>` +
        `</form>`
      : '') +
    (isRemote
      ? `<div class="empty-inline">Enter any working directory path on <strong>${esc(srv.label)}</strong> (<code class="mono">${esc(srv.username)}@${esc(srv.host)}</code>).</div>`
      : appState.dirs
          .map(
            (d) =>
              `<button class="picker-option${d === cur ? ' is-selected' : ''}" type="button" data-pick-dir="${esc(d)}">` +
                `<div class="mono" style="font-size:0.82rem">${esc(d)}</div>` +
                `<span class="mono">${d === cur ? 'Active' : ''}</span>` +
              `</button>`,
          )
          .join(''));
  openPicker(isRemote ? `Directory on ${srv.label}` : 'Working directory', html);
}

function openServerPicker(target = 'active') {
  appState.pickerTarget = target;
  const curId = target === 'code' ? appState.codeServerId || 'local' : appState.activeSession?.serverId || 'local';
  const servers = appState.servers || [];
  const html =
    servers
      .map((s) => {
        const isRemote = s.type === 'ssh';
        const sub = isRemote
          ? `${s.username}@${s.host}:${s.port} · ${s.defaultCwd}${s.lastProbe?.ok ? ` · Online (${s.lastProbe.latencyMs}ms)` : ''}`
          : `This computer · ${s.defaultCwd}`;
        return (
          `<button class="picker-option${s.id === curId ? ' is-selected' : ''}" type="button" data-pick-server="${esc(s.id)}">` +
            `<div><div class="picker-option-title">${esc(s.label)}</div><div class="picker-option-sub">${esc(sub)}</div></div>` +
            `<span class="mono">${s.id === curId ? 'Active' : isRemote ? 'SSH' : 'Local'}</span>` +
          `</button>`
        );
      })
      .join('') +
    `<button class="btn btn-secondary btn-full" type="button" id="btn-picker-manage-servers">+ Manage / add SSH servers</button>`;
  openPicker('Target execution server', html);
}

function openAntigravityBridgeModal(conn) {
  const html =
    `<p class="panel-sub" style="margin:0 0 6px">Antigravity runs via your local <code>agy</code> subscription tunnel so Virelia can orchestrate Gemini 4 models through your subscription.</p>` +
    `<form id="agy-bridge-form" class="conn-form" data-agy-id="${esc(conn.id)}">` +
      `<label class="field"><span>Bridge URL</span><input id="agy-baseurl" class="mono" type="url" value="${esc(conn.baseUrl || 'http://127.0.0.1:11435/v1')}" required /></label>` +
      `<label class="field"><span>Default Model</span><input id="agy-model" class="mono" type="text" value="${esc(conn.model || 'gemini-4-carbon-medium')}" required /></label>` +
      `<label class="field"><span>Bridge Token (leave blank to keep existing${conn.apiKeyMasked ? ` ${esc(conn.apiKeyMasked)}` : ''})</span><input id="agy-apikey" class="mono" type="password" placeholder="Paste AGY_BRIDGE_TOKEN" autocomplete="new-password" /></label>` +
      `<div class="form-actions"><button class="btn btn-primary" type="submit">Save bridge</button></div>` +
    `</form>`;
  openPicker('Configure Antigravity Subscription', html);
}

function openSessionInfo() {
  const s = appState.activeSession;
  if (!s) return;
  if (appState.remote) {
    openPicker('Chat details', `<p class="panel-sub">Runs on ${esc(appState.remote.name)}. ${s.tools ? `Tools work in <code class="mono">${esc(s.cwd)}</code>.` : 'Without tools here: no files, no commands.'}</p>`);
    return;
  }
  const isSess = threadKind(s) === 'session';
  const entries = Object.entries(s.agentSessions || {}).filter(([, v]) => Boolean(v));
  const listHtml = entries.length
    ? entries
        .map(
          ([agent, sid]) =>
            `<div class="list-card"><div><div style="font-weight:600">${esc(agent)}</div><div class="mono" style="font-size:0.74rem;color:var(--muted)">${esc(sid)}</div></div>` +
            `<button class="btn btn-secondary btn-sm" type="button" data-copy-text="${esc(sid)}">Copy ID</button></div>`,
        )
        .join('')
    : isSess
      ? `<div class="empty-inline">No native CLI sessions captured yet in this workspace session.</div>`
      : '';
  const srv = getServerById(s.serverId);
  const html =
    (isSess
      ? `<div style="font-size:0.84rem;color:var(--muted)">Session: <code class="mono">${esc(s.id)}</code> · Server: <strong>${esc(srv.label)}</strong> · Dir: <code class="mono">${esc(s.cwd)}</code></div>`
      : `<div style="font-size:0.84rem;color:var(--muted)">Chat ID: <code class="mono">${esc(s.id)}</code> · Lightweight conversational thread</div>`) +
    listHtml +
    `<div class="form-actions" style="flex-wrap:wrap;margin-top:6px">` +
      (isSess ? `<button class="btn btn-secondary btn-sm" type="button" id="btn-view-diff">Git diff</button>` : '') +
      `<button class="btn btn-secondary btn-sm" type="button" data-export-session="${esc(s.id)}">Export .md</button>` +
      `<button class="btn btn-secondary btn-sm" type="button" id="btn-compact-session">Compact</button>` +
    `</div>` +
    (isSess
      ? `<button class="btn btn-secondary btn-full" type="button" id="btn-reset-native">Reset native CLI context</button>`
      : `<button class="btn btn-primary btn-full" type="button" id="btn-promote-session">Promote to Workspace Session (enable Server, Shell &amp; Git)</button>`);
  openPicker(isSess ? 'Session details & actions' : 'Chat details & actions', html);
  const share = remoteUi.shareRow(s);
  if (share) $('picker-body').prepend(share);
}

function openQuickPalette() {
  const renderItems = (q = '') => {
    const query = q.trim().toLowerCase();
    const matches = appState.sessions.filter((s) =>
      !query
        ? true
        : (s.title || '').toLowerCase().includes(query) ||
          modeDisplayLabel(s.mode).toLowerCase().includes(query) ||
          String(s.cwd || '').toLowerCase().includes(query),
    );
    return (
      matches
        .slice(0, 10)
        .map(
          (s) =>
            `<button class="picker-option" type="button" data-jump-session="${esc(s.id)}">` +
              `<div><div class="picker-option-title">${esc(s.title)}</div><div class="picker-option-sub">${threadKind(s) === 'session' ? 'Session' : 'Chat'} · ${esc(modeDisplayLabel(s.mode))}${threadKind(s) === 'session' ? ` · ${esc(shortDir(s.cwd))}` : ''}</div></div>` +
              `<span class="mono">${esc(relTime(s.updatedAt))}</span>` +
            `</button>`,
        )
        .join('') || '<div class="empty-inline">No matching threads.</div>'
    );
  };
  const html =
    `<div style="margin-bottom:10px">` +
      `<input id="palette-search-input" class="search-input" type="search" placeholder="Search chats, code sessions, models…" autocomplete="off" style="width:100%;height:38px" />` +
    `</div>` +
    `<div class="form-actions" style="flex-wrap:wrap;margin-bottom:10px">` +
      `<button class="btn btn-primary btn-sm" type="button" data-palette-action="new-chat">New chat</button>` +
      `<button class="btn btn-secondary btn-sm" type="button" data-palette-action="code">Code</button>` +
      `<button class="btn btn-secondary btn-sm" type="button" data-palette-action="connections">Connections</button>` +
      `<button class="btn btn-secondary btn-sm" type="button" data-palette-action="settings">Settings</button>` +
      `<button class="btn btn-secondary btn-sm" type="button" data-palette-action="diff">Git diff</button>` +
    `</div>` +
    `<div id="palette-results-list">${renderItems('')}</div>`;
  openPicker('Quick switch (Cmd/Ctrl + K)', html);
  setTimeout(() => {
    const inp = $('palette-search-input');
    const listEl = $('palette-results-list');
    if (inp && listEl) {
      inp.focus();
      inp.addEventListener('input', () => {
        listEl.innerHTML = renderItems(inp.value);
      });
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          $('picker-dialog').close();
        }
      });
    }
  }, 20);
}

function autoResizeTextarea() {
  const el = $('prompt-input');
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
}

async function toggleVoiceRecording() {
  const btn = $('btn-voice');
  const lbl = $('voice-label');
  if (appState.recording && appState.mediaRecorder) {
    appState.mediaRecorder.stop();
    appState.recording = false;
    btn.classList.remove('is-recording');
    lbl.textContent = 'Transcribing...';
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/ogg'];
    const mime = candidates.find((m) => typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported?.(m)) || '';
    const rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
    const activeMime = rec.mimeType || mime || 'audio/webm';
    const ext = activeMime.includes('mp4') ? 'mp4' : activeMime.includes('ogg') ? 'ogg' : 'webm';
    appState.audioChunks = [];
    appState.mediaRecorder = rec;
    appState.recording = true;
    btn.classList.add('is-recording');
    lbl.textContent = 'Stop';
    haptic('medium');

    rec.ondataavailable = (e) => { if (e.data.size > 0) appState.audioChunks.push(e.data); };
    rec.onstop = async () => {
      stream.getTracks().forEach((t) => t.stop());
      const blob = new Blob(appState.audioChunks, { type: activeMime });
      if (blob.size < 200) {
        showToast('Recording too short');
        lbl.textContent = 'Voice';
        return;
      }
      try {
        const res = await fetch('/api/transcribe', {
          method: 'POST',
          headers: { Authorization: `Bearer ${appState.token}`, 'X-Audio-Ext': ext },
          body: blob,
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Transcription failed');
        if (data.text) {
          const inp = $('prompt-input');
          inp.value = inp.value ? `${inp.value} ${data.text}` : data.text;
          autoResizeTextarea();
          inp.focus();
          showToast('Voice transcribed');
        } else {
          showToast('No speech detected in recording');
        }
      } catch (err) {
        showToast(err.message);
      } finally {
        lbl.textContent = 'Voice';
      }
    };
    rec.start(250);
  } catch {
    showToast('Microphone permission unavailable');
    lbl.textContent = 'Voice';
  }
}

// ---------- Updates ----------
// Release data comes from GitHub via the server. It is shown with textContent
// only (never innerHTML), and links are used only when they point at this
// repository's release pages.
const RELEASE_PREFIX = 'https://github.com/armansw/virelia/releases/';
let updateTimer = null;

function safeReleaseUrl(u) {
  return typeof u === 'string' && u.startsWith(RELEASE_PREFIX) && !/[\s"'<>\\]/.test(u) ? u : '';
}

function cmpVersions(a, b) {
  const pa = String(a || '').split('.').map(Number);
  const pb = String(b || '').split('.').map(Number);
  if (pa.length !== 3 || pb.length !== 3 || [...pa, ...pb].some((n) => !Number.isInteger(n))) return 0;
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  return 0;
}

// The Electron app adds "VireliaDesktop/<version> (<platform>; <arch>)" to its user agent.
function desktopShell() {
  const m = /VireliaDesktop\/(\d+\.\d+\.\d+) \((darwin|win32|linux); (arm64|x64)\)/.exec(navigator.userAgent || '');
  return m ? { version: m[1], platform: m[2], arch: m[3] } : null;
}

function node(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined) el.textContent = text;
  return el;
}

function button(label, cls, onClick) {
  const b = node('button', `btn btn-sm ${cls}`, label);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

function releaseLink(url, label = 'View release') {
  const safe = safeReleaseUrl(url);
  if (!safe) return null;
  const a = node('a', 'update-link', label);
  a.href = safe;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  return a;
}

function isDismissed(d, version) {
  return Boolean(d) && (d.skip === version || Number(d.snoozeUntil) > Date.now());
}

function fmtDate(iso) {
  const d = iso ? new Date(iso) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toLocaleDateString() : '';
}

async function refreshUpdateStatus() {
  try {
    appState.update = await api('/api/update');
  } catch {
    return;
  }
  renderUpdateBanner();
  renderAboutPanel();
  announceUpdateResult();
}

function startUpdatePolling() {
  clearInterval(updateTimer);
  refreshUpdateStatus();
  updateTimer = setInterval(refreshUpdateStatus, 30 * 60_000);
}

async function dismissUpdate(target, action) {
  const u = appState.update;
  if (!u?.latest) return;
  try {
    const r = await api('/api/update/dismiss', { method: 'POST', json: { target, action, version: u.latest.version } });
    u.dismissals = r.dismissals;
  } catch (err) {
    showToast(err.message);
  }
  renderUpdateBanner();
  renderAboutPanel();
}

function notesBlock(notes) {
  if (!notes) return null;
  const d = node('details', 'update-notes');
  d.append(node('summary', '', 'Release notes'), node('pre', 'update-pre', notes));
  return d;
}

function commandsBlock(lines, reason) {
  const box = node('div', 'update-howto');
  if (reason) box.append(node('p', 'update-sub', reason));
  if (lines?.length) {
    const text = lines.join('\n');
    box.append(node('pre', 'update-pre', text));
    box.append(
      button('Copy commands', 'btn-secondary', async () => {
        await navigator.clipboard?.writeText(text).catch(() => {});
        showToast('Commands copied');
      }),
    );
  }
  return box;
}

function serverUpdateCard(u) {
  const v = u.latest.version;
  const card = node('section', 'update-card');
  const head = node('div', 'update-card-head');
  const text = node('div', 'update-card-text');
  const released = fmtDate(u.latest.publishedAt);
  text.append(node('div', 'update-title', `Virelia ${v} is available`), node('div', 'update-sub', `You have ${u.current}${released ? ` · released ${released}` : ''}`));
  head.append(node('span', 'update-dot'), text);
  card.append(head);
  const notes = notesBlock(u.latest.notes);
  if (notes) card.append(notes);

  const actions = node('div', 'update-actions');
  const msg = node('p', 'update-msg');
  msg.hidden = true;
  const confirmRow = node('form', 'update-confirm');
  confirmRow.hidden = true;
  const howto = commandsBlock(u.instructions, u.reason);
  howto.hidden = true;

  if (u.canInstall) {
    actions.append(
      button('Update now', 'btn-primary', () => {
        confirmRow.hidden = !confirmRow.hidden;
        confirmRow.querySelector('input')?.focus();
      }),
    );
    const usesPassword = appState.elevation === 'password';
    if (usesPassword) {
      const field = node('label', 'field field-grow');
      const input = node('input', 'mono');
      input.type = 'password';
      input.autocomplete = 'current-password';
      input.placeholder = 'Virelia passphrase';
      field.append(node('span', '', 'Confirm with your passphrase'), input);
      confirmRow.append(field);
    } else {
      confirmRow.append(node('p', 'update-sub', 'Confirm with your Telegram sign-in.'));
    }
    const install = node('button', 'btn btn-primary btn-sm', `Install ${v}`);
    install.type = 'submit';
    confirmRow.append(install, button('Cancel', 'btn-secondary', () => (confirmRow.hidden = true)));
    if (usesPassword) {
      confirmRow.append(node('p', 'update-sub update-hint', 'Desktop and zero-config installs keep the passphrase in .standalone-auth.json in the data folder. Virelia checks the release, restarts, and goes back to this version if the new one does not start.'));
    }
    confirmRow.addEventListener('submit', async (e) => {
      e.preventDefault();
      const body = {};
      const input = confirmRow.querySelector('input');
      if (input) body.password = input.value;
      else if (tg?.initData) body.initData = tg.initData;
      install.disabled = true;
      msg.hidden = false;
      msg.className = 'update-msg';
      msg.textContent = `Installing Virelia ${v}…`;
      try {
        const r = await api('/api/update/install', { method: 'POST', json: body });
        if (input) input.value = '';
        confirmRow.hidden = true;
        actions.hidden = true;
        msg.textContent = r.message || `Installing Virelia ${v}. Virelia restarts in a moment.`;
        waitForUpdatedServer(v, msg);
      } catch (err) {
        install.disabled = false;
        msg.className = 'update-msg update-error';
        msg.textContent = err.message;
        if (err.data?.instructions?.length) {
          howto.replaceChildren(...commandsBlock(err.data.instructions, '').childNodes);
          howto.hidden = false;
        }
      }
    });
  } else {
    actions.append(button('How to update', 'btn-primary', () => (howto.hidden = !howto.hidden)));
  }
  actions.append(
    button('Later', 'btn-secondary', () => dismissUpdate('server', 'snooze')),
    button('Skip this version', 'btn-secondary', () => dismissUpdate('server', 'skip')),
  );
  const link = releaseLink(u.latest.htmlUrl);
  if (link) actions.append(link);
  card.append(actions, confirmRow, howto, msg);
  return card;
}

function desktopUpdateCard(u, shell, url) {
  const v = u.latest.version;
  const card = node('section', 'update-card');
  const head = node('div', 'update-card-head');
  const text = node('div', 'update-card-text');
  text.append(node('div', 'update-title', `Virelia ${v} for Mac is available`), node('div', 'update-sub', `This app is ${shell.version}. Download the new version, then drag it to Applications.`));
  head.append(node('span', 'update-dot'), text);
  card.append(head);
  const notes = notesBlock(u.latest.notes);
  if (notes) card.append(notes);
  const actions = node('div', 'update-actions');
  const dl = releaseLink(url, `Download ${v}`);
  dl.className = 'btn btn-sm btn-primary';
  actions.append(dl, button('Later', 'btn-secondary', () => dismissUpdate('desktop', 'snooze')), button('Skip this version', 'btn-secondary', () => dismissUpdate('desktop', 'skip')));
  card.append(actions);
  return card;
}

function renderUpdateBanner() {
  const host = $('update-banner');
  if (!host) return;
  // Keep a card the admin is typing into.
  if (host.contains(document.activeElement) && document.activeElement?.tagName === 'INPUT') return;
  host.replaceChildren();
  const u = appState.update;
  const cards = [];
  if (u?.latest) {
    const v = u.latest.version;
    if (appState.user?.role === 'admin' && u.available && !isDismissed(u.dismissals?.server, v)) cards.push(serverUpdateCard(u));
    const shell = desktopShell();
    if (shell?.platform === 'darwin') {
      const url = safeReleaseUrl(shell.arch === 'arm64' ? u.latest.assets?.macArm64 : u.latest.assets?.macX64);
      if (url && cmpVersions(v, shell.version) > 0 && !isDismissed(u.dismissals?.desktop, v)) cards.push(desktopUpdateCard(u, shell, url));
    }
  }
  host.append(...cards);
  host.hidden = cards.length === 0;
}

async function waitForUpdatedServer(version, msg) {
  const started = Date.now();
  while (Date.now() - started < 180_000) {
    await new Promise((r) => setTimeout(r, 2500));
    let s;
    try {
      s = await api('/api/update');
    } catch {
      msg.textContent = `Installing Virelia ${version}… waiting for it to restart.`;
      continue;
    }
    if (s.current === version) {
      showToast(`Updated to Virelia ${version}`);
      setTimeout(() => location.reload(), 900);
      return;
    }
    const r = s.lastResult;
    if (r && !r.ok && Date.parse(r.finishedAt) >= started - 5000) {
      msg.className = 'update-msg update-error';
      msg.textContent = r.error || 'The update did not complete.';
      appState.update = s;
      return;
    }
  }
  msg.className = 'update-msg update-error';
  msg.textContent = 'Virelia has not come back yet. Check the service log, or reload this page in a minute.';
}

// Tell the admin once about an update that finished while they were away.
function announceUpdateResult() {
  const r = appState.update?.lastResult;
  if (!r?.finishedAt || Date.now() - Date.parse(r.finishedAt) > 86_400_000) return;
  let seen = '';
  try {
    seen = localStorage.getItem('virelia_update_result_seen') || '';
  } catch {}
  if (seen === r.finishedAt) return;
  try {
    localStorage.setItem('virelia_update_result_seen', r.finishedAt);
  } catch {}
  showToast(r.ok ? `Updated to Virelia ${r.to}` : r.error || 'The last update did not complete.');
}

const INSTALL_LABELS = { git: 'git checkout', docker: 'Docker', copy: 'copied install' };

function renderAboutPanel() {
  const u = appState.update;
  const isAdmin = appState.user?.role === 'admin';
  const ver = $('about-version');
  if (!ver) return;
  const shell = desktopShell();
  const parts = [`Version ${u?.current || '…'}`];
  if (isAdmin && u?.installType) parts.push(INSTALL_LABELS[u.installType] || u.installType);
  if (isAdmin && u?.commit) parts.push(u.commit);
  if (shell) parts.push(`desktop app ${shell.version}`);
  ver.textContent = parts.join(' · ');

  const list = $('about-update-status');
  list.replaceChildren();
  if (u) {
    const row = (title, sub, extra) => {
      const card = node('div', 'list-card');
      const left = node('div');
      left.append(node('div', 'update-title', title));
      if (sub) left.append(node('div', 'picker-option-sub', sub));
      card.append(left);
      if (extra) card.append(extra);
      list.append(card);
    };
    const checked = u.checkedAt ? `Checked ${new Date(u.checkedAt).toLocaleString()}` : 'Not checked yet';
    if (!u.enabled) row('Update checks are off', isAdmin ? 'Turn them on below to hear about new versions.' : '');
    else if (isAdmin && u.lastError) row('Could not check for updates', `${u.lastError} · ${checked}`);
    if (isAdmin && u.latest && u.available) {
      const dismissed = isDismissed(u.dismissals?.server, u.latest.version);
      row(`Virelia ${u.latest.version} is available`, dismissed ? 'Hidden from the banner (later or skipped).' : 'See the notice at the top of the app.', dismissed ? button('Show it again', 'btn-secondary', () => dismissUpdate('server', 'clear')) : releaseLink(u.latest.htmlUrl));
    } else if (u.enabled && u.latest && !isAdmin) {
      row(`Latest release: ${u.latest.version}`, checked, releaseLink(u.latest.htmlUrl));
    } else if (u.enabled && isAdmin && !u.lastError) {
      row(u.latest ? 'Virelia is up to date' : 'No release published yet', `${u.latest ? `Latest release ${u.latest.version} · ` : ''}${checked}`, u.latest ? releaseLink(u.latest.htmlUrl) : null);
    }
    if (isAdmin && u.lastResult?.finishedAt) {
      const r = u.lastResult;
      row(r.ok ? `Last update: ${r.from} → ${r.to}` : `Last update to ${r.to} did not complete`, `${r.ok ? '' : `${r.error || ''} `}${new Date(r.finishedAt).toLocaleString()}`);
    }
  }

  const checkBtn = $('btn-update-check');
  checkBtn.hidden = !isAdmin || !u || Boolean(u.envDisabled);
  const settings = $('about-update-settings');
  settings.hidden = !isAdmin || !u;
  if (isAdmin && u) {
    $('upd-enabled').checked = Boolean(u.enabled);
    $('upd-enabled').disabled = Boolean(u.envDisabled);
    $('upd-interval').value = String(u.intervalHours || 6);
    $('upd-interval').disabled = Boolean(u.envDisabled) || !u.enabled;
    $('upd-env-note').hidden = !u.envDisabled;
  }
}

async function saveUpdateSettings() {
  try {
    await api('/api/update/settings', {
      method: 'PUT',
      json: { enabled: $('upd-enabled').checked, intervalHours: Number($('upd-interval').value) },
    });
    showToast('Update settings saved');
  } catch (err) {
    showToast(err.message);
  }
  refreshUpdateStatus();
}

async function checkForUpdatesNow() {
  const btn = $('btn-update-check');
  btn.disabled = true;
  try {
    appState.update = await api('/api/update/check', { method: 'POST', json: {} });
    const u = appState.update;
    showToast(u.lastError ? 'Could not reach GitHub' : u.available ? `Virelia ${u.latest.version} is available` : 'Virelia is up to date');
    renderUpdateBanner();
    renderAboutPanel();
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
}

// ---------- Auth & Boot ----------
function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  localStorage.setItem('agent_hub_theme', theme);
  if (tg?.setHeaderColor) {
    try { tg.setHeaderColor(theme === 'light' ? '#f1eff3' : '#110e15'); } catch {}
  }
}

async function bootAuthorizedSession() {
  $('auth-gate').hidden = true;
  appState.remote = null;
  const [me, dirsData] = await Promise.all([api('/api/me'), api('/api/dirs')]);
  if (me.vaultError) {
    // Encrypted settings are locked (wrong or missing vault key). Nothing was
    // overwritten server-side; show the operator message instead of booting.
    $('auth-title').textContent = 'Settings vault locked';
    $('auth-message').textContent = me.vaultError;
    if ($('password-form')) $('password-form').hidden = true;
    $('invite-form').hidden = true;
    $('auth-gate').hidden = false;
    return;
  }
  appState.user = me.user;
  // Hosted mode: host features are hidden here and refused by the server.
  appState.hosted = me.hosted || null;
  document.body.classList.toggle('is-hosted', Boolean(appState.hosted));
  if ($('account-password-form')) $('account-password-form').hidden = !(appState.hosted && me.user?.memberUsername);
  appState.elevation = me.elevation || 'unavailable';
  appState.botUsername = me.botUsername || '';
  appState.presets = me.presets || [];
  appState.localPresets = me.localPresets || [];
  appState.dirs = dirsData.dirs || [me.user?.workspaceDir || '/root'];
  appState.activeSessionId = null;
  appState.activeSession = null;

  await refreshConnections();
  await refreshSessions(true);
  connectSSE();
  startUpdatePolling();

  resumePushRegistration();
  if (!appState.hosted && appState.user?.role === 'admin') remoteUi.loadStatus();
  const hasActive = appState.connections.some((c) => c.enabled && c.connected);
  if (appState.hosted && (remoteUi.hasCode() || (!hasActive && (await remoteUi.hasComputers())))) {
    // Opened from a computer's pairing QR code, or an account that is only
    // used to reach its own computers.
    await switchView('devices');
  } else if (!hasActive) {
    // First run: the guided picker. Once skipped, later visits land on
    // Connections with a hint instead (the picker stays one click away).
    switchView('connections');
    if (lsGet(FIRST_RUN_SKIP_KEY) === '1') showToast('Connect a subscription, an API key or a local model to begin.');
    else openFirstRun();
  } else {
    await switchView('chat',{keepActiveThread:true});
  }
  // Opened from a push notification with the app closed.
  const openHash = window.location.hash.match(/open=([^&]*)(?:&kind=([^&]*))?/);
  if (openHash) {
    history.replaceState(null, '', window.location.pathname);
    openFromNotification(decodeURIComponent(openHash[1] || ''), decodeURIComponent(openHash[2] || ''));
  }
}

function handleSessionEnded(message = 'Your session has ended. Sign in again.') {
  remoteUi.closeRemote();
  appState.remote = null;
  clearInterval(updateTimer);
  appState.update = null;
  if ($('update-banner')) $('update-banner').hidden = true;
  if (appState.eventSource) appState.eventSource.close();
  appState.eventSource = null;
  clearTimeout(sseRetryTimer);
  appState.token = null;
  localStorage.removeItem('virelia_token');
  sessionStorage.removeItem('agent_hub_token');
  mediaTickets.clear();
  return authenticateAndBoot('', '', message);
}

async function signOut(everywhere = false) {
  try {
    await api(everywhere ? '/api/auth/logout-all' : '/api/auth/logout', { method: 'POST' });
  } catch {
    // Already signed out server-side; clear locally anyway.
  }
  await handleSessionEnded(everywhere ? 'Signed out on every device.' : 'Signed out.');
}

// Hosted mode: an invite link (#invite=CODE) opens the "create account" form.
async function showJoinForm(code) {
  document.body.classList.add('is-hosted');
  for (const id of ['password-form', 'member-form', 'invite-form']) if ($(id)) $(id).hidden = true;
  $('auth-title').textContent = 'Join Virelia';
  $('join-form').dataset.code = code;
  $('join-form').hidden = true;
  $('auth-gate').hidden = false;
  try {
    const r = await fetch('/api/auth/invite', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, check: true }) });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || 'This invite link does not work.');
    $('auth-message').textContent = `You were invited to this Virelia server. Choose a username and a password; the link works once${data.expiresAt ? ` and until ${new Date(data.expiresAt).toLocaleString()}` : ''}.`;
    $('join-form').hidden = false;
    $('join-username-input').focus();
  } catch (err) {
    $('auth-message').textContent = `${err.message} Already have an account? Sign in below.`;
    $('member-form').hidden = false;
  }
}

async function authenticateAndBoot(inviteCode = '', password = '', notice = '', member = null) {
  $('auth-gate').hidden = true;
  $('auth-title').textContent = 'Welcome to Virelia';
  // One-time sign-in links carry #login=<ticket>; it is exchanged for a
  // session once and removed from the address bar immediately.
  const hashLogin = window.location.hash.match(/login=([^&]+)/);
  const loginTicket = hashLogin ? decodeURIComponent(hashLogin[1]) : '';
  const hashInvite = window.location.hash.match(/invite=([^&]+)/);
  // A pairing code from a computer's QR. It stays in memory until sign-in.
  const hashPair = window.location.hash.match(/pair=([^&]+)/);
  if (hashPair) {
    history.replaceState(null, '', window.location.pathname);
    remoteUi.takeCode(decodeURIComponent(hashPair[1]));
  }
  if (hashLogin) history.replaceState(null, '', window.location.pathname);
  if (hashInvite && !inviteCode) {
    inviteCode = decodeURIComponent(hashInvite[1]);
    history.replaceState(null, '', window.location.pathname);
  }

  const savedToken = localStorage.getItem('virelia_token') || sessionStorage.getItem('agent_hub_token');
  const initData = tg?.initData || '';

  if (hashInvite && !member) {
    const modeInfo = await fetch('/api/auth/mode').then((r) => r.json()).catch(() => ({}));
    if (modeInfo.hosted) return showJoinForm(inviteCode);
  }

  try {
    let authRes;
    if (notice && !password && !member) throw new Error(notice);
    if (member) {
      authRes = await api('/api/auth', { method: 'POST', json: member });
    } else if (password) {
      authRes = await api('/api/auth', { method: 'POST', json: { password } });
    } else if (loginTicket) {
      try {
        authRes = await api('/api/auth', { method: 'POST', json: { loginTicket } });
      } catch (err) {
        // A reused link should not sign out a device that already has a session.
        if (!savedToken) throw err;
        authRes = await api('/api/auth', { method: 'POST', json: { token: savedToken } });
      }
    } else if (initData) {
      authRes = await api('/api/auth', { method: 'POST', json: { initData, inviteCode } });
    } else if (savedToken) {
      authRes = await api('/api/auth', { method: 'POST', json: { token: savedToken } });
    } else {
      throw new Error('Sign in with your admin passphrase or open Virelia from Telegram.');
    }
    appState.token = authRes.token;
    localStorage.setItem('virelia_token', authRes.token);
    await bootAuthorizedSession();
  } catch (err) {
    localStorage.removeItem('virelia_token');
    sessionStorage.removeItem('agent_hub_token');
    const modeInfo = await fetch('/api/auth/mode').then((r) => r.json()).catch(() => ({}));
    $('auth-message').textContent =
      modeInfo.hosted && /Standalone mode active|Sign in with your admin passphrase/.test(err.message)
        ? 'Sign in with your username and password. The owner signs in with the passphrase.'
        : err.message;
    document.body.classList.toggle('is-hosted', Boolean(modeInfo.hosted));
    if ($('password-form')) $('password-form').hidden = !modeInfo.passwordEnabled;
    if ($('member-form')) $('member-form').hidden = !modeInfo.memberLogin;
    if ($('join-form')) $('join-form').hidden = true;
    if (modeInfo.hosted && $('auth-password-input')) {
      $('auth-password-input').placeholder = 'Only the owner has it';
      $('auth-password-label').textContent = 'Owner passphrase';
    }
    $('invite-form').hidden = !err.data?.needsInvite;
    if (inviteCode) $('invite-code-input').value = inviteCode;
    $('auth-gate').hidden = false;
  }
}

// ---------- Event Listeners ----------
// ---------- Notifications (browser, Web Push, desktop) ----------
// The server sends a `notify` SSE event for finished, failed and
// approval-needed turns (per Settings > Notifications). This page shows it as
// a system notification when its tab is hidden (desktop app: when the window
// is not focused). Devices that turned on push also get Web Push through the
// service worker (sw.js), which reaches them with the app closed.
// Electron adds VireliaDesktop/ to its user agent; the GTK shell sets __VIRELIA_DESKTOP__.
const IS_DESKTOP = /VireliaDesktop\//.test(navigator.userAgent) || window.__VIRELIA_DESKTOP__ === true;
const notifState = { loaded: false, settings: null, devices: [], vapidPublicKey: '', telegram: false };
const NOTIFY_NUDGE_KEY = 'virelia_notify_nudge';
const PUSH_DEVICE_KEY = 'virelia_push_device';

function lsGet(k) {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
}
function lsSet(k, v) {
  try {
    if (v === null) localStorage.removeItem(k);
    else localStorage.setItem(k, v);
  } catch {}
}
function notificationsSupported() {
  return typeof window.Notification === 'function';
}
function pushSupported() {
  return !IS_DESKTOP && window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window;
}
function appHidden() {
  return document.visibilityState === 'hidden' || (IS_DESKTOP && !document.hasFocus());
}

async function openFromNotification(sessionId, kind) {
  window.focus();
  if (kind === 'approval' || kind === 'approval_expired') {
    await switchView('settings');
    switchSettingsTab('schedules');
    return;
  }
  if (!sessionId) return;
  const s = appState.sessions.find((x) => x.id === sessionId);
  if (s && threadKind(s) !== 'chat') {
    await switchView('code');
  } else {
    await switchView('chat', { keepActiveThread: true });
  }
  await selectSession(sessionId).catch(() => {});
}

function showLocalNotification(p) {
  if (!notificationsSupported() || Notification.permission !== 'granted') return;
  if (p.type !== 'test' && !appHidden()) return;
  try {
    const n = new Notification(p.title || 'Virelia', { body: p.body || '', tag: p.tag || 'virelia', icon: '/icon-192.png' });
    n.onclick = () => {
      n.close();
      openFromNotification(p.sessionId, p.type);
    };
  } catch {
    // Some mobile browsers allow notifications only from the service worker.
  }
}

// Asked at a sensible moment: when something worth a notification just
// happened (an approval, or a reply that took a while), never on load.
function maybeNudgeNotifications(p) {
  if (!notificationsSupported() || Notification.permission !== 'default') return;
  if (lsGet(NOTIFY_NUDGE_KEY) === 'dismissed' || document.getElementById('notify-nudge')) return;
  if (!(p.type === 'approval' || Number(p.elapsedSec || 0) >= 10)) return;
  const el = document.createElement('div');
  el.id = 'notify-nudge';
  el.className = 'notify-nudge';
  el.setAttribute('role', 'dialog');
  el.setAttribute('aria-label', 'Notifications');
  el.innerHTML =
    `<span>${p.type === 'approval' ? 'An action is waiting for your approval.' : 'That reply took a while.'} Get a notification next time?</span>` +
    `<button class="btn btn-primary btn-sm" type="button" data-nudge="on">Turn on</button>` +
    `<button class="btn btn-secondary btn-sm" type="button" data-nudge="later">Not now</button>`;
  el.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-nudge]');
    if (!b) return;
    el.remove();
    if (b.dataset.nudge === 'on') await enableNotificationsOnThisDevice();
    else lsSet(NOTIFY_NUDGE_KEY, 'dismissed');
  });
  document.body.appendChild(el);
}

function b64uToBytes(s) {
  const pad = '='.repeat((4 - (s.length % 4)) % 4);
  const raw = atob((s + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

function deviceLabel() {
  const ua = navigator.userAgent;
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Mac OS X/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : '';
  return `${browser}${os ? ` on ${os}` : ''}`;
}

async function loadNotificationState() {
  const data = await api('/api/notifications');
  Object.assign(notifState, data, { loaded: true });
  return notifState;
}

async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return null;
  return navigator.serviceWorker.register('/sw.js', { scope: '/' });
}

/** Permission (user gesture), then Web Push where the browser has it. */
async function enableNotificationsOnThisDevice() {
  if (!notificationsSupported()) return showToast('This browser does not support notifications.');
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') {
    showToast(perm === 'denied' ? 'Notifications are blocked for this site in the browser settings.' : 'Notifications stay off.');
    renderNotificationsPanel();
    return;
  }
  lsSet(NOTIFY_NUDGE_KEY, 'dismissed');
  if (!pushSupported()) {
    showToast(IS_DESKTOP ? 'Desktop notifications are on.' : 'Notifications are on while Virelia is open.');
    renderNotificationsPanel();
    return;
  }
  try {
    if (!notifState.loaded) await loadNotificationState();
    if (!notifState.vapidPublicKey) throw new Error('The server has no push keys.');
    const reg = await registerServiceWorker();
    await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uToBytes(notifState.vapidPublicKey) });
    const out = await api('/api/notifications/subscribe', { method: 'POST', json: { subscription: sub.toJSON(), label: deviceLabel() } });
    lsSet(PUSH_DEVICE_KEY, out.device.id);
    notifState.devices = out.devices || [];
    showToast('Notifications are on for this device.');
  } catch (err) {
    showToast(`Push could not be set up (${err.message}); notifications still work while Virelia is open.`);
  }
  renderNotificationsPanel();
}

async function disableNotificationsOnThisDevice() {
  const id = lsGet(PUSH_DEVICE_KEY);
  try {
    const reg = 'serviceWorker' in navigator ? await navigator.serviceWorker.getRegistration('/') : null;
    const sub = reg ? await reg.pushManager?.getSubscription() : null;
    const out = await api('/api/notifications/unsubscribe', { method: 'POST', json: { id: id || '', endpoint: sub?.endpoint || '' } });
    notifState.devices = out.devices || [];
    if (sub) await sub.unsubscribe().catch(() => {});
  } catch (err) {
    showToast(err.message);
  }
  lsSet(PUSH_DEVICE_KEY, null);
  showToast('Push is off for this device.');
  renderNotificationsPanel();
}

function renderNotificationsPanel() {
  const box = $('notify-panel');
  if (!box) return;
  const s = notifState.settings || { done: true, failed: true, approval: true, minDoneSec: 15 };
  const perm = notificationsSupported() ? Notification.permission : 'unsupported';
  const thisId = lsGet(PUSH_DEVICE_KEY);
  const thisOn = perm === 'granted' && (!pushSupported() || notifState.devices.some((d) => d.id === thisId));
  const deviceState =
    perm === 'unsupported'
      ? 'This browser does not support notifications.'
      : perm === 'denied'
        ? 'Blocked in this browser’s site settings. Allow notifications for this site there, then come back.'
        : thisOn
          ? IS_DESKTOP
            ? 'On: desktop notifications while the app runs.'
            : pushSupported()
              ? 'On: push notifications, even with Virelia closed.'
              : 'On while Virelia is open in a tab (this browser has no Web Push).'
          : 'Off on this device.';
  const toggle = (key, title, sub) =>
    `<label class="worker-check"><div class="worker-check-left"><div><div class="picker-option-title">${esc(title)}</div><div class="picker-option-sub">${esc(sub)}</div></div></div>` +
    `<span class="switch"><input type="checkbox" data-notify-key="${key}"${s[key] ? ' checked' : ''} /><span class="switch-track"></span></span></label>`;
  const minOpts = [0, 15, 30, 60, 300]
    .map((v) => `<option value="${v}"${Number(s.minDoneSec) === v ? ' selected' : ''}>${v ? `${v >= 60 ? `${v / 60} min` : `${v} s`} or longer` : 'Every reply'}</option>`)
    .join('');
  const devices = notifState.devices.length
    ? notifState.devices
        .map(
          (d) =>
            `<div class="conn-card"><div class="conn-card-main"><div class="picker-option-title">${esc(d.label || 'Browser')}${d.id === thisId ? ' · this device' : ''}</div>` +
            `<div class="picker-option-sub">${esc(d.service)} · added ${esc(relTime(d.createdAt))}${d.lastOkAt ? ` · last delivered ${esc(relTime(d.lastOkAt))}` : ''}</div></div>` +
            `<div class="conn-card-actions"><button class="btn btn-secondary btn-sm" type="button" data-revoke-device="${esc(d.id)}">Revoke</button></div></div>`,
        )
        .join('')
    : `<div class="empty-inline">No devices get push notifications yet.</div>`;
  box.innerHTML =
    `<div class="panel-section"><h3>When to notify</h3>` +
      toggle('done', 'Reply finished', 'A reply is ready.') +
      toggle('failed', 'Reply failed', 'A reply ended with an error.') +
      toggle('approval', 'Approval needed', 'An action waits for you (always, however long the turn took). Also when one expires.') +
      `<label class="field"><span>Finished and failed replies notify when they took</span><select id="notify-min-sec">${minOpts}</select></label>` +
      `<p class="panel-sub">Push messages say only what happened and the chat’s title, never your prompt or the answer.${notifState.telegram ? ' Telegram alerts follow the same choices.' : ''}</p>` +
    `</div>` +
    `<div class="panel-section"><div class="section-head-row"><div><h3>This device</h3><p class="panel-sub" id="notify-device-state">${esc(deviceState)}</p></div>` +
      `<div class="conn-card-actions">` +
        (perm !== 'unsupported' && perm !== 'denied' && !thisOn ? `<button id="btn-notify-enable" class="btn btn-primary btn-sm" type="button">Turn on</button>` : '') +
        (thisOn && pushSupported() ? `<button id="btn-notify-disable" class="btn btn-secondary btn-sm" type="button">Turn off</button>` : '') +
        `<button id="btn-notify-test" class="btn btn-secondary btn-sm" type="button">Send a test</button>` +
      `</div></div></div>` +
    `<div class="panel-section"><h3>Devices with push</h3><div class="stack-list">${devices}</div></div>` +
    renderHookForms();
}

// ntfy topic and generic webhook: same events and the same short payload.
function renderHookForms() {
  const hooks = notifState.hooks || {};
  const canPrivate = Boolean(notifState.canAllowPrivateHooks);
  const form = (kind, title, sub, placeholder, secretLabel, secretSet) => {
    const h = hooks[kind] || null;
    const status = h
      ? h.lastError
        ? `Last delivery failed: ${h.lastError}${h.resting ? ' (paused for a few minutes)' : ''}`
        : h.lastOkAt
          ? `Last delivered ${relTime(h.lastOkAt)}`
          : 'Saved'
      : 'Not set';
    return (
      `<div class="conn-card" data-hook-form="${kind}"><div class="conn-card-main hook-form-main">` +
      `<div class="picker-option-title">${esc(title)}</div><div class="picker-option-sub">${esc(sub)}</div>` +
      `<label class="field"><span>URL</span><input type="url" data-hook-field="url" placeholder="${esc(placeholder)}" value="${esc(h?.url || '')}" autocomplete="off" spellcheck="false" /></label>` +
      `<label class="field"><span>${esc(secretLabel)} (optional)</span><input type="password" data-hook-field="secret" placeholder="${secretSet ? 'Saved; leave blank to keep' : ''}" autocomplete="new-password" /></label>` +
      (canPrivate
        ? `<label class="worker-check"><div class="worker-check-left"><div><div class="picker-option-title">Private network</div><div class="picker-option-sub">Allow an address on this machine or your LAN (and plain http). Only for a server you run.</div></div></div>` +
          `<span class="switch"><input type="checkbox" data-hook-field="allowPrivate"${h?.allowPrivate ? ' checked' : ''} /><span class="switch-track"></span></span></label>`
        : '') +
      `<div class="picker-option-sub">${esc(status)}</div></div>` +
      `<div class="conn-card-actions"><button class="btn btn-primary btn-sm" type="button" data-hook-save="${kind}">Save</button>` +
      (h ? `<button class="btn btn-secondary btn-sm" type="button" data-hook-remove="${kind}">Remove</button>` : '') +
      `</div></div>`
    );
  };
  return (
    `<div class="panel-section"><h3>ntfy and webhooks</h3>` +
    `<p class="panel-sub">Also send these notifications to an ntfy topic or any URL that takes a JSON POST. They carry the same short text as push: what happened and the chat’s title. Public https addresses only${canPrivate ? ', unless you turn on Private network for that hook' : ''}.</p>` +
    `<div class="stack-list">` +
    form('ntfy', 'ntfy topic', 'ntfy.sh or your own ntfy server.', 'https://ntfy.sh/your-topic', 'Access token', hooks.ntfy?.hasToken) +
    form('webhook', 'Webhook', 'POSTs {event, title, chatTitle, sessionId, at}. With a secret, X-Virelia-Signature is sha256 HMAC of "<timestamp>.<body>".', 'https://example.com/hooks/virelia', 'Signing secret', hooks.webhook?.hasSecret) +
    `</div></div>`
  );
}

async function saveHook(kind, remove = false) {
  const card = document.querySelector(`[data-hook-form="${kind}"]`);
  if (!card) return;
  const field = (n) => card.querySelector(`[data-hook-field="${n}"]`);
  let payload = null;
  if (!remove) {
    const url = field('url').value.trim();
    payload = url ? { url, allowPrivate: Boolean(field('allowPrivate')?.checked) } : null;
    const secret = field('secret').value;
    if (payload && secret) payload[kind === 'ntfy' ? 'token' : 'secret'] = secret;
  }
  try {
    const out = await api('/api/notifications/hooks', { method: 'PUT', json: { [kind]: payload } });
    notifState.hooks = out.hooks;
    showToast(payload ? 'Saved. Use Send a test to check it.' : 'Removed');
  } catch (err) {
    showToast(err.message);
  }
  renderNotificationsPanel();
}

async function refreshNotificationsPanel() {
  try {
    await loadNotificationState();
  } catch (err) {
    showToast(err.message);
  }
  renderNotificationsPanel();
}

async function saveNotifySettings(patch) {
  const next = { ...(notifState.settings || {}), ...patch };
  try {
    const { orchestrator } = await api('/api/orchestrator', { method: 'PUT', json: { notify: next } });
    notifState.settings = orchestrator.notify || next;
    showToast('Notification settings saved');
  } catch (err) {
    showToast(err.message);
  }
}

function bindNotificationEvents() {
  const box = $('notify-panel');
  if (box) {
    box.addEventListener('change', (e) => {
      const key = e.target.dataset?.notifyKey;
      if (key) return saveNotifySettings({ [key]: e.target.checked });
      if (e.target.id === 'notify-min-sec') return saveNotifySettings({ minDoneSec: Number(e.target.value) });
    });
    box.addEventListener('click', async (e) => {
      if (e.target.closest('#btn-notify-enable')) return enableNotificationsOnThisDevice();
      if (e.target.closest('#btn-notify-disable')) return disableNotificationsOnThisDevice();
      const hookSave = e.target.closest('[data-hook-save]');
      if (hookSave) return saveHook(hookSave.dataset.hookSave);
      const hookRemove = e.target.closest('[data-hook-remove]');
      if (hookRemove) return saveHook(hookRemove.dataset.hookRemove, true);
      if (e.target.closest('#btn-notify-test')) {
        try {
          const r = await api('/api/notifications/test', { method: 'POST' });
          const hookNotes = Object.entries(r.hooks || {}).map(([k, v]) => `${k === 'ntfy' ? 'ntfy' : 'webhook'} ${v.ok ? 'ok' : `failed (${v.error})`}`);
          const base = r.sent ? `Test sent to ${r.sent} device${r.sent === 1 ? '' : 's'}.` : 'Test shown here; no device has push turned on.';
          showToast(hookNotes.length ? `${base} ${hookNotes.join(', ')}.` : base);
          if (hookNotes.length) refreshNotificationsPanel();
        } catch (err) {
          showToast(err.message);
        }
        return;
      }
      const revoke = e.target.closest('[data-revoke-device]');
      if (revoke) {
        const id = revoke.dataset.revokeDevice;
        if (id === lsGet(PUSH_DEVICE_KEY)) return disableNotificationsOnThisDevice();
        const out = await api('/api/notifications/unsubscribe', { method: 'POST', json: { id } }).catch((err) => showToast(err.message));
        if (out) notifState.devices = out.devices || [];
        renderNotificationsPanel();
      }
    });
  }
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (e) => {
      if (e.data?.type === 'virelia-open') openFromNotification(e.data.sessionId, e.data.kind);
    });
  }
}

// A device that turned push on keeps its service worker registered (the
// browser may have updated sw.js since).
function resumePushRegistration() {
  if (pushSupported() && lsGet(PUSH_DEVICE_KEY) && notificationsSupported() && Notification.permission === 'granted') {
    registerServiceWorker().catch(() => {});
  }
}

// ---------- Provider health panel ----------
const BREAKER_LABEL = { closed: 'healthy', open: 'cooling down', half_open: 'trying again' };
function fmtMs(ms) {
  const n = Number(ms || 0);
  if (!n) return '–';
  return n >= 1000 ? `${(n / 1000).toFixed(1)} s` : `${n} ms`;
}
function renderProviderHealth(data) {
  const box = $('provider-health');
  if (!box) return;
  const rows = (data?.connections || []).filter((c) => c.enabled || c.today.calls);
  if (!rows.length) {
    box.innerHTML = `<div class="empty-inline">No enabled connections yet.</div>`;
    return;
  }
  box.innerHTML =
    `<div class="health-table" role="table" aria-label="Provider health">` +
      `<div class="health-row health-head" role="row"><span role="columnheader">Connection</span><span role="columnheader">Status</span><span role="columnheader">Breaker</span><span role="columnheader">Last error</span><span role="columnheader">Latency (p50)</span><span role="columnheader">Today</span></div>` +
      rows
        .map((c) => {
          const st = c.status === 'ok' ? 'ok' : ['error', 'offline'].includes(c.status) ? 'err' : 'idle';
          const br = c.breaker?.state || 'closed';
          const usd = c.today.usd ? ` · $${Number(c.today.usd).toFixed(4)}` : '';
          return (
            `<div class="health-row" role="row">` +
              `<span role="cell"><span class="picker-option-title">${esc(c.label)}</span><span class="picker-option-sub mono">${esc(c.model || c.provider)}</span></span>` +
              `<span role="cell"><span class="health-pill is-${st}">${esc(String(c.status).replace(/_/g, ' '))}</span></span>` +
              `<span role="cell"><span class="health-pill is-${br === 'closed' ? 'ok' : br === 'open' ? 'err' : 'idle'}">${esc(BREAKER_LABEL[br] || br)}</span>${br === 'open' && c.breaker.until ? `<span class="picker-option-sub">until ${esc(new Date(c.breaker.until).toLocaleTimeString())}</span>` : ''}</span>` +
              `<span role="cell" class="mono">${esc(c.lastErrorKind || '–')}</span>` +
              `<span role="cell" class="mono">${esc(fmtMs(c.latencyMs.p50 || c.latencyMs.lastTest))}</span>` +
              `<span role="cell" class="mono">${esc(`${c.today.calls} call${c.today.calls === 1 ? '' : 's'}${c.today.errors ? `, ${c.today.errors} failed` : ''} · ${fmtTokens({ input: c.today.tokensIn, output: c.today.tokensOut }) || '0 tok'}${usd}`)}</span>` +
            `</div>`
          );
        })
        .join('') +
    `</div>`;
}
async function refreshProviderHealth() {
  try {
    renderProviderHealth(await api('/api/providers/health'));
  } catch (err) {
    const box = $('provider-health');
    if (box) box.innerHTML = `<div class="empty-inline">${esc(err.message)}</div>`;
  }
}

// ---------- First run: connect one model, then send a test message ----------
const firstRun = { step: 'choose', connId: '', scan: null, error: '' };
const FIRST_RUN_SKIP_KEY = 'virelia_first_run_skipped';
function firstRunCard(id, title, sub) {
  return `<button class="picker-option fr-choice" type="button" data-fr-choose="${id}"><div><div class="picker-option-title">${esc(title)}</div><div class="picker-option-sub">${esc(sub)}</div></div><span class="mono">›</span></button>`;
}
function renderFirstRun() {
  const back = `<button class="btn btn-secondary btn-sm" type="button" data-fr-choose="choose">Back</button>`;
  let html = '';
  if (firstRun.step === 'choose') {
    html =
      `<p class="panel-sub fr-lead">Connect one model to start. You can add more later in Connections.</p>` +
      (appState.hosted ? '' : firstRunCard('cli', 'A subscription you already pay for', 'Claude Code, Codex or Grok, signed in on this server')) +
      firstRunCard('api', 'An API key', 'OpenAI, Anthropic, Google, xAI, OpenRouter and more') +
      (appState.hosted ? '' : firstRunCard('local', 'A model running on this machine or your network', 'Ollama, LM Studio, vLLM, llama.cpp and other local runtimes')) +
      `<div class="form-actions"><button class="btn btn-secondary btn-sm" type="button" data-fr-skip>Skip for now</button></div>`;
  } else if (firstRun.step === 'cli') {
    const clis = appState.connections.filter((c) => c.kind === 'cli');
    html =
      `<p class="panel-sub fr-lead">Sign-in state as reported by each CLI on this server.</p>` +
      (clis.length
        ? clis
            .map((c) => {
              const login = c.login || {};
              const pending = login.status === 'pending' && (login.url || login.code);
              const state = c.connected ? 'Signed in' : c.installed === false ? 'Not installed on this server' : 'Not signed in';
              return (
                `<div class="conn-card"><div class="conn-card-main"><div class="picker-option-title">${esc(c.label)}</div>` +
                  `<div class="picker-option-sub"><span class="health-pill is-${c.connected ? 'ok' : c.installed === false ? 'idle' : 'err'}">${esc(state)}</span> ${esc(c.statusDetail || '')}</div>` +
                  (pending
                    ? `<div class="fr-login">${login.url ? `<a class="btn btn-primary btn-sm" href="${esc(login.url)}" target="_blank" rel="noopener noreferrer">Open sign-in page</a>` : ''}${login.code ? ` <span class="oauth-code">${esc(login.code)}</span>` : ''}</div>`
                    : '') +
                `</div><div class="conn-card-actions">` +
                  (c.connected
                    ? `<button class="btn btn-primary btn-sm" type="button" data-fr-use="${esc(c.id)}">Use this</button>`
                    : c.installed === false
                      ? ''
                      : `<button class="btn btn-secondary btn-sm" type="button" data-fr-login="${esc(c.id)}">Sign in</button>`) +
                `</div></div>`
              );
            })
            .join('')
        : `<div class="empty-inline">No subscription CLIs are set up for this account.</div>`) +
      `<div class="form-actions">${back}<button class="btn btn-secondary btn-sm" type="button" data-fr-refresh>Refresh status</button></div>`;
  } else if (firstRun.step === 'api') {
    const presets = (appState.presets || []).filter((p) => p.kind !== 'cli');
    html =
      `<form id="fr-api-form" class="conn-form">` +
        `<label class="field"><span>Provider</span><select id="fr-api-provider">${presets.map((p, i) => `<option value="${i}">${esc(p.label)}</option>`).join('')}</select></label>` +
        `<label class="field"><span>API key</span><input id="fr-api-key" class="mono" type="password" autocomplete="new-password" required placeholder="${esc(presets[0]?.keyPlaceholder || '')}" /></label>` +
        `<label class="field"><span>Model</span><input id="fr-api-model" class="mono" type="text" value="${esc(presets[0]?.defaultModel || '')}" /></label>` +
        (firstRun.error ? `<p class="err-msg" role="alert">${esc(firstRun.error)}</p>` : '') +
        `<div class="form-actions">${back}<button class="btn btn-primary" type="submit" id="fr-api-test">Save and test</button></div>` +
      `</form>`;
  } else if (firstRun.step === 'local') {
    const rts = firstRun.scan?.runtimes || [];
    html = firstRun.scan
      ? rts.length
        ? `<p class="panel-sub fr-lead">Pick a model to connect.</p>` +
          rts
            .map((rt, idx) =>
              `<div class="fr-runtime"><div class="picker-option-title">${esc(rt.label)} <span class="picker-option-sub mono">${esc(rt.baseUrl || '')}</span></div><div class="preset-chips">` +
              (rt.models || [])
                .slice(0, 12)
                .map((m) => (rt.addable ? `<button class="preset-chip" type="button" data-fr-local="${idx}|${esc(m.id)}">+ ${esc(m.id)}</button>` : `<span class="preset-chip">${esc(m.id)}</span>`))
                .join('') +
              `</div></div>`,
            )
            .join('')
        : `<div class="empty-inline">No local runtimes found. Start Ollama (<code>ollama serve</code>), LM Studio’s server, vLLM or llama.cpp, then scan again.</div>`
      : `<div class="empty-inline">Scanning this machine…</div>`;
    html += (firstRun.error ? `<p class="err-msg" role="alert">${esc(firstRun.error)}</p>` : '') + `<div class="form-actions">${back}<button class="btn btn-secondary btn-sm" type="button" data-fr-rescan>Scan again</button></div>`;
  } else if (firstRun.step === 'test') {
    const c = appState.connections.find((x) => x.id === firstRun.connId);
    html =
      `<p class="fr-lead"><strong>${esc(c?.label || 'Your model')}</strong> is connected.</p>` +
      `<p class="panel-sub">Send a short test message to see it answer.</p>` +
      `<div class="form-actions"><button class="btn btn-secondary btn-sm" type="button" data-fr-skip>Done</button><button class="btn btn-primary" type="button" data-fr-send>Send a test message</button></div>`;
  }
  $('picker-title').textContent = firstRun.step === 'test' ? 'Ready' : 'Welcome to Virelia';
  $('picker-body').innerHTML = `<div class="first-run" data-first-run="${esc(firstRun.step)}">${html}</div>`;
}
function openFirstRun() {
  firstRun.step = 'choose';
  firstRun.error = '';
  openPicker('Welcome to Virelia', '');
  renderFirstRun();
}
async function firstRunScan() {
  firstRun.scan = null;
  renderFirstRun();
  try {
    firstRun.scan = await api('/api/models/local-scan?force=1');
  } catch (err) {
    firstRun.scan = { runtimes: [] };
    firstRun.error = err.message;
  }
  if ($('picker-dialog').open) renderFirstRun();
}
async function firstRunConnected(connId) {
  firstRun.connId = connId;
  firstRun.step = 'test';
  firstRun.error = '';
  await refreshConnections();
  renderFirstRun();
}
async function handleFirstRunClick(e) {
  const root = e.target.closest('.first-run');
  if (!root) return false;
  const choose = e.target.closest('[data-fr-choose]');
  if (choose) {
    firstRun.step = choose.dataset.frChoose;
    firstRun.error = '';
    if (firstRun.step === 'cli') await refreshConnections();
    renderFirstRun();
    if (firstRun.step === 'local') firstRunScan();
    return true;
  }
  if (e.target.closest('[data-fr-skip]')) {
    lsSet(FIRST_RUN_SKIP_KEY, '1');
    $('picker-dialog').close();
    if (!appState.connections.some((c) => c.enabled && c.connected)) switchView('connections');
    return true;
  }
  if (e.target.closest('[data-fr-refresh]')) {
    await refreshConnections();
    renderFirstRun();
    return true;
  }
  if (e.target.closest('[data-fr-rescan]')) {
    firstRunScan();
    return true;
  }
  const login = e.target.closest('[data-fr-login]');
  if (login) {
    const id = login.dataset.frLogin;
    try {
      const st = await api(`/api/connections/${encodeURIComponent(id)}/login`, { method: 'POST' });
      const c = appState.connections.find((x) => x.id === id);
      if (c) c.login = st;
      renderFirstRun();
      pollCliLogin(id);
      const t = setInterval(() => {
        if (!$('picker-dialog').open || firstRun.step !== 'cli') return clearInterval(t);
        renderFirstRun();
        if (appState.connections.find((x) => x.id === id)?.connected) clearInterval(t);
      }, 2000);
    } catch (err) {
      showToast(err.message);
    }
    return true;
  }
  const use = e.target.closest('[data-fr-use]');
  if (use) {
    await api(`/api/connections/${encodeURIComponent(use.dataset.frUse)}`, { method: 'PATCH', json: { enabled: true } }).catch(() => {});
    await firstRunConnected(use.dataset.frUse);
    return true;
  }
  const local = e.target.closest('[data-fr-local]');
  if (local) {
    const [idx, ...rest] = local.dataset.frLocal.split('|');
    const model = rest.join('|');
    const rt = firstRun.scan?.runtimes?.[Number(idx)];
    if (!rt) return true;
    try {
      const { connection } = await api('/api/connections', {
        method: 'POST',
        json: {
          category: 'local',
          kind: 'openai_compat',
          provider: rt.provider,
          label: `${String(rt.label).replace(/ \(likely\)$/, '')} · ${model}`.slice(0, 64),
          baseUrl: rt.baseUrl,
          model,
          runtime: rt.runtime,
          runtimeVersion: rt.version || '',
          modelMeta: rt.modelMeta,
          enabled: true,
        },
      });
      await firstRunConnected(connection.id);
    } catch (err) {
      firstRun.error = err.message;
      renderFirstRun();
    }
    return true;
  }
  if (e.target.closest('[data-fr-send]')) {
    $('picker-dialog').close();
    await switchView('chat');
    await createNewSession('chat');
    const conn = appState.connections.find((x) => x.id === firstRun.connId);
    if (conn && appState.activeSession) {
      const { session } = await api(`/api/sessions/${appState.activeSession.id}`, { method: 'PATCH', json: { mode: conn.id } }).catch(() => ({}));
      if (session) appState.activeSession = session;
      renderTopbar();
    }
    $('prompt-input').value = 'Hello! Please reply with one short sentence so I know you work.';
    await sendPrompt();
    return true;
  }
  return false;
}
function handleFirstRunChange(e) {
  if (e.target.id !== 'fr-api-provider') return;
  const presets = (appState.presets || []).filter((p) => p.kind !== 'cli');
  const p = presets[Number(e.target.value)];
  if (p) {
    $('fr-api-model').value = p.defaultModel || '';
    $('fr-api-key').placeholder = p.keyPlaceholder || '';
  }
}
async function handleFirstRunSubmit(e) {
  if (e.target.id !== 'fr-api-form') return false;
  e.preventDefault();
  const presets = (appState.presets || []).filter((p) => p.kind !== 'cli');
  const p = presets[Number($('fr-api-provider').value)] || presets[0];
  const btn = $('fr-api-test');
  btn.disabled = true;
  btn.textContent = 'Testing…';
  firstRun.error = '';
  let connId = '';
  try {
    const { connection } = await api('/api/connections', {
      method: 'POST',
      json: {
        kind: p.kind,
        provider: p.provider,
        label: p.label,
        baseUrl: p.baseUrl,
        model: $('fr-api-model').value.trim() || p.defaultModel,
        apiKey: $('fr-api-key').value.trim(),
        role: p.role || 'general',
        enabled: true,
      },
    });
    connId = connection.id;
    const r = await api(`/api/connections/${encodeURIComponent(connId)}/test`, { method: 'POST' });
    if (!r.ok) throw new Error(r.error || 'The test call failed.');
    await firstRunConnected(connId);
  } catch (err) {
    // Nothing half-working is left behind: the failed connection is removed.
    if (connId) await api(`/api/connections/${encodeURIComponent(connId)}`, { method: 'DELETE' }).catch(() => {});
    firstRun.error = `${err.message} Nothing was saved; check the key and model, then try again.`;
    const draft = { provider: $('fr-api-provider').value, model: $('fr-api-model').value };
    renderFirstRun();
    if ($('fr-api-provider')) $('fr-api-provider').value = draft.provider;
    if ($('fr-api-model')) $('fr-api-model').value = draft.model;
  }
  return true;
}

function bindEvents() {
  bindNotificationEvents();
  document.querySelectorAll('.remote-active').forEach((el) => el.addEventListener('click', () => {
    appState.settingsTab = 'remote';
    switchView('settings');
  }));
  $('btn-refresh-health')?.addEventListener('click', refreshProviderHealth);
  $('btn-first-run')?.addEventListener('click', openFirstRun);
  $('btn-sidebar').addEventListener('click', openDrawer);
  $('drawer-backdrop').addEventListener('click', closeDrawer);
  $('btn-new-session').addEventListener('click', () => createNewSession('chat'));
  $('btn-new-workspace-session')?.addEventListener('click', () => {
    switchView('code');
    setTimeout(() => $('code-prompt-input')?.focus(), 60);
  });
  $('btn-back-sessions')?.addEventListener('click', () => switchView('code'));
  document.querySelectorAll('.side-filter-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      appState.sideFilter = btn.dataset.sideKind;
      syncNavAndKind();
      renderSidebar();
    });
  });

  // Dedicated Code Section events
  $('btn-code-server')?.addEventListener('click', () => openServerPicker('code'));
  $('btn-code-dir')?.addEventListener('click', () => openDirPicker('code'));
  $('btn-code-mode')?.addEventListener('click', () => openModePicker('code'));
  $('btn-code-safety')?.addEventListener('click', () => {
    haptic('light');
    appState.codeReadOnly = !appState.codeReadOnly;
    renderCodeComposerControls();
  });
  $('code-prompt-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && window.innerWidth > 840) {
      e.preventDefault();
      $('code-composer-form')?.requestSubmit();
    }
  });
  $('code-composer-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('code-prompt-input');
    if (handleCommand(input,'code')) return;
    const text = input.value.trim();
    if (!text) return;
    haptic('light');
    const serverId = appState.codeServerId || 'local';
    const srv = getServerById(serverId);
    const cwd = appState.codeCwd || srv.defaultCwd || appState.user?.workspaceDir || '/root';
    const mode = appState.codeMode || 'auto';
    const readOnly = Boolean(appState.codeReadOnly);
    const forceTier = appState.tierOverride;
    input.value = '';
    try {
      const session = await createNewSession('session', {
        serverId,
        cwd,
        mode,
        readOnly,
        title: text.replace(/\s+/g, ' ').slice(0, 48),
      });
      if (appState.tierOverride) {
        appState.tierOverride = null;
        renderTopbar();
      }
      await api(`/api/sessions/${session.id}/messages`, {
        method: 'POST',
        json: { text, isShell: false, attachments: [], forceTier },
      });
    } catch (err) {
      showToast(err.message);
      input.value = text;
    }
  });
  $('view-code')?.addEventListener('click', (e) => {
    const recipe = e.target.closest('[data-code-recipe]');
    if (!recipe) return;
    $('code-prompt-input').value = recipe.dataset.codeRecipe;
    $('code-composer-form')?.requestSubmit();
  });
  $('sessions-page-search')?.addEventListener('input', (e) => {
    appState.sessionsPageQuery = e.target.value;
    renderCodeView();
  });
  $('sessions-filter-bar')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-sess-filter]');
    if (!btn) return;
    appState.sessionsFilter = btn.dataset.sessFilter;
    renderCodeView();
  });
  $('sessions-dashboard-list')?.addEventListener('click', async (e) => {
    if (e.target.closest('[data-no-open]')) return;
    const copyBtn = e.target.closest('[data-copy-text]');
    if (copyBtn) {
      e.stopPropagation();
      await navigator.clipboard.writeText(copyBtn.dataset.copyText).catch(() => {});
      showToast('Native session ID copied');
      return;
    }
    const diffBtn = e.target.closest('[data-diff-session]');
    if (diffBtn) {
      e.stopPropagation();
      const s = appState.sessions.find((x) => x.id === diffBtn.dataset.diffSession);
      if (s) openGitDiffModal(s.cwd, s.serverId);
      return;
    }
    const delBtn = e.target.closest('[data-del-session-card]');
    if (delBtn) {
      e.stopPropagation();
      await api(`/api/sessions/${encodeURIComponent(delBtn.dataset.delSessionCard)}`, { method: 'DELETE' });
      await refreshSessions(false);
      renderCodeView();
      showToast('Code session deleted');
      return;
    }
    const openRow = e.target.closest('[data-open-session]');
    if (openRow) {
      haptic('light');
      await selectSession(openRow.dataset.openSession);
    }
  });
  $('btn-retry-auth').addEventListener('click', () => authenticateAndBoot($('invite-code-input').value.trim()));
  $('btn-sign-out')?.addEventListener('click', () => signOut(false));
  $('btn-update-check')?.addEventListener('click', checkForUpdatesNow);
  $('upd-enabled')?.addEventListener('change', saveUpdateSettings);
  $('upd-interval')?.addEventListener('change', saveUpdateSettings);
  $('btn-sign-out-all')?.addEventListener('click', () => {
    if (confirm('Sign out on every device, including this one?')) signOut(true);
  });
  document.addEventListener('click', (e) => {
    const exp = e.target.closest('[data-export-session]');
    if (!exp) return;
    e.preventDefault();
    exportSession(exp.dataset.exportSession);
  });
  $('password-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const pw = $('auth-password-input').value.trim();
    if (pw) authenticateAndBoot('', pw);
  });
  $('invite-form').addEventListener('submit', (e) => {
    e.preventDefault();
    authenticateAndBoot($('invite-code-input').value.trim());
  });
  $('member-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const username = $('member-username-input').value.trim();
    const pw = $('member-password-input').value;
    if (username && pw) authenticateAndBoot('', '', '', { username, password: pw });
  });
  $('join-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const username = $('join-username-input').value.trim();
    const pw = $('join-password-input').value;
    if (pw !== $('join-password2-input').value) {
      $('auth-message').textContent = 'The two passwords are different.';
      return;
    }
    try {
      const r = await api('/api/auth/invite', { method: 'POST', json: { code: $('join-form').dataset.code || '', username, password: pw } });
      appState.token = r.token;
      localStorage.setItem('virelia_token', r.token);
      $('join-form').hidden = true;
      await bootAuthorizedSession();
    } catch (err) {
      $('auth-message').textContent = err.message;
    }
  });
  $('account-password-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/account/password', { method: 'POST', json: { current: $('account-pw-current').value, next: $('account-pw-next').value } });
      $('account-pw-current').value = '';
      $('account-pw-next').value = '';
      showToast('Password changed; other devices were signed out');
      refreshAccountSessions();
    } catch (err) {
      showToast(err.message);
    }
  });

  $('btn-theme').addEventListener('click', () => {
    const cur = document.documentElement.getAttribute('data-theme') || 'dark';
    applyTheme(cur === 'dark' ? 'light' : 'dark');
  });

  $('btn-exit-sandbox').addEventListener('click', async () => {
    if (!appState.adminSavedToken) return;
    appState.token = appState.adminSavedToken;
    appState.adminSavedToken = null;
    localStorage.setItem('virelia_token', appState.token);
    await bootAuthorizedSession();
    showToast('Returned to Admin workspace');
  });

  document.querySelectorAll('.side-nav-item, .dock-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      haptic('light');
      switchView(btn.dataset.view);
    });
  });

  $('btn-quick-search')?.addEventListener('click', () => {
    haptic('light');
    openQuickPalette();
  });

  document.querySelectorAll('.seg-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchSettingsTab(btn.dataset.stab));
  });

  $('session-search').addEventListener('input', (e) => {
    appState.searchQuery = e.target.value;
    renderSidebar();
  });

  $('session-list').addEventListener('click', async (e) => {
    const delBtn = e.target.closest('[data-del-session]');
    if (delBtn) {
      e.stopPropagation();
      await api(`/api/sessions/${encodeURIComponent(delBtn.dataset.delSession)}`, { method: 'DELETE' });
      await refreshSessions(true);
      showToast('Session deleted');
      return;
    }
    const item = e.target.closest('[data-session-id]');
    if (item) {
      haptic('light');
      await selectSession(item.dataset.sessionId);
    }
  });

  $('session-title-input').addEventListener('change', async (e) => {
    if (!appState.activeSession) return;
    const title = e.target.value.trim();
    if (!title) return;
    await api(`/api/sessions/${appState.activeSession.id}`, { method: 'PATCH', json: { title } });
    showToast('Title saved');
  });

  $('btn-mode').addEventListener('click', (e) => {
    e.stopPropagation();
    if (typeof toggleModelPopover === 'function') toggleModelPopover($('btn-mode'));
    else openModePicker('active');
  });
  $('btn-server')?.addEventListener('click', () => openServerPicker('active'));
  $('btn-dir').addEventListener('click', () => openDirPicker('active'));
  $('btn-session-info').addEventListener('click', openSessionInfo);

  $('btn-tier')?.addEventListener('click', () => {
    haptic('light');
    const order = [null, 'fast', 'deep'];
    const idx = order.indexOf(appState.tierOverride);
    appState.tierOverride = order[(idx + 1) % order.length];
    renderTopbar();
    const label = appState.tierOverride === 'fast' ? 'Next turn: Fast tier' : appState.tierOverride === 'deep' ? 'Next turn: Deep tier' : 'Auto Eco tiering';
    showToast(label);
  });

  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if ($('picker-dialog').open) $('picker-dialog').close();
      else openQuickPalette();
    }
  });

  $('btn-safety').addEventListener('click', async () => {
    if (!appState.activeSession) return;
    haptic('light');
    const next = !appState.activeSession.readOnly;
    const { session } = await api(`/api/sessions/${appState.activeSession.id}`, { method: 'PATCH', json: { readOnly: next } });
    appState.activeSession = session;
    renderTopbar();
    showToast(next ? 'Switched to Read-Only mode' : 'Switched to Write mode');
  });

  $('picker-close').addEventListener('click', () => $('picker-dialog').close());
  $('picker-dialog').addEventListener('click', (e) => {
    if (e.target === $('picker-dialog')) $('picker-dialog').close();
  });

  $('picker-body').addEventListener('change', handleFirstRunChange);
  $('picker-body').addEventListener('click', async (e) => {
    if (await handleFirstRunClick(e)) return;
    if (e.target.closest('#btn-picker-manage-conns') || e.target.closest('#btn-picker-manage-servers')) {
      $('picker-dialog').close();
      switchView('connections');
      return;
    }
    const srvBtn = e.target.closest('[data-pick-server]');
    if (srvBtn) {
      const nextId = srvBtn.dataset.pickServer;
      const chosen = getServerById(nextId);
      if (appState.pickerTarget === 'code') {
        appState.codeServerId = nextId;
        appState.codeCwd = chosen.defaultCwd || '/root';
        renderCodeComposerControls();
        $('picker-dialog').close();
        showToast(`Code target: ${chosen.label} (${appState.codeCwd})`);
        return;
      }
      if (appState.activeSession) {
        const { session } = await api(`/api/sessions/${appState.activeSession.id}`, { method: 'PATCH', json: { serverId: nextId } });
        appState.activeSession = session;
        renderTopbar();
        renderSidebar();
        $('picker-dialog').close();
        showToast(`Server: ${chosen.label} (${session.cwd})`);
      }
      return;
    }
    const accessBtn = e.target.closest('[data-pick-access]');
    if (accessBtn) {
      haptic('light');
      const nextRo = accessBtn.dataset.pickAccess === 'readonly';
      if (appState.pickerTarget === 'code') {
        appState.codeReadOnly = nextRo;
        renderCodeComposerControls();
      } else if (appState.activeSession) {
        const { session } = await api(`/api/sessions/${appState.activeSession.id}`, { method: 'PATCH', json: { readOnly: nextRo } });
        appState.activeSession = session;
        renderTopbar();
      }
      $('picker-body').querySelectorAll('[data-pick-access]').forEach((b) => b.classList.toggle('is-active', b.dataset.pickAccess === accessBtn.dataset.pickAccess));
      showToast(nextRo ? 'Switched to Read-Only' : 'Write access enabled');
      return;
    }
    const tierBtn = e.target.closest('[data-pick-tier]');
    if (tierBtn) {
      haptic('light');
      const v = tierBtn.dataset.pickTier;
      appState.tierOverride = v === 'eco' ? null : v;
      renderTopbar();
      renderCodeComposerControls();
      $('picker-body').querySelectorAll('[data-pick-tier]').forEach((b) => b.classList.toggle('is-active', b.dataset.pickTier === v));
      showToast(v === 'fast' ? 'Next turn: Fast' : v === 'deep' ? 'Next turn: Deep' : 'Auto Eco tier');
      return;
    }
    const modeBtn = e.target.closest('[data-pick-mode]');
    if (modeBtn) {
      if (appState.pickerTarget === 'code') {
        appState.codeMode = modeBtn.dataset.pickMode;
        renderCodeComposerControls();
        $('picker-dialog').close();
        return;
      }
      if (appState.activeSession) {
        const { session } = await api(`/api/sessions/${appState.activeSession.id}`, { method: 'PATCH', json: { mode: modeBtn.dataset.pickMode } });
        appState.activeSession = session;
        renderTopbar();
        $('picker-dialog').close();
        // "Try another model" from an error card: send the prompt again now.
        const retryId = appState.retryAfterPick;
        appState.retryAfterPick = null;
        if (retryId) await retryMessage(retryId);
      }
      return;
    }
    const dirBtn = e.target.closest('[data-pick-dir]');
    if (dirBtn) {
      if (appState.pickerTarget === 'code') {
        appState.codeCwd = dirBtn.dataset.pickDir;
        renderCodeComposerControls();
        $('picker-dialog').close();
        showToast(`Code repo: ${appState.codeCwd}`);
        return;
      }
      if (appState.activeSession) {
        const { session } = await api(`/api/sessions/${appState.activeSession.id}`, { method: 'PATCH', json: { cwd: dirBtn.dataset.pickDir } });
        appState.activeSession = session;
        renderTopbar();
        $('picker-dialog').close();
        showToast(`Directory: ${session.cwd}`);
      }
      return;
    }
    const copyBtn = e.target.closest('[data-copy-text]');
    if (copyBtn) {
      await navigator.clipboard.writeText(copyBtn.dataset.copyText).catch(() => {});
      showToast('Copied to clipboard');
      return;
    }
    if (e.target.closest('#btn-view-diff')) {
      openGitDiffModal();
      return;
    }
    if (e.target.closest('#btn-compact-session') && appState.activeSession) {
      try {
        const res = await api(`/api/sessions/${appState.activeSession.id}/compact`, { method: 'POST' });
        appState.activeSession = res.session;
        renderTopbar();
        renderMessages(true);
        $('picker-dialog').close();
        showToast('Session compacted & token counter reset');
      } catch (err) {
        showToast(err.message);
      }
      return;
    }
    const jumpSess = e.target.closest('[data-jump-session]');
    if (jumpSess) {
      $('picker-dialog').close();
      await selectSession(jumpSess.dataset.jumpSession);
      return;
    }
    const palAct = e.target.closest('[data-palette-action]');
    if (palAct) {
      const act = palAct.dataset.paletteAction;
      $('picker-dialog').close();
      if (act === 'new-chat') createNewSession('chat');
      else if (act === 'new-session') createNewSession('session');
      else if (act === 'diff') openGitDiffModal();
      else if (act === 'compact' && appState.activeSession) {
        const res = await api(`/api/sessions/${appState.activeSession.id}/compact`, { method: 'POST' });
        appState.activeSession = res.session;
        renderTopbar();
        renderMessages(true);
        showToast('Session compacted');
      } else {
        switchView(act);
      }
      return;
    }
    if (e.target.closest('#btn-promote-session') && appState.activeSession) {
      const { session } = await api(`/api/sessions/${appState.activeSession.id}`, { method: 'PATCH', json: { kind: 'session' } });
      appState.activeSession = session;
      appState.sideFilter = 'session';
      renderTopbar();
      renderSidebar();
      $('picker-dialog').close();
      showToast('Promoted to Workspace Session');
      return;
    }
    if (e.target.closest('#btn-reset-native') && appState.activeSession) {
      const { session } = await api(`/api/sessions/${appState.activeSession.id}`, { method: 'PATCH', json: { resetAgentSessions: true } });
      appState.activeSession = session;
      renderTopbar();
      $('picker-dialog').close();
      showToast('Native CLI sessions reset');
    }
  });

  $('picker-body').addEventListener('submit', async (e) => {
    if (await handleFirstRunSubmit(e)) return;
    if (e.target.id === 'spawn-subagent-form' && appState.activeSession) {
      e.preventDefault();
      const role = $('sub-role')?.value || 'general';
      const model = $('sub-model')?.value || '';
      const task = $('sub-task')?.value.trim();
      if (!task) return;
      try {
        await api(`/api/sessions/${appState.activeSession.id}/subagents`, { method: 'POST', json: { role, model, task } });
        showToast(`Launched ${role} subagent`);
        await openSubagentsModal();
      } catch (err) {
        showToast(err.message);
      }
      return;
    }
    if (e.target.id === 'agy-bridge-form') {
      e.preventDefault();
      const id = e.target.dataset.agyId || 'antigravity-local';
      const payload = {
        baseUrl: $('agy-baseurl').value.trim(),
        model: $('agy-model').value.trim(),
        apiKey: $('agy-apikey').value.trim(),
        category: 'subscription',
        provider: 'antigravity',
        enabled: true,
      };
      try {
        await api(`/api/connections/${encodeURIComponent(id)}`, { method: 'PATCH', json: payload });
        $('picker-dialog').close();
        await refreshConnections();
        showToast('Antigravity bridge saved');
      } catch (err) {
        showToast(err.message);
      }
      return;
    }
    if (e.target.id === 'git-commit-form') {
      e.preventDefault();
      const msg = $('git-commit-msg').value.trim();
      const cwd = e.target.dataset.commitCwd;
      const serverId = e.target.dataset.commitServer || 'local';
      if (!msg) return;
      try {
        const res = await api('/api/git/commit', { method: 'POST', json: { cwd, serverId, message: msg } });
        showToast(res.ok ? 'Committed changes' : res.error || 'Commit failed');
        openGitDiffModal(cwd, serverId);
      } catch (err) {
        showToast(err.message);
      }
      return;
    }
    if (e.target.id !== 'custom-dir-form') return;
    e.preventDefault();
    const cwd = $('custom-dir-input').value.trim();
    if (!cwd) return;
    if (appState.pickerTarget === 'code') {
      appState.codeCwd = cwd;
      renderCodeComposerControls();
      $('picker-dialog').close();
      showToast(`Code repo: ${cwd}`);
      return;
    }
    if (!appState.activeSession) return;
    try {
      const { session } = await api(`/api/sessions/${appState.activeSession.id}`, { method: 'PATCH', json: { cwd } });
      appState.activeSession = session;
      renderTopbar();
      $('picker-dialog').close();
      showToast(`Directory: ${session.cwd}`);
    } catch (err) {
      showToast(err.message);
    }
  });

  // Chat stream interactions
  $('messages-inner').addEventListener(
    'toggle',
    (e) => {
      const det = e.target;
      if (det.tagName === 'DETAILS' && det.dataset.detailKey) {
        if (det.open) appState.openDetails.add(det.dataset.detailKey);
        else appState.openDetails.delete(det.dataset.detailKey);
      }
    },
    true,
  );

  $('messages-inner').addEventListener('click', async (e) => {
    const goView = e.target.closest('[data-go-view]');
    if (goView) {
      switchView(goView.dataset.goView);
      return;
    }
    const starter = e.target.closest('[data-starter]');
    if (starter) {
      $('prompt-input').value = starter.dataset.starter;
      autoResizeTextarea();
      sendPrompt();
      return;
    }
    const copyCode = e.target.closest('[data-copy-code]');
    if (copyCode) {
      const codeEl = copyCode.closest('.code-card')?.querySelector('code');
      if (codeEl) {
        await navigator.clipboard.writeText(codeEl.textContent).catch(() => {});
        copyCode.textContent = 'Copied';
        setTimeout(() => { copyCode.textContent = 'Copy code'; }, 1400);
      }
      return;
    }
    const copyText = e.target.closest('[data-copy-text]');
    if (copyText) {
      await navigator.clipboard.writeText(copyText.dataset.copyText).catch(() => {});
      showToast('Copied to clipboard');
      return;
    }
    const retryDeep = e.target.closest('[data-retry-deep]');
    if (retryDeep) {
      await retryMessage(retryDeep.dataset.retryDeep, { deep: true });
      return;
    }
    const retrySame = e.target.closest('[data-retry-same]');
    if (retrySame) {
      await retryMessage(retrySame.dataset.retrySame);
      return;
    }
    const errAction = e.target.closest('[data-err-action]');
    if (errAction) {
      await runErrorAction(errAction.dataset.errAction, errAction.dataset.msgId);
      return;
    }
    const copyMsg = e.target.closest('[data-copy-msg]');
    if (copyMsg) {
      const msg = (appState.activeSession?.messages || []).find((m) => m.id === copyMsg.dataset.copyMsg);
      if (msg?.text) {
        await navigator.clipboard.writeText(msg.text).catch(() => {});
        showToast('Response copied');
      }
      return;
    }
    const jobBtn = e.target.closest('[data-open-job]');
    if (jobBtn) {
      openJobLogModal(jobBtn.dataset.openJob);
      return;
    }
    const img = e.target.closest('[data-lightbox-src]');
    if (img) {
      $('lightbox-img').src = img.dataset.lightboxSrc;
      $('lightbox-name').textContent = img.dataset.lightboxName || 'image';
      $('lightbox-download').href = img.dataset.lightboxSrc;
      $('lightbox-download').download = img.dataset.lightboxName || 'image';
      $('lightbox-dialog').showModal();
      return;
    }
    const approveBtn = e.target.closest('[data-approve]');
    if (approveBtn) {
      await resolveApproval(approveBtn.dataset.approve, true, approveBtn.closest('.approval-card') || document);
      return;
    }
    const rejectBtn = e.target.closest('[data-reject]');
    if (rejectBtn) await resolveApproval(rejectBtn.dataset.reject, false);
  });

  $('lightbox-close').addEventListener('click', () => $('lightbox-dialog').close());
  $('lightbox-dialog').addEventListener('click', (e) => {
    if (e.target === $('lightbox-dialog')) $('lightbox-dialog').close();
  });

  // Connections, Local Models & Servers View events
  $('btn-refresh-conns').addEventListener('click', refreshConnections);

  $('btn-toggle-local-form')?.addEventListener('click', () => {
    const form = $('local-conn-form');
    form.hidden = !form.hidden;
    if (!form.hidden) $('local-label').focus();
  });
  $('btn-cancel-local')?.addEventListener('click', () => {
    $('local-conn-form').reset();
    $('local-edit-id').value = '';
    $('btn-save-local').textContent = 'Save local model';
    $('local-conn-form').hidden = true;
  });
  $('local-preset-chips')?.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-local-preset]');
    if (!chip) return;
    const preset = (appState.localPresets || []).find((p) => p.provider === chip.dataset.localPreset);
    if (!preset) return;
    $('local-edit-id').value = '';
    $('local-provider').value = preset.provider;
    $('local-label').value = preset.label;
    $('local-baseurl').value = preset.baseUrl;
    $('local-model').value = preset.defaultModel;
    $('local-role').value = preset.role;
    $('local-apikey').value = '';
    $('btn-save-local').textContent = 'Save local model';
    $('local-conn-form').hidden = false;
    $('local-model').focus();
  });
  $('btn-scan-local')?.addEventListener('click', async () => {
    const btn = $('btn-scan-local');
    const box = $('local-scan-results');
    btn.disabled = true;
    btn.textContent = 'Scanning...';
    try {
      const res = await api('/api/models/local-scan?force=1');
      appState.localScan = res;
      box.innerHTML = renderLocalScan(res);
      box.hidden = false;
    } catch (err) {
      box.innerHTML = `<div><strong>Scan failed.</strong> ${esc(err.message)}</div>`;
      box.hidden = false;
    } finally {
      btn.disabled = false;
      btn.textContent = 'Rescan local runtimes';
    }
  });
  $('btn-fetch-local-models')?.addEventListener('click', async () => {
    const baseUrl = $('local-baseurl').value.trim();
    if (!baseUrl) return showToast('Enter a Base URL first');
    const btn = $('btn-fetch-local-models');
    btn.disabled = true;
    btn.textContent = 'Fetching...';
    try {
      const res = await api('/api/models/discover', {
        method: 'POST',
        json: { baseUrl, apiKey: $('local-apikey').value.trim(), provider: $('local-provider').value },
      });
      if (!res.ok || !res.models?.length) {
        showToast(res.error || 'No models returned from endpoint');
      } else {
        $('local-models-datalist').innerHTML = res.models.map((m) => `<option value="${esc(m.id)}">${esc(m.label)}</option>`).join('');
        appState.localDiscovered = { baseUrl, runtime: res.runtime, version: res.version, modelMeta: res.modelMeta };
        if (!$('local-model').value.trim() || $('local-model').value === 'local-model') $('local-model').value = res.models[0].id;
        showToast(`Found ${res.models.length} model${res.models.length === 1 ? '' : 's'} — click Model ID to pick`);
      }
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Fetch models';
    }
  });
  $('btn-fetch-api-models')?.addEventListener('click', async () => {
    const baseUrl = $('conn-baseurl').value.trim();
    if (!baseUrl) return showToast('Enter a Base URL first');
    const btn = $('btn-fetch-api-models');
    btn.disabled = true;
    btn.textContent = 'Fetching...';
    try {
      const res = await api('/api/models/discover', {
        method: 'POST',
        json: {
          baseUrl,
          apiKey: $('conn-apikey').value.trim(),
          kind: $('conn-kind')?.value || undefined,
          privateNetwork: Boolean($('conn-private')?.checked),
          connectionId: $('conn-edit-id').value.trim() || undefined,
        },
      });
      if (!res.ok || !res.models?.length) {
        showToast(res.error || 'Could not fetch models from endpoint');
      } else {
        $('api-models-datalist').innerHTML = res.models.map((m) => `<option value="${esc(m.id)}"></option>`).join('');
        // A preset's default may be stale: prefer what the provider lists.
        const cur = $('conn-model').value.trim();
        if (!cur || !res.models.some((m) => m.id === cur)) $('conn-model').value = res.models[0].id;
        showToast(`Loaded ${res.models.length} models into Model ID picker`);
      }
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Fetch models';
    }
  });
  $('local-conn-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const editId = $('local-edit-id').value.trim();
    const payload = {
      category: 'local',
      kind: 'openai_compat',
      provider: $('local-provider').value || 'ollama',
      label: $('local-label').value.trim(),
      baseUrl: $('local-baseurl').value.trim(),
      model: $('local-model').value.trim(),
      role: $('local-role').value,
      apiKey: $('local-apikey').value.trim(),
      localTools: Boolean($('local-tools')?.checked),
      ...(appState.localDiscovered && appState.localDiscovered.baseUrl === $('local-baseurl').value.trim()
        ? { runtime: appState.localDiscovered.runtime || '', runtimeVersion: appState.localDiscovered.version || '', modelMeta: appState.localDiscovered.modelMeta || undefined }
        : {}),
      enabled: true,
    };
    try {
      if (editId) {
        await api(`/api/connections/${encodeURIComponent(editId)}`, { method: 'PATCH', json: payload });
        showToast('Local model updated');
      } else {
        await api('/api/connections', { method: 'POST', json: payload });
        showToast('Local model connected to Orchestrator');
      }
      $('local-conn-form').reset();
      $('local-edit-id').value = '';
      $('btn-save-local').textContent = 'Save local model';
      $('local-conn-form').hidden = true;
      await refreshConnections();
    } catch (err) {
      showToast(err.message);
    }
  });

  $('btn-toggle-server-form')?.addEventListener('click', () => {
    const form = $('server-form');
    form.hidden = !form.hidden;
    if (!form.hidden) $('srv-label').focus();
  });
  $('btn-cancel-server')?.addEventListener('click', () => {
    $('server-form').reset();
    $('srv-gen-key').checked = true;
    $('srv-privkey-wrap').hidden = true;
    $('server-form').hidden = true;
  });
  $('srv-gen-key')?.addEventListener('change', (e) => {
    $('srv-privkey-wrap').hidden = e.target.checked;
  });
  $('btn-dismiss-server-auth')?.addEventListener('click', () => {
    $('server-auth-box').hidden = true;
    appState.lastCreatedServerAuth = null;
  });
  $('btn-copy-server-auth')?.addEventListener('click', async () => {
    const cmd = appState.lastCreatedServerAuth?.cmd || $('server-auth-cmd')?.textContent || '';
    if (cmd) {
      await navigator.clipboard.writeText(cmd).catch(() => {});
      showToast('SSH authorize command copied');
    }
  });
  $('btn-probe-new-server')?.addEventListener('click', async () => {
    const id = appState.lastCreatedServerAuth?.id;
    if (!id) return;
    const btn = $('btn-probe-new-server');
    btn.disabled = true;
    btn.textContent = 'Testing...';
    try {
      const res = await api(`/api/servers/${encodeURIComponent(id)}/probe`, { method: 'POST' });
      if (res.servers) appState.servers = res.servers;
      if (localList) {
    if (!localConns.length) {
      localList.innerHTML = `<div class="empty-inline">No local models connected yet. Click <strong>Scan local runtimes</strong> to auto-detect Ollama / LM Studio / vLLM, or click any preset above.</div>`;
    } else {
      localList.innerHTML = localConns
        .map(
          (c) =>
            `<div class="conn-card">` +
              `<div class="conn-card-top">` +
                `<div class="conn-card-title">` +
                  `<span>${esc(c.label)}</span>` +
                  `<span class="step-chip">${esc(c.localStatus?.label || c.runtime || 'Local')}</span>` +
                  connPill(c) +
                  localMetaHtml(c) +
                `</div>` +
                `<label class="switch">` +
                  `<input type="checkbox" data-toggle-conn="${esc(c.id)}" ${c.enabled ? 'checked' : ''} />` +
                  `<span class="switch-track"></span>` +
                  `<span>${c.enabled ? 'On' : 'Off'}</span>` +
                `</label>` +
              `</div>` +
              `<div class="conn-card-meta">` +
                `<code class="mono">${esc(c.model)}</code>` +
                `<span>·</span><span>Role: <b>${esc(c.role)}</b></span>` +
                `<span>·</span><code class="mono">${esc(c.baseUrl)}</code>` +
              `</div>` +
              `<div class="conn-card-actions">` +
                `<button class="btn btn-secondary btn-sm" type="button" data-test-conn="${esc(c.id)}">Test</button>` +
                `<button class="btn btn-secondary btn-sm" type="button" data-edit-local="${esc(c.id)}">Edit</button>` +
                `<button class="btn btn-secondary btn-sm" type="button" data-del-conn="${esc(c.id)}">Delete</button>` +
              `</div>` +
            `</div>`,
        )
        .join('');
    }
  }

  renderServersSection();
      showToast(res.probe?.ok ? `Connected (${res.probe.latencyMs}ms · ${res.probe.os})` : `SSH failed: ${res.probe?.error || 'unreachable'}`);
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Test SSH now';
    }
  });
  $('server-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const generateKey = Boolean($('srv-gen-key').checked);
    const payload = {
      label: $('srv-label').value.trim(),
      host: $('srv-host').value.trim(),
      username: $('srv-user').value.trim() || 'root',
      port: Number($('srv-port').value || 22),
      defaultCwd: $('srv-cwd').value.trim() || '/root',
      generateKey,
      privateKey: generateKey ? '' : $('srv-privkey').value.trim(),
    };
    try {
      const res = await api('/api/servers', { method: 'POST', json: payload });
      if (res.servers) appState.servers = res.servers;
      $('server-form').reset();
      $('srv-gen-key').checked = true;
      $('srv-privkey-wrap').hidden = true;
      $('server-form').hidden = true;
      if (res.authorizeCmd) {
        appState.lastCreatedServerAuth = { id: res.server.id, cmd: res.authorizeCmd };
        $('server-auth-cmd').textContent = res.authorizeCmd;
        $('server-auth-box').hidden = false;
      }
      renderUserFooter();
      if (localList) {
    if (!localConns.length) {
      localList.innerHTML = `<div class="empty-inline">No local models connected yet. Click <strong>Scan local runtimes</strong> to auto-detect Ollama / LM Studio / vLLM, or click any preset above.</div>`;
    } else {
      localList.innerHTML = localConns
        .map(
          (c) =>
            `<div class="conn-card">` +
              `<div class="conn-card-top">` +
                `<div class="conn-card-title">` +
                  `<span>${esc(c.label)}</span>` +
                  `<span class="step-chip">${esc(c.localStatus?.label || c.runtime || 'Local')}</span>` +
                  connPill(c) +
                  localMetaHtml(c) +
                `</div>` +
                `<label class="switch">` +
                  `<input type="checkbox" data-toggle-conn="${esc(c.id)}" ${c.enabled ? 'checked' : ''} />` +
                  `<span class="switch-track"></span>` +
                  `<span>${c.enabled ? 'On' : 'Off'}</span>` +
                `</label>` +
              `</div>` +
              `<div class="conn-card-meta">` +
                `<code class="mono">${esc(c.model)}</code>` +
                `<span>·</span><span>Role: <b>${esc(c.role)}</b></span>` +
                `<span>·</span><code class="mono">${esc(c.baseUrl)}</code>` +
              `</div>` +
              `<div class="conn-card-actions">` +
                `<button class="btn btn-secondary btn-sm" type="button" data-test-conn="${esc(c.id)}">Test</button>` +
                `<button class="btn btn-secondary btn-sm" type="button" data-edit-local="${esc(c.id)}">Edit</button>` +
                `<button class="btn btn-secondary btn-sm" type="button" data-del-conn="${esc(c.id)}">Delete</button>` +
              `</div>` +
            `</div>`,
        )
        .join('');
    }
  }

  renderServersSection();
      showToast(`Server "${res.server.label}" added`);
    } catch (err) {
      showToast(err.message);
    }
  });

  $('preset-chips').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-preset]');
    if (!chip) return;
    const preset = appState.presets.find((p) => p.provider === chip.dataset.preset);
    if (!preset) return;
    $('conn-edit-id').value = '';
    $('conn-label').value = preset.label;
    $('conn-kind').value = preset.kind;
    $('conn-baseurl').value = preset.baseUrl;
    $('conn-model').value = preset.defaultModel;
    $('conn-role').value = preset.role;
    $('conn-apikey').value = '';
    $('conn-apikey').placeholder = preset.keyPlaceholder || 'API key';
    $('btn-save-conn').textContent = 'Add provider';
    $('btn-cancel-conn').hidden = true;
    $('conn-apikey').focus();
  });

  $('btn-cancel-conn').addEventListener('click', () => {
    $('api-conn-form').reset();
    $('conn-edit-id').value = '';
    $('btn-save-conn').textContent = 'Save provider';
    $('btn-cancel-conn').hidden = true;
  });

  $('api-conn-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const editId = $('conn-edit-id').value.trim();
    const payload = {
      label: $('conn-label').value.trim(),
      kind: $('conn-kind').value,
      baseUrl: $('conn-baseurl').value.trim(),
      model: $('conn-model').value.trim(),
      role: $('conn-role').value,
      apiKey: $('conn-apikey').value.trim(),
      provider: $('conn-kind').value === 'anthropic' ? 'anthropic' : 'custom',
      privateNetwork: Boolean($('conn-private')?.checked),
      enabled: true,
    };
    try {
      if (editId) {
        await api(`/api/connections/${encodeURIComponent(editId)}`, { method: 'PATCH', json: payload });
        showToast('Provider updated');
      } else {
        await api('/api/connections', { method: 'POST', json: payload });
        showToast('Provider added & encrypted');
      }
      $('api-conn-form').reset();
      $('conn-edit-id').value = '';
      $('btn-save-conn').textContent = 'Save provider';
      $('btn-cancel-conn').hidden = true;
      await refreshConnections();
    } catch (err) {
      showToast(err.message);
    }
  });

  $('view-connections').addEventListener('change', async (e) => {
    const toggle = e.target.closest('[data-toggle-conn]');
    if (toggle) {
      await api(`/api/connections/${encodeURIComponent(toggle.dataset.toggleConn)}`, {
        method: 'PATCH',
        json: { enabled: toggle.checked },
      });
      await refreshConnections();
      showToast(toggle.checked ? 'Connection enabled' : 'Connection disabled');
    }
  });

  $('view-connections').addEventListener('click', async (e) => {
    const copyBtn = e.target.closest('[data-copy-text]');
    if (copyBtn) {
      await navigator.clipboard.writeText(copyBtn.dataset.copyText).catch(() => {});
      showToast('Copied to clipboard');
      return;
    }
    const loginBtn = e.target.closest('[data-cli-login]');
    if (loginBtn) {
      const id = loginBtn.dataset.cliLogin;
      showToast('Starting subscription device login...');
      try {
        const st = await api(`/api/connections/${encodeURIComponent(id)}/login`, { method: 'POST' });
        const target = appState.connections.find((c) => c.id === id);
        if (target) target.login = st;
        renderConnectionsView();
        pollCliLogin(id);
      } catch (err) {
        showToast(err.message);
      }
      return;
    }
    const logoutBtn = e.target.closest('[data-cli-logout]');
    if (logoutBtn) {
      try {
        await api(`/api/connections/${encodeURIComponent(logoutBtn.dataset.cliLogout)}/logout`, { method: 'POST' });
        await refreshConnections();
        showToast('Subscription disconnected');
      } catch (err) {
        showToast(err.message);
      }
      return;
    }
    const testBtn = e.target.closest('[data-test-conn]');
    if (testBtn) {
      const id = testBtn.dataset.testConn;
      testBtn.disabled = true;
      testBtn.textContent = 'Testing...';
      try {
        const res = await api(`/api/connections/${encodeURIComponent(id)}/test`, { method: 'POST' });
        showToast(res.ok ? `OK (${res.latencyMs}ms): ${res.detail}` : `Failed: ${res.error}`);
      } catch (err) {
        showToast(err.message);
      } finally {
        testBtn.disabled = false;
        testBtn.textContent = 'Test';
      }
      return;
    }
    const configAgy = e.target.closest('[data-config-agy]');
    if (configAgy) {
      const c = appState.connections.find((x) => x.id === configAgy.dataset.configAgy);
      if (c) openAntigravityBridgeModal(c);
      return;
    }
    const probeSrv = e.target.closest('[data-probe-server]');
    if (probeSrv) {
      const id = probeSrv.dataset.probeServer;
      probeSrv.disabled = true;
      probeSrv.textContent = 'Probing...';
      try {
        const res = await api(`/api/servers/${encodeURIComponent(id)}/probe`, { method: 'POST' });
        if (res.servers) appState.servers = res.servers;
        if (localList) {
    if (!localConns.length) {
      localList.innerHTML = `<div class="empty-inline">No local models connected yet. Click <strong>Scan local runtimes</strong> to auto-detect Ollama / LM Studio / vLLM, or click any preset above.</div>`;
    } else {
      localList.innerHTML = localConns
        .map(
          (c) =>
            `<div class="conn-card">` +
              `<div class="conn-card-top">` +
                `<div class="conn-card-title">` +
                  `<span>${esc(c.label)}</span>` +
                  `<span class="step-chip">${esc(c.localStatus?.label || c.runtime || 'Local')}</span>` +
                  connPill(c) +
                  localMetaHtml(c) +
                `</div>` +
                `<label class="switch">` +
                  `<input type="checkbox" data-toggle-conn="${esc(c.id)}" ${c.enabled ? 'checked' : ''} />` +
                  `<span class="switch-track"></span>` +
                  `<span>${c.enabled ? 'On' : 'Off'}</span>` +
                `</label>` +
              `</div>` +
              `<div class="conn-card-meta">` +
                `<code class="mono">${esc(c.model)}</code>` +
                `<span>·</span><span>Role: <b>${esc(c.role)}</b></span>` +
                `<span>·</span><code class="mono">${esc(c.baseUrl)}</code>` +
              `</div>` +
              `<div class="conn-card-actions">` +
                `<button class="btn btn-secondary btn-sm" type="button" data-test-conn="${esc(c.id)}">Test</button>` +
                `<button class="btn btn-secondary btn-sm" type="button" data-edit-local="${esc(c.id)}">Edit</button>` +
                `<button class="btn btn-secondary btn-sm" type="button" data-del-conn="${esc(c.id)}">Delete</button>` +
              `</div>` +
            `</div>`,
        )
        .join('');
    }
  }

  renderServersSection();
        showToast(res.probe?.ok ? `Online (${res.probe.latencyMs}ms · ${res.probe.hostname})` : `Probe failed: ${res.probe?.error || 'unreachable'}`);
      } catch (err) {
        showToast(err.message);
      } finally {
        probeSrv.disabled = false;
        probeSrv.textContent = 'Test / Probe';
      }
      return;
    }
    const bootSrv = e.target.closest('[data-bootstrap-server]');
    if (bootSrv) {
      const id = bootSrv.dataset.bootstrapServer;
      bootSrv.disabled = true;
      bootSrv.textContent = 'Bootstrapping...';
      showToast('Installing missing AI CLIs over SSH...');
      try {
        const res = await api(`/api/servers/${encodeURIComponent(id)}/bootstrap`, { method: 'POST' });
        if (res.servers) appState.servers = res.servers;
        if (localList) {
    if (!localConns.length) {
      localList.innerHTML = `<div class="empty-inline">No local models connected yet. Click <strong>Scan local runtimes</strong> to auto-detect Ollama / LM Studio / vLLM, or click any preset above.</div>`;
    } else {
      localList.innerHTML = localConns
        .map(
          (c) =>
            `<div class="conn-card">` +
              `<div class="conn-card-top">` +
                `<div class="conn-card-title">` +
                  `<span>${esc(c.label)}</span>` +
                  `<span class="step-chip">${esc(c.localStatus?.label || c.runtime || 'Local')}</span>` +
                  connPill(c) +
                  localMetaHtml(c) +
                `</div>` +
                `<label class="switch">` +
                  `<input type="checkbox" data-toggle-conn="${esc(c.id)}" ${c.enabled ? 'checked' : ''} />` +
                  `<span class="switch-track"></span>` +
                  `<span>${c.enabled ? 'On' : 'Off'}</span>` +
                `</label>` +
              `</div>` +
              `<div class="conn-card-meta">` +
                `<code class="mono">${esc(c.model)}</code>` +
                `<span>·</span><span>Role: <b>${esc(c.role)}</b></span>` +
                `<span>·</span><code class="mono">${esc(c.baseUrl)}</code>` +
              `</div>` +
              `<div class="conn-card-actions">` +
                `<button class="btn btn-secondary btn-sm" type="button" data-test-conn="${esc(c.id)}">Test</button>` +
                `<button class="btn btn-secondary btn-sm" type="button" data-edit-local="${esc(c.id)}">Edit</button>` +
                `<button class="btn btn-secondary btn-sm" type="button" data-del-conn="${esc(c.id)}">Delete</button>` +
              `</div>` +
            `</div>`,
        )
        .join('');
    }
  }

  renderServersSection();
        showToast(res.ok ? 'Server CLIs bootstrapped & probed' : `Bootstrap error: ${res.error || 'failed'}`);
      } catch (err) {
        showToast(err.message);
      } finally {
        bootSrv.disabled = false;
        bootSrv.textContent = 'Bootstrap CLIs';
      }
      return;
    }
    const copySrvAuth = e.target.closest('[data-copy-srv-auth]');
    if (copySrvAuth) {
      const srv = getServerById(copySrvAuth.dataset.copySrvAuth);
      const cmd = serverAuthorizeCmd(srv);
      if (cmd) {
        await navigator.clipboard.writeText(cmd).catch(() => {});
        appState.lastCreatedServerAuth = { id: srv.id, cmd };
        $('server-auth-cmd').textContent = cmd;
        $('server-auth-box').hidden = false;
        showToast('SSH authorized_keys command copied');
      }
      return;
    }
    const useSrv = e.target.closest('[data-use-server]');
    if (useSrv) {
      const id = useSrv.dataset.useServer;
      const srv = getServerById(id);
      if (appState.activeSession && threadKind(appState.activeSession) === 'session') {
        const { session } = await api(`/api/sessions/${appState.activeSession.id}`, { method: 'PATCH', json: { serverId: id } });
        appState.activeSession = session;
        renderTopbar();
        renderSidebar();
        switchView('chat', { keepActiveThread: true });
        showToast(`Active session routed to ${srv.label}`);
      } else {
        await createNewSession('session', { serverId: id, cwd: srv.defaultCwd || '/root', title: `${srv.label} Session` });
        showToast(`Launched new session on ${srv.label}`);
      }
      return;
    }
    const delSrv = e.target.closest('[data-del-server]');
    if (delSrv) {
      try {
        const res = await api(`/api/servers/${encodeURIComponent(delSrv.dataset.delServer)}`, { method: 'DELETE' });
        if (res.servers) appState.servers = res.servers;
        renderUserFooter();
        if (localList) {
    if (!localConns.length) {
      localList.innerHTML = `<div class="empty-inline">No local models connected yet. Click <strong>Scan local runtimes</strong> to auto-detect Ollama / LM Studio / vLLM, or click any preset above.</div>`;
    } else {
      localList.innerHTML = localConns
        .map(
          (c) =>
            `<div class="conn-card">` +
              `<div class="conn-card-top">` +
                `<div class="conn-card-title">` +
                  `<span>${esc(c.label)}</span>` +
                  `<span class="step-chip">${esc(c.localStatus?.label || c.runtime || 'Local')}</span>` +
                  connPill(c) +
                  localMetaHtml(c) +
                `</div>` +
                `<label class="switch">` +
                  `<input type="checkbox" data-toggle-conn="${esc(c.id)}" ${c.enabled ? 'checked' : ''} />` +
                  `<span class="switch-track"></span>` +
                  `<span>${c.enabled ? 'On' : 'Off'}</span>` +
                `</label>` +
              `</div>` +
              `<div class="conn-card-meta">` +
                `<code class="mono">${esc(c.model)}</code>` +
                `<span>·</span><span>Role: <b>${esc(c.role)}</b></span>` +
                `<span>·</span><code class="mono">${esc(c.baseUrl)}</code>` +
              `</div>` +
              `<div class="conn-card-actions">` +
                `<button class="btn btn-secondary btn-sm" type="button" data-test-conn="${esc(c.id)}">Test</button>` +
                `<button class="btn btn-secondary btn-sm" type="button" data-edit-local="${esc(c.id)}">Edit</button>` +
                `<button class="btn btn-secondary btn-sm" type="button" data-del-conn="${esc(c.id)}">Delete</button>` +
              `</div>` +
            `</div>`,
        )
        .join('');
    }
  }

  renderServersSection();
        showToast('Server removed');
      } catch (err) {
        showToast(err.message);
      }
      return;
    }
    const quickLocal = e.target.closest('[data-quick-add-local]');
    if (quickLocal) {
      const [idx, ...rest] = quickLocal.dataset.quickAddLocal.split('|');
      const model = rest.join('|');
      const rt = appState.localScan?.runtimes?.[Number(idx)];
      if (!rt) return;
      try {
        await api('/api/connections', {
          method: 'POST',
          json: {
            category: 'local',
            kind: 'openai_compat',
            provider: rt.provider,
            label: `${rt.label.replace(/ \(likely\)$/, '')} · ${model}`.slice(0, 64),
            baseUrl: rt.baseUrl,
            model,
            runtime: rt.runtime,
            runtimeVersion: rt.version || '',
            modelMeta: rt.modelMeta,
            role: /coder|code|deepseek/i.test(model) ? 'coding' : 'general',
            enabled: true,
          },
        });
        await refreshConnections();
        showToast(`Added local model "${model}" to Orchestrator`);
      } catch (err) {
        showToast(err.message);
      }
      return;
    }
    const editLocal = e.target.closest('[data-edit-local]');
    if (editLocal) {
      const c = appState.connections.find((x) => x.id === editLocal.dataset.editLocal);
      if (!c) return;
      $('local-edit-id').value = c.id;
      $('local-provider').value = c.provider || 'ollama';
      $('local-label').value = c.label;
      $('local-baseurl').value = c.baseUrl;
      $('local-model').value = c.model;
      $('local-role').value = c.role;
      $('local-apikey').value = '';
      if ($('local-tools')) $('local-tools').checked = Boolean(c.localTools);
      $('btn-save-local').textContent = 'Update local model';
      $('local-conn-form').hidden = false;
      $('local-label').focus();
      return;
    }
    const editBtn = e.target.closest('[data-edit-conn]');
    if (editBtn) {
      const c = appState.connections.find((x) => x.id === editBtn.dataset.editConn);
      if (!c) return;
      $('conn-edit-id').value = c.id;
      $('conn-label').value = c.label;
      $('conn-kind').value = c.kind;
      $('conn-baseurl').value = c.baseUrl;
      $('conn-model').value = c.model;
      $('conn-role').value = c.role;
      if ($('conn-private')) $('conn-private').checked = Boolean(c.privateNetwork);
      $('conn-apikey').value = '';
      $('conn-apikey').placeholder = c.apiKeyMasked ? `Keep existing (${c.apiKeyMasked})` : 'Paste new API key';
      $('btn-save-conn').textContent = 'Update provider';
      $('btn-cancel-conn').hidden = false;
      $('conn-label').focus();
      return;
    }
    const delBtn = e.target.closest('[data-del-conn]');
    if (delBtn) {
      await api(`/api/connections/${encodeURIComponent(delBtn.dataset.delConn)}`, { method: 'DELETE' });
      await refreshConnections();
      showToast('Provider deleted');
    }
  });

  // Orchestrator Form
  $('orch-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const strategy = document.querySelector('input[name="orch-strategy"]:checked')?.value || 'auto';
    const budgetProfile = $('orch-budget')?.value || 'eco';
    const skipPlannerOnSimple = Boolean($('orch-skip-planner')?.checked);
    const maxSteps = Number($('orch-max-steps')?.value || 4);
    const notifyTelegramLongJobs = Boolean($('orch-notify-tg')?.checked);
    const maxSessionTokens = Number($('orch-token-cap')?.value || 0);
    const maxDailyTokens = Number($('orch-daily-cap')?.value || 0);
    const historyTokenBudget = Number($('orch-history-budget')?.value || 0);
    const summaryConnId = $('orch-summary-conn')?.value || '';
    let prices;
    const pricesText = ($('orch-prices')?.value || '').trim();
    try {
      prices = pricesText ? JSON.parse(pricesText) : {};
      if (!prices || typeof prices !== 'object' || Array.isArray(prices)) throw new Error();
    } catch {
      showToast('Model prices must be a JSON object like {"model": {"in": 1, "out": 2}}');
      return;
    }
    const plannerId = $('orch-planner').value;
    const fb = $('orch-fallback').value;
    const workerIds = [...document.querySelectorAll('input[name="orch-worker"]:checked')].map((el) => el.value);
    const systemPrompt = $('orch-system').value.trim();
    try {
      const res = await api('/api/orchestrator', {
        method: 'PUT',
        json: {
          strategy,
          budgetProfile,
          skipPlannerOnSimple,
          maxSteps,
          notifyTelegramLongJobs,
          maxSessionTokens,
          maxDailyTokens,
          historyTokenBudget,
          summaryConnId,
          localApprovalMode: $('orch-local-approval')?.value || 'safe_auto',
          localMaxTokens: Number($('orch-local-max-tokens')?.value || 32768),
          localMaxSteps: Number($('orch-local-max-steps')?.value || 40),
          subscriptionAwareRouting: Boolean($('orch-sub-routing')?.checked),
          subagentsEnabled: Boolean($('orch-subagents-enabled')?.checked),
          prices,
          webSearch: $('orch-web-search')?.value || 'ask',
          ...(appState.user?.role === 'admin'
            ? {
                searxngUrl: ($('orch-searxng')?.value || '').trim(),
                localHosts: ($('orch-local-hosts')?.value || '').split(/[\n,]+/).map((h) => h.trim()).filter(Boolean),
              }
            : {}),
          plannerId,
          workerIds,
          pipelineIds: workerIds,
          fallbackIds: fb ? [fb] : [],
          systemPrompt,
        },
      });
      appState.orchestrator = res.orchestrator;
      showToast('Orchestrator settings saved');
    } catch (err) {
      showToast(err.message);
    }
  });

  $('btn-refresh-limits')?.addEventListener('click', async () => {
    showToast('Checking subscription limits...');
    await refreshLimits(true);
    renderOrchestratorView();
  });

  $('btn-context-compact')?.addEventListener('click', async () => {
    if (!appState.activeSession || appState.activeSession.running) return;
    try {
      showToast('Smart-compacting session context...');
      const res = await api(`/api/sessions/${appState.activeSession.id}/compact`, { method: 'POST' });
      appState.activeSession = res.session;
      renderTopbar();
      renderMessages(true);
      showToast('Session compacted cleanly');
    } catch (err) {
      showToast(err.message);
    }
  });

  $('btn-subagents')?.addEventListener('click', () => openSubagentsModal());

  async function uploadSkillFiles(files, scope) {
    let okCount = 0;
    for (const file of Array.from(files || [])) {
      const text = await file.text();
      await api('/api/skills/upload', { method: 'POST', json: { filename: file.name, content: text, scope } });
      okCount++;
    }
    if (okCount) {
      await refreshSkills();
      showToast(`Uploaded ${okCount} ${scope === 'local' ? 'local model' : 'shared'} skill${okCount === 1 ? '' : 's'}`);
    }
  }
  $('btn-upload-local-skill')?.addEventListener('click', () => $('skill-upload-local-input')?.click());
  $('btn-upload-global-skill')?.addEventListener('click', () => $('skill-upload-global-input')?.click());
  $('skill-upload-local-input')?.addEventListener('change', async (e) => {
    try { await uploadSkillFiles(e.target.files, 'local'); } catch (err) { showToast(err.message); } finally { e.target.value = ''; }
  });
  $('skill-upload-global-input')?.addEventListener('change', async (e) => {
    try { await uploadSkillFiles(e.target.files, 'all'); } catch (err) { showToast(err.message); } finally { e.target.value = ''; }
  });
  $('btn-new-local-skill')?.addEventListener('click', () => openSkillEditor(null, 'local'));
  $('btn-new-global-skill')?.addEventListener('click', () => openSkillEditor(null, 'all'));
  $('btn-cancel-skill')?.addEventListener('click', () => { if ($('skill-editor-form')) $('skill-editor-form').hidden = true; });
  $('skill-editor-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = $('skill-edit-id').value.trim();
    const bound = $('skill-model-bind')?.value || '';
    const payload = {
      name: $('skill-name').value.trim(),
      scope: $('skill-scope').value,
      description: $('skill-desc').value.trim(),
      triggers: $('skill-triggers').value,
      modelIds: bound ? [bound] : [],
      alwaysOn: Boolean($('skill-always-on').checked),
      content: $('skill-content').value,
    };
    try {
      const res = id
        ? await api(`/api/skills/${encodeURIComponent(id)}`, { method: 'PATCH', json: payload })
        : await api('/api/skills', { method: 'POST', json: payload });
      appState.skills = res.skills || appState.skills;
      $('skill-editor-form').hidden = true;
      renderSkillsView();
      showToast(id ? 'Skill updated' : 'Skill saved');
    } catch (err) {
      showToast(err.message);
    }
  });
  $('spanel-skills')?.addEventListener('click', async (e) => {
    const tog = e.target.closest('[data-toggle-skill]');
    if (tog) {
      const sk = appState.skills.find((x) => x.id === tog.dataset.toggleSkill);
      if (!sk) return;
      const res = await api(`/api/skills/${encodeURIComponent(sk.id)}`, { method: 'PATCH', json: { enabled: !sk.enabled } });
      appState.skills = res.skills || appState.skills;
      renderSkillsView();
      showToast(sk.enabled ? 'Skill disabled' : 'Skill enabled');
      return;
    }
    const ed = e.target.closest('[data-edit-skill]');
    if (ed) {
      const sk = appState.skills.find((x) => x.id === ed.dataset.editSkill);
      if (sk) openSkillEditor(sk, sk.scope);
      return;
    }
    const del = e.target.closest('[data-del-skill]');
    if (del) {
      const res = await api(`/api/skills/${encodeURIComponent(del.dataset.delSkill)}`, { method: 'DELETE' });
      appState.skills = res.skills || appState.skills;
      renderSkillsView();
      showToast('Skill deleted');
    }
  });
  document.addEventListener('click', async (e) => {
    const cancelSub = e.target.closest('[data-cancel-subagent]');
    if (!cancelSub) return;
    e.preventDefault();
    e.stopPropagation();
    await api(`/api/subagents/${encodeURIComponent(cancelSub.dataset.cancelSubagent)}/cancel`, { method: 'POST' }).catch(() => {});
    showToast('Stopping subagent...');
  });

  // Hosted mode: invite links and limits.
  $('hosted-invite-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const r = await api('/api/admin/invites', { method: 'POST', json: { note: $('hosted-invite-note').value.trim(), ttlHours: Number($('hosted-invite-ttl').value) || 72 } });
      $('hosted-invite-note').value = '';
      const link = `${location.origin}${r.path}`;
      await refreshAdmin();
      await navigator.clipboard?.writeText(link).catch(() => {});
      showToast('Invite link created and copied');
    } catch (err) {
      showToast(err.message);
    }
  });
  $('hosted-limits-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const limits = {};
    for (const input of $('hosted-limits-form').querySelectorAll('[data-hosted-limit]')) {
      limits[input.dataset.hostedLimit] = input.value.trim() === '' ? null : Number(input.value);
    }
    try {
      await api('/api/admin/hosted', { method: 'PUT', json: { limits } });
      await refreshAdmin();
      showToast('Limits saved');
    } catch (err) {
      showToast(err.message);
    }
  });

  // Admin View events (inside Settings -> Access)
  $('spanel-admin').addEventListener('click', async (e) => {
    const delUser = e.target.closest('[data-delete-user]');
    if (delUser) {
      if (!confirm(`Delete ${delUser.dataset.userName}? Their chats, usage, uploads and saved API keys are removed. This cannot be undone.`)) return;
      try {
        await api(`/api/admin/users/${encodeURIComponent(delUser.dataset.deleteUser)}`, { method: 'DELETE' });
        await refreshAdmin();
        showToast('Member deleted');
      } catch (err) {
        showToast(err.message);
      }
      return;
    }
    const copyBtn = e.target.closest('[data-copy-text]');
    if (copyBtn) {
      await navigator.clipboard.writeText(copyBtn.dataset.copyText).catch(() => {});
      showToast('Copied to clipboard');
      return;
    }
    const polBtn = e.target.closest('[data-policy]');
    if (polBtn) {
      await api('/api/admin/policy', { method: 'PUT', json: { policy: polBtn.dataset.policy } });
      await refreshAdmin();
      showToast(`Policy set to ${polBtn.dataset.policy}`);
      return;
    }
    if (e.target.closest('#btn-create-invite')) {
      const r = await api('/api/admin/invites', { method: 'POST', json: { maxUses: 5, ttlHours: 168 } });
      await refreshAdmin();
      await navigator.clipboard.writeText(r.botLink).catch(() => {});
      showToast(`Invite ${r.invite.code} created & link copied`);
      return;
    }
    const delInv = e.target.closest('[data-del-invite]');
    if (delInv) {
      await api(`/api/admin/invites/${encodeURIComponent(delInv.dataset.delInvite)}`, { method: 'DELETE' });
      await refreshAdmin();
      showToast('Invite revoked');
      return;
    }
    const statusBtn = e.target.closest('[data-user-status]');
    if (statusBtn) {
      const [uid, status] = statusBtn.dataset.userStatus.split(':');
      await api(`/api/admin/users/${encodeURIComponent(uid)}`, { method: 'PATCH', json: { status } });
      await refreshAdmin();
      showToast(`User ${status}`);
      return;
    }
    const shellBtn = e.target.closest('[data-user-shell]');
    if (shellBtn) {
      const [uid, flag] = shellBtn.dataset.userShell.split(':');
      await api(`/api/admin/users/${encodeURIComponent(uid)}`, { method: 'PATCH', json: { allowShell: flag === '1' } });
      await refreshAdmin();
      showToast(flag === '1' ? 'Shell enabled for user' : 'Shell disabled for user');
      return;
    }
    if (e.target.closest('#btn-try-sandbox')) {
      const r = await api('/api/admin/sandbox-token', { method: 'POST' });
      appState.adminSavedToken = appState.token;
      appState.token = r.token;
      localStorage.setItem('virelia_token', r.token);
      await bootAuthorizedSession();
      showToast('Viewing as a brand-new user (isolated sandbox)');
    }
  });

  // Composer
  $('btn-shell-toggle').addEventListener('click', () => {
    appState.shellMode = !appState.shellMode;
    $('btn-shell-toggle').classList.toggle('is-active', appState.shellMode);
    $('prompt-input').placeholder = appState.shellMode
      ? 'Run a bash command on the selected machine (destructive commands require approval)...'
      : 'Ask your connected agents or orchestrator...';
    $('prompt-input').focus();
  });

  $('btn-attach').addEventListener('click', () => $('file-input').click());
  $('file-input').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    showToast(`Uploading ${file.name}...`);
    try {
      const res = await fetch('/api/upload', {
        method: 'POST',
        headers: { Authorization: `Bearer ${appState.token}`, 'X-Filename': file.name },
        body: file,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Upload failed');
      appState.attachments.push(data);
      renderAttachments();
      showToast(`Attached ${file.name}`);
    } catch (err) {
      showToast(err.message);
    }
  });

  $('attachments-bar').addEventListener('click', (e) => {
    const rm = e.target.closest('[data-rm-attach]');
    if (rm) {
      appState.attachments.splice(Number(rm.dataset.rmAttach), 1);
      renderAttachments();
    }
  });

  $('btn-voice').addEventListener('click', toggleVoiceRecording);
  $('btn-send').addEventListener('click', sendPrompt);

  // Claude Desktop Extended Thinking & Web Search Popovers
  const THINKING_OPTS = [
    { id: 'auto', label: 'Auto', short: 'Thinking: Auto', sub: 'Adapts reasoning depth to your prompt' },
    { id: 'none', label: 'Off', short: 'Thinking: Off', sub: 'Fastest direct replies, no thinking block' },
    { id: 'low', label: 'Low', short: 'Thinking: Low', sub: 'Brief reasoning check before answering' },
    { id: 'medium', label: 'Medium', short: 'Thinking: Medium', sub: 'Balanced multi-step analysis' },
    { id: 'high', label: 'High', short: 'Thinking: High', sub: 'Deep reasoning for hard math & code' },
    { id: 'xhigh', label: 'XHigh', short: 'Thinking: XHigh', sub: 'Extra-high reasoning depth' },
    { id: 'max', label: 'Max', short: 'Thinking: Max', sub: 'Maximum reasoning budget' },
  ];
  function getThinkingOptsForActiveModel() {
    const s = appState.activeSession;
    const mode = s?.mode || 'auto';
    if (mode === 'auto') return THINKING_OPTS.filter((o) => ['auto', 'none', 'low', 'medium', 'high'].includes(o.id));
    const conn = appState.connections.find((c) => c.id === mode);
    if (!conn || isLocalConn(conn)) return THINKING_OPTS.filter((o) => ['auto', 'none', 'low', 'medium', 'high'].includes(o.id));
    const cached = (window.__vireliaSubModels || {})[conn.id] || [];
    const chosenId = s?.modelOverrides?.[conn.id] || conn.model || '';
    const found = cached.find((m) => m.id === chosenId) || cached[0];
    if (found && Array.isArray(found.efforts) && found.efforts.length) {
      return THINKING_OPTS.filter((o) => o.id === 'auto' || found.efforts.includes(o.id));
    }
    return THINKING_OPTS.filter((o) => ['auto', 'low', 'medium', 'high'].includes(o.id));
  }
  const WEB_OPTS = [
    { id: 'auto', label: 'Auto', short: 'Web: Auto', sub: 'Searches automatically when live info helps' },
    { id: 'on', label: 'Always on', short: 'Web: On', sub: 'Searches the web on every local message' },
    { id: 'off', label: 'Off', short: 'Web: Off', sub: '100% private offline local inference' },
  ];
  let thinkingPref = localStorage.getItem('virelia_thinking') || 'auto';
  if (!THINKING_OPTS.some((o) => o.id === thinkingPref)) thinkingPref = 'auto';
  let webPref = localStorage.getItem('virelia_web_search') || 'auto';
  if (!WEB_OPTS.some((o) => o.id === webPref)) webPref = 'auto';

  function closeComposerPopovers() {
    for (const [popId, btnId] of [
      ['model-popover', 'btn-mode'],
      ['thinking-popover', 'btn-thinking'],
      ['web-popover', 'btn-web'],
    ]) {
      const p = $(popId), b = $(btnId);
      if (p) p.hidden = true;
      if (b) b.setAttribute('aria-expanded', 'false');
    }
  }
  function positionPopover(pop, anchor) {
    const r = anchor.getBoundingClientRect();
    const w = Math.min(pop.offsetWidth || 300, window.innerWidth - 24);
    let left = anchor === $('btn-mode') ? r.right - w : r.left;
    if (left + w > window.innerWidth - 12) left = window.innerWidth - w - 12;
    if (left < 12) left = 12;

    const spaceAbove = r.top - 20;
    const spaceBelow = window.innerHeight - r.bottom - 20;
    const isWelcome = Boolean($('view-chat')?.classList.contains('is-empty') && window.innerWidth > 640);
    const openBelow = isWelcome ? spaceBelow >= 160 : (spaceBelow >= spaceAbove && spaceBelow >= 180);
    const availH = Math.max(180, openBelow ? spaceBelow : spaceAbove);
    pop.style.maxHeight = `${Math.min(520, availH)}px`;
    pop.style.overflowY = 'auto';
    const h = Math.min(pop.scrollHeight || 240, availH);
    const top = openBelow ? r.bottom + 8 : Math.max(12, r.top - h - 8);
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;
  }
  window.toggleModelPopover = function toggleModelPopover(anchor) {
    const pop = $('model-popover');
    const list = $('model-popover-list');
    if (!pop || !list) return openModePicker('active');
    const wasOpen = !pop.hidden;
    closeComposerPopovers();
    if (wasOpen) return;
    const cur = appState.activeSession?.mode || 'auto';
    const overrides = appState.activeSession?.modelOverrides || {};
    const popSrv = getServerById(appState.activeSession?.serverId || currentServerId());
    const available = appState.connections.filter((c) => isConnAvailableOnServer(c, popSrv));
    const workers = appState.orchestrator?.workerIds || [];
    const modelCache = (window.__vireliaSubModels ||= {});

    const providerThemeForConn = (c) => {
      const s = `${c.provider || ''} ${c.cliAgent || ''} ${c.label || ''} ${c.model || ''}`.toLowerCase();
      if (s.includes('claude') || s.includes('anthropic')) return 'claude';
      if (s.includes('codex') || s.includes('openai')) return 'openai';
      if (s.includes('grok') || s.includes('xai')) return 'grok';
      if (s.includes('antigravity') || s.includes('gemini')) return 'gemini';
      if (s.includes('deepseek')) return 'deepseek';
      if (s.includes('qwen')) return 'qwen';
      if (s.includes('inkling')) return 'inkling';
      return 'default';
    };

    const subConns = available.filter((c) => isSubscriptionConn(c) || (!isLocalConn(c) && c.kind !== 'cli'));
    const groups = [
      {
        title: 'Orchestrator',
        items: [{
          id: 'auto',
          theme: 'default',
          label: 'Virelia · Auto',
          badge: 'Smart',
          sub: available.filter((c) => workers.includes(c.id)).map((c) => c.label.replace(' (Subscription)', '')).join(' · ') || 'Routes to best enabled model',
        }],
      },
      {
        title: appState.remote ? 'Local models' : 'Local Models · RTX 4050',
        items: available.filter((c) => isLocalConn(c)).map((c) => ({
          id: c.id,
          theme: providerThemeForConn(c),
          label: c.label,
          badge: appState.remote ? 'Local' : c.model?.startsWith('deepseek') ? '1M ctx' : '500K ctx',
          sub: appState.remote ? c.model : c.model?.startsWith('deepseek') ? '749B MoE + Engram · Uncensored' : c.model?.startsWith('qwen') ? '35B MoE + MTP · Coding & math' : '26.4B · Fastest local chat',
        })),
      },
      {
        title: 'Connected Subscriptions & APIs',
        items: subConns.map((c) => ({
          id: c.id,
          conn: c,
          theme: providerThemeForConn(c),
          label: c.label.replace(' (Subscription)', ''),
          badge: c.category === 'api' ? 'API' : 'Sub',
          sub: overrides[c.id] || c.model || 'Default subscription model',
          hasModelPicker: !appState.remote,
        })),
      },
    ];
    let html = '';
    for (const g of groups) {
      if (!g.items.length) continue;
      html += `<div class="claude-pop-group">${esc(g.title)}</div>`;
      for (const item of g.items) {
        const active = item.id === cur;
        const cached = modelCache[item.id] || [];
        const selectedModel = overrides[item.id] || item.conn?.model || '';
        const optionsList = cached.length
          ? cached
          : selectedModel && selectedModel !== 'CLI default'
            ? [{ id: selectedModel, label: selectedModel }]
            : [];
        const pickerHtml = item.hasModelPicker
          ? `<div class="claude-sub-picker">` +
              `<select class="claude-model-select" data-sub-model="${esc(item.id)}" aria-label="Model for ${esc(item.label)}">` +
                `<option value="">Auto (subscription default)</option>` +
                optionsList.map((m) => `<option value="${esc(m.id)}"${m.id === selectedModel ? ' selected' : ''}>${esc(m.label || m.id)}</option>`).join('') +
              `</select>` +
            `</div>`
          : '';
        html +=
          `<div class="claude-pop-card${active ? ' active' : ''}" data-provider-theme="${item.theme}">` +
            `<button class="claude-pop-item${active ? ' active' : ''}" type="button" role="option" aria-selected="${active}" data-quick-mode="${esc(item.id)}">` +
              `<div class="claude-pop-main"><div class="claude-pop-title"><span class="provider-dot-sm"></span>${esc(item.label)}<span class="claude-pop-badge">${esc(item.badge)}</span></div><div class="claude-pop-sub">${esc(item.sub)}</div></div>` +
              `<span class="claude-pop-check">${active ? '✓' : ''}</span>` +
            `</button>` +
            pickerHtml +
          `</div>`;
      }
    }
    if (appState.remote) {
      const off = appState.connections.filter((c) => c.reason);
      if (off.length) html += `<div class="claude-pop-group">Not available here</div>${off.map((c) => `<div class="claude-pop-off"><div class="claude-pop-title">${esc(c.label)}</div><div class="claude-pop-sub">${esc(c.reason)}</div></div>`).join('')}`;
    } else html += `<div class="claude-pop-foot"><button class="claude-pop-item" type="button" id="pop-manage-conns"><div><div class="claude-pop-title">Manage connections &amp; API keys…</div><div class="claude-pop-sub">Configure local models, subscriptions, and Write/Read-Only</div></div></button></div>`;
    list.innerHTML = html;

    list.querySelectorAll('[data-quick-mode]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const mode = btn.dataset.quickMode;
        closeComposerPopovers();
        if (!appState.activeSession) return;
        await api(`/api/sessions/${appState.activeSession.id}`, { method: 'PATCH', json: { mode } });
        appState.activeSession.mode = mode;
        renderTopbar();
        renderMessages(false);
        showToast(`Switched to ${btn.querySelector('.claude-pop-title')?.textContent?.trim() || mode}`);
      });
    });

    list.querySelectorAll('[data-sub-model]').forEach((sel) => {
      sel.addEventListener('click', (e) => e.stopPropagation());
      sel.addEventListener('change', async (e) => {
        e.stopPropagation();
        const connId = sel.dataset.subModel;
        const modelOverride = sel.value;
        if (!appState.activeSession) return;
        await api(`/api/sessions/${appState.activeSession.id}`, {
          method: 'PATCH',
          json: { mode: connId, connectionId: connId, modelOverride },
        });
        appState.activeSession.mode = connId;
        appState.activeSession.modelOverrides = {
          ...(appState.activeSession.modelOverrides || {}),
          ...(modelOverride ? { [connId]: modelOverride } : {}),
        };
        if (!modelOverride) delete appState.activeSession.modelOverrides[connId];
        const cardSub = sel.closest('.claude-pop-card')?.querySelector('.claude-pop-sub');
        if (cardSub) cardSub.textContent = modelOverride || 'Default subscription model';
        renderTopbar();
        showToast(modelOverride ? `Model set to ${modelOverride}` : 'Using subscription default model');
      });
    });

    // Live-fetch available models per connected subscription/API key in background
    for (const c of appState.remote ? [] : subConns) {
      if (modelCache[c.id]) continue;
      api('/api/models/discover', {
        method: 'POST',
        json: { connectionId: c.id, provider: c.provider, cliAgent: c.cliAgent || '' },
      }).then((res) => {
        if (!res?.ok || !Array.isArray(res.models) || !res.models.length) return;
        modelCache[c.id] = res.models;
        const sel = list.querySelector(`[data-sub-model="${CSS.escape(c.id)}"]`);
        if (!sel) return;
        const chosen = appState.activeSession?.modelOverrides?.[c.id] || c.model || '';
        sel.innerHTML =
          `<option value="">Auto (subscription default)</option>` +
          res.models.map((m) => `<option value="${esc(m.id)}"${m.id === chosen ? ' selected' : ''}>${esc(m.label || m.id)}</option>`).join('');
      }).catch(() => {});
    }

    $('pop-manage-conns')?.addEventListener('click', () => {
      closeComposerPopovers();
      openModePicker('active');
    });
    pop.hidden = false;
    anchor.setAttribute('aria-expanded', 'true');
    positionPopover(pop, anchor);
    requestAnimationFrame(() => {
      const act = list.querySelector('.claude-pop-card.active');
      if (act) act.scrollIntoView({ block: 'nearest' });
      else list.scrollTop = 0;
    });
  };

  // Collapsible Claude Desktop Sidebar
  function setSidebarCollapsed(collapsed) {
    $('sidebar')?.classList.toggle('is-collapsed', collapsed);
    if ($('btn-expand-sidebar')) $('btn-expand-sidebar').hidden = !collapsed;
    localStorage.setItem('virelia_sidebar_collapsed', collapsed ? '1' : '0');
  }
  $('btn-collapse-sidebar')?.addEventListener('click', () => {
    if (window.innerWidth <= 920 || $('sidebar')?.classList.contains('is-open')) {
      closeDrawer();
      return;
    }
    setSidebarCollapsed(true);
  });
  $('btn-expand-sidebar')?.addEventListener('click', () => setSidebarCollapsed(false));
  if (localStorage.getItem('virelia_sidebar_collapsed') === '1' && window.innerWidth > 840) {
    setSidebarCollapsed(true);
  }

  // Starter Prompt Cards
  $('welcome-starters')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-starter]');
    if (!btn) return;
    const inp = $('prompt-input');
    inp.value = btn.dataset.starter;
    autoResizeTextarea();
    sendPrompt();
  });

  // Claude Desktop Artifacts & Live Preview Side Panel
  let sessionArtifacts = [];
  let activeArtifactIdx = 0;
  let artifactViewMode = 'code';
  let artifactPreviewHtml = '';
  const EXT_MAP = { html: 'html', htm: 'html', svg: 'svg', js: 'js', javascript: 'js', ts: 'ts', py: 'py', python: 'py', css: 'css', json: 'json', md: 'md', markdown: 'md', bash: 'sh', sh: 'sh', rs: 'rs', sql: 'sql' };

  function renderArtifactPane() {
    const pane = $('artifact-pane');
    if (!pane || pane.hidden) return;
    const tabsEl = $('artifact-tabs');
    const emptyEl = $('artifact-empty');
    const codeWrap = $('artifact-code-wrap');
    const frame = $('artifact-frame');
    const seg = $('artifact-view-seg');
    const prevBtn = $('art-preview-btn');
    const codeBtn = $('art-code-btn');
    if (!sessionArtifacts.length) {
      tabsEl.hidden = true;
      emptyEl.hidden = false;
      codeWrap.hidden = true;
      frame.hidden = true;
      seg.hidden = true;
      if ($('art-copy-btn')) $('art-copy-btn').disabled = true;
      if ($('art-dl-btn')) $('art-dl-btn').disabled = true;
      $('artifact-label').textContent = 'Artifacts';
      return;
    }
    if ($('art-copy-btn')) $('art-copy-btn').disabled = false;
    if ($('art-dl-btn')) $('art-dl-btn').disabled = false;
    if (activeArtifactIdx >= sessionArtifacts.length) activeArtifactIdx = sessionArtifacts.length - 1;
    const art = sessionArtifacts[activeArtifactIdx];
    $('artifact-label').textContent = art.title;
    tabsEl.hidden = sessionArtifacts.length <= 1;
    tabsEl.innerHTML = sessionArtifacts
      .map((a, idx) => `<button class="artifact-tab${idx === activeArtifactIdx ? ' is-active' : ''}" type="button" data-art-idx="${idx}">${esc(a.title)}</button>`)
      .join('');
    emptyEl.hidden = true;
    const canPreview = ['html', 'htm', 'svg'].includes(art.lang);
    seg.hidden = false;
    prevBtn.hidden = !canPreview;
    if (!canPreview && artifactViewMode === 'preview') artifactViewMode = 'code';
    prevBtn.classList.toggle('is-active', artifactViewMode === 'preview');
    codeBtn.classList.toggle('is-active', artifactViewMode === 'code');
    if (artifactViewMode === 'preview' && canPreview) {
      codeWrap.hidden = true;
      frame.hidden = false;
      showArtifactPreview(frame, art.lang === 'svg'
        ? `<!doctype html><html><body style="margin:0;display:grid;place-items:center;min-height:100vh;background:#110d19">${art.code}</body></html>`
        : art.code);
    } else {
      frame.hidden = true;
      codeWrap.hidden = false;
      const lines = art.code.split('\n');
      $('artifact-gutter').textContent = lines.map((_, i) => i + 1).join('\n');
      $('artifact-code').innerHTML = highlightCode(art.code, art.lang);
    }
  }

  // The preview runs in /artifact-frame.html inside a sandboxed iframe
  // (allow-scripts only, so an opaque origin). It has its own CSP that lets
  // artifact HTML run inline scripts, which the app's strict CSP would block
  // in a srcdoc frame. The HTML is handed over by postMessage once the frame
  // says it is ready.
  window.addEventListener('message', (e) => {
    const frame = $('artifact-frame');
    if (!frame || e.source !== frame.contentWindow || e.data?.type !== 'virelia-artifact-ready') return;
    frame.contentWindow.postMessage({ type: 'virelia-artifact', html: artifactPreviewHtml }, '*');
  });
  function showArtifactPreview(frame, html) {
    artifactPreviewHtml = html;
    frame.removeAttribute('srcdoc');
    frame.src = `/artifact-frame.html?r=${Date.now()}`;
  }

  window.refreshArtifactsFromSession = function refreshArtifactsFromSession() {
    const s = appState.activeSession;
    const found = [];
    const rx = /```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g;
    for (const m of s?.messages || []) {
      if (m.role !== 'assistant') continue;
      const txt = m.text || (m.blocks || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n\n');
      let match;
      while ((match = rx.exec(txt)) !== null) {
        const lang = (match[1] || 'text').trim().toLowerCase();
        const code = match[2].replace(/\n$/, '');
        if (!code.trim()) continue;
        const ext = EXT_MAP[lang] || 'txt';
        found.push({ title: `artifact-${found.length + 1}.${ext}`, lang, code });
      }
    }
    sessionArtifacts = found;
    renderArtifactPane();
  };

  $('btn-artifacts')?.addEventListener('click', () => {
    const pane = $('artifact-pane');
    if (!pane) return;
    pane.hidden = !pane.hidden;
    if (!pane.hidden) refreshArtifactsFromSession();
  });
  $('art-close-btn')?.addEventListener('click', () => { if ($('artifact-pane')) $('artifact-pane').hidden = true; });
  $('art-preview-btn')?.addEventListener('click', () => { artifactViewMode = 'preview'; renderArtifactPane(); });
  $('art-code-btn')?.addEventListener('click', () => { artifactViewMode = 'code'; renderArtifactPane(); });
  $('artifact-tabs')?.addEventListener('click', (e) => {
    const b = e.target.closest('[data-art-idx]');
    if (!b) return;
    activeArtifactIdx = Number(b.dataset.artIdx);
    renderArtifactPane();
  });
  $('art-copy-btn')?.addEventListener('click', async () => {
    const art = sessionArtifacts[activeArtifactIdx];
    if (!art) return;
    await navigator.clipboard.writeText(art.code);
    showToast(`Copied ${art.title}`);
  });
  $('art-dl-btn')?.addEventListener('click', () => {
    const art = sessionArtifacts[activeArtifactIdx];
    if (!art) return;
    const blob = new Blob([art.code], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = art.title;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });
  $('messages-inner')?.addEventListener('click', (e) => {
    const openBtn = e.target.closest('[data-open-artifact]');
    if (!openBtn) return;
    const card = openBtn.closest('.code-card');
    const rawCode = card?.querySelector('code')?.textContent || '';
    refreshArtifactsFromSession();
    const matchIdx = sessionArtifacts.findIndex((a) => a.code === rawCode);
    if (matchIdx >= 0) activeArtifactIdx = matchIdx;
    const lang = (openBtn.dataset.openArtifact || '').toLowerCase();
    artifactViewMode = ['html', 'htm', 'svg'].includes(lang) ? 'preview' : 'code';
    if ($('artifact-pane')) $('artifact-pane').hidden = false;
    renderArtifactPane();
  });
  function syncThinkingWebPills() {
    const tCur = THINKING_OPTS.find((o) => o.id === thinkingPref) || THINKING_OPTS[0];
    const wCur = WEB_OPTS.find((o) => o.id === webPref) || WEB_OPTS[0];
    if ($('thinking-label')) $('thinking-label').textContent = tCur.short;
    if ($('btn-thinking')) $('btn-thinking').classList.toggle('is-active', thinkingPref !== 'none');
    if ($('web-label')) $('web-label').textContent = wCur.short;
    if ($('btn-web')) $('btn-web').classList.toggle('is-active', webPref !== 'off');
  }
  function openMenuPopover(popId, listId, btnId, opts, current, onPick) {
    const pop = $(popId), list = $(listId), btn = $(btnId);
    if (!pop || !list || !btn) return;
    const wasOpen = !pop.hidden;
    closeComposerPopovers();
    if (wasOpen) return;
    list.innerHTML = opts
      .map((o) => `<button class="claude-pop-item${o.id === current ? ' active' : ''}" type="button" role="option" aria-selected="${o.id === current}" data-opt="${esc(o.id)}"><div><div class="claude-pop-title">${esc(o.label)}</div><div class="claude-pop-sub">${esc(o.sub)}</div></div><span class="claude-pop-check">${o.id === current ? '✓' : ''}</span></button>`)
      .join('');
    list.querySelectorAll('[data-opt]').forEach((el) => {
      el.addEventListener('click', () => {
        onPick(el.dataset.opt);
        closeComposerPopovers();
      });
    });
    pop.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
    positionPopover(pop, btn);
  }
  $('btn-thinking')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const opts = getThinkingOptsForActiveModel();
    const selected = opts.some((o) => o.id === thinkingPref) ? thinkingPref : 'auto';
    openMenuPopover('thinking-popover', 'thinking-popover-list', 'btn-thinking', opts, selected, (val) => {
      thinkingPref = val;
      localStorage.setItem('virelia_thinking', val);
      syncThinkingWebPills();
    });
  });
  $('btn-web')?.addEventListener('click', (e) => {
    e.stopPropagation();
    openMenuPopover('web-popover', 'web-popover-list', 'btn-web', WEB_OPTS, webPref, (val) => {
      webPref = val;
      localStorage.setItem('virelia_web_search', val);
      syncThinkingWebPills();
    });
  });
  document.addEventListener('click', (e) => {
    const inside = ['model-popover', 'thinking-popover', 'web-popover', 'btn-mode', 'btn-thinking', 'btn-web'].some((id) => $(id)?.contains(e.target));
    if (!inside) closeComposerPopovers();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeComposerPopovers();
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'o') {
      e.preventDefault();
      createNewSession('chat');
    }
  });
  syncThinkingWebPills();
  $('prompt-input').addEventListener('input', autoResizeTextarea);
  $('prompt-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && window.innerWidth > 840) {
      e.preventDefault();
      sendPrompt();
    }
  });

  // Schedules & Approvals (inside Settings -> Schedules)
  $('schedule-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const minutes = Number($('sched-minutes').value);
    const task = $('sched-task').value.trim();
    if (!task) return;
    try {
      await api('/api/schedules', { method: 'POST', json: { minutes, task } });
      $('sched-task').value = '';
      await refreshSchedulesAndApprovals();
      showToast('Schedule added');
    } catch (err) {
      showToast(err.message);
    }
  });
  $('schedules-list').addEventListener('click', async (e) => {
    const del = e.target.closest('[data-del-sched]');
    if (del) {
      await api(`/api/schedules/${encodeURIComponent(del.dataset.delSched)}`, { method: 'DELETE' });
      await refreshSchedulesAndApprovals();
      showToast('Schedule removed');
    }
  });
  $('approvals-list').addEventListener('click', async (e) => {
    const approveBtn = e.target.closest('[data-approve]');
    const rejectBtn = e.target.closest('[data-reject]');
    if (!approveBtn && !rejectBtn) return;
    const btn = approveBtn || rejectBtn;
    await resolveApproval(approveBtn ? approveBtn.dataset.approve : rejectBtn.dataset.reject, Boolean(approveBtn), btn.closest('.list-card') || document);
    await refreshSchedulesAndApprovals().catch(() => {});
  });
}

if (tg) {
  tg.ready();
  tg.expand();
}

// Native frameless Desktop App bridge (GTK3 + WebKit2)
(function initDesktopWindowBridge() {
  const handler = window.webkit?.messageHandlers?.vireliaWin;
  if (!handler) return;
  document.documentElement.classList.add('is-desktop-app');
  const post = (msg) => {
    try { handler.postMessage(msg); } catch { /* ignore */ }
  };
  $('btn-win-min')?.addEventListener('click', (e) => { e.stopPropagation(); post({ action: 'minimize' }); });
  $('btn-win-max')?.addEventListener('click', (e) => { e.stopPropagation(); post({ action: 'maximize' }); });
  $('btn-win-close')?.addEventListener('click', (e) => { e.stopPropagation(); post({ action: 'close' }); });

  let lastDrag = false;
  const setDrag = (val) => {
    if (val === lastDrag) return;
    lastDrag = val;
    post({ action: 'drag_zone', value: val });
  };
  document.addEventListener('pointermove', (e) => {
    const el = e.target instanceof Element ? e.target : null;
    if (!el) return setDrag(false);
    const inHeader = Boolean(el.closest('.topbar, .sidebar-head'));
    const onControl = Boolean(el.closest('button, input, a, select, textarea, [role="button"], .topbar-capsule, .win-controls, .dir-chip'));
    setDrag(inHeader && !onControl);
  }, { passive: true });
  document.addEventListener('pointerleave', () => setDrag(false));
})();

// Custom Virelia Select: replaces ugly native OS / Ubuntu-orange <select> popups everywhere
(function initCustomSelects() {
  let openMenu = null;
  let openBtn = null;
  let openSelect = null;

  const CHEV_SVG =
    '<svg class="v-select-chev" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6l4 4 4-4"/></svg>';
  const CHECK_SVG =
    '<svg class="v-select-check" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7"/></svg>';

  function closeMenu() {
    if (openMenu) {
      openMenu.remove();
      openMenu = null;
    }
    if (openBtn) {
      openBtn.classList.remove('is-open');
      openBtn.setAttribute('aria-expanded', 'false');
      openBtn = null;
    }
    openSelect = null;
  }

  function syncButton(sel) {
    const btn = sel._vSelectBtn;
    if (!btn) return;
    const labelEl = btn.querySelector('.v-select-label');
    const opt = sel.selectedOptions?.[0] || sel.options?.[sel.selectedIndex] || sel.options?.[0];
    if (labelEl) labelEl.textContent = opt ? opt.textContent.trim() : 'Select…';
    btn.disabled = Boolean(sel.disabled);
  }

  function positionMenu(menu, btn) {
    const r = btn.getBoundingClientRect();
    const width = Math.max(r.width, 180);
    menu.style.width = `${Math.min(width, window.innerWidth - 16)}px`;
    const menuH = Math.min(menu.scrollHeight || 220, 280);
    const spaceBelow = window.innerHeight - r.bottom - 10;
    const spaceAbove = r.top - 10;
    const flip = spaceBelow < Math.min(menuH, 160) && spaceAbove > spaceBelow;
    const left = Math.max(8, Math.min(r.left, window.innerWidth - Math.min(width, window.innerWidth - 16) - 8));
    menu.style.left = `${left}px`;
    if (flip) {
      menu.style.top = 'auto';
      menu.style.bottom = `${Math.max(8, window.innerHeight - r.top + 6)}px`;
      menu.style.maxHeight = `${Math.max(120, Math.min(280, spaceAbove))}px`;
    } else {
      menu.style.bottom = 'auto';
      menu.style.top = `${Math.max(8, r.bottom + 6)}px`;
      menu.style.maxHeight = `${Math.max(120, Math.min(280, spaceBelow))}px`;
    }
  }

  function openFor(sel, btn) {
    if (openSelect === sel) {
      closeMenu();
      return;
    }
    closeMenu();
    const isCompact = sel.classList.contains('claude-model-select');
    const menu = document.createElement('div');
    menu.className = 'v-select-menu';
    menu.setAttribute('role', 'listbox');
    const opts = Array.from(sel.options || []);
    let focusedIdx = Math.max(0, sel.selectedIndex);

    const optButtons = opts.map((opt, idx) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `v-select-opt${isCompact ? ' is-compact' : ''}${opt.selected ? ' is-selected' : ''}`;
      b.setAttribute('role', 'option');
      b.setAttribute('aria-selected', opt.selected ? 'true' : 'false');
      b.disabled = Boolean(opt.disabled);
      b.innerHTML = `<span class="v-select-label">${esc(opt.textContent.trim())}</span>${opt.selected ? CHECK_SVG : ''}`;
      b.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (sel.value !== opt.value) {
          sel.value = opt.value;
          sel.dispatchEvent(new Event('change', { bubbles: true }));
        }
        syncButton(sel);
        closeMenu();
        btn.focus();
      });
      b.addEventListener('mouseenter', () => {
        focusedIdx = idx;
        optButtons.forEach((el, j) => el.classList.toggle('is-focused', j === idx));
      });
      menu.appendChild(b);
      return b;
    });

    const onKey = (e) => {
      if (openMenu !== menu) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeMenu();
        btn.focus();
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const dir = e.key === 'ArrowDown' ? 1 : -1;
        focusedIdx = (focusedIdx + dir + optButtons.length) % Math.max(1, optButtons.length);
        optButtons.forEach((el, j) => el.classList.toggle('is-focused', j === focusedIdx));
        optButtons[focusedIdx]?.scrollIntoView({ block: 'nearest' });
      } else if (e.key === 'Enter' && optButtons[focusedIdx]) {
        e.preventDefault();
        optButtons[focusedIdx].click();
      }
    };
    menu._onKey = onKey;
    document.body.appendChild(menu);
    positionMenu(menu, btn);
    optButtons[focusedIdx]?.scrollIntoView({ block: 'nearest' });
    btn.classList.add('is-open');
    btn.setAttribute('aria-expanded', 'true');
    openMenu = menu;
    openBtn = btn;
    openSelect = sel;
  }

  function enhanceSelect(sel) {
    if (!(sel instanceof HTMLSelectElement) || sel._vSelectBtn) return;
    const isCompact = sel.classList.contains('claude-model-select');
    const wrap = document.createElement('div');
    wrap.className = 'v-select-wrap';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `v-select-btn${isCompact ? ' is-compact' : ''}`;
    btn.setAttribute('aria-haspopup', 'listbox');
    btn.setAttribute('aria-expanded', 'false');
    if (sel.getAttribute('aria-label')) btn.setAttribute('aria-label', sel.getAttribute('aria-label'));
    btn.innerHTML = `<span class="v-select-label"></span>${CHEV_SVG}`;

    sel.parentNode?.insertBefore(wrap, sel);
    wrap.appendChild(sel);
    wrap.appendChild(btn);
    sel.classList.add('v-select-native');
    sel.tabIndex = -1;
    sel._vSelectBtn = btn;

    // Keep button label synced even when app.js sets `sel.value = ...` directly
    const proto = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
    if (proto?.get && proto?.set && !sel._vPatchedValue) {
      sel._vPatchedValue = true;
      Object.defineProperty(sel, 'value', {
        get() { return proto.get.call(this); },
        set(v) {
          proto.set.call(this, v);
          syncButton(this);
        },
      });
    }

    sel.addEventListener('change', () => syncButton(sel));
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openFor(sel, btn);
    });
    btn.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        e.stopPropagation();
        if (!openMenu || openSelect !== sel) openFor(sel, btn);
      }
    });

    new MutationObserver(() => syncButton(sel)).observe(sel, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['disabled', 'selected'],
    });
    syncButton(sel);
  }

  function scan(root = document) {
    root.querySelectorAll?.('select').forEach(enhanceSelect);
  }

  document.addEventListener('click', (e) => {
    if (!openMenu) return;
    if (openMenu.contains(e.target) || openBtn?.contains(e.target)) return;
    closeMenu();
  }, true);
  document.addEventListener('keydown', (e) => {
    if (openMenu?._onKey) openMenu._onKey(e);
  }, true);
  window.addEventListener('resize', () => {
    if (openMenu && openBtn) positionMenu(openMenu, openBtn);
  });
  window.addEventListener('scroll', (e) => {
    if (openMenu && !openMenu.contains(e.target)) closeMenu();
  }, true);

  new MutationObserver((muts) => {
    for (const m of muts) {
      for (const node of m.addedNodes) {
        if (node instanceof Element) {
          if (node.tagName === 'SELECT') enhanceSelect(node);
          else scan(node);
        }
      }
    }
  }).observe(document.documentElement, { childList: true, subtree: true });

  scan(document);
})();

const remoteUi = createRemoteUi({
  api, appState, $, node, button, showToast, relTime, openPicker, switchView, refreshConnections, refreshSessions, selectSession, createNewSession, renderCodeView,
  boot: bootAuthorizedSession,
  sessionEnded: handleSessionEnded,
  onServerEvent: (name, data) => Object.hasOwn(SERVER_EVENTS, name) && SERVER_EVENTS[name]({ data: JSON.stringify(data) }),
  disconnect() {
    clearTimeout(sseRetryTimer);
    clearInterval(updateTimer);
    appState.eventSource?.close();
    appState.eventSource = null;
    if ($('update-banner')) $('update-banner').hidden = true;
  },
});

const savedTheme = localStorage.getItem('agent_hub_theme') || 'dark';
applyTheme(savedTheme);
bindEvents();
authenticateAndBoot();
