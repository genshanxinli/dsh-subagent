import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseCliArgs, resolveTargets, waitForTargets } from '../src/wait-cli.mjs';

async function mkHome(records = []) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-wait-cli-'));
  const dir = path.join(home, 'agents');
  await fs.mkdir(dir, { recursive: true });
  for (const r of records) {
    await fs.writeFile(path.join(dir, `${r.agentId}.json`), JSON.stringify(r), 'utf8');
  }
  return home;
}

test('parseCliArgs handles --agent, --session, positional args, mode and timeout', () => {
  const opts = parseCliArgs([
    '--agent', 'coder-1,coder-2',
    '--session=session-abc',
    'session-def',
    'reviewer-1',
    '--mode', 'any',
    '--timeout', '30',
  ]);
  assert.deepEqual(opts.agents, ['coder-1', 'coder-2', 'reviewer-1']);
  assert.deepEqual(opts.sessions, ['session-abc', 'session-def']);
  assert.equal(opts.mode, 'any');
  assert.equal(opts.timeoutSeconds, 30);
});

test('resolveTargets resolves by name, agentId, sessionId and defaults to running agents', async () => {
  const home = await mkHome([
    { agentId: 'dsh-1111', name: 'worker-a', backend: 'web', sessionId: 'session-1', state: 'running', updatedAt: 10 },
    { agentId: 'dsh-2222', name: 'worker-b', backend: 'headless', state: 'done', updatedAt: 20 },
  ]);
  const byName = await resolveTargets({ home, agents: ['worker-a'] });
  assert.equal(byName.length, 1);
  assert.equal(byName[0].sessionId, 'session-1');
  assert.equal(byName[0].kind, 'web');

  const running = await resolveTargets({ home });
  assert.equal(running.length, 1);
  assert.equal(running[0].agentId, 'dsh-1111');
});

test('waitForTargets waits on web session/wait events (timeout -> idle) and extracts finalText', async () => {
  const home = await mkHome([
    {
      agentId: 'dsh-web1',
      name: 'web-coder',
      backend: 'web',
      sessionId: 'session-w1',
      webUrl: 'http://127.0.0.1:3080/?session=session-w1',
      state: 'running',
      updatedAt: 100,
    },
  ]);

  let waitCalls = 0;
  const mockWeb = {
    async _ensureAuth() {},
    async getState() {
      return { running: true, state: 'running' };
    },
    async rpc(ns, method) {
      assert.equal(ns, 'session');
      assert.equal(method, 'wait');
      waitCalls += 1;
      if (waitCalls === 1) return { reason: 'timeout', state: { running: true } };
      return { reason: 'idle', state: { running: false, state: 'idle' } };
    },
    async getMessages() {
      return [
        { role: 'user', content: 'do work' },
        { role: 'assistant', content: [{ type: 'text', text: 'All gates green!' }] },
      ];
    },
  };

  const res = await waitForTargets({
    home,
    agents: ['web-coder'],
    mode: 'all',
    webClient: mockWeb,
    pollMs: 50,
  });

  assert.equal(res.timedOut, false);
  assert.equal(waitCalls, 2);
  assert.equal(res.done.length, 1);
  assert.equal(res.done[0].state, 'done');
  assert.equal(res.done[0].finalText, 'All gates green!');
  assert.deepEqual(res.pending, []);
});

test('waitForTargets mode=any resolves as soon as first web session finishes', async () => {
  const home = await mkHome([
    { agentId: 'dsh-a', name: 'fast-one', backend: 'web', sessionId: 'session-fast', state: 'running' },
    { agentId: 'dsh-b', name: 'slow-one', backend: 'web', sessionId: 'session-slow', state: 'running' },
  ]);

  const mockWeb = {
    async _ensureAuth() {},
    async getState() {
      return { running: true, state: 'running' };
    },
    async rpc(_ns, _method, params) {
      if (params.request.sessionId === 'session-fast') {
        await new Promise((r) => setTimeout(r, 20));
        return { reason: 'idle', state: { running: false } };
      }
      await new Promise((r) => setTimeout(r, 500));
      return { reason: 'timeout', state: { running: true } };
    },
    async getMessages() {
      return [{ role: 'assistant', text: 'fast done' }];
    },
  };

  const res = await waitForTargets({
    home,
    agents: ['fast-one', 'slow-one'],
    mode: 'any',
    webClient: mockWeb,
    pollMs: 100,
  });

  assert.equal(res.timedOut, false);
  assert.equal(res.done.length, 1);
  assert.equal(res.done[0].name, 'fast-one');
  assert.equal(res.pending.length, 1);
  assert.equal(res.pending[0].name, 'slow-one');
});

