import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createDefaultManager, createMcpServer } from '../src/mcp-server.mjs';

const RUN_LIVE = process.env.ZCODE_E2E === '1';

async function withLiveEnv(fn) {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'zcode-e2e-'));
  const homeDir = path.join(tmpRoot, 'home');
  const gitRepo = path.join(tmpRoot, 'repo');
  await fs.mkdir(homeDir, { recursive: true });
  await fs.mkdir(gitRepo, { recursive: true });

  execFileSync('git', ['init', '-b', 'main'], { cwd: gitRepo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitRepo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: gitRepo });
  await fs.writeFile(path.join(gitRepo, 'README.md'), 'hello zcode\n');
  execFileSync('git', ['add', '.'], { cwd: gitRepo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: gitRepo });

  const prevHome = process.env.DSH_SUBAGENT_HOME;
  const prevBackend = process.env.DSH_BACKEND;
  process.env.DSH_SUBAGENT_HOME = homeDir;
  process.env.DSH_BACKEND = 'zcode';

  const manager = createDefaultManager();
  const server = createMcpServer({ manager });
  try {
    return await fn({ manager, server, gitRepo, homeDir });
  } finally {
    await manager.backends.zcode?.destroy?.().catch(() => {});
    if (prevHome === undefined) delete process.env.DSH_SUBAGENT_HOME;
    else process.env.DSH_SUBAGENT_HOME = prevHome;
    if (prevBackend === undefined) delete process.env.DSH_BACKEND;
    else process.env.DSH_BACKEND = prevBackend;
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
}

test('live ZCode E2E: status, list_models, invoke, set_model, send_message, kill', { skip: !RUN_LIVE }, async () => {
  await withLiveEnv(async ({ server, gitRepo }) => {
    const status = await server.callTool('dsh_status', {});
    assert.equal(status.zcode.ok, true);
    assert.equal(status.defaultBackend, 'zcode');

    const modelsAll = await server.callTool('list_models', { includeDisabled: true });
    assert.equal(modelsAll.backend, 'zcode');
    assert.ok(modelsAll.models.length >= 2);

    const inv = await server.callTool('invoke', {
      prompt: 'Reply with exactly the string: ZCODE_E2E_OK_1. Do not run any tools.',
      type: 'fast',
      mode: 'sync',
      cwd: gitRepo,
      timeoutSeconds: 60,
    });
    assert.equal(inv.backend, 'zcode');
    assert.equal(inv.state, 'done');
    assert.match(inv.finalText, /ZCODE_E2E_OK_1/);

    const setM = await server.callTool('manage_subagents', {
      action: 'set_model',
      agent: inv.agentId,
      provider: 'opendesign',
      model: 'deepseek-v4.1-flash-eco',
    });
    assert.equal(setM.model.model, 'deepseek-v4.1-flash-eco');

    const turn2 = await server.callTool('send_message', {
      agent: inv.agentId,
      message: 'Reply with exactly the string: ZCODE_E2E_OK_2. Do not run any tools.',
      wait: true,
      timeoutSeconds: 60,
    });
    assert.equal(turn2.state, 'done');
    assert.match(turn2.finalText, /ZCODE_E2E_OK_2/);

    const killed = await server.callTool('manage_subagents', { action: 'kill', agent: inv.agentId });
    assert.equal(killed.killed, true);
  });
});

test('live ZCode E2E: batch_invoke parallel fan-out', { skip: !RUN_LIVE }, async () => {
  await withLiveEnv(async ({ server, gitRepo }) => {
    const batch = await server.callTool('batch_invoke', {
      mode: 'sync',
      timeoutSeconds: 90,
      tasks: [
        { prompt: 'Reply with exactly: BATCH_A. Do not run any tools.', type: 'fast', cwd: gitRepo },
        { prompt: 'Reply with exactly: BATCH_B. Do not run any tools.', type: 'fast', cwd: gitRepo },
      ],
    });
    assert.equal(batch.done.length, 2);
    for (const r of batch.done) {
      assert.equal(r.backend, 'zcode');
      assert.equal(r.state, 'done');
    }
  });
});

test('live ZCode E2E: worktree isolation, diff, cleanup', { skip: !RUN_LIVE }, async () => {
  await withLiveEnv(async ({ server, gitRepo }) => {
    const wtInv = await server.callTool('invoke', {
      prompt: 'Create a file named zcode_test.txt in the current working directory containing "hello from zcode worktree", then reply DONE.',
      type: 'coder',
      mode: 'sync',
      cwd: gitRepo,
      isolation: 'worktree',
      timeoutSeconds: 90,
    });
    assert.equal(wtInv.backend, 'zcode');
    assert.equal(wtInv.state, 'done');
    assert.ok(wtInv.worktree?.path);

    const wtDiff = await server.callTool('worktree', { action: 'diff', agent: wtInv.agentId });
    assert.ok(
      (wtDiff.diff || '').includes('zcode_test.txt') || (wtDiff.status || '').includes('zcode_test.txt') || JSON.stringify(wtDiff).includes('zcode_test.txt'),
      `expected zcode_test.txt in worktree diff/status, got: ${JSON.stringify(wtDiff)}`,
    );

    await server.callTool('worktree', { action: 'cleanup', agent: wtInv.agentId, force: true });
  });
});
