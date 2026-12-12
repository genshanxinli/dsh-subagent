#!/usr/bin/env node
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DshWebClient } from './dsh-web-client.mjs';

const TERMINAL_REASONS = new Set(['idle', 'completed', 'done', 'error', 'aborted', 'input-required']);

function splitCsv(val) {
  return String(val || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function truncateText(text, maxChars = 1500) {
  const s = String(text || '').trim();
  if (!maxChars || s.length <= maxChars) return s;
  return `${s.slice(0, maxChars)}\n... [truncated ${s.length - maxChars} chars]`;
}

function extractLastAssistantText(messages) {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m || m.role !== 'assistant') continue;
    if (typeof m.text === 'string' && m.text.trim()) return m.text.trim();
    if (typeof m.content === 'string' && m.content.trim()) return m.content.trim();
    if (Array.isArray(m.content)) {
      const parts = m.content
        .filter((b) => b && (b.type === 'text' || typeof b.text === 'string'))
        .map((b) => b.text || '')
        .filter(Boolean);
      if (parts.length) return parts.join('\n').trim();
    }
  }
  return '';
}

export function parseCliArgs(argv = []) {
  const opts = {
    agents: [],
    sessions: [],
    mode: 'all',
    timeoutSeconds: 0,
    pollMs: 25000,
    maxText: 1500,
    home: process.env.DSH_SUBAGENT_HOME || path.join(os.homedir(), '.dsh-subagent'),
    baseUrl: process.env.DSH_WEB_URL || 'http://127.0.0.1:3080',
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '-h' || a === '--help') {
      opts.help = true;
    } else if (a === '--agent' || a === '-a') {
      opts.agents.push(...splitCsv(argv[++i]));
    } else if (a.startsWith('--agent=')) {
      opts.agents.push(...splitCsv(a.slice('--agent='.length)));
    } else if (a === '--session' || a === '-s') {
      opts.sessions.push(...splitCsv(argv[++i]));
    } else if (a.startsWith('--session=')) {
      opts.sessions.push(...splitCsv(a.slice('--session='.length)));
    } else if (a === '--mode' || a === '-m') {
      opts.mode = String(argv[++i] || 'all').trim();
    } else if (a.startsWith('--mode=')) {
      opts.mode = a.slice('--mode='.length).trim();
    } else if (a === '--timeout' || a === '-t') {
      opts.timeoutSeconds = Number(argv[++i] || 0);
    } else if (a.startsWith('--timeout=')) {
      opts.timeoutSeconds = Number(a.slice('--timeout='.length) || 0);
    } else if (a === '--poll-ms') {
      opts.pollMs = Math.max(100, Number(argv[++i] || 25000));
    } else if (a === '--max-text') {
      opts.maxText = Math.max(0, Number(argv[++i] || 1500));
    } else if (a === '--home') {
      opts.home = String(argv[++i] || opts.home);
    } else if (a === '--base-url') {
      opts.baseUrl = String(argv[++i] || opts.baseUrl);
    } else if (!a.startsWith('-')) {
      for (const tok of splitCsv(a)) {
        if (tok.startsWith('session-')) opts.sessions.push(tok);
        else opts.agents.push(tok);
      }
    }
  }
  if (opts.mode !== 'all' && opts.mode !== 'any') {
    throw new Error(`Invalid --mode "${opts.mode}" (expected "all" or "any")`);
  }
  if (!Number.isFinite(opts.timeoutSeconds) || opts.timeoutSeconds < 0) {
    throw new Error(`Invalid --timeout "${opts.timeoutSeconds}" (expected >= 0)`);
  }
  return opts;
}

export async function loadAgentRecords(home) {
  const dir = path.join(home, 'agents');
  let files = [];
  try {
    files = await fs.readdir(dir);
  } catch {
    return [];
  }
  const records = [];
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    try {
      const rec = JSON.parse(await fs.readFile(path.join(dir, f), 'utf8'));
      if (rec?.agentId) records.push(rec);
    } catch {
      /* ignore corrupt record */
    }
  }
  records.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return records;
}

async function readAgentRecord(home, agentId) {
  if (!agentId) return null;
  try {
    return JSON.parse(await fs.readFile(path.join(home, 'agents', `${agentId}.json`), 'utf8'));
  } catch {
    return null;
  }
}

