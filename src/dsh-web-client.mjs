// DshWebClient — backend for a running `dsh web` (Typert RPC over HTTP).
// Zero dependencies. Auth exchanges the launch token via GET /?token=T for a
// persistent signed cookie (survives restarts), with fallback to GET /connect?token=T.
//
// Verified wire shapes (compiled descriptors, dsh-api-*/lib/typert.remote-client.d.ts):
//   POST /api/<ns>/<method>  body {type:'client-request',rpcId,method:'ns/method',payload:{args}}
//   single-request methods:  args = { request: {...} }   (parameter name is `request`)
//   no-arg methods:          args = {}                    (session/modelCatalog, permissionPresets/catalog)
//   namespaces: session/*, permissionPresets/{catalog,set}, workspace/{create,archiveSession,unarchiveSession}

import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { connectWebSocket } from './ws-client.mjs';

function describeQuestions(questions) {
  return questions.map((q) => {
    const opts = Array.isArray(q.options) && q.options.length
      ? ` [options: ${q.options.map((o) => JSON.stringify(o.label)).join(', ')}]`
      : '';
    return `${JSON.stringify(q.id)} (${q.question})${opts}`;
  }).join('; ');
}

export function buildQuestionAnswerBatch(questions, { answers, answer } = {}) {
  if (!Array.isArray(questions) || questions.length === 0) {
    throw new Error('Cannot build answer batch: no questions found on pending interaction');
  }

  if (Array.isArray(answers)) {
    const byId = new Map();
    for (const item of answers) {
      if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id) {
        throw new Error(`Each answer item must include a non-empty string "id". Expected questions: ${describeQuestions(questions)}`);
      }
      if (byId.has(item.id)) {
        throw new Error(`Duplicate answer for question id "${item.id}"`);
      }
      byId.set(item.id, item);
    }

    const expectedIds = new Set(questions.map((q) => q.id));
    for (const id of byId.keys()) {
      if (!expectedIds.has(id)) {
        throw new Error(`Unknown question id "${id}". Expected questions: ${describeQuestions(questions)}`);
      }
    }

    const out = [];
    for (const q of questions) {
      const raw = byId.get(q.id);
      if (!raw) {
        throw new Error(`Missing answer for question id "${q.id}". Expected questions: ${describeQuestions(questions)}`);
      }
      let selected = Array.isArray(raw.selected) ? raw.selected.map(String) : [];
      const custom = raw.custom !== undefined && raw.custom !== '' ? String(raw.custom) : undefined;
      if (q.intent?.kind === 'approval') {
        if (custom !== undefined || selected.length !== 1) {
          const valid = (q.options || []).map((o) => JSON.stringify(o.label)).join(', ');
          throw new Error(`Approval question "${q.id}" requires exactly one selected option (no custom text). Valid options: ${valid}`);
        }
        if (Array.isArray(q.options) && q.options.length > 0 && !q.options.some((o) => o.label === selected[0])) {
          const valid = q.options.map((o) => JSON.stringify(o.label)).join(', ');
          throw new Error(`Invalid option "${selected[0]}" for approval question "${q.id}". Valid options: ${valid}`);
        }
      } else if (!q.multiSelect && custom !== undefined) {
        selected = [];
      }
      out.push({
        id: q.id,
        selected,
        ...(custom !== undefined ? { custom } : {}),
      });
    }
    return out;
  }

  if (typeof answer === 'string' && questions.length === 1) {
    const q = questions[0];
    const trimmed = answer.trim();
    const opts = Array.isArray(q.options) ? q.options : [];
    const exact = opts.find((o) => o.label === answer || o.label === trimmed)
      || opts.find((o) => String(o.label).toLowerCase() === trimmed.toLowerCase());
    if (exact) {
      return [{ id: q.id, selected: [exact.label] }];
    }
    if (q.intent?.kind === 'approval') {
      const valid = opts.map((o) => JSON.stringify(o.label)).join(', ');
      throw new Error(`Approval question "${q.id}" does not allow free-text answers. Choose one of: ${valid}`);
    }
    return [{ id: q.id, selected: [], custom: answer }];
  }

  throw new Error(`Structured "answers" array covering each question id is required. Pending questions: ${describeQuestions(questions)}`);
}

export function normalizeApprovalDecision(decision, action) {
  const raw = String(decision ?? action ?? '').trim().toLowerCase();
  if (raw === 'approve' || raw === 'allowed-once') return 'allowed-once';
  if (raw === 'reject' || raw === 'rejected') return 'rejected';
  if (raw === 'cancel' || raw === 'cancelled') return 'cancelled';
  throw new Error(`Invalid approval decision "${decision ?? action ?? ''}". Expected approve|allowed-once, reject|rejected, or cancel|cancelled.`);
}

