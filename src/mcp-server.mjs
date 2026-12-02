#!/usr/bin/env node
// Zero-dependency MCP stdio JSON-RPC 2.0 server for dsh-subagent.
import { pathToFileURL } from 'node:url';
import DshWebClient from './dsh-web-client.mjs';
import DshHeadlessClient from './dsh-headless-client.mjs';
import { WorktreeManager } from './worktree-manager.mjs';
import { SubagentManager } from './subagent-manager.mjs';

export const TOOLS = [
  {
    name: 'dsh_status',
    description: 'Check availability and auth status of dsh web and dsh headless backends, plus active subagent count.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'dsh_connect',
    description: 'Connect/authenticate to a running dsh web server using a user-provided launchUrl (with token), token, or cookie. Persists auth.json (0600) without restart.',
    inputSchema: {
      type: 'object',
      properties: {
        launchUrl: { type: 'string', description: 'Full launch URL printed by dsh web, e.g. http://127.0.0.1:3080/?token=...' },
        baseUrl: { type: 'string', description: 'Base URL of dsh web (default http://127.0.0.1:3080)' },
        token: { type: 'string', description: 'Launch token if launchUrl not given' },
        cookie: { type: 'string', description: 'Raw dsh-auth-...=value cookie if supplied directly' },
        persist: { type: 'boolean', description: 'Save auth to auth.json (default true)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_models',
    description: 'List available providers, models, and reasoningEfforts from dsh web or headless.',
    inputSchema: {
      type: 'object',
      properties: {
        backend: { type: 'string', enum: ['web', 'headless'], description: 'Optional backend override' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'define_type',
    description: 'Define or update a reusable custom subagent role preset (persisted to disk).',
    inputSchema: {
      type: 'object',
      required: ['name', 'description', 'systemPrompt'],
      properties: {
        name: { type: 'string' },
        description: { type: 'string' },
        systemPrompt: { type: 'string' },
        provider: { type: 'string' },
        model: { type: 'string' },
        reasoningEffort: { type: 'string', enum: ['low', 'medium', 'high', 'max'] },
        permissionMode: { type: 'string' },
        isolation: { type: 'string', enum: ['none', 'worktree'] },
        readOnly: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_types',
    description: 'List all built-in and custom subagent role presets.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'invoke',
    description: 'Invoke a DeepSeek Harness (dsh) subagent asynchronously (default) or synchronously with optional model, role preset, and git worktree isolation.',
    inputSchema: {
      type: 'object',
      required: ['prompt'],
      properties: {
        prompt: { type: 'string', description: 'Self-contained task prompt for the subagent' },
        type: { type: 'string', description: 'Preset name (general, explorer, coder, reviewer, debugger, tester, planner, fast, or custom)' },
        name: { type: 'string', description: 'Optional friendly unique name for addressing' },
        role: { type: 'string', description: 'Optional role label for instructions wrapper' },
        mode: { type: 'string', enum: ['async', 'sync'], description: 'async (default) returns immediately; sync waits for completion' },
        cwd: { type: 'string', description: 'Working directory (defaults to current directory)' },
        workspace: { type: 'string', enum: ['inherit', 'worktree', 'share', 'branch'], description: 'Workspace isolation mode' },
        isolation: { type: 'string', enum: ['none', 'worktree'], description: 'Alias for workspace isolation' },
        provider: { type: 'string' },
        model: { type: 'string' },
        reasoningEffort: { type: 'string', enum: ['low', 'medium', 'high', 'max'] },
        backend: { type: 'string', enum: ['auto', 'web', 'headless'], description: 'auto prefers dsh web, falls back to headless' },
        permissionMode: { type: 'string' },
        approvalPolicy: { type: 'string' },
        addDirs: { type: 'array', items: { type: 'string' } },
        systemPrompt: { type: 'string', description: 'Override preset system prompt' },
        timeoutSeconds: { type: 'number', description: 'Timeout for sync mode (default 600)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'batch_invoke',
    description: 'Spawn multiple dsh subagents concurrently (parallel fan-out).',
    inputSchema: {
      type: 'object',
      required: ['tasks'],
      properties: {
        tasks: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            required: ['prompt'],
            properties: {
              prompt: { type: 'string' },
              type: { type: 'string' },
              name: { type: 'string' },
              cwd: { type: 'string' },
              workspace: { type: 'string', enum: ['inherit', 'worktree', 'share', 'branch'] },
              isolation: { type: 'string', enum: ['none', 'worktree'] },
              provider: { type: 'string' },
              model: { type: 'string' },
              reasoningEffort: { type: 'string', enum: ['low', 'medium', 'high', 'max'] },
              backend: { type: 'string', enum: ['auto', 'web', 'headless'] },
              permissionMode: { type: 'string' },
              systemPrompt: { type: 'string' },
            },
          },
        },
        mode: { type: 'string', enum: ['async', 'sync'], description: 'async (default) or sync (waits per waitMode)' },
        maxParallel: { type: 'number', description: 'Max concurrent session creations (default 6)' },
        waitMode: { type: 'string', enum: ['any', 'all'], description: 'Used when mode=sync (default all)' },
        timeoutSeconds: { type: 'number', description: 'Timeout when mode=sync (default 600)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'send_message',
    description: 'Send a follow-up message to an idle/done subagent (new turn) or steer/queue a running subagent.',
    inputSchema: {
      type: 'object',
      required: ['agent', 'message'],
      properties: {
        agent: { type: 'string', description: 'agentId or unique name' },
        message: { type: 'string' },
        interrupt: { type: 'boolean', description: 'If running, steer immediately (true) or queue (false, default)' },
        wait: { type: 'boolean', description: 'Wait for the resulting turn to finish' },
        timeoutSeconds: { type: 'number' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'wait_subagents',
    description: 'Wait without polling for one (any) or all specified subagents (or all running subagents if omitted) to finish.',
    inputSchema: {
      type: 'object',
      properties: {
        agents: { type: 'array', items: { type: 'string' }, description: 'agentIds or names; omit to wait on all running subagents' },
        mode: { type: 'string', enum: ['any', 'all'], description: 'default all' },
        timeoutSeconds: { type: 'number', description: 'default 600' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'inspect_subagent',
    description: 'Inspect live progress, model, webUrl, tool calls, token usage, and recent events for a subagent.',
    inputSchema: {
      type: 'object',
      required: ['agent'],
      properties: {
        agent: { type: 'string', description: 'agentId or unique name' },
        events: { type: 'number', description: 'Number of recent events (default 30)' },
        messages: { type: 'boolean', description: 'Include backend message history (default false)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'manage_subagents',
    description: 'Manage subagents: list, status, inspect, cancel, kill, kill_all, set_model, archive, cleanup.',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'status', 'inspect', 'cancel', 'kill', 'kill_all', 'set_model', 'archive', 'cleanup'] },
        agent: { type: 'string', description: 'agentId or unique name (required for single-agent actions)' },
        state: { type: 'string', description: 'Filter by state for list/status' },
        provider: { type: 'string' },
        model: { type: 'string' },
        reasoningEffort: { type: 'string', enum: ['low', 'medium', 'high', 'max'] },
        cleanup: { type: 'boolean', description: 'Also remove git worktree on kill/kill_all' },
        archive: { type: 'boolean', description: 'Archive dsh web session on kill (default true)' },
        limit: { type: 'number' },
        events: { type: 'number' },
        messages: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'worktree',
    description: 'Inspect, diff, merge-check, land, or clean up a subagent’s isolated git worktree.',
    inputSchema: {
      type: 'object',
      required: ['action', 'agent'],
      properties: {
        action: { type: 'string', enum: ['status', 'diff', 'merge_check', 'land', 'cleanup'] },
        agent: { type: 'string', description: 'agentId or unique name' },
        strategy: { type: 'string', enum: ['merge', 'squash', 'cherry-pick', 'patch'], description: 'Landing strategy (default merge)' },
        into: { type: 'string', description: 'Target branch name' },
        message: { type: 'string', description: 'Commit message for land' },
        force: { type: 'boolean', description: 'Force cleanup even if dirty' },
        stat: { type: 'boolean', description: 'Return diff stat only' },
        maxBytes: { type: 'number', description: 'Max diff patch bytes (default 200000)' },
      },
      additionalProperties: false,
    },
  },
];

export function createDefaultManager() {
  return new SubagentManager({
    backends: {
      web: new DshWebClient(),
      headless: new DshHeadlessClient(),
    },
    worktrees: new WorktreeManager(),
  });
}

export function createMcpServer({ manager = createDefaultManager(), notify } = {}) {
  async function callTool(name, args = {}, meta = {}) {
    const progressToken = meta?.progressToken;
    const onProgress = progressToken !== undefined && notify
      ? ({ progress, total, message }) => {
          notify('notifications/progress', { progressToken, progress, total, message });
        }
      : undefined;

    switch (name) {
      case 'dsh_status': return manager.status();
      case 'dsh_connect': return manager.connectWeb(args);
      case 'list_models': return manager.listModels(args);
      case 'define_type': return manager.defineType(args);
      case 'list_types': return manager.listTypes();
      case 'invoke': return manager.invoke(args);
      case 'batch_invoke': return manager.batchInvoke(args);
      case 'send_message': return manager.sendMessage(args);
      case 'wait_subagents': return manager.wait({ ...args, onProgress });
      case 'inspect_subagent': return manager.inspect(args.agent, args);
      case 'manage_subagents': return manager.manage(args);
      case 'worktree': return manager.worktree(args);
      default: throw new Error(`Unknown tool: ${name}`);
    }
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    }
    const { id, method, params } = msg;
    // Notifications (no id)
    if (id === undefined || id === null) {
      return null;
    }
    try {
      if (method === 'initialize') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: params?.protocolVersion || '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'dsh-subagent', version: '0.1.0' },
          },
        };
      }
      if (method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} };
      }
      if (method === 'tools/list') {
        return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
      }
      if (method === 'tools/call') {
        const toolName = params?.name;
        const toolArgs = params?.arguments || {};
        const meta = params?._meta || {};
        try {
          const data = await callTool(toolName, toolArgs, meta);
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(data) }],
            },
          };
        } catch (err) {
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify({ error: err?.message || String(err) }) }],
              isError: true,
            },
          };
        }
      }
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
    } catch (err) {
      return { jsonrpc: '2.0', id, error: { code: -32603, message: err?.message || String(err) } };
    }
  }

  return { TOOLS, callTool, handleMessage };
}

function startStdio() {
  const send = (obj) => {
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  };
  const notify = (method, params) => {
    send({ jsonrpc: '2.0', method, params });
  };
  const server = createMcpServer({ notify });

  let buf = Buffer.alloc(0);
  const processBuffer = () => {
    while (buf.length > 0) {
      const str = buf.toString('utf8');
      if (str.startsWith('Content-Length:')) {
        const headerEnd = buf.indexOf('\r\n\r\n');
        if (headerEnd === -1) return;
        const header = buf.subarray(0, headerEnd).toString('utf8');
        const m = /Content-Length:\s*(\d+)/i.exec(header);
        if (!m) { buf = buf.subarray(headerEnd + 4); continue; }
        const len = Number(m[1]);
        const bodyStart = headerEnd + 4;
        if (buf.length < bodyStart + len) return;
        const body = buf.subarray(bodyStart, bodyStart + len).toString('utf8');
        buf = buf.subarray(bodyStart + len);
        dispatchRaw(body);
      } else {
        const nl = buf.indexOf('\n');
        if (nl === -1) return;
        const line = buf.subarray(0, nl).toString('utf8').trim();
        buf = buf.subarray(nl + 1);
        if (line) dispatchRaw(line);
      }
    }
  };

  const dispatchRaw = (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    server.handleMessage(msg).then((res) => {
      if (res) send(res);
    }).catch((err) => {
      process.stderr.write(`[dsh-subagent] internal error: ${err?.stack || err}\n`);
    });
  };

  process.stdin.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    processBuffer();
  });
  process.stdin.on('end', () => {
    if (buf.length > 0) {
      const rem = buf.toString('utf8').trim();
      buf = Buffer.alloc(0);
      if (rem) dispatchRaw(rem);
    }
  });
}

async function runCli(args) {
  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    process.stdout.write(`Usage: dsh-subagent --cli <tool> ['<json>']\nTools: ${TOOLS.map((t) => t.name).join(', ')}\n`);
    return;
  }
  const [tool, rawJson] = args;
  const parsed = rawJson ? JSON.parse(rawJson) : {};
  const server = createMcpServer();
  const out = await server.callTool(tool, parsed);
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const idx = process.argv.indexOf('--cli');
  if (idx !== -1) {
    runCli(process.argv.slice(idx + 1)).catch((err) => {
      process.stderr.write(`${err?.message || err}\n`);
      process.exitCode = 1;
    });
  } else {
    startStdio();
  }
}
