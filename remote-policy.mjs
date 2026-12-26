// Remote control: what a paired device may do, decided at the computer.
//
// Every request a controller sends names a method, a path and a JSON body. It
// runs only if ROUTES has an entry for that exact method and path pattern,
// open to the controller's level, and the body holds only the listed fields.
// Everything else is refused before any handler sees it. The handlers call
// the app's own functions (`ops`, from webapp-server.mjs) and return
// projections made here, never raw session objects.

export const LEVELS = ['chat', 'code'];
const deny = (status, message, code = 'REMOTE_DENIED') => Object.assign(new Error(message), { status, code, errorKind: 'remote_denied' });

const str = (max) => (v) => typeof v === 'string' && v.length <= max;
const bool = (v) => typeof v === 'boolean';
const oneOf = (...xs) => (v) => v === null || xs.includes(v);
const idem = (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(v);

// ---------------------------------------------------------------- visibility
/**
 * A chat that is only conversation: it never used a tool, a command, a file,
 * an SSH server or a project folder. `workspace` is the default chat folder.
 */
export function isOrdinaryChat(s, workspace) {
  if (!s || s.kind === 'session' || s.usedTools) return false;
  if ((s.serverId && s.serverId !== 'local') || (s.cwd && s.cwd !== workspace)) return false;
  // Antigravity reads files without reporting it.
  if (s.mode === 'antigravity-local') return false;
  return !(s.messages || []).some((m) => m.isShell || /antigravity/i.test(m.agent || '') || m.agent === 'shell' || m.attachments?.length || m.media?.length || (m.blocks || []).some((b) => b?.type === 'tool' || b?.type === 'approval' || b?.type === 'subagent'));
}
/**
 * Whether a device may see a chat. `scope` is the owner's setting ('all' or
 * 'shared'), `ordinary` the check above, `folderOk` whether the chat's folder
 * is on the owner's list. Sharing a chat is an explicit choice and wins.
 */
export function sessionVisible(session, { level, scope, ordinary, folderOk }) {
  if (!session) return false;
  const r = session.remote || {};
  if (r.shared) return true;
  if (ordinary && (scope === 'all' || r.level === 'chat')) return true;
  return level === 'code' && folderOk && (scope === 'all' || r.level === 'code');
}

const text = (s, max = 200_000) => String(s ?? '').slice(0, max);
/** One stored message as a controller sees it: no host paths, job ids or CLI session ids; tool details only at `code`. */
export function projectMessage(m, { tools }) {
  const out = { id: m.id, role: m.role, text: text(m.text), status: m.status, createdAt: m.createdAt };
  for (const k of ['agent', 'model', 'tier', 'elapsedSec', 'errorKind', 'incomplete', 'compaction', 'toolless', 'remoteFrom', 'loading']) if (m[k] !== undefined && m[k] !== null) out[k] = m[k];
  if (m.isShell) out.isShell = true;
  if (m.error) out.error = text(m.error, 500);
  if (m.retrying) out.retrying = { errorKind: m.retrying.errorKind };
  if (m.tokens) out.tokens = { input: m.tokens.input || 0, output: m.tokens.output || 0, cached: m.tokens.cached || 0 };
  if (Array.isArray(m.attachments) && m.attachments.length) out.attachments = m.attachments.map((a) => ({ name: text(a?.name, 120) }));
  if (m.plan?.steps?.length) out.plan = { strategy: m.plan.strategy, tier: m.plan.tier, reason: text(m.plan.reason, 500), steps: m.plan.steps.map((s) => ({ label: text(s.label || s.agent, 80) })) };
  out.blocks = (m.blocks || []).map((b) => projectBlock(b, tools)).filter(Boolean);
  // Shell turns put the command output in the message text.
  if (!tools && m.isShell) out.text = '[A command run at the computer]';
  if (!tools && m.role === 'assistant' && m.agent === 'shell') out.text = '[Command output is not shown on this device]';
  return out;
}
function projectBlock(b, tools) {
  if (!b || typeof b !== 'object') return null;
  if (['text', 'thinking', 'context', 'step', 'sources', 'note'].includes(b.type)) return b;
  if (b.type === 'tool') return tools ? b : { type: 'note', text: `Used ${text(b.name, 60) || 'a tool'} at the computer` };
  if (b.type === 'approval') {
    if (tools) return b;
    return { type: 'note', text: b.status === 'pending' ? 'Waiting for an approval at the computer' : `Approval: ${text(b.status, 20)}` };
  }
  return null;
}
const MAX_SESSION_CHARS = 2_000_000;
export function projectSession(s, { tools, running, summary }) {
  const messages = [];
  let size = 0;
  const all = s.messages || [];
  for (let i = all.length - 1; i >= 0; i--) {
    const m = projectMessage(all[i], { tools });
    size += JSON.stringify(m).length;
    if (size > MAX_SESSION_CHARS && messages.length) break;
    messages.unshift(m);
  }
  return { ...projectSummary(summary, { tools }), messages, running, ...(messages.length < all.length ? { trimmedMessages: all.length - messages.length } : {}) };
}
export function projectSummary(x, { tools }) {
  return {
    id: x.id, kind: x.kind, title: x.title, serverId: 'local', cwd: tools ? x.cwd : '', mode: x.mode, readOnly: x.readOnly, agentSessions: {},
    createdAt: x.createdAt, updatedAt: x.updatedAt, messageCount: x.messageCount, totalTokens: x.totalTokens, lastModel: x.lastModel, running: x.running,
    preview: x.previewIsShell && !tools ? '' : x.preview, remote: x.remote, tools: Boolean(tools),
  };
}

/** What an approval would run, exactly: shown to the person and hashed into the check. */
export function approvalAction(item) {
  if (item.kind === 'local_tool') {
    const c = item.call || {};
    return { kind: 'tool', type: String(c.type), target: String(c.type === 'bash' ? c.command : c.type === 'web' ? c.query : c.path), content: String(c.content || (c.oldText ? `${c.oldText} => ${c.newText || ''}` : '')), cwd: String(item.cwd || '') };
  }
  return { kind: 'shell', type: 'bash', target: String(item.cmd || ''), content: '', cwd: String(item.cwd || '') };
}

// ---------------------------------------------------------------- routes
// ctx: {ops, level, controller, session(id), tools(session), approve}
const S = '([a-f0-9]{12})';
const A = '([a-f0-9]{8,16})';
function visible(ctx, id) {
  const s = ctx.ops.session(id);
  if (!s || !ctx.visible(s)) throw deny(404, 'Session not found', 'NOT_FOUND');
  return s;
}
const show = (ctx, s) => projectSession(s, { tools: ctx.tools(s), running: ctx.ops.running(s.id), summary: ctx.ops.summarize(s) });

async function checkMode(ctx, mode, toolless) {
  if (mode === 'auto') return mode;
  const c = (await ctx.ops.connections({ toolless })).find((x) => x.id === mode);
  if (!c || !c.offered) throw deny(403, c?.reason || 'That connection is not offered to this device.');
  return mode;
}
function approvable(ctx, id) {
  const item = ctx.ops.approval(id);
  const s = item?.sessionId ? ctx.ops.session(item.sessionId) : null;
  if (!item || !s || !ctx.visible(s) || !ctx.tools(s)) throw deny(404, 'Approval expired or not found', 'NOT_FOUND');
  return { item, s };
}

export const ROUTES = [
  { m: 'GET', path: '/api/me', level: 'chat', run: (ctx) => ({ user: { firstName: ctx.ops.ownerName(), role: 'remote' }, remote: ctx.info() }) },
  {
    m: 'GET', path: '/api/connections', level: 'chat',
    run: async (ctx) => ({ connections: await ctx.ops.connections({ toolless: ctx.level !== 'code' }), servers: [], orchestrator: null, presets: [], localPresets: [] }),
  },
  { m: 'GET', path: '/api/sessions', level: 'chat', run: (ctx) => ({ sessions: ctx.list() }) },
  {
    m: 'POST', path: '/api/sessions', level: 'chat', status: 201,
    fields: { kind: oneOf('chat', 'session'), title: str(80), mode: str(64), cwd: str(400), readOnly: bool, clientId: idem },
    async run(ctx, body) {
      const code = body.kind === 'session';
      if ((code || body.cwd) && ctx.level !== 'code') throw deny(403, 'This device may only chat. Change its level at the computer.');
      if (body.readOnly !== undefined && !code) throw deny(403, 'Only code sessions have an access mode.');
      if (code && !ctx.folderAllowed(body.cwd)) throw deny(403, 'That folder is not on the list set at the computer.');
      const mode = await checkMode(ctx, body.mode || 'auto', !code);
      const dup = body.clientId && ctx.ops.sessions().find((s) => s.remote?.clientId === body.clientId && s.remote.by === ctx.controller.id);
      const s = dup || ctx.ops.create({
        kind: code ? 'session' : 'chat', title: body.title || '', mode, ...(code ? { cwd: body.cwd, readOnly: Boolean(body.readOnly) } : {}),
        remote: { level: code ? 'code' : 'chat', by: ctx.controller.id, name: ctx.controller.name, clientId: body.clientId || '' },
      });
      return { session: show(ctx, s) };
    },
  },
  { m: 'GET', path: `/api/sessions/${S}`, level: 'chat', run: (ctx, _b, id) => ({ session: show(ctx, visible(ctx, id)) }) },
  {
    m: 'PATCH', path: `/api/sessions/${S}`, level: 'chat',
    fields: { title: str(80), mode: str(64), readOnly: bool },
    async run(ctx, body, id) {
      const s = visible(ctx, id);
      // A device may tighten a session to read-only, never open it up again.
      if (body.readOnly === false && s.readOnly) throw deny(403, 'Write access can only be turned back on at the computer.');
      if (body.readOnly !== undefined && !ctx.tools(s)) throw deny(403, 'This chat runs without tools here.');
      const mode = body.mode !== undefined ? await checkMode(ctx, body.mode, !ctx.tools(s)) : undefined;
      ctx.ops.update(s, { ...(body.title?.trim() ? { title: body.title.trim() } : {}), ...(mode ? { mode } : {}), ...(body.readOnly ? { readOnly: true } : {}) });
      return { session: show(ctx, s) };
    },
  },
  {
    m: 'DELETE', path: `/api/sessions/${S}`, level: 'chat',
    run(ctx, _b, id) {
      const s = visible(ctx, id);
      if (!s.remote?.level) throw deny(403, 'This chat belongs to the computer. Delete it there.');
      ctx.ops.remove(s);
      return { ok: true };
    },
  },
  {
    m: 'POST', path: `/api/sessions/${S}/messages`, level: 'chat', status: 202,
    fields: { text: str(100_000), forceTier: oneOf('fast', 'balanced', 'deep'), thinking: oneOf('auto', 'none', 'low', 'medium', 'high', 'xhigh', 'max'), webSearch: oneOf('auto', 'on', 'off'), clientId: idem },
    async run(ctx, body, id) {
      const s = visible(ctx, id);
      if (!body.text?.trim()) throw deny(400, 'Empty message', 'EMPTY');
      const tools = ctx.tools(s);
      await ctx.ops.ready({ toolless: !tools, mode: s.mode });
      // Checked after the last await, so a repeated send cannot start twice.
      const dup = body.clientId && (s.messages || []).find((m) => m.clientId === body.clientId);
      if (dup) return { ok: true, duplicate: true, userMsg: projectMessage(dup, { tools }) };
      if (!ctx.stillAllowed(s, tools)) throw deny(403, 'Access changed at the computer.');
      const r = await ctx.ops.send(s, body.text.trim(), {
        toolless: !tools, forceTier: body.forceTier || null, thinking: body.thinking || 'auto', webSearch: body.webSearch || 'auto',
        remote: { id: ctx.controller.id, name: ctx.controller.name, clientId: body.clientId || '' },
      });
      return { ok: true, userMsg: projectMessage(r.userMsg, { tools }), assistantMsg: projectMessage(r.assistantMsg, { tools }) };
    },
  },
  { m: 'POST', path: `/api/sessions/${S}/cancel`, level: 'chat', fields: {}, run: (ctx, _b, id) => ({ ok: ctx.ops.cancel(visible(ctx, id).id) }) },
  { m: 'GET', path: '/api/usage', level: 'chat', run: (ctx) => ctx.ops.usage() },

  { m: 'GET', path: '/api/approvals', level: 'code', run: (ctx) => ({ approvals: ctx.approvals() }) },
  {
    // One device check opens a short window for routine approvals on this
    // channel only.
    m: 'POST', path: '/api/approvals/window/challenge', level: 'code', fields: {}, run: (ctx) => ({ nonce: ctx.approvalNonce('window') }),
  },
  { m: 'POST', path: '/api/approvals/window', level: 'code', fields: { nonce: str(64), assertion: (v) => v && typeof v === 'object' }, run: (ctx, body) => ctx.openWindow(body) },
  {
    // The action exactly as it would run, whether it needs its own check, and
    // a single-use nonce for that check.
    m: 'POST', path: `/api/approvals/${A}/challenge`, level: 'code', fields: {},
    run(ctx, _b, id) {
      const { item } = approvable(ctx, id);
      if (item.kind === 'elevated_action') throw deny(403, 'This action leaves the sandbox. Allow it at the computer.');
      const action = approvalAction(item);
      return { action, exact: ctx.needsExactCheck(item, action), windowUntil: ctx.windowUntil(), nonce: ctx.approvalNonce(id) };
    },
  },
  {
    m: 'POST', path: `/api/approvals/${A}/approve`, level: 'code',
    fields: { nonce: str(64), assertion: (v) => v && typeof v === 'object' },
    async run(ctx, body, id) {
      const { item, s } = approvable(ctx, id);
      if (item.kind === 'elevated_action') throw deny(403, 'This action leaves the sandbox. Allow it at the computer.');
      await ctx.checkApproval(id, item, approvalAction(item), body);
      // Re-read: the item must still be the one that was checked.
      const again = approvable(ctx, id);
      if (again.item !== item || !ctx.stillAllowed(s, true)) throw deny(409, 'This approval changed. Review it again.');
      return ctx.ops.resolveApproval(id, true, ctx.controller.id);
    },
  },
  {
    m: 'POST', path: `/api/approvals/${A}/reject`, level: 'code', fields: {},
    run(ctx, _b, id) {
      approvable(ctx, id);
      return ctx.ops.resolveApproval(id, false);
    },
  },
].map((r) => ({ ...r, re: new RegExp(`^${r.path}$`) }));

/** Runs one controller request. Throws an error with a 4xx `status` when it is not allowed. */
export async function handleRemoteRequest(ctx, req) {
  const method = typeof req?.m === 'string' ? req.m : '';
  const path = typeof req?.p === 'string' && req.p.length <= 200 ? req.p : '';
  for (const r of ROUTES) {
    const hit = r.m === method && r.re.exec(path);
    if (!hit) continue;
    if (r.level === 'code' && ctx.level !== 'code') break;
    const body = req.b === undefined || req.b === null ? {} : req.b;
    if (typeof body !== 'object' || Array.isArray(body)) throw deny(400, 'Bad request');
    for (const [k, v] of Object.entries(body)) {
      const check = Object.hasOwn(r.fields || {}, k) ? r.fields[k] : null;
      if (!check || !check(v)) throw deny(400, `"${k.slice(0, 40)}" is not accepted from a remote device.`);
    }
    return { status: r.status || 200, body: await r.run(ctx, body, ...hit.slice(1)) };
  }
  throw deny(403, 'This is not available on a remote device. Do it at the computer.');
}