export class DshRpcError extends Error {
  constructor(message, { code = 'rpc/error', details = {}, status } = {}) {
    super(message);
    this.name = 'DshRpcError';
    this.code = code;
    this.details = details;
    this.status = status;
  }
}
export class DshAuthError extends DshRpcError {
  constructor(message, opts = {}) {
    super(message, { code: 'auth/unauthorized', ...opts });
    this.name = 'DshAuthError';
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const trimSlash = (u) => String(u).replace(/\/+$/, '');

function extractDshAuthCookie(res) {
  const setCookies = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie')].filter(Boolean);
  for (const raw of setCookies) {
    const pair = String(raw).split(';')[0].trim();
    const eq = pair.indexOf('=');
    if (eq > 0 && pair.startsWith('dsh-auth-') && pair.slice(eq + 1).length > 0) {
      return pair;
    }
  }
  return undefined;
}

function sumUsage(a, b) {
  if (!b || typeof b !== 'object') return a;
  const out = { ...(a || {}) };
  for (const [k, v] of Object.entries(b)) {
    if (typeof v === 'number') out[k] = (out[k] || 0) + v;
    else if (v && typeof v === 'object') out[k] = sumUsage(out[k], v);
  }
  return out;
}

function blocksOf(message) {
  const c = message?.content;
  if (typeof c === 'string') return [{ type: 'text', text: c }];
  return Array.isArray(c) ? c : [];
}
function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : JSON.stringify(content);
  return content.map((b) => (typeof b === 'string' ? b : b?.text ?? '')).join('');
}
function parseArgs(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string' || raw === '') return {};
  try { return JSON.parse(raw); } catch { return { raw }; }
}

/** Normalize one wire event (`record.event`) to zero or more backend events. */
export function normalizeWireEvent(ev) {
  const d = ev?.data ?? {};
  switch (ev?.type) {
    case 'turn/start': return [{ type: 'status', state: 'running', seq: ev.seq }];
    case 'assistant/message': {
      const out = [];
      for (const b of blocksOf(d.message)) {
        if (b.type === 'reasoning') out.push({ type: 'reasoning', delta: b.text ?? '', seq: ev.seq });
        else if (b.type === 'text') out.push({ type: 'text', delta: b.text ?? '', seq: ev.seq });
      }
      if (d.usage) out.push({ type: 'usage', usage: d.usage, seq: ev.seq });
      return out;
    }
    case 'tool/call':
      return [{ type: 'tool_call', id: d.callId, name: d.name, input: parseArgs(d.arguments), status: 'started', seq: ev.seq }];
    case 'tool/result': {
      const m = d.message ?? {};
      const isErr = m.isError === true || d.error !== undefined;
      return [{ type: 'tool_call', id: m.toolCallId, status: isErr ? 'error' : 'done', output: textOfContent(m.content) || d.error, seq: ev.seq }];
    }
    case 'plugin:worktree/created':
      if (!d.path) return [];
      return [{
        type: 'worktree_created',
        seq: ev.seq,
        worktree: {
          path: d.path,
          branch: d.branch,
          base: d.baseCommit,
          repoRoot: d.repositoryRoot,
          native: true,
        },
      }];
    case 'plugin:client-ui-forge/worktree':
      if (d.kind === 'created' && d.path) {
        return [{
          type: 'worktree_created',
          seq: ev.seq,
          worktree: {
            path: d.path,
            branch: d.branch,
            base: d.baseCommit,
            repoRoot: d.repositoryRoot,
            native: true,
          },
        }];
      }
      return [];
    default: return [];
  }
}

export class DshWebClient {
  kind = 'web';

  constructor({
    baseUrl = process.env.DSH_WEB_URL || 'http://127.0.0.1:3080',
    launchUrl = process.env.DSH_WEB_LAUNCH_URL,
    token = process.env.DSH_WEB_TOKEN,
    cookie = process.env.DSH_WEB_COOKIE,
    authFile,
    fetchImpl = globalThis.fetch,
    wsConnectImpl = connectWebSocket,
  } = {}) {
    this.baseUrl = trimSlash(baseUrl);
    this.launchUrl = launchUrl || undefined;
    this.token = token || undefined;
    this.cookie = cookie || undefined;
    this.explicitCookie = Boolean(cookie);
    this.fetch = fetchImpl;
    this.wsConnect = wsConnectImpl;
    this.authFile = authFile || path.join(process.env.DSH_SUBAGENT_HOME || path.join(os.homedir(), '.dsh-subagent'), 'auth.json');
    this._savedLoaded = false;
    this._autoExchanged = false;
    this._cache = new Map(); // sessionId -> { lastSeq }
  }

  // ---------- auth ----------
  async loadSavedAuth() {
    if (this._savedLoaded) return false;
    this._savedLoaded = true;
    if (this.explicitCookie || this.token || this.launchUrl) return false;
    try {
      const j = JSON.parse(await fs.readFile(this.authFile, 'utf8'));
      if (j && typeof j.cookie === 'string' && j.cookie) {
        // a saved cookie is bound to its Host authority; only reuse for the same baseUrl
        if (!j.baseUrl || trimSlash(j.baseUrl) === this.baseUrl) { this.cookie = j.cookie; return true; }
      }
    } catch { /* absent or unreadable */ }
    return false;
  }

  async _saveAuth() {
    await fs.mkdir(path.dirname(this.authFile), { recursive: true, mode: 0o700 });
    const body = JSON.stringify({ baseUrl: this.baseUrl, cookie: this.cookie, updatedAt: new Date().toISOString() }, null, 2);
    await fs.writeFile(this.authFile, body, { mode: 0o600 });
    await fs.chmod(this.authFile, 0o600).catch(() => {});
  }

