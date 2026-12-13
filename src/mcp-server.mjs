#!/usr/bin/env node
// Zero-dependency MCP stdio JSON-RPC 2.0 server for dsh-subagent.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import DshWebClient from './dsh-web-client.mjs';
import DshHeadlessClient from './dsh-headless-client.mjs';
import ZcodeAppServerClient from './zcode-client.mjs';
import McodeAcpClient from './mcode-client.mjs';
import LiveMonitorServer from './live-monitor-server.mjs';
import { WorktreeManager } from './worktree-manager.mjs';
import { SubagentManager } from './subagent-manager.mjs';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const MODELS_APP_URI = 'ui://dsh-subagent/models.html';
export const MONITOR_APP_URI = 'ui://dsh-subagent/monitor.html';
export const MCP_APP_MIME = 'text/html;profile=mcp-app';

export const TOOLS = [
  {
    name: 'dsh_status',
    description: 'Check availability and auth status of mcode, zcode, dsh web, and dsh headless backends, active subagent count, and live monitorUrl.',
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
    description: 'List available providers, models, and reasoningEfforts from mcode, zcode, dsh web, or headless (filtered to enabled allowlist by default; pass includeDisabled:true for full catalog).',
    inputSchema: {
      type: 'object',
      properties: {
        backend: { type: 'string', enum: ['mcode', 'zcode', 'web', 'headless'], description: 'Optional backend override' },
        includeDisabled: { type: 'boolean', description: 'Include models currently disabled by plugin config (default false)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'configure_models',
    description: 'Open the interactive DSH Models configuration UI (checklist of enabled models, default backend, fallback toggle, and default model), or update settings directly.',
    inputSchema: {
      type: 'object',
      properties: {
        enabledModels: {
          type: 'array',
          items: { type: 'string' },
          description: 'Model keys in "provider/model" form to enable',
        },
        defaultModel: { type: 'string', description: 'Default model key in "provider/model" form' },
        allowAllModels: { type: 'boolean', description: 'If true, allow all models instead of only enabledModels' },
        defaultTurnTimeoutSeconds: { type: 'number', description: 'Default per-turn execution timeout in seconds (0 = unlimited, default 0)' },
        defaultBackend: { type: 'string', enum: ['auto', 'mcode', 'zcode', 'web', 'headless'], description: 'Default execution backend (auto, mcode, zcode, web, headless)' },
        allowBackendFallback: { type: 'boolean', description: 'Whether implicit invokes may fall back to backup backends when defaultBackend is unavailable (false = strict mode)' },
        reset: { type: 'boolean', description: 'Reset to plugin defaults (default opendesign/deepseek-v4.1-flash-eco; opendesign/deepseek-v4.1-flash + opendesign/deepseek-v4.1-flash-eco enabled, turnTimeout 0)' },
        backend: { type: 'string', enum: ['mcode', 'zcode', 'web', 'headless'], description: 'Optional backend override when loading catalog' },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { resourceUri: MODELS_APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'DSH Models' },
          { type: 'global', title: 'DSH Models' },
        ],
      },
    },
  },
  {
    name: 'app_save_model_config',
    description: 'Save dsh-subagent model allowlist and default model from the MCP App UI.',
    inputSchema: {
      type: 'object',
      properties: {
        enabledModels: { type: 'array', items: { type: 'string' } },
        defaultModel: { type: 'string' },
        allowAllModels: { type: 'boolean' },
        defaultTurnTimeoutSeconds: { type: 'number' },
        defaultBackend: { type: 'string', enum: ['auto', 'mcode', 'zcode', 'web', 'headless'] },
        allowBackendFallback: { type: 'boolean' },
        reset: { type: 'boolean' },
        backend: { type: 'string', enum: ['mcode', 'zcode', 'web', 'headless'] },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'monitor_subagents',
    description: 'Open the live DSH Subagent progress monitor UI (auto-refreshing streaming output, tool calls, token usage, mcode resume commands, and browser SSE monitorUrl).',
    inputSchema: {
      type: 'object',
      properties: {
        includeArchived: { type: 'boolean', description: 'Include archived subagents (default false)' },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { resourceUri: MONITOR_APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'DSH Monitor' },
          { type: 'global', title: 'DSH Monitor' },
        ],
      },
    },
  },
  {
    name: 'app_get_monitor_snapshot',
    description: 'Fetch latest live monitor snapshot for the MCP App UI.',
    inputSchema: {
      type: 'object',
      properties: {
        includeArchived: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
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
        reasoningEffort: { type: 'string', enum: ['low', 'medium', 'high', 'max'], description: "Reasoning effort level (default: 'max'). Strongly recommended: use 'max' for problem-solving and coding (including deepseek-v4.1-flash and deepseek-v4.1-flash-eco); only use 'high', 'medium', or 'low' when strong capability is explicitly not needed." },
        agentPreset: { type: 'string', description: 'Default dsh agent preset for this type (default "worker"; pass "" to omit)' },
        permissionMode: { type: 'string', description: 'Permission preset (default danger-full-access; options: danger-full-access, workspace-write, read-only, auto)' },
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
        worktreeProvider: { type: 'string', enum: ['auto', 'dsh', 'local'], description: 'auto (default) prefers native dsh web forgePanel/requestWorktree and falls back to local git worktree' },
        worktreeFrom: { type: 'string', description: 'Optional base branch/ref for worktree creation (e.g. main or refs/remotes/origin/main)' },
        worktreeName: { type: 'string', description: 'Optional branch/worktree name' },
        provider: { type: 'string' },
        model: { type: 'string' },
        reasoningEffort: { type: 'string', enum: ['low', 'medium', 'high', 'max'], description: "Reasoning effort level (default: 'max'). Strongly recommended: use 'max' for problem-solving and coding (including deepseek-v4.1-flash and deepseek-v4.1-flash-eco); only use 'high', 'medium', or 'low' when strong capability is explicitly not needed." },
        agentPreset: { type: 'string', description: 'dsh agent preset to run the session with (default "worker"; pass "" or "default" to omit)' },
        backend: { type: 'string', enum: ['auto', 'mcode', 'zcode', 'web', 'headless'], description: 'Omit to use configured defaultBackend; or explicitly select mcode, zcode, web, headless, or auto' },
        permissionMode: { type: 'string', description: 'Permission preset (default danger-full-access; options: danger-full-access, workspace-write, read-only, auto)' },
        approvalPolicy: { type: 'string', description: 'Approval policy for headless mode (default never)' },
        addDirs: { type: 'array', items: { type: 'string' } },
        systemPrompt: { type: 'string', description: 'Override preset system prompt' },
        turnTimeoutSeconds: { type: 'number', description: 'Max execution time per turn in seconds (0 = unlimited, defaults to plugin config 0)' },
        timeoutSeconds: { type: 'number', description: 'Wait timeout when mode=sync in seconds (default 600; does NOT abort the running subagent)' },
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
              worktreeProvider: { type: 'string', enum: ['auto', 'dsh', 'local'] },
              worktreeFrom: { type: 'string' },
              worktreeName: { type: 'string' },
              provider: { type: 'string' },
              model: { type: 'string' },
              reasoningEffort: { type: 'string', enum: ['low', 'medium', 'high', 'max'], description: "Reasoning effort level (default: 'max'). Strongly recommended: use 'max' for problem-solving and coding (including deepseek-v4.1-flash and deepseek-v4.1-flash-eco); only use 'high', 'medium', or 'low' when strong capability is explicitly not needed." },
              agentPreset: { type: 'string', description: 'Per-task dsh agent preset (default "worker"; pass "" to omit)' },
              backend: { type: 'string', enum: ['auto', 'mcode', 'zcode', 'web', 'headless'] },
              permissionMode: { type: 'string', description: 'Permission preset (default danger-full-access)' },
              systemPrompt: { type: 'string' },
              turnTimeoutSeconds: { type: 'number', description: 'Max execution time per turn in seconds (0 = unlimited)' },
            },
          },
        },
        mode: { type: 'string', enum: ['async', 'sync'], description: 'async (default) or sync (waits per waitMode)' },
        maxParallel: { type: 'number', description: 'Max concurrent session creations (default 6)' },
        waitMode: { type: 'string', enum: ['any', 'all'], description: 'Used when mode=sync (default all)' },
        agentPreset: { type: 'string', description: 'Default dsh agent preset for tasks that do not set their own' },
        turnTimeoutSeconds: { type: 'number', description: 'Default per-turn execution timeout in seconds for spawned tasks (0 = unlimited)' },
        timeoutSeconds: { type: 'number', description: 'Wait timeout when mode=sync in seconds (default 600; does NOT abort running subagents)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'send_message',
    description: 'Send a follow-up message to an idle/done subagent (new turn) or steer/queue a running subagent. If paused on a single plain ask_user_question (input-required), automatically answers that question and resumes the original turn; for multi-question, multiSelect, approval, or plan-review prompts, surfaces pending details and requires respond_interaction.',
    inputSchema: {
      type: 'object',
      required: ['agent', 'message'],
      properties: {
        agent: { type: 'string', description: 'agentId or unique name' },
        message: { type: 'string' },
        interrupt: { type: 'boolean', description: 'If running, steer immediately (true) or queue (false, default)' },
        wait: { type: 'boolean', description: 'Wait for the resulting turn to finish' },
        turnTimeoutSeconds: { type: 'number', description: 'Max execution time for this turn in seconds (0 = unlimited)' },
        timeoutSeconds: { type: 'number', description: 'Wait timeout when wait=true in seconds (default 600; does NOT abort running subagent)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'respond_interaction',
    description: 'Answer or cancel a pending dsh web interaction (live ask_user_question, timed continued question, plan-review, or approval/request) and resume tracking the subagent turn.',
    inputSchema: {
      type: 'object',
      required: ['agent'],
      properties: {
        agent: { type: 'string', description: 'agentId or unique name' },
        answers: {
          type: 'array',
          description: 'Structured answers per question id for ask_user_question',
          items: {
            type: 'object',
            required: ['id'],
            properties: {
              id: { type: 'string' },
              selected: { type: 'array', items: { type: 'string' } },
              custom: { type: 'string' },
            },
            additionalProperties: false,
          },
        },
        answer: { type: 'string', description: 'Shorthand answer for a single question (matches option label or sends custom text)' },
        decision: { type: 'string', enum: ['approve', 'allowed-once', 'reject', 'rejected', 'cancel', 'cancelled'], description: 'Decision for approval/request prompts' },
        action: { type: 'string', enum: ['answer', 'approve', 'reject', 'cancel'], description: 'Action to perform (default answer/approve)' },
        eventId: { type: 'string', description: 'Optional specific waterfall eventId' },
        callId: { type: 'string', description: 'Optional tool callId (needed when selecting among multiple or continued questions)' },
        kind: { type: 'string', enum: ['question', 'approval'], description: 'Optional interaction kind filter' },
        reason: { type: 'string', description: 'Optional cancellation/rejection reason' },
        wait: { type: 'boolean', description: 'Wait for the resumed turn to finish (default false)' },
        turnTimeoutSeconds: { type: 'number', description: 'Max execution time for the resumed turn in seconds (0 = unlimited)' },
        timeoutSeconds: { type: 'number', description: 'Wait timeout when wait=true in seconds (default 600)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'wait_subagents',
    description: 'Wait without polling for one (any) or all specified subagents (or all running subagents if omitted) to finish. If timedOut:true and your host has a native schedule timer, schedule a wakeup and end your turn (0 tokens) instead of chaining back-to-back wait_subagents calls.',
    inputSchema: {
      type: 'object',
      properties: {
        agents: { type: 'array', items: { type: 'string' }, description: 'agentIds or names; omit to wait on all running subagents' },
        mode: { type: 'string', enum: ['any', 'all'], description: 'default all' },
        timeoutSeconds: { type: 'number', description: 'Max seconds to block this wait call (default 600; returning timedOut:true leaves subagents running)' },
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
        reasoningEffort: { type: 'string', enum: ['low', 'medium', 'high', 'max'], description: "Reasoning effort level (default: 'max'). Strongly recommended: use 'max' for problem-solving and coding (including deepseek-v4.1-flash and deepseek-v4.1-flash-eco); only use 'high', 'medium', or 'low' when strong capability is explicitly not needed." },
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
    description: 'Inspect, diff, merge-check, land, restore, query bases, or clean up a subagent’s isolated git worktree.',
    inputSchema: {
      type: 'object',
      required: ['action', 'agent'],
      properties: {
        action: { type: 'string', enum: ['status', 'diff', 'merge_check', 'land', 'cleanup', 'bases', 'restore'] },
        agent: { type: 'string', description: 'agentId or unique name' },
        strategy: { type: 'string', enum: ['merge', 'squash', 'cherry-pick', 'patch'], description: 'Landing strategy (default merge)' },
        into: { type: 'string', description: 'Target branch name' },
        message: { type: 'string', description: 'Commit message for land' },
        force: { type: 'boolean', description: 'Force cleanup even if dirty' },
        stat: { type: 'boolean', description: 'Return diff stat only' },
        maxBytes: { type: 'number', description: 'Max diff patch bytes (default 200000)' },
        query: { type: 'string', description: 'Optional filter query for action="bases"' },
      },
      additionalProperties: false,
    },
  },
];

export function createDefaultManager({
  home = process.env.DSH_SUBAGENT_HOME || path.join(os.homedir(), '.dsh-subagent'),
} = {}) {
  return new SubagentManager({
    home,
    backends: {
      web: new DshWebClient({ authFile: path.join(home, 'auth.json') }),
      headless: new DshHeadlessClient({ home }),
      zcode: new ZcodeAppServerClient(),
      mcode: new McodeAcpClient(),
    },
    worktrees: new WorktreeManager(),
  });
}

export function createMcpServer({ manager = createDefaultManager(), notify, excludeTools = [] } = {}) {
  const excluded = new Set(Array.isArray(excludeTools) ? excludeTools : [...excludeTools]);
  const visibleTools = excluded.size > 0 ? TOOLS.filter((t) => !excluded.has(t.name)) : TOOLS;

  async function callTool(name, args = {}, meta = {}) {
    if (excluded.has(name)) {
      throw new Error(`Tool "${name}" is disabled on this endpoint`);
    }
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
      case 'configure_models': {
        if (
          args.reset !== undefined ||
          args.enabledModels !== undefined ||
          args.defaultModel !== undefined ||
          args.allowAllModels !== undefined ||
          args.defaultTurnTimeoutSeconds !== undefined ||
          args.defaultBackend !== undefined ||
          args.allowBackendFallback !== undefined
        ) {
          await manager.setModelConfig(args);
        }
        const payload = await manager.getModelsUiPayload({ backend: args.backend });
        const summary = {
          ok: true,
          config: payload.config,
          backend: payload.backend,
          totalCatalogCount: payload.totalCatalogCount,
          enabledCount: payload.enabledCount,
          ...(payload.catalogError ? { catalogError: payload.catalogError } : {}),
        };
        return {
          __mcpResult: true,
          content: [{ type: 'text', text: JSON.stringify(summary) }],
          structuredContent: payload,
        };
      }
      case 'app_save_model_config': {
        await manager.setModelConfig(args);
        const payload = await manager.getModelsUiPayload({ backend: args.backend });
        return {
          __mcpResult: true,
          content: [{ type: 'text', text: JSON.stringify({ ok: true, config: payload.config }) }],
          structuredContent: payload,
        };
      }
      case 'monitor_subagents':
      case 'app_get_monitor_snapshot': {
        const snap = await manager.getMonitorSnapshot({ includeArchived: Boolean(args.includeArchived) });
        return {
          __mcpResult: true,
          content: [{
            type: 'text',
            text: JSON.stringify({
              ok: true,
              defaultBackend: snap.defaultBackend,
              activeAgents: snap.activeAgents,
              totalAgents: snap.totalAgents,
              ...(snap.monitorUrl ? { monitorUrl: snap.monitorUrl } : {}),
            }),
          }],
          structuredContent: snap,
        };
      }
      case 'define_type': return manager.defineType(args);
      case 'list_types': return manager.listTypes();
      case 'invoke': return manager.invoke(args);
      case 'batch_invoke': return manager.batchInvoke(args);
      case 'send_message': return manager.sendMessage(args);
      case 'respond_interaction': return manager.respondInteraction(args);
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
            capabilities: { tools: {}, resources: {} },
            serverInfo: { name: 'dsh-subagent', version: '0.1.0' },
          },
        };
      }
      if (method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} };
      }
      if (method === 'tools/list') {
        return { jsonrpc: '2.0', id, result: { tools: visibleTools } };
      }
      if (method === 'resources/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            resources: [
              {
                uri: MODELS_APP_URI,
                name: 'DSH Subagent Model Settings',
                description: 'Interactive model allowlist and default model configuration UI for dsh-subagent.',
                mimeType: MCP_APP_MIME,
                _meta: { ui: { prefersBorder: false } },
              },
              {
                uri: MONITOR_APP_URI,
                name: 'DSH Subagent Live Monitor',
                description: 'Real-time progress, streaming output, and tool timeline monitor for dispatched subagents.',
                mimeType: MCP_APP_MIME,
                _meta: { ui: { prefersBorder: false } },
              },
            ],
          },
        };
      }
      if (method === 'resources/read') {
        const uri = params?.uri;
        if (uri !== MODELS_APP_URI && uri !== MONITOR_APP_URI) {
          return { jsonrpc: '2.0', id, error: { code: -32002, message: `Resource not found: ${uri}` } };
        }
        const htmlPath = uri === MONITOR_APP_URI
          ? (process.env.DSH_MONITOR_APP_HTML || path.join(PLUGIN_ROOT, 'ui', 'monitor-app.html'))
          : (process.env.DSH_MODELS_APP_HTML || path.join(PLUGIN_ROOT, 'ui', 'models-app.html'));
        const html = await fs.readFile(htmlPath, 'utf8');
        return {
          jsonrpc: '2.0',
          id,
          result: {
            contents: [
              {
                uri,
                mimeType: MCP_APP_MIME,
                text: html,
                _meta: { ui: { prefersBorder: false } },
              },
            ],
          },
        };
      }
      if (method === 'tools/call') {
        const toolName = params?.name;
        const toolArgs = params?.arguments || {};
        const meta = params?._meta || {};
        try {
          const data = await callTool(toolName, toolArgs, meta);
          if (data && data.__mcpResult) {
            return {
              jsonrpc: '2.0',
              id,
              result: {
                content: data.content,
                structuredContent: data.structuredContent,
              },
            };
          }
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
  const manager = createDefaultManager();
  const server = createMcpServer({ manager, notify });
  let liveMonitor = null;
  if (process.env.DSH_DISABLE_LIVE_MONITOR !== '1') {
    liveMonitor = new LiveMonitorServer({ manager });
    liveMonitor.start().catch((err) => {
      process.stderr.write(`[dsh-subagent] live monitor start warning: ${err?.message || err}\n`);
    });
  }
  const cleanup = () => {
    liveMonitor?.close?.().catch(() => {});
    manager.backends?.zcode?.destroy?.().catch(() => {});
    manager.backends?.mcode?.destroy?.().catch(() => {});
  };
  process.once('SIGINT', cleanup);
  process.once('SIGTERM', cleanup);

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
  const manager = createDefaultManager();
  const server = createMcpServer({ manager });
  try {
    const out = await server.callTool(tool, parsed);
    const printable = out && out.__mcpResult ? (out.structuredContent ?? out) : out;
    process.stdout.write(`${JSON.stringify(printable, null, 2)}\n`);
  } finally {
    await manager.backends?.zcode?.destroy?.().catch(() => {});
    await manager.backends?.mcode?.destroy?.().catch(() => {});
  }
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
