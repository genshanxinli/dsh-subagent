// SubagentManager: type registry, persisted store, web/headless backend routing,
// parallel batching, EventEmitter-based wait, steering, and git worktree integration.
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  BUILTIN_PRESET_MAP,
  BUILTIN_PRESETS,
  DEFAULT_AGENT_PRESET,
  DEFAULT_ENABLED_MODELS,
  DEFAULT_MODEL,
  DEFAULT_PERMISSION_MODE,
  DEFAULT_REASONING_EFFORT,
} from './presets.mjs';
import { NotAGitRepoError, git } from './worktree-manager.mjs';

const TERMINAL_OR_READY = new Set(['done', 'idle', 'error', 'cancelled', 'input-required']);
const MAX_EVENTS = 200;

// Values that mean "do not request any agent preset" (sender explicitly opts out).
const NO_AGENT_PRESET = new Set(['', 'default', 'none']);

// Detect remote rejections caused by an unregistered/unsupported agent preset so
// we can retry once without it instead of blocking dispatch on an old `dsh web`.
const PRESET_ERROR_RE = /agent[- ]?preset|unknown preset|preset not found|invalid agentPreset|agent-preset\/not-found|agent-preset\/invalid/i;

function isAgentPresetRejection(err) {
  const code = String(err?.code || '');
  if (code === 'agent-preset/not-found' || code === 'agent-preset/invalid') return true;
  return PRESET_ERROR_RE.test(`${err?.message || ''} ${code}`);
}

function summarizePendingInteractions(pendingInteractions, interactionError) {
  if (Array.isArray(pendingInteractions) && pendingInteractions.length > 0) {
    const first = pendingInteractions[0];
    if (first.kind === 'question') {
      const firstQ = first.questions?.[0]?.question;
      return firstQ ? `Waiting for user question: ${firstQ}` : 'Waiting for user question in dsh web UI';
    }
    if (first.kind === 'approval') {
      return first.toolName
        ? `Waiting for approval on tool "${first.toolName}"`
        : 'Waiting for approval in dsh web UI';
    }
  }
  if (interactionError) {
    return `Waiting for human approval/input in dsh web UI (${interactionError})`;
  }
  return 'Waiting for human approval/input in dsh web UI';
}

export function formatModelKey(provider, model) {
  if (!model) return '';
  return provider ? `${provider}/${model}` : model;
}

export function parseModelKey(key) {
  if (!key || typeof key !== 'string') return { provider: undefined, model: undefined };
  const idx = key.indexOf('/');
  if (idx <= 0) return { provider: undefined, model: key.trim() || undefined };
  const provider = key.slice(0, idx).trim();
  const model = key.slice(idx + 1).trim();
  return { provider: provider || undefined, model: model || undefined };
}

const VALID_DEFAULT_BACKENDS = new Set(['auto', 'mcode', 'web', 'headless', 'zcode']);

function parseDefaultBackend(val) {
  if (val === undefined || val === null || val === '') return undefined;
  const s = String(val).trim().toLowerCase();
  if (!VALID_DEFAULT_BACKENDS.has(s)) {
    throw new Error(`defaultBackend must be one of: auto, mcode, web, headless, zcode (got "${val}")`);
  }
  return s;
}

function parseOptionalBoolean(val) {
  if (val === undefined || val === null || val === '') return undefined;
  if (typeof val === 'boolean') return val;
  const s = String(val).trim().toLowerCase();
  if (s === '1' || s === 'true' || s === 'yes') return true;
  if (s === '0' || s === 'false' || s === 'no') return false;
  throw new Error(`allowBackendFallback must be a boolean (got "${val}")`);
}

function parseNonNegativeSeconds(val, fallback = 0) {
  if (val === undefined || val === null || val === '') return fallback;
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) {
    throw new Error('defaultTurnTimeoutSeconds must be a non-negative number (0 = unlimited)');
  }
  return num;
}

function defaultModelConfigFromEnv() {
  const defaultTurnTimeoutSeconds = (() => {
    try { return parseNonNegativeSeconds(process.env.DSH_TURN_TIMEOUT_SECONDS, 0); } catch { return 0; }
  })();
  const raw = process.env.DSH_ENABLED_MODELS;
  if (raw !== undefined) {
    const trimmed = raw.trim();
    if (trimmed === '*') {
      return { enabledModels: [...DEFAULT_ENABLED_MODELS], defaultModel: DEFAULT_MODEL, allowAllModels: true, defaultTurnTimeoutSeconds };
    }
    const list = [...new Set(trimmed.split(',').map((s) => s.trim()).filter(Boolean))];
    if (list.length > 0) {
      return { enabledModels: list, defaultModel: list[0], allowAllModels: false, defaultTurnTimeoutSeconds };
    }
  }
  return { enabledModels: [...DEFAULT_ENABLED_MODELS], defaultModel: DEFAULT_MODEL, allowAllModels: false, defaultTurnTimeoutSeconds };
}

function normalizeModelConfig(raw = {}) {
  const allowAllModels = Boolean(raw.allowAllModels);
  const rawList = Array.isArray(raw.enabledModels) ? raw.enabledModels : DEFAULT_ENABLED_MODELS;
  const enabledModels = [...new Set(rawList.map((s) => (typeof s === 'string' ? s.trim() : '')).filter(Boolean))];
  if (!allowAllModels && enabledModels.length === 0) {
    throw new Error('At least one model must be enabled when allowAllModels is false');
  }
  let defaultModel = typeof raw.defaultModel === 'string' ? raw.defaultModel.trim() : '';
  if (!allowAllModels) {
    if (!defaultModel || !enabledModels.includes(defaultModel)) {
      defaultModel = enabledModels[0];
    }
  } else if (!defaultModel) {
    defaultModel = enabledModels[0] || DEFAULT_MODEL;
  }
  const defaultTurnTimeoutSeconds = parseNonNegativeSeconds(raw.defaultTurnTimeoutSeconds, 0);
  const defaultBackend = parseDefaultBackend(raw.defaultBackend);
  const allowBackendFallback = parseOptionalBoolean(raw.allowBackendFallback);
  return {
    enabledModels,
    defaultModel,
    allowAllModels,
    defaultTurnTimeoutSeconds,
    ...(defaultBackend ? { defaultBackend } : {}),
    ...(allowBackendFallback !== undefined ? { allowBackendFallback } : {}),
    ...(raw.updatedAt ? { updatedAt: raw.updatedAt } : {}),
  };
}

async function writeJsonAtomic(filePath, data) {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  await fs.rename(tmp, filePath);
}

async function runPool(items, concurrency, fn) {
  const limit = Math.max(1, Math.min(concurrency || 6, items.length || 1));
  const results = new Array(items.length);
  let idx = 0;
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (idx < items.length) {
        const i = idx++;
        try {
          results[i] = { ok: true, value: await fn(items[i], i) };
        } catch (err) {
          results[i] = { ok: false, error: err?.message || String(err) };
        }
      }
    }),
  );
  return results;
}

export class SubagentManager {
  constructor({
    home = process.env.DSH_SUBAGENT_HOME || path.join(os.homedir(), '.dsh-subagent'),
    backends = {},
    worktrees,
    defaultBackend = process.env.DSH_BACKEND || 'auto',
    allowBackendFallback = parseOptionalBoolean(process.env.DSH_ALLOW_FALLBACK),
    modelConfig,
    now = () => Date.now(),
  } = {}) {
    this.home = home;
    this.backends = backends;
    this.worktrees = worktrees;
    this.defaultBackend = defaultBackend;
    this.allowBackendFallback = allowBackendFallback;
    this._monitorUrl = null;
    this._initialModelConfig = modelConfig ? normalizeModelConfig(modelConfig) : null;
    this._config = null;
    this.now = now;
    this._types = new Map();
    this._agents = new Map();
    this._activeTurns = new Map(); // agentId -> { cancelRequested }
    this._events = new EventEmitter();
    this._events.setMaxListeners(100);
    this._initPromise = null;
  }

  async init() {
    if (!this._initPromise) {
      this._initPromise = this._loadFromDisk();
    }
    return this._initPromise;
  }