  async connect({ baseUrl, launchUrl, token, cookie, persist = true } = {}) {
    try {
      launchUrl = launchUrl ?? this.launchUrl;
      token = token ?? this.token;
      if (launchUrl) {
        const u = new URL(launchUrl);
        if (!baseUrl) baseUrl = u.origin + (u.pathname.replace(/\/+$/, '') === '' ? '' : u.pathname.replace(/\/+$/, ''));
        token = token ?? u.searchParams.get('token') ?? undefined;
      }
      if (baseUrl) this.baseUrl = trimSlash(baseUrl);
      if (cookie) {
        this.cookie = cookie.includes('=') ? cookie : undefined;
        if (!this.cookie) return { ok: false, baseUrl: this.baseUrl, authenticated: false, error: 'cookie must be name=value' };
        this.explicitCookie = true;
      } else if (token) {
        const res = await this.fetch(`${this.baseUrl}/?token=${encodeURIComponent(token)}`, { redirect: 'manual' });
        if (res.status === 401 || res.status === 403) {
          return { ok: false, baseUrl: this.baseUrl, authenticated: false, error: 'launch token rejected (401). Use the fresh URL printed by `dsh web`.' };
        }
        let pair = extractDshAuthCookie(res);
        if (!pair) {
          const res2 = await this.fetch(`${this.baseUrl}/connect?token=${encodeURIComponent(token)}&interactions=none`, { redirect: 'manual' });
          if (res2.status === 401 || res2.status === 403) {
            return { ok: false, baseUrl: this.baseUrl, authenticated: false, error: 'launch token rejected (401). Use the fresh URL printed by `dsh web`.' };
          }
          pair = extractDshAuthCookie(res2);
          if (!pair) {
            return { ok: false, baseUrl: this.baseUrl, authenticated: false, error: `no dsh-auth cookie in token exchange response (HTTP ${res2.status})` };
          }
        }
        this.cookie = pair;
        this._autoExchanged = true;
      } else {
        await this.loadSavedAuth();
        if (!this.cookie) return { ok: false, baseUrl: this.baseUrl, authenticated: false, error: 'no launch URL, token or cookie provided' };
      }
      const catalog = await this.rpc('session', 'modelCatalog', {});
      if (persist) await this._saveAuth().catch(() => {});
      const modelsCount = (catalog.groups || []).reduce((n, g) => n + (g.models?.length || 0), 0);
      const def = catalog.default;
      return { ok: true, baseUrl: this.baseUrl, authenticated: true, modelsCount, defaultModel: def ? `${def.provider}/${def.model}` : undefined };
    } catch (e) {
      return { ok: false, baseUrl: this.baseUrl, authenticated: !(e instanceof DshAuthError) && e?.status !== undefined, error: e?.message || String(e) };
    }
  }

  async _ensureAuth() {
    await this.loadSavedAuth();
    if (!this.cookie && !this._autoExchanged && (this.launchUrl || this.token)) {
      this._autoExchanged = true;
      await this.connect({ persist: true });
    }
  }

