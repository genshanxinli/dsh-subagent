// ZcodeAppServerClient: persistent NDJSON RPC backend driving ZCode's bundled
// `zcode.cjs app-server` (ZCode Protocol v1). Zero dependencies, pure Node ESM.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { ZcodeTaskIndexSync } from './zcode-task-index.mjs';

const ZCODE_VALID_MODES = new Set(['yolo', 'build', 'edit', 'plan', 'guarded']);

export function mapPermissionModeToZcode(mode) {
  if (!mode || typeof mode !== 'string') return 'yolo';
  const m = mode.trim().toLowerCase();
  if (ZCODE_VALID_MODES.has(m)) return m;
  if (m === 'danger-full-access' || m === 'auto' || m === 'bypasspermissions') return 'yolo';
  if (m === 'workspace-write') return 'edit';
  if (m === 'read-only') return 'plan';
  return 'yolo';
}

export function mapProviderToZcode(provider) {
  if (!provider || typeof provider !== 'string') return undefined;
  const p = provider.trim();
  if (p === 'opendesign' || p === 'open-design') return 'custom:opendesign';
  return p;
}

export function mapProviderFromZcode(provider) {
  if (!provider || typeof provider !== 'string') return undefined;
  const p = provider.trim();
  if (p === 'custom:opendesign') return 'opendesign';
  return p;
}

export function findZcodeMountDir() {
  try {
    const mounts = fs.readFileSync('/proc/mounts', 'utf8').split('\n');
    for (const line of mounts) {
      if (!line.includes('ZCode')) continue;
      const parts = line.split(' ');
      if (parts[1] && fs.existsSync(path.join(parts[1], 'resources', 'glm', 'zcode.cjs'))) {
        return parts[1];
      }
    }
  } catch {
    /* non-Linux or unreadable /proc/mounts */
  }
  return null;
}

export function resolveZcodeCli(preferredPath, { autoDiscover = true } = {}) {
  const explicit = preferredPath || process.env.ZCODE_CLI;
  if (explicit) {
    return fs.existsSync(explicit) ? explicit : null;
  }
  if (!autoDiscover) return null;
  const mountDir = findZcodeMountDir();
  if (mountDir) {
    const cli = path.join(mountDir, 'resources', 'glm', 'zcode.cjs');
    if (fs.existsSync(cli)) return cli;
  }
  return null;
}

