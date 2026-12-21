import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const LOCAL_BIN = join(homedir(), '.local', 'bin');
const DEFAULT_MODEL = process.env.AGY_DEFAULT_MODEL || 'gemini-4-carbon-medium';
export const BRIDGE_ENV_FILE = join(homedir(), '.config', 'virelia', 'agy-bridge.env');

/**
 * The bridge always requires a bearer token. It comes from AGY_BRIDGE_TOKEN,
 * else from ~/.config/virelia/agy-bridge.env (where Virelia's desktop mode
 * also reads it), else a new random token is generated and saved there (0600).
 */
export function resolveBridgeToken({ env = process.env, file = BRIDGE_ENV_FILE } = {}) {
  if (env.AGY_BRIDGE_TOKEN) return { token: env.AGY_BRIDGE_TOKEN, source: 'env' };
  try {
    const t = parseEnv(readFileSync(file, 'utf8')).AGY_BRIDGE_TOKEN;
    if (t) return { token: t, source: file };
  } catch {}
  const token = randomBytes(32).toString('hex');
  mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 });
  let existing = '';
  try {
    existing = existsSync(file) ? readFileSync(file, 'utf8') : '';
  } catch {}
  writeFileSync(file, `${existing}${existing && !existing.endsWith('\n') ? '\n' : ''}AGY_BRIDGE_TOKEN=${token}\n`, { mode: 0o600 });
  return { token, source: file, created: true };
}

function tokenMatches(header, token) {
  const a = Buffer.from(String(header || ''));
  const b = Buffer.from(`Bearer ${token}`);
  return a.length === b.length && timingSafeEqual(a, b);
}

function killGroup(child) {
  if (!child?.pid) return;
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    try {
      child.kill('SIGTERM');
    } catch {}
  }
  setTimeout(() => {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {}
  }, 5_000).unref();
}

