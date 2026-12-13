import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SubagentManager } from '../src/subagent-manager.mjs';
import { DEFAULT_REASONING_EFFORT } from '../src/presets.mjs';
import { WorktreeManager, git } from '../src/worktree-manager.mjs';

function makeMockBackend(kind, { ok = true, reachable = false, authenticated = false, url = 'http://127.0.0.1:3080', delayMs = 20 } = {}) {
  const sessions = new Map();
  let counter = 0;
  return {
    kind,
    _ok: ok,
    _reachable: reachable,
    _authenticated: authenticated,
    calls: [],
    async available() {
      return this._ok
        ? { ok: true, reachable: true, authenticated: true, url, modelsCount: 2 }
        : { ok: false, reachable: this._reachable, authenticated: this._authenticated, url, reason: `${kind} unavailable` };
    },
    async connect({ launchUrl }) {
      this._ok = true;
      this._authenticated = true;
      return { ok: true, baseUrl: url, authenticated: true, launchUrl };
    },
    async listModels() {
      return [
        { provider: 'opendesign', model: 'deepseek-v4.1-flash-eco', name: 'Flash Eco', reasoningEfforts: ['low', 'medium'], default: true },
        { provider: 'opendesign', model: 'deepseek-reasoner', name: 'Reasoner', reasoningEfforts: ['medium', 'high'] },
      ];
    },
    async createSession(opts) {
      this.calls.push({ op: 'createSession', opts });
      const sessionId = `${kind}-sess-${++counter}`;
      sessions.set(sessionId, { opts, turns: [], aborted: false });
      return {
        sessionId,
        ...(kind === 'web' ? { webUrl: `${url}/?session=${sessionId}` } : {}),
        model: opts.model ? { provider: opts.provider || 'opendesign', model: opts.model, reasoningEffort: opts.reasoningEffort } : null,
      };
    },
    sendPrompt(sessionId, text, { onEvent, timeoutMs }) {
      this.calls.push({ op: 'sendPrompt', sessionId, text, timeoutMs });
      const s = sessions.get(sessionId);
      s.aborted = false;
      const turnId = `turn-${s.turns.length + 1}`;
      s.turns.push(text);
      const done = new Promise((resolve) => {
        setTimeout(() => {
          if (s.aborted) {
            resolve({ finalText: '', reason: 'aborted' });
            return;
          }
          onEvent?.({ type: 'tool_call', id: 'tc1', name: 'read_file', input: { path: 'a.txt' }, status: 'started' });
          onEvent?.({ type: 'tool_call', id: 'tc1', status: 'done', output: 'ok' });
          onEvent?.({ type: 'text', delta: `reply:${text.slice(-20)}` });
          onEvent?.({ type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } });
          resolve({ finalText: `reply:${text.slice(-20)}`, usage: { inputTokens: 10, outputTokens: 5 }, reason: 'completed' });
        }, delayMs);
      });
      return Promise.resolve({ turnId, done });
    },
    async steer(sessionId, text) {
      this.calls.push({ op: 'steer', sessionId, text });
      return { accepted: true };
    },
    async abort(sessionId) {
      this.calls.push({ op: 'abort', sessionId });
      const s = sessions.get(sessionId);
      if (s) s.aborted = true;
    },
    async setModel(sessionId, modelCfg) {
      this.calls.push({ op: 'setModel', sessionId, modelCfg });
      return modelCfg;
    },
    async getState(sessionId) {
      return { state: sessions.has(sessionId) ? 'idle' : 'unknown' };
    },
    async getMessages(sessionId) {
      const s = sessions.get(sessionId);
      return (s?.turns || []).map((t, i) => ({ seq: i + 1, text: t }));
    },
    async close(sessionId) {
      this.calls.push({ op: 'close', sessionId });
    },
  };
}

let tmp;
beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mgr-')));
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

test('types: built-in presets + custom defineType persists across instances', async () => {
  const web = makeMockBackend('web');
  const mgr = new SubagentManager({ home: tmp, backends: { web } });
  const builtins = await mgr.listTypes();
  assert.ok(builtins.some((t) => t.name === 'coder' && t.isolation === 'worktree'));
  assert.ok(builtins.some((t) => t.name === 'explorer' && t.readOnly === true));

  await mgr.defineType({ name: 'sec', description: 'Security audit', systemPrompt: 'Audit carefully', readOnly: true });
  const mgr2 = new SubagentManager({ home: tmp, backends: { web } });
  const types2 = await mgr2.listTypes();
  assert.ok(types2.some((t) => t.name === 'sec' && t.readOnly === true));
  await mgr2.deleteType('sec');
  await assert.rejects(() => mgr2.deleteType('coder'));
});

test('backend routing: auto prefers web, falls back to headless with notice, explicit web errors', async () => {
  const web = makeMockBackend('web', { ok: false, reachable: true, authenticated: false });
  const headless = makeMockBackend('headless', { ok: true });
  const mgr = new SubagentManager({ home: tmp, backends: { web, headless } });

  await assert.rejects(() => mgr.invoke({ prompt: 'hi', backend: 'web' }), /dsh_connect/);

  const res = await mgr.invoke({ prompt: 'hi', mode: 'sync' });
  assert.equal(res.backend, 'headless');
  assert.ok(res.warnings.some((w) => w.includes('dsh_connect')));

  await mgr.connectWeb({ launchUrl: 'http://127.0.0.1:3080/?token=abc' });
  const res2 = await mgr.invoke({ prompt: 'hi2', mode: 'sync' });
  assert.equal(res2.backend, 'web');
  assert.ok(res2.webUrl.includes('http://127.0.0.1:3080/?session='));
});