export async function resolveTargets({ home, agents = [], sessions = [] }) {
  const records = await loadAgentRecords(home);
  const byId = new Map();
  const byName = new Map();
  const bySession = new Map();
  for (const r of records) {
    byId.set(r.agentId, r);
    if (r.name && !byName.has(r.name)) byName.set(r.name, r);
    if (r.sessionId && !bySession.has(r.sessionId)) bySession.set(r.sessionId, r);
  }

  const targets = [];
  const seen = new Set();
  const addTarget = (t) => {
    const key = t.agentId || t.sessionId;
    if (!key || seen.has(key)) return;
    seen.add(key);
    targets.push(t);
  };

  const kindOfRecord = (rec) => {
    if (rec.backend === 'web' && rec.sessionId) return 'web';
    if (rec.backend === 'zcode') return 'zcode';
    return 'headless';
  };

  for (const ref of agents) {
    const rec = byId.get(ref) || byName.get(ref);
    if (!rec) throw new Error(`Subagent not found: ${ref}`);
    addTarget({
      kind: kindOfRecord(rec),
      agentId: rec.agentId,
      name: rec.name || rec.agentId,
      sessionId: rec.sessionId || null,
      webUrl: rec.webUrl || null,
      worktreePath: rec.worktree?.path || null,
      record: rec,
    });
  }

  for (const sid of sessions) {
    const rec = bySession.get(sid) || null;
    addTarget({
      kind: 'web',
      agentId: rec?.agentId || null,
      name: rec?.name || sid,
      sessionId: sid,
      webUrl: rec?.webUrl || null,
      worktreePath: rec?.worktree?.path || null,
      record: rec,
    });
  }

  if (targets.length === 0) {
    for (const rec of records) {
      if (rec.state === 'running') {
        addTarget({
          kind: kindOfRecord(rec),
          agentId: rec.agentId,
          name: rec.name || rec.agentId,
          sessionId: rec.sessionId || null,
          webUrl: rec.webUrl || null,
          worktreePath: rec.worktree?.path || null,
          record: rec,
        });
      }
    }
  }
  return targets;
}

function isWebStateRunning(st) {
  if (!st || typeof st !== 'object') return false;
  if (typeof st.running === 'boolean') return st.running;
  return st.state === 'running' || st.state === 'busy' || st.state === 'queued';
}

async function waitWebTarget(client, target, { home, deadline, pollMs, maxText, signal }) {
  await client._ensureAuth();
  const buildResult = async (state, reason, extra = {}) => {
    const freshRec = await readAgentRecord(home, target.agentId);
    let text = freshRec?.finalText || freshRec?.lastText || '';
    if (!text && typeof client.getMessages === 'function') {
      try {
        const msgs = await client.getMessages(target.sessionId);
        text = extractLastAssistantText(msgs);
      } catch {
        /* ignore message read failure */
      }
    }
    return {
      agentId: target.agentId,
      name: target.name,
      sessionId: target.sessionId,
      state: freshRec?.state && freshRec.state !== 'running' ? freshRec.state : state,
      reason,
      webUrl: freshRec?.webUrl || target.webUrl,
      worktreePath: freshRec?.worktree?.path || target.worktreePath,
      finalText: truncateText(text, maxText),
      ...(freshRec?.error ? { error: freshRec.error } : {}),
      ...extra,
    };
  };

  const fetchPending = async (expectedKinds) => {
    if (typeof client.getPendingInteractions !== 'function') return {};
    try {
      const pendingInteractions = await client.getPendingInteractions(target.sessionId, {
        expectedKinds,
        includeContinued: false,
      });
      return { pendingInteractions };
    } catch (err) {
      return { pendingInteractions: [], interactionError: err?.message || String(err) };
    }
  };

  const st0 = await client.getState(target.sessionId);
  if (!isWebStateRunning(st0)) {
    if (Array.isArray(st0?.pendingInput) && st0.pendingInput.length > 0) {
      const details = await fetchPending(st0.pendingInput);
      return buildResult('input-required', 'input-required', { pendingInput: st0.pendingInput, ...details });
    }
    return buildResult('done', st0?.state || 'idle');
  }

  while (!signal?.aborted) {
    const remaining = Number.isFinite(deadline) ? deadline - Date.now() : pollMs;
    if (Number.isFinite(deadline) && remaining <= 0) {
      return null; // timedOut
    }
    const waitMs = Number.isFinite(deadline) ? Math.max(100, Math.min(pollMs, remaining)) : pollMs;
    const w = await client.rpc('session', 'wait', {
      request: { sessionId: target.sessionId, timeoutMs: waitMs },
    });
    if (signal?.aborted) return null;
    const reason = w?.reason || '';
    if (reason === 'timeout') continue;
    if (reason === 'input-required') {
      const pendingInput = w?.state?.pendingInput;
      const details = await fetchPending(pendingInput);
      return buildResult('input-required', 'input-required', {
        pendingInput,
        ...details,
      });
    }
    if (TERMINAL_REASONS.has(reason) || !isWebStateRunning(w?.state)) {
      return buildResult(reason === 'error' ? 'error' : 'done', reason || 'idle');
    }
  }
  return null;
}