function readJson(req, maxBytes = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error('Body too large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function buildPromptFromMessages(messages = []) {
  if (!Array.isArray(messages) || !messages.length) return '';
  if (messages.length === 1 && messages[0].role === 'user') return String(messages[0].content || '');
  const parts = [];
  for (const m of messages) {
    const role = m.role === 'system' ? 'System instructions' : m.role === 'assistant' ? 'Assistant' : 'User';
    const text =
      typeof m.content === 'string'
        ? m.content
        : Array.isArray(m.content)
          ? m.content.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('\n')
          : '';
    if (text.trim()) parts.push(`${role}:\n${text.trim()}`);
  }
  return parts.join('\n\n');
}

export function createBridgeServer({
  token,
  agyBin = process.env.AGY_BIN || join(LOCAL_BIN, 'agy'),
  cwd = process.env.AGY_BRIDGE_CWD || '/tmp',
  maxConcurrent = Number(process.env.AGY_BRIDGE_MAX_CONCURRENT || 2),
  timeoutMs = Number(process.env.AGY_BRIDGE_TIMEOUT_MS || 30 * 60_000),
} = {}) {
  if (!token) throw new Error('agy-bridge requires a token');
  const AGY_BIN = agyBin;
  const DEFAULT_CWD = cwd;
  let running = 0;
  const childEnv = () => ({ ...process.env, AGY_BRIDGE_TOKEN: '', PATH: `${LOCAL_BIN}:${process.env.PATH || ''}` });

let agyModelsCache = { at: 0, data: null };
async function fetchAgyModels() {
  const now = Date.now();
  if (agyModelsCache.data && now - agyModelsCache.at < 300_000) return agyModelsCache.data;
  try {
    const out = await new Promise((resolve, reject) => {
      const ch = spawn(AGY_BIN, ['models'], {
        env: childEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let buf = '';
      const timer = setTimeout(() => { ch.kill(); reject(new Error('timeout')); }, 10_000);
      ch.stdout.on('data', (c) => { if (buf.length < 1024 * 1024) buf += c.toString('utf8'); });
      ch.on('error', (err) => { clearTimeout(timer); reject(err); });
      ch.on('close', () => { clearTimeout(timer); resolve(buf); });
    });
    const parsed = [];
    for (const rawLine of out.split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('Fetching')) continue;
      const parts = line.split('\t');
      const id = parts[0]?.trim();
      const label = parts[1]?.trim() || id;
      if (id && /^[A-Za-z0-9._:-]+$/.test(id)) {
        parsed.push({ id, name: label, object: 'model', owned_by: 'antigravity' });
      }
    }
    if (parsed.length) {
      agyModelsCache = { at: now, data: parsed };
      return parsed;
    }
  } catch {
    // fallback below
  }
  return [
    'gemini-4-neon-high',
    'gemini-4-carbon-medium',
    'gemini-4-hydrogen-low',
    'claude-opus-5-5-high',
    'claude-sonnet-5-5-medium',
  ].map((id) => ({ id, object: 'model', owned_by: 'antigravity' }));
}

const server = createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    if (req.method === 'GET' && urlObj.pathname === '/healthz') {
      return sendJson(res, 200, { ok: true, provider: 'antigravity-local', model: DEFAULT_MODEL });
    }

    if (!tokenMatches(req.headers.authorization, token)) {
      return sendJson(res, 401, { error: { message: 'Unauthorized' } });
    }

    if (req.method === 'GET' && (urlObj.pathname === '/v1/models' || urlObj.pathname === '/models')) {
      const models = await fetchAgyModels();
      return sendJson(res, 200, { object: 'list', data: models });
    }

    if (req.method === 'POST' && (urlObj.pathname === '/v1/chat/completions' || urlObj.pathname === '/chat/completions')) {
      const body = await readJson(req);
      let model = String(body.model || DEFAULT_MODEL).trim();
      const reqEffort = String(body.reasoning_effort || '').toLowerCase();
      if (reqEffort && !/-(low|medium|high|xhigh|max)$/.test(model)) {
        const known = await fetchAgyModels();
        const match = known.find((m) => m.id === `${model}-${reqEffort}`)
          || known.find((m) => m.id === `${model}-medium`)
          || known.find((m) => m.id === `${model}-high`)
          || known.find((m) => m.id.startsWith(`${model}-`));
        if (match) model = match.id;
      } else if (!/-(low|medium|high|xhigh|max)$/.test(model)) {
        const known = await fetchAgyModels();
        const match = known.find((m) => m.id === model)
          || known.find((m) => m.id === `${model}-medium`)
          || known.find((m) => m.id === `${model}-high`)
          || known.find((m) => m.id.startsWith(`${model}-`));
        if (match) model = match.id;
      }
      const stream = Boolean(body.stream);
      const prompt = buildPromptFromMessages(body.messages || []);
      if (!prompt.trim()) return sendJson(res, 400, { error: { message: 'Empty messages' } });

      const args = [
        '-p',
        prompt,
        '--model',
        model,
        '--mode',
        'plan',
        '--disable-slash-commands',
        '--output-format',
        'stream-json',
      ];

      if (running >= maxConcurrent) {
        res.setHeader('Retry-After', '5');
        return sendJson(res, 429, { error: { message: `Bridge busy: ${running} request(s) running (AGY_BRIDGE_MAX_CONCURRENT=${maxConcurrent}).` } });
      }
      running += 1;
      let released = false;
      const release = () => {
        if (!released) {
          released = true;
          running -= 1;
        }
      };
      let child;
      try {
        child = spawn(AGY_BIN, args, {
          cwd: DEFAULT_CWD,
          env: childEnv(),
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: true, // own process group, so cancel stops everything it started
        });
      } catch (err) {
        release();
        throw err;
      }
      const runTimer = timeoutMs > 0 ? setTimeout(() => killGroup(child), timeoutMs) : null;

      const completionId = `chatcmpl-agy-${Date.now()}`;
      const created = Math.floor(Date.now() / 1000);
      let lineBuf = '';
      let fullText = '';
      let errText = '';
      let usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
      let ended = false;

      if (stream) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
      }

      const emitChunk = (delta, finishReason = null, chunkUsage = null) => {
        if (!stream || res.writableEnded) return;
        const payload = {
          id: completionId,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [{ index: 0, delta, finish_reason: finishReason }],
          ...(chunkUsage ? { usage: chunkUsage } : {}),
        };
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      };

      const handleLine = (line) => {
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          return;
        }
        if (obj.event === 'step_update' && obj.step_update) {
          const su = obj.step_update;
          if (su.thinking_delta) emitChunk({ reasoning_content: su.thinking_delta });
          if (su.text_delta) {
            if (fullText.length < 8 * 1024 * 1024) fullText += su.text_delta;
            emitChunk({ content: su.text_delta });
          }
          if (su.usage) {
            usage = {
              prompt_tokens: Number(su.usage.input_tokens || 0),
              completion_tokens: Number(su.usage.output_tokens || 0),
              total_tokens: Number(su.usage.total_tokens || 0),
            };
          }
        } else if (obj.event === 'result' && obj.result) {
          const r = obj.result;
          if (r.response && !fullText) {
            fullText = r.response;
            emitChunk({ content: r.response });
          }
          if (r.usage) {
            usage = {
              prompt_tokens: Number(r.usage.input_tokens || 0),
              completion_tokens: Number(r.usage.output_tokens || 0),
              total_tokens: Number(r.usage.total_tokens || 0),
            };
          }
          if (r.status && r.status !== 'SUCCESS' && r.error) {
            errText += String(r.error);
          }
        }
      };

      child.stdout.on('data', (buf) => {
        lineBuf += buf.toString('utf8');
        const lines = lineBuf.split('\n');
        lineBuf = lines.pop() ?? '';
        for (const l of lines) {
          if (l.trim()) handleLine(l.trim());
        }
      });

      child.stderr.on('data', (buf) => {
        errText = (errText + buf.toString('utf8')).slice(-16_000);
      });
      child.stdout.on('data', () => {
        if (lineBuf.length > 8 * 1024 * 1024) lineBuf = '';
      });

      res.on('close', () => {
        if (!ended) killGroup(child);
      });

      const finish = (code) => {
        if (ended) return;
        ended = true;
        release();
        clearTimeout(runTimer);
        if (lineBuf.trim()) handleLine(lineBuf.trim());
        if (stream) {
          if (code !== 0 && !fullText) {
            emitChunk({ content: `Antigravity bridge error: ${(errText || `exit ${code}`).trim()}` }, 'stop', usage);
          } else {
            emitChunk({}, 'stop', usage);
          }
          res.write('data: [DONE]\n\n');
          res.end();
        } else {
          if (code !== 0 && !fullText) {
            return sendJson(res, 502, { error: { message: (errText || `agy exited with code ${code}`).trim() } });
          }
          return sendJson(res, 200, {
            id: completionId,
            object: 'chat.completion',
            created,
            model,
            choices: [{ index: 0, message: { role: 'assistant', content: fullText.trim() }, finish_reason: 'stop' }],
            usage,
          });
        }
      };

      child.on('error', (err) => {
        errText += err.message;
        finish(1);
      });
      child.on('close', (code) => finish(code ?? 0));
      return;
    }

    sendJson(res, 404, { error: { message: 'Not found' } });
  } catch (err) {
    if (!res.headersSent) sendJson(res, err.message === 'Body too large' ? 413 : 500, { error: { message: err.message === 'Body too large' || err.message === 'Invalid JSON' ? err.message : 'Bridge error' } });
    else res.end();
  }
});
  return server;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain && String(process.env.VIRELIA_HOSTED || '').trim() === '1') {
  // Hosted mode has no Antigravity (it would run the agy CLI on this machine).
  console.error('The Antigravity bridge is not available in hosted mode (VIRELIA_HOSTED=1).');
  process.exit(78);
}
if (isMain) {
  const PORT = Number(process.env.AGY_BRIDGE_PORT || 11435);
  const HOST = process.env.AGY_BRIDGE_HOST || '127.0.0.1';
  const { token, source, created } = resolveBridgeToken();
  const server = createBridgeServer({ token });
  server.listen(PORT, HOST, () => {
    console.log(`Virelia Antigravity Bridge listening on http://${HOST}:${PORT} (model=${DEFAULT_MODEL})`);
    console.log(created ? `Generated a bridge token in ${source} (paste it into Virelia's Antigravity connection).` : `Bridge token from ${source}.`);
  });
}