test('invoke prepends subagent_instructions and supports batch_invoke + wait any/all', async () => {
  const web = makeMockBackend('web', { delayMs: 30 });
  const mgr = new SubagentManager({ home: tmp, backends: { web } });

  const batch = await mgr.batchInvoke({
    tasks: [
      { prompt: 'task-one', name: 't1', type: 'explorer' },
      { prompt: 'task-two', name: 't2', type: 'fast' },
    ],
    mode: 'async',
  });
  assert.equal(batch.agents.length, 2);

  const anyRes = await mgr.wait({ agents: ['t1', 't2'], mode: 'any' });
  assert.ok(anyRes.done.length >= 1);

  const allRes = await mgr.wait({ agents: ['t1', 't2'], mode: 'all' });
  assert.equal(allRes.done.length, 2);
  assert.equal(allRes.timedOut, false);
  assert.ok(web.calls.some((c) => c.op === 'sendPrompt' && /<subagent_instructions role="explorer">/.test(c.text)));
  assert.ok(web.calls.some((c) => c.op === 'sendPrompt' && /<subagent_instructions role="fast">/.test(c.text)));
});

test('send_message: idle continuation, queued while running, steer with interrupt', async () => {
  const web = makeMockBackend('web', { delayMs: 40 });
  const mgr = new SubagentManager({ home: tmp, backends: { web } });

  const a = await mgr.invoke({ prompt: 'first', name: 'worker', mode: 'async' });
  // Queue while running
  const q = await mgr.sendMessage({ agent: 'worker', message: 'queued-msg', interrupt: false });
  assert.equal(q.queued, 1);
  // Wait for both initial + queued turn to complete
  await mgr.wait({ agents: [a.agentId], mode: 'all' });
  const info = await mgr.inspect('worker', { messages: true });
  assert.equal(info.turns.length, 2);
  assert.equal(info.state, 'done');

  // Steer while running
  await mgr.sendMessage({ agent: 'worker', message: 'turn3' });
  await mgr.sendMessage({ agent: 'worker', message: 'steer-now', interrupt: true });
  assert.ok(web.calls.some((c) => c.op === 'steer' && c.text === 'steer-now'));
  await mgr.wait({ agents: [a.agentId], mode: 'all' });
});

test('manage_subagents: list, set_model, cancel, kill, kill_all', async () => {
  const web = makeMockBackend('web', { delayMs: 80 });
  const mgr = new SubagentManager({ home: tmp, backends: { web }, modelConfig: { allowAllModels: true } });

  const a1 = await mgr.invoke({ prompt: 'p1', name: 'a1' });
  const sw = await mgr.manage({ action: 'set_model', agent: 'a1', model: 'deepseek-reasoner', reasoningEffort: 'high' });
  assert.equal(sw.model.model, 'deepseek-reasoner');
  assert.ok(sw.warning);

  const c = await mgr.manage({ action: 'cancel', agent: a1.agentId });
  assert.equal(c.state, 'cancelled');

  await mgr.invoke({ prompt: 'p2', name: 'a2' });
  const ka = await mgr.manage({ action: 'kill_all' });
  assert.equal(ka.killedCount, 1);
  assert.equal((await mgr.manage({ action: 'list' })).total, 1); // a1 not archived, a2 killed/archived
});

test('worktree isolation: create, diff, merge_check, land, cleanup + non-git fallback', async () => {
  const repo = path.join(tmp, 'repo');
  await fs.mkdir(repo);
  await git(['init', '-q', '-b', 'main'], { cwd: repo });
  await git(['config', 'user.name', 't'], { cwd: repo });
  await git(['config', 'user.email', 't@t'], { cwd: repo });
  await fs.writeFile(path.join(repo, 'f.txt'), 'base\n');
  await git(['add', '-A'], { cwd: repo });
  await git(['commit', '-qm', 'init'], { cwd: repo });

  const web = makeMockBackend('web', { delayMs: 10 });
  const wm = new WorktreeManager({ root: path.join(tmp, 'wts') });
  const mgr = new SubagentManager({ home: tmp, backends: { web }, worktrees: wm });

  const a = await mgr.invoke({ prompt: 'code', type: 'coder', cwd: repo, mode: 'sync' });
  assert.ok(a.worktree?.path);
  await fs.writeFile(path.join(a.worktree.path, 'added.txt'), 'hello\n');

  const d = await mgr.worktree({ action: 'diff', agent: a.agentId });
  assert.match(d.patch, /\+hello/);
  const mc = await mgr.worktree({ action: 'merge_check', agent: a.agentId });
  assert.equal(mc.clean, true);
  const landed = await mgr.worktree({ action: 'land', agent: a.agentId, strategy: 'merge', message: 'land test' });
  assert.equal(landed.ok, true);
  assert.equal(await fs.readFile(path.join(repo, 'added.txt'), 'utf8'), 'hello\n');
  await mgr.worktree({ action: 'cleanup', agent: a.agentId });

  // Non-git dir falls back cleanly with warning
  const nonGit = path.join(tmp, 'nongit');
  await fs.mkdir(nonGit);
  const b = await mgr.invoke({ prompt: 'code', isolation: 'worktree', cwd: nonGit, mode: 'sync' });
  assert.ok(b.warnings.some((w) => w.includes('Not a git repository')));
});

test('rehydration marks stale running agents as error', async () => {
  await fs.mkdir(path.join(tmp, 'agents'), { recursive: true });
  await fs.writeFile(
    path.join(tmp, 'agents', 'dsh-stale.json'),
    JSON.stringify({ agentId: 'dsh-stale', name: 'stale', state: 'running', backend: 'headless', turns: [], toolCalls: [], events: [], queuedMessages: [] }),
  );
  const mgr = new SubagentManager({ home: tmp, backends: { web: makeMockBackend('web') } });
  const info = await mgr.inspect('stale');
  assert.equal(info.state, 'error');
  assert.match(info.error, /exited/);
});