async function waitHeadlessTarget(home, target, { deadline, maxText, signal, fallbackMs = 2000 }) {
  const formatRec = (rec) => ({
    agentId: rec.agentId,
    name: rec.name || target.name,
    sessionId: rec.sessionId || null,
    state: rec.state,
    reason: rec.error ? 'error' : rec.state,
    webUrl: rec.webUrl || null,
    worktreePath: rec.worktree?.path || target.worktreePath,
    finalText: truncateText(rec.finalText || '', maxText),
    ...(rec.error ? { error: rec.error } : {}),
  });

  const initial = await readAgentRecord(home, target.agentId);
  if (initial && initial.state !== 'running') return formatRec(initial);

  return new Promise((resolve) => {
    const agentsDir = path.join(home, 'agents');
    let settled = false;
    let watcher = null;
    let timer = null;
    let deadlineTimer = null;

    const finish = (val) => {
      if (settled) return;
      settled = true;
      try { watcher?.close(); } catch { /* ignore */ }
      if (timer) clearInterval(timer);
      if (deadlineTimer) clearTimeout(deadlineTimer);
      signal?.removeEventListener('abort', onAbort);
      resolve(val);
    };

    const onAbort = () => finish(null);
    signal?.addEventListener('abort', onAbort, { once: true });

    const check = async () => {
      if (settled || signal?.aborted) return;
      const rec = await readAgentRecord(home, target.agentId);
      if (rec && rec.state !== 'running') finish(formatRec(rec));
    };

    try {
      watcher = fsSync.watch(agentsDir, { persistent: true }, () => {
        check().catch(() => {});
      });
      watcher.on('error', () => {});
    } catch {
      /* fallback interval handles missing dir or watch error */
    }

    timer = setInterval(() => {
      check().catch(() => {});
    }, fallbackMs);

    if (Number.isFinite(deadline)) {
      const ms = Math.max(0, deadline - Date.now());
      deadlineTimer = setTimeout(() => finish(null), ms);
    }

    check().catch(() => {});
  });
}

export async function waitForTargets({
  home = process.env.DSH_SUBAGENT_HOME || path.join(os.homedir(), '.dsh-subagent'),
  baseUrl = process.env.DSH_WEB_URL || 'http://127.0.0.1:3080',
  agents = [],
  sessions = [],
  mode = 'all',
  timeoutSeconds = 0,
  pollMs = 25000,
  maxText = 1500,
  webClient,
  fallbackMs = 2000,
} = {}) {
  const targets = await resolveTargets({ home, agents, sessions });
  if (targets.length === 0) {
    return { mode, timedOut: false, done: [], pending: [] };
  }

  const client = webClient || new DshWebClient({ baseUrl, authFile: path.join(home, 'auth.json') });
  const deadline = timeoutSeconds > 0 ? Date.now() + timeoutSeconds * 1000 : Infinity;
  const ac = new AbortController();
  const done = [];
  const doneKeys = new Set();

  const keyOf = (t) => t.agentId || t.sessionId;
  const runOne = async (t) => {
    const res = t.kind === 'web'
      ? await waitWebTarget(client, t, { home, deadline, pollMs, maxText, signal: ac.signal })
      : await waitHeadlessTarget(home, t, { deadline, maxText, signal: ac.signal, fallbackMs });
    if (res) {
      doneKeys.add(keyOf(t));
      done.push(res);
      if (mode === 'any') ac.abort();
    }
    return res;
  };

  if (mode === 'any') {
    await Promise.race([
      Promise.any(targets.map((t) => runOne(t).then((r) => {
        if (!r) throw new Error('not-done');
        return r;
      }))).catch(() => null),
      ...(Number.isFinite(deadline)
        ? [new Promise((r) => setTimeout(r, Math.max(0, deadline - Date.now())))]
        : []),
    ]);
    ac.abort();
  } else {
    await Promise.all(targets.map((t) => runOne(t)));
  }

  const pending = targets
    .filter((t) => !doneKeys.has(keyOf(t)))
    .map((t) => ({ agentId: t.agentId, name: t.name, sessionId: t.sessionId }));

  const timedOut = mode === 'any' ? done.length === 0 : pending.length > 0;
  return { mode, timedOut, done, pending };
}

export async function runWaitCli(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    io.stdout.write(
      'Usage: node src/wait-cli.mjs [--agent <id|name>...] [--session <sessionId>...] [--mode all|any] [--timeout <sec>]\n'
      + 'Event-driven waiter for dsh subagents (reuses ~/.dsh-subagent/auth.json & session/wait long-poll).\n',
    );
    return 0;
  }
  const result = await waitForTargets(opts);
  io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return result.timedOut ? 124 : 0;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  runWaitCli(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      process.stderr.write(`wait-cli error: ${err?.message || err}\n`);
      process.exit(1);
    });
}
