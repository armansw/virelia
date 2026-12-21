import readline from 'node:readline';

// Hosted mode never runs CLI agents, so there is no MCP server to offer.
if (String(process.env.VIRELIA_HOSTED || '').trim() === '1') {
  console.error('The Virelia MCP server is not available in hosted mode (VIRELIA_HOSTED=1).');
  process.exit(78);
}
import { checkStatus, DEFAULT_CWD, runAgent, runTeam } from './agents.mjs';

const TOOLS = [
  {
    name: 'ask_claude',
    description: 'Run Claude Code CLI headlessly on the VPS for coding, refactoring, or analysis.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Task prompt for Claude Code' },
        cwd: { type: 'string', description: `Working directory on VPS (default: ${DEFAULT_CWD})` },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'ask_codex',
    description: 'Run OpenAI Codex CLI headlessly on the VPS for code review, tests, or edits.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Task prompt for Codex' },
        cwd: { type: 'string', description: `Working directory on VPS (default: ${DEFAULT_CWD})` },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'ask_grok',
    description: 'Run Grok CLI headlessly on the VPS for research, X/web context, or second opinions.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Task prompt for Grok' },
        cwd: { type: 'string', description: `Working directory on VPS (default: ${DEFAULT_CWD})` },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'team_task',
    description: 'Orchestrate Grok (research) -> Claude (implement) -> Codex (review/test) on the VPS.',
    inputSchema: {
      type: 'object',
      properties: {
        goal: { type: 'string', description: 'End-to-end goal for the team' },
        cwd: { type: 'string', description: `Repo directory on VPS (default: ${DEFAULT_CWD})` },
      },
      required: ['goal'],
    },
  },
  {
    name: 'agent_status',
    description: 'Check which agent CLIs (claude, codex, grok) are installed and ready on the VPS.',
    inputSchema: { type: 'object', properties: {} },
  },
];

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function replyError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

async function handleTool(name, args = {}) {
  if (name === 'agent_status') {
    const status = await checkStatus();
    return { content: [{ type: 'text', text: JSON.stringify(status, null, 2) }] };
  }
  if (name === 'team_task') {
    const results = await runTeam(args.goal, args.cwd || DEFAULT_CWD);
    const text = results.map((r) => `## ${r.agent.toUpperCase()} (${r.ok ? 'ok' : 'error'})\n${r.output}`).join('\n\n');
    return { content: [{ type: 'text', text }] };
  }
  const map = { ask_claude: 'claude', ask_codex: 'codex', ask_grok: 'grok' };
  const agent = map[name];
  if (!agent) throw new Error(`Unknown tool: ${name}`);
  const res = await runAgent(agent, args.prompt, args.cwd || DEFAULT_CWD);
  return { content: [{ type: 'text', text: res.output }], isError: !res.ok };
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', async (line) => {
  if (!line.trim()) return;
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }

  const { id, method, params } = req;
  if (id === undefined) return; // Notification; no response required.

  try {
    if (method === 'initialize') {
      reply(id, {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'agent-hub', version: '1.0.0' },
      });
    } else if (method === 'tools/list') {
      reply(id, { tools: TOOLS });
    } else if (method === 'tools/call') {
      const result = await handleTool(params?.name, params?.arguments);
      reply(id, result);
    } else if (method === 'ping') {
      reply(id, {});
    } else {
      replyError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    replyError(id, -32000, err.message || String(err));
  }
});
