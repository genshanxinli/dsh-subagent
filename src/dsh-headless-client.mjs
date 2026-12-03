// DshHeadlessClient — Backend implementation that drives `dsh --profile headless --json`.
// Pure Node ESM, node: builtins only.
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_WEB_PATCH = () => path.join(os.homedir(), '.dsh', 'profiles', 'web', 'cordis.patch.yml');

function isExecutable(p) {
  try {
    if (!p) return false;
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Resolve the dsh binary. Never throws; returns path or null. */
export function resolveDshBin(preferredBin) {
  try {
    const cands = [];
    const pref = preferredBin || process.env.DSH_BIN;
    if (pref) {
      if (pref.includes('/')) cands.push(pref);
      else for (const d of (process.env.PATH || '').split(path.delimiter)) if (d) cands.push(path.join(d, pref));
    }
    for (const d of (process.env.PATH || '').split(path.delimiter)) if (d) cands.push(path.join(d, 'dsh'));
    cands.push(path.join(os.homedir(), '.npm-global', 'bin', 'dsh'));
    cands.push('/usr/local/bin/dsh');
    for (const c of cands) if (isExecutable(c)) return c;
  } catch { /* ignore */ }
  return null;
}

// ---------- targeted YAML extraction for cordis.patch.yml ----------

const indentOf = (l) => l.length - l.trimStart().length;
const isBlankOrComment = (l) => /^\s*(#.*)?$/.test(l);
const unquote = (s) => {
  s = s.replace(/\s+#.*$/, '').trim();
  const m = s.match(/^(['"])(.*)\1$/);
  return m ? m[2] : s;
};

/** Split a top-level array patch file into entries: [{id, lines}] (entries start at col-0 `- `). */
function splitEntries(text) {
  const lines = text.split(/\r?\n/);
  const entries = [];
  let cur = null;
  for (const l of lines) {
    if (/^-(\s|$)/.test(l)) {
      cur = { id: null, lines: [l] };
      const m = l.match(/^-\s+id:\s*(.+)$/);
      if (m) cur.id = unquote(m[1]);
      entries.push(cur);
    } else if (cur) {
      cur.lines.push(l);
      if (cur.id == null) {
        const m = l.match(/^\s+id:\s*(.+)$/);
        if (m) cur.id = unquote(m[1]);
      }
    }
  }
  for (const e of entries) {
    while (e.lines.length && isBlankOrComment(e.lines[e.lines.length - 1])) e.lines.pop();
  }
  return entries;
}

function readText(p) {
  try {
    // Safety: never read credential stores.
    if (/credentials/i.test(path.basename(p))) return null;
    return fs.readFileSync(p, 'utf8');
  } catch {
    return null;
  }
}

function findEntry(text, id) {
  if (!text) return null;
  return splitEntries(text).find((e) => e.id === id) || null;
}

/** Child lines of `key:` found at exactly `indent` within lines. Returns {start,end} or null. */
function childRange(lines, from, to, indent, key) {
  for (let i = from; i < to; i++) {
    const l = lines[i];
    if (isBlankOrComment(l)) continue;
    if (indentOf(l) === indent && l.trimStart().startsWith(key + ':')) {
      let end = i + 1;
      while (end < to && (isBlankOrComment(lines[end]) || indentOf(lines[end]) > indent)) end++;
      return { start: i + 1, end, line: i };
    }
  }
  return null;
}

/**
 * Parse the real web profile patch. Returns
 * { llmPiAiBlock: string|null, models: [{provider, model, name, reasoningEfforts, default}],
 *   defaultModel: {provider, model, reasoningEffort?}|null }
 */
export function parseWebProfileModels(webPatchPath = DEFAULT_WEB_PATCH()) {
  const out = { llmPiAiBlock: null, models: [], defaultModel: null };
  const text = readText(webPatchPath);
  if (!text) return out;

  const def = findEntry(text, 'agent-default-model');
  if (def) {
    const d = {};
    for (const l of def.lines) {
      const m = l.match(/^\s{4}(provider|model|reasoningEffort):\s*(.+)$/);
      if (m) d[m[1]] = unquote(m[2]);
    }
    if (d.provider && d.model) out.defaultModel = d;
  }

  const llm = findEntry(text, 'llm-pi-ai');
  if (!llm) return out;
  out.llmPiAiBlock = llm.lines.join('\n');
  const L = llm.lines;
  const cfg = childRange(L, 0, L.length, 2, 'config');
  if (!cfg) return out;
  const prov = childRange(L, cfg.start, cfg.end, 4, 'providers');
  if (!prov) return out;
  // provider keys: indent 6
  const provIdx = [];
  for (let i = prov.start; i < prov.end; i++) {
    if (isBlankOrComment(L[i])) continue;
    const m = L[i].match(/^ {6}([^\s:#][^:]*):\s*$/);
    if (indentOf(L[i]) === 6 && m) provIdx.push({ name: unquote(m[1]), i });
  }
  provIdx.forEach((p, k) => {
    const end = k + 1 < provIdx.length ? provIdx[k + 1].i : prov.end;
    const mr = childRange(L, p.i + 1, end, 8, 'models');
    if (!mr) return;
    let cur = null;
    const flush = () => { if (cur) out.models.push(cur); cur = null; };
    for (let i = mr.start; i < mr.end; i++) {
      const l = L[i];
      if (isBlankOrComment(l)) continue;
      const ind = indentOf(l);
      const t = l.trim();
      const idm = t.match(/^-\s+id:\s*(.+)$/);
      if (ind === 10 && idm) {
        flush();
        const id = unquote(idm[1]);
        cur = { provider: p.name, model: id, name: id, reasoningEfforts: [], default: false };
        continue;
      }
      if (!cur) continue;
      if (ind === 12 && /^name:/.test(t)) cur.name = unquote(t.slice(5));
      else if (ind === 12 && /^reasoningEfforts:\s*$/.test(t)) {
        for (let j = i + 1; j < mr.end; j++) {
          if (isBlankOrComment(L[j])) continue;
          if (indentOf(L[j]) <= 12) break;
          const km = L[j].trim().match(/^([^:\s]+):/);
          if (km && indentOf(L[j]) === 14) cur.reasoningEfforts.push(unquote(km[1]));
        }
      } else if (ind === 12 && /^reasoningEfforts:\s*\[/.test(t)) {
        cur.reasoningEfforts = t.replace(/^reasoningEfforts:\s*\[|\].*$/g, '').split(',').map(unquote).filter(Boolean);
      }
    }
    flush();
  });
  if (out.defaultModel) {
    const dm = out.defaultModel;
    const norm = (s) => s.replace(/[-_]/g, '').toLowerCase();
    for (const m of out.models) {
      if (m.model === dm.model && norm(m.provider) === norm(dm.provider)) m.default = true;
    }
  }
  return out;
}

const yq = (s) => JSON.stringify(String(s)); // JSON strings are valid YAML double-quoted scalars

/** Build a headless patch overlay (top-level YAML array). */
export function buildHeadlessPatchYaml({ provider, model, reasoningEffort, webPatchPath } = {}) {
  const parts = [];
  const web = parseWebProfileModels(webPatchPath || DEFAULT_WEB_PATCH());
  if (provider && model) {
    let resolvedProvider = provider;
    if (web.models.length > 0 && !web.models.some((m) => m.provider === provider)) {
      const norm = (s) => String(s).replace(/[-_]/g, '').toLowerCase();
      const target = norm(provider);
      const match =
        web.models.find((m) => m.model === model && norm(m.provider) === target) ||
        web.models.find((m) => norm(m.provider) === target);
      if (match) resolvedProvider = match.provider;
    }
    let s = '- id: agent-default-model\n  name: "@deepseek-ai/dsh-agent-default-model"\n  config:\n';
    s += `    provider: ${yq(resolvedProvider)}\n    model: ${yq(model)}\n`;
    if (reasoningEffort) s += `    reasoningEffort: ${yq(reasoningEffort)}\n`;
    parts.push(s.replace(/\n$/, ''));
  }
  if (web.llmPiAiBlock) parts.push(web.llmPiAiBlock);
  if (!parts.length) return '[]\n';
  return parts.join('\n') + '\n';
}

// ---------- client ----------

const FALLBACK_MODELS = [
  { provider: 'opendesign', model: 'deepseek-v4.1-flash-eco', name: 'deepseek-v4.1-flash-eco', reasoningEfforts: ['off', 'low', 'medium', 'high', 'max'], default: true },
];

export class DshHeadlessClient {
  constructor({ bin, home, webProfileDir, dshHome } = {}) {
    this.kind = 'headless';
    this._binPref = bin;
    this.dshHome = dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
    this.webProfileDir = webProfileDir || path.join(this.dshHome, 'profiles', 'web');
    this.home = home || path.join(process.env.DSH_SUBAGENT_HOME || path.join(os.homedir(), '.dsh-subagent'));
    this.sessions = new Map();
    this._avail = null;
  }

  get webPatchPath() { return path.join(this.webProfileDir, 'cordis.patch.yml'); }

  async available() {
    if (this._avail) return this._avail;
    const bin = resolveDshBin(this._binPref);
    if (!bin) return { ok: false, bin: null, reason: 'dsh binary not found (set DSH_BIN or install dsh)' };
    const r = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 15000 });
    if (r.error || r.status !== 0) {
      return { ok: false, bin, reason: `dsh --version failed: ${r.error?.message || (r.stderr || '').trim() || 'exit ' + r.status}` };
    }
    this._avail = { ok: true, bin, version: (r.stdout || '').trim().split('\n')[0] };
    return this._avail;
  }

  async listModels() {
    const web = parseWebProfileModels(this.webPatchPath);
    if (web.models.length) return web.models;
    return FALLBACK_MODELS.map((m) => ({ ...m, reasoningEfforts: [...m.reasoningEfforts] }));
  }

  _get(id) {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`unknown session: ${id}`);
    return s;
  }

  async createSession({ cwd, provider, model, reasoningEffort, permissionMode = 'danger-full-access', approvalPolicy = 'never', addDirs = [], title } = {}) {
    const id = `hl-${randomUUID()}`;
    this.sessions.set(id, {
      id, cwd: cwd || process.cwd(), title, permissionMode, approvalPolicy, addDirs: [...addDirs],
      modelCfg: { provider, model, reasoningEffort },
      dshSessionId: null, state: 'idle', turnCount: 0, lastText: '', usage: null, toolCalls: 0,
      messages: [], child: null, aborting: null, pending: null, patchFiles: [],
    });
    return { sessionId: id, model: { provider, model: model || null, reasoningEffort } };
  }

  _writePatch(s) {
    const { provider, model, reasoningEffort } = s.modelCfg;
    const yaml = buildHeadlessPatchYaml({ provider, model, reasoningEffort, webPatchPath: this.webPatchPath });
    if (yaml.trim() === '[]') return null;
    const dir = path.join(this.home, 'patches');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `${s.id}-${Date.now()}.yml`);
    fs.writeFileSync(file, yaml, { mode: 0o600 });
    return file;
  }

  async sendPrompt(handleId, text, { onEvent, timeoutMs = 0 } = {}) {
    const s = this._get(handleId);
    if (s.child) throw new Error('turn already running; use steer() or abort() first');
    const av = await this.available();
    if (!av.ok) throw new Error(av.reason);
    const emit = (ev) => { try { onEvent?.(ev); } catch { /* listener errors ignored */ } };

    const patchFile = this._writePatch(s);
    const args = ['--profile', 'headless'];
    if (patchFile) args.push('--patch', patchFile);
    args.push('--json');
    if (s.dshSessionId) args.push('--session-id', s.dshSessionId);
    if (s.permissionMode) args.push('--permission-mode', s.permissionMode);
    if (s.approvalPolicy) args.push('--approval-policy', s.approvalPolicy);
    for (const d of s.addDirs) args.push('--add-dir', d);
    args.push('-');

    const turnId = `turn-${s.turnCount + 1}-${randomUUID().slice(0, 8)}`;
    s.turnCount++;
    s.state = 'running';
    s.messages.push({ role: 'user', text, turnId });
    s.lastArgs = args;

    const child = spawn(av.bin, args, { cwd: s.cwd, stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
    s.child = child;
    emit({ type: 'status', state: 'running' });

    let buf = '';
    let stderr = '';
    let finalEv = null;
    let usage = null;
    let errMsg = null;
    let assistantText = '';
    let timedOut = false;
    let killTimer = null;
    let timeoutTimer = null;

    const killChild = () => {
      try { child.kill('SIGTERM'); } catch { /* */ }
      killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* */ } }, 3000);
      killTimer.unref?.();
    };
    s.kill = killChild;
    if (timeoutMs > 0) timeoutTimer = setTimeout(() => { timedOut = true; killChild(); }, timeoutMs);

    const handle = (ev) => {
      switch (ev.type) {
        case 'session':
          if (ev.sessionId) s.dshSessionId = ev.sessionId;
          break;
        case 'status':
          if (ev.phase === 'turn_start') emit({ type: 'status', state: 'running' });
          else if (ev.phase === 'step_end' && ev.usage) {
            usage = ev.usage;
            s.usage = usage;
            emit({ type: 'usage', ...normUsage(ev.usage), usage: normUsage(ev.usage) });
          }
          break;
        case 'thinking':
          emit({ type: 'reasoning', delta: ev.text ?? '' });
          break;
        case 'text':
          assistantText += ev.text ?? '';
          emit({ type: 'text', delta: ev.text ?? '' });
          break;
        case 'tool_call':
          s.toolCalls++;
          emit({ type: 'tool_call', id: ev.callId, name: ev.tool, input: ev.input, status: 'started' });
          break;
        case 'tool_result':
          emit({ type: 'tool_call', id: ev.callId, status: ev.status === 'error' ? 'error' : 'done', output: ev.result ?? ev.error });
          break;
        case 'final':
          finalEv = ev;
          if (ev.sessionId) s.dshSessionId = ev.sessionId;
          break;
        case 'error':
          errMsg = ev.message || ev.error || JSON.stringify(ev);
          emit({ type: 'error', message: String(errMsg) });
          break;
        default:
      }
    };
    const feed = (line) => {
      line = line.trim();
      if (!line || line[0] !== '{') return;
      let ev;
      try { ev = JSON.parse(line); } catch { return; }
      if (ev && typeof ev === 'object') handle(ev);
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { feed(buf.slice(0, i)); buf = buf.slice(i + 1); }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c) => { stderr += c; if (stderr.length > 65536) stderr = stderr.slice(-65536); });
    child.stdin.on('error', () => {});
    child.stdin.end(text);

    const done = new Promise((resolve) => {
      let settled = false;
      const finish = (code, signal, spawnErr) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        clearTimeout(killTimer);
        if (buf.trim()) feed(buf);
        buf = '';
        s.child = null;
        s.kill = null;
        const aborted = !!s.aborting;
        s.aborting = null;
        const rawReason = finalEv ? finalEv.reason : null;
        let reason = typeof rawReason === 'string'
          ? rawReason
          : (rawReason && typeof rawReason === 'object' && typeof rawReason.kind === 'string' ? rawReason.kind : null);
        let finalText = finalEv ? (finalEv.text ?? '') : assistantText;
        if (rawReason && typeof rawReason === 'object' && rawReason.kind === 'error' && !errMsg) {
          const e = rawReason.error;
          errMsg = (typeof e === 'string' ? e : (e?.message || (e ? JSON.stringify(e) : ''))) || 'headless turn error';
          emit({ type: 'error', message: errMsg });
        }
        if (spawnErr) { errMsg = spawnErr.message; emit({ type: 'error', message: errMsg }); }
        if (timedOut) { reason = 'timeout'; emit({ type: 'error', message: `turn timed out after ${timeoutMs}ms` }); }
        else if (aborted) reason = 'aborted';
        else if (code !== 0 && !errMsg) {
          errMsg = `dsh exited with code ${code}${signal ? ' (' + signal + ')' : ''}: ${stderr.trim().slice(-500)}`;
          emit({ type: 'error', message: errMsg });
        }
        if (!reason) reason = errMsg ? 'error' : (code === 0 ? 'completed' : 'error');
        s.state = aborted ? 'aborted' : (timedOut || errMsg || code !== 0) ? 'error' : 'idle';
        s.lastText = finalText;
        s.messages.push({ role: 'assistant', text: finalText, turnId, reason });
        emit({ type: 'status', state: s.state });
        emit({ type: 'turn_end', finalText, reason, usage: usage ? normUsage(usage) : undefined });
        resolve({ finalText, usage, reason, dshSessionId: s.dshSessionId, exitCode: code, stderr, error: errMsg || undefined });
        if (patchFile) fs.unlink(patchFile, () => {});
        // run queued steer turn
        const next = s.pending;
        s.pending = null;
        if (next) this.sendPrompt(handleId, next.text, next.opts).then(next.resolve, next.reject);
      };
      child.on('error', (e) => finish(-1, null, e));
      child.on('close', (code, signal) => finish(code ?? -1, signal));
    });
    s.currentDone = done;
    return { turnId, done };
  }

  async steer(handleId, text, opts = {}) {
    const s = this._get(handleId);
    if (!s.child) return this.sendPrompt(handleId, text, opts);
    const p = new Promise((resolve, reject) => { s.pending = { text, opts, resolve, reject }; });
    await this.abort(handleId, { keepPending: true });
    const r = await p;
    return r;
  }

  async abort(handleId) {
    const s = this._get(handleId);
    if (!s.child) return;
    s.aborting = true;
    const done = s.currentDone;
    s.kill?.();
    if (done) await done.catch(() => {});
  }

  async setModel(handleId, { provider, model, reasoningEffort } = {}) {
    const s = this._get(handleId);
    if (provider !== undefined) s.modelCfg.provider = provider;
    if (model !== undefined) s.modelCfg.model = model;
    if (reasoningEffort !== undefined) s.modelCfg.reasoningEffort = reasoningEffort;
  }

  async getState(handleId) {
    const s = this._get(handleId);
    return {
      state: s.state, turnCount: s.turnCount, lastText: s.lastText,
      usage: s.usage ? normUsage(s.usage) : null, toolCalls: s.toolCalls,
      model: { ...s.modelCfg }, dshSessionId: s.dshSessionId,
    };
  }

  async getMessages(handleId, { limit } = {}) {
    const s = this._get(handleId);
    return limit ? s.messages.slice(-limit) : [...s.messages];
  }

  async close(handleId) {
    const s = this.sessions.get(handleId);
    if (!s) return;
    s.pending = null;
    if (s.child) await this.abort(handleId);
    this.sessions.delete(handleId);
  }
}

function normUsage(u) {
  const n = (...ks) => { for (const k of ks) if (typeof u[k] === 'number') return u[k]; return undefined; };
  const o = {
    inputTokens: n('inputTokens', 'input', 'promptTokens', 'input_tokens'),
    outputTokens: n('outputTokens', 'output', 'completionTokens', 'output_tokens'),
  };
  const c = n('cachedTokens', 'cacheReadTokens', 'cached', 'cacheRead');
  if (c !== undefined) o.cachedTokens = c;
  const cost = n('costUsd', 'cost');
  if (cost !== undefined) o.costUsd = cost;
  return o;
}

export default DshHeadlessClient;
