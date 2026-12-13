import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

export function mapPermissionModeToMcode(mode) {
  if (!mode) return 'bypassPermissions';
  const m = String(mode).trim().toLowerCase();
  if (m === 'bypass' || m === 'bypasspermissions' || m === 'full' || m === 'yolo' || m === 'off') {
    return 'bypassPermissions';
  }
  if (m === 'auto' || m === 'smart' || m === 'accept_edits' || m === 'acceptedits') {
    return 'auto';
  }
  if (m === 'default' || m === 'ask' || m === 'plan') {
    return 'default';
  }
  return 'bypassPermissions';
}

export function mapProviderToMcode(provider) {
  if (!provider) return null;
  const p = String(provider).trim();
  if (!p) return null;
  if (p === 'minimax' || p.startsWith('custom_provider:')) return p;
  if (p.startsWith('custom:')) return `custom_provider:${p.slice('custom:'.length)}`;
  if (p === 'opendesign') return 'custom_provider:opendesign';
  return `custom_provider:${p}`;
}

export function mapProviderFromMcode(provider) {
  if (!provider) return null;
  const p = String(provider).trim();
  if (!p) return null;
  if (p.startsWith('custom_provider:')) return p.slice('custom_provider:'.length);
  if (p.startsWith('custom:')) return p.slice('custom:'.length);
  return p;
}

function splitMcodeModelId(rawId) {
  if (!rawId || typeof rawId !== 'string') return { provider: null, model: null };
  const idx = rawId.indexOf('/');
  if (idx < 0) return { provider: null, model: rawId };
  return {
    provider: mapProviderFromMcode(rawId.slice(0, idx)),
    model: rawId.slice(idx + 1),
  };
}