test('model allowlist: defaults to flash + flash-eco, enforces on invoke/set_model, persists config', async () => {
  const web = makeMockBackend('web', { delayMs: 10 });
  const mgr = new SubagentManager({ home: tmp, backends: { web } });

  const cfg = await mgr.getModelConfig();
  assert.deepEqual(cfg.enabledModels, ['opendesign/deepseek-v4.1-flash', 'opendesign/deepseek-v4.1-flash-eco']);
  assert.equal(cfg.defaultModel, 'opendesign/deepseek-v4.1-flash-eco');
  assert.equal(cfg.allowAllModels, false);

  const listed = await mgr.listModels();
  assert.equal(listed.totalCatalogCount, 2);
  assert.equal(listed.enabledCount, 1); // only flash-eco is in mock catalog out of the 2 defaults
  assert.equal(listed.models[0].model, 'deepseek-v4.1-flash-eco');

  const fullListed = await mgr.listModels({ includeDisabled: true });
  assert.equal(fullListed.models.length, 2);
  assert.equal(fullListed.models.find((m) => m.model === 'deepseek-reasoner').enabled, false);

  // Default invoke uses opendesign/deepseek-v4.1-flash-eco
  await mgr.invoke({ prompt: 'default model check', mode: 'sync' });
  const firstCreate = web.calls.find((c) => c.op === 'createSession');
  assert.equal(firstCreate.opts.provider, 'opendesign');
  assert.equal(firstCreate.opts.model, 'deepseek-v4.1-flash-eco');

  // Disabled model is rejected on invoke and set_model
  await assert.rejects(
    () => mgr.invoke({ prompt: 'blocked', model: 'deepseek-reasoner', mode: 'sync' }),
    /not enabled/,
  );
  const w = await mgr.invoke({ prompt: 'ok', model: 'deepseek-v4.1-flash-eco', mode: 'async' });
  await assert.rejects(
    () => mgr.manage({ action: 'set_model', agent: w.agentId, model: 'deepseek-reasoner' }),
    /not enabled/,
  );

  // Enable deepseek-reasoner & verify persistence across restart
  await mgr.setModelConfig({
    enabledModels: ['opendesign/deepseek-v4.1-flash', 'opendesign/deepseek-reasoner'],
    defaultModel: 'opendesign/deepseek-reasoner',
    allowAllModels: false,
  });
  const mgr2 = new SubagentManager({ home: tmp, backends: { web } });
  const cfg2 = await mgr2.getModelConfig();
  assert.equal(cfg2.defaultModel, 'opendesign/deepseek-reasoner');
  const allowedNow = await mgr2.invoke({ prompt: 'now allowed', mode: 'sync' });
  assert.equal(allowedNow.model.model, 'deepseek-reasoner');

  // Reset restores default 2 models
  const resetRes = await mgr2.setModelConfig({ reset: true });
  assert.deepEqual(resetRes.config.enabledModels, ['opendesign/deepseek-v4.1-flash', 'opendesign/deepseek-v4.1-flash-eco']);
  assert.equal(resetRes.config.defaultModel, 'opendesign/deepseek-v4.1-flash-eco');
  assert.equal(resetRes.config.defaultTurnTimeoutSeconds, 0);
});