test('waitForTargets headless wakes up immediately via fs.watch on atomic file update', async () => {
  const rec = { agentId: 'dsh-hl1', name: 'hl-worker', backend: 'headless', state: 'running', updatedAt: 1 };
  const home = await mkHome([rec]);

  setTimeout(async () => {
    const updated = { ...rec, state: 'done', finalText: 'headless complete', updatedAt: 2 };
    const tmp = path.join(home, 'agents', 'dsh-hl1.json.tmp');
    await fs.writeFile(tmp, JSON.stringify(updated), 'utf8');
    await fs.rename(tmp, path.join(home, 'agents', 'dsh-hl1.json'));
  }, 40);

  const t0 = Date.now();
  const res = await waitForTargets({
    home,
    agents: ['hl-worker'],
    mode: 'all',
    fallbackMs: 5000,
  });

  assert.equal(res.timedOut, false);
  assert.equal(res.done.length, 1);
  assert.equal(res.done[0].state, 'done');
  assert.equal(res.done[0].finalText, 'headless complete');
  assert.ok(Date.now() - t0 < 2000, 'should wake up from fs.watch before fallback interval');
});

test('waitForTargets surfaces pendingInteractions and interactionError on input-required', async () => {
  const home = await mkHome([
    { agentId: 'dsh-q1', name: 'q-worker', backend: 'web', sessionId: 'session-q1', state: 'running' },
    { agentId: 'dsh-q2', name: 'q-err', backend: 'web', sessionId: 'session-q2', state: 'running' },
  ]);

  const mockWeb = {
    async _ensureAuth() {},
    async getState(sid) {
      if (sid === 'session-q1') return { running: false, state: 'input-required', pendingInput: ['question'] };
      return { running: true, state: 'running' };
    },
    async rpc() {
      return { reason: 'input-required', state: { pendingInput: ['approval'] } };
    },
    async getPendingInteractions(sid) {
      if (sid === 'session-q1') {
        return [{ kind: 'question', eventId: 'ev-1', questions: [{ id: 'x', question: 'Pick one?' }] }];
      }
      throw new Error('interactions=none');
    },
    async getMessages() { return []; },
  };

  const res1 = await waitForTargets({ home, agents: ['q-worker'], webClient: mockWeb });
  assert.equal(res1.done[0].state, 'input-required');
  assert.equal(res1.done[0].pendingInteractions.length, 1);
  assert.equal(res1.done[0].pendingInteractions[0].questions[0].id, 'x');

  const res2 = await waitForTargets({ home, agents: ['q-err'], webClient: mockWeb });
  assert.equal(res2.done[0].state, 'input-required');
  assert.deepEqual(res2.done[0].pendingInteractions, []);
  assert.match(res2.done[0].interactionError, /interactions=none/);
});

test('resolveTargets labels zcode agents as kind=zcode and waitForTargets watches file updates', async () => {
  const rec = { agentId: 'dsh-zc1', name: 'zc-worker', backend: 'zcode', sessionId: 'sess_zc1', state: 'running', updatedAt: 1 };
  const home = await mkHome([rec]);
  const targets = await resolveTargets({ home, agents: ['zc-worker'] });
  assert.equal(targets.length, 1);
  assert.equal(targets[0].kind, 'zcode');

  setTimeout(async () => {
    const updated = { ...rec, state: 'done', finalText: 'zcode complete', updatedAt: 2 };
    const tmp = path.join(home, 'agents', 'dsh-zc1.json.tmp');
    await fs.writeFile(tmp, JSON.stringify(updated), 'utf8');
    await fs.rename(tmp, path.join(home, 'agents', 'dsh-zc1.json'));
  }, 40);

  const res = await waitForTargets({ home, agents: ['zc-worker'], mode: 'all', fallbackMs: 5000 });
  assert.equal(res.timedOut, false);
  assert.equal(res.done[0].state, 'done');
  assert.equal(res.done[0].finalText, 'zcode complete');
});