  // ---------- transport ----------
  async rpc(namespace, method, args = {}, { signal } = {}) {
    const rpcId = randomUUID();
    const endpoint = `${namespace}/${method}`;
    const headers = { 'content-type': 'application/json' };
    if (this.cookie) headers.cookie = this.cookie;
    const res = await this.fetch(`${this.baseUrl}/api/${endpoint}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload: { args } }),
      ...(signal ? { signal } : {}),
    });
    if (res.status === 401 || res.status === 403) {
      throw new DshAuthError(`dsh web rejected ${endpoint} (HTTP ${res.status}): not authenticated — provide the launch URL via dsh_connect`, { status: res.status });
    }
    if (!res.ok) throw new DshRpcError(`transport failure for ${endpoint}: HTTP ${res.status}`, { code: 'transport/http', status: res.status });
    let msg;
    try { msg = await res.json(); } catch { throw new DshRpcError(`non-JSON response from ${endpoint}`, { code: 'transport/bad-body', status: res.status }); }
    if (msg?.type !== 'server-response' || msg.rpcId !== rpcId) {
      throw new DshRpcError(`unexpected response envelope for ${endpoint}`, { code: 'transport/bad-envelope' });
    }
    const r = msg.result;
    if (!r?.ok) throw new DshRpcError(r?.error?.message || `${endpoint} failed`, { code: r?.error?.code, details: r?.error?.details });
    return r.value;
  }

  // ---------- contract ----------
  async available() {
    const url = this.baseUrl;
    try {
      await this._ensureAuth();
      let catalog;
      try {
        catalog = await this.rpc('session', 'modelCatalog', {});
      } catch (e) {
        if (e instanceof DshAuthError) {
          return { ok: false, reachable: true, authenticated: false, url, reason: 'dsh web is running but this client is not authenticated. Call dsh_connect with the launch URL printed by `dsh web`.' };
        }
        if (e?.status !== undefined) return { ok: false, reachable: true, authenticated: false, url, reason: e.message };
        throw e;
      }
      const modelsCount = (catalog.groups || []).reduce((n, g) => n + (g.models?.length || 0), 0);
      return { ok: true, reachable: true, authenticated: true, url, modelsCount };
    } catch (e) {
      return { ok: false, reachable: false, authenticated: false, url, reason: `dsh web not reachable at ${url}: ${e?.cause?.code || e?.message || e}` };
    }
  }

  async listModels() {
    await this._ensureAuth();
    const c = await this.rpc('session', 'modelCatalog', {});
    const out = [];
    for (const g of c.groups || []) {
      for (const m of g.models || []) {
        out.push({
          provider: g.id,
          model: m.id,
          name: m.name,
          ...(m.description ? { description: m.description } : {}),
          reasoningEfforts: (m.reasoning?.efforts || []).map((e) => e.id),
          ...(m.reasoning?.defaultEffort ? { defaultEffort: m.reasoning.defaultEffort } : {}),
          default: c.default?.provider === g.id && c.default?.model === m.id,
        });
      }
    }
    return out;
  }

  /**
   * Resolve or create the dsh Workspace for a directory path.
   * Returns undefined if the server does not support workspace/create or rejects the path.
   */
  async resolveWorkspaceId(cwd) {
    if (!cwd) return undefined;
    await this._ensureAuth();
    try {
      const res = await this.rpc('workspace', 'create', { request: { path: path.resolve(cwd) } });
      return res?.workspace?.id || undefined;
    } catch (e) {
      if (e instanceof DshAuthError) throw e;
      return undefined;
    }
  }

  async createSession({
    cwd,
    provider,
    model,
    reasoningEffort,
    permissionMode = 'danger-full-access',
    title,
    workspaceId,
    autoWorkspace = true,
    agentPreset,
    worktree = false,
    worktreeFrom = null,
    worktreeName = null,
  } = {}) {
    await this._ensureAuth();
    const warnings = [];
    let effWorkspaceId = workspaceId;
    if (effWorkspaceId === undefined && autoWorkspace && cwd) {
      effWorkspaceId = await this.resolveWorkspaceId(cwd);
    }
    const req = { sessionId: `session-${randomUUID()}` };
    if (effWorkspaceId) req.workspaceId = effWorkspaceId;
    else if (cwd) req.cwd = cwd;
    if (agentPreset) req.agentPreset = agentPreset;
    const created = await this.rpc('session', 'create', { request: req });
    const sessionId = created.sessionId;
    let selected;
    if (model) {
      let prov = provider;
      if (!prov) {
        const c = await this.rpc('session', 'modelCatalog', {});
        if (!prov) prov = (c.groups || []).find((g) => g.models?.some((m) => m.id === model))?.id;
      }
      if (!prov) throw new DshRpcError(`model "${model}" not found in any provider; call list_models`, { code: 'client/unknown-model' });
      const sel = await this.setModel(sessionId, { provider: prov, model, reasoningEffort });
      selected = sel;
      warnings.push('session/selectModel also saves the selection as the dsh default model');
    }
    if (permissionMode) {
      try { await this.rpc('permissionPresets', 'set', { request: { sessionId, preset: permissionMode } }); }
      catch (e) { warnings.push(`permission preset "${permissionMode}" not applied: ${e.message}`); }
    }
    if (title) {
      try { await this.rpc('session', 'rename', { request: { sessionId, title } }); }
      catch (e) { warnings.push(`rename failed: ${e.message}`); }
    }
    let worktreeRes;
    let worktreeFallbackReason;
    if (worktree) {
      try {
        const wt = await this.requestWorktree(sessionId, { from: worktreeFrom ?? null, name: worktreeName ?? null });
        worktreeRes = {
          native: true,
          pending: true,
          from: worktreeFrom ?? null,
          requestedName: 'requestedName' in wt ? wt.requestedName : (worktreeName ?? null),
          repoRoot: cwd || null,
        };
        if (wt.warning) warnings.push(wt.warning);
      } catch (e) {
        const code = e?.code || '';
        const isUnavailable = code === 'forgePanel/worktrees-unavailable'
          || code === 'gateway/not-found'
          || code === 'gateway/method-not-found'
          || e?.status === 404;
        if (isUnavailable) {
          worktreeFallbackReason = e.message || 'native dsh worktree unavailable';
        } else {
          throw e;
        }
      }
    }
    this._cache.set(sessionId, { lastSeq: -1 });
    return {
      sessionId,
      webUrl: `${this.baseUrl}/?session=${encodeURIComponent(sessionId)}`,
      model: selected,
      ...(worktreeRes ? { worktree: worktreeRes } : {}),
      ...(worktreeFallbackReason ? { worktreeFallbackReason } : {}),
      ...(warnings.length ? { warnings } : {}),
    };
  }

  async requestWorktree(sessionId, { from = null, name = null } = {}) {
    await this._ensureAuth();
    let requestedName = name ?? null;
    let warning;
    try {
      await this.rpc('forgePanel', 'requestWorktree', {
        sessionId,
        from: from ?? null,
        name: requestedName,
      });
    } catch (e) {
      if (e?.code === 'forgePanel/branch-exists' && requestedName !== null) {
        warning = `Worktree branch "${requestedName}" already existed; let dsh generate a unique name`;
        requestedName = null;
        await this.rpc('forgePanel', 'requestWorktree', {
          sessionId,
          from: from ?? null,
          name: null,
        });
      } else {
        throw e;
      }
    }
    return { ok: true, requestedName, ...(warning ? { warning } : {}) };
  }

  async cancelWorktree(sessionId) {
    await this._ensureAuth();
    await this.rpc('forgePanel', 'cancelWorktree', { sessionId });
    return { ok: true };
  }

  async restoreWorktree(sessionId) {
    await this._ensureAuth();
    await this.rpc('forgePanel', 'restoreWorktree', { sessionId });
    return { ok: true };
  }

  async worktreeBases(sessionId, query = '') {
    await this._ensureAuth();
    return this.rpc('forgePanel', 'worktreeBases', { sessionId, query });
  }

  async worktreeCleanup(sessionId, revision = null) {
    await this._ensureAuth();
    return this.rpc('forgePanel', 'worktreeCleanup', { sessionId, revision });
  }

  async getWorktree(sessionId) {
    await this._ensureAuth();
    const events = await this._page(sessionId);
    for (let i = events.length - 1; i >= 0; i--) {
      const normalized = normalizeWireEvent(events[i]);
      const found = normalized.find((n) => n.type === 'worktree_created');
      if (found?.worktree?.path) return found.worktree;
    }
    return null;
  }

  async setModel(sessionId, { provider, model, reasoningEffort } = {}) {
    const request = { sessionId, provider, model };
    if (reasoningEffort) request.reasoningEffort = reasoningEffort;
    const v = await this.rpc('session', 'selectModel', { request });
    return v.selected;
  }

  async steer(sessionId, text) {
    return this._prompt(sessionId, text, 'steer');
  }

  async _prompt(sessionId, text, mode) {
    const request = { requestId: randomUUID(), sessionId, mode, content: [{ type: 'text', text }] };
    await this.rpc('session', 'prompt', { request });
    return { accepted: true, requestId: request.requestId };
  }

  async abort(sessionId) {
    return this.rpc('session', 'cancel', { request: { sessionId } });
  }

  async getState(sessionId) {
    const s = await this.rpc('session', 'state', { request: { sessionId } });
    const state = s.pendingInput?.length ? 'input-required' : s.running ? 'running' : 'idle';
    return { state, running: s.running, active: s.active, queue: s.queue, pendingInput: s.pendingInput || [], cursor: s.cursor };
  }

  async _page(sessionId, maxMessages = 500) {
    const page = await this.rpc('session', 'page', { request: { address: { kind: 'session', sessionId }, maxMessages } });
    return (page.records || []).filter((r) => r?.type === 'event' && r.event).map((r) => r.event).sort((a, b) => a.seq - b.seq);
  }

  async getMessages(sessionId, { limit = 50 } = {}) {
    const events = await this._page(sessionId, Math.max(limit, 1) * 4);
    const msgs = [];
    for (const ev of events) {
      const d = ev.data ?? {};
      if (ev.type === 'user/message' || ev.type === 'input/message' || (ev.type === 'message' && d.message?.role === 'user')) {
        msgs.push({ seq: ev.seq, time: ev.time, type: ev.type, role: 'user', text: textOfContent(d.message?.content ?? d.content) });
      } else if (ev.type === 'assistant/message') {
        const blocks = blocksOf(d.message);
        msgs.push({
          seq: ev.seq, time: ev.time, type: ev.type, role: 'assistant',
          text: blocks.filter((b) => b.type === 'text').map((b) => b.text).join(''),
          reasoning: blocks.filter((b) => b.type === 'reasoning').map((b) => b.text).join('') || undefined,
          toolCalls: blocks.filter((b) => b.type === 'toolCall' || b.type === 'tool_call').map((b) => ({ id: b.id, name: b.name })),
        });
      } else if (ev.type === 'tool/call') {
        msgs.push({ seq: ev.seq, time: ev.time, type: ev.type, role: 'tool', toolCalls: [{ id: d.callId, name: d.name, input: parseArgs(d.arguments) }] });
      } else if (ev.type === 'tool/result') {
        msgs.push({ seq: ev.seq, time: ev.time, type: ev.type, role: 'tool', text: textOfContent(d.message?.content) });
      }
    }
    return msgs.slice(-limit);
  }

  async listSessions() {
    const v = await this.rpc('session', 'list', { request: {} });
    return v.items || [];
  }

  async close(sessionId, { archive = true } = {}) {
    this._cache.delete(sessionId);
    if (!archive) return { closed: true, archived: false };
    try {
      await this.rpc('workspace', 'archiveSession', { request: { sessionId, stopActive: true } });
      return { closed: true, archived: true };
    } catch (e) {
      return { closed: true, archived: false, error: e.message };
    }
  }

  // ---------- interactions ($events waterfall & continued) ----------
  _wsUrl(pathname = '/api/remote.mux') {
    const p = pathname.startsWith('/') ? pathname : `/${pathname}`;
    const base = this.baseUrl.replace(/^http(?=:)/i, 'ws');
    return `${base}${p}`;
  }

  _normalizeWaterfallFrame(frame) {
    if (!frame || frame.type !== 'waterfall') return null;
    if (frame.event === 'user-questions/request') {
      const req = frame.request || {};
      const wait = req.wait || {};
      return {
        kind: 'question',
        source: 'waterfall',
        event: frame.event,
        eventId: frame.eventId,
        sessionId: frame.agentId,
        ...(wait.callId ? { callId: wait.callId } : {}),
        timed: Boolean(wait.timed),
        questions: Array.isArray(req.questions) ? req.questions : [],
      };
    }
    if (frame.event === 'approval/request') {
      const req = frame.request || {};
      return {
        kind: 'approval',
        source: 'waterfall',
        event: frame.event,
        eventId: frame.eventId,
        sessionId: frame.agentId,
        toolName: req.toolName,
        ...(req.callId ? { callId: req.callId } : {}),
        ...(req.reason ? { reason: req.reason } : {}),
        ...(req.displayReason ? { displayReason: req.displayReason } : {}),
      };
    }
    return null;
  }

  async _openRemoteEvents({ onFrame, onError, signal, timeoutMs = 10000 } = {}) {
    await this._ensureAuth();
    let ws;
    try {
      ws = await this.wsConnect(this._wsUrl('/api/remote.mux'), {
        headers: this.cookie ? { cookie: this.cookie } : {},
        signal,
        timeoutMs,
      });
    } catch (e) {
      if (e?.status === 401 || e?.status === 403) {
        throw new DshAuthError(`dsh web rejected /api/remote.mux (HTTP ${e.status}): not authenticated — provide the launch URL via dsh_connect`, { status: e.status });
      }
      throw e;
    }

    const streamId = randomUUID();
    const frames = [];
    let closed = false;
    let ready = false;
    let clientId = null;
    let listener = typeof onFrame === 'function' ? onFrame : null;
    let errListener = typeof onError === 'function' ? onError : null;

    let resolveReady, rejectReady;
    const readyPromise = new Promise((res, rej) => {
      resolveReady = res;
      rejectReady = rej;
    });

    const close = () => {
      if (closed) return;
      closed = true;
      if (ws.readyState === 1) {
        try {
          ws.send(JSON.stringify({ type: 'cancel', streamId }));
        } catch {
          /* ignore send failure while closing */
        }
      }
      try {
        ws.close(1000, 'done');
      } catch {
        /* ignore close failure */
      }
    };

    const readyTimer = timeoutMs > 0
      ? setTimeout(() => {
          const err = new DshRpcError(`$events stream ready timed out after ${timeoutMs}ms`, { code: 'transport/timeout' });
          close();
          rejectReady(err);
        }, timeoutMs)
      : null;
    readyTimer?.unref?.();

    const failStream = (err) => {
      if (readyTimer) clearTimeout(readyTimer);
      if (!ready) rejectReady(err);
      else errListener?.(err);
    };

    ws.on('message', (raw) => {
      if (typeof raw !== 'string') return;
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (!msg || msg.streamId !== streamId) return;

      if (msg.type === 'item') {
        const val = msg.value;
        if (!val || typeof val !== 'object') return;
        if (val.type === 'ready') {
          if (readyTimer) clearTimeout(readyTimer);
          ready = true;
          clientId = val.clientId;
          resolveReady({ clientId, host: val.host });
          return;
        }
        if (val.type === 'waterfall') {
          frames.push(val);
          listener?.('waterfall', val);
          return;
        }
        if (val.type === 'cancel') {
          for (let i = frames.length - 1; i >= 0; i--) {
            if (frames[i].eventId === val.eventId) frames.splice(i, 1);
          }
          listener?.('cancel', val);
        }
        return;
      }

      if (msg.type === 'error') {
        const e = msg.error || {};
        const err = e.code === 'gateway/interactions-forbidden'
          ? new DshRpcError(
              'dsh web rejected $events (gateway/interactions-forbidden): current auth cookie has interactions=none. Re-authenticate via dsh_connect with the launch URL (GET /?token=...) to obtain a v1 cookie that supports answering interactions.',
              { code: e.code, details: e.details || {} },
            )
          : new DshRpcError(e.message || '$events stream failed', { code: e.code || 'gateway/error', details: e.details || {} });
        failStream(err);
        return;
      }

      if (msg.type === 'end') {
        if (!ready) {
          failStream(new DshRpcError('$events stream ended before ready', { code: 'transport/closed' }));
        }
      }
    });

    ws.on('error', (err) => {
      failStream(err);
    });

    ws.on('close', () => {
      if (!closed && !ready) {
        failStream(new DshRpcError('$events stream closed before ready', { code: 'transport/closed' }));
      }
      closed = true;
    });

    try {
      ws.send(JSON.stringify({ type: 'open', streamId, endpoint: '$events', payload: { args: {} } }));
      await readyPromise;
    } catch (e) {
      close();
      throw e;
    }

    return {
      clientId,
      streamId,
      frames,
      setListener(fn, onErr) {
        listener = fn || null;
        errListener = onErr || null;
      },
      close,
    };
  }

  async _getContinuedQuestions(sessionId) {
    try {
      const proj = await this.rpc('session', 'projections', { request: { sessionId } });
      const active = proj?.values?.userQuestions?.active;
      if (!Array.isArray(active)) return [];
      return active
        .filter((q) => q && q.state === 'continued')
        .map((q) => ({
          kind: 'question',
          source: 'continued',
          event: 'user-questions/continued',
          callId: q.callId,
          timed: true,
          sessionId,
          questions: Array.isArray(q.questions) ? q.questions : [],
        }));
    } catch (e) {
      if (e instanceof DshAuthError) throw e;
      const code = e?.code || '';
      if (
        code === 'gateway/not-found'
        || code === 'gateway/method-not-found'
        || code === 'session/not-found'
        || e?.status === 404
      ) {
        return [];
      }
      return [];
    }
  }

  async getPendingInteractions(sessionId, { expectedKinds, settleMs = 60, drainMs = 25, timeoutMs = 1500, includeContinued = true } = {}) {
    await this._ensureAuth();
    const skipWs = Array.isArray(expectedKinds) && expectedKinds.length === 0;
    const byEventId = new Map();

    if (!skipWs) {
      const expected = Array.isArray(expectedKinds)
        ? expectedKinds.filter((k) => k === 'question' || k === 'approval')
        : [];
      const seenKinds = new Set();

      let settleTimer = null;
      let maxTimer = null;
      let resolveDone;
      let rejectDone;
      const donePromise = new Promise((res, rej) => {
        resolveDone = res;
        rejectDone = rej;
      });

      const finish = () => {
        if (settleTimer) clearTimeout(settleTimer);
        if (maxTimer) clearTimeout(maxTimer);
        resolveDone();
      };

      const scheduleSettle = () => {
        if (settleTimer) clearTimeout(settleTimer);
        const allSeen = expected.length > 0 && expected.every((k) => seenKinds.has(k));
        const waitMs = allSeen ? drainMs : settleMs;
        settleTimer = setTimeout(finish, Math.max(0, waitMs));
        settleTimer.unref?.();
      };

      const handleFrame = (kind, frame) => {
        if (kind === 'cancel') {
          byEventId.delete(frame.eventId);
          return;
        }
        if (kind === 'waterfall' && frame.agentId === sessionId) {
          const norm = this._normalizeWaterfallFrame(frame);
          if (norm) {
            byEventId.set(norm.eventId, norm);
            seenKinds.add(norm.kind);
          }
          scheduleSettle();
        }
      };

      const stream = await this._openRemoteEvents({
        timeoutMs,
        onFrame: handleFrame,
        onError: (err) => {
          if (settleTimer) clearTimeout(settleTimer);
          if (maxTimer) clearTimeout(maxTimer);
          rejectDone(err);
        },
      });

      try {
        for (const f of stream.frames) handleFrame('waterfall', f);
        maxTimer = setTimeout(finish, Math.max(10, timeoutMs));
        maxTimer.unref?.();
        scheduleSettle();
        await donePromise;
      } finally {
        stream.close();
      }
    }

    const out = [...byEventId.values()];
    if (includeContinued) {
      const continued = await this._getContinuedQuestions(sessionId);
      const seenCallIds = new Set(out.map((i) => i.callId).filter(Boolean));
      for (const item of continued) {
        if (!item.callId || !seenCallIds.has(item.callId)) {
          out.push(item);
        }
      }
    }
    return out;
  }

  async respondInteraction(sessionId, { answers, answer, decision, action, eventId, callId, kind, reason, settleMs = 60, timeoutMs = 5000 } = {}) {
    await this._ensureAuth();

    const effectiveKind = kind || (
      (answers || answer !== undefined) && !decision
        ? 'question'
        : (decision && !answers && answer === undefined ? 'approval' : undefined)
    );

    const matchesTarget = (item) => {
      if (!item || item.sessionId !== sessionId) return false;
      if (eventId && item.eventId !== eventId) return false;
      if (callId && item.callId !== callId) return false;
      if (effectiveKind && item.kind !== effectiveKind) return false;
      return true;
    };

    const byEventId = new Map();
    let resolveMatch;
    let rejectMatch;
    let settled = false;
    let settleTimer = null;

    const matchPromise = new Promise((res, rej) => {
      resolveMatch = res;
      rejectMatch = rej;
    });

    const finishMatch = (val) => {
      if (settled) return;
      settled = true;
      if (settleTimer) clearTimeout(settleTimer);
      resolveMatch(val);
    };

    const handleFrame = (frameKind, frame) => {
      if (settled) return;
      if (frameKind === 'cancel') {
        byEventId.delete(frame.eventId);
        return;
      }
      if (frameKind === 'waterfall' && frame.agentId === sessionId) {
        const norm = this._normalizeWaterfallFrame(frame);
        if (norm) {
          byEventId.set(norm.eventId, norm);
          if (matchesTarget(norm)) {
            finishMatch(norm);
          }
        }
      }
    };

    const stream = await this._openRemoteEvents({
      timeoutMs,
      onFrame: handleFrame,
      onError: (err) => {
        if (settled) return;
        settled = true;
        if (settleTimer) clearTimeout(settleTimer);
        rejectMatch(err);
      },
    });

    let match = null;
    try {
      for (const f of stream.frames) {
        if (settled) break;
        handleFrame('waterfall', f);
      }
      if (!settled) {
        settleTimer = setTimeout(() => finishMatch(null), Math.max(10, settleMs));
        settleTimer.unref?.();
      }
      match = await matchPromise;

      if (match) {
        let outcome;
        if (match.kind === 'question') {
          if (action === 'cancel' || action === 'reject') {
            outcome = {
              kind: 'rejected',
              error: {
                name: 'UserQuestionError',
                code: 'ASK_ABORTED',
                message: reason || 'ask_user_question was cancelled by orchestrator',
              },
            };
          } else {
            const batch = buildQuestionAnswerBatch(match.questions, { answers, answer });
            outcome = { kind: 'result', value: { answers: batch } };
          }
        } else if (match.kind === 'approval') {
          const approvalOutcome = normalizeApprovalDecision(decision, action);
          outcome = { kind: 'result', value: approvalOutcome };
        } else {
          throw new Error(`Unsupported pending interaction kind "${match.kind}"`);
        }

        // Keep the $events stream open until $events/result returns.
        await this.rpc('$events', 'result', {
          clientId: stream.clientId,
          eventId: match.eventId,
          outcome,
        });

        return {
          ok: true,
          settled: true,
          source: 'waterfall',
          kind: match.kind,
          eventId: match.eventId,
          ...(match.callId ? { callId: match.callId } : {}),
          outcome,
        };
      }
    } finally {
      if (settleTimer) clearTimeout(settleTimer);
      stream.close();
    }

    if (kind !== 'approval' && !eventId) {
      const continued = await this._getContinuedQuestions(sessionId);
      const filtered = callId ? continued.filter((q) => q.callId === callId) : continued;
      if (filtered.length > 1) {
        throw new Error(`Multiple continued questions are pending (${filtered.map((q) => q.callId).join(', ')}); pass callId to choose one.`);
      }
      if (filtered.length === 1) {
        const target = filtered[0];
        if (action === 'cancel' || action === 'reject') {
          throw new Error(`Continued timed question "${target.callId}" cannot be cancelled via RPC; provide an answer instead.`);
        }
        const batch = buildQuestionAnswerBatch(target.questions, { answers, answer });
        const accepted = await this.rpc('userQuestions', 'answer', {
          agentId: sessionId,
          callId: target.callId,
          answer: { answers: batch },
        });
        return {
          ok: Boolean(accepted),
          settled: Boolean(accepted),
          source: 'continued',
          kind: 'question',
          callId: target.callId,
          answers: batch,
          ...(!accepted ? { alreadyResolved: true } : {}),
        };
      }
    }

    return {
      ok: false,
      alreadyResolved: true,
      error: 'No matching pending interaction found (it may have already been answered or cancelled in dsh web UI)',
    };
  }

  async _waitForTurn(sessionId, { baseline, turnId = null, onEvent, timeoutMs = 0, pollMs = 25000, graceMs = 20000, emitQueued = true } = {}) {
    const emit = (ev) => { try { onEvent?.(ev); } catch { /* listener errors never break the loop */ } };
    const hasTimeout = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0;
    const deadline = hasTimeout ? Date.now() + timeoutMs : Infinity;

    let lastSeq = baseline;
    this._cache.set(sessionId, { lastSeq });
    let usage;
    let finalText = '';
    let reason;
    let sawTurnEnd = false;
    let idleSince;
    if (emitQueued) emit({ type: 'status', state: 'queued', turnId });
    try {
      for (;;) {
        const remaining = hasTimeout ? deadline - Date.now() : pollMs;
        if (hasTimeout && remaining <= 0) {
          await this.abort(sessionId).catch(() => {});
          emit({ type: 'error', message: 'timeout' });
          return { finalText, usage, reason: 'timeout', error: 'timeout', lastSeq };
        }
        const w = await this.rpc('session', 'wait', {
          request: { sessionId, timeoutMs: hasTimeout ? Math.max(1, Math.min(pollMs, remaining)) : pollMs },
        });
        const events = (await this._page(sessionId)).filter((e) => e.seq > lastSeq);
        for (const ev of events) {
          lastSeq = Math.max(lastSeq, ev.seq);
          this._cache.set(sessionId, { lastSeq });
          for (const n of normalizeWireEvent(ev)) {
            if (n.type === 'text') finalText = n.delta; // last assistant text block of the turn
            if (n.type === 'usage') usage = sumUsage(usage, n.usage);
            emit(n);
          }
          if (ev.type === 'turn/end') { sawTurnEnd = true; reason = ev.data?.reason ?? 'completed'; }
        }
        if (sawTurnEnd) {
          emit({ type: 'turn_end', finalText, reason, usage });
          return { finalText, usage, reason, lastSeq };
        }
        if (w.reason === 'input-required') {
          const pendingInput = w.state?.pendingInput || [];
          let pendingInteractions = [];
          let interactionError;
          try {
            pendingInteractions = await this.getPendingInteractions(sessionId, {
              expectedKinds: pendingInput,
              includeContinued: false,
            });
          } catch (e) {
            interactionError = e?.message || String(e);
          }
          emit({
            type: 'status',
            state: 'input-required',
            pendingInput,
            pendingInteractions,
            ...(interactionError ? { interactionError } : {}),
          });
          return {
            finalText,
            usage,
            reason: 'input-required',
            inputRequired: true,
            pendingInput,
            pendingInteractions,
            lastSeq,
            ...(interactionError ? { interactionError } : {}),
          };
        }
        if (w.reason === 'idle') {
          // Idle before this prompt's turn ended: the turn may not have started yet. Grace period.
          idleSince ??= Date.now();
          if (Date.now() - idleSince > graceMs) {
            emit({ type: 'turn_end', finalText, reason: 'unknown', usage });
            return { finalText, usage, reason: 'unknown', lastSeq };
          }
          await sleep(150);
        } else {
          idleSince = undefined;
        }
      }
    } catch (e) {
      emit({ type: 'error', message: e?.message || String(e) });
      return { finalText, usage, reason: 'error', error: e?.message || String(e), lastSeq };
    }
  }

  /**
   * Submit a prompt (queue mode) and drive a session/wait long-poll loop.
   * Returns {turnId, done}; `done` resolves to {finalText, usage, reason, inputRequired?, error?}.
   * Pass timeoutMs <= 0 (default 0) for unlimited turn execution time.
   */
  async sendPrompt(sessionId, text, { onEvent, timeoutMs = 0, pollMs = 25000, graceMs = 20000 } = {}) {
    await this._ensureAuth();
    const state0 = await this.rpc('session', 'state', { request: { sessionId } });
    const baseline = state0.cursor ?? -1;
    const accepted = await this._prompt(sessionId, text, 'queue');
    const turnId = accepted.requestId;
    const done = this._waitForTurn(sessionId, { baseline, turnId, onEvent, timeoutMs, pollMs, graceMs, emitQueued: true });
    return { turnId, done };
  }

  /**
   * Resume tracking an existing turn on a session (e.g. after responding to a pending interaction).
   */
  async resumeTurn(sessionId, { baselineSeq, onEvent, timeoutMs = 0, pollMs = 25000, graceMs = 20000 } = {}) {
    await this._ensureAuth();
    let baseline = baselineSeq;
    if (baseline === undefined || baseline === null) {
      const cached = this._cache.get(sessionId)?.lastSeq;
      if (typeof cached === 'number') {
        baseline = cached;
      } else {
        const state0 = await this.rpc('session', 'state', { request: { sessionId } });
        baseline = state0.cursor ?? -1;
      }
    }
    const done = this._waitForTurn(sessionId, { baseline, turnId: null, onEvent, timeoutMs, pollMs, graceMs, emitQueued: false });
    return { turnId: null, done };
  }
}

export default DshWebClient;