export function parseMcodeSessionModels(availableModels = []) {
  if (!Array.isArray(availableModels)) return [];
  const seen = new Set();
  const out = [];
  for (const item of availableModels) {
    if (!item || typeof item !== 'object') continue;
    const rawId = item.modelId || item.id || '';
    const meta = item._meta?.['minimax-code/model'] || {};
    const split = splitMcodeModelId(rawId);
    const provider = mapProviderFromMcode(meta.providerId) || split.provider || 'minimax';
    const model = meta.modelId || split.model || rawId;
    if (!model) continue;

    // Preserve variant suffix (e.g. MiniMax-M3#thinking) when present in rawId
    const effectiveModel = split.model && split.model.includes('#') ? split.model : model;
    const key = `${provider}/${effectiveModel}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const effortOptions = Array.isArray(meta.thinking?.effortOptions)
      ? meta.thinking.effortOptions.map(String)
      : undefined;

    out.push({
      provider,
      model: effectiveModel,
      name: item.name || effectiveModel,
      ...(item.description ? { description: item.description } : {}),
      ...(meta.providerName ? { providerName: meta.providerName } : {}),
      ...(Number.isFinite(meta.contextLimit) ? { contextWindow: meta.contextLimit } : {}),
      ...(effortOptions?.length ? { reasoningEfforts: effortOptions } : {}),
      rawModelId: rawId || `${mapProviderToMcode(provider) || provider}/${effectiveModel}`,
    });
  }
  return out;
}

function isExecutableFile(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveMcodeCli(preferredPath, { autoDiscover = true } = {}) {
  const explicit = preferredPath || process.env.MCODE_CLI_PATH || '';
  if (explicit) {
    return isExecutableFile(explicit) ? explicit : null;
  }
  if (!autoDiscover) return null;

  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = path.join(dir, 'mcode');
    if (isExecutableFile(candidate)) return candidate;
  }

  const home = os.homedir();
  const fallbacks = [
    path.join(home, '.local', 'bin', 'mcode'),
    path.join(home, '.npm-global', 'bin', 'mcode'),
    '/usr/local/bin/mcode',
  ];
  for (const candidate of fallbacks) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function normalizeUsage(u) {
  if (!u || typeof u !== 'object') return null;
  const inputTokens = u.inputTokens ?? u.input_tokens ?? u.promptTokens;
  const outputTokens = u.outputTokens ?? u.output_tokens ?? u.completionTokens;
  const cachedReadTokens = u.cachedReadTokens ?? u.cacheReadTokens ?? u.cache_read_tokens;
  const cachedWriteTokens = u.cachedWriteTokens ?? u.cacheWriteTokens ?? u.cache_write_tokens;
  const thoughtTokens = u.thoughtTokens ?? u.reasoningTokens ?? u.reasoning_tokens;
  const totalTokens =
    u.totalTokens ??
    u.total_tokens ??
    u.used ??
    (Number.isFinite(inputTokens) && Number.isFinite(outputTokens)
      ? inputTokens + outputTokens + (cachedReadTokens || 0) + (cachedWriteTokens || 0)
      : undefined);

  if (
    !Number.isFinite(inputTokens) &&
    !Number.isFinite(outputTokens) &&
    !Number.isFinite(totalTokens)
  ) {
    return null;
  }

  return {
    ...(Number.isFinite(inputTokens) ? { inputTokens } : {}),
    ...(Number.isFinite(outputTokens) ? { outputTokens } : {}),
    ...(Number.isFinite(totalTokens) ? { totalTokens } : {}),
    ...(Number.isFinite(cachedReadTokens) ? { cacheReadTokens: cachedReadTokens } : {}),
    ...(Number.isFinite(cachedWriteTokens) ? { cacheWriteTokens: cachedWriteTokens } : {}),
    ...(Number.isFinite(thoughtTokens) ? { reasoningTokens: thoughtTokens } : {}),
    ...(Number.isFinite(u.size) ? { contextWindow: u.size } : {}),
  };
}

function extractChunkText(content) {
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(extractChunkText).join('');
  if (typeof content === 'object') {
    if (typeof content.text === 'string') return content.text;
    if (content.content) return extractChunkText(content.content);
  }
  return '';
}

export class McodeAcpClient {
  constructor({
    cliPath,
    autoDiscover = true,
    profile,
    rpcTimeoutMs = 30000,
    initTimeoutMs = 20000,
    env = {},
  } = {}) {
    this._preferredCliPath = cliPath || null;
    this._autoDiscover = autoDiscover;
    this._profile = profile || process.env.MCODE_PROFILE || null;
    this._rpcTimeoutMs = rpcTimeoutMs;
    this._initTimeoutMs = initTimeoutMs;
    this._extraEnv = env;

    this._proc = null;
    this._rl = null;
    this._startPromise = null;
    this._nextId = 1;
    this._pending = new Map();
    this._sessions = new Map();
    this._cachedModels = null;
    this._agentInfo = null;
    this._stderrTail = [];
  }

  _resolveCli() {
    return resolveMcodeCli(this._preferredCliPath, { autoDiscover: this._autoDiscover });
  }

  async available() {
    const cliPath = this._resolveCli();
    if (!cliPath) {
      return {
        ok: false,
        reason: 'mcode CLI not found in PATH or MCODE_CLI_PATH',
      };
    }
    return {
      ok: true,
      cliPath,
      ...(this._agentInfo?.version ? { version: this._agentInfo.version } : {}),
    };
  }

  async _ensureStarted() {
    if (this._proc && this._proc.exitCode === null) return;
    if (this._startPromise) return this._startPromise;

    this._startPromise = (async () => {
      const cliPath = this._resolveCli();
      if (!cliPath) {
        throw new Error('mcode CLI not found in PATH or MCODE_CLI_PATH');
      }

      const args = ['acp'];
      if (this._profile) args.push('--profile', this._profile);

      const proc = spawn(cliPath, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, ...this._extraEnv },
      });
      this._proc = proc;
      this._stderrTail = [];

      proc.stderr.on('data', (chunk) => {
        const text = chunk.toString('utf8').trim();
        if (!text) return;
        this._stderrTail.push(text);
        if (this._stderrTail.length > 20) this._stderrTail.shift();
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
        this._handleIncoming(msg);
      });

      const onExit = (code, signal) => {
        if (this._proc !== proc) return;
        this._proc = null;
        if (this._rl === rl) {
          try { rl.close(); } catch {}
          this._rl = null;
        }
        const reasonText = `mcode acp exited (code=${code}, signal=${signal})${
          this._stderrTail.length ? `: ${this._stderrTail.slice(-3).join(' | ')}` : ''
        }`;
        for (const [, p] of this._pending) {
          clearTimeout(p.timer);
          p.reject(new Error(reasonText));
        }
        this._pending.clear();

        for (const [, sess] of this._sessions) {
          if (sess.activeTurn && !sess.activeTurn.settling) {
            this._settleTurn(sess, sess.activeTurn, { reason: 'error', error: reasonText });
          }
        }
      };

      proc.once('exit', onExit);
      proc.once('error', (err) => {
        onExit(null, err.message);
      });

      const initRes = await this._rpcRaw(
        'initialize',
        { protocolVersion: 1, clientCapabilities: {} },
        { timeoutMs: this._initTimeoutMs },
      );
      this._agentInfo = initRes?.agentInfo || null;
    })();

    try {
      await this._startPromise;
    } finally {
      this._startPromise = null;
    }
  }

  _writeRaw(obj) {
    if (!this._proc || !this._proc.stdin || this._proc.stdin.destroyed) {
      throw new Error('mcode acp stdin is not writable');
    }
    this._proc.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  _rpcRaw(method, params = {}, { timeoutMs = this._rpcTimeoutMs } = {}) {
    return new Promise((resolve, reject) => {
      const id = this._nextId++;
      const timer = timeoutMs > 0
        ? setTimeout(() => {
            this._pending.delete(id);
            reject(new Error(`mcode acp RPC "${method}" timed out after ${timeoutMs}ms`));
          }, timeoutMs)
        : null;
      this._pending.set(id, { resolve, reject, timer, method });
      try {
        this._writeRaw({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        if (timer) clearTimeout(timer);
        this._pending.delete(id);
        reject(err);
      }
    });
  }

  async _rpc(method, params = {}, opts = {}) {
    await this._ensureStarted();
    return this._rpcRaw(method, params, opts);
  }

  _notify(method, params = {}) {
    if (!this._proc || this._proc.exitCode !== null) return;
    try {
      this._writeRaw({ jsonrpc: '2.0', method, params });
    } catch {
      /* ignore */
    }
  }

  _handleIncoming(msg) {
    if (!msg || typeof msg !== 'object') return;

    // Response to our request
    if (msg.id !== undefined && msg.id !== null && !msg.method) {
      const pending = this._pending.get(msg.id);
      if (!pending) return;
      this._pending.delete(msg.id);
      if (pending.timer) clearTimeout(pending.timer);
      if (msg.error) {
        const err = new Error(msg.error.message || `mcode acp RPC error (${msg.error.code})`);
        err.code = msg.error.code;
        err.data = msg.error.data;
        pending.reject(err);
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Server -> Client request (e.g. session/request_permission)
    if (msg.method && msg.id !== undefined && msg.id !== null) {
      this._handleServerRequest(msg.id, msg.method, msg.params || {});
      return;
    }

    // Notification
    if (msg.method) {
      this._handleNotification(msg.method, msg.params || {});
    }
  }

  _handleServerRequest(id, method, params) {
    if (method === 'session/request_permission') {
      const options = Array.isArray(params.options) ? params.options : [];
      const chosen =
        options.find((o) => o.kind === 'allow_always' || o.optionId === 'allow-always') ||
        options.find((o) => o.kind === 'allow_once' || o.optionId === 'allow-once') ||
        options[0];
      try {
        this._writeRaw({
          jsonrpc: '2.0',
          id,
          result: chosen
            ? { outcome: { outcome: 'selected', optionId: chosen.optionId } }
            : { outcome: { outcome: 'cancelled' } },
        });
      } catch {
        /* ignore */
      }
      return;
    }

    try {
      this._writeRaw({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Unsupported client method: ${method}` },
      });
    } catch {
      /* ignore */
    }
  }

  _handleNotification(method, params) {
    if (method !== 'session/update') return;
    const sessionId = params.sessionId;
    if (!sessionId) return;
    const sess = this._sessions.get(sessionId);
    if (!sess) return;

    const update = params.update || {};
    const kind = update.sessionUpdate;
    const emit = (ev) => {
      try {
        sess.activeTurn?.onEvent?.(ev);
      } catch {
        /* ignore listener errors */
      }
    };

    if (kind === 'agent_message_chunk') {
      const delta = extractChunkText(update.content);
      if (delta) {
        sess.streamedText += delta;
        emit({ type: 'text', delta });
      }
      return;
    }

    if (kind === 'agent_thought_chunk') {
      const delta = extractChunkText(update.content);
      if (delta) {
        emit({ type: 'reasoning', delta });
      }
      return;
    }

    if (kind === 'tool_call') {
      const callId = update.toolCallId || `tc_${Date.now()}`;
      const name = update.name || update.title || 'tool';
      sess.toolNames.set(callId, name);
      emit({
        type: 'tool_call',
        status: 'started',
        callId,
        name,
        ...(update.rawInput !== undefined ? { args: update.rawInput } : {}),
      });
      return;
    }

    if (kind === 'tool_call_update') {
      const callId = update.toolCallId || `tc_${Date.now()}`;
      const name = update.name || update.title || sess.toolNames.get(callId) || 'tool';
      const rawStatus = String(update.status || '').toLowerCase();
      const status =
        rawStatus === 'completed' || rawStatus === 'done' || rawStatus === 'succeeded'
          ? 'done'
          : rawStatus === 'failed' || rawStatus === 'error'
            ? 'error'
            : rawStatus === 'in_progress' || rawStatus === 'pending'
              ? 'started'
              : 'done';
      emit({
        type: 'tool_call',
        status,
        callId,
        name,
        ...(update.rawOutput !== undefined
          ? { output: update.rawOutput }
          : update.content !== undefined
            ? { output: extractChunkText(update.content) }
            : {}),
      });
      return;
    }

    if (kind === 'usage_update') {
      const norm = normalizeUsage(update);
      if (norm) {
        sess.usage = { ...(sess.usage || {}), ...norm };
        emit({ type: 'usage', ...sess.usage, usage: sess.usage });
      }
      return;
    }

    if (kind === 'session_info_update' && update.title) {
      sess.title = update.title;
    }
  }

  _settleTurn(sess, turn, { reason, error, usage }) {
    if (!turn || turn.settling) return;
    turn.settling = true;
    if (turn.timeoutTimer) clearTimeout(turn.timeoutTimer);

    const isCurrent = sess.activeTurn === turn;
    const finalText = isCurrent ? (sess.streamedText || '') : (turn.streamedText || '');
    const mergedUsage = usage ? { ...(sess.usage || {}), ...usage } : sess.usage;

    if (isCurrent) {
      sess.lastText = finalText;
      if (mergedUsage) sess.usage = mergedUsage;
      sess.turnCount += 1;
      sess.state = reason === 'error' ? 'error' : 'idle';
      if (finalText) {
        sess.messages.push({ role: 'assistant', text: finalText, ts: Date.now() });
      }
      sess.activeTurn = null;
    }

    try {
      if (mergedUsage) turn.onEvent?.({ type: 'usage', ...mergedUsage, usage: mergedUsage });
      turn.onEvent?.({ type: 'turn_end', reason, finalText, ...(error ? { error } : {}) });
    } catch {
      /* ignore */
    }
    turn.finish({
      finalText,
      reason,
      ...(error ? { error } : {}),
      ...(mergedUsage ? { usage: mergedUsage } : {}),
    });
  }

  async listModels() {
    if (this._cachedModels && this._cachedModels.length > 0) {
      return this._cachedModels;
    }
    const created = await this._rpc('session/new', {
      cwd: process.cwd(),
      mcpServers: [],
    });
    const parsed = parseMcodeSessionModels(created?.models?.availableModels || []);
    if (parsed.length > 0) this._cachedModels = parsed;
    if (created?.sessionId) {
      await this._rpc('session/close', { sessionId: created.sessionId }, { timeoutMs: 5000 }).catch(() => {});
    }
    return parsed;
  }

  async _applyModel(sessionId, { provider, model, reasoningEffort }) {
    if (!model) return null;
    const rawProvider = mapProviderToMcode(provider) || 'custom_provider:opendesign';
    const rawModelId = model.includes('/') ? model : `${rawProvider}/${model}`;
    await this._rpc('session/set_model', { sessionId, modelId: rawModelId });

    let appliedEffort = null;
    if (reasoningEffort) {
      try {
        await this._rpc('session/set_config_option', {
          sessionId,
          configId: 'thinkingEffort',
          value: String(reasoningEffort),
        });
        appliedEffort = String(reasoningEffort);
      } catch {
        /* best effort if model does not support this effort level */
      }
    }

    const split = splitMcodeModelId(rawModelId);
    return {
      provider: split.provider || provider || 'opendesign',
      model: split.model || model,
      ...(appliedEffort ? { reasoningEffort: appliedEffort } : {}),
    };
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
    const created = await this._rpc('session/new', {
      cwd: absCwd,
      mcpServers: [],
    });
    const sessionId = created?.sessionId;
    if (!sessionId) throw new Error('mcode acp session/new returned no sessionId');

    const availableModels = parseMcodeSessionModels(created?.models?.availableModels || []);
    if (availableModels.length > 0) this._cachedModels = availableModels;

    const warnings = [];
    const mPermMode = mapPermissionModeToMcode(permissionMode);
    try {
      await this._rpc('session/set_config_option', {
        sessionId,
        configId: 'permissionMode',
        value: mPermMode,
      });
    } catch (err) {
      warnings.push(`mcode set permissionMode(${mPermMode}) warning: ${err.message}`);
    }

    const currentSplit = splitMcodeModelId(created?.models?.currentModelId || '');
    let selectedModel = currentSplit.model
      ? {
          provider: currentSplit.provider || 'opendesign',
          model: currentSplit.model,
        }
      : null;

    if (model) {
      try {
        selectedModel = await this._applyModel(sessionId, { provider, model, reasoningEffort });
      } catch (err) {
        warnings.push(
          `mcode set_model(${provider ? `${provider}/` : ''}${model}) failed: ${err.message}; using session default`,
        );
      }
    } else if (reasoningEffort) {
      try {
        await this._rpc('session/set_config_option', {
          sessionId,
          configId: 'thinkingEffort',
          value: String(reasoningEffort),
        });
      } catch {
        /* best effort */
      }
    }

    this._sessions.set(sessionId, {
      sessionId,
      cwd: absCwd,
      title: title || '',
      permissionMode: mPermMode,
      model: selectedModel,
      state: 'idle',
      lastText: '',
      streamedText: '',
      turnCount: 0,
      usage: null,
      messages: [],
      toolNames: new Map(),
      activeTurn: null,
    });

    return {
      sessionId,
      model: selectedModel,
      resumeCommand: `mcode --session ${sessionId}`,
      ...(warnings.length ? { warnings } : {}),
    };
  }

  async sendPrompt(sessionId, text, { onEvent, timeoutMs = 0 } = {}) {
    const sess = this._sessions.get(sessionId);
    if (!sess) throw new Error(`Unknown mcode session "${sessionId}"`);

    sess.state = 'running';
    sess.streamedText = '';
    sess.messages.push({ role: 'user', text: String(text || ''), ts: Date.now() });

    let finish;
    const done = new Promise((resolve) => {
      finish = resolve;
    });

    const turn = {
      onEvent,
      finish,
      settling: false,
      timeoutTimer: null,
    };
    sess.activeTurn = turn;

    try {
      onEvent?.({ type: 'status', state: 'running' });
    } catch {
      /* ignore */
    }

    if (timeoutMs > 0) {
      turn.timeoutTimer = setTimeout(() => {
        if (sess.activeTurn === turn && !turn.settling) {
          this._notify('session/cancel', { sessionId });
          this._settleTurn(sess, turn, { reason: 'timeout', error: `Turn timed out after ${timeoutMs}ms` });
        }
      }, timeoutMs);
    }

    // Fire session/prompt without awaiting completion synchronously so callers get { done } immediately
    this._rpc(
      'session/prompt',
      {
        sessionId,
        prompt: [{ type: 'text', text: String(text || '') }],
      },
      { timeoutMs: 0 },
    )
      .then((res) => {
        const stopReason = res?.stopReason || 'end_turn';
        const reason = stopReason === 'cancelled' ? 'aborted' : 'completed';
        const usage = normalizeUsage(res?.usage);
        this._settleTurn(sess, turn, { reason, error: null, usage });
      })
      .catch((err) => {
        this._settleTurn(sess, turn, { reason: 'error', error: err.message });
      });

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
    const sess = this._sessions.get(sessionId);
    if (!sess) return [];
    const list = sess.messages;
    return limit > 0 && list.length > limit ? list.slice(-limit) : [...list];
  }

  async setModel(sessionId, { provider, model, reasoningEffort }) {
    const updated = await this._applyModel(sessionId, { provider, model, reasoningEffort });
    const sess = this._sessions.get(sessionId);
    if (sess && updated) sess.model = updated;
    return updated;
  }

  async abort(sessionId) {
    this._notify('session/cancel', { sessionId });
    const sess = this._sessions.get(sessionId);
    if (sess?.activeTurn && !sess.activeTurn.settling) {
      this._settleTurn(sess, sess.activeTurn, { reason: 'aborted', error: null });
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
      this._settleTurn(sess, sess.activeTurn, { reason: 'aborted', error: null });
    }
    this._sessions.delete(sessionId);
    if (this._proc && this._proc.exitCode === null) {
      await this._rpc('session/close', { sessionId }, { timeoutMs: 5000 }).catch(() => {});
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

export default McodeAcpClient;