test('turn timeout defaults to 0 (unlimited) and is decoupled from wait timeoutSeconds', async () => {
  const web = makeMockBackend('web', { delayMs: 250 });
  const mgr = new SubagentManager({ home: tmp, backends: { web } });

  // invoke defaults to turnTimeoutSeconds=0 even if sync/wait timeoutSeconds is short
  const asyncAgent = await mgr.invoke({ prompt: 'long work', name: 'long1', mode: 'async', timeoutSeconds: 1 });
  await new Promise((r) => setTimeout(r, 20));
  const firstPrompt = web.calls.find((c) => c.op === 'sendPrompt');
  assert.equal(firstPrompt.timeoutMs, 0);

  // wait timing out does NOT abort or cancel the running subagent
  const timedOutWait = await mgr.wait({ agents: [asyncAgent.agentId], mode: 'all', timeoutSeconds: 0.05 });
  assert.equal(timedOutWait.timedOut, true);
  assert.deepEqual(timedOutWait.pending, [asyncAgent.agentId]);
  assert.equal(web.calls.some((c) => c.op === 'abort'), false);

  // Second wait finishes cleanly
  const doneWait = await mgr.wait({ agents: [asyncAgent.agentId], mode: 'all', timeoutSeconds: 5 });
  assert.equal(doneWait.timedOut, false);
  assert.equal(doneWait.done[0].state, 'done');

  // Explicit turnTimeoutSeconds & persisted defaultTurnTimeoutSeconds
  await mgr.invoke({ prompt: 'capped', name: 'capped1', turnTimeoutSeconds: 45 });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(web.calls.filter((c) => c.op === 'sendPrompt').at(-1).timeoutMs, 45000);

  await mgr.setModelConfig({ defaultTurnTimeoutSeconds: 1800 });
  const mgr2 = new SubagentManager({ home: tmp, backends: { web } });
  assert.equal((await mgr2.getModelConfig()).defaultTurnTimeoutSeconds, 1800);
  await mgr2.invoke({ prompt: 'uses cfg', name: 'cfg1' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(web.calls.filter((c) => c.op === 'sendPrompt').at(-1).timeoutMs, 1800000);
  await mgr2.wait({ mode: 'all', timeoutSeconds: 5 });
});

test('default permissionMode is danger-full-access across all built-in presets with explicit override', async () => {
  const web = makeMockBackend('web', { delayMs: 10 });
  const mgr = new SubagentManager({ home: tmp, backends: { web } });

  await mgr.invoke({ prompt: 'exp', type: 'explorer', mode: 'sync' });
  await mgr.invoke({ prompt: 'gen', type: 'general', mode: 'sync' });
  await mgr.invoke({ prompt: 'ovr', type: 'general', permissionMode: 'read-only', mode: 'sync' });

  const creates = web.calls.filter((c) => c.op === 'createSession').map((c) => c.opts);
  assert.equal(creates[0].permissionMode, 'danger-full-access');
  assert.equal(creates[1].permissionMode, 'danger-full-access');
  assert.equal(creates[1].approvalPolicy, 'never');
  assert.equal(creates[2].permissionMode, 'read-only');
});

test('native dsh web worktree: uses forgePanel/requestWorktree, captures created path, supports bases/diff/land & fallback', async () => {
  const repo = path.join(tmp, 'native-repo');
  await fs.mkdir(repo);
  await git(['init', '-q', '-b', 'main'], { cwd: repo });
  await git(['config', 'user.name', 't'], { cwd: repo });
  await git(['config', 'user.email', 't@t'], { cwd: repo });
  await fs.writeFile(path.join(repo, 'base.txt'), 'v1\n');
  await git(['add', '-A'], { cwd: repo });
  await git(['commit', '-qm', 'init'], { cwd: repo });
  const baseSha = (await git(['rev-parse', 'HEAD'], { cwd: repo })).stdout.trim();

  const nativeWtDir = path.join(repo, '.agents', 'worktrees', 'dsh-wt1');
  let simulateUnavailable = false;
  const baseWeb = makeMockBackend('web', { delayMs: 10 });
  const web = {
    ...baseWeb,
    async requestWorktree() { return { ok: true }; },
    async worktreeBases(_sid, query) { return { local: ['refs/heads/main'], query }; },
    async restoreWorktree() { return { ok: true }; },
    async cancelWorktree() { return { ok: true }; },
    async createSession(opts) {
      const res = await baseWeb.createSession(opts);
      if (opts.worktree) {
        if (simulateUnavailable) {
          return { ...res, worktreeFallbackReason: 'worktrees disabled' };
        }
        return { ...res, worktree: { native: true, pending: true, from: opts.worktreeFrom, requestedName: opts.worktreeName, repoRoot: repo } };
      }
      return res;
    },
    sendPrompt(sessionId, text, { onEvent, timeoutMs }) {
      baseWeb.calls.push({ op: 'sendPrompt', sessionId, text, timeoutMs });
      const done = (async () => {
        await fs.mkdir(path.dirname(nativeWtDir), { recursive: true });
        await git(['worktree', 'add', '-b', 'dsh-wt1', nativeWtDir, baseSha], { cwd: repo });
        await fs.writeFile(path.join(nativeWtDir, 'native.txt'), 'from-dsh\n');
        onEvent?.({
          type: 'worktree_created',
          worktree: { path: await fs.realpath(nativeWtDir), branch: 'dsh-wt1', base: baseSha, repoRoot: await fs.realpath(repo), native: true },
        });
        onEvent?.({ type: 'text', delta: 'done-native' });
        return { finalText: 'done-native', reason: 'completed' };
      })();
      return Promise.resolve({ turnId: 't-native', done });
    },
  };

  const wm = new WorktreeManager({ root: path.join(tmp, 'wts') });
  const mgr = new SubagentManager({ home: tmp, backends: { web }, worktrees: wm });

  const a = await mgr.invoke({ prompt: 'work in native wt', type: 'coder', cwd: repo, mode: 'sync', worktreeFrom: 'refs/heads/main' });
  assert.equal(a.worktree.native, true);
  assert.equal(a.worktree.branch, 'dsh-wt1');
  assert.equal(await mgr.worktree({ action: 'bases', agent: a.agentId, query: 'main' }).then((r) => r.query), 'main');
  const diff = await mgr.worktree({ action: 'diff', agent: a.agentId });
  assert.match(diff.patch, /\+from-dsh/);
  const landed = await mgr.worktree({ action: 'land', agent: a.agentId, strategy: 'merge', message: 'land native' });
  assert.equal(landed.ok, true);
  assert.equal(await fs.readFile(path.join(repo, 'native.txt'), 'utf8'), 'from-dsh\n');
  await mgr.worktree({ action: 'cleanup', agent: a.agentId });

  // Fallback to local WorktreeManager when forgePanel reports unavailable
  simulateUnavailable = true;
  const b = await mgr.invoke({ prompt: 'fallback wt', type: 'coder', cwd: repo, mode: 'async' });
  assert.equal(Boolean(b.worktree.native), false);
  assert.ok(b.worktree.path.startsWith(await fs.realpath(path.join(tmp, 'wts'))));
  assert.ok(b.warnings.some((w) => w.includes('fell back to local git worktree')));
  await mgr.manage({ action: 'kill', agent: b.agentId, cleanup: true });
});

test('input-required: respondInteraction (wait false/true) resumes turn and flushes queued messages', async () => {
  const sessionState = new Map();
  const baseWeb = makeMockBackend('web', { delayMs: 10 });
  const web = {
    ...baseWeb,
    async createSession(opts) {
      const res = await baseWeb.createSession(opts);
      sessionState.set(res.sessionId, { running: false, pending: [], interactions: [], answered: null, messages: [] });
      return res;
    },
    sendPrompt(sessionId) {
      const st = sessionState.get(sessionId);
      const interaction = {
        kind: 'question',
        source: 'waterfall',
        eventId: 'ev-1',
        sessionId,
        questions: [{ id: 'lang', question: 'Language?', options: [{ label: 'TS' }, { label: 'JS' }] }],
      };
      st.pending = ['question'];
      st.interactions = [interaction];
      const done = Promise.resolve({
        finalText: '',
        reason: 'input-required',
        inputRequired: true,
        pendingInput: ['question'],
        pendingInteractions: [interaction],
        lastSeq: 3,
      });
      return Promise.resolve({ turnId: 't-1', done });
    },
    async getPendingInteractions(sessionId) {
      return sessionState.get(sessionId)?.interactions || [];
    },
    async respondInteraction(sessionId, payload) {
      const st = sessionState.get(sessionId);
      if (!st?.interactions.length) return { ok: false, alreadyResolved: true };
      st.answered = payload;
      st.pending = [];
      st.interactions = [];
      st.running = true;
      return { ok: true, settled: true, source: 'waterfall', kind: 'question', eventId: 'ev-1' };
    },
    resumeTurn(sessionId, { onEvent }) {
      const st = sessionState.get(sessionId);
      const done = new Promise((resolve) => {
        setTimeout(() => {
          st.running = false;
          const text = `continued-with:${st.answered?.answer || JSON.stringify(st.answered?.answers)}`;
          st.messages.push({ role: 'assistant', text });
          onEvent?.({ type: 'text', delta: text, seq: 5 });
          onEvent?.({ type: 'turn_end', finalText: text, reason: 'completed', seq: 6 });
          resolve({ finalText: text, reason: 'completed', lastSeq: 6 });
        }, 25);
      });
      return Promise.resolve({ turnId: null, done });
    },
    async getState(sessionId) {
      const st = sessionState.get(sessionId);
      return {
        state: st.pending.length ? 'input-required' : st.running ? 'running' : 'idle',
        running: st.running,
        pendingInput: st.pending,
      };
    },
    async getMessages(sessionId) {
      return sessionState.get(sessionId)?.messages || [];
    },
  };

  const mgr = new SubagentManager({ home: tmp, backends: { web } });
  const a = await mgr.invoke({ prompt: 'init', name: 'ask-agent', mode: 'sync' });
  assert.equal(a.state, 'input-required');
  assert.equal(a.pendingInteractions.length, 1);

  // Queue a follow-up via normal sendMessage ONLY after answering (wait=false)
  const resp = await mgr.respondInteraction({ agent: 'ask-agent', answer: 'TS', wait: false });
  assert.equal(resp.ok, true);
  assert.equal(resp.state, 'running');

  // While running, queue a second message; once resumed turn finishes, queued message runs!
  web.sendPrompt = (sessionId, text) => {
    const st = sessionState.get(sessionId);
    st.messages.push({ role: 'assistant', text: `followup:${text}` });
    return Promise.resolve({
      turnId: 't-2',
      done: Promise.resolve({ finalText: `followup:${text}`, reason: 'completed', lastSeq: 10 }),
    });
  };
  await mgr.sendMessage({ agent: 'ask-agent', message: 'after-answer', interrupt: false });

  const waited = await mgr.wait({ agents: ['ask-agent'], mode: 'all' });
  assert.equal(waited.done[0].state, 'done');
  assert.equal(waited.done[0].finalText, 'followup:after-answer');
});

test('sendMessage auto-answers single plain question and fails fast on multi/multiSelect/plan-review/approval', async () => {
  let currentInteractions = [];
  let respondCalls = [];
  const baseWeb = makeMockBackend('web', { delayMs: 10 });
  const web = {
    ...baseWeb,
    sendPrompt(sessionId) {
      return Promise.resolve({
        turnId: 't-1',
        done: Promise.resolve({
          finalText: '',
          reason: 'input-required',
          inputRequired: true,
          pendingInput: ['question'],
          pendingInteractions: currentInteractions,
          lastSeq: 1,
        }),
      });
    },
    async getState() {
      return { state: 'input-required', running: false, pendingInput: currentInteractions.map((i) => i.kind) };
    },
    async getPendingInteractions() {
      return currentInteractions;
    },
    async respondInteraction(sessionId, payload) {
      respondCalls.push(payload);
      currentInteractions = [];
      return { ok: true, settled: true, source: 'waterfall', kind: 'question', eventId: 'ev-s' };
    },
    resumeTurn() {
      return Promise.resolve({
        turnId: null,
        done: Promise.resolve({ finalText: 'auto-resumed', reason: 'completed', lastSeq: 2 }),
      });
    },
  };

  const mgr = new SubagentManager({ home: tmp, backends: { web } });

  // 1) Single plain question -> auto-answered
  currentInteractions = [{
    kind: 'question',
    eventId: 'ev-single',
    questions: [{ id: 'q1', question: 'Color?', options: [{ label: 'Red' }, { label: 'Blue' }] }],
  }];
  await mgr.invoke({ prompt: 'p1', name: 'single-q', mode: 'sync' });
  const sm = await mgr.sendMessage({ agent: 'single-q', message: 'Blue', wait: true });
  assert.equal(sm.answeredInteraction, true);
  assert.equal(sm.state, 'done');
  assert.equal(sm.finalText, 'auto-resumed');
  assert.equal(respondCalls.at(-1).answer, 'Blue');

  // 2) Multi-question, multiSelect, plan-review, approval -> fail-fast with details
  const blockedCases = [
    [{ kind: 'question', eventId: 'ev-m', questions: [{ id: 'a', question: 'A?' }, { id: 'b', question: 'B?' }] }],
    [{ kind: 'question', eventId: 'ev-ms', questions: [{ id: 'a', question: 'Pick?', multiSelect: true }] }],
    [{ kind: 'question', eventId: 'ev-pr', questions: [{ id: 'a', question: 'Approve plan?', intent: { kind: 'plan-review', approve: 'Yes' } }] }],
    [{ kind: 'approval', eventId: 'ev-ap', toolName: 'bash', reason: 'run cmd' }],
  ];

  for (let i = 0; i < blockedCases.length; i++) {
    currentInteractions = blockedCases[i];
    const name = `blocked-${i}`;
    await mgr.invoke({ prompt: 'p', name, mode: 'sync' });
    await assert.rejects(
      () => mgr.sendMessage({ agent: name, message: 'yes' }),
      /Use respond_interaction instead\. Pending interactions:/,
    );
  }
});

test('Web UI reconciliation handles human answer while running and after completion', async () => {
  const states = new Map();
  const baseWeb = makeMockBackend('web', { delayMs: 10 });
  const web = {
    ...baseWeb,
    async createSession(opts) {
      const res = await baseWeb.createSession(opts);
      states.set(res.sessionId, { running: false, pendingInput: ['question'], messages: [] });
      return res;
    },
    sendPrompt() {
      return Promise.resolve({
        turnId: 't-1',
        done: Promise.resolve({
          finalText: '',
          reason: 'input-required',
          inputRequired: true,
          pendingInput: ['question'],
          pendingInteractions: [{ kind: 'question', eventId: 'ev-1', questions: [{ id: 'q', question: 'Q?' }] }],
          lastSeq: 2,
        }),
      });
    },
    async getState(sessionId) {
      const st = states.get(sessionId);
      return { state: st.pendingInput.length ? 'input-required' : st.running ? 'running' : 'idle', running: st.running, pendingInput: st.pendingInput };
    },
    async getMessages(sessionId) {
      return states.get(sessionId)?.messages || [];
    },
    async respondInteraction() {
      throw new Error('should not be called when already resolved in Web UI');
    },
    resumeTurn(sessionId) {
      const st = states.get(sessionId);
      return Promise.resolve({
        turnId: null,
        done: new Promise((resolve) => setTimeout(() => {
          st.running = false;
          resolve({ finalText: 'resumed-from-webui', reason: 'completed', lastSeq: 5 });
        }, 25)),
      });
    },
  };

  const mgr = new SubagentManager({ home: tmp, backends: { web } });

  // Case A: human answers in Web UI while turn is still running
  const a1 = await mgr.invoke({ prompt: 'p1', name: 'webui-run', mode: 'sync' });
  assert.equal(a1.state, 'input-required');
  const sid1 = mgr._resolveAgent('webui-run').sessionId;
  states.get(sid1).pendingInput = [];
  states.get(sid1).running = true;

  const w1 = await mgr.wait({ agents: ['webui-run'], mode: 'all' });
  assert.equal(w1.done[0].state, 'done');
  assert.equal(w1.done[0].finalText, 'resumed-from-webui');

  // Case B: human answers in Web UI and turn already finished before inspect/respondInteraction
  const a2 = await mgr.invoke({ prompt: 'p2', name: 'webui-done', mode: 'sync' });
  assert.equal(a2.state, 'input-required');
  const sid2 = mgr._resolveAgent('webui-done').sessionId;
  states.get(sid2).pendingInput = [];
  states.get(sid2).running = false;
  states.get(sid2).messages = [{ role: 'assistant', text: 'finished-in-webui' }];

  const insp2 = await mgr.inspect('webui-done');
  assert.equal(insp2.state, 'done');
  assert.equal(insp2.finalText, 'finished-in-webui');
  assert.equal(insp2.pendingInteractions, undefined);

  // Also test respondInteraction detecting Web UI resolution before hitting WS
  const a3 = await mgr.invoke({ prompt: 'p3', name: 'webui-resp', mode: 'sync' });
  assert.equal(a3.state, 'input-required');
  const sid3 = mgr._resolveAgent('webui-resp').sessionId;
  states.get(sid3).pendingInput = [];
  states.get(sid3).running = false;
  states.get(sid3).messages = [{ role: 'assistant', text: 'already-done-in-ui' }];

  const resp3 = await mgr.respondInteraction({ agent: 'webui-resp', answer: 'late' });
  assert.equal(resp3.ok, false);
  assert.equal(resp3.alreadyResolved, true);
  assert.equal(resp3.state, 'done');
  assert.equal(resp3.finalText, 'already-done-in-ui');
});

test('built-in presets include autonomous non-questioning guidance', async () => {
  const mgr = new SubagentManager({ home: tmp, backends: { web: makeMockBackend('web') } });
  const types = await mgr.listTypes();
  for (const t of types.filter((x) => x.builtIn)) {
    assert.match(t.systemPrompt, /avoid calling ask_user_question/i, `preset ${t.name} missing autonomous guidance`);
  }
});

test('agentPreset: defaults to worker with layered reasoningEffort, explicit args override', async () => {
  const web = makeMockBackend('web', { delayMs: 10 });
  const mgr = new SubagentManager({ home: tmp, backends: { web } });

  await mgr.invoke({ prompt: 'gen', type: 'general', mode: 'sync' });
  await mgr.invoke({ prompt: 'exp', type: 'explorer', mode: 'sync' });
  await mgr.invoke({ prompt: 'cod', type: 'coder', mode: 'sync' });
  await mgr.invoke({ prompt: 'fast', type: 'fast', mode: 'sync' });

  const creates = web.calls.filter((c) => c.op === 'createSession').map((c) => c.opts);
  assert.equal(creates[0].agentPreset, 'worker');
  assert.equal(creates[0].reasoningEffort, 'max');
  assert.equal(creates[1].agentPreset, 'worker');
  assert.equal(creates[1].reasoningEffort, 'low');
  assert.equal(creates[2].agentPreset, 'worker');
  assert.equal(creates[2].reasoningEffort, 'max');
  assert.equal(creates[3].agentPreset, 'worker');
  assert.equal(creates[3].reasoningEffort, 'low');

  await mgr.invoke({ prompt: 'ovr', type: 'general', agentPreset: 'standard', reasoningEffort: 'max', mode: 'sync' });
  const ovr = web.calls.filter((c) => c.op === 'createSession').at(-1).opts;
  assert.equal(ovr.agentPreset, 'standard');
  assert.equal(ovr.reasoningEffort, 'max');

  await mgr.invoke({ prompt: 'opt-out', type: 'general', agentPreset: '', mode: 'sync' });
  const off = web.calls.filter((c) => c.op === 'createSession').at(-1).opts;
  assert.equal(off.agentPreset, undefined);

  await mgr.invoke({ prompt: 'opt-out2', type: 'general', agentPreset: 'default', mode: 'sync' });
  assert.equal(web.calls.filter((c) => c.op === 'createSession').at(-1).opts.agentPreset, undefined);
});

test('reasoningEffort falls back to DEFAULT_REASONING_EFFORT when type and preset omit it', async () => {
  assert.equal(DEFAULT_REASONING_EFFORT, 'max');
  const web = makeMockBackend('web', { delayMs: 10 });
  const mgr = new SubagentManager({ home: tmp, backends: { web } });

  await mgr.defineType({
    name: 'plain',
    description: 'Custom type without reasoningEffort',
    systemPrompt: 'Do the task.',
  });
  await mgr.invoke({ prompt: 'fallback effort', type: 'plain', mode: 'sync' });
  const opts = web.calls.filter((c) => c.op === 'createSession').at(-1).opts;
  assert.equal(opts.reasoningEffort, 'max');
});

test('define_type persists a custom agentPreset and reuses it on invoke', async () => {
  const web = makeMockBackend('web', { delayMs: 10 });
  const mgr = new SubagentManager({ home: tmp, backends: { web } });
  await mgr.defineType({ name: 'auditor', description: 'Audit', systemPrompt: 'Audit it', agentPreset: 'standard' });

  const mgr2 = new SubagentManager({ home: tmp, backends: { web } });
  const listed = (await mgr2.listTypes()).find((t) => t.name === 'auditor');
  assert.equal(listed.agentPreset, 'standard');

  await mgr2.invoke({ prompt: 'audit', type: 'auditor', mode: 'sync' });
  const opts = web.calls.filter((c) => c.op === 'createSession').at(-1).opts;
  assert.equal(opts.agentPreset, 'standard');

  await mgr2.invoke({ prompt: 'audit2', type: 'auditor', agentPreset: 'worker', mode: 'sync' });
  assert.equal(web.calls.filter((c) => c.op === 'createSession').at(-1).opts.agentPreset, 'worker');
});

test('agentPreset: unknown-preset rejection retries once without it; other errors surface', async () => {
  const base = makeMockBackend('web', { delayMs: 5 });
  const web = {
    ...base,
    async createSession(opts) {
      if (opts.agentPreset) {
        base.calls.push({ op: 'createSession', opts });
        const err = new Error('Unknown agent preset: worker');
        err.code = 'agent-preset/not-found';
        throw err;
      }
      return base.createSession({ ...opts, agentPreset: undefined });
    },
  };
  const mgr = new SubagentManager({ home: tmp, backends: { web } });

  const a = await mgr.invoke({ prompt: 'hi', mode: 'async' });
  assert.equal(a.agentPreset, 'worker');
  assert.ok(a.warnings.some((w) => /rejected agentPreset "worker"/.test(w)));
  const attempts = web.calls.filter((c) => c.op === 'createSession');
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].opts.agentPreset, 'worker');
  assert.equal(attempts[1].opts.agentPreset, undefined);
  await mgr.wait({ agents: [a.agentId], mode: 'all', timeoutSeconds: 5 });

  const authErr = Object.assign(new Error('unauthenticated'), { code: 'gateway/unauthorized' });
  const web2 = { ...base, async createSession() { throw authErr; } };
  const mgr2 = new SubagentManager({ home: tmp, backends: { web: web2 } });
  await assert.rejects(() => mgr2.invoke({ prompt: 'x' }), /unauthenticated/);
});