  async _loadFromDisk() {
    if (this._initialModelConfig) {
      this._config = normalizeModelConfig(this._initialModelConfig);
    } else {
      try {
        const rawCfg = await fs.readFile(path.join(this.home, 'config.json'), 'utf8');
        this._config = normalizeModelConfig(JSON.parse(rawCfg));
      } catch {
        this._config = defaultModelConfigFromEnv();
      }
    }

    try {
      const raw = await fs.readFile(path.join(this.home, 'types.json'), 'utf8');
      const list = JSON.parse(raw);
      if (Array.isArray(list)) {
        for (const t of list) {
          if (t?.name) this._types.set(t.name, { ...t, builtIn: false });
        }
      }
    } catch {
      /* no custom types yet */
    }

    const agentsDir = path.join(this.home, 'agents');
    let files = [];
    try {
      files = await fs.readdir(agentsDir);
    } catch {
      return;
    }
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      try {
        const rec = JSON.parse(await fs.readFile(path.join(agentsDir, f), 'utf8'));
        if (!rec?.agentId) continue;
        if (rec.state === 'running') {
          rec.state = 'error';
          rec.error = rec.error || 'Previous subagent runner exited before turn completed';
          rec.updatedAt = this.now();
          await this._saveAgent(rec);
        }
        this._agents.set(rec.agentId, rec);
      } catch {
        /* ignore corrupt record */
      }
    }
  }

  async _saveTypes() {
    const custom = [...this._types.values()].map(({ builtIn: _b, ...rest }) => rest);
    await writeJsonAtomic(path.join(this.home, 'types.json'), custom);
  }

  async _saveAgent(rec) {
    await writeJsonAtomic(path.join(this.home, 'agents', `${rec.agentId}.json`), rec);
  }

  async _saveConfig() {
    await writeJsonAtomic(path.join(this.home, 'config.json'), this._config);
  }

  _getEffectiveDefaultBackend() {
    return this._config?.defaultBackend || this.defaultBackend || 'auto';
  }

  _getEffectiveAllowBackendFallback() {
    if (this._config?.allowBackendFallback !== undefined) {
      return Boolean(this._config.allowBackendFallback);
    }
    if (this.allowBackendFallback !== undefined) {
      return Boolean(this.allowBackendFallback);
    }
    return true;
  }

  setMonitorUrl(url) {
    this._monitorUrl = url || null;
  }

  getMonitorUrl() {
    return this._monitorUrl || null;
  }

  subscribe(listener) {
    const onCreated = (payload) => listener({ kind: 'agent:created', ...payload });
    const onEvent = (payload) => listener({ kind: 'agent:event', ...payload });
    const onDone = (payload) => listener({ kind: 'agent:done', ...payload });
    this._events.on('agent:created', onCreated);
    this._events.on('agent:event', onEvent);
    this._events.on('agent:done', onDone);
    return () => {
      this._events.off('agent:created', onCreated);
      this._events.off('agent:event', onEvent);
      this._events.off('agent:done', onDone);
    };
  }

  async getModelConfig() {
    await this.init();
    return {
      enabledModels: [...this._config.enabledModels],
      defaultModel: this._config.defaultModel,
      allowAllModels: Boolean(this._config.allowAllModels),
      defaultTurnTimeoutSeconds: this._config.defaultTurnTimeoutSeconds ?? 0,
      defaultBackend: this._getEffectiveDefaultBackend(),
      allowBackendFallback: this._getEffectiveAllowBackendFallback(),
      ...(this._config.updatedAt ? { updatedAt: this._config.updatedAt } : {}),
    };
  }

  async setModelConfig({ enabledModels, defaultModel, allowAllModels, defaultTurnTimeoutSeconds, defaultBackend, allowBackendFallback, reset } = {}) {
    await this.init();
    if (reset) {
      const nextBackend = defaultBackend !== undefined ? defaultBackend : this._config.defaultBackend;
      const nextFallback = allowBackendFallback !== undefined ? allowBackendFallback : this._config.allowBackendFallback;
      this._config = normalizeModelConfig({
        enabledModels: [...DEFAULT_ENABLED_MODELS],
        defaultModel: DEFAULT_MODEL,
        allowAllModels: false,
        defaultTurnTimeoutSeconds: 0,
        ...(nextBackend ? { defaultBackend: nextBackend } : {}),
        ...(nextFallback !== undefined ? { allowBackendFallback: nextFallback } : {}),
        updatedAt: this.now(),
      });
    } else {
      const next = {
        enabledModels: enabledModels !== undefined ? enabledModels : this._config.enabledModels,
        defaultModel: defaultModel !== undefined ? defaultModel : this._config.defaultModel,
        allowAllModels: allowAllModels !== undefined ? allowAllModels : this._config.allowAllModels,
        defaultTurnTimeoutSeconds: defaultTurnTimeoutSeconds !== undefined
          ? defaultTurnTimeoutSeconds
          : (this._config.defaultTurnTimeoutSeconds ?? 0),
        defaultBackend: defaultBackend !== undefined ? defaultBackend : this._config.defaultBackend,
        allowBackendFallback: allowBackendFallback !== undefined ? allowBackendFallback : this._config.allowBackendFallback,
        updatedAt: this.now(),
      };
      this._config = normalizeModelConfig(next);
    }
    await this._saveConfig();
    return { ok: true, config: await this.getModelConfig() };
  }

  _resolveTurnTimeoutMs(turnTimeoutSeconds) {
    const sec = turnTimeoutSeconds !== undefined
      ? parseNonNegativeSeconds(turnTimeoutSeconds, 0)
      : (this._config?.defaultTurnTimeoutSeconds ?? 0);
    return sec > 0 ? sec * 1000 : 0;
  }

  // ---------- types ----------
  async defineType(def) {
    await this.init();
    if (!def?.name || typeof def.name !== 'string') throw new Error('type name is required');
    if (!def?.description || typeof def.description !== 'string') throw new Error('type description is required');
    if (!def?.systemPrompt || typeof def.systemPrompt !== 'string') throw new Error('type systemPrompt is required');
    const clean = {
      name: def.name.trim(),
      description: def.description,
      systemPrompt: def.systemPrompt,
      ...(def.provider ? { provider: def.provider } : {}),
      ...(def.model ? { model: def.model } : {}),
      ...(def.reasoningEffort ? { reasoningEffort: def.reasoningEffort } : {}),
      ...(def.agentPreset ? { agentPreset: def.agentPreset } : {}),
      ...(def.permissionMode ? { permissionMode: def.permissionMode } : {}),
      isolation: def.isolation || 'none',
      readOnly: Boolean(def.readOnly),
      builtIn: false,
    };
    this._types.set(clean.name, clean);
    await this._saveTypes();
    return { ok: true, type: clean };
  }

  async listTypes() {
    await this.init();
    const merged = new Map();
    for (const p of BUILTIN_PRESETS) merged.set(p.name, { ...p });
    for (const [k, v] of this._types.entries()) merged.set(k, { ...v });
    return [...merged.values()];
  }

  async deleteType(name) {
    await this.init();
    if (!this._types.has(name)) {
      if (BUILTIN_PRESET_MAP.has(name)) throw new Error(`Cannot delete built-in type "${name}"`);
      throw new Error(`Unknown custom type "${name}"`);
    }
    this._types.delete(name);
    await this._saveTypes();
    return { ok: true, name };
  }

  _getType(name = 'general') {
    if (this._types.has(name)) return this._types.get(name);
    if (BUILTIN_PRESET_MAP.has(name)) return BUILTIN_PRESET_MAP.get(name);
    throw new Error(`Unknown subagent type "${name}". Call list_types to see available types.`);
  }

  // ---------- backend helpers ----------
  async connectWeb(opts = {}) {
    if (!this.backends.web) throw new Error('Web backend is not configured');
    return this.backends.web.connect(opts);
  }

  async status() {
    await this.init();
    const [web, headless, zcode, mcode] = await Promise.all([
      this.backends.web ? this.backends.web.available() : Promise.resolve({ ok: false, reason: 'not configured' }),
      this.backends.headless ? this.backends.headless.available() : Promise.resolve({ ok: false, reason: 'not configured' }),
      this.backends.zcode ? this.backends.zcode.available() : Promise.resolve({ ok: false, reason: 'not configured' }),
      this.backends.mcode ? this.backends.mcode.available() : Promise.resolve({ ok: false, reason: 'not configured' }),
    ]);
    const all = [...this._agents.values()].filter((a) => !a.archived);
    const activeAgents = all.filter((a) => a.state === 'running').length;
    return {
      mcode,
      zcode,
      web,
      headless,
      activeAgents,
      totalAgents: all.length,
      defaultBackend: this._getEffectiveDefaultBackend(),
      allowBackendFallback: this._getEffectiveAllowBackendFallback(),
      ...(this._monitorUrl ? { monitorUrl: this._monitorUrl } : {}),
    };
  }

  async listModels({ backend, includeDisabled = false } = {}) {
    await this.init();
    let resolvedBackend = null;
    let rawModels = null;
    if (backend === 'web') {
      if (!this.backends.web) throw new Error('Web backend is not configured');
      resolvedBackend = 'web';
      rawModels = await this.backends.web.listModels();
    } else if (backend === 'headless') {
      if (!this.backends.headless) throw new Error('Headless backend is not configured');
      resolvedBackend = 'headless';
      rawModels = await this.backends.headless.listModels();
    } else if (backend === 'zcode') {
      if (!this.backends.zcode) throw new Error('ZCode backend is not configured');
      resolvedBackend = 'zcode';
      rawModels = await this.backends.zcode.listModels();
    } else if (backend === 'mcode') {
      if (!this.backends.mcode) throw new Error('MCode backend is not configured');
      resolvedBackend = 'mcode';
      rawModels = await this.backends.mcode.listModels();
    } else {
      const effective = this._getEffectiveDefaultBackend();
      const order = effective === 'mcode'
        ? ['mcode', 'zcode', 'web', 'headless']
        : effective === 'zcode'
          ? ['zcode', 'mcode', 'web', 'headless']
          : effective === 'headless'
            ? ['headless', 'web', 'mcode', 'zcode']
            : ['web', 'headless', 'mcode', 'zcode'];
      for (const kind of order) {
        const client = this.backends[kind];
        if (!client) continue;
        if (kind === 'headless') {
          resolvedBackend = 'headless';
          rawModels = await client.listModels();
          break;
        }
        const av = await client.available();
        if (av.ok) {
          resolvedBackend = kind;
          rawModels = await client.listModels();
          break;
        }
      }
    }
    if (!rawModels) throw new Error('No backend available to list models');

    const cfg = this._config;
    const enabledSet = new Set(cfg.enabledModels);
    const annotated = rawModels.map((m) => {
      const key = formatModelKey(m.provider, m.model);
      const enabled = cfg.allowAllModels || enabledSet.has(key);
      return {
        ...m,
        key,
        enabled,
        configuredDefault: key === cfg.defaultModel,
      };
    });
    const enabledModelsList = annotated.filter((m) => m.enabled);
    return {
      backend: resolvedBackend,
      models: includeDisabled ? annotated : enabledModelsList,
      totalCatalogCount: annotated.length,
      enabledCount: enabledModelsList.length,
      allowAllModels: cfg.allowAllModels,
      defaultModel: cfg.defaultModel,
      enabledModels: [...cfg.enabledModels],
    };
  }

  async getModelsUiPayload({ backend } = {}) {
    await this.init();
    const status = await this.status();
    const config = await this.getModelConfig();
    let catalogResult = null;
    let catalogError = null;
    try {
      catalogResult = await this.listModels({ backend, includeDisabled: true });
    } catch (err) {
      catalogError = err?.message || String(err);
    }

    const fallbackModels = config.enabledModels.map((key) => {
      const { provider, model } = parseModelKey(key);
      return {
        key,
        provider: provider || 'unknown',
        model: model || key,
        name: model || key,
        reasoningEfforts: [],
        enabled: true,
        configuredDefault: key === config.defaultModel,
        default: false,
      };
    });

    return {
      status,
      config,
      backend: catalogResult?.backend || null,
      models: catalogResult ? catalogResult.models : fallbackModels,
      totalCatalogCount: catalogResult ? catalogResult.totalCatalogCount : fallbackModels.length,
      enabledCount: catalogResult ? catalogResult.enabledCount : fallbackModels.length,
      ...(catalogError ? { catalogError } : {}),
    };
  }

  async _selectBackend(requested, { allowFallback = false } = {}) {
    const mode = requested || this._getEffectiveDefaultBackend() || 'auto';
    if (!allowFallback && mode !== 'auto') {
      if (mode === 'web') {
        const web = this.backends.web;
        if (!web) throw new Error('Web backend is not configured');
        const av = await web.available();
        if (!av.ok) {
          const hint = av.reachable && !av.authenticated
            ? `dsh web is running at ${av.url} but unauthenticated. Ask the user for the launch URL and call dsh_connect.`
            : av.reason || 'dsh web is unavailable';
          throw new Error(hint);
        }
        return { client: web, kind: 'web', notice: null };
      }
      if (mode === 'headless') {
        const hl = this.backends.headless;
        if (!hl) throw new Error('Headless backend is not configured');
        const av = await hl.available();
        if (!av.ok) throw new Error(av.reason || 'dsh headless is unavailable');
        return { client: hl, kind: 'headless', notice: null };
      }
      if (mode === 'zcode') {
        const zc = this.backends.zcode;
        if (!zc) throw new Error('ZCode backend is not configured');
        const av = await zc.available();
        if (!av.ok) throw new Error(av.reason || 'zcode backend is unavailable');
        return { client: zc, kind: 'zcode', notice: null };
      }
      if (mode === 'mcode') {
        const mc = this.backends.mcode;
        if (!mc) throw new Error('MCode backend is not configured');
        const av = await mc.available();
        if (!av.ok) throw new Error(av.reason || 'mcode backend is unavailable');
        return { client: mc, kind: 'mcode', notice: null };
      }
    }

    const order = mode === 'mcode'
      ? ['mcode', 'zcode', 'web', 'headless']
      : mode === 'zcode'
        ? ['zcode', 'mcode', 'web', 'headless']
        : mode === 'headless'
          ? ['headless', 'web', 'mcode', 'zcode']
          : ['web', 'headless', 'mcode', 'zcode'];
    const primaryKind = order[0];
    let primaryAv = null;

    for (let i = 0; i < order.length; i += 1) {
      const kind = order[i];
      const client = this.backends[kind];
      if (!client) continue;
      const av = await client.available();
      if (i === 0) primaryAv = av;
      if (av.ok) {
        if (i === 0) return { client, kind, notice: null };
        const notice = primaryKind === 'web' && primaryAv?.reachable && !primaryAv?.authenticated
          ? `Fell back to ${kind}: dsh web at ${primaryAv.url} is unauthenticated (call dsh_connect with launchUrl for live Web UI).`
          : `Fell back to ${kind} (${primaryKind} unavailable: ${primaryAv?.reason || 'not configured'}).`;
        return { client, kind, notice };
      }
    }
    throw new Error(`No backend available. Primary (${primaryKind}): ${primaryAv?.reason || 'n/a'}`);
  }

  _resolveAgent(idOrName) {
    if (!idOrName || typeof idOrName !== 'string') throw new Error('agent id or name is required');
    if (this._agents.has(idOrName)) return this._agents.get(idOrName);
    const matches = [...this._agents.values()].filter((a) => !a.archived && a.name === idOrName);
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      // Prefer running, else most recently updated
      const running = matches.filter((a) => a.state === 'running');
      if (running.length === 1) return running[0];
      matches.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      return matches[0];
    }
    throw new Error(`Subagent not found: "${idOrName}"`);
  }

  // ---------- invoke / turns ----------
  async invoke({
    prompt,
    type = 'general',
    name,
    role,
    mode = 'async',
    cwd = process.cwd(),
    workspace,
    isolation,
    provider,
    model,
    reasoningEffort,
    agentPreset,
    backend,
    permissionMode,
    approvalPolicy,
    addDirs,
    systemPrompt,
    timeoutSeconds = 600,
    turnTimeoutSeconds,
    worktreeProvider = 'auto',
    worktreeFrom,
    worktreeName,
  } = {}) {
    await this.init();
    if (!prompt || typeof prompt !== 'string') throw new Error('prompt is required');

    const preset = this._getType(type);
    const agentId = `dsh-${randomUUID().slice(0, 8)}`;
    const agentName = name || `${preset.name}-${agentId.slice(4, 8)}`;
    const existingActive = [...this._agents.values()].find(
      (a) => !a.archived && a.name === agentName && a.state === 'running',
    );
    if (existingActive) {
      throw new Error(`An active subagent named "${agentName}" (${existingActive.agentId}) is already running`);
    }

    const requestedBackend = backend !== undefined ? backend : this._getEffectiveDefaultBackend();
    const allowFallback = backend === 'auto'
      || (backend === undefined && this._getEffectiveAllowBackendFallback());
    const { client, kind, notice } = await this._selectBackend(requestedBackend, { allowFallback });
    const warnings = [];
    if (notice) warnings.push(notice);

    // Workspace isolation
    const effIso = isolation || workspace || preset.isolation || 'none';
    const wantsWorktree = effIso === 'worktree' || effIso === 'share' || effIso === 'branch';
    let effCwd = cwd || process.cwd();
    let worktreeInfo = null;
    let useNativeWorktree = false;

    if (wantsWorktree) {
      let isGitRepo = true;
      try {
        const probe = await git(['rev-parse', '--show-toplevel'], { cwd: effCwd });
        if (probe.code !== 0) isGitRepo = false;
      } catch {
        isGitRepo = false;
      }

      if (!isGitRepo) {
        if (worktreeProvider === 'dsh') {
          throw new NotAGitRepoError(effCwd);
        }
        warnings.push(`Not a git repository (${effCwd}); falling back to shared cwd`);
      } else if (kind === 'web' && (worktreeProvider === 'auto' || worktreeProvider === 'dsh') && typeof client.requestWorktree === 'function') {
        useNativeWorktree = true;
      } else if (worktreeProvider === 'dsh') {
        throw new Error(`Native dsh worktree requires the "web" backend with forgePanel support (current backend: ${kind})`);
      } else if (!this.worktrees) {
        warnings.push('WorktreeManager not configured; using shared cwd');
      } else {
        worktreeInfo = await this.worktrees.create({
          repo: effCwd,
          id: agentName,
          ...(worktreeFrom ? { baseRef: worktreeFrom } : {}),
        });
        effCwd = worktreeInfo.path;
      }
    }

    // Model resolution & allowlist enforcement
    const cfg = this._config;
    const explicitModel = Boolean(model);
    let effModel = model || preset.model;
    let effProvider = provider || preset.provider;
    const effEffort = reasoningEffort || preset.reasoningEffort || DEFAULT_REASONING_EFFORT;

    if (!effModel && !cfg.allowAllModels && cfg.defaultModel) {
      const parsed = parseModelKey(cfg.defaultModel);
      effProvider = effProvider || parsed.provider;
      effModel = parsed.model;
    }

    if (effModel && !effProvider && !cfg.allowAllModels) {
      const matchingEnabled = cfg.enabledModels
        .map(parseModelKey)
        .filter((p) => p.model === effModel && p.provider);
      if (matchingEnabled.length === 1) {
        effProvider = matchingEnabled[0].provider;
      }
    }

    if (effModel && !effProvider) {
      try {
        const catalog = await client.listModels();
        const found = catalog.find((m) => m.model === effModel && (cfg.allowAllModels || cfg.enabledModels.includes(formatModelKey(m.provider, m.model))))
          || catalog.find((m) => m.model === effModel);
        if (found) {
          effProvider = found.provider;
        } else if (!explicitModel && preset.model) {
          effModel = undefined;
        }
      } catch {
        /* let createSession handle or report */
      }
    }

    if (!cfg.allowAllModels && effModel) {
      const key = formatModelKey(effProvider, effModel);
      const isAllowed = effProvider
        ? cfg.enabledModels.includes(key)
        : cfg.enabledModels.some((entry) => parseModelKey(entry).model === effModel);

      if (!isAllowed) {
        if (!explicitModel && preset.model) {
          const fallback = parseModelKey(cfg.defaultModel);
          warnings.push(`Preset model "${key}" is disabled in plugin config; using default "${cfg.defaultModel}" instead.`);
          effProvider = fallback.provider;
          effModel = fallback.model;
        } else {
          throw new Error(
            `Model "${key}" is not enabled in dsh-subagent config. Enabled models: ${cfg.enabledModels.join(', ')}. Use configure_models (or open "DSH Models") to enable it.`,
          );
        }
      }
    }

    const effPerm = permissionMode || preset.permissionMode || DEFAULT_PERMISSION_MODE;
    const effApproval = approvalPolicy || 'never';

    // Agent preset resolution: explicit argument > preset.agentPreset > worker default.
    const requestedPreset = typeof agentPreset === 'string' ? agentPreset.trim() : agentPreset;
    const effAgentPreset = NO_AGENT_PRESET.has(requestedPreset)
      ? undefined
      : (requestedPreset || preset.agentPreset || DEFAULT_AGENT_PRESET);

    const createSession = async (opts) => {
      const withPreset = { ...opts, ...(effAgentPreset ? { agentPreset: effAgentPreset } : {}) };
      if (!effAgentPreset || kind !== 'web') return client.createSession(withPreset);
      try {
        return await client.createSession(withPreset);
      } catch (e) {
        if (!isAgentPresetRejection(e)) throw e;
        warnings.push(
          `dsh web rejected agentPreset "${effAgentPreset}" (${e.message}); retried without it. Update/restart dsh web to enable presets.`,
        );
        return client.createSession(opts);
      }
    };

    let sessionRes = await createSession({
      cwd: effCwd,
      ...(worktreeInfo ? { autoWorkspace: false } : {}),
      provider: effProvider,
      model: effModel,
      reasoningEffort: effEffort,
      permissionMode: effPerm,
      approvalPolicy: effApproval,
      addDirs,
      title: `[${preset.name}] ${agentName}`,
      ...(useNativeWorktree ? { worktree: true, worktreeFrom: worktreeFrom ?? null, worktreeName: worktreeName ?? null } : {}),
    });

    if (useNativeWorktree && sessionRes.worktreeFallbackReason) {
      await client.close(sessionRes.sessionId, { archive: true }).catch(() => {});
      if (worktreeProvider === 'dsh') {
        throw new Error(`Native dsh worktree unavailable: ${sessionRes.worktreeFallbackReason}`);
      }
      warnings.push(`Native dsh worktree unavailable (${sessionRes.worktreeFallbackReason}); fell back to local git worktree`);
      if (this.worktrees) {
        worktreeInfo = await this.worktrees.create({
          repo: effCwd,
          id: agentName,
          ...(worktreeFrom ? { baseRef: worktreeFrom } : {}),
        });
        effCwd = worktreeInfo.path;
      }
      sessionRes = await createSession({
        cwd: effCwd,
        ...(worktreeInfo ? { autoWorkspace: false } : {}),
        provider: effProvider,
        model: effModel,
        reasoningEffort: effEffort,
        permissionMode: effPerm,
        approvalPolicy: effApproval,
        addDirs,
        title: `[${preset.name}] ${agentName}`,
      });
    } else if (sessionRes.worktree) {
      worktreeInfo = sessionRes.worktree;
    }

    if (sessionRes.warnings?.length) warnings.push(...sessionRes.warnings);

    const effSys = systemPrompt || preset.systemPrompt;
    const roleLabel = role || preset.name;
    const firstPrompt = effSys
      ? `<subagent_instructions role="${roleLabel}">\n${effSys}\n</subagent_instructions>\n\n${prompt}`
      : prompt;

    const normalizedModel = typeof sessionRes.model === 'string'
      ? { provider: effProvider, model: sessionRes.model, ...(effEffort ? { reasoningEffort: effEffort } : {}) }
      : sessionRes.model;

    const ts = this.now();
    const rec = {
      agentId,
      name: agentName,
      type: preset.name,
      backend: kind,
      ...(effAgentPreset ? { agentPreset: effAgentPreset } : {}),
      sessionId: sessionRes.sessionId,
      webUrl: sessionRes.webUrl || null,
      resumeCommand: sessionRes.resumeCommand || null,
      cwd: effCwd,
      baseCwd: cwd || process.cwd(),
      ...(worktreeInfo ? { worktree: worktreeInfo } : {}),
      model: normalizedModel || (effModel ? { provider: effProvider, model: effModel, reasoningEffort: effEffort } : null),
      state: 'running',
      createdAt: ts,
      updatedAt: ts,
      turns: [],
      toolCalls: [],
      events: [],
      queuedMessages: [],
      pendingInteractions: [],
      lastSeq: -1,
      usage: null,
      lastText: '',
      error: null,
      archived: false,
    };

    this._agents.set(agentId, rec);
    await this._saveAgent(rec);
    this._events.emit('agent:created', { agentId: rec.agentId, agent: this._summarizeAgent(rec) });

    this._startTurn(rec, client, firstPrompt, prompt, this._resolveTurnTimeoutMs(turnTimeoutSeconds));

    if (mode === 'sync') {
      const waited = await this.wait({ agents: [agentId], mode: 'all', timeoutSeconds });
      const res = waited.done[0] || this._summarizeAgent(rec);
      return { ...res, timedOut: waited.timedOut, ...(warnings.length ? { warnings } : {}) };
    }

    return {
      agentId,
      name: agentName,
      type: preset.name,
      backend: kind,
      ...(effAgentPreset ? { agentPreset: effAgentPreset } : {}),
      state: rec.state,
      ...(rec.webUrl ? { webUrl: rec.webUrl } : {}),
      ...(rec.resumeCommand ? { resumeCommand: rec.resumeCommand } : {}),
      ...(this._monitorUrl ? { monitorUrl: this._monitorUrl } : {}),
      ...(worktreeInfo ? { worktree: worktreeInfo } : {}),
      ...(rec.model ? { model: rec.model } : {}),
      ...(warnings.length ? { warnings } : {}),
    };
  }

  _startTurn(rec, client, wirePrompt, displayPrompt, timeoutMs) {
    const startedAt = this.now();
    rec.state = 'running';
    rec.error = null;
    rec.pendingInteractions = [];
    rec.updatedAt = startedAt;
    const turnRecord = { prompt: displayPrompt, startedAt, endedAt: null, finalText: '', usage: null, reason: null };
    rec.turns.push(turnRecord);
    this._attachTurn(
      rec,
      client,
      turnRecord,
      ({ onEvent }) => client.sendPrompt(rec.sessionId, wirePrompt, { onEvent, timeoutMs }),
      { resetLastText: true },
    );
  }

  _resumeTurn(rec, client, timeoutMs) {
    if (typeof client.resumeTurn !== 'function') return;
    const now = this.now();
    rec.state = 'running';
    rec.error = null;
    rec.pendingInteractions = [];
    rec.updatedAt = now;
    let turnRecord = rec.turns.at(-1);
    if (!turnRecord || turnRecord.endedAt) {
      if (turnRecord && turnRecord.reason === 'input-required') {
        turnRecord.endedAt = null;
        turnRecord.reason = null;
      } else {
        turnRecord = { prompt: '[resumed]', startedAt: now, endedAt: null, finalText: rec.lastText || '', usage: rec.usage, reason: null };
        rec.turns.push(turnRecord);
      }
    }
    const baselineSeq = typeof rec.lastSeq === 'number' && rec.lastSeq >= 0 ? rec.lastSeq : undefined;
    this._attachTurn(
      rec,
      client,
      turnRecord,
      ({ onEvent }) => client.resumeTurn(rec.sessionId, { baselineSeq, onEvent, timeoutMs }),
      { resetLastText: false },
    );
  }

  _attachTurn(rec, client, turnRecord, runFn, { resetLastText = true } = {}) {
    const turnToken = randomUUID();
    const activeFlag = { turnToken, cancelRequested: false, superseded: false };
    this._activeTurns.set(rec.agentId, activeFlag);

    const isCurrentTurn = () =>
      !activeFlag.superseded && this._activeTurns.get(rec.agentId)?.turnToken === turnToken;

    const onEvent = (ev) => {
      if (!ev || typeof ev !== 'object' || !isCurrentTurn()) return;
      rec.updatedAt = this.now();
      if (typeof ev.seq === 'number') {
        rec.lastSeq = Math.max(typeof rec.lastSeq === 'number' ? rec.lastSeq : -1, ev.seq);
      }
      rec.events.push({ ...ev, ts: rec.updatedAt });
      if (rec.events.length > MAX_EVENTS) rec.events.splice(0, rec.events.length - MAX_EVENTS);

      if (ev.type === 'text' && ev.delta) {
        rec.lastText = (rec.lastText ? rec.lastText : '') + ev.delta;
      } else if (ev.type === 'tool_call') {
        const callId = ev.id || ev.callId;
        const existing = callId ? rec.toolCalls.find((t) => t.id === callId) : null;
        if (existing) {
          existing.status = ev.status;
          if (ev.name && (!existing.name || existing.name === 'tool')) existing.name = ev.name;
          if (ev.output !== undefined) existing.output = ev.output;
        } else {
          rec.toolCalls.push({
            id: callId || `tc-${rec.toolCalls.length + 1}`,
            name: ev.name,
            input: ev.input !== undefined ? ev.input : ev.args,
            status: ev.status || 'started',
            ...(ev.output !== undefined ? { output: ev.output } : {}),
          });
        }
      } else if (ev.type === 'usage' && ev.usage) {
        rec.usage = ev.usage;
        turnRecord.usage = ev.usage;
      } else if (ev.type === 'worktree_created' && ev.worktree?.path) {
        rec.worktree = { ...(rec.worktree || {}), ...ev.worktree, pending: false, native: true };
        rec.cwd = ev.worktree.path;
        this._saveAgent(rec).catch(() => {});
      } else if (ev.type === 'turn_end' && ev.finalText) {
        rec.lastText = ev.finalText;
      }
      this._events.emit('agent:event', { agentId: rec.agentId, event: ev });
    };

    if (resetLastText) {
      // Clear lastText for the new turn accumulation while keeping turns history
      rec.lastText = '';
    }

    Promise.resolve()
      .then(() => runFn({ onEvent }))
      .then(async ({ done }) => {
        const res = await done;
        turnRecord.endedAt = this.now();
        turnRecord.reason = activeFlag.superseded ? 'superseded' : (res?.reason || 'completed');
        if (!isCurrentTurn()) return;

        this._activeTurns.delete(rec.agentId);
        if (typeof res?.lastSeq === 'number') {
          rec.lastSeq = Math.max(typeof rec.lastSeq === 'number' ? rec.lastSeq : -1, res.lastSeq);
        }
        if (res?.finalText !== undefined && res.finalText !== '') {
          rec.lastText = res.finalText;
        }
        turnRecord.finalText = rec.lastText;
        if (res?.usage) {
          rec.usage = res.usage;
          turnRecord.usage = res.usage;
        }
        await this._syncNativeWorktree(rec);
        rec.updatedAt = this.now();

        if (activeFlag.cancelRequested || res?.reason === 'aborted') {
          rec.state = 'cancelled';
          rec.pendingInteractions = [];
        } else if (res?.inputRequired) {
          rec.state = 'input-required';
          rec.pendingInteractions = Array.isArray(res.pendingInteractions) ? res.pendingInteractions : [];
          rec.error = summarizePendingInteractions(rec.pendingInteractions, res.interactionError);
        } else if (res?.error) {
          rec.state = 'error';
          rec.pendingInteractions = [];
          rec.error = res.error;
        } else {
          rec.state = 'done';
          rec.pendingInteractions = [];
          rec.error = null;
        }
        await this._saveAgent(rec);

        // Dispatch queued follow-up if any and turn finished cleanly
        if ((rec.state === 'done' || rec.state === 'idle') && rec.queuedMessages.length > 0) {
          const next = rec.queuedMessages.shift();
          await this._saveAgent(rec);
          this._startTurn(rec, client, next.message, next.message, next.timeoutMs);
          return;
        }

        this._events.emit('agent:done', { agentId: rec.agentId, state: rec.state });
      })
      .catch(async (err) => {
        turnRecord.endedAt = this.now();
        turnRecord.reason = activeFlag.superseded ? 'superseded' : 'error';
        if (!isCurrentTurn()) return;

        this._activeTurns.delete(rec.agentId);
        rec.updatedAt = this.now();
        rec.state = activeFlag.cancelRequested ? 'cancelled' : 'error';
        rec.pendingInteractions = [];
        rec.error = err?.message || String(err);
        await this._saveAgent(rec);
        this._events.emit('agent:done', { agentId: rec.agentId, state: rec.state });
      });
  }

  async _reconcileInputRequired(rec) {
    if (!rec || rec.backend !== 'web' || rec.state !== 'input-required') return rec;
    const client = this.backends.web;
    if (!client || typeof client.getState !== 'function') return rec;

    let st;
    try {
      st = await client.getState(rec.sessionId);
    } catch {
      return rec;
    }

    const stillPending = (Array.isArray(st?.pendingInput) && st.pendingInput.length > 0) || st?.state === 'input-required';
    if (stillPending) {
      if ((!rec.pendingInteractions || rec.pendingInteractions.length === 0) && typeof client.getPendingInteractions === 'function') {
        try {
          const refreshed = await client.getPendingInteractions(rec.sessionId, {
            expectedKinds: st?.pendingInput,
            includeContinued: false,
          });
          if (refreshed.length > 0) {
            rec.pendingInteractions = refreshed;
            rec.error = summarizePendingInteractions(refreshed);
            rec.updatedAt = this.now();
            await this._saveAgent(rec);
          }
        } catch {
          /* ignore transient interaction inspection errors */
        }
      }
      return rec;
    }

    if (st?.running || st?.state === 'running') {
      if (typeof client.resumeTurn === 'function') {
        this._resumeTurn(rec, client, this._resolveTurnTimeoutMs());
        await this._saveAgent(rec);
      }
      return rec;
    }

    // Human already answered in Web UI and the turn completed
    if (typeof client.getMessages === 'function') {
      try {
        const msgs = await client.getMessages(rec.sessionId, { limit: 20 });
        if (Array.isArray(msgs)) {
          const lastAsst = [...msgs].reverse().find((m) => m && (m.role === 'assistant' || !m.role) && typeof m.text === 'string' && m.text.trim());
          if (lastAsst) rec.lastText = lastAsst.text;
        }
      } catch {
        /* ignore message fetch error */
      }
    }
    await this._syncNativeWorktree(rec);
    rec.pendingInteractions = [];
    rec.error = null;
    rec.state = 'done';
    rec.updatedAt = this.now();
    const lastTurn = rec.turns.at(-1);
    if (lastTurn && (!lastTurn.endedAt || lastTurn.reason === 'input-required')) {
      lastTurn.endedAt = rec.updatedAt;
      lastTurn.reason = 'completed';
      lastTurn.finalText = rec.lastText;
    }
    await this._saveAgent(rec);

    if (rec.queuedMessages.length > 0) {
      const next = rec.queuedMessages.shift();
      await this._saveAgent(rec);
      this._startTurn(rec, client, next.message, next.message, next.timeoutMs);
    }
    return rec;
  }

  async batchInvoke({ tasks, mode = 'async', maxParallel = 6, waitMode = 'all', timeoutSeconds = 600, turnTimeoutSeconds, agentPreset } = {}) {
    await this.init();
    if (!Array.isArray(tasks) || tasks.length === 0) throw new Error('tasks must be a non-empty array');

    const settled = await runPool(tasks, maxParallel, (t) =>
      this.invoke({
        ...t,
        // Per-task agentPreset wins; otherwise inherit the batch-level request.
        ...(t.agentPreset === undefined && agentPreset !== undefined ? { agentPreset } : {}),
        mode: 'async',
        turnTimeoutSeconds: t.turnTimeoutSeconds ?? turnTimeoutSeconds,
      }),
    );
    const agents = settled.map((r, i) =>
      r.ok ? r.value : { error: r.error, taskIndex: i, name: tasks[i]?.name },
    );

    if (mode === 'sync') {
      const ids = agents.filter((a) => a.agentId).map((a) => a.agentId);
      const waited = ids.length ? await this.wait({ agents: ids, mode: waitMode, timeoutSeconds }) : { done: [], pending: [], timedOut: false };
      return { agents, ...waited };
    }
    return { agents };
  }

  async respondInteraction({
    agent,
    answers,
    answer,
    decision,
    action,
    eventId,
    callId,
    kind,
    reason,
    wait = false,
    timeoutSeconds = 600,
    turnTimeoutSeconds,
  } = {}) {
    await this.init();
    const rec = this._resolveAgent(agent);
    if (rec.backend !== 'web') {
      throw new Error('respond_interaction is only supported on the "web" backend');
    }
    const client = this.backends.web;
    if (!client || typeof client.respondInteraction !== 'function') {
      throw new Error('Web backend does not support respondInteraction');
    }

    const wasInputRequired = rec.state === 'input-required';
    if (wasInputRequired) {
      await this._reconcileInputRequired(rec);
      if (rec.state !== 'input-required' && !callId) {
        if (wait && rec.state === 'running') {
          const waited = await this.wait({ agents: [rec.agentId], mode: 'all', timeoutSeconds });
          return {
            ok: false,
            alreadyResolved: true,
            ...(waited.done[0] || this._summarizeAgent(rec)),
            timedOut: waited.timedOut,
          };
        }
        return {
          ok: false,
          alreadyResolved: true,
          ...this._summarizeAgent(rec),
        };
      }
    }

    const res = await client.respondInteraction(rec.sessionId, {
      answers,
      answer,
      decision,
      action,
      eventId,
      callId,
      kind,
      reason,
    });

    if (!res?.ok) {
      if (rec.state === 'input-required') {
        await this._reconcileInputRequired(rec);
      }
      return {
        ...res,
        agentId: rec.agentId,
        name: rec.name,
        state: rec.state,
      };
    }

    rec.pendingInteractions = [];
    rec.error = null;
    this._resumeTurn(rec, client, this._resolveTurnTimeoutMs(turnTimeoutSeconds));
    await this._saveAgent(rec);

    if (wait) {
      const waited = await this.wait({ agents: [rec.agentId], mode: 'all', timeoutSeconds });
      return {
        ok: true,
        settled: true,
        source: res.source,
        kind: res.kind,
        ...(res.eventId ? { eventId: res.eventId } : {}),
        ...(res.callId ? { callId: res.callId } : {}),
        ...(waited.done[0] || this._summarizeAgent(rec)),
        timedOut: waited.timedOut,
      };
    }

    return {
      ok: true,
      settled: true,
      source: res.source,
      kind: res.kind,
      ...(res.eventId ? { eventId: res.eventId } : {}),
      ...(res.callId ? { callId: res.callId } : {}),
      agentId: rec.agentId,
      name: rec.name,
      state: rec.state,
    };
  }

  async sendMessage({ agent, message, interrupt = false, wait = false, timeoutSeconds = 600, turnTimeoutSeconds } = {}) {
    await this.init();
    if (!message || typeof message !== 'string') throw new Error('message is required');
    const rec = this._resolveAgent(agent);
    const client = this.backends[rec.backend];
    if (!client) throw new Error(`Backend "${rec.backend}" is not configured`);
    const turnTimeoutMs = this._resolveTurnTimeoutMs(turnTimeoutSeconds);

    if (rec.state === 'input-required') {
      await this._reconcileInputRequired(rec);
      if (rec.state === 'input-required') {
        let interactions = Array.isArray(rec.pendingInteractions) ? rec.pendingInteractions : [];
        if (typeof client.getPendingInteractions === 'function') {
          try {
            const fresh = await client.getPendingInteractions(rec.sessionId, { includeContinued: false });
            if (fresh.length > 0) {
              interactions = fresh;
              rec.pendingInteractions = fresh;
              await this._saveAgent(rec);
            }
          } catch {
            /* fall back to cached pendingInteractions */
          }
        }
        const single = interactions.length === 1 ? interactions[0] : null;
        const q = single?.kind === 'question' && Array.isArray(single.questions) && single.questions.length === 1
          ? single.questions[0]
          : null;
        const autoAnswerable = Boolean(q && !q.intent && !q.multiSelect);
        if (autoAnswerable) {
          const ans = await this.respondInteraction({
            agent: rec.agentId,
            answer: message,
            eventId: single.eventId,
            callId: single.callId,
            wait,
            timeoutSeconds,
            turnTimeoutSeconds,
          });
          return { ...ans, answeredInteraction: true };
        }
        throw new Error(
          `Subagent "${rec.name}" (${rec.agentId}) is paused on an interactive prompt that cannot be auto-answered via send_message `
          + `(multi-question, multiSelect, approval, plan-review, or unavailable interaction details). `
          + `Use respond_interaction instead. Pending interactions: ${JSON.stringify(interactions)}`,
        );
      }
    }

    if (rec.state === 'running') {
      if (interrupt) {
        if (rec.backend === 'headless' || rec.backend === 'zcode' || rec.backend === 'mcode') {
          // Abort current turn and start a new tracked turn
          const flag = this._activeTurns.get(rec.agentId);
          if (flag) {
            flag.superseded = true;
            flag.cancelRequested = true;
          }
          await client.abort(rec.sessionId);
          this._startTurn(rec, client, message, message, turnTimeoutMs);
        } else {
          await client.steer(rec.sessionId, message);
          rec.turns.push({ prompt: `[steer] ${message}`, startedAt: this.now(), endedAt: null, finalText: '', usage: null, reason: 'steered' });
          await this._saveAgent(rec);
        }
      } else {
        rec.queuedMessages.push({ message, timeoutMs: turnTimeoutMs });
        await this._saveAgent(rec);
      }
    } else {
      this._startTurn(rec, client, message, message, turnTimeoutMs);
    }

    if (wait) {
      const waited = await this.wait({ agents: [rec.agentId], mode: 'all', timeoutSeconds });
      return { ok: true, ...(waited.done[0] || this._summarizeAgent(rec)), timedOut: waited.timedOut };
    }
    return {
      ok: true,
      agentId: rec.agentId,
      name: rec.name,
      state: rec.state,
      queued: rec.queuedMessages.length,
    };
  }

  _summarizeAgent(rec) {
    return {
      agentId: rec.agentId,
      name: rec.name,
      type: rec.type,
      backend: rec.backend,
      ...(rec.agentPreset ? { agentPreset: rec.agentPreset } : {}),
      state: rec.state,
      ...(rec.webUrl ? { webUrl: rec.webUrl } : {}),
      ...(rec.resumeCommand ? { resumeCommand: rec.resumeCommand } : {}),
      ...(this._monitorUrl ? { monitorUrl: this._monitorUrl } : {}),
      ...(rec.worktree ? { worktree: rec.worktree } : {}),
      ...(rec.model ? { model: rec.model } : {}),
      finalText: rec.lastText,
      ...(rec.usage ? { usage: rec.usage } : {}),
      toolCallCount: rec.toolCalls.length,
      turnCount: rec.turns.length,
      ...(rec.pendingInteractions?.length ? { pendingInteractions: rec.pendingInteractions } : {}),
      ...(rec.error ? { error: rec.error } : {}),
    };
  }

  async getMonitorSnapshot({ includeArchived = false } = {}) {
    await this.init();
    const nowTs = this.now();
    const list = [...this._agents.values()]
      .filter((a) => includeArchived || !a.archived)
      .sort((a, b) => {
        const aRun = a.state === 'running' ? 1 : 0;
        const bRun = b.state === 'running' ? 1 : 0;
        if (aRun !== bRun) return bRun - aRun;
        return (b.updatedAt || 0) - (a.updatedAt || 0);
      });

    const agents = list.map((rec) => {
      const activeTool = [...rec.toolCalls].reverse().find((t) => t.status === 'started') || null;
      const lastText = rec.lastText || '';
      const liveText = lastText.length > 4000 ? lastText.slice(-4000) : lastText;
      return {
        agentId: rec.agentId,
        name: rec.name,
        type: rec.type,
        backend: rec.backend,
        state: rec.state,
        cwd: rec.cwd,
        sessionId: rec.sessionId,
        ...(rec.model ? { model: rec.model } : {}),
        ...(rec.webUrl ? { webUrl: rec.webUrl } : {}),
        ...(rec.resumeCommand ? { resumeCommand: rec.resumeCommand } : {}),
        createdAt: rec.createdAt,
        updatedAt: rec.updatedAt,
        elapsedMs: Math.max(0, nowTs - (rec.createdAt || nowTs)),
        turnCount: rec.turns.length,
        toolCallCount: rec.toolCalls.length,
        ...(activeTool ? { activeTool } : {}),
        toolCalls: rec.toolCalls.slice(-20),
        liveText,
        recentEvents: rec.events.slice(-25),
        ...(rec.usage ? { usage: rec.usage } : {}),
        ...(rec.error ? { error: rec.error } : {}),
      };
    });

    return {
      defaultBackend: this._getEffectiveDefaultBackend(),
      allowBackendFallback: this._getEffectiveAllowBackendFallback(),
      ...(this._monitorUrl ? { monitorUrl: this._monitorUrl } : {}),
      activeAgents: agents.filter((a) => a.state === 'running').length,
      totalAgents: agents.length,
      updatedAt: nowTs,
      agents,
    };
  }

  async wait({ agents, mode = 'all', timeoutSeconds = 600, onProgress } = {}) {
    await this.init();
    const targets = agents?.length
      ? agents.map((id) => this._resolveAgent(id).agentId)
      : [...this._agents.values()].filter((a) => !a.archived && a.state === 'running').map((a) => a.agentId);

    const unique = [...new Set(targets)];
    if (agents?.length) {
      for (const id of unique) {
        const rec = this._agents.get(id);
        if (rec?.state === 'input-required') {
          await this._reconcileInputRequired(rec);
        }
      }
    }

    const isFinished = (id) => {
      const r = this._agents.get(id);
      return !r || TERMINAL_OR_READY.has(r.state);
    };

    const checkCondition = () => {
      const doneIds = unique.filter(isFinished);
      const pendingIds = unique.filter((id) => !isFinished(id));
      const satisfied =
        unique.length === 0 ||
        (mode === 'any' ? doneIds.length > 0 : pendingIds.length === 0);
      return { satisfied, doneIds, pendingIds };
    };

    const initial = checkCondition();
    if (initial.satisfied) {
      return {
        done: initial.doneIds.map((id) => this._summarizeAgent(this._agents.get(id))),
        pending: initial.pendingIds,
        timedOut: false,
      };
    }

    return new Promise((resolve) => {
      let timer = null;
      let doneCount = initial.doneIds.length;

      const finish = (timedOut) => {
        if (timer) clearTimeout(timer);
        this._events.off('agent:done', onDone);
        this._events.off('agent:event', onEv);
        const snap = checkCondition();
        resolve({
          done: snap.doneIds.map((id) => this._summarizeAgent(this._agents.get(id))),
          pending: snap.pendingIds,
          timedOut,
        });
      };

      const onDone = ({ agentId }) => {
        if (!unique.includes(agentId)) return;
        const snap = checkCondition();
        if (snap.doneIds.length !== doneCount) {
          doneCount = snap.doneIds.length;
          onProgress?.({ progress: doneCount, total: unique.length, message: `${doneCount}/${unique.length} subagents finished` });
        }
        if (snap.satisfied) finish(false);
      };

      const lastTextNotifyAt = new Map();
      const onEv = ({ agentId, event }) => {
        if (!unique.includes(agentId)) return;
        const rec = this._agents.get(agentId);
        const label = rec?.name || agentId;
        if (event.type === 'tool_call') {
          if (event.status === 'started') {
            onProgress?.({ progress: doneCount, total: unique.length, message: `${label}: running tool ${event.name}` });
          } else if (event.status === 'done' || event.status === 'error') {
            onProgress?.({ progress: doneCount, total: unique.length, message: `${label}: tool ${event.name} ${event.status}` });
          }
        } else if (event.type === 'text' && event.delta) {
          const nowTs = this.now();
          const prevTs = lastTextNotifyAt.get(agentId) || 0;
          if (nowTs - prevTs >= 1500) {
            lastTextNotifyAt.set(agentId, nowTs);
            const snippet = (rec?.lastText || event.delta).replace(/\s+/g, ' ').trim().slice(-120);
            onProgress?.({ progress: doneCount, total: unique.length, message: `${label}: ${snippet}` });
          }
        }
      };

      this._events.on('agent:done', onDone);
      this._events.on('agent:event', onEv);
      timer = setTimeout(() => finish(true), Math.max(100, (timeoutSeconds ?? 600) * 1000));
    });
  }

  async _syncNativeWorktree(rec) {
    if (!rec?.worktree?.native || rec.worktree.path) return rec.worktree;
    const client = this.backends[rec.backend];
    if (!client?.getWorktree) return rec.worktree;
    try {
      const wt = await client.getWorktree(rec.sessionId);
      if (wt?.path) {
        rec.worktree = { ...rec.worktree, ...wt, pending: false, native: true };
        rec.cwd = wt.path;
        rec.updatedAt = this.now();
        await this._saveAgent(rec);
      }
    } catch { /* ignore sync failures */ }
    return rec.worktree;
  }

  async inspect(agent, { events = 30, messages = false } = {}) {
    await this.init();
    const rec = this._resolveAgent(agent);
    await this._reconcileInputRequired(rec);
    await this._syncNativeWorktree(rec);
    let backendState = null;
    let backendMessages = null;
    const client = this.backends[rec.backend];
    if (client) {
      try { backendState = await client.getState(rec.sessionId); } catch { /* ignore */ }
      if (messages) {
        try { backendMessages = await client.getMessages(rec.sessionId, { limit: 50 }); } catch { /* ignore */ }
      }
    }
    return {
      ...this._summarizeAgent(rec),
      cwd: rec.cwd,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
      queuedMessages: rec.queuedMessages.length,
      toolCalls: rec.toolCalls,
      recentEvents: events > 0 ? rec.events.slice(-events) : [],
      turns: rec.turns,
      ...(backendState ? { backendState } : {}),
      ...(backendMessages ? { messages: backendMessages } : {}),
    };
  }

  async manage({ action, agent, state, provider, model, reasoningEffort, cleanup = false, archive = true, limit = 50, events = 30, messages = false } = {}) {
    await this.init();
    switch (action) {
      case 'list':
      case 'status': {
        let items = [...this._agents.values()].filter((a) => !a.archived);
        if (state) items = items.filter((a) => a.state === state);
        items.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        return { agents: items.slice(0, limit).map((a) => this._summarizeAgent(a)), total: items.length };
      }
      case 'inspect':
        return this.inspect(agent, { events, messages });
      case 'set_model': {
        const rec = this._resolveAgent(agent);
        const client = this.backends[rec.backend];
        if (!client) throw new Error(`Backend "${rec.backend}" not configured`);
        const cfg = this._config;
        let effProv = provider || rec.model?.provider;
        const effMod = model || rec.model?.model;
        if (!effMod) throw new Error('model is required (no previous model on agent)');
        if (!effProv && !cfg.allowAllModels) {
          const matching = cfg.enabledModels.map(parseModelKey).filter((p) => p.model === effMod && p.provider);
          if (matching.length === 1) effProv = matching[0].provider;
        }
        if (!effProv) {
          const catalog = await client.listModels();
          effProv = catalog.find((m) => m.model === effMod)?.provider;
        }
        if (!cfg.allowAllModels) {
          const key = formatModelKey(effProv, effMod);
          const allowed = effProv
            ? cfg.enabledModels.includes(key)
            : cfg.enabledModels.some((entry) => parseModelKey(entry).model === effMod);
          if (!allowed) {
            throw new Error(
              `Model "${key}" is not enabled in dsh-subagent config. Enabled models: ${cfg.enabledModels.join(', ')}. Use configure_models (or open "DSH Models") to enable it.`,
            );
          }
        }
        const selected = await client.setModel(rec.sessionId, { provider: effProv, model: effMod, reasoningEffort });
        rec.model = selected || { provider: effProv, model: effMod, ...(reasoningEffort ? { reasoningEffort } : {}) };
        rec.updatedAt = this.now();
        await this._saveAgent(rec);
        return {
          ok: true,
          agentId: rec.agentId,
          model: rec.model,
          ...(rec.backend === 'web' ? { warning: 'session/selectModel also updates the dsh web default model' } : {}),
        };
      }
      case 'cancel': {
        const rec = this._resolveAgent(agent);
        const flag = this._activeTurns.get(rec.agentId);
        if (flag) flag.cancelRequested = true;
        const client = this.backends[rec.backend];
        if (client) await client.abort(rec.sessionId);
        rec.state = 'cancelled';
        rec.queuedMessages = [];
        rec.updatedAt = this.now();
        await this._saveAgent(rec);
        this._events.emit('agent:done', { agentId: rec.agentId, state: 'cancelled' });
        return { ok: true, agentId: rec.agentId, state: rec.state };
      }
      case 'kill': {
        const rec = this._resolveAgent(agent);
        const flag = this._activeTurns.get(rec.agentId);
        if (flag) flag.cancelRequested = true;
        const client = this.backends[rec.backend];
        if (client) {
          try { await client.abort(rec.sessionId); } catch { /* ignore */ }
          try { await client.close(rec.sessionId, { archive }); } catch { /* ignore */ }
        }
        if (cleanup && rec.worktree && this.worktrees) {
          if (rec.worktree.path) {
            await this.worktrees.cleanup(rec.worktree.path, { force: true });
          } else if (rec.worktree.native && client?.cancelWorktree) {
            try { await client.cancelWorktree(rec.sessionId); } catch { /* ignore */ }
          }
          delete rec.worktree;
        }
        rec.state = 'cancelled';
        rec.archived = true;
        rec.updatedAt = this.now();
        await this._saveAgent(rec);
        this._events.emit('agent:done', { agentId: rec.agentId, state: 'cancelled' });
        return { ok: true, agentId: rec.agentId, killed: true };
      }
      case 'kill_all': {
        const active = [...this._agents.values()].filter((a) => !a.archived && a.state === 'running');
        const killed = [];
        for (const a of active) {
          killed.push(await this.manage({ action: 'kill', agent: a.agentId, cleanup, archive }));
        }
        return { ok: true, killedCount: killed.length, killed };
      }
      case 'archive': {
        const rec = this._resolveAgent(agent);
        const client = this.backends[rec.backend];
        if (client) {
          try { await client.close(rec.sessionId, { archive: true }); } catch { /* ignore */ }
        }
        rec.archived = true;
        rec.updatedAt = this.now();
        await this._saveAgent(rec);
        return { ok: true, agentId: rec.agentId, archived: true };
      }
      case 'cleanup': {
        const rec = this._resolveAgent(agent);
        await this._syncNativeWorktree(rec);
        if (rec.worktree && this.worktrees) {
          if (rec.worktree.path) {
            await this.worktrees.cleanup(rec.worktree.path, { force: true });
          } else if (rec.worktree.native && this.backends[rec.backend]?.cancelWorktree) {
            try { await this.backends[rec.backend].cancelWorktree(rec.sessionId); } catch { /* ignore */ }
          }
          delete rec.worktree;
          rec.updatedAt = this.now();
          await this._saveAgent(rec);
        }
        return { ok: true, agentId: rec.agentId, cleaned: true };
      }
      default:
        throw new Error(`Unknown manage action "${action}"`);
    }
  }

  async worktree({ action, agent, strategy, into, message, force = false, stat = false, maxBytes = 200000, query = '' } = {}) {
    await this.init();
    const rec = this._resolveAgent(agent);
    const client = this.backends[rec.backend];

    if (action === 'bases') {
      if (!client?.worktreeBases) throw new Error(`worktree "bases" requires the web backend (current: ${rec.backend})`);
      return client.worktreeBases(rec.sessionId, query || '');
    }
    if (action === 'restore') {
      if (!client?.restoreWorktree) throw new Error(`worktree "restore" requires the web backend (current: ${rec.backend})`);
      return client.restoreWorktree(rec.sessionId);
    }

    if (!this.worktrees) throw new Error('WorktreeManager is not configured');
    if (!rec.worktree) throw new Error(`Subagent "${rec.name}" (${rec.agentId}) does not have an isolated git worktree`);
    await this._syncNativeWorktree(rec);
    if (!rec.worktree.path) {
      if (action === 'cleanup' && rec.worktree.native && client?.cancelWorktree) {
        await client.cancelWorktree(rec.sessionId);
        delete rec.worktree;
        rec.updatedAt = this.now();
        await this._saveAgent(rec);
        return { ok: true, cancelledPendingNativeWorktree: true };
      }
      throw new Error(`Native dsh worktree for "${rec.name}" (${rec.agentId}) is pending first turn creation`);
    }
    const wtPath = rec.worktree.path;
    switch (action) {
      case 'status': return this.worktrees.status(wtPath);
      case 'diff': return this.worktrees.diff(wtPath, { ...(rec.worktree.base ? { base: rec.worktree.base } : {}), stat, maxBytes });
      case 'merge_check': return this.worktrees.mergeCheck(wtPath, { into });
      case 'land': return this.worktrees.land(wtPath, { strategy, into, message });
      case 'cleanup': {
        await this.worktrees.cleanup(wtPath, { force });
        delete rec.worktree;
        rec.updatedAt = this.now();
        await this._saveAgent(rec);
        return { ok: true, cleaned: wtPath };
      }
      default:
        throw new Error(`Unknown worktree action "${action}"`);
    }
  }
}

export default SubagentManager;