function findFileRecursive(dir, targetName, maxDepth = 5, depth = 0) {
  if (depth > maxDepth || !dir || !fs.existsSync(dir)) return null;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isFile() && e.name === targetName) return full;
    if (e.isDirectory()) {
      const hit = findFileRecursive(full, targetName, maxDepth, depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

export function resolveZcodeBuiltinConfig(preferredPath) {
  if (preferredPath) return preferredPath;
  if (process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE) return process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE;
  const base = path.join(os.homedir(), '.zcode', 'v2', 'runtime', 'provider');
  return findFileRecursive(base, 'zcode-builtin.json', 5);
}

export function resolveZcodePersonalConfig(preferredPath) {
  if (preferredPath) return preferredPath;
  if (process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE) return process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE;
  const p = path.join(os.homedir(), '.zcode', 'v2', 'provider_config.json');
  return fs.existsSync(p) ? p : null;
}

export function parseZcodeProviderModels(configPath) {
  if (!configPath || !fs.existsSync(configPath)) return [];
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch {
    return [];
  }
  const results = [];
  const seen = new Set();

  const addModel = (providerId, m, reasoningEfforts) => {
    const modelId = typeof m === 'string' ? m : (m?.id || m?.modelId);
    if (!modelId) return;
    const provider = mapProviderFromZcode(providerId) || 'zcode';
    const key = `${provider}/${modelId}`;
    if (seen.has(key)) return;
    seen.add(key);
    const efforts = Array.isArray(reasoningEfforts) && reasoningEfforts.length > 0
      ? reasoningEfforts
      : ['off', 'low', 'medium', 'high'];
    results.push({
      provider,
      zcodeProvider: providerId || undefined,
      model: modelId,
      name: (typeof m === 'object' && m?.name) || modelId,
      reasoningEfforts: efforts,
    });
  };

  // ZCode v2 schema: config.providerConfigRules.providerRules + config.modelConfigRules.{manualProviderModelRules,providerModelRules}
  const cfg = raw?.config && typeof raw.config === 'object' ? raw.config : raw;
  const providerRules = cfg?.providerConfigRules?.providerRules;
  const modelRules = [
    ...(Array.isArray(cfg?.modelConfigRules?.manualProviderModelRules) ? cfg.modelConfigRules.manualProviderModelRules : []),
    ...(Array.isArray(cfg?.modelConfigRules?.providerModelRules) ? cfg.modelConfigRules.providerModelRules : []),
  ];
  if (Array.isArray(providerRules) || modelRules.length > 0) {
    const ruleByKey = new Map();
    for (const r of modelRules) {
      if (!r || typeof r !== 'object' || !r.modelId) continue;
      const pid = r.providerId || 'zcode';
      ruleByKey.set(`${pid}::${r.modelId}`, r);
    }
    if (Array.isArray(providerRules)) {
      for (const pr of providerRules) {
        if (!pr || pr.enabled === false) continue;
        const pid = pr.providerId;
        const ids = pr.config?.personalModelIds;
        if (!Array.isArray(ids)) continue;
        for (const modelId of ids) {
          const rule = ruleByKey.get(`${pid}::${modelId}`);
          if (rule?.config?.enabled === false) continue;
          const efforts = rule?.config?.optionSpecs?.reasoningLevel?.values;
          addModel(pid, modelId, efforts);
        }
      }
    }
    for (const r of modelRules) {
      if (!r || !r.modelId || r.config?.enabled === false) continue;
      const efforts = r.config?.optionSpecs?.reasoningLevel?.values;
      addModel(r.providerId, r.modelId, efforts);
    }
    if (results.length > 0) return results;
  }

  const walk = (node, currentProvider = null, depth = 0) => {
    if (!node || typeof node !== 'object' || depth > 7) return;
    if (Array.isArray(node)) {
      for (const item of node) {
        if (item && typeof item === 'object' && (item.id || item.modelId) && !item.models && !item.providerId) {
          addModel(currentProvider, item);
        } else {
          walk(item, currentProvider, depth + 1);
        }
      }
      return;
    }
    const nextProvider = node.providerId || currentProvider;
    if (Array.isArray(node.models)) {
      for (const m of node.models) addModel(nextProvider, m);
    }
    for (const [k, v] of Object.entries(node)) {
      if (k === 'models' || /key|token|secret|auth/i.test(k)) continue;
      if (v && typeof v === 'object') walk(v, nextProvider, depth + 1);
    }
  };

  walk(raw);
  return results;
}

function extractMessageText(msg) {
  if (!msg || typeof msg !== 'object') return '';
  if (typeof msg.text === 'string') return msg.text;
  if (Array.isArray(msg.parts)) {
    return msg.parts
      .filter((p) => p && (p.type === 'text' || typeof p.text === 'string') && p.type !== 'reasoning')
      .map((p) => p.text || '')
      .join('');
  }
  if (typeof msg.content === 'string') return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .filter((b) => b && (b.type === 'text' || typeof b.text === 'string'))
      .map((b) => b.text || '')
      .join('');
  }
  return '';
}

function normalizeMessages(rawMessages = []) {
  if (!Array.isArray(rawMessages)) return [];
  return rawMessages.map((m) => ({
    role: m?.info?.role || m?.role || 'unknown',
    text: extractMessageText(m),
    id: m?.info?.messageId || m?.id || undefined,
  }));
}

function normalizeUsage(u) {
  if (!u || typeof u !== 'object') return null;
  return {
    inputTokens: Number(u.inputTokens || 0),
    outputTokens: Number(u.outputTokens || 0),
    totalTokens: Number(u.totalTokens || (Number(u.inputTokens || 0) + Number(u.outputTokens || 0))),
    ...(u.reasoningTokens !== undefined ? { reasoningTokens: Number(u.reasoningTokens || 0) } : {}),
    ...(u.cacheReadTokens !== undefined ? { cacheReadTokens: Number(u.cacheReadTokens || 0) } : {}),
    ...(u.cacheCreationTokens !== undefined ? { cacheCreationTokens: Number(u.cacheCreationTokens || 0) } : {}),
  };
}

export class ZcodeAppServerClient {
  constructor({
    cliPath,
    nodePath = process.execPath,
    builtinConfigPath,
    personalConfigPath,
    autoDiscover = true,
    env = {},
    startupTimeoutMs = 15000,
    rpcTimeoutMs = 60000,
    syncTasksIndex,
    tasksIndexPath,
    defaultWorkspacePath,
  } = {}) {
    this.kind = 'zcode';
    this._preferredCli = cliPath;
    this._nodePath = nodePath;
    this._preferredBuiltin = builtinConfigPath;
    this._preferredPersonal = personalConfigPath;
    this._autoDiscover = autoDiscover;
    this._extraEnv = env;
    this._startupTimeoutMs = startupTimeoutMs;
    this._rpcTimeoutMs = rpcTimeoutMs;
    this._taskIndex = new ZcodeTaskIndexSync({
      enabled: syncTasksIndex,
      dbPath: tasksIndexPath,
      defaultWorkspacePath,
    });

    this._proc = null;
    this._rl = null;
    this._starting = null;
    this._rpcSeq = 0;
    this._pendingRpcs = new Map();
    this._sessions = new Map();
    this._versionCache = null;
  }

  _resolveCli() {
    return resolveZcodeCli(this._preferredCli, { autoDiscover: this._autoDiscover });
  }

  _buildEnv(cliPath) {
    const builtinCfg = resolveZcodeBuiltinConfig(this._preferredBuiltin);
    const personalCfg = resolveZcodePersonalConfig(this._preferredPersonal);
    const out = { ...process.env, ...this._extraEnv };
    if (builtinCfg) out.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = builtinCfg;
    if (personalCfg) out.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = personalCfg;

    // Attach bundled rg/bfs if running from an AppImage mount
    if (cliPath) {
      const mountRoot = path.resolve(path.dirname(cliPath), '..', '..');
      const rg = path.join(mountRoot, 'resources', 'tools', 'ripgrep', 'rg');
      const bfs = path.join(mountRoot, 'resources', 'tools', 'bfs', 'bfs');
      if (!out.ZCODE_RG_BINARY && fs.existsSync(rg)) out.ZCODE_RG_BINARY = rg;
      if (!out.ZCODE_BFS_BINARY && fs.existsSync(bfs)) out.ZCODE_BFS_BINARY = bfs;
    }
    return out;
  }

  async available() {
    const cli = this._resolveCli();
    if (!cli) {
      return { ok: false, reason: 'zcode CLI not found (start ZCode Desktop or set ZCODE_CLI)' };
    }
    const builtinCfg = resolveZcodeBuiltinConfig(this._preferredBuiltin);
    if (!builtinCfg || !fs.existsSync(builtinCfg)) {
      return { ok: false, cliPath: cli, reason: 'ZCode built-in provider config not found (ZCODE_BUILTIN_PROVIDER_CONFIG_FILE)' };
    }
    if (!this._versionCache) {
      try {
        const ver = execFileSync(this._nodePath, [cli, '--version'], {
          encoding: 'utf8',
          timeout: 5000,
          env: this._buildEnv(cli),
        }).trim();
        this._versionCache = ver || 'unknown';
      } catch {
        this._versionCache = 'unknown';
      }
    }
    return { ok: true, cliPath: cli, version: this._versionCache };
  }

  async listModels() {
    const personalCfg = resolveZcodePersonalConfig(this._preferredPersonal);
    const models = parseZcodeProviderModels(personalCfg);
    if (models.length > 0) return models;
    return [
      { provider: 'opendesign', zcodeProvider: 'custom:opendesign', model: 'deepseek-v4.1-flash', name: 'deepseek-v4.1-flash', reasoningEfforts: ['off', 'low', 'medium', 'high', 'max'] },
      { provider: 'opendesign', zcodeProvider: 'custom:opendesign', model: 'deepseek-v4.1-flash-eco', name: 'deepseek-v4.1-flash-eco', reasoningEfforts: ['off', 'low', 'medium', 'high', 'max'] },
    ];
  }

  async _ensureStarted() {
    if (this._proc && this._proc.exitCode === null && !this._proc.killed) {
      return;
    }
    if (this._starting) return this._starting;

    const cli = this._resolveCli();
    if (!cli) throw new Error('zcode CLI not found (start ZCode Desktop or set ZCODE_CLI)');

    this._starting = new Promise((resolve, reject) => {
      const env = this._buildEnv(cli);
      const proc = spawn(this._nodePath, [cli, 'app-server'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env,
      });
      this._proc = proc;

      let settled = false;
      let stderrBuf = '';
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this._starting = null;
        try { proc.kill('SIGTERM'); } catch {}
        reject(new Error(`zcode app-server startup timed out after ${this._startupTimeoutMs}ms${stderrBuf ? `: ${stderrBuf.trim()}` : ''}`));
      }, this._startupTimeoutMs);

      const finishReady = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this._starting = null;
        resolve();
      };

      proc.stderr.on('data', (chunk) => {
        stderrBuf += chunk.toString('utf8');
        if (stderrBuf.length > 4096) stderrBuf = stderrBuf.slice(-4096);
      });

      const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
      this._rl = rl;
      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg;
        try {
          msg = JSON.parse(trimmed);
        } catch {
          return;
        }
        if (msg.method === 'startup/storageState' && msg.params?.phase === 'ready') {
          finishReady();
          return;
        }
        this._handleIncoming(msg);
      });

      const handleExit = (code, signal) => {
        const reason = `zcode app-server exited (code=${code}, signal=${signal})${stderrBuf ? `: ${stderrBuf.trim()}` : ''}`;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this._starting = null;
          reject(new Error(reason));
        }
        if (this._proc === proc) {
          this._proc = null;
          this._rl = null;
        }
        for (const [, pending] of this._pendingRpcs.entries()) {
          clearTimeout(pending.timer);
          pending.reject(new Error(reason));
        }
        this._pendingRpcs.clear();
        for (const sess of this._sessions.values()) {
          if (sess.activeTurn) {
            const turn = sess.activeTurn;
            sess.activeTurn = null;
            sess.state = 'error';
            turn.finish({ finalText: sess.lastText || '', reason: 'error', error: reason, usage: sess.usage });
          }
        }
      };

      proc.on('error', (err) => handleExit(null, err.message));
      proc.on('close', handleExit);
    });

    return this._starting;
  }

  _writeRaw(obj) {
    if (!this._proc || !this._proc.stdin?.writable) {
      throw new Error('zcode app-server stdin is not writable');
    }
    this._proc.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  async _rpc(method, params = {}, { timeoutMs = this._rpcTimeoutMs } = {}) {
    await this._ensureStarted();
    const id = `zc-${++this._rpcSeq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pendingRpcs.delete(id);
        reject(new Error(`zcode RPC ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this._pendingRpcs.set(id, { resolve, reject, timer });
      try {
        this._writeRaw({ id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this._pendingRpcs.delete(id);
        reject(err);
      }
    });
  }

  _handleIncoming(msg) {
    // 1. Server -> client reverse RPC request
    if (msg.method && msg.id !== undefined) {
      let result = {};
      if (msg.method === 'session/requestRuntimePreferences') {
        result = { nativeSearchEnhancementsEnabled: true };
      }
      try {
        this._writeRaw({ id: msg.id, result });
      } catch {
        /* ignore write failure during shutdown */
      }
      return;
    }

    // 2. Response to our RPC request
    if (msg.id !== undefined && !msg.method) {
      const pending = this._pendingRpcs.get(msg.id);
      if (!pending) return;
      this._pendingRpcs.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) {
        const err = new Error(msg.error.message || `zcode RPC error (${msg.error.code})`);
        err.code = msg.error.data?.code || msg.error.code;
        err.data = msg.error.data;
        pending.reject(err);
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // 3. Server notification
    if (msg.method) {
      this._handleNotification(msg.method, msg.params || {});
    }
  }

  _handleNotification(method, params) {
    const sessionId = params.sessionId || params.session?.sessionId;
    if (!sessionId) return;
    const sess = this._sessions.get(sessionId);
    if (!sess) return;

    const emit = (ev) => {
      try {
        sess.activeTurn?.onEvent?.(ev);
      } catch {
        /* ignore listener errors */
      }
    };

    if (method === 'state.updated') {
      const st = params.patch?.status;
      if (st === 'running') {
        sess.state = 'running';
        emit({ type: 'status', state: 'running' });
      } else if (st === 'idle' && !sess.activeTurn) {
        sess.state = 'idle';
      }
      return;
    }

    if (method === 'session/event') {
      const ev = params.event || params;
      const t = ev?.type;
      if (t === 'tool_call_start' || t === 'tool_use' || t === 'tool.started') {
        emit({
          type: 'tool_call',
          status: 'started',
          callId: ev.callId || ev.id,
          name: ev.toolName || ev.name || 'tool',
          args: ev.args || ev.input,
        });
      } else if (t === 'tool_call_end' || t === 'tool_result' || t === 'tool.completed') {
        emit({
          type: 'tool_call',
          status: ev.status === 'error' || ev.isError ? 'error' : 'done',
          callId: ev.callId || ev.id,
          name: ev.toolName || ev.name || 'tool',
          output: ev.output || ev.result,
        });
      } else if ((t === 'text_delta' || t === 'assistant_delta') && typeof ev.text === 'string') {
        sess.streamedText += ev.text;
        emit({ type: 'text', delta: ev.text });
      }
      return;
    }

    if (method === 'v4/telemetry/event') {
      const kind = params.kind;
      if (kind === 'turn.started') {
        if (sess.activeTurn && params.turnId) sess.activeTurn.turnId = params.turnId;
        emit({ type: 'status', state: 'running' });
      } else if (kind === 'stream.chunk') {
        const text = params.text || params.delta || '';
        if (params.channel === 'reasoning') {
          if (text) emit({ type: 'reasoning', delta: text });
        } else if (text) {
          sess.streamedText += text;
          emit({ type: 'text', delta: text });
        }
      } else if (kind === 'usage.delta' && params.usage) {
        const norm = normalizeUsage(params.usage);
        if (norm) {
          sess.usage = norm;
          emit({ type: 'usage', ...norm, usage: norm });
        }
      } else if (kind === 'turn.terminal') {
        const status = params.status || 'success';
        const reason =
          status === 'success' || status === 'completed'
            ? 'completed'
            : status === 'aborted' || status === 'cancelled'
              ? 'aborted'
              : 'error';
        const errMsg = params.error?.message || params.message || (reason === 'error' ? `zcode turn failed (${status})` : null);
        this._settleTurn(sess, { reason, error: errMsg });
      }
      return;
    }

    if (method === 'computer-use/operation-event' && params.kind === 'turn-completed') {
      // Fallback completion signal if v4/telemetry turn.terminal doesn't arrive first
      if (sess.activeTurn && !sess.activeTurn.settling) {
        sess.activeTurn.fallbackTimer = setTimeout(() => {
          if (sess.activeTurn && !sess.activeTurn.settling) {
            this._settleTurn(sess, { reason: 'completed', error: null });
          }
        }, 150);
      }
    }
  }

  _settleTurn(sess, { reason, error }) {
    const turn = sess.activeTurn;
    if (!turn || turn.settling) return;
    turn.settling = true;
    if (turn.fallbackTimer) clearTimeout(turn.fallbackTimer);
    if (turn.timeoutTimer) clearTimeout(turn.timeoutTimer);

    (async () => {
      let finalText = sess.streamedText || '';
      let usage = sess.usage;
      try {
        const msgs = await this.getMessages(sess.sessionId, { limit: 20 });
        const lastAssistant = [...msgs].reverse().find((m) => m.role === 'assistant' && m.text);
        if (lastAssistant?.text) finalText = lastAssistant.text;
      } catch {
        /* keep streamedText */
      }
      try {
        const uRes = await this._rpc('session/usage', { sessionId: sess.sessionId }, { timeoutMs: 5000 });
        const norm = normalizeUsage(uRes);
        if (norm) usage = norm;
      } catch {
        /* keep delta usage */
      }

      sess.lastText = finalText;
      sess.usage = usage;
      sess.turnCount += 1;
      sess.state = reason === 'error' ? 'error' : 'idle';
      if (sess.activeTurn === turn) sess.activeTurn = null;

      const zStatus = reason === 'completed' ? 'completed' : reason === 'aborted' ? 'stopped' : 'error';
      await this._taskIndex.updateSession(sess.sessionId, {
        status: zStatus,
        lastOutcome: zStatus,
        lastText: finalText,
      });

      try {
        if (usage) turn.onEvent?.({ type: 'usage', ...usage, usage });
        turn.onEvent?.({ type: 'turn_end', reason, finalText, ...(error ? { error } : {}) });
      } catch {
        /* ignore */
      }
      turn.finish({
        finalText,
        reason,
        ...(error ? { error } : {}),
        ...(usage ? { usage } : {}),
      });
    })();
  }

  async _applyModel(sessionId, { provider, model, reasoningEffort }) {
    if (!model) return null;
    const zProvider = mapProviderToZcode(provider) || 'custom:opendesign';
    const desiredEffort = reasoningEffort || 'low';
    const candidates = [
      { providerId: zProvider, modelId: model, options: { reasoningLevel: desiredEffort } },
      ...(desiredEffort !== 'low' ? [{ providerId: zProvider, modelId: model, options: { reasoningLevel: 'low' } }] : []),
      { providerId: zProvider, modelId: model, options: { reasoningLevel: 'off' } },
      { providerId: zProvider, modelId: model },
    ];
    let lastErr = null;
    for (const candidate of candidates) {
      try {
        const res = await this._rpc('session/setModel', { sessionId, model: candidate });
        const chosen = res?.session?.model || candidate;
        return {
          provider: mapProviderFromZcode(chosen.providerId) || provider || 'opendesign',
          model: chosen.modelId || model,
          ...(chosen.options?.reasoningLevel ? { reasoningEffort: chosen.options.reasoningLevel } : {}),
        };
      } catch (err) {
        lastErr = err;
        if (!/reasoning/i.test(err.message || '')) break;
      }
    }
    throw lastErr || new Error(`Failed to set model ${provider}/${model}`);
  }

  async createSession({
    cwd = process.cwd(),
    provider,
    model,
    reasoningEffort,
    permissionMode,
    title,
  } = {}) {
    const absCwd = path.resolve(cwd || process.cwd());
    const created = await this._rpc('session/create', {
      workspace: { workspaceKey: absCwd, workspacePath: absCwd },
    });
    const sessionId = created?.session?.sessionId;
    if (!sessionId) throw new Error('zcode session/create returned no sessionId');

    const warnings = [];
    try {
      await this._rpc('session/subscribe', { sessionId, deliveryKind: 'desktop-continuous' });
    } catch (err) {
      warnings.push(`zcode subscribe warning: ${err.message}`);
    }

    const zMode = mapPermissionModeToZcode(permissionMode);
    try {
      await this._rpc('session/setMode', { sessionId, mode: zMode });
    } catch (err) {
      warnings.push(`zcode setMode(${zMode}) warning: ${err.message}`);
    }

    let selectedModel = created?.session?.model
      ? {
          provider: mapProviderFromZcode(created.session.model.providerId) || 'opendesign',
          model: created.session.model.modelId,
          ...(created.session.model.options?.reasoningLevel ? { reasoningEffort: created.session.model.options.reasoningLevel } : {}),
        }
      : null;

    if (model) {
      try {
        selectedModel = await this._applyModel(sessionId, { provider, model, reasoningEffort });
      } catch (err) {
        warnings.push(`zcode setModel(${provider ? `${provider}/` : ''}${model}) failed: ${err.message}; using session default`);
      }
    } else if (reasoningEffort) {
      try {
        await this._rpc('session/setThoughtLevel', { sessionId, thoughtLevel: reasoningEffort });
      } catch {
        /* best effort */
      }
    }

    this._sessions.set(sessionId, {
      sessionId,
      cwd: absCwd,
      mode: zMode,
      model: selectedModel,
      state: 'idle',
      lastText: '',
      streamedText: '',
      turnCount: 0,
      usage: null,
      activeTurn: null,
    });

    await this._taskIndex.upsertSession({
      sessionId,
      cwd: absCwd,
      title,
      mode: zMode,
      provider: selectedModel?.provider || provider,
      model: selectedModel?.model || model,
      reasoningEffort: selectedModel?.reasoningEffort || reasoningEffort,
      status: 'running',
    });

    return {
      sessionId,
      model: selectedModel,
      ...(warnings.length ? { warnings } : {}),
    };
  }

  async sendPrompt(sessionId, text, { onEvent, timeoutMs = 0 } = {}) {
    const sess = this._sessions.get(sessionId);
    if (!sess) throw new Error(`Unknown zcode session "${sessionId}"`);

    sess.state = 'running';
    sess.streamedText = '';
    this._taskIndex.updateSession(sessionId, { status: 'running' }).catch(() => {});

    let finish;
    const done = new Promise((resolve) => {
      finish = resolve;
    });

    const turn = {
      turnId: null,
      onEvent,
      finish,
      settling: false,
      fallbackTimer: null,
      timeoutTimer: null,
    };
    sess.activeTurn = turn;

    if (timeoutMs > 0) {
      turn.timeoutTimer = setTimeout(() => {
        if (sess.activeTurn === turn && !turn.settling) {
          this.abort(sessionId).catch(() => {});
          this._settleTurn(sess, { reason: 'timeout', error: `Turn timed out after ${timeoutMs}ms` });
        }
      }, timeoutMs);
    }

    try {
      await this._rpc('session/send', { sessionId, content: text });
    } catch (err) {
      if (turn.timeoutTimer) clearTimeout(turn.timeoutTimer);
      sess.activeTurn = null;
      sess.state = 'error';
      await this._taskIndex.updateSession(sessionId, { status: 'error', lastOutcome: 'error' });
      finish({ finalText: '', reason: 'error', error: err.message });
    }

    return { done };
  }

  async getState(sessionId) {
    const sess = this._sessions.get(sessionId);
    if (!sess) return { state: 'idle', lastText: '', turnCount: 0 };
    return {
      state: sess.state,
      lastText: sess.lastText,
      turnCount: sess.turnCount,
      ...(sess.usage ? { usage: sess.usage } : {}),
    };
  }

  async getMessages(sessionId, { limit = 50 } = {}) {
    const res = await this._rpc('session/messages', { sessionId });
    const list = normalizeMessages(res?.messages || []);
    return limit > 0 && list.length > limit ? list.slice(-limit) : list;
  }

  async setModel(sessionId, { provider, model, reasoningEffort }) {
    const updated = await this._applyModel(sessionId, { provider, model, reasoningEffort });
    const sess = this._sessions.get(sessionId);
    if (sess && updated) sess.model = updated;
    if (updated) {
      await this._taskIndex.updateSession(sessionId, {
        provider: updated.provider,
        model: updated.model,
        reasoningEffort: updated.reasoningEffort,
      });
    }
    return updated;
  }

  async abort(sessionId) {
    try {
      await this._rpc('session/stop', { sessionId }, { timeoutMs: 10000 });
    } catch {
      /* best effort */
    }
    const sess = this._sessions.get(sessionId);
    if (sess?.activeTurn && !sess.activeTurn.settling) {
      this._settleTurn(sess, { reason: 'aborted', error: null });
    }
    return { aborted: true };
  }

  async steer(sessionId, text) {
    await this.abort(sessionId);
    const { done } = await this.sendPrompt(sessionId, text);
    return { steered: true, done };
  }

  async close(sessionId) {
    const sess = this._sessions.get(sessionId);
    if (sess?.activeTurn && !sess.activeTurn.settling) {
      this._settleTurn(sess, { reason: 'aborted', error: null });
    }
    this._sessions.delete(sessionId);
    if (this._proc && this._proc.exitCode === null) {
      try {
        await this._rpc('session/close', { sessionId }, { timeoutMs: 5000 });
      } catch {
        /* ignore close errors */
      }
    }
    return { closed: true };
  }

  async destroy() {
    for (const sid of [...this._sessions.keys()]) {
      await this.close(sid).catch(() => {});
    }
    if (this._rl) {
      try { this._rl.close(); } catch {}
      this._rl = null;
    }
    if (this._proc) {
      const p = this._proc;
      this._proc = null;
      try { p.kill('SIGTERM'); } catch {}
    }
  }
}

export default ZcodeAppServerClient;