test('zcode backend: defaultBackend=zcode routes status, listModels, invoke, steer, set_model, worktree', async () => {
  const zcode = makeMockBackend('zcode', { delayMs: 20 });
  const web = makeMockBackend('web', { ok: false, reason: 'down' });
  const headless = makeMockBackend('headless', { ok: false, reason: 'down' });
  const mgr = new SubagentManager({
    home: tmp,
    defaultBackend: 'zcode',
    backends: { web, headless, zcode },
    worktrees: new WorktreeManager(),
  });

  const st = await mgr.status();
  assert.equal(st.defaultBackend, 'zcode');
  assert.equal(st.zcode.ok, true);

  const listed = await mgr.listModels({ includeDisabled: true });
  assert.equal(listed.backend, 'zcode');
  assert.ok(listed.models.length >= 1);

  const a = await mgr.invoke({ prompt: 'hello from zcode', mode: 'sync' });
  assert.equal(a.backend, 'zcode');
  assert.equal(a.state, 'done');
  assert.match(a.finalText, /hello from zcode/);

  // Interrupt steer on running zcode agent aborts + starts new tracked turn
  const zcodeSlow = makeMockBackend('zcode', { delayMs: 120 });
  const mgrSlow = new SubagentManager({ home: tmp, defaultBackend: 'zcode', backends: { zcode: zcodeSlow } });
  const running = await mgrSlow.invoke({ prompt: 'slow task', mode: 'async' });
  await new Promise((r) => setTimeout(r, 20));
  const steered = await mgrSlow.sendMessage({ agent: running.agentId, message: 'new direction', interrupt: true, wait: true });
  assert.equal(steered.ok, true);
  assert.match(steered.finalText, /new direction/);
});

