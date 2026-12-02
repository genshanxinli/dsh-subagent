import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SubagentManager } from '../src/subagent-manager.mjs';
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
  assert.equal(cfg.defaultModel, 'opendesign/deepseek-v4.1-flash');
  assert.equal(cfg.allowAllModels, false);

  const listed = await mgr.listModels();
  assert.equal(listed.totalCatalogCount, 2);
  assert.equal(listed.enabledCount, 1); // only flash-eco is in mock catalog out of the 2 defaults
  assert.equal(listed.models[0].model, 'deepseek-v4.1-flash-eco');

  const fullListed = await mgr.listModels({ includeDisabled: true });
  assert.equal(fullListed.models.length, 2);
  assert.equal(fullListed.models.find((m) => m.model === 'deepseek-reasoner').enabled, false);

  // Default invoke uses opendesign/deepseek-v4.1-flash
  await mgr.invoke({ prompt: 'default model check', mode: 'sync' });
  const firstCreate = web.calls.find((c) => c.op === 'createSession');
  assert.equal(firstCreate.opts.provider, 'opendesign');
  assert.equal(firstCreate.opts.model, 'deepseek-v4.1-flash');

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
  assert.equal(resetRes.config.defaultModel, 'opendesign/deepseek-v4.1-flash');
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