test('defaultBackend config persists in config.json and falls back to backup backend when unavailable', async () => {
  const cfgHome = path.join(tmp, 'default-backend-cfg');
  const zcodeOk = makeMockBackend('zcode', { ok: true, delayMs: 10 });
  const webOk = makeMockBackend('web', { ok: true, delayMs: 10 });
  const hlOk = makeMockBackend('headless', { ok: true, delayMs: 10 });

  const mgr1 = new SubagentManager({ home: cfgHome, defaultBackend: 'auto', backends: { web: webOk, headless: hlOk, zcode: zcodeOk } });
  const saved = await mgr1.setModelConfig({ defaultBackend: 'zcode' });
  assert.equal(saved.config.defaultBackend, 'zcode');
  assert.equal((await mgr1.status()).defaultBackend, 'zcode');

  // Persists across instances and routes default invoke to zcode
  const mgr2 = new SubagentManager({ home: cfgHome, defaultBackend: 'auto', backends: { web: webOk, headless: hlOk, zcode: zcodeOk } });
  assert.equal((await mgr2.status()).defaultBackend, 'zcode');
  const a1 = await mgr2.invoke({ prompt: 'use persisted default', mode: 'sync' });
  assert.equal(a1.backend, 'zcode');

  // When persisted defaultBackend (zcode) is unavailable, implicit invoke falls back to backup (web) with notice
  const zcodeDown = makeMockBackend('zcode', { ok: false, reason: 'zcode desktop not running' });
  const mgr3 = new SubagentManager({ home: cfgHome, defaultBackend: 'auto', backends: { web: webOk, headless: hlOk, zcode: zcodeDown } });
  const a2 = await mgr3.invoke({ prompt: 'fallback test', mode: 'sync' });
  assert.equal(a2.backend, 'web');
  assert.ok(a2.warnings.some((w) => w.includes('Fell back to web') && w.includes('zcode')));

  // Explicit backend='zcode' still fails fast without fallback
  await assert.rejects(() => mgr3.invoke({ prompt: 'strict zcode', backend: 'zcode' }), /zcode unavailable/);
});

test('mcode backend: defaultBackend=mcode, strict allowBackendFallback=false, subscribe, and getMonitorSnapshot', async () => {
  const mcHome = path.join(tmp, 'mcode-backend-cfg');
  const mcodeOk = makeMockBackend('mcode', { ok: true, delayMs: 15 });
  const zcodeOk = makeMockBackend('zcode', { ok: true, delayMs: 10 });
  const webOk = makeMockBackend('web', { ok: true, delayMs: 10 });

  const mgr = new SubagentManager({
    home: mcHome,
    defaultBackend: 'mcode',
    allowBackendFallback: false,
    backends: { mcode: mcodeOk, zcode: zcodeOk, web: webOk },
  });
  mgr.setMonitorUrl('http://127.0.0.1:43210');

  const st = await mgr.status();
  assert.equal(st.defaultBackend, 'mcode');
  assert.equal(st.allowBackendFallback, false);
  assert.equal(st.mcode.ok, true);
  assert.equal(st.monitorUrl, 'http://127.0.0.1:43210');

  const seen = [];
  const unsub = mgr.subscribe((ev) => seen.push(ev.kind));
  const res = await mgr.invoke({ prompt: 'hello from mcode', mode: 'sync' });
  unsub();

  assert.equal(res.backend, 'mcode');
  assert.equal(res.state, 'done');
  assert.equal(res.monitorUrl, 'http://127.0.0.1:43210');
  assert.ok(seen.includes('agent:created'));
  assert.ok(seen.includes('agent:done'));

  const snap = await mgr.getMonitorSnapshot();
  assert.equal(snap.defaultBackend, 'mcode');
  assert.equal(snap.allowBackendFallback, false);
  assert.equal(snap.monitorUrl, 'http://127.0.0.1:43210');
  assert.equal(snap.agents.length, 1);
  assert.equal(snap.agents[0].backend, 'mcode');

  // Persist allowBackendFallback=false and verify strict failure when mcode is unavailable
  await mgr.setModelConfig({ defaultBackend: 'mcode', allowBackendFallback: false });
  const mcodeDown = makeMockBackend('mcode', { ok: false, reason: 'mcode cli missing' });
  const mgrStrict = new SubagentManager({
    home: mcHome,
    defaultBackend: 'auto',
    backends: { mcode: mcodeDown, zcode: zcodeOk, web: webOk },
  });
  await assert.rejects(() => mgrStrict.invoke({ prompt: 'must not fallback' }), /mcode/);

  // Flip allowBackendFallback=true -> implicit invoke falls back to zcode
  await mgrStrict.setModelConfig({ allowBackendFallback: true });
  const fb = await mgrStrict.invoke({ prompt: 'can fallback now', mode: 'sync' });
  assert.equal(fb.backend, 'zcode');
  assert.ok(fb.warnings.some((w) => w.includes('Fell back to zcode')));
});
